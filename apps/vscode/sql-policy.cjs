const maxSqlLength = 16000;
const metadataKeys = ['type', 'class', 'alias', 'query_location', 'query_location_length'];
const allowedFunctions = new Set(`
  abs avg ceil ceiling count count_star floor greatest least max median min mod round
  stddev stddev_pop stddev_samp sum variance var_pop var_samp
  char_length concat contains ends_with length lower ltrim replace rtrim starts_with substr substring trim upper
  date_part date_trunc extract year month day
`.trim().split(/\s+/));
const allowedOperators = new Set(['+', '-', '*', '/', '//', '%', '^', '||', '~~', '!~~', '~~~', '!~~~']);
const comparisons = new Set([
  'COMPARE_EQUAL', 'COMPARE_NOTEQUAL', 'COMPARE_LESSTHAN', 'COMPARE_GREATERTHAN',
  'COMPARE_LESSTHANOREQUALTO', 'COMPARE_GREATERTHANOREQUALTO',
  'COMPARE_DISTINCT_FROM', 'COMPARE_NOT_DISTINCT_FROM',
]);
const casts = new Set(`
  BIGINT BOOLEAN CHAR DATE DECIMAL DOUBLE FLOAT HUGEINT INTEGER INT REAL SMALLINT TIME TIMESTAMP
  TIMESTAMP_MS TIMESTAMP_NS TIMESTAMPTZ TINYINT UBIGINT UINTEGER USMALLINT UTINYINT VARCHAR
`.trim().split(/\s+/));

class QueryError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

function requireAllowed(condition) {
  if (!condition) throw new QueryError('sql-policy');
}

function keys(object, allowed) {
  requireAllowed(object && typeof object === 'object' && !Array.isArray(object));
  requireAllowed(Object.keys(object).every((name) => allowed.includes(name)));
}

function nodeKeys(object, allowed = []) {
  keys(object, [...metadataKeys, ...allowed]);
}

function unqualified(name, qualified, normalize = (value) => value.toLowerCase()) {
  keys(qualified, ['path']);
  requireAllowed(typeof name === 'string' && Array.isArray(qualified.path) && qualified.path.length === 1
    && typeof qualified.path[0] === 'string' && normalize(name) === normalize(qualified.path[0]));
  return normalize(name);
}

// DuckDB compares identifier case for ASCII letters only.
const asciiLower = (name) => name.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

function validateAst(ast, allowedTables, paths) {
  const referenced = new Set();
  if (ast.error) throw new QueryError(ast.error_type === 'parser' ? 'sql-syntax' : 'sql-policy');
  keys(ast, ['error', 'statements']);
  requireAllowed(ast.error === false && Array.isArray(ast.statements) && ast.statements.length === 1);
  let count = 0;
  function enter(depth) {
    count += 1;
    requireAllowed(depth <= 80 && count <= 4000);
  }

  function expressions(list, scope, depth) {
    requireAllowed(list === undefined || Array.isArray(list));
    for (const value of list ?? []) expression(value, scope, depth + 1);
  }

  function order(modifier, scope, depth) {
    nodeKeys(modifier, ['orders']);
    requireAllowed(modifier.type === 'ORDER_MODIFIER');
    for (const item of modifier.orders ?? []) {
      keys(item, ['type', 'null_order', 'expression']);
      requireAllowed(['ORDER_DEFAULT', 'ASCENDING', 'DESCENDING'].includes(item.type));
      requireAllowed(['ORDER_DEFAULT', 'NULLS FIRST', 'NULLS LAST'].includes(item.null_order));
      expression(item.expression, scope, depth + 1);
    }
  }

  function expression(value, scope, depth) {
    enter(depth);
    requireAllowed(value && typeof value.type === 'string');
    switch (value.type) {
      case 'STAR':
        nodeKeys(value, ['relation_name', 'exclude_list']);
        return;
      case 'COLUMN_REF':
        nodeKeys(value, ['column_names']);
        requireAllowed(value.column_names?.length >= 1 && value.column_names.length <= 2);
        return;
      case 'VALUE_CONSTANT':
        nodeKeys(value, ['literal']);
        keys(value.literal, ['kind', 'text']);
        requireAllowed(['STRING', 'INTEGER', 'NUMERIC', 'BOOLEAN', 'NULL_LITERAL'].includes(value.literal.kind));
        return;
      case 'FUNCTION': {
        nodeKeys(value, ['function_name', 'qualified_name', 'arguments', 'is_operator', 'distinct', 'filter', 'order_bys']);
        const name = unqualified(value.function_name, value.qualified_name);
        requireAllowed((value.is_operator ? allowedOperators : allowedFunctions).has(name));
        for (const argument of value.arguments ?? []) {
          keys(argument, ['expression']);
          expression(argument.expression, scope, depth + 1);
        }
        if (value.filter) expression(value.filter, scope, depth + 1);
        if (value.order_bys) order(value.order_bys, scope, depth);
        return;
      }
      case 'OPERATOR_CAST': {
        nodeKeys(value, ['child', 'type_expr', 'try_cast']);
        const type = value.type_expr;
        nodeKeys(type, ['type_name', 'qualified_name', 'children']);
        requireAllowed(type.type === 'TYPE' && casts.has(unqualified(type.type_name, type.qualified_name, (t) => t.toUpperCase())));
        requireAllowed((type.children ?? []).every((child) => child.type === 'VALUE_CONSTANT' && child.literal?.kind === 'INTEGER'));
        expressions(type.children, scope, depth);
        expression(value.child, scope, depth + 1);
        return;
      }
      case 'CASE_EXPR':
        nodeKeys(value, ['case_checks', 'else_expr']);
        for (const item of value.case_checks ?? []) {
          keys(item, ['when_expr', 'then_expr']);
          expression(item.when_expr, scope, depth + 1);
          expression(item.then_expr, scope, depth + 1);
        }
        if (value.else_expr) expression(value.else_expr, scope, depth + 1);
        return;
      case 'COMPARE_BETWEEN':
        nodeKeys(value, ['input', 'lower', 'upper']);
        expressions([value.input, value.lower, value.upper], scope, depth);
        return;
      case 'SUBQUERY':
        nodeKeys(value, ['subquery_type', 'subquery', 'child', 'comparison_type']);
        requireAllowed(['SCALAR', 'EXISTS', 'NOT_EXISTS', 'ANY'].includes(value.subquery_type));
        // Only quantified comparisons have a left operand. DuckDB serializes
        // the unused comparison field of scalar and EXISTS nodes as INVALID.
        if (value.subquery_type === 'ANY') {
          requireAllowed(comparisons.has(value.comparison_type));
          expression(value.child, scope, depth + 1);
        } else {
          requireAllowed(value.child === undefined &&
            (value.comparison_type === undefined || value.comparison_type === 'INVALID'));
        }
        statement(value.subquery, scope, depth + 1);
        return;
      default:
        if (comparisons.has(value.type)) {
          nodeKeys(value, ['left', 'right']);
          expressions([value.left, value.right], scope, depth);
          return;
        }
        requireAllowed([
          'COMPARE_IN', 'COMPARE_NOT_IN', 'CONJUNCTION_AND', 'CONJUNCTION_OR',
          'OPERATOR_COALESCE', 'OPERATOR_IS_NULL', 'OPERATOR_IS_NOT_NULL', 'OPERATOR_NOT', 'OPERATOR_NULLIF',
        ].includes(value.type));
        nodeKeys(value, ['children']);
        expressions(value.children, scope, depth);
    }
  }

  function table(reference, scope, depth) {
    enter(depth);
    requireAllowed(reference && typeof reference.type === 'string');
    switch (reference.type) {
      case 'BASE_TABLE': {
        nodeKeys(reference, ['table_name', 'qualified_name', 'column_name_alias']);
        // Resolve only whole relation nodes, never SQL text, literals or comments.
        const identifier = unqualified(reference.table_name, reference.qualified_name, (value) => value);
        const mapped = paths?.get(identifier);
        if (mapped !== undefined) {
          reference.table_name = mapped;
          reference.qualified_name.path = [mapped];
        }
        const name = asciiLower(reference.table_name);
        requireAllowed(scope.has(name));
        if (allowedTables.has(name)) referenced.add(name);
        return;
      }
      case 'SUBQUERY':
        nodeKeys(reference, ['subquery', 'column_name_alias']);
        statement(reference.subquery, scope, depth + 1);
        return;
      case 'JOIN':
        nodeKeys(reference, ['left', 'right', 'condition', 'join_type', 'ref_type', 'is_implicit', 'using_columns']);
        requireAllowed(['INNER', 'LEFT', 'RIGHT', 'OUTER', 'FULL', 'SEMI', 'ANTI'].includes(reference.join_type));
        requireAllowed(['REGULAR', 'CROSS', 'NATURAL'].includes(reference.ref_type));
        table(reference.left, scope, depth + 1);
        table(reference.right, scope, depth + 1);
        if (reference.condition) expression(reference.condition, scope, depth + 1);
        return;
      default:
        requireAllowed(reference.type === 'EMPTY');
        nodeKeys(reference);
    }
  }

  function statement(wrapper, scope, depth) {
    keys(wrapper, ['node']);
    select(wrapper.node, scope, depth);
  }

  function select(node, parentScope, depth) {
    enter(depth);
    requireAllowed(node && ['SELECT_NODE', 'SET_OPERATION_NODE'].includes(node.type));
    const scope = new Set(parentScope);
    keys(node.cte_map ?? {}, ['map']);
    for (const entry of node.cte_map?.map ?? []) {
      keys(entry, ['key', 'value']);
      keys(entry.value, ['aliases', 'materialized', 'query_node']);
      requireAllowed(typeof entry.key === 'string' && !scope.has(asciiLower(entry.key)));
      select(entry.value.query_node, scope, depth + 1);
      scope.add(asciiLower(entry.key));
    }
    for (const modifier of node.modifiers ?? []) {
      if (modifier.type === 'ORDER_MODIFIER') order(modifier, scope, depth);
      else if (modifier.type === 'LIMIT_MODIFIER') {
        nodeKeys(modifier, ['limit', 'offset']);
        if (modifier.limit) expression(modifier.limit, scope, depth + 1);
        if (modifier.offset) expression(modifier.offset, scope, depth + 1);
      } else {
        requireAllowed(modifier.type === 'DISTINCT_MODIFIER');
        nodeKeys(modifier, ['distinct_on_targets']);
        expressions(modifier.distinct_on_targets, scope, depth);
      }
    }
    if (node.type === 'SET_OPERATION_NODE') {
      nodeKeys(node, ['cte_map', 'modifiers', 'setop_type', 'setop_all', 'children']);
      requireAllowed(['UNION', 'EXCEPT', 'INTERSECT'].includes(node.setop_type));
      for (const child of node.children ?? []) select(child, scope, depth + 1);
      return;
    }
    nodeKeys(node, ['cte_map', 'modifiers', 'select_list', 'from_table', 'where_clause',
      'group_expressions', 'group_sets', 'aggregate_handling', 'having']);
    requireAllowed(node.aggregate_handling === 'STANDARD_HANDLING');
    table(node.from_table, scope, depth + 1);
    expressions(node.select_list, scope, depth);
    expressions(node.group_expressions, scope, depth);
    requireAllowed((node.group_sets ?? []).every((set) => Array.isArray(set) && set.every(Number.isSafeInteger)));
    for (const clause of [node.where_clause, node.having]) {
      if (clause) expression(clause, scope, depth + 1);
    }
  }

  statement(ast.statements[0], allowedTables, 0);
  return referenced;
}

async function checkedSql(queryRows, sql, names, paths) {
  const allowedTables = new Set(names.map(asciiLower));
  if (typeof sql !== 'string' || !sql.trim() || sql.length > maxSqlLength) throw new QueryError('sql-syntax');
  const serialize = 'SELECT json_serialize_sql($1, skip_empty := true, skip_default := true, skip_null := true)::VARCHAR';
  const [[serialized]] = await queryRows(serialize, [sql]);
  const ast = JSON.parse(serialized);
  validateAst(ast, allowedTables, paths);
  // The second pass accepts only the bound view names, with no path resolution.
  const [[canonical]] = await queryRows('SELECT json_deserialize_sql($1::JSON)', [JSON.stringify(ast)]);
  const [[roundTrip]] = await queryRows(serialize, [canonical]);
  const referenced = validateAst(JSON.parse(roundTrip), allowedTables);
  return { canonical, referenced };
}

module.exports = { asciiLower, checkedSql, maxSqlLength, QueryError };
