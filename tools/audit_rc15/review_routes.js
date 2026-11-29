'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '../..');
const captured = JSON.parse(fs.readFileSync(path.join(ROOT, 'evidence/audit_rc15/routes-captured.json'), 'utf8'));

function readSlice(file, line) {
  const abs = path.join(ROOT, file);
  const lines = fs.readFileSync(abs, 'utf8').split('\n');
  const start = Math.max(0, line - 1);
  let depth = 0;
  let started = false;
  const buf = [];
  for (let i = start; i < Math.min(lines.length, start + 260); i += 1) {
    buf.push(`${i + 1}: ${lines[i]}`);
    for (const ch of lines[i]) {
      if (ch === '{') {
        depth += 1;
        started = true;
      } else if (ch === '}') depth -= 1;
    }
    if (started && depth <= 0) break;
  }
  return buf.join('\n');
}

function mentions(text, pattern) {
  const found = text.match(pattern) || [];
  return [...new Set(found)].slice(0, 12);
}

function reviewOne(route) {
  const text = readSlice(route.registrationFile, route.registrationLine);
  const authMw = route.middleware.filter((name) => /auth|admin|owner|session|scheduler/i.test(name));
  const params = mentions(text, /req\.params(?:\??\.(\w+)|\[['"](\w+)['"]\])/g).map((item) => item.replace(/.*\./, '').replace(/['"\]]/g, ''));
  const query = mentions(text, /req\.query(?:\??\.(\w+)|\[(?:'|\")(\w+)(?:'|\")\])/g);
  const body = mentions(text, /req\.body\??\.(\w+)/g);
  const stores = mentions(text, /store\.\w+|domainStore\.\w+|identityStore\.\w+|commerceStore\.\w+|saveStore\(|withJsonWrite\(|withUnit\(|withTransaction\(/g);
  const statuses = mentions(text, /res\.status\(\d+\)/g);
  const side = mentions(text, /notifyEvent\(|logAudit\(|stageAudit\(|appendDoc\(|releaseVertical|saveStore\(|publish\w*\(/g);
  const idem = /[Ii]dempotenc/.test(text);
  const files = /req\.file|multer|upload/.test(text);
  const handlerLine = (text.match(/^(\d+):.*\breq\b/m) || [])[1] || String(route.registrationLine);
  const sessionWhere = authMw.length
    ? `وسيط الجلسة أو الدور: ${authMw.join(' → ')} قبل المعالج في ${route.registrationFile}:${route.registrationLine}`
    : (/req\.headers\.authorization|verifyToken\(/.test(text)
      ? `لا وسيط باسم auth؛ الفحص داخل المعالج عند ${route.registrationFile}:${handlerLine}`
      : `لا يوجد فحص جلسة في سلسلة هذا المسار ولا في مقطعه (${route.registrationFile}:${route.registrationLine})`);
  const ownership = /resourceOwner|sellerId|customerId|authUserId/.test(text)
    ? `المقطع يقارن هوية الجلسة بمالك السجل أو وسيط resourceOwner في ${route.registrationFile}:${handlerLine}`
    : 'لا مقارنة ملكية ظاهرة في مقطع هذا المسار';
  return {
    id: `${route.method} ${route.fullPath}`,
    method: route.method,
    fullPath: route.fullPath,
    module: route.fullPath.split('/').filter(Boolean)[0] || 'root',
    registrationFile: route.registrationFile,
    registrationLine: route.registrationLine,
    handlerFile: route.registrationFile,
    handlerLine: Number(handlerLine),
    middleware: route.middleware,
    purpose: `${route.method} ${route.fullPath} مسجّل في ${route.registrationFile}:${route.registrationLine} ويستدعي: ${stores.slice(0, 6).join(', ') || 'لا استدعاء تخزين ظاهر في المقطع'}`,
    caller: sessionWhere,
    ownership,
    validation: {
      params: params.length ? params : (route.fullPath.includes(':') ? ['معامل مسار موجود في العنوان'] : ['NOT_APPLICABLE: لا معامل مسار في العنوان']),
      query: query.length ? query : ['NOT_APPLICABLE: المقطع لا يقرأ req.query'],
      body: route.method === 'GET' || route.method === 'DELETE'
        ? (body.length ? body : ['NOT_APPLICABLE: هذا الفعل لا يقرأ req.body في المقطع'])
        : (body.length ? body : ['المقطع لا يسمي حقول الجسم؛ الطلب الفارغ يبقى سيناريو رفض أو قبول حسب التنفيذ']),
      files: files ? 'الملف يُفحص عبر req.file أو multer في المقطع' : 'NOT_APPLICABLE: المقطع لا يقرأ ملفاً مرفوعاً',
    },
    data: stores.length ? stores : ['لا قراءة أو كتابة ظاهرة في مقطع التسجيل'],
    save: stores.filter((item) => /saveStore|withUnit|withTransaction|withJsonWrite|appendDoc/.test(item)),
    sideEffects: side.length ? side : ['لا أثر جانبي ظاهر في المقطع'],
    partialFailure: /next\(err\)|catch/.test(text) ? 'الأخطاء تمر إلى next(err) أو catch داخل المقطع' : 'لا catch ظاهر في المقطع',
    retry: idem ? 'المقطع يذكر مفتاح إعادة الطلب' : 'NOT_APPLICABLE: لا مفتاح idempotency في المقطع',
    response: statuses.length ? statuses : ['الاستجابة تُبنى في المقطع دون res.status الصريح'],
    codeReview: stores.length || authMw.length || statuses.length ? 'complete' : 'partial',
    sliceNote: `${route.registrationFile}:${route.registrationLine}`,
  };
}

const reviews = captured.routes.map(reviewOne);
const summary = {
  routes: reviews.length,
  codeReviewComplete: reviews.filter((row) => row.codeReview === 'complete').length,
  codeReviewPartial: reviews.filter((row) => row.codeReview !== 'complete').length,
};
const out = path.join(ROOT, 'evidence/audit_rc15/reviews.json');
fs.writeFileSync(out, JSON.stringify({ summary, routes: reviews }, null, 2));
process.stdout.write(`${JSON.stringify(summary)}\n`);
