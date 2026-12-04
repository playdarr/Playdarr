'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { sanitizeText } = require('../src/sanitize');

describe('sanitizeText', () => {
  it('replaces control characters with spaces', () => {
    assert.equal(sanitizeText('hello\nworld\t!\x00\x1f\x7f'), 'hello world !   ');
  });

  it('preserves plain text and HTML characters (escaping happens at render time)', () => {
    assert.equal(sanitizeText('<script>'), '<script>');
    assert.equal(sanitizeText('a & b "quotes" \'single\''), 'a & b "quotes" \'single\'');
  });

  it('returns empty string for non-strings', () => {
    assert.equal(sanitizeText(null), '');
    assert.equal(sanitizeText(undefined), '');
    assert.equal(sanitizeText(1), '');
  });
});
