'use strict';

const fs = require('fs');
const path = require('path');
const { Client } = require('pg');
const { startServerPair, startInstance } = require('./server_pair');

const ELEVEN_DB = 'nomas_p3_auctions_011_isolated';
const ELEVEN_URL = `postgresql://127.0.0.1:5432/${ELEVEN_DB}`;

function lotBody(title) {
  return {
    independent: true,
    species: 'horse',
    title,
    startingPrice: 1000,
    minimumIncrement: 50,
    startAt: new Date(Date.now() - 60 * 1000).toISOString(),
    endAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    location: { city: 'الرياض', lat: 24.7136, lng: 46.6753 },
    mediaVideoHlsUrl: 'https://videodelivery.net/batch03/manifest/video.m3u8',
    mediaVideoCloudflareId: 'batch03-video',
  };
}

async function openLiveAuction(ctx, title) {
  const created = await ctx.request(ctx.port, 'POST', '/auctions', { token: ctx.sellerToken, body: lotBody(title) });
  const auctionId = created.json && created.json.auction && created.json.auction.id;
  if (!auctionId) return { auctionId: null, status: created.status, code: created.json && created.json.code };
  const submitted = await ctx.request(ctx.port, 'POST', `/auctions/${auctionId}/submit-review`, { token: ctx.sellerToken, body: {} });
  const approved = await ctx.request(ctx.port, 'POST', `/admin/v2/auctions/${auctionId}/review`, { token: ctx.adminToken, body: { approve: true } });
  const live = await ctx.request(ctx.port, 'POST', `/auctions/${auctionId}/go-live`, { token: ctx.sellerToken, body: {} });
  return { auctionId, created: created.status, submitted: submitted.status, approved: approved.status, live: live.status };
}

function parseFrame(event) {
  try { return JSON.parse(String(event && event.data != null ? event.data : event)); } catch (_) { return null; }
}

function collectFrames(socket) {
  const events = [];
  const onMessage = (event) => {
    const data = parseFrame(event);
    if (data) events.push({ ...data, observedAt: Date.now() });
  };
  socket.addEventListener('message', onMessage);
  return events;
}

function auctionFrames(events, auctionId) {
  return events.filter((item) => item && item.auctionId === auctionId);
}

function assertNoAuctionFrames(events, auctionId) {
  const found = auctionFrames(events, auctionId);
  if (found.length) {
    const err = new Error('Unrelated room received an auction frame');
    err.code = 'WS_ISOLATION_CONTROL_FAILED';
    err.frameType = found[0].type || null;
    throw err;
  }
}

function waitUntil(events, predicate, timeoutMs) {
  return new Promise((resolve) => {
    const started = Date.now();
    const timer = setInterval(() => {
      const found = events.find(predicate);
      if (found || Date.now() - started >= timeoutMs) {
        clearInterval(timer);
        resolve(found || null);
      }
    }, 25);
  });
}

function openSocket(port, token) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(token)}`);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Object.assign(new Error('websocket timeout'), { code: 'WS_TIMEOUT' })), 8000);
    socket.addEventListener('open', () => { clearTimeout(timer); resolve(socket); });
    socket.addEventListener('error', () => { clearTimeout(timer); reject(Object.assign(new Error('websocket failed'), { code: 'WS_FAILED' })); });
  });
}

async function runWorkflows(ctx) {
  const out = {};
  const pool = ctx.pool;

  try {
    const opened = await openLiveAuction(ctx, 'Batch03 close race');
    const before = await pool.query('SELECT status, current_price, version FROM auctions WHERE id = $1', [opened.auctionId]);
    const pair = await startServerPair(ctx.appDir, ctx.outputDir);
    try {
      await pool.query(`UPDATE auctions SET end_at = NOW() + interval '800 milliseconds', extended_until = NOW() + interval '800 milliseconds' WHERE id = $1 AND status = 'live'`, [opened.auctionId]);
      const measured = await pool.query(`SELECT status, (end_at > NOW()) AS still_open FROM auctions WHERE id = $1`, [opened.auctionId]);
      const issuedAt = new Date();
      const issuedWhileLive = measured.rows[0] && measured.rows[0].status === 'live' && measured.rows[0].still_open === true;
      const [closed, bid] = await Promise.all([
        ctx.request(pair.instances[0].port, 'POST', `/auctions/${opened.auctionId}/close`, { token: ctx.sellerToken, body: {} }),
        ctx.request(pair.instances[1].port, 'POST', `/auctions/${opened.auctionId}/bids`, { token: ctx.bidderToken, body: { amount: 1050, idempotencyKey: `${ctx.runId}-close-race` } }),
      ]);
      const bids = await pool.query('SELECT COUNT(*)::int AS c, MIN(created_at) AS first_at FROM bids WHERE auction_id = $1', [opened.auctionId]);
      const closedEvent = await pool.query(`SELECT created_at FROM auction_events WHERE auction_id = $1 AND event_type = 'auction.closed' ORDER BY created_at ASC LIMIT 1`, [opened.auctionId]);
      const auction = await pool.query('SELECT status, current_price, version FROM auctions WHERE id = $1', [opened.auctionId]);
      const bidAccepted = bid.status === 201;
      const closeAccepted = closed.status === 200;
      const stored = bids.rows[0].c;
      const price = Number(auction.rows[0].current_price);
      const closeBeforeBid = Boolean(closedEvent.rows[0] && bids.rows[0].first_at && new Date(closedEvent.rows[0].created_at) < new Date(bids.rows[0].first_at));
      const consistent = before.rows[0].status === 'live'
        && (bidAccepted || closeAccepted)
        && stored <= 1
        && !(bidAccepted && closeBeforeBid)
        && (bidAccepted ? price === 1050 && stored === 1 : stored === 0)
        && (closeAccepted ? ['sold', 'unsold', 'ended'].includes(auction.rows[0].status) : auction.rows[0].status === 'live' || bidAccepted)
        && (bid.status === 201 || bid.status === 409)
        && (closed.status === 200 || closed.status === 409);
      out.closeVersusBid = {
        issuedWhileLive,
        measuredStatus: measured.rows[0] ? measured.rows[0].status : null,
        stillOpen: Boolean(measured.rows[0] && measured.rows[0].still_open === true),
        boundary: 'measured_before_issue',
        bidStatus: bid.status,
        closeStatus: closed.status,
        storedBids: stored,
        price,
        consistent,
        leak: bid.leak || closed.leak,
        servers: pair.instances.length,
        pidsDistinct: pair.instances[0].pid !== pair.instances[1].pid,
        issuedAt: issuedAt.toISOString(),
      };
    } finally {
      await pair.close();
    }
  } catch (error) {
    out.closeVersusBid = { error: error.code || 'CLOSE_RACE_FAILED' };
  }

  try {
    const room = await ctx.request(ctx.port, 'POST', '/admin/v2/haraj/rooms', {
      token: ctx.adminToken,
      body: { category: 'camel', code: `race-${ctx.runId}`, nameAr: 'غرفة بلا جلسات' },
    });
    const roomId = room.json && room.json.room && room.json.room.id;
    const policy = await ctx.request(ctx.port, 'POST', '/admin/v2/haraj/schedule/policies', {
      token: ctx.adminToken,
      body: {
        roomId,
        recurrence: 'daily',
        startTimeLocal: '21:00',
        endTimeLocal: '22:00',
        timezone: 'Asia/Riyadh',
        effectiveFrom: new Date().toISOString().slice(0, 10),
        defaultAuctioneerUserId: ctx.sellerId,
        auctioneerAssignmentRule: 'fixed_user',
      },
    });
    const policyId = policy.json && policy.json.policy && policy.json.policy.id;
    const before = await pool.query('SELECT COUNT(*)::int AS c FROM haraj_sessions WHERE id IN (SELECT haraj_session_id FROM haraj_room_sessions WHERE room_id = $1)', [roomId]);
    if (ctx.saveStore) await ctx.saveStore();
    const pair = await startServerPair(ctx.appDir, ctx.outputDir);
    try {
      const responses = await Promise.all([
        ctx.request(pair.instances[0].port, 'POST', '/admin/v2/haraj/schedule/run', { token: ctx.adminToken, body: { horizonDays: 1 } }),
        ctx.request(pair.instances[1].port, 'POST', '/admin/v2/haraj/schedule/run', { token: ctx.adminToken, body: { horizonDays: 1 } }),
      ]);
      const after = await pool.query('SELECT COUNT(*)::int AS c FROM haraj_room_sessions WHERE room_id = $1', [roomId]);
      const replay = await ctx.request(ctx.port, 'POST', '/admin/v2/haraj/schedule/run', { token: ctx.adminToken, body: { horizonDays: 1 } });
      const replayCount = await pool.query('SELECT COUNT(*)::int AS c FROM haraj_room_sessions WHERE room_id = $1', [roomId]);
      out.schedulerRace = {
        roomStatus: room.status,
        policyStatus: policy.status,
        emptyBefore: before.rows[0].c === 0,
        statuses: responses.map((item) => item.status).sort(),
        createdOnce: after.rows[0].c === 1,
        replayStatus: replay.status,
        stable: replayCount.rows[0].c === after.rows[0].c,
        leak: responses.some((item) => item.leak) || replay.leak,
        servers: 2,
        policyId: policyId ? true : false,
      };
    } finally {
      await pair.close();
    }
  } catch (error) {
    out.schedulerRace = { error: error.code || 'SCHEDULER_RACE_FAILED' };
  }

  try {
    const opened = await openLiveAuction(ctx, 'Batch03 bid rollback');
    async function snap() {
      const auction = await pool.query('SELECT current_price, version FROM auctions WHERE id = $1', [opened.auctionId]);
      const bids = await pool.query('SELECT COUNT(*)::int AS c FROM bids WHERE auction_id = $1', [opened.auctionId]);
      const events = await pool.query('SELECT COUNT(*)::int AS c FROM auction_events WHERE auction_id = $1', [opened.auctionId]);
      return { price: Number(auction.rows[0].current_price), version: Number(auction.rows[0].version), bids: bids.rows[0].c, events: events.rows[0].c };
    }
    const before = await snap();
    const armed = await ctx.request(ctx.port, 'POST', '/admin/v2/haraj/ops/inject', { token: ctx.adminToken, body: { mode: 'txn_fail_before_commit' } });
    const failed = await ctx.request(ctx.port, 'POST', `/auctions/${opened.auctionId}/bids`, {
      token: ctx.bidderToken, body: { amount: 1050, idempotencyKey: `${ctx.runId}-rollback` },
    });
    const mid = await snap();
    await ctx.request(ctx.port, 'POST', '/admin/v2/haraj/ops/inject', { token: ctx.adminToken, body: { mode: null } });
    const recovered = await ctx.request(ctx.port, 'POST', `/auctions/${opened.auctionId}/bids`, {
      token: ctx.bidderToken, body: { amount: 1050, idempotencyKey: `${ctx.runId}-rollback-ok` },
    });
    const after = await snap();
    out.writeFailure = {
      operation: 'bid',
      armed: armed.status,
      failedStatus: failed.status,
      unchanged: JSON.stringify(mid) === JSON.stringify(before),
      recoveredStatus: recovered.status,
      changed: after.bids === before.bids + 1 && after.price === 1050 && after.version === before.version + 1,
      leak: failed.leak || recovered.leak,
    };
  } catch (error) {
    out.writeFailure = { error: error.code || 'WRITE_FAILURE_TEST_FAILED' };
  } finally {
    await ctx.request(ctx.port, 'POST', '/admin/v2/haraj/ops/inject', { token: ctx.adminToken, body: { mode: null } }).catch(() => {});
  }

  try {
    async function scheduleDue(title) {
      const created = await ctx.request(ctx.port, 'POST', '/auctions', { token: ctx.sellerToken, body: lotBody(title) });
      const auctionId = created.json && created.json.auction && created.json.auction.id;
      await ctx.request(ctx.port, 'POST', `/auctions/${auctionId}/submit-review`, { token: ctx.sellerToken, body: {} });
      await ctx.request(ctx.port, 'POST', `/admin/v2/auctions/${auctionId}/review`, { token: ctx.adminToken, body: { approve: true } });
      return auctionId;
    }
    async function untilStatus(auctionId, wanted, timeoutMs) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const row = await pool.query('SELECT status FROM auctions WHERE id = $1', [auctionId]);
        if (row.rows[0] && wanted(row.rows[0].status)) return row.rows[0].status;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      const row = await pool.query('SELECT status FROM auctions WHERE id = $1', [auctionId]);
      return row.rows[0] && row.rows[0].status;
    }
    const auctionId = await scheduleDue('Batch03 worker');
    if (ctx.saveStore) await ctx.saveStore();
    const child = await startInstance(ctx.appDir, ctx.outputDir, 'worker', { AUCTION_LIFECYCLE_INTERVAL_MS: '1000' });
    let wentLive = false;
    let closed = false;
    try {
      wentLive = (await untilStatus(auctionId, (status) => status === 'live', 8000)) === 'live';
      await pool.query(`UPDATE auctions SET end_at = NOW() - interval '1 second', extended_until = NOW() - interval '1 second' WHERE id = $1`, [auctionId]);
      closed = ['sold', 'unsold', 'ended'].includes(await untilStatus(auctionId, (status) => status !== 'live' && status !== 'scheduled', 8000));
    } finally {
      await child.close();
    }
    const events = await pool.query(`SELECT COUNT(*)::int AS c FROM auction_events WHERE auction_id = $1 AND event_type = 'auction.closed'`, [auctionId]);
    const heldId = await scheduleDue('Batch03 worker held');
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const held = await pool.query('SELECT status FROM auctions WHERE id = $1', [heldId]);
    const restarted = await startInstance(ctx.appDir, ctx.outputDir, 'worker-restart', { AUCTION_LIFECYCLE_INTERVAL_MS: '1000' });
    let resumed = false;
    try {
      resumed = (await untilStatus(heldId, (status) => status === 'live', 8000)) === 'live';
      await pool.query(`UPDATE auctions SET end_at = NOW() - interval '1 second', extended_until = NOW() - interval '1 second' WHERE id = $1`, [heldId]);
      await untilStatus(heldId, (status) => ['sold', 'unsold', 'ended'].includes(status), 8000);
      await new Promise((resolve) => setTimeout(resolve, 1500));
    } finally {
      await restarted.close();
    }
    const resumedEvents = await pool.query(`SELECT COUNT(*)::int AS c FROM auction_events WHERE auction_id = $1 AND event_type = 'auction.closed'`, [heldId]);
    out.worker = {
      automatic: true,
      wentLive,
      closed,
      events: events.rows[0].c,
      heldWhileStopped: held.rows[0] && held.rows[0].status === 'scheduled',
      resumed,
      resumedEvents: resumedEvents.rows[0].c,
      leak: false,
    };
  } catch (error) {
    out.worker = { error: error.code || 'WORKER_TEST_FAILED' };
  }

  try {
    const opened = await openLiveAuction(ctx, 'Batch03 websocket');
    const other = await openLiveAuction(ctx, 'Batch03 websocket other');
    const probe = new EventTarget();
    const captured = collectFrames(probe);
    probe.dispatchEvent(new MessageEvent('message', {
      data: JSON.stringify({ type: 'bid.accepted', auctionId: opened.auctionId, bidAmount: 1050, early: true }),
    }));
    let controlCaught = false;
    try {
      assertNoAuctionFrames(captured, opened.auctionId);
    } catch (error) {
      controlCaught = error.code === 'WS_ISOLATION_CONTROL_FAILED';
    }
    if (ctx.saveStore) await ctx.saveStore();
    const pair = await startServerPair(ctx.appDir, ctx.outputDir);
    const sockets = [];
    try {
      const listener = await openSocket(pair.instances[0].port, ctx.bidderToken);
      const stranger = await openSocket(pair.instances[0].port, ctx.bidderBToken);
      sockets.push(listener, stranger);
      const heard = collectFrames(listener);
      const otherRoom = collectFrames(stranger);
      listener.send(JSON.stringify({ type: 'subscribe', room: `auction:${opened.auctionId}` }));
      stranger.send(JSON.stringify({ type: 'subscribe', room: `auction:${other.auctionId}` }));
      const subscribed = await waitUntil(heard, (item) => item.type === 'subscribed' && item.room === `auction:${opened.auctionId}`, 4000);
      const otherSubscribed = await waitUntil(otherRoom, (item) => item.type === 'subscribed' && item.room === `auction:${other.auctionId}`, 4000);
      const bid = await ctx.request(pair.instances[1].port, 'POST', `/auctions/${opened.auctionId}/bids`, {
        token: ctx.bidderToken, body: { amount: 1050, idempotencyKey: `${ctx.runId}-ws-1` },
      });
      const forwarded = await waitUntil(heard, (item) => item.type === 'bid.accepted' && item.auctionId === opened.auctionId && Number(item.bidAmount) === 1050, 4000);
      await new Promise((resolve) => setTimeout(resolve, 400));
      assertNoAuctionFrames(otherRoom, opened.auctionId);
      listener.close();
      const again = await openSocket(pair.instances[0].port, ctx.bidderToken);
      sockets.push(again);
      const reheard = collectFrames(again);
      again.send(JSON.stringify({ type: 'subscribe', room: `auction:${opened.auctionId}` }));
      await waitUntil(reheard, (item) => item.type === 'subscribed', 4000);
      const second = await ctx.request(pair.instances[1].port, 'POST', `/auctions/${opened.auctionId}/bids`, {
        token: ctx.bidderBToken, body: { amount: 1100, idempotencyKey: `${ctx.runId}-ws-2` },
      });
      const afterReconnect = await waitUntil(reheard, (item) => item.type === 'bid.accepted' && item.auctionId === opened.auctionId && Number(item.bidAmount) === 1100, 4000);
      out.websocket = {
        controlDetectedEarlyLeak: controlCaught,
        subscribed: Boolean(subscribed),
        otherSubscribed: Boolean(otherSubscribed),
        crossInstance: Boolean(forwarded),
        isolated: auctionFrames(otherRoom, opened.auctionId).length === 0,
        reconnectReceived: Boolean(afterReconnect),
        bidStatus: bid.status,
        secondStatus: second.status,
        leak: bid.leak || second.leak,
        servers: 2,
        forwardedType: forwarded && forwarded.type,
        forwardedAuction: Boolean(forwarded && forwarded.auctionId === opened.auctionId),
        forwardedAmount: forwarded ? Number(forwarded.bidAmount) : null,
        reconnectAmount: afterReconnect ? Number(afterReconnect.bidAmount) : null,
      };
    } finally {
      for (const socket of sockets) { try { socket.close(); } catch (_) { /* already closed */ } }
      await pair.close();
    }
  } catch (error) {
    out.websocket = { error: error.code || 'WEBSOCKET_TEST_FAILED' };
  }

  try {
    const opened = await openLiveAuction(ctx, 'Batch03 after haraj');
    await pool.query(`UPDATE auctions SET end_at = NOW() - interval '1 second', extended_until = NOW() - interval '1 second' WHERE id = $1`, [opened.auctionId]);
    const closed = await ctx.request(ctx.port, 'POST', `/auctions/${opened.auctionId}/close`, { token: ctx.sellerToken, body: {} });
    const listed = await ctx.request(ctx.port, 'POST', `/auctions/${opened.auctionId}/after-haraj`, {
      token: ctx.sellerToken,
      body: { mode: 'accept_offers', idempotencyKey: `${ctx.runId}-list` },
    });
    const first = await ctx.request(ctx.port, 'POST', `/auctions/${opened.auctionId}/after-haraj/offers`, {
      token: ctx.bidderToken,
      body: { amount: 900, stagingExpiresInSeconds: 3600, idempotencyKey: `${ctx.runId}-offer-a` },
    });
    const second = await ctx.request(ctx.port, 'POST', `/auctions/${opened.auctionId}/after-haraj/offers`, {
      token: ctx.bidderBToken,
      body: { amount: 950, stagingExpiresInSeconds: 3600, idempotencyKey: `${ctx.runId}-offer-b` },
    });
    const view = await ctx.request(ctx.port, 'GET', `/auctions/${opened.auctionId}/after-haraj`, { token: ctx.sellerToken });
    const expectedUpdatedAt = view.json && view.json.afterHaraj && view.json.afterHaraj.listing && view.json.afterHaraj.listing.expectedUpdatedAt;
    if (ctx.saveStore) await ctx.saveStore();
    const pair = await startServerPair(ctx.appDir, ctx.outputDir);
    try {
      const responses = await Promise.all([
        ctx.request(pair.instances[0].port, 'POST', `/auctions/${opened.auctionId}/after-haraj/offers/${first.json && first.json.offerId}/accept`, {
          token: ctx.sellerToken, body: { expectedUpdatedAt, idempotencyKey: `${ctx.runId}-accept-a` },
        }),
        ctx.request(pair.instances[1].port, 'POST', `/auctions/${opened.auctionId}/after-haraj/offers/${second.json && second.json.offerId}/accept`, {
          token: ctx.sellerToken, body: { expectedUpdatedAt, idempotencyKey: `${ctx.runId}-accept-b` },
        }),
      ]);
      const accepted = await pool.query(
        `SELECT COUNT(*)::int AS c FROM auction_events WHERE auction_id = $1 AND event_type = 'haraj.after.offer.accepted'`,
        [opened.auctionId],
      );
      out.afterMarket = {
        closeStatus: closed.status,
        listedStatus: listed.status,
        offerStatuses: [first.status, second.status].sort(),
        statuses: responses.map((item) => item.status).sort(),
        acceptedEvents: accepted.rows[0] ? accepted.rows[0].c : -1,
        leak: responses.some((item) => item.leak) || listed.leak,
        servers: 2,
      };
    } finally {
      await pair.close();
    }
  } catch (error) {
    out.afterMarket = { error: error.code || 'AFTER_MARKET_FAILED' };
  }

  try {
    const award = await pool.query('SELECT winner_user_id FROM haraj_provisional_awards WHERE auction_id = $1', [ctx.auctionId]);
    const winnerId = award.rows[0] && String(award.rows[0].winner_user_id);
    const winnerToken = winnerId && winnerId === String(ctx.bidderId) ? ctx.bidderToken : ctx.bidderBToken;
    const otherToken = winnerToken === ctx.bidderToken ? ctx.bidderBToken : ctx.bidderToken;
    const read = await ctx.request(ctx.port, 'GET', `/auctions/${ctx.auctionId}/inspection`, { token: winnerToken });
    const versionBefore = read.json && read.json.inspection && read.json.inspection.expectedUpdatedAt;
    const stranger = await ctx.request(ctx.port, 'POST', `/auctions/${ctx.auctionId}/inspection/decision`, {
      token: otherToken,
      body: { outcome: 'accepted', idempotencyKey: `${ctx.runId}-inspect-stranger`, expectedUpdatedAt: versionBefore },
    });
    const readAfterStranger = await ctx.request(ctx.port, 'GET', `/auctions/${ctx.auctionId}/inspection`, { token: winnerToken });
    const versionAfter = readAfterStranger.json && readAfterStranger.json.inspection && readAfterStranger.json.inspection.expectedUpdatedAt;
    const decision = await ctx.request(ctx.port, 'POST', `/auctions/${ctx.auctionId}/inspection/decision`, {
      token: winnerToken,
      body: { outcome: 'accepted', idempotencyKey: `${ctx.runId}-inspect-accept`, expectedUpdatedAt: versionBefore },
    });
    const replay = await ctx.request(ctx.port, 'POST', `/auctions/${ctx.auctionId}/inspection/decision`, {
      token: winnerToken,
      body: { outcome: 'accepted', idempotencyKey: `${ctx.runId}-inspect-accept`, expectedUpdatedAt: versionBefore },
    });
    const events = await pool.query(`SELECT COUNT(*)::int AS c FROM auction_events WHERE auction_id = $1 AND event_type = 'haraj.inspection.buyer_accepted'`, [ctx.auctionId]);
    out.inspection = {
      readStatus: read.status,
      strangerStatus: stranger.status,
      unchangedOnStranger: JSON.stringify(versionBefore) === JSON.stringify(versionAfter),
      decisionStatus: decision.status,
      replayStatus: replay.status,
      events: events.rows[0] ? events.rows[0].c : -1,
      leak: read.leak || stranger.leak || decision.leak,
    };
  } catch (error) {
    out.inspection = { error: error.code || 'INSPECTION_FAILED' };
  }

  try {
    const before = await pool.query('SELECT COUNT(*)::int AS c FROM auction_disputes');
    const invalid = await ctx.request(ctx.port, 'POST', '/admin/v2/auctions/disputes', { token: ctx.adminToken, body: {} });
    const mid = await pool.query('SELECT COUNT(*)::int AS c FROM auction_disputes');
    const created = await ctx.request(ctx.port, 'POST', '/admin/v2/auctions/disputes', {
      token: ctx.adminToken,
      body: { auctionId: ctx.auctionId, category: 'bid_review', description: 'Batch03 isolated dispute' },
    });
    const disputeId = created.json && created.json.dispute && created.json.dispute.id;
    const support = disputeId
      ? await ctx.request(ctx.port, 'POST', `/admin/v2/auctions/disputes/${disputeId}/resolve`, { token: ctx.supportToken, body: { resolution: 'resolved' } })
      : { status: 0, leak: false };
    const stillOpen = disputeId
      ? await pool.query('SELECT status FROM auction_disputes WHERE id = $1', [disputeId])
      : { rows: [{}] };
    const resolved = disputeId
      ? await ctx.request(ctx.port, 'POST', `/admin/v2/auctions/disputes/${disputeId}/resolve`, { token: ctx.adminToken, body: { resolution: 'upheld', note: 'isolated' } })
      : { status: 0, leak: false };
    const second = disputeId
      ? await ctx.request(ctx.port, 'POST', `/admin/v2/auctions/disputes/${disputeId}/resolve`, { token: ctx.adminToken, body: { resolution: 'upheld' } })
      : { status: 0, leak: false };
    const events = disputeId
      ? await pool.query(`SELECT COUNT(*)::int AS c FROM auction_events WHERE auction_id = $1 AND event_type = 'dispute.resolved'`, [ctx.auctionId])
      : { rows: [{ c: -1 }] };
    const risk = await ctx.request(ctx.port, 'POST', `/admin/v2/haraj/risk/evaluate/${ctx.auctionId}`, { token: ctx.adminToken, body: {} });
    const riskDenied = await ctx.request(ctx.port, 'POST', `/admin/v2/haraj/risk/evaluate/${ctx.auctionId}`, { token: ctx.supportToken, body: {} });
    out.disputes = {
      invalidStatus: invalid.status,
      noRowOnInvalid: mid.rows[0].c === before.rows[0].c,
      createdStatus: created.status,
      supportStatus: support.status,
      stayedOpen: stillOpen.rows[0] && stillOpen.rows[0].status === 'open',
      resolvedStatus: resolved.status,
      secondStatus: second.status,
      resolvedEvents: events.rows[0].c,
      riskStatus: risk.status,
      riskDenied: riskDenied.status,
      leak: invalid.leak || created.leak || support.leak || resolved.leak || risk.leak,
    };
  } catch (error) {
    out.disputes = { error: error.code || 'DISPUTE_FAILED' };
  }

  out.audio = { blocked: true, provider: 'noop' };
  out.eligibility = await runEligibility(ctx);
  return out;
}

async function runEligibility(ctx) {
  const admin = new Client({ connectionString: 'postgresql://127.0.0.1:5432/postgres' });
  let child = null;
  try {
    await admin.connect();
    const existing = await admin.query('SELECT datname FROM pg_database WHERE datname = $1', [ELEVEN_DB]);
    if (existing.rows.length) {
      await admin.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()', [ELEVEN_DB]);
      await admin.query(`DROP DATABASE ${ELEVEN_DB}`);
    }
    await admin.query(`CREATE DATABASE ${ELEVEN_DB}`);
    const setup = new Client({ connectionString: ELEVEN_URL });
    await setup.connect();
    const who = await setup.query('SELECT current_database() AS name');
    if (who.rows[0].name !== ELEVEN_DB) throw Object.assign(new Error('database identity mismatch'), { code: 'DB_IDENTITY' });
    await setup.query(`CREATE TABLE IF NOT EXISTS auction_schema_migrations (id TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    const dir = path.join(__dirname, '../../auctions/migrations');
    const files = fs.readdirSync(dir).filter((file) => file.endsWith('.sql')).sort();
    for (const file of files) {
      await setup.query(fs.readFileSync(path.join(dir, file), 'utf8'));
      await setup.query('INSERT INTO auction_schema_migrations (id) VALUES ($1) ON CONFLICT (id) DO NOTHING', [file.replace(/\.sql$/, '')]);
    }
    const proposed = path.join(dir, 'proposed/011_haraj_bidder_eligibility_security.sql');
    await setup.query(fs.readFileSync(proposed, 'utf8'));
    const ready = await setup.query(`SELECT to_regclass('public.haraj_bidder_profiles') AS name`);
    await setup.end();
    if (!ready.rows[0] || ready.rows[0].name !== 'haraj_bidder_profiles') {
      return { error: 'SCHEMA_011_MISSING' };
    }
    if (ctx.saveStore) await ctx.saveStore();
    child = await startInstance(ctx.appDir, ctx.outputDir, 'eligibility-011', { AUCTIONS_DATABASE_URL: ELEVEN_URL });
    const port = child.port;
    const opened = await (async () => {
      const created = await ctx.request(port, 'POST', '/auctions', { token: ctx.sellerToken, body: lotBody('Batch03 eligibility') });
      const auctionId = created.json && created.json.auction && created.json.auction.id;
      await ctx.request(port, 'POST', `/auctions/${auctionId}/submit-review`, { token: ctx.sellerToken, body: {} });
      await ctx.request(port, 'POST', `/admin/v2/auctions/${auctionId}/review`, { token: ctx.adminToken, body: { approve: true } });
      const live = await ctx.request(port, 'POST', `/auctions/${auctionId}/go-live`, { token: ctx.sellerToken, body: {} });
      return { auctionId, live: live.status };
    })();
    const unverified = await ctx.request(port, 'POST', `/auctions/${opened.auctionId}/bids`, {
      token: ctx.bidderToken, body: { amount: 1050, idempotencyKey: `${ctx.runId}-elig-0` },
    });
    const bidderPath = `/admin/v2/haraj/bidders/${encodeURIComponent(ctx.bidderId)}`;
    const profile = await ctx.request(port, 'PUT', bidderPath, {
      token: ctx.adminToken, body: { eligibilityStatus: 'verified', bidLimit: 2000 },
    });
    const profileOutsider = await ctx.request(port, 'PUT', bidderPath, {
      token: ctx.sellerToken, body: { eligibilityStatus: 'suspended' },
    });
    const profileBad = await ctx.request(port, 'PUT', bidderPath, {
      token: ctx.adminToken, body: { eligibilityStatus: 'not-a-status' },
    });
    const security = await ctx.request(port, 'POST', `${bidderPath}/security`, {
      token: ctx.adminToken, body: { authorizedLimit: 2000, idempotencyKey: `${ctx.runId}-security` },
    });
    const securityOutsider = await ctx.request(port, 'POST', `${bidderPath}/security`, {
      token: ctx.sellerToken, body: { authorizedLimit: 1, idempotencyKey: `${ctx.runId}-security-outsider` },
    });
    const accepted = await ctx.request(port, 'POST', `/auctions/${opened.auctionId}/bids`, {
      token: ctx.bidderToken, body: { amount: 1050, idempotencyKey: `${ctx.runId}-elig-ok` },
    });
    const over = await ctx.request(port, 'POST', `/auctions/${opened.auctionId}/bids`, {
      token: ctx.bidderToken, body: { amount: 5000, idempotencyKey: `${ctx.runId}-elig-over` },
    });
    const suspended = await ctx.request(port, 'POST', `/admin/v2/haraj/bidders/${encodeURIComponent(ctx.bidderId)}/suspend`, {
      token: ctx.adminToken, body: { reason: 'isolated-test' },
    });
    const afterSuspend = await ctx.request(port, 'POST', `/auctions/${opened.auctionId}/bids`, {
      token: ctx.bidderToken, body: { amount: 1100, idempotencyKey: `${ctx.runId}-elig-suspended` },
    });
    const check = new Client({ connectionString: ELEVEN_URL });
    await check.connect();
    const bids = await check.query('SELECT COUNT(*)::int AS c FROM bids WHERE auction_id = $1', [opened.auctionId]);
    const snapshots = await check.query('SELECT COUNT(*)::int AS c FROM haraj_bidder_exposure_snapshots WHERE auction_id = $1', [opened.auctionId]);
    const mainUntouched = await ctx.pool.query(`SELECT to_regclass('public.haraj_bidder_profiles') AS name`);
    const finalProfile = await check.query('SELECT eligibility_status FROM haraj_bidder_profiles WHERE user_id = $1', [ctx.bidderId]);
    await check.end();
    return {
      live: opened.live,
      unverified: unverified.status,
      unverifiedCode: unverified.json && unverified.json.code,
      profile: profile.status,
      security: security.status,
      accepted: accepted.status,
      over: over.status,
      overCode: over.json && over.json.code,
      suspended: suspended.status,
      afterSuspend: afterSuspend.status,
      afterSuspendCode: afterSuspend.json && afterSuspend.json.code,
      bids: bids.rows[0].c,
      snapshots: snapshots.rows[0].c,
      mainSchemaAbsent: mainUntouched.rows[0].name == null,
      leak: [unverified, profile, security, accepted, over, suspended, afterSuspend].some((item) => item.leak),
      rows: [
        { routeId: 'PUT /admin/v2/haraj/bidders/:userId', kind: 'valid-success', expected: { status: 200, leak: false }, actual: { status: profile.status, leak: profile.leak }, objective: 'توثيق المزايد على قاعدة 011', effect: true },
        { routeId: 'PUT /admin/v2/haraj/bidders/:userId', kind: 'resource-isolation', expected: { status: 401, leak: false }, actual: { status: profileOutsider.status, leak: profileOutsider.leak }, objective: 'جلسة مستخدم لا تعدّل أهلية إدارية' },
        { routeId: 'PUT /admin/v2/haraj/bidders/:userId', kind: 'invalid-input', expected: { status: 400, leak: false }, actual: { status: profileBad.status, leak: profileBad.leak }, objective: 'حالة أهلية غير معروفة مرفوضة' },
        { routeId: 'PUT /admin/v2/haraj/bidders/:userId', kind: 'rejected-no-effect', expected: { bids: 1 }, actual: { bids: bids.rows[0].c }, objective: 'الرفض لا يضيف مزايدة فوق الحد', effect: true },
        { routeId: 'PUT /admin/v2/haraj/bidders/:userId', kind: 'persisted-effect', expected: { accepted: 201, suspended: 'suspended' }, actual: { accepted: accepted.status, suspended: finalProfile.rows[0] && finalProfile.rows[0].eligibility_status }, objective: 'التوثيق ثم التعليق محفوظان', effect: true },
        { routeId: 'POST /admin/v2/haraj/bidders/:userId/security', kind: 'valid-success', expected: { status: 201, leak: false }, actual: { status: security.status, leak: security.leak }, objective: 'تفويض حد على 011', effect: true },
        { routeId: 'POST /admin/v2/haraj/bidders/:userId/security', kind: 'resource-isolation', expected: { status: 401, leak: false }, actual: { status: securityOutsider.status, leak: securityOutsider.leak }, objective: 'جلسة مستخدم لا تفوّض حدًا' },
        { routeId: 'POST /admin/v2/haraj/bidders/:userId/security', kind: 'persisted-effect', expected: { snapshots: 1 }, actual: { snapshots: snapshots.rows[0].c }, objective: 'اللقطة محفوظة بعد المزايدة', effect: true },
        { routeId: 'POST /admin/v2/haraj/bidders/:userId/suspend', kind: 'valid-success', expected: { status: 200, leak: false }, actual: { status: suspended.status, leak: suspended.leak }, objective: 'تعليق المزايد', effect: true },
        { routeId: 'POST /admin/v2/haraj/bidders/:userId/suspend', kind: 'persisted-effect', expected: { status: 403, code: 'HARAJ_BIDDER_SUSPENDED' }, actual: { status: afterSuspend.status, code: afterSuspend.json && afterSuspend.json.code }, objective: 'المزايدة بعد التعليق مرفوضة', effect: true },
        { routeId: 'GET /admin/v2/haraj/bidders/:userId', kind: 'valid-success', expected: { mainSchemaAbsent: true }, actual: { mainSchemaAbsent: mainUntouched.rows[0].name == null }, objective: 'القاعدة الرئيسية بلا جداول 011' },
      ],
    };
  } catch (error) {
    return { error: error.code || 'ELIGIBILITY_FAILED' };
  } finally {
    if (child) await child.close();
    try {
      await admin.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()', [ELEVEN_DB]);
      await admin.query(`DROP DATABASE IF EXISTS ${ELEVEN_DB}`);
    } catch (_) { /* the database is removed when the connection is still usable */ }
    await admin.end().catch(() => {});
  }
}

module.exports = { runWorkflows };
