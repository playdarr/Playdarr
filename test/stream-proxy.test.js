'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Point DATA_PATH to a temp directory before requiring stream.js (which loads live-relay.js)
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'playdarr-stream-test-'));
process.env.DATA_PATH = tmpDir;
const { resolveProxyUrl } = require('../src/routes/stream');

describe('resolveProxyUrl', () => {
  const BASE = 'http://192.168.1.50:32400';

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('allows transcode universal and library parts paths', () => {
    const u1 = resolveProxyUrl(BASE, 'video/:/transcode/universal/session/abc123/base/index.m3u8');
    assert.equal(u1?.toString(), `${BASE}/video/:/transcode/universal/session/abc123/base/index.m3u8`);

    const u2 = resolveProxyUrl(BASE, 'library/parts/42/123456/file.mp4');
    assert.equal(u2?.toString(), `${BASE}/library/parts/42/123456/file.mp4`);
  });

  it('strips query strings and hashes from the resolved URL', () => {
    const u = resolveProxyUrl(BASE, 'video/:/transcode/universal/session/abc/base/00001.ts?X-Plex-Token=leak#frag');
    assert.equal(u?.toString(), `${BASE}/video/:/transcode/universal/session/abc/base/00001.ts`);
  });

  it('blocks path traversal, encoded dots/slashes, backslashes, and non-allowed Plex endpoints', () => {
    assert.equal(resolveProxyUrl(BASE, 'myplex/account'), null);
    assert.equal(resolveProxyUrl(BASE, 'status/sessions'), null);
    assert.equal(resolveProxyUrl(BASE, 'video/:/transcode/universal/../../../../myplex/account'), null);
    assert.equal(resolveProxyUrl(BASE, 'video/:/transcode/universal/..%2F..%2F..%2F..%2Fmyplex/account'), null);
    assert.equal(resolveProxyUrl(BASE, 'video/:/transcode/universal/%2e%2e/secret'), null);
    assert.equal(resolveProxyUrl(BASE, 'video/:/transcode/universal/foo\\bar'), null);
    assert.equal(resolveProxyUrl(BASE, 'video/:/transcode/universal/foo%5cbar'), null);
    assert.equal(resolveProxyUrl(BASE, '//evil.example/video/:/transcode/universal/a.ts'), null);
  });
});
