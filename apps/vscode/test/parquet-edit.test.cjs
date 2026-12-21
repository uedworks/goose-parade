const assert = require('node:assert/strict');
const { copyFile, mkdtemp, readFile, rm, utimes, symlink, readdir } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { test } = require('node:test');
const { Sources } = require('../sources.cjs');
const { readData } = require('../reader.cjs');
const { saveEditedParquet } = require('../parquet-edit.cjs');

const signal = () => new AbortController().signal;
const uri = (fsPath) => ({ fsPath, scheme: 'file' });
async function setup(t, name = 'multiple-row-groups') {
  const dir = await mkdtemp(join(tmpdir(), 'goose-parade-edit-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "input's.parquet");
  await copyFile(resolve(__dirname, '../../../.local/phase-0/parquet', name + '.parquet'), path);
  const sources = new Sources();
  await sources.add([uri(path)]);
  const file = sources.get('1');
  const data = await readData(file, signal(), '0');
  const out = join(dir, 'edited.parquet');
  const save = (changes, dest = uri(out), sig = signal()) => saveEditedParquet(file, data.revision, changes, dest, sig);
  return { dir, path, file, data, out, save };
}

test('save as applies filtered, sorted physical rows and preserves precision, order and original bytes', async (t) => {
  const { file, path, data, out, save } = await setup(t);
  const bytes = await readFile(path);
  const sorted = await readData(file, signal(), '0', {
    sort: { column: 0, direction: 'asc' }, filters: [{ column: 0, op: 'lte', value: '4' }],
  });
  assert.deepEqual(sorted.rowIds, ['3', '1', '6', '0']);
  const label = "変更'\n); DROP TABLE x; --";
  await save([{ row: sorted.rowIds[0], column: 1, value: label }, { row: '2', column: 0, value: null },
    { row: '0', column: 2, value: '9223372036854775807' }, { row: '1', column: 3, value: '99999999999999999999.9999999999' },
    { row: '0', column: 1, value: '' }]);
  const edited = await readData(out, signal(), '0');
  assert.deepEqual(edited.columns, data.columns);
  data.rows[3][1] = label;
  data.rows[2][0] = null;
  data.rows[0][2] = '9223372036854775807';
  data.rows[1][3] = '99999999999999999999.9999999999';
  data.rows[0][1] = '';
  assert.deepEqual(edited.rows, data.rows);
  assert.deepEqual(await readFile(path), bytes);
});

const patch = { row: '0', column: 0, value: '123' };
test('editing refuses existing output, aliases, nonlocal destinations and stale revisions', async (t) => {
  const { path, save, out } = await setup(t);
  const original = await readFile(path);
  await copyFile(path, out);
  for (const dest of [uri(path), uri(out)]) await assert.rejects(save([patch], dest), { code: 'EEXIST' });
  for (const dest of [uri(out + '.csv'), { ...uri(out), authority: 'host' }, { ...uri(out), scheme: 'https' }]) {
    await assert.rejects(save([patch], dest), /local-parquet/);
  }
  assert.deepEqual(await readFile(path), original);
  if (process.platform !== 'win32') {
    const alias = out + '.parquet';
    await symlink(path, alias);
    await assert.rejects(save([patch], uri(alias)), { code: 'EEXIST' });
    assert.deepEqual(await readFile(path), original);
  }
  await utimes(path, 1000, 1000);
  await assert.rejects(save([patch]), { code: 'source-changed' });
});

test('bad coordinates, lossy casts, duplicate edits and cancellation never publish a partial copy', async (t) => {
  const { dir, save } = await setup(t);
  for (const change of [{ row: '7' }, { row: '-1' }, { row: '0 OR true' }, { column: 5 }, { column: '1' },
    { value: '2147483648' }, { value: '1.9' }, { column: 3, value: '1.12345678901' },
    { column: 4, value: '2025-02-30 13:00:00' }, { column: 1, value: '\0' }]) {
    await assert.rejects(save([{ ...patch, ...change }]));
  }
  for (const changes of [[], [patch, patch], Array(201).fill(patch)]) await assert.rejects(save(changes));
  await assert.rejects(save([patch], undefined, AbortSignal.abort()), { name: 'AbortError' });
  assert.deepEqual(await readdir(dir), ["input's.parquet"]);
});

test('nested and required fields stay read only', async (t) => {
  const { save } = await setup(t, 'required');
  await assert.rejects(save([patch]), { code: 'edit-schema' });
});

test('cell validation prevents overflow, invalid dates and implicit decimal rounding before saving', () => {
  const { validCell } = require('../media/cell-editor.js');
  for (const [type, accepted, rejected] of [
    ['BIGINT', '-9223372036854775808', '9223372036854775808'],
    ['UBIGINT', '18446744073709551615', '-1'],
    ['DECIMAL(4,2)', '0099.99', '100.00'],
    ['DATE', '2024-02-29', '2025-02-29'],
    ['TIMESTAMP', '2025-03-31 12:11:01.123456', '2025-03-31 12:11:01.1234567'],
    ['FLOAT', '3.5e-5', '1e60'],
    ['DOUBLE', '-2.5e+30', '1e-500'],
    ['VARCHAR', '', 'x'.repeat(4001)],
  ]) {
    assert.ok(validCell(type, accepted));
    assert.ok(!validCell(type, rejected));
  }
});

test('equivalent input does not consume the edit limit or round precise values', () => {
  const { sameCell } = require('../media/cell-editor.js');
  for (const [type, original, equivalent, changed] of [
    ['BOOLEAN', 'true', 'TRUE', 'false'],
    ['INTEGER', '4', '+004', '5'],
    ['BIGINT', '9007199254740993', '+9007199254740993', '9007199254740992'],
    ['DECIMAL(38,4)', '-9007199254740993.1200', '-09007199254740993.12', '-9007199254740993.1201'],
    ['DOUBLE', '1', '1.0', '1.0000000000000002'],
    ['FLOAT', '1.25', '1.250000001', '1.250001'],
    ['TIMESTAMP', '2024-02-29 12:30:00', '2024-02-29T12:30:00.000', '2024-02-29 12:30:00.000001'],
    ['VARCHAR', '4', '4', '004'],
    ['VARCHAR', '', '', null],
  ]) {
    assert.equal(sameCell(type, original, equivalent), true, type);
    assert.equal(sameCell(type, original, changed), false, type);
  }
});
