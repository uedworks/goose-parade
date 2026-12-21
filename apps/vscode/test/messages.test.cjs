const assert = require('node:assert/strict');
const { test } = require('node:test');
const { messagesFor } = require('../media/messages.js');

test('save and conversion notices distinguish source rows from capped SQL results in English', () => {
  const ui = messagesFor('en');
  assert.match(ui.saveScope(ui.integer('1048576')), /all 1,048,576 rows.*source order/);
  assert.match(ui.parquetWarning, /Type annotations.*timestamp units.*unedited columns.*metadata is omitted/);
  assert.match(ui.convertCsv, /does not retain types or metadata/);
  assert.match(ui.firstRows(100), /first 100 rows only.*CSV/);
  assert.match(ui.saveFirst(100), /only the first 100 rows/);
});

test('only edited CSV copies warn that unedited cells are included', () => {
  for (const [language, unedited] of [['ja', /未編集/], ['en', /unedited/]]) {
    const ui = messagesFor(language);
    assert.match(ui.formulaChanges('1', true), unedited);
    assert.doesNotMatch(ui.formulaChanges('1', false), unedited);
    assert.match(ui.formulaChanges('1,000', false), /1,000/);
  }
});

test('Japanese is the default and only an explicit English setting switches languages', () => {
  const setting = require('../package.json').contributes.configuration.properties['goose-parade.language'];
  assert.equal(setting.default, 'ja');
  assert.deepEqual(setting.enum, ['ja', 'en']);
  for (const value of [undefined, 'ja', null, 'other', '<bad>']) {
    assert.equal(messagesFor(value).language, 'ja');
    assert.equal(messagesFor(value).run, '実行');
  }
  const en = messagesFor('en');
  assert.equal(en.run, 'Run');
  assert.equal(en.rows(1), '1 row');
  assert.equal(en.columns(2), '2 columns');
  assert.equal(en.tableCount(1), '1 table');
  assert.equal(en.insertSource('列名.parquet'), 'Insert 列名.parquet into SQL');
  assert.equal(messagesFor().insertSource('列名.parquet'), '列名.parquet を SQL に挿入');
});
