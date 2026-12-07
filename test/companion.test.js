'use strict';

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const companion = require('../src/companion');

describe('companion pairing tokens', () => {
  beforeEach(() => companion.clearAll());

  it('creates a 48-hex-char single-use token and never stores secrets or isAdmin', () => {
    const { token, expiresAt } = companion.createToken({
      roomId: 'room-123',
      user: {
        id: 'plex-42',
        name: 'Alice',
        displayName: 'Ali',
        picture: 'https://example.com/a.jpg',
        isGuest: false,
        isAdmin: true,
        plexToken: 'encrypted-secret-token',
      },
      allowRemote: true,
      now: 1000,
    });

    assert.match(token, /^[a-f0-9]{48}$/);
    assert.equal(expiresAt, 1000 + companion.TOKEN_TTL_MS);

    const payload = companion.consumeToken(token, 2000);
    assert.ok(payload);
    assert.equal(payload.roomId, 'room-123');
    assert.equal(payload.userId, 'plex-42');
    assert.equal(payload.name, 'Alice');
    assert.equal(payload.displayName, 'Ali');
    assert.equal(payload.allowRemote, true);
    assert.equal('plexToken' in payload, false);
    assert.equal('isAdmin' in payload, false);

    // Second consume fails (single-use)
    assert.equal(companion.consumeToken(token, 2001), null);
  });

  it('rejects expired, malformed, or cleared-room tokens', () => {
    const { token } = companion.createToken({
      roomId: 'room-exp',
      user: { id: 'guest-1', name: 'Bob', isGuest: true },
      now: 1000,
    });
    assert.equal(companion.consumeToken(token, 1000 + companion.TOKEN_TTL_MS), null);
    assert.equal(companion.consumeToken('not-a-valid-token'), null);

    const t2 = companion.createToken({
      roomId: 'room-close',
      user: { id: 'guest-2', name: 'Cara', isGuest: true },
      now: 1000,
    });
    companion.clearRoom('room-close');
    assert.equal(companion.consumeToken(t2.token, 1500), null);
  });
});
