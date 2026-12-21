const { execFile } = require('node:child_process');
const { constants, watch } = require('node:fs');
const { access, lstat, mkdir, open, readdir, readFile, realpath, unlink, writeFile } = require('node:fs/promises');
const { basename, dirname, isAbsolute, join } = require('node:path');
const { homedir } = require('node:os');
const { messagesFor } = require('./media/messages.js');
const { isDeepStrictEqual, promisify } = require('node:util');
const { maxSqlLength } = require('./sql-policy.cjs');

const run = promisify(execFile);
const folder = '.goose-parade';
const exclusive = { flag: 'wx', mode: 0o600 };

async function stat(path) {
  try { return await lstat(path); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

async function checkDirectory(path) {
  const info = await lstat(path);
  if (!info.isDirectory() || await stat(join(path, '.git'))) throw new Error('unsafe request directory');
  return info;
}

async function directory(path) {
  try { await mkdir(path, { mode: 0o700 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  await checkDirectory(path);
}

async function inWorkTree(path) {
  for (;;) {
    if (await stat(join(path, '.git'))) return true;
    if (dirname(path) === path) return false;
    path = dirname(path);
  }
}

// Never resolve git from the workspace, the shell or a relative PATH entry.
async function gitExecutable(configured) {
  const windows = process.platform === 'win32';
  const candidates = (Array.isArray(configured) ? configured : [configured]).filter((path) =>
    typeof path === 'string' && isAbsolute(path) && (windows ? /^[a-z]:[\\/]/i.test(path) &&
      basename(path).toLowerCase() === 'git.exe' : basename(path) === 'git'));
  if (windows) {
    const local = process.env.LOCALAPPDATA;
    for (const root of [process.env.ProgramFiles, local && join(local, 'Programs')]) {
      if (root && isAbsolute(root)) candidates.push(join(root, 'Git', 'cmd', 'git.exe'));
    }
    candidates.push(join(homedir(), 'scoop', 'apps', 'git', 'current', 'cmd', 'git.exe'));
  } else candidates.push('/opt/homebrew/bin/git', '/usr/local/bin/git', '/usr/bin/git');
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch { /* Try the next installation. */ }
  }
  throw new Error('Git unavailable');
}

// Only read the local index and ignore rules. Do not inherit a different Git
// worktree or allow a repository's filesystem monitor to start a command.
async function gitStatus(cwd, id, configured) {
  const git = await gitExecutable(configured);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_NO_LAZY_FETCH = '1';
  const command = (...args) => run(git, ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args],
    { cwd, env, timeout: 5000, windowsHide: true });
  if ((await command('ls-files', '--cached', '--', folder)).stdout) return 'tracked';
  if (id === undefined) return 'untracked';
  for (const file of ['request.md', 'query.sql']) {
    try { await command('check-ignore', '--quiet', '--', folder + '/requests/' + id + '/' + file); }
    catch (error) {
      if (error.code === 1) return 'visible';
      throw error;
    }
  }
  return 'ignored';
}

async function checkGit(cwd, id, configured) {
  return await gitStatus(cwd, id, configured) === 'ignored';
}

async function saveRequest(root, text, isCurrent, trusted, configured) {
  const cwd = await realpath(root);
  const base = join(cwd, folder);
  const requests = join(base, 'requests');
  const git = await inWorkTree(cwd);
  if (git && !trusted) return { state: 'restricted' };
  if (!isCurrent()) return { state: 'cancelled' };
  if (await stat(base)) await checkDirectory(base);
  const ignore = join(base, '.gitignore');
  const prior = await stat(ignore);
  if (prior && (!prior.isFile() || prior.nlink !== 1)) return { state: 'unsafe' };
  let last = 0;
  if (await stat(requests)) {
    await checkDirectory(requests);
    for (const name of await readdir(requests)) {
      if (/^\d+$/.test(name)) last = Math.max(last, Number(name));
    }
  }
  // Reserve a fresh directory even when two editors save at once.
  for (let attempt = 1; attempt <= 32 && Number.isSafeInteger(last + attempt); attempt++) {
    const id = String(last + attempt).padStart(3, '0');
    const dir = join(requests, id);
    // Only a missing local rule can be repaired. Never change existing rules.
    if (git) {
      const state = await gitStatus(cwd, id, configured);
      if (state === 'tracked' || (state === 'visible' && prior)) return { state: 'unsafe' };
    }
    if (!isCurrent()) return { state: 'cancelled' };
    if (!prior && attempt === 1) {
      await directory(base);
      try { await writeFile(ignore, '*\n', exclusive); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    const infoIgnore = await lstat(ignore);
    if (!infoIgnore.isFile() || infoIgnore.nlink !== 1) return { state: 'unsafe' };
    if (!git && (infoIgnore.size > 3 || (await readFile(ignore, 'utf8')).trim() !== '*')) return { state: 'unsafe' };
    if (git && !prior && !await checkGit(cwd, id, configured)) return { state: 'unsafe' };
    if (!isCurrent()) return { state: 'cancelled' };
    await directory(requests);
    try { await mkdir(dir, { mode: 0o700 }); }
    catch (error) {
      if (error.code === 'EEXIST') continue;
      throw error;
    }
    const info = await checkDirectory(dir);
    if (await realpath(dir) !== dir) throw new Error('redirected request');
    if (!isCurrent()) return { state: 'cancelled' };
    const path = join(dir, 'request.md');
    await writeFile(path, text, exclusive);
    return { state: 'saved', id, path, dir, dev: info.dev, ino: info.ino };
  }
  throw new Error('request directory unavailable');
}

async function readRequestFile({ dir, dev, ino }, name, limit) {
  const info = await checkDirectory(dir);
  if (info.dev !== dev || info.ino !== ino || await realpath(dir) !== dir) throw new Error('replaced directory');
  const path = join(dir, name);
  const before = await stat(path);
  if (!before) return;
  if (!before.isFile() || before.nlink !== 1 || before.size > limit) throw new Error('invalid reply');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const after = await file.stat();
    if (!after.isFile() || after.nlink !== 1 || before.dev !== after.dev || before.ino !== after.ino ||
        after.size > limit || await realpath(path) !== path) throw new Error('replaced reply');
    const buffer = Buffer.alloc(after.size + 1);
    const { bytesRead } = await file.read(buffer);
    if (bytesRead !== after.size) throw new Error('reply changed');
    return buffer.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
}

async function matchesRequest(request, text) {
  const expected = Buffer.from(text);
  const content = await readRequestFile(request, 'request.md', expected.length);
  return content?.equals(expected) === true;
}

async function readReply(request) {
  const content = await readRequestFile(request, 'query.sql', 4 * maxSqlLength);
  if (!content) return;
  const sql = new TextDecoder('utf-8', { fatal: true }).decode(content).replace(/\r\n?/g, '\n');
  if (sql.includes('\0') || sql.length > maxSqlLength) throw new Error('invalid SQL text');
  return sql.trim() || undefined;
}

// Keep the numbered directories. A late reply must never be associated with a reused ID.
const requestHeaders = ['ja', 'en'].map((lang) => {
  const ui = messagesFor(lang);
  return '# ' + ui.requestHeading + '\n\n' + ui.requestFileTask + '\n\n## ' + ui.requestGoal + '\n';
});

async function historyEntry(dir, dirty) {
  const info = await checkDirectory(dir);
  if (await realpath(dir) !== dir) return;
  const names = await readdir(dir);
  if (!names.includes('request.md') || names.some((name) => name !== 'request.md' && name !== 'query.sql')) return;
  const files = [];
  for (const name of names.sort()) {
    const path = join(dir, name);
    const file = await lstat(path);
    if (!file.isFile() || file.nlink !== 1 || dirty(path)) return;
    files.push({ path, dev: file.dev, ino: file.ino, size: file.size, changed: file.ctimeMs });
  }
  const request = { dir, dev: info.dev, ino: info.ino };
  const text = (await readRequestFile(request, 'request.md', 1024 * 1024))?.toString('utf8');
  if (!text || !requestHeaders.some((header) => text.startsWith(header))) return;
  return { ...request, files };
}

async function clearHistory(root, { trusted, configured, dirty, confirm, removed, isCurrent }) {
  const cwd = await realpath(root);
  const base = join(cwd, folder);
  const requests = join(base, 'requests');
  for (const path of [base, requests]) {
    if (!await stat(path)) return { state: 'empty' };
    await checkDirectory(path);
  }
  const allowed = async () => !await inWorkTree(cwd) || (trusted && await gitStatus(cwd, undefined, configured) === 'untracked');
  if (!await allowed()) return { state: 'unsafe' };
  const entries = [];
  let skipped = 0;
  for (const id of await readdir(requests)) {
    if (!/^\d{3,}$/.test(id)) continue;
    const dir = join(requests, id);
    try {
      if (!(await lstat(dir)).isDirectory()) { skipped++; continue; }
      if (!(await readdir(dir)).length) continue;
      const entry = await historyEntry(dir, dirty);
      if (entry) entries.push(entry);
      else skipped++;
    } catch { skipped++; }
  }
  if (!entries.length) return { state: skipped ? 'skipped' : 'empty' };
  if (!isCurrent() || !await confirm(requests, entries.length) || !isCurrent()) return { state: 'cancelled' };
  if (!await allowed()) return { state: 'unsafe' };
  let count = 0;
  for (const entry of entries) {
    try {
      await checkDirectory(base);
      await checkDirectory(requests);
      const current = await historyEntry(entry.dir, dirty);
      if (!isDeepStrictEqual(current, entry)) { skipped++; continue; }
      // Never recurse. Remove the reply first so a partial failure can be retried.
      for (const file of entry.files) {
        const now = await lstat(file.path);
        if (!isCurrent() || dirty(file.path) || !now.isFile() || now.nlink !== 1 ||
            now.dev !== file.dev || now.ino !== file.ino || now.ctimeMs !== file.changed ||
            await realpath(file.path) !== file.path) throw new Error('history changed');
        await unlink(file.path);
      }
      removed(entry.dir);
      count++;
    } catch { skipped++; }
  }
  return { state: skipped ? 'skipped' : 'cleared', count };
}

// Watch just this request, including editors that replace query.sql via rename.
// If native watching fails, keep checking even when manual refresh is hidden.
function watchReply(request, notify) {
  let watcher;
  let polling;
  let timer;
  let revision = 0;
  let disposed = false;
  let previous;
  const refresh = () => {
    if (disposed) return;
    const current = ++revision;
    clearTimeout(timer);
    timer = setTimeout(async () => {
      let sql;
      let state;
      try {
        sql = await readReply(request);
        state = sql ? 'ready' : 'waiting';
      } catch { state = 'invalid'; }
      if (disposed || current !== revision || (previous?.state === state && previous.sql === sql)) return;
      previous = { state, sql };
      notify(state, { id: request.id, sql });
    }, 200);
  };
  const fallback = () => {
    watcher?.close();
    if (!disposed && !polling) polling = setInterval(refresh, 3000);
  };
  try {
    watcher = watch(request.dir, refresh);
    watcher.on('error', fallback);
  } catch { fallback(); }
  refresh();
  return {
    dir: request.dir,
    refresh,
    dispose() {
      disposed = true;
      clearInterval(polling);
      clearTimeout(timer);
      watcher?.close();
    },
  };
}

module.exports = { checkGit, gitExecutable, clearHistory, saveRequest, matchesRequest, readReply, watchReply };
