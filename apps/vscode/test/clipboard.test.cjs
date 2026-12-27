const assert = require('node:assert/strict');
const { test } = require('node:test');
const { toTsv } = require('../clipboard.cjs');

test('copies a rectangular table as Excel-compatible TSV without changing numeric-looking text', () => {
  assert.equal(toTsv([
    ['code', 'identifier', 'label', 'empty'],
    ['00123', '12345678901234567', '1-2', ''],
    ['00456', '9007199254740993', 'NULL', ''],
  ]), 'code\tidentifier\tlabel\tempty\r\n00123\t12345678901234567\t1-2\t\r\n00456\t9007199254740993\tNULL\t');
});

test('quotes fields containing tabs, line breaks and double quotes', () => {
  assert.equal(toTsv([['a\tb', 'a\nb', 'a\rb', 'a\r\nb', 'a"b'], ['a\tb\n"c"', '', '', '', '日本語']]),
    '"a\tb"\t"a\nb"\t"a\rb"\t"a\r\nb"\t"a""b"\r\n"a\tb\n""c"""\t\t\t\t日本語');
  assert.equal(toTsv([['']]), '""');
});

test('ignores invalid or empty clipboard requests', () => {
  for (const rows of [null, 'clipboard', [], [[]], [['a'], ['b', 'c']], [['a'], [null]]]) {
    assert.equal(toTsv(rows), undefined);
  }
});

test('TSV protects headers and disguised formulas by default, with an explicit raw option', () => {
  const rows = [['=title', '@label'], [' \u200b+1+2', '-1+2'], ['＝1', '＠x'], ['＋1', '－1']];
  assert.equal(toTsv(rows), "'=title\t'@label\r\n' \u200b+1+2\t'-1+2\r\n'＝1\t'＠x\r\n'＋1\t'－1");
  assert.equal(toTsv(rows, false), rows.map((row) => row.join('\t')).join('\r\n'));
  assert.equal(toTsv([['=1']], 'false'), "'=1");
  assert.equal(toTsv([['\tcmd', '\rA', '\nB', '=a"b']]), '"\'\tcmd"\t"\'\rA"\t"\'\nB"\t"\'=a""b"');
});

test('signed numbers are preserved without parsing or rounding', () => {
  const numbers = ['-42', '+0', '-9007199254740993', '-0.0000001', '+.5', '-1.2E+23', '+5e-2'];
  assert.equal(toTsv([numbers]), numbers.join('\t'));
  assert.equal(toTsv([['-1e3+1', '+1/2', '-2\n']]), "'-1e3+1\t'+1/2\t\"'-2\n\"");
});

test('detail copy keeps a multiline formula in one TSV field with either protection setting', () => {
  const value = [['=1+1\n"回答"\t続き']];
  assert.equal(toTsv(value), `"'=1+1\n""回答""\t続き"`);
  assert.equal(toTsv(value, false), '"=1+1\n""回答""\t続き"');
});
