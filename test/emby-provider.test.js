'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const emby = require('../src/providers/emby');
const { resolveProxyUrl } = require('../src/routes/stream');

describe('emby provider', () => {
  it('exposes Emby metadata, Emby auth scheme, and item ID validation', () => {
    assert.equal(emby.type, 'emby');
    assert.equal(emby.name, 'Emby');
    assert.equal(emby.authMode, 'credentials');
    assert.equal(emby.supportsQuickConnect, false);
    assert.match(emby.authHeader('tok123'), /^Emby Client="Playdarr".*Token="tok123"$/);

    assert.equal(emby.isValidId('48291'), true);
    assert.equal(emby.isValidId('item_abc-123'), true);
    assert.equal(emby.isValidId('../Users'), false);
    assert.equal(emby.isValidId('bad/id'), false);
    assert.equal(emby.isValidStreamId('4'), true);
    assert.equal(emby.isValidStreamId('bad'), false);
  });

  it('normalizes Emby movie DTOs (ticks -> ms, MediaSourceId, streams, genres)', () => {
    const item = emby.normalizeItem({
      Id: '48291',
      Type: 'Movie',
      Name: 'Blade Runner',
      ProductionYear: 1982,
      Overview: 'Replicants.',
      Taglines: ['Man has made his match.'],
      RunTimeTicks: 70_200_000_000, // 117 min in .NET ticks
      DateCreated: '2026-02-01T00:00:00Z',
      CommunityRating: 8.1,
      OfficialRating: 'R',
      Genres: ['Sci-Fi', 'Thriller'],
      ImageTags: { Primary: 'tag1' },
      BackdropImageTags: ['bg1'],
      MediaSources: [{
        Id: 'ms-48291',
        MediaStreams: [
          { Index: 0, Type: 'Video', Codec: 'h264' },
          { Index: 1, Type: 'Audio', Codec: 'aac' },
          { Index: 2, Type: 'Subtitle', Codec: 'srt', Language: 'eng', DisplayTitle: 'English (SRT)', IsTextSubtitleStream: true },
        ],
      }],
    });

    assert.equal(item.ratingKey, '48291');
    assert.equal(item.type, 'movie');
    assert.equal(item.duration, 7_020_000);
    assert.equal(item.tagline, 'Man has made his match.');
    assert.equal(item.mediaSourceId, 'ms-48291');
    assert.equal(item.Media[0].Part[0].id, 'ms-48291');
    assert.equal(item.Media[0].Part[0].Stream[2].streamType, 3);
    assert.equal(item.Media[0].Part[0].Stream[2].key, '/library/streams/2');
  });

  it('scopes HLS proxy URLs and guests strictly to the active video and PlaySessionId', () => {
    const prevUrl = process.env.EMBY_URL;
    const prevKey = process.env.EMBY_API_KEY;
    process.env.EMBY_URL = 'http://192.168.1.51:8096';
    process.env.EMBY_API_KEY = 'secret-emby-key';
    try {
      const cfg = emby.proxyConfig();
      assert.match(cfg.extraHeaders?.Authorization || '', /^Emby .*Token="secret-emby-key"$/);
      const ok = resolveProxyUrl(cfg.baseUrl, 'Videos/48291/hls1/main/0.ts', cfg.allowedPathRe);
      assert.equal(ok?.toString(), 'http://192.168.1.51:8096/Videos/48291/hls1/main/0.ts');

      assert.equal(resolveProxyUrl(cfg.baseUrl, 'Users', cfg.allowedPathRe), null);
      assert.equal(resolveProxyUrl(cfg.baseUrl, 'Videos/48291/../../System/Info', cfg.allowedPathRe), null);

      const sessions = new Set(cfg.extractTranscodeSessions('#EXTM3U\nhls1/main/0.ts?PlaySessionId=embySess1&api_key=x\n'));
      assert.equal(sessions.has('embySess1'), true);

      const room = { movieKey: '48291' };
      assert.equal(cfg.guestAllowed('/Videos/48291/hls1/main/0.ts', { PlaySessionId: 'embySess1' }, room, sessions), true);
      assert.equal(cfg.guestAllowed('/Videos/99999/hls1/main/0.ts', { PlaySessionId: 'embySess1' }, room, sessions), false);
      assert.equal(cfg.guestAllowed('/Videos/48291/hls1/main/0.ts', { PlaySessionId: 'other' }, room, sessions), false);
    } finally {
      if (prevUrl === undefined) delete process.env.EMBY_URL;
      else process.env.EMBY_URL = prevUrl;
      if (prevKey === undefined) delete process.env.EMBY_API_KEY;
      else process.env.EMBY_API_KEY = prevKey;
    }
  });
});
