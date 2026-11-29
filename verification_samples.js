'use strict';

const zlib = require('zlib');
const { inspectVerification } = require('./verification_content');

const jpeg = Buffer.from(
  '/9j/4AAQSkZJRgABAQAASABIAAD/4QBMRXhpZgAATU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAAAaADAAQAAAABAAAAAQAAAAD/7QA4UGhvdG9zaG9wIDMuMAA4QklNBAQAAAAAAAA4QklNBCUAAAAAABDUHYzZjwCyBOmACZjs+EJ+/8AAEQgAAQABAwEiAAIRAQMRAf/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/EAB8BAAMBAQEBAQEBAQEAAAAAAAABAgMEBQYHCAkKC//EALURAAIBAgQEAwQHBQQEAAECdwABAgMRBAUhMQYSQVEHYXETIjKBCBRCkaGxwQkjM1LwFWJy0QoWJDThJfEXGBkaJicoKSo1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdoaWpzdHV2d3h5eoKDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uLj5OXm5+jp6vLz9PX29/j5+v/bAEMAAgICAgICAwICAwUDAwMFBgUFBQUGCAYGBgYGCAoICAgICAgKCgoKCgoKCgwMDAwMDA4ODg4ODw8PDw8PDw8PD//bAEMBAgICBAQEBwQEBxALCQsQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEP/dAAQAAf/aAAwDAQACEQMRAD8A+L6KKK/lM/38P//Z',
  'base64',
);
const webp = Buffer.from('UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAwA0JaQAA3AA/vuUAAA=', 'base64');

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(body) >>> 0);
  return Buffer.concat([length, body, crc]);
}

function png() {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(1, 0);
  header.writeUInt32BE(1, 4);
  header[8] = 8;
  header[9] = 2;
  const image = zlib.deflateSync(Buffer.from([0, 255, 0, 0]));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', image),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function pdf() {
  const objects = [
    '1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n',
    '2 0 obj<</Type/Pages/Count 0/Kids[]>>endobj\n',
  ];
  let body = '%PDF-1.4\n';
  const offsets = [];
  for (const object of objects) {
    offsets.push(body.length);
    body += object;
  }
  const xrefAt = body.length;
  body += 'xref\n0 3\n0000000000 65535 f \n';
  for (const offset of offsets) body += `${String(offset).padStart(10, '0')} 00000 n \n`;
  body += 'trailer<</Size 3/Root 1 0 R>>\n';
  body += `startxref\n${xrefAt}\n%%EOF`;
  return Buffer.from(body, 'latin1');
}

function commentMarker(dataLength) {
  const buf = Buffer.alloc(4 + dataLength);
  buf[0] = 0xff;
  buf[1] = 0xfe;
  buf.writeUInt16BE(dataLength + 2, 2);
  return buf;
}

function jpegOfSize(target) {
  if (target < jpeg.length) throw new Error('target is smaller than a readable jpeg');
  let left = target - jpeg.length;
  const markers = [];
  while (left >= 4) {
    const dataLength = Math.min(65533, left - 4);
    markers.push(dataLength);
    left -= 4 + dataLength;
  }
  if (left > 0) {
    if (!markers.length || markers[markers.length - 1] < 4 - left) {
      throw new Error('cannot pad jpeg to the requested size');
    }
    markers[markers.length - 1] -= 4 - left;
    markers.push(left);
  }
  return Buffer.concat([
    jpeg.subarray(0, 2),
    ...markers.map(commentMarker),
    jpeg.subarray(2),
  ]);
}

const truncatedJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
const signedGarbageJpeg = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b]),
  Buffer.alloc(16, 0),
]);
const fakePdf = Buffer.from('%PDF-1.4\nthis is not a readable pdf\n%%EOF');

if (inspectVerification(jpeg) !== 'image/jpeg') throw new Error('sample jpeg is not readable');
if (inspectVerification(png()) !== 'image/png') throw new Error('sample png is not readable');
if (inspectVerification(webp) !== 'image/webp') throw new Error('sample webp is not readable');
if (inspectVerification(pdf()) !== 'application/pdf') throw new Error('sample pdf is not readable');

module.exports = {
  jpeg,
  webp,
  png,
  pdf,
  jpegOfSize,
  truncatedJpeg,
  signedGarbageJpeg,
  fakePdf,
};
