/* global VirtualRows */
class TableSelection {
  constructor(table, updateActions, copyRows) {
    this.table = table;
    this.body = new VirtualRows(table, () => this.paint());
    this.updateActions = updateActions;
    this.copyRows = copyRows;

    table.addEventListener('focusin', (event) => {
      const cell = this.bodyCell(event.target);
      if (cell && !this.range) {
        const position = this.position(cell);
        this.select(position, position);
      } else {
        this.updateActions(this);
      }
    });
    table.addEventListener('pointerdown', (event) => this.pointerDown(event));
    table.addEventListener('pointermove', (event) => this.pointerMove(event));
    for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) {
      table.addEventListener(name, (event) => {
        if (this.pointer === event.pointerId) {
          this.pointer = undefined;
          cancelAnimationFrame(this.dragFrame);
        }
      });
    }
    table.addEventListener('keydown', (event) => this.keyDown(event));
    table.addEventListener('copy', (event) => {
      if (!this.hasRows || !this.range) return;
      event.preventDefault();
      this.copy();
    });
  }

  get headers() { return this.table.tHead?.rows[0]?.cells; }
  get rows() { return this.body.values; }
  get available() { return Boolean(this.headers?.length); }
  get hasRows() { return Boolean(this.rows?.length); }
  get label() { return this.table.getAttribute('aria-label'); }

  reset(rows = []) {
    this.anchor = undefined;
    this.range = undefined;
    this.pointer = undefined;
    this.cursor = { row: 0, column: 0 };
    // Grid styles affect every cell. Apply them before the first row layout.
    if (this.available) {
      this.table.setAttribute('role', 'grid');
      this.table.setAttribute('aria-multiselectable', 'true');
      this.table.setAttribute('aria-rowcount', rows.length + 1);
    } else {
      this.table.removeAttribute('role');
      this.table.removeAttribute('aria-rowcount');
      this.table.removeAttribute('aria-multiselectable');
      this.table.removeAttribute('tabindex');
    }
    this.body.reset(rows);
    if (this.body.wide) this.table.setAttribute('aria-colcount', this.headers.length);
    else this.table.removeAttribute('aria-colcount');
    this.updateActions();
  }

  bodyCell(target) {
    const cell = target.closest('tbody td:not([aria-hidden])');
    return cell?.closest('table') === this.table ? cell : undefined;
  }

  position(cell) {
    return { row: Number(cell.parentElement.dataset.index), column: this.body.columnOf(cell) };
  }

  focus(position, preventScroll) {
    this.cursor = position;
    const row = this.body.reveal(position.row, position.column);
    this.paint();
    const cell = row && this.body.cellAt(row, position.column);
    (cell ?? this.table).focus({ preventScroll });
    if (cell && !preventScroll) cell.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  paint() {
    const range = this.range;
    let tabStop = false;
    for (const row of this.table.rows) {
      const index = Number(row.dataset.index);
      const selected = range && (row.parentElement === this.table.tHead
        ? range.firstRow === 0 && range.lastRow === this.rows.length - 1
        : index >= range.firstRow && index <= range.lastRow);
      for (const cell of row.cells) {
        const column = this.body.columnOf(cell);
        if (column < 0) continue;
        if (this.editDescription && Number.isInteger(index)) {
          const description = this.editDescription(index, column);
          cell.classList.toggle('edited', Boolean(description));
          if (description) cell.setAttribute('aria-description', description);
          else cell.removeAttribute('aria-description');
        }
        if (selected && column >= range.firstColumn && column <= range.lastColumn) {
          cell.setAttribute('aria-selected', 'true');
        } else cell.removeAttribute('aria-selected');
        if (index === this.cursor.row && column === this.cursor.column) {
          cell.tabIndex = 0;
          tabStop = true;
        } else cell.removeAttribute('tabindex');
      }
    }
    this.table.tabIndex = tabStop ? -1 : 0;
  }

  select(anchor, end, cursor = end) {
    this.cursor = cursor;
    this.anchor = anchor;
    this.range = {
      firstRow: Math.max(0, Math.min(anchor.row, end.row)),
      lastRow: Math.min(this.rows.length - 1, Math.max(anchor.row, end.row)),
      firstColumn: Math.min(anchor.column, end.column),
      lastColumn: Math.max(anchor.column, end.column),
    };
    this.paint();
    this.updateActions(this);
  }

  selectAll() {
    if (!this.available) return;
    const first = { row: 0, column: 0 };
    this.select(first, { row: this.rows.length - 1, column: this.headers.length - 1 }, this.cursor);
    if (!this.table.contains(document.activeElement)) this.table.focus({ preventScroll: true });
  }

  copy(mode) {
    if (!this.range) return;
    const { firstRow, lastRow, firstColumn, lastColumn } = this.range;
    const rows = mode === 'columns' ? this.rows : this.rows.slice(firstRow, lastRow + 1);
    const result = rows.map((row) => row.slice(firstColumn, lastColumn + 1).map((value) => value ?? 'NULL'));
    if (mode === 'headers') {
      result.unshift(Array.from(this.headers, (header) => header.textContent).slice(firstColumn, lastColumn + 1));
    }
    const shortened = this.body.shortened;
    const partial = shortened && rows.some((_, index) => {
      const flags = shortened[index + (mode === 'columns' ? 0 : firstRow)];
      return flags && Object.keys(flags).some(column => column >= firstColumn && column <= lastColumn);
    });
    if (result.length) this.copyRows(result, partial);
  }

  pointerDown(event) {
    if (event.button !== 0 || !this.available || event.target.closest('button')) return;
    const header = event.target.closest('thead th');
    if (header?.closest('table') === this.table) {
      event.preventDefault();
      const row = this.table.classList.contains('parquet') ? this.cursor.row
        : Number(this.table.tBodies[0].rows[0]?.dataset.index ?? 0);
      const position = { row, column: header.cellIndex };
      this.select({ ...position, row: 0 }, { row: this.rows.length - 1, column: header.cellIndex }, position);
      this.focus(position, true);
      return;
    }
    const cell = this.bodyCell(event.target);
    if (!cell) return;
    event.preventDefault();
    const point = this.position(cell);
    this.select(event.shiftKey && this.anchor ? this.anchor : point, point);
    this.focus(point, true);
    this.pointer = event.pointerId;
    this.table.setPointerCapture(event.pointerId);
  }

  pointerMove(event) {
    if (this.pointer !== event.pointerId) return;
    cancelAnimationFrame(this.dragFrame);
    const viewport = this.table.parentElement;
    const bounds = viewport.getBoundingClientRect();
    const top = this.table.tHead.getBoundingClientRect().bottom;
    const bottom = bounds.top + viewport.clientHeight;
    const left = bounds.left;
    const right = left + viewport.clientWidth;
    const dy = event.clientY < top ? -12 : event.clientY >= bottom ? 12 : 0;
    const dx = event.clientX < left ? -12 : event.clientX >= right ? 12 : 0;
    if (dx || dy) {
      const { scrollTop, scrollLeft } = viewport;
      viewport.scrollBy(dx, dy);
      if (scrollTop !== viewport.scrollTop || scrollLeft !== viewport.scrollLeft) {
        this.dragFrame = requestAnimationFrame(() => this.pointerMove(event));
      }
    }
    const target = document.elementFromPoint(Math.max(left + 1, Math.min(right - 1, event.clientX)),
      Math.max(top + 1, Math.min(bottom - 1, event.clientY)));
    const cell = target && this.bodyCell(target);
    if (!cell || cell === document.activeElement) return;
    const point = this.position(cell);
    this.select(this.anchor, point);
    this.focus(point, true);
  }

  keyDown(event) {
    if (event.altKey) return;
    if (event.ctrlKey || event.metaKey) {
      if (event.shiftKey) return;
      if (event.key === ' ' && this.hasRows && this.table.classList.contains('parquet') &&
          !event.target.closest('button')) {
        event.preventDefault();
        this.select({ ...this.cursor, row: 0 }, { ...this.cursor, row: this.rows.length - 1 }, this.cursor);
      } else if (event.key.toLowerCase() === 'a') {
        event.preventDefault();
        this.selectAll();
      } else if (event.key.toLowerCase() === 'c' && this.range && this.hasRows) {
        event.preventDefault();
        this.copy();
      }
      return;
    }

    if (!this.hasRows || event.target.closest('button')) return;
    if (event.shiftKey && event.key === ' ') {
      event.preventDefault();
      this.select({ row: this.cursor.row, column: 0 }, { row: this.cursor.row, column: this.headers.length - 1 }, this.cursor);
      return;
    }
    const directions = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] };
    const direction = directions[event.key];
    const cell = this.bodyCell(event.target);
    if (!direction || (!cell && event.target !== this.table)) return;
    event.preventDefault();
    const { row, column } = cell ? this.position(cell) : this.cursor;
    const next = {
      row: Math.max(0, Math.min(this.rows.length - 1, row + direction[0])),
      column: Math.max(0, Math.min(this.headers.length - 1, column + direction[1])),
    };
    this.select(event.shiftKey && this.anchor ? this.anchor : next, next);
    this.focus(next, false);
  }
}
