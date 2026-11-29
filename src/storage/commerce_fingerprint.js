'use strict';

const crypto = require('crypto');

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = stable(value[key]);
    return out;
  }
  return value;
}

/**
 * Fingerprint of the checkout request the client repeats.
 * The cart is consumed on the first commit, so a later retry is matched on
 * this fingerprint plus the idempotency key, not on the emptied cart.
 */
function checkoutContentHash({ shippingAddress, paymentMethod }) {
  const body = JSON.stringify(
    stable({
      paymentMethod: String(paymentMethod || 'cash'),
      shippingAddress:
        shippingAddress && typeof shippingAddress === 'object' ? shippingAddress : {},
    }),
  );
  return crypto.createHash('sha256').update(body).digest('hex');
}

module.exports = { checkoutContentHash, stable };
