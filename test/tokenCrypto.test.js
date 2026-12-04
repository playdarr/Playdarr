'use strict';

const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');

describe('tokenCrypto', () => {
  before(() => {
    process.env.SESSION_SECRET = '0'.repeat(32);
    delete require.cache[require.resolve('../src/tokenCrypto')];
  });

  it('round-trips a Plex token', () => {
    const { encryptToken, decryptToken } = require('../src/tokenCrypto');
    const plain = 'plex-token-example';
    const enc = encryptToken(plain);
    assert.notEqual(enc, plain);
    assert.equal(decryptToken(enc), plain);
  });

  it('returns null for tampered ciphertext', () => {
    const { encryptToken, decryptToken } = require('../src/tokenCrypto');
    const enc = encryptToken('secret');
    const buf = Buffer.from(enc, 'base64');
    buf[buf.length - 1] ^= 0xff;
    assert.equal(decryptToken(buf.toString('base64')), null);
  });
});
