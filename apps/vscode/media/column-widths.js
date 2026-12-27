/* global element, ui */
class ColumnWidths {
  constructor(selection, menu, blocked) {
    this.selection = selection;
    this.menu = menu;
    this.blocked = blocked;
    this.input = element('column-width');
    this.reset = element('reset-width');
    this.guide = element('width-guide');
    const table = selection.table;
    // Capture before the grid treats a header press as a column selection.
    table.addEventListener('pointerdown', event => {
      if (!event.target.classList.contains('width-grip')) return;
      event.stopPropagation();
      if (event.button || this.drag || blocked()) return;
      event.preventDefault();
      const header = event.target.parentElement;
      const rect = header.getBoundingClientRect();
      this.drag = { header, target: event.target, id: event.pointerId, x: event.clientX,
        width: rect.width, left: rect.left, min: this.minimum(header) };
      event.target.setPointerCapture(event.pointerId);
      const view = table.parentElement.getBoundingClientRect();
      this.guide.style.top = Math.max(0, rect.top) + 'px';
      this.guide.style.bottom = Math.max(0, innerHeight - view.bottom) + 'px';
      this.move(event);
    }, true);
    table.addEventListener('pointermove', event => this.move(event));
    table.addEventListener('pointerup', event => {
      if (event.pointerId !== this.drag?.id) return;
      this.move(event);
      const { header, x, next } = this.drag;
      this.cancel();
      if (Math.abs(event.clientX - x) >= 2) this.commit(header, next);
    });
    for (const type of ['lostpointercapture', 'pointercancel']) {
      table.addEventListener(type, event => {
        if (this.drag?.id === event.pointerId) this.cancel();
      });
    }
    window.addEventListener('blur', () => this.cancel());
    window.addEventListener('resize', () => this.cancel());
    document.addEventListener('visibilitychange', () => this.cancel());
    document.addEventListener('keydown', event => {
      if (this.drag && event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        this.cancel();
      }
    }, true);
    table.addEventListener('dblclick', event => {
      if (event.target.classList.contains('width-grip')) this.commit(event.target.parentElement);
    });
    this.input.oninput = () => this.error('');
    this.input.onkeydown = event => {
      if (event.key === 'Enter' && !event.isComposing) {
        event.preventDefault();
        this.apply();
      }
    };
    element('apply-width').onclick = () => this.apply();
    this.reset.onclick = () => this.apply(true);
  }

  prepare(widths) {
    this.cancel();
    this.headerCell = undefined;
    const { body } = this.selection;
    body.manual = widths;
    body.table.classList.toggle('sized', Boolean(widths?.size));
  }

  header(cell, index) {
    if (!this.selection.body.manual) return;
    const grip = document.createElement('span');
    grip.className = 'width-grip';
    grip.title = ui.resizeColumn;
    grip.setAttribute('aria-hidden', 'true');
    cell.append(grip);
    const width = this.selection.body.manual.get(index);
    if (width) this.selection.body.setWidth(cell, width);
  }

  minimum(header) {
    return Math.max(64, Math.ceil(header.querySelector('button').getBoundingClientRect().width + 24));
  }

  open(header) {
    const controls = element('width-controls');
    controls.open = false;
    controls.hidden = !this.selection.body.manual;
    if (!this.selection.body.manual) return;
    this.headerCell = header;
    const current = Math.round(header.getBoundingClientRect().width);
    this.input.min = this.minimum(header);
    this.input.value = current;
    this.reset.disabled = !this.selection.body.manual.has(header.cellIndex);
    element('width-current').textContent = current + ' px';
    element('width-hint').textContent = ui.widthHint(this.input.min, this.input.max);
    this.error('');
  }

  error(message) {
    element('width-error').textContent = message;
    this.input.setAttribute('aria-invalid', String(Boolean(message)));
  }

  apply(reset = false) {
    if (!reset && !this.input.validity.valid) {
      this.error(ui.widthError(this.input.min, this.input.max));
      this.input.focus();
      return;
    }
    this.menu.hidePopover();
    this.commit(this.headerCell, reset ? undefined : this.input.valueAsNumber);
    this.headerCell.querySelector('button').focus({ preventScroll: true });
  }

  move(event) {
    const drag = this.drag;
    if (!drag || event.pointerId !== drag.id) return;
    drag.next = Math.max(drag.min, Math.min(Number(this.input.max),
      Math.round(drag.width + event.clientX - drag.x)));
    const x = drag.left + drag.next;
    this.guide.classList.toggle('right-edge', x > innerWidth - 90);
    this.guide.style.left = Math.max(0, Math.min(innerWidth, x)) + 'px';
    this.guide.textContent = drag.next + ' px';
    this.guide.hidden = false;
  }

  cancel() {
    if (!this.drag) return;
    const { target, id } = this.drag;
    this.drag = undefined;
    this.guide.hidden = true;
    if (target.hasPointerCapture(id)) target.releasePointerCapture(id);
  }

  commit(header, width) {
    const { body, cursor } = this.selection;
    const index = header.cellIndex;
    if (!header.isConnected || this.blocked() || body.manual.get(index) === width) return;
    body.relayout(cursor.row, rows => {
      if (width) body.manual.set(index, width);
      else body.manual.delete(index);
      body.table.classList.toggle('sized', body.manual.size > 0);
      body.setWidth(header, width);
      for (const row of rows) {
        const cell = body.cellAt(row, index);
        if (cell) body.setWidth(cell, width);
      }
      if (!width && (body.virtual || body.wide)) {
        body.keep?.delete(index);
        body.sizeColumns(new Set([index]));
      }
      if (body.wide) {
        if (width) body.keep.add(index);
        body.windowStart = undefined;
      }
    });
  }
}
