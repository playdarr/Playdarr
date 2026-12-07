'use strict';

// Short-lived, single-use pairing tokens for the phone companion web app.
// A viewer in a room clicks "Phone companion", which creates a random token bound to their
// room identity (never their Plex/Jellyfin/Emby token or server-admin flag). Scanning the QR
// code consumes the token once and starts a room-scoped companion session on the phone.

const crypto = require('crypto');

const TOKEN_TTL_MS   = 3 * 60 * 1000; // 3 minutes to scan
const MAX_PER_USER   = 5;             // cap outstanding unconsumed tokens per user
const MAX_TOTAL      = 1000;          // global safety cap
const TOKEN_RE       = /^[a-f0-9]{48}$/;

const pending = new Map(); // token -> entry

function prune(now = Date.now()) {
  for (const [tok, entry] of pending) {
    if (entry.expiresAt <= now) pending.delete(tok);
  }
}

setInterval(() => prune(), 60 * 1000).unref();

/**
 * Issue a single-use pairing token for `roomId` and `user`.
 * Only safe display fields are stored — never server tokens or `isAdmin`.
 */
function createToken({ roomId, user, allowRemote = false, now = Date.now() }) {
  if (!roomId || !user?.id) throw new Error('Missing roomId or user');
  prune(now);

  const userId = String(user.id);
  // Drop oldest unconsumed tokens for this user if they regenerate repeatedly
  const mine = [];
  for (const [tok, e] of pending) {
    if (e.userId === userId) mine.push([tok, e.createdAt]);
  }
  if (mine.length >= MAX_PER_USER) {
    mine.sort((a, b) => a[1] - b[1]);
    for (let i = 0; i <= mine.length - MAX_PER_USER; i++) pending.delete(mine[i][0]);
  }
  if (pending.size >= MAX_TOTAL) {
    const oldest = pending.keys().next().value;
    if (oldest) pending.delete(oldest);
  }

  const token = crypto.randomBytes(24).toString('hex'); // 48 hex chars (192 bits)
  const expiresAt = now + TOKEN_TTL_MS;
  pending.set(token, {
    roomId: String(roomId),
    userId,
    name: String(user.name || 'Viewer').slice(0, 40),
    displayName: user.displayName ? String(user.displayName).slice(0, 40) : undefined,
    picture: user.picture || null,
    isGuest: !!user.isGuest,
    allowRemote: !!allowRemote,
    createdAt: now,
    expiresAt,
  });
  return { token, expiresAt };
}

/** Consume a token once. Returns the pairing payload or null if invalid/expired. */
function consumeToken(token, now = Date.now()) {
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) return null;
  const entry = pending.get(token);
  if (!entry) return null;
  pending.delete(token); // single-use
  if (entry.expiresAt <= now) return null;
  return { ...entry };
}

/** Remove all unconsumed tokens for a closed/reset room. */
function clearRoom(roomId) {
  const id = String(roomId || '');
  for (const [tok, entry] of pending) {
    if (entry.roomId === id) pending.delete(tok);
  }
}

/** Remove all pending tokens (tests). */
function clearAll() {
  pending.clear();
}

module.exports = {
  TOKEN_TTL_MS,
  createToken,
  consumeToken,
  clearRoom,
  clearAll,
};
