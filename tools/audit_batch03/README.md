# Batch03 RC2 — إصلاحات المزادات وحدود الفحص

هذه نسخة عمل مع إصلاحات، وليست اعتمادًا نهائيًا لـ157 مسارًا. الموقع المرجعي:
`docs/backend-development/service-batches-03.html`.

## الاختبارات المحلية

من مجلد `backend`، ثبّت الاعتماديات ثم شغّل:

```sh
npm ci --ignore-scripts
node --test --test-concurrency=1 auctions/http_errors.test.js auctions/bid_validation.test.js tools/audit_batch03/coverage.test.js src/storage/isolated_database.test.js auctions/haraj_schedule_calc.test.js auctions/haraj_scheduling_engine.test.js auctions/haraj_bidder_security.test.js auctions/haraj_session_room.test.js auctions/haraj_live_room.test.js auctions/haraj_admin_command_center.test.js
```

اختبارات المزايدة الجديدة تستخدم عميل SQL مضبوطًا داخل الاختبار؛ تثبت منطق
التحقق وإعادة الطلب، ولا تثبت معاملات PostgreSQL أو التزامن.

## الفحص الحي

```sh
node tools/audit_batch03/run_batch03.js
```

يتطلب PostgreSQL محلية على `127.0.0.1:5432` وصلاحية إنشاء وحذف قاعدة
الاختبار `nomas_p3_auctions_isolated`. الفحص **يعيد إنشاء هذه القاعدة** مرتين
لإثبات الترقية والتثبيت الجديد. استخدم بيئة اختبار مخصصة، ولا تعدّل الثابت
ليشير إلى قاعدة مستخدمين. بيانات تسجيل الدخول في العدّاء بيانات اختبار مولدة.

تُكتب الخطة قبل التهيئة، ثم النتائج في `backend/evidence/audit_batch03`:

- `executor: implemented` يعني وجود كود للاختبار، ولا يعني نجاحه.
- `test_not_implemented` يعني أن الهدف مسجّل لكن الاختبار الوظيفي لم يُكتب بعد.
- `blocked` يعني أن اختبارًا مكتوبًا تعذر تشغيله بسبب البيئة.
- الاختبارات العامة لا تغلق المسارات دون السيناريوهات الوظيفية والمراجعة الدلالية.
- `bid_regressions.js` يقارن HTTP بالسعر والإصدار والمزايدات والأحداث المحفوظة.
- `server_pair.js` يشغّل عمليتين مستقلتين للتطبيق بمنافذ مختلفة وقاعدة مشتركة.
- ينتهي العدّاء برمز غير صفري عند نقص التغطية، حتى لو نجحت الفحوص العامة.

يبقى 011 في `proposed`. لا يطبّقه هذا العدّاء ولا يثبت أهلية وحدود المزايد
مع 011. يلزم مسار اختبار منفصل معزول لتلك الرحلة، إضافةً إلى الرحلات المبينة
في `coverage.js`. مزود الصوت `noop` لا يثبت الاتصال بمزود حقيقي.

عند إعادة التشغيل حدّث أدلة الموقع وملاحظاته من نتيجة التشغيل الفعلية؛ لا
تنقل عدادات نجاح تاريخية إلى النسخة الجديدة. هذه التعديلات لا تنشر التطبيق
ولا تحوّل مخطط قاعدة الإنتاج.
