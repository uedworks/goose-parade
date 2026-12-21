const test = require('node:test');
const assert = require('node:assert/strict');
const { link, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { sqlRequestText } = require('../media/sql-request.js');
const { messagesFor } = require('../media/messages.js');
const { prepareAttachment, attachSqlRequest } = require('../codex.cjs');

const { saveRequest, readReply, gitExecutable, clearHistory } = require('../request-files.cjs');
const { execFileSync } = require('node:child_process');
const ui = messagesFor('ja');
const columns = [
  { name: '店舗', type: 'VARCHAR', sample: 'hidden-row', label: 'private.parquet' },
  { name: '不要', type: 'VARCHAR' },
  { name: '売上"額\n--', type: 'BIGINT' },
];

test('only selected names and types appear alongside the fixed table and goal', () => {
  const text = sqlRequestText(ui, columns, [0, 2], '  店舗別の合計  ');
  assert.match(text, /DuckDB/);
  assert.match(text, /request\.md.*query\.sql/);
  assert.match(text, /## 使用できる列 · `data`/);
  assert.doesNotMatch(text, /hidden-row|private|"name":"不要"/);
  assert.match(text, /^> 店舗別の合計$/m);
  assert.deepEqual(text.split('\n').filter((line) => line.startsWith('{')).map((line) => JSON.parse(line)),
    [{ name: '店舗', type: 'VARCHAR' }, { name: columns[2].name, type: 'BIGINT' }]);
  assert.match(sqlRequestText(messagesFor('en'), columns, [0], 'Group by store'), /read-only DuckDB/);
});

test('saved and attached requests give one file task, while copied requests ask for a chat reply', () => {
  for (const language of ['ja', 'en']) {
    const messages = messagesFor(language);
    const draft = (action) => sqlRequestText(messages, columns, [0], 'A\r\n## B', action);
    const saved = draft('save');
    assert.equal(draft('attach'), saved);
    assert.equal(draft(), saved);
    assert.match(saved.split('\n')[2], /request\.md.*query\.sql/);
    assert.match(saved, /UTF-8/);
    assert.doesNotMatch(saved, /チャット|貼り付け|chat|pasted/i);
    const copied = draft('copy');
    assert.match(copied, /チャットに SQL 本文だけ|Reply in chat/);
    assert.doesNotMatch(copied, /request\.md|query\.sql/);
    for (const text of [saved, copied]) {
      assert.match(text, /> A\n> ## B/);
      assert.match(text, /SQL は実行しない|Do not read other files or execute SQL/);
      assert.doesNotMatch(text, /hidden-row|private|"name":"不要"/);
    }
  }
});

test('reject malformed or missing selections and goals', () => {
  for (const indices of [[], [0, 0], [-1], [2, 1], [3], [0.1], ['0'], null]) {
    assert.equal(sqlRequestText(ui, columns, indices, '合計'), undefined);
  }
  for (const goal of [null, ' ', 'a'.repeat(2001)]) assert.equal(sqlRequestText(ui, columns, [0], goal), undefined);
});

test('revoking integration before or during activation prevents attachment', async () => {
  assert.equal(await attachSqlRequest({}, {}, 'draft', () => false), 'cancelled');
  let enabled = true;
  const vscode = { extensions: { getExtension: () => ({ activate: () => { enabled = false; } }) } };
  assert.equal(await prepareAttachment(vscode, () => enabled), 'cancelled');
});

test('require a registered Codex attachment command before saving for attachment', async () => {
  const commands = [];
  const vscode = {
    extensions: { getExtension: () => ({ activate: async () => {} }) },
    commands: { getCommands: async (filter) => { assert.equal(filter, true); return commands; } },
  };
  assert.equal(await prepareAttachment(vscode, current), 'unavailable');
  commands.push('chatgpt.addFileToThread');
  assert.equal(await prepareAttachment(vscode, current), 'ready');
  vscode.commands.getCommands = async () => { throw new Error(); };
  assert.equal(await prepareAttachment(vscode, current), 'unavailable');
});

test('bound selected fields and total request size without truncating identifiers', () => {
  for (const key of ['name', 'type']) {
    const col = { ...columns[0], [key]: '𠮷'.repeat(512) };
    assert.ok(sqlRequestText(ui, [col], [0], 'count'));
    col[key] += 'a';
    for (const action of ['copy', 'save', 'attach']) {
      assert.equal(sqlRequestText(ui, [col], [0], 'count', action), undefined);
    }
    assert.ok(sqlRequestText(ui, [col, columns[0]], [1], 'count'));
  }
  const wide = Array(130).fill({ name: 'a'.repeat(512), type: 'INT' });
  assert.equal(sqlRequestText(ui, wide, [...wide.keys()], 'count'), undefined);
});

test('attach only the saved request by URI without opening an editor or relying on its selection', async (t) => {
  const dir = await workspace(t);
  const text = sqlRequestText(ui, columns, [0], '集計');
  const saved = await saveRequest(dir, text, current, true);
  const calls = [];
  const vscode = {
    extensions: { getExtension: (id) => id === 'openai.chatgpt' && { activate: async () => {} } },
    Uri: { file: (fsPath) => ({ scheme: 'file', fsPath, toString: () => fsPath }) },
    workspace: { textDocuments: [] },
    commands: { executeCommand: (...args) => calls.push(args) },
  };
  const attach = () => attachSqlRequest(vscode, saved, text, current);
  const doc = { uri: vscode.Uri.file(saved.path), isDirty: true };
  vscode.workspace.textDocuments.push(doc);
  assert.equal(await attach(), 'failed');
  doc.isDirty = false;
  await writeFile(saved.path, 'changed');
  assert.equal(await attach(), 'failed');
  assert.deepEqual(calls, []);
  await writeFile(saved.path, text);
  assert.equal(await attach(), 'attached');
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'chatgpt.addFileToThread');
  assert.equal(calls[0][1].fsPath, join(saved.dir, 'request.md'));
});

async function workspace(t) {
  const dir = await mkdtemp(join(tmpdir(), 'sql-work-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
const current = () => true;

test('only create a request while enabled, with unique IDs even across parallel editors', async (t) => {
  const root = await workspace(t);
  const save = (text) => saveRequest(root, text, current, false);
  assert.equal((await saveRequest(root, 'discard', () => false, false)).state, 'cancelled');
  const [first, second] = await Promise.all([save('first'), save('second')]);
  assert.deepEqual([first.id, second.id].sort(), ['001', '002']);
  assert.equal(await readFile(first.path, 'utf8'), 'first');
  assert.equal(await readFile(second.path, 'utf8'), 'second');
  assert.equal(await readReply(first), undefined);
  assert.equal((await save('third')).id, '003');
  assert.equal(await readFile(join(root, '.goose-parade', '.gitignore'), 'utf8'), '*\n');
});

test('verify both files in a nested Git workspace and preserve existing ignore rules', async (t) => {
  const root = await workspace(t);
  const dir = join(root, 'demo');
  await mkdir(dir);
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  git('init', '-q');
  const save = () => saveRequest(dir, 'goal', current, true);
  assert.equal((await saveRequest(dir, 'goal', current, false)).state, 'restricted');
  await writeFile(join(root, '.gitignore'), 'other\n');
  const first = await save();
  assert.equal(first.id, '001');
  await writeFile(join(first.dir, 'query.sql'), 'SELECT 1');
  assert.equal(git('ls-files', '--others', '--exclude-standard', '--', 'demo'), '');
  assert.equal(await readFile(join(root, '.gitignore'), 'utf8'), 'other\n');
  const ignore = join(dir, '.goose-parade', '.gitignore');
  for (const rule of ['*.md\n', '*.sql\n']) {
    await writeFile(ignore, rule);
    assert.equal((await save()).state, 'unsafe');
    assert.equal(await readFile(ignore, 'utf8'), rule);
  }
  await writeFile(ignore, '*\n');
  // Seed the test index directly. Avoid working-tree filters and git add's
  // filesystem probes in the packaged runtime's network-denial sandbox.
  const blob = git('hash-object', '--no-filters', first.path).trim();
  git('update-index', '--add', '--cacheinfo', '100644', blob, 'demo/.goose-parade/requests/001/request.md');
  assert.equal((await save()).state, 'unsafe');
});

test('reject links and nested repositories in the request path', async (t) => {
  const dir = await workspace(t);
  const base = join(dir, '.goose-parade');
  await symlink(dir, base, 'dir');
  await assert.rejects(saveRequest(dir, 'goal', current, true));
  await rm(base);
  await mkdir(join(base, 'requests', '.git'), { recursive: true });
  await assert.rejects(saveRequest(dir, 'goal', current, true));
});

test('only read bounded UTF-8 SQL from the original request directory', async (t) => {
  const root = await workspace(t);
  const request = await saveRequest(root, 'goal', current, true);
  const path = join(request.dir, 'query.sql');
  await writeFile(path, '\uFEFFSELECT\r\n  1\n');
  assert.equal(await readReply(request), 'SELECT\n  1');
  for (const bad of ['x'.repeat(16001), Buffer.from([255]), 'a\0b', '字'.repeat(22000)]) {
    await writeFile(path, bad);
    await assert.rejects(readReply(request));
  }
  await rm(path);
  await symlink(request.path, path);
  await assert.rejects(readReply(request));
  await rename(request.dir, join(root, 'saved'));
  await mkdir(request.dir);
  await writeFile(path, 'SELECT 2');
  await assert.rejects(readReply(request));
});

test('reject a hard-linked reply even when the contents are valid text', async (t) => {
  const fixture = process.env.GOOSE_PARADE_TEST_LINK_DIR;
  const dir = await realpath(fixture || await workspace(t));
  const path = join(dir, 'query.sql');
  if (!fixture) {
    await writeFile(join(dir, 'source'), 'fixture');
    await link(join(dir, 'source'), path);
  }
  const { dev, ino } = await lstat(dir);
  assert.equal((await lstat(path)).nlink, 2);
  await assert.rejects(readReply({ dir, dev, ino }), /invalid reply/);
});

test('prefer absolute user Git paths and ignore relative or unrelated commands', async (t) => {
  const root = await workspace(t);
  const binary = join(root, process.platform === 'win32' ? 'git.exe' : 'git');
  await symlink(await gitExecutable(), binary);
  assert.equal(await gitExecutable(['./git', binary]), binary);
  assert.equal(await gitExecutable('git'), await gitExecutable());
  assert.equal(await gitExecutable(process.execPath), await gitExecutable());
});

test('existing incomplete ignore rules fail before creating the requests folder', async (t) => {
  const root = await workspace(t);
  execFileSync('git', ['init', '-q'], { cwd: root });
  const base = join(root, '.goose-parade');
  await mkdir(base);
  await writeFile(join(base, '.gitignore'), '*.md\n!*.sql\n');
  assert.equal((await saveRequest(root, 'goal', current, true)).state, 'unsafe');
  await assert.rejects(lstat(join(base, 'requests')), { code: 'ENOENT' });
  assert.equal(await readFile(join(base, '.gitignore'), 'utf8'), '*.md\n!*.sql\n');
});

test('Git tracking blocks creation of the ignore file and request folders', async (t) => {
  const root = await workspace(t);
  const git = (...args) => execFileSync('git', args, { cwd: root });
  git('init', '-q');
  git('update-index', '--add', '--cacheinfo', '100644', 'a'.repeat(40), '.goose-parade/tracked');
  assert.equal((await saveRequest(root, 'goal', current, true)).state, 'unsafe');
  await assert.rejects(lstat(join(root, '.goose-parade')), { code: 'ENOENT' });
});

function cleanup(root, options = {}) {
  return clearHistory(root, {
    trusted: true, isCurrent: current, dirty: () => false,
    confirm: async () => true, removed: () => {}, ...options,
  });
}

test('new requests and history cleanup leave the previous extension’s requests untouched', async (t) => {
  const root = await workspace(t);
  const legacy = join(root, '.duck-parade', 'requests', '001');
  await mkdir(legacy, { recursive: true });
  const draft = sqlRequestText(ui, columns, [0], 'total');
  await writeFile(join(legacy, 'request.md'), draft);
  assert.equal((await cleanup(root)).state, 'empty');
  const saved = await saveRequest(root, draft, current, true);
  assert.equal(saved.dir, join(await realpath(root), '.goose-parade', 'requests', '001'));
  assert.deepEqual(await cleanup(root), { state: 'cleared', count: 1 });
  assert.equal(await readFile(join(legacy, 'request.md'), 'utf8'), draft);
});

test('delete only confirmed Japanese and English history, keep ignore rules and never reuse IDs', async (t) => {
  const root = await workspace(t);
  assert.equal((await cleanup(root)).state, 'empty');
  const save = (lang) => saveRequest(root, sqlRequestText(messagesFor(lang), columns, [0], 'total'), current, true);
  const first = await save('ja');
  const second = await save('en');
  const reply = join(first.dir, 'query.sql');
  await writeFile(reply, 'SELECT 1');
  const removed = [];
  const cancel = await cleanup(root, { confirm: async (path, n) => {
    assert.equal(path, join(await realpath(root), '.goose-parade', 'requests'));
    assert.equal(n, 2);
    return false;
  } });
  assert.equal(cancel.state, 'cancelled');
  assert.equal(await readReply(first), 'SELECT 1');
  const result = await cleanup(root, { removed: (dir) => removed.push(dir) });
  assert.deepEqual(result, { state: 'cleared', count: 2 });
  assert.deepEqual(removed.sort(), [first.dir, second.dir]);
  for (const file of [first.path, second.path, reply]) await assert.rejects(lstat(file), { code: 'ENOENT' });
  assert.equal(await readFile(join(root, '.goose-parade', '.gitignore'), 'utf8'), '*\n');
  assert.equal((await cleanup(root)).state, 'empty');
  assert.equal((await save('ja')).id, '003');
});

test('leave dirty, modified, unknown, redirected and newly created requests intact', async (t) => {
  const root = await workspace(t);
  const draft = sqlRequestText(ui, columns, [0], 'total');
  const save = () => saveRequest(root, draft, current, true);
  const dirty = await save();
  const extra = await save();
  const linked = await save();
  const changed = await save();
  const unknown = await saveRequest(root, 'personal file', current, true);
  await writeFile(join(extra.dir, 'other'), 'notes');
  await symlink(unknown.path, join(linked.dir, 'query.sql'));
  let later;
  const result = await cleanup(root, {
    dirty: (path) => path === dirty.path,
    confirm: async (_, count) => {
      assert.equal(count, 1);
      later = await save();
      await writeFile(join(changed.dir, 'query.sql'), 'SELECT 2');
      return true;
    },
  });
  assert.deepEqual(result, { state: 'skipped', count: 0 });
  for (const request of [dirty, extra, linked, changed, later]) assert.equal(await readFile(request.path, 'utf8'), draft);
  assert.equal(await readFile(unknown.path, 'utf8'), 'personal file');
  assert.equal(await readReply(changed), 'SELECT 2');
});

test('a directory replaced with a link during confirmation is never cleaned', async (t) => {
  const root = await workspace(t);
  const request = await saveRequest(root, sqlRequestText(ui, columns, [0], 'total'), current, true);
  const other = join(root, 'outside');
  const result = await cleanup(root, { confirm: async () => {
    await rename(request.dir, other);
    await symlink(other, request.dir, 'dir');
    return true;
  } });
  assert.equal(result.state, 'skipped');
  assert.ok(await readFile(join(other, 'request.md'), 'utf8'));
});

test('a tracked file added during confirmation stops history cleanup', async (t) => {
  const root = await workspace(t);
  const git = (...args) => execFileSync('git', args, { cwd: root });
  git('init', '-q');
  const first = await saveRequest(root, sqlRequestText(ui, columns, [0], 'total'), current, true);
  assert.equal((await cleanup(root, { trusted: false })).state, 'unsafe');
  const result = await cleanup(root, { confirm: async () => {
    git('update-index', '--add', '--cacheinfo', '100644', 'a'.repeat(40), '.goose-parade/requests/001/request.md');
    return true;
  } });
  assert.equal(result.state, 'unsafe');
  assert.ok(await readFile(first.path, 'utf8'));
});
