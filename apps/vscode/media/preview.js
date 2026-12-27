/* global filterValues, CellDetails, ColumnWidths, CellEditor, messagesFor, acquireVsCodeApi, TableSelection, ColumnCompletion, SqlEditor, AgentSettings, SqlRequest, SourceMenu, InspectionView, SqlHints */
const ui = messagesFor(document.documentElement.lang);
const vscode = acquireVsCodeApi();
const element = (id) => document.getElementById(id);
const status = element('status');
const cancel = element('cancel');
const retry = element('retry');
const run = element('run');
const exportCsv = element('export-csv');
const sqlFeedback = element('sql-feedback');
const protectFormulas = element('protect-formulas');
const exportStatus = element('export-status');
let exporting = false;
const query = element('query');
const editor = new SqlEditor(query, element('highlight'), element('history-menu'), element('history-trigger'));
const agentSettings = new AgentSettings(ui, (message) => vscode.postMessage(message));
const sqlRequest = new SqlRequest(ui, (message) => vscode.postMessage(message), query);
sqlRequest.open.onclick = () => sqlRequest.show(data?.columns);
const sqlTarget = element('sql-target');
const hints = new SqlHints(query, sqlTarget, (message) => vscode.postMessage(message), ui.followSql);
const completion = new ColumnCompletion(query, element('highlight'), vscode, hints, syncSql);
let sqlFile;
let renderedSample;
run.title = ui.runHint(navigator.platform.startsWith('Mac') ? '⌘' : 'Ctrl');
const tabs = [...document.querySelectorAll('header [role="tab"]')];
const sqlViews = [...element('sql-views').querySelectorAll('[role="tab"]')];
const sourceVisible = () => !element('sql-source-panel').hidden;
const copyActions = element('copy-actions');
const copyTarget = element('copy-target');
const copyStatus = element('copy-status');
const copyTrigger = element('copy-menu-trigger');
const copyMenu = element('copy-menu');
element('copy-shortcut').textContent = navigator.platform.startsWith('Mac') ? '⌘C' : 'Ctrl+C';
const focusedTables = new Map();
const tables = new Map([...document.querySelectorAll('table')].map((table) => [table.id,
  new TableSelection(table, updateCopyActions, (rows, partial) => {
    copyStatus.textContent = '';
    vscode.postMessage({ type: 'copy-table', rows, partial, protectFormulas: protectFormulas.checked });
  }),
]));
const details = new CellDetails(tables.get('preview'));
const edits = new CellEditor(tables.get('preview'), updateControls, (changes) => send('save-edits', changes));
const wrap = element('wrap-cells');
const clip = element('clip-cells');
const displayAll = element('display-all');
const displayMenu = element('display-menu');
const displaySettings = new Map();
function displayModes(setting) {
  return data.columns.map((_, index) => setting.compact !== setting.exceptions.has(index));
}

function showMode(icon, name, compact) {
  icon.classList.toggle('clip', compact);
  icon.title = name + ' · ' + (compact ? ui.clipCells : ui.wrapCells);
  icon.setAttribute('aria-label', icon.title);
}

function syncDisplay() {
  const selection = tables.get('preview');
  const selected = data && !data.csv && selection.hasRows && selection.range;
  const index = selection.cursor?.column;
  const target = element('display-column');
  const name = selected ? data.columns[index]?.name ?? '' : '';
  if (target.textContent !== name) target.textContent = target.title = name;
  const compact = selection.body.isCompact(index);
  wrap.setAttribute('aria-pressed', String(Boolean(selected && !compact)));
  clip.setAttribute('aria-pressed', String(Boolean(selected && compact)));
  wrap.disabled = clip.disabled = displayAll.disabled = !selected || Boolean(pending) || exporting || editingSources;
  if (displayAll.disabled && displayMenu.matches(':popover-open')) displayMenu.hidePopover();
}

function applyDisplay(compact, all) {
  if (displayAll.disabled) return;
  if (all) displayMenu.hidePopover();
  const selection = tables.get('preview');
  const setting = displaySettings.get(sources.preview.value);
  const source = selection.cursor.column;
  if (all) {
    setting.compact = compact;
    setting.exceptions.clear();
  } else if (compact === setting.compact) setting.exceptions.delete(source);
  else setting.exceptions.add(source);
  const modes = displayModes(setting);
  const changed = selection.body.reflow(modes, selection.cursor.row);
  for (const i of changed) {
    const header = selection.headers[i];
    showMode(header.querySelector('.mode-icon'), header.textContent, modes[i]);
  }
  syncDisplay();
  selection.focus(selection.cursor, true);
}

wrap.onclick = () => applyDisplay(false, false);
clip.onclick = () => applyDisplay(true, false);
element('wrap-all').onclick = () => applyDisplay(false, true);
element('clip-all').onclick = () => applyDisplay(true, true);

element('preview').addEventListener('keydown', event => {
  if (event.defaultPrevented || event.isComposing || !data || data.csv ||
      document.querySelector('dialog[open], :popover-open')) return;
  const selection = tables.get('preview');
  if (event.altKey && event.key === 'ArrowUp' && !wrap.disabled) {
    event.preventDefault();
    (selection.body.isCompact(selection.cursor.column) ? clip : wrap).focus();
  } else if (event.key === 'Escape' && details.panel.hidden && selection.range) {
    event.preventDefault();
    selection.anchor = selection.range = undefined;
    selection.paint();
    updateCopyActions(selection);
  }
});

let data;
let dataFailure;
let view = { filters: [] };
const columnMenu = element('column-menu');
const widths = new ColumnWidths(tables.get('preview'), columnMenu, () => Boolean(pending) || edits.dialog.open);
const operator = element('operator');
const filterValue = element('filter-value');
const filterList = element('filter-values');
const filterPattern = element('filter-pattern');
const filterError = element('filter-error');
let column;
let metadata;
let currentTab = 'data';
let pending;
let editingSources = false;
const sources = new SourceMenu(query, (action, id, options) => {
  if (pending || exporting || editingSources) return;
  editingSources = true;
  updateControls();
  vscode.postMessage({ type: 'edit-sources', action, id, options });
});

const csvOptions = element('csv-options');
const encoding = element('csv-encoding');
const sqlEncoding = element('sql-encoding');
const convert = element('convert');
const convertDialog = element('convert-dialog');
const convertEncoding = element('convert-encoding');
const delimiter = element('csv-delimiter');
const header = element('csv-header');
const allText = element('csv-text');
const selectedFile = () => currentTab === 'sql' && sqlFile ? sqlFile.id : sources.preview.value;
csvOptions.onchange = () => sources.edit('configure-csv', selectedFile(), {
  encoding: encoding.value, delimiter: delimiter.value, header: header.checked, allText: allText.checked,
});

function updateSourceControls() {
  const csv = sources.csvById.get(selectedFile());
  sources.preview.hidden = currentTab === 'compare' || currentTab === 'sql' || (!sources.workspace && sources.count < 2);
  element('sql-source-label').hidden = sqlTarget.hidden = currentTab !== 'sql' || sources.count < 2;
  csvOptions.hidden = !csv || !['data', 'sql'].includes(currentTab);
  element('parquet-details').hidden = Boolean(csv);
  if (!csv) return;
  encoding.value = csv.encoding;
  delimiter.value = csv.delimiter;
  header.checked = csv.header;
  allText.checked = csv.allText;
  element('csv-mode').textContent = csv.allText ? '' : currentTab === 'data' ? ui.csvEditMode : ui.csvInfer;
}

let savingPane;
const inspections = new InspectionView({
  start: (pane, id, options) => send('inspect', { pane, id, options }),
  loadColumns: (id) => send('compare-columns', id),
  clearError: () => {
    if (status.dataset.compareError) readyStatus();
  },
  add: () => sources.change('add'),
  save: (pane) => {
    savingPane = pane;
    exporting = true;
    element(pane + '-saved').textContent = '';
    updateControls();
    vscode.postMessage({ type: 'save-report', pane });
  },
  render: renderTable,
});

const { integer } = ui;
const errors = {
  'null-key-left': ui.nullKey(ui.before),
  'null-key-right': ui.nullKey(ui.after),
  'duplicate-key-left': ui.duplicateKey(ui.before),
  'duplicate-key-right': ui.duplicateKey(ui.after),
  'same-source': ui.differentFiles,
  inspection: ui.checkInspection,
  column: ui.checkColumn,
  'filter-regex': ui.regexInvalid,
  'local-file': ui.openLocal,
  'csv-options': ui.csvInvalid,
  'cp932-input': ui.cp932Input,
  'cp932-output': ui.cp932Output,
  'cp932-size': ui.cp932Size,
  'convert-schema': ui.convertSchema,
  'convert-character': ui.convertCharacter,
  'convert-record': ui.convertRecord,
  'csv-edit-mode': ui.csvEditMode,
  'csv-layout': ui.csvLayout,
  'edit-schema': ui.editSchema,
  exists: ui.exists,
  'file-pattern': ui.filePattern,
  'sql-syntax': ui.syntax,
  'sql-policy': ui.policy,
  'schema-mismatch': ui.mismatch,
  'source-changed': ui.replaced,
  snapshot: ui.snapshot,
  'private-storage': ui.privateStorage,
  'storage-full': ui.storageFull,
  'save-location': ui.saveLocation,
  'duplicate-file': ui.duplicate,
  'unknown-source': ui.unknown,
  'table-name': ui.tableName,
  timeout: ui.timeout,
};

function editSaveError(code) {
  if (code === 'cp932-output') return ui.cp932EditOutput;
  if (code === 'timeout') return ui.editTimeout;
  if (code === 'edit-size') return data?.csv ? ui.csvEditFileSize : ui.editSize;
  if (code === 'edit-value') return data?.csv ? ui.csvEditInvalid : ui.editInvalid;
  return errors[code] ?? (data?.csv ? ui.csvEditFailed : ui.editFailed);
}

const numericType = /^(?:U?(?:TINYINT|SMALLINT|INTEGER|BIGINT|HUGEINT)|FLOAT|DOUBLE|BIGNUM|DECIMAL(?:\(\d+,\s*\d+\))?)$/;

function renderTable(id, columns, rows, types = []) {
  const table = element(id);
  if (activeTable() === tables.get(id)) copyStatus.textContent = '';
  if (id === 'preview') widths.cancel();
  table.replaceChildren();
  if (!columns.length) {
    tables.get(id).reset();
    return;
  }
  const heading = table.createTHead().insertRow();
  for (const name of columns) {
    const cell = document.createElement('th');
    cell.scope = 'col';
    if (numericType.test(types[heading.cells.length])) cell.classList.add('numeric');
    cell.textContent = name;
    if (id === 'preview') {
      const selection = tables.get(id);
      const i = heading.cells.length;
      if (!data.csv) {
        const label = document.createElement('span');
        label.className = 'column-name';
        label.append(cell.firstChild);
        cell.append(label);
        const icon = document.createElement('span');
        icon.className = 'mode-icon';
        icon.setAttribute('role', 'img');
        showMode(icon, name, selection.body.isCompact(i));
        cell.append(icon);
      }
      addColumnMenu(cell, i);
    }
    if (id === 'sql-source') {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = name;
      button.title = ui.insertField(name);
      button.onmousedown = (event) => event.preventDefault();
      button.onclick = () => completion.insertColumn(name);
      cell.replaceChildren(button);
    }
    heading.append(cell);
  }
  table.createTBody();
  tables.get(id).reset(rows.map((row) => row.map((value) =>
    value === null ? null : typeof value === 'object' ? JSON.stringify(value) : String(value))));
}

function addColumnMenu(cell, index) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'column-options';
  button.popoverTargetElement = columnMenu;
  const sorted = view.sort?.column === index;
  const filter = view.filters.find((item) => item.column === index);
  const title = [cell.textContent, ui.sortFilter];
  if (sorted) {
    cell.setAttribute('aria-sort', view.sort.direction === 'asc' ? 'ascending' : 'descending');
    button.dataset.direction = view.sort.direction;
  }
  if (filter) {
    button.classList.add('filtered');
    const list = filterValues(filter.op, filter.value);
    title.push(Array.from(operator.options).find(item => item.value === filter.op).text,
      list ? ui.filterCount(list.items.length, list.limit) : filter.value);
  }
  button.title = title.join(' ');
  button.setAttribute('aria-label', button.title);
  button.onclick = () => {
    column = index;
    widths.open(cell);
    for (const option of [element('multi-options'), element('regex-option')]) {
      option.hidden = option.disabled = Boolean(data.csv);
    }
    for (const control of columnMenu.querySelectorAll('.sort-options button, #operator, #filter-value, #filter-pattern, #filter-values')) {
      control.disabled = edits.active;
    }
    element('column-name').textContent = data.columns[index].name;
    for (const option of columnMenu.querySelectorAll('[data-sort]')) {
      option.setAttribute('aria-pressed', String(sorted && option.dataset.sort === view.sort.direction));
      if (!option.dataset.sort) option.disabled = edits.active || !sorted;
    }
    operator.value = filter?.op ?? 'contains';
    const multiple = filterValues(operator.value, filter?.value);
    filterValue.value = multiple || operator.value === 'regex' ? '' : filter?.value ?? '';
    filterList.value = multiple ? filter.value : '';
    filterPattern.value = operator.value === 'regex' ? filter.value : '';
    element('clear-filter').disabled = edits.active || !filter;
    updateFilter();
  };
  cell.append(button);
  widths.header(cell, index);
}

function updateFilter() {
  const list = filterValues(operator.value, filterList.value);
  const regex = operator.value === 'regex';
  const invalidPattern = regex && (filterPattern.value.length > 512 || filterPattern.value.includes('\0'));
  filterValue.hidden = Boolean(list) || regex || ['null', 'present'].includes(operator.value);
  element('multi-filter').hidden = !list;
  element('regex-filter').hidden = !regex;
  filterError.textContent = invalidPattern ? ui.regexLength : '';
  filterPattern.setAttribute('aria-invalid', String(invalidPattern));
  if (list) {
    element('filter-count').textContent = list.error === 'total' ? '' : ui.filterCount(list.items.length, list.limit);
    filterError.textContent = list.error ? ui.filterListError(list.error, list.line, list.limit) : '';
    filterList.setAttribute('aria-invalid', String(Boolean(list.error)));
  }
  element('apply-filter').disabled = edits.active || Boolean(list?.error) ||
    (regex && (invalidPattern || !filterPattern.value)) ||
    (!filterValue.hidden && !filterValue.value && !['eq', 'ne'].includes(operator.value));
}

function changeView(next) {
  columnMenu.hidePopover();
  send('data', '0', next);
}

for (const button of columnMenu.querySelectorAll('[data-sort]')) {
  button.onclick = () => changeView({ ...view, sort: button.dataset.sort ? { column, direction: button.dataset.sort } : null });
}
operator.onchange = updateFilter;
filterValue.oninput = filterList.oninput = filterPattern.oninput = updateFilter;
// Single-line inputs silently join pasted lines. Check the original text first.
filterPattern.onpaste = (event) => {
  const text = event.clipboardData.getData('text/plain');
  if (!/[\r\n]/.test(text)) return;
  event.preventDefault();
  const pattern = text.replace(/(?:\r\n?|\n)$/, '');
  if (/[\r\n]/.test(pattern)) {
    filterError.textContent = ui.regexLine;
    filterPattern.setAttribute('aria-invalid', 'true');
    element('apply-filter').disabled = true;
    return;
  }
  filterPattern.setRangeText(pattern, filterPattern.selectionStart, filterPattern.selectionEnd, 'end');
  updateFilter();
};
filterValue.onkeydown = filterPattern.onkeydown = (event) => {
  if (event.key === 'Enter' && !event.isComposing) element('apply-filter').click();
};
function setFilter(apply) {
  const filters = view.filters.filter((item) => item.column !== column);
  const input = operator.value === 'regex' ? filterPattern : !element('multi-filter').hidden ? filterList : undefined;
  const value = input ? input.value : filterValue.hidden ? '' : filterValue.value;
  const draft = { column, op: operator.value, value };
  if (apply) filters.push(draft);
  send('data', '0', { ...view, filters }, apply && input ? draft : undefined);
}
element('apply-filter').onclick = () => setFilter(true);
element('clear-filter').onclick = () => setFilter(false);
element('clear-view').onclick = () => changeView({ filters: [] });

function activeTable() {
  if (currentTab === 'sql') {
    const visible = tables.get(sourceVisible() ? 'sql-source' : 'sql-result');
    return visible.available ? visible : undefined;
  }
  const focused = focusedTables.get(currentTab);
  if (focused?.available) return focused;
  return Array.from(element(currentTab).querySelectorAll('table'), (table) => tables.get(table.id))
    .find((selection) => selection.available);
}

function updateCopyActions(focused) {
  if (!focused || focused === tables.get('preview')) {
    details.sync();
    syncDisplay();
  }
  if (focused) {
    const tab = focused.table.closest('[role="tabpanel"]').id;
    if (focusedTables.get(tab) !== focused) copyStatus.textContent = '';
    focusedTables.set(tab, focused);
  }
  const selection = activeTable();
  copyActions.hidden = !selection;
  copyActions.parentElement.hidden = !selection && !(currentTab === 'compare' && !element('compare-output').hidden);
  if (!selection) {
    copyMenu.hidePopover();
    return;
  }
  copyActions.setAttribute('aria-label', ui.copyLabel(selection.label));
  copyTarget.textContent = selection.label;
  element('copy-selection').disabled = !selection.range || !selection.hasRows;
  element('copy-headers').disabled = !selection.range;
  element('copy-columns').disabled = !selection.range || !selection.hasRows;
}

function setStatus(state, text) {
  retry.hidden = true;
  delete status.dataset.compareError;
  delete status.dataset.sqlNotice;
  status.dataset.state = state;
  status.textContent = text;
  cancel.hidden = state !== 'loading';
}

function updateRequestButton() {
  // Only the original table has a stable name unrelated to the filename.
  sqlRequest.open.hidden = !sqlRequest.enabled || sources.workspace || sources.count !== 1;
  sqlRequest.open.disabled = sqlRequest.open.hidden || !data || sources.trigger.disabled;
}

function updateControls() {
  details.sync();
  for (const [id, page] of [['data', data], ['metadata', metadata]]) {
    element(`${id}-previous`).disabled = Boolean(pending) || !page?.hasPrevious;
    element(`${id}-next`).disabled = Boolean(pending) || !page?.hasNext;
  }
  edits.controls(data, Boolean(pending) || exporting || editingSources);
  syncDisplay();
  const converting = pending?.type === 'convert';
  convert.hidden = !data || edits.active;
  convert.disabled = Boolean(pending) || exporting || editingSources;
  sqlEncoding.disabled = exporting;
  for (const tab of tabs) tab.disabled = (edits.active || converting) && tab.id !== 'data-tab';
  element('clear-view').disabled = edits.active || Boolean(pending);
  for (const button of document.querySelectorAll('.column-options')) button.disabled = Boolean(pending) || (edits.active && !!data?.csv);
  sources.trigger.disabled = !sources.count || exporting || editingSources || Boolean(pending);
  sources.preview.disabled = edits.active || editingSources || exporting || Boolean(pending);
  sqlTarget.disabled = sources.preview.disabled;
  for (const input of [encoding, delimiter, header, allText]) input.disabled = sources.preview.disabled;
  inspections.controls(sources.trigger.disabled);
  protectFormulas.disabled = converting || exporting || (edits.active && Boolean(pending));
  exportCsv.disabled = exporting || editingSources;
  updateRequestButton();
  run.disabled = sources.trigger.disabled || !query.value.trim();
  syncSql();
}

function send(type, value = '0', nextView = view, filterDraft) {
  if (pending || editingSources || (edits.active && !['data', 'save-edits'].includes(type))) return;
  sources.menu.hidePopover();
  columnMenu.hidePopover();
  pending = { type, value, nextView, filterDraft };
  if (type === 'data') {
    dataFailure = undefined;
    if (data && !data.csv) renderTable('preview', [], []);
  }
  if (type === 'sql') {
    clearSqlResult();
    selectSqlView(element('sql-result-tab'));
  }
  if (type === 'inspect') inspections.clear(value.pane);
  setStatus('loading', type === 'sql' ? ui.running : type === 'inspect' ? ui.inspecting
    : type === 'convert' ? ui.converting : type === 'save-edits' ? ui.saving : ui.loading);
  updateControls();
  if (type === 'save-edits') vscode.postMessage({ type, id: sources.preview.value, revision: edits.revision, changes: value,
    protectFormulas: protectFormulas.checked });
  else if (type === 'convert') vscode.postMessage({ type, id: sources.preview.value, revision: data.revision,
    encoding: convertEncoding.value, protectFormulas: protectFormulas.checked });
  else if (type === 'inspect') vscode.postMessage({ type, id: value.id, options: value.options });
  else if (type === 'compare-columns') vscode.postMessage({ type, id: value });
  else if (type === 'sql') vscode.postMessage({ type, sql: value });
  else vscode.postMessage({ type, id: sources.preview.value, page: value, revision: edits.revision, view: type === 'data' ? nextView : undefined });
}

convert.onclick = () => {
  element('convert-title').textContent = data.csv ? ui.toParquet : ui.toCsv;
  element('convert-scope').textContent = ui.saveScope(integer(data.rowCount));
  element('convert-detail').textContent = data.csv ? (data.csv.allText ? ui.convertText : ui.convertInferred) : ui.convertCsv;
  element('convert-output').hidden = Boolean(data.csv);
  convertDialog.showModal();
};
element('convert-cancel').onclick = () => convertDialog.close();
element('convert-save').onclick = () => {
  convertDialog.close();
  edits.setResult();
  send('convert');
};

function renderPreview(value) {
  const { body } = tables.get('preview');
  const setting = value.csv ? undefined : displaySettings.get(sources.preview.value);
  widths.prepare(setting?.widths);
  body.setModes(setting ? displayModes(setting) : []);
  body.shortened = value.shortened;
  renderTable('preview', value.columns.map(({ name }) => name), edits.rows(value), value.columns.map(({ type }) => type));
}

function renderData(value) {
  data = value;
  const body = tables.get('preview').body;
  body.table.classList.toggle('parquet', !value.csv);
  element('wrap-option').hidden = Boolean(value.csv);
  if (!value.csv) {
    const id = sources.preview.value;
    const schema = JSON.stringify(value.columns);
    let setting = displaySettings.get(id);
    if (setting?.revision !== value.revision || setting?.schema !== schema) {
      setting = { revision: value.revision, schema, widths: new Map(), compact: false, exceptions: new Set() };
      displaySettings.set(id, setting);
    }
  }
  element('convert-label').textContent = data.csv ? ui.toParquet : ui.toCsv;
  hints.page = value;
  inspections.setColumns(sources.preview.value, value.columns);
  element('clear-view').hidden = !view.filters.length && !view.sort;
  element('empty').textContent = view.filters.length ? ui.filteredEmpty : ui.noRows;
  renderPreview(value);
  renderTable('schema-table', [ui.column, ui.type, 'NULL'], value.columns.map(({ name, type, nullable }) => [name, type, nullable]));
  element('empty').hidden = value.rows.length > 0;
  element('data-pages').hidden = !value.hasPrevious && !value.hasNext;
  const first = BigInt(value.offset) + 1n;
  const last = BigInt(value.offset) + BigInt(value.rows.length);
  element('data-range').textContent = value.rows.length
    ? `${integer(first)}–${integer(last)} / ${ui.rows(integer(value.matchCount))}` : ui.rows(0);
}

function syncSql() {
  if (currentTab !== 'sql') return hints.stop();
  if (completion.composing) return;
  const { target, choices } = hints.sync(sourceVisible(), Boolean(pending) || editingSources || exporting);
  if (target !== sqlFile) {
    sqlFile = target;
    updateSourceControls();
  }
  completion.trigger.disabled = !choices.length;
  if (!sourceVisible() || !target) return;
  const sample = hints.get(target.id);
  element('sql-source-status').hidden = Boolean(sample?.rows);
  element('sql-source-message').dataset.state = sample?.failed ? 'error' : 'loading';
  element('sql-source-message').textContent = sample?.failed ? ui.hintFailed : ui.loading;
  element('sql-source-retry').hidden = !sample?.failed;
  if (sample === renderedSample) return;
  renderedSample = sample;
  if (!sample?.rows) return renderTable('sql-source', [], []);
  const name = element('sql-source-name');
  name.textContent = target.short ?? target.label;
  name.title = target.label;
  element('sql-source-range').textContent = sample === data
    ? element('data-range').textContent + (view.sort || view.filters.length ? ' · ' + ui.sqlViewApplied : '')
    : ui.sampleRows(sample.rows.length);
  renderTable('sql-source', sample.columns.map(({ name }) => name), sample.rows, sample.columns.map(({ type }) => type));
}

element('sql-source-retry').onclick = () => {
  hints.retryFailed(sqlFile.id);
  syncSql();
};

sqlTarget.onchange = () => {
  completion.close();
  syncSql();
};
query.addEventListener('selectionchange', syncSql);
query.addEventListener('compositionend', syncSql);

function clearSqlResult() {
  sqlFeedback.hidden = true;
  sqlFeedback.textContent = '';
  delete sqlFeedback.dataset.state;
  exportStatus.textContent = '';
  element('sql-actions').hidden = true;
  element('sql-empty').hidden = pending?.type === 'sql';
  renderTable('sql-result', [], []);
}

const attributeToggle = element('attribute-toggle');
attributeToggle.onclick = () => {
  showAttributes(attributeToggle.getAttribute('aria-expanded') !== 'true');
  // Wrapping changes row heights, including rows outside the viewport.
  const body = tables.get('attributes').body;
  body.reset(body.values);
};

function showAttributes(expanded) {
  attributeToggle.setAttribute('aria-expanded', String(expanded));
  attributeToggle.textContent = expanded ? ui.collapseValues : ui.expandValues;
  element('attributes').classList.toggle('compact', !expanded);
}

function renderMetadata(value) {
  const expanded = Boolean(metadata) && attributeToggle.getAttribute('aria-expanded') === 'true';
  metadata = value;
  if (value.csv) {
    const csv = value.csv;
    renderTable('footer', [ui.item, ui.value], [
      [ui.fileSize, ui.bytes(integer(value.fileSize))],
      [ui.csvEncoding, csv.encoding === 'cp932' ? 'Shift_JIS (CP932)' : 'UTF-8'],
      [ui.delimiter, ui[csv.delimiter]],
      [ui.csvHeaderRow, csv.header ? ui.csvColumnNames : ui.csvValues],
      [ui.csvTypes, csv.allText ? ui.csvText : ui.csvInfer],
    ]);
    return;
  }
  renderTable('footer', [ui.item, ui.value], [
    [ui.fileSize, ui.bytes(integer(value.fileSize))],
    [ui.version, value.version],
    [ui.createdBy, value.createdBy],
    [ui.footerSize, ui.bytes(integer(value.footerSize))],
    [ui.groupCount, integer(value.groupCount)],
    [ui.encryption, value.encryption ?? ui.none],
  ]);
  renderTable('groups', ['ID', ui.rowsLabel, ui.columnsLabel, ui.size, ui.compressedSize], value.groups);
  element('metadata-pages').hidden = !value.hasPrevious && !value.hasNext;
  element('metadata-range').textContent = ui.page(integer(BigInt(value.index) + 1n));
  element('attributes-note').hidden = !value.moreAttributes;
  attributeToggle.hidden = !value.attributes.some(([, text]) => text?.length > 120);
  showAttributes(expanded && !attributeToggle.hidden);
  renderTable('attributes', [ui.key, ui.value, ui.valueSize], value.attributes);
}

function renderSql(value) {
  renderTable('sql-result', value.columns, value.rows, value.types);
  exportCsv.title = value.truncated ? ui.saveFirst(value.rows.length) : ui.saveAll;
  const count = value.truncated ? ui.firstRows(value.rows.length) : ui.rows(value.rows.length);
  element('sql-summary').textContent = `${count} · ${value.elapsedMs.toLocaleString(ui.locale)} ms`;
}

function offerDataRetry() {
  retry.hidden = false;
  retry.onclick = () => send('data');
}

function readyStatus() {
  updateSourceControls();
  if (currentTab === 'data' && dataFailure) {
    setStatus(dataFailure.state, dataFailure.text);
    offerDataRetry();
  } else if (currentTab === 'compare' || (currentTab === 'sql' && (sources.workspace || sources.count > 1))) {
    setStatus('ready', ui.files(sources.count));
  } else if (data) {
    setStatus('ready', [ui.rows(integer(data.rowCount)), ui.columns(data.columns.length), ui.bytes(integer(data.fileSize))].join(' · '));
  } else setStatus('ready', ui.files(sources.count));
}

function loadPreview() {
  updateSourceControls();
  data = metadata = undefined;
  completion.close();
  hints.page = undefined;
  hints.pageId = sources.preview.value;
  hints.cache.delete(hints.pageId);
  renderedSample = undefined;
  inspections.setColumns(undefined, []);
  view = { filters: [] };
  for (const id of ['preview', 'sql-source', 'schema-table', 'footer', 'groups', 'attributes']) renderTable(id, [], []);
  for (const id of ['empty', 'data-pages', 'metadata-pages', 'attributes-note']) element(id).hidden = true;
  send('data');
}
sources.preview.onchange = loadPreview;

function selectPanel(group, tab) {
  for (const item of group) {
    const selected = item === tab;
    item.setAttribute('aria-selected', String(selected));
    item.tabIndex = selected ? 0 : -1;
    element(item.getAttribute('aria-controls')).hidden = !selected;
  }
}

function selectSqlView(tab) {
  selectPanel(sqlViews, tab);
  if (currentTab === 'sql') refreshPanel();
}

function refreshPanel() {
  if (status.dataset.sqlNotice && currentTab === 'sql' && !sourceVisible()) readyStatus();
  copyMenu.hidePopover();
  copyStatus.textContent = '';
  const actions = currentTab === 'sql' && sourceVisible() ? 'sql-source-actions' : currentTab + '-actions';
  element(actions).append(copyActions);
  syncSql();
  for (const table of element(currentTab).querySelectorAll('table')) tables.get(table.id).body.render();
  updateCopyActions();
}

function activateTab(tab) {
  if (edits.active || pending?.type === 'convert') return;
  completion.close();
  sources.menu.hidePopover();
  columnMenu.hidePopover();
  currentTab = tab.getAttribute('aria-controls');
  selectPanel(tabs, tab);
  // Switching from a CSV alias to a Parquet alias must not move the caret.
  if (currentTab === 'sql') element('sql-views').before(csvOptions);
  else document.querySelector('main').before(csvOptions);
  refreshPanel();
  updateSourceControls();
  if (status.dataset.state === 'ready' || (!pending && currentTab === 'data' && dataFailure)) readyStatus();
  if (currentTab === 'metadata' && !metadata && !pending) send('metadata');
}

const formulaDialog = element('formula-dialog');
element('formula-cancel').onclick = () => formulaDialog.close('cancel');
element('formula-save').onclick = () => formulaDialog.close('save');

window.addEventListener('message', ({ data: message }) => {
  if (message?.target === 'agent-integration') {
    agentSettings.receive(message);
    sqlRequest.configure(message.payload);
    updateRequestButton();
    return;
  }
  if (message?.target === 'request-history') return agentSettings.history(message);
  if (message?.target === 'sql-reply') return sqlRequest.receiveReply(message);
  if (message?.target === 'sql-request') return sqlRequest.receive(message);
  if (message?.target === 'sql-hint') {
    const changed = hints.receive(message);
    syncSql();
    if (changed) completion.resume();
    return;
  }
  if (message?.target === 'confirm-formulas') {
    const { token, count } = message;
    const reply = (approved) => vscode.postMessage({ type: 'formula-decision', token, approved });
    const editedCopy = pending?.type === 'save-edits';
    if ((!exporting && !editedCopy && pending?.type !== 'convert') || formulaDialog.open) return reply(false);
    element('formula-detail').textContent = ui.formulaChanges(ui.integer(count), editedCopy);
    // Escape keeps the previous returnValue unless it is reset on each open.
    formulaDialog.returnValue = '';
    formulaDialog.onclose = () => reply(formulaDialog.returnValue === 'save');
    formulaDialog.showModal();
    return;
  }
  if (message?.target === 'sources') {
    editingSources = false;
    if (message.state === 'initial' || message.state === 'ready') {
      const changed = sources.render(message.payload);
      completion.close();
      hints.configure(message.payload);
      renderedSample = undefined;
      renderTable('sql-source', [], []);
      inspections.setSources(message.payload.tables);
      clearSqlResult();
      if (message.state === 'initial' && sources.workspace) activateTab(element('sql-tab'));
      if (changed) loadPreview();
      else readyStatus();
    } else if (message.state === 'error') {
      updateSourceControls();
      setStatus('error', errors[message.code] ?? errors['local-file']);
    }
    updateControls();
    return;
  }
  if (message?.target === 'report' && savingPane) {
    const feedback = element(savingPane + '-saved');
    feedback.dataset.state = message.state;
    feedback.textContent = message.state === 'saved' ? ui.saved : message.state === 'cancelled' ? ''
      : message.code === 'exists' ? ui.anotherName : errors[message.code] ?? ui.reportFailed;
    savingPane = undefined;
    exporting = false;
    updateControls();
    return;
  }
  if (message?.target === 'export') {
    exporting = false;
    exportStatus.dataset.state = message.state;
    exportStatus.textContent = message.state === 'saved' ? ui.saved
      : message.state === 'cancelled' ? '' : message.code === 'exists'
        ? ui.exists : errors[message.code] ?? ui.csvFailed;
    updateControls();
    if (document.activeElement === document.body) exportCsv.focus();
    return;
  }
  if (message?.target === 'clipboard') {
    copyStatus.dataset.state = message.state;
    copyStatus.textContent = message.state === 'copied' ? (message.payload ? ui.copiedPreview : ui.copied) : ui.copyFailed;
    return;
  }
  if (!pending || message?.target !== pending.type || message.state === 'loading') return;
  const finished = pending;
  pending = undefined;
  if (finished.type === 'convert') {
    if (message.state === 'error') {
      const text = message.code === 'edit-size' ? ui.convertSize : message.code === 'timeout' ? ui.convertTimeout
        : errors[message.code] ?? ui.convertFailed;
      setStatus('error', text);
    } else {
      readyStatus();
      if (message.state === 'ready') edits.setResult('saved', ui.converted);
    }
    updateControls();
    convert.focus();
    return;
  }
  if (message.state === 'ready') {
    if (finished.type === 'compare-columns') inspections.showChoices(message.payload);
    if (finished.type === 'save-edits') edits.finish(true);
    if (finished.type === 'data') {
      view = finished.nextView;
      renderData(message.payload);
    }
    if (finished.type === 'inspect') inspections.show(finished.value.pane, message.payload);
    if (finished.type === 'metadata') renderMetadata(message.payload);
    if (finished.type === 'sql') {
      editor.remember(finished.value);
      renderSql(message.payload);
    }
    readyStatus();
    if (currentTab === 'metadata' && !metadata && finished.type !== 'metadata') send('metadata');
  } else if (finished.type === 'save-edits' && message.state === 'cancelled') {
    readyStatus();
  } else {
    const text = message.code === 'filter-type' ? ui.filterListError('type', message.payload.line)
      : message.state === 'cancelled' ? ui.cancelled
      : finished.type === 'save-edits' ? editSaveError(message.code) : errors[message.code]
      ?? (finished.type === 'inspect' ? ui.inspectFailed
        : finished.type === 'data' && finished.nextView.filters.length ? ui.filterFailed
        : finished.type === 'sql' ? ui.queryFailed : sources.csv
          ? ui.csvFailedRead + (sources.csv.allText ? '' : ui.csvTryText) : ui.readFailed);
    if (finished.type === 'data' && data && !data.csv) renderPreview(data);
    if (finished.type === 'data' && !data) dataFailure = { state: message.state, text };
    if (finished.type === 'sql') {
      if (currentTab === 'sql' && !sourceVisible()) readyStatus();
      else {
        const retryData = currentTab === 'data' && dataFailure;
        const notice = 'SQL · ' + text;
        setStatus(message.state, retryData ? notice + ' / Data · ' + dataFailure.text : notice);
        if (retryData) offerDataRetry();
        status.dataset.sqlNotice = 'true';
      }
      sqlFeedback.dataset.state = message.state;
      sqlFeedback.hidden = false;
      sqlFeedback.textContent = text;
    } else setStatus(message.state, text);
    if (finished.type === 'inspect' && finished.value.pane === 'compare') status.dataset.compareError = 'true';
    if (finished.type === 'compare-columns') inspections.picker.hidePopover();
    if (!['sql', 'inspect', 'save-edits', 'compare-columns'].includes(finished.type)) {
      retry.hidden = false;
      retry.onclick = () => send(finished.type, finished.value, finished.nextView, finished.filterDraft);
    }
  }
  updateControls();
  if (finished.filterDraft && message.state !== 'ready') {
    const draft = finished.filterDraft;
    const selection = tables.get('preview');
    const index = draft.column;
    if (!selection.headers?.[index]) return;
    const trigger = selection.headers[index].querySelector('.column-options');
    trigger.scrollIntoView({block:'nearest', inline:'center'});
    trigger.click();
    operator.value = draft.op;
    const input = draft.op === 'regex' ? filterPattern : filterList;
    input.value = draft.value;
    updateFilter();
    filterError.textContent = status.textContent;
    input.focus();
    if (message.code === 'filter-regex') filterPattern.setAttribute('aria-invalid', 'true');
    if (message.code === 'filter-type' && message.payload.column === draft.column) {
      const lines = filterList.value.split('\n');
      const start = lines.slice(0, message.payload.line - 1).join('\n').length + Number(message.payload.line > 1);
      filterList.setSelectionRange(start, start + lines[message.payload.line - 1].length);
      filterList.setAttribute('aria-invalid', 'true');
    }
  }
  if (finished.type === 'save-edits' && document.activeElement === document.body) {
    element(edits.active ? 'edit-save' : 'edit-start').focus();
  }
});

function connectTabs(group, activate) {
  for (const [index, tab] of group.entries()) {
    tab.addEventListener('click', () => activate(tab));
    tab.addEventListener('keydown', (event) => {
      const next = {
        ArrowLeft: (index + group.length - 1) % group.length,
        ArrowRight: (index + 1) % group.length,
        Home: 0,
        End: group.length - 1,
      }[event.key];
      if (next === undefined) return;
      event.preventDefault();
      activate(group[next]);
      group[next].focus();
    });
  }
}
connectTabs(tabs, activateTab);
connectTabs(sqlViews, selectSqlView);

cancel.addEventListener('click', () => {
  setStatus('cancelling', ui.cancelling);
  vscode.postMessage({ type: 'cancel' });
});
copyMenu.addEventListener('toggle', (event) => {
  if (event.newState === 'open') copyMenu.querySelector('button:not(:disabled)').focus();
});
copyMenu.addEventListener('keydown', (event) => {
  const buttons = [...copyMenu.querySelectorAll('button:not(:disabled)')];
  const index = buttons.indexOf(document.activeElement);
  const next = {
    ArrowDown: (index + 1) % buttons.length,
    ArrowUp: (index + buttons.length - 1) % buttons.length,
    Home: 0,
    End: buttons.length - 1,
  }[event.key];
  if (next === undefined) return;
  event.preventDefault();
  buttons[next].focus();
});
element('select-all').onclick = () => {
  copyMenu.hidePopover();
  activeTable()?.selectAll();
};
for (const [id, mode] of [['copy-selection', undefined], ['copy-headers', 'headers'], ['copy-columns', 'columns']]) {
  element(id).onclick = () => {
    copyMenu.hidePopover();
    activeTable()?.copy(mode);
  };
}
for (const [id, currentPage] of [['data', () => data], ['metadata', () => metadata]]) {
  element(`${id}-previous`).onclick = () => send(id, String(BigInt(currentPage().index) - 1n));
  element(`${id}-next`).onclick = () => send(id, String(BigInt(currentPage().index) + 1n));
}
exportCsv.onclick = () => {
  exporting = true;
  exportStatus.textContent = '';
  updateControls();
  vscode.postMessage({ type: 'export-csv', encoding: sqlEncoding.value, protectFormulas: protectFormulas.checked });
};
run.addEventListener('click', () => send('sql', query.value));
query.addEventListener('input', updateControls);
query.addEventListener('keydown', (event) => {
  if (event.isComposing || completion.composing || event.keyCode === 229) return;
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !run.disabled) {
    event.preventDefault();
    send('sql', query.value);
  }
});

vscode.postMessage({ type: 'list-sources' });
