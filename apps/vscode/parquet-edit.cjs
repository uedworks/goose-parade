const { withParquetOutput, describeColumns, maxCellLength } = require('./reader.cjs');
const { editableType } = require('./media/cell-editor.js');
const { check, maxBytes, validateChanges, saveEditedCopy } = require('./edit-copy.cjs');

function supportsEditing(columns) {
  return columns.length <= 512 && columns.every(({ type, nullable }) => nullable === 'YES' && editableType(type));
}

async function writeCopy(query, source, output, changes, file) {
  const columns = await describeColumns(query, source, file);
  check(supportsEditing(columns.map(([, type, nullable]) => ({ type, nullable }))), 'edit-schema');
  check(columns.every((column) => column.canCopy), 'edit-schema');
  const [[total, bytes]] = await query(`SELECT
    (SELECT num_rows::VARCHAR FROM parquet_file_metadata($1)),
    sum(total_uncompressed_size)::VARCHAR FROM parquet_metadata($1)`, [source]);
  check(bytes && BigInt(bytes) <= maxBytes, 'edit-size');
  const params = [source];
  const patches = new Map();
  validateChanges(changes, columns.length, (i) => columns[i][1]);
  for (const { row, column, value } of changes) {
    check(BigInt(row) < BigInt(total));
    if (!patches.has(column)) patches.set(column, []);
    patches.get(column).push(`WHEN $${params.push(BigInt(row))} THEN cast_to_type($${params.push(value)}, c${column})`);
  }

  // Only quoted original names and internal aliases enter the projection.
  const aliases = columns.map((_, i) => 'c' + i);
  const input = `read_parquet($1, hive_partitioning := false, file_row_number := true) AS src(${aliases.join(', ')}, seq)`;
  // Check only the targeted original strings, including edits on other pages.
  // DuckDB counts code points. Bound the read, then check UTF-16 units in JS.
  const targets = [source];
  const strings = [];
  for (const column of patches.keys()) {
    if (columns[column][1] !== 'VARCHAR') continue;
    const ids = changes.filter(change => change.column === column)
      .map(({ row }) => '$' + targets.push(BigInt(row)));
    strings.push(`CASE WHEN seq IN (${ids.join(',')}) THEN left(c${column}, ${maxCellLength + 1}) END`);
  }
  if (strings.length) {
    const ids = targets.slice(1).map((_, i) => '$' + (i + 2));
    const originals = await query(`SELECT ${strings.join(',')} FROM ${input} WHERE seq IN (${ids.join(',')})`, targets);
    check(originals.length === new Set(targets.slice(1)).size);
    check(originals.every(row => row.every(value => value === null || value.length <= maxCellLength)));
  }
  const select = columns.map(([name], i) => {
    const cases = patches.get(i);
    const expr = cases ? `CASE seq ${cases.join(' ')} ELSE c${i} END` : 'c' + i;
    return expr + ' AS "' + name.replaceAll('"', '""') + '"';
  });
  await query(`COPY (SELECT ${select.join(', ')}
    FROM ${input})
    TO ${output} (FORMAT PARQUET)`, params);
  const [[written]] = await query(`SELECT num_rows::VARCHAR FROM parquet_file_metadata(${output})`);
  const schema = await query(`DESCRIBE SELECT * FROM read_parquet(${output}, hive_partitioning := false)`);
  check(written === total && schema.length === columns.length && schema.every(([name, type], i) =>
    name === columns[i][0] && type === columns[i][1]), 'edit-schema');
}

async function saveEditedParquet(file, revision, changes, destination, signal) {
  check(typeof revision === 'string' && file && !file.csv && typeof file.path === 'string' && /\.parquet$/i.test(file.path), 'edit-schema');
  return saveEditedCopy(destination, 'parquet', signal, (output) =>
    withParquetOutput(file, signal, output, async (query, source, version, literal) => {
      check(version.revision === revision, 'source-changed');
      await writeCopy(query, source, literal, changes, file);
    }));
}

module.exports = { saveEditedParquet, supportsEditing };
