const { protectCell } = require('./spreadsheet.cjs');

function toTsv(rows, protectFormulas = true) {
  if (!Array.isArray(rows) || !rows.length || !Array.isArray(rows[0]) || !rows[0].length) return;
  const width = rows[0].length;
  if (!rows.every((row) => Array.isArray(row) && row.length === width && row.every((cell) => typeof cell === 'string'))) return;

  return rows.map((row) => row.map((value) => {
    const cell = protectFormulas === false ? value : protectCell(value);
    return /[\t\r\n"]/.test(cell) ? `"${cell.replaceAll('"', '""')}"` : cell;
  }).join('\t') || '""').join('\r\n');
}

module.exports = { toTsv };
