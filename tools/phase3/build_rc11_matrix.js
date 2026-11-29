'use strict';

const fs = require('fs');
const path = require('path');

const repo = path.join(__dirname, '../../..');
const live = JSON.parse(fs.readFileSync(path.join(__dirname, '../../evidence/phase3_rc9/runtime_routes.json'), 'utf8'));
const prior = JSON.parse(fs.readFileSync(path.join(repo, 'docs/backend-development/data/rc10-routes.json'), 'utf8'));
const priorById = new Map(prior.routes.map((row) => [row.id, row]));

function moduleOf(fullPath) {
  if (fullPath === '/health') return 'health';
  if (fullPath.startsWith('/admin/')) return 'admin';
  if (fullPath.startsWith('/auth')) return 'identity';
  if (fullPath.startsWith('/trips')) return 'trips';
  if (fullPath.startsWith('/messages')) return 'messages';
  if (fullPath.startsWith('/professional-entities')) return 'entities';
  if (fullPath.startsWith('/auctions')) return 'auctions';
  const segment = fullPath.split('/').filter(Boolean)[0] || 'root';
  return segment;
}

const reviewed = {
  'GET /health': {
    auth: 'NOT_APPLICABLE: فحص حيوية بلا جلسة',
    ownership: 'N/A: لا سجل مملوك',
    validation: 'N/A: بلا params أو body',
    storage: 'قراءة حالة الاستمرارية وأحجام الذاكرة. بلا كتابة.',
    codeReview: 'CODE_REVIEWED',
    behaviorTest: 'BEHAVIOR_VERIFIED',
    evidence: 'domain_closure_rc12.pg.test.js test:a live server recovers a pending notice after a transient fault',
  },
  'GET /admin/v2/users/:id': {
    auth: 'requireAdminAuth + users:read',
    ownership: 'N/A: قراءة إدارية لمستخدم بالمعرّف، وليست ملكية المستدعي',
    validation: 'params.id مطلوب عبر loadUser. 404 إن غاب المستخدم.',
    storage: 'المستخدم من identity أو JSON. الإحصاءات من commerceStore وdomainStore أو الذاكرة.',
    codeReview: 'CODE_REVIEWED',
    behaviorTest: 'BEHAVIOR_VERIFIED',
    evidence: 'domain_closure_rc9.pg.test.js test:user detail counts come from the owning repositories',
  },
  'POST /admin/v2/users/:id/verify': {
    auth: 'requireAdminAuth + users:verify. إعادة المفتاح لا تتجاوز الصلاحية.',
    ownership: 'N/A: قرار إداري على حساب المستخدم',
    validation: 'action وnote. Idempotency-Key اختياري حتى 128. نفس المفتاح ومحتوى مختلف 409.',
    storage: 'identity: saveUser مع audit وoutbox وidempotency في معاملة واحدة. JSON: saveStore ثم logAudit.',
    codeReview: 'CODE_REVIEWED',
    behaviorTest: 'BEHAVIOR_VERIFIED',
    evidence: 'domain_closure_rc12.pg.test.js test:an unchanged verification still stores its idempotency key',
  },
  'GET /admin/v2/audit': {
    auth: 'requireAdminAuth + audit:read',
    ownership: 'N/A: سجل تدقيق إداري',
    validation: 'ترقيم page وlimit',
    storage: 'domain_audit_events أو قائمة JSON بعد إعادة التحميل',
    codeReview: 'CODE_REVIEWED',
    behaviorTest: 'BEHAVIOR_VERIFIED',
    evidence: 'domain_closure_rc11.pg.test.js test:json verification keeps an audit for every transition',
  },
  'DELETE /admin/v2/catalog/:id': {
    auth: 'requireAdminAuth + catalog:moderate',
    ownership: 'N/A: حذف إداري',
    validation: 'params.id. التدقيق بمعرّف ثابت للحذف نفسه.',
    storage: 'commerceStore.deleteCatalogItem ثم domain audit. العلامة delivered بعد كتابة الوجهة.',
    codeReview: 'CODE_REVIEWED',
    behaviorTest: 'BEHAVIOR_VERIFIED',
    evidence: 'domain_closure_rc9.pg.test.js test:audit outbox stays pending until the destination row exists',
  },
  'GET /admin/v2/listings': {
    auth: 'requireAdminAuth + content:read',
    ownership: 'N/A: قائمة إدارية',
    validation: 'query species وcity وneighborhood وq وpage وlimit',
    storage: 'domainStore.readMap horses أو الذاكرة. بلا كتابة.',
    codeReview: 'CODE_REVIEWED',
    behaviorTest: 'BEHAVIOR_VERIFIED',
    evidence: 'domain_closure_rc11.pg.test.js test:badge and expert audits keep every distinct change',
  },
  'PATCH /admin/v2/listings/:id/moderate': {
    auth: 'requireAdminAuth + content:moderate',
    ownership: 'N/A: إشراف إداري على الإعلان',
    validation: 'body status وhidden. 404 إن غاب الإعلان.',
    storage: 'withUnit horses وتدقيق appendDoc في المعاملة نفسها.',
    codeReview: 'CODE_REVIEWED',
    behaviorTest: 'BEHAVIOR_VERIFIED',
    evidence: 'domain_closure_rc9.pg.test.js test:listing moderation and its audit commit together',
  },
  'PATCH /admin/v2/listings/:id/badges': {
    auth: 'requireAdminAuth ثم content:moderate أو users:verify أو super_admin',
    ownership: 'N/A: منح شارة إداري',
    validation: 'sanitizeBadges. نفس المصفوفة لا تنشئ تدقيقًا جديدًا.',
    storage: 'withUnit horses. معرّف التدقيق من rowVersion داخل المعاملة.',
    codeReview: 'CODE_REVIEWED',
    behaviorTest: 'BEHAVIOR_VERIFIED',
    evidence: 'domain_closure_rc11.pg.test.js test:badge and expert audits keep every distinct change',
  },
  'PATCH /admin/v2/videos/:id/badges': {
    auth: 'requireAdminAuth ثم content:moderate أو users:verify أو super_admin',
    ownership: 'N/A: منح شارة إداري',
    validation: 'sanitizeBadges. نفس المصفوفة لا تنشئ تدقيقًا جديدًا.',
    storage: 'withUnit videos. معرّف التدقيق من rowVersion داخل المعاملة.',
    codeReview: 'CODE_REVIEWED',
    behaviorTest: 'BEHAVIOR_VERIFIED',
    evidence: 'domain_closure_rc11.pg.test.js test:badge and expert audits keep every distinct change',
  },
  'PATCH /admin/v2/experts/:id': {
    auth: 'requireAdminAuth',
    ownership: 'N/A: تعديل إداري للخبير',
    validation: 'ملاحظة وحالة. كل ملاحظة مختلفة ترفع إصدار الصف.',
    storage: 'withUnit experts. معرّف التدقيق من rowVersion داخل المعاملة.',
    codeReview: 'CODE_REVIEWED',
    behaviorTest: 'BEHAVIOR_VERIFIED',
    evidence: 'domain_closure_rc11.pg.test.js test:badge and expert audits keep every distinct change',
  },
  'POST /admin/v2/professional-entities/:entityId/transfer-owner': {
    auth: 'requireAdminAuth + entities:admin',
    ownership: 'نقل ملكية الجهة. الإصدار المتوقع من body.version.',
    validation: 'entityId وnewOwnerUserId مطلوبان وإلا 400 INVALID_TRANSFER_BODY',
    storage: 'domain professional entity graph داخل commitGraph',
    codeReview: 'CODE_REVIEWED',
    behaviorTest: 'BEHAVIOR_VERIFIED',
    evidence: 'domain_closure_rc9.pg.test.js test:stale original-owner edit is rejected after transfer',
  },
  'PATCH /professional-entities/me/listings/original-owner': {
    auth: 'auth + requireSessionUser',
    ownership: 'الجهة المملوكة للمستدعي فقط. المالك السابق يُرفض بعد النقل.',
    validation: 'listingKind وlistingId. 404 ENTITY_NOT_FOUND إن غابت الجهة.',
    storage: 'commitGraph entity lock. إعادة تحقق المالك داخل المعاملة.',
    codeReview: 'CODE_REVIEWED',
    behaviorTest: 'BEHAVIOR_VERIFIED',
    evidence: 'domain_closure_rc9.pg.test.js test:stale original-owner edit is rejected after transfer',
  },
  'POST /trips/:tripId/evidence/otp/generate': {
    auth: 'auth + requireSessionUser',
    ownership: 'المقدم فقط. غيره 403.',
    validation: 'kind اختياري وافتراضه pickup',
    storage: 'changeModel على الرحلة. الإشعار appendDoc داخل المعاملة عند وجود client.',
    codeReview: 'CODE_REVIEWED',
    behaviorTest: 'BEHAVIOR_VERIFIED',
    evidence: 'domain_closure_rc9.pg.test.js test:a renewed pickup code is the code the customer can verify',
  },
  'POST /trips/:tripId/evidence/otp/verify': {
    auth: 'auth + requireSessionUser',
    ownership: 'عميل الرحلة أو مقدمها. غيره 403.',
    validation: 'code أو otp. 404 إن غابت الأدلة.',
    storage: 'changeModel. الاستهلاك يغيّر حالة الدليل في النموذج المحفوظ.',
    codeReview: 'CODE_REVIEWED',
    behaviorTest: 'BEHAVIOR_VERIFIED',
    evidence: 'domain_closure_rc9.pg.test.js test:a renewed pickup code is the code the customer can verify',
  },
  'GET /messages': {
    auth: 'auth + requireSessionUser',
    ownership: 'رسائل userId الخاص بالجلسة فقط',
    validation: 'N/A: بلا body',
    storage: 'domain messages بعد محاولة تفريغ outbox. القراءة لا تُعلن التسليم وحدها.',
    codeReview: 'CODE_REVIEWED',
    behaviorTest: 'BEHAVIOR_VERIFIED',
    evidence: 'domain_closure_rc10.pg.test.js test:verification commit keeps a durable notice when delivery fails',
  },
};

const routes = live.routes.map((row) => {
  const id = `${row.method} ${row.fullPath}`;
  const old = priorById.get(id) || {};
  const overlay = reviewed[id];
  return {
    id,
    method: row.method,
    fullPath: row.fullPath,
    module: moduleOf(row.fullPath),
    handlers: row.handlers || old.handlers || [],
    auth: overlay ? overlay.auth : (old.auth || 'UNKNOWN'),
    ownership: overlay ? overlay.ownership : (old.ownership || 'UNKNOWN'),
    validation: overlay ? overlay.validation : (old.validation || 'UNKNOWN'),
    storage: overlay ? overlay.storage : (old.storage || 'UNKNOWN'),
    codeReview: overlay ? overlay.codeReview : 'NOT_RUN',
    behaviorTest: overlay ? overlay.behaviorTest : 'NOT_RUN',
    evidence: overlay ? overlay.evidence : '',
  };
});

const summary = {
  generatedAt: new Date().toISOString(),
  registrations: live.summary.registrations,
  uniqueMethodPath: live.summary.uniqueMethodPath,
  unresolvedMounts: live.summary.unresolvedMounts,
  codeReviewed: routes.filter((row) => row.codeReview === 'CODE_REVIEWED').length,
  behaviorVerified: routes.filter((row) => row.behaviorTest === 'BEHAVIOR_VERIFIED').length,
  behaviorNotRun: routes.filter((row) => row.behaviorTest === 'NOT_RUN').length,
  codeNotReviewed: routes.filter((row) => row.codeReview === 'NOT_RUN').length,
  jobs: [
    { id: 'identity-notice-recovery', status: 'BEHAVIOR_VERIFIED', evidence: 'domain_closure_rc12.pg.test.js test:a live server recovers a pending notice after a transient fault' },
    { id: 'media-cleanup', status: 'NOT_RUN', evidence: '' },
    { id: 'booking-expiry', status: 'NOT_RUN', evidence: '' },
    { id: 'stock-release', status: 'NOT_RUN', evidence: '' },
    { id: 'account-deletion', status: 'NOT_RUN', evidence: '' },
    { id: 'geo-rebuild', status: 'NOT_RUN', evidence: '' },
    { id: 'scheduled-tasks', status: 'NOT_RUN', evidence: '' },
    { id: 'commerce-outbox-recovery', status: 'NOT_RUN', evidence: 'الاستعادة مربوطة بتشغيل الخادم وGET /messages ولم تُختبر كإعادة تشغيل مستقلة في RC11' },
  ],
};

const out = path.join(repo, 'docs/backend-development/data/rc12-routes.json');
fs.writeFileSync(out, JSON.stringify({ summary, routes }, null, 2));
process.stdout.write(`${JSON.stringify(summary)}\n`);
