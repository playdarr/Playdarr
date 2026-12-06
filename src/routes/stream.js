const express = require('express');
const router = express.Router();
const axios = require('axios');
const crypto = require('crypto');
const rateLimit = require('express-rate-limit');
const liveTvManager = require('../livetv-manager');
const subtitles = require('../subtitles');

const subSearchLimiter = rateLimit({
  windowMs: 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false,
  message: { error: 'Too many subtitle searches — wait a moment.' },
});
const subDownloadLimiter = rateLimit({
  windowMs: 60 * 1000, limit: 5, standardHeaders: true, legacyHeaders: false,
  message: { error: 'Too many subtitle downloads — wait a moment.' },
});

const PLEX_URL = process.env.PLEX_URL;
const PLEX_TOKEN = process.env.PLEX_TOKEN;
const LIVETV_PLEX_URL   = process.env.LIVETV_PLEX_HOST  || PLEX_URL;
const LIVETV_PLEX_TOKEN = process.env.LIVETV_PLEX_TOKEN || PLEX_TOKEN;
const CLIENT_ID = process.env.PLEX_CLIENT_ID || 'playdarr-app';

// Map to track LiveTV channelId per room (needed for retune on bust)
const livetvChannelIds = new Map(); // roomId → channelId

// Map to track LiveTV subKey per room (needed to stop subscription on retune)
const livetvSubKeys = new Map(); // roomId → subKey

// Map to track the current LiveTV ratingKey per room (for redirecting stale requests)
const livetvCurrentRatingKeys = new Map(); // roomId → currentRatingKey

const liveRelay = require('../live-relay');

// Cache the master manifest per room+movie so only the first viewer
// calls start.m3u8. Latecomers get the cached manifest and share
// the already-running Plex session — no restart, no 400 errors.
// manifestPending holds in-flight fetch Promises so concurrent requests
// (e.g. host + guests all loading after a movie change) coalesce into one
// Plex call rather than racing to start.m3u8 simultaneously.
const manifestCache    = new Map(); // cacheKey → { manifest: string, cachedAt: number }
const manifestPending  = new Map(); // cacheKey → Promise<string>
const activeSessions   = new Map(); // cacheKey → { sessionId, ratingKey, isLive }
const keepaliveTimers  = new Map(); // cacheKey → intervalId
const MANIFEST_TTL_MS  = 4 * 60 * 60 * 1000; // 4 hours — evict stale manifests
const KEEPALIVE_MS     = 3000; // ping Plex every 3s for LiveTV to prevent session cleanup

// Periodically evict manifests that haven't been used for MANIFEST_TTL_MS
setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of manifestCache.entries()) {
    if (now - entry.cachedAt > MANIFEST_TTL_MS) {
      stopKeepalive(key);
      manifestCache.delete(key);
      activeSessions.delete(key);
    }
  }
}, 30 * 60 * 1000).unref(); // run every 30 minutes

// For live TV, keepalive is handled by the LiveRelay in live-relay.js.
// This function covers non-live sessions (movies, TV shows) — it sends
// /:/timeline to prevent the Plex transcode session from being cleaned up.
function startKeepalive(cacheKey, sessionId, ratingKey, isLive, plexBaseUrl, plexToken) {
  if (isLive) return; // relay handles live TV keepalive
  stopKeepalive(cacheKey);
  const startedAt = Date.now();
  const timer = setInterval(() => {
    axios.get(`${plexBaseUrl}/:/timeline`, {
      params: {
        'X-Plex-Token': plexToken,
        'X-Plex-Client-Identifier': CLIENT_ID,
        'X-Plex-Session-Identifier': sessionId,
        ratingKey,
        key: `/library/metadata/${ratingKey}`,
        state: 'playing',
        time: Date.now() - startedAt,
        hasMDE: 1
      }
    }).catch(() => {});
  }, KEEPALIVE_MS);
  keepaliveTimers.set(cacheKey, timer);
}

function stopKeepalive(cacheKey) {
  const timer = keepaliveTimers.get(cacheKey);
  if (timer) { clearInterval(timer); keepaliveTimers.delete(cacheKey); }
}


function clearRoomManifest(roomId) {
  // Plex's /transcode/universal/stop takes the *transcode* session key (the id in the manifests' session/<id>/ URLs),
  // not our X-Plex-Session-Identifier — stopping by the latter is a no-op, and a transcode left running makes Plex
  // refuse every new session for that title (400) until it times out.
  const transcodeKeys = [...(roomTranscodeSessions.get(roomId) || [])];
  for (const key of manifestCache.keys()) {
    if (key.startsWith(roomId + '-')) {
      stopKeepalive(key);
      // Fire-and-forget: stop the Plex transcode session so the next
      // fetchManifest() starts a clean session rather than reusing a
      // potentially stuck/terminating one with the same session ID.
      const session = activeSessions.get(key);
      if (session) {
        for (const id of [session.sessionId, ...(session.isLive ? [] : transcodeKeys)]) {
          axios.get(`${session.plexBaseUrl}/video/:/transcode/universal/stop`, {
            params: { 'X-Plex-Token': session.plexToken, session: id }, timeout: 5000
          }).catch(() => {}); // ignore errors — best effort
        }
      }
      manifestCache.delete(key);
      activeSessions.delete(key);
    }
  }
  for (const key of manifestPending.keys()) {
    if (key.startsWith(roomId + '-')) manifestPending.delete(key);
  }
  roomTranscodeSessions.delete(roomId);
}


// ── M3U8 URL rewriting ─────────────────────────────────────
// Rewrites Plex-internal URLs so all HLS traffic routes through
// our proxy. baseDir is the directory of the m3u8 being rewritten,
// needed to resolve relative segment paths (no leading slash).

function rewritePlexUrl(url, baseDir, proxyPrefix = '/api/stream/proxy') {
  try {
    let plexPath;
    if (url.startsWith('http')) {
      const u = new URL(url);
      u.searchParams.delete('X-Plex-Token');
      plexPath = u.pathname + (u.search && u.search !== '?' ? u.search : '');
    } else if (url.startsWith('/')) {
      const u = new URL(`http://x${url}`);
      u.searchParams.delete('X-Plex-Token');
      plexPath = u.pathname + (u.search && u.search !== '?' ? u.search : '');
    } else if (baseDir) {
      // Relative path — resolve against the directory of the parent m3u8
      plexPath = baseDir + url;
    } else {
      return url;
    }
    return `${proxyPrefix}${plexPath}`;
  } catch {
    return url;
  }
}

function rewriteM3u8(content, baseDir, proxyPrefix = '/api/stream/proxy') {
  return content
    .replace(/URI="([^"]+)"/g, (_, url) => `URI="${rewritePlexUrl(url, baseDir, proxyPrefix)}"`)
    .split('\n')
    .map(line => {
      const t = line.trim();
      if (!t || t.startsWith('#')) return line;
      return rewritePlexUrl(t, baseDir, proxyPrefix);
    })
    .join('\n');
}


// ── Shared Plex transcode helper ───────────────────────────
// Extracted so the route handler and prewarmManifest share the same logic.
async function callPlexStartM3u8({ plexBaseUrl, plexToken, sessionId, ratingKey, proxyPrefix, offsetMs = 0, playbackSessionId = null, bgSessionId = null }) {
  const params = {
    'X-Plex-Token': plexToken,
    'X-Plex-Client-Identifier': CLIENT_ID,
    'X-Plex-Session-Identifier': sessionId,
    'X-Plex-Product': 'Playdarr',
    'X-Plex-Platform': 'Chrome',
    'X-Plex-Platform-Version': '120.0',
    'X-Plex-Device': 'Windows',
    'X-Plex-Device-Name': 'Playdarr',
    'X-Plex-Version': '1.0.0',
    hasMDE: '1',
    path: `/library/metadata/${ratingKey}`,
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
    // Include session UUIDs in the start request so Plex can associate subsequent
    // keepalive calls (background polls, timeline) with this specific playback session.
    // Native Plex sends matching UUIDs in both start.mpd and all keepalive requests.
    ...(playbackSessionId ? { 'X-Plex-Playback-Session-Id': playbackSessionId } : {}),
    ...(bgSessionId       ? { 'X-Plex-Session-Id': bgSessionId }               : {}),
    ...(offsetMs > 0 ? { offset: offsetMs } : {})
  };
  // Build query string manually — axios encodes '/' as '%2F' in param values,
  // but Plex requires literal slashes in the 'path' parameter.
  const qs = Object.entries(params)
    .map(([k, v]) => `${encodeURIComponent(k)}=${k === 'path' ? v : encodeURIComponent(v)}`)
    .join('&');
  const transcodeUrl = `${plexBaseUrl}/video/:/transcode/universal/start.m3u8?${qs}`;
  console.log('[HLS] Starting session:', transcodeUrl.replace(
    new RegExp(plexToken.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'), 'REDACTED'
  ));
  const plexRes = await axios.get(transcodeUrl, {
    headers: {
      Accept: 'application/x-mpegURL',
      'X-Plex-Client-Identifier': CLIENT_ID,
      'X-Plex-Product': 'Playdarr',
      'X-Plex-Platform': 'Chrome',
      'X-Plex-Device-Name': 'Playdarr',
      'X-Plex-Token': plexToken
    }
  });
  return rewriteM3u8(plexRes.data, '/video/:/transcode/universal/', proxyPrefix);
}


// ── HLS transcode start ────────────────────────────────────
router.get('/hls/:roomId/:ratingKey/master.m3u8', async (req, res) => {
  const { roomId, ratingKey } = req.params;
  if (!/^[\w-]+$/.test(ratingKey)) return res.status(400).send('Invalid ratingKey');
  // Guests: only their own room, only what it is playing, and never the Plex Live TV path
  // (bust+live would retune the room's channel; the guest player never uses it)
  const gRoom = guestRoom(req);
  if (gRoom !== undefined) {
    if (!gRoom || gRoom.id !== roomId || req.query.live || String(gRoom.movieKey) !== ratingKey) {
      return res.status(403).send('Not playing in your room');
    }
  }
  let actualRatingKey = ratingKey; // may be updated by bust+retune below
  let cacheKey        = `${roomId}-${ratingKey}`;

  // ?bust=1 signals that the client detected a broken stream and needs a fresh
  // Plex session. Evict the stale manifest so we start over below.
  // ?offset=<ms> tells Plex where to begin transcoding so the client can seek
  // straight to the current playback position after reconnecting.
  const bust        = !!req.query.bust;
  const offsetMs    = Math.max(0, parseInt(req.query.offset, 10) || 0);
  const isLive      = !!req.query.live;
  const plexBaseUrl = isLive ? LIVETV_PLEX_URL   : PLEX_URL;
  const plexToken   = isLive ? LIVETV_PLEX_TOKEN  : PLEX_TOKEN;
  const proxyPrefix = isLive ? '/api/stream/proxy-live' : '/api/stream/proxy';

  // For LiveTV: check if client is using a stale ratingKey (e.g., after retune).
  // If so, redirect them to the current one to avoid 400 errors from Plex.
  // Use String() comparison — Plex tune returns ratingKey as a number, but URL
  // params are always strings; strict equality would cause a false redirect loop.
  if (isLive && !bust) {
    const currentRatingKey = livetvCurrentRatingKeys.get(roomId);
    if (currentRatingKey && String(currentRatingKey) !== String(ratingKey)) {
      console.log(`[HLS] Redirecting stale ratingKey ${ratingKey} → ${currentRatingKey} for room ${roomId}`);
      return res.redirect(`/api/stream/hls/${roomId}/${currentRatingKey}/master.m3u8?live=1`);
    }
  }

  // For LiveTV with bust=1, we need to retune to get a fresh Plex session
  // because the old session has expired (~3-4 min for LiveTV)
  if (bust && isLive) {
    const channelId = livetvChannelIds.get(roomId);
    if (!channelId) {
      // Channel ID not found - likely server restart or stale state.
      // Return 410 Gone to tell client to re-select the channel.
      console.log(`[HLS] LiveTV bust but no channelId for room ${roomId} — session expired, client must re-select channel`);
      return res.status(410).json({ error: 'LiveTV session expired', code: 'SESSION_EXPIRED' });
    }
    console.log(`[HLS] LiveTV bust - retuning to channel ${channelId}`);
      // Delete old subscription first to force a fresh session
      // Get subKey from our map (set by prewarmManifest or select-livetv-channel)
      const oldSubKey = livetvSubKeys.get(roomId);
      if (oldSubKey) {
        console.log(`[HLS] Stopping old subscription ${oldSubKey}`);
        await liveTvManager.stopSubscription(oldSubKey).catch(() => {});
      }
      // Tune to get fresh ratingKey
      const tuneResult = await liveTvManager.tuneChannel(channelId);
      actualRatingKey = tuneResult.ratingKey;
      // Update the subKey map with the new subscription key
      livetvSubKeys.set(roomId, tuneResult.subKey);
      // Track the current ratingKey so stale requests get redirected
      livetvCurrentRatingKeys.set(roomId, actualRatingKey);
      // Update cache key with new ratingKey
      const newCacheKey = `${roomId}-${actualRatingKey}`;
      // Clear old keys
      stopKeepalive(cacheKey);
      manifestCache.delete(cacheKey);
      activeSessions.delete(cacheKey);
      // Update for new session
      cacheKey = newCacheKey;
      console.log(`[HLS] LiveTV retuned to ratingKey=${actualRatingKey}, sub=${tuneResult.subKey}`);
  } else if (bust) {
    stopKeepalive(cacheKey);
    manifestCache.delete(cacheKey);
    activeSessions.delete(cacheKey);
    console.log(`[HLS] Cache busted for ${cacheKey} — starting fresh session at offset ${offsetMs}ms`);
  }

  res.setHeader('Content-Type', 'application/x-mpegURL');
  res.setHeader('Cache-Control', 'no-cache');

  // Serve cached manifest to latecomers — avoids calling start.m3u8 again
  // which would restart the Plex session and kick other viewers.
  // Expired entries are treated as missing so a fresh Plex session is started.
  const cached = manifestCache.get(cacheKey);
  if (cached) {
    if (Date.now() - cached.cachedAt < MANIFEST_TTL_MS) return res.send(cached.manifest);
    // Stale — evict and fall through to start a fresh session
    stopKeepalive(cacheKey);
    manifestCache.delete(cacheKey);
    activeSessions.delete(cacheKey);
    console.log(`[HLS] Manifest expired for ${cacheKey}, starting fresh session`);
  }

  // If another request is already fetching this manifest (e.g. host + guests
  // all load simultaneously after a movie change), wait for that same Promise
  // rather than firing a second start.m3u8 call which would restart the session.
  if (manifestPending.has(cacheKey)) {
    try {
      return res.send(await manifestPending.get(cacheKey));
    } catch {
      return res.status(500).send('HLS error');
    }
  }

  // Recompute sessionId from actualRatingKey — after a bust+retune, actualRatingKey
  // may differ from the URL param ratingKey, and using a stale sessionId causes Plex
  // to reject the new transcode start with 400.
  const sessionId         = `mn-${roomId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 12)}-${actualRatingKey.slice(0, 24)}`;
  const playbackSessionId = isLive ? crypto.randomUUID() : null;
  const bgSessionId       = isLive ? crypto.randomUUID() : null;
  const fetchManifest     = () => callPlexStartM3u8({ plexBaseUrl, plexToken, sessionId, ratingKey: actualRatingKey, proxyPrefix, offsetMs, playbackSessionId, bgSessionId });

  const promise = fetchManifest();
  manifestPending.set(cacheKey, promise);

  try {
    const manifest = await promise;
    manifestCache.set(cacheKey, { manifest, cachedAt: Date.now() });
    rememberTranscodeSessions(roomId, manifest);
    activeSessions.set(cacheKey, { sessionId, ratingKey: actualRatingKey, isLive, plexBaseUrl, plexToken, playbackSessionId, bgSessionId });
    startKeepalive(cacheKey, sessionId, actualRatingKey, isLive, plexBaseUrl, plexToken, roomId);
    manifestPending.delete(cacheKey);
    res.send(manifest);
  } catch (err) {
    manifestPending.delete(cacheKey);
    console.error('[HLS] Start error:', err.response?.status, err.message);
    res.status(500).send('HLS error');
  }
});


async function prewarmManifest(roomId, ratingKey, isLive = false) {
  // Live TV is handled by the server-side relay (live-relay.js), not manifest caching.
  if (isLive) return;

  const cacheKey    = `${roomId}-${ratingKey}`;
  if (manifestCache.has(cacheKey) || manifestPending.has(cacheKey)) return;

  const plexBaseUrl = PLEX_URL;
  const plexToken   = PLEX_TOKEN;
  const proxyPrefix = '/api/stream/proxy';
  const sessionId   = `mn-${roomId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 12)}-${ratingKey.slice(0, 24)}`;

  const promise = callPlexStartM3u8({ plexBaseUrl, plexToken, sessionId, ratingKey, proxyPrefix });
  manifestPending.set(cacheKey, promise);
  try {
    const manifest = await promise;
    manifestCache.set(cacheKey, { manifest, cachedAt: Date.now() });
    rememberTranscodeSessions(roomId, manifest);
    activeSessions.set(cacheKey, { sessionId, ratingKey, isLive: false, plexBaseUrl, plexToken });
    startKeepalive(cacheKey, sessionId, ratingKey, false, plexBaseUrl, plexToken);
    manifestPending.delete(cacheKey);
  } catch (err) {
    manifestPending.delete(cacheKey);
    throw err;
  }
}

// Only transcode segments/manifests and direct-play part files are valid proxy targets.
// Checked against the *resolved* URL pathname (see resolveProxyUrl), never the raw request path.
const ALLOWED_PROXY_PATH = /^\/(video\/:\/transcode\/universal\/|library\/parts\/)/;
// Guests only ever need the segments/sub-manifests of a transcode their room started
const GUEST_PROXY_PATH = /^\/video\/:\/transcode\/universal\/session\/([^/]+)\//;

/**
 * Resolve the proxied Plex URL exactly the way axios will (WHATWG URL parsing, which collapses
 * `..`, `%2e%2e` and friends) and return it only if it is still on the Plex host and inside the
 * allow-list. Testing the raw path let `…/universal/..%2F..%2F..%2F..%2Fmyplex/account` reach any
 * Plex endpoint with the server token.
 */
function resolveProxyUrl(plexBaseUrl, rawPath) {
  try {
    if (typeof rawPath !== 'string' || rawPath.includes('\\')) return null;
    const base   = new URL(plexBaseUrl);
    const target = new URL(plexBaseUrl.replace(/\/+$/, '') + '/' + rawPath);
    if (target.origin !== base.origin) return null;
    if (/\\|%2e|%2f|%5c/i.test(target.pathname)) return null;   // leftover encoded dots/slashes: refuse outright
    if (!ALLOWED_PROXY_PATH.test(target.pathname)) return null;
    target.search = '';   // query is rebuilt from filterProxyParams
    target.hash = '';
    return target;
  } catch {
    return null;
  }
}

// ── Guest scoping ──────────────────────────────────────────
// A guest session is only good for the room its invite token points at, and only for what that
// room is playing. Plex users are authenticated against this server and may browse it anyway.
const roomTranscodeSessions = new Map(); // roomId → Set of Plex transcode session ids its manifests use

function rememberTranscodeSessions(roomId, manifest) {
  const re = /\/video\/:\/transcode\/universal\/session\/([^/]+)\//g;
  let set = roomTranscodeSessions.get(roomId);
  if (!set) roomTranscodeSessions.set(roomId, set = new Set());
  for (let m; (m = re.exec(manifest));) set.add(m[1]);
}

function guestRoom(req) {
  const user = req.session?.user;
  if (!user?.isGuest) return undefined;               // not a guest: no restriction
  const { getRoomByInviteToken } = require('../sync'); // lazy: sync.js requires this module
  return (user.inviteToken && getRoomByInviteToken(user.inviteToken)) || null;
}

function guestDenied(req, res, roomId) {
  const room = guestRoom(req);
  if (room === undefined) return false;
  if (room && room.id === roomId) return false;
  res.status(403).send('Not your room');
  return true;
}

// Strip any query params that could be used for open redirect or SSRF manipulation
const BLOCKED_PROXY_PARAMS = new Set(['redirect', 'url', 'callback', 'next', 'forward', 'dest', 'destination', 'return', 'returnurl', 'returnto']);

function filterProxyParams(query) {
  const filtered = {};
  for (const [k, v] of Object.entries(query)) {
    if (!BLOCKED_PROXY_PARAMS.has(k.toLowerCase())) filtered[k] = v;
  }
  return filtered;
}

// ── Live TV relay playlist ─────────────────────────────────────
// Clients connect here instead of directly to Plex. The server-side relay
// (live-relay.js) buffers segments from Plex so clients get a stable URL
// that never expires, and Plex sees continuous consumption.
router.get('/live/:roomId/index.m3u8', (req, res) => {
  const { roomId } = req.params;
  if (guestDenied(req, res, roomId)) return;
  const dvr = liveRelay.getDvr(roomId);
  if (!dvr) {
    console.log(`[LiveHTTP] ${roomId}: playlist 503 (no DVR) for ${req.session?.user?.name}`);
    return res.status(503).set('Retry-After', '2').send('Relay not active');
  }
  const playlist = dvr.getPlaylist();
  if (!playlist) {
    console.log(`[LiveHTTP] ${roomId}: playlist 503 (DVR empty) for ${req.session?.user?.name}`);
    return res.status(503).set('Retry-After', '2').send('Buffering…');
  }
  dvr.playlistHits = (dvr.playlistHits || 0) + 1;
  if (dvr.playlistHits <= 3 || dvr.playlistHits % 20 === 0) {
    const { start, edge } = dvr.info();
    console.log(`[LiveHTTP] ${roomId}: playlist #${dvr.playlistHits} -> ${req.session?.user?.name} (${dvr.entries.length} segs, ${start.toFixed(1)}–${edge.toFixed(1)}s)`);
  }
  res.setHeader('Content-Type', 'application/x-mpegURL');
  res.setHeader('Cache-Control', 'no-cache');
  res.send(playlist);
});

// Client-side Live TV debug lines, so they show up in `docker compose logs`.
router.post('/live-log', (req, res) => {
  const who = req.session?.user?.name || '?';
  const lines = Array.isArray(req.body?.lines) ? req.body.lines.slice(0, 50) : [];
  for (const l of lines) console.log(`[LiveClient ${who}] ${String(l).slice(0, 300).replace(/\s+/g, ' ')}`);
  res.sendStatus(204);
});

router.get('/live/:roomId/:segment', (req, res) => {
  const { roomId, segment } = req.params;
  if (guestDenied(req, res, roomId)) return;
  if (!/^[\w.-]+$/.test(segment)) return res.status(400).send('Bad segment name');
  const dvr = liveRelay.getDvr(roomId);
  if (!dvr) return res.status(404).send('Relay not active');
  // Split view: the tiled video (v.m3u8) and each channel's audio (a<i>.m3u8), named by index.m3u8
  const track = /^(v|a\d)\.m3u8$/.exec(segment);
  if (track) {
    const playlist = dvr.getTrackPlaylist(track[1]);
    if (!playlist) return res.status(503).set('Retry-After', '2').send('Buffering…');
    res.setHeader('Content-Type', 'application/x-mpegURL');
    res.setHeader('Cache-Control', 'no-cache');
    return res.send(playlist);
  }
  const file = dvr.segmentPath(segment);
  if (!file) {
    console.log(`[LiveHTTP] ${roomId}: segment ${segment} 404 (not in DVR window) for ${req.session?.user?.name}`);
    return res.status(404).send('Segment not in DVR window');
  }
  res.setHeader('Content-Type', 'video/MP2T');
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(file, err => { if (err && !res.headersSent) res.status(404).end(); });
});

// ── General Plex proxy (HLS/DASH segments & sub-manifests) ──────
async function handleProxy(req, res, plexBaseUrl, plexToken, proxyPrefix) {
  const target = resolveProxyUrl(plexBaseUrl, req.params.splat.join('/'));
  if (!target) return res.status(403).send('Forbidden');
  const plexPath = target.pathname;

  const room = guestRoom(req);
  if (room !== undefined) {
    const sid = GUEST_PROXY_PATH.exec(plexPath)?.[1];
    if (!room || !sid || !roomTranscodeSessions.get(room.id)?.has(sid)) {
      return res.status(403).send('Forbidden');
    }
  }

  const looksLikeM3u8 =
    plexPath.endsWith('.m3u8') || plexPath.includes('/index.m3u8');

  try {
    const response = await axios({
      method: 'GET',
      url: target.toString(),
      params: { ...filterProxyParams(req.query), 'X-Plex-Token': plexToken },
      responseType: 'stream',
      timeout: 5 * 60 * 1000,
      maxContentLength: Infinity,
      maxBodyLength: Infinity
    });

    const ct = response.headers['content-type'] || '';
    const isM3u8 =
      looksLikeM3u8 || ct.includes('mpegURL') || ct.includes('m3u8');

    res.setHeader('Content-Type', ct || 'application/octet-stream');
    res.setHeader('Cache-Control', 'no-cache');

    if (isM3u8) {
      // Buffer, rewrite internal URLs, send
      const baseDir = plexPath.substring(0, plexPath.lastIndexOf('/') + 1);
      const chunks = [];
      req.on('close', () => { if (!res.writableEnded) response.data.destroy(); });
      response.data.on('data', c => chunks.push(c));
      response.data.on('error', err => {
        console.error(`[Proxy] stream error for ${plexPath.substring(0, 80)}:`, err.message);
        if (!res.headersSent) res.status(502).send('Proxy error');
        else res.end();
      });
      response.data.on('end', () => {
        if (res.writableEnded) return;
        const text = Buffer.concat(chunks).toString('utf8');
        res.send(rewriteM3u8(text, baseDir, proxyPrefix));
      });
    } else {
      // Stream directly (TS segments, etc.)
      response.data.on('error', err => {
        console.error(`[Proxy] segment stream error for ${plexPath.substring(0, 80)}:`, err.message);
        if (!res.headersSent) res.status(502).send('Proxy error');
        else res.end();
      });
      response.data.pipe(res);
      req.on('close', () => response.data.destroy());
    }
  } catch (err) {
    const status = err.response?.status || 500;
    console.error(`[Proxy] error ${status} for ${plexPath.substring(0, 80)}:`, err.message);
    if (!res.headersSent) {
      res.status(status).send('Proxy error');
    }
  }
}

router.get('/proxy/*splat',      (req, res) => handleProxy(req, res, PLEX_URL,        PLEX_TOKEN,        '/api/stream/proxy'));
router.get('/proxy-live/*splat', (req, res) => handleProxy(req, res, LIVETV_PLEX_URL, LIVETV_PLEX_TOKEN, '/api/stream/proxy-live'));

// ── Per-viewer subtitles (WebVTT sidecars — never burned into the shared stream) ──
router.get('/subtitles/:roomId/:ratingKey', async (req, res) => {
  const { roomId, ratingKey } = req.params;
  if (!/^\d+$/.test(ratingKey)) return res.status(400).json({ error: 'Invalid ratingKey' });
  const gRoom = guestRoom(req);
  if (gRoom !== undefined) {
    if (!gRoom || gRoom.id !== roomId || String(gRoom.movieKey) !== ratingKey) {
      return res.status(403).json({ error: 'Not playing in your room' });
    }
  }
  try {
    const base = `/api/stream/subtitles/${encodeURIComponent(roomId)}/${encodeURIComponent(ratingKey)}`;
    const tracks = await subtitles.listTracks(ratingKey, base);
    res.setHeader('Cache-Control', 'private, max-age=60');
    res.json({ tracks, canSearch: subtitles.allowedFor(req.session?.user), languages: subtitles.SEARCH_LANGUAGES });
  } catch (err) {
    console.warn(`[Subtitles] track list failed for ${ratingKey}:`, err.message);
    res.json({ tracks: [], canSearch: subtitles.allowedFor(req.session?.user), languages: subtitles.SEARCH_LANGUAGES });
  }
});

// Plex on-demand subtitle search (OpenSubtitles via Plex Media Server)
router.get('/subtitles/:roomId/:ratingKey/search', subSearchLimiter, async (req, res) => {
  const { roomId, ratingKey } = req.params;
  if (!/^\d+$/.test(ratingKey)) return res.status(400).json({ error: 'Invalid ratingKey' });
  if (!subtitles.allowedFor(req.session?.user)) {
    return res.status(403).json({ error: 'Plex subtitle search is not enabled for your account.' });
  }
  const gRoom = guestRoom(req);
  if (gRoom !== undefined) {
    if (!gRoom || gRoom.id !== roomId || String(gRoom.movieKey) !== ratingKey) {
      return res.status(403).json({ error: 'Not playing in your room' });
    }
  }
  try {
    const results = await subtitles.searchPlex(ratingKey, {
      language: req.query.language || 'en',
      hearingImpaired: req.query.sdh === '1' ? 1 : 0,
      forced: req.query.forced === '1' ? 1 : 0,
      title: req.query.q || '',
    });
    res.json({ results });
  } catch (err) {
    console.warn(`[Subtitles] Plex search failed for ${ratingKey}:`, err.response?.status || err.message);
    res.status(502).json({ error: 'Could not search Plex subtitles right now.' });
  }
});

router.post('/subtitles/:roomId/:ratingKey/download', subDownloadLimiter, async (req, res) => {
  const { roomId, ratingKey } = req.params;
  if (!/^\d+$/.test(ratingKey)) return res.status(400).json({ error: 'Invalid ratingKey' });
  if (!subtitles.allowedFor(req.session?.user)) {
    return res.status(403).json({ error: 'Plex subtitle search is not enabled for your account.' });
  }
  const gRoom = guestRoom(req);
  if (gRoom !== undefined) {
    if (!gRoom || gRoom.id !== roomId || String(gRoom.movieKey) !== ratingKey) {
      return res.status(403).json({ error: 'Not playing in your room' });
    }
  }
  try {
    const base = `/api/stream/subtitles/${encodeURIComponent(roomId)}/${encodeURIComponent(ratingKey)}`;
    const out = await subtitles.downloadFromPlex(ratingKey, req.body?.id, base);
    console.log(`[Subtitles] ${req.session?.user?.name || '?'} downloaded Plex subtitle for ${ratingKey}${out.track ? ` → stream ${out.track.id}` : ' (still processing)'}`);
    res.json(out);
  } catch (err) {
    console.warn(`[Subtitles] Plex download failed for ${ratingKey}:`, err.response?.status || err.message);
    res.status(err.status || 502).json({ error: err.status ? err.message : 'Could not download subtitle from Plex.' });
  }
});

router.get('/subtitles/:roomId/:ratingKey/:streamId', async (req, res) => {
  const { roomId, ratingKey } = req.params;
  const streamId = String(req.params.streamId || '').replace(/\.vtt$/, '');
  if (!/^\d+$/.test(ratingKey) || !/^\d+$/.test(streamId)) return res.status(400).send('Invalid subtitle id');
  const gRoom = guestRoom(req);
  if (gRoom !== undefined) {
    if (!gRoom || gRoom.id !== roomId || String(gRoom.movieKey) !== ratingKey) {
      return res.status(403).send('Not playing in your room');
    }
  }
  try {
    const vtt = await subtitles.getVtt(ratingKey, streamId);
    if (!vtt) return res.status(404).send('Subtitle track not available');
    res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.send(vtt);
  } catch (err) {
    console.warn(`[Subtitles] fetch failed for ${ratingKey}/${streamId}:`, err.message);
    res.status(502).send('Could not load subtitle track');
  }
});

// ── Thumbnail proxy ────────────────────────────────────────
router.get('/thumb/:ratingKey', async (req, res) => {
  if (!/^\d+$/.test(req.params.ratingKey)) return res.status(400).send('Invalid ratingKey');
  try {
    const detailRes = await axios.get(
      `${PLEX_URL}/library/metadata/${req.params.ratingKey}`,
      {
        params: { 'X-Plex-Token': PLEX_TOKEN },
        headers: { Accept: 'application/json' }
      }
    );
    const thumb = detailRes.data.MediaContainer.Metadata[0]?.thumb;
    if (!thumb) return res.status(404).send('No thumbnail');

    const imgRes = await axios({
      method: 'GET',
      url: `${PLEX_URL}/photo/:/transcode`,
      params: { url: thumb, width: 300, height: 450, 'X-Plex-Token': PLEX_TOKEN },
      responseType: 'stream',
      timeout: 10000
    });

    res.setHeader('Content-Type', imgRes.headers['content-type'] || 'image/jpeg');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    imgRes.data.on('error', () => { if (!res.headersSent) res.status(502).end(); else res.end(); });
    req.on('close', () => imgRes.data.destroy());
    imgRes.data.pipe(res);
  } catch {
    res.status(404).send('Thumbnail not found');
  }
});

function getStats() {
  return {
    activeTranscodes: activeSessions.size,
    cachedManifests: manifestCache.size,
  };
}

module.exports = { router, clearRoomManifest, prewarmManifest, resolveProxyUrl, getStats };
