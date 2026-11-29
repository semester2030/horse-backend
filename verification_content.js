'use strict';

const zlib = require('zlib');

const MAX_BYTES = 15 * 1024 * 1024;
const MAX_EDGE = 20000;

/**
 * Structural readability check for the allowed verification types.
 * The walk stops at the file size already enforced by the upload route.
 * This is not a malware scan, and it does not render a JPEG or execute a PDF.
 */
function inspectVerification(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 8 || buf.length > MAX_BYTES) return null;
  if (inspectJpeg(buf)) return 'image/jpeg';
  if (inspectPng(buf)) return 'image/png';
  if (inspectWebp(buf)) return 'image/webp';
  if (inspectPdf(buf)) return 'application/pdf';
  return null;
}

function inspectJpeg(buf) {
  if (buf[0] !== 0xff || buf[1] !== 0xd8) return false;
  let i = 2;
  let sawFrame = false;
  while (i < buf.length) {
    if (buf[i] !== 0xff) return false;
    while (i < buf.length && buf[i] === 0xff) i += 1;
    if (i >= buf.length) return false;
    const marker = buf[i];
    i += 1;
    if (marker === 0xd9) return sawFrame;
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (i + 2 > buf.length) return false;
    const length = buf.readUInt16BE(i);
    if (length < 2 || i + length > buf.length) return false;
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (length < 8) return false;
      const height = buf.readUInt16BE(i + 3);
      const width = buf.readUInt16BE(i + 5);
      const components = buf[i + 7];
      if (!width || !height || width > MAX_EDGE || height > MAX_EDGE) return false;
      if (components !== 1 && components !== 3) return false;
      if (length < 8 + (components * 3)) return false;
      sawFrame = true;
    }
    if (marker === 0xda) {
      if (!sawFrame) return false;
      i += length;
      while (i < buf.length) {
        if (buf[i] !== 0xff) {
          i += 1;
          continue;
        }
        let j = i + 1;
        while (j < buf.length && buf[j] === 0xff) j += 1;
        if (j >= buf.length) return false;
        if (buf[j] === 0x00) {
          i = j + 1;
          continue;
        }
        return buf[j] === 0xd9;
      }
      return false;
    }
    i += length;
  }
  return false;
}

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i];
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function inspectPng(buf) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (!buf.subarray(0, 8).equals(signature)) return false;
  let i = 8;
  let width = 0;
  let height = 0;
  let color = -1;
  let sawHeader = false;
  let sawPalette = false;
  let ended = false;
  const idat = [];
  while (i + 12 <= buf.length) {
    const length = buf.readUInt32BE(i);
    if (length > buf.length - (i + 12)) return false;
    const type = buf.subarray(i + 4, i + 8);
    const data = buf.subarray(i + 8, i + 8 + length);
    const declared = buf.readUInt32BE(i + 8 + length);
    if (crc32(Buffer.concat([type, data])) !== declared) return false;
    const name = type.toString('ascii');
    if (ended) return false;
    if (!sawHeader && name !== 'IHDR') return false;
    if (name === 'IHDR') {
      if (sawHeader || length !== 13) return false;
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      if (!width || !height || width > MAX_EDGE || height > MAX_EDGE) return false;
      if (data[8] !== 8 || ![0, 2, 3, 6].includes(data[9])) return false;
      if (data[10] !== 0 || data[11] !== 0 || data[12] !== 0) return false;
      color = data[9];
      sawHeader = true;
    } else if (name === 'PLTE') {
      sawPalette = true;
    } else if (name === 'IDAT') {
      idat.push(data);
    } else if (name === 'IEND') {
      if (length !== 0 || idat.length === 0) return false;
      ended = true;
    }
    i += 12 + length;
  }
  if (!ended || i !== buf.length || (color === 3 && !sawPalette)) return false;
  const channels = { 0: 1, 2: 3, 3: 1, 6: 4 }[color];
  const expected = height * (1 + (width * channels));
  let inflated;
  try {
    inflated = zlib.inflateSync(Buffer.concat(idat), { maxOutputLength: expected });
  } catch (_) {
    return false;
  }
  return inflated.length === expected;
}

function inspectWebp(buf) {
  if (buf.length < 12 || buf.subarray(0, 4).toString('ascii') !== 'RIFF') return false;
  if (buf.readUInt32LE(4) !== buf.length - 8) return false;
  if (buf.subarray(8, 12).toString('ascii') !== 'WEBP') return false;
  let i = 12;
  let image = false;
  while (i + 8 <= buf.length) {
    const tag = buf.subarray(i, i + 4).toString('ascii');
    const length = buf.readUInt32LE(i + 4);
    const padded = length + (length % 2);
    if (length > buf.length || i + 8 + padded > buf.length) return false;
    const data = buf.subarray(i + 8, i + 8 + length);
    if (tag === 'VP8 ') {
      if (length < 10 || data[3] !== 0x9d || data[4] !== 0x01 || data[5] !== 0x2a) return false;
      const width = data.readUInt16LE(6) & 0x3fff;
      const height = data.readUInt16LE(8) & 0x3fff;
      if (!width || !height || width > MAX_EDGE || height > MAX_EDGE) return false;
      image = true;
    } else if (tag === 'VP8L') {
      if (length < 5 || data[0] !== 0x2f) return false;
      const bits = data.readUInt32LE(1);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >>> 14) & 0x3fff) + 1;
      if (width > MAX_EDGE || height > MAX_EDGE) return false;
      image = true;
    } else if (tag === 'VP8X' && length !== 10) {
      return false;
    }
    i += 8 + padded;
  }
  return image && i === buf.length;
}

function inspectPdf(buf) {
  const text = buf.toString('latin1');
  if (!text.startsWith('%PDF-1.')) return false;
  const eof = text.lastIndexOf('%%EOF');
  if (eof < 0 || text.length - eof > 32) return false;
  if (!/\d+\s+\d+\s+obj/.test(text)) return false;
  const start = text.lastIndexOf('startxref');
  if (start < 0 || start > eof) return false;
  const match = text.slice(start, eof).match(/startxref\s+(\d+)/);
  if (!match) return false;
  const offset = Number(match[1]);
  if (!Number.isInteger(offset) || offset < 0 || offset >= buf.length - 4) return false;
  const at = buf.subarray(offset, Math.min(buf.length, offset + 16)).toString('latin1');
  return at.startsWith('xref') || /^\d+\s/.test(at);
}

module.exports = { inspectVerification, MAX_BYTES };
