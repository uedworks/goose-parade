const { realpath, stat } = require('node:fs/promises');
const { basename, dirname, extname, isAbsolute, relative, sep } = require('node:path');
const { QueryError } = require('./sql-policy.cjs');

const { validEncoding } = require('./encoding.cjs');

const commonKeywords = new Set('select from where group order limit by table with join union user left right full inner outer on as all distinct null true false'.split(' '));
const key = (name) => name.toLowerCase();
const defaultCsv = Object.freeze({ encoding: 'utf8', delimiter: 'comma', header: true, allText: true });
const delimiters = Object.freeze({ comma: ',', semicolon: ';', tab: '\t', pipe: '|' });

function csvOptions(file) {
  if (typeof file === 'string') return /\.csv$/i.test(file) ? defaultCsv : undefined;
  return file.csv;
}

function validName(name) {
  return typeof name === 'string' && /^[\p{L}_][\p{L}\p{N}_]{0,62}$/u.test(name);
}

function automaticName(label, used) {
  let stem = label.replace(/\.(parquet|csv)$/i, '').normalize('NFC').replace(/[^\p{L}\p{N}_]+/gu, '_');
  stem = Array.from(stem).slice(0, 52).join('') || 'file';
  if (!validName(stem) || commonKeywords.has(key(stem))) stem = 't_' + stem;
  let name = stem;
  for (let i = 2; used.has(key(name)); i++) name = stem + '_' + i;
  return name;
}

function unionName(items) {
  const names = items.map(({ name }) => name);
  const prefix = names[0].split('_');
  for (const name of names.slice(1)) {
    while (prefix.length && !key(name).startsWith(key(prefix.join('_')) + '_')) prefix.pop();
  }
  const short = (name) => Array.from(name).slice(0, 20).join('');
  const base = prefix.join('_') || (names.length === 2
    ? names.map(short).join('_') : short(names[0]) + '_plus_' + (names.length - 1));
  return automaticName(Array.from(base).slice(0, 44).join('') + '_union', new Set(names.map(key)));
}

function checkPath(path) {
  if (!isAbsolute(path) || path.startsWith('//') || path.startsWith('\\\\')
    || (process.platform === 'win32' && (!/^[a-z]:\\/i.test(path) || path.slice(2).includes(':')))) {
    throw new QueryError('local-file');
  }
  if (process.platform !== 'darwin' && /[*?\[]/.test(path)) throw new QueryError('file-pattern');
}

async function inspect(uri) {
  if (uri?.scheme !== 'file' || uri.authority || typeof uri.fsPath !== 'string') throw new QueryError('local-file');
  const extension = extname(uri.fsPath).toLowerCase();
  if (!['.parquet', '.csv'].includes(extension)) throw new QueryError('local-file');
  checkPath(uri.fsPath);
  const path = await realpath(uri.fsPath);
  checkPath(path);
  if (extname(path).toLowerCase() !== extension) throw new QueryError('local-file');
  const info = await stat(path, { bigint: true });
  if (!info.isFile()) throw new QueryError('local-file');
  return { path, selected: uri.fsPath, dev: info.dev, ino: info.ino, csv: csvOptions(path) };
}

function relativeTo(root, file) {
  const part = relative(root, file);
  return isAbsolute(part) || part === '..' || part.startsWith('..' + sep) ? undefined : part;
}

// Keep the base fixed when files are added or removed, so saved SQL stays meaningful.
function commonDirectory(files) {
  let root = dirname(files[0].selected);
  for (const file of files) {
    while (!relativeTo(root, file.selected) && dirname(root) !== root) root = dirname(root);
  }
  return root;
}

const portable = (path) => path.split(sep).join('/');

// Only the host resolves a selected path and holds the file identity.
class Sources {
  constructor(workspace = false, root) {
    this.root = root;
    this.workspace = workspace;
    this.items = [];
    this.nextId = 1;
  }

  async add(uris) {
    const next = this.items.slice();
    const used = new Set(next.map(({ name }) => key(name)));
    for (const uri of uris) {
      if (!this.workspace && next.length) used.add('data');
      const file = await inspect(uri);
      const previous = next.find((item) => item.selected === file.selected || item.path === file.path);
      if (previous && (previous.path !== file.path || previous.dev !== file.dev || previous.ino !== file.ino)) {
        throw new QueryError('source-changed');
      }
      if (next.some((item) => item.dev === file.dev && item.ino === file.ino)) continue;
      const name = automaticName(basename(file.selected), used);
      used.add(key(name));
      next.push({ ...file, name, id: String(this.nextId++) });
    }
    if (next.length === this.items.length) throw new QueryError('duplicate-file');
    this.root ??= commonDirectory(next);
    for (const item of next.slice(this.items.length)) {
      item.label = portable(relativeTo(this.root, item.selected) ?? item.selected);
    }
    this.items = next;
    this.resetUnion();
  }

  resetUnion() {
    this.union = this.items.length > 1 ? { id: 'union', name: unionName(this.items) } : undefined;
  }

  get(id) {
    const item = this.items.find((source) => source.id === id);
    if (!item) throw new QueryError('unknown-source');
    return item;
  }

  configureCsv(id, options) {
    const item = this.get(id);
    if (!item.csv || !validEncoding(options?.encoding) || typeof options.delimiter !== 'string' || !Object.hasOwn(delimiters, options.delimiter)
      || typeof options.header !== 'boolean' || typeof options.allText !== 'boolean') {
      throw new QueryError('csv-options');
    }
    item.csv = Object.freeze({ encoding: options.encoding, delimiter: options.delimiter, header: options.header, allText: options.allText });
  }

  canName(item, name) {
    return validName(name) && (this.workspace || item === this.items[0] || key(name) !== 'data')
      && ![...this.items, this.union].some((other) => other && other !== item && key(name) === key(other.name));
  }

  editable(id) {
    return id === 'union' && this.union ? this.union : this.get(id);
  }

  rename(id, name) {
    const item = this.editable(id);
    if (!this.canName(item, name)) {
      throw new QueryError('table-name');
    }
    item.name = name;
    if (item === this.union) item.custom = true;
    else if (!this.union?.custom) this.resetUnion();
  }

  removable(item) {
    return this.items.length > 1 && (this.workspace || item !== this.items[0]);
  }

  remove(id) {
    const item = this.get(id);
    if (!this.removable(item)) throw new QueryError('unknown-source');
    this.items = this.items.filter((other) => other !== item);
    this.resetUnion();
  }

  pathReferences() {
    const references = new Map();
    for (const item of this.items) {
      references.set(item.label, item.name);
      references.set(item.selected, item.name);
      references.set(portable(item.selected), item.name);
      if (!isAbsolute(item.label)) references.set('./' + item.label, item.name);
    }
    return references;
  }

  describe() {
    return {
      workspace: this.workspace,
      union: this.union?.name,
      tables: this.items.map((item) => ({
        id: item.id, name: item.name, removable: this.removable(item),
        label: item.label, csv: item.csv,
      })),
    };
  }
}

module.exports = { Sources, validName, csvOptions, delimiters, checkPath };
