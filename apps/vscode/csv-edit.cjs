const { withCsvRows } = require('./reader.cjs');
const { delimiters } = require('./sources.cjs');
const { saveCsvCopy } = require('./csv.cjs');
const { check, maxBytes, validateChanges } = require('./edit-copy.cjs');

function canEditCsv(csv, columns, size) {
  return csv.allText && columns.length <= 512 && BigInt(size) <= maxBytes
    && columns.every(({ type }) => type === 'VARCHAR');
}

// Keep raw fields and record endings. Escaped quotes toggle twice, including across chunks.
// Bound the unfinished record independently of the total size of the file.
async function* records(input, delimiter, width, signal) {
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let offset = 0;
  let text = '';
  let index = 0;
  let start = 0;
  let quoted = false;
  let fields = [];
  while (true) {
    signal.throwIfAborted();
    const { bytesRead } = await input.read(buffer, 0, buffer.length, offset);
    const part = decoder.decode(buffer.subarray(0, bytesRead), { stream: bytesRead !== 0 });
    if (!offset && part.startsWith('\uFEFF')) {
      yield { bom: true };
      text = part.slice(1);
    } else text += part;
    offset += bytesRead;
    check(BigInt(offset) <= maxBytes, 'edit-size');
    let consumed = 0;
    for (; index < text.length; index++) {
      const ch = text[index];
      if (ch === '"') quoted = !quoted;
      if (quoted || (ch !== delimiter && ch !== '\r' && ch !== '\n')) continue;
      if (ch === '\r' && index + 1 === text.length && bytesRead) break;
      check(fields.length < width, 'csv-layout');
      fields.push(text.slice(start, index));
      if (ch !== delimiter) {
        const ending = ch === '\r' && text[index + 1] === '\n' ? '\r\n' : ch;
        yield { fields, ending };
        index += ending.length - 1;
        fields = [];
        consumed = index + 1;
      }
      start = index + 1;
    }
    text = text.slice(consumed);
    index -= consumed;
    start -= consumed;
    check(text.length <= 2 * 1024 * 1024, 'csv-layout');
    if (!bytesRead) break;
  }
  check(!quoted, 'csv-layout');
  if (text.length) yield { fields: [...fields, text.slice(start)], ending: '' };
}

function decode(raw) {
  if (raw === '') return null;
  if (!raw.includes('"')) return raw;
  const inner = raw.slice(1, -1);
  check(raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"') && !inner.replaceAll('""', '').includes('"'), 'csv-layout');
  return inner.replaceAll('""', '"');
}

async function rewrite(input, rows, writer, csv, changes, signal) {
  const width = rows.columnCount;
  check(width > 0 && width <= 512, 'edit-schema');
  validateChanges(changes, width, () => 'VARCHAR');
  const patches = new Map();
  for (const { row, column, value } of changes) {
    if (!patches.has(row)) patches.set(row, new Map());
    patches.get(row).set(column, value);
  }
  const delimiter = delimiters[csv.delimiter];
  const batches = rows.yieldRows();
  let batch = [];
  let pos = 0;
  let row = 0;
  let header = csv.header;
  let newline = '\n';
  for await (const record of records(input, delimiter, width, signal)) {
    if (record.bom) {
      writer.append('\uFEFF');
      continue;
    }
    const { fields, ending } = record;
    if (ending) newline = ending;
    // DuckDB skips blank lines in multi-column files; in a single column they are NULL.
    if (width > 1 && fields.length === 1 && fields[0] === '') {
      writer.append(ending);
    } else {
      check(fields.length === width, 'csv-layout');
      if (!header && pos === batch.length) {
        batch = (await batches.next()).value;
        check(batch?.length, 'csv-layout');
        pos = 0;
      }
      const expected = header ? undefined : batch[pos++];
      const patch = header ? undefined : patches.get(String(row));
      for (let i = 0; i < width; i++) {
        const raw = fields[i];
        const original = decode(raw);
        if (expected) check(expected[i] === original, 'csv-layout');
        const value = patch?.has(i) ? patch.get(i) : original;
        fields[i] = writer.field(value, raw.startsWith('"'));
      }
      const line = fields.join(delimiter);
      // A large replacement can exceed the CSV reader's default record limit.
      check(Buffer.byteLength(line) + ending.length <= 2_000_000, 'csv-layout');
      // A final single NULL needs a record terminator or it disappears at EOF.
      writer.append(line + (ending || (line === '' ? newline : '')));
      if (header) header = false;
      else {
        if (patch) patches.delete(String(row));
        row++;
      }
    }
    if (writer.full) await writer.flush();
  }
  check(pos === batch.length && (await batches.next()).done, 'csv-layout');
  check(patches.size === 0);
}

async function saveEditedCsv(file, revision, changes, destination, signal, protectFormulas = true, confirm) {
  check(file?.csv?.allText === true && /\.csv$/i.test(file.path), 'csv-edit-mode');
  const csv = file.csv;
  return saveCsvCopy(file, revision, destination, signal, { encoding: csv.encoding, delimiter: delimiters[csv.delimiter],
    protectFormulas, confirm }, (writer) => withCsvRows(file, revision, signal, async (input, size, rows) => {
    check(BigInt(size) <= maxBytes, 'edit-size');
    await rewrite(input, rows, writer, csv, changes, signal);
  }));
}

module.exports = { canEditCsv, saveEditedCsv };
