'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('http');
const { JSON_BODY_LIMIT, MAX_PAGE_LIMIT, clampListQuery } = require('./input_limits');

function listen(app) {
  const server = http.createServer(app);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

test('JSON body over the declared limit is rejected', async () => {
  assert.equal(JSON_BODY_LIMIT, '100kb');
  const app = express();
  app.use(express.json({ limit: JSON_BODY_LIMIT }));
  app.post('/echo', (req, res) => res.json({ ok: true }));
  const server = await listen(app);
  const port = server.address().port;
  const body = JSON.stringify({ blob: 'x'.repeat(120 * 1024) });
  const status = await new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/echo',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
        },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode);
      },
    );
    req.on('error', reject);
    req.end(body);
  });
  assert.equal(status, 413);
  await new Promise((r) => server.close(r));
});

test('clampListQuery caps a large integer and rejects a negative offset', async () => {
  const app = express();
  app.use(clampListQuery);
  app.get('/p', (req, res) => res.json({ limit: req.listLimitValue, offset: req.listOffsetValue }));
  const server = await listen(app);
  try {
    const port = server.address().port;
    const capped = await new Promise((resolve, reject) => {
      http.get({ hostname: '127.0.0.1', port, path: '/p?limit=500&offset=0' }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) }));
      }).on('error', reject);
    });
    assert.equal(capped.status, 200);
    assert.equal(capped.body.limit, MAX_PAGE_LIMIT);
    const negative = await new Promise((resolve, reject) => {
      http.get({ hostname: '127.0.0.1', port, path: '/p?offset=-3' }, (res) => {
        res.resume();
        resolve(res.statusCode);
      }).on('error', reject);
    });
    assert.equal(negative, 400);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
