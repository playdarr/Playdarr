'use strict';

// Plex media server provider — wraps Playdarr's existing Plex API integration behind the common provider interface.

const axios = require('axios');
const { spawn } = require('child_process');

const PLEX_URL   = () => process.env.PLEX_URL || '';
const PLEX_TOKEN = () => process.env.PLEX_TOKEN || '';
const CLIENT_ID  = () => process.env.PLEX_CLIENT_ID || 'playdarr-app';

const FFMPEG_TIMEOUT_MS = 25_000;

function headers() {
  return {
    Accept: 'application/json',
    'X-Plex-Client-Identifier': CLIENT_ID(),
    'X-Plex-Product': 'Playdarr',
  };
}

function tokenParam() {
  return { 'X-Plex-Token': PLEX_TOKEN() };
}

async function plexGet(pathUrl, params = {}, opts = {}) {
  return axios.get(`${PLEX_URL()}${pathUrl}`, {
    params: { ...tokenParam(), ...params },
    headers: headers(),
    timeout: opts.timeout || 15_000,
    ...opts,
  });
}

// ── Library ──────────────────────────────────────────────────────────────────

async function getMovieSections() {
  const res = await plexGet('/library/sections');
  return (res.data?.MediaContainer?.Directory || []).filter(s => s.type === 'movie');
}

async function getMovies(sectionId) {
  const PAGE = 500;
  let start = 0;
  const all = [];
  while (true) {
    const res = await plexGet(`/library/sections/${sectionId}/all`, {
      type: 1,
      'X-Plex-Container-Start': start,
      'X-Plex-Container-Size': PAGE,
    });
    const container = res.data?.MediaContainer || {};
    const page = container.Metadata || [];
    all.push(...page);
    const total = container.totalSize ?? container.size ?? all.length;
    if (all.length >= total || page.length === 0) break;
    start += PAGE;
  }
  return { movies: all, totalSize: all.length };
}

async function getMovieDetails(ratingKey) {
  const res = await plexGet(`/library/metadata/${ratingKey}`);
  return res.data?.MediaContainer?.Metadata?.[0] || null;
}

async function getShowSections() {
  const res = await plexGet('/library/sections');
  return (res.data?.MediaContainer?.Directory || []).filter(s => s.type === 'show');
}

async function getShows(sectionId) {
  const PAGE = 500;
  let start = 0;
  const all = [];
  while (true) {
    const res = await plexGet(`/library/sections/${sectionId}/all`, {
      type: 2,
      'X-Plex-Container-Start': start,
      'X-Plex-Container-Size': PAGE,
    });
    const container = res.data?.MediaContainer || {};
    const page = container.Metadata || [];
    all.push(...page);
    const total = container.totalSize ?? container.size ?? all.length;
    if (all.length >= total || page.length === 0) break;
    start += PAGE;
  }
  return all;
}

async function getShowChildren(ratingKey) {
  const res = await plexGet(`/library/metadata/${ratingKey}/children`);
  return res.data?.MediaContainer?.Metadata || [];
}

async function getRecentMovies(sectionId, limit) {
  const res = await plexGet(`/library/sections/${sectionId}/all`, {
    type: 1,
    sort: 'addedAt:desc',
    'X-Plex-Container-Start': 0,
    'X-Plex-Container-Size': limit,
  });
  return res.data?.MediaContainer?.Metadata || [];
}

async function getRecentEpisodes(sectionId, limit) {
  const res = await plexGet(`/library/sections/${sectionId}/recentlyAdded`, {
    type: 4,
    'X-Plex-Container-Start': 0,
    'X-Plex-Container-Size': limit,
  });
  return res.data?.MediaContainer?.Metadata || [];
}

// ── Artwork ──────────────────────────────────────────────────────────────────

async function getThumbStream(ratingKey, { width = 300, height = 450 } = {}) {
  const detail = await getMovieDetails(ratingKey);
  const thumb = detail?.thumb;
  if (!thumb) return null;
  const imgRes = await axios({
    method: 'GET',
    url: `${PLEX_URL()}/photo/:/transcode`,
    params: { url: thumb, width, height, 'X-Plex-Token': PLEX_TOKEN() },
    responseType: 'stream',
    timeout: 10_000,
  });
  return { stream: imgRes.data, contentType: imgRes.headers['content-type'] || 'image/jpeg' };
}

function artPathFromMeta(meta) {
  if (!meta) return null;
  return meta.type === 'episode'
    ? (meta.grandparentArt || meta.art || meta.grandparentThumb || meta.thumb || null)
    : (meta.art || meta.thumb || null);
}

async function getBackdropStream(ratingKey, { width = 1200, height = 630 } = {}) {
  const detail = await getMovieDetails(ratingKey);
  const p = artPathFromMeta(detail);
  if (!p) return null;
  const imgRes = await axios({
    method: 'GET',
    url: `${PLEX_URL()}/photo/:/transcode`,
    params: { url: p, width, height, minSize: 1, upscale: 1, 'X-Plex-Token': PLEX_TOKEN() },
    responseType: 'stream',
    timeout: 10_000,
  });
  return { stream: imgRes.data, contentType: imgRes.headers['content-type'] || 'image/jpeg' };
}

async function getPreviewMeta(ratingKey) {
  const m = await getMovieDetails(ratingKey);
  if (!m) return null;
  return { ...m, hasArt: !!artPathFromMeta(m) };
}

// ── HLS streaming & proxy config ─────────────────────────────────────────────

const ALLOWED_PROXY_PATH = /^\/(video\/:\/transcode\/universal\/|library\/parts\/)/;
const GUEST_PROXY_PATH   = /^\/video\/:\/transcode\/universal\/session\/([^/]+)\//;

function proxyConfig() {
  return {
    baseUrl: PLEX_URL(),
    token: PLEX_TOKEN(),
    tokenParam: 'X-Plex-Token',
    tokenHeader: 'X-Plex-Token',
    allowedPathRe: ALLOWED_PROXY_PATH,
    extractTranscodeSessions(manifest) {
      const re = /\/video\/:\/transcode\/universal\/session\/([^/]+)\//g;
      const ids = [];
      for (let m; (m = re.exec(manifest));) ids.push(m[1]);
      return ids;
    },
    guestAllowed(plexPath, _query, room, roomSessions) {
      const sid = GUEST_PROXY_PATH.exec(plexPath)?.[1];
      return !!(room && sid && roomSessions?.has(sid));
    },
  };
}

async function startHls({ itemId, sessionId, offsetMs = 0, proxyPrefix = '/api/stream/proxy', rewriteM3u8, plexBaseUrl, plexToken, playbackSessionId = null, bgSessionId = null }) {
  const base = plexBaseUrl || PLEX_URL();
  const tok  = plexToken || PLEX_TOKEN();
  const params = {
    'X-Plex-Token': tok,
    'X-Plex-Client-Identifier': CLIENT_ID(),
    'X-Plex-Session-Identifier': sessionId,
    'X-Plex-Product': 'Playdarr',
    'X-Plex-Platform': 'Chrome',
    'X-Plex-Platform-Version': '120.0',
    'X-Plex-Device': 'Windows',
    'X-Plex-Device-Name': 'Playdarr',
    'X-Plex-Version': '1.0.0',
    hasMDE: '1',
    path: `/library/metadata/${itemId}`,
    videoResolution: '1920x1080',
    maxVideoBitrate: '8000',
    videoCodec: 'h264',
    audioCodec: 'aac',
    protocol: 'hls',
    subtitles: 'none',
    copyts: '1',
    mediaIndex: '0',
    partIndex: '0',
    fastSeek: '1',
    ...(playbackSessionId ? { 'X-Plex-Playback-Session-Id': playbackSessionId } : {}),
    ...(bgSessionId       ? { 'X-Plex-Session-Id': bgSessionId }               : {}),
    ...(offsetMs > 0      ? { offset: offsetMs }                               : {}),
  };
  // Build query string manually — axios encodes '/' as '%2F', but Plex requires literal slashes in 'path'.
  const qs = Object.entries(params)
    .map(([k, v]) => `${encodeURIComponent(k)}=${k === 'path' ? v : encodeURIComponent(v)}`)
    .join('&');
  const transcodeUrl = `${base}/video/:/transcode/universal/start.m3u8?${qs}`;
  console.log('[HLS] Starting session:', transcodeUrl.replace(
    new RegExp(tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'), 'REDACTED'
  ));
  const plexRes = await axios.get(transcodeUrl, {
    headers: {
      Accept: 'application/x-mpegURL',
      'X-Plex-Client-Identifier': CLIENT_ID(),
      'X-Plex-Product': 'Playdarr',
      'X-Plex-Platform': 'Chrome',
      'X-Plex-Device-Name': 'Playdarr',
      'X-Plex-Token': tok,
    },
  });
  const manifest = rewriteM3u8(plexRes.data, '/video/:/transcode/universal/', proxyPrefix);
  return { manifest, plexBaseUrl: base, plexToken: tok };
}

function keepaliveHls(session, elapsedMs) {
  if (!session || session.isLive) return;
  axios.get(`${session.plexBaseUrl}/:/timeline`, {
    params: {
      'X-Plex-Token': session.plexToken,
      'X-Plex-Client-Identifier': CLIENT_ID(),
      'X-Plex-Session-Identifier': session.sessionId,
      ratingKey: session.ratingKey,
      key: `/library/metadata/${session.ratingKey}`,
      state: 'playing',
      time: elapsedMs,
      hasMDE: 1,
    },
  }).catch(() => {});
}

function stopHls(session, transcodeKeys = []) {
  if (!session) return;
  for (const id of [session.sessionId, ...(session.isLive ? [] : transcodeKeys)]) {
    axios.get(`${session.plexBaseUrl}/video/:/transcode/universal/stop`, {
      params: { 'X-Plex-Token': session.plexToken, session: id },
      timeout: 5000,
    }).catch(() => {});
  }
}

// ── Subtitles ────────────────────────────────────────────────────────────────

function extractWithFfmpeg(partUrl, streamIndex, toWebVtt) {
  return new Promise((resolve, reject) => {
    const args = [
      '-hide_banner', '-loglevel', 'error', '-nostdin',
      '-i', partUrl,
      '-vn', '-an', '-map', `0:${streamIndex}`,
      '-c:s', 'webvtt', '-f', 'webvtt', 'pipe:1',
    ];
    const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) { settled = true; proc.kill('SIGKILL'); reject(new Error('Subtitle extraction timed out')); }
    }, FFMPEG_TIMEOUT_MS);

    proc.stdout.on('data', c => chunks.push(c));
    proc.on('error', err => {
      if (!settled) { settled = true; clearTimeout(timer); reject(err); }
    });
    proc.on('close', code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const out = Buffer.concat(chunks).toString('utf8');
      if (code === 0 && out.trim()) resolve(toWebVtt(out, 'vtt'));
      else reject(new Error(`ffmpeg exited with code ${code}`));
    });
  });
}

async function fetchSubtitleVtt(itemId, track, partKey, toWebVtt) {
  const streamPath = track.key || `/library/streams/${track.id}`;
  try {
    const res = await axios.get(`${PLEX_URL()}${streamPath}`, {
      params: { 'X-Plex-Token': PLEX_TOKEN() },
      responseType: 'text',
      transformResponse: [data => data],
      timeout: 15_000,
    });
    if (typeof res.data === 'string' && res.data.trim()) {
      return toWebVtt(res.data, track.codec);
    }
  } catch (err) {
    if (!partKey || track.index == null) throw err;
  }

  if (partKey && track.index != null) {
    const sep = partKey.includes('?') ? '&' : '?';
    const partUrl = `${PLEX_URL()}${partKey}${sep}X-Plex-Token=${encodeURIComponent(PLEX_TOKEN())}`;
    return extractWithFfmpeg(partUrl, track.index, toWebVtt);
  }
  return null;
}

async function searchRemoteSubtitles(itemId, { language = 'en', hearingImpaired = 0, forced = 0, title = '' } = {}) {
  const params = {
    'X-Plex-Token': PLEX_TOKEN(),
    language,
    hearingImpaired,
    forced,
  };
  if (title) params.title = title;
  const { data } = await axios.get(`${PLEX_URL()}/library/metadata/${itemId}/subtitles`, {
    params,
    headers: { Accept: 'application/json' },
    timeout: 15_000,
  });
  return data;
}

async function downloadRemoteSubtitle(itemId, candidate) {
  await axios.put(`${PLEX_URL()}/library/metadata/${itemId}/subtitles`, null, {
    params: { 'X-Plex-Token': PLEX_TOKEN(), key: candidate.key },
    headers: { Accept: 'application/json' },
    timeout: 15_000,
  });
}

// ── Live transcode / playback sessions (for /admin/performance) ──────────────
async function getTranscodeSessions() {
  if (!PLEX_URL() || !PLEX_TOKEN()) return [];
  try {
    const { data } = await axios.get(`${PLEX_URL()}/status/sessions`, {
      params: { 'X-Plex-Token': PLEX_TOKEN() },
      headers: { Accept: 'application/json' },
      timeout: 5000,
    });
    const list = data?.MediaContainer?.Metadata || [];
    return list.map(m => {
      const ts = m.TranscodeSession || null;
      const media = m.Media?.[0] || {};
      const player = m.Player || {};
      const session = m.Session || {};
      const title = m.type === 'episode' && m.grandparentTitle
        ? `${m.grandparentTitle} · ${m.title || ''}`
        : (m.title || 'Unknown');
      const bitrateKbps = Number(session.bandwidth || media.bitrate || 0) || null;
      const resLabel = ts?.height ? `${ts.height}p` : (media.videoResolution ? `${media.videoResolution}p` : null);
      return {
        id: String(ts?.key || m.sessionKey || m.ratingKey || ''),
        title,
        user: m.User?.title || 'Unknown',
        player: player.product || player.title || 'Player',
        state: player.state || 'playing',
        videoDecision: ts?.videoDecision || 'directplay',
        audioDecision: ts?.audioDecision || 'directplay',
        videoCodec: ts?.videoCodec || media.videoCodec || null,
        audioCodec: ts?.audioCodec || media.audioCodec || null,
        resolution: resLabel,
        bitrateKbps,
        hwDecode: !!(ts?.transcodeHwDecoding),
        hwEncode: !!(ts?.transcodeHwEncoding),
        speed: ts?.speed != null ? Math.round(Number(ts.speed) * 10) / 10 : null,
        progressPct: ts?.progress != null ? Math.round(Number(ts.progress)) : null,
        throttled: !!ts?.throttled,
        isPlaydarr: /playdarr/i.test(String(player.product || '') + ' ' + String(player.title || '')),
      };
    });
  } catch {
    return [];
  }
}

module.exports = {
  type: 'plex',
  name: 'Plex',
  authMode: 'plex_oauth',
  supportsQuickConnect: false,
  isValidId: id => /^\d+$/.test(String(id || '')),
  isValidStreamId: id => /^\d+$/.test(String(id || '')),
  getMovieSections,
  getMovies,
  getMovieDetails,
  getShowSections,
  getShows,
  getShowChildren,
  getRecentMovies,
  getRecentEpisodes,
  getThumbStream,
  getBackdropStream,
  getPreviewMeta,
  proxyConfig,
  startHls,
  keepaliveHls,
  stopHls,
  fetchSubtitleVtt,
  searchRemoteSubtitles,
  downloadRemoteSubtitle,
  getTranscodeSessions,
};
