import { createHash } from 'node:crypto';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import reviewed from './native-notices.json' with { type: 'json' };

export const root = fileURLToPath(new URL('./', import.meta.url));
export const output = fileURLToPath(new URL('../../.local/phase-3/vsix/', import.meta.url));
export const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const platforms = { 'darwin-arm64': 'libduckdb.dylib', 'win32-x64': 'duckdb.dll' };
export const sources = [
  'package.nls.json', 'package.nls.ja.json',
  'extension.cjs', 'agent-settings.cjs', 'codex.cjs', 'request-files.cjs', 'reader.cjs', 'encoding.cjs',
  'convert.cjs', 'parquet-edit.cjs', 'csv-edit.cjs', 'edit-copy.cjs', 'sources.cjs', 'sql-policy.cjs',
  'clipboard.cjs', 'csv.cjs', 'spreadsheet.cjs', 'save-file.cjs', 'scratch.cjs', 'inspection.cjs', 'report.cjs',
  'README.md', 'LICENSE.txt', 'NATIVE_NOTICES.txt', 'runtime/duckdb.cjs', 'media/icon.png', 'media/goose-parade.svg',
  'media/messages.js', 'media/filter-values.js', 'media/column-completion.js', 'media/sql-context.js', 'media/sql-hints.js',
  'media/preview.css', 'media/preview.js', 'media/cell-editor.js', 'media/sql-editor.js',
  'media/sql-request.js', 'media/source-menu.js', 'media/inspection-view.js', 'media/virtual-rows.js',
  'media/cell-details.js', 'media/table-selection.js', 'media/column-widths.js',
];

// Pin the reviewed runtime JS tree, including its exact relative names. New .js files
// in node_modules must not silently expand the set allowed in a release.
const scripts = {
  '@duckdb/node-api': 'a65f9e6bb4cd7127a482f10f631c7da527eb1603d6374ce5483d8f8c575bb7df',
  '@duckdb/node-bindings': '9e8961525a263a0a9a45316c7b9dfd3eb98015167f37eb159594e2838b429256',
  'detect-libc': 'f9026dcfa69aec79c762cc65ca4b5a1bba433f8df2ad0ad843c2976fc8b86c6b',
};
const iconHash = '5b29a0f91f99751fee96dffc95f23edec6f31d528bf933d8f64af22933408922';
const wordmarkHash = '3563921a295413f181e540481a6ccdaddd5f51f152aadae4c3f418d0451a5e8e';
// Documentation only. Publish the reviewed artwork alongside the tagged source.
export const readmeImages = {
  'readme/cover.png': '3780e4841a7be2685067cebddb93d2a8e23bd33a1971de3920c7a92ad20b076b',
  'readme/filter-sort.gif': '9dd8842202fa4e90a1b82c3cd5b2f759d93b59dfe31a8a86959965971235f281',
  'readme/orders.gif': 'a7956ba30a6b395b72dafffd9c4afe713849721b8515157c71b6c8c23faa08d1',
};

export function packagedReadme(source, version) {
  // Local Markdown previews use relative paths. VS Code Details requires HTTPS.
  const base = 'https://raw.githubusercontent.com/uedworks/goose-parade/v' + version + '/apps/vscode/';
  const remaining = new Set(Object.keys(readmeImages));
  const text = source.toString('utf8').replace(/(!\[[^\]\n]*\]\()([^)]+)\)/g, (_, prefix, path) => {
    check(remaining.delete(path), 'Unexpected README image');
    return prefix + base + path + ')';
  });
  check(!remaining.size && !/<(?:img|picture|video|audio)\b|!\[[^\]\n]*\](?!\()/.test(text),
    'Review README media');
  return Buffer.from(text);
}

// Only report fixed labels. Paths, matched values and the original exceptions may be sensitive.
export class AuditError extends Error {}
export function check(ok, label) {
  if (!ok) throw new AuditError(label);
}
export function reportError(error) {
  console.error('VSIX: ' + (error instanceof AuditError ? error.message : 'Could not read or build package. Check dependencies and archive.'));
  process.exitCode = 1;
}

async function file(path) {
  check((await lstat(path)).isFile(), 'Expected a regular file');
  return readFile(path);
}
const json = (value) => Buffer.from(JSON.stringify(value, null, 2) + '\n');

export async function contents(target) {
  check(Object.hasOwn(platforms, target), 'Expected darwin-arm64 or win32-x64');
  const manifest = JSON.parse(await file(join(root, 'package.json')));
  check(manifest.name === 'goose-parade' && manifest.publisher === 'uedworks' &&
    manifest.displayName === 'GOOSE PARADE — Parquet Viewer & Editor' &&
    /^\d+\.\d+\.\d+$/.test(manifest.version), 'Unexpected extension identity or version');
  for (const key of ['private', 'packageManager', 'scripts', 'dependencies', 'devDependencies']) delete manifest[key];
  const publicKeys = new Set(['name', 'displayName', 'description', 'version', 'publisher', 'license', 'engines',
    'categories', 'keywords', 'galleryBanner', 'homepage', 'repository', 'bugs', 'qna',
    'extensionKind', 'capabilities', 'icon', 'main', 'files', 'contributes']);
  check(Object.keys(manifest).every((key) => publicKeys.has(key)), 'Review new extension manifest fields');
  const site = 'https://uedworks.com/goose-parade';
  const repo = 'https://github.com/uedworks/goose-parade';
  check(manifest.homepage === site && manifest.qna === site + '/faq' &&
    manifest.repository?.url === repo + '.git' && manifest.bugs?.url === repo + '/issues',
    'Review public Marketplace links');
  const files = new Map([['package.json', json(manifest)]]);
  for (const name of sources) files.set(name, await file(join(root, name)));
  for (const [name, hash] of Object.entries(readmeImages)) {
    check(sha256(await file(join(root, name))) === hash, 'Review README artwork');
  }
  files.set('README.md', packagedReadme(files.get('README.md'), manifest.version));
  check(sha256(files.get('media/icon.png')) === iconHash, 'Review icon and PNG metadata');
  check(sha256(files.get('media/goose-parade.svg')) === wordmarkHash, 'Review inline wordmark SVG');
  check(sha256(files.get('NATIVE_NOTICES.txt')) === reviewed.noticeSha256, 'Review NATIVE_NOTICES.txt and native-notices.json');

  const api = createRequire(import.meta.url).resolve('@duckdb/node-api/package.json');
  const bindings = createRequire(api).resolve('@duckdb/node-bindings/package.json');
  const resolve = createRequire(bindings).resolve;
  const native = '@duckdb/node-bindings-' + target;
  const binaries = new Map();
  const notices = [];
  for (const [name, path] of [
    ['@duckdb/node-api', api], ['@duckdb/node-bindings', bindings],
    [native, resolve(native + '/package.json')], ['detect-libc', resolve('detect-libc/package.json')],
  ]) {
    const dir = dirname(path);
    const pkg = JSON.parse(await file(path));
    const { version, main, license } = pkg;
    check(pkg.name === name && version === (name === 'detect-libc' ? '2.1.2' : reviewed.version),
      'Review runtime dependency version');
    const base = 'runtime/node_modules/' + name + '/';
    // Keep Node resolution and attribution, omit development scripts and contact fields.
    files.set(base + 'package.json', json({ name, version, main, license }));
    files.set(base + 'LICENSE', await file(join(dir, 'LICENSE')));
    notices.push(name + ' ' + version + ' (' + license + ')\n' + base + 'LICENSE');
    if (name === native) {
      for (const library of ['duckdb.node', platforms[target]]) {
        const source = join(dir, library);
        const hash = reviewed.binarySha256[target][library];
        check(/^[a-f0-9]{64}$/.test(hash), 'Missing reviewed native binary hash');
        check((await lstat(source)).isFile(), 'Expected a regular native binary');
        binaries.set(base + library, { source, hash });
      }
      continue;
    }
    const paths = name === '@duckdb/node-bindings' ? ['duckdb.js']
      : (await readdir(join(dir, 'lib'), { recursive: true }))
        .filter((p) => p.endsWith('.js')).map((p) => 'lib/' + p.replaceAll('\\', '/')).sort();
    let inventory = '';
    for (const relative of paths) {
      const data = await file(join(dir, relative));
      inventory += relative + ' ' + sha256(data) + '\n';
      files.set(base + relative, data);
    }
    check(sha256(inventory) === scripts[name], 'Review runtime scripts for ' + name);
  }
  notices.push('Native components of duckdb.node and ' + platforms[target] + ' (' + target + ')\nNATIVE_NOTICES.txt');
  files.set('THIRD_PARTY_NOTICES.txt', Buffer.from(notices.join('\n\n') + '\n'));
  return { target, manifest, files, binaries, name: manifest.name + '-' + manifest.version + '-' + target + '.vsix' };
}
