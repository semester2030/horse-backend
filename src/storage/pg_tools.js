'use strict';

const fs = require('fs');
const path = require('path');

function findBinary(name) {
  const dirs = String(process.env.PATH || '')
    .split(':')
    .concat(['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin']);
  for (const dir of dirs) {
    if (!dir) continue;
    const full = path.join(dir, name);
    if (fs.existsSync(full)) return full;
  }
  return name;
}

function clientArgs(databaseUrl) {
  const parsed = new URL(databaseUrl);
  const args = [
    '-h', parsed.hostname || '127.0.0.1',
    '-p', parsed.port || '5432',
  ];
  if (parsed.username) args.push('-U', decodeURIComponent(parsed.username));
  args.push('-d', decodeURIComponent(parsed.pathname.replace(/^\//, '')));
  const env = { ...process.env };
  if (parsed.password) env.PGPASSWORD = decodeURIComponent(parsed.password);
  return { args, env };
}

module.exports = { findBinary, clientArgs };
