const assert = require('node:assert/strict');
const { copyFile, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, writeFile } = require('node:fs/promises');
const os = require('node:os');
const { dirname, join, resolve } = require('node:path');
const { test } = require('node:test');
const { Sources } = require('../sources.cjs');
const { readData, readSources, runSql, sourceScan, withCsvRows, withParquetOutput } = require('../reader.cjs');
const { csvBytes } = require('../encoding.cjs');

const fixtures = resolve(__dirname, '../../../.local/phase-0/parquet');
const uri = (fsPath) => ({ scheme: 'file', fsPath });
const signal = () => new AbortController().signal;

async function setup(t) {
  // Run the same staging code with the host's native DuckDB, even in macOS CI.
  // On Windows no platform override is needed.
  const root = await realpath(await mkdtemp(join(os.tmpdir(), 'goose-parade-test-')));
  const privateDir = join(root, 'local');
  const previous = process.env.LOCALAPPDATA;
  t.after(async () => {
    if (previous === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = previous;
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(privateDir);
  const path = join(root, "日本語 sample's.parquet");
  await copyFile(join(fixtures, 'multiple-row-groups.parquet'), path);
  const csv = join(root, 'codes.csv');
  await writeFile(csv, 'code,name\r\n0001,東京\r\n');
  const sources = new Sources();
  await sources.add([uri(path), uri(csv)]);
  if (process.platform !== 'win32') t.mock.method(os, 'platform', () => 'win32');
  process.env.LOCALAPPDATA = privateDir;
  return { root, privateDir, sources, parquet: sources.get('1'), csv: sources.get('2') };
}

test('Windows: DuckDB sees the original bytes even during a transient path replacement', async (t) => {
  const { privateDir, sources, parquet, csv } = await setup(t);
  let observed;
  const read = readSources(sources.items, signal(), async (query, paths) => {
    assert.equal(new Set(paths).size, 2);
    for (const path of paths) assert.equal(dirname(dirname(path)), privateDir);
    // Move only synthetic fixtures, after validation and before the first DuckDB scan.
    for (const file of sources.items) await rename(file.path, file.path + '.saved');
    try {
      await copyFile(join(fixtures, 'empty.parquet'), parquet.path);
      await writeFile(csv.path, 'code,name\r\n0002,other\r\n');
      observed = await query('SELECT count(*)::VARCHAR, min(code) FROM read_parquet($1) CROSS JOIN read_csv($2, all_varchar=true)', paths);
      // Even a fixed host query cannot read the original names through this connection.
      await assert.rejects(query('SELECT * FROM read_parquet($1)', [parquet.path]), /disabled|permission|access/i);
      await assert.rejects(query('SELECT * FROM read_csv($1)', [csv.path]), /disabled|permission|access/i);
    } finally {
      for (const file of sources.items) {
        await rm(file.path);
        await rename(file.path + '.saved', file.path);
      }
    }
  });
  // A rename can also change ctime. Check the actual query result before the final identity check.
  await read.catch((error) => assert.equal(error.code, 'source-changed'));
  assert.deepEqual(observed, [['7', '0001']]);
  assert.deepEqual(await readdir(privateDir), []);
});

test('Windows: stop before DuckDB runs if the input changes during the copy', async (t) => {
  const { privateDir, csv } = await setup(t);
  const probe = await open(csv.path, 'r');
  const proto = Object.getPrototypeOf(probe);
  await probe.close();
  const read = proto.read;
  t.mock.method(proto, 'read', async function (...args) {
    const result = await read.apply(this, args);
    await writeFile(csv.path, 'changed\n');
    return result;
  }, { times: 1 });
  await assert.rejects(readSources([csv], signal(), () => assert.fail()), { code: 'source-changed' });
  assert.deepEqual(await readdir(privateDir), []);
});

test('Windows: snapshot copy is cancelled between chunks and a retry can read the full file', async (t) => {
  const { privateDir, csv } = await setup(t);
  await writeFile(csv.path, Buffer.alloc(2 * 1024 * 1024 + 17, 65));
  const probe = await open(csv.path, 'r');
  const proto = Object.getPrototypeOf(probe);
  await probe.close();
  const controller = new AbortController();
  const read = proto.read;
  let count = 0;
  const hook = t.mock.method(proto, 'read', async function (...args) {
    const result = await read.apply(this, args);
    if (++count === 2) controller.abort();
    return result;
  });
  await assert.rejects(readSources([csv], controller.signal, () => assert.fail()), { name: 'AbortError' });
  hook.mock.restore();
  assert.equal(count, 2);
  assert.deepEqual(await readdir(privateDir), []);
  await readSources([csv], signal(), async (_query, [path]) => {
    assert.ok((await readFile(path)).equals(await readFile(csv.path)));
  });
  assert.deepEqual(await readdir(privateDir), []);
});

test('Windows: CSV edits and the Parquet writer use staged inputs, including CP932', async (t) => {
  const { root, privateDir, sources, parquet, csv } = await setup(t);
  for (const encoding of ['utf8', 'cp932']) {
    const text = 'code,name\r\n0001,東京\r\n';
    await writeFile(csv.path, csvBytes(text, encoding));
    sources.configureCsv(csv.id, { ...csv.csv, encoding });
    const data = await readData(csv, signal(), '0');
    assert.deepEqual(data.rows, [['0001', '東京']]);
    await withCsvRows(csv, data.revision, signal(), async (input) => {
      const bytes = Buffer.alloc(100);
      const { bytesRead } = await input.read(bytes, 0, bytes.length, 0);
      assert.equal(bytes.toString('utf8', 0, bytesRead), text);
    });
  }
  await withParquetOutput(parquet, signal(), join(root, 'output.parquet'), async (query, path) => {
    assert.equal(dirname(dirname(path)), privateDir);
    assert.deepEqual(await query('SELECT count(*)::VARCHAR FROM ' + sourceScan(parquet), [path]), [['7']]);
  });
  assert.deepEqual(await readdir(privateDir), []);
});

test('Windows: skip unrelated files and fail closed on missing storage, replacement and errors', async (t) => {
  const { privateDir, sources, parquet, csv } = await setup(t);
  await rm(csv.path);
  assert.deepEqual((await runSql(sources, signal(), 'SELECT count(*) FROM data')).rows, [['7']]);
  await assert.rejects(readSources([parquet], signal(), () => { throw new Error('stop'); }), /stop/);
  await assert.rejects(readSources([parquet], signal(), async (_query, [path]) => {
    await writeFile(path, 'changed');
  }), { code: 'source-changed' });
  assert.deepEqual(await readdir(privateDir), []);
  delete process.env.LOCALAPPDATA;
  await assert.rejects(readData(parquet, signal(), '0'), { code: 'snapshot' });
  process.env.LOCALAPPDATA = privateDir;
  await assert.rejects(readSources([parquet], signal(), async () => {
    await rename(parquet.path, parquet.path + '.saved');
    await copyFile(join(fixtures, 'empty.parquet'), parquet.path);
  }), { code: 'source-changed' });
  await assert.rejects(readData(parquet, signal(), '0'), { code: 'source-changed' });
  assert.deepEqual(await readdir(privateDir), []);
});
