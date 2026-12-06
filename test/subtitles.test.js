'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { srtToVtt, assToVtt, toWebVtt, extractTracks, parseSearchResults, allowedFor } = require('../src/subtitles');

describe('subtitles', () => {
  it('converts SRT (with BOM, CRLF, ASS tags, and font tags) to clean WebVTT', () => {
    const srt = '\uFEFF1\r\n00:00:01,500 --> 00:00:04,250 X1:0 Y1:0\r\n{\\an8}<font color="#ffff00">Hello, world!</font>\r\nSecond line\r\n\r\n2\r\n0:01:02,5 --> 0:01:05,00\r\n<i>Italic line</i>\r\n';
    const vtt = srtToVtt(srt);
    assert.ok(vtt.startsWith('WEBVTT\n\n'));
    assert.match(vtt, /00:00:01\.500 --> 00:00:04\.250\nHello, world!\nSecond line/);
    assert.match(vtt, /00:01:02\.500 --> 00:01:05\.000\n<i>Italic line<\/i>/);
    assert.doesNotMatch(vtt, /\\an8|<font/i);
  });

  it('converts ASS/SSA dialogue lines (preserving commas, line breaks, chronological order, skipping drawings)', () => {
    const ass = [
      '[Script Info]',
      'Title: Sample',
      '[Events]',
      'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
      'Dialogue: 0,0:00:10.00,0:00:12.50,Default,,0,0,0,,Second, with comma\\Nand line 2',
      'Dialogue: 0,0:00:02.05,0:00:05.00,Default,,0,0,0,,{\\fad(200,200)}First <cue>!',
      'Dialogue: 0,0:00:06.00,0:00:07.00,Default,,0,0,0,,{\\p1}m 0 0 l 100 100',
    ].join('\n');

    const vtt = assToVtt(ass);
    assert.ok(vtt.startsWith('WEBVTT\n\n'));
    const firstIdx = vtt.indexOf('00:00:02.050 --> 00:00:05.000');
    const secondIdx = vtt.indexOf('00:00:10.000 --> 00:00:12.500');
    assert.ok(firstIdx > 0 && secondIdx > firstIdx, 'cues sorted chronologically');
    assert.match(vtt, /First &lt;cue&gt;!/);
    assert.match(vtt, /Second, with comma\nand line 2/);
    assert.doesNotMatch(vtt, /m 0 0 l 100 100/);
  });

  it('passes through existing WebVTT content intact', () => {
    const raw = 'WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nAlready VTT';
    assert.match(toWebVtt(raw, 'vtt'), /^WEBVTT\n\n00:00:01\.000 --> 00:00:03\.000\nAlready VTT/);
  });

  it('extracts subtitle streams, sorts supported text tracks first, and flags PGS/VOBSUB as image-based', () => {
    const meta = {
      Media: [{
        Part: [{
          key: '/library/parts/99/123/movie.mkv',
          Stream: [
            { id: 1, streamType: 1, codec: 'h264', index: 0 },
            { id: 2, streamType: 2, codec: 'aac', index: 1 },
            { id: 10, streamType: 3, codec: 'pgs', index: 2, language: 'English', languageCode: 'eng', displayTitle: 'English (PGS)' },
            { id: 11, streamType: 3, codec: 'srt', key: '/library/streams/11', language: 'English', languageCode: 'eng', hearingImpaired: 1, displayTitle: 'English (SRT SDH)' },
            { id: 12, streamType: 3, codec: 'ass', index: 3, language: 'Japanese', languageCode: 'jpn', forced: 1 },
          ],
        }],
      }],
    };

    const { partKey, tracks } = extractTracks(meta);
    assert.equal(partKey, '/library/parts/99/123/movie.mkv');
    assert.equal(tracks.length, 3);
    assert.equal(tracks[0].id, '11');
    assert.equal(tracks[0].supported, true);
    assert.equal(tracks[0].sdh, true);
    assert.equal(tracks[0].key, '/library/streams/11');

    assert.equal(tracks[1].id, '12');
    assert.equal(tracks[1].supported, true);
    assert.equal(tracks[1].forced, true);
    assert.equal(tracks[1].key, null);

    assert.equal(tracks[2].id, '10');
    assert.equal(tracks[2].supported, false);
    assert.equal(tracks[2].reason, 'image');
  });

  it('parses Plex OpenSubtitles search results, hides raw Plex keys, sorts perfect matches first, and filters non-text', () => {
    const payload = {
      MediaContainer: {
        Stream: [
          { key: 'provider://opensub/1', codec: 'srt', title: 'Movie.WEB-DL.srt', language: 'English', languageCode: 'eng', score: 85, hearingImpaired: 1, providerTitle: 'OpenSubtitles' },
          { key: 'provider://opensub/2', codec: 'srt', title: 'Movie.REMUX.srt', language: 'English', languageCode: 'eng', score: 100, perfectMatch: 1, providerTitle: 'OpenSubtitles' },
          { key: 'provider://opensub/3', codec: 'pgs', title: 'Movie.PGS', language: 'English', languageCode: 'eng', score: 100 },
        ],
      },
    };
    const results = parseSearchResults('42', payload);
    assert.equal(results.length, 2);
    assert.equal(results[0].title, 'Movie.REMUX.srt');
    assert.equal(results[0].perfectMatch, true);
    assert.equal('key' in results[0], false); // raw provider key stays server-side
    assert.equal(results[1].sdh, true);
  });

  it('enforces SUBTITLE_SEARCH permission modes (all / plex / off)', () => {
    const prev = process.env.SUBTITLE_SEARCH;
    try {
      const plexUser = { id: '1', isGuest: false };
      const guestUser = { id: 'g1', isGuest: true };

      delete process.env.SUBTITLE_SEARCH;
      assert.equal(allowedFor(plexUser), true);
      assert.equal(allowedFor(guestUser), true);
      assert.equal(allowedFor(null), false);

      process.env.SUBTITLE_SEARCH = 'plex';
      assert.equal(allowedFor(plexUser), true);
      assert.equal(allowedFor(guestUser), false);

      process.env.SUBTITLE_SEARCH = 'off';
      assert.equal(allowedFor(plexUser), false);
      assert.equal(allowedFor(guestUser), false);
    } finally {
      if (prev === undefined) delete process.env.SUBTITLE_SEARCH;
      else process.env.SUBTITLE_SEARCH = prev;
    }
  });
});
