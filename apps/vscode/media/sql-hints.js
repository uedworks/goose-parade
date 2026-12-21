/* global SqlContext */
const hintParser = typeof module === 'undefined' ? SqlContext : require('./sql-context.js');
// One catalog per Webview. Keep schemas for the current source list, but
// only two recent samples in addition to the page already held by Data.
class SqlHints {
  constructor(input, selector, post, autoLabel) {
    this.input = input;
    this.selector = selector;
    this.post = post;
    this.autoLabel = autoLabel;
    this.cache = new Map();
    this.serial = 0;
    this.files = [];
    this.catalog = hintParser.registry({ tables: [] });
  }

  configure(payload) {
    const selected = this.selector.value;
    this.files = payload.tables;
    this.catalog = hintParser.registry(payload);
    this.selector.replaceChildren(new Option(this.autoLabel, ''), ...this.files.map((file) => {
      const option = new Option(file.short ?? file.label, file.id);
      option.title = file.label;
      return option;
    }));
    if (this.files.some((item) => item.id === selected)) this.selector.value = selected;
    this.stop();
    this.cache.clear();
  }

  context() {
    const { value, selectionStart } = this.input;
    if (value !== this.sql) {
      this.sql = value;
      this.tokens = hintParser.tokenize(value);
    }
    return hintParser.resolve(this.tokens, selectionStart, this.catalog,
      this.files.find((file) => file.id === this.pageId) ?? this.files[0],
      this.files.find((file) => file.id === this.selector.value));
  }

  get(id) {
    return id === this.pageId && this.page ? this.page : this.cache.get(id);
  }

  // Only an explicit user action may retry a failed read. Keep successful
  // schemas, including other tables in the same JOIN.
  retryFailed(id) {
    if (this.cache.get(id)?.failed) this.cache.delete(id);
  }

  stop() {
    clearTimeout(this.timer);
    if (this.request && !this.request.obsolete) {
      this.request.obsolete = true;
      this.post({ type: 'cancel-hint' });
    }
  }

  sync(preview, busy) {
    const context = this.context();
    const file = context.target;
    if (!file) return context;
    const auto = this.selector.options[0];
    const label = this.selector.value ? this.autoLabel : this.autoLabel + ' · ' + (file.short ?? file.label);
    if (auto.text !== label) auto.text = label;
    if (this.selector.title !== file.label) this.selector.title = file.label;

    const wanted = new Set(context.choices.map(({ file }) => file.id));
    if (preview) wanted.add(file.id);
    if (busy || (this.request && !wanted.has(this.request.id))) this.stop();
    clearTimeout(this.timer);
    if (busy || this.request) return context;
    const cached = this.get(file.id);
    const sample = preview && !cached?.rows && !cached?.failed;
    const id = sample ? file.id : [...wanted].find((id) => !this.get(id));
    if (id) {
      this.timer = setTimeout(() => {
        this.request = { id, serial: ++this.serial };
        this.post({ type: 'sql-hint', id, serial: this.serial, sample });
      }, 150);
    }
    return context;
  }

  receive({ state, payload }) {
    if (!this.request || payload?.serial !== this.request.serial) return false;
    const { id, obsolete } = this.request;
    this.request = undefined;
    if (obsolete || state === 'cancelled') return false;
    this.cache.delete(id);
    this.cache.set(id, state === 'ready' ? payload : { failed: true, columns: [] });
    const samples = [...this.cache.values()].filter((value) => value.rows);
    if (samples.length > 2) delete samples[0].rows;
    return true;
  }
}

if (typeof module !== 'undefined') module.exports = { SqlHints };
