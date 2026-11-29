'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { placeBid } = require('./services/bid_service');
const { parseBidAmount } = require('./domain/bid_amount');

const auctionId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const existingBid = { id: 'bid-a', auction_id: auctionId, bidder_user_id: 'bidder-a', amount: '1050.00', auction_version: 1, idempotency_key: 'same-key', created_at: '2026-01-01T00:00:00Z' };
function fixture(replay) {
  const statements = [];
  return {
    statements,
    async query(sql, args) {
      statements.push({ sql, args });
      if (sql.includes('pg_advisory_xact_lock')) return { rows: [] };
      if (sql.includes('SELECT * FROM bids')) return { rows: replay ? [existingBid] : [] };
      if (sql.includes('SELECT a.*')) return { rows: [{ id: auctionId, status: 'live', current_price: 1000, minimum_increment: 50, owner_user_id: 'seller', version: 1, end_at: new Date(Date.now() + 3600000).toISOString() }] };
      throw new Error('Unexpected write reached by the controlled SQL fixture');
    },
  };
}

test('same bidder and amount may replay an accepted bid without writing', async () => {
  const client = fixture(true);
  const result = await placeBid(client, { auctionId, bidderUserId: 'bidder-a', amount: 1050, idempotencyKey: 'same-key' });
  assert.equal(result.replay, true);
  assert.equal(result.bid.id, existingBid.id);
  assert.equal(client.statements.some(x => /INSERT|UPDATE/.test(x.sql)), false);
});

for (const [name, bidderUserId, amount] of [['different bidder', 'bidder-b', 1050], ['different amount', 'bidder-a', 1100]]) {
  test(`idempotency rejects ${name} without returning another request or writing`, async () => {
    const client = fixture(true);
    await assert.rejects(placeBid(client, { auctionId, bidderUserId, amount, idempotencyKey: 'same-key' }), { status: 409, code: 'BID_IDEMPOTENCY_CONFLICT' });
    assert.equal(client.statements.some(x => /INSERT|UPDATE/.test(x.sql)), false);
  });
}

for (const amount of [null, undefined, true, {}, [], '', 'NaN', NaN, Infinity, -1, 0, 1050.001, 1000000000000, 1e308]) {
  test(`invalid bid amount ${String(amount)} is rejected before SQL`, async () => {
    const client = fixture(false);
    await assert.rejects(placeBid(client, { auctionId, bidderUserId: 'bidder-a', amount, idempotencyKey: 'new-key' }), { status: 400, code: 'BID_AMOUNT_INVALID' });
    assert.equal(client.statements.length, 0);
  });
}

test('valid cents and exact column boundary are accepted without rounding', () => {
  for (const value of [0.01, 1050, 1050.01, 999999999999.99]) assert.equal(parseBidAmount(value), value);
  assert.equal(parseBidAmount('1050.10'), 1050.1);
  assert.equal(parseBidAmount('999999999999.99'), 999999999999.99);
  assert.equal(parseBidAmount('999999999999.991'), null);
  assert.equal(parseBidAmount('1000000000000'), null);
});
