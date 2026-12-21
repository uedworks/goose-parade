const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mkdtemp, readFile, rm } = require('node:fs/promises');
const { resolve, join } = require('node:path');
const { tmpdir } = require('node:os');
const { DuckDBInstance } = require('../runtime/duckdb.cjs');
const { Sources } = require('../sources.cjs');
const { readData } = require('../reader.cjs');
const { inspect } = require('../inspection.cjs');
const { saveReport, toMarkdown } = require('../report.cjs');

const uri = (fsPath) => ({ fsPath, scheme: 'file' });
const root = resolve(__dirname, '../../../.local/phase-0/parquet');
const run = (sources, options, id = '1') => inspect(sources, new AbortController().signal, id, options);

async function fixtures(...names) {
  const sources = new Sources(true, root);
  await sources.add(names.map((name) => uri(join(root, name + '.parquet'))));
  return sources;
}

async function generated(t, ...queries) {
  const folder = await mkdtemp(join(tmpdir(), 'goose-parade-inspection-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const sources = new Sources(true, folder);
  const db = await DuckDBInstance.create(':memory:');
  try {
    const c = await db.connect();
    try {
      for (const [index, query] of queries.entries()) {
        const file = join(folder, 'sample' + index + '.parquet');
        await c.run(`COPY (${query}) TO '${file.replaceAll("'", "''")}' (FORMAT PARQUET)`);
        await sources.add([uri(file)]);
      }
    } finally { c.disconnectSync(); }
  } finally { db.closeSync(); }
  return sources;
}

test('profile computes exact full-file counts, numeric statistics and precise decimal bounds', async () => {
  const sources = await fixtures('multiple-row-groups', 'empty', 'load');
  const { sections: [{ rows }] } = await run(sources, { kind: 'profile' });
  assert.deepEqual(rows[0], ['row_id', 'INTEGER', '0', '0.00%', '7', '1', '7', '4', '2']);
  assert.deepEqual(rows[1].slice(2), ['1', '14.29%', '6', '', '合成', '—', '—']);
  assert.equal(rows[3][6], '12345678901234567890.1234567890');
  assert.equal(rows[4][6], '2024-02-29 12:34:56.123456');
  const empty = await run(sources, { kind: 'profile' }, '2');
  assert.deepEqual(empty.sections[0].rows[0].slice(2), ['0', '—', '0', null, null, null, null]);
  const big = await run(sources, { kind: 'profile' }, '3');
  assert.equal(big.sections[0].rows[0][4], '1,048,576');
  assert.equal(big.sections[0].rows[1][2], '149,797');
});

test('top-level constraints survive nested fields with the same name in Schema and Compare', async () => {
  const sources = await fixtures('required', 'optional');
  const data = await readData(sources.get('1'), new AbortController().signal, '0');
  assert.deepEqual(data.columns.map((column) => column.nullable), ['NO', 'NO', 'YES']);
  const schema = await run(sources, { kind: 'schema', other: '2' });
  assert.deepEqual(schema.sections[0].rows, [['id', 'NULL 制約', 2, 'BIGINT', 'NO', 2, 'BIGINT', 'YES']]);
  assert.match((await run(sources, { kind: 'diff', other: '2' })).summary, /行データ一致/);
});

test('profile keeps low digits of large integers and decimals even when the sum exceeds 38 digits', async () => {
  const sources = await fixtures('required');
  const result = await run(sources, { kind: 'profile' });
  const rows = result.sections[0].rows;
  assert.deepEqual(rows[1].slice(-2), ['9007199254740992.5', '0.5']);
  assert.deepEqual(rows[2].slice(-2), ['999999999999999999999999999999999999.985', '0.005']);
  assert.ok(toMarkdown({ result, files: sources.items }).includes('9007199254740992.5 | 0.5'));
});

test('profile handles negative, unsigned, sparse and entirely NULL numeric columns', async (t) => {
  const sources = await generated(t, `SELECT a::BIGINT AS a, b::UBIGINT AS b, c::DECIMAL(20,3) AS c,
      NULL::BIGINT AS d, NULL::DECIMAL(10,4) AS e, f::BIGINT AS f FROM (VALUES
    (-10000000000000000, 18446744073709551615, -0.001, -9223372036854775808),
    (-10000000000000002, 18446744073709551614,  0.000,  9223372036854775807),
    (NULL, NULL, NULL, NULL)) t(a,b,c,f)`);
  const { sections: [{ rows }] } = await run(sources, { kind: 'profile' });
  assert.deepEqual(rows.map((row) => row.slice(-2)), [
    ['-10000000000000001', '1'], ['18446744073709551614.5', '0.5'], ['-0.0005', '0.0005'],
    [null, null], [null, null], ['-0.5', String(2 ** 63)],
  ]);
});

test('frequency ranks NULL separately, limits output and stops on invalid columns', async () => {
  const sources = await fixtures('multiple-row-groups', 'load');
  const result = await run(sources, { kind: 'distribution', column: 4 });
  assert.deepEqual(result.sections[0].rows[0], [null, '5', '71.43%']);
  const top = await run(sources, { kind: 'distribution', column: 0 }, '2');
  assert.equal(top.sections[0].rows.length, 10);
  assert.equal(top.sections[0].rows[0][2], '<0.01%');
  for (const bad of [{ kind: 'distribution', column: -1 }, { kind: 'duplicates', keys: ['0'] },
    { kind: 'duplicates', keys: [1, 1] }, { kind: 'duplicates', keys: [] }]) {
    await assert.rejects(run(sources, bad), { code: 'column' });
  }
});

test('composite key validation separates incomplete keys and duplicate excess rows', async (t) => {
  const sources = await generated(t, 'SELECT * FROM (VALUES (1,2), (1,2), (1,2), (1,3), (NULL,2), (1,NULL)) t("a, b", "key")');
  const report = await run(sources, { kind: 'duplicates', keys: [0, 1] });
  assert.match(report.summary, /重複 1 組 · 余分な行 2 件 · NULL を含む行 2 件/);
  assert.deepEqual(report.sections[0].rows, [['1', '2', '3']]);
  const normal = await fixtures('multiple-row-groups', 'empty');
  assert.match((await run(normal, { kind: 'duplicates', keys: [0] })).summary, /重複・NULL なし/);
  assert.match((await run(normal, { kind: 'duplicates', keys: [0] }, '2')).summary, /空ファイル/);
});

test('row comparison aligns columns by name, ignores order, preserves NULL and multiplicities', async (t) => {
  const sources = await generated(t,
    "SELECT * FROM (VALUES (1,'a'), (1,'a'), (2,NULL), (3,'b')) t(id, label)",
    "SELECT * FROM (VALUES (NULL,2), ('a',1), (NULL,2), ('b',3)) t(label, id)",
    "SELECT * FROM (VALUES ('b',3), (NULL,2), ('a',1), ('a',1)) t(label, id)",
    'SELECT 1::BIGINT AS id, 2 AS extra');
  const schema = await run(sources, { kind: 'schema', other: '2' });
  assert.deepEqual(schema.sections[0].rows.map((row) => row[1]), ['順序', '順序']);
  const diff = await run(sources, { kind: 'diff', other: '2' });
  assert.deepEqual(diff.sections.map((s) => s.rows), [[['1', 'a']], [['2', null]]]);
  assert.match((await run(sources, { kind: 'diff', other: '3' })).summary, /行データ一致/);
  const mismatch = await run(sources, { kind: 'diff', other: '4' });
  assert.match(mismatch.notes, /比較はできません/);
  // DuckDB writes the literal id as REQUIRED, the VALUES column as OPTIONAL.
  assert.deepEqual(mismatch.sections[0].rows.map((row) => row[1]), ['型・NULL 制約', '変更前のみ', '変更後のみ']);
  assert.throws(() => run(sources, { kind: 'diff', other: '1' }), { code: 'same-source' });
  assert.throws(() => run(sources, { kind: 'diff', other: '99' }), { code: 'unknown-source' });
});

test('comparison counts full differences and limits each side to 50 sample rows', async (t) => {
  const sources = await generated(t, 'SELECT * FROM range(120)', 'SELECT * FROM range(120, 300)');
  const report = await run(sources, { kind: 'diff', other: '2' });
  assert.equal(report.summary, '変更前のみ 120 行 · 変更後のみ 180 行');
  assert.deepEqual(report.sections.map((s) => s.rows.length), [50, 50]);
  const controller = new AbortController();
  controller.abort();
  assert.throws(() => inspect(sources, controller.signal, '1', { kind: 'profile' }), { name: 'AbortError' });
});

test('Markdown escapes values, omits absolute paths and only creates new local reports', async (t) => {
  const sources = await generated(t, "SELECT '<a>|[x](y)' AS title");
  const result = await run(sources, { kind: 'distribution', column: 0 });
  const file = sources.items[0];
  const report = { result, files: [{ ...file, label: file.path }] };
  const md = toMarkdown(report);
  assert.ok(!md.includes(file.path));
  assert.ok(!md.includes('<a>') && !md.includes('[x](') && md.includes('&#124;'));
  const target = uri(file.path + '.md');
  await saveReport(target, report);
  assert.equal(await readFile(target.fsPath, 'utf8'), md);
  await assert.rejects(saveReport(target, report), { code: 'EEXIST' });
  await assert.rejects(saveReport(uri(file.path), report), /local-md/);
});

test('concurrent in-host inspections keep their own selected files', async () => {
  const sources = await fixtures('multiple-row-groups', 'empty');
  const reports = await Promise.all(['1', '2', '1', '2'].map((id) => run(sources, { kind: 'profile' }, id)));
  assert.deepEqual(reports.map((report) => report.sections[0].rows[0][4]), ['7', '0', '7', '0']);
});

test('English inspection labels and reports leave Japanese column names and data intact', async (t) => {
  const { messagesFor } = require('../media/messages.js');
  const ui = messagesFor('en');
  const sources = await generated(t, 'SELECT \'右のみ\' AS "列の統計"', 'SELECT \'左のみ\' AS "列の統計"');
  const english = (options) => inspect(sources, new AbortController().signal, '1', options, ui);
  const distribution = await english({ kind: 'distribution', column: 0 });
  assert.equal(distribution.summary, '1 row · 1 distinct value');
  assert.equal(distribution.sections[0].heading, '列の統計');
  assert.deepEqual(distribution.sections[0].rows[0], ['右のみ', '1', '100.00%']);
  const keys = await english({ kind: 'duplicates', keys: [0] });
  assert.match(keys.summary, /^No duplicates or NULLs/);
  assert.deepEqual(keys.sections[0].columns, ['列の統計', 'Occurrences']);
  const schema = await english({ kind: 'schema', other: '2' });
  assert.match(schema.summary, /^Schemas match/);
  const result = await english({ kind: 'diff', other: '2' });
  assert.equal(result.summary, 'Before only · 1 row / After only · 1 row');
  assert.equal(result.sections[0].heading, 'Before only');
  assert.deepEqual(result.sections[0].rows, [['右のみ']]);
  const markdown = toMarkdown({ result, files: sources.items, ui });
  assert.match(markdown, /# GOOSE PARADE · Row comparison/);
  assert.match(markdown, /- Before · /);
  assert.match(markdown, /\| 列の統計 \|/);
  assert.match(markdown, /\| 右のみ \|/);
});

test('keys align reordered rows and columns, count rows once and show changed cells', async (t) => {
  const sources = await generated(t,
    "SELECT * FROM (VALUES (1, 'a', 10), (2, NULL, 20), (3, 'c', 30)) t(id, name, cost)",
    "SELECT * FROM (VALUES (30, 'c', 3), (40, 'd', 4), (25, '', 2)) t(cost, name, id)");
  const compare = (other, id) => run(sources, { kind: 'diff', other, keys: ['id'] }, id);
  const result = await compare('2', '1');
  assert.deepEqual(result.metrics.map((s) => s.count), ['1', '1', '1', '1']);
  assert.deepEqual(result.sections.map((s) => s.kind), ['changed', 'added', 'removed']);
  assert.deepEqual(result.sections[0].columns, ['id', '変更列', '変更前', '変更後']);
  assert.deepEqual(result.sections[0].rows, [['2', 'name', null, ''], ['2', 'cost', '20', '25']]);
  assert.deepEqual(result.sections[1].rows, [['4', 'd', '40']]);
  assert.deepEqual(result.sections[2].rows, [['1', 'a', '10']]);
  const reverse = await compare('1', '2');
  assert.deepEqual(reverse.sections[0].rows[0], ['2', 'cost', '25', '20']);
  assert.deepEqual(reverse.sections[1].rows, [['10', 'a', '1']]);
  const md = toMarkdown({ result, files: sources.items });
  assert.match(md, /変更前.*sample0/);
  assert.match(md, /キー列.*id/);
  assert.ok(md.includes('| 2 | name | `NULL` | `""` |'));
});

test('composite keys validate both files and reject missing, duplicated or untrusted selectors', async (t) => {
  const sources = await generated(t,
    "SELECT * FROM (VALUES (1, 2, 'a'), (1, 3, 'b')) t(id, part, label)",
    "SELECT * FROM (VALUES (1, 3, 'c'), (1, 2, 'a')) t(id, part, label)",
    "SELECT 1 id, NULL::INTEGER AS part, 'a' label",
    "SELECT 1 id, 2 AS part, 'a' label");
  const keyed = (id, other, keys) => run(sources, { kind: 'diff', other, keys }, id);
  assert.deepEqual((await keyed('1', '2', ['id', 'part'])).sections[0].rows, [['1', '3', 'label', 'b', 'c']]);
  for (const keys of [['id', 'id'], [0], [null], ['id; --'], 'id']) {
    await assert.rejects(keyed('1', '2', keys), { code: 'column' });
  }
  await assert.rejects(keyed('1', '2', ['id']), { code: 'duplicate-key-left' });
  await assert.rejects(keyed('4', '2', ['id']), { code: 'duplicate-key-right' });
  await assert.rejects(keyed('3', '1', ['part']), { code: 'null-key-left' });
  await assert.rejects(keyed('1', '3', ['part']), { code: 'null-key-right' });
  assert.deepEqual(await keyed('1', '2', []), await run(sources, { kind: 'diff', other: '2' }));
});

test('key-only and empty tables have correct totals, stable limits and a schema fallback', async (t) => {
  const sources = await generated(t,
    'SELECT i AS id FROM range(120) t(i)', 'SELECT i AS id FROM range(80, 200) t(i)',
    'SELECT i AS id FROM range(0) t(i)', 'SELECT 1 AS id');
  const keyed = (id, other) => run(sources, { kind: 'diff', other, keys: ['id'] }, id);
  const result = await keyed('1', '2');
  assert.deepEqual(result.metrics.map((s) => s.count), ['80', '80', '0', '40']);
  assert.deepEqual(result.sections.map((s) => s.rows.length), [50, 50]);
  assert.deepEqual(result.sections[0].rows[0], ['120']);
  assert.deepEqual((await keyed('3', '2')).metrics.map((s) => s.count), ['120', '0', '0', '0']);
  assert.equal((await keyed('1', '4')).incompatible, true);
});

test('keyed comparison preserves exact values, escaped labels and English report headings', async (t) => {
  const sources = await generated(t, ...[0, 1].map((i) =>
    `SELECT 9007199254740993::BIGINT AS "key|x", 123456789012345678.000${i}::DECIMAL(22,4) AS "a'b"`));
  const ui = require('../media/messages.js').messagesFor('en');
  const result = await inspect(sources, new AbortController().signal, '1',
    { kind: 'diff', other: '2', keys: ['key|x'] }, ui);
  assert.deepEqual(result.sections[0].rows[0],
    ['9007199254740993', "a'b", '123456789012345678.0000', '123456789012345678.0001']);
  const md = toMarkdown({ result, files: sources.items, ui });
  assert.match(md, /Key columns.*key&#124;x/);
  assert.match(md, /Changed column \| Before \| After/);
});

test('keyed counts cover all rows and sample at most 50 changed cells', async (t) => {
  const sources = await generated(t, ...[0, 1, 0].map((i) =>
    `SELECT i AS id, i + ${i} AS n, i - ${i} AS m FROM range(210) t(i)`));
  const keyed = (other) => run(sources, { kind: 'diff', other, keys: ['id'] });
  const result = await keyed('2');
  assert.equal(result.metrics[2].count, '210');
  assert.equal(result.sections[0].rows.length, 50);
  assert.deepEqual(result.sections[0].rows.at(-1), ['24', 'm', '24', '23']);
  assert.deepEqual((await keyed('3')).sections, []);
});
