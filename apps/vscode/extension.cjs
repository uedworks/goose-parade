const { randomBytes } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { Sources } = require('./sources.cjs');
const { basename, dirname, join } = require('node:path');
const vscode = require('vscode');
const { saveEditedParquet, supportsEditing } = require('./parquet-edit.cjs');
const { canEditCsv, saveEditedCsv } = require('./csv-edit.cjs');
const { validEncoding } = require('./encoding.cjs');
const { convertFile } = require('./convert.cjs');
const { withCleanupWarning } = require('./scratch.cjs');
const { fileError } = require('./save-file.cjs');
const { saveCsv } = require('./csv.cjs');
const { inspect } = require('./inspection.cjs');
const { saveReport } = require('./report.cjs');
const { pageSize, loadRuntime, readData, readSqlHint, readMetadata, readSources, describeColumns, runSql, displayValue } = require('./reader.cjs');
const { maxSqlLength, QueryError } = require('./sql-policy.cjs');
const { saveRequest, watchReply, clearHistory } = require('./request-files.cjs');
const { agentSettings, activeAgent, saveAgentSettings } = require('./agent-settings.cjs');
const { sqlRequestText } = require('./media/sql-request.js');
const { toTsv } = require('./clipboard.cjs');
const { messagesFor, resolveLanguage } = require('./media/messages.js');

function userGitPath() {
  return vscode.workspace.getConfiguration('git').inspect('path')?.globalValue;
}

function currentMessages() {
  const setting = vscode.workspace.getConfiguration('goose-parade').get('language');
  return messagesFor(resolveLanguage(setting, vscode.env.language));
}

const timeoutMs = 20_000;
const wordmark = readFileSync(join(__dirname, 'media', 'goose-parade.svg'), 'utf8');

function chooseFiles(ui) {
  return vscode.window.showOpenDialog({
    title: ui.chooseFiles,
    canSelectFiles: true, canSelectFolders: false, canSelectMany: true,
    filters: { 'Parquet / CSV': ['parquet', 'csv'] },
  });
}

const isIndex = (page) => typeof page === 'string' && /^\d{1,18}$/.test(page);

function request(message) {
  if (!message || typeof message !== 'object') return;
  switch (message.type) {
    case 'compare-columns':
      if (typeof message.id === 'string') return { target: message.type, id: message.id };
      break;
    case 'convert':
      if (typeof message.id === 'string' && typeof message.revision === 'string' && validEncoding(message.encoding)) {
        return { target: message.type, id: message.id, revision: message.revision, encoding: message.encoding,
          protectFormulas: message.protectFormulas !== false };
      }
      break;
    case 'save-edits':
      if (typeof message.id === 'string' && typeof message.revision === 'string'
        && Array.isArray(message.changes) && message.changes.length && message.changes.length <= 200) {
        return { target: message.type, id: message.id, value: message.changes, revision: message.revision,
          protectFormulas: message.protectFormulas !== false };
      }
      break;
    case 'data':
      if (isIndex(message.page)) return { target: 'data', value: message.page, view: message.view, id: message.id, revision: message.revision };
      break;
    case 'metadata':
      if (isIndex(message.page)) return { target: message.type, value: message.page, id: message.id };
      break;
    case 'inspect':
      if (typeof message.id === 'string' && message.options && typeof message.options === 'object') {
        return { target: 'inspect', id: message.id, value: message.options };
      }
      break;
    case 'sql':
      if (typeof message.sql === 'string' && message.sql.length <= maxSqlLength) {
        return { target: 'sql', value: message.sql };
      }
      break;
  }
}

function pageButtons(id, ui) {
  return `
    <button id="${id}-previous" type="button" aria-label="${ui.prev}" title="${ui.prev}">
      <svg class="line-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="m10 3-5 5 5 5"/></svg>
    </button>
    <button id="${id}-next" type="button" aria-label="${ui.next}" title="${ui.next}">
      <svg class="line-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="m6 3 5 5-5 5"/></svg>
    </button>`;
}

function inspectionOutput(id, ui) {
  return `
      <p id="${id}-hint" class="inspection-hint"></p>
      <div id="${id}-actions" class="table-actions" hidden>
        <span id="${id}-summary" class="table-summary" role="status"></span>
        <span id="${id}-saved" role="status"></span>
        <button id="${id}-save" class="copy-trigger" type="button" title="${ui.saveReportHint}">
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2v8m-3-3 3 3 3-3M2 10v3.5h12V10"/></svg>${ui.saveReport}
        </button>
      </div>
      <div id="${id}-output" hidden>
        ${(id === 'compare' ? [0, 1, 2] : [0, 1]).map((index) => `<div id="${id}-block-${index}">
          <h2 id="${id}-heading-${index}"></h2>
          <div class="scroll"><table id="${id}-table-${index}"></table></div>
          <p id="${id}-empty-${index}" class="inspection-hint">${ui.noMatches}</p>
        </div>`).join('')}
        <p class="inspection-hint" id="${id}-notes"></p>
      </div>`;
}

class DataEditor {
  constructor(extensionUri) {
    this.historyListeners = new Set();
    this.clearingHistory = false;
    this.pendingRequests = 0;
    this.media = vscode.Uri.joinPath(extensionUri, 'media');
  }

  openCustomDocument(uri) {
    return { uri, dispose() {} };
  }

  async resolveCustomEditor(document, panel) {
    const ui = currentMessages();
    const sources = new Sources(false, vscode.workspace.getWorkspaceFolder(document.uri)?.uri.fsPath);
    try {
      await sources.add([document.uri]);
    } catch {
      throw new Error(ui.openError);
    }
    this.render(sources, panel, ui, document.uri);
  }

  async openSql(resource, selection) {
    const ui = currentMessages();
    const uris = selection?.length ? selection : resource ? [resource] : await chooseFiles(ui);
    if (!uris?.length) return;
    const sources = new Sources(true, vscode.workspace.getWorkspaceFolder(uris[0])?.uri.fsPath);
    try {
      await sources.add(uris);
    } catch {
      void vscode.window.showErrorMessage(ui.localOnly);
      return;
    }
    const panel = vscode.window.createWebviewPanel('goose-parade.sql', 'GOOSE PARADE · SQL',
      vscode.ViewColumn.Active, { retainContextWhenHidden: true });
    this.render(sources, panel, ui);
  }

  render(sources, panel, ui, documentUri) {
    const webview = panel.webview;
    webview.options = { enableScripts: true, localResourceRoots: [this.media] };
    let active;
    let hint;
    let result;
    let requestColumns;
    let requesting = false;
    const reports = new Map();
    let saving = false;
    let editing = false;
    let closed = false;
    let confirmation;

    // Each reply can approve only the current save in this panel. Neither
    // the destination nor the affected fields need to enter the Webview.
    const confirmFormulaChanges = async (count) => {
      if (closed || confirmation) return false;
      const token = randomBytes(16).toString('hex');
      const { promise, resolve } = Promise.withResolvers();
      confirmation = { token, resolve };
      try {
        const sent = await webview.postMessage({ target: 'confirm-formulas', token, count });
        return sent && await promise;
      } finally {
        confirmation = undefined;
      }
    };

    const show = (target, state, payload, code) => {
      if (!closed) void webview.postMessage({ target, state, payload, code });
    };

    // A background hint must never block Run or replace its result/status.
    const loadHint = async ({ id, serial, sample }) => {
      if (closed || typeof id !== 'string' || !Number.isSafeInteger(serial) || typeof sample !== 'boolean') return;
      if (active || editing || hint) return show('sql-hint', 'cancelled', { serial });
      const job = new AbortController();
      hint = job;
      const timer = setTimeout(() => job.abort('timeout'), timeoutMs);
      try {
        const payload = await readSqlHint(sources.get(id), job.signal, sample);
        job.signal.throwIfAborted();
        show('sql-hint', 'ready', { serial, ...payload });
      } catch {
        const cancelled = job.signal.aborted && job.signal.reason !== 'timeout';
        show('sql-hint', cancelled ? 'cancelled' : 'error', { serial });
      } finally {
        clearTimeout(timer);
        hint = undefined;
      }
    };

    const start = async ({ target, value, view, id, revision, protectFormulas, encoding }) => {
      if (active || editing || closed) return;
      hint?.abort('foreground');
      if (target === 'sql') result = undefined;
      const job = new AbortController();
      active = job;
      const deadline = (ms = timeoutMs) => setTimeout(() => job.abort('timeout'), ms);
      const converting = target === 'convert';
      const writing = converting || target === 'save-edits';
      let timer = writing ? undefined : deadline();
      show(target, 'loading');
      try {
        if (writing) {
          const file = sources.get(id);
          if (saving) throw new QueryError('edit-schema');
          if (!converting && file.csv && !file.csv.allText) throw new QueryError('csv-edit-mode');
          const csvOutput = converting ? !file.csv : Boolean(file.csv);
          const extension = csvOutput ? 'csv' : 'parquet';
          const name = basename(file.path).replace(/\.(csv|parquet)$/i, '') + (converting ? '.' : '-edited.') + extension;
          const destination = await vscode.window.showSaveDialog({
            title: converting ? ui.saveConversion : csvOutput ? ui.saveEditedCsvTitle : ui.saveParquet,
            defaultUri: vscode.Uri.file(join(dirname(file.path), name)),
            filters: csvOutput ? { CSV: ['csv'] } : { Parquet: ['parquet'] },
          });
          if (!destination || closed || job.signal.aborted) return show(target, 'cancelled');
          const started = performance.now();
          timer = deadline();
          const confirm = async (count) => {
            clearTimeout(timer);
            const remaining = timeoutMs - (performance.now() - started);
            if (remaining <= 0) job.abort('timeout');
            job.signal.throwIfAborted();
            const approved = await confirmFormulaChanges(count);
            job.signal.throwIfAborted();
            timer = deadline(remaining);
            return approved;
          };
          const saved = converting
            ? await convertFile(file, revision, destination, job.signal, { encoding, protectFormulas, confirm })
            : csvOutput ? await saveEditedCsv(file, revision, value, destination, job.signal, protectFormulas, confirm)
              : await saveEditedParquet(file, revision, value, destination, job.signal);
          show(target, saved ? 'ready' : 'cancelled');
          return;
        }
        if (target === 'compare-columns') {
          const file = sources.get(id);
          const names = await readSources([file], job.signal, async (query, [path]) =>
            (await describeColumns(query, path, file)).map(([name]) => name));
          job.signal.throwIfAborted();
          return show(target, 'ready', names);
        }
        if (target === 'inspect') {
          const comparing = ['schema', 'diff'].includes(value.kind);
          const pane = comparing ? 'compare' : 'profile';
          reports.delete(pane);
          const files = [sources.get(id)];
          if (comparing) files.push(sources.get(value.other));
          const inspection = await inspect(sources, job.signal, id, value, ui);
          job.signal.throwIfAborted();
          reports.set(pane, { result: inspection, files, ui });
          show(target, 'ready', inspection);
          return;
        }
        const input = target === 'sql' ? sources : sources.get(id);
        const operation = { data: readData, metadata: readMetadata, sql: runSql }[target];
        const started = performance.now();
        const payload = await operation(input, job.signal, value, view);
        job.signal.throwIfAborted();
        if (target === 'data') {
          if (revision !== undefined && revision !== payload.revision) throw new QueryError('source-changed');
          payload.editable = Boolean(payload.rowIds) && (input.csv
            ? canEditCsv(input.csv, payload.columns, payload.fileSize) : supportsEditing(payload.columns));
          requestColumns = !sources.workspace && id === sources.items[0].id ? payload.columns : undefined;
        }
        if (target === 'sql') {
          result = payload;
          show(target, 'ready', {
            ...payload,
            elapsedMs: Math.round(performance.now() - started),
            rows: payload.rows.map((row) => row.map(displayValue)),
          });
        } else show(target, 'ready', payload);
      } catch (error) {
        if (job.signal.aborted && job.signal.reason !== 'timeout') show(target, 'cancelled');
        else if (!job.signal.aborted && target === 'data' && error instanceof QueryError && error.code === 'filter-type') {
          show(target, 'error', error.filter, error.code);
        } else show(target, 'error', undefined, job.signal.aborted ? 'timeout' : fileError(error, 'query'));
      } finally {
        clearTimeout(timer);
        active = undefined;
      }
    };

    const copy = async (rows, protectFormulas, partial) => {
      if (closed) return;
      const text = toTsv(rows, protectFormulas);
      if (text === undefined) return;
      try {
        await vscode.env.clipboard.writeText(text);
        show('clipboard', 'copied', partial === true);
      } catch {
        show('clipboard', 'error');
      }
    };

    const exportResult = async (pane, protectFormulas, encoding = 'utf8') => {
      const csv = pane === 'sql';
      const target = csv ? 'export' : 'report';
      const selected = csv ? result : reports.get(pane);
      if (saving || closed) return;
      if (!selected || !validEncoding(encoding)) return show(target, 'error');
      saving = true;
      try {
        const file = csv ? sources.items[0].path : selected.files[0].path;
        const suffix = csv ? '-result.csv' : '-' + pane + '.md';
        const name = basename(file).replace(/\.(parquet|csv)$/i, '') + suffix;
        const destination = await vscode.window.showSaveDialog({
          title: csv ? ui.saveCsvTitle : ui.saveReportTitle,
          defaultUri: vscode.Uri.file(join(dirname(file), name)),
          filters: csv ? { CSV: ['csv'] } : { Markdown: ['md'] },
        });
        if (closed) return;
        if (!destination || selected !== (csv ? result : reports.get(pane))) return show(target, 'cancelled');
        if (csv) {
          const saved = await saveCsv(destination, selected, protectFormulas, async (count) =>
            await confirmFormulaChanges(count) && !closed && selected === result, encoding);
          if (!saved) return show(target, 'cancelled');
        } else await saveReport(destination, selected);
        show(target, 'saved');
      } catch (error) {
        show(target, 'error', undefined, fileError(error, 'save'));
      } finally {
        saving = false;
      }
    };

    const editSources = async ({ action, id, options }) => {
      if (editing || active || saving || closed) return;
      hint?.abort('sources');
      editing = true;
      try {
        if (action === 'add') {
          const uris = await chooseFiles(ui);
          if (!uris?.length || closed) return show('sources', 'cancelled');
          await sources.add(uris);
        } else if (action === 'rename') {
          const item = sources.editable(id);
          const name = await vscode.window.showInputBox({
            title: ui.renameTitle,
            value: item.name,
            prompt: ui.namePrompt,
            validateInput: (value) => sources.canName(item, value) ? undefined : ui.nameError,
          });
          if (!name || name === item.name || closed) return show('sources', 'cancelled');
          sources.rename(id, name);
        } else if (action === 'remove') sources.remove(id);
        else if (action === 'configure-csv') sources.configureCsv(id, options);
        else return;
        resetAgent();
        requestColumns = undefined;
        result = undefined;
        reports.clear();
        show('sources', 'ready', sources.describe());
      } catch (error) {
        show('sources', 'error', undefined, error instanceof QueryError ? error.code : 'local-file');
      } finally {
        editing = false;
      }
    };

    let savingSettings = false;
    let agentRevision = 0;
    let reply;
    const resetAgent = () => {
      agentRevision++;
      reply?.dispose();
      reply = undefined;
      show('sql-reply', 'clear');
    };
    const onRemoved = (dir) => {
      if (reply?.dir === dir) resetAgent();
    };
    this.historyListeners.add(onRemoved);
    const deleteHistory = async () => {
      if (closed) return;
      if (this.clearingHistory || this.pendingRequests) return show('request-history', 'busy');
      this.clearingHistory = true;
      try {
        const root = (documentUri && vscode.workspace.getWorkspaceFolder(documentUri)?.uri) ??
          (await vscode.window.showOpenDialog({
            title: ui.historyFolder, canSelectFolders: true, canSelectFiles: false, canSelectMany: false,
          }))?.[0];
        if (!root || closed) return show('request-history', 'cancelled');
        if (root.scheme !== 'file') return show('request-history', 'unsafe');
        const result = await clearHistory(root.fsPath, {
          trusted: vscode.workspace.isTrusted, configured: userGitPath(), isCurrent: () => !closed,
          dirty: (path) => vscode.workspace.textDocuments.some((doc) =>
            doc.isDirty && doc.uri.toString() === vscode.Uri.file(path).toString()),
          confirm: async (path, count) => await vscode.window.showWarningMessage(
            ui.historyQuestion(count), { modal: true, detail: path + '\n\n' + ui.historyDetail },
            ui.historyDelete) === ui.historyDelete,
          removed: (dir) => { for (const listener of this.historyListeners) listener(dir); },
        });
        show('request-history', result.state, { count: result.count });
      } catch {
        show('request-history', 'unsafe');
      } finally {
        this.clearingHistory = false;
      }
    };
    const visibility = panel.onDidChangeViewState(() => {
      if (panel.visible) reply?.refresh();
    });
    const syncAgent = (state = 'ready') => show('agent-integration', state, agentSettings(vscode));
    const updateAgent = async (message) => {
      if (closed || savingSettings) return;
      savingSettings = true;
      try {
        await saveAgentSettings(vscode, message);
        syncAgent('saved');
      } catch {
        syncAgent('error');
      } finally {
        savingSettings = false;
      }
    };
    const configuration = vscode.workspace.onDidChangeConfiguration((event) => {
      if (!event.affectsConfiguration('goose-parade.agentIntegration') &&
          !event.affectsConfiguration('goose-parade.agentProvider')) return;
      resetAgent();
      syncAgent();
    });

    const prepareRequest = async ({ action, goal, indices, provider, preview }) => {
      if (requesting || closed) return;
      if (this.clearingHistory) return show('sql-request', 'cancelled');
      const agent = activeAgent(vscode);
      if (!agent || agent.id !== provider) return show('sql-request', 'cancelled');
      const revision = agentRevision;
      const columns = requestColumns;
      const isCurrent = () => documentUri && revision === agentRevision && activeAgent(vscode) === agent
        && !closed && !active && !editing && sources.items.length === 1 && columns === requestColumns;
      if (!isCurrent()) return show('sql-request', 'cancelled');
      // Compare the exact file preview, but only use text built from host-owned columns.
      const draft = sqlRequestText(ui, columns, indices, goal);
      if (!draft || draft !== preview) return show('sql-request', 'stale');
      const text = action === 'copy' ? sqlRequestText(ui, columns, indices, goal, 'copy') : draft;
      if (!text) return show('sql-request', 'failed');
      requesting = true;
      this.pendingRequests++;
      try {
        if (action === 'copy') {
          await vscode.env.clipboard.writeText(text);
          show('sql-request', 'copied');
        } else if (action === 'attach' || action === 'save') {
          if (action === 'attach') {
            const state = await agent.prepareAttachment(vscode, isCurrent);
            if (state !== 'ready') return show('sql-request', state);
          }
          const root = vscode.workspace.getWorkspaceFolder(documentUri)?.uri ??
            (await vscode.window.showOpenDialog({
              title: ui.requestSave, canSelectFolders: true, canSelectFiles: false, canSelectMany: false,
            }))?.[0];
          if (!root || !isCurrent()) return show('sql-request', 'cancelled');
          if (root.scheme !== 'file') return show('sql-request', 'failed');
          const saved = await saveRequest(root.fsPath, text, isCurrent, vscode.workspace.isTrusted, userGitPath());
          if (!isCurrent()) return show('sql-request', 'cancelled');
          if (saved.state !== 'saved') return show('sql-request', saved.state);
          reply?.dispose();
          show('sql-reply', 'start', { id: saved.id });
          reply = watchReply(saved, (state, payload) => {
            if (closed || revision !== agentRevision || activeAgent(vscode) !== agent) return;
            show('sql-reply', state, payload);
            if (state === 'ready' && !panel.visible) {
              const current = reply;
              void vscode.window.showInformationMessage(ui.replyReady(saved.id), ui.replyReturn).then((choice) => {
                if (choice && current === reply && !closed) panel.reveal();
              });
            }
          });
          if (action === 'attach') {
            const state = await agent.attachSqlRequest(vscode, saved, text, isCurrent).catch(() => 'failed');
            if (state !== 'attached' && isCurrent()) void vscode.window.showWarningMessage(ui.requestAttachFailed(agent.label));
          }
          show('sql-request', 'saved');
        } else show('sql-request', 'failed');
      } catch {
        show('sql-request', action === 'copy' ? 'copy-failed' : 'failed');
      } finally {
        this.pendingRequests--;
        requesting = false;
      }
    };

    const run = (operation) => withCleanupWarning(operation, (saved) =>
      vscode.window.showWarningMessage(saved ? ui.savedCleanup : ui.cleanupFailed));

    const messages = webview.onDidReceiveMessage((message) => {
      if (message?.type === 'clear-request-history') return void deleteHistory();
      if (message?.type === 'save-agent-settings') return void updateAgent(message);
      if (message?.type === 'refresh-reply' && activeAgent(vscode)) return reply?.refresh();
      if (message?.type === 'sql-request') return void prepareRequest(message);
      if (message?.type === 'sql-hint') return void run(() => loadHint(message));
      if (message?.type === 'cancel-hint') return hint?.abort('cancel');
      if (message?.type === 'formula-decision') {
        if (confirmation && message.token === confirmation.token) confirmation.resolve(message.approved === true);
        return;
      }
      if (message?.type === 'list-sources') {
        confirmation?.resolve(false);
        syncAgent();
        show('sources', 'initial', sources.describe());
        return;
      }
      if (message?.type === 'edit-sources') {
        void editSources(message);
        return;
      }
      if (message?.type === 'export-csv') {
        void run(() => exportResult('sql', message.protectFormulas, message.encoding));
        return;
      }
      if (message?.type === 'save-report' && ['profile', 'compare'].includes(message.pane)) {
        void run(() => exportResult(message.pane));
        return;
      }
      if (message?.type === 'cancel') {
        confirmation?.resolve(false);
        active?.abort('user');
        return;
      }
      if (message?.type === 'copy-table') {
        void copy(message.rows, message.protectFormulas, message.partial);
        return;
      }
      const parsed = request(message);
      if (parsed) void run(() => start(parsed));
    });
    panel.onDidDispose(() => {
      closed = true;
      confirmation?.resolve(false);
      result = undefined;
      reports.clear();
      reply?.dispose();
      this.historyListeners.delete(onRemoved);
      visibility.dispose();
      configuration.dispose();
      messages.dispose();
      active?.abort('close');
      hint?.abort('close');
    });
    webview.html = this.html(webview, ui);
    // Let VS Code start the Webview before loading the native dependency.
    // Only the normal data request opens a connection and reads the file.
    setImmediate(() => {
      if (closed) return;
      try { loadRuntime(); } catch { /* The first real request reports load errors. */ }
    });
  }

  html(webview, ui) {
    const nonce = randomBytes(18).toString('base64');
    const filterScript = webview.asWebviewUri(vscode.Uri.joinPath(this.media, 'filter-values.js'));
    const messages = webview.asWebviewUri(vscode.Uri.joinPath(this.media, 'messages.js'));
    const script = webview.asWebviewUri(vscode.Uri.joinPath(this.media, 'preview.js'));
    const inspectionView = webview.asWebviewUri(vscode.Uri.joinPath(this.media, 'inspection-view.js'));
    const sourceMenu = webview.asWebviewUri(vscode.Uri.joinPath(this.media, 'source-menu.js'));
    const completion = webview.asWebviewUri(vscode.Uri.joinPath(this.media, 'column-completion.js'));
    const sqlContext = webview.asWebviewUri(vscode.Uri.joinPath(this.media, 'sql-context.js'));
    const sqlHints = webview.asWebviewUri(vscode.Uri.joinPath(this.media, 'sql-hints.js'));
    const sqlRequest = webview.asWebviewUri(vscode.Uri.joinPath(this.media, 'sql-request.js'));
    const sqlEditor = webview.asWebviewUri(vscode.Uri.joinPath(this.media, 'sql-editor.js'));
    const columnWidths = webview.asWebviewUri(vscode.Uri.joinPath(this.media, 'column-widths.js'));
    const virtualRows = webview.asWebviewUri(vscode.Uri.joinPath(this.media, 'virtual-rows.js'));
    const cellDetails = webview.asWebviewUri(vscode.Uri.joinPath(this.media, 'cell-details.js'));
    const cellEditor = webview.asWebviewUri(vscode.Uri.joinPath(this.media, 'cell-editor.js'));
    const selection = webview.asWebviewUri(vscode.Uri.joinPath(this.media, 'table-selection.js'));
    const styles = webview.asWebviewUri(vscode.Uri.joinPath(this.media, 'preview.css'));
    const encodingOptions = (output) => `<option value="utf8">UTF-8${output ? ' (BOM)' : ''}</option>
      <option value="cp932">Shift_JIS (CP932)</option>`;
    const copyIcon = '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 3H4.5A1.5 1.5 0 0 0 3 4.5v6"/></svg>';
    return `<!DOCTYPE html>
<html lang="${ui.language}">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
  <link rel="stylesheet" href="${styles}">
  <title>GOOSE PARADE</title>
</head>
<body>
  <dialog id="settings-dialog" aria-labelledby="settings-title">
    <h2 id="settings-title">${ui.settingsTitle}</h2>
    <button type="button" id="agent-enabled" role="switch" aria-checked="false" aria-label="${ui.agentIntegration}" aria-describedby="agent-intro" autofocus>
      <span>${ui.agentIntegration}</span><span id="agent-state" aria-hidden="true"></span>
    </button>
    <p id="agent-intro">${ui.agentIntro}</p>
    <label for="agent-provider">${ui.agentProvider}</label>
    <select id="agent-provider" aria-describedby="agent-install"></select>
    <p id="agent-install">${ui.agentInstall}</p>
    <ol id="agent-steps">
      <li>${ui.agentGoalStep(ui.requestOpen)}</li>
      <li id="agent-chat-step"></li>
      <li>${ui.agentResultStep}</li>
    </ol>
    <p id="agent-scope">${ui.agentScope}</p>
    <div id="history-status" role="status"></div>
    <div id="settings-error" role="alert" hidden>${ui.settingsError}</div>
    <div class="dialog-actions">
      <button type="button" id="clear-request-history">${ui.historyClear}</button>
      <button type="button" id="settings-cancel">${ui.cancelEdit}</button>
      <button type="button" id="settings-save" disabled>${ui.settingsSave}</button>
    </div>
  </dialog>
  <dialog id="reply-dialog" aria-labelledby="reply-title">
    <h2 id="reply-title">${ui.replyPreview}</h2>
    <pre id="reply-sql" tabindex="0"></pre>
    <p>${ui.replyNote}</p>
    <div class="dialog-actions">
      <button id="reply-close" type="button" autofocus>${ui.cancelEdit}</button>
      <button id="reply-apply" type="button">${ui.replyApply}</button>
    </div>
  </dialog>
  <dialog id="request-dialog" aria-labelledby="request-title">
    <h2 id="request-title">${ui.requestTitle}</h2>
    <label for="request-goal">${ui.requestGoal}</label>
    <textarea id="request-goal" rows="3" maxlength="2000" autofocus placeholder="${ui.requestExample}"></textarea>
    <fieldset id="request-schema">
      <label><input id="request-all" type="checkbox">${ui.requestColumns} · data</label>
      <div id="request-fields"></div>
    </fieldset>
    <details><summary>${ui.requestPreview}</summary><pre id="request-preview"></pre></details>
    <p><span id="request-note"></span> ${ui.requestWarning}</p>
    <div id="request-status" role="status"></div>
    <div class="dialog-actions">
      <button id="request-cancel" type="button">${ui.cancelEdit}</button>
      <button id="request-copy" type="button">${ui.requestCopy}</button>
      <button id="request-save" type="button">${ui.requestLocal}</button>
      <button id="request-attach" type="button"></button>
    </div>
  </dialog>
  <dialog id="formula-dialog" aria-labelledby="formula-title" aria-describedby="formula-detail">
    <h2 id="formula-title">
      <svg class="line-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2 3.5 5.5v6c0 4.8 3.9 8.2 8.5 10.5 4.6-2.3 8.5-5.7 8.5-10.5v-6Z"/><path d="m8 11.5 2.7 2.7 5.5-5.6"/></svg>
      ${ui.confirmFormulas}
    </h2>
    <p id="formula-detail"></p>
    <div class="dialog-actions">
      <button id="formula-cancel" type="button" autofocus>${ui.cancelEdit}</button>
      <button id="formula-save" type="button">${ui.saveProtectedCsv}</button>
    </div>
  </dialog>
  <dialog id="convert-dialog" aria-labelledby="convert-title" aria-describedby="convert-scope convert-detail">
    <h2 id="convert-title"></h2>
    <p id="convert-scope"></p>
    <p id="convert-detail"></p>
    <label id="convert-output">${ui.csvEncoding}<select id="convert-encoding">${encodingOptions(true)}</select></label>
    <div class="dialog-actions">
      <button id="convert-cancel" type="button">${ui.cancelEdit}</button>
      <button id="convert-save" type="button">${ui.chooseDestination}</button>
    </div>
  </dialog>
  <div class="masthead">
    <div class="brand" role="img" aria-label="GOOSE PARADE">
      <svg class="duck" viewBox="0 0 36 30" aria-hidden="true" stroke="currentColor" stroke-width="1.65" stroke-linejoin="round" fill="none"><path d="M28 11L30 7L34 9Z" fill="currentColor" stroke="none"/><path d="M2 10l15 4 2-9 6-3 5 5 4 2-6 2-2 11-7 5H9L2 10Z"/><path d="m2 10 17 17-2-13 9 8M17 14l11-3M28 11l2-4"/><circle cx="25.3" cy="6.6" r="1" stroke="none" fill="currentColor"/></svg>
      ${wordmark}
    </div>
    <div class="output-options">
      <span id="output-note" title="${ui.privacy}">${ui.syncNote}</span>
      <label title="${ui.protectHint}">
        <input id="protect-formulas" type="checkbox" checked aria-describedby="output-privacy">
        ${ui.protect}
      </label>
      <button type="button" id="settings-open" aria-label="${ui.settingsTitle}" title="${ui.settingsTitle}" aria-haspopup="dialog" disabled>
        <svg class="line-icon" viewBox="0 0 24 24" aria-hidden="true">
          <path d="M10.2 4.2 10.4 1.6 13.6 1.6 13.8 4.2 16.2 5.2 18.2 3.5 20.5 5.8 18.8 7.8 19.8 10.2 22.4 10.4 22.4 13.6 19.8 13.8 18.8 16.2 20.5 18.2 18.2 20.5 16.2 18.8 13.8 19.8 13.6 22.4 10.4 22.4 10.2 19.8 7.8 18.8 5.8 20.5 3.5 18.2 5.2 16.2 4.2 13.8 1.6 13.6 1.6 10.4 4.2 10.2 5.2 7.8 3.5 5.8 5.8 3.5 7.8 5.2Z"/>
          <circle cx="12" cy="12" r="3.6"/>
        </svg>
      </button>
    </div>
  </div>
  <header>
    <nav class="tabs" role="tablist" aria-label="GOOSE PARADE">
      <button id="data-tab" title="${ui.dataTab}" type="button" role="tab" aria-controls="data" aria-selected="true"><svg class="line-icon" viewBox="0 0 20 20" aria-hidden="true"><path d="M2.5 3.5h15v13h-15zM3 8h14M3 12h14M8 8v8"/></svg>Data</button>
      <button id="schema-tab" title="${ui.schemaTab}" type="button" role="tab" aria-controls="schema" aria-selected="false" tabindex="-1"><svg class="line-icon" viewBox="0 0 20 20" aria-hidden="true"><path d="M7 2h6v5H7zM2 13h5v5H2zM13 13h5v5h-5zM10 7v3m-5.5 3v-3h11v3"/></svg>Schema</button>
      <button id="metadata-tab" title="${ui.metadataTab}" type="button" role="tab" aria-controls="metadata" aria-selected="false" tabindex="-1"><svg class="line-icon" viewBox="0 0 20 20" aria-hidden="true"><path d="M4 2h8l4 4v12H4zM12 2v5h4M7 10h6m-6 3h5"/></svg>Metadata</button>
      <button id="sql-tab" title="${ui.sqlTab}" type="button" role="tab" aria-controls="sql" aria-selected="false" tabindex="-1"><svg class="line-icon" viewBox="0 0 20 20" aria-hidden="true"><path d="M3 4l6 6-6 6m7-1h7"/></svg>SQL</button>
      <button id="profile-tab" title="${ui.profileTab}" type="button" role="tab" aria-controls="profile" aria-selected="false" tabindex="-1"><svg class="line-icon" viewBox="0 0 20 20" aria-hidden="true"><path d="M3 17V9h3v8zm5.5 0V3h3v14zm5.5 0V6h3v11z"/></svg>Profile</button>
      <button id="compare-tab" title="${ui.compareTab}" type="button" role="tab" aria-controls="compare" aria-selected="false" tabindex="-1"><svg class="line-icon" viewBox="0 0 20 20" aria-hidden="true"><path d="M8 3H3v14h5zM12 3h5v14h-5z"/></svg>Compare</button>
    </nav>
    <div class="file-status">
      <label id="sql-source-label" for="sql-target" hidden>${ui.sqlSourceLabel}</label>
      <select id="sql-target" hidden></select>
      <select id="preview-source" aria-label="${ui.previewSource}" hidden></select>
      <p id="status" role="status" data-state="loading">${ui.loading}</p>
      <button id="cancel" type="button">${ui.cancel}</button>
      <button id="retry" type="button" hidden>${ui.retry}</button>
    </div>
  </header>
  <div id="csv-options" role="group" aria-label="${ui.csvSettings}" hidden>
    <strong>CSV</strong>
    <label>${ui.csvEncoding}<select id="csv-encoding">${encodingOptions(false)}</select></label>
    <label>${ui.delimiter}
      <select id="csv-delimiter">
        <option value="comma">${ui.comma}</option>
        <option value="semicolon">${ui.semicolon}</option>
        <option value="tab">${ui.tab}</option>
        <option value="pipe">${ui.pipe}</option>
      </select>
    </label>
    <label><input id="csv-header" type="checkbox" checked>${ui.csvHeader}</label>
    <label title="${ui.csvTextHint}"><input id="csv-text" type="checkbox" checked>${ui.csvText}</label>
    <span id="csv-mode"></span>
  </div>
  <main>
    <section id="data" role="tabpanel" aria-labelledby="data-tab" tabindex="0">
      <dialog id="edit-dialog" aria-labelledby="edit-label">
        <strong id="edit-label"></strong>
        <textarea id="edit-value" rows="3" spellcheck="false" aria-labelledby="edit-label"></textarea>
        <label><input type="checkbox" id="edit-null"> NULL</label>
        <span id="edit-error" role="alert"></span>
        <div class="dialog-actions"><button type="button" id="edit-cancel">${ui.cancelEdit}</button>
          <button type="button" id="edit-apply">${ui.applyEdit}</button></div>
      </dialog>
      <dialog id="edit-confirm" aria-labelledby="discard-question">
        <p id="discard-question">${ui.discardQuestion}</p>
        <div class="dialog-actions"><button type="button" id="edit-keep">${ui.cancelEdit}</button>
          <button type="button" id="edit-discard">${ui.discard}</button></div>
      </dialog>
      <div id="edit-hint" hidden>
        <span>${ui.editHelp}</span>
        <details><summary>${ui.saveDetails}</summary><p id="edit-details"></p></details>
        <div id="edit-notice"><strong id="edit-scope"></strong> <span id="edit-warning">${ui.parquetWarning}</span></div>
      </div>
      <div id="data-actions" class="table-actions" hidden>
        <div class="paging">
          <div id="data-pages" class="page-buttons" hidden>${pageButtons('data', ui)}</div>
          <span id="data-range" class="table-summary" role="status"></span>
        </div>
        <button id="clear-view" type="button" hidden>${ui.reset}</button>
        <div id="wrap-option" role="group" aria-label="${ui.displayColumn}" hidden>
          <span id="display-column"></span>
          <button id="wrap-cells" type="button" aria-pressed="false" aria-describedby="display-column" disabled><span class="mode-icon" aria-hidden="true"></span>${ui.wrapCells}</button>
          <button id="clip-cells" type="button" aria-pressed="false" aria-describedby="display-column" disabled><span class="mode-icon clip" aria-hidden="true"></span>${ui.clipCells}</button>
          <button id="display-all" type="button" popovertarget="display-menu" title="${ui.displayAll}" aria-label="${ui.displayAll}" disabled>▾</button>
          <div id="display-menu" class="copy-menu" popover>
            <div class="copy-note">${ui.displayAll}</div>
            <button id="wrap-all" type="button"><span class="mode-icon" aria-hidden="true"></span>${ui.wrapCells}</button>
            <button id="clip-all" type="button"><span class="mode-icon clip" aria-hidden="true"></span>${ui.clipCells}</button>
          </div>
        </div>
        <button id="show-details" type="button" aria-controls="cell-details" aria-expanded="false" disabled hidden>${ui.cellDetails}</button>
        <button id="edit-start" type="button" hidden>
          <svg class="line-icon" viewBox="0 0 20 20" aria-hidden="true"><path d="m3 13 10-10 4 4-10 10-5 1zM11 5l4 4"/></svg>${ui.editCells}
        </button>
        <button id="convert" type="button" hidden>
          <svg class="line-icon" viewBox="0 0 20 20" aria-hidden="true"><path d="M3 6h14l-4-4M17 14H3l4 4"/></svg>
          <span id="convert-label"></span>
        </button>
        <div id="edit-tools" hidden>
          <strong id="edit-count"></strong>
          <button id="edit-undo" type="button">${ui.undoEdit}</button>
          <button id="edit-save" type="button" aria-describedby="edit-notice edit-details">${ui.saveParquet}</button>
          <button id="edit-exit" type="button">${ui.exitEdit}</button>
        </div>
        <span id="edit-result" role="status"></span>
        <div id="copy-actions" class="copy-actions" role="group" aria-label="${ui.copyTable}">
          <span id="copy-status" role="status"></span>
          <button id="copy-menu-trigger" class="copy-trigger" aria-label="${ui.copy}" title="${ui.copy}" type="button" popovertarget="copy-menu">
            ${copyIcon}<span>${ui.copy}</span>
            <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4.5 6.5 3.5 3.5 3.5-3.5"/></svg>
          </button>
          <div id="copy-menu" class="copy-menu" popover role="group" aria-labelledby="copy-menu-trigger">
            <small id="output-privacy" class="copy-note">${ui.privacy}</small>
            <button id="copy-selection" type="button">
              ${copyIcon}<span>${ui.copySelection}</span><kbd id="copy-shortcut" aria-hidden="true"></kbd>
            </button>
            <button id="copy-headers" type="button">
              <svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2.5" y="3" width="11" height="10" rx="1.5"/><path d="M2.5 6.5h11m-5.5 0V13"/></svg>
              <span>${ui.copyHeaders}</span>
            </button>
            <button id="copy-columns" type="button" title="${ui.copyColumnsHint}">
              <svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2.5" y="3" width="11" height="10" rx="1.5"/><path d="M6 3v10m4-10v10"/></svg>
              <span>${ui.copyColumns}</span>
            </button>
            <button id="select-all" type="button">
              <svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2.5" y="2.5" width="11" height="11" rx="1.5" stroke-dasharray="2 2"/></svg>
              <span>${ui.selectAll}</span>
            </button>
          </div>
        </div>
      </div>
      <div id="width-guide" aria-hidden="true" hidden></div>
      <div id="column-menu" class="copy-menu" popover role="group" aria-labelledby="column-name">
        <strong id="column-name"></strong>
        <div class="sort-options">
          <button type="button" data-sort="asc">${ui.asc}</button>
          <button type="button" data-sort="desc">${ui.desc}</button>
          <button type="button" data-sort="">${ui.clearSort}</button>
        </div>
        <label for="operator">${ui.filter}</label>
        <select id="operator">
          <option value="contains">${ui.contains}</option><option value="eq">${ui.equals}</option><option value="ne">${ui.notEqual}</option>
          <optgroup id="multi-options" label="${ui.multipleValues}">
            <option value="in">${ui.equalsAny}</option>
            <option value="contains-any">${ui.containsAny}</option>
            <option value="contains-all">${ui.containsAll}</option>
          </optgroup>
          <option id="regex-option" value="regex">${ui.regexMatch}</option>
          <option value="gt">${ui.greater}</option><option value="gte">${ui.atLeast}</option>
          <option value="lt">${ui.less}</option><option value="lte">${ui.atMost}</option>
          <option value="null">${ui.isNull}</option><option value="present">${ui.notNull}</option>
        </select>
        <input id="filter-value" aria-label="${ui.filterValue}" placeholder="${ui.enterValue}" maxlength="512">
        <div id="multi-filter" hidden>
          <textarea id="filter-values" rows="4" spellcheck="false" autocapitalize="off" autocomplete="off"
            aria-label="${ui.multipleValues}" aria-describedby="filter-hint filter-count filter-error" placeholder="${ui.pasteValues}"></textarea>
          <small id="filter-hint">${ui.filterHint}</small>
          <div id="filter-count" role="status"></div>
        </div>
        <div id="regex-filter" hidden>
          <input id="filter-pattern" type="text" spellcheck="false" autocapitalize="off" autocomplete="off"
            aria-label="${ui.regexMatch}" aria-describedby="regex-hint filter-error" placeholder="^ABC[0-9]{8}$">
          <small id="regex-hint">${ui.regexHint}</small>
        </div>
        <div id="filter-error" role="alert"></div>
        <div class="filter-actions">
          <button id="clear-filter" type="button">${ui.clearFilter}</button><button id="apply-filter" type="button">${ui.apply}</button>
        </div>
        <details id="width-controls" hidden>
          <summary><span id="width-label">${ui.columnWidth}</span> <span id="width-current"></span></summary>
          <div class="width-actions">
            <input id="column-width" type="number" required min="64" max="1024" step="1"
              aria-labelledby="column-name width-label" aria-describedby="width-hint width-error">
            <span>px</span>
            <button id="apply-width" type="button">${ui.applyWidth}</button>
          </div>
          <small id="width-hint"></small>
          <div id="width-error" role="alert"></div>
          <button id="reset-width" type="button">${ui.resetWidth}</button>
        </details>
      </div>
      <p id="empty" hidden>${ui.noRows}</p>
      <div class="scroll"><table id="preview" aria-label="${ui.preview}"></table></div>
      <section id="cell-details" aria-label="${ui.cellDetails}" hidden>
        <div class="detail-actions">
          <strong id="detail-position" role="status"></strong>
          <button id="detail-copy" type="button" aria-describedby="detail-hint" disabled>${ui.copyFullCell}</button>
          <button id="detail-close" type="button">${ui.closeDetails}</button>
        </div>
        <div id="detail-hint"></div>
        <div id="detail-value" role="region" tabindex="0" aria-labelledby="detail-position"></div>
      </section>
    </section>
    <section id="schema" role="tabpanel" aria-labelledby="schema-tab" tabindex="0" hidden>
      <div id="schema-actions" class="table-actions" hidden></div>
      <div class="scroll"><table id="schema-table" aria-label="${ui.schema}"></table></div>
    </section>
    <section id="metadata" role="tabpanel" aria-labelledby="metadata-tab" tabindex="0" hidden>
      <div id="metadata-actions" class="table-actions" hidden>
        <span id="copy-target" class="table-summary"></span>
      </div>
      <div class="scroll"><table id="footer" aria-label="${ui.metadata}"></table></div>
      <div id="parquet-details">
        <h2>Row group</h2>
        <div id="metadata-pages" class="paging" hidden>
          <div class="page-buttons">${pageButtons('metadata', ui)}</div>
          <span id="metadata-range" class="table-summary" role="status"></span>
        </div>
        <div class="scroll"><table id="groups" aria-label="Row group"></table></div>
        <h2>${ui.attributes} <button type="button" id="attribute-toggle" aria-controls="attributes" aria-expanded="false" hidden>${ui.expandValues}</button></h2>
        <p id="attributes-note" hidden>${ui.first100}</p>
        <div class="scroll"><table id="attributes" aria-label="${ui.attributes}"></table></div>
      </div>
    </section>
    <section id="sql" role="tabpanel" aria-labelledby="sql-tab" tabindex="0" hidden>
      <div class="sql-heading">
        <label for="query"><svg class="line-icon" viewBox="0 0 20 20" aria-hidden="true"><path d="M4 8h12v9H4zM6.5 8V6a3.5 3.5 0 1 1 7 0v2M10 11v3"/></svg>${ui.readOnly}</label>
        <div class="column-tools">
          <button id="column-auto" type="button" role="switch" aria-checked="true" title="${ui.autoHint}">${ui.auto}</button>
          <button id="field-trigger" type="button" title="${ui.insertHint}" aria-keyshortcuts="Control+Space Control+Shift+Space" aria-controls="field-list" aria-expanded="false" disabled><svg class="line-icon" viewBox="0 0 20 20" aria-hidden="true"><path d="M4 3h5v14H4zM12 10h6m-3-3v6"/></svg>${ui.insert}<kbd aria-hidden="true">Ctrl+Space</kbd></button>
        </div>
        <button id="request-open" type="button" aria-haspopup="dialog" hidden disabled>
          <svg class="line-icon" viewBox="0 0 20 20" aria-hidden="true"><path d="M8 4 9.6 9 15 11 9.6 13 8 18 6.4 13 1 11 6.4 9Z M15 1v6m-3-3h6"/></svg>${ui.requestOpen}
        </button>
        <button id="sources-trigger" type="button" popovertarget="sources-menu" disabled>
          <svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="2.5" width="12" height="11" rx="1.5"/><path d="M2 6h12M6 6v7.5M2 10h12"/></svg>
          <span id="sources-count">${ui.tables}</span>
        </button>
        <div id="sources-menu" class="copy-menu" popover role="group" aria-label="${ui.sqlTables}">
          <div id="source-list"></div>
          <button id="add-source" type="button">
            <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2v12M2 8h12"/></svg>${ui.addSource}
          </button>
        </div>
        <button id="history-trigger" type="button" popovertarget="history-menu" disabled>
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 3v3h3M2 6a6 6 0 1 1 .3 5M8 4.5V8l2.5 1.5"/></svg>${ui.history}
        </button>
        <div id="history-menu" class="copy-menu" popover role="group" aria-label="${ui.history}"></div>
      </div>
      <div id="reply-bar" aria-live="polite" hidden>
        <span id="reply-status"></span>
        <button id="reply-refresh" type="button">${ui.replyRefresh}</button>
        <button id="reply-open" type="button" aria-haspopup="dialog" hidden></button>
      </div>
      <div class="sql-input">
        <pre id="gutter" aria-hidden="true"></pre>
        <pre id="highlight" aria-hidden="true"></pre>
        <textarea id="query" rows="5" wrap="off" maxlength="${maxSqlLength}" spellcheck="false" aria-describedby="query-help sql-limit" aria-autocomplete="list" aria-controls="field-list"></textarea>
      </div>
      <div id="suggestions" hidden>
        <div id="field-source"></div>
        <div role="listbox" aria-label="${ui.suggestions}" id="field-list"></div>
        <div class="suggest-keys">${ui.suggestKeys}</div>
      </div>
      <div class="query-actions">
        <button id="run" type="button" aria-describedby="sql-limit"><svg aria-hidden="true" viewBox="0 0 16 16" width="14" height="14"><path fill="currentColor" d="M3 2.2a.7.7 0 0 1 1.1-.6l9.4 5.8a.7.7 0 0 1 0 1.2l-9.4 5.8a.7.7 0 0 1-1.1-.6Z"/></svg>${ui.run}</button>
        <span id="sql-limit" class="table-summary">${ui.sqlLimit(pageSize)}</span>
        <span id="query-help">${ui.queryHelp}</span>
        <span id="source-links" hidden></span>
      </div>
      <div id="sql-views" class="tabs" role="tablist" aria-label="${ui.sqlOutput}">
        <button id="sql-result-tab" type="button" role="tab" aria-controls="sql-result-panel" aria-selected="false" tabindex="-1">${ui.results}</button>
        <button id="sql-source-tab" type="button" role="tab" aria-controls="sql-source-panel" aria-selected="true">${ui.sqlSource}</button>
      </div>
      <div id="sql-result-panel" role="tabpanel" aria-labelledby="sql-result-tab" hidden>
        <p id="sql-feedback" role="status" hidden></p>
        <div id="sql-actions" class="table-actions" hidden>
          <span id="sql-summary" class="table-summary" role="status"></span>
          <span id="export-status" role="status"></span>
          <select id="sql-encoding" aria-label="${ui.outputEncoding}" title="${ui.outputEncoding}">${encodingOptions(true)}</select>
          <button id="export-csv" class="copy-trigger" type="button" aria-describedby="sql-summary">
            <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2v8m-3-3 3 3 3-3M2 10v3.5h12V10"/></svg>${ui.saveCsv}
          </button>
        </div>
        <div class="scroll"><table id="sql-result" aria-label="${ui.sqlResults}"></table></div>
        <p class="table-summary" id="sql-empty">${ui.sqlEmpty}</p>
      </div>
      <div id="sql-source-panel" role="tabpanel" aria-labelledby="sql-source-tab">
        <p id="sql-source-status" class="table-summary" hidden>
          <span id="sql-source-message" role="status"></span>
          <button id="sql-source-retry" type="button" hidden>${ui.retry}</button>
        </p>
        <div id="sql-source-actions" class="table-actions" hidden>
          <span class="table-summary" id="sql-source-name"></span>
          <span class="table-summary" id="sql-source-range"></span>
          <span class="table-summary">${ui.sqlSourceHint}</span>
        </div>
        <div class="scroll"><table id="sql-source" aria-label="${ui.sqlSource}"></table></div>
      </div>
    </section>
    <section id="profile" class="inspection" role="tabpanel" aria-labelledby="profile-tab" tabindex="0" hidden>
      <div class="inspection-tools">
        <select id="profile-kind" aria-label="${ui.inspectionType}">
          <option value="profile">${ui.stats}</option>
          <option value="distribution">${ui.distribution}</option>
          <option value="duplicates">${ui.duplicates}</option>
        </select>
        <select id="distribution-column" aria-label="${ui.distributionColumn}" hidden></select>
        <button id="key-trigger" type="button" popovertarget="key-picker" hidden>${ui.pickKeys}</button>
        <div id="key-picker" class="copy-menu" role="group" aria-label="${ui.keyColumns}" popover></div>
        <button type="button" id="profile-run">${ui.inspect}</button>
      </div>
      ${inspectionOutput('profile', ui)}
    </section>
    <section id="compare" class="inspection" role="tabpanel" aria-labelledby="compare-tab" tabindex="0" hidden>
      <div class="inspection-tools compare-files">
        <label>${ui.before}<select id="compare-left"></select></label>
        <button type="button" id="compare-swap" class="copy-trigger" aria-label="${ui.swapFiles}" title="${ui.swapFiles}">
          <svg class="line-icon" viewBox="0 0 20 20" aria-hidden="true"><path d="M3 6h14l-4-4M17 14H3l4 4"/></svg>
        </button>
        <label>${ui.after}<select id="compare-right"></select></label>
        <button id="compare-add" type="button">${ui.add}</button>
      </div>
      <div class="inspection-tools compare-modes">
        <div id="compare-kind" role="radiogroup" aria-label="${ui.compareType}">
          <label><input type="radio" name="compare-kind" value="diff" checked><span>${ui.compareRows}</span></label>
          <label><input type="radio" name="compare-kind" value="schema"><span>${ui.schemaComparison}</span></label>
        </div>
        <button id="compare-key" class="copy-trigger" type="button" popovertarget="compare-picker">
          <svg class="line-icon" viewBox="0 0 20 20" aria-hidden="true"><circle cx="13.5" cy="6.5" r="4.5"/><path d="M10 10l-8 8m2-2 2 2m1-5 2 2"/></svg>
          <span id="compare-key-label"></span><span aria-hidden="true">▾</span>
        </button>
        <div id="compare-picker" class="copy-menu" role="group" aria-label="${ui.keyColumns}" popover>
          <p>${ui.keyHelp}</p>
          <button type="button" id="clear-compare-keys">${ui.noKey}</button>
          <div id="compare-choices"></div>
        </div>
        <button type="button" id="compare-run">${ui.compare}</button>
      </div>
      ${inspectionOutput('compare', ui)}
    </section>
  </main>
  <script nonce="${nonce}" src="${messages}"></script>
  <script nonce="${nonce}" src="${filterScript}"></script>
  <script nonce="${nonce}" src="${inspectionView}"></script>
  <script nonce="${nonce}" src="${sourceMenu}"></script>
  <script nonce="${nonce}" src="${sqlContext}"></script>
  <script nonce="${nonce}" src="${sqlHints}"></script>
  <script nonce="${nonce}" src="${completion}"></script>
  <script nonce="${nonce}" src="${sqlRequest}"></script>
  <script nonce="${nonce}" src="${sqlEditor}"></script>
  <script nonce="${nonce}" src="${columnWidths}"></script>
  <script nonce="${nonce}" src="${cellDetails}"></script>
  <script nonce="${nonce}" src="${virtualRows}"></script>
  <script nonce="${nonce}" src="${selection}"></script>
  <script nonce="${nonce}" src="${cellEditor}"></script>
  <script nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
  }
}

function activate(context) {
  const editor = new DataEditor(context.extensionUri);
  for (const command of ['goose-parade.openSqlAuto', 'goose-parade.openSql', 'goose-parade.openSqlEnglish']) {
    context.subscriptions.push(vscode.commands.registerCommand(command,
      (resource, selection) => editor.openSql(resource, selection)));
  }
  for (const type of ['goose-parade.parquet', 'goose-parade.csv']) {
    context.subscriptions.push(vscode.window.registerCustomEditorProvider(
      type, editor,
      { supportsMultipleEditorsPerDocument: true, webviewOptions: { retainContextWhenHidden: true } },
    ));
  }
}

module.exports = { activate };
