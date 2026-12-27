/* global ui */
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
    this.wide = Boolean(values.length && this.table.classList.contains('parquet') &&
      this.table.tHead.rows[0].cells.length >= 128);
    this.columns = undefined;
    this.windowStart = undefined;
    this.keep = undefined;
    this.viewport.classList.toggle('virtual', this.virtual);
    this.heights = Array(values.length).fill(29);
    this.width = 0;
    if (this.body) this.render();
  }

  setModes(modes) {
    this.modes = modes;
    this.compact = modes.length > 0 && modes.every(Boolean);
  }

  isCompact(column) {
    return this.modes?.[column] ?? false;
  }

  cellText(value, column) {
    const text = value ?? 'NULL';
    return this.isCompact(column) ? text.replace(/\r\n?|[\n\u2028\u2029]/g, ' ') : text;
  }

  reflow(modes, cursor) {
    const changes = modes.flatMap((mode, i) => mode === this.isCompact(i) ? [] : [i]);
    if (!changes.length) return changes;
    this.relayout(cursor, (rows, anchor) => {
      // Only explicit line breaks change the intrinsic text width. Long
      // unbroken answers already use the same 32rem limit in both modes.
      const changed = new Set(changes.filter(i =>
        this.values.some(row => /[\r\n\u2028\u2029]/.test(row[i]))));
      this.setModes(modes);
      if (!rows.length) return;
      // A mode change can add or remove offscreen height contributors.
      // Rebuild the anchor in the new column window before measuring it.
      if (changed.size && (this.virtual || this.wide)) this.sizeColumns(changed);
      const previous = this.columns;
      if (this.wide) {
        this.windowStart = undefined;
        this.updateWindow(true);
      }
      if (this.columns !== previous) {
        rows.length = 0;
        if (this.virtual && anchor) {
          const replacement = this.createRow(Number(anchor.dataset.index));
          this.body.append(replacement);
          rows.push(replacement);
          return replacement;
        }
        return;
      }
      // A 4,000-unit preview can fill the viewport on its own. Measure the
      // anchor row first, then let render() mount only the neighbours needed.
      if (!this.compact && this.virtual && anchor && this.shortened?.[anchor.dataset.index]) {
        for (const row of rows) if (row !== anchor) row.remove();
        rows.splice(0, rows.length, anchor);
      }
      for (const row of rows) {
        const values = this.values[row.dataset.index];
        for (const i of changes) {
          const cell = this.cellAt(row, i);
          if (!cell) continue;
          cell.classList.toggle('single-line', modes[i]);
          if (changed.has(i)) cell.textContent = this.cellText(values[i], i);
        }
      }
    });
    return changes;
  }

  setWidth(cell, width) {
    cell.classList.toggle('manual-width', Boolean(width));
    cell.style.setProperty('--column-width', width ? width + 'px' : '');
    cell.style.minWidth = '';
  }

  relayout(cursor, change) {
    const rows = Array.from(this.body.rows);
    const view = this.viewport;
    const left = view.scrollLeft;
    const top = this.table.tHead.getBoundingClientRect().bottom;
    const bottom = Math.min(innerHeight, view.getBoundingClientRect().bottom);
    const visible = rows.filter(row => {
      const rect = row.getBoundingClientRect();
      return rect.bottom > top && rect.top < bottom;
    });
    let anchor = visible.find(row => Number(row.dataset.index) === cursor) ?? visible[0];
    const offset = anchor ? anchor.getBoundingClientRect().top - top : 0;
    anchor = change(rows, anchor) ?? anchor;
    if (this.virtual && rows.length) {
      this.heights.fill(29);
      for (const row of rows) this.heights[row.dataset.index] = row.getBoundingClientRect().height;
      const start = Number(rows[0].dataset.index);
      const before = start * 29;
      this.setSpacers(before, start + rows.length);
      if (anchor) {
        const rect = anchor.getBoundingClientRect();
        const target = offset <= -rect.height ? 0 : offset;
        view.scrollTop += rect.top - this.table.tHead.getBoundingClientRect().bottom - target;
        // A newly mounted predecessor may be much taller than the estimate.
        // Compensate after measurement, without changing the logical cursor.
        if (start > 0) {
          this.render();
          if (anchor.isConnected) {
            view.scrollTop += anchor.getBoundingClientRect().top
              - this.table.tHead.getBoundingClientRect().bottom - target;
          }
        }
      }
    }
    view.scrollLeft = left;
    this.render();
  }

  sizeColumns(changed) {
    // Width must not depend on which rows happen to be mounted.
    const style = getComputedStyle(this.table);
    const context = document.createElement('canvas').getContext('2d');
    context.font = style.fontSize + ' ' + style.getPropertyValue('--vscode-editor-font-family');
    const limit = 32 * parseFloat(getComputedStyle(document.documentElement).fontSize);
    if (this.wide && !changed) this.keep = new Set();
    const widths = Array(this.table.tHead.rows[0].cells.length).fill(0);
    if (this.manual?.size) {
      for (const index of this.manual.keys()) widths[index] = limit;
    }
    for (const values of this.values) {
      values.forEach((value, index) => {
        if ((changed && !changed.has(index)) || widths[index] >= limit) return;
        // Keep every cell that may determine a wrapped row's height, even
        // when the user scrolls horizontally away from that column.
        if (this.wide && value && /[\t\r\n\u2028\u2029]/.test(value)) this.keep.add(index);
        const lines = this.isCompact(index) ? [this.cellText(value, index)] : (value ?? 'NULL').split(/\r?\n/);
        for (const line of lines) {
          widths[index] = Math.max(widths[index], Math.ceil(context.measureText(line).width));
        }
      });
    }
    widths.forEach((width, index) => {
      if (changed && !changed.has(index)) return;
      if (this.wide && width + 1 >= limit) this.keep.add(index);
      if (this.manual?.has(index)) return;
      this.table.tHead.rows[0].cells[index].style.minWidth = Math.min(width + 1, limit) + 'px';
    });
  }

  // The complete header defines the table geometry and keeps every menu
  // accessible. Body cells use logical column numbers, never spacer offsets.
  updateWindow(preserveIfSame = false) {
    const width = this.viewport.clientWidth;
    const left = this.viewport.scrollLeft;
    const distance = this.windowStart !== undefined && this.windowWidth === width
      ? Math.abs(this.windowStart - left) : Infinity;
    if (distance < width / 2) return;
    // Keep full rebuilds for jumps, edits, resizes and column mode changes.
    const overlap = distance < width;
    this.windowWidth = width;
    this.windowStart = left;
    const headers = this.table.tHead.rows[0].cells;
    const origin = this.viewport.getBoundingClientRect().left;
    const columns = [];
    for (let i = 0; i < headers.length; i++) {
      const rect = headers[i].getBoundingClientRect();
      if ((!this.isCompact(i) && this.keep.has(i)) ||
          (rect.right >= origin - width && rect.left <= origin + 2 * width)) {
        columns.push(i);
      }
    }
    const previous = this.columns;
    if ((overlap || preserveIfSame) && columns.length === previous?.length &&
        columns.every((column, i) => column === previous[i])) return;
    this.columns = columns;
    const active = document.activeElement;
    const focused = this.body.contains(active)
      ? { row: active.parentElement.dataset.index, column: this.columnOf(active) } : undefined;
    if (focused) this.table.focus({ preventScroll: true });
    if (overlap) this.shiftColumns(previous, columns);
    else this.body.replaceChildren();
    return focused;
  }

  // A small horizontal step can leave hundreds of height-defining cells
  // unchanged on either side. Only replace the interval between them.
  shiftColumns(previous, columns) {
    let prefix = 0, suffix = 0;
    const common = Math.min(previous.length, columns.length);
    while (prefix < common && previous[prefix] === columns[prefix]) prefix++;
    while (suffix < common - prefix && previous.at(-1 - suffix) === columns.at(-1 - suffix)) suffix++;
    // Include the first shared cell on the right so its preceding spacer
    // is recalculated by the same code that builds a new row.
    const next = prefix ? columns[prefix - 1] + 1 : 0;
    const changed = columns.slice(prefix, columns.length - suffix + 1);
    for (const row of this.body.rows) {
      const start = prefix ? this.cellAt(row, next - 1).cellIndex + 1 : 0;
      const end = suffix ? this.cellAt(row, columns.at(-suffix)).cellIndex + 1 : row.cells.length;
      for (let i = end - 1; i >= start; i--) row.deleteCell(i);
      this.insertCells(row, Number(row.dataset.index), changed, next, start);
    }
  }

  columnOf(cell) {
    return this.wide && cell.tagName === 'TD' ? Number(cell.getAttribute('aria-colindex')) - 1 : cell.cellIndex;
  }

  cellAt(row, column) {
    return this.wide ? row.querySelector(`[aria-colindex="${column + 1}"]`) : row.cells[column];
  }

  createRow(index) {
    const row = document.createElement('tr');
    row.dataset.index = index;
    row.setAttribute('aria-rowindex', index + 2);
    this.insertCells(row, index, this.columns ?? this.values[index].keys());
    return row;
  }

  insertCells(row, index, columns, next = 0, position = 0) {
    const headers = this.table.tHead.rows[0].cells;
    const statistics = this.table.classList.contains('column-stats');
    for (const column of columns) {
      // HTML caps colSpan at 1000. Trailing cells need no spacer as the
      // complete header already reaches the end of the table.
      while (next < column) {
        const gap = row.insertCell(position++);
        gap.colSpan = Math.min(1000, column - next);
        gap.setAttribute('aria-hidden', 'true');
        next += gap.colSpan;
      }
      next = column + 1;
      const value = this.values[index][column];
      const cell = row.insertCell(position++);
      if (this.manual?.size && this.manual.has(column)) this.setWidth(cell, this.manual.get(column));
      if (this.wide) cell.setAttribute('aria-colindex', column + 1);
      if (this.isCompact(column)) cell.classList.add('single-line');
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
      } else cell.textContent = this.cellText(value, column);
      if (value === null) cell.classList.add('null');
      if (this.shortened?.[index]?.[column]) {
        cell.classList.add('shortened');
        cell.title = ui.shortenedCell;
        cell.setAttribute('aria-label', ui.shortenedCell + ' ' + value);
      }
    }
  }

  setSpacers(before, end) {
    let after = 0;
    for (let i = end; i < this.values.length; i++) after += this.heights[i];
    // Avoid invalidating inherited styles on every cell when the spacers move.
    this.body.dataset.before = before;
    this.body.dataset.after = after;
  }

  render(revealIndex = 0) {
    if (!this.body || !this.viewport.clientWidth) return;
    if (this.width !== this.viewport.clientWidth) {
      if (!this.width && (this.virtual || this.wide)) this.sizeColumns();
      this.width = this.viewport.clientWidth;
    }
    const top = this.viewport.scrollTop;
    const bottom = top + this.viewport.clientHeight;
    const focused = this.wide && this.updateWindow();
    let start = 0;
    let end = this.values.length;
    let before = 0;
    if (this.virtual) {
      while (start < end && before + this.heights[start] < top - 120) before += this.heights[start++];
      let offset = before;
      end = start;
      while (end < this.values.length && offset < bottom + 120) offset += this.heights[end++];
    }
    // Preserve focused cells and pointer capture while the window slides.
    for (const row of Array.from(this.body.rows)) {
      const index = Number(row.dataset.index);
      if (index < start || index >= end) {
        if (row.contains(document.activeElement)) this.table.focus({ preventScroll: true });
        row.remove();
      }
    }
    // Wrapped rows can be much taller than the estimate. For wide tables
    // check coverage once halfway through the batch, or sooner for a long
    // preview. Only stop on actual coverage, never on an estimated height.
    const halfway = this.wide && this.keep.size ? start + Math.floor((end - start - 1) / 2) : -1;
    let measuredEnd;
    for (let i = start; i < end; i++) {
      const row = this.body.rows[i - start];
      if (!row || Number(row.dataset.index) !== i) this.body.insertBefore(this.createRow(i), row ?? null);
      // Never drop an existing row or stop short of a keyboard target.
      if (!row && this.virtual && !this.compact && measuredEnd === undefined && i >= revealIndex &&
          i + 1 < end && (this.shortened?.[i] || i === halfway)) {
        // Lay out the spacers with the rows. If this batch fills the view,
        // reading the individual heights below needs no second layout.
        measuredEnd = i + 1;
        this.setSpacers(before, measuredEnd);
        const rows = this.body.rows;
        const height = rows[i - start].getBoundingClientRect().bottom - rows[0].getBoundingClientRect().top;
        if (before + height >= bottom + 120) end = measuredEnd;
      }
    }
    if (this.virtual) {
      if (end !== measuredEnd) this.setSpacers(before, end);
      for (const row of this.body.rows) this.heights[row.dataset.index] = row.getBoundingClientRect().height;
    }
    this.onRender();
    // scrollIntoView can shift the window after keyboard focus was set.
    if (focused) {
      const row = this.body.querySelector(`tr[data-index="${focused.row}"]`);
      if (row) this.cellAt(row, focused.column)?.focus({ preventScroll: true });
    }
  }

  reveal(index, column) {
    if (this.wide && column !== undefined && !this.columns?.includes(column)) {
      const header = this.table.tHead.rows[0].cells[column];
      this.viewport.scrollLeft += header.getBoundingClientRect().left - this.viewport.getBoundingClientRect().left;
      this.windowStart = undefined;
      this.render(index);
    }
    let row = this.body.querySelector(`tr[data-index="${index}"]`);
    if (!row && this.virtual) {
      this.viewport.scrollTop = this.heights.slice(0, index).reduce((sum, height) => sum + height, 0);
      this.render(index);
      row = this.body.querySelector(`tr[data-index="${index}"]`);
    }
    return row;
  }
}
