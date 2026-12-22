import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { openPromise } from 'yauzl';
import { AuditError, check, contents, output, reportError, root } from './vsix-contents.mjs';

function config(key) {
  try {
    return execFileSync('git', ['config', '--get', key], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
}

// Do not commit personal identifiers to the checker itself. Only use local Git settings.
function privateTerms() {
  const owner = config('remote.origin.url').match(/github\.com[:/]([^/]+)\//i)?.[1];
  const local = [userInfo().username, config('user.name'), owner].filter((term) =>
    (term?.length >= 4 || /[一-龥ぁ-んァ-ン]/.test(term)) &&
    !/^(?:uedworks|runner|root|user|admin|build|developer|test|vscode|node|github-actions\[bot\])$/i.test(term));
  return [...local, ...(process.env.GOOSE_PARADE_PRIVATE_TERMS ?? '').split(/\r?\n/)].map((s) => s.trim()).filter(Boolean);
}

function normalize(value) {
  return value.normalize('NFKC').toLowerCase()
    .replace(/%([0-9a-f]{2})|\\u([0-9a-f]{4})|\\x([0-9a-f]{2})/g,
      (_, url, unicode, hex) => String.fromCharCode(parseInt(url || unicode || hex, 16)))
    .replaceAll('\\', '/').toLowerCase();
}

function checkText(value, terms, label, reviewedNotice = false) {
  const text = normalize(value);
  const reject = (reason) => { throw new AuditError(reason + ' in ' + label); };
  if (/duck[\s._‐‑–—-]*(?:parade|scan)|ダック[\s・-]*パレード/.test(text)) reject('Previous product name');
  if (/(?:-----begin [\w ]*private key-----|gh[pousr]_[a-z0-9]{20,}|github_pat_[\w]{20,}|(?:akia|asia)[a-z0-9]{16}|sk-(?:proj-)?[\w-]{20,})/.test(text)) reject('Possible credential');
  if (reviewedNotice) return; // Pinned upstream credits include email addresses and profile URLs.
  if (/(?:file:\/+|\b[a-z]:\/+|\/(?:users|home|volumes|tmp|private|var\/folders|mnt|root)\/|~\/)/.test(text)) reject('Local path');
  if (/[\w.+-]@[\w.-]+\.[a-z]{2,}\b/.test(text)) reject('Email address');
  if (/\b0\d{1,4}[- ]\d{1,4}[- ]\d{4}\b|〒\s*\d{3}-?\d{4}/.test(text)) reject('Possible phone number or postal code');
  if (terms.some((term) => text.includes(normalize(term)))) reject('Private identifier');
}

async function verifyArchive(archive, plan, terms) {
  const expected = new Map();
  for (const [name, data] of plan.files) {
    expected.set('extension/' + (name === 'README.md' ? 'readme.md' : name), { data });
  }
  for (const [name, binary] of plan.binaries) expected.set('extension/' + name, binary);
  expected.set('extension.vsixmanifest', {});
  expected.set('[Content_Types].xml', {});

  const zip = await openPromise(archive, { strictFileNames: true });
  if (zip.comment) {
    zip.close();
    throw new AuditError('Unexpected ZIP comment');
  }
  let manifestXml;
  for await (const entry of zip.eachEntry()) {
    const name = entry.fileName;
    // Reject duplicate, unknown and unsafe names before using them in diagnostics.
    const item = expected.get(name);
    check(item, 'Unexpected or duplicate VSIX entry');
    expected.delete(name);
    const local = await zip.readLocalFileHeaderPromise(entry);
    const mode = (entry.externalFileAttributes >>> 16) & 0o170000;
    check((!mode || mode === 0o100000) && !entry.isEncrypted() && !entry.fileCommentLength &&
      !entry.extraFieldLength && !local.extraFieldLength && local.fileName.equals(entry.fileNameRaw),
      'Unexpected ZIP metadata or non-regular entry');
    checkText(name, terms, 'entry name');
    const hash = createHash('sha256');
    const chunks = [];
    let crc = 0;
    check(entry.uncompressedSize <= (item.hash ? 128 * 1024 * 1024 : 2 * 1024 * 1024), 'Oversized entry: ' + name);
    for await (const bytes of await zip.openReadStreamPromise(entry)) {
      crc = crc32(bytes, crc);
      if (item.hash) hash.update(bytes);
      else chunks.push(bytes);
    }
    check(crc === entry.crc32, 'ZIP checksum mismatch: ' + name);
    if (item.hash) {
      check(hash.digest('hex') === item.hash, 'Review changed native binary: ' + name);
      continue;
    }
    const data = Buffer.concat(chunks);
    if (name !== 'extension/media/icon.png') {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(data);
      check(!text.includes('\0'), 'Binary data in text entry: ' + name);
      checkText(text, terms, name, name === 'extension/NATIVE_NOTICES.txt' && data.equals(item.data));
      if (name === 'extension.vsixmanifest') manifestXml = text;
      if (/(?:LICENSE|NOTICES)(?:\.txt)?$/.test(name)) check(text.trim(), 'Empty notice: ' + name);
    }
    if (item.data) check(data.equals(item.data), 'Packaged content differs: ' + name);
  }
  check(!expected.size, 'Missing VSIX entry: ' + expected.keys().next().value);
  const identity = manifestXml.match(/<Identity\b[^>]*>/)?.[0] ?? '';
  const { manifest, target } = plan;
  for (const [key, value] of Object.entries({
    Id: manifest.name, Publisher: manifest.publisher, Version: manifest.version, TargetPlatform: target,
  })) check(identity.includes(' ' + key + '="' + value + '"'), 'VSIX identity: ' + key);
  const displayName = manifest.displayName.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&apos;');
  check(manifestXml.includes('<DisplayName>' + displayName + '</DisplayName>'), 'VSIX display name');
  check(manifestXml.includes('<License>extension/LICENSE.txt</License>'), 'VSIX license path');
  check(manifestXml.includes('<GalleryFlags>Public</GalleryFlags>') &&
    !manifestXml.includes('Microsoft.VisualStudio.Code.PreRelease'), 'Expected a public VSIX without preview or pre-release flags');
  return zip.entryCount;
}

export async function auditVsix(archive, plan, terms = privateTerms()) {
  try {
    return await verifyArchive(archive, plan, terms);
  } catch (error) {
    if (error instanceof AuditError) throw error;
    // ZIP reader errors may include an untrusted path, comment or raw data.
    throw new AuditError('Could not read VSIX safely');
  }
}

if (import.meta.main) {
  try {
    const plan = await contents(process.argv[2]);
    const count = await auditVsix(process.argv[3] ?? join(output, plan.name), plan);
    console.log(plan.target + ' VSIX audit passed (' + count + ' files)');
  } catch (error) {
    reportError(error);
  }
}
