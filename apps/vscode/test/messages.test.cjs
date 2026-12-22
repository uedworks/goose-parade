const assert = require('node:assert/strict');
const { test } = require('node:test');
const { messagesFor, resolveLanguage } = require('../media/messages.js');
const { contributes } = require('../package.json');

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

test('auto follows the VS Code display language and explicit selections win', () => {
  const setting = contributes.configuration.properties['goose-parade.language'];
  assert.equal(setting.default, 'auto');
  assert.deepEqual(setting.enum, ['auto', 'ja', 'en']);
  for (const [locale, expected] of [
    ['ja', 'ja'], ['ja-JP', 'ja'], ['JA-jp', 'ja'], ['en-US', 'en'],
    ['fr', 'en'], ['zh-cn', 'en'], ['jaSomething', 'en'], [undefined, 'en'],
  ]) {
    for (const value of [undefined, 'auto', 'other', null]) {
      assert.equal(resolveLanguage(value, locale), expected);
    }
    for (const value of ['ja', 'en']) {
      assert.equal(resolveLanguage(value, locale), value);
    }
  }
});

test('automatic SQL titles match the fixed commands and the language setting is localized', () => {
  const commands = new Map(contributes.commands.map(({ command, title }) => [command, title]));
  const setting = contributes.configuration.properties['goose-parade.language'];
  for (const [strings, fixed] of [
    [require('../package.nls.json'), 'goose-parade.openSqlEnglish'],
    [require('../package.nls.ja.json'), 'goose-parade.openSql'],
  ]) {
    const localized = (key) => strings[key.slice(1, -1)];
    assert.ok(localized(setting.enumItemLabels[0]));
    assert.ok(localized(setting.description));
    assert.equal(localized(commands.get('goose-parade.openSqlAuto')), commands.get(fixed));
  }
});

test('translated messages preserve user input and localized counts', () => {
  assert.equal(messagesFor('ja').run, '実行');
  const en = messagesFor('en');
  assert.equal(en.run, 'Run');
  assert.equal(en.rows(1), '1 row');
  assert.equal(en.columns(2), '2 columns');
  assert.equal(en.tableCount(1), '1 table');
  assert.equal(en.insertSource('列名.parquet'), 'Insert 列名.parquet into SQL');
  assert.equal(messagesFor().insertSource('列名.parquet'), '列名.parquet を SQL に挿入');
});
