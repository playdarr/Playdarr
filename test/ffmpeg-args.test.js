'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { parseVideoArgs } = require('../src/ffmpeg-args');

describe('parseVideoArgs', () => {
  it('accepts allow-listed encoder options and values', () => {
    assert.deepEqual(
      parseVideoArgs('-c:v h264_nvenc -preset p4 -b:v 6M -maxrate 8M -pix_fmt yuv420p'),
      ['-c:v', 'h264_nvenc', '-preset', 'p4', '-b:v', '6M', '-maxrate', '8M', '-pix_fmt', 'yuv420p']
    );
  });

  it('rejects empty input or options missing values', () => {
    assert.throws(() => parseVideoArgs(''));
    assert.throws(() => parseVideoArgs('   '));
    assert.throws(() => parseVideoArgs('-c:v'));
    assert.throws(() => parseVideoArgs('-c:v h264_nvenc -preset'));
  });

  it('rejects disallowed options and file-path injection attempts', () => {
    assert.throws(() => parseVideoArgs('-i /etc/passwd'));
    assert.throws(() => parseVideoArgs('-filter_complex nullsrc'));
    assert.throws(() => parseVideoArgs('-c:v h264_nvenc /tmp/out.mp4'));
    assert.throws(() => parseVideoArgs('-c:v ../evil'));
    assert.throws(() => parseVideoArgs('-b:v 6M;rm'));
  });
});
