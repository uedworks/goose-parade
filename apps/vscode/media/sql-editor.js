// Presentation only. The extension host validates every submitted query.
class SqlEditor {
  constructor(input, overlay, menu, trigger) {
    this.input = input;
    this.overlay = overlay;
    this.menu = menu;
    this.trigger = trigger;
    this.history = [];
    this.gutter = document.getElementById('gutter');
    this.sync = () => {
      this.gutter.scrollTop = input.scrollTop;
      overlay.scrollTop = input.scrollTop;
      overlay.scrollLeft = input.scrollLeft;
    };
    input.addEventListener('input', () => this.highlight());
    input.addEventListener('scroll', this.sync);
    menu.addEventListener('toggle', ({ newState }) => {
      if (newState === 'open') menu.querySelector('button')?.focus();
    });
    menu.addEventListener('keydown', (event) => {
      if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return;
      event.preventDefault();
      const items = [...menu.querySelectorAll('button')];
      const next = items.indexOf(document.activeElement) + (event.key === 'ArrowUp' ? -1 : 1);
      items[(next + items.length) % items.length].focus();
    });
    this.highlight();
  }

  highlight() {
    const source = this.input.value;
    const lines = source.split('\n').length;
    if (lines !== this.lineCount) {
      this.lineCount = lines;
      this.gutter.textContent = Array.from({ length: lines }, (_, i) => i + 1).join('\n');
    }
    const tokens = /--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:''|[^'])*(?:'|$)|"(?:""|[^"])*(?:"|$)|\b\d+(?:\.\d+)?(?:e[+-]?\d+)?\b|\b[a-z_][\w$]*\b/gi;
    const keywords = /^(?:select|distinct|from|where|group|by|order|asc|desc|nulls|first|last|having|limit|offset|as|with|join|inner|left|right|full|outer|cross|on|using|between|in|like|ilike|is|not|null|true|false|and|or|case|when|then|else|end|cast|filter|union|all|except|intersect)$/i;
    const content = document.createDocumentFragment();
    let offset = 0;
    for (const match of source.matchAll(tokens)) {
      const word = match[0];
      const kind = /^[-/]/.test(word) ? 'comment' : /^['"]/.test(word) ? 'string'
        : /^\d/.test(word) ? 'number' : keywords.test(word) ? 'keyword'
          : /^\s*\(/.test(source.slice(match.index + word.length)) ? 'function' : undefined;
      if (!kind) continue;
      content.append(source.slice(offset, match.index));
      const span = document.createElement('span');
      span.className = 'token-' + kind;
      span.textContent = word;
      content.append(span);
      offset = match.index + word.length;
    }
    content.append(source.slice(offset) + '\n');
    this.overlay.replaceChildren(content);
    this.sync();
  }

  remember(sql) {
    this.history = [sql, ...this.history.filter((item) => item !== sql)].slice(0, 20);
    this.trigger.disabled = false;
    this.menu.replaceChildren();
    for (const item of this.history) {
      const button = document.createElement('button');
      button.textContent = item;
      button.title = item;
      button.onclick = () => {
        this.menu.hidePopover();
        this.input.value = item;
        this.input.dispatchEvent(new Event('input'));
        this.input.focus();
      };
      this.menu.append(button);
    }
    const clear = document.createElement('button');
    clear.textContent = ui.clearHistory;
    clear.onclick = () => {
      this.history = [];
      this.menu.hidePopover();
      this.menu.replaceChildren();
      this.trigger.disabled = true;
      this.input.focus();
    };
    this.menu.append(clear);
  }
}
