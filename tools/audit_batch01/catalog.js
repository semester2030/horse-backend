'use strict';

const ROUTES = [
  ['DELETE', '/admin/users/:id', 'index.js', 4740, 'requireAdmin يفحص x-admin-key مقابل ADMIN_SECRET ويعيد 403 أو 503. الحذف يستدعي eraseUserAccount بممثل legacy-admin.'],
  ['PATCH', '/admin/users/:id', 'index.js', 4767, 'مفتاح الإدارة القديم. الحقول المسموحة هي الاسم والمدينة والجوال والعلامات والملاحظة وactive. الدور وحالة التوثيق وأسرار الدخول لا تُنسخ من الجسم.'],
  ['POST', '/admin/v2/auth/login', 'admin/routes.js', 184, 'يطابق كلمة مرور المدير المجزأة بـ scrypt، يصدر JWT لثماني ساعات، ويكتب admin.login.'],
  ['GET', '/admin/v2/auth/me', 'admin/routes.js', 233, 'requireAdminAuth. يعيد المدير الحالي بدون تجزئة كلمة المرور.'],
  ['GET', '/admin/v2/auth/permissions', 'admin/routes.js', 237, 'يعيد صلاحيات الدور من التوكن بعد تحميل المدير.'],
  ['GET', '/admin/v2/users', 'admin/routes.js', 329, 'users:read. يحذف password وpasswordHash وpasswordSalt، ويصفّي الدور والحالة والمدينة والبحث.'],
  ['DELETE', '/admin/v2/users/:id', 'admin/routes.js', 715, 'users:write ثم eraseUserAccount. 404 عند الغياب.'],
  ['GET', '/admin/v2/users/:id', 'admin/routes.js', 364, 'users:read. المستخدم مع إحصاءات، و404 عند الغياب.'],
  ['PATCH', '/admin/v2/users/:id', 'admin/routes.js', 678, 'users:write. الحقول المسموحة name وcity وphone وriskFlags وmoderationNote، مع accountRole الصالح. verificationStatus ليس ضمن القائمة.'],
  ['GET', '/admin/v2/users/:id/documents/:docId', 'admin/routes.js', 648, 'يفحص Authorization فقط ثم users:verify. توكن الإدارة في query مرفوض. زر اللوحة يطلب الملف برأس Authorization ولا يضع الرمز في الرابط.'],
  ['POST', '/admin/v2/users/:id/verify', 'admin/routes.js', 429, 'users:verify. approve وreject وsuspend وrequest_docs. مفتاح إعادة المحاولة وبصمته. JSON مع مجال يحفظ ثم يبتلع فشل التسليم.'],
  ['GET', '/admin/v2/verifications', 'admin/routes.js', 409, 'users:verify. القائمة الافتراضية للحالة pending.'],
  ['POST', '/auth/account-role/set', 'src/modules/identity/registerIdentityRoutes.js', 459, 'جلسة مطلوبة. يعين الدور مرة واحدة إذا غاب accountRoleSetAt، ويعيد بناء المستخدم من الدور.'],
  ['GET', '/auth/account-roles', 'src/modules/identity/registerIdentityRoutes.js', 453, 'قائمة عامة بدون جلسة.'],
  ['GET', '/auth/countries', 'src/modules/identity/registerIdentityRoutes.js', 254, 'قائمة الدول العامة والافتراضي SA.'],
  ['POST', '/auth/forgot-password', 'src/modules/identity/registerIdentityRoutes.js', 510, 'ينشئ رمز استعادة مجزأًا ومحدود العمر بعد نجاح التسليم فقط. بلا مزود بريد يعيد 503 ولا يدّعي الإرسال.'],
  ['POST', '/auth/reset-password', 'src/modules/identity/registerIdentityRoutes.js', 560, 'يستهلك رمز الاستعادة مرة واحدة، ويغيّر كلمة المرور، ويبطل الجلسات. أضيف في RC2.'],
  ['POST', '/auth/login', 'src/modules/identity/registerIdentityRoutes.js', 223, 'يطابق التجزئة أو يرقّي النص القديم مرة واحدة. الحساب ذو active=false أو accountState=disabled لا يحصل على جلسة.'],
  ['GET', '/auth/me', 'src/modules/identity/registerIdentityRoutes.js', 449, 'auth ثم requireSessionUser. يعيد publicUser لصاحب الجلسة.'],
  ['POST', '/auth/onboarding/complete', 'src/modules/identity/registerIdentityRoutes.js', 409, 'يستهلك setupToken مرة واحدة وينشئ الحساب بالدور المختار.'],
  ['POST', '/auth/otp/send', 'src/modules/identity/registerIdentityRoutes.js', 261, 'يتحقق من الرقم، يحدّ الإرسال، ويخفي الرمز في الإنتاج أو عند غياب مزود الرسائل.'],
  ['POST', '/auth/otp/verify', 'src/modules/identity/registerIdentityRoutes.js', 337, 'يرفض الرمز الخاطئ أو المنتهي، ويمنع إعادة الاستخدام، ويقفل بعد الإخفاقات.'],
  ['POST', '/auth/refresh', 'src/modules/identity/registerIdentityRoutes.js', 524, 'يصدر وصولاً جديداً فقط لرمز تجديد غير منتهٍ ولحساب غير معطل. expiresIn يساوي مدة الخادم بالثواني.'],
  ['POST', '/auth/register', 'src/modules/identity/registerIdentityRoutes.js', 184, 'يحفظ تجزئة scrypt وsalt فريداً ولا يحفظ كلمة المرور كنص. يتجاهل verificationStatus الحر.'],
  ['GET', '/users', 'src/modules/identity/registerIdentityRoutes.js', 552, 'x-admin-key. يعيد publicUser فيحذف password وpasswordHash وpasswordSalt.'],
  ['GET', '/users/:id', 'src/modules/identity/registerIdentityRoutes.js', 566, 'الجلسة لصاحب الحساب أو مفتاح الإدارة. غير ذلك 403.'],
  ['PATCH', '/users/:id', 'src/modules/identity/registerIdentityRoutes.js', 610, 'صاحب الجلسة فقط. applySelfEdit يرفض الحقول خارج الاسم والمدينة والنبذة والصورة والموقع والدولة.'],
  ['PUT', '/users/:id', 'src/modules/identity/registerIdentityRoutes.js', 586, 'نفس حد التعديل الذاتي في applySelfEdit.'],
  ['DELETE', '/users/me', 'account_lifecycle.js', 378, 'يتطلب confirm بالقيمة DELETE أو حذف، ثم يمسح الحساب ويُبطل الجلسة ويحذف ملفات التحقق الخاصة به بعد نجاح الحفظ.'],
  ['POST', '/verification/documents', 'admin/routes.js', 2258, 'يفحص الأهلية قبل الكتابة. الحد 15 ميغابايت يعيد 413. القبول يتطلب بنية ملف قابلة للقراءة لا توقيعًا فقط، وهذا ليس فحص برمجيات خبيثة. فشل الحفظ يحذف الملف الجديد فقط.'],
];

function scenariosFor(id) {
  const common = {
    'DELETE /admin/users/:id': ['legacy-delete-no-key', 'legacy-delete-missing', 'legacy-delete-ok'],
    'PATCH /admin/users/:id': ['legacy-patch-no-key', 'legacy-patch-name', 'legacy-patch-privilege'],
    'POST /admin/v2/auth/login': ['admin-login-missing', 'admin-login-bad', 'admin-login-ok'],
    'GET /admin/v2/auth/me': ['admin-me-anon', 'admin-me-ok'],
    'GET /admin/v2/auth/permissions': ['admin-perm-anon', 'admin-perm-ok'],
    'GET /admin/v2/users': ['admin-users-anon', 'admin-users-support', 'admin-users-filter'],
    'DELETE /admin/v2/users/:id': ['admin-delete-support', 'admin-delete-missing', 'admin-delete-ok'],
    'GET /admin/v2/users/:id': ['admin-user-missing', 'admin-user-ok'],
    'PATCH /admin/v2/users/:id': ['admin-patch-support', 'admin-patch-city', 'admin-patch-ignores-verification'],
    'GET /admin/v2/users/:id/documents/:docId': ['doc-anon', 'doc-support', 'doc-owner-admin', 'doc-missing', 'doc-query-token', 'doc-panel'],
    'POST /admin/v2/users/:id/verify': [
      'verify-bad-action', 'verify-support', 'verify-approve', 'verify-replay', 'verify-mismatch', 'verify-reject',
      'verify-suspend', 'verify-request-docs',
      'verify-json-file', 'verify-json-empty', 'verify-mixed', 'verify-nochange-alive',
      'verify-ops-recovery', 'verify-identity-recovery',
    ],
    'GET /admin/v2/verifications': ['verifications-support', 'verifications-pending'],
    'POST /auth/account-role/set': ['role-anon', 'role-invalid', 'role-once', 'role-second', 'role-heritage-policy', 'role-merchant-stays-unverified'],
    'GET /auth/account-roles': ['roles-public', 'roles-session-na'],
    'GET /auth/countries': ['countries-public', 'countries-session-na'],
    'POST /auth/forgot-password': ['forgot-missing', 'forgot-unknown', 'forgot-reset-created', 'forgot-unconfigured', 'forgot-delivery-failed'],
    'POST /auth/reset-password': ['reset-missing', 'reset-bad', 'reset-ok', 'reset-reuse', 'reset-expired', 'reset-concurrent', 'reset-ok-pg', 'reset-reuse-pg', 'reset-concurrent-pg', 'reset-wrong-pg', 'reset-expired-pg', 'reset-sessions-pg'],
    'POST /auth/login': ['login-missing', 'login-bad', 'login-ok', 'login-disabled', 'login-deleted', 'login-identity-pg', 'login-disabled-pg'],
    'GET /auth/me': ['me-anon', 'me-bad-token', 'me-self', 'me-disabled-session', 'me-expired', 'me-disabled-pg'],
    'POST /auth/onboarding/complete': ['onboard-missing', 'onboard-ok', 'onboard-reuse'],
    'POST /auth/otp/send': ['otp-send-bad', 'otp-send-ok', 'otp-send-limit', 'otp-send-production'],
    'POST /auth/otp/verify': ['otp-verify-short', 'otp-verify-wrong', 'otp-verify-ok', 'otp-verify-reuse', 'otp-verify-lock', 'otp-verify-expired'],
    'POST /auth/refresh': ['refresh-missing', 'refresh-bad', 'refresh-ok', 'refresh-lifetime', 'refresh-expired'],
    'POST /auth/register': ['register-missing', 'register-ok', 'register-duplicate', 'register-ignores-verification', 'register-password-storage', 'register-restart'],
    'GET /users': ['users-no-key', 'users-list', 'users-list-pg'],
    'GET /users/:id': ['user-anon', 'user-other', 'user-self', 'user-missing'],
    'PATCH /users/:id': ['patch-other', 'patch-name', 'patch-role-forbidden'],
    'PUT /users/:id': ['put-other', 'put-name', 'put-role-forbidden'],
    'DELETE /users/me': ['delete-unconfirmed', 'delete-confirmed', 'delete-pg-restart', 'delete-docs-json', 'delete-docs-fault', 'delete-docs-pg'],
    'POST /verification/documents': ['upload-anon', 'upload-no-file', 'upload-buyer', 'upload-fake-jpeg', 'upload-truncated', 'upload-bad-pdf', 'upload-png', 'upload-pdf', 'upload-webp', 'upload-oversize', 'upload-limit-exact', 'upload-limit-plus', 'upload-merchant', 'upload-save-failed', 'upload-pg'],
  };
  return (common[id] || []).map((scenarioId) => ({ scenarioId }));
}

function catalog() {
  return ROUTES.map(([method, fullPath, file, line, review]) => {
    const id = `${method} ${fullPath}`;
    return {
      id,
      method,
      fullPath,
      registrationFile: file,
      registrationLine: line,
      review,
      reviewComplete: Boolean(review),
      added: method === 'POST' && fullPath === '/auth/reset-password',
      scenarios: scenariosFor(id),
    };
  });
}

module.exports = { catalog, ROUTES };
