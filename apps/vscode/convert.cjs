const { sourceScan, readSources, sourceRevision, withParquetOutput } = require('./reader.cjs');
const { check, maxBytes, saveEditedCopy } = require('./edit-copy.cjs');
const { validEncoding } = require('./encoding.cjs');
const { saveCsvCopy } = require('./csv.cjs');

function checkInput(file, revision, version) {
  check(sourceRevision(version.revision, file.csv) === revision, 'source-changed');
  check(BigInt(version.fileSize) <= maxBytes, 'edit-size');
}

// Only the host's fixed COPY statement has access to the private output.
// Validate the resulting schema and row count before publishing it.
function toParquet(file, revision, destination, signal) {
  return saveEditedCopy(destination, 'parquet', signal, (output) =>
    withParquetOutput(file, signal, output, async (query, source, version, literal) => {
      checkInput(file, revision, version);
      const select = 'SELECT * FROM ' + sourceScan(file);
      const columns = await query('DESCRIBE ' + select, [source]);
      const [[total]] = await query('SELECT count(*)::VARCHAR FROM ' + sourceScan(file), [source]);
      await query(`COPY (${select}) TO ${literal} (FORMAT PARQUET)`, [source]);
      const [[written]] = await query(`SELECT num_rows::VARCHAR FROM parquet_file_metadata(${literal})`);
      const schema = await query(`DESCRIBE SELECT * FROM read_parquet(${literal}, hive_partitioning := false)`);
      check(written === total && columns.length === schema.length && columns.every(([name, type], i) =>
        name === schema[i][0] && type === schema[i][1]), 'convert-schema');
    }));
}

function toCsv(file, revision, destination, signal, options) {
  check(validEncoding(options.encoding), 'csv-options');
  return saveCsvCopy(file, revision, destination, signal, { ...options, delimiter: ',' }, (writer) =>
    readSources([file], signal, async (query, paths, [version], stream) => {
      checkInput(file, revision, version);
      const scan = sourceScan(file);
      const columns = await query('DESCRIBE SELECT * FROM ' + scan, paths);
      const [[total]] = await query('SELECT num_rows::VARCHAR FROM parquet_file_metadata($1)', paths);
      function record(values) {
        check(values.every((value) => value === null || !value.includes('\0')), 'convert-character');
        const line = values.map((value) => writer.field(value)).join(',') + '\r\n';
        check(Buffer.byteLength(line) <= 2_000_000, 'convert-record');
        writer.append(line);
      }
      if (options.encoding === 'utf8') writer.append('\uFEFF');
      record(columns.map(([name]) => name));
      // Cast in DuckDB, before crossing the JS boundary, to keep BIGINT/DECIMAL exact.
      const rows = await stream('SELECT COLUMNS(*)::VARCHAR FROM ' + scan, paths);
      let count = 0;
      try {
        for await (const batch of rows.yieldRows()) {
          signal.throwIfAborted();
          for (const row of batch) {
            record(row);
            if (writer.full) await writer.flush();
            count++;
          }
        }
      } finally {
        rows.closeSync();
      }
      check(String(count) === total, 'convert-schema');
    }));
}

function convertFile(file, revision, destination, signal, options = {}) {
  check(typeof revision === 'string' && file && typeof file.path === 'string', 'source-changed');
  return file.csv ? toParquet(file, revision, destination, signal)
    : toCsv(file, revision, destination, signal, { encoding: 'utf8', ...options });
}

module.exports = { convertFile };
