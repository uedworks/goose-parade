/* global element, ui */
// Shared with the host. The host always repeats validation before binding values.
const editInteger = /^(U?)(TINYINT|SMALLINT|INTEGER|BIGINT)$/;
const editDecimal = /^DECIMAL\((\d+),(\d+)\)$/;
function editableType(type) {
  return editInteger.test(type) || editDecimal.test(type)
    || ['VARCHAR', 'BOOLEAN', 'DATE', 'TIMESTAMP', 'FLOAT', 'DOUBLE'].includes(type);
}

function validCell(type, value) {
  if (value === null) return true;
  if (typeof value !== 'string' || value.length > 4000 || value.includes('\0') || !value.isWellFormed()) return false;
  if (type === 'VARCHAR') return true;
  if (type === 'BOOLEAN') return /^(true|false)$/i.test(value);
  if (type === 'DATE' || type === 'TIMESTAMP') {
    const date = value.slice(0, 10);
    if (!/^\d{4}-\d\d-\d\d$/.test(date) || date.startsWith('0000') || !Number.isFinite(Date.parse(date))
      || new Date(date).toISOString().slice(0, 10) !== date) return false;
    return type === 'DATE' ? value === date : /^[ T]([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d{1,6})?$/.test(value.slice(10));
  }
  if (type === 'FLOAT' || type === 'DOUBLE') {
    if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value)) return false;
    const n = type === 'FLOAT' ? Math.fround(Number(value)) : Number(value);
    return Number.isFinite(n) && (n !== 0 || !/[1-9]/.test(value.split(/e/i)[0]));
  }
  const int = editInteger.exec(type);
  if (int) {
    if (!/^[+-]?\d+$/.test(value)) return false;
    const bits = { TINYINT: 8, SMALLINT: 16, INTEGER: 32, BIGINT: 64 }[int[2]];
    const limit = 1n << BigInt(int[1] ? bits : bits - 1);
    return BigInt(value) >= (int[1] ? 0n : -limit) && BigInt(value) < limit;
  }
  const decimal = editDecimal.exec(type);
  if (!decimal || !/^[+-]?\d+(\.\d+)?$/.test(value)) return false;
  const [whole, fraction = ''] = value.replace(/^[+-]?0*/, '').split('.');
  return whole.length <= Number(decimal[1]) - Number(decimal[2]) && fraction.length <= Number(decimal[2]);
}

// Compare the typed values without rounding integers or fixed-point decimals through Number.
function sameCell(type, a, b) {
  if (a === b) return true;
  if (a === null || b === null) return false;
  if (type === 'BOOLEAN') return a.toLowerCase() === b.toLowerCase();
  if (editInteger.test(type)) return BigInt(a) === BigInt(b);
  if (type === 'DOUBLE') return Object.is(Number(a), Number(b));
  if (type === 'FLOAT') return Object.is(Math.fround(Number(a)), Math.fround(Number(b)));
  const decimal = editDecimal.exec(type);
  if (decimal) {
    const scaled = (text) => {
      const [whole, fraction = ''] = text.split('.');
      return BigInt(whole + fraction.padEnd(Number(decimal[2]), '0'));
    };
    return scaled(a) === scaled(b);
  }
  if (type === 'TIMESTAMP') {
    const normalize = (text) => text.replace('T', ' ').replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
    return normalize(a) === normalize(b);
  }
  return false;
}

if (typeof module !== 'undefined') module.exports = { editableType, validCell, sameCell };

class CellEditor {
  constructor(selection, refresh, save) {
    this.selection = selection;
    this.refresh = refresh;
    this.changes = new Map();
    this.history = [];
    this.dialog = element('edit-dialog');
    this.dialog.onclose = () => { this.cell = undefined; };
    this.value = element('edit-value');
    this.isNull = element('edit-null');
    this.result = element('edit-result');
    this.confirm = element('edit-confirm');
    element('edit-start').onclick = () => {
      this.revision = this.page.revision;
      this.setResult();
      this.refresh();
      selection.focus(selection.cursor, true);
    };
    element('edit-undo').onclick = () => this.undo();
    element('edit-save').onclick = () => save([...this.changes.values()]);
    element('edit-exit').onclick = () => this.changes.size ? this.confirm.showModal() : this.finish();
    element('edit-keep').onclick = () => this.confirm.close();
    element('edit-discard').onclick = () => {
      this.confirm.close();
      this.finish();
    };
    element('edit-cancel').onclick = () => this.dialog.close();
    element('edit-apply').onclick = () => this.apply();
    this.isNull.onchange = () => { this.value.disabled = this.isNull.checked; };
    this.value.onkeydown = (event) => {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
        event.preventDefault();
        this.apply();
      }
    };
    selection.table.addEventListener('dblclick', (event) => {
      // Pointer capture during selection can retarget a double click to the table.
      const cell = selection.bodyCell(document.elementFromPoint(event.clientX, event.clientY) ?? event.target);
      if (cell) this.open(selection.position(cell));
    });
    selection.table.addEventListener('keydown', (event) => {
      if (!this.active || this.busy || event.isComposing || event.target.closest('button')) return;
      if (event.key === 'F2' || event.key === 'Enter') {
        event.preventDefault();
        this.open(selection.cursor);
      } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
        event.preventDefault();
        this.undo();
      }
    });
    selection.editDescription = (row, column) =>
      this.active && this.changes.has(this.key(row, column)) ? ui.editedCell : undefined;
  }

  get active() { return this.revision !== undefined; }
  key(row, column) { return this.page.rowIds[row] + ':' + column; }

  setResult(state, text = '') {
    if (state) this.result.dataset.state = state;
    else delete this.result.dataset.state;
    this.result.textContent = text;
  }

  controls(page, busy) {
    this.busy = busy;
    if (page !== this.page) {
      this.page = page;
      element('edit-save').textContent = page?.csv ? ui.saveCsvCopy : ui.saveParquet;
      element('edit-scope').textContent = page ? ui.saveScope(ui.integer(page.rowCount)) : '';
      element('edit-warning').hidden = Boolean(page?.csv);
      element('edit-details').textContent = page?.csv ? ui.csvEditHint : ui.editHint;
      this.setResult();
    }
    const start = element('edit-start');
    start.hidden = this.active || !page || !page.rows.length;
    start.disabled = busy || !page?.editable;
    start.title = page?.editable ? ui.editHelp
      : page?.csv ? (page.csv.allText ? ui.csvEditSize : ui.csvEditMode) : ui.editSchema;
    if (!this.active) element('edit-hint').querySelector('details').open = false;
    element('edit-hint').hidden = element('edit-tools').hidden = !this.active;
    element('edit-undo').disabled = busy || !this.history.length;
    element('edit-exit').disabled = busy;
    element('edit-save').disabled = busy || !this.changes.size;
    element('edit-count').textContent = ui.editCount(this.changes.size);
  }

  open({ row, column }) {
    if (!this.active || this.busy || !this.page.rows[row]) return;
    const value = this.selection.rows[row][column];
    if (this.page.shortened?.[row]?.[column] ||
        (value !== null && (value.length > 4000 || value.includes('\0') || (!this.page.csv && value.includes('\r'))))) {
      this.setResult('error', ui.editLong);
      return;
    }
    const field = this.page.columns[column];
    const sourceRow = ui.integer(BigInt(this.page.rowIds[row]) + 1n);
    element('edit-label').textContent = this.page.csv ? ui.csvEditLabel(field.name, sourceRow)
      : ui.editLabel(field.name, field.type, sourceRow);
    element('edit-error').textContent = '';
    this.cell = { row, column, page: this.page, id: this.page.rowIds[row] };
    this.value.value = value ?? '';
    this.value.disabled = false;
    this.isNull.checked = value === null;
    this.value.oninput = () => { this.isNull.checked = false; };
    this.dialog.showModal();
    this.value.select();
  }

  apply() {
    if (!this.dialog.open || !this.cell) return;
    const { row, column, page, id } = this.cell;
    if (!this.active || this.busy || this.page !== page || page.revision !== this.revision ||
        page.rowIds[row] !== id) {
      this.dialog.close();
      return;
    }
    if (this.page.shortened?.[row]?.[column]) {
      element('edit-error').textContent = ui.editLong;
      return;
    }
    const key = this.key(row, column);
    let value = this.isNull.checked ? null : this.value.value;
    // HTML textareas normalize line endings. Applying an untouched CSV field must be a no-op.
    if (this.page.csv && value !== null) {
      const current = this.selection.rows[row][column];
      const original = this.page.rows[row][column];
      if (value === current?.replace(/\r\n?/g, '\n')) value = current;
      else if (value === original?.replace(/\r\n?/g, '\n')) value = original;
    }
    const type = this.page.columns[column].type;
    if (!validCell(type, value)) {
      element('edit-error').textContent = this.page.csv ? ui.csvEditInvalid : ui.editInvalid;
      return;
    }
    if (!sameCell(type, value, this.selection.rows[row][column])) {
      const before = this.changes.get(key);
      if (!before && this.changes.size >= 200) {
        element('edit-error').textContent = ui.editLimit;
        return;
      }
      this.history.push({ key, before });
      if (this.history.length > 200) this.history.shift();
      if (sameCell(type, value, this.page.rows[row][column])) this.changes.delete(key);
      else this.changes.set(key, { row: this.page.rowIds[row], column, value });
      this.repaint();
    }
    this.dialog.close();
    this.selection.focus({ row, column }, true);
  }

  undo() {
    const last = this.history.pop();
    if (!last) return;
    if (last.before) this.changes.set(last.key, last.before);
    else this.changes.delete(last.key);
    this.repaint();
  }

  // The selection, copy actions and newly mounted virtual rows share these display values.
  rows(page) {
    if (!this.active) return page.rows;
    this.page = page;
    return page.rows.map((values, i) => values.map((original, column) => {
      const patch = this.changes.get(page.rowIds[i] + ':' + column);
      return patch ? patch.value : original;
    }));
  }

  repaint() {
    this.setResult();
    const body = this.selection.body;
    body.values = this.rows(this.page);
    if (body.wide) {
      body.width = 0;
      body.windowStart = undefined;
      body.render();
      this.refresh();
      return;
    }
    for (const row of body.body.rows) {
      for (const cell of row.cells) {
        const value = body.values[row.dataset.index][cell.cellIndex];
        cell.textContent = body.cellText(value, cell.cellIndex);
        cell.classList.toggle('null', value === null);
      }
    }
    body.render();
    this.refresh();
  }

  finish(saved = false) {
    this.revision = undefined;
    this.history = [];
    this.changes.clear();
    this.repaint();
    if (saved) {
      this.setResult('saved', ui.editSaved);
    }
  }
}
