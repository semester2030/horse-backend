'use strict';

// bids.amount is NUMERIC(14,2). Parse decimal cents before any write: values
// must not be rounded, coerced from objects, or passed to PostgreSQL as NaN.
const MAX_BID_MINOR = 99999999999999;

function parseBidAmount(value) {
  const text = typeof value === 'string' ? value.trim()
    : typeof value === 'number' && Number.isFinite(value) ? String(value) : '';
  if (!/^\d{1,12}(\.\d{1,2})?$/.test(text)) return null;
  const [whole, fraction = ''] = text.split('.');
  const minor = Number(whole) * 100 + Number((fraction + '00').slice(0, 2));
  if (!Number.isSafeInteger(minor) || minor <= 0 || minor > MAX_BID_MINOR) return null;
  return Number(`${Math.trunc(minor / 100)}.${String(minor % 100).padStart(2, '0')}`);
}

module.exports = { parseBidAmount, MAX_BID_MINOR };
