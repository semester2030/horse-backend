'use strict';

const http = require('http');

const payload = Buffer.from(JSON.stringify({
  amount: Number(process.env.BID_AMOUNT),
  idempotencyKey: process.env.BID_KEY,
}));

const req = http.request({
  hostname: '127.0.0.1',
  port: Number(process.env.BID_PORT),
  path: `/auctions/${process.env.BID_AUCTION}/bids`,
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    'content-length': payload.length,
    authorization: `Bearer ${process.env.BID_TOKEN}`,
  },
}, (res) => {
  const chunks = [];
  res.on('data', (chunk) => chunks.push(chunk));
  res.on('end', () => {
    process.stdout.write(JSON.stringify({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
  });
});
req.on('error', (err) => {
  process.stdout.write(JSON.stringify({ status: 0, body: err.message }));
  process.exitCode = 1;
});
req.write(payload);
req.end();
