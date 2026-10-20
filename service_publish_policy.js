'use strict';

/**
 * سياسة نشر الخدمات عند الإنشاء.
 * حساب المطوّر (PRIVILEGED_PHONES) مستثنى من المراجعة ويُعتمد فورًا.
 * لا يوجد طابور اعتماد خدمات في لوحة الإدارة بعد — باقي الحسابات تُعتمد بعد تحقق الحساب.
 */
const privileged = require('./privileged_access');

function resolveServicePublishFields(user, body = {}) {
  const developerExempt = privileged.isPrivilegedUser(user);
  const nowIso = new Date().toISOString();
  const requestedStatus = String(body.status || body.reviewStatus || '')
    .trim()
    .toLowerCase();

  if (developerExempt) {
    return {
      status: 'approved',
      reviewStatus: 'approved',
      approvedAt: nowIso,
      reviewBypass: 'developer',
    };
  }

  if (!requestedStatus || requestedStatus === 'pending') {
    return {
      status: 'approved',
      reviewStatus: 'approved',
      approvedAt: nowIso,
    };
  }

  return {
    status: String(body.status || 'approved'),
    reviewStatus: String(body.reviewStatus || body.status || 'approved'),
    approvedAt: body.approvedAt || nowIso,
  };
}

module.exports = { resolveServicePublishFields };
