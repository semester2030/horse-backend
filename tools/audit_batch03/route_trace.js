'use strict';

const fs = require('fs');
const path = require('path');

const SKIP_CALLS = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'function', 'async', 'return', 'throw', 'new',
  'requireAdminAuth', 'requirePerm', 'requireSessionUser', 'requireSchedulerOrAdmin',
  'requireHarajAuctioneer', 'auth', 'sendAuctionError', 'audioError', 'res', 'req',
  'console', 'JSON', 'Object', 'String', 'Number', 'Boolean', 'Math', 'Date', 'Array',
  'Error', 'logAudit', 'rejectClientActor', 'assertUuid', 'harajActor', 'adminActor',
  'Promise', 'setTimeout', 'clearTimeout', 'Buffer', 'parseInt', 'parseFloat',
]);

function loadAliases(source) {
  const aliases = new Map();
  const destructure = /(?:const|let)\s*\{([^}]+)\}\s*=\s*require\((['"])([^'"]+)\2\)/g;
  let match = destructure.exec(source);
  while (match) {
    for (const part of match[1].split(',')) {
      const name = part.split(':').pop().trim();
      if (name) aliases.set(name, match[3]);
    }
    match = destructure.exec(source);
  }
  const named = /(?:const|let)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*require\((['"])([^'"]+)\2\)/g;
  match = named.exec(source);
  while (match) {
    aliases.set(match[1], match[3]);
    match = named.exec(source);
  }
  return aliases;
}

function handlerBody(source, line) {
  const lines = source.split('\n');
  const start = Math.max(0, line - 1);
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^\s*(router|adminRouter)\.(get|post|patch|put|delete)\(/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join('\n');
}

function sqlTables(body) {
  const tables = [];
  const sql = String(body || '').matchAll(/\b(?:FROM|INTO|UPDATE|JOIN)\s+([a-z_][a-z0-9_]*)/gi);
  for (const item of sql) tables.push(item[1]);
  return [...new Set(tables)];
}

function serviceSource(file) {
  const routesDir = path.join(__dirname, '../../auctions');
  const base = path.resolve(routesDir, file);
  const candidates = [base, `${base}.js`, path.join(base, 'index.js')];
  const abs = candidates.find((item) => fs.existsSync(item) && fs.statSync(item).isFile());
  if (!abs) return null;
  return { abs, source: fs.readFileSync(abs, 'utf8') };
}

function functionDeclared(source, name) {
  const decl = new RegExp(`(?:async\\s+)?function\\s+${name}\\b|\\b${name}\\s*[:=]\\s*(?:async\\s*)?(?:function\\b|\\()`);
  return decl.test(source);
}

function functionSlice(source, name) {
  const patterns = [
    new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`),
    new RegExp(`\\b${name}\\s*[:=]\\s*async\\s*(?:function\\s*)?\\(`),
    new RegExp(`\\b${name}\\s*[:=]\\s*function\\s*\\(`),
  ];
  let start = -1;
  let paren = -1;
  for (const pattern of patterns) {
    const found = pattern.exec(source);
    if (!found) continue;
    start = found.index;
    paren = source.indexOf('(', found.index);
    break;
  }
  if (start < 0 || paren < 0) return '';
  let depth = 0;
  let paramsEnd = -1;
  for (let i = paren; i < source.length; i += 1) {
    if (source[i] === '(') depth += 1;
    else if (source[i] === ')') {
      depth -= 1;
      if (depth === 0) {
        paramsEnd = i;
        break;
      }
    }
  }
  if (paramsEnd < 0) return '';
  const afterParams = source.slice(paramsEnd + 1);
  const arrow = afterParams.match(/^\s*=>/);
  const searchFrom = arrow ? paramsEnd + 1 + arrow[0].length : paramsEnd + 1;
  const brace = source.indexOf('{', searchFrom);
  if (brace < 0 || brace - searchFrom > 40) return '';
  depth = 0;
  for (let i = brace; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  return '';
}

function sliceIsImplementation(slice) {
  if (!slice || !String(slice).trim().endsWith('}')) return false;
  return /\b(return|await|throw|if|const|let|var|try)\b/.test(slice);
}

function callsIn(body, aliases) {
  const found = [];
  const dotted = /([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_]*)/g;
  let match = dotted.exec(body);
  while (match) {
    if (aliases.has(match[1]) && !SKIP_CALLS.has(match[2])) {
      found.push({ file: aliases.get(match[1]), fn: match[2], call: `${match[1]}.${match[2]}` });
    }
    match = dotted.exec(body);
  }
  const bare = /(?<![.\w])([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
  match = bare.exec(body);
  while (match) {
    const name = match[1];
    if (!SKIP_CALLS.has(name) && name !== 'withTransaction' && aliases.has(name)) {
      found.push({ file: aliases.get(name), fn: name, call: name });
    }
    match = bare.exec(body);
  }
  return { found, tables: sqlTables(body) };
}

function buildReview(route, source) {
  const body = handlerBody(source, route.registrationLine);
  const aliases = loadAliases(source);
  const { found, tables } = callsIn(body, aliases);
  const unique = [];
  const seen = new Set();
  const resolved = [];
  for (const call of found) {
    const key = `${call.file}:${call.fn}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const loaded = serviceSource(call.file);
    const declared = loaded ? functionDeclared(loaded.source, call.fn) : false;
    const slice = declared ? functionSlice(loaded.source, call.fn) : '';
    const implemented = sliceIsImplementation(slice);
    const serviceTables = sqlTables(slice);
    unique.push({ ...call, declared, implemented, serviceTables });
    if (implemented) resolved.push({ ...call, serviceTables, txn: /client\.query|withTransaction/.test(slice) });
    if (unique.length >= 8) break;
  }
  const txn = /withTransaction\s*\(/.test(body) || resolved.some((item) => item.txn);
  const perm = (body.match(/requirePerm\(\s*['"]([^'"]+)['"]/) || [])[1] || null;
  const admin = route.admin === true;
  const permissionReason = admin
    ? `التسجيل في auctions/routes.js:${route.registrationLine} على adminRouter. الوسيط requireAdminAuth${perm ? ` وصلاحية ${perm}` : ''}. المسار ليس وسيط جلسة المستخدم العام.`
    : (route.permission === 'عام'
      ? `التسجيل في auctions/routes.js:${route.registrationLine}. المعالج لا يطلب requireSessionUser.`
      : `التسجيل في auctions/routes.js:${route.registrationLine}. الوسيط requireSessionUser يربط المستخدم، وعزل المالك أو الدور يُطلب على هذا المسار.`);
  const operation = resolved[0];
  const tableList = [...new Set([...(operation ? operation.serviceTables : []), ...tables])];
  const inlineContract = /PRE_AUDIO_CONTRACT|getReadiness|recentLogs/.test(body);
  const serviceResolved = resolved.length > 0 || tableList.length > 0 || inlineContract;
  const storageReason = operation
    ? `التنفيذ في ${operation.file} الدالة ${operation.fn}${operation.txn || txn ? ' داخل معاملة PostgreSQL' : ''}${tableList.length ? ` والجداول ${tableList.slice(0, 4).join('، ')}` : ''}.`
    : (tableList.length
      ? `قراءة أو كتابة PostgreSQL للجداول ${tableList.slice(0, 4).join('، ')} من جسم المعالج.`
      : (inlineContract
        ? 'المعالج ينفّذ عقدًا محليًا ظاهرًا في جسمه دون خدمة منفصلة.'
        : 'لم يُقرأ تنفيذ الخدمة من ملفها. نجاح الاختبارات لا يُكمل المراجعة.'));
  return {
    traceReady: serviceResolved,
    serviceResolved,
    executionTrace: [
      `registration auctions/routes.js:${route.registrationLine} ${route.method} ${route.path}`,
      `handler auctions/routes.js:${route.registrationLine}`,
      ...unique.filter((call) => call.declared).map((call) => `service ${call.file}:${call.fn}`),
      txn ? 'storage withTransaction' : 'storage handler',
    ],
    permissionReason,
    storageReason,
  };
}

module.exports = { buildReview, handlerBody, loadAliases, functionSlice, sliceIsImplementation };
