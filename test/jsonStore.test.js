'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { writeJsonAtomic } = require('../src/jsonStore');

describe('writeJsonAtomic', () => {
  it('creates missing directories, atomically replaces existing files, and leaves no temp files', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'playdarr-json-'));
    try {
      const target = path.join(tmpDir, 'nested', 'data.json');
      writeJsonAtomic(target, { a: 1 });
      assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), { a: 1 });

      writeJsonAtomic(target, { a: 2, b: [true, 'ok'] });
      assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), { a: 2, b: [true, 'ok'] });

      const entries = fs.readdirSync(path.dirname(target));
      assert.deepEqual(entries, ['data.json']);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
