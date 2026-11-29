'use strict';

function moderationChange(body) {
  const source = body && typeof body === 'object' ? body : {};
  const patch = {};
  if (source.status != null && String(source.status) !== '') {
    const status = String(source.status).trim();
    if (status !== 'active' && status !== 'inactive') {
      return { ok: false, status: 400, message: 'حالة المنتج غير مقبولة', code: 'CATALOG_STATUS' };
    }
    patch.status = status;
  }
  if (source.inStock !== undefined) {
    if (typeof source.inStock !== 'boolean') {
      return { ok: false, status: 400, message: 'توفر المنتج يجب أن يكون قيمة منطقية', code: 'CATALOG_STOCK_FLAG' };
    }
    patch.inStock = source.inStock;
  }
  if (source.moderationNote != null) patch.moderationNote = String(source.moderationNote).slice(0, 500);
  return { ok: true, patch };
}

module.exports = { moderationChange };
