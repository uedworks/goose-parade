const assert = require('node:assert/strict');
const { copyFile, mkdtemp, readFile, readdir, rm, symlink, utimes, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { test } = require('node:test');
const { Sources } = require('../sources.cjs');
const { readData, readMetadata, readSqlHint, runSql } = require('../reader.cjs');
const { inspect } = require('../inspection.cjs');
const { convertFile } = require('../convert.cjs');
const { saveEditedCsv } = require('../csv-edit.cjs');
const { saveCsv } = require('../csv.cjs');
const { csvBytes } = require('../encoding.cjs');

const signal = new AbortController().signal;
const uri = (fsPath) => ({ fsPath, scheme: 'file' });
const preview = (file) => readData(file, signal, '0');
const legacyText = '商品番号,名前\r\n0001,髙橋①\r\n0002,表ｱあ\r\n';
// Reference bytes from Python's cp932 codec, independent of our writer.
const legacy = Buffer.from('8fa4956994d48d862c96bc914f0d0a303030312ceee08bb487400d0a303030322c955cb182a00d0a', 'hex');
async function setup(t, input, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'goose-parade-convert-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "source's.csv");
  await writeFile(path, input);
  const sources = new Sources();
  const add = async (path) => {
    await sources.add([uri(path)]);
    return sources.items.at(-1);
  };
  const file = await add(path);
  sources.configureCsv('1', { ...file.csv, ...options });
  const to = async (source, name, settings) => {
    const dest = join(dir, name);
    const { revision } = await preview(source);
    assert.equal(await convertFile(source, revision, uri(dest), signal, settings), true);
    return add(dest);
  };
  return { dir, file, path, sources, add, to };
}

test('CP932 works across Data, SQL, Profile, Metadata, Compare and both conversion directions', async (t) => {
  const { file, path, sources, to } = await setup(t, legacy, { encoding: 'cp932' });
  assert.deepEqual(csvBytes(legacyText, 'cp932'), legacy);
  const data = await preview(file);
  const sample = await readSqlHint(file, signal, true);
  assert.deepEqual(sample.rows, data.rows);
  assert.deepEqual(sample.columns.map(({ name }) => name), ['商品番号', '名前']);
  assert.deepEqual(data.rows, [['0001', '髙橋①'], ['0002', '表ｱあ']]);
  assert.equal(data.fileSize, String(legacy.length));
  assert.equal((await readMetadata(file, signal, '0')).csv.encoding, 'cp932');
  assert.equal((await inspect(sources, signal, '1', { kind: 'profile' })).sections[0].rows.length, 2);
  const parquet = await to(file, '変換.parquet');
  assert.deepEqual((await preview(parquet)).rows, data.rows);
  const other = await to(parquet, 'other.csv', { encoding: 'cp932' });
  assert.deepEqual(await readFile(other.path), legacy);
  sources.configureCsv(other.id, { ...other.csv, encoding: 'cp932' });
  assert.equal((await runSql(sources, signal, 'SELECT count(*) FROM data JOIN 変換 USING (商品番号)')).rows[0][0], '2');
  const delta = await inspect(sources, signal, file.id, { kind: 'diff', other: other.id });
  assert.ok(delta.sections.every((section) => !section.rows.length));
  const paired = await inspect(sources, signal, file.id, { kind: 'diff', other: parquet.id, keys: ['商品番号'] });
  assert.deepEqual(paired.metrics.map((metric) => metric.count), ['0', '0', '0', '2']);
  assert.deepEqual(await readFile(path), legacy);
});

test('CP932 preserves control and Windows single bytes and normalizes duplicate double bytes', async (t) => {
  const bytes = Buffer.from('1a1c7f80a0fdfefffbfc', 'hex');
  const { file } = await setup(t, Buffer.concat([Buffer.from('a\n'), bytes, Buffer.from('\n')]), { encoding: 'cp932' });
  const value = '\x1a\x1c\x7f\x80\uf8f0\uf8f1\uf8f2\uf8f3髙';
  assert.deepEqual((await preview(file)).rows, [[value]]);
  assert.equal(csvBytes(value, 'cp932').toString('hex'), '1a1c7f80a0fdfeffeee0');
});

test('SQL decodes only referenced CP932 files, including aliases and combined tables', async (t) => {
  const { file, sources, dir, path, add } = await setup(t, Buffer.from([0x81]), { encoding: 'cp932' });
  const other = join(dir, 'items.csv');
  await writeFile(other, legacy);
  const second = await add(other);
  sources.configureCsv(second.id, { ...second.csv, encoding: 'cp932' });
  const sql = (query) => runSql(sources, signal, query);
  assert.deepEqual((await sql('SELECT 商品番号 FROM items')).rows, [['0001'], ['0002']]);
  await assert.rejects(sql('SELECT * FROM data'), { code: 'cp932-input' });
  const combined = 'SELECT count(*) FROM "' + sources.union.name + '"';
  await assert.rejects(sql(combined), { code: 'cp932-input' });
  await writeFile(path, legacy);
  assert.deepEqual((await sql(combined)).rows, [['4']]);
  assert.equal(file.csv.encoding, 'cp932');
});

test('CP932 edits preserve the encoding and reject unrepresentable text without replacement', async (t) => {
  const { file, dir, path } = await setup(t, legacy, { encoding: 'cp932' });
  const { revision } = await preview(file);
  const out = join(dir, 'out.csv');
  const save = (value) => saveEditedCsv(file, revision, [{ row: '1', column: 1, value }], uri(out), signal);
  await assert.rejects(save('🐥'), { code: 'cp932-output' });
  await assert.rejects(readFile(out), { code: 'ENOENT' });
  await save('日本語,"表"');
  assert.equal(new TextDecoder('shift_jis').decode(await readFile(out)), legacyText.replace('表ｱあ', '"日本語,""表"""'));
  assert.deepEqual(await readFile(path), legacy);
});

test('CP932 lead byte across chunks, pipe trail byte and invalid input', async (t) => {
  const text = 'a|b\n1|' + 'a'.repeat(65529) + '－髙\n2|カナ\n';
  const bytes = csvBytes(text, 'cp932');
  assert.equal(bytes[65535], 0x81);
  assert.equal(bytes[65536], 0x7c);
  const { file, path, dir } = await setup(t, bytes, { encoding: 'cp932', delimiter: 'pipe' });
  const data = await preview(file);
  assert.equal(data.rows.length, 2);
  await saveEditedCsv(file, data.revision, [{ row: '1', column: 1, value: '次' }], uri(join(dir, 'out.csv')), signal);
  assert.deepEqual(await readFile(join(dir, 'out.csv')), csvBytes(text.replace('カナ', '次'), 'cp932'));
  for (const bad of [Buffer.from('610a81', 'hex'), Buffer.from('610a81200a', 'hex'), Buffer.from('\uFEFFa\n1')]) {
    await writeFile(path, bad);
    await assert.rejects(preview(file), { code: 'cp932-input' });
  }
});

test('conversion uses all rows in file order with NULL, quotes, newlines and long untruncated values', async (t) => {
  const rows = Array.from({ length: 4200 }, (_, i) => String(i).padStart(6, '0') + ',,"",tail');
  rows[4000] = '004000,,"","' + '長'.repeat(5000) + ',""x""\r\n続き"';
  const input = 'code,a,b,c\r\n' + rows.join('\r\n') + '\r\n';
  const { file, dir, add, to } = await setup(t, input);
  const page = await readData(file, signal, '1', {
    filters: [{ column: 0, op: 'gte', value: '004000' }], sort: { column: 0, direction: 'desc' },
  });
  assert.equal(page.matchCount, '200');
  const out = join(dir, 'all.parquet');
  await convertFile(file, page.revision, uri(out), signal);
  const parquet = await add(out);
  const data = await preview(parquet);
  assert.equal(data.rowCount, '4200');
  assert.deepEqual(data.rows[0], ['000000', null, '', 'tail']);
  assert.ok(data.columns.every(({ type }) => type === 'VARCHAR'));
  const csv = await to(parquet, 'all.csv');
  assert.ok((await readFile(csv.path, 'utf8')) === '\uFEFF' + input);
});

test('inferred and headerless CSV, header-only CSV and empty Parquet are convertible', async (t) => {
  const { file, to } = await setup(t, '001;5\n002;10', { delimiter: 'semicolon', header: false, allText: false });
  const typed = await preview(await to(file, 'typed.parquet'));
  assert.deepEqual(typed.rows, [['001', '5'], ['002', '10']]);
  assert.deepEqual(typed.columns.map(({ type }) => type), ['VARCHAR', 'BIGINT']);
  const empty = await setup(t, 'a,b\n');
  const parquet = await empty.to(empty.file, 'empty.parquet');
  const csv = await empty.to(parquet, 'empty.csv');
  assert.equal(await readFile(csv.path, 'utf8'), '\uFEFFa,b\r\n');
});

test('BIGINT, DECIMAL and microsecond timestamps never round through JavaScript numbers', async (t) => {
  const { dir, add, to } = await setup(t, 'id\n0\n');
  const input = join(dir, 'typed.parquet');
  await copyFile(resolve(__dirname, '../../../.local/phase-0/parquet/multiple-row-groups.parquet'), input);
  const csv = await to(await add(input), 'typed.csv');
  const data = await preview(csv);
  assert.deepEqual(data.rows[1], ['2', '', '-9007199254740993', '-12345678901234567890.9876543210', '1969-12-31 23:59:59.999999']);
});

test('CSV conversion protects headers and values, confirms once and rechecks identity before publishing', async (t) => {
  const { file, dir, to } = await setup(t, '@name,n\n=1+2,-4\n');
  const parquet = await to(file, 'data.parquet');
  const { revision } = await preview(parquet);
  const output = join(dir, 'output.csv');
  const convert = (confirm) => convertFile(parquet, revision, uri(output), signal, { confirm });
  assert.equal(await convert(async (n) => {
    assert.equal(n, 2);
    await assert.rejects(readFile(output), { code: 'ENOENT' });
    return false;
  }), false);
  await assert.rejects(convert(async () => {
    await utimes(parquet.path, 100, 100);
    return true;
  }), { code: 'source-changed' });
  await assert.rejects(readFile(output), { code: 'ENOENT' });
  const csv = await to(parquet, 'protected.csv', { confirm: (n) => n === 2 });
  assert.equal(await readFile(csv.path, 'utf8'), "\uFEFF'@name,n\r\n'=1+2,-4\r\n");
  const raw = await to(parquet, 'raw.csv', { protectFormulas: false, confirm: assert.fail });
  assert.equal(await readFile(raw.path, 'utf8'), '\uFEFF@name,n\r\n=1+2,-4\r\n');
});

test('conversion rejects stale settings, existing files, links, remote output, wrong extensions and aborted jobs', async (t) => {
  const { file, sources, dir, path } = await setup(t, 'a\n01\n');
  const { revision } = await preview(file);
  const out = join(dir, 'out.parquet');
  const convert = (dest, sig = signal) => convertFile(file, revision, dest, sig);
  await assert.rejects(convert(uri(path)), /local-parquet/);
  await assert.rejects(convert({ ...uri(out), authority: 'host' }), /local-parquet/);
  await assert.rejects(convert(uri(out), AbortSignal.abort()), { name: 'AbortError' });
  sources.configureCsv(file.id, { ...file.csv, encoding: 'cp932' });
  await assert.rejects(convert(uri(out)), { code: 'source-changed' });
  assert.deepEqual(await readdir(dir), ["source's.csv"]);
  sources.configureCsv(file.id, { ...file.csv, encoding: 'utf8' });
  await writeFile(out, 'original');
  await assert.rejects(convert(uri(out)), { code: 'EEXIST' });
  assert.equal(await readFile(out, 'utf8'), 'original');
  if (process.platform !== 'win32') {
    const link = join(dir, 'link.parquet');
    await symlink(path, link);
    await assert.rejects(convert(uri(link)), { code: 'EEXIST' });
  }
  assert.equal(await readFile(path, 'utf8'), 'a\n01\n');
});

test('unrepresentable CP932 conversion and SQL export fail closed; UTF-8 retry is lossless', async (t) => {
  const { file, dir, to } = await setup(t, 'x\n🐥\n');
  const parquet = await to(file, 'data.parquet');
  await assert.rejects(to(parquet, 'legacy.csv', { encoding: 'cp932' }), { code: 'cp932-output' });
  const result = { columns: ['x'], rows: [['🐥']] };
  const out = uri(join(dir, 'sql.csv'));
  await assert.rejects(saveCsv(out, result, true, undefined, 'cp932'), { code: 'cp932-output' });
  assert.deepEqual((await readdir(dir)).sort(), ['data.parquet', "source's.csv"]);
  const csv = await to(parquet, 'utf8.csv');
  assert.deepEqual((await preview(csv)).rows, result.rows);
});
