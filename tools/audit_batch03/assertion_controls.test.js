'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const controls = require('./assertion_controls');
const { buildReview } = require('./route_trace');

test('booking ownership fails when a foreign id is included', () => {
  const own = [{ id: 'b1', status: 'requested', requestedByUserId: 'seller', hostId: 'h1', auctionId: 'a1' }];
  const foreign = [{ id: 'b2', status: 'requested', requestedByUserId: 'bidder', hostId: 'h2', auctionId: 'a2' }];
  assert.equal(controls.listsExcludeForeign({
    ownIds: ['b1'], foreignIds: ['b2'], ownList: own, foreignList: foreign,
  }), true);
  assert.equal(controls.listsExcludeForeign({
    ownIds: ['b1'], foreignIds: ['b2'], ownList: own.concat(foreign), foreignList: foreign,
  }), false);
  assert.equal(controls.bookingFieldsMatch(own, 'b1', { status: 'requested', hostId: 'h1' }), true);
  assert.equal(controls.bookingFieldsMatch(own, 'b1', { status: 'accepted', hostId: 'h1' }), false);
});

test('a snapshot taken before rejection stays green after a later write, and a reread does not', () => {
  const before = { title: 'عنوان معدل', enabled: false };
  const changed = { title: 'اختراق', enabled: true };
  assert.equal(controls.legacySnapshot(before), true);
  assert.equal(controls.snapshotHeld(before, changed), false);
  assert.equal(controls.snapshotHeld(before, { title: 'عنوان معدل', enabled: false }), true);
});

test('the old prepare comparison passes after an extra write and the new one fails', () => {
  const before = { count: 1, ids: 'session-a' };
  const after = { count: 2, ids: 'session-a,session-b' };
  assert.equal(controls.legacyPrepareCount(before.count, after.count), before.count);
  assert.equal(controls.sessionsUnchanged(before, after), false);
  assert.equal(controls.sessionsUnchanged(before, { count: 1, ids: 'session-a' }), true);
});

test('id comparison uses identifiers from row objects', () => {
  assert.equal(controls.idsEqual([{ id: 'b' }, { id: 'a' }], [{ id: 'a' }, { id: 'b' }]), true);
  assert.equal(controls.idsEqual([{ id: 'a' }], [{ id: 'b' }]), false);
  assert.equal(controls.idsEqual([], []), true);
});

test('an empty host list fails when the table has rows', () => {
  const sqlRows = [{ id: 'h1', status: 'pending', city: 'الرياض' }];
  assert.equal(controls.hostListMatches({ returned: [], sqlRows, status: null }), false);
  assert.equal(controls.hostListMatches({
    returned: [{ id: 'h1', status: 'pending' }], sqlRows, status: 'pending',
  }), true);
  assert.equal(controls.hostListMatches({
    returned: [{ id: 'h1', status: 'active' }], sqlRows, status: 'pending',
  }), false);
});

test('admin routes keep requireAdminAuth and do not explain requireSessionUser', () => {
  const source = fs.readFileSync(path.join(__dirname, '../../auctions/routes.js'), 'utf8');
  const lines = source.split('\n');
  const admin = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (!/^\s*adminRouter\.(get|post|patch|put|delete)\(/.test(lines[i])) continue;
    const method = lines[i].match(/\.(get|post|patch|put|delete)\(/)[1].toUpperCase();
    const window = lines.slice(i, i + 12).join('\n');
    const rel = (window.match(/['`](\/[^'`]*)['`]/) || [, '/'])[1];
    admin.push({
      method,
      path: `/admin/v2${rel === '/' ? '' : rel}`.replace(/\/+/g, '/'),
      registrationLine: i + 1,
      admin: true,
      permission: 'إدارة',
    });
  }
  assert.ok(admin.length >= 39);
  let traced = 0;
  for (const route of admin) {
    const review = buildReview(route, source);
    assert.equal(/requireSessionUser/.test(review.permissionReason), false);
    assert.match(review.permissionReason, /requireAdminAuth/);
    assert.ok(review.executionTrace[0].includes(`auctions/routes.js:${route.registrationLine}`));
    if (review.traceReady) traced += 1;
    const lost = buildReview({ ...route, admin: false, permission: 'جلسة' }, source);
    assert.match(lost.permissionReason, /requireSessionUser/);
  }
  assert.ok(traced >= 39);
});

test('room commands resolve the live-room function instead of the first wrapper call', () => {
  const source = fs.readFileSync(path.join(__dirname, '../../auctions/routes.js'), 'utf8');
  const lines = source.split('\n');
  const wanted = [
    ['POST', '/auctions/haraj/rooms/:roomSessionId/ready', 'readyRoom'],
    ['POST', '/auctions/haraj/rooms/:roomSessionId/start', 'startRoom'],
    ['POST', '/admin/v2/haraj/room-sessions/:id/pause', 'pauseRoom'],
    ['POST', '/admin/v2/haraj/room-sessions/:id/resume', 'resumeRoom'],
    ['POST', '/admin/v2/haraj/room-sessions/:id/complete', 'completeRoom'],
  ];
  for (const [method, fullPath, fn] of wanted) {
    const rel = fullPath.replace('/admin/v2', '').replace('/auctions', '');
    const registration = lines.findIndex((text, index) => {
      if (!new RegExp(`(?:adminRouter|router)\\.${method.toLowerCase()}\\(`).test(text)) return false;
      const window = lines.slice(index, index + 3).join('\n');
      return window.includes(`'${rel}'`) && window.includes(fn);
    });
    assert.ok(registration >= 0, fullPath);
    const review = buildReview({
      method,
      path: fullPath,
      registrationLine: registration + 1,
      admin: fullPath.startsWith('/admin/'),
      permission: fullPath.startsWith('/admin/') ? 'إدارة' : 'جلسة',
    }, source);
    assert.equal(review.serviceResolved, true, fullPath);
    assert.ok(review.executionTrace.some((item) => item.includes(`haraj_live_room.js:${fn}`) || item.includes(`:${fn}`)), review.executionTrace.join(' | '));
    assert.match(review.storageReason, new RegExp(fn));
  }
});
