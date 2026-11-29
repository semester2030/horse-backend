# إعادة تشغيل فحص RC15

من مجلد backend، وبعد إنشاء قاعدتي nomas_rc15_store و nomas_rc15_auctions:

1. node tools/audit_rc15/capture_routes.js
2. node tools/audit_rc15/review_routes.js
3. node tools/audit_rc15/run_functional.js
4. node tools/audit_rc15/run_followup.js
5. node tools/audit_rc15/run_remainder.js
6. node tools/audit_rc15/run_mixed.js
7. node tools/audit_rc15/run_tail.js
8. node tools/audit_rc15/evidence_gate.test.js
9. node tools/audit_rc15/build_matrix.js

لا تضبط DATABASE_URL على قاعدة تشغيلية. المزادات تُفحص فقط على nomas_rc15_auctions.
الوضع المختلط يرفض أي قاعدة غير nomas_p3_store_isolated. لا تنفّذ rollback على تلك القاعدة.
البصمة تستبعد data/store.json و evidence حتى لا تشير إلى نفسها.
