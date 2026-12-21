const assert = require('node:assert/strict');
const { copyFile, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { test } = require('node:test');
const { Sources } = require('../sources.cjs');
const SqlContext = require('../media/sql-context.js');
const { columnText } = require('../media/column-completion.js');
const { runSql, readData, readSources } = require('../reader.cjs');
const { DuckDBInstance } = require('../runtime/duckdb.cjs');

const fixtures = resolve(__dirname, '../../../.local/phase-0/parquet');
const uri = (fsPath) => ({ scheme: 'file', fsPath });
const populated = uri(join(fixtures, 'multiple-row-groups.parquet'));
const empty = uri(join(fixtures, 'empty.parquet'));
const signal = () => new AbortController().signal;
const execute = (sources, sql) => runSql(sources, signal(), sql);

test('README walkthrough keeps leading zeros and reproduces the illustrated city totals', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'goose-parade-orders-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const guide = await readFile(join(__dirname, '../README.md'), 'utf8');
  const csv = guide.match(/```csv\n([\s\S]*?)```/)[1];
  const sql = guide.match(/```sql\n([\s\S]*?)```/)[1];
  const orders = join(folder, 'orders.csv');
  await writeFile(orders, csv);
  const sources = new Sources(false, folder);
  await sources.add([uri(orders)]);
  const data = await readData(sources.items[0], signal(), '0');
  assert.equal(data.rows[0][0], '001');
  assert.deepEqual((await execute(sources, sql)).rows,
    [['Tokyo', '19600'], ['Kyoto', '15200'], ['Fukuoka', '11200']]);
});

async function pair(t) {
  const folder = await mkdtemp(join(tmpdir(), 'goose-parade-sources-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const left = uri(join(folder, 'orders.parquet'));
  const right = uri(join(folder, 'Customers.parquet'));
  await Promise.all([left, right].map((item) => copyFile(populated.fsPath, item.fsPath)));
  const sources = new Sources(true);
  await sources.add([left, right]);
  return { sources, left, right, folder };
}

test('named tables support joins, CTEs, UNION, UNION ALL and combined reads without dropping duplicates', async (t) => {
  const { sources } = await pair(t);
  const joined = await execute(sources, 'SELECT count(*) FROM orders o LEFT JOIN customers c ON o.row_id = c.row_id');
  assert.deepEqual(joined.rows, [['7']]);
  const cte = await execute(sources, 'WITH subset AS (SELECT row_id FROM orders WHERE row_id < 3) SELECT count(*) FROM subset JOIN customers USING (row_id)');
  assert.deepEqual(cte.rows, [['2']]);
  for (const [op, size] of [['UNION', 7], ['UNION ALL', 14]]) {
    const result = await execute(sources, `SELECT row_id FROM orders ${op} SELECT row_id FROM customers`);
    assert.equal(result.rows.length, size);
  }
  await sources.add([empty]);
  sources.rename('union', 'annual_sales');
  const all = await execute(sources, 'SELECT count(*) AS n, sum(row_id) AS total FROM annual_sales');
  assert.deepEqual(all.rows, [['14', '56']]);
  assert.equal((await readData(sources.items[0], signal(), '0')).rowCount, '7');
});

test('completion quotes renamed tables in a path JOIN and runs the inserted columns', async (t) => {
  const { sources } = await pair(t);
  sources.rename(sources.items[0].id, 'order');
  sources.rename(sources.items[1].id, 'window');
  const catalog = SqlContext.registry(sources.describe());
  const from = " FROM 'orders.parquet' JOIN 'Customers.parquet' USING (row_id)";
  const context = SqlContext.resolve(SqlContext.tokenize('SELECT ' + from), 7, catalog);
  const fields = context.choices.map((ref) => columnText('row_id', ref, context));
  assert.deepEqual(fields, ['"order"."row_id"', '"window"."row_id"']);
  const result = await execute(sources, 'SELECT ' + fields.join(', ') + from);
  assert.equal(result.rows.length, 7);
  assert.ok(result.rows.every(([left, right]) => left === right));
});

test('schema mismatch is isolated to the combined table and leaves explicit JOIN available', async (t) => {
  const { sources, folder } = await pair(t);
  const extra = uri(join(folder, 'lookup.parquet'));
  const db = await DuckDBInstance.create(':memory:');
  try {
    const connection = await db.connect();
    try {
      await connection.run(`COPY (SELECT 2 AS row_id, 'test' AS title) TO '${extra.fsPath.replaceAll("'", "''")}' (FORMAT PARQUET)`);
    } finally { connection.disconnectSync(); }
  } finally { db.closeSync(); }
  await sources.add([extra]);
  await assert.rejects(execute(sources, `SELECT * FROM ${sources.union.name}`), { code: 'schema-mismatch' });
  assert.deepEqual((await execute(sources, 'SELECT title FROM orders JOIN lookup USING (row_id)')).rows, [['test']]);
});

test('aliases, additions, removals and statement scopes are isolated per editor', async (t) => {
  const { sources, left, right } = await pair(t);
  const other = new Sources();
  await other.add([left]);
  await assert.rejects(other.add([left]), { code: 'duplicate-file' });
  await assert.rejects(other.add([right, { ...empty, scheme: 'https' }]), { code: 'local-file' });
  assert.equal(other.items.length, 1);
  assert.throws(() => other.remove(other.items[0].id), { code: 'unknown-source' });
  assert.deepEqual((await execute(other, 'SELECT count(*) FROM data')).rows, [['7']]);
  await assert.rejects(execute(other, 'SELECT * FROM customers'), { code: 'sql-policy' });
  const id = sources.items[1].id;
  for (const invalid of ['ORDERS', sources.union.name, 'bad-name', '1x', 'x"; SELECT', '']) {
    assert.throws(() => sources.rename(id, invalid), { code: 'table-name' });
  }
  sources.rename(id, '顧客');
  assert.deepEqual((await execute(sources, 'SELECT count(*) FROM "顧客"')).rows, [['7']]);
  await assert.rejects(execute(sources, 'SELECT * FROM customers'), { code: 'sql-policy' });
  const previousUnion = sources.union.name;
  sources.remove(id);
  await assert.rejects(execute(sources, 'SELECT * FROM "顧客"'), { code: 'sql-policy' });
  await assert.rejects(execute(sources, `SELECT * FROM ${previousUnion}`), { code: 'sql-policy' });
  assert.throws(() => sources.remove(id), { code: 'unknown-source' });
});

test('generated aliases are unique and in-folder labels omit absolute paths', async (t) => {
  const { sources, folder } = await pair(t);
  for (const label of ['sales 2025', 'sales-2025', '9月', 'data', 'select', "O'Brien"]) {
    const item = uri(join(folder, label + '.parquet'));
    await copyFile(populated.fsPath, item.fsPath);
    await sources.add([item]);
  }
  const description = sources.describe();
  assert.ok(!JSON.stringify(description).includes(folder));
  assert.deepEqual(description.tables.slice(2).map(({ name }) => name),
    ['sales_2025', 'sales_2025_2', 't_9月', 'data', 't_select', 'O_Brien']);
  assert.deepEqual((await execute(sources, `SELECT count(*) FROM ${sources.union.name}`)).rows, [['56']]);
});

test('scalar, correlated EXISTS and quantified subqueries can use registered paths', async (t) => {
  const { sources } = await pair(t);
  const result = await execute(sources, `SELECT row_id FROM orders o
    WHERE row_id > (SELECT avg(row_id) FROM 'orders.parquet')
    AND EXISTS (SELECT 1 FROM 'Customers.parquet' c WHERE c.row_id = o.row_id)
    AND NOT EXISTS (SELECT 1 FROM customers WHERE row_id > 7)
    AND row_id IN (SELECT row_id FROM customers) ORDER BY row_id`);
  assert.deepEqual(result.rows, [['5'], ['6'], ['7']]);
});

test('disallowed relations cannot enter joins, CTEs, set operations or subqueries', async (t) => {
  const { sources } = await pair(t);
  for (const sql of [
    'SELECT * FROM orders JOIN other USING (row_id)',
    'SELECT * FROM orders UNION ALL SELECT * FROM other',
    'WITH x AS (SELECT * FROM other) SELECT * FROM x',
    'SELECT * FROM orders WHERE EXISTS (SELECT * FROM other)',
    'SELECT (SELECT count(*) FROM other)',
    'SELECT * FROM orders WHERE row_id IN (SELECT row_id FROM other)',
    "SELECT EXISTS (SELECT 1 FROM read_parquet('orders.parquet'))",
    "SELECT * FROM read_parquet('orders.parquet')",
    "SELECT * FROM 'other.parquet'",
    'SELECT * FROM main.orders', 'SELECT * FROM duckdb_tables()',
    "COPY (SELECT * FROM orders) TO 'out.csv'", 'SELECT * FROM customers; INSTALL httpfs',
  ]) await assert.rejects(execute(sources, sql), { code: 'sql-policy' }, sql);
});

test('a replaced file or a symlink swap cannot substitute another source', async (t) => {
  const { sources, right, folder } = await pair(t);
  await rename(right.fsPath, join(folder, 'old.parquet'));
  await copyFile(empty.fsPath, right.fsPath);
  await assert.rejects(execute(sources, 'SELECT * FROM customers'), { code: 'source-changed' });
  if (process.platform !== 'win32') {
    await rm(right.fsPath);
    await symlink(empty.fsPath, right.fsPath);
    await assert.rejects(execute(sources, 'SELECT * FROM customers'), { code: 'source-changed' });
  }
  sources.remove(sources.items[1].id);
  assert.equal((await execute(sources, 'SELECT * FROM orders')).rows.length, 7);
});

test('retargeting a selected link cannot rebind its label or reuse the stale preview',
  { skip: process.platform === 'win32' }, async (t) => {
    const { left, right, folder } = await pair(t);
    const link = uri(join(folder, 'recent.parquet'));
    await symlink(left.fsPath, link.fsPath);
    const sources = new Sources(true);
    await sources.add([link]);
    const before = sources.describe();
    await rm(link.fsPath);
    await symlink(empty.fsPath, link.fsPath);
    await assert.rejects(sources.add([right, link]), { code: 'source-changed' });
    assert.deepEqual(sources.describe(), before);
    await assert.rejects(readData(sources.get('1'), signal(), '0'), { code: 'source-changed' });
    await assert.rejects(execute(sources, "SELECT count(*) FROM 'recent.parquet'"), { code: 'source-changed' });
  });

test('a replacement during a read invalidates the result and cannot be re-added silently', async (t) => {
  const { sources, left, folder } = await pair(t);
  await assert.rejects(readSources([sources.get('1')], signal(), async () => {
    await rename(left.fsPath, join(folder, 'previous.parquet'));
    await copyFile(empty.fsPath, left.fsPath);
    return 'stale';
  }), { code: 'source-changed' });
  await assert.rejects(sources.add([left]), { code: 'source-changed' });
});

test('same filenames stay distinguishable, with a descriptive name for the union', async (t) => {
  const { sources, folder } = await pair(t);
  sources.remove(sources.items[1].id);
  const second = uri(join(folder, 'orders.parquet'));
  await mkdir(join(folder, 'archive'));
  const archived = uri(join(folder, 'archive', 'orders.parquet'));
  await copyFile(second.fsPath, archived.fsPath);
  await sources.add([archived]);
  assert.deepEqual(sources.describe().tables.map((item) => item.name), ['orders', 'orders_2']);
  assert.equal(sources.describe().tables[1].label, 'archive/orders.parquet');
  assert.equal(sources.union.name, 'orders_union');
  sources.rename(sources.items[0].id, 'orders_jan');
  sources.rename(sources.items[1].id, 'orders_feb');
  assert.equal(sources.union.name, 'orders_union');
  assert.deepEqual((await execute(sources, 'SELECT count(*) FROM orders_union')).rows, [['14']]);
});

test('partition paths resolve to the exact selected file in FROM, JOIN, CTE and UNION', async (t) => {
  const { folder } = await pair(t);
  const paths = ['orders/year=2025/part-000.parquet', 'orders/year=2026/part-000.parquet'];
  const selected = paths.map((name) => uri(join(folder, name)));
  for (const [index, file] of selected.entries()) {
    await mkdir(join(file.fsPath, '..'), { recursive: true });
    await copyFile(index ? empty.fsPath : populated.fsPath, file.fsPath);
  }
  const sources = new Sources(true, folder);
  await sources.add(selected);
  assert.deepEqual(sources.describe().tables.map((item) => item.label), paths);
  const count = async (ref) => (await execute(sources, `SELECT count(*) FROM '${ref.replaceAll("'", "''")}'`)).rows[0][0];
  assert.equal(await count(paths[0]), '7');
  assert.equal(await count('./' + paths[1]), '0');
  assert.equal(await count(selected[0].fsPath), '7');
  assert.deepEqual((await execute(sources, `WITH a AS (SELECT * FROM '${paths[0]}')
    SELECT count(*), count(b.row_id) FROM a LEFT JOIN '${paths[1]}' b ON a.row_id = b.row_id`)).rows, [['7', '0']]);
  assert.deepEqual((await execute(sources, `SELECT count(*) FROM '${paths[0]}' UNION ALL SELECT count(*) FROM '${paths[1]}'`)).rows,
    [['7'], ['0']]);
  sources.rename(sources.items[0].id, 'prior_year');
  assert.equal(await count(paths[0]), '7');
  sources.remove(sources.items[0].id);
  assert.equal(await count(paths[1]), '0');
  for (const denied of [paths[0], 'part-000.parquet', 'orders/*/part-000.parquet', '../part-000.parquet',
    'orders/year=2026/../year=2025/part-000.parquet', 'https://example.invalid/file.parquet', selected[0].fsPath]) {
    await assert.rejects(count(denied), { code: 'sql-policy' });
  }
});

test('literal path quoting does not rewrite values, comments or allow path-based table functions', async (t) => {
  const { folder } = await pair(t);
  const sources = new Sources(false, folder);
  const label = "O'Brien 売上.parquet";
  const file = uri(join(folder, label));
  await copyFile(populated.fsPath, file.fsPath);
  await sources.add([file]);
  const quoted = "'O''Brien 売上.parquet'";
  const sql = `SELECT ${quoted} AS label FROM ${quoted} /* FROM 'other.parquet' */ LIMIT 1`;
  assert.deepEqual((await execute(sources, sql)).rows, [[label]]);
  await assert.rejects(execute(sources, `SELECT * FROM read_parquet(${quoted})`), { code: 'sql-policy' });
  await assert.rejects(execute(sources, `SELECT * FROM ${quoted}; SELECT 1`), { code: 'sql-policy' });
});
