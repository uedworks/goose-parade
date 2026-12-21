const maxRequestField = 512;
const maxRequestLength = 65536;

function fitsRequestField(value) {
  return typeof value === 'string' && value.length <= maxRequestField * 2 && [...value].length <= maxRequestField;
}

// The host and preview use the same allowlist. Never serialize a source or a data page.
function sqlRequestText(ui, columns, indices, goal, action = 'save') {
  if (typeof goal !== 'string' || !goal.trim() || goal.length > 2000 ||
      !Array.isArray(columns) || !Array.isArray(indices) || !indices.length || indices.length > columns.length) return;
  const lines = [];
  let length = 0;
  let previous = -1;
  for (const index of indices) {
    if (!Number.isInteger(index) || index <= previous || index >= columns.length) return;
    previous = index;
    const { name, type } = columns[index] ?? {};
    if (!fitsRequestField(name) || !fitsRequestField(type)) return;
    const line = JSON.stringify({ name, type });
    length += line.length + 1;
    if (length > maxRequestLength) return;
    lines.push(line);
  }
  const copy = action === 'copy';
  const text = [
    '# ' + ui.requestHeading, '',
    copy ? ui.requestChatTask : ui.requestFileTask, '',
    '## ' + ui.requestGoal, '',
    ...goal.trim().split(/\r\n?|\n/).map((line) => '> ' + line), '',
    '## ' + ui.requestRequirements, '', ui.requestRules,
    ...(copy ? [] : [ui.requestFileOutput]), '',
    '## ' + ui.requestSchema + ' · `data`', '',
    '```jsonl', ...lines, '```',
  ].join('\n');
  if (text.length <= maxRequestLength) return text;
}

if (typeof module !== 'undefined') module.exports = { sqlRequestText };

class AgentSettings {
  constructor(ui, post) {
    const get = (id) => document.getElementById(id);
    const open = get('settings-open');
    const dialog = get('settings-dialog');
    const toggle = get('agent-enabled');
    const provider = get('agent-provider');
    const cancel = get('settings-cancel');
    const save = get('settings-save');
    const error = get('settings-error');
    const clear = get('clear-request-history');
    const history = get('history-status');
    let current;
    let enabled;
    let busy = false;
    const render = () => {
      toggle.setAttribute('aria-checked', String(enabled));
      get('agent-state').textContent = enabled ? ui.agentOn : ui.agentOff;
      toggle.disabled = cancel.disabled = clear.disabled = busy;
      provider.disabled = busy || !enabled;
      get('agent-chat-step').textContent = ui.agentChatStep(ui.requestAttach(provider.selectedOptions[0].label));
      save.disabled = busy || !provider.value || (enabled === current.enabled && provider.value === current.provider);
    };
    const reset = () => {
      error.hidden = true;
      enabled = current.enabled;
      provider.replaceChildren(...current.providers.map(({ id, label }) => new Option(label, id)));
      if (current.provider) provider.value = current.provider;
      render();
    };
    open.onclick = () => {
      history.textContent = '';
      reset();
      dialog.showModal();
    };
    toggle.onclick = () => {
      enabled = !enabled;
      render();
    };
    provider.onchange = render;
    cancel.onclick = () => dialog.close();
    dialog.oncancel = (event) => { if (busy) event.preventDefault(); };
    clear.onclick = () => {
      busy = true;
      history.textContent = '';
      render();
      post({ type: 'clear-request-history' });
    };
    this.history = ({ state, payload }) => {
      busy = false;
      history.textContent = ui.historyResult(state, payload?.count);
      history.dataset.state = state;
      render();
    };
    save.onclick = () => {
      busy = true;
      error.hidden = true;
      render();
      post({ type: 'save-agent-settings', enabled, provider: provider.value });
    };
    this.receive = ({ state, payload }) => {
      current = payload;
      open.disabled = false;
      if (!dialog.open) return;
      if (state === 'ready') {
        if (!busy) reset();
        return;
      }
      busy = false;
      if (state === 'saved') dialog.close();
      else {
        error.hidden = false;
        render();
      }
    };
  }
}

class SqlRequest {
  constructor(ui, post, query) {
    const reply = new SqlReply(ui, post, query);
    const get = (id) => document.getElementById('request-' + id);
    this.open = get('open');
    const dialog = get('dialog');
    const goal = get('goal');
    const fields = get('fields');
    const all = get('all');
    const preview = get('preview');
    const copy = get('copy');
    const save = get('save');
    const attach = get('attach');
    const status = get('status');
    let columns;
    let selectable;
    let busy = false;
    this.enabled = false;
    let agent;
    let agentId;
    this.configure = ({ enabled, provider, providers }) => {
      const label = providers.find(({ id }) => id === provider)?.label;
      if (this.enabled && enabled && agentId === provider) return;
      agentId = provider;
      agent = label;
      this.enabled = enabled && Boolean(agent);
      attach.textContent = this.enabled ? ui.requestAttach(agent) : '';
      get('note').textContent = this.enabled ? ui.requestNote(agent) : '';
      dialog.close();
      reply.clear();
      columns = undefined;
      fields.replaceChildren();
      goal.value = preview.textContent = status.textContent = '';
      copy.disabled = save.disabled = attach.disabled = true;
    };
    const selected = () => Array.from(fields.querySelectorAll('input:checked'), (input) => Number(input.value));
    const refresh = () => {
      if (!this.enabled || !columns) return;
      const indices = selected();
      all.checked = selectable > 0 && indices.length === selectable;
      all.indeterminate = indices.length > 0 && !all.checked;
      preview.textContent = sqlRequestText(ui, columns, indices, goal.value) ?? '';
      status.dataset.state = 'error';
      status.textContent = indices.length && goal.value.trim() && !preview.textContent ? ui.requestTooLarge : '';
      copy.disabled = save.disabled = attach.disabled = busy || !preview.textContent;
    };
    this.show = (schema) => {
      if (!this.enabled || busy || !schema) return;
      columns = schema;
      goal.value = '';
      selectable = 0;
      fields.replaceChildren(...schema.map(({ name, type }, i) => {
        const label = document.createElement('label');
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.value = String(i);
        input.disabled = !fitsRequestField(name) || !fitsRequestField(type);
        input.checked = !input.disabled;
        if (input.checked) selectable++;
        const kind = document.createElement('span');
        kind.textContent = input.disabled ? ui.requestFieldLimit(maxRequestField) : type;
        label.append(input, input.disabled ? name.slice(0, 48) + (name.length > 48 ? '…' : '') : name, kind);
        return label;
      }));
      all.disabled = !selectable;
      refresh();
      dialog.showModal();
    };
    all.onchange = () => {
      for (const input of fields.querySelectorAll('input:enabled')) input.checked = all.checked;
      refresh();
    };
    fields.onchange = goal.oninput = refresh;
    get('cancel').onclick = () => dialog.close();
    dialog.oncancel = (event) => { if (busy) event.preventDefault(); };
    const submit = (action) => {
      if (!this.enabled || !dialog.open || busy || !preview.textContent) return;
      busy = true;
      get('cancel').disabled = goal.disabled = get('schema').disabled = true;
      copy.disabled = save.disabled = attach.disabled = true;
      status.textContent = '';
      post({ type: 'sql-request', action, provider: agentId, indices: selected(), goal: goal.value, preview: preview.textContent });
    };
    copy.onclick = () => submit('copy');
    save.onclick = () => submit('save');
    attach.onclick = () => submit('attach');
    this.receiveReply = (message) => { if (this.enabled) reply.receive(message); };
    this.receive = ({ state }) => {
      busy = false;
      get('cancel').disabled = goal.disabled = get('schema').disabled = false;
      if (!this.enabled || !dialog.open) return;
      refresh();
      if (state === 'saved') return dialog.close();
      status.dataset.state = ['copied', 'cancelled'].includes(state) ? state : 'error';
      status.textContent = ({
        copied: ui.copied, cancelled: '', stale: ui.requestStale, unavailable: ui.requestUnavailable(agent),
        restricted: ui.requestRestricted, unsafe: ui.requestUnsafe, failed: ui.requestFailed, 'copy-failed': ui.copyFailed,
      })[state] ?? ui.requestFailed;
    };
  }
}

class SqlReply {
  constructor(ui, post, query) {
    const get = (id) => document.getElementById('reply-' + id);
    const bar = get('bar');
    const refresh = get('refresh');
    const status = get('status');
    const open = get('open');
    const dialog = get('dialog');
    const preview = get('sql');
    let sql;
    let appliedSql;
    const hide = () => {
      dialog.close();
      bar.hidden = open.hidden = true;
      preview.textContent = status.textContent = open.textContent = '';
      sql = undefined;
    };
    this.clear = () => {
      hide();
      appliedSql = undefined;
    };
    this.receive = ({ state, payload }) => {
      if (state === 'clear') return this.clear();
      // A file replacement may briefly leave query.sql empty or missing.
      hide();
      if (state === 'start') appliedSql = undefined;
      if (appliedSql && (state === 'waiting' || payload.sql === appliedSql)) return;
      const path = '.goose-parade/requests/' + payload.id + '/';
      sql = payload.sql;
      bar.hidden = false;
      const ready = state === 'ready';
      open.hidden = !ready;
      status.hidden = ready;
      refresh.hidden = ready || Boolean(appliedSql);
      status.dataset.state = state;
      if (ready) open.textContent = appliedSql ? ui.replyRevision(payload.id) : ui.replyReview(payload.id);
      else status.textContent = path + ' · ' + (state === 'invalid' ? ui.replyInvalid : ui.replyWaiting);
    };
    refresh.onclick = () => post({ type: 'refresh-reply' });
    open.onclick = () => {
      if (!sql) return;
      preview.textContent = sql;
      dialog.showModal();
    };
    get('close').onclick = () => dialog.close();
    get('apply').onclick = () => {
      if (!dialog.open || !sql || preview.textContent !== sql) return;
      dialog.close();
      query.focus();
      query.select();
      // Keep the previous draft available via Undo in Chromium.
      if (!document.execCommand('insertText', false, sql)) {
        query.value = sql;
        query.dispatchEvent(new Event('input'));
      }
      appliedSql = sql;
      hide();
    };
  }
}
