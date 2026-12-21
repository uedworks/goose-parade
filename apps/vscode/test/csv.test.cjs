const assert = require('node:assert/strict');
const { mkdtemp, readFile, rm, symlink, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { saveCsv, toCsv } = require('../csv.cjs');

test('CSV preserves precision, long fields and line breaks and separates NULL and empty strings', () => {
  const long = 'あ'.repeat(5000);
  assert.equal(toCsv({ columns: ['a,b', '名前', 'c'], rows: [
    ['00123', '9007199254740993', 'a"b\r\nc'], [null, '', long],
  ] }), '\uFEFF"a,b",名前,c\r\n00123,9007199254740993,"a""b\r\nc"\r\n,"",' + long + '\r\n');
  assert.equal(toCsv({ columns: ['name'], rows: [] }), '\uFEFFname\r\n');
});

test('export creates a local CSV and refuses remote URIs, existing files and links', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'goose-parade-export-'));
  const uri = (name) => ({ scheme: 'file', fsPath: join(folder, name) });
  const result = { columns: ['n'], rows: [['4']] };
  try {
    const source = uri('file.parquet');
    await writeFile(source.fsPath, 'unchanged');
    await assert.rejects(saveCsv(source, result), /local-csv/);
    await assert.rejects(saveCsv({ ...uri('x.csv'), scheme: 'https' }, result), /local-csv/);
    await assert.rejects(saveCsv({ ...uri('x.csv'), authority: 'remote' }, result), /local-csv/);
    await saveCsv(uri('x.csv'), result);
    await assert.rejects(saveCsv(uri('x.csv'), result), { code: 'EEXIST' });
    assert.equal(await readFile(uri('x.csv').fsPath, 'utf8'), toCsv(result));
    if (process.platform !== 'win32') {
      await symlink(source.fsPath, uri('link.csv').fsPath);
      await assert.rejects(saveCsv(uri('link.csv'), result), { code: 'EEXIST' });
    }
    assert.equal(await readFile(source.fsPath, 'utf8'), 'unchanged');
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test('CSV protects column names and values before quoting without changing the original result', () => {
  const result = {
    columns: ['=formula', 'safe', 'sep;=1'],
    rows: [['=SUM(1,2)', '  \uFEFF@x', '-4.5e-8'], ['+"a"', null, '']],
  };
  assert.equal(toCsv(result), '\uFEFF\'=formula,safe,"sep;=1"\r\n"\'=SUM(1,2)",\'  \uFEFF@x,-4.5e-8\r\n"\'+""a""",,""\r\n');
  assert.equal(toCsv(result, false), '\uFEFF=formula,safe,sep;=1\r\n"=SUM(1,2)",  \uFEFF@x,-4.5e-8\r\n"+""a""",,""\r\n');
});

test('SQL CSV export requires approval for changed values and can retry without protection', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'goose-parade-confirm-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const destination = { scheme: 'file', fsPath: join(folder, 'result.csv') };
  const result = { columns: ['@label', 'n'], rows: [['=1+2', '-3'], ['a;b', null]] };
  const counts = [];
  assert.equal(await saveCsv(destination, result, true, async (count) => {
    counts.push(count);
    await assert.rejects(readFile(destination.fsPath), { code: 'ENOENT' });
    return false;
  }), false);
  assert.deepEqual(counts, [2]);
  assert.equal(await saveCsv(destination, result, true), false);
  await assert.rejects(readFile(destination.fsPath), { code: 'ENOENT' });
  assert.equal(await saveCsv(destination, result, false, assert.fail), true);
  assert.equal(await readFile(destination.fsPath, 'utf8'), toCsv(result, false));
});
