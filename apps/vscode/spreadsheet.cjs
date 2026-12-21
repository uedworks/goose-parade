// Apply before CSV/TSV quoting, including to column names. Keep signed numbers numeric.
const signedNumber = /^[+-](?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const formulaStart = /^[\s\p{Cc}\p{Cf}]*[=+@＝＋－＠\t\r\n-]/u;

function protectCell(value) {
  return formulaStart.test(value) && !signedNumber.test(value) ? "'" + value : value;
}

module.exports = { protectCell };
