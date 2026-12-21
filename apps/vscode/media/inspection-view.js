class InspectionView {
  constructor({ start, add, save, render, loadColumns, clearError }) {
    this.el = (id) => document.getElementById(id);
    this.render = render;
    this.clearError = clearError;
    this.mode = this.el('profile-kind');
    this.column = this.el('distribution-column');
    this.keys = this.el('key-picker');
    this.keyTrigger = this.el('key-trigger');
    this.left = this.el('compare-left');
    this.right = this.el('compare-right');
    this.compareMode = this.el('compare-kind');
    this.keyButton = this.el('compare-key');
    this.picker = this.el('compare-picker');
    this.choices = this.el('compare-choices');
    this.compareKeys = [];
    this.swap = this.el('compare-swap');
    this.el('compare-add').onclick = add;
    this.mode.onchange = this.column.onchange = this.keys.onchange = () => this.resetProfile();
    this.left.onchange = this.right.onchange = () => this.resetCompare(true);
    this.compareMode.onchange = () => this.resetCompare();
    this.swap.onclick = () => {
      [this.left.value, this.right.value] = [this.right.value, this.left.value];
      this.resetCompare();
    };
    // Clear old checkboxes before the popover becomes interactive, including
    // while the host reads column names for another file.
    this.picker.onbeforetoggle = ({ newState }) => {
      if (newState !== 'open') return;
      // The before file can be different from the current Data preview.
      if (this.file === this.left.value) this.showChoices(Array.from(this.column.options, (o) => o.textContent));
      else {
        this.choices.textContent = ui.loading;
        loadColumns(this.left.value);
      }
    };
    this.choices.onchange = () => {
      this.compareKeys = [...this.choices.querySelectorAll('input:checked')].map((input) => input.value);
      this.resetCompare();
    };
    this.el('clear-compare-keys').onclick = () => {
      this.picker.hidePopover();
      this.resetCompare(true);
    };
    this.el('profile-run').onclick = () => {
      const options = { kind: this.mode.value, column: this.column.selectedIndex, keys: this.indices() };
      start('profile', this.file, options);
    };
    this.el('compare-run').onclick = () => start('compare', this.left.value,
      { kind: this.modeKind, other: this.right.value, keys: this.modeKind === 'diff' ? this.compareKeys : [] });
    for (const pane of ['profile', 'compare']) {
      this.el(pane + '-save').onclick = () => save(pane);
    }
    this.resetProfile();
    this.resetCompare(true);
  }

  get modeKind() {
    return this.compareMode.querySelector('input:checked').value;
  }

  showChoices(names) {
    this.choices.replaceChildren();
    for (const name of names) {
      const label = document.createElement('label');
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.value = name;
      input.checked = this.compareKeys.includes(name);
      label.append(input, name);
      this.choices.append(label);
    }
  }

  setSources(tables) {
    const ids = tables.map(({ id }) => id);
    const previous = new Set(Array.from(this.left.options, (option) => option.value));
    for (const select of [this.left, this.right]) {
      const current = select.value;
      select.replaceChildren(...tables.map(({ label, short, id }) => {
        const option = new Option(short ?? label, id);
        option.title = label;
        return option;
      }));
      if (ids.includes(current)) select.value = current;
    }
    const added = previous.size && ids.find((id) => !previous.has(id));
    if (added && !this.el('compare').hidden) this.right.value = added;
    if (this.right.value === this.left.value) this.right.value = ids.find((id) => id !== this.left.value) ?? '';
    if (this.right.options.length < 2) this.right.add(new Option(ui.addFile, ''));
    if (ids.length === 1) this.right.value = '';
    this.resetProfile();
    this.resetCompare(true);
  }

  setColumns(id, columns) {
    if (id === this.file && this.column.options.length === columns.length &&
      columns.every((item, i) => this.column.options[i].textContent === item.name)) return;
    this.file = id;
    this.column.replaceChildren();
    this.keys.replaceChildren();
    columns.forEach(({ name }, index) => {
      this.column.add(new Option(name, String(index)));
      const label = document.createElement('label');
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.value = index;
      label.append(input, name);
      this.keys.append(label);
    });
    this.resetProfile();
  }

  indices() {
    return [...this.keys.querySelectorAll('input:checked')].map(({ value }) => Number(value));
  }

  resetProfile() {
    const count = this.indices().length;
    this.column.hidden = this.mode.value !== 'distribution';
    this.keyTrigger.hidden = this.mode.value !== 'duplicates';
    this.keyTrigger.textContent = count ? ui.selectedKeys(count) : ui.pickKeys;
    this.clear('profile', this.mode.value === 'duplicates' && !count
      ? ui.pickKeysHint
      : ui.profileHint);
  }

  resetCompare(clearKeys = false) {
    this.clearError();
    if (clearKeys) this.compareKeys = [];
    const label = this.compareKeys.length ? ui.keyColumns + ' · ' + this.compareKeys.join(ui.separator) : ui.compareKey;
    this.el('compare-key-label').textContent = label;
    this.keyButton.title = label;
    this.keyButton.hidden = this.modeKind !== 'diff';
    this.keyButton.classList.toggle('has-keys', this.compareKeys.length > 0);
    for (const select of [this.left, this.right]) select.title = select.selectedOptions[0]?.title ?? '';
    this.clear('compare', !this.right.value ? ui.addFileHint
      : this.left.value === this.right.value ? ui.differentFiles
        : this.modeKind === 'schema' ? ui.schemaHint
          : this.compareKeys.length ? ui.keyHint : ui.diffHint);
  }

  controls(busy) {
    this.busy = busy;
    for (const control of document.querySelectorAll('.inspection-tools :is(button, select, input), #profile-save, #compare-save')) {
      control.disabled = busy;
    }
    this.el('profile-run').disabled = busy || !this.file || (this.mode.value === 'duplicates' && !this.indices().length);
    this.swap.disabled = this.keyButton.disabled = this.el('compare-run').disabled =
      busy || !this.right.value || this.left.value === this.right.value;
    this.right.disabled = busy || !this.right.value;
  }

  clear(pane, hint) {
    this.el(pane + '-output').hidden = true;
    this.el(pane + '-actions').hidden = true;
    this.el(pane + '-saved').textContent = '';
    this.el(pane + '-hint').hidden = !hint;
    this.el(pane + '-hint').textContent = hint ?? '';
    for (const table of this.el(pane + '-output').querySelectorAll('table')) this.render(table.id, [], []);
    this.controls(this.busy);
  }

  show(pane, report) {
    const hint = this.el(pane + '-hint');
    const unpaired = pane === 'compare' && this.modeKind === 'diff' && !report.metrics && !report.incompatible;
    hint.hidden = !report.incompatible && !(unpaired && report.sections.some((s) => s.rows.length));
    hint.textContent = report.incompatible ? ui.incompatible : unpaired ? ui.pairHint : '';
    const summary = this.el(pane + '-summary');
    summary.textContent = report.summary;
    if (report.metrics) {
      summary.replaceChildren(...report.metrics.map(({ kind, label, count }) => {
        const stat = document.createElement('span');
        stat.dataset.kind = kind;
        stat.textContent = label + ' ' + count;
        return stat;
      }));
    }
    const sameSchema = pane === 'compare' && this.modeKind === 'schema' && !report.sections[0].rows.length;
    this.el(pane + '-notes').textContent = sameSchema ? ui.schemaOnly
      : !report.sections.length ? ui.noChanges : report.incompatible ? ui.schemaNote : report.notes;
    this.el(pane + '-output').hidden = false;
    const blocks = this.el(pane + '-output').querySelectorAll(':scope > div');
    for (const [i, block] of blocks.entries()) {
      const section = report.sections[i];
      block.hidden = !section || sameSchema || (unpaired && !section.rows.length);
      if (block.hidden) continue;
      block.dataset.kind = section.kind ?? '';
      const heading = this.el(pane + '-heading-' + i);
      heading.textContent = section.heading;
      heading.hidden = report.title === section.heading;
      const id = pane + '-table-' + i;
      this.el(id).classList.toggle('column-stats', pane === 'profile' && this.mode.value === 'profile');
      this.el(id).parentElement.scrollLeft = 0;
      this.el(id).setAttribute('aria-label', section.heading);
      this.render(id, section.columns, section.rows, section.types);
      this.el(pane + '-empty-' + i).hidden = section.rows.length > 0;
    }
    this.el(pane + '-actions').hidden = false;
  }
}
