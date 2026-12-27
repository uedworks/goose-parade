// Shared by the Webview and the reader. Retain input line numbers for cast errors.
function filterValues(op, text) {
  const limit = op === 'contains-all' ? 10 : op === 'in' || op === 'contains-any' ? 100 : 0;
  if (!limit) return;
  const items = [];
  if (typeof text !== 'string' || text.length > 16384) return { limit, items, error: 'total' };
  const seen = new Set();
  for (const [index, value] of text.split(/\r?\n/).entries()) {
    if (!value || seen.has(value)) continue;
    const line = index + 1;
    if (value.length > 512 || /[\0\r]/.test(value)) return { limit, items, line, error: 'line' };
    seen.add(value);
    items.push({ value, line });
  }
  return { limit, items, error: !items.length ? 'empty' : items.length > limit ? 'count' : undefined };
}

if (typeof module !== 'undefined') module.exports = { filterValues };
