'use strict';

/**
 * Retired. Reading the file only after later requests hid a missing saveStore.
 * The proof is tools/p4/rc4_persist.http.test.js, which re-reads after each write.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

test('RC3 end-of-suite reload is not used as the persistence proof', () => {
  const src = fs.readFileSync(path.join(__dirname, 'rc4_persist.http.test.js'), 'utf8');
  assert.match(src, /await readDisk\(ctx\.dataDir\)/);
  assert.match(src, /persist-disabled/);
});
