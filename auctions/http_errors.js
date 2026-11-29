'use strict';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isUuid(value) {
  return UUID_RE.test(String(value || ''));
}

function invalidIdError() {
  const err = new Error('المعرّف غير صالح');
  err.status = 400;
  err.code = 'INVALID_ID';
  return err;
}

function assertUuid(value) {
  if (!isUuid(value)) throw invalidIdError();
}

function sanitizeDatabaseError(err) {
  if (!err || err.status) return err;
  if (err.code === '22P02') return invalidIdError();
  return err;
}

function sendAuctionError(res, err, fallbackCode, extras = {}) {
  const safe = sanitizeDatabaseError(err) || err || {};
  const suppliedStatus = Number(safe.status);
  const status = Number.isInteger(suppliedStatus) && suppliedStatus >= 400 && suppliedStatus <= 599
    ? suppliedStatus : 500;
  const requestId = res.req && res.req.correlationId;
  const common = requestId ? { requestId } : {};
  if (extras.biddingContinues) common.biddingContinues = safe.biddingContinues !== false;
  if (status >= 500) {
    // Keep service availability semantics while withholding database/provider details.
    // SQLSTATE and arbitrary external codes must never become public API codes.
    const domainCode = typeof safe.code === 'string' && /^(AUCTION|AUCTIONS|HARAJ|AUDIO)_[A-Z0-9_]+$/.test(safe.code)
      ? safe.code : null;
    return res.status(status).json({
      message: 'تعذر تنفيذ العملية',
      code: domainCode || fallbackCode || 'AUCTION_ERROR',
      ...common,
    });
  }
  return res.status(status).json({
    message: safe.message,
    code: safe.code || fallbackCode,
    ...(safe.details ? { details: safe.details } : {}),
    ...common,
  });
}

module.exports = {
  isUuid,
  assertUuid,
  invalidIdError,
  sanitizeDatabaseError,
  sendAuctionError,
};
