'use strict';

// Per-viewer subtitles for Plex Movies & TV Episodes.
//
// Every viewer in a room shares one clean HLS transcode (no burned-in captions), while each viewer
// independently fetches WebVTT text tracks from Plex through this module. Text tracks (SRT, ASS/SSA,
// WebVTT, mov_text) are fetched via Plex's stream endpoint (with optional ffmpeg fallback for embedded
// tracks Plex doesn't expose directly), converted to WebVTT in memory, and cached briefly so multiple
// viewers turning on the same track share one Plex fetch. Image-based tracks (PGS, VOBSUB) are listed
// as unsupported so the UI can explain why they can't be toggled individually.

const axios = require('axios');
const crypto = require('crypto');
const { spawn } = require('child_process');
const plex = require('./plex');

const PLEX_URL   = () => process.env.PLEX_URL || '';
const PLEX_TOKEN = () => process.env.PLEX_TOKEN || '';

const TEXT_CODECS  = new Set(['srt', 'subrip', 'webvtt', 'vtt', 'ass', 'ssa', 'mov_text', 'tx3g', 'ttml', 'smi']);
const IMAGE_CODECS = new Set(['pgs', 'hdmv_pgs_subtitle', 'vobsub', 'dvd_subtitle', 'dvb_subtitle', 'xsub']);

// ISO 639-1 codes accepted by Plex's on-demand subtitle search (/library/metadata/:id/subtitles?language=...)
const SEARCH_LANGUAGES = [
  { code: 'en', label: 'English' },
  { code: 'es', label: 'Spanish' },
  { code: 'fr', label: 'French' },
  { code: 'de', label: 'German' },
  { code: 'it', label: 'Italian' },
  { code: 'pt', label: 'Portuguese' },
  { code: 'ja', label: 'Japanese' },
  { code: 'ko', label: 'Korean' },
  { code: 'zh', label: 'Chinese' },
  { code: 'ru', label: 'Russian' },
  { code: 'nl', label: 'Dutch' },
  { code: 'pl', label: 'Polish' },
  { code: 'sv', label: 'Swedish' },
  { code: 'ar', label: 'Arabic' },
  { code: 'hi', label: 'Hindi' },
  { code: 'tr', label: 'Turkish' },
];
const VALID_LANGS = new Set(SEARCH_LANGUAGES.map(l => l.code));

const META_TTL_MS       = 5 * 60 * 1000;
const VTT_TTL_MS        = 2 * 60 * 60 * 1000;
const SEARCH_TTL_MS     = 10 * 60 * 1000;
const MAX_VTT_CACHE     = 40;
const MAX_SEARCH_CACHE  = 200;
const FFMPEG_TIMEOUT_MS = 25_000;

const metaCache      = new Map(); // ratingKey -> { at, partKey, tracks }
const vttCache       = new Map(); // `${ratingKey}:${streamId}` -> { at, vtt }
const pendingFetches = new Map(); // `${ratingKey}:${streamId}` -> Promise<string>
const searchCache    = new Map(); // candidateId -> { at, ratingKey, key, codec, languageCode, title }

/** Who may trigger Plex on-demand subtitle search/download: 'all' | 'plex' | 'off'. */
function searchMode() {
  const m = String(process.env.SUBTITLE_SEARCH || 'all').toLowerCase();
  return ['all', 'plex', 'off'].includes(m) ? m : 'all';
}
const allowedFor = user => !!user && (searchMode() === 'all' || (searchMode() === 'plex' && !user.isGuest));

// ── Format conversion (SRT / ASS / SSA → WebVTT) ─────────────────────────────

function stripBomAndNormalize(raw) {
  return String(raw || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
}

function pad2(n) { return String(n).padStart(2, '0'); }

function normalizeSrtTime(t) {
  // Accepts H:MM:SS,mmm or HH:MM:SS.mmm or MM:SS,mmm
  const m = /^(?:(\d{1,2}):)?(\d{1,2}):(\d{1,2})[.,](\d{1,3})$/.exec(t.trim());
  if (!m) return null;
  const h = pad2(Number(m[1] || 0));
  const mi = pad2(Number(m[2]));
  const s = pad2(Number(m[3]));
  const ms = m[4].padEnd(3, '0');
  return `${h}:${mi}:${s}.${ms}`;
}

function cleanSrtCueText(text) {
  return text
    // Strip ASS override tags that occasionally appear in SRT files (e.g. {\an8})
    .replace(/\{\\[^}]*\}/g, '')
    // Strip legacy <font ...> / </font> tags (WebVTT rejects arbitrary HTML attributes)
    .replace(/<\/?font\b[^>]*>/gi, '')
    .trim();
}

function srtToVtt(raw) {
  const text = stripBomAndNormalize(raw).trim();
  if (!text) return 'WEBVTT\n\n';
  const blocks = text.split(/\n{2,}/);
  const cues = [];
  for (const block of blocks) {
    const lines = block.split('\n');
    let timeIdx = lines.findIndex(l => l.includes('-->'));
    if (timeIdx < 0) continue;
    const parts = lines[timeIdx].split('-->');
    if (parts.length < 2) continue;
    const start = normalizeSrtTime(parts[0]);
    // Strip trailing SRT positioning metadata after the end timestamp (e.g. X1:0 Y1:0)
    const endToken = parts[1].trim().split(/\s+/)[0];
    const end = normalizeSrtTime(endToken);
    if (!start || !end) continue;
    const body = cleanSrtCueText(lines.slice(timeIdx + 1).join('\n'));
    if (!body) continue;
    cues.push(`${start} --> ${end}\n${body}`);
  }
  return `WEBVTT\n\n${cues.join('\n\n')}\n`;
}

function assTimeToSec(t) {
  const m = /^(\d+):(\d{1,2}):(\d{1,2})[.,](\d{1,3})$/.exec(t.trim());
  if (!m) return null;
  const frac = Number(m[4].padEnd(3, '0')) / 1000;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + frac;
}

function secToVttTime(sec) {
  const totalMs = Math.max(0, Math.round(sec * 1000));
  const h = Math.floor(totalMs / 3600000);
  const m = Math.floor((totalMs % 3600000) / 60000);
  const s = Math.floor((totalMs % 60000) / 1000);
  const ms = totalMs % 1000;
  return `${pad2(h)}:${pad2(m)}:${pad2(s)}.${String(ms).padStart(3, '0')}`;
}

function assToVtt(raw) {
  const lines = stripBomAndNormalize(raw).split('\n');
  let inEvents = false;
  let startIdx = 1, endIdx = 2, textIdx = 9;
  const cues = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^\[events\]$/i.test(trimmed)) { inEvents = true; continue; }
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) { inEvents = false; continue; }
    if (!inEvents) continue;

    if (/^format:/i.test(trimmed)) {
      const cols = trimmed.slice(7).split(',').map(c => c.trim().toLowerCase());
      const si = cols.indexOf('start');
      const ei = cols.indexOf('end');
      const ti = cols.indexOf('text');
      if (si >= 0) startIdx = si;
      if (ei >= 0) endIdx = ei;
      if (ti >= 0) textIdx = ti;
      continue;
    }

    if (!/^dialogue:/i.test(trimmed)) continue;
    const rest = trimmed.slice(9).trimStart();
    // Split only up to textIdx commas so commas inside the dialogue text remain intact
    const fields = [];
    let pos = 0;
    for (let i = 0; i < textIdx; i++) {
      const comma = rest.indexOf(',', pos);
      if (comma < 0) { pos = -1; break; }
      fields.push(rest.slice(pos, comma));
      pos = comma + 1;
    }
    if (pos < 0) continue;
    const rawText = rest.slice(pos);
    // Skip ASS vector drawing cues (e.g. {\p1}m 0 0 l 100 100)
    if (/\{\\[^}]*p[1-9][^}]*\}/i.test(rawText)) continue;

    const start = assTimeToSec(fields[startIdx] || '');
    const end = assTimeToSec(fields[endIdx] || '');
    if (start == null || end == null || end <= start) continue;

    const body = rawText
      .replace(/\{[^}]*\}/g, '')      // strip override blocks
      .replace(/\\N|\\n/g, '\n')      // hard/soft line breaks
      .replace(/\\h/g, '\u00A0')      // non-breaking space
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .trim();
    if (!body) continue;
    cues.push({ start, end, body });
  }

  cues.sort((a, b) => a.start - b.start || a.end - b.end);
  const out = cues.map(c => `${secToVttTime(c.start)} --> ${secToVttTime(c.end)}\n${c.body}`);
  return `WEBVTT\n\n${out.join('\n\n')}\n`;
}

/** Convert SRT, ASS/SSA, or WebVTT text into clean WebVTT. */
function toWebVtt(raw, codec = '') {
  const text = stripBomAndNormalize(raw);
  const c = String(codec || '').toLowerCase();
  if (/^\s*WEBVTT\b/.test(text) || c === 'vtt' || c === 'webvtt') {
    const cleaned = text.trimStart();
    return cleaned.startsWith('WEBVTT') ? cleaned + '\n' : `WEBVTT\n\n${cleaned}\n`;
  }
  if (c === 'ass' || c === 'ssa' || /\[Events\]/i.test(text)) {
    return assToVtt(text);
  }
  return srtToVtt(text);
}

// ── Track discovery from Plex metadata ───────────────────────────────────────

function extractTracks(metadata) {
  const part = metadata?.Media?.[0]?.Part?.[0];
  const streams = Array.isArray(part?.Stream) ? part.Stream : [];
  const tracks = [];

  for (const s of streams) {
    if (Number(s.streamType) !== 3 || s.id == null) continue;
    const codec = String(s.codec || '').toLowerCase();
    const isText = TEXT_CODECS.has(codec);
    const isImage = IMAGE_CODECS.has(codec);
    const key = typeof s.key === 'string' && /^\/library\/streams\/\d+/.test(s.key) ? s.key : null;
    const supported = isText && (!!key || Number.isInteger(s.index));

    const language = s.language || s.languageTag || 'Unknown';
    const languageCode = String(s.languageCode || s.languageTag || '').toLowerCase() || null;
    const forced = !!s.forced;
    const sdh = !!(s.hearingImpaired || /\bsdh\b/i.test(s.displayTitle || s.title || ''));
    const label = s.extendedDisplayTitle || s.displayTitle || [
      language,
      s.title && s.title !== language ? s.title : null,
      forced ? 'Forced' : null,
      sdh ? 'SDH' : null,
      codec ? codec.toUpperCase() : null,
    ].filter(Boolean).join(' · ');

    tracks.push({
      id: String(s.id),
      index: Number.isInteger(s.index) ? s.index : null,
      key,
      label,
      language,
      languageCode,
      codec: codec || 'unknown',
      forced,
      sdh,
      isDefault: !!s.default,
      supported,
      reason: supported ? null : (isImage ? 'image' : 'unsupported'),
    });
  }

  // Supported text tracks first, keeping Plex's track ordering within each group
  tracks.sort((a, b) => Number(b.supported) - Number(a.supported));
  return {
    partKey: typeof part?.key === 'string' && /^\/library\/parts\//.test(part.key) ? part.key : null,
    tracks,
  };
}

async function getItemInfo(ratingKey, { fresh = false } = {}) {
  ratingKey = String(ratingKey);
  const hit = !fresh && metaCache.get(ratingKey);
  if (hit && Date.now() - hit.at < META_TTL_MS) return hit;
  const metadata = await plex.getMovieDetails(ratingKey);
  const extracted = extractTracks(metadata);
  const entry = { at: Date.now(), ...extracted };
  if (metaCache.size > 200) metaCache.clear();
  metaCache.set(ratingKey, entry);
  return entry;
}

/** Public list of subtitle tracks for a movie/episode (never leaks Plex internal stream keys). */
function formatPublicTracks(tracks, urlBase) {
  return tracks.map(t => ({
    id: t.id,
    label: t.label,
    language: t.language,
    languageCode: t.languageCode,
    codec: t.codec,
    forced: t.forced,
    sdh: t.sdh,
    default: t.isDefault,
    supported: t.supported,
    reason: t.reason,
    url: t.supported ? `${urlBase}/${encodeURIComponent(t.id)}.vtt` : null,
  }));
}

async function listTracks(ratingKey, urlBase, opts) {
  const { tracks } = await getItemInfo(ratingKey, opts);
  return formatPublicTracks(tracks, urlBase);
}

// ── Plex On-Demand Subtitle Search & Download (OpenSubtitles) ────────────────

function pruneSearchCache() {
  const now = Date.now();
  for (const [k, v] of searchCache) {
    if (now - v.at > SEARCH_TTL_MS) searchCache.delete(k);
  }
  while (searchCache.size > MAX_SEARCH_CACHE) {
    searchCache.delete(searchCache.keys().next().value);
  }
}

/** Parse Plex's GET /library/metadata/:ratingKey/subtitles response into clean candidate records. */
function parseSearchResults(ratingKey, data) {
  const raw = data?.MediaContainer?.Stream || [];
  const results = [];
  for (const s of raw) {
    if (!s || typeof s.key !== 'string' || !s.key.trim()) continue;
    const codec = String(s.codec || s.format || 'srt').toLowerCase();
    if (!TEXT_CODECS.has(codec)) continue;
    const id = crypto.randomBytes(8).toString('hex');
    const title = String(s.title || s.displayTitle || 'Subtitle').trim().slice(0, 120);
    const language = s.language || s.languageCode || '';
    const languageCode = String(s.languageCode || '').toLowerCase() || null;
    const score = Number.isFinite(Number(s.score)) ? Number(s.score) : 0;
    const rec = {
      at: Date.now(),
      ratingKey: String(ratingKey),
      key: s.key,
      codec,
      languageCode,
      title,
    };
    searchCache.set(id, rec);
    results.push({
      id,
      title,
      language,
      languageCode,
      codec,
      score,
      perfectMatch: !!s.perfectMatch || score >= 100,
      sdh: !!s.hearingImpaired,
      forced: !!s.forced,
      provider: s.providerTitle || 'Plex',
    });
  }
  pruneSearchCache();
  results.sort((a, b) => Number(b.perfectMatch) - Number(a.perfectMatch) || b.score - a.score);
  return results.slice(0, 20);
}

/** Ask Plex to search OpenSubtitles for on-demand subtitles for `ratingKey`. */
async function searchPlex(ratingKey, { language = 'en', hearingImpaired = 0, forced = 0, title = '' } = {}) {
  ratingKey = String(ratingKey);
  const lang = VALID_LANGS.has(String(language).toLowerCase()) ? String(language).toLowerCase() : 'en';
  const hi = [0, 1, 2, 3].includes(Number(hearingImpaired)) ? Number(hearingImpaired) : 0;
  const fo = [0, 1, 2, 3].includes(Number(forced)) ? Number(forced) : 0;
  const params = {
    'X-Plex-Token': PLEX_TOKEN(),
    language: lang,
    hearingImpaired: hi,
    forced: fo,
  };
  const cleanTitle = String(title || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 80);
  if (cleanTitle) params.title = cleanTitle;

  const { data } = await axios.get(`${PLEX_URL()}/library/metadata/${ratingKey}/subtitles`, {
    params,
    headers: { Accept: 'application/json' },
    timeout: 15_000,
  });
  return parseSearchResults(ratingKey, data);
}

/**
 * Trigger Plex to download a search candidate onto `ratingKey` and poll briefly until Plex
 * attaches the new subtitle stream to the item's metadata. Returns `{ tracks, track }`.
 */
async function downloadFromPlex(ratingKey, candidateId, urlBase) {
  ratingKey = String(ratingKey);
  pruneSearchCache();
  const cand = searchCache.get(String(candidateId || ''));
  if (!cand || cand.ratingKey !== ratingKey) {
    const e = new Error('That search result expired — please search again.');
    e.status = 404;
    throw e;
  }

  const before = await getItemInfo(ratingKey, { fresh: true });
  const beforeIds = new Set(before.tracks.map(t => t.id));

  await axios.put(`${PLEX_URL()}/library/metadata/${ratingKey}/subtitles`, null, {
    params: { 'X-Plex-Token': PLEX_TOKEN(), key: cand.key },
    headers: { Accept: 'application/json' },
    timeout: 15_000,
  });

  // Plex downloads asynchronously — poll metadata for up to ~12s until the new Stream appears
  let latest = before;
  let added = null;
  for (let attempt = 0; attempt < 16; attempt++) {
    await new Promise(r => setTimeout(r, 750));
    latest = await getItemInfo(ratingKey, { fresh: true });
    added = latest.tracks.find(t => !beforeIds.has(t.id) && t.supported);
    if (added) break;
  }

  const publicTracks = formatPublicTracks(latest.tracks, urlBase);
  const picked = added
    ? publicTracks.find(t => t.id === added.id)
    : publicTracks.find(t => t.supported && (!cand.languageCode || t.languageCode === cand.languageCode)) || null;
  return { tracks: publicTracks, track: picked, pending: !added };
}

function extractWithFfmpeg(partUrl, streamIndex) {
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

function putVttCache(cacheKey, vtt) {
  if (vttCache.has(cacheKey)) vttCache.delete(cacheKey);
  vttCache.set(cacheKey, { at: Date.now(), vtt });
  while (vttCache.size > MAX_VTT_CACHE) {
    vttCache.delete(vttCache.keys().next().value);
  }
}

/** Fetch, convert to WebVTT, and cache one subtitle track for `ratingKey`. Returns null if not found/unsupported. */
async function getVtt(ratingKey, streamId) {
  ratingKey = String(ratingKey);
  streamId = String(streamId);
  const cacheKey = `${ratingKey}:${streamId}`;

  const cached = vttCache.get(cacheKey);
  if (cached && Date.now() - cached.at < VTT_TTL_MS) return cached.vtt;

  if (pendingFetches.has(cacheKey)) return pendingFetches.get(cacheKey);

  const task = (async () => {
    const { partKey, tracks } = await getItemInfo(ratingKey);
    const track = tracks.find(t => t.id === streamId);
    if (!track || !track.supported) return null;

    // 1. Prefer Plex's stream endpoint (instant for external sidecars and Plex-extracted text subs)
    const streamPath = track.key || `/library/streams/${track.id}`;
    try {
      const res = await axios.get(`${PLEX_URL()}${streamPath}`, {
        params: { 'X-Plex-Token': PLEX_TOKEN() },
        responseType: 'text',
        transformResponse: [data => data],
        timeout: 15_000,
      });
      if (typeof res.data === 'string' && res.data.trim()) {
        const vtt = toWebVtt(res.data, track.codec);
        putVttCache(cacheKey, vtt);
        return vtt;
      }
    } catch (err) {
      if (!partKey || track.index == null) throw err;
    }

    // 2. Fallback for embedded container tracks Plex didn't expose via /library/streams/:id
    if (partKey && track.index != null) {
      const sep = partKey.includes('?') ? '&' : '?';
      const partUrl = `${PLEX_URL()}${partKey}${sep}X-Plex-Token=${encodeURIComponent(PLEX_TOKEN())}`;
      const vtt = await extractWithFfmpeg(partUrl, track.index);
      putVttCache(cacheKey, vtt);
      return vtt;
    }
    return null;
  })().finally(() => { pendingFetches.delete(cacheKey); });

  pendingFetches.set(cacheKey, task);
  return task;
}

module.exports = {
  TEXT_CODECS, IMAGE_CODECS, SEARCH_LANGUAGES,
  searchMode, allowedFor,
  srtToVtt, assToVtt, toWebVtt, extractTracks, parseSearchResults,
  listTracks, getVtt, searchPlex, downloadFromPlex,
};
