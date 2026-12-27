const assert = require('node:assert/strict');
const { copyFile, mkdtemp, readdir, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { test } = require('node:test');
const binding = require.resolve('../runtime/duckdb.cjs');
// The packaged network suite also runs these tests with a preloaded binding.
const beforeImport = require.cache[binding];
const { readData, readMetadata, readSqlHint, runSql, displayValue } = require('../reader.cjs');
const afterImport = require.cache[binding];

const fixtures = resolve(__dirname, '../../../.local/phase-0/parquet');
const populated = join(fixtures, 'multiple-row-groups.parquet');
const load = join(fixtures, 'load.parquet');
const signal = () => new AbortController().signal;

test('reader import defers DuckDB and preloading reuses the same module', () => {
  assert.equal(afterImport, beforeImport);
  const { loadRuntime } = require('../reader.cjs');
  const loaded = loadRuntime();
  assert.equal(loaded, require.cache[binding].exports);
  assert.equal(loadRuntime(), loaded);
});

test('SQL hints can read names and types without returning rows and cap samples at 20', async () => {
  const schema = await readSqlHint(load, signal(), false);
  assert.deepEqual(schema.columns[0], { name: 'row_id', type: 'INTEGER' });
  assert.equal(schema.rows, undefined);
  const sample = await readSqlHint(load, signal(), true);
  assert.deepEqual(sample.columns, schema.columns);
  assert.equal(sample.rows.length, 20);
  assert.equal(sample.rows[0][2], '9007199254740993');
  assert.equal(sample.rows.at(-1)[0], '20');
  assert.throws(() => readSqlHint(load, AbortSignal.abort(), true), { name: 'AbortError' });
});

test('data retains file order and numeric precision, including empty and last pages', async () => {
  const first = await readData(populated, signal(), '0');
  assert.equal(first.rowCount, '7');
  assert.deepEqual(first.rows.map(([id]) => id), ['4', '2', '6', '1', '5', '7', '3']);
  assert.deepEqual(first.rows[3], ['1', null, '9007199254740993', '12345678901234567890.1234567890', '2024-02-29 12:34:56.123456']);
  assert.equal(first.rows[1][1], '');
  const second = await readData(load, signal(), '1');
  assert.equal(second.rows[0][0], '101');
  assert.equal(second.rows.length, 100);
  const last = await readData(load, signal(), '999999999999999999');
  assert.equal(last.rows.at(-1)[0], '1048576');
  assert.equal(last.rows.length, 76);
  assert.equal(last.hasNext, false);
  const empty = await readData(join(fixtures, 'empty.parquet'), signal(), '2');
  assert.equal(empty.columns.length, 5);
  assert.deepEqual(empty.rows, []);
  assert.equal(empty.index, '0');
});

test('Parquet metadata exposes footer, row groups and key-value entries', async () => {
  const data = await readMetadata(populated, signal(), '0');
  assert.equal(data.fileSize, '3923');
  assert.equal(data.groupCount, '3');
  assert.deepEqual(data.groups.map(([id, rows]) => [id, rows]), [['0', '3'], ['1', '3'], ['2', '1']]);
  assert.ok(data.attributes.some(([key, value]) => key === 'duck_parade_fixture' && value === 'phase-0-v1'));
});

test('macOS opens the selected file literally even when its name matches other files as a glob',
  { skip: process.platform !== 'darwin' }, async () => {
    const scratch = await mkdtemp(join(tmpdir(), 'goose-parade-literal-path-'));
    try {
      const literal = join(scratch, 'report*.parquet');
      await copyFile(populated, literal);
      await copyFile(join(fixtures, 'empty.parquet'), join(scratch, 'report2.parquet'));
      assert.equal((await readData(literal, signal(), '0')).rowCount, '7');
      assert.deepEqual((await runSql(literal, signal(), 'SELECT count(*) FROM data')).rows, [['7']]);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });

test('SQL supports aggregates, grouped results, aliases, CTEs and limited results', async () => {
  const aggregate = await runSql(populated, signal(), 'SELECT count(*) AS n, sum(row_id) AS total FROM data');
  assert.deepEqual(aggregate, { columns: ['n', 'total'], types: ['BIGINT', 'HUGEINT'], rows: [['7', '28']], truncated: false });
  const cte = await runSql(populated, signal(), `
    WITH ids AS (SELECT row_id AS n FROM data WHERE row_id BETWEEN 2 AND 5)
    SELECT count(*) AS c, max(n) AS m FROM ids
  `);
  assert.deepEqual(cte.rows, [['4', '5']]);
  const distinct = await runSql(populated, signal(), 'SELECT COUNT(DISTINCT label) FILTER (WHERE row_id > 1) AS n FROM data');
  assert.deepEqual(distinct.rows, [['6']]);
  const grouped = await runSql(populated, signal(), 'SELECT label, COUNT(*) AS c FROM data GROUP BY label ORDER BY c DESC, label NULLS FIRST LIMIT 2');
  assert.deepEqual(grouped.types, ['VARCHAR', 'BIGINT']);
  assert.deepEqual(grouped.rows, [[null, '1'], ['', '1']]);
  const long = await runSql(load, signal(), 'SELECT row_id FROM data ORDER BY row_id');
  assert.equal(long.rows.length, 100);
  assert.equal(long.rows[99][0], '100');
  assert.equal(long.truncated, true);
});

test('SQL gate blocks other sources, state changes, runtime facilities and multiple statements', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'goose-parade-policy-'));
  try {
    const file = join(scratch, 'selected.parquet');
    await copyFile(populated, file);
    await copyFile(populated, join(scratch, 'other.parquet'));
    const deny = [
      "SELECT * FROM read_parquet('other.parquet')",
      "SELECT * FROM read_parquet('https://goose-parade.invalid/data.parquet')",
      'SELECT * FROM other',
      'SELECT * FROM information_schema.tables',
      'SELECT * FROM duckdb_settings()',
      "SELECT getenv('GOOSE_PARADE_TEST') FROM data",
      "SELECT * FROM query('SELECT 1')",
      "SELECT * FROM data; COPY data TO 'output.parquet'",
      'SELECT 1; SELECT 2',
      'UPDATE data SET row_id = 0',
      'SET enable_external_access = true',
      'INSTALL httpfs',
      "ATTACH 'output.duckdb'",
      "WITH x AS (SELECT * FROM read_parquet('other.parquet')) SELECT * FROM x",
      'SELECT sum(row_id) OVER () FROM data',
    ];
    for (const sql of deny) await assert.rejects(runSql(file, signal(), sql), { code: 'sql-policy' }, sql);
    assert.deepEqual((await readdir(scratch)).sort(), ['other.parquet', 'selected.parquet']);
    assert.deepEqual((await runSql(file, signal(), "SELECT 'COPY; INSTALL' AS literal FROM data LIMIT 1")).rows,
      [['COPY; INSTALL']]);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test('abort an active SQL query and run a new query afterwards', async () => {
  const controller = new AbortController();
  const running = runSql(load, controller.signal,
    'SELECT SUM((a.row_id + b.row_id) % 17) FROM data a CROSS JOIN data b WHERE a.row_id <= 2048');
  const timer = setTimeout(() => controller.abort(), 100);
  try {
    await assert.rejects(running, (error) => error.name === 'AbortError' || /interrupt/i.test(error.message));
  } finally {
    clearTimeout(timer);
  }
  assert.deepEqual((await runSql(load, signal(), 'SELECT count(*) FROM data')).rows, [['1048576']]);
});

test('Data sorts and filters the whole file before paging and keeps the footer total', async () => {
  const view = { sort: { column: 0, direction: 'desc' }, filters: [{ column: 0, op: 'gt', value: '1048400' }] };
  const first = await readData(load, signal(), '0', view);
  assert.equal(first.matchCount, '176');
  assert.equal(first.rowCount, '1048576');
  assert.equal(first.rows[0][0], '1048576');
  const last = await readData(load, signal(), '1', view);
  assert.equal(last.rows.length, 76);
  assert.equal(last.rows[0][0], '1048476');
  assert.equal(last.rows.at(-1)[0], '1048401');
  assert.equal(last.hasNext, false);
});

test('column filters preserve precision, distinguish empty and NULL and bind literal values', async () => {
  const filter = async (...filters) => (await readData(populated, signal(), '0', { filters })).rows.map(([id]) => id);
  assert.deepEqual(await filter({ column: 1, op: 'null' }), ['1']);
  assert.deepEqual(await filter({ column: 1, op: 'eq', value: '' }), ['2']);
  assert.deepEqual(await filter({ column: 1, op: 'present' }, { column: 0, op: 'lte', value: '2' }), ['2']);
  assert.deepEqual(await filter({ column: 1, op: 'contains', value: "%' OR 1=1 --" }), []);
  assert.deepEqual(await filter({ column: 3, op: 'eq', value: '12345678901234567890.1234567890' }), ['1']);
  const sorted = await readData(populated, signal(), '0', { filters: [], sort: { column: 1, direction: 'asc' } });
  assert.equal(sorted.rows.at(-1)[1], null);
  for (const view of [null, { filters: [{ column: 5, op: 'null' }] }, { filters: [{ column: 0, op: 'invalid', value: 'x' }] },
    { filters: [], sort: { column: 0, direction: 'desc; DROP' } }, { filters: [{ column: 0, op: 'eq', value: 'a'.repeat(513) }] }]) {
    await assert.rejects(readData(populated, signal(), '0', view), { code: 'column' });
  }
});

test('ties keep file order across page boundaries and NULLs come last', async () => {
  const view = { filters: [{ column: 1, op: 'null' }], sort: { column: 1, direction: 'desc' } };
  const first = await readData(load, signal(), '0', view);
  const second = await readData(load, signal(), '1', view);
  assert.equal(first.rows.length, 100);
  assert.equal(second.rows.length, 100);
  const ids = [...first.rows, ...second.rows].map(([id]) => Number(id));
  assert.ok(ids.every((id, i) => !i || id > ids[i - 1]));
});

test('SQL keeps full cell values for CSV and shortens only the Webview payload', async () => {
  const text = 'あ'.repeat(4111);
  const result = await runSql(populated, signal(), `SELECT '${text}' AS value FROM data LIMIT 1`);
  assert.equal(result.rows[0][0], text);
  assert.equal(displayValue(result.rows[0][0]), text.slice(0, 4000) + '…');
});
