'use strict';

async function selectAuctionWithLot(client, auctionId) {
  const { rows } = await client.query(
    `SELECT a.*, l.listing_id, l.video_id
     FROM auctions a JOIN auction_lots l ON l.id = a.lot_id WHERE a.id = $1`,
    [auctionId],
  );
  return rows[0] || null;
}

async function latestClosedEventPayload(client, auctionId) {
  const { rows } = await client.query(
    `SELECT payload FROM auction_events
     WHERE auction_id = $1 AND event_type = 'auction.closed'
     ORDER BY created_at DESC LIMIT 1`,
    [auctionId],
  );
  return rows[0]?.payload || {};
}

async function listAuctionEvents(db, auctionId) {
  const { rows } = await db.query(
    `SELECT id, event_type, payload, actor_user_id, created_at
     FROM auction_events WHERE auction_id = $1 ORDER BY created_at ASC`,
    [auctionId],
  );
  return rows;
}

async function readAuctionStatus(client, auctionId) {
  const { rows } = await client.query('SELECT status FROM auctions WHERE id = $1', [auctionId]);
  return rows[0]?.status;
}

async function probeAuctionCount(client, auctionId, readOnly) {
  let beforeUpdatedAt = null;
  if (auctionId) {
    const { rows } = await client.query('SELECT updated_at FROM auctions WHERE id = $1', [auctionId]);
    beforeUpdatedAt = rows[0]?.updated_at || null;
    if (rows[0] && !readOnly) {
      await client.query('UPDATE auctions SET updated_at = NOW() WHERE id = $1', [auctionId]);
    }
  }
  const { rows } = await client.query('SELECT COUNT(*)::int AS c FROM auctions');
  return { beforeUpdatedAt, count: rows[0].c };
}

module.exports = {
  selectAuctionWithLot,
  latestClosedEventPayload,
  listAuctionEvents,
  readAuctionStatus,
  probeAuctionCount,
};
