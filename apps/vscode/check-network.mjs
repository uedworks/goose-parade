import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cp, link, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

assert.equal(`${process.platform}-${process.arch}`, 'darwin-arm64', 'check:network runs on macOS arm64');
const { name, version } = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'));
const archive = fileURLToPath(new URL(`../../.local/phase-3/vsix/${name}-${version}-darwin-arm64.vsix`, import.meta.url));
const scratch = await realpath(await mkdtemp(join(tmpdir(), 'goose-parade-network-')));

// A caught EPERM must not hide IP attempts. macOS link(2) also triggers
// local Unix socket activity. Deny it with EPERM instead of killing the test.
const profile = `(version 1)(allow default)
(deny network* (with send-signal SIGKILL))
(deny network* (require-any (remote unix-socket) (local unix-socket)))`;
function sandbox(code, args = []) {
  const result = spawnSync('/usr/bin/sandbox-exec', [
    '-p', profile,
    process.execPath, '-e', code, ...args,
  ], { cwd: scratch, encoding: 'utf8', timeout: 120_000 });
  if (result.error) throw result.error;
  return result;
}

try {
  for (const [protocol, probe] of [
    ['TCP', "require('node:net').connect(1, '127.0.0.1')"],
    ['UDP', "require('node:dgram').createSocket('udp4').send('test', 1, '127.0.0.1', () => process.exit(1))"],
  ]) {
    const control = sandbox("require('node:fs').writeSync(1, 'ready');" + probe);
    assert.equal(control.stdout, 'ready', control.stderr);
    assert.equal(control.signal, 'SIGKILL', `${protocol} control did not trigger the sandbox`);
    console.log(`${protocol} loopback control detected`);
  }

  const local = sandbox(`
    const server = require('node:net').createServer();
    server.on('error', (e) => { if (e.code !== 'EPERM' && e.code !== 'EACCES') throw e; console.log('denied'); });
    server.listen('probe.sock', () => { server.close(); process.exitCode = 1; });
  `);
  assert.equal(local.status, 0, local.stderr);
  assert.equal(local.stdout.trim(), 'denied', 'Local Unix socket control was not denied');

  // Reuse the regression suite with its normal relative paths, resolving only packaged modules.
  execFileSync('/usr/bin/unzip', ['-q', archive, 'extension/*', '-d', 'apps'], { cwd: scratch });
  await mkdir(join(scratch, '.local'));
  await symlink(fileURLToPath(new URL('../../.local/phase-0', import.meta.url)), join(scratch, '.local/phase-0'));
  // On macOS, creating a hard link itself can contact a local Unix socket.
  // Prepare the synthetic fixture here. Its rejection runs under the full sandbox.
  const fixture = join(scratch, '.local/hardlink');
  await mkdir(fixture);
  await writeFile(join(fixture, 'source'), 'fixture');
  await link(join(fixture, 'source'), join(fixture, 'query.sql'));
  const tests = join(scratch, 'apps/extension/test');
  await cp(new URL('./test', import.meta.url), tests, { recursive: true });
  const suite = (await readdir(tests)).filter((file) => file.endsWith('.test.cjs')).sort();
  assert.ok(suite.includes('reader.test.cjs') && suite.includes('inspection.test.cjs'));
  const result = sandbox(`
    const assert = require('node:assert/strict');
    const { resolve } = require('node:path');
    process.env.GOOSE_PARADE_TEST_LINK_DIR = resolve('.local/hardlink');
    const { loadRuntime } = require('./apps/extension/reader.cjs');
    assert.equal(require.cache[require.resolve('./apps/extension/runtime/duckdb.cjs')], undefined);
    loadRuntime();
    const loaded = process.report.getReport().sharedObjects;
    for (const file of ['duckdb.node', 'libduckdb.dylib']) {
      assert.ok(loaded.includes(resolve('apps/extension/runtime/node_modules/@duckdb/node-bindings-darwin-arm64', file)), file);
    }
    console.log('Packaged DuckDB binding and library loaded');
    for (const file of process.argv.slice(1)) require('./apps/extension/test/' + file);
  `, suite);
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  assert.equal(result.signal, null, 'Test process stopped. Check for a denied network operation or unexpected termination.');
  assert.equal(result.status, 0, 'Packaged tests failed');
} finally {
  await rm(scratch, { recursive: true, force: true });
}
