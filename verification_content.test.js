'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { inspectVerification } = require('./verification_content');
const samples = require('./verification_samples');

test('readable jpeg png webp and pdf are accepted', () => {
  assert.equal(inspectVerification(samples.jpeg), 'image/jpeg');
  assert.equal(inspectVerification(samples.png()), 'image/png');
  assert.equal(inspectVerification(samples.webp), 'image/webp');
  assert.equal(inspectVerification(samples.pdf()), 'application/pdf');
});

test('a four-byte jpeg and a signed fragment are rejected', () => {
  assert.equal(inspectVerification(samples.truncatedJpeg), null);
  assert.equal(inspectVerification(samples.signedGarbageJpeg), null);
});

test('a file that only starts with a pdf signature is rejected', () => {
  assert.equal(inspectVerification(samples.fakePdf), null);
  assert.equal(inspectVerification(Buffer.from('%PDF-')), null);
});

test('a readable jpeg can be padded to an exact size', () => {
  const sized = samples.jpegOfSize(samples.jpeg.length + 100);
  assert.equal(sized.length, samples.jpeg.length + 100);
  assert.equal(inspectVerification(sized), 'image/jpeg');
});
