'use strict';

// Live HTTP + PostgreSQL checks. These are not replaced by the controlled-client
// unit tests when PostgreSQL is unavailable.
const ROUTE = 'POST /auctions/:id/bids';
const CASES = ['stored-bid', 'same-request-replay', 'other-bidder-conflict', 'changed-amount-conflict', 'invalid-amount-no-effect'];
const SCENARIOS = CASES.map(name => `${ROUTE} rc2-${name}`);

async function runBidRegressions({ request, pool, port, auctionId, bidderToken, bidderBToken, bidderId, runId, acceptedBid, push }) {
  async function snapshot() {
    const auction = await pool.query('SELECT current_price, version, status, extended_until FROM auctions WHERE id = $1', [auctionId]);
    const bids = await pool.query('SELECT id, bidder_user_id, amount, idempotency_key FROM bids WHERE auction_id = $1 ORDER BY id', [auctionId]);
    const events = await pool.query('SELECT COUNT(*)::int AS count FROM auction_events WHERE auction_id = $1', [auctionId]);
    return { auction: auction.rows[0], bids: bids.rows, events: events.rows[0].count };
  }
  const original = await snapshot();
  const first = original.bids[0];
  push(ROUTE, SCENARIOS[0], { bidCount: 1, amount: 1050, price: 1050, correctBidder: true, matchesResponse: true }, {
    bidCount: original.bids.length, amount: Number(first?.amount), price: Number(original.auction?.current_price),
    correctBidder: first?.bidder_user_id === bidderId, matchesResponse: first?.id === acceptedBid?.id,
  }, { effect: true, objective: 'الرد الأول يطابق المزايدة والمبلغ والمالك المحفوظين في PostgreSQL' });

  const cases = [
    { token: bidderToken, amount: 1050, status: 200, code: null, replay: true },
    { token: bidderBToken, amount: 1050, status: 409, code: 'BID_IDEMPOTENCY_CONFLICT', replay: false },
    { token: bidderToken, amount: 1100, status: 409, code: 'BID_IDEMPOTENCY_CONFLICT', replay: false },
  ];
  for (let i = 0; i < cases.length; i += 1) {
    const item = cases[i];
    const response = await request(port, 'POST', `/auctions/${auctionId}/bids`, {
      token: item.token, body: { amount: item.amount, idempotencyKey: `${runId}-ok` },
    });
    const state = await snapshot();
    push(ROUTE, SCENARIOS[i + 1], { status: item.status, code: item.code, replay: item.replay, responseSafe: true, unchanged: true, leak: false }, {
      status: response.status, code: response.json?.code || null, replay: response.json?.replay === true,
      responseSafe: item.replay ? response.json?.bid?.id === first?.id : !response.json?.bid,
      unchanged: JSON.stringify(state) === JSON.stringify(original), leak: response.leak,
    }, { effect: true, objective: 'إعادة الطلب أو تعارضه لا يغير السعر أو الإصدار أو المزايدات أو الأحداث' });
  }

  const invalidAmounts = [null, true, {}, [], '', 'NaN', -1, 0, 1050.001, 1000000000000, 1e308];
  const responses = [];
  for (let i = 0; i < invalidAmounts.length; i += 1) {
    responses.push(await request(port, 'POST', `/auctions/${auctionId}/bids`, {
      token: bidderToken, body: { amount: invalidAmounts[i], idempotencyKey: `${runId}-invalid-${i}` },
    }));
  }
  const after = await snapshot();
  push(ROUTE, SCENARIOS[4], {
    statuses: invalidAmounts.map(() => 400), codes: invalidAmounts.map(() => 'BID_AMOUNT_INVALID'), unchanged: true, leak: false,
  }, {
    statuses: responses.map(x => x.status), codes: responses.map(x => x.json?.code),
    unchanged: JSON.stringify(after) === JSON.stringify(original), leak: responses.some(x => x.leak),
  }, { effect: true, objective: 'رفض المبالغ غير الصالحة دون تغيير المزاد أو إضافة مزايدات وأحداث' });
}

module.exports = { SCENARIOS, runBidRegressions };
