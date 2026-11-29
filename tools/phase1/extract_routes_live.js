#!/usr/bin/env node
/**
 * Live Express route inventory from current backend source.
 *
 * Distinguishes Express registrations from Map/header getters such as
 * req.get('…'), checkoutAttempts.get(…), searchParams.get(…).
 *
 * Identity: file::receiver::method::mountContext::path
 * fullPath is set only when the mount chain is resolved; otherwise
 * fullPathStatus=UNRESOLVED and fullPath is null.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');
const OUT_DIR = path.join(ROOT, 'evidence/phase1_restructure_20261008');

const SKIP_DIR = new Set([
  'node_modules',
  'public',
  '.git',
  'data',
  'evidence',
  'coverage',
]);

/** Receivers that are never Express apps/routers */
const REJECT_RECEIVERS = new Set([
  'req',
  'res',
  'request',
  'response',
  'headers',
  'searchparams',
  'searchParams',
  'url',
  'u',
  'map',
  'm',
  'cache',
  'store',
  'checkoutattempts',
  'cartmutations',
  'idempotencykeys',
  'accesstokens',
  'refreshtokens',
  'users',
  'horses',
  'bookings',
  'params',
  'query',
  'process',
  'env',
  'fs',
  'path',
  'crypto',
  'redis',
  'client',
  'pool',
  'db',
]);

const EXPRESS_RECEIVER_HINT =
  /^(app|router|r|adminRouter|api|v1|v2|publicRouter|authRouter|harajRouter)$/i;

/** Inventory / packaging helpers — not runtime HTTP surface */
function isInventoryTool(rel) {
  const norm = rel.replace(/\\/g, '/');
  if (norm.startsWith('tools/phase1/extract_routes')) return true;
  if (norm.startsWith('tools/phase1/package_')) return true;
  if (norm.startsWith('tools/phase1/transform_')) return true;
  return false;
}

function walk(dir, acc = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIR.has(ent.name)) continue;
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(p, acc);
    else if (ent.isFile() && ent.name.endsWith('.js')) acc.push(p);
  }
  return acc;
}

function classifyFile(rel) {
  if (isInventoryTool(rel)) return 'inventory_tool';
  if (rel.includes(`${path.sep}scripts${path.sep}`) || rel.startsWith('scripts/')) {
    return 'script';
  }
  if (rel.endsWith('.test.js')) return 'test';
  if (rel.includes(`${path.sep}migrations${path.sep}`)) return 'migration_adjacent';
  return 'runtime';
}

function lineOf(text, index) {
  return text.slice(0, index).split('\n').length;
}

/**
 * Blank out comments (keep newlines). Does NOT remove string literals that
 * carry real route paths — inventory tools with example snippets are excluded
 * via isInventoryTool instead.
 */
/** True when index sits inside a ' " or ` string literal (comments already stripped). */
function isInsideStringLiteral(src, index) {
  let i = 0;
  let quote = null;
  while (i < index) {
    const c = src[i];
    if (quote) {
      if (c === '\\') {
        i += 2;
        continue;
      }
      if (c === quote) {
        quote = null;
        i += 1;
        continue;
      }
      if (c === '\n' && quote !== '`') {
        quote = null;
        i += 1;
        continue;
      }
      i += 1;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      quote = c;
      i += 1;
      continue;
    }
    i += 1;
  }
  return quote != null;
}

function stripComments(src) {
  let out = '';
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    const next = src[i + 1];
    if (c === "'" || c === '"' || c === '`') {
      const quote = c;
      out += c;
      i += 1;
      while (i < n) {
        out += src[i];
        if (src[i] === '\\' && i + 1 < n) {
          out += src[i + 1];
          i += 2;
          continue;
        }
        if (src[i] === quote) {
          i += 1;
          break;
        }
        if (src[i] === '\n' && quote !== '`') {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (c === '/' && next === '/') {
      out += '  ';
      i += 2;
      while (i < n && src[i] !== '\n') {
        out += ' ';
        i += 1;
      }
      continue;
    }
    if (c === '/' && next === '*') {
      out += '  ';
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
        out += src[i] === '\n' ? '\n' : ' ';
        i += 1;
      }
      if (i < n) {
        out += '  ';
        i += 2;
      }
      continue;
    }
    out += c;
    i += 1;
  }
  return out;
}

/**
 * Match only call forms: receiver.method('path' or "path" or `path`
 * where method is an Express verb and receiver is not a rejected getter host.
 */
const ROUTE_RE =
  /\b([A-Za-z_$][\w$]*)\s*\.\s*(get|post|put|patch|delete|use|all)\s*\(\s*(['"`])([^'"`]+)\3/g;

const USE_ROUTER_RE =
  /\b([A-Za-z_$][\w$]*)\s*\.\s*use\s*\(\s*(['"`])([^'"`]+)\2\s*,\s*([A-Za-z_$][\w$]*)/g;

const ROUTER_CREATE_RE =
  /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*express\s*\.\s*Router\s*\(/g;

function isExpressLikeReceiver(name, routerNames) {
  if (!name) return false;
  const lower = name.toLowerCase();
  if (REJECT_RECEIVERS.has(lower) || REJECT_RECEIVERS.has(name)) return false;
  if (EXPRESS_RECEIVER_HINT.test(name)) return true;
  if (routerNames.has(name)) return true;
  // Heuristic: *Router / *router / *App suffix
  if (/Router$/i.test(name) || /router$/i.test(name) || name === 'app') return true;
  return false;
}

function extractFromFile(abs, rel, kind) {
  const raw = fs.readFileSync(abs, 'utf8');
  const text = stripComments(raw);
  const testFile = kind === 'test';
  const routerNames = new Set();
  let cm;
  const createRe = new RegExp(ROUTER_CREATE_RE.source, 'g');
  while ((cm = createRe.exec(text))) {
    routerNames.add(cm[1]);
  }

  /** mountPrefix by receiver name within file (best-effort) */
  const mounts = new Map(); // receiver -> [{ parent, prefix }]
  const useRe = new RegExp(USE_ROUTER_RE.source, 'g');
  while ((cm = useRe.exec(text))) {
    const parent = cm[1];
    const prefix = cm[3];
    const child = cm[4];
    if (!isExpressLikeReceiver(parent, routerNames)) continue;
    if (!mounts.has(child)) mounts.set(child, []);
    mounts.get(child).push({ parent, prefix, line: lineOf(text, cm.index) });
    routerNames.add(child);
  }

  const rows = [];
  const re = new RegExp(ROUTE_RE.source, 'g');
  let m;
  while ((m = re.exec(text))) {
    const receiver = m[1];
    const method = String(m[2]).toUpperCase();
    const routePath = m[4];
    if (isInsideStringLiteral(text, m.index)) {
      continue;
    }
    if (!isExpressLikeReceiver(receiver, routerNames)) {
      continue;
    }
    // Reject paths that look like header names mistakenly captured
    if (/^(idempotency-key|x-haraj-|authorization|content-type)/i.test(routePath)) {
      continue;
    }

    const isUse = method === 'USE';
    const mountInfo = mounts.get(receiver) || [];
    let fullPath = null;
    let fullPathStatus = 'UNRESOLVED';
    let mountPrefix = '';
    let mountContext = 'local';

    if (receiver === 'app' || (mountInfo.length === 0 && EXPRESS_RECEIVER_HINT.test(receiver))) {
      if (receiver === 'app') {
        fullPath = routePath.startsWith('/') ? routePath : `/${routePath}`;
        fullPathStatus = 'RESOLVED';
        mountContext = 'app-root';
      } else if (mountInfo.length === 1) {
        mountPrefix = mountInfo[0].prefix;
        const joined = `${mountPrefix.replace(/\/$/, '')}/${routePath.replace(/^\//, '')}`;
        fullPath = joined.startsWith('/') ? joined : `/${joined}`;
        fullPathStatus = 'RESOLVED';
        mountContext = `${mountInfo[0].parent}@${mountPrefix}`;
      } else if (mountInfo.length > 1) {
        fullPathStatus = 'AMBIGUOUS_MOUNT';
        mountContext = mountInfo.map((x) => `${x.parent}@${x.prefix}`).join('|');
        mountPrefix = mountInfo.map((x) => x.prefix).join('|');
      } else {
        fullPathStatus = 'LOCAL_UNMOUNTED';
        mountContext = `receiver:${receiver}`;
      }
    } else if (mountInfo.length === 1) {
      mountPrefix = mountInfo[0].prefix;
      const joined = `${mountPrefix.replace(/\/$/, '')}/${routePath.replace(/^\//, '')}`;
      fullPath = joined.startsWith('/') ? joined : `/${joined}`;
      fullPathStatus = mountInfo[0].parent === 'app' ? 'RESOLVED' : 'PARTIAL_MOUNT';
      mountContext = `${mountInfo[0].parent}@${mountPrefix}`;
    } else if (mountInfo.length > 1) {
      fullPathStatus = 'AMBIGUOUS_MOUNT';
      mountContext = mountInfo.map((x) => `${x.parent}@${x.prefix}`).join('|');
    } else {
      fullPathStatus = 'LOCAL_UNMOUNTED';
      mountContext = `receiver:${receiver}`;
    }

    rows.push({
      id: `${rel}::${receiver}::${method}::${mountContext}::${routePath}`,
      file: rel,
      receiver,
      method,
      path: routePath,
      mountPrefix,
      mountContext,
      fullPath,
      fullPathStatus,
      catalog: testFile ? 'TEST_REG' : isUse ? 'USE_MOUNT' : 'HTTP',
      auth: 'UNKNOWN',
      ownership: 'UNKNOWN',
      validation: 'UNKNOWN',
      storage: rel.startsWith('auctions/') ? 'postgres(auctions)' : 'UNKNOWN',
      sourceLine: lineOf(text, m.index),
      notes:
        fullPathStatus === 'RESOLVED'
          ? 'Express registration; middleware chain not fully resolved'
          : `Express-like registration; fullPath ${fullPathStatus}`,
    });
  }
  return rows;
}

function loadSelfCheckSamples() {
  const p = path.join(__dirname, 'extract_routes_selfcheck_samples.json');
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function selfCheckFalsePositives() {
  // Samples live in JSON so this tool's source is never counted as HTTP routes.
  const samples = loadSelfCheckSamples();
  const tmpRoot = fs.mkdtempSync(path.join(require('os').tmpdir(), 'route-extract-'));
  const results = [];
  for (let i = 0; i < samples.length; i++) {
    const f = path.join(tmpRoot, `s${i}.js`);
    fs.writeFileSync(f, samples[i].text);
    const rows = extractFromFile(f, `s${i}.js`, 'runtime');
    const ok = rows.length === samples[i].expect;
    results.push({
      sample: samples[i].text,
      expect: samples[i].expect,
      got: rows.length,
      ok,
    });
  }
  // Also prove the extractor file itself contributes zero HTTP rows.
  const selfRel = path.relative(ROOT, __filename).replace(/\\/g, '/');
  const selfKind = classifyFile(selfRel);
  const selfRows =
    selfKind === 'inventory_tool' ? [] : extractFromFile(__filename, selfRel, selfKind);
  results.push({
    sample: `inventory_tool_skip:${selfRel}`,
    expect: 0,
    got: selfRows.length,
    ok: selfKind === 'inventory_tool' && selfRows.length === 0,
  });
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  return results;
}

function runInventory() {
  const rows = [];
  const files = walk(ROOT);
  const inventory = {
    runtime: [],
    test: [],
    script: [],
    inventory_tool: [],
    other: [],
  };

  for (const abs of files) {
    const rel = path.relative(ROOT, abs).replace(/\\/g, '/');
    const kind = classifyFile(rel);
    if (kind === 'runtime') inventory.runtime.push(rel);
    else if (kind === 'test') inventory.test.push(rel);
    else if (kind === 'script') inventory.script.push(rel);
    else if (kind === 'inventory_tool') inventory.inventory_tool.push(rel);
    else inventory.other.push(rel);

    if (kind === 'script' || kind === 'inventory_tool') continue;
    try {
      rows.push(...extractFromFile(abs, rel, kind));
    } catch (e) {
      console.error('extract fail', rel, e.message);
    }
  }

  const migrations = [];
  const migDir = path.join(ROOT, 'auctions/migrations');
  if (fs.existsSync(migDir)) {
    for (const f of fs.readdirSync(migDir)) {
      if (f.endsWith('.sql')) migrations.push(`auctions/migrations/${f}`);
    }
  }

  const falsePositiveChecks = selfCheckFalsePositives();
  const fpOk = falsePositiveChecks.every((x) => x.ok);

  const httpRows = rows.filter((r) => r.catalog === 'HTTP');
  const resolvedHttp = httpRows.filter((r) => r.fullPathStatus === 'RESOLVED');
  const unresolvedHttp = httpRows.filter((r) => r.fullPathStatus !== 'RESOLVED');

  const summary = {
    extractedAt: new Date().toISOString(),
    method:
      'Regex on receiver.method(stringPath) after comment-strip; Express-like receiver allowlist; skip matches inside string literals; skip tools/phase1/extract_routes* inventory tools; reject req/Map/searchParams getters; mount composition best-effort',
    headHint: 'see PRE_CHANGE_BASELINE.txt',
    counts: {
      runtimeFiles: inventory.runtime.length,
      testFiles: inventory.test.length,
      scriptFiles: inventory.script.length,
      inventoryToolFiles: inventory.inventory_tool.length,
      migrationSql: migrations.length,
      routeRows: rows.length,
      httpNonTest: httpRows.length,
      httpResolvedFullPath: resolvedHttp.length,
      httpUnresolvedFullPath: unresolvedHttp.length,
      useMounts: rows.filter((r) => r.catalog === 'USE_MOUNT').length,
      testRegs: rows.filter((r) => r.catalog === 'TEST_REG').length,
    },
    falsePositiveSelfCheck: {
      ok: fpOk,
      cases: falsePositiveChecks,
    },
    limits: [
      'auth/ownership/validation remain UNKNOWN until handler inspection',
      'nested mounts beyond one level may be PARTIAL_MOUNT / LOCAL_UNMOUNTED — fullPath null when unresolved',
      'dynamic path expressions (variables/templates with ${}) are not extracted',
      'duplicate method+path across files kept as separate ids',
      'previous counts that included extract_routes_live.js self-check snippets or req.get/Map.get are not comparable without method note',
    ],
  };

  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(path.join(OUT_DIR, 'inventory_files.json'), JSON.stringify(inventory, null, 2) + '\n');
  fs.writeFileSync(path.join(OUT_DIR, 'migrations.json'), JSON.stringify(migrations, null, 2) + '\n');
  fs.writeFileSync(path.join(OUT_DIR, 'routes_live.json'), JSON.stringify(rows, null, 2) + '\n');
  fs.writeFileSync(path.join(OUT_DIR, 'routes_summary.json'), JSON.stringify(summary, null, 2) + '\n');
  console.log(JSON.stringify(summary, null, 2));
  if (!fpOk) {
    console.error('FALSE POSITIVE SELF-CHECK FAILED');
    process.exit(1);
  }
  return summary;
}

module.exports = {
  extractFromFile,
  stripComments,
  isInsideStringLiteral,
  isInventoryTool,
  classifyFile,
  selfCheckFalsePositives,
  runInventory,
};

if (require.main === module) {
  runInventory();
}
