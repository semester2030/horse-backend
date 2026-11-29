'use strict';

process.env.AUCTIONS_DATABASE_URL = process.env.AUCTIONS_DATABASE_URL || 'postgresql://127.0.0.1:5432/nomas_rc15_auctions';
process.env.ENABLE_AUCTIONS = 'true';

const db = require('../../auctions/db');
const { placeBid } = require('../../auctions/services/bid_service');

const auctionId = process.argv[2];
const bidder = process.argv[3];
const amount = process.argv[4];
const key = process.argv[5];

db.withTransaction((client) => placeBid(client, {
  auctionId,
  bidderUserId: bidder,
  amount,
  idempotencyKey: key,
})).then((result) => {
  process.stdout.write(`${JSON.stringify({ ok: true, replay: Boolean(result.replay), amount: result.bid && result.bid.amount })}\n`);
  return db.closePool();
}).catch((err) => {
  process.stdout.write(`${JSON.stringify({ ok: false, code: err.code || 'ERROR' })}\n`);
  return db.closePool();
});
