'use strict';

// YouTube URL parsing and metadata/livestream detection helpers.

const axios = require('axios');

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{6,20}$/;
const ALLOWED_HOSTS = new Set([
  'youtu.be',
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
  'youtube-nocookie.com',
  'www.youtube-nocookie.com',
]);

/**
 * Extract a validated YouTube video ID from any standard YouTube URL:
 * watch?v=, youtu.be/, /live/, /shorts/, /embed/, /v/, mobile/music/nocookie hosts,
 * or bare URLs without scheme (e.g. youtu.be/2BzzL39yxYU).
 */
function extractYoutubeId(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  let s = rawUrl.trim();
  if (!s) return null;
  if (!/^https?:\/\//i.test(s) && /^(?:(?:www|m|music)\.)?(?:youtube(?:-nocookie)?\.com|youtu\.be)\//i.test(s)) {
    s = 'https://' + s;
  }
  let u;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  const host = u.hostname.toLowerCase();
  if (!ALLOWED_HOSTS.has(host)) return null;

  let id = null;
  if (host === 'youtu.be') {
    id = u.pathname.replace(/^\/+/, '').split('/')[0] || null;
  } else {
    id = u.searchParams.get('v') || null;
    if (!id) {
      const m = /^\/(?:live|shorts|embed|v)\/([^/?#]+)/i.exec(u.pathname);
      if (m) id = m[1];
    }
  }
  if (!id || !VIDEO_ID_RE.test(id)) return null;
  return id;
}

/**
 * Inspect YouTube watch page HTML for live stream / upcoming / embeddability signals.
 */
function parseWatchPageMeta(html) {
  if (typeof html !== 'string' || !html) {
    return { isLive: false, isUpcoming: false, playableInEmbed: true };
  }
  const isLiveNow = /"isLiveNow"\s*:\s*true/i.test(html);
  const isUpcoming = /"isUpcoming"\s*:\s*true/i.test(html);
  // A live broadcast currently airing (or an upcoming premiere/livestream waiting room)
  const isLive = isLiveNow || isUpcoming;
  const embedDisabled = /"playableInEmbed"\s*:\s*false/i.test(html);
  return {
    isLive,
    isUpcoming,
    playableInEmbed: !embedDisabled,
  };
}

/**
 * Fetch title and live/embed metadata for a YouTube video ID.
 * Best-effort with short timeouts so room creation stays snappy.
 */
async function fetchYoutubeInfo(videoId) {
  if (!VIDEO_ID_RE.test(String(videoId || ''))) {
    return { title: null, isLive: false, isUpcoming: false, playableInEmbed: true };
  }
  const watchUrl = `https://www.youtube.com/watch?v=${videoId}`;

  const [oembedRes, pageRes] = await Promise.allSettled([
    axios.get('https://www.youtube.com/oembed', {
      params: { url: watchUrl, format: 'json' },
      timeout: 4500,
    }),
    axios.get(watchUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      timeout: 4500,
      maxContentLength: 2 * 1024 * 1024,
    }),
  ]);

  const title = oembedRes.status === 'fulfilled' ? (oembedRes.value.data?.title || null) : null;
  const pageMeta = pageRes.status === 'fulfilled'
    ? parseWatchPageMeta(pageRes.value.data)
    : { isLive: false, isUpcoming: false, playableInEmbed: true };

  return { title, ...pageMeta };
}

module.exports = {
  extractYoutubeId,
  parseWatchPageMeta,
  fetchYoutubeInfo,
  VIDEO_ID_RE,
};
