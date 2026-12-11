'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { extractYoutubeId, parseWatchPageMeta } = require('../src/youtube');

describe('youtube helpers', () => {
  it('extracts video IDs from watch, youtu.be, live, shorts, embed, mobile, and bare URLs', () => {
    assert.equal(extractYoutubeId('https://youtu.be/2BzzL39yxYU'), '2BzzL39yxYU');
    assert.equal(extractYoutubeId('https://youtu.be/2BzzL39yxYU?si=abc123&t=42'), '2BzzL39yxYU');
    assert.equal(extractYoutubeId('https://www.youtube.com/watch?v=2BzzL39yxYU'), '2BzzL39yxYU');
    assert.equal(extractYoutubeId('https://www.youtube.com/live/2BzzL39yxYU?feature=share'), '2BzzL39yxYU');
    assert.equal(extractYoutubeId('https://m.youtube.com/live/2BzzL39yxYU'), '2BzzL39yxYU');
    assert.equal(extractYoutubeId('https://m.youtube.com/watch?v=2BzzL39yxYU&list=PL123'), '2BzzL39yxYU');
    assert.equal(extractYoutubeId('https://www.youtube.com/shorts/dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
    assert.equal(extractYoutubeId('https://www.youtube.com/embed/2BzzL39yxYU'), '2BzzL39yxYU');
    assert.equal(extractYoutubeId('https://www.youtube-nocookie.com/embed/2BzzL39yxYU'), '2BzzL39yxYU');
    assert.equal(extractYoutubeId('https://music.youtube.com/watch?v=dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
    assert.equal(extractYoutubeId('youtu.be/2BzzL39yxYU'), '2BzzL39yxYU');
    assert.equal(extractYoutubeId('www.youtube.com/live/2BzzL39yxYU'), '2BzzL39yxYU');
  });

  it('rejects non-YouTube domains, invalid protocols, and malformed IDs', () => {
    assert.equal(extractYoutubeId(''), null);
    assert.equal(extractYoutubeId('https://evil.com/watch?v=2BzzL39yxYU'), null);
    assert.equal(extractYoutubeId('https://notyoutube.com/live/2BzzL39yxYU'), null);
    assert.equal(extractYoutubeId('javascript:alert(1)'), null);
    assert.equal(extractYoutubeId('https://youtu.be/../../etc'), null);
    assert.equal(extractYoutubeId('https://www.youtube.com/watch?v=bad'), null);
  });

  it('parses live broadcast, upcoming, and embeddability flags from watch HTML', () => {
    assert.deepEqual(
      parseWatchPageMeta('{"playabilityStatus":{"status":"OK","playableInEmbed":true},"liveBroadcastDetails":{"isLiveNow":true}}'),
      { isLive: true, isUpcoming: false, playableInEmbed: true }
    );
    assert.deepEqual(
      parseWatchPageMeta('{"isUpcoming":true,"playableInEmbed":true}'),
      { isLive: true, isUpcoming: true, playableInEmbed: true }
    );
    assert.deepEqual(
      parseWatchPageMeta('{"playabilityStatus":{"playableInEmbed":false}}'),
      { isLive: false, isUpcoming: false, playableInEmbed: false }
    );
    assert.deepEqual(
      parseWatchPageMeta('<html>regular vod</html>'),
      { isLive: false, isUpcoming: false, playableInEmbed: true }
    );
  });
});
