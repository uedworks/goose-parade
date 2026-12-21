const { readSources, sourceScan, describeColumns, displayValue } = require('./reader.cjs');
const { messagesFor } = require('./media/messages.js');
const { QueryError } = require('./sql-policy.cjs');

const numeric = /^(?:U?(?:TINYINT|SMALLINT|INTEGER|BIGINT|HUGEINT)|FLOAT|DOUBLE|DECIMAL\(\d+,\d+\))$/;
function percent(n, total) {
  if (BigInt(total) === 0n) return '—';
  const rounded = ((100 * Number(n)) / Number(total)).toFixed(2);
  if (rounded === '0.00' && BigInt(n) > 0n) return '<0.01%';
  if (rounded === '100.00' && BigInt(n) < BigInt(total)) return '>99.99%';
  return rounded + '%';
}
const sample = (rows) => rows.map((row) => row.map(displayValue));
const section = (heading, columns, rows, types) => ({ heading, columns, rows, types });

async function describe(query, path, file) {
  const scan = sourceScan(file);
  const columns = await describeColumns(query, path, file);
  const [[total]] = await query('SELECT count(*)::VARCHAR FROM ' + scan, [path]);
  // Generate references from positions only, including for punctuation in file column names.
  const names = columns.map((_, index) => 'c' + index);
  return { path, columns, total, from: scan + ' AS src(' + names.join(',') + ')' };
}

function checkColumns(file, indices) {
  if (!Array.isArray(indices) || !indices.length || indices.length > file.columns.length
    || new Set(indices).size !== indices.length
    || !indices.every((i) => Number.isInteger(i) && i >= 0 && i < file.columns.length)) throw new QueryError('column');
}

// Keep the integer part and input scale intact, including for negative means.
function fixedMean(sum, count, scale) {
  const magnitude = sum < 0n ? -sum : sum;
  const rounded = (magnitude * 10n ** 20n + count / 2n) / count;
  const places = scale + 20;
  const digits = String(rounded).padStart(places + 1, '0');
  const fraction = digits.slice(-places).replace(/0+$/, '');
  return (sum < 0n ? '-' : '') + digits.slice(0, -places) + (fraction ? '.' + fraction : '');
}

async function profile(query, file, ui) {
  const rows = [];
  // One exact distinct set at a time keeps high-cardinality columns independent.
  for (const [index, [name, type]] of file.columns.entries()) {
    const col = 'c' + index;
    const decimal = /^DECIMAL\(\d+,(\d+)\)$/.exec(type);
    const scale = Number(decimal?.[1] ?? 0);
    // Decimal sums can exceed 38 digits. Work in integer units of the last
    // decimal place and subtract a common origin before double conversion.
    const units = decimal ? `replace(${col}::VARCHAR, '.', '')::BIGNUM`
      : /^U?BIGINT$/.test(type) ? `${col}::HUGEINT` : null;
    const stats = units ? `sum(${units})::VARCHAR, NULL` : numeric.test(type)
      ? `avg(${col}), stddev_pop(${col}) FILTER (WHERE isfinite(${col}))` : 'NULL, NULL';
    const [[missing, unique, min, max, aggregate, deviation]] = await query(`
      SELECT (count(*) - count(${col}))::VARCHAR, count(DISTINCT ${col})::VARCHAR,
        min(${col}), max(${col}), ${stats} FROM ${file.from}`, [file.path]);
    let mean = aggregate;
    let sigma = deviation;
    if (units && aggregate !== null) {
      const sum = BigInt(aggregate);
      const count = BigInt(file.total) - BigInt(missing);
      mean = fixedMean(sum, count, scale);
      const [[centered]] = await query(`SELECT stddev_pop(${units} - $2::${decimal ? 'BIGNUM' : 'HUGEINT'})
        FROM ${file.from}`, [file.path, String(sum / count)]);
      sigma = centered / 10 ** scale;
    }
    rows.push([name, type, ui.integer(missing), percent(missing, file.total), ui.integer(unique),
      displayValue(min), displayValue(max), numeric.test(type) ? displayValue(mean) : '—',
      numeric.test(type) ? displayValue(sigma) : '—']);
  }
  return {
    title: ui.stats, summary: ui.profileSummary(ui.integer(file.total), rows.length),
    notes: ui.statsNote,
    sections: [section(ui.stats, [ui.column, ui.type, ui.nullCount, ui.nullRate, ui.unique, ui.min, ui.max, ui.mean, ui.deviation], rows)],
  };
}

async function distribution(query, file, index, ui) {
  checkColumns(file, [index]);
  const col = 'c' + index;
  const rows = await query(`SELECT ${col}, count(*)::VARCHAR, count(*) OVER ()::VARCHAR
    FROM ${file.from} GROUP BY ${col} ORDER BY count(*) DESC, ${col} NULLS LAST LIMIT 10`, [file.path]);
  return {
    title: ui.distribution, summary: ui.distributionSummary(ui.integer(file.total), ui.integer(rows[0]?.[2] ?? 0)),
    notes: ui.distributionNote,
    sections: [section(file.columns[index][0], [ui.value, ui.count, ui.share],
      rows.map(([value, n]) => [displayValue(value), ui.integer(n), percent(n, file.total)]), [file.columns[index][1], 'BIGINT', 'DOUBLE'])],
  };
}

async function duplicates(query, file, indices, ui) {
  checkColumns(file, indices);
  const keys = indices.map((i) => 'c' + i);
  const complete = keys.map((key) => key + ' IS NOT NULL').join(' AND ');
  const [[missing]] = await query(`SELECT count(*)::VARCHAR FROM ${file.from} WHERE NOT (${complete})`, [file.path]);
  const rows = await query(`SELECT ${keys.join(',')}, count(*)::VARCHAR,
      count(*) OVER ()::VARCHAR, sum(count(*) - 1) OVER ()::VARCHAR
    FROM ${file.from} WHERE ${complete} GROUP BY ${keys.join(',')} HAVING count(*) > 1
    ORDER BY count(*) DESC, ${keys.join(',')} LIMIT 10`, [file.path]);
  const groups = rows[0]?.at(-2) ?? '0';
  const extra = rows[0]?.at(-1) ?? '0';
  const verdict = file.total === '0' ? ui.emptyFile : groups === '0' && missing === '0' ? ui.validKey : ui.invalidKey;
  return {
    title: ui.duplicates,
    summary: verdict + ' · ' + ui.duplicateSummary(ui.integer(groups), ui.integer(extra), ui.integer(missing)),
    notes: ui.duplicateNote(ui.integer(file.total)),
    sections: [section(ui.duplicateKeys, [...indices.map((i) => file.columns[i][0]), ui.frequency],
      sample(rows.map((row) => row.slice(0, -2))), [...indices.map((i) => file.columns[i][1]), 'BIGINT'])],
  };
}

function schemaComparison(left, right, ui) {
  const positions = new Map(right.columns.map(([name], index) => [name, index]));
  const order = left.columns.map(([name]) => positions.get(name));
  const rows = [];
  let compatible = true;
  const leftNames = new Set();
  left.columns.forEach(([name, type, nullable], i) => {
    leftNames.add(name);
    const j = order[i];
    const other = right.columns[j];
    const changes = [];
    if (!other) changes.push(ui.leftOnly);
    else {
      if (type !== other[1]) changes.push(ui.type);
      if (nullable !== '—' && other[2] !== '—' && nullable !== other[2]) changes.push(ui.nullable);
      if (i !== j) changes.push(ui.order);
    }
    if (!other || type !== other[1]) compatible = false;
    if (changes.length) rows.push([name, changes.join(ui.separator), i + 1, type, nullable, other ? j + 1 : '—', other?.[1] ?? '—', other?.[2] ?? '—']);
  });
  right.columns.forEach(([name, type, nullable], j) => {
    if (leftNames.has(name)) return;
    compatible = false;
    rows.push([name, ui.rightOnly, '—', '—', '—', j + 1, type, nullable]);
  });
  return { compatible, order, rows };
}

async function difference(query, a, b, left, right) {
  const select = (data, param, order) => 'SELECT ' + order.map((i) => 'c' + i).join(',') +
    ' FROM ' + data.from.replace('$1', param);
  const rows = await query(`SELECT *, count(*) OVER ()::VARCHAR FROM (
    ${select(a, '$1', left)} EXCEPT ALL ${select(b, '$2', right)}
  ) AS delta LIMIT 50`, [a.path, b.path]);
  return { count: rows[0]?.at(-1) ?? '0', rows: sample(rows.map((row) => row.slice(0, -1))) };
}

// Resolve displayed names to positions again on the host. Neither names nor
// user-supplied expressions become part of a generated SQL statement.
async function keyedDifference(query, a, b, order, names, ui) {
  const positions = new Map(a.columns.map(([name], i) => [name, i]));
  const keys = names.map((name) => positions.get(name));
  checkColumns(a, keys);
  const values = order.map((_, i) => i).filter((i) => !keys.includes(i));
  async function validate(file, indices, side) {
    const cols = indices.map((i) => 'c' + i);
    const [[missing, unique]] = await query(`
      SELECT count(*) FILTER (WHERE ${cols.map((c) => c + ' IS NULL').join(' OR ')})::VARCHAR,
             count(DISTINCT row(${cols.join(',')}))::VARCHAR FROM ${file.from}`, [file.path]);
    if (missing !== '0') throw new QueryError('null-key-' + side);
    if (unique !== file.total) throw new QueryError('duplicate-key-' + side);
  }
  await validate(a, keys, 'left');
  await validate(b, keys.map((i) => order[i]), 'right');

  const left = (i) => 'l.c' + i;
  const right = (i) => 'r.c' + order[i];
  const l = '(SELECT * FROM ' + a.from + ') l';
  const r = '(SELECT * FROM ' + b.from.replace('$1', '$2') + ') r';
  const on = keys.map((i) => left(i) + ' = ' + right(i)).join(' AND ');
  const joined = l + ' JOIN ' + r + ' ON ' + on;
  const different = (i) => left(i) + ' IS DISTINCT FROM ' + right(i);
  const changed = values.map(different).join(' OR ') || 'false';
  const paths = [a.path, b.path];
  const [[matched, updates]] = await query(`SELECT count(*)::VARCHAR,
    count(*) FILTER (WHERE ${changed})::VARCHAR FROM ${joined}`, paths);
  const counts = {
    added: String(BigInt(b.total) - BigInt(matched)),
    removed: String(BigInt(a.total) - BigInt(matched)),
    changed: updates,
    unchanged: String(BigInt(matched) - BigInt(updates)),
  };
  const sections = [];
  const columns = a.columns.map(([name]) => name);
  // Compare typed values in DuckDB before formatting. This keeps NULL distinct
  // from empty text, and avoids rounding BIGINT and DECIMAL in JavaScript.
  const text = (ref) => ref + '::VARCHAR';
  if (updates !== '0') {
    const fields = values.flatMap((i) => [different(i), text(left(i)), text(right(i))]);
    const rows = await query(`SELECT ${[...keys.map(left).map(text), ...fields].join(',')}
      FROM ${joined} WHERE ${changed} ORDER BY ${keys.map(left).join(',')} LIMIT 50`, paths);
    const cells = [];
    for (const row of rows) {
      const key = row.slice(0, keys.length).map(displayValue);
      for (const [j, index] of values.entries()) {
        const start = keys.length + j * 3;
        if (row[start]) cells.push([...key, columns[index], displayValue(row[start + 1]), displayValue(row[start + 2])]);
        if (cells.length === 50) break;
      }
      if (cells.length === 50) break;
    }
    sections.push({ ...section(ui.changedCells, [...names, ui.changedField, ui.before, ui.after], cells,
      keys.map((i) => a.columns[i][1])), kind: 'changed' });
  }
  for (const [kind, src, other, ref] of [['added', r, l, right], ['removed', l, r, left]]) {
    if (counts[kind] === '0') continue;
    const rows = await query(`SELECT ${columns.map((_, i) => text(ref(i))).join(',')}
      FROM ${src} ANTI JOIN ${other} ON ${on} ORDER BY ${keys.map(ref).join(',')} LIMIT 50`, paths);
    sections.push({ ...section(ui[kind], columns, sample(rows), a.columns.map(([, type]) => type)), kind });
  }
  const metrics = Object.entries(counts).map(([kind, n]) => ({ kind, label: ui[kind], count: ui.integer(n) }));
  return {
    title: ui.keyedComparison, keys: names, metrics,
    summary: metrics.map(({ label, count }) => label + ' ' + ui.rows(count)).join(' · '),
    notes: ui.keyedNote, sections,
  };
}

async function compare(query, a, b, options, ui) {
  const includeRows = options.kind === 'diff';
  const { compatible, order, rows } = schemaComparison(a, b, ui);
  const overview = ui.overview(ui.integer(a.total), ui.integer(b.total));
  if (!includeRows || !compatible) {
    return {
      title: ui.schemaComparison,
      incompatible: includeRows && !compatible,
      summary: (rows.length ? ui.changedColumns(rows.length) : ui.schemaMatch) + ' · ' + overview,
      notes: (compatible ? '' : ui.incompatible) + ui.schemaNote,
      sections: [section(ui.differences, [ui.column, ui.change, ui.leftIndex, ui.leftType, ui.leftNull, ui.rightIndex, ui.rightType, ui.rightNull], rows)],
    };
  }
  if (options.keys !== undefined) {
    if (!Array.isArray(options.keys) || options.keys.length > a.columns.length) throw new QueryError('column');
    if (options.keys.length) return keyedDifference(query, a, b, order, options.keys, ui);
  }
  const original = a.columns.map((_, i) => i);
  const left = await difference(query, a, b, original, order);
  const right = await difference(query, b, a, order, original);
  const columns = a.columns.map(([name]) => name);
  const types = a.columns.map(([, type]) => type);
  return {
    title: ui.rowComparison,
    summary: left.count === '0' && right.count === '0' ? ui.rowsMatch + overview
      : ui.rowDiff(ui.integer(left.count), ui.integer(right.count)),
    notes: ui.diffNote,
    sections: [section(ui.leftOnly, columns, left.rows, types), section(ui.rightOnly, columns, right.rows, types)],
  };
}

function inspect(sources, signal, id, options, ui = messagesFor()) {
  if (!options || !['profile', 'distribution', 'duplicates', 'schema', 'diff'].includes(options.kind)) {
    throw new QueryError('inspection');
  }
  const files = [sources.get(id)];
  if (['schema', 'diff'].includes(options.kind)) {
    const right = sources.get(options.other);
    if (right === files[0]) throw new QueryError('same-source');
    files.push(right);
  }
  return readSources(files, signal, async (query, paths) => {
    const file = await describe(query, paths[0], files[0]);
    switch (options.kind) {
      case 'profile': return profile(query, file, ui);
      case 'distribution': return distribution(query, file, options.column, ui);
      case 'duplicates': return duplicates(query, file, options.keys, ui);
      default: return compare(query, file, await describe(query, paths[1], files[1]), options, ui);
    }
  });
}

module.exports = { inspect };
