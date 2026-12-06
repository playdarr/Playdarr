'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const jellyfin = require('../src/providers/jellyfin');
const { resolveProxyUrl } = require('../src/routes/stream');

describe('jellyfin provider', () => {
  it('exposes Jellyfin metadata, Quick Connect support, and GUID item ID validation', () => {
    assert.equal(jellyfin.type, 'jellyfin');
    assert.equal(jellyfin.name, 'Jellyfin');
    assert.equal(jellyfin.authMode, 'credentials');
    assert.equal(jellyfin.supportsQuickConnect, true);

    assert.equal(jellyfin.isValidId('a1b2c3d4e5f60718293a4b5c6d7e8f90'), true);
    assert.equal(jellyfin.isValidId('12345'), true);
    assert.equal(jellyfin.isValidId('../Users'), false);
    assert.equal(jellyfin.isValidId('bad/id'), false);
    assert.equal(jellyfin.isValidStreamId('3'), true);
    assert.equal(jellyfin.isValidStreamId('abc'), false);
  });

  it('normalizes Jellyfin movie/episode DTOs (ticks -> ms, streams, genres, images)', () => {
    const item = jellyfin.normalizeItem({
      Id: '9f8e7d6c5b4a3210',
      Type: 'Episode',
      Name: 'Pilot',
      SeriesId: '11112222',
      SeriesName: 'Test Show',
      SeasonId: '33334444',
      ParentIndexNumber: 1,
      IndexNumber: 1,
      ProductionYear: 2024,
      Overview: 'A test episode.',
      RunTimeTicks: 27_000_000_000, // 45 min in .NET ticks
      DateCreated: '2026-01-01T00:00:00Z',
      CommunityRating: 8.4,
      OfficialRating: 'TV-14',
      Genres: ['Sci-Fi', 'Drama'],
      ImageTags: { Primary: 'abc' },
      MediaSources: [{
        Id: 'ms-9f8e',
        MediaStreams: [
          { Index: 0, Type: 'Video', Codec: 'h264' },
          { Index: 1, Type: 'Audio', Codec: 'aac' },
          { Index: 2, Type: 'Subtitle', Codec: 'subrip', Language: 'eng', DisplayTitle: 'English (SRT)', IsTextSubtitleStream: true, IsDefault: true },
          { Index: 3, Type: 'Subtitle', Codec: 'pgssub', Language: 'eng', DisplayTitle: 'English (PGS)', IsTextSubtitleStream: false },
        ],
      }],
    });

    assert.equal(item.ratingKey, '9f8e7d6c5b4a3210');
    assert.equal(item.type, 'episode');
    assert.equal(item.duration, 2_700_000);
    assert.equal(item.grandparentTitle, 'Test Show');
    assert.equal(item.mediaSourceId, 'ms-9f8e');
    assert.deepEqual(item.Genre, [{ tag: 'Sci-Fi' }, { tag: 'Drama' }]);
    assert.equal(item.Media[0].Part[0].Stream.length, 4);
    assert.equal(item.Media[0].Part[0].Stream[2].streamType, 3);
    assert.equal(item.Media[0].Part[0].Stream[2].key, '/library/streams/2');
    assert.equal(item.Media[0].Part[0].Stream[3].key, null);
  });

  it('scopes HLS proxy URLs and guests strictly to the active video and PlaySessionId', () => {
    const prevUrl = process.env.JELLYFIN_URL;
    const prevKey = process.env.JELLYFIN_API_KEY;
    process.env.JELLYFIN_URL = 'http://192.168.1.50:8096';
    process.env.JELLYFIN_API_KEY = 'secret-test-key';
    try {
      const cfg = jellyfin.proxyConfig();
      assert.match(cfg.extraHeaders?.Authorization || '', /^MediaBrowser .*Token="secret-test-key"$/);
      const ok = resolveProxyUrl(cfg.baseUrl, 'Videos/abc123/hls1/main/0.ts', cfg.allowedPathRe);
      assert.equal(ok?.toString(), 'http://192.168.1.50:8096/Videos/abc123/hls1/main/0.ts');

      assert.equal(resolveProxyUrl(cfg.baseUrl, 'Users', cfg.allowedPathRe), null);
      assert.equal(resolveProxyUrl(cfg.baseUrl, 'System/Info', cfg.allowedPathRe), null);
      assert.equal(resolveProxyUrl(cfg.baseUrl, 'Videos/abc123/../../Users', cfg.allowedPathRe), null);

      const sessions = new Set(cfg.extractTranscodeSessions('#EXTM3U\nhls1/main/0.ts?PlaySessionId=sess999&api_key=x\n'));
      assert.equal(sessions.has('sess999'), true);

      const room = { movieKey: 'abc123' };
      assert.equal(cfg.guestAllowed('/Videos/abc123/hls1/main/0.ts', { PlaySessionId: 'sess999' }, room, sessions), true);
      assert.equal(cfg.guestAllowed('/Videos/other999/hls1/main/0.ts', { PlaySessionId: 'sess999' }, room, sessions), false);
      assert.equal(cfg.guestAllowed('/Videos/abc123/hls1/main/0.ts', { PlaySessionId: 'wrong' }, room, sessions), false);
    } finally {
      if (prevUrl === undefined) delete process.env.JELLYFIN_URL;
      else process.env.JELLYFIN_URL = prevUrl;
      if (prevKey === undefined) delete process.env.JELLYFIN_API_KEY;
      else process.env.JELLYFIN_API_KEY = prevKey;
    }
  });
});
