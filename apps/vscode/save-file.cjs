const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const { dirname, extname, isAbsolute, join } = require('node:path');
const { createScratch, removeScratch, markSaved } = require('./scratch.cjs');
const { QueryError } = require('./sql-policy.cjs');

function newFilePath(uri, extension) {
  const path = uri.fsPath;
  if (uri.scheme !== 'file' || uri.authority || !isAbsolute(path) || extname(path).toLowerCase() !== '.' + extension
    || (process.platform === 'win32' && (!/^[a-z]:\\/i.test(path) || path.slice(2).includes(':')))) {
    throw new Error('local-' + extension);
  }
  return path;
}

// Linking the complete, closed file publishes it without replacing an existing
// name. Neither rename nor a copy straight to the destination has both properties.
async function commitFile(staged, path, signal) {
  signal?.throwIfAborted();
  try {
    await fs.link(staged, path);
  } catch (error) {
    if (error.code !== 'EXDEV') throw error;
    // For a different volume, first copy into private storage on that volume.
    const directory = await createScratch('save', dirname(path));
    try {
      const local = join(directory, 'output.partial');
      signal?.throwIfAborted();
      await fs.copyFile(staged, local, constants.COPYFILE_EXCL);
      signal?.throwIfAborted();
      await fs.link(local, path);
    } finally {
      await removeScratch(directory);
    }
  }
  markSaved();
}

async function saveNewFile(uri, extension, text) {
  const path = newFilePath(uri, extension);
  const directory = await createScratch('save');
  try {
    const staged = join(directory, 'output.partial');
    await fs.writeFile(staged, text, { flag: 'wx', mode: 0o600, flush: true });
    await commitFile(staged, path);
  } finally {
    await removeScratch(directory);
  }
}

function fileError(error, fallback) {
  if (error instanceof QueryError) return error.code;
  if (error.code === 'EEXIST') return 'exists';
  if (error.code === 'ENOSPC' || error.code === 'EDQUOT') return 'storage-full';
  if (error.syscall === 'link') return 'save-location';
  return fallback;
}

module.exports = { saveNewFile, newFilePath, commitFile, fileError };
