'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'playdarr-layout-test-'));
process.env.DATA_PATH = tmpDir;
const { splitLayout, splitLayouts, splitLayoutFor, compositeFilter } = require('../src/live-relay');

describe('live-relay split layouts', () => {
  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('offers valid layouts per channel count and falls back to grid', () => {
    assert.deepEqual(splitLayouts(1), []);
    assert.deepEqual(splitLayouts(2), ['grid', 'main', 'pip', 'stack']);
    assert.deepEqual(splitLayouts(3), ['grid', 'main', 'pip']);
    assert.deepEqual(splitLayouts(4), ['grid', 'main', 'pip']);

    assert.equal(splitLayoutFor(3, 'stack'), 'grid');
    assert.equal(splitLayoutFor(2, 'stack'), 'stack');
    assert.equal(splitLayoutFor(4, 'unknown'), 'grid');
  });

  it('produces even coordinates within 1920x1080 for every supported layout', () => {
    for (const n of [2, 3, 4]) {
      for (const layout of splitLayouts(n)) {
        const tiles = splitLayout(n, layout);
        assert.equal(tiles.length, n);
        for (const t of tiles) {
          assert.equal(t.x % 2, 0, `x even (${n}/${layout})`);
          assert.equal(t.y % 2, 0, `y even (${n}/${layout})`);
          assert.equal(t.w % 2, 0, `w even (${n}/${layout})`);
          assert.equal(t.h % 2, 0, `h even (${n}/${layout})`);
          assert.ok(t.x >= 0 && t.y >= 0 && t.x + t.w <= 1920 && t.y + t.h <= 1080);
        }
      }
    }
  });

  it('builds overlay chains for pip and xstack for other layouts, with optional VAAPI upload', () => {
    const pipSw = compositeFilter(3, false, 'pip');
    assert.match(pipSw, /overlay=/);
    assert.doesNotMatch(pipSw, /hwupload/);

    const gridHw = compositeFilter(2, true, 'grid');
    assert.match(gridHw, /xstack=inputs=2/);
    assert.match(gridHw, /format=nv12,hwupload\[v\]$/);
  });
});
