const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const { join, dirname } = require('node:path');
const { test } = require('node:test');
const { toCsv, saveCsv } = require('../csv.cjs');
const { saveReport, toMarkdown } = require('../report.cjs');
const { saveEditedCopy } = require('../edit-copy.cjs');
const { fileError } = require('../save-file.cjs');
const { withCleanupWarning } = require('../scratch.cjs');
const { messagesFor } = require('../media/messages.js');

const result = { columns: ['city'], rows: [['東京'], ['大阪']] };
const report = { files: [], result: { title: 'Test', summary: 'Summary', sections: [] } };
const fault = (code, syscall) => Object.assign(new Error('synthetic'), { code, syscall });
const signal = () => new AbortController().signal;
const write = fs.writeFile;
const remove = fs.rm;
const link = fs.link;

async function setup(t) {
  const root = await fs.realpath(await fs.mkdtemp(join(os.tmpdir(), 'gp-save-test-')));
  t.after(() => remove(root, { recursive: true, force: true }));
  return (name) => ({ scheme: 'file', fsPath: join(root, name) });
}

for (const [name, save, text] of [
  ['result.csv', (u) => saveCsv(u, result), toCsv(result)],
  ['report.md', (u) => saveReport(u, report), toMarkdown(report)],
]) {
  test(name + ': partial write never publishes the name and a retry succeeds', async (t) => {
    const uri = await setup(t);
    const target = uri(name);
    let temporary;
    t.mock.method(fs, 'writeFile', async (path, bytes, options) => {
      temporary = path;
      assert.notEqual(path, target.fsPath);
      assert.equal(options.flag, 'wx');
      await write(path, Buffer.from(bytes).subarray(0, 13), options);
      await assert.rejects(fs.stat(target.fsPath), { code: 'ENOENT' });
      throw fault('ENOSPC');
    }, { times: 1 });
    await assert.rejects(save(target), { code: 'ENOSPC' });
    await assert.rejects(fs.stat(dirname(temporary)), { code: 'ENOENT' });
    await assert.rejects(fs.stat(target.fsPath), { code: 'ENOENT' });
    await save(target);
    assert.equal(await fs.readFile(target.fsPath, 'utf8'), text);
  });
}

test('concurrent attempts to create the same file have exactly one winner', async (t) => {
  const uri = await setup(t);
  const target = uri('日本語 result.csv');
  const options = [result, { ...result, rows: [['札幌']] }];
  const outcomes = await Promise.allSettled(options.map((data) => saveCsv(target, data)));
  const winner = outcomes.findIndex((o) => o.status === 'fulfilled');
  assert.notEqual(winner, -1);
  assert.equal(outcomes[1 - winner].reason.code, 'EEXIST');
  assert.equal(await fs.readFile(target.fsPath, 'utf8'), toCsv(options[winner]));
});

test('failed cleanup after commit warns once, retains success and does not overwrite on retry', async (t) => {
  const uri = await setup(t);
  const target = uri('edited.csv');
  const warnings = [];
  let scratch;
  const save = () => saveEditedCopy(target, 'csv', signal(), async (output) => {
    scratch = dirname(output);
    await write(output, 'done');
  });
  const hook = t.mock.method(fs, 'rm', async (path) => {
    assert.equal(path, scratch);
    throw fault('EBUSY');
  });
  try {
    assert.equal(await withCleanupWarning(save, (saved) => warnings.push(saved)), true);
    assert.deepEqual(warnings, [true]);
    assert.equal(await fs.readFile(target.fsPath, 'utf8'), 'done');
  } finally {
    hook.mock.restore();
    if (scratch) await remove(scratch, { recursive: true, force: true });
  }
  await assert.rejects(save(), { code: 'EEXIST' });
  assert.equal(await fs.readFile(target.fsPath, 'utf8'), 'done');
});

test('failed cleanup before commit never masks the original error or reports success', async (t) => {
  const uri = await setup(t);
  const warnings = [];
  let scratch;
  t.mock.method(fs, 'rm', async (path) => {
    scratch = path;
    throw fault('EPERM');
  });
  try {
    const save = () => saveEditedCopy(uri('out.csv'), 'csv', signal(), async (output) => {
      await write(output, 'part');
      throw fault('ENOSPC');
    });
    await assert.rejects(withCleanupWarning(save, (saved) => warnings.push(saved)), { code: 'ENOSPC' });
    assert.deepEqual(warnings, [false]);
    await assert.rejects(fs.stat(uri('out.csv').fsPath), { code: 'ENOENT' });
  } finally {
    if (scratch) await remove(scratch, { recursive: true, force: true });
  }
});

test('cross-volume failure leaves no final file, and the retry publishes a complete copy', async (t) => {
  const uri = await setup(t);
  const target = uri('converted.csv');
  const save = () => saveEditedCopy(target, 'csv', signal(), (p) => write(p, 'complete'));
  t.mock.method(fs, 'link', async (from, to) => {
    if (dirname(dirname(from)) !== dirname(target.fsPath)) throw fault('EXDEV', 'link');
    return link(from, to);
  });
  t.mock.method(fs, 'copyFile', async (from, to) => {
    assert.notEqual(to, target.fsPath);
    await write(to, 'part');
    throw fault('ENOSPC');
  }, { times: 1 });
  await assert.rejects(save(), { code: 'ENOSPC' });
  assert.deepEqual(await fs.readdir(dirname(target.fsPath)), []);
  assert.equal(await save(), true);
  assert.equal(await fs.readFile(target.fsPath, 'utf8'), 'complete');
  assert.deepEqual(await fs.readdir(dirname(target.fsPath)), ['converted.csv']);
});

test('unsupported hard links fail closed and storage errors have localized guidance', async (t) => {
  const uri = await setup(t);
  t.mock.method(fs, 'link', async () => { throw fault('ENOTSUP', 'link'); });
  await assert.rejects(saveCsv(uri('out.csv'), result), (e) => fileError(e) === 'save-location');
  assert.deepEqual(await fs.readdir(dirname(uri('out.csv').fsPath)), []);
  assert.equal(fileError(fault('ENOSPC')), 'storage-full');
  assert.equal(fileError(fault('EDQUOT')), 'storage-full');
  for (const lang of ['ja', 'en']) {
    const ui = messagesFor(lang);
    assert.match(ui.savedCleanup, lang === 'ja' ? /保存しました.*削除できません/ : /Saved.*not be removed/);
    assert.match(ui.storageFull, lang === 'ja' ? /空き容量.*再試行/ : /disk space.*retry/);
    assert.ok(ui.privateStorage && ui.saveLocation && ui.cleanupFailed);
  }
});

test('cleanup warnings stay with their operation, even if the UI closes', async (t) => {
  const uri = await setup(t);
  const failed = [];
  const warnings = [];
  t.mock.method(fs, 'rm', async (path, options) => {
    if ((await fs.readdir(path)).includes('output.partial')) {
      failed.push(path);
      throw fault('EBUSY');
    }
    return remove(path, options);
  });
  try {
    await Promise.all([
      withCleanupWarning(() => saveCsv(uri('out.csv'), result), (saved) => {
        warnings.push(saved);
        throw fault('closed');
      }),
      withCleanupWarning(() => saveEditedCopy(uri('edit.csv'), 'csv', signal(),
        (p) => write(p, 'edited')), () => warnings.push('wrong operation')),
    ]);
    assert.deepEqual(warnings, [true]);
    assert.equal(await fs.readFile(uri('out.csv').fsPath, 'utf8'), toCsv(result));
    assert.equal(await fs.readFile(uri('edit.csv').fsPath, 'utf8'), 'edited');
  } finally {
    for (const path of failed) await remove(path, { recursive: true, force: true });
  }
});

test('Windows staging unavailable: edit and export stop before writing, without using TEMP', async (t) => {
  const uri = await setup(t);
  const original = process.env.LOCALAPPDATA;
  t.mock.method(os, 'platform', () => 'win32');
  delete process.env.LOCALAPPDATA;
  try {
    await assert.rejects(saveEditedCopy(uri('edit.csv'), 'csv', signal(), assert.fail), { code: 'snapshot' });
    await assert.rejects(saveCsv(uri('result.csv'), result), { code: 'snapshot' });
    assert.deepEqual(await fs.readdir(dirname(uri('result.csv').fsPath)), []);
  } finally {
    if (original !== undefined) process.env.LOCALAPPDATA = original;
  }
});
