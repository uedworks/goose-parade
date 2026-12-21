const assert = require('node:assert/strict');
const { copyFile, mkdtemp, readFile, rename, rm, symlink, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { test } = require('node:test');
const { Sources } = require('../sources.cjs');
const { readData, readMetadata, runSql } = require('../reader.cjs');
const { inspect } = require('../inspection.cjs');
const { toCsv } = require('../csv.cjs');

const signal = () => new AbortController().signal;
const uri = (fsPath) => ({ fsPath, scheme: 'file' });
const execute = (sources, sql) => runSql(sources, signal(), sql);
const options = { encoding: 'utf8', header: true, allText: true, delimiter: 'comma' };

async function setup(t, contents, name = 'items.csv') {
  const root = await mkdtemp(join(tmpdir(), 'goose-parade-csv-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, name);
  await writeFile(path, contents);
  const sources = new Sources(false, root);
  await sources.add([uri(path)]);
  return { root, path, sources, file: sources.get('1') };
}

test('CSV keeps BOM, Unicode, zero padding, quoted newlines, empty text and NULL distinct on round trip', async (t) => {
  const result = {
    columns: ['商品コード', '名前', '金額', 'メモ'],
    rows: [['0001', '果物, "りんご"', '9007199254740993', '二行\r\n目'], ['0002', 'みかん', '', null]],
  };
  const csv = toCsv(result);
  const { path, sources, file } = await setup(t, csv, "O'Brien.CSV");
  assert.equal(file.name, 'O_Brien');
  const preview = await readData(file, signal(), '0');
  assert.deepEqual(preview.rows, result.rows);
  assert.deepEqual(preview.columns.map((c) => c.name), result.columns);
  assert.ok(preview.columns.every((c) => c.type === 'VARCHAR' && c.nullable === '—'));
  assert.equal(preview.fileSize, String(Buffer.byteLength(csv)));
  assert.deepEqual(await readMetadata(file, signal(), '0'), { csv: options, fileSize: preview.fileSize });
  assert.deepEqual((await execute(sources, "SELECT * FROM 'O''Brien.CSV'")).rows, result.rows);
  assert.deepEqual((await execute(sources, 'SELECT * FROM data')).rows, result.rows);
  assert.equal(await readFile(path, 'utf8'), csv);
});

test('CSV pagination, numeric sorting, filtering and inspection share per-file type settings', async (t) => {
  const rows = Array.from({ length: 105 }, (_, i) => [String(i + 1), String(105 - i)]);
  const { sources, file } = await setup(t, 'id,n\n' + rows.join('\n') + '\n');
  const last = await readData(file, signal(), '1');
  assert.deepEqual(last.rows, rows.slice(100));
  assert.equal(last.rowCount, '105');
  assert.ok(last.hasPrevious && !last.hasNext);
  sources.configureCsv('1', { ...options, allText: false });
  const filtered = await readData(file, signal(), '0', {
    filters: [{ column: 1, op: 'gte', value: '99' }], sort: { column: 1, direction: 'asc' },
  });
  assert.equal(filtered.columns[1].type, 'BIGINT');
  assert.equal(filtered.matchCount, '7');
  assert.deepEqual(filtered.rows[0], ['7', '99']);
  assert.deepEqual((await execute(sources, 'SELECT sum(n) FROM items')).rows, [['5565']]);
  const profile = await inspect(sources, signal(), '1', { kind: 'profile' });
  assert.equal(profile.sections[0].rows[1][7], '53');
  sources.configureCsv('1', options);
  assert.equal((await readData(file, signal(), '0')).columns[1].type, 'VARCHAR');
});

test('CSV delimiters and header controls stay local to each source, including during Compare and UNION', async (t) => {
  const { sources, file, root } = await setup(t, '01;first\n02;second');
  const other = join(root, 'items2.csv');
  await writeFile(other, 'column0,column1\n01,first\n02,second');
  await sources.add([uri(other)]);
  sources.configureCsv('1', { ...options, delimiter: 'semicolon', header: false });
  assert.deepEqual(sources.describe().tables[1].csv, options);
  assert.deepEqual((await readData(file, signal(), '0')).rows, [['01', 'first'], ['02', 'second']]);
  assert.deepEqual((await execute(sources, 'SELECT count(*) FROM "' + sources.union.name + '"')).rows, [['4']]);
  const delta = await inspect(sources, signal(), '1', { kind: 'diff', other: '2' });
  assert.ok(delta.sections.every((section) => !section.rows.length));
  for (const [delimiter, sep] of [['pipe', '|'], ['tab', '\t']]) {
    const path = join(root, delimiter + '.csv');
    await writeFile(path, 'x' + sep + 'y\na' + sep + 'b');
    await sources.add([uri(path)]);
    const item = sources.items.at(-1);
    sources.configureCsv(item.id, { ...options, delimiter });
    assert.deepEqual((await readData(item, signal(), '0')).rows, [['a', 'b']]);
  }
});

test('CSV and Parquet join through selected paths and aliases without allowing arbitrary file functions', async (t) => {
  const { sources, root } = await setup(t, 'id,label\n0004,apple\n0002,orange');
  const path = join(root, 'items.parquet');
  await copyFile(resolve(__dirname, '../../../.local/phase-0/parquet/multiple-row-groups.parquet'), path);
  await sources.add([uri(path)]);
  assert.equal(sources.get('2').name, 'items_2');
  for (const [a, b] of [["'items.csv'", "'items.parquet'"], ['items', 'items_2']]) {
    const result = await execute(sources, `SELECT a.id, a.label FROM ${a} a JOIN ${b} b ON a.id::BIGINT = b.row_id ORDER BY b.row_id`);
    assert.deepEqual(result.rows, [['0002', 'orange'], ['0004', 'apple']]);
  }
  await assert.rejects(execute(sources, 'SELECT * FROM "' + sources.union.name + '"'), { code: 'schema-mismatch' });
  assert.throws(() => sources.configureCsv('2', options), { code: 'csv-options' });
  for (const statement of ["SELECT * FROM read_csv('items.csv')", "SELECT * FROM read_csv_auto('items.csv')",
    "SELECT * FROM 'unselected.csv'", "SELECT * FROM '*.csv'", "SELECT * FROM 'https://example.invalid/data.csv'",
    "COPY items TO 'out.csv'", "UPDATE items SET label = 'x'"]) {
    await assert.rejects(execute(sources, statement), { code: 'sql-policy' });
  }
});

test('CSV options reject untrusted values and selected file replacements', async (t) => {
  const { sources, file, path, root } = await setup(t, 'x\n1');
  for (const patch of [{ encoding: 'auto' }, { encoding: null }, { delimiter: 'constructor' }, { delimiter: ",';" }, { header: 1 }, { allText: 'false' }]) {
    assert.throws(() => sources.configureCsv('1', { ...options, ...patch }), { code: 'csv-options' });
  }
  assert.deepEqual(file.csv, options);
  await assert.rejects(sources.add([{ ...uri(path), authority: 'host' }]), { code: 'local-file' });
  if (process.platform !== 'win32') {
    const link = join(root, 'misleading.parquet');
    await symlink(path, link);
    await assert.rejects(sources.add([uri(link)]), { code: 'local-file' });
  }
  await rename(path, join(root, 'old.csv'));
  await writeFile(path, 'x\n2');
  await assert.rejects(readData(file, signal(), '0'), { code: 'source-changed' });
});

test('header-only CSV remains queryable and invalid UTF-8 or inconsistent records fail', async (t) => {
  const { file, sources } = await setup(t, 'code,name\n');
  assert.equal((await readData(file, signal(), '0')).rowCount, '0');
  assert.deepEqual((await execute(sources, 'SELECT * FROM data')).columns, ['code', 'name']);
  for (const body of ['a,b\n1,2\n3,4,5', Buffer.from([97, 10, 0x82, 0xa0, 10])]) {
    const invalid = await setup(t, body);
    await assert.rejects(readData(invalid.file, signal(), '0'));
  }
});

test('CSV count follows header changes and same-size rewrites, including after a self join', async (t) => {
  const { file, sources, path } = await setup(t, 'id\n1\n2\n');
  const count = async () => (await readData(file, signal(), '0')).rowCount;
  assert.equal(await count(), '2');
  assert.equal(await count(), '2');
  assert.deepEqual((await execute(sources, 'SELECT count(*) FROM items a JOIN items b ON a.id = b.id')).rows, [['2']]);
  sources.configureCsv('1', { ...options, header: false });
  assert.equal(await count(), '3');
  await writeFile(path, 'id\n012\n');
  assert.equal(await count(), '2');
});

test('CSV has no declared NULL constraint to compare with Parquet', async (t) => {
  const { sources, root } = await setup(t, 'row_id,label\n1,apple');
  const path = join(root, 'right.parquet');
  await copyFile(resolve(__dirname, '../../../.local/phase-0/parquet/multiple-row-groups.parquet'), path);
  await sources.add([uri(path)]);
  for (const [id, other] of [['1', '2'], ['2', '1']]) {
    const result = await inspect(sources, signal(), id, { kind: 'schema', other });
    assert.ok(!result.sections[0].rows.some(([name, change]) => name === 'label' || change.includes('NULL')));
  }
});
