'use strict';

/** Explicit body cap. Matches Express json default so existing clients are unchanged. */
const JSON_BODY_LIMIT = '100kb';

/** Page size ceiling already used by paginateList. */
const MAX_PAGE_LIMIT = 100;

/**
 * List limit policy (one parser for middleware and handlers):
 *
 * - Absent or empty: kind "absent". Legacy list routes return the full filtered
 *   collection. That is an intentional exception, not a silent cap. Clients that
 *   omit limit still receive every visible row.
 * - A single positive decimal integer (no sign, fraction, exponent, or text):
 *   kind "exact" or "capped". Values above MAX_PAGE_LIMIT become 100 and are
 *   marked capped. The response stays a JSON array; headers expose total,
 *   applied limit, and has-more so the remainder is reachable via offset.
 * - Anything else, including "1e6", "-1", "0", "1.5", "abc", and conflicting
 *   repeated values: kind "invalid" → HTTP 400. No slice is applied.
 *
 * Routes that do not page must not send a limit query, or they receive 400
 * for an invalid one. This is not a claim that every historical route was
 * always capped.
 */
function interpretListLimit(raw) {
  if (Array.isArray(raw)) {
    if (raw.length === 0) return { kind: 'absent' };
    const parts = raw.map((v) => String(v));
    if (new Set(parts).size !== 1) {
      return { kind: 'invalid', reason: 'conflicting-repeated' };
    }
    return interpretListLimit(parts[0]);
  }
  if (raw == null) return { kind: 'absent' };
  const s = String(raw).trim();
  if (s === '') return { kind: 'absent' };
  if (!/^[1-9]\d*$/.test(s)) {
    return { kind: 'invalid', reason: 'not-positive-integer' };
  }
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n < 1) {
    return { kind: 'invalid', reason: 'unsafe' };
  }
  if (n > MAX_PAGE_LIMIT) {
    return { kind: 'capped', value: MAX_PAGE_LIMIT, requested: n };
  }
  return { kind: 'exact', value: n, requested: n };
}

function interpretListOffset(raw) {
  if (Array.isArray(raw)) {
    if (raw.length === 0) return { kind: 'absent', value: 0 };
    const parts = raw.map((v) => String(v));
    if (new Set(parts).size !== 1) {
      return { kind: 'invalid', reason: 'conflicting-repeated' };
    }
    return interpretListOffset(parts[0]);
  }
  if (raw == null || String(raw).trim() === '') return { kind: 'absent', value: 0 };
  const s = String(raw).trim();
  if (!/^(0|[1-9]\d*)$/.test(s)) {
    return { kind: 'invalid', reason: 'not-nonnegative-integer' };
  }
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n < 0) return { kind: 'invalid', reason: 'unsafe' };
  return { kind: 'exact', value: n };
}

function applyListWindow(list, limitInfo, offsetInfo) {
  const items = Array.isArray(list) ? list : [];
  const total = items.length;
  if (!limitInfo || limitInfo.kind === 'absent') {
    return {
      items,
      total,
      offset: 0,
      limit: null,
      hasMore: false,
      capped: false,
      legacyFullList: true,
    };
  }
  const offset = offsetInfo && offsetInfo.value ? offsetInfo.value : 0;
  const slice = items.slice(offset, offset + limitInfo.value);
  return {
    items: slice,
    total,
    offset,
    limit: limitInfo.value,
    requested: limitInfo.requested,
    hasMore: offset + slice.length < total,
    capped: limitInfo.kind === 'capped',
    legacyFullList: false,
  };
}

function setListWindowHeaders(res, page) {
  if (!page || page.limit == null) return;
  res.set('X-Total-Count', String(page.total));
  res.set('X-Has-More', page.hasMore ? '1' : '0');
  res.set('X-Offset', String(page.offset));
  res.set('X-Limit', String(page.limit));
  if (page.capped) {
    res.set('X-Limit-Capped', '1');
    res.set('X-Limit-Requested', String(page.requested));
  }
}

function clampListQuery(req, res, next) {
  const limitInfo = interpretListLimit(req.query && req.query.limit);
  const offsetInfo = interpretListOffset(req.query && req.query.offset);
  req.listLimit = limitInfo;
  req.listOffset = offsetInfo;
  if (limitInfo.kind === 'invalid' || offsetInfo.kind === 'invalid') {
    return res.status(400).json({
      message:
        'معامل limit/offset غير صالح. استخدم عددًا صحيحًا موجبًا للحد، أو احذف limit للحصول على القائمة الكاملة.',
      code: 'INVALID_LIST_WINDOW',
    });
  }
  if (limitInfo.kind === 'exact' || limitInfo.kind === 'capped') {
    req.query.limit = String(limitInfo.value);
    req.listLimitValue = limitInfo.value;
  } else {
    req.listLimitValue = null;
  }
  req.listOffsetValue = offsetInfo.value || 0;
  next();
}

module.exports = {
  JSON_BODY_LIMIT,
  MAX_PAGE_LIMIT,
  interpretListLimit,
  interpretListOffset,
  applyListWindow,
  setListWindowHeaders,
  clampListQuery,
};
