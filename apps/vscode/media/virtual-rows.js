// Only shorten long fractional statistics. Selection and export use the original strings.
const statisticFormat = new Intl.NumberFormat('en-US', { useGrouping: false, maximumFractionDigits: 4 });
function compactStatistic(value) {
  const extra = /^-?\d+\.\d{4}(\d+)$/.exec(value);
  if (!extra || !/[1-9]/.test(extra[1])) return value;
  const rounded = statisticFormat.format(value);
  return rounded === '0' || rounded === '-0' ? value : '≈' + rounded;
}

// Keep the page in memory, but mount only the visible rows and a small margin.
// Estimated heights are replaced by measured ones for wrapped and multiline cells.
class VirtualRows {
  constructor(table, onRender) {
    this.table = table;
    this.viewport = table.parentElement;
    this.onRender = onRender;
    this.values = [];
    this.viewport.addEventListener('scroll', () => this.render());
    new ResizeObserver(() => this.render()).observe(this.viewport);
  }

  reset(values) {
    this.values = values;
    this.body = this.table.tBodies[0];
    this.viewport.scrollTop = 0;
    this.virtual = values.length > 40;
    this.viewport.classList.toggle('virtual', this.virtual);
    this.heights = Array(values.length).fill(29);
    this.width = 0;
    if (this.body) this.render();
  }

  sizeColumns() {
    // Width must not depend on which rows happen to be mounted.
    const style = getComputedStyle(this.table);
    const context = document.createElement('canvas').getContext('2d');
    context.font = style.fontSize + ' ' + style.getPropertyValue('--vscode-editor-font-family');
    const limit = 32 * parseFloat(getComputedStyle(document.documentElement).fontSize);
    const widths = Array(this.table.tHead.rows[0].cells.length).fill(0);
    for (const values of this.values) {
      values.forEach((value, index) => {
        if (widths[index] >= limit) return;
        for (const line of (value ?? 'NULL').split(/\r?\n/)) {
          widths[index] = Math.max(widths[index], Math.ceil(context.measureText(line).width));
        }
      });
    }
    widths.forEach((width, index) => {
      this.table.tHead.rows[0].cells[index].style.minWidth = Math.min(width + 1, limit) + 'px';
    });
  }

  createRow(index) {
    const row = document.createElement('tr');
    row.dataset.index = index;
    row.setAttribute('aria-rowindex', index + 2);
    const headers = this.table.tHead.rows[0].cells;
    const statistics = this.table.classList.contains('column-stats');
    for (const [column, value] of this.values[index].entries()) {
      const cell = row.insertCell();
      if (headers[column].classList.contains('numeric')) cell.classList.add('numeric');
      if (this.table.id === 'attributes' && column === 1 && value?.length > 120) {
        const text = document.createElement('span');
        text.textContent = value;
        cell.append(text);
      } else if (statistics && column >= 7 && value !== null) {
        cell.textContent = compactStatistic(value);
        if (cell.textContent !== value) {
          cell.title = value;
          cell.setAttribute('aria-label', value);
        }
      } else cell.textContent = value ?? 'NULL';
      if (value === null) cell.classList.add('null');
    }
    return row;
  }

  render() {
    if (!this.body || !this.viewport.clientWidth) return;
    if (this.width !== this.viewport.clientWidth) {
      if (!this.width && this.virtual) this.sizeColumns();
      this.width = this.viewport.clientWidth;
    }
    const top = this.viewport.scrollTop;
    const bottom = top + this.viewport.clientHeight;
    let start = 0;
    let end = this.values.length;
    let before = 0;
    let after = 0;
    if (this.virtual) {
      while (start < end && before + this.heights[start] < top - 120) before += this.heights[start++];
      let offset = before;
      end = start;
      while (end < this.values.length && offset < bottom + 120) offset += this.heights[end++];
      for (let i = end; i < this.values.length; i++) after += this.heights[i];
    }
    // Preserve focused cells and pointer capture while the window slides.
    for (const row of Array.from(this.body.rows)) {
      const index = Number(row.dataset.index);
      if (index < start || index >= end) {
        if (row.contains(document.activeElement)) this.table.focus({ preventScroll: true });
        row.remove();
      }
    }
    for (let i = start; i < end; i++) {
      const row = this.body.rows[i - start];
      if (!row || Number(row.dataset.index) !== i) this.body.insertBefore(this.createRow(i), row ?? null);
    }
    if (this.virtual) {
      this.body.style.setProperty('--before', before + 'px');
      this.body.style.setProperty('--after', after + 'px');
      for (const row of this.body.rows) this.heights[row.dataset.index] = row.getBoundingClientRect().height;
    }
    this.onRender();
  }

  reveal(index) {
    let row = this.body.querySelector(`tr[data-index="${index}"]`);
    if (!row && this.virtual) {
      this.viewport.scrollTop = this.heights.slice(0, index).reduce((sum, height) => sum + height, 0);
      this.render();
      row = this.body.querySelector(`tr[data-index="${index}"]`);
    }
    return row;
  }
}
