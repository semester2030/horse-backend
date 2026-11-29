'use strict';

const fs = require('fs');
const path = require('path');
const acorn = require('/tmp/p4-acorn/node_modules/acorn');

const ROOT = path.resolve(__dirname, '../..');
const INDEX = path.join(ROOT, 'index.js');
const DRY = process.argv.includes('--dry');

const BUILTINS = new Set(`
Object Array String Number Boolean Symbol BigInt Date Math JSON Promise Map Set WeakMap WeakSet
Error TypeError RangeError SyntaxError ReferenceError RegExp parseInt parseFloat isNaN isFinite
NaN Infinity undefined encodeURIComponent decodeURIComponent encodeURI decodeURI
setTimeout clearTimeout setInterval clearInterval setImmediate clearImmediate queueMicrotask
Buffer URL URLSearchParams console process require module exports __dirname __filename global Intl
AbortController TextEncoder TextDecoder structuredClone
`.trim().split(/\s+/));

function domainForPath(routePath) {
  if (routePath === '/' || routePath === '/health' || routePath === '/ready' || routePath.startsWith('/console')) return 'platform';
  if (routePath.startsWith('/horses') || routePath.startsWith('/favorites')) return 'listings';
  if (routePath.startsWith('/bookings') || routePath.startsWith('/services')) return 'bookings';
  if (routePath.startsWith('/transport-requests')) return 'transport';
  if (routePath.startsWith('/catalog') || routePath.startsWith('/orders')) return 'commerce';
  if (routePath.startsWith('/videos') || routePath.startsWith('/media')) return 'media';
  if (routePath.startsWith('/dashboard')) return 'accounts';
  if (routePath.startsWith('/crm')) return 'entities';
  if (routePath.startsWith('/messages')) return 'messages';
  if (routePath.startsWith('/admin')) return 'admin_legacy';
  return null;
}

function walk(node, visit) {
  if (!node || typeof node.type !== 'string') return;
  visit(node);
  for (const key of Object.keys(node)) {
    if (key === 'type' || key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue;
    const value = node[key];
    if (Array.isArray(value)) value.forEach((item) => walk(item, visit));
    else if (value && typeof value.type === 'string') walk(value, visit);
  }
}

function bindingNames(id, out) {
  if (!id) return;
  if (id.type === 'Identifier') out.push(id.name);
  else if (id.type === 'ObjectPattern') id.properties.forEach((prop) => bindingNames(prop.value || prop.argument, out));
  else if (id.type === 'ArrayPattern') id.elements.forEach((item) => bindingNames(item, out));
  else if (id.type === 'RestElement') bindingNames(id.argument, out);
  else if (id.type === 'AssignmentPattern') bindingNames(id.left, out);
}

function declaredNames(stmt) {
  const names = [];
  if (stmt.type === 'FunctionDeclaration' && stmt.id) names.push(stmt.id.name);
  if (stmt.type === 'VariableDeclaration') {
    for (const decl of stmt.declarations) bindingNames(decl.id, names);
  }
  return names;
}

function innerBindings(stmt) {
  const bindings = new Set();
  function addFromPattern(id) {
    if (!id) return;
    if (id.type === 'Identifier') bindings.add(id.name);
    else if (id.type === 'AssignmentPattern') addFromPattern(id.left);
    else if (id.type === 'ObjectPattern') id.properties.forEach((prop) => addFromPattern(prop.value || prop.argument));
    else if (id.type === 'ArrayPattern') id.elements.forEach(addFromPattern);
    else if (id.type === 'RestElement') addFromPattern(id.argument);
  }
  function scan(node, scope) {
    if (!node || typeof node.type !== 'string') return;
    if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') {
      const next = new Set(scope);
      if (node.id) next.add(node.id.name);
      for (const param of node.params || []) addPattern(param, next);
      scan(node.body, next);
      return;
    }
    if (node.type === 'BlockStatement' || node.type === 'SwitchStatement') {
      const next = new Set(scope);
      for (const child of node.body || []) {
        if (child.type === 'FunctionDeclaration' && child.id) next.add(child.id.name);
        if (child.type === 'VariableDeclaration' && child.kind !== 'var') {
          for (const decl of child.declarations) addPattern(decl.id, next);
        }
      }
      for (const key of Object.keys(node)) {
        const value = node[key];
        if (Array.isArray(value)) value.forEach((item) => scan(item, next));
        else if (value && typeof value.type === 'string') scan(value, next);
      }
      return;
    }
    if (node.type === 'CatchClause') {
      const next = new Set(scope);
      addPattern(node.param, next);
      scan(node.body, next);
      return;
    }
    if (node.type === 'VariableDeclaration' && node.kind !== 'var') {
      for (const decl of node.declarations) addPattern(decl.id, scope);
    }
    for (const key of Object.keys(node)) {
      if (key === 'type' || key === 'start' || key === 'end' || key === 'loc') continue;
      const value = node[key];
      if (Array.isArray(value)) value.forEach((item) => scan(item, scope));
      else if (value && typeof value.type === 'string') scan(value, scope);
    }
  }
  function addPattern(id, scope) {
    if (!id) return;
    if (id.type === 'Identifier') scope.add(id.name);
    else if (id.type === 'AssignmentPattern') addPattern(id.left, scope);
    else if (id.type === 'ObjectPattern') id.properties.forEach((prop) => addPattern(prop.value || prop.argument, scope));
    else if (id.type === 'ArrayPattern') id.elements.forEach((item) => addPattern(item, scope));
    else if (id.type === 'RestElement') addPattern(id.argument, scope);
  }
  scan(stmt, bindings);
  return bindings;
}

function referenced(stmt, outer) {
  const deps = new Set();
  function visit(node, parent, key) {
    if (!node || typeof node.type !== 'string') return;
    if (node.type === 'Identifier') {
      const skip = (parent && parent.type === 'MemberExpression' && key === 'property' && !parent.computed)
        || (parent && parent.type === 'Property' && key === 'key' && !parent.computed)
        || (parent && (parent.type === 'FunctionDeclaration' || parent.type === 'FunctionExpression' || parent.type === 'ClassDeclaration') && key === 'id')
        || (parent && parent.type === 'VariableDeclarator' && key === 'id')
        || (parent && parent.type === 'LabeledStatement' && key === 'label')
        || (parent && parent.type === 'BreakStatement' && key === 'label')
        || (parent && parent.type === 'ContinueStatement' && key === 'label');
      if (!skip && outer.has(node.name) && !BUILTINS.has(node.name)) deps.add(node.name);
    }
    for (const childKey of Object.keys(node)) {
      if (childKey === 'type' || childKey === 'start' || childKey === 'end' || childKey === 'loc' || childKey === 'range') continue;
      const value = node[childKey];
      if (Array.isArray(value)) value.forEach((item) => visit(item, node, childKey));
      else if (value && typeof value.type === 'string') visit(value, node, childKey);
    }
  }
  visit(stmt, null, null);
  for (const name of declaredNames(stmt)) deps.delete(name);
  return deps;
}

function routePaths(stmt) {
  const paths = [];
  walk(stmt, (node) => {
    if (node.type !== 'CallExpression') return;
    const callee = node.callee;
    if (!callee || callee.type !== 'MemberExpression' || callee.computed) return;
    if (callee.object.type !== 'Identifier' || callee.object.name !== 'app') return;
    const method = callee.property.name;
    if (!['get', 'post', 'patch', 'put', 'delete'].includes(method)) return;
    const first = node.arguments[0];
    if (first && first.type === 'Literal' && typeof first.value === 'string') paths.push(first.value);
  });
  return paths;
}

function main() {
  const source = fs.readFileSync(INDEX, 'utf8');
  const ast = acorn.parse(source, { ecmaVersion: 2022, sourceType: 'script', locations: true });
  const createApp = ast.body.find((node) => node.type === 'FunctionDeclaration' && node.id && node.id.name === 'createApp');
  if (!createApp) throw new Error('createApp missing');
  const outer = new Set(['createApp']);
  for (const stmt of ast.body) {
    if (stmt.type === 'FunctionDeclaration' && stmt.id) outer.add(stmt.id.name);
    if (stmt.type === 'VariableDeclaration') {
      const names = [];
      for (const decl of stmt.declarations) bindingNames(decl.id, names);
      names.forEach((name) => outer.add(name));
    }
  }
  for (const stmt of createApp.body.body) {
    for (const name of declaredNames(stmt)) outer.add(name);
  }
  if (createApp.params) {
    for (const param of createApp.params) {
      if (param.type === 'Identifier') outer.add(param.name);
    }
  }

  const statements = createApp.body.body.map((stmt, index) => {
    const paths = routePaths(stmt);
    const domains = [...new Set(paths.map(domainForPath))];
    return {
      index,
      stmt,
      names: declaredNames(stmt),
      paths,
      domains,
      deps: referenced(stmt, outer),
    };
  });

  const routeStmts = statements.filter((row) => row.paths.length);
  const unknown = routeStmts.filter((row) => row.domains.includes(null) || row.domains.length !== 1);
  if (unknown.length) {
    console.error('unclassified', unknown.map((row) => row.paths));
    process.exit(1);
  }

  const chunks = [];
  let current = null;
  for (const row of statements) {
    const domain = row.paths.length ? row.domains[0] : null;
    if (!domain) {
      current = null;
      continue;
    }
    if (!current || current.domain !== domain) {
      current = { domain, rows: [] };
      chunks.push(current);
    }
    current.rows.push(row);
  }

  const summary = chunks.map((chunk, index) => ({
    index,
    domain: chunk.domain,
    statements: chunk.rows.length,
    paths: chunk.rows.flatMap((row) => row.paths),
    names: chunk.rows.flatMap((row) => row.names),
    lines: chunk.rows.reduce((sum, row) => sum + (row.stmt.loc.end.line - row.stmt.loc.start.line + 1), 0),
  }));
  console.log(JSON.stringify(summary, null, 2));
  if (DRY) return;

  const dirFor = {
    listings: 'src/modules/listings',
    bookings: 'src/modules/bookings',
    transport: 'src/modules/transport',
    commerce: 'src/modules/commerce',
    media: 'src/modules/media',
    accounts: 'src/modules/accounts',
    entities: 'src/modules/entities',
    messages: 'src/modules/messages',
    admin_legacy: 'src/modules/admin',
    platform: 'src/modules/platform',
  };
  const counts = {};
  const replacements = [];
  for (const chunk of chunks) {
    counts[chunk.domain] = (counts[chunk.domain] || 0) + 1;
    const n = counts[chunk.domain];
    const fn = `register${chunk.domain[0].toUpperCase()}${chunk.domain.slice(1)}Routes${n}`;
    const fileRel = `${dirFor[chunk.domain]}/${chunk.domain}_routes_${n}.js`;
    const depNames = [...new Set(chunk.rows.flatMap((row) => [...row.deps]))]
      .filter((name) => name !== 'app' && !chunk.rows.some((row) => row.names.includes(name)))
      .sort();
    const body = chunk.rows.map((row) => source.slice(row.stmt.start, row.stmt.end)).join('\n\n');
    const file = `'use strict';

/**
 * HTTP routes extracted from createApp. Behavior is the previous handler body.
 * Dependencies are the createApp bindings this block closes over.
 */
function ${fn}(app, deps) {
  const { ${depNames.join(', ')} } = deps;
${body}
}

module.exports = { ${fn} };
`;
    const abs = path.join(ROOT, fileRel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, file);
    const call = `  require('./${fileRel}').${fn}(app, { ${depNames.join(', ')} });`;
    replacements.push({
      start: chunk.rows[0].stmt.start,
      end: chunk.rows[chunk.rows.length - 1].stmt.end,
      call,
    });
  }
  replacements.sort((a, b) => b.start - a.start);
  let next = source;
  for (const item of replacements) {
    next = `${next.slice(0, item.start)}${item.call}${next.slice(item.end)}`;
  }
  fs.writeFileSync(INDEX, next);
  console.log('wrote', replacements.length, 'chunks');
}

main();
