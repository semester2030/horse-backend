'use strict';

const fs = require('fs');
const path = require('path');
const acorn = require('/tmp/p4-acorn/node_modules/acorn');

const ROOT = path.resolve(__dirname, '../..');
const FILE = path.join(ROOT, 'admin/routes.js');
const DRY = process.argv.includes('--dry');
const BUILTINS = new Set('Object Array String Number Boolean Symbol BigInt Date Math JSON Promise Map Set WeakMap WeakSet Error TypeError RangeError SyntaxError ReferenceError RegExp parseInt parseFloat isNaN isFinite NaN Infinity undefined encodeURIComponent decodeURIComponent encodeURI decodeURI setTimeout clearTimeout setInterval clearInterval Buffer URL URLSearchParams console process require module exports __dirname __filename global Intl'.split(/\s+/));

function domainForPath(routePath) {
  if (routePath.startsWith('/auth')) return 'auth';
  if (routePath.startsWith('/dashboard')) return 'dashboard';
  if (routePath.startsWith('/users') || routePath.startsWith('/verifications')) return 'users';
  if (routePath.startsWith('/catalog')) return 'catalog';
  if (routePath.startsWith('/listings')) return 'listings';
  if (routePath.startsWith('/videos')) return 'videos';
  if (routePath.startsWith('/orders')) return 'orders';
  if (routePath.startsWith('/bookings') || routePath.startsWith('/trips')) return 'bookings';
  if (routePath.startsWith('/analytics') || routePath.startsWith('/audit') || routePath.startsWith('/metrics') || routePath.startsWith('/reports') || routePath.startsWith('/data')) return 'ops';
  if (routePath.startsWith('/team')) return 'team';
  if (routePath.startsWith('/content-reports')) return 'moderation';
  if (routePath.startsWith('/experts') || routePath.startsWith('/expert')) return 'experts';
  if (routePath.startsWith('/professional-entities')) return 'entities';
  return null;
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

function referenced(stmt, outer) {
  const deps = new Set();
  function visit(node, parent, key) {
    if (!node || typeof node.type !== 'string') return;
    if (node.type === 'Identifier') {
      const skip = (parent && parent.type === 'MemberExpression' && key === 'property' && !parent.computed)
        || (parent && parent.type === 'Property' && key === 'key' && !parent.computed)
        || (parent && (parent.type === 'FunctionDeclaration' || parent.type === 'FunctionExpression' || parent.type === 'ClassDeclaration') && key === 'id')
        || (parent && parent.type === 'VariableDeclarator' && key === 'id');
      if (!skip && outer.has(node.name) && !BUILTINS.has(node.name)) deps.add(node.name);
    }
    for (const childKey of Object.keys(node)) {
      if (['type', 'start', 'end', 'loc', 'range'].includes(childKey)) continue;
      const value = node[childKey];
      if (Array.isArray(value)) value.forEach((item) => visit(item, node, childKey));
      else if (value && typeof value.type === 'string') visit(value, node, childKey);
    }
  }
  visit(stmt, null, null);
  for (const name of declaredNames(stmt)) deps.delete(name);
  deps.delete('router');
  return deps;
}

function routePaths(stmt) {
  const paths = [];
  function visit(node) {
    if (!node || typeof node.type !== 'string') return;
    if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression' && !node.callee.computed
      && node.callee.object.type === 'Identifier' && node.callee.object.name === 'router'
      && ['get', 'post', 'patch', 'put', 'delete'].includes(node.callee.property.name)) {
      const first = node.arguments[0];
      if (first && first.type === 'Literal' && typeof first.value === 'string') paths.push(first.value);
    }
    for (const key of Object.keys(node)) {
      const value = node[key];
      if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value.type === 'string') visit(value);
    }
  }
  visit(stmt);
  return paths;
}

function main() {
  const source = fs.readFileSync(FILE, 'utf8');
  const ast = acorn.parse(source, { ecmaVersion: 2022, sourceType: 'script', locations: true });
  const fn = ast.body.find((node) => node.type === 'FunctionDeclaration' && node.id && node.id.name === 'createAdminRouter');
  if (!fn) throw new Error('createAdminRouter missing');
  const outer = new Set();
  for (const stmt of ast.body) {
    if (stmt.type === 'FunctionDeclaration' && stmt.id) outer.add(stmt.id.name);
    if (stmt.type === 'VariableDeclaration') {
      const names = [];
      for (const decl of stmt.declarations) bindingNames(decl.id, names);
      names.forEach((name) => outer.add(name));
    }
  }
  const paramNames = [];
  for (const param of fn.params) bindingNames(param, paramNames);
  paramNames.forEach((name) => outer.add(name));
  for (const stmt of fn.body.body) {
    for (const name of declaredNames(stmt)) outer.add(name);
  }
  const statements = fn.body.body.map((stmt) => {
    const paths = routePaths(stmt);
    const domains = [...new Set(paths.map(domainForPath))];
    return { stmt, paths, domains, deps: referenced(stmt, outer), names: declaredNames(stmt) };
  });
  const unknown = statements.filter((row) => row.paths.length && (row.domains.includes(null) || row.domains.length !== 1));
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
  console.log(JSON.stringify(chunks.map((chunk) => ({
    domain: chunk.domain,
    paths: chunk.rows.flatMap((row) => row.paths),
    lines: chunk.rows.reduce((sum, row) => sum + (row.stmt.loc.end.line - row.stmt.loc.start.line + 1), 0),
  })), null, 2));
  if (DRY) return;
  const counts = {};
  const replacements = [];
  for (const chunk of chunks) {
    counts[chunk.domain] = (counts[chunk.domain] || 0) + 1;
    const n = counts[chunk.domain];
    const fnName = `registerAdmin${chunk.domain[0].toUpperCase()}${chunk.domain.slice(1)}Routes${n}`;
    const depNames = [...new Set(chunk.rows.flatMap((row) => [...row.deps]))].filter((name) => name !== 'router').sort();
    const body = chunk.rows.map((row) => source.slice(row.stmt.start, row.stmt.end)).join('\n\n');
    const text = `'use strict';

function ${fnName}(router, deps) {
  const { ${depNames.join(', ')} } = deps;
${body}
}

module.exports = { ${fnName} };
`;
    const rel = `areas/${chunk.domain}_routes_${n}.js`;
    const abs = path.join(ROOT, 'admin', rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
    replacements.push({
      start: chunk.rows[0].stmt.start,
      end: chunk.rows[chunk.rows.length - 1].stmt.end,
      call: `  require('./${rel}').${fnName}(router, { ${depNames.join(', ')} });`,
    });
  }
  replacements.sort((a, b) => b.start - a.start);
  let next = source;
  for (const item of replacements) next = `${next.slice(0, item.start)}${item.call}${next.slice(item.end)}`;
  fs.writeFileSync(FILE, next);
  console.log('wrote', replacements.length);
}

main();
