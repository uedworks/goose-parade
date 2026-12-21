// Quote file references as DuckDB string literals. The combined view is an identifier.
function sqlReference(item) {
  return item.id === 'union' ? `"${item.name}"` : `'${item.label.replaceAll("'", "''")}'`;
}

// Hide only redundant leading directories in compact controls. Insertion always
// uses the complete registered path, even when several basenames are identical.
function shortPath(label, tables) {
  if (label.length <= 32) return label;
  const parts = label.split('/');
  for (let i = parts.length - 2; i > 0; i--) {
    const suffix = parts.slice(i).join('/');
    if (!tables.some((other) => other.label !== label && other.label.endsWith('/' + suffix))) return '…/' + suffix;
  }
  return label;
}

class SourceMenu {
  constructor(input, edit) {
    this.input = input;
    this.edit = edit;
    this.menu = document.getElementById('sources-menu');
    this.trigger = document.getElementById('sources-trigger');
    this.list = document.getElementById('source-list');
    this.links = document.getElementById('source-links');
    this.preview = document.getElementById('preview-source');
    this.csvById = new Map();
    document.getElementById('add-source').onclick = () => this.change('add');
    this.menu.addEventListener('toggle', ({ newState }) => {
      if (newState === 'open') this.menu.querySelector('button')?.focus();
    });
  }

  change(action, id) {
    this.menu.hidePopover();
    this.edit(action, id);
  }

  get csv() { return this.csvById.get(this.preview.value); }

  // Replace only the original example's table. Never rewrite user-authored SQL.
  example(item) {
    this.sampleId = item.id;
    this.sample = `SELECT * FROM ${sqlReference(item)} LIMIT 100`;
    this.input.value = this.sample;
    this.input.dispatchEvent(new Event('input'));
  }

  insert(item) {
    this.menu.hidePopover();
    if (this.input.value === this.sample || !this.input.value.trim()) this.example(item);
    else {
      const quoted = sqlReference(item);
      const { selectionStart, selectionEnd, value, maxLength } = this.input;
      if (value.length - (selectionEnd - selectionStart) + quoted.length > maxLength) return;
      this.input.setRangeText(quoted, selectionStart, selectionEnd, 'end');
      this.input.dispatchEvent(new Event('input'));
    }
    this.input.focus();
  }

  action(item, type, label, path) {
    const button = document.createElement('button');
    button.type = 'button';
    button.title = label(item.name);
    button.setAttribute('aria-label', button.title);
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('aria-hidden', 'true');
    const line = document.createElementNS(svg.namespaceURI, 'path');
    line.setAttribute('d', path);
    svg.append(line);
    button.append(svg);
    button.onclick = () => this.change(type, item.id);
    return button;
  }

  row(item, shortcut) {
    const row = document.createElement('div');
    row.className = 'source-row';
    const insert = document.createElement('button');
    insert.className = 'insert-source';
    const combined = item.id === 'union';
    const title = combined ? item.name : item.label;
    insert.title = ui.insertSource(title);
    const name = document.createElement('code');
    name.textContent = title;
    const label = document.createElement('small');
    label.textContent = combined ? item.label : ui.alias(item.name);
    label.title = label.textContent;
    insert.append(name, label);
    insert.onclick = () => this.insert(item);
    row.append(insert, this.action(item, 'rename', ui.rename, 'M2 14l3.5-.8L14 4.7 11.3 2 2.8 10.5 2 14Zm7.5-10.2 2.7 2.7'));
    if (item.removable) row.append(this.action(item, 'remove', ui.remove, 'm4 4 8 8M12 4l-8 8'));
    this.list.append(row);
    if (shortcut) {
      const link = document.createElement('button');
      link.textContent = item.short ?? title;
      link.title = title;
      link.onclick = insert.onclick;
      this.links.append(link);
    }
  }

  render({ workspace, tables, union }) {
    this.workspace = workspace;
    this.count = tables.length;
    const previous = this.preview.value;
    const settings = this.csv;
    this.csvById = new Map(tables.filter((item) => item.csv).map((item) => [item.id, item.csv]));
    this.preview.replaceChildren(...tables.map((item) => {
      item.short = shortPath(item.label, tables);
      const option = new Option(item.short, item.id);
      option.title = item.label;
      return option;
    }));
    if (tables.some((item) => item.id === previous)) this.preview.value = previous;
    document.getElementById('sources-count').textContent = ui.tableCount(tables.length);
    this.list.replaceChildren();
    this.links.replaceChildren('FROM');
    this.links.hidden = false;
    tables.forEach((item, index) => this.row(item, index < 3));
    if (tables.length > 3) this.links.append(ui.more(tables.length - 3));
    const choices = [...tables];
    if (union) {
      const combined = { id: 'union', name: union, label: 'UNION ALL · ' + tables.map((item) => item.label).join(' + ') };
      choices.push(combined);
      this.row(combined, true);
    }
    if (!this.sample || this.input.value === this.sample) {
      this.example(choices.find((item) => item.id === this.sampleId) ?? tables[0]);
    }
    return previous !== this.preview.value || settings?.encoding !== this.csv?.encoding
      || settings?.delimiter !== this.csv?.delimiter
      || settings?.header !== this.csv?.header || settings?.allText !== this.csv?.allText;
  }
}
