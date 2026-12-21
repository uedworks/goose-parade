const assert = require('node:assert/strict');
const { mkdtemp, readFile, readdir, rm, symlink, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { Sources } = require('../sources.cjs');
const { readData } = require('../reader.cjs');
const { saveEditedCsv } = require('../csv-edit.cjs');

const signal = () => new AbortController().signal;
const uri = (fsPath) => ({ fsPath, scheme: 'file' });
const patch = (row, column, value) => ({ row: String(row), column, value });
async function setup(t, text, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'goose-parade-csv-edit-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "source's.CSV");
  const out = join(root, 'edited.csv');
  await writeFile(path, text);
  const sources = new Sources();
  await sources.add([uri(path)]);
  const file = sources.get('1');
  sources.configureCsv('1', { ...file.csv, ...options });
  const data = await readData(file, signal(), '0');
  const save = (changes, { protect, dest = uri(out), sig = signal(), confirm } = {}) =>
    saveEditedCsv(file, data.revision, changes, dest, sig, protect, confirm);
  return { sources, root, file, data, out, path, save, result: () => readFile(out, 'utf8') };
}

test('CSV edits target source records after sort/filter, preserving BOM, duplicate headers, blank lines and quotes', async (t) => {
  const csv = '\uFEFFid,"名称",名称\r\n003,"改行\r\nあり",\r\n\r\n001,"先頭",""\r\n002,末尾,9007199254740993';
  const { file, save, path, out, result } = await setup(t, csv);
  const sorted = await readData(file, signal(), '0', {
    sort: { column: 0, direction: 'asc' }, filters: [{ column: 0, op: 'gte', value: '002' }],
  });
  assert.deepEqual(sorted.rowIds, ['2', '0']);
  const label = '日本語, "a"\n続き';
  await save([patch(sorted.rowIds[0], 1, label), patch('0', 2, ''), patch('1', 2, null)]);
  assert.equal(await result(), '\uFEFFid,"名称",名称\r\n003,"改行\r\nあり",""\r\n\r\n001,"先頭",\r\n002,"日本語, ""a""\n続き",9007199254740993');
  assert.deepEqual((await readData(out, signal(), '0')).rows, [
    ['003', '改行\r\nあり', ''], ['001', '先頭', null], ['002', label, '9007199254740993'],
  ]);
  assert.equal(await readFile(path, 'utf8'), csv);
});

test('headerless CSV keeps delimiters and no BOM or final newline; handles a column named ordinality', async (t) => {
  for (const [delimiter, d] of [['comma', ','], ['semicolon', ';'], ['tab', '\t'], ['pipe', '|']]) {
    const { save, result } = await setup(t, '0001' + d + 'apple\n0002' + d + 'pear', { delimiter, header: false });
    await save([patch(0, 1, 'a' + d + 'b')]);
    assert.equal(await result(), '0001' + d + '"a' + d + 'b"\n0002' + d + 'pear');
  }
  const { data, save, result } = await setup(t, 'ordinality,v\n01,2\n');
  assert.deepEqual(data.rowIds, ['0']);
  await save([patch(0, 0, '0003')]);
  assert.equal(await result(), 'ordinality,v\n0003,2\n');
});

test('single-column NULL at EOF stays a row and differs from a quoted empty string', async (t) => {
  const { save, result, out } = await setup(t, 'name\n\nlast');
  await save([patch(0, 0, ''), patch(1, 0, null)]);
  assert.equal(await result(), 'name\n""\n\n');
  assert.deepEqual((await readData(out, signal(), '0')).rows, [[''], [null]]);
});

test('formula protection covers the original header, unchanged values and patches unless explicitly off', async (t) => {
  const input = '=key,b,c\n001,=1+1,-12.34\n';
  for (const protect of [undefined, false, 'false']) {
    const { save, result } = await setup(t, input);
    const counts = [];
    await save([patch(0, 0, '@name')], { protect, confirm: (n) => { counts.push(n); return true; } });
    assert.deepEqual(counts, protect === false ? [] : [3]);
    assert.equal(await result(), protect === false ? '=key,b,c\n@name,=1+1,-12.34\n' : "'=key,b,c\n'@name,'=1+1,-12.34\n");
  }
});

test('formula confirmation runs once before publishing, cancellation preserves the source and allows retry', async (t) => {
  const input = 'a,b\n1,safe\n2,@name\n';
  const { save, path, result } = await setup(t, input);
  const changes = [patch(0, 1, 'x;y')];
  const counts = [];
  const confirm = async (n) => {
    counts.push(n);
    await assert.rejects(result(), { code: 'ENOENT' });
    return counts.length === 2;
  };
  assert.equal(await save(changes, { confirm }), false);
  await assert.rejects(result(), { code: 'ENOENT' });
  assert.equal(await save(changes, { confirm }), true);
  assert.deepEqual(counts, [1, 1]);
  assert.equal(await result(), 'a,b\n1,"x;y"\n2,\'@name\n');
  assert.equal(await readFile(path, 'utf8'), input);
});

test('no confirmation for quoting or when edits remove the last formula', async (t) => {
  const { save, result } = await setup(t, 'a,b\n-3,=1+2\n');
  assert.equal(await save([patch(0, 1, 'x;y')], { confirm: assert.fail }), true);
  assert.equal(await result(), 'a,b\n-3,"x;y"\n');
});

test('a source change or abort during formula confirmation prevents publication', async (t) => {
  const { save, path, result } = await setup(t, 'a,b\n1,2\n');
  const changes = [patch(0, 0, '=1')];
  const controller = new AbortController();
  await assert.rejects(save(changes, { sig: controller.signal, confirm: () => {
    controller.abort();
    return true;
  } }), { name: 'AbortError' });
  await assert.rejects(save(changes, { confirm: async () => {
    await writeFile(path, 'a,b\n1,3\n4,5\n');
    return true;
  } }), { code: 'source-changed' });
  await assert.rejects(result(), { code: 'ENOENT' });
});

test('CSV saves cross pages, DuckDB batches and UTF-8 and CRLF chunk boundaries without display truncation', async (t) => {
  const header = 'id,name\r\n';
  const text = 'x'.repeat(65535 - header.length - 3) + 'あ"\r\n"い';
  const first = '0,"' + text.replaceAll('"', '""') + '"\r\n';
  const rest = Array.from({ length: 4100 }, (_, i) => (i + 1) + ',abc\r\n').join('');
  const { file, save, result } = await setup(t, header + first + rest);
  const last = await readData(file, signal(), '41');
  assert.deepEqual(last.rowIds, ['4100']);
  await save([patch(1, 1, 'b'), patch(last.rowIds[0], 1, 'last')]);
  assert.equal(await result(), header + first + rest.replace('1,abc', '1,b').replace('4100,abc', '4100,last'));
});

test('inferred types, changed options or file contents, invalid coordinates and cancellation cannot publish', async (t) => {
  const { sources, save, root, file, path } = await setup(t, 'id,x\n01,b\n');
  const change = patch(0, 1, 'edit');
  for (const bad of [[], [change, change], [patch(1, 1, 'x')], [patch(0, -1, 'x')], [patch(0, 2, 'x')],
    [patch('0x0', 0, 'x')], [patch(0, 0, 2)], [patch(0, 0, 'x'.repeat(4001))], Array(201).fill(change)]) {
    await assert.rejects(save(bad), { code: 'edit-value' });
  }
  await assert.rejects(save([change], { sig: AbortSignal.abort() }), { name: 'AbortError' });
  const original = file.csv;
  sources.configureCsv('1', { ...original, allText: false });
  assert.equal((await readData(file, signal(), '0')).rowIds, undefined);
  await assert.rejects(save([change]), { code: 'csv-edit-mode' });
  for (const different of [{ header: false }, { delimiter: 'tab' }]) {
    sources.configureCsv('1', { ...original, ...different });
    await assert.rejects(save([change]), { code: 'source-changed' });
  }
  sources.configureCsv('1', original);
  await writeFile(path, 'id,x\n01,c\n');
  await assert.rejects(save([change]), { code: 'source-changed' });
  assert.deepEqual(await readdir(root), ["source's.CSV"]);
});

test('only new local CSV destinations are allowed and ambiguous layouts fail closed', async (t) => {
  const text = 'id,x\n01,b\n';
  const { path, save, out } = await setup(t, text);
  const changes = [patch(0, 0, '2')];
  for (const dest of [uri(out + '.parquet'), { ...uri(out), authority: 'host' }, { ...uri(out), scheme: 'https' }]) {
    await assert.rejects(save(changes, { dest }), /local-csv/);
  }
  await assert.rejects(save(changes, { dest: uri(path) }), { code: 'EEXIST' });
  if (process.platform !== 'win32') {
    await symlink(path, out);
    await assert.rejects(save(changes), { code: 'EEXIST' });
  }
  assert.equal(await readFile(path, 'utf8'), text);
  const ambiguous = await setup(t, 'a,b\n1,2,\n');
  await assert.rejects(ambiguous.save(changes), { code: 'csv-layout' });
  await assert.rejects(ambiguous.result(), { code: 'ENOENT' });
});
