const { chmod, stat } = require('node:fs/promises');
const { createScratch, removeScratch } = require('./scratch.cjs');
const { join } = require('node:path');
const { newFilePath, commitFile } = require('./save-file.cjs');
const { QueryError } = require('./sql-policy.cjs');
const { validCell } = require('./media/cell-editor.js');

const maxBytes = 256n * 1024n * 1024n;

function check(condition, code = 'edit-value') {
  if (!condition) throw new QueryError(code);
}

function validateChanges(changes, width, typeAt) {
  check(Array.isArray(changes) && changes.length > 0 && changes.length <= 200);
  const seen = new Set();
  for (const change of changes) {
    const { row, column, value } = change ?? {};
    check(typeof row === 'string' && /^(0|[1-9]\d{0,18})$/.test(row));
    check(Number.isInteger(column) && column >= 0 && column < width && !seen.has(row + ':' + column));
    seen.add(row + ':' + column);
    check(validCell(typeAt(column), value));
  }
}

async function saveEditedCopy(destination, extension, signal, write, beforeCopy) {
  const path = newFilePath(destination, extension);
  signal.throwIfAborted();
  const directory = await createScratch('edit');
  try {
    signal.throwIfAborted();
    const output = join(directory, 'copy.' + extension);
    const result = await write(output);
    check(BigInt((await stat(output)).size) <= maxBytes, 'edit-size');
    if (process.platform !== 'win32') await chmod(output, 0o600);
    signal.throwIfAborted();
    if (beforeCopy && !await beforeCopy(result)) return false;
    signal.throwIfAborted();
    // The user's destination is never visible to DuckDB. No overwrites, even via links.
    await commitFile(output, path, signal);
    return true;
  } finally {
    await removeScratch(directory);
  }
}

module.exports = { check, maxBytes, validateChanges, saveEditedCopy };
