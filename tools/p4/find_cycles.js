'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');
const SKIP_DIR = new Set(['node_modules', 'evidence', 'coverage', '.git', 'data', 'public']);

function walk(dir, out) {
  for (const name of fs.readdirSync(dir)) {
    if (SKIP_DIR.has(name)) continue;
    const full = path.join(dir, name);
    const stat = fs.statSync(full);
    if (stat.isDirectory()) walk(full, out);
    else if (name.endsWith('.js') && !name.endsWith('.test.js')) out.push(full);
  }
}

function resolveRequire(fromFile, spec) {
  if (!spec.startsWith('.')) return null;
  const base = path.resolve(path.dirname(fromFile), spec);
  const candidates = [base, `${base}.js`, path.join(base, 'index.js')];
  return candidates.find((item) => fs.existsSync(item) && fs.statSync(item).isFile()) || null;
}

function isIdentChar(ch) {
  return Boolean(ch) && /[A-Za-z0-9_$]/.test(ch);
}

/** require() calls that execute from this file. Skips strings, comments, and templates. */
function codeLiteralRequires(text) {
  const specs = [];
  let i = 0;
  const n = text.length;
  let state = 'code';
  while (i < n) {
    const c = text[i];
    if (state === 'code') {
      if (c === '/' && text[i + 1] === '/') { state = 'line'; i += 2; continue; }
      if (c === '/' && text[i + 1] === '*') { state = 'block'; i += 2; continue; }
      if (c === "'") { state = 'sq'; i += 1; continue; }
      if (c === '"') { state = 'dq'; i += 1; continue; }
      if (c === '`') { state = 'bt'; i += 1; continue; }
      if (text.startsWith('require', i) && !isIdentChar(text[i - 1]) && !isIdentChar(text[i + 7])) {
        let j = i + 7;
        while (j < n && /\s/.test(text[j])) j += 1;
        if (text[j] !== '(') { i += 1; continue; }
        j += 1;
        while (j < n && /\s/.test(text[j])) j += 1;
        const q = text[j];
        if (q !== "'" && q !== '"') { i += 1; continue; }
        const start = j + 1;
        const end = text.indexOf(q, start);
        if (end < 0) break;
        specs.push({
          spec: text.slice(start, end),
          line: text.slice(0, i).split('\n').length,
        });
        i = end + 1;
        continue;
      }
      i += 1;
    } else if (state === 'line') {
      if (c === '\n') state = 'code';
      i += 1;
    } else if (state === 'block') {
      if (c === '*' && text[i + 1] === '/') { state = 'code'; i += 2; continue; }
      i += 1;
    } else if (state === 'sq' || state === 'dq' || state === 'bt') {
      if (c === '\\') { i += 2; continue; }
      const quote = state === 'sq' ? "'" : state === 'dq' ? '"' : '`';
      if (c === quote) state = 'code';
      i += 1;
    }
  }
  return specs;
}

const files = [];
walk(ROOT, files);
const graph = new Map();
const unresolved = [];
for (const file of files) {
  const text = fs.readFileSync(file, 'utf8');
  const deps = new Set();
  for (const call of codeLiteralRequires(text)) {
    if (!call.spec.startsWith('.')) continue;
    const resolved = resolveRequire(file, call.spec);
    if (resolved) deps.add(resolved);
    else {
      unresolved.push({
        file: path.relative(ROOT, file),
        line: call.line,
        spec: call.spec,
      });
    }
  }
  graph.set(file, deps);
}

const cycles = [];
const stack = [];
const color = new Map();
function dfs(node) {
  color.set(node, 1);
  stack.push(node);
  for (const next of graph.get(node) || []) {
    if (!graph.has(next)) continue;
    const state = color.get(next) || 0;
    if (state === 1) {
      const at = stack.indexOf(next);
      cycles.push(stack.slice(at).map((item) => path.relative(ROOT, item)));
    } else if (state === 0) dfs(next);
  }
  stack.pop();
  color.set(node, 2);
}
for (const file of graph.keys()) {
  if (!color.get(file)) dfs(file);
}

const unique = [];
const seen = new Set();
for (const cycle of cycles) {
  const key = [...cycle].sort().join('|');
  if (seen.has(key)) continue;
  seen.add(key);
  unique.push(cycle);
}
const out = {
  scannedFiles: files.length,
  cycleCount: unique.length,
  cycles: unique,
  unresolvedCount: unresolved.length,
  unresolved,
  limit: 'Fails when a relative require() in executable code does not resolve to a file. Strings, comments, and template text are not requires. Dynamic require() is not resolved and is not treated as success.',
};
fs.mkdirSync(path.join(ROOT, 'evidence/p4'), { recursive: true });
fs.writeFileSync(path.join(ROOT, 'evidence/p4/cycles.json'), JSON.stringify(out, null, 2));
console.log(JSON.stringify({
  scannedFiles: files.length,
  cycleCount: unique.length,
  unresolvedCount: unresolved.length,
  unresolved: unresolved.slice(0, 40),
}, null, 2));
if (unresolved.length || unique.length) process.exit(1);
