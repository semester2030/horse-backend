/**
 * أتمتة تجارة المتجر (supplies): مخزون + حجز مؤقت + تحقق سلة + انتقالات حالة.
 * لا يستبدل مسارات /cart /orders — يُستدعى منها فقط.
 */

'use strict';

const SELLER_STATUS_TRANSITIONS = {
  placed: ['preparing', 'cancelled'],
  paid: ['preparing', 'cancelled'],
  preparing: ['shipped', 'cancelled'],
  shipped: ['delivered'],
};

const CUSTOMER_CANCEL_FROM = new Set(['placed', 'paid', 'preparing']);
const ADMIN_CANCEL_FROM = new Set(['placed', 'paid', 'preparing', 'shipped']);

/** حجز مخزون في السلة (مللي ثانية) */
const HOLD_TTL_MS = 30 * 60 * 1000;
const SUPPORTED_CURRENCY = 'SAR';
/** NUMERIC(12,2): عشر خانات صحيحة وخانتان عشريتان. */
const MAX_PRICE_MINOR = 999999999999;

function minorUnits(price) {
  if (typeof price === 'string') {
    const text = price.trim();
    if (!/^\d{1,10}(\.\d{1,2})?$/.test(text)) return null;
    const [whole, frac = ''] = text.split('.');
    const minor = Number(whole) * 100 + Number(`${frac}00`.slice(0, 2));
    return Number.isSafeInteger(minor) ? minor : null;
  }
  if (typeof price !== 'number' || !Number.isFinite(price)) return null;
  if (price <= 0 || price > 9999999999.99) return null;
  const scaled = price * 100;
  if (!Number.isFinite(scaled)) return null;
  const nearest = Math.round(scaled);
  if (Math.abs(scaled - nearest) > 1e-6 || !Number.isSafeInteger(nearest)) return null;
  return nearest;
}

function amountFromMinor(minor) {
  const whole = Math.trunc(Number(minor) / 100);
  const frac = String(Math.abs(Number(minor) % 100)).padStart(2, '0');
  return Number(`${whole}.${frac}`);
}

function formatMinor(minor) {
  const whole = Math.trunc(Number(minor) / 100);
  const frac = String(Math.abs(Number(minor) % 100)).padStart(2, '0');
  return `${whole}.${frac}`;
}

/** كمية شراء: عدد صحيح موجب ضمن الأعداد الآمنة. لا تُقرَّب ولا تُستبدل. */
function purchaseQuantity(value) {
  if (typeof value === 'string') {
    const text = value.trim();
    if (!/^[1-9]\d*$/.test(text)) return null;
    const parsed = Number(text);
    return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : null;
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) return null;
  return value;
}

function multiplyMinor(unitMinor, quantity) {
  if (!Number.isSafeInteger(unitMinor) || unitMinor <= 0) return null;
  if (!Number.isSafeInteger(quantity) || quantity < 1) return null;
  if (quantity > 1 && unitMinor > Math.floor(MAX_PRICE_MINOR / quantity)) return null;
  const product = unitMinor * quantity;
  if (!Number.isSafeInteger(product) || product <= 0 || product > MAX_PRICE_MINOR) return null;
  return product;
}

function addMinor(left, right) {
  if (!Number.isSafeInteger(left) || left < 0) return null;
  if (!Number.isSafeInteger(right) || right < 0) return null;
  if (right > MAX_PRICE_MINOR - left) return null;
  const sum = left + right;
  if (!Number.isSafeInteger(sum) || sum > MAX_PRICE_MINOR) return null;
  return sum;
}

/**
 * إجمالي كل طلب لكل بائع، قبل أي كتابة. الناتج غير الصالح يُرفض ولا يُحوَّل إلى صفر.
 */
function quoteSellerOrders(lines) {
  const bySeller = new Map();
  for (const line of lines || []) {
    const sellerId = String(line.sellerId || '');
    if (!sellerId) {
      return { ok: false, status: 400, code: 'ORDER_TOTAL_INVALID', message: 'تعذر إنشاء الطلب — بائع غير محدد' };
    }
    const quantity = purchaseQuantity(line.quantity);
    if (quantity == null) {
      return { ok: false, status: 400, code: 'QUANTITY_INVALID', message: 'كمية الشراء يجب أن تكون عددًا صحيحًا موجبًا' };
    }
    const lineMinor = multiplyMinor(line.unitMinor, quantity);
    if (lineMinor == null) {
      return { ok: false, status: 400, code: 'ORDER_TOTAL_INVALID', message: 'إجمالي الطلب يتجاوز الحد المسموح' };
    }
    if (!bySeller.has(sellerId)) bySeller.set(sellerId, []);
    bySeller.get(sellerId).push({ ...line, quantity, lineMinor });
  }
  if (bySeller.size === 0) {
    return { ok: false, status: 400, code: 'ORDER_TOTAL_INVALID', message: 'إجمالي الطلب غير صالح' };
  }
  const orders = [];
  for (const [sellerId, sellerLines] of bySeller.entries()) {
    let totalMinor = 0;
    for (const line of sellerLines) {
      const next = addMinor(totalMinor, line.lineMinor);
      if (next == null || next <= 0) {
        return { ok: false, status: 400, code: 'ORDER_TOTAL_INVALID', message: 'إجمالي الطلب يتجاوز الحد المسموح' };
      }
      totalMinor = next;
    }
    orders.push({
      sellerId,
      lines: sellerLines,
      totalMinor,
      total: amountFromMinor(totalMinor),
      totalText: formatMinor(totalMinor),
      currency: sellerLines[0].currency,
    });
  }
  return { ok: true, orders };
}

/**
 * سعر كتالوج صالح: أكبر من صفر، بخانتين عشريتين، وضمن NUMERIC(12,2)، وبالريال فقط.
 * العملة الغائبة في سجل قديم تُعامل كريال. العملة غير المدعومة لا تُحوَّل.
 */
function quoteCatalogPrice(price, currency) {
  const raw = currency == null || String(currency).trim() === '' ? SUPPORTED_CURRENCY : String(currency).trim().toUpperCase();
  if (raw !== SUPPORTED_CURRENCY) {
    return { ok: false, status: 400, code: 'CURRENCY_UNSUPPORTED', message: 'العملة غير مدعومة' };
  }
  const minor = minorUnits(price);
  if (minor == null || minor <= 0 || minor > MAX_PRICE_MINOR) {
    return { ok: false, status: 400, code: 'PRICE_INVALID', message: 'السعر غير صالح' };
  }
  return { ok: true, price: amountFromMinor(minor), currency: SUPPORTED_CURRENCY, minor };
}

function purgeExpiredHolds(product) {
  if (!product || !product.stockHolds || typeof product.stockHolds !== 'object') {
    return;
  }
  const now = Date.now();
  for (const [uid, h] of Object.entries(product.stockHolds)) {
    const t = h?.updatedAt ? new Date(h.updatedAt).getTime() : 0;
    const qty = Math.floor(Number(h?.qty) || 0);
    if (!t || now - t > HOLD_TTL_MS || qty < 1) {
      delete product.stockHolds[uid];
    }
  }
}

function heldExcluding(product, exceptUserId) {
  purgeExpiredHolds(product);
  let sum = 0;
  for (const [uid, h] of Object.entries(product.stockHolds || {})) {
    if (exceptUserId && String(uid) === String(exceptUserId)) continue;
    sum += Math.max(0, Math.floor(Number(h.qty) || 0));
  }
  return sum;
}

/**
 * @param {object} product
 * @param {{ forUserId?: string }} [opts] — يستثني حجز هذا المستخدم من الخصم
 */
function availableStock(product, opts = {}) {
  if (!product) return 0;
  if ((product.status || 'active') !== 'active') return 0;
  if (product.inStock === false) return 0;
  if (product.stockQuantity == null || product.stockQuantity === '') {
    return Number.POSITIVE_INFINITY;
  }
  const n = Number(product.stockQuantity);
  if (!Number.isFinite(n) || n < 0) return 0;
  const base = Math.floor(n);
  const held = heldExcluding(product, opts.forUserId);
  return Math.max(0, base - held);
}

function setCartHold(product, userId, qty) {
  if (!product || !userId) return;
  if (product.stockQuantity == null || product.stockQuantity === '') return;
  purgeExpiredHolds(product);
  if (!product.stockHolds || typeof product.stockHolds !== 'object') {
    product.stockHolds = {};
  }
  const q = Math.floor(Number(qty) || 0);
  if (q < 1) {
    delete product.stockHolds[String(userId)];
    return;
  }
  product.stockHolds[String(userId)] = {
    qty: q,
    updatedAt: new Date().toISOString(),
  };
}

function clearCartHold(product, userId) {
  if (!product?.stockHolds || !userId) return;
  delete product.stockHolds[String(userId)];
}

function clearCartHoldsForUser(catalogItems, userId, catalogItemIds) {
  const ids = catalogItemIds || [];
  for (const cid of ids) {
    const p = catalogItems.get(String(cid));
    if (p) clearCartHold(p, userId);
  }
}

function normalizeStockQuantity(raw) {
  if (raw == null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.floor(n);
}

function syncInStockFlag(product) {
  if (!product) return;
  if (product.stockQuantity == null || product.stockQuantity === '') {
    if (product.inStock == null) product.inStock = true;
    return;
  }
  product.inStock = Number(product.stockQuantity) > 0;
}

/**
 * Applies only the catalog fields the previous PATCH contract accepted.
 * Unknown client keys are ignored. Stock changes only when stockQuantity
 * is present, or when inStock=false forces a numeric stock to zero.
 */
function applyCatalogFieldPatch(product, patch) {
  const next = { ...(product || {}) };
  const source = patch && typeof patch === 'object' ? patch : {};
  if (source.name != null) next.name = String(source.name).trim();
  if (source.description != null) next.description = String(source.description).trim();
  if (source.subCategory != null) next.subCategory = String(source.subCategory).trim();
  if (source.price != null || source.currency != null) {
    const quoted = quoteCatalogPrice(
      source.price != null ? source.price : next.price,
      source.currency != null ? source.currency : next.currency,
    );
    if (!quoted.ok) return { ok: false, status: quoted.status, message: quoted.message, code: quoted.code };
    next.price = quoted.price;
    next.currency = quoted.currency;
  }
  if (source.unit != null) next.unit = String(source.unit).trim();
  if (source.images != null && Array.isArray(source.images)) {
    next.images = source.images.map(String);
  }
  if (Object.prototype.hasOwnProperty.call(source, 'detailMedia')) {
    next.detailMedia = source.detailMedia;
    if (source.videoUrl != null) next.videoUrl = source.videoUrl || '';
    if (source.videoId != null) next.videoId = source.videoId || '';
  }
  if (source.location != null && typeof source.location === 'object') {
    next.location = source.location;
  }
  if (source.contactPhone != null) next.contactPhone = String(source.contactPhone);
  if (source.contactWhatsapp != null) next.contactWhatsapp = String(source.contactWhatsapp);
  if (source.condition != null) next.condition = String(source.condition);
  if (source.status != null) {
    const status = String(source.status).trim();
    if (status === 'active' || status === 'inactive') next.status = status;
  }
  if (source.applicableSpecies != null) next.applicableSpecies = source.applicableSpecies;
  let stockTouched = Object.prototype.hasOwnProperty.call(source, 'stockQuantity');
  if (stockTouched) next.stockQuantity = source.stockQuantity;
  if (source.inStock !== undefined && !stockTouched) {
    next.inStock = source.inStock !== false;
    if (next.inStock === false && next.stockQuantity != null && next.stockQuantity !== '') {
      next.stockQuantity = 0;
      stockTouched = true;
    }
  }
  syncInStockFlag(next);
  next.updatedAt = new Date().toISOString();
  return { ok: true, product: next, stockTouched };
}

function decrementStock(product, qty) {
  const q = Math.max(1, Math.floor(Number(qty) || 1));
  if (product.stockQuantity == null || product.stockQuantity === '') {
    product.inStock = true;
    return;
  }
  product.stockQuantity = Math.max(0, Number(product.stockQuantity) - q);
  syncInStockFlag(product);
}

function restoreStock(product, qty) {
  const q = Math.max(1, Math.floor(Number(qty) || 1));
  if (product.stockQuantity == null || product.stockQuantity === '') {
    return;
  }
  product.stockQuantity = Math.max(0, Number(product.stockQuantity) + q);
  syncInStockFlag(product);
}

/**
 * يتحقق من بنود السلة مقابل الكتالوج الحالي.
 * @returns {{ ok: boolean, issues: Array, lines: Array }}
 */
function validateCartLines(cartItems, catalogMap, opts = {}) {
  const issues = [];
  const lines = [];
  const forUserId = opts.forUserId;
  for (const line of cartItems || []) {
    const id = String(line.catalogItemId || '');
    const qty = purchaseQuantity(line.quantity);
    if (qty == null) {
      issues.push({
        catalogItemId: id,
        code: 'QUANTITY_INVALID',
        message: 'كمية الشراء يجب أن تكون عددًا صحيحًا موجبًا',
      });
      continue;
    }
    const product = catalogMap.get(id);
    if (!product || product.category !== 'supplies') {
      issues.push({
        catalogItemId: id,
        code: 'NOT_FOUND',
        message: 'منتج غير موجود أو لم يعد من المتجر',
      });
      continue;
    }
    if ((product.status || 'active') !== 'active') {
      issues.push({
        catalogItemId: id,
        code: 'INACTIVE',
        message: `${product.name || id}: المنتج موقوف`,
      });
      continue;
    }
    const quoted = quoteCatalogPrice(product.price, product.currency);
    if (!quoted.ok) {
      issues.push({
        catalogItemId: id,
        code: quoted.code === 'CURRENCY_UNSUPPORTED' ? 'CURRENCY_UNSUPPORTED' : 'PRICE_INVALID',
        message: quoted.code === 'CURRENCY_UNSUPPORTED'
          ? `${product.name || id}: عملة المنتج غير مدعومة ولا تُحوَّل عند الشراء`
          : `${product.name || id}: السعر غير صالح للشراء`,
      });
      continue;
    }
    const imageUrl =
      Array.isArray(product.images) && product.images.length > 0
        ? product.images[0]
        : '';
    lines.push({
      catalogItemId: product.id,
      quantity: qty,
      title: product.name || '',
      unitPrice: quoted.price,
      unitMinor: quoted.minor,
      currency: quoted.currency,
      imageUrl,
      sellerId: product.sellerId,
      product,
    });
  }
  if (issues.length > 0 || lines.length === 0) {
    const money = issues.some((issue) => issue.code === 'QUANTITY_INVALID' || issue.code === 'ORDER_TOTAL_INVALID');
    return { ok: false, issues, lines: [], status: money ? 400 : 409 };
  }
  const priced = quoteSellerOrders(lines);
  if (!priced.ok) {
    return {
      ok: false,
      issues: [{ code: priced.code, message: priced.message }],
      lines: [],
      status: priced.status,
    };
  }
  for (const line of lines) {
    const avail = availableStock(line.product, { forUserId });
    if (avail < line.quantity) {
      issues.push({
        catalogItemId: line.catalogItemId,
        code: 'OUT_OF_STOCK',
        message:
          avail <= 0
            ? `${line.title || line.catalogItemId}: نفذ من المخزون`
            : `${line.title || line.catalogItemId}: المتاح ${avail} فقط (مطلوب ${line.quantity})`,
        available: avail === Number.POSITIVE_INFINITY ? null : avail,
      });
    }
  }
  if (issues.length > 0) return { ok: false, issues, lines: [], status: 409 };
  return { ok: true, issues, lines, orders: priced.orders, status: 200 };
}

function canSellerTransition(from, to) {
  const allowed = SELLER_STATUS_TRANSITIONS[String(from || '')] || [];
  return allowed.includes(String(to || ''));
}

function canCustomerCancel(from) {
  return CUSTOMER_CANCEL_FROM.has(String(from || ''));
}

/** Cash is collected only after delivery, by an explicit seller action. */
function assertCashCollection(order) {
  if (String(order.status || '') === 'cancelled') {
    return { ok: false, status: 400, message: 'لا يُحصّل طلب ملغى' };
  }
  if (String(order.paymentMethod || '') !== 'cash') {
    return { ok: false, status: 400, message: 'هذا الطلب ليس دفعًا عند الاستلام' };
  }
  if (String(order.paymentStatus || '') !== 'unpaid') {
    return { ok: false, status: 400, message: 'لا يوجد تحصيل معلّق على هذا الطلب' };
  }
  if (String(order.status || '') !== 'delivered') {
    return { ok: false, status: 400, message: 'التحصيل بعد تسليم الطلب فقط' };
  }
  return { ok: true };
}

function canAdminTransition(from, to) {
  if (String(to) === 'cancelled') {
    return ADMIN_CANCEL_FROM.has(String(from || ''));
  }
  return canSellerTransition(from, to);
}

function shouldRestoreStock(previousStatus, nextStatus, stockDeducted) {
  if (!stockDeducted) return false;
  if (String(nextStatus) !== 'cancelled') return false;
  const prev = String(previousStatus || '');
  return prev === 'placed' || prev === 'paid' || prev === 'preparing' || prev === 'shipped';
}

/**
 * تطبيق انتقال حالة طلب مع استعادة مخزون عند الإلغاء.
 * role: 'seller' | 'customer' | 'admin'
 */
function applyOrderStatusChange({
  order,
  nextStatus,
  catalogItems,
  role,
  trackingNumber,
}) {
  const prev = String(order.status || '');
  const next = String(nextStatus || '');
  if (!next || next === prev) {
    return { ok: true, order, changed: false };
  }

  let allowed = false;
  if (role === 'admin') allowed = canAdminTransition(prev, next);
  else if (role === 'seller') allowed = canSellerTransition(prev, next);
  else if (role === 'customer') {
    allowed = next === 'cancelled' && canCustomerCancel(prev);
  }

  if (!allowed) {
    return {
      ok: false,
      message: `انتقال غير مسموح من ${prev} إلى ${next}`,
    };
  }

  const updated = {
    ...order,
    status: next,
    updatedAt: new Date().toISOString(),
  };
  if (trackingNumber != null) {
    updated.trackingNumber = String(trackingNumber);
  }

  if (shouldRestoreStock(prev, next, order.stockDeducted)) {
    for (const line of order.lines || []) {
      const product = catalogItems.get(String(line.catalogItemId || ''));
      if (!product) continue;
      restoreStock(product, line.quantity || 1);
      catalogItems.set(product.id, product);
    }
    updated.stockDeducted = false;
    updated.stockRestoredAt = new Date().toISOString();
  }

  return { ok: true, order: updated, changed: true };
}

module.exports = {
  SELLER_STATUS_TRANSITIONS,
  HOLD_TTL_MS,
  availableStock,
  setCartHold,
  clearCartHold,
  clearCartHoldsForUser,
  normalizeStockQuantity,
  syncInStockFlag,
  applyCatalogFieldPatch,
  decrementStock,
  restoreStock,
  validateCartLines,
  canSellerTransition,
  canCustomerCancel,
  assertCashCollection,
  canAdminTransition,
  shouldRestoreStock,
  applyOrderStatusChange,
  quoteCatalogPrice,
  quoteSellerOrders,
  purchaseQuantity,
  amountFromMinor,
  formatMinor,
  SUPPORTED_CURRENCY,
  MAX_PRICE_MINOR,
};
