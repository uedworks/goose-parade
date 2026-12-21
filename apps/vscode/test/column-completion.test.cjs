const test = require('node:test');
const assert = require('node:assert/strict');
const { columnRange, quoteColumn, columnText } = require('../media/column-completion.js');
const SqlContext = require('../media/sql-context.js');

test('completion replaces only the current identifier or manual selection', () => {
  assert.deepEqual(columnRange('SELECT row_id, amount', 9, 9, false), { start: 7, end: 13, prefix: 'ro' });
  assert.deepEqual(columnRange('SELECT 顧客', 9, 9, false), { start: 7, end: 9, prefix: '顧客' });
  assert.equal(columnRange('SELECT r', 8, 8, false), undefined);
  assert.equal(columnRange('SELECT *', 7, 8, false), undefined);
  assert.deepEqual(columnRange('SELECT *', 7, 8, true), { start: 7, end: 8, prefix: '' });
  assert.deepEqual(columnRange('SELECT FROM data', 7, 7, true), { start: 7, end: 7, prefix: '' });
  assert.equal(quoteColumn('商品 "A"'), '"商品 ""A"""');
});

test('automatic suggestions avoid comments, literals, qualified columns and source names', () => {
  for (const text of ["SELECT 'it''s ro", 'SELECT "ro', 'SELECT -- ro', 'SELECT /* ro',
    'SELECT t.ro', 'SELECT * FROM ro', 'SELECT * FROM data JOIN ro', 'SELECT label AS ro']) {
    assert.equal(columnRange(text, text.length, text.length, false), undefined);
  }
  for (const text of ["SELECT 'a''b', ro", 'SELECT /* note */ ro', 'SELECT -- note\nro']) {
    assert.equal(columnRange(text, text.length, text.length, false).prefix, 'ro');
  }
});

const orders = { id: '1', name: 'orders', label: "store's/orders.parquet" };
const products = { id: '2', name: '商品', label: '商品.csv' };
const catalog = SqlContext.registry({ tables: [orders, products], union: 'combined' });
function context(marked, manual, registry = catalog) {
  const cursor = marked.indexOf('|');
  const sql = marked.replace('|', '');
  const result = SqlContext.resolve(SqlContext.tokenize(sql), cursor, registry, orders, manual);
  return { ...result, range: columnRange(sql, cursor, cursor, false, result) };
}

test('FROM follows the SQL text after the caret, table names, registered paths and data', () => {
  for (const source of ["'商品.csv'", "'./商品.csv'", '"商品"', '商品']) {
    assert.equal(context('SELECT 商品| FROM ' + source).target, products);
  }
  for (const source of ["'store''s/orders.parquet'", 'OrDeRs', 'DATA', '"combined"']) {
    assert.equal(context('SELECT co| FROM ' + source).choices[0].file, orders);
  }
  const workspace = SqlContext.registry({ tables: [orders, products], workspace: true });
  assert.deepEqual(context('SELECT x.| FROM data x', undefined, workspace).choices, []);
  assert.equal(context('SELECT co| FROM 商品', orders).target, orders);
  assert.deepEqual(context("SELECT x.| FROM 'unregistered.csv' x").choices, []);
});

test('JOIN separates same-named fields, supports optional AS, quoted aliases and self joins', () => {
  const from = ' FROM orders AS a LEFT OUTER JOIN 商品 b ON a.id=b.id';
  const both = context('SELECT id|' + from);
  assert.deepEqual(both.choices.map((ref) => columnText('id', ref, both)), ['a."id"', 'b."id"']);
  for (const prefix of ['b.', 'B.商', 'b.商品']) {
    const one = context('SELECT ' + prefix + '|' + from);
    assert.equal(one.target, products);
    assert.equal(one.choices.length, 1);
    assert.equal(one.range.start, 9);
    assert.equal(columnText('A"B', one.choices[0], one), '"A""B"');
  }
  const quoted = context('SELECT id| FROM orders "a""1" JOIN orders AS b USING (id)');
  assert.deepEqual(quoted.choices.map((ref) => columnText('id', ref, quoted)), ['"a""1"."id"', 'b."id"']);
  assert.equal(context('SELECT "店 名".| FROM 商品 AS "店 名"').target, products);
  assert.equal(context('SELECT sum(b.|)' + from).target, products);
  assert.deepEqual(context('SELECT a.| FROM orders a JOIN 商品 a ON true').choices, []);
  assert.deepEqual(context('SELECT xyz.|' + from).choices, []);
  assert.equal(context('SELECT b."商品"|' + from).target, products);
});

test('completion skips strings, comments, fake references, numeric dots and table positions', () => {
  const sql = "SELECT 'FROM orders', $$JOIN orders$$, /* /*nested*/ JOIN orders */ 商品| FROM 商品 -- JOIN orders";
  assert.deepEqual(context(sql).choices.map(({ file }) => file), [products]);
  for (const prefix of ["SELECT 'xy", 'SELECT "xy', 'SELECT -- xy', 'SELECT /* xy', 'SELECT 1.', 'SELECT * FROM or',
    'SELECT * FROM orders JOIN ab', 'SELECT * FROM orders AS ab']) {
    assert.equal(context(prefix + '|').range, undefined, prefix);
  }
  assert.equal(context('SELECT ab| FROM 商品 WHERE a IS DISTINCT FROM orders').choices.length, 1);
  assert.equal(context('SELECT ab| FROM 商品 WHERE a IS DISTINCT FROM orders').target, products);
});

test('the current subquery and set operation branch have their own aliases', () => {
  assert.equal(context('SELECT a.| FROM orders a WHERE EXISTS (SELECT 1 FROM 商品 a)').target, orders);
  assert.equal(context('SELECT * FROM orders a WHERE EXISTS (SELECT a.| FROM 商品 a)').target, products);
  assert.equal(context('SELECT a.| FROM 商品 a UNION ALL SELECT * FROM orders a').target, products);
  assert.equal(context('SELECT * FROM orders a UNION ALL SELECT a.| FROM 商品 a').target, products);
  assert.deepEqual(context('WITH 商品 AS (SELECT 1 FROM orders) SELECT a.| FROM 商品 a').choices, []);
  assert.deepEqual(context('SELECT x.| FROM (SELECT * FROM 商品) x').choices, []);
});

test('only explicit retries reload failed hints and leave successful JOIN sources cached', (t) => {
  const { SqlHints } = require('../media/sql-hints.js');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent = [];
  const editor = { value: 'SELECT * FROM orders a JOIN 商品 b USING (id)', selectionStart: 7 };
  const hints = new SqlHints(editor, { value: '', options: [{}] }, (msg) => sent.push(msg), 'Auto');
  hints.catalog = catalog;
  hints.files = [orders, products];
  const schema = { columns: [{ name: 'id' }] };
  hints.cache.set(orders.id, schema);
  const sync = () => {
    hints.sync(false, false);
    t.mock.timers.tick(500);
  };
  sync();
  assert.deepEqual(sent.shift(), { type: 'sql-hint', id: products.id, serial: 1, sample: false });
  hints.receive({ state: 'error', payload: { serial: 1 } });
  sync();
  assert.deepEqual(sent, []);
  for (const { file } of hints.context().choices) hints.retryFailed(file.id);
  sync();
  assert.deepEqual(sent.shift(), { type: 'sql-hint', id: products.id, serial: 2, sample: false });
  assert.equal(hints.get(orders.id), schema);
  assert.equal(hints.receive({ state: 'error', payload: { serial: 1 } }), false);
  hints.receive({ state: 'ready', payload: { serial: 2, columns: [{ name: '商品名' }] } });
  sync();
  assert.equal(hints.get(products.id).columns[0].name, '商品名');
  assert.deepEqual(sent, []);
});

test('hints debounce requests, ignore obsolete samples, and reuse the schema for a second alias', (t) => {
  const { SqlHints } = require('../media/sql-hints.js');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent = [];
  const editor = { value: 'SELECT * FROM 商品', selectionStart: 7 };
  const hints = new SqlHints(editor, { value: '', options: [{}] }, (msg) => sent.push(msg), 'Auto');
  hints.catalog = catalog;
  hints.files = [orders, products];
  hints.pageId = orders.id;
  hints.page = { columns: [{ name: 'id' }], rows: [] };
  hints.sync(true, false);
  t.mock.timers.tick(100);
  hints.sync(true, false);
  t.mock.timers.tick(100);
  assert.deepEqual(sent, []);
  t.mock.timers.tick(50);
  assert.deepEqual(sent.shift(), { type: 'sql-hint', id: products.id, serial: 1, sample: true });
  editor.value = 'SELECT * FROM orders';
  hints.sync(true, false);
  assert.deepEqual(sent.shift(), { type: 'cancel-hint' });
  assert.equal(hints.receive({ state: 'ready', payload: { serial: 1, rows: [['old']] } }), false);
  assert.equal(hints.get(products.id), undefined);

  editor.value = 'SELECT * FROM 商品 a JOIN 商品 b ON a.id = b.id';
  hints.sync(false, false);
  t.mock.timers.tick(150);
  assert.deepEqual(sent.shift(), { type: 'sql-hint', id: products.id, serial: 2, sample: false });
  assert.equal(hints.receive({ state: 'ready', payload: { serial: 1 } }), false);
  assert.ok(hints.receive({ state: 'ready', payload: { serial: 2, columns: [{ name: 'id' }] } }));
  assert.equal(hints.sync(false, false).choices.length, 2);
  t.mock.timers.tick(300);
  assert.deepEqual(sent, []);
  hints.sync(true, true);
  t.mock.timers.tick(300);
  assert.deepEqual(sent, []);
  hints.sync(true, false);
  t.mock.timers.tick(150);
  assert.deepEqual(sent.shift(), { type: 'sql-hint', id: products.id, serial: 3, sample: true });
});
