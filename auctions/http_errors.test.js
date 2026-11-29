'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { sendAuctionError } = require('./http_errors');

function response() {
  return {
    req: { correlationId: 'test-request' },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

test('503 retains service-unavailable status and safe domain code without internal text', () => {
  const res = response();
  const err = Object.assign(new Error('Migration 011 is not applied; private database details'), {
    status: 503, code: 'HARAJ_G10_SCHEMA_MISSING', details: { sql: 'private SQL' },
  });
  sendAuctionError(res, err);
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.code, 'HARAJ_G10_SCHEMA_MISSING');
  assert.equal(res.body.requestId, 'test-request');
  assert.equal(res.body.message, 'تعذر تنفيذ العملية');
  assert.equal(res.body.details, undefined);
});

test('unexpected database failures remain 500 without SQL message or SQLSTATE', () => {
  const res = response();
  sendAuctionError(res, Object.assign(new Error('relation secret_table does not exist'), { code: '42P01' }), 'AUCTION_QUERY_ERROR');
  assert.equal(res.statusCode, 500);
  assert.deepEqual(res.body, { message: 'تعذر تنفيذ العملية', code: 'AUCTION_QUERY_ERROR', requestId: 'test-request' });
});

test('invalid database identifier is normalized to safe 400', () => {
  const res = response();
  sendAuctionError(res, Object.assign(new Error('invalid input syntax for type uuid'), { code: '22P02' }));
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.code, 'INVALID_ID');
  assert.doesNotMatch(res.body.message, /syntax|uuid/);
});

test('business rejection retains its contract and audio continuity flag', () => {
  const res = response();
  sendAuctionError(res, { status: 409, code: 'AUDIO_NOT_READY', message: 'not ready', details: { retry: true }, biddingContinues: false }, 'AUDIO_ERROR', { biddingContinues: true });
  assert.equal(res.statusCode, 409);
  assert.deepEqual(res.body, { message: 'not ready', code: 'AUDIO_NOT_READY', details: { retry: true }, requestId: 'test-request', biddingContinues: false });
});
