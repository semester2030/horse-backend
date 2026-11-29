'use strict';

const legacy = require('../audit_batch01/score_batch');

// A request that stops at authentication or identifier validation does not prove
// the handler's successful business path. These obligations are fixed before a run.
function functionalScenarios(route) {
  const id = route.id || `${route.method} ${route.path}`;
  const required = [
    ['valid-success', 'حساب مخول وبيانات صالحة: محتوى النتيجة مطابق للعقد'],
    ['resource-isolation', 'الصلاحيات والملكية وعزل بيانات الآخرين وفق عقد المسار'],
    ['invalid-input', 'المدخلات غير الصالحة والمورد الغائب دون تسريب أو أثر غير مقصود'],
  ];
  if (route.method !== 'GET') {
    required.push(['persisted-effect', 'مطابقة الحالة الدائمة والآثار الجانبية بعد النجاح']);
    required.push(['rejected-no-effect', 'رفض العملية لا يغير الحالة الدائمة أو ينشئ إشعارا']);
  } else {
    required.push(['content-correctness', 'النتائج والفلاتر والحقول تطابق بيانات اختبار معروفة']);
  }
  return required.map(([kind, objective]) => ({ scenarioId: `${id} functional:${kind}`, kind, objective, required: true }));
}

const WORKFLOW_REQUIREMENTS = Object.freeze([
  ['two-server-bids', 'مزايدات عبر عمليتين مستقلتين للتطبيق وقاعدة معزولة واحدة'],
  ['close-versus-bid', 'سباق الإغلاق مع المزايدة ونتيجة نهائية متسقة'],
  ['after-market-accept-race', 'قبول عرضين متعارضين بالتزامن دون قبول مزدوج'],
  ['scheduler-race', 'تشغيل الجدولة من عمليتين دون مضاعفة الجلسات'],
  ['write-failure-recovery', 'عطل أثناء الحفظ ثم تعاف وإعادة تشغيل دون أثر جزئي'],
  ['worker-lifecycle', 'تشغيل العمال تلقائيا وتعافيهم بعد الانقطاع'],
  ['websocket-isolation-reconnect', 'عزل الغرف والأحداث وإعادة الاتصال بين نسختين'],
  ['bidder-eligibility-011', 'أهلية المزايد وحدوده وتعليقه على مخطط 011 في الاختبار المعزول'],
  ['inspection-full-journey', 'رحلة المعاينة كاملة مع صلاحيات الأطراف'],
  ['risk-disputes-full-journey', 'رحلة المخاطر والنزاعات والسجل والصلاحيات'],
  ['audio-provider-sandbox', 'إثبات الصوت بمزود اختبار حقيقي؛ noop ليس اختبار مزود'],
]);

function semanticReviewComplete(route) {
  const r = route.review;
  return r && r.status === 'complete' && Array.isArray(r.executionTrace) && r.executionTrace.length > 0
    && typeof r.permissionReason === 'string' && r.permissionReason.trim().length > 0
    && typeof r.storageReason === 'string' && r.storageReason.trim().length > 0;
}

function unexecutedStatus(spec, environmentBlocked) {
  if (spec.executor !== 'implemented') {
    return { result: 'not_run', classification: 'test_not_implemented', note: 'Acceptance objective is planned; its executable test is not implemented yet.' };
  }
  return environmentBlocked
    ? { result: 'blocked', classification: 'environment', note: 'Executable test could not run because its dependency was unavailable.' }
    : { result: 'not_run', classification: 'coverage_gap', note: 'Executable test was not reached in this run.' };
}

function workflowCovered(ledger, name) {
  return ledger.scenarios.some((row) => legacy.scenarioSatisfied(row) && (
    (row.routeId === `WORKFLOW ${name}` && row.scenarioId === `workflow:${name}` && !row.aliasOf)
    || row.satisfiesWorkflow === name
  ));
}

function coverageComplete(scored, ledger) {
  const summary = scored.summary;
  return scored.accepted === true && summary.registrations > 0
    && summary.auditedPass === summary.registrations
    && summary.scenariosFailed === 0 && summary.scenariosBlocked === 0 && summary.scenariosNotRun === 0
    && WORKFLOW_REQUIREMENTS.every(([name]) => workflowCovered(ledger, name));
}

function scoreBatch(options) {
  const catalog = options.catalog.map(route => {
    const byId = new Map((route.scenarios || []).map(x => [x.scenarioId, x]));
    for (const spec of functionalScenarios(route)) byId.set(spec.scenarioId, spec);
    return { ...route, scenarios: [...byId.values()] };
  });
  const result = legacy.scoreBatch({ ...options, catalog });
  for (const route of result.routes) {
    if (route.status === 'AUDITED_PASS' && !semanticReviewComplete(catalog.find(x => x.id === route.id))) {
      route.status = 'AUDIT_PARTIAL';
      route.missingSemanticReview = true;
    }
  }
  result.summary.auditedPass = result.routes.filter(x => x.status === 'AUDITED_PASS').length;
  result.summary.auditPartial = result.routes.filter(x => x.status === 'AUDIT_PARTIAL').length;
  return result;
}

module.exports = { SCHEMA: legacy.SCHEMA, scoreBatch, functionalScenarios, WORKFLOW_REQUIREMENTS, semanticReviewComplete, unexecutedStatus, coverageComplete };
