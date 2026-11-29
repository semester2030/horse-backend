'use strict';

const fs = require('fs');
const path = require('path');

const repo = path.join(__dirname, '../../..');
const source = JSON.parse(fs.readFileSync(path.join(repo, 'docs/backend-development/data/rc12-routes.json'), 'utf8'));
const updates = {
  'POST /admin/v2/users/:id/verify': {
    storage: 'الهوية على PostgreSQL: المستخدم والتدقيق وصندوق الإشعار والمفتاح في معاملة واحدة. JSON بلا مجال: حفظ واحد للمستخدم والتدقيق والإشعار والمفتاح. JSON مع مجال: قرار الاعتماد والمفتاح والتدقيق يُحفظان في verificationOps قبل أي أثر في المجال، ثم يُستكمل التدقيق والإشعار بشكل قابل للإعادة.',
    evidence: 'domain_closure_rc13.pg.test.js test:JSON no-change key failure stays inside HTTP and does not erase a saved approval',
  },
  'GET /horses': {
    auth: 'NOT_APPLICABLE: قراءة عامة. الجلسة تُستخدم فقط لإظهار إعلان المالك غير العام.',
    ownership: 'إعلان غير ظاهر للعامة يبقى لمالكه عند وجود جلسته.',
    validation: 'query اختيارية: species وcity والسعر والوسم. قيمة غير مطابقة تُرجع قائمة فارغة.',
    storage: 'store.horses في JSON، أو domain horses عند تفعيل المجال. بلا كتابة.',
    evidence: 'rc13_listings_http.test.js test:public horse list and detail return the stored listing and reject a missing id',
  },
  'GET /horses/:id': {
    auth: 'NOT_APPLICABLE: قراءة عامة للسجل الظاهر.',
    ownership: 'N/A: القراءة لا تغيّر المالك.',
    validation: 'id في المسار. الغياب يرجع 404.',
    storage: 'قراءة horses من JSON أو المجال. بلا كتابة.',
    evidence: 'rc13_listings_http.test.js test:public horse list and detail return the stored listing and reject a missing id',
  },
  'POST /horses': {
    auth: 'Bearer جلسة مطلوبة. غيابه 401.',
    ownership: 'الإعلان يُنسب إلى صاحب الجلسة. دور غير heritage_advertiser يرجع 403.',
    validation: 'species والحقول الإعلامية. sheep الموقوف يُرفض قبل الحفظ.',
    storage: 'كتابة horses في JSON مع saveStore، أو معاملة المجال عند تفعيله.',
    evidence: 'rc13_listings_http.test.js test:horse create and update enforce session, role, ownership, and validation',
  },
  'PATCH /horses/:id': {
    auth: 'Bearer جلسة مطلوبة. غيابه 401.',
    ownership: 'التعديل لصاحب sellerId أو userId فقط. غيره 403.',
    validation: 'id الغائب 404. حالة غير مسموحة تُرفض قبل الحفظ.',
    storage: 'تحديث horses في JSON أو معاملة المجال.',
    evidence: 'rc13_listings_http.test.js test:horse create and update enforce session, role, ownership, and validation',
  },
  'GET /favorites/:userId': {
    auth: 'Bearer جلسة مطلوبة. غيابه 401.',
    ownership: 'صاحب المسار فقط. مستخدم آخر 403.',
    validation: 'userId في المسار.',
    storage: 'قراءة favorites. بلا كتابة.',
    evidence: 'rc13_listings_http.test.js test:favorites stay with their owner and reject another user or a bad body',
  },
  'PATCH /favorites/:userId': {
    auth: 'Bearer جلسة مطلوبة.',
    ownership: 'صاحب المسار فقط.',
    validation: 'horseIds قائمة نصوص. الجسم الناقص 400.',
    storage: 'استبدال favorites ثم saveStore أو معاملة المجال.',
    evidence: 'rc13_listings_http.test.js test:favorites stay with their owner and reject another user or a bad body',
  },
  'POST /favorites/:userId/items': {
    auth: 'Bearer جلسة مطلوبة.',
    ownership: 'صاحب المسار فقط.',
    validation: 'horseId نص غير فارغ وإلا 400.',
    storage: 'إضافة عنصر favorites ثم الحفظ. 201.',
    evidence: 'rc13_listings_http.test.js test:favorites stay with their owner and reject another user or a bad body',
  },
  'DELETE /favorites/:userId/items/:horseId': {
    auth: 'Bearer جلسة مطلوبة.',
    ownership: 'صاحب المسار فقط.',
    validation: 'userId وhorseId في المسار.',
    storage: 'حذف العنصر من favorites ثم الحفظ.',
    evidence: 'rc13_listings_http.test.js test:favorites stay with their owner and reject another user or a bad body',
  },
};

for (const row of source.routes) {
  const patch = updates[row.id];
  if (!patch) continue;
  Object.assign(row, patch, { codeReview: 'CODE_REVIEWED', behaviorTest: 'BEHAVIOR_VERIFIED' });
}
const verified = source.routes.filter((row) => row.behaviorTest === 'BEHAVIOR_VERIFIED').length;
const reviewed = source.routes.filter((row) => row.codeReview === 'CODE_REVIEWED').length;
const notRun = source.routes.filter((row) => row.behaviorTest === 'NOT_RUN').length;
source.summary = {
  ...source.summary,
  generatedAt: new Date().toISOString(),
  registrations: source.routes.length,
  codeReviewed: reviewed,
  behaviorVerified: verified,
  behaviorNotRun: notRun,
  codeNotReviewed: source.routes.length - reviewed,
  round: 'RC13',
  journeys: [
    { id: 'transport', status: 'NOT_RUN', evidence: '' },
    { id: 'auctions', status: 'NOT_RUN', evidence: '' },
    { id: 'geo', status: 'NOT_RUN', evidence: '' },
    { id: 'otp-login', status: 'NOT_RUN', evidence: '' },
  ],
};
const out = path.join(repo, 'docs/backend-development/data/rc13-routes.json');
fs.writeFileSync(out, JSON.stringify(source, null, 2) + '\n');
process.stdout.write(`${JSON.stringify(source.summary)}\n`);
