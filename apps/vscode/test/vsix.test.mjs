// Packaging-only tests use synthetic ZIPs. They never run inside the installed extension.
import assert from 'node:assert/strict';
import { createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { test } from 'node:test';
import { ZipFile } from 'yazl';
import { auditVsix } from '../audit-vsix.mjs';
import { packagedReadme, sha256 } from '../vsix-contents.mjs';

test('Marketplace and README direct readers to the public help and reporting pages', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const source = await readFile(new URL('../README.md', import.meta.url), 'utf8');
  const readme = packagedReadme(source, pkg.version).toString();
  const links = Array.from(readme.matchAll(/(?<!!)\[[^\]\n]*\]\(([^)]+)\)/g), m => m[1]);
  const site = 'https://uedworks.com/goose-parade';
  const repo = 'https://github.com/uedworks/goose-parade';
  assert.equal(pkg.preview, undefined);
  assert.ok(readme.includes('PUBLIC BETA'));
  assert.equal(pkg.homepage, site);
  assert.equal(pkg.qna, site + '/faq');
  assert.equal(pkg.bugs.url, repo + '/issues');
  assert.equal(pkg.repository.url, repo + '.git');
  assert.deepEqual(links.sort(), [
    site + '/guide', pkg.qna, site + '/guide?lang=en', pkg.qna + '?lang=en',
    repo + '/releases', pkg.bugs.url + '/new/choose', repo + '/security',
  ].sort());
});

test('README images use the public release tag and leave other links intact', async () => {
  const source = await readFile(new URL('../README.md', import.meta.url), 'utf8');
  const base = 'https://raw.githubusercontent.com/uedworks/goose-parade/v1.2.3/apps/vscode/readme/';
  const built = packagedReadme(source, '1.2.3').toString();
  assert.deepEqual(Array.from(built.matchAll(/!\[.*?\]\((.+?)\)/g), m => m[1]),
    [base + 'cover.png', base + 'orders.gif']);
  assert.equal(built.replaceAll(base, 'readme/'), source);
  assert.throws(() => packagedReadme(source + '![extra](https://example.org/a.png)', '1.2.3'), /Unexpected README image/);
  assert.throws(() => packagedReadme(source.replace(/^!.*\n/, ''), '1.2.3'), /Review README media/);
});

const manifest = { name: 'goose-parade', publisher: 'uedworks', displayName: 'GOOSE PARADE', version: '1.2.3' };
const plan = {
  target: 'win32-x64', manifest,
  files: new Map([
    ['README.md', Buffer.from('GOOSE PARADE with DuckDB')],
    ['package.json', Buffer.from(JSON.stringify(manifest))],
    ['NATIVE_NOTICES.txt', Buffer.from('Upstream <author@example.org>')],
    ['runtime/node_modules/demo/index.js', Buffer.from('module.exports = 1')],
  ]),
  binaries: new Map([['runtime/demo.dll', { hash: sha256('upstream build') }]]),
};
const entries = [
  ['extension.vsixmanifest', '<Identity Id="goose-parade" Publisher="uedworks" TargetPlatform="win32-x64" Version="1.2.3"/>' +
    '<DisplayName>GOOSE PARADE</DisplayName><GalleryFlags>Public</GalleryFlags><License>extension/LICENSE.txt</License>'],
  ['[Content_Types].xml', '<Types/>'],
  ...Array.from(plan.files, ([name, data]) => ['extension/' + (name === 'README.md' ? 'readme.md' : name), data]),
  ['extension/runtime/demo.dll', 'upstream build'],
];

async function audit(t, files, options) {
  const dir = await mkdtemp(join(tmpdir(), 'vsix-check-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const archive = join(dir, 'candidate.vsix');
  const zip = new ZipFile();
  const finished = pipeline(zip.outputStream, createWriteStream(archive));
  for (const [name, data, entryOptions] of files) zip.addBuffer(Buffer.from(data), name, entryOptions);
  zip.end(options);
  await finished;
  return auditVsix(archive, plan, ['Example Person']);
}
const replace = (path, value) => entries.map((entry) => entry[0] === path ? [path, value] : entry);

test('exact inventory accepts pinned upstream credits and native bytes', async (t) => {
  assert.equal(await audit(t, entries), entries.length);
});

test('reject Marketplace preview and pre-release flags independently of the README beta notice', async (t) => {
  const [name, xml] = entries[0];
  for (const marked of [
    xml.replace('Public</GalleryFlags>', 'Public Preview</GalleryFlags>'),
    xml + '<Property Id="Microsoft.VisualStudio.Code.PreRelease" Value="true"/>',
  ]) await assert.rejects(audit(t, replace(name, marked)), /preview or pre-release flags/);
});

test('reject private data and former names in actual entries without echoing the value', async (t) => {
  for (const [path, value, reason] of [
    ['extension/readme.md', 'Example Person', /Private identifier/],
    ['extension/package.json', 'private%40example.org', /Email address/],
    ['extension.vsixmanifest', 'file:' + '///Users/fictional/project', /Local path/],
    ['extension/runtime/node_modules/demo/index.js', 'C:' + '\\\\Users\\\\fictional', /Local path/],
    ['extension/NATIVE_NOTICES.txt', 'other@example.org', /Email address/],
    ['extension/readme.md', '090-0000-0000', /phone number/],
    ['extension/readme.md', 'ghp_' + 'a'.repeat(32), /credential/],
    ['[Content_Types].xml', 'Duck%20Parade', /Previous product/],
    ['extension/readme.md', 'ＤＵＣＫ－ＰＡＲＡＤＥ-local', /Previous product/],
    ['extension/runtime/node_modules/demo/index.js', 'duckParade.openSql', /Previous product/],
  ]) {
    await assert.rejects(audit(t, replace(path, value)), (err) => {
      assert.match(err.message, reason);
      assert.ok(!err.message.includes(value));
      return true;
    });
  }
});

test('reject unexpected files, duplicate entries, links and ZIP comments', async (t) => {
  for (const name of ['.env', 'test/a.csv', 'media/trace.log', 'runtime/node_modules/demo/private.js',
    'runtime/node_modules/demo/index.d.ts', 'readme.md']) {
    await assert.rejects(audit(t, [...entries, ['extension/' + name, '']]), /^Error: Unexpected or duplicate VSIX entry$/);
  }
  await assert.rejects(audit(t, [...entries.slice(0, -1), [...entries.at(-1), { mode: 0o120777 }]]), /non-regular/);
  await assert.rejects(audit(t, entries, { comment: 'not public' }), /ZIP comment/);
});

test('reject missing files, wrong target and changed text or binaries', async (t) => {
  await assert.rejects(audit(t, entries.slice(1)), /Missing VSIX entry/);
  await assert.rejects(audit(t, replace('extension.vsixmanifest', entries[0][1].replace('win32-x64', 'darwin-arm64'))), /TargetPlatform/);
  await assert.rejects(audit(t, replace('extension/readme.md', 'changed')), /content differs/);
  await assert.rejects(audit(t, replace('extension/runtime/demo.dll', 'changed')), /native binary/);
});
