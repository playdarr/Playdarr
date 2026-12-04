'use strict';

const fs     = require('fs');
const path   = require('path');
const crypto = require('crypto');

/**
 * Write JSON atomically (temp file in the same directory + rename) with 0600 permissions,
 * so a crash or container stop mid-write never leaves a truncated/corrupt JSON file behind.
 */
function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* ignore cleanup errors */ }
    throw err;
  }
}

module.exports = { writeJsonAtomic };
