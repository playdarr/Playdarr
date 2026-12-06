'use strict';

// Media server provider selector.
// MEDIA_SERVER=plex (default) | jellyfin | emby
// Existing Plex setups need zero config changes — Plex remains the default whenever MEDIA_SERVER is unset.

const fs   = require('fs');
const path = require('path');

function loadOptional(rel) {
  const full = path.join(__dirname, `${rel}.js`);
  return fs.existsSync(full) ? require(full) : null;
}

function resolveProvider() {
  const wanted = String(process.env.MEDIA_SERVER || 'plex').trim().toLowerCase();
  if (wanted === 'plex') return require('./plex');
  if (wanted === 'jellyfin') {
    const p = loadOptional('jellyfin');
    if (p) return p;
    throw new Error('MEDIA_SERVER=jellyfin is not installed on this branch');
  }
  if (wanted === 'emby') {
    const p = loadOptional('emby');
    if (p) return p;
    throw new Error('MEDIA_SERVER=emby is not installed on this branch');
  }
  throw new Error(`Unsupported MEDIA_SERVER="${wanted}" (use plex, jellyfin, or emby)`);
}

const provider = resolveProvider();

module.exports = provider;
module.exports.resolveProvider = resolveProvider;
