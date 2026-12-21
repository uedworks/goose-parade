/* global SqlContext */
function columnRange(sql, start, end, manual, context) {
  if (end !== start) return manual ? { start, end, prefix: '' } : undefined;
  if (!context) {
    const parser = typeof module === 'undefined' ? SqlContext : require('./sql-context.js');
    context = parser.resolve(parser.tokenize(sql), start, parser.registry({ tables: [] }));
  }
  const { prefix, dot, blocked, tablePosition, choices } = context;
  if (!manual && (blocked || tablePosition || (dot ? !choices.length : prefix.length < 2))) return;
  const suffix = prefix || dot ? sql.slice(end).match(/^[\p{L}\p{M}\p{N}_$]+/u)?.[0] ?? '' : '';
  return { start: start - prefix.length, end: end + suffix.length, prefix };
}

function quoteColumn(name) {
  return '"' + name.replaceAll('"', '""') + '"';
}

function columnText(name, ref, context) {
  const column = quoteColumn(name);
  if (!ref?.qualifier || !context.multiple || context.dot) return column;
  const qualifier = ref.quoted ? quoteColumn(ref.qualifier) : ref.qualifier;
  return qualifier + '.' + column;
}

class ColumnCompletion {
  constructor(input, overlay, vscode, hints, refresh) {
    this.hints = hints;
    this.refresh = refresh;
    this.input = input;
    this.overlay = overlay;
    this.popup = document.getElementById('suggestions');
    this.list = document.getElementById('field-list');
    this.source = document.getElementById('field-source');
    this.trigger = document.getElementById('field-trigger');
    this.toggle = document.getElementById('column-auto');
    this.setEnabled(vscode.getState()?.autoComplete !== false);
    this.toggle.onclick = () => {
      this.setEnabled(!this.enabled);
      vscode.setState({ ...vscode.getState(), autoComplete: this.enabled });
    };
    this.trigger.onmousedown = (event) => event.preventDefault();
    this.trigger.onclick = () => {
      if (!this.popup.hidden) return this.close();
      input.focus();
      this.openManual();
    };
    input.addEventListener('compositionstart', () => {
      this.composing = true;
      this.close();
    });
    input.addEventListener('compositionend', () => { this.composing = false; });
    input.addEventListener('input', (event) => {
      this.close();
      if (this.enabled && !this.composing && !event.isComposing && event.inputType === 'insertText') this.show(false);
    });
    input.addEventListener('keydown', (event) => this.keydown(event));
    for (const type of ['blur', 'scroll', 'pointerdown']) input.addEventListener(type, () => this.close());
    window.addEventListener('resize', () => this.close());
    window.addEventListener('scroll', () => this.close());
  }

  openManual() {
    // resume() may run after a failed request. Retrying there would loop.
    for (const { file } of this.hints.context().choices) this.hints.retryFailed(file.id);
    this.refresh();
    this.show(true);
  }

  resume() {
    const waiting = this.waiting;
    if (waiting && this.input.value === waiting.value && this.input.selectionStart === waiting.selectionStart &&
      this.input.selectionEnd === waiting.selectionEnd) this.show(waiting.manual);
  }

  setEnabled(enabled) {
    this.close();
    this.enabled = enabled;
    this.toggle.setAttribute('aria-checked', String(enabled));
    this.input.setAttribute('aria-autocomplete', enabled ? 'list' : 'none');
  }

  close() {
    this.waiting = undefined;
    if (this.popup.hidden) return;
    this.popup.hidden = true;
    this.input.removeAttribute('aria-activedescendant');
    this.trigger.setAttribute('aria-expanded', 'false');
  }

  keydown(event) {
    if (event.isComposing || this.composing || event.keyCode === 229) return;
    if (event.ctrlKey && event.code === 'Space') {
      event.preventDefault();
      this.openManual();
      return;
    }
    if (this.waiting && event.key === 'Escape') return this.close();
    if (this.popup.hidden) return;
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey ||
        !['Tab', 'Escape', 'ArrowUp', 'ArrowDown'].includes(event.key)) return this.close();
    event.preventDefault();
    if (event.key === 'Tab') this.insert(this.index);
    else if (event.key === 'Escape') this.close();
    else this.select(this.index + (event.key === 'ArrowUp' ? -1 : 1));
  }

  show(manual) {
    this.close();
    const { value, selectionStart, selectionEnd } = this.input;
    if (this.composing || document.activeElement !== this.input) return;
    const context = this.hints.context();
    this.range = columnRange(value, selectionStart, selectionEnd, manual, context);
    if (!this.range) return;
    const { choices, multiple, dot } = context;
    const key = this.range.prefix.toLowerCase();
    const matches = [];
    const others = [];
    for (const ref of choices) {
      const cached = this.hints.get(ref.file.id);
      if (!cached) {
        this.waiting = { value, selectionStart, selectionEnd, manual };
        continue;
      }
      for (const { name, type } of cached.columns) {
        if (!key || name.toLowerCase().startsWith(key)) matches.push({ name, type, ref });
        else if (manual && !matches.length) others.push({ name, type, ref });
      }
    }
    this.matches = matches;
    if (manual && !this.matches.length && !this.waiting) {
      this.range = { start: selectionStart, end: selectionEnd, prefix: '' };
      this.matches = others;
    }
    if (!this.matches.length || (!manual && !multiple && this.matches.length === 1 && this.matches[0].name.toLowerCase() === key)) return;
    this.context = context;
    this.source.title = choices.map(({ file, qualifier }) =>
      qualifier && (multiple || dot) ? qualifier + ' · ' + file.label : file.label).join(' / ');
    this.showQualifier = multiple && !dot;
    this.popup.hidden = false;
    this.trigger.setAttribute('aria-expanded', 'true');
    this.select(0);
  }

  select(index) {
    const count = this.matches.length;
    this.index = (index + count) % count;
    // Render only one page, including for wide schemas opened manually.
    const first = Math.floor(this.index / 8) * 8;
    this.source.textContent = (count > 8 ? (this.index + 1) + ' / ' + count + ' · ' : '') + this.source.title;
    this.list.replaceChildren();
    for (let i = first; i < Math.min(first + 8, count); i++) {
      const { name, type, ref } = this.matches[i];
      const row = document.createElement('div');
      row.role = 'option';
      row.id = 'field-' + i;
      row.setAttribute('aria-selected', String(i === this.index));
      row.setAttribute('aria-posinset', String(i + 1));
      row.setAttribute('aria-setsize', String(count));
      const label = document.createElement('span');
      label.textContent = this.showQualifier && ref.qualifier ? ref.qualifier + '.' + name : name;
      label.title = ref.file.label + ' · ' + name;
      const hint = document.createElement('small');
      hint.textContent = type;
      row.append(label, hint);
      row.onpointerdown = (event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        this.insert(i);
      };
      this.list.append(row);
    }
    const active = this.list.children[this.index - first];
    this.input.setAttribute('aria-activedescendant', active.id);
    this.place();
    active.scrollIntoView({ block: 'nearest' });
  }

  place() {
    // The syntax overlay has the same font, padding and scroll offset as the textarea.
    const nodes = document.createTreeWalker(this.overlay, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    let offset = this.range.start;
    let rect = this.input.getBoundingClientRect();
    while (nodes.nextNode()) {
      const node = nodes.currentNode;
      if (offset <= node.length) {
        range.setStart(node, offset);
        range.collapse(true);
        const caret = range.getBoundingClientRect();
        if (caret.height) rect = caret;
        break;
      }
      offset -= node.length;
    }
    const popup = this.popup;
    popup.style.left = Math.max(8, Math.min(rect.left, innerWidth - popup.offsetWidth - 8)) + 'px';
    const below = rect.bottom + 5;
    const top = below + popup.offsetHeight > innerHeight - 8 ? rect.top - popup.offsetHeight - 5 : below;
    popup.style.top = Math.max(8, top) + 'px';
  }

  insert(index) {
    const { name, ref } = this.matches[index];
    this.insertText(columnText(name, ref, this.context), this.range.start, this.range.end);
  }

  insertColumn(name) {
    const context = this.hints.context();
    const ref = context.choices.find((item) => item.file.id === context.target.id);
    if (context.dot && !ref) return;
    const { value, selectionStart, selectionEnd } = this.input;
    const range = context.dot ? columnRange(value, selectionStart, selectionEnd, true, context) : undefined;
    this.insertText(columnText(name, ref, context), range?.start ?? selectionStart, range?.end ?? selectionEnd);
  }

  insertText(text, start, end) {
    this.close();
    const input = this.input;
    if (input.value.length - (end - start) + text.length > input.maxLength) return;
    input.setSelectionRange(start, end);
    // Preserve the editor's native undo history where supported.
    if (!document.execCommand('insertText', false, text)) {
      input.setRangeText(text, start, end, 'end');
      input.dispatchEvent(new Event('input'));
    }
  }
}

if (typeof module !== 'undefined') module.exports = { columnRange, quoteColumn, columnText };
