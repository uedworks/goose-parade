const { constants } = require('node:fs');
const { open, realpath, stat, statfs } = require('node:fs/promises');
const os = require('node:os');
const { createScratch, removeScratch } = require('./scratch.cjs');
const { join } = require('node:path');
const { decodeCsv } = require('./encoding.cjs');
const { asciiLower, checkedSql, QueryError } = require('./sql-policy.cjs');

const { validName, csvOptions, delimiters } = require('./sources.cjs');

const { filterValues } = require('./media/filter-values.js');

const pageSize = 100;
const maxCellLength = 4000;

function sqlLiteral(text) {
  return `'${text.replaceAll("'", "''")}'`;
}

// Only a host-resolved path can be embedded in a view. Other queries bind $1.
function sourceScan(file, path) {
  const input = path === undefined ? '$1' : sqlLiteral(path);
  const csv = csvOptions(file);
  if (!csv) return `read_parquet(${input}, hive_partitioning := false)`;
  const delimiter = sqlLiteral(delimiters[csv.delimiter]);
  return `read_csv(${input}, delim := ${delimiter}, header := ${csv.header ? 'true' : 'false'},
    all_varchar := ${csv.allText ? 'true' : 'false'}, encoding := 'utf-8', compression := 'none',
    quote := '"', escape := '"', skip := 0, comment := '', allow_quoted_nulls := false,
    strict_mode := true, hive_partitioning := false)`;
}

function valueText(value) {
  if (value === null) return null;
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

function displayValue(value) {
  const text = valueText(value);
  if (text === null) return null;
  return text.length > maxCellLength ? `${text.slice(0, maxCellLength)}…` : text;
}

// Track actual truncation separately from a literal ellipsis or CSS clipping.
function parquetPreview(rows) {
  const shortened = {};
  const values = rows.map((row, index) => row.map((value, column) => {
    const text = valueText(value);
    if (text === null || text.length <= maxCellLength) return text;
    (shortened[index] ??= {})[column] = true;
    const last = text.charCodeAt(maxCellLength - 1);
    const end = last >= 0xd800 && last <= 0xdbff ? maxCellLength - 1 : maxCellLength;
    return text.slice(0, end) + '…';
  }));
  return { rows: values, shortened };
}

function paging(requested, total) {
  const last = BigInt(total) === 0n ? 0n : (BigInt(total) - 1n) / BigInt(pageSize);
  const index = BigInt(requested) <= last ? BigInt(requested) : last;
  return { index: String(index), offset: index * BigInt(pageSize), hasPrevious: index > 0n, hasNext: index < last };
}

async function checkSelectedPath(file) {
  if (await realpath(file.selected) !== file.path ||
    (file.selected !== file.path && await realpath(file.path) !== file.path)) {
    throw new QueryError('source-changed');
  }
}

// Keep only one count per open source. Revalidate the actual open file on every read.
const csvCounts = new WeakMap();
const revisionOf = (info) => [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');
const cp932Limit = 256 * 1024 * 1024;

async function copyInput(source, writer, size, signal) {
  const buffer = Buffer.allocUnsafe(Math.min(1024 * 1024, Number(size)));
  let remaining = size;
  while (remaining > 0n) {
    signal.throwIfAborted();
    const { bytesRead } = await source.read(buffer, 0, Math.min(buffer.length, Number(remaining)), null);
    if (!bytesRead) throw new QueryError('source-changed');
    signal.throwIfAborted();
    await writer.writeFile(buffer.subarray(0, bytesRead));
    remaining -= BigInt(bytesRead);
  }
}

async function stageInput(directory, path, handle, info, decode, signal) {
  if (!decode) {
    const { bavail, bsize } = await statfs(directory, { bigint: true });
    if (info.size > bavail * bsize) throw new QueryError('storage-full');
  }
  signal.throwIfAborted();
  const writer = await open(path, 'wx', 0o600);
  let written;
  try {
    if (decode) await decodeCsv(handle, writer, signal, cp932Limit);
    else await copyInput(handle, writer, info.size, signal);
    signal.throwIfAborted();
    written = await writer.stat({ bigint: true });
  } finally {
    await writer.close();
  }
  if ((!decode && written.size !== info.size) || revisionOf(await handle.stat({ bigint: true })) !== revisionOf(info)) {
    throw new QueryError('source-changed');
  }
  return written;
}

async function withSources(files, signal, operation) {
  const handles = [];
  const inputs = [];
  const paths = [];
  const versions = [];
  const snapshots = new Map();
  const mac = os.platform() === 'darwin';
  let scratch;
  try {
    for (const file of files) {
      signal.throwIfAborted();
      const path = typeof file === 'string' ? file : file.path;
      if (!mac && /[*?\[]/.test(path)) throw new QueryError('file-pattern');
      if (typeof file !== 'string') await checkSelectedPath(file);
      const handle = await open(path, constants.O_RDONLY | (mac ? constants.O_NOFOLLOW | constants.O_NONBLOCK : 0));
      handles.push(handle);
      const info = await handle.stat({ bigint: true });
      if (!info.isFile()) throw new QueryError('local-file');
      const csv = csvOptions(file);
      versions.push({ fileSize: String(info.size), revision: revisionOf(info), csv });
      if (typeof file !== 'string' && (info.dev !== file.dev || info.ino !== file.ino)) throw new QueryError('source-changed');
      let input = handle;
      let local;
      const decode = csv?.encoding === 'cp932';
      if (decode && info.size > cp932Limit) throw new QueryError('cp932-size');
      if (!mac || decode) {
        try {
          scratch ??= await createScratch('input');
          local = join(scratch, paths.length + (csv ? '.csv' : '.parquet'));
          const written = await stageInput(scratch, local, handle, info, decode, signal);
          input = await open(local, 'r');
          handles.push(input);
          const staged = await input.stat({ bigint: true });
          if (staged.dev !== written.dev || staged.ino !== written.ino || staged.size !== written.size) {
            throw new QueryError('source-changed');
          }
          if (!mac) snapshots.set(local, revisionOf(staged));
        } catch (error) {
          signal.throwIfAborted();
          if (error instanceof QueryError) throw error;
          if (error.code === 'ENOSPC' || error.code === 'EDQUOT') throw new QueryError('storage-full');
          throw new QueryError('snapshot');
        }
      }
      inputs.push(input);
      paths.push(mac ? `/dev/fd/${input.fd}` : local);
    }
    async function checkSnapshots() {
      for (const [path, expected] of snapshots) {
        signal.throwIfAborted();
        if (revisionOf(await stat(path, { bigint: true })) !== expected) throw new QueryError('source-changed');
      }
    }
    signal.throwIfAborted();
    await checkSnapshots();
    const result = await operation(paths, versions, inputs);
    await checkSnapshots();
    // Discard results if the selected link or file changed while reading.
    for (const [index, file] of files.entries()) {
      if (typeof file === 'string') continue;
      signal.throwIfAborted();
      await checkSelectedPath(file);
      const info = await stat(file.path, { bigint: true });
      if (revisionOf(info) !== versions[index].revision || file.csv !== versions[index].csv) {
        throw new QueryError('source-changed');
      }
    }
    return result;
  } finally {
    try {
      await Promise.all(handles.map((handle) => handle.close()));
    } finally {
      if (scratch) await removeScratch(scratch);
    }
  }
}

// Loading the native module does not open a database or touch a source file.
function loadRuntime() {
  return require('./runtime/duckdb.cjs');
}

async function withConnection(paths, versions, signal, operation, output) {
  signal.throwIfAborted();
  const { DuckDBInstance, DuckDBTypeId } = loadRuntime();
  const instance = await DuckDBInstance.create(':memory:', {
    autoload_known_extensions: 'false',
    autoinstall_known_extensions: 'false',
    allow_community_extensions: 'false',
    allow_unsigned_extensions: 'false',
    threads: '1',
    memory_limit: '256MB',
    max_expression_depth: '256',
    temp_directory: '',
    preserve_insertion_order: 'true',
  });
  try {
    signal.throwIfAborted();
    const connection = await instance.connect();
    const interrupt = () => connection.interrupt();
    signal.addEventListener('abort', interrupt, { once: true });
    try {
      async function query(sql, parameters, columns = false) {
        signal.throwIfAborted();
        const reader = await connection.runAndReadAll(sql, parameters);
        try {
          signal.throwIfAborted();
          const rows = reader.getRowsJson();
          if (!columns) return rows;
          const names = reader.columnNames();
          return { columns: names, types: names.map((_, i) => DuckDBTypeId[reader.columnTypeId(i)]), rows };
        } finally {
          reader.closeSync();
        }
      }

      const allowed = output ? [...paths, output] : paths;
      await query(`SET allowed_paths = [${allowed.map(sqlLiteral).join(', ')}]`);
      await query('SET enable_external_access = false');
      await query('SET lock_configuration = true');
      return await operation(query, paths, versions, (sql, params) => connection.stream(sql, params));
    } finally {
      signal.removeEventListener('abort', interrupt);
      connection.disconnectSync();
    }
  } finally {
    instance.closeSync();
  }
}

function readSources(files, signal, operation) {
  signal.throwIfAborted();
  return withSources(files, signal, (paths, versions) => withConnection(paths, versions, signal, operation));
}

// Used only by the fixed Parquet writer. Never share this connection with runSql.
function withParquetOutput(file, signal, output, operation) {
  return withSources([file], signal, (paths, versions) => withConnection(paths, versions, signal,
    (query) => operation(query, paths[0], versions[0], sqlLiteral(output)), output));
}

// Editing and conversion both depend on the same import settings as the preview.
function sourceRevision(revision, csv) {
  return csv ? [revision, csv.encoding, csv.delimiter, csv.header, csv.allText].join(':') : revision;
}

async function verifySourceRevision(file, revision) {
  await checkSelectedPath(file);
  const info = await stat(file.path, { bigint: true });
  if (sourceRevision(revisionOf(info), file.csv) !== revision) throw new QueryError('source-changed');
}

// Stream Data values alongside a positioned read of the same UTF-8 input.
// The writer gets no SQL execution capability and DuckDB never sees the output path.
function withCsvRows(file, revision, signal, operation) {
  const csv = file.csv;
  return withSources([file], signal, (paths, versions, handles) => {
    if (revision !== sourceRevision(versions[0].revision, csv)) throw new QueryError('source-changed');
    return withConnection(paths, versions, signal, async (_query, _paths, _versions, stream) => {
      const rows = await stream('SELECT * FROM ' + sourceScan(file), paths);
      try {
        const result = await operation(handles[0], versions[0].fileSize, rows);
        if (file.csv !== csv) throw new QueryError('source-changed');
        return result;
      } finally {
        rows.closeSync();
      }
    });
  });
}

function readDocument(file, signal, operation) {
  return readSources([file], signal, (query, paths, versions) => operation(query, paths[0], versions[0]));
}

async function footer(query, file) {
  const [[rowCount, fileSize, groupCount, version, createdBy, footerSize, encryption]] = await query(`
    SELECT num_rows::VARCHAR, file_size_bytes::VARCHAR, num_row_groups::VARCHAR, format_version::VARCHAR,
           created_by, footer_size::VARCHAR, encryption_algorithm
    FROM parquet_file_metadata($1)
  `, [file]);
  return { rowCount, fileSize, groupCount, version, createdBy, footerSize, encryption };
}

const comparisons = new Map([['eq', '='], ['ne', '<>'], ['lt', '<'], ['lte', '<='], ['gt', '>'], ['gte', '>=']]);

// Use internal aliases only. Neither file column names nor filter text become SQL syntax.
async function dataView(columns, source, options, scan, trackRows, csv, query) {
  const valid = (index) => Number.isInteger(index) && index >= 0 && index < columns.length;
  const invalid = () => { throw new QueryError('column'); };
  if (!options || !Array.isArray(options.filters) || options.filters.length > columns.length) invalid();
  const { filters, sort } = options;
  const values = [source];
  const seen = new Set();
  const checks = [];
  const patterns = [];
  const terms = filters.map((filter) => {
    if (!valid(filter?.column) || seen.has(filter.column)) invalid();
    const { column, op, value } = filter;
    seen.add(column);
    const name = `c${column}`;
    if (op === 'null') return `${name} IS NULL`;
    if (op === 'present') return `${name} IS NOT NULL`;
    const list = filterValues(op, value);
    if (list) {
      if (csv || list.error) invalid();
      const params = list.items.map(item => '$' + values.push(item.value));
      if (op === 'in') {
        if (columns[column][1] !== 'VARCHAR') checks.push({ column, name, items: list.items });
        return `${name} IN (${params.map(p => `cast_to_type(${p}, ${name})`).join(', ')})`;
      }
      const text = `lower(${name}::VARCHAR)`;
      if (op === 'contains-all') {
        return '(' + params.map(p => `contains(${text}, lower(${p}))`).join(' AND ') + ')';
      }
      // Escape each literal before joining. Scan the cell once even for a long list.
      const pattern = params.map(p => `regexp_escape(lower(${p}))`).join(" || '|' || ");
      return `regexp_matches(${text}, ${pattern})`;
    }
    if (typeof value !== 'string' || value.length > 512 || value.includes('\0')) invalid();
    const param = `$${values.push(value)}`;
    if (op === 'regex') {
      if (csv || !value || /[\r\n]/.test(value)) invalid();
      patterns.push(value);
      return `regexp_matches(${name}::VARCHAR, ${param})`;
    }
    if (op === 'contains') return `contains(lower(${name}::VARCHAR), lower(${param}))`;
    if (!comparisons.has(op)) invalid();
    return `${name} ${comparisons.get(op)} cast_to_type(${param}, ${name})`;
  });
  const aliases = columns.map((_, i) => 'c' + i);
  if (trackRows) aliases.push('seq');
  const from = `${scan} AS src(${aliases.join(',')})`;
  // Validate even on empty files. TRY returns NULL for an invalid pattern,
  // whereas both true and false are valid matches against the empty string.
  if (patterns.length) {
    const tests = patterns.map((_, i) => `TRY(regexp_matches('', $${i + 1}))`);
    const [results] = await query('SELECT ' + tests.join(', '), patterns);
    if (results.includes(null)) throw new QueryError('filter-regex');
  }
  // A typed NULL row keeps casts independent of the file's row count and
  // predicate order. Only return validity flags, never raw conversion errors.
  for (const { column, name, items } of checks) {
    const casts = items.map((_, i) => `TRY(cast_to_type($${i + 2}, ${name})) IS NULL`);
    const [failed] = await query(`SELECT ${casts.join(', ')}
      FROM (SELECT 1) AS dummy LEFT JOIN (SELECT ${name} FROM ${from} LIMIT 0) AS typed ON true`,
      [source, ...items.map(item => item.value)]);
    const bad = failed.indexOf(true);
    if (bad >= 0) {
      const error = new QueryError('filter-type');
      error.filter = { column, line: items[bad].line };
      throw error;
    }
  }
  const where = terms.length ? ' WHERE ' + terms.join(' AND ') : '';
  let select = `SELECT * FROM ${from}${where}`;
  if (sort != null) {
    if (!valid(sort.column) || !['asc', 'desc'].includes(sort.direction)) invalid();
    // File order breaks ties, including NULLs, across independent page reads.
    const ordered = trackRows ? `SELECT * FROM ${from}`
      : `SELECT * EXCLUDE (seq) FROM (SELECT *, row_number() OVER () AS seq FROM ${from})`;
    select = `${ordered}
      ${where} ORDER BY c${sort.column} ${sort.direction === 'asc' ? 'ASC' : 'DESC'} NULLS LAST, seq`;
  }
  return { values, select, count: terms.length ? `SELECT count(*)::VARCHAR FROM ${from}${where}` : undefined };
}

async function describeColumns(query, source, file) {
  const columns = await query('DESCRIBE SELECT * FROM ' + sourceScan(file), [source]);
  // CSV has no declared nullability constraint.
  if (csvOptions(file)) return columns.map(([name, type]) => [name, type, '—']);
  // DESCRIBE reports query nullability. Walk Parquet's pre-order schema by
  // position so nested children and repeated field names cannot shift columns.
  const [root, ...fields] = await query(
    'SELECT repetition_type, num_children, name, field_id, type FROM parquet_schema($1) ORDER BY column_id', [source]);
  if (Number(root?.[1]) !== columns.length) throw new QueryError('schema');
  let index = 0;
  for (const column of columns) {
    const repetition = fields[index]?.[0];
    if (!['OPTIONAL', 'REQUIRED', 'REPEATED'].includes(repetition)) throw new QueryError('schema');
    column[2] = repetition === 'OPTIONAL' ? 'YES' : 'NO';
    // A copy must not silently drop field IDs or use a deduplicated/virtual name.
    const [, children, name, fieldId, physical] = fields[index];
    column.canCopy = !children && name === column[0] && fieldId === null && physical !== 'INT96'
      && asciiLower(name) !== 'file_row_number' && !name.includes('\0');
    let pending = 1;
    while (pending > 0) {
      if (index >= fields.length) throw new QueryError('schema');
      pending += Number(fields[index++][1] ?? 0) - 1;
    }
  }
  if (index !== fields.length) throw new QueryError('schema');
  return columns;
}

// Completion gets only the schema unless the source preview is visible. No
// count, sort, expression or path from the SQL editor is accepted here.
function readSqlHint(file, signal, sample) {
  return readDocument(file, signal, async (query, path) => {
    const scan = sourceScan(file);
    const schema = await query('DESCRIBE SELECT * FROM ' + scan, [path]);
    const columns = schema.map(([name, type]) => ({ name, type }));
    if (!sample) return { columns };
    const rows = await query('SELECT * FROM ' + scan + ' LIMIT 20', [path]);
    return { columns, rows: rows.map((row) => row.map(displayValue)) };
  });
}

function readData(file, signal, requestedPage, options = { filters: [] }) {
  return readDocument(file, signal, async (query, source, { fileSize, revision }) => {
    const scan = sourceScan(file);
    const csv = csvOptions(file);
    const cached = csv && csvCounts.get(file);
    let rowCount;
    if (!csv) rowCount = (await footer(query, source)).rowCount;
    else if (cached?.revision === revision && cached.csv === csv) rowCount = cached.rowCount;
    else {
      [[rowCount]] = await query('SELECT count(*)::VARCHAR FROM ' + scan, [source]);
      if (typeof file !== 'string') csvCounts.set(file, { csv, revision, rowCount });
    }
    const described = await describeColumns(query, source, file);
    // Number records before WHERE, ORDER BY and LIMIT. CSV ordinality starts at one.
    const trackRows = typeof file !== 'string' && (csv ? csv.allText : described.every((column) => column.canCopy));
    const input = !trackRows ? scan : csv ? scan + ' WITH ORDINALITY'
      : 'read_parquet($1, hive_partitioning := false, file_row_number := true)';
    const { values, select, count } = await dataView(described, source, options, input, trackRows, csv, query);
    const readPage = offset => query(`${select} LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
      [...values, pageSize, offset]);
    // Later pages need the count first to clamp an out-of-range request.
    const first = !csv && requestedPage === '0' && options.filters.some(({ op }) =>
      op === 'in' || op === 'contains' || op === 'contains-any' || op === 'contains-all' || op === 'regex')
      ? await readPage(0n) : undefined;
    let matchCount = rowCount;
    if (first && first.length < pageSize) {
      matchCount = String(first.length);
    } else if (first && trackRows && options.sort == null) {
      // With insertion order preserved, the last physical row ends a fully
      // counted prefix. A sorted page cannot provide this boundary.
      const last = BigInt(first.at(-1).at(-1));
      const [[remaining]] = await query(`${count} AND seq > $${values.length + 1}`, [...values, last]);
      matchCount = String(BigInt(first.length) + BigInt(remaining));
    } else if (count) {
      [[matchCount]] = await query(count, values);
    }
    const { index, offset, hasPrevious, hasNext } = paging(requestedPage, matchCount);
    const rows = first ?? await readPage(offset);
    return {
      rowCount, matchCount, fileSize, index, hasPrevious, hasNext,
      ...(csv ? { csv } : {}),
      revision: sourceRevision(revision, csv),
      ...(trackRows ? {
        rowIds: rows.map((row) => String(BigInt(row.pop()) - (csv ? 1n : 0n))),
      } : {}),
      offset: String(offset),
      columns: described.map(([name, type, nullable]) => ({ name, type, nullable })),
      ...(csv ? { rows: rows.map((row) => row.map(displayValue)) } : parquetPreview(rows)),
    };
  });
}

function readMetadata(file, signal, requestedPage) {
  return readDocument(file, signal, async (query, source, { fileSize }) => {
    const csv = csvOptions(file);
    if (csv) return { fileSize, csv };
    const info = await footer(query, source);
    const { index, offset, hasPrevious, hasNext } = paging(requestedPage, info.groupCount);
    const groups = await query(`
      SELECT DISTINCT row_group_id, row_group_num_rows, row_group_num_columns,
             row_group_bytes, row_group_compressed_bytes
      FROM parquet_metadata($1) ORDER BY row_group_id LIMIT $2 OFFSET $3
    `, [source, pageSize, offset]);
    const attributes = await query(`
      SELECT coalesce(left(try(decode(key)), 256), '0x' || left(hex(key), 512)),
             coalesce(left(try(decode(value)), 1024), '0x' || left(hex(value), 2048)), octet_length(value)
      FROM parquet_kv_metadata($1) LIMIT $2
    `, [source, pageSize + 1]);
    return { ...info, index, hasPrevious, hasNext, groups,
      attributes: attributes.slice(0, pageSize), moreAttributes: attributes.length > pageSize };
  });
}

function runSql(input, signal, sql) {
  const single = typeof input === 'string';
  const files = single ? [input] : input.items;
  const names = single ? [] : files.map(({ name }) => {
    if (!validName(name)) throw new QueryError('table-name');
    return name;
  });
  const dataAlias = single || (!input.workspace && asciiLower(names[0]) !== 'data');
  const union = input.union?.name;
  if (union && !validName(union)) throw new QueryError('table-name');
  const allowed = [...names];
  if (dataAlias) allowed.push('data');
  if (union) allowed.push(union);
  async function parse(query) {
    const { canonical, referenced } = await checkedSql(query, sql, allowed, single ? undefined : input.pathReferences());
    const combine = union && referenced.has(asciiLower(union));
    const bindings = files.map((file, i) => ({
      file, index: i,
      alias: i === 0 && dataAlias && referenced.has('data'),
      name: combine || (names[i] && referenced.has(asciiLower(names[i]))) ? names[i] : undefined,
    })).filter(({ alias, name }) => alias || name);
    return { canonical, combine, bindings };
  }
  // Plan before staging so an unreferenced source is never copied.
  if (os.platform() !== 'darwin' || files.some((file) => csvOptions(file)?.encoding === 'cp932')) {
    return withConnection([], [], signal, parse).then((plan) => {
      return readSources(plan.bindings.map(({ file }) => file), signal, (query, paths) => execute(query, paths, plan));
    });
  }
  return readSources(files, signal, async (query, paths) => {
    const plan = await parse(query);
    return execute(query, plan.bindings.map(({ index }) => paths[index]), plan);
  });

  async function execute(query, paths, { canonical, combine, bindings }) {
    let schema;
    const parts = [];
    for (const [i, path] of paths.entries()) {
      const { file, name, alias } = bindings[i];
      const scan = 'SELECT * FROM ' + sourceScan(file, path);
      if (alias) await query(`CREATE VIEW data AS ${scan}`);
      if (!name) continue;
      // Names are validated independently of the SQL parser and always quoted.
      await query(`CREATE VIEW "${name}" AS ${scan}`);
      if (combine) {
        const description = await query(`DESCRIBE SELECT * FROM "${name}"`);
        const signature = JSON.stringify(description.map(([column, type]) => [column, type]));
        if (schema !== undefined && schema !== signature) throw new QueryError('schema-mismatch');
        schema = signature;
        parts.push(`SELECT * FROM "${name}"`);
      }
    }
    if (combine) await query(`CREATE VIEW "${union}" AS ${parts.join(' UNION ALL ')}`);
    const { columns, types, rows } = await query(`SELECT * FROM (${canonical}) AS result LIMIT ${pageSize + 1}`, [], true);
    return { columns, types, rows: rows.slice(0, pageSize).map((row) => row.map(valueText)), truncated: rows.length > pageSize };
  }
}

module.exports = { pageSize, maxCellLength, loadRuntime, withCsvRows, verifySourceRevision, sourceRevision, withParquetOutput, readSources, sourceScan, describeColumns, readData, readSqlHint, readMetadata, runSql, displayValue };
