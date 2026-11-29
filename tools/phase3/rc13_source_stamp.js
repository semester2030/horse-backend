'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const EXCLUDE_DIRS = new Set(['node_modules', 'evidence', 'coverage', '.git']);
// Runtime data, not source. RC14 hashed data/store.json (34c497…) while the
// package excluded it, so the extracted tree hashed to b01b53…. Do not rewrite
// the historical RC14 stamp; later stamps use this exclusion.
const EXCLUDE_FILES = new Set(['data/store.json']);

function listStampFiles(root) {
  const out = [];
  function walk(dir) {
    for (const name of fs.readdirSync(dir).sort()) {
      if (EXCLUDE_DIRS.has(name) || name.endsWith('.zip') || name.endsWith('.log')) continue;
      const full = path.join(dir, name);
      const stat = fs.statSync(full);
      if (stat.isDirectory()) {
        walk(full);
        continue;
      }
      if (!/\.(js|json|sql|md|sh)$/.test(name)) continue;
      const rel = path.relative(root, full).split(path.sep).join('/');
      if (EXCLUDE_FILES.has(rel)) continue;
      out.push(rel);
    }
  }
  walk(root);
  return out;
}

function sourceStamp(root) {
  const hash = crypto.createHash('sha256');
  const files = listStampFiles(root);
  for (const rel of files) {
    hash.update(rel);
    hash.update('\0');
    hash.update(fs.readFileSync(path.join(root, rel)));
    hash.update('\0');
  }
  return { stamp: hash.digest('hex'), files };
}

module.exports = { sourceStamp, listStampFiles };
