'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { functionSlice, sliceIsImplementation } = require('../audit_batch03/route_trace');

test('function bodies with destructured parameters are read past the parameter braces', () => {
  const source = fs.readFileSync(path.join(__dirname, '../../auctions/services/haraj_live_room.js'), 'utf8');
  const slice = functionSlice(source, 'readyRoom');
  assert.equal(sliceIsImplementation(slice), true);
  assert.match(slice, /HARAJ_ROOM_TRANSITION_INVALID/);
  assert.match(slice, /UPDATE haraj_room_sessions/);
  const signatureOnly = 'async function readyRoom(client, { roomSessionId, actorUserId, admin, idempotencyKey })';
  assert.equal(sliceIsImplementation(signatureOnly), false);
  const namedOnly = 'function readyRoom';
  assert.equal(functionSlice(namedOnly, 'readyRoom'), '');
});
