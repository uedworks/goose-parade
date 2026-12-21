const { open } = require('node:fs/promises');
const { csvBytes } = require('./encoding.cjs');
const { check, maxBytes, saveEditedCopy } = require('./edit-copy.cjs');
const { verifySourceRevision } = require('./reader.cjs');
const { saveNewFile } = require('./save-file.cjs');
const { protectCell } = require('./spreadsheet.cjs');

// Count actual value changes while encoding, before CSV quoting. No second scan
// or collection of sensitive values is needed for the confirmation dialog.
function csvEncoder(protectFormulas, delimiter = ',') {
  const protect = protectFormulas !== false;
  let changed = 0;
  function field(original, quoted = false) {
    if (original === null) return '';
    const value = protect ? protectCell(original) : original;
    if (value !== original) changed++;
    if (quoted || value === '' || value.includes(delimiter) || value.startsWith('\uFEFF')
      || /[\r\n"]/.test(value) || (protect && /[,;\t]/.test(value))) {
      return '"' + value.replaceAll('"', '""') + '"';
    }
    return value;
  }
  return { field, get changed() { return changed; } };
}

function encodeResult({ columns, rows }, encoder) {
  return '\uFEFF' + [columns, ...rows].map((row) =>
    row.map((value) => encoder.field(value, value?.includes('\t'))).join(',') + '\r\n').join('');
}

function toCsv(result, protectFormulas = true) {
  return encodeResult(result, csvEncoder(protectFormulas));
}

async function saveCsv(uri, result, protectFormulas, confirm, encoding = 'utf8') {
  const encoder = csvEncoder(protectFormulas);
  const text = encodeResult(result, encoder);
  const bytes = csvBytes(encoding === 'utf8' ? text : text.slice(1), encoding);
  if (encoder.changed && await confirm?.(encoder.changed) !== true) return false;
  await saveNewFile(uri, 'csv', bytes);
  return true;
}

// Write in bounded chunks and keep the private copy until the user approves.
function saveCsvCopy(file, revision, destination, signal, options, produce) {
  const { encoding, delimiter, protectFormulas, confirm } = options;
  const encoder = csvEncoder(protectFormulas, delimiter);
  return saveEditedCopy(destination, 'csv', signal, async (output) => {
    const target = await open(output, 'wx', 0o600);
    let pending = '';
    let size = 0n;
    let decodedSize = 0n;
    const writer = {
      field: encoder.field,
      append(text) { pending += text; },
      get full() { return pending.length >= 64 * 1024; },
      async flush() {
        signal.throwIfAborted();
        const bytes = csvBytes(pending, encoding);
        size += BigInt(bytes.length);
        check(size <= maxBytes, 'edit-size');
        // A CP932 copy must also fit when reopened as UTF-8.
        if (encoding === 'cp932') {
          decodedSize += BigInt(Buffer.byteLength(pending));
          check(decodedSize <= maxBytes, 'cp932-size');
        }
        await target.writeFile(bytes);
        pending = '';
      },
    };
    try {
      await produce(writer);
      if (pending) await writer.flush();
    } finally {
      await target.close();
    }
  }, async () => {
    if (encoder.changed && await confirm?.(encoder.changed) !== true) return false;
    signal.throwIfAborted();
    await verifySourceRevision(file, revision);
    return true;
  });
}

module.exports = { saveCsvCopy, saveCsv, toCsv };
