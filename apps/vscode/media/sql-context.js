// Tolerant of a missing expression (SELECT a. FROM ...). These tokens are for
// suggestions only. Execution still resolves relations from DuckDB's AST.
const SqlContext = (() => {
  const lower = (s) => s.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
  const clauses = new Set('on using where group having order limit offset qualify window sample tablesample fetch returning'.split(' '));
  const joins = new Set('join inner left right full outer cross natural semi anti positional asof lateral pivot unpivot'.split(' '));
  const branches = new Set(['union', 'except', 'intersect', ';']);
  const identifier = (token) => token?.kind === 'word' || token?.kind === 'identifier';

  function tokenize(sql) {
    const tokens = [];
    const pattern = /\s+|--[^\r\n]*|\/\*|[\p{L}_][\p{L}\p{M}\p{N}_$]*|\d+|./guy;
    let scope = { tokens: [] };
    let match;
    while ((match = pattern.exec(sql))) {
      const start = match.index;
      const part = match[0];
      if (/^\s/u.test(part)) continue;
      let kind = 'symbol';
      let text = part;
      if (part === '/*') {
        kind = 'comment';
        let level = 1;
        while (pattern.lastIndex < sql.length && level) {
          const pair = sql.slice(pattern.lastIndex, pattern.lastIndex + 2);
          if (pair === '/*') level++;
          if (pair === '*/') level--;
          pattern.lastIndex += pair === '/*' || pair === '*/' ? 2 : 1;
        }
        if (level) kind = 'open';
      } else if (part.startsWith('--')) {
        kind = 'line';
      } else if (part === '$' && sql[pattern.lastIndex] === '$') {
        const end = sql.indexOf('$$', pattern.lastIndex + 1);
        kind = end < 0 ? 'open' : 'literal';
        pattern.lastIndex = end < 0 ? sql.length : end + 2;
      } else if (part === "'" || part === '"') {
        kind = 'open';
        while (pattern.lastIndex < sql.length) {
          if (sql[pattern.lastIndex++] !== part) continue;
          if (sql[pattern.lastIndex] === part) pattern.lastIndex++;
          else {
            kind = part === "'" ? 'string' : 'identifier';
            text = sql.slice(start + 1, pattern.lastIndex - 1).replaceAll(part + part, part);
            break;
          }
        }
      } else if (/^[\p{L}_]/u.test(part)) kind = 'word';
      if (part === ')' && scope.parent) scope = scope.parent;
      const keyword = kind === 'word' || kind === 'symbol' ? lower(text) : '';
      const token = { start, end: pattern.lastIndex, text, keyword, kind, scope };
      tokens.push(token);
      if (!['line', 'comment', 'open'].includes(kind)) scope.tokens.push(token);
      if (keyword === '(') scope = { parent: scope, tokens: [] };
    }
    return tokens;
  }

  // Select only the current SELECT branch. Parentheses of ordinary expressions
  // (for instance sum(p.price)) share the surrounding SELECT's relations.
  function relations(scope, cursor, catalog) {
    while (scope?.parent && !scope.tokens.some((t) => t.keyword === 'select')) scope = scope.parent;
    const list = scope?.tokens ?? [];
    const refs = [];
    // A CTE can shadow a registered name. Do not attribute its computed
    // columns to the physical file with the same name.
    const ctes = new Set();
    for (let group = scope; group; group = group.parent) {
      const items = group.tokens;
      if (items[0]?.keyword !== 'with') continue;
      for (let i = items[1]?.keyword === 'recursive' ? 2 : 1; identifier(items[i]);) {
        ctes.add(lower(items[i].text));
        // Inner expressions live in their own scopes, leaving only () here.
        i += items[i + 1]?.keyword === '(' ? 3 : 1;
        if (items[i]?.keyword !== 'as' || items[i + 3]?.keyword !== ',') break;
        i += 4;
      }
    }
    let inFrom = false;
    let multiple = false;
    for (let i = 0; i < list.length; i++) {
      const word = list[i].keyword;
      if (branches.has(word)) {
        if (list[i].start >= cursor) break;
        refs.length = 0;
        inFrom = multiple = false;
        continue;
      }
      if (clauses.has(word) && !['on', 'using'].includes(word)) inFrom = false;
      if (word === 'from' && list[i - 1]?.keyword === 'distinct') continue;
      if (word !== 'from' && word !== 'join' && !(word === ',' && inFrom)) continue;
      inFrom = true;
      if (word !== 'from') multiple = true;
      const name = list[i + 1];
      if (!identifier(name) && name?.kind !== 'string') continue;
      let next = list[i + 2];
      if (next?.keyword === '(' || next?.keyword === '.') continue;
      if (ctes.has(lower(name.text))) continue;
      const file = catalog.paths.get(name.text) ?? catalog.names.get(lower(name.text));
      if (!file) continue;
      const explicit = next?.keyword === 'as';
      if (explicit) next = list[i + 3];
      const alias = identifier(next) && (explicit || (!clauses.has(next.keyword) &&
        !joins.has(next.keyword) && !branches.has(next.keyword))) ? next : undefined;
      const qualifier = alias?.text ?? (catalog.paths.has(name.text) ? file.name : name.text);
      // A path can resolve to a renamed table whose name is a SQL keyword.
      refs.push({ file, qualifier, quoted: (alias ?? name).kind !== 'word' });
    }
    return { refs, multiple };
  }

  function registry({ tables, workspace, union }) {
    const names = new Map();
    const paths = new Map();
    for (const file of tables) {
      names.set(lower(file.name), file);
      paths.set(file.label, file);
      paths.set('./' + file.label, file);
    }
    if (!workspace && tables.length) names.set('data', tables[0]);
    // A combined view only runs if all its schemas match.
    if (union) names.set(lower(union), tables[0]);
    return { names, paths };
  }

  function resolve(tokens, cursor, catalog, fallback, manual) {
    let previous;
    let scope = tokens[0]?.scope;
    let blocked = false;
    let prefix = '';
    for (const token of tokens) {
      if (token.start >= cursor) break;
      scope = token.scope;
      if (token.kind === 'line' || token.kind === 'comment' || token.kind === 'open') {
        if (cursor < token.end || (cursor === token.end && token.kind !== 'comment')) blocked = true;
        continue;
      }
      if (token.end >= cursor && token.kind === 'word') {
        prefix = token.text.slice(0, cursor - token.start);
        break;
      }
      if (token.end === cursor && token.kind === 'identifier' && previous?.keyword === '.') {
        blocked = true;
        break;
      }
      if (cursor < token.end) blocked = true;
      previous = token;
    }
    const { refs, multiple } = relations(scope, cursor, catalog);
    const dot = previous?.keyword === '.';
    const beforeDot = dot ? previous.scope.tokens[previous.scope.tokens.indexOf(previous) - 1] : undefined;
    const qualifier = identifier(beforeDot) ? beforeDot.text : undefined;
    const matching = qualifier && refs.filter((ref) => lower(ref.qualifier) === lower(qualifier));
    const qualified = matching?.length === 1 ? matching[0] : undefined;
    const target = manual ?? qualified?.file ?? refs[0]?.file ?? fallback;
    let choices = manual ? refs.filter((ref) => ref.file.id === manual.id) : refs;
    if (!choices.length && target) choices = [{ file: target }];
    if (dot) choices = qualified ? [qualified] : [];
    return { target, choices, multiple, dot, blocked, prefix,
      tablePosition: ['from', 'join', 'as'].includes(previous?.keyword) };
  }

  return { tokenize, registry, resolve };
})();

if (typeof module !== 'undefined') module.exports = SqlContext;
