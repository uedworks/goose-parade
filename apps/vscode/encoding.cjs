const { QueryError } = require('./sql-policy.cjs');

const validEncoding = (name) => name === 'utf8' || name === 'cp932';

// ICU supplies the double-byte repertoire, including NEC/IBM extensions.
// CP932 has five extra single bytes and preserves all ASCII control codes.
// Build both maps once, only for CP932. Use the first code for duplicate mappings.
let tables;
function cp932Tables() {
  if (tables) return tables;
  const decoder = new TextDecoder('shift_jis');
  const decode = new Uint16Array(65536);
  const encode = new Uint16Array(65536);
  for (let i = 0; i <= 0x80; i++) decode[i] = i;
  decode[0xa0] = 0xf8f0;
  for (let i = 0xa1; i <= 0xdf; i++) decode[i] = 0xff61 + i - 0xa1;
  decode.set([0xf8f1, 0xf8f2, 0xf8f3], 0xfd);
  const pair = new Uint8Array(2);
  for (let lead = 0x81; lead <= 0xfc; lead++) {
    if (lead > 0x9f && lead < 0xe0) continue;
    pair[0] = lead;
    for (let trail = 0x40; trail <= 0xfc; trail++) {
      if (trail === 0x7f) continue;
      pair[1] = trail;
      const ch = decoder.decode(pair);
      if (ch.length === 1 && ch !== '\uFFFD') decode[(lead << 8) | trail] = ch.charCodeAt(0);
    }
  }
  for (let i = 1; i < decode.length; i++) {
    if (decode[i]) encode[decode[i]] ||= i;
  }
  tables = { decode, encode };
  return tables;
}

function csvBytes(text, encoding) {
  if (encoding === 'utf8') return Buffer.from(text);
  if (encoding !== 'cp932') throw new QueryError('csv-options');
  const { encode } = cp932Tables();
  const bytes = Buffer.allocUnsafe(text.length * 2);
  let offset = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    const encoded = encode[code];
    if (!encoded && code !== 0) throw new QueryError('cp932-output');
    if (encoded > 255) bytes[offset++] = encoded >> 8;
    bytes[offset++] = encoded & 255;
  }
  return bytes.subarray(0, offset);
}

// Decode before CSV parsing: even a delimiter like "|" can be a trail byte.
// Carry a pending lead byte across reads and reject incomplete/unknown pairs.
async function decodeCsv(input, output, signal, limit) {
  const { decode } = cp932Tables();
  const buf = Buffer.allocUnsafe(64 * 1024);
  const chars = Buffer.allocUnsafe(buf.length * 2);
  let size = 0;
  let offset = 0;
  let lead = 0;
  while (true) {
    signal.throwIfAborted();
    const { bytesRead } = await input.read(buf, 0, buf.length, offset);
    if (!bytesRead) break;
    offset += bytesRead;
    let length = 0;
    for (let i = 0; i < bytesRead; i++) {
      const b = buf[i];
      const code = decode[lead | b];
      if (!code && lead) throw new QueryError('cp932-input');
      if (!code && b) {
        lead = b << 8;
        continue;
      }
      lead = 0;
      chars.writeUInt16LE(code, length);
      length += 2;
    }
    const text = chars.toString('utf16le', 0, length);
    size += Buffer.byteLength(text);
    if (size > limit || offset > limit) throw new QueryError('cp932-size');
    if (text) await output.writeFile(text);
  }
  if (lead) throw new QueryError('cp932-input');
}

module.exports = { validEncoding, csvBytes, decodeCsv };
