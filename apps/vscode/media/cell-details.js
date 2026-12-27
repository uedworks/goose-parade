/* global element, ui, data, currentTab, protectFormulas */
// Use the same displayed coordinates, original line breaks and edits as table copy.
class CellDetails {
  constructor(selection) {
    this.selection = selection;
    this.trigger = element('show-details');
    this.panel = element('cell-details');
    this.position = element('detail-position');
    this.value = element('detail-value');
    this.copy = element('detail-copy');
    this.trigger.onclick = () => this.toggle(this.panel.hidden);
    element('detail-close').onclick = () => this.toggle(false);
    protectFormulas.addEventListener('change', () => this.hint());
    this.copy.onclick = () => {
      if (this.copy.disabled || this.panel.hidden) return;
      const { row, column } = selection.cursor;
      selection.copyRows([[selection.rows[row][column] ?? 'NULL']], false);
    };
    document.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || this.panel.hidden || currentTab !== 'data' || event.defaultPrevented ||
          event.isComposing || document.querySelector('dialog[open], :popover-open')) return;
      event.preventDefault();
      this.toggle(false);
    });
  }

  hint() {
    element('detail-hint').textContent = ui.detailHint(protectFormulas.checked);
  }

  toggle(open) {
    this.panel.hidden = !open;
    this.trigger.setAttribute('aria-expanded', String(open));
    if (open) {
      this.hint();
      this.sync();
    } else {
      this.position.textContent = this.value.textContent = '';
      this.copy.disabled = true;
    }
    if (this.selection.range) this.selection.focus(this.selection.cursor, false);
    else element('data').focus();
  }

  sync() {
    const { range, cursor, rows, body } = this.selection;
    this.trigger.hidden = !data || Boolean(data.csv);
    this.trigger.disabled = !range || !rows.length;
    if (this.panel.hidden) return;
    if (this.trigger.hidden) {
      this.toggle(false);
      return;
    }
    const { row, column } = cursor;
    const partial = body.shortened?.[row]?.[column];
    this.copy.disabled = this.trigger.disabled || Boolean(partial);
    if (this.trigger.disabled) {
      this.position.textContent = this.value.textContent = '';
      return;
    }
    const value = rows[row][column];
    const label = partial ? ui.shortenedCell : value === null ? 'NULL'
      : value === '' ? ui.detailEmpty : value === 'NULL' ? ui.detailText : '';
    const name = data.columns[column].name;
    const position = ui.detailPosition(name, ui.integer(BigInt(data.offset) + BigInt(row + 1)));
    const title = label ? position + ' · ' + label : position;
    if (title === this.position.textContent && this.value.textContent === (value ?? '')) return;
    this.position.textContent = title;
    this.value.textContent = value ?? '';
    this.value.scrollTop = 0;
  }
}
