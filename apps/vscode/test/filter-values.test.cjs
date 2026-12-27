const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mkdtemp, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { filterValues } = require('../media/filter-values.js');
const { Sources } = require('../sources.cjs');
const { readData } = require('../reader.cjs');

const file = resolve(__dirname, '../../../.local/phase-0/parquet/multiple-row-groups.parquet');
const list = (op, value, column = 0) => ({ op, value, column });
const read = (source, filters, page = '0', sort) =>
  readData(source, new AbortController().signal, page, {filters, sort});

// Use the same selected input as the editor so rowIds are the physical rows used for Save As.
async function selected(path) {
  const sources = new Sources();
  await sources.add([{ scheme:'file', fsPath:path }]);
  return sources.get('1');
}

test('list counts preserve original lines and reject whole oversized inputs', async () => {
  assert.deepEqual(filterValues('in', '\n 1 \r\n 1 \r\n\n,\n ').items, [
    {value:' 1 ',line:2}, {value:',',line:5}, {value:' ',line:6},
  ]);
  for (const [op, limit] of [['in',100], ['contains-any',100], ['contains-all',10]]) {
    const numbers = Array.from({length:limit+1}, (_,i) => String(i));
    for (const n of [limit-1,limit]) {
      const value = numbers.slice(0,n).join('\n');
      assert.equal(filterValues(op, value).items.length, n);
      assert.equal((await read(file, [list(op, value)])).matchCount, op === 'contains-all' ? '0' : '7');
    }
    for (const value of [numbers.join('\n'), '\n', 'x\0', ['1'], 'x'.repeat(513), 'x'+'\n'.repeat(16384)]) {
      await assert.rejects(read(file, [list(op, value)]), {code:'column'});
    }
  }
  assert.equal(filterValues('in','x'.repeat(512)).error, undefined);
  assert.equal(filterValues('in','x'+'\n'.repeat(16383)).error, undefined);
});

test('typed list validates every line even against zero rows, binds precise values and rejects CSV', async t => {
  for (const path of [file, join(file,'..','empty.parquet')]) {
    await assert.rejects(read(path, [list('in','1\n1\n\nwrong\n2'), list('eq','never',1)]), {
      code:'filter-type', message:'filter-type', filter:{column:0,line:4},
    });
  }
  const r = await read(file,[list('in','9007199254740993\n-9007199254740993',2), list('in','001\n5')]);
  assert.ok(r.rows.some(row => row[0] === '1'));
  assert.equal((await read(file, [list('in','12345678901234567890.1234567890\n0',3)])).rows[0][0], '1');
  const dir = await mkdtemp(join(tmpdir(),'gp-list-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const csv = join(dir,'list.csv');
  await writeFile(csv, 'id\n1\n2\n');
  await assert.rejects(read(csv,[list('in','1\n2')]), {code:'column'});
});

test('literal lists match before truncation, order and pagination and never match NULL', async t => {
  const dir = await mkdtemp(join(tmpdir(),'gp-list-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const path = join(dir,'list.parquet');
  const db = await require('../runtime/duckdb.cjs').DuckDBInstance.create(':memory:');
  try {
    const conn = await db.connect();
    try {
      await conn.run(`COPY (SELECT i, i%2 AS team,
        CASE i WHEN 0 THEN NULL WHEN 1 THEN '' WHEN 2 THEN '001' WHEN 3 THEN ' 001 '
        WHEN 4 THEN 'a,b' WHEN 5 THEN 'AbC%_.*|返品' ELSE repeat('x',4100) || '交換aBc' END AS "a"" b"
        FROM range(256) t(i)) TO '${path.replaceAll("'", "''")}' (FORMAT PARQUET)`);
    } finally { conn.disconnectSync(); }
  } finally { db.closeSync(); }
  const input = await selected(path);
  const ids = async (op,value) => (await read(path,[list(op,value,2)])).rows.map(row=>row[0]);
  assert.deepEqual(await ids('in','001\na,b\n\n1'),['2','4']);
  assert.deepEqual(await ids('in',' 001 \n001\na,b'),['2','3','4']);
  assert.deepEqual(await ids('contains-any', ".*|\n' OR 1=1 --\n["), ['5']);
  assert.deepEqual(await ids('contains-any', 'a,b\n返品'), ['4','5']);
  const punctuation = ['.', '*', '|', '[', ']', '(', ')', '+', '?', '^', '$', '\\', '{', '}', '%', '_'];
  for (const literal of punctuation) {
    assert.deepEqual(await ids('contains-any', literal + '\n未登録'), await ids('contains', literal));
  }
  // A valid list can reach the combined limit before reaching 100 values.
  const full = ['返品', ...Array.from({length:31}, (_,i) => String(i).padStart(512, '.')), 'z'.repeat(478)];
  assert.equal(full.join('\n').length, 16384);
  assert.deepEqual(await ids('contains-any',full.join('\n')), ['5']);
  assert.deepEqual(await ids('contains-all','abc\n%_\n返品'),['5']);
  // IDs from 6 onward contain the suffix beyond the preview limit.
  // Exactly 100 rows can be the last page or the start of a longer result.
  for (const filter of [list('contains-all','abc\n交換',2), list('contains-any','未登録\n交換',2)]) {
    for (const n of [0,1,99,100,101]) {
      const filters = [filter, list('lt',String(6+n))];
      for (const requested of ['0','9']) {
        const data = await read(input, filters, requested, {column:0,direction:'desc'});
        const start = requested === '9' && n > 100 ? 100 : 0;
        const expected = Array.from({length:n}, (_,i) => String(5+n-i)).slice(start,start+100);
        assert.equal(data.matchCount, String(n));
        assert.equal(data.index, String(start/100));
        assert.equal(data.hasPrevious, start > 0);
        assert.equal(data.hasNext, n > start+100);
        assert.deepEqual(data.rows.map(row=>row[0]), expected);
        assert.deepEqual(data.rowIds, expected);
      }
    }
  }
  const filters=[list('contains-all','ABC\n交換',2), list('in','0',1)];
  for (const i of [0,1]) {
    const data = await read(path,filters,String(i),{column:0,direction:'desc'});
    assert.equal(data.matchCount,'125');
    assert.deepEqual(data.rows.map(row=>+row[0]),Array.from({length:125},(_,j)=>254-j*2).slice(i*100,i*100+100));
    assert.ok(data.rows.every(row=>!row[2].includes('交換')));
  }
});

test('first-page totals use physical order across row groups, including repeated IDs', async t => {
  const dir = await mkdtemp(join(tmpdir(),'gp-count-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const path = join(dir,'groups.parquet');
  const db = await require('../runtime/duckdb.cjs').DuckDBInstance.create(':memory:');
  try {
    const conn = await db.connect();
    try {
      await conn.run(`COPY (SELECT i, i%50 AS id, IF(i%50=0,'Hit',NULL) AS label
        FROM range(6144) t(i)) TO '${path.replaceAll("'", "''")}' (FORMAT PARQUET, ROW_GROUP_SIZE 2048)`);
    } finally { conn.disconnectSync(); }
  } finally { db.closeSync(); }
  const input = await selected(path);
  const hits = Array.from({length:123}, (_,i) => String(i*50));
  for (const filter of [list('in','0\n-1',1), list('contains','hit',2), list('regex','^Hit$',2),
    list('contains-any','hit\nno',2), list('contains-all','hi\nit',2)]) {
    const page = await read(input,[filter]);
    assert.equal(page.matchCount,'123');
    assert.deepEqual(page.rowIds,hits.slice(0,100));
    assert.equal(page.hasNext,true);
  }
  const filters = [list('in','0',1)];
  for (const filter of [filters[0],list('contains','hit',2)]) {
    for (const n of [0,1,99,100,101]) {
      const page = await read(input,[filter,list('lt',String(50*n))]);
      assert.equal(page.matchCount,String(n));
      assert.equal(page.hasNext,n>100);
      assert.deepEqual(page.rowIds,hits.slice(0,Math.min(100,n)));
    }
  }
  const all = await read(input,[list('contains','')]);
  assert.equal(all.matchCount,'6144');
  assert.deepEqual(all.rowIds,Array.from({length:100},(_,i)=>String(i)));
  const last = await read(input,filters,'9');
  assert.equal(last.matchCount,'123');
  assert.deepEqual(last.rowIds,hits.slice(100));
  const sorted = await read(input,filters,'0',{column:0,direction:'desc'});
  assert.equal(sorted.matchCount,'123');
  assert.deepEqual(sorted.rowIds,hits.toReversed().slice(0,100));
  const untracked = await read(path,filters);
  assert.equal(untracked.matchCount,'123');
  assert.equal(untracked.rowIds,undefined);
});

test('Parquet regex rejects unsupported syntax even for empty input and never echoes the pattern', async t => {
  const empty = join(file, '..', 'empty.parquet');
  for (const value of ['secret[', '(?=abc)', '(a)\\1', 'x{1001}']) {
    await assert.rejects(read(empty,[list('regex',value)]), {code:'filter-regex', message:'filter-regex'});
  }
  await assert.rejects(read(file,[list('eq','0'),list('regex','[',1)]), {code:'filter-regex'});
  for (const value of ['', undefined, 7, ['abc'], 'abc\0', '^42$\n', 'a\rb', 'x'.repeat(513)]) {
    await assert.rejects(read(file,[list('regex',value)]), {code:'column'});
  }
  for (const n of [511,512]) assert.equal((await read(file,[list('regex','x'.repeat(n))])).matchCount,'0');
  const dir = await mkdtemp(join(tmpdir(),'gp-regex-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const csv = join(dir,'sample.csv');
  await writeFile(csv,'id\n1\n2\n');
  await assert.rejects(read(csv,[list('regex','^1$')]), {code:'column'});
});

test('regex uses DuckDB syntax on original values with literal filters, paging and stable source positions', async t => {
  const dir = await mkdtemp(join(tmpdir(),'gp-regex-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const path = join(dir,'values.parquet');
  const db = await require('../runtime/duckdb.cjs').DuckDBInstance.create(':memory:');
  try {
    const conn = await db.connect();
    try {
      await conn.run(`COPY (SELECT i, CASE i WHEN 0 THEN NULL WHEN 1 THEN '' WHEN 2 THEN 'ABC12345678'
        WHEN 3 THEN 'abc12345678' WHEN 4 THEN 'xABC12345678' WHEN 5 THEN '^a.*$' WHEN 6 THEN '返品' || chr(10) || '交換'
        WHEN 7 THEN 'a''b' ELSE repeat('a',4100) || '受付' || i END AS "v"" ) --", i%2 AS team
        FROM range(250) t(i)) TO '${path.replaceAll("'", "''")}' (FORMAT PARQUET)`);
    } finally { conn.disconnectSync(); }
  } finally { db.closeSync(); }
  const input = await selected(path);
  const ids = async (pattern,op='regex') => (await read(path,[list(op,pattern,1)])).rows.map(r=>+r[0]);
  assert.deepEqual(await ids('^$'),[1]);
  assert.deepEqual(await ids('ABC[0-9]{8}'),[2,4]);
  assert.deepEqual(await ids('^ABC[0-9]{8}$'),[2]);
  assert.deepEqual(await ids('(?i)^ABC[0-9]{8}$'),[2,3]);
  assert.deepEqual(await ids('^(?:返品|返金)\\n交換$'),[6]);
  assert.deepEqual(await ids('返品.交換'),[]);
  assert.deepEqual(await ids('(?s)返品.交換'),[6]);
  assert.deepEqual(await ids('^a.*$','contains'),[5]);
  assert.deepEqual(await ids('^a.*$','contains-any'),[5]);
  assert.deepEqual(await ids('^\\^a\\.\\*\\$$'),[5]);
  assert.deepEqual(await ids("a'b"),[7]);
  assert.deepEqual(await ids("' OR 1=1 --"),[]);
  for (const n of [0,1,99,100,101]) {
    const filters = [list('regex','受付[0-9]+$',1),list('regex','^0$',2),list('lt',String(8+n*2))];
    for (const index of ['0','1']) {
      const data = await read(input, filters, index, {column:0,direction:'desc'});
      const start = index === '1' && n > 100 ? 100 : 0;
      const expected = Array.from({length:n},(_,i)=>String(6+2*(n-i))).slice(start,start+100);
      assert.equal(data.matchCount,String(n));
      assert.equal(data.hasNext,n>100 && !start);
      assert.equal(data.hasPrevious,start>0);
      assert.deepEqual(data.rows.map(r=>r[0]),expected);
      assert.deepEqual(data.rowIds,expected);
      assert.ok(data.rows.every(r=>!r[1].includes('受付')));
    }
  }
});
