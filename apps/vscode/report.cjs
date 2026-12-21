const { isAbsolute, basename } = require('node:path');
const { messagesFor } = require('./media/messages.js');
const { saveNewFile } = require('./save-file.cjs');

// Encode Markdown punctuation from file names, schema and values as text.
function escapeText(value) {
  if (value === null) return '`NULL`';
  if (value === '') return '`""`';
  return String(value).replace(/[&<>|\\`*_{}[\]()!#~]/g, (c) => `&#${c.codePointAt(0)};`)
    .replace(/\r\n?|\n/g, '<br>');
}

function toMarkdown({ result, files, ui = messagesFor() }) {
  const lines = ['# GOOSE PARADE · ' + result.title, ''];
  files.forEach(({ label, name }, i) => {
    const target = files.length === 1 ? ui.target : i ? ui.after : ui.before;
    const path = isAbsolute(label) ? basename(label) : label;
    lines.push('- ' + ui.reportFile(target, escapeText(path), escapeText(name)));
  });
  if (result.keys) lines.push('- ' + ui.keyColumns + '　' + result.keys.map(escapeText).join(ui.separator));
  lines.push('', escapeText(result.summary), '', result.notes, '');
  const row = (cells) => '| ' + cells.map(escapeText).join(' | ') + ' |';
  for (const { heading, columns, rows } of result.sections) {
    lines.push('## ' + escapeText(heading), '', row(columns), row(columns.map(() => '---')));
    for (const values of rows) lines.push(row(values));
    lines.push('');
    if (rows.length === 0) lines.push(ui.noMatches, '');
  }
  return lines.join('\n');
}

function saveReport(uri, report) {
  return saveNewFile(uri, 'md', toMarkdown(report));
}

module.exports = { toMarkdown, saveReport };
