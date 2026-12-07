'use strict';

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const metrics = require('../src/metrics');

describe('metrics collector', () => {
  beforeEach(() => metrics.resetForTests());

  it('tracks rolling samples and computes exact app-level stream and per-room Mbps', () => {
    const t0 = 1_000_000;
    metrics.sampleOnce(t0);

    // 2.5 MB out in 2 seconds = 10 Mbps; 1.25 MB in = 5 Mbps
    metrics.recordStreamOut(2_500_000, 'room-a');
    metrics.recordStreamIn(1_250_000, 'room-a');
    metrics.recordStreamOut(500_000, 'room-b'); // 2 Mbps

    const p = metrics.sampleOnce(t0 + 2000);
    assert.equal(p.outMbps, 12);
    assert.equal(p.inMbps, 5);
    assert.ok(p.cpuPct >= 0 && p.cpuPct <= 100);
    assert.ok(p.memPct >= 0 && p.memPct <= 100);

    const a = metrics.getRoomBandwidth('room-a');
    assert.equal(a.outMbps, 10);
    assert.equal(a.inMbps, 5);
    assert.equal(a.totalOutBytes, 2_500_000);

    const b = metrics.getRoomBandwidth('room-b');
    assert.equal(b.outMbps, 2);
    assert.equal(b.inMbps, 0);

    const snap = metrics.snapshot();
    assert.equal(snap.history.length, 2);
    assert.ok(snap.host.cores >= 1);
    assert.ok(snap.latest.ts === t0 + 2000);
  });

  it('caps ring buffer at MAX_POINTS and ignores invalid byte counts', () => {
    metrics.recordStreamOut(-100, 'room-x');
    metrics.recordStreamOut(NaN, 'room-x');
    assert.equal(metrics.getRoomBandwidth('room-x').totalOutBytes, 0);

    let t = 2_000_000;
    for (let i = 0; i < metrics.MAX_POINTS + 15; i++) {
      t += 2000;
      metrics.sampleOnce(t);
    }
    const snap = metrics.snapshot();
    assert.equal(snap.history.length, metrics.MAX_POINTS);
  });
});
