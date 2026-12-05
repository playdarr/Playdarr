'use strict';

/**
 * Server-side HLS relay for live TV.
 *
 * Instead of proxying Plex directly to clients (which causes session expiry
 * at ~4 min), the server fetches HLS segments from Plex continuously and
 * records them to disk as a per-room DVR (LiveDvr, capped at DVR_MAX_SEC).
 * Clients connect to /api/stream/live/:roomId/index.m3u8 and play from the DVR,
 * so the host can pause/rewind and every viewer shares one timeline.
 *
 * Benefits:
 *   • Plex sees constant active segment consumption → session never expires
 *   • Keepalive pings + segment fetching together prevent DVR subscription TTL
 *   • Client URL is stable across retuning (same /live/:roomId/index.m3u8)
 *   • Room is the only Plex client — no per-viewer session management
 */

const axios  = require('axios');
const crypto = require('crypto');
const fs     = require('fs');
const path   = require('path');
const { spawn } = require('child_process');
const { parseVideoArgs } = require('./ffmpeg-args');

const PLEX_BASE_URL = process.env.LIVETV_PLEX_HOST  || process.env.PLEX_URL   || '';
const PLEX_TOKEN    = process.env.LIVETV_PLEX_TOKEN || process.env.PLEX_TOKEN || '';
const CLIENT_ID     = process.env.PLEX_CLIENT_ID    || 'playdarr-app';

const POLL_MS      = 2000;   // variant playlist poll interval
const KEEPALIVE_MS = 3000;   // DVR subscription keepalive interval (~2.6s in native Plex)
const SEG_TIMEOUT  = 15000;  // max ms to wait for a segment download
const READY_SEGS   = 3;      // segments needed before relay is considered ready
const MAX_PENDING  = 10;     // segments a warming relay holds before it is promoted
const DVR_MAX_SEC  = 3600;   // DVR window kept per room (1 hour)
// Resolved to a full path: res.sendFile refuses a drive-less "\data\…" on Windows (local dev without DATA_PATH),
// which made every segment fail and the player wait forever at "Starting playback…"
const DVR_ROOT     = path.resolve(process.env.DATA_PATH || '/data', 'dvr');
const DVR_EPOCH_MS = Date.UTC(2020, 0, 1); // synthetic PROGRAM-DATE-TIME origin; clients derive DVR time from it
// Split view (several channels tiled into one picture)
const SPLIT_MAX       = 4;          // channels one composite can hold
const SPLIT_W         = 1920, SPLIT_H = 1080;
const SPLIT_BANDWIDTH = 8000000;    // advertised in the master playlist (hls.js only needs *a* number)
const AUDIO_DEAD_SEC  = 8;          // an audio track this far behind the video no longer holds playback back
const STALL_THRESH        = 2;       // consecutive poll errors before triggering onStall (fallback)
const PROACTIVE_RETUNE_MS = 200_000; // 3:20 — proactive retune before 4-min DVR session expiry

// ── DVR store ──────────────────────────────────────────────
// One per room; outlives individual Plex sessions (retunes append with a
// discontinuity). A channel change creates a fresh one.
//
// Split view (several channels in one room) records a *composite*: one video stream with every channel
// tiled into the picture (entries / `s<N>.ts`, no audio) plus one audio-only stream per channel
// (`audio[i]` / `a<i>_<N>.ts`). Then index.m3u8 is a master playlist offering each channel's audio as an
// alternate rendition, so each viewer picks which one they hear while everyone shares one video timeline.
class LiveDvr {
  constructor(roomId, { audioTracks = 0, trackNames = [] } = {}) {
    this.roomId  = roomId;
    this.audio   = Array.from({ length: audioTracks }, (_, i) => ({
      name: trackNames[i] || `Channel ${i + 1}`, entries: [], nextIdx: 0, total: 0, cc: 0,
    }));
    // Unique dir: a channel change builds the new DVR while the old one is still being served.
    this.dir     = path.join(DVR_ROOT, `${roomId}-${crypto.randomBytes(4).toString('hex')}`);
    fs.mkdirSync(this.dir, { recursive: true });
    this.entries = [];       // { idx, file, dur, start, disc, cc }
    this.nextIdx = 0;
    this.total   = 0;        // seconds recorded since DVR start (absolute DVR time)
    this.cc      = 0;        // running discontinuity counter
    this.lastArrivalMs = 0;  // when the newest segment was fetched from Plex
  }

  append(buf, dur, disc, arrivedAt) {
    const idx  = this.nextIdx++;
    const file = `s${idx}.ts`;
    fs.writeFileSync(path.join(this.dir, file), buf);
    this._record(idx, file, dur, disc, arrivedAt);
  }

  /** Record a segment file that an encoder already wrote into this DVR's directory as `s<idx>.ts`. */
  adopt(file, dur, disc) {
    const idx = parseInt(file.slice(1), 10);
    if (!/^s\d+\.ts$/.test(file) || !Number.isFinite(idx)) return;
    this.nextIdx = idx + 1;
    this._record(idx, file, dur, disc, Date.now());
  }

  /**
   * Split view: record a segment the composite encoder wrote, at the DVR time it reported.
   * track 'v' = the tiled video (`s<N>.ts`), a number = that channel's audio (`a<track>_<N>.ts`).
   * A track's first segment from a new ffmpeg run (gen changed) is marked as a discontinuity.
   */
  adoptAt(track, file, start, dur, gen) {
    if (track === 'v') {
      const idx = parseInt(file.slice(1), 10);
      if (!/^s\d+\.ts$/.test(file) || !Number.isFinite(idx)) return;
      const disc = this.entries.length > 0 && this._videoGen !== gen;
      this._videoGen = gen;
      this.nextIdx = idx + 1;
      this._record(idx, file, dur, disc, Date.now(), start);
      return;
    }
    const t = this.audio[track];
    const m = /^a(\d)_(\d+)\.ts$/.exec(file);
    if (!t || !m || Number(m[1]) !== track) return;
    const disc = t.entries.length > 0 && t.gen !== gen;
    t.gen = gen;
    if (disc) t.cc++;
    const idx = Number(m[2]);
    t.nextIdx = idx + 1;
    t.entries.push({ idx, file, dur, start, disc, cc: t.cc });
    t.total = Math.max(t.total, start + dur);
    this._trimAudio();
  }

  _trimAudio() {
    // Keep audio covering the oldest video segment (plus a little), nothing older.
    const from = this.entries.length ? this.entries[0].start - 4 : -Infinity;
    for (const t of this.audio) {
      while (t.entries.length > 1 && t.entries[0].start + t.entries[0].dur < from) {
        const old = t.entries.shift();
        fs.unlink(path.join(this.dir, old.file), () => {});
      }
    }
  }

  _record(idx, file, dur, disc, arrivedAt, start = this.total) {
    if (disc) this.cc++;
    this.entries.push({ idx, file, dur, start, disc: !!disc, cc: this.cc });
    this.total = Math.max(this.total, start + dur);
    this.lastArrivalMs = arrivedAt || Date.now();
    if (idx < 3 || idx % 5 === 0) {
      let size = '?';
      try { size = fs.statSync(path.join(this.dir, file)).size; } catch { /* trimmed already */ }
      console.log(`[DVR] ${this.roomId}: +${file} ${dur.toFixed(2)}s (${size} B) total=${this.total.toFixed(1)}s cc=${this.cc}${disc ? ' DISC' : ''}`);
    }
    while (this.entries.length > 1 && this.total - this.entries[0].start > DVR_MAX_SEC) {
      const old = this.entries.shift();
      fs.unlink(path.join(this.dir, old.file), () => {});
    }
    if (this.audio.length) this._trimAudio();
  }

  /**
   * How far the DVR can be played. Split view: only as far as the video *and* every channel's audio have
   * been recorded, or hls.js stalls waiting for audio. An audio track lagging the video by more than
   * AUDIO_DEAD_SEC (a channel with no sound) stops holding the others back.
   */
  edge() {
    let edge = this.total;
    for (const t of this.audio) {
      if (this.total - t.total > AUDIO_DEAD_SEC) continue;
      edge = Math.min(edge, t.total);
    }
    return edge;
  }

  /** { start, edge } in absolute DVR seconds. */
  info() {
    return { start: this.entries.length ? this.entries[0].start : 0, edge: this.edge() };
  }

  /** index.m3u8: the media playlist, or for split view a master playlist naming the video and each audio. */
  getPlaylist() {
    if (!this.entries.length) return null;
    if (!this.audio.length) return this._mediaPlaylist(this.entries);
    const base = `/api/stream/live/${this.roomId}`;
    const quoted = s => String(s).replace(/["\r\n]/g, '').slice(0, 60);
    const lines = ['#EXTM3U', '#EXT-X-VERSION:3'];
    this.audio.forEach((t, i) => {
      lines.push(`#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="${quoted(t.name)}",DEFAULT=${i ? 'NO' : 'YES'},AUTOSELECT=${i ? 'NO' : 'YES'},URI="${base}/a${i}.m3u8"`);
    });
    lines.push(`#EXT-X-STREAM-INF:BANDWIDTH=${SPLIT_BANDWIDTH},RESOLUTION=${SPLIT_W}x${SPLIT_H},AUDIO="aud"`);
    lines.push(`${base}/v.m3u8`);
    return lines.join('\n') + '\n';
  }

  /** Split view: 'v' (the tiled video) or 'a<i>' (one channel's audio). Null if unknown or not recorded yet. */
  getTrackPlaylist(name) {
    if (!this.audio.length) return null;
    if (name === 'v') {
      // Only list video the audio has caught up with (half a second of slack: the cuts don't line up exactly).
      const edge = this.edge() + 0.5;
      return this._mediaPlaylist(this.entries.filter(e => e.start + e.dur <= edge));
    }
    const m = /^a(\d)$/.exec(name);
    const t = m && this.audio[Number(m[1])];
    return t ? this._mediaPlaylist(t.entries) : null;
  }

  _mediaPlaylist(entries) {
    if (!entries.length) return null;
    const first = entries[0];
    const lines = [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      `#EXT-X-TARGETDURATION:${Math.ceil(Math.max(...entries.map(e => e.dur)))}`,
      `#EXT-X-MEDIA-SEQUENCE:${first.idx}`,
      `#EXT-X-DISCONTINUITY-SEQUENCE:${first.cc - (first.disc ? 1 : 0)}`,
    ];
    for (const e of entries) {
      if (e.disc) lines.push('#EXT-X-DISCONTINUITY');
      lines.push(`#EXT-X-PROGRAM-DATE-TIME:${new Date(DVR_EPOCH_MS + e.start * 1000).toISOString()}`);
      lines.push(`#EXTINF:${e.dur.toFixed(3)},`);
      lines.push(`/api/stream/live/${this.roomId}/${e.file}`);
    }
    return lines.join('\n') + '\n';
  }

  /** Absolute path of a recorded segment, or null if trimmed / unknown. */
  segmentPath(name) {
    let list, idx;
    if (/^s\d+\.ts$/.test(name)) { list = this.entries; idx = parseInt(name.slice(1), 10); }
    else {
      const m = /^a(\d)_(\d+)\.ts$/.exec(name);
      if (!m || !this.audio[Number(m[1])]) return null;
      list = this.audio[Number(m[1])].entries; idx = Number(m[2]);
    }
    return list.some(e => e.idx === idx) ? path.join(this.dir, name) : null;
  }

  destroy() {
    this.entries = [];
    fs.rm(this.dir, { recursive: true, force: true }, () => {});
  }
}

class LiveRelay {
  constructor(roomId, { ratingKey, liveSessionKey, onStall, dvr, committing, readySegs }) {
    this.roomId       = roomId;
    this.dvr          = dvr;
    this.committing   = !!committing; // false while warming alongside the live relay
    this.readySegs    = readySegs || READY_SEGS;
    this.nextDisc     = false;        // flag the next recorded segment as a discontinuity
    this.pending      = [];           // { buf, dur, arrivedAt } held until promote()
    this.fetched      = 0;
    this.kaOk         = 0;
    this.kaFail       = 0;
    this.ratingKey    = String(ratingKey);
    this.liveSessionKey = liveSessionKey || null; // /livetv/sessions/{uuid}
    this.onStall      = onStall || null;          // called after STALL_THRESH consecutive errors

    // Unique IDs for this relay's Plex session.
    // sessionId must be unique per relay instance — reusing the same ID across a
    // warm-swap causes Plex to treat the new relay as a duplicate client and
    // kill the shared transcode session, breaking both old and new relays.
    this.sessionId  = `mn-relay-${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    this.playbackId = crypto.randomUUID();
    this.bgId       = crypto.randomUUID();

    this.variantUrl = null;
    this.seen       = new Set();   // all segment names ever fetched (dedup)
    this.targetDur  = 3;           // fallback segment duration (updated from playlist)
    this.running        = false;
    this.pollTimer      = null;
    this.kaTimer        = null;
    this.proactiveTimer = null;
    this.startMs        = Date.now();
    this.consecErrors   = 0;       // consecutive poll errors (reset on success)
  }

  // ── Start ──────────────────────────────────────────────────
  async start() {
    this.running = true;
    const masterUrl  = this._buildMasterUrl();
    const masterText = await this._fetchText(masterUrl);
    const baseDir    = `${PLEX_BASE_URL}/video/:/transcode/universal/`;
    this.variantUrl  = this._pickVariant(masterText, baseDir);
    console.log(`[Relay] ${this.roomId}: started (ratingKey=${this.ratingKey})`);
    this._poll();
    this._startKeepalive();
    // Proactively retune before the DVR session expires (~4 min TTL)
    if (this.onStall) {
      this.proactiveTimer = setTimeout(() => {
        if (this.running) {
          console.log(`[Relay] ${this.roomId}: proactive retune at ${Math.round((Date.now() - this.startMs) / 1000)}s`);
          this.onStall();
        }
      }, PROACTIVE_RETUNE_MS);
    }
  }

  // Build start.m3u8 URL with all required Plex params
  _buildMasterUrl() {
    const params = {
      'X-Plex-Token'              : PLEX_TOKEN,
      'X-Plex-Client-Identifier'  : CLIENT_ID,
      'X-Plex-Session-Identifier' : this.sessionId,
      'X-Plex-Product'            : 'Playdarr',
      'X-Plex-Platform'           : 'Chrome',
      'X-Plex-Platform-Version'   : '120.0',
      'X-Plex-Device'             : 'Windows',
      'X-Plex-Device-Name'        : 'Playdarr',
      'X-Plex-Playback-Session-Id': this.playbackId,
      'X-Plex-Session-Id'         : this.bgId,
      hasMDE                      : '1',
      path                        : `/library/metadata/${this.ratingKey}`,
      videoResolution             : '1920x1080',
      maxVideoBitrate             : '8000',
      videoCodec                  : 'h264',
      audioCodec                  : 'aac',
      protocol                    : 'hls',
      copyts                      : '1',
      mediaIndex                  : '0',
      partIndex                   : '0',
      fastSeek                    : '1',
    };
    // Build query string manually — axios encodes '/' as '%2F' in query params,
    // but Plex requires literal slashes in the 'path' parameter.
    const qs = Object.entries(params)
      .map(([k, v]) => `${encodeURIComponent(k)}=${k === 'path' ? v : encodeURIComponent(v)}`)
      .join('&');
    return `${PLEX_BASE_URL}/video/:/transcode/universal/start.m3u8?${qs}`;
  }

  // ── Segment polling loop ───────────────────────────────────
  _poll() {
    if (!this.running) return;
    this._doOnePoll()
      .then(() => { this.consecErrors = 0; })
      .catch(err => {
        this.consecErrors++;
        console.warn(`[Relay] ${this.roomId}: poll error (${this.consecErrors}/${STALL_THRESH}) — ${err.message}`);
        if (err.response?.status === 404 && !this.diagLogged) { this.diagLogged = true; this._logPlexState(err); }
        if (this.consecErrors === STALL_THRESH && this.onStall) {
          console.warn(`[Relay] ${this.roomId}: stall threshold reached — triggering retune`);
          this.onStall();
        }
      })
      .finally(() => {
        if (this.running) this.pollTimer = setTimeout(() => this._poll(), POLL_MS);
      });
  }

  async _doOnePoll() {
    const text = await this._fetchText(this.variantUrl);
    const segs = this._parseSegs(text, this.variantUrl);

    for (const { name, url, dur } of segs) {
      if (this.seen.has(name)) continue;
      this.seen.add(name);
      try {
        const buf = await this._fetchBin(url);
        if (!this.running) return; // stopped (swapped out) while downloading
        const seg = { buf, dur: dur || this.targetDur, arrivedAt: Date.now() };
        this.fetched++;
        if (this.fetched <= 3) console.log(`[Relay] ${this.roomId}: fetched ${name} (${buf.length} B, ${seg.dur}s) committing=${this.committing}`);
        if (this.committing) {
          this.dvr.append(seg.buf, seg.dur, this.nextDisc, seg.arrivedAt);
          this.nextDisc = false;
        } else {
          this.pending.push(seg);
          if (this.pending.length > MAX_PENDING) this.pending.shift();
        }
      } catch (e) {
        console.warn(`[Relay] ${this.roomId}: segment ${name} failed — ${e.message}`);
      }
    }
  }

  // One-off diagnostics when Plex stops serving this relay's session: what Plex says about it,
  // how long it lived, and which transcode / live sessions Plex still has. Read-only.
  async _logPlexState(err) {
    const age = Math.round((Date.now() - this.startMs) / 1000);
    console.warn(`[Relay] ${this.roomId}: session ${this.sessionId} (ratingKey ${this.ratingKey}) died after ${age}s; ` +
      `segments fetched=${this.fetched}, keepalive ok/fail=${this.kaOk}/${this.kaFail}, 404 body=${JSON.stringify(String(err.response?.data || '')).slice(0, 160)}`);
    const get = async (p) => {
      try {
        const r = await axios.get(`${PLEX_BASE_URL}${p}`, { headers: { 'X-Plex-Token': PLEX_TOKEN, Accept: 'application/json' }, timeout: 5000 });
        return r.data?.MediaContainer || {};
      } catch (e) { return { error: e.response?.status || e.message }; }
    };
    const t = await get('/transcode/sessions');
    const tl = (t.TranscodeSession || []).map(x => `${String(x.key).slice(0, 12)}:${x.progress != null ? Math.round(x.progress) + '%' : '?'}:${x.speed ?? '?'}x`);
    const l = await get('/livetv/sessions');
    const ll = (l.Metadata || []).map(x => `${x.ratingKey}:${x.title || ''}`.slice(0, 40));
    console.warn(`[Relay] ${this.roomId}: plex transcode sessions=${t.error ? 'ERR ' + t.error : JSON.stringify(tl)} livetv sessions=${l.error ? 'ERR ' + l.error : JSON.stringify(ll)}`);
  }

  // ── DVR subscription keepalive ─────────────────────────────
  // Mirrors what the native Plex web client sends to prevent the ~4 min
  // DVR subscription TTL from expiring.
  _startKeepalive() {
    this.kaOk = 0; this.kaFail = 0;
    this.kaTimer = setInterval(() => {
      const elapsed = Date.now() - this.startMs;
      const key = this.liveSessionKey || `/library/metadata/${this.ratingKey}`;

      axios.get(`${PLEX_BASE_URL}/:/timeline`, {
        params: {
          'X-Plex-Token'              : PLEX_TOKEN,
          'X-Plex-Client-Identifier'  : CLIENT_ID,
          'X-Plex-Session-Identifier' : this.sessionId,
          'X-Plex-Session-Id'         : this.bgId,
          'X-Plex-Playback-Session-Id': this.playbackId,
          ratingKey: this.ratingKey,
          key,
          state   : 'playing',
          time    : elapsed,
          hasMDE  : 1,
        }
      }).then(() => { this.kaOk++; }).catch(e => {
        this.kaFail++;
        if (this.kaFail <= 3) console.warn(`[Relay] ${this.roomId}: timeline keepalive failed — ${e.response?.status || e.message}`);
      });

      axios.get(`${PLEX_BASE_URL}/status/sessions/background`, {
        params: {
          'X-Plex-Token'              : PLEX_TOKEN,
          'X-Plex-Client-Identifier'  : CLIENT_ID,
          'X-Plex-Session-Id'         : this.bgId,
          'X-Plex-Playback-Session-Id': this.playbackId,
        }
      }).catch(() => {});
    }, KEEPALIVE_MS);
  }

  // ── Public accessors ───────────────────────────────────────
  /** True once enough segments are fetched to start playback without gaps. */
  isReady() {
    return this.fetched >= this.readySegs;
  }

  /**
   * Take over recording into the DVR from a relay that is being replaced.
   * Segments this relay fetched before `cutoffMs` cover content the old relay
   * already recorded, so they are dropped; the rest follow a discontinuity.
   */
  promote(cutoffMs) {
    const keep = this.pending.filter(sg => sg.arrivedAt > cutoffMs);
    this.pending = [];
    this.committing = true;
    keep.forEach((sg, i) => this.dvr.append(sg.buf, sg.dur, i === 0, sg.arrivedAt));
    // Nothing newer than the cutoff yet: flag the next segment instead.
    if (!keep.length) this.nextDisc = true;
  }

  // ── Stop ───────────────────────────────────────────────────
  stop() {
    this.running = false;
    if (this.pollTimer)      { clearTimeout(this.pollTimer);       this.pollTimer      = null; }
    if (this.kaTimer)        { clearInterval(this.kaTimer);        this.kaTimer        = null; }
    if (this.proactiveTimer) { clearTimeout(this.proactiveTimer);  this.proactiveTimer = null; }
    this.pending = [];
    this.seen.clear();
    // Best-effort stop of the Plex transcode session so it doesn't idle on the server
    axios.get(`${PLEX_BASE_URL}/video/:/transcode/universal/stop`, {
      params: { 'X-Plex-Token': PLEX_TOKEN, session: this.sessionId }
    }).catch(() => {});
    console.log(`[Relay] ${this.roomId}: stopped`);
  }

  // ── HTTP helpers ───────────────────────────────────────────
  async _fetchText(url) {
    const r = await axios.get(url, {
      headers: { 'X-Plex-Token': PLEX_TOKEN },
      timeout: 10000,
    });
    return typeof r.data === 'string' ? r.data : String(r.data);
  }

  async _fetchBin(url) {
    const r = await axios.get(url, {
      headers: { 'X-Plex-Token': PLEX_TOKEN },
      responseType: 'arraybuffer',
      timeout: SEG_TIMEOUT,
    });
    return Buffer.from(r.data);
  }

  // ── Manifest parsing ───────────────────────────────────────
  /** Choose highest-bandwidth variant from the master playlist. */
  _pickVariant(masterText, baseDir) {
    const lines = masterText.split('\n');
    let best = { bw: -1, uri: null }, pendingBw = 0;
    for (const line of lines) {
      const t = line.trim();
      if (t.startsWith('#EXT-X-STREAM-INF:')) {
        const m = t.match(/BANDWIDTH=(\d+)/i);
        pendingBw = m ? +m[1] : 0;
      } else if (t && !t.startsWith('#')) {
        if (pendingBw >= best.bw) best = { bw: pendingBw, uri: t };
        pendingBw = 0;
      }
    }
    if (!best.uri) throw new Error('No variant stream in master playlist');
    return this._resolve(best.uri, baseDir);
  }

  /** Parse segment entries from a variant playlist. */
  _parseSegs(text, fromUrl) {
    const dirUrl = fromUrl.substring(0, fromUrl.lastIndexOf('/') + 1);
    const lines  = text.split('\n');
    const out    = [];
    let extinf   = false;
    let curDur   = 0;
    for (const line of lines) {
      const t = line.trim();
      if (t.startsWith('#EXT-X-TARGETDURATION:')) {
        const d = parseFloat(t.split(':')[1]);
        if (!isNaN(d)) this.targetDur = d;
      } else if (t.startsWith('#EXTINF:')) {
        extinf = true;
        const d = parseFloat(t.slice(8));
        curDur = isNaN(d) ? 0 : d;
      } else if (extinf && t && !t.startsWith('#')) {
        extinf = false;
        // Strip query string for dedup key (tokens may vary); use path only
        const stripped = t.split('?')[0];
        const name     = stripped.split('/').pop();
        const url      = this._resolve(stripped, dirUrl);
        out.push({ name, url, dur: curDur });
      } else if (t && !t.startsWith('#')) {
        extinf = false;
      }
    }
    return out;
  }

  _resolve(uri, baseDir) {
    if (uri.startsWith('http')) return uri;
    if (uri.startsWith('/'))    return PLEX_BASE_URL + uri;
    return baseDir + uri;
  }
}

// ── HDHomeRun source ───────────────────────────────────────
// Pulls the channel straight from the tuner box and has ffmpeg turn it into H.264/AAC
// segments written directly into the room's DVR directory. No Plex session involved, so
// nothing expires: if ffmpeg dies or the feed stalls it is simply restarted, and the
// restart is recorded as a discontinuity.
// Read on use (not at load) so the admin Settings page can change the tuner without a restart
const hdhrIp   = () => process.env.HDHR_IP || '';
const hdhrPort = () => process.env.HDHR_PORT || '5004';
const SEG_SECS  = 2;

/** True when an HDHomeRun is configured and the source hasn't been forced back to Plex. */
function hdhrEnabled() {
  return !!hdhrIp() && (process.env.LIVETV_SOURCE || 'hdhr').toLowerCase() !== 'plex';
}

// Intel / AMD iGPU (VAAPI) encode. Opt-in with LIVETV_HWACCEL=vaapi (aliases: intel, amd — VAAPI is
// vendor-neutral, libva picks the right driver); needs /dev/dri passed into the container (Linux
// hosts — see docker-compose.vaapi.yml). Deinterlacing stays on the CPU (cheap); the expensive
// part, the H.264 encode, moves to the GPU. If no render device is found, or ffmpeg keeps failing
// with it, we fall back to software x264.
const GPU_VENDORS = { '0x8086': 'Intel', '0x1002': 'AMD' };
let vaapiChoice;
// The render device is looked up once and cached; forget it when the admin changes the GPU settings
require('./settings').onChange(['hwaccel', 'vaapiDevice'], () => { vaapiChoice = undefined; });   // undefined = not looked up yet; null = none; else { device, vendor }

/** The render node to encode on: LIVETV_VAAPI_DEVICE if set, else the first Intel/AMD node in /dev/dri. */
function vaapiDevice() {
  if (vaapiChoice !== undefined) return vaapiChoice;
  vaapiChoice = null;
  const vendorOf = node => {
    try { return fs.readFileSync(`/sys/class/drm/${node}/device/vendor`, 'utf8').trim(); } catch { return ''; }
  };
  if (process.env.LIVETV_VAAPI_DEVICE) {
    const device = process.env.LIVETV_VAAPI_DEVICE;
    if (fs.existsSync(device)) vaapiChoice = { device, vendor: GPU_VENDORS[vendorOf(path.basename(device))] || 'GPU' };
  } else {
    let nodes = [];
    try { nodes = fs.readdirSync('/dev/dri').filter(n => /^renderD\d+$/.test(n)).sort(); } catch { /* no /dev/dri */ }
    // Prefer a node we know is Intel/AMD (skips e.g. an NVIDIA card that VAAPI can't use); if sysfs
    // isn't readable, take the first node and let ffmpeg find out.
    const known = nodes.find(n => GPU_VENDORS[vendorOf(n)]);
    const node = known || (nodes.length && !nodes.some(n => vendorOf(n)) ? nodes[0] : null);
    if (node) vaapiChoice = { device: `/dev/dri/${node}`, vendor: GPU_VENDORS[vendorOf(node)] || 'GPU' };
  }
  if (vaapiChoice) console.log(`[HDHR] VAAPI encode device ${vaapiChoice.device} (${vaapiChoice.vendor})`);
  return vaapiChoice;
}
function vaapiRequested() { return ['vaapi', 'intel', 'amd'].includes((process.env.LIVETV_HWACCEL || '').toLowerCase()); }
function vaapiAvailable() { return vaapiRequested() && !!vaapiDevice(); }

// Video filter chain: deinterlace, then (optionally) upscale low-resolution channels, then (for VAAPI) upload.
// LIVETV_UPSCALE=720|1080 raises any source shorter than that to that height (HD channels are left alone)
// with Lanczos scaling, followed by a light sharpen (LIVETV_SHARPEN, default 0.5, 0 = off).
// It can't add real detail, but it looks cleaner than the browser stretching a 480-line picture.
function videoFilter(hw) {
  const chain = ['yadif=mode=0:parity=-1:deint=1'];
  const target = parseInt(process.env.LIVETV_UPSCALE, 10);
  if (target >= 480 && target <= 2160) {
    chain.push(`scale=-2:'max(ih,${target})':flags=lanczos`);
    const sharpen = process.env.LIVETV_SHARPEN === undefined ? 0.5 : parseFloat(process.env.LIVETV_SHARPEN);
    if (sharpen > 0) chain.push(`unsharp=5:5:${Math.min(sharpen, 2).toFixed(2)}:5:5:0`);
  }
  if (hw) chain.push('format=nv12', 'hwupload');
  return chain.join(',');
}

/**
 * Where each channel sits in a split-view picture, in pixels of the SPLIT_W×SPLIT_H frame.
 * 2 = side by side (letterboxed), 3 = two on top and one centred below, 4 = 2×2.
 * Exported so the room can tell browsers where the tiles are (labels, which audio is on).
 */
// Layouts a split-view room can use. In every one but 'grid', tile 0 is the main (large) channel.
//   grid  — equal tiles (2 side by side, 3 = two over one, 4 = 2×2)
//   main  — one large tile (80% of the width) with the others in a column to its right
//   pip   — the main channel fills the picture, the others are small windows along the bottom right
//   stack — two equal tiles, one above the other (2 channels only)
const SPLIT_LAYOUTS = ['grid', 'main', 'pip', 'stack'];
/** Layout ids that work for `n` channels. */
function splitLayouts(n) {
  if (n < 2) return [];
  return SPLIT_LAYOUTS.filter(id => id !== 'stack' || n === 2);
}
/** `layout` if it works for `n` channels, else 'grid'. */
const splitLayoutFor = (n, layout) => (splitLayouts(n).includes(layout) ? layout : 'grid');

/**
 * Where each channel sits in a split-view picture, in pixels of the SPLIT_W×SPLIT_H frame (all even numbers,
 * as the encoder needs). Exported so the room can tell browsers where the tiles are (labels, which audio is on).
 */
function splitLayout(n, layout = 'grid') {
  if (n < 2) return [{ x: 0, y: 0, w: SPLIT_W, h: SPLIT_H }];
  const w = SPLIT_W / 2, h = SPLIT_H / 2;
  switch (splitLayoutFor(n, layout)) {
    case 'main': {
      // 1536×864 main with 384×216 tiles in a column beside it, from the main tile's top edge (3 fit)
      const mw = SPLIT_W * 0.8, mh = SPLIT_H * 0.8, sw = SPLIT_W - mw, sh = sw * 9 / 16, top = (SPLIT_H - mh) / 2;
      return [{ x: 0, y: top, w: mw, h: mh }, ...Array.from({ length: n - 1 }, (_, i) => ({ x: mw, y: top + i * sh, w: sw, h: sh }))];
    }
    case 'pip': {
      // Small windows are a quarter of the width, in a row from the bottom-right corner
      const sw = SPLIT_W / 4, sh = SPLIT_H / 4, edge = 48, gap = 16;
      return [{ x: 0, y: 0, w: SPLIT_W, h: SPLIT_H }, ...Array.from({ length: n - 1 }, (_, i) =>
        ({ x: SPLIT_W - edge - sw - (n - 2 - i) * (sw + gap), y: SPLIT_H - edge - sh, w: sw, h: sh }))];
    }
    case 'stack':
      return [{ x: w / 2, y: 0, w, h }, { x: w / 2, y: h, w, h }];
    default:
      if (n === 2) return [{ x: 0, y: h / 2, w, h }, { x: w, y: h / 2, w, h }];
      if (n === 3) return [{ x: 0, y: 0, w, h }, { x: w, y: 0, w, h }, { x: w / 2, y: h, w, h }];
      return [{ x: 0, y: 0, w, h }, { x: w, y: 0, w, h }, { x: 0, y: h, w, h }, { x: w, y: h, w, h }];
  }
}

// Split view filter graph: every input is deinterlaced, put on a common frame rate (xstack needs it)
// and fitted into its tile, then the tiles are put onto one SPLIT_W×SPLIT_H frame. Upscaling is
// skipped — the tiles are no bigger than the sources.
function compositeFilter(n, hw, layout = 'grid') {
  const tiles = splitLayout(n, layout);
  const parts = tiles.map((t, i) =>
    `[${i}:v:0]yadif=mode=0:parity=-1:deint=1,fps=30000/1001,` +
    `scale=${t.w}:${t.h}:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=${t.w}:${t.h}:(ow-iw)/2:(oh-ih)/2,setsar=1[t${i}]`);
  const hwTail = hw ? ',format=nv12,hwupload' : '';
  if (splitLayoutFor(n, layout) === 'pip') {
    // Tiles overlap, which xstack can't do: lay each small window over the full-frame main picture in turn.
    const chain = tiles.slice(1).map((t, k) =>
      `[${k ? `o${k}` : 't0'}][t${k + 1}]overlay=x=${t.x}:y=${t.y}:eof_action=pass${k === n - 2 ? `${hwTail}[v]` : `[o${k + 1}]`}`);
    return `${parts.join(';')};${chain.join(';')}`;
  }
  // xstack's frame is the tiles' bounding box (2 side by side: 1920×540) — pad it out to the full frame.
  const x0 = Math.min(...tiles.map(t => t.x)), y0 = Math.min(...tiles.map(t => t.y));
  const pos = tiles.map(t => `${t.x - x0}_${t.y - y0}`).join('|');
  return `${parts.join(';')};${tiles.map((_, i) => `[t${i}]`).join('')}xstack=inputs=${n}:layout=${pos}:fill=black,pad=${SPLIT_W}:${SPLIT_H}:${x0}:${y0}${hwTail}[v]`;
}

// Overridable for other hardware encoders, e.g. LIVETV_VIDEO_ARGS="-c:v h264_nvenc -preset p4 -b:v 6M".
// Only allow-listed encoder options get through (ffmpeg-args.js); anything else falls back to the default encoder.
let warnedArgs = null;
function customVideoArgs() {
  const raw = process.env.LIVETV_VIDEO_ARGS;
  if (!raw || !raw.trim()) return null;
  try { return parseVideoArgs(raw); }
  catch (err) {
    if (warnedArgs !== raw) { warnedArgs = raw; console.warn(`[HDHR] Ignoring LIVETV_VIDEO_ARGS: ${err.message}`); }
    return null;
  }
}

function videoArgs(hw) {
  const custom = customVideoArgs();
  if (custom) return custom;
  if (hw) {
    return [
      '-c:v', 'h264_vaapi', '-profile:v', 'high', '-b:v', process.env.LIVETV_VAAPI_BITRATE || '6M',
      '-maxrate', process.env.LIVETV_MAX_BITRATE || '8M', '-bufsize', '16M',
    ];
  }
  return [
    '-c:v', 'libx264', '-preset', process.env.LIVETV_X264_PRESET || 'veryfast', '-profile:v', 'high',
    '-pix_fmt', 'yuv420p', '-crf', '23', '-maxrate', process.env.LIVETV_MAX_BITRATE || '8M', '-bufsize', '16M',
  ];
}

class HdhrSource {
  constructor(roomId, { channel, channels, dvr, layout }) {
    this.roomId  = roomId;
    this.layout  = layout || 'grid';   // split view only
    this.channels = (channels && channels.length ? channels : [channel]).map(String);
    this.channel = this.channels.join('+');   // for log lines
    this.dvr     = dvr;
    this.running = false;
    this.proc    = null;
    this.timer   = null;      // restart timer
    this.watchdog = null;
    this.failures = 0;        // consecutive runs that died without producing a segment
    this.spawnedAt = 0;
    this.lastSegAt = 0;
    this.nextDisc  = false;
    this.stderrLines = 0;
    this.useHw = vaapiAvailable();   // flips to false if the GPU path keeps failing
    this.encoder = this.useHw && !customVideoArgs() ? 'vaapi' : (customVideoArgs() ? 'custom' : 'x264');
    if (vaapiRequested() && !this.useHw) console.warn('[HDHR] LIVETV_HWACCEL is set but no Intel/AMD render device found in /dev/dri — using software x264');
  }

  start() {
    this.running = true;
    this._spawn();
    this.watchdog = setInterval(() => {
      // ffmpeg alive but no segment for a while → the feed hung; kill it and let the exit handler restart it
      const quietSince = Math.max(this.lastSegAt, this.spawnedAt);
      if (this.proc && Date.now() - quietSince > 15000) {
        console.warn(`[HDHR] ${this.roomId}: no segment for 15s — restarting ffmpeg`);
        this.proc.kill('SIGKILL');
      }
    }, 5000);
  }

  /** ffmpeg input options for one channel. */
  _inputArgs(channel) {
    return [
      '-fflags', '+genpts+discardcorrupt', '-analyzeduration', '2000000', '-probesize', '5000000',
      ...(this.channels.length > 1 ? ['-thread_queue_size', '1024'] : []),
      '-i', `http://${hdhrIp()}:${hdhrPort()}/auto/v${channel}`,
    ];
  }

  /** Segment-muxer output: segments named `<prefix><N>.ts`, finished ones listed as csv on `pipe:<fd>`. */
  _segmentOut(prefix, startNumber, fd) {
    return [
      '-f', 'segment', '-segment_time', String(SEG_SECS), '-segment_format', 'mpegts',
      '-segment_start_number', String(startNumber),
      '-segment_list', `pipe:${fd}`, '-segment_list_type', 'csv',
      path.join(this.dvr.dir, `${prefix}%d.ts`),
    ];
  }

  _args(hw) {
    const head = [
      '-hide_banner', '-loglevel', 'warning', '-nostdin',
      ...(hw ? ['-vaapi_device', vaapiDevice().device] : []),
    ];
    const keyframes = ['-force_key_frames', `expr:gte(t,n_forced*${SEG_SECS})`, '-sc_threshold', '0'];
    if (this.channels.length === 1) {
      return [
        ...head,
        ...this._inputArgs(this.channels[0]),
        '-map', '0:v:0', '-map', '0:a:0?',
        '-vf', videoFilter(hw),
        ...videoArgs(hw),
        ...keyframes,
        '-c:a', 'aac', '-b:a', '160k', '-ac', '2', '-ar', '48000',
        ...this._segmentOut('s', this.dvr.nextIdx, 1),
      ];
    }
    // Split view: one tiled video output (csv on stdout), then one audio-only output per channel (csv on fd 3+i).
    const n = this.channels.length;
    return [
      ...head,
      ...this.channels.flatMap(ch => this._inputArgs(ch)),
      '-filter_complex', compositeFilter(n, hw, this.layout),
      '-map', '[v]', '-an',
      ...videoArgs(hw),
      ...keyframes,
      ...this._segmentOut('s', this.dvr.nextIdx, 1),
      ...this.channels.flatMap((_, i) => [
        // No '?': an output left with nothing mapped makes ffmpeg auto-pick *another channel's* audio.
        // A channel without audio fails the tune instead (reported as noAudio, see _spawn).
        '-map', `${i}:a:0`, '-vn',
        '-c:a', 'aac', '-b:a', '128k', '-ac', '2', '-ar', '48000',
        ...this._segmentOut(`a${i}_`, this.dvr.audio[i].nextIdx, 3 + i),
      ]),
    ];
  }

  _spawn() {
    if (!this.running) return;
    // A restart after earlier segments marks a discontinuity (timestamps start over).
    this.nextDisc = this.dvr.entries.length > 0;
    const split = this.channels.length > 1;
    // Run counter on the DVR, not the source: a tile swap records a new source into the same DVR, and each
    // track's first segment from a new run is a discontinuity.
    const gen = this.dvr.runs = (this.dvr.runs || 0) + 1;
    // Split view places segments by the times ffmpeg reports, counted from where the recording stood when
    // this run started, so the video and every audio track land on the same DVR timeline.
    // (from the furthest track, so a new run's audio can't overlap the last run's)
    const base = Math.max(this.dvr.total, ...this.dvr.audio.map(t => t.total));
    const hw = this.useHw && !customVideoArgs();
    this.encoder = hw ? 'vaapi' : (customVideoArgs() ? 'custom' : 'x264');
    const args = this._args(hw);
    console.log(`[HDHR] ${this.roomId}: ffmpeg start ch ${this.channel} enc=${this.encoder} (seg #${this.dvr.nextIdx}${this.nextDisc ? ', after restart' : ''})`);
    this.spawnedAt = Date.now();
    const extra = split ? this.channels.map(() => 'pipe') : [];
    this.proc = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe', ...extra] });
    let produced = 0;
    // Read a csv segment list ("file,start,end" per line) from one of ffmpeg's pipes
    const readList = (stream, onSegment) => {
      let buf = '';
      stream.on('data', chunk => {
        buf += chunk.toString();
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          const [file, start, end] = line.split(',');
          const s = parseFloat(start), dur = parseFloat(end) - s;
          if (!file || !(dur > 0.2)) continue;
          onSegment(file, s, dur);
        }
      });
    };
    readList(this.proc.stdout, (file, s, dur) => {
      if (split) this.dvr.adoptAt('v', file, base + s, dur, gen);
      else this.dvr.adopt(file, dur, this.nextDisc);
      this.nextDisc = false;
      this.lastSegAt = Date.now();
      produced++;
      this.failures = 0;
    });
    if (split) {
      this.channels.forEach((_, i) => readList(this.proc.stdio[3 + i], (file, s, dur) => this.dvr.adoptAt(i, file, base + s, dur, gen)));
    }
    this.proc.stderr.on('data', chunk => {
      const text = chunk.toString().trim().split('\n');
      for (const l of text) {
        // Audio-only mpegts outputs print this for every segment; it's harmless.
        if (!l.trim() || /frame size not set|^\[mpegts @ [\w]+\]\s*$/.test(l)) continue;
        // ffmpeg 5.x: "Stream map '1:a:0' matches no streams"; 7+: "Failed to set value '1:a:0' for option 'map'"
        const noAudio = /Stream map '(\d+):a:0' matches no streams|Failed to set value '(\d+):a:0' for option 'map'/.exec(l);
        if (noAudio) this.lastError = `Channel ${this.channels[Number(noAudio[1] ?? noAudio[2])]} has no audio, so it can't be shown in split view`;
        if (this.stderrLines++ < 12) console.warn(`[HDHR] ${this.roomId}: ffmpeg: ${l.slice(0, 200)}`);
      }
    });
    this.proc.on('error', err => console.error(`[HDHR] ${this.roomId}: could not run ffmpeg — ${err.message}`));
    this.proc.on('exit', (code, sig) => {
      this.proc = null;
      if (!this.running) return;
      if (!produced) this.failures++;
      if (this.useHw && this.failures >= 2) {
        console.warn(`[HDHR] ${this.roomId}: VAAPI encode failed ${this.failures}x with no output — falling back to software x264`);
        this.useHw = false;
      }
      const delay = Math.min(1000 * 2 ** Math.min(this.failures, 4), 15000);
      console.warn(`[HDHR] ${this.roomId}: ffmpeg exited (${sig || code}) after ${produced} segments — restarting in ${delay}ms`);
      this.timer = setTimeout(() => this._spawn(), delay);
    });
  }

  stop() {
    this.running = false;
    clearTimeout(this.timer);
    clearInterval(this.watchdog);
    if (this.proc) { this.proc.kill('SIGKILL'); this.proc = null; }
    console.log(`[HDHR] ${this.roomId}: stopped`);
  }
}

// ── Registry ───────────────────────────────────────────────
const relays = new Map(); // roomId → active LiveRelay
const dvrs   = new Map(); // roomId → LiveDvr

// Anything on disk from a previous run belongs to rooms that no longer exist.
try { fs.rmSync(DVR_ROOT, { recursive: true, force: true }); } catch { /* best effort */ }

/**
 * Start (or restart) the relay for a room.
 *
 * opts.fresh — true for a channel change: the old DVR is discarded and a new one
 * started. Otherwise (retune) the new relay warms up beside the live one, then
 * takes over recording into the same DVR with a discontinuity.
 */
async function startRelay(roomId, opts) {
  const { fresh, ...relayOpts } = opts;
  let existing = relays.get(roomId);
  let dvr = dvrs.get(roomId);

  // A channel change records into a brand-new DVR. The old relay keeps running until
  // the new one is connected — stopping it first makes Plex reject the new session.
  const replacing = fresh || !dvr;
  const oldDvr = dvr;
  const target = replacing ? new LiveDvr(roomId) : dvr;
  const readySegs = relayOpts.readySegs || READY_SEGS;
  delete relayOpts.readySegs;
  const relay = new LiveRelay(roomId, { ...relayOpts, dvr: target, committing: replacing || !existing, readySegs });
  try {
    await relay.start();
  } catch (err) {
    if (replacing) target.destroy();
    relay.stop();
    throw err;
  }

  // Wait until the new relay has enough segments to serve without gaps.
  const ready = await new Promise(resolve => {
    const t = setInterval(() => {
      if (relay.isReady()) { clearInterval(t); resolve(true); }
    }, 200);
    setTimeout(() => { clearInterval(t); resolve(false); }, 6000 + readySegs * 1500);
  });
  if (!ready) {
    // Never swap in a relay that isn't delivering — keep whatever was running.
    console.warn(`[Relay] ${roomId}: new relay not ready (${relay.fetched}/${readySegs} segments) — abandoning`);
    relay.stop();
    if (replacing) target.destroy();
    throw new Error('New relay did not start producing segments');
  }

  if (replacing) {
    dvrs.set(roomId, target);
    relays.set(roomId, relay);
    if (existing) existing.stop();
    if (oldDvr) oldDvr.destroy();
  } else if (existing) {
    relay.promote(target.lastArrivalMs);
    relays.set(roomId, relay);
    existing.stop();
  } else {
    relay.promote(0);
    relays.set(roomId, relay);
  }
  return relay;
}


/**
 * Start recording a channel straight from the HDHomeRun into a fresh DVR (replaces any
 * previous relay/DVR for the room; see keepDvr below). Resolves once `readySec` seconds are recorded.
 */
// A tune that is still waiting for its first seconds of video. Registered so that closing or resetting the
// room in that window (stopRelay) cancels it, instead of leaving ffmpeg holding a tuner for a room nobody is in.
const pendingTunes = new Map();   // roomId -> { src, dvr, cancelled }

// opts.channels (split view): 2–SPLIT_MAX channel numbers tiled into one picture, each with its own audio
// track named by opts.names[i]. Otherwise opts.channel, one channel as before.
// opts.keepDvr (split view, same number of tiles): record the new set into the room's existing DVR after a
// discontinuity, so the room can still rewind to before the change. The old source stops first (one writer per
// DVR, and its tuners are needed). Falls back to a fresh DVR when the old recording has a different shape.
// opts.layout (split view): one of splitLayouts(n); anything else is the grid.
async function startHdhr(roomId, { channel, channels, names, readySec, onProgress, keepDvr, layout }) {
  const list = (channels && channels.length ? channels : [channel]).map(String);
  if (list.length > SPLIT_MAX) throw new Error(`At most ${SPLIT_MAX} channels`);
  if (list.some(ch => !/^\d{1,3}(\.\d{1,3})?$/.test(ch))) throw new Error('Invalid channel number');
  const oldRelay = relays.get(roomId);
  const oldDvr   = dvrs.get(roomId);

  const split = list.length > 1;
  const keep = !!keepDvr && split && !!oldDvr && oldDvr.audio.length === list.length && oldRelay instanceof HdhrSource;
  if (keep) {
    oldRelay.stop();
    relays.delete(roomId);
    oldDvr.audio.forEach((t, i) => { t.name = (names && names[i]) || `Ch ${list[i]}`; });
  }
  const dvr = keep ? oldDvr : new LiveDvr(roomId, split ? { audioTracks: list.length, trackNames: names || list.map(ch => `Ch ${ch}`) } : {});
  const from = keep ? dvr.edge() : 0;   // readiness counts only what this run records
  const src = new HdhrSource(roomId, { channels: list, dvr, layout });
  const pending = { src, dvr, cancelled: false };
  pendingTunes.set(roomId, pending);
  src.start();

  let lastTick = -1;
  const ready = await new Promise(resolve => {
    const t = setInterval(() => {
      // lastError = a problem retrying won't fix (e.g. a channel with no audio) — give up now
      if (pending.cancelled || src.lastError) { clearInterval(t); resolve(false); return; }
      const recorded = Math.max(0, dvr.edge() - from);
      const tick = Math.floor(Math.min(recorded, readySec) * 2); // report in half-second steps
      if (tick !== lastTick) { lastTick = tick; onProgress && onProgress(Math.min(recorded, readySec), readySec); }
      if (recorded >= readySec) { clearInterval(t); resolve(true); }
    }, 200);
    setTimeout(() => { clearInterval(t); resolve(false); }, 25000);
  });
  if (pendingTunes.get(roomId) === pending) pendingTunes.delete(roomId);
  if (pending.cancelled) {   // stopRelay already stopped ffmpeg and removed the recording
    const err = new Error('Tune cancelled');
    err.cancelled = true;
    throw err;
  }
  if (!ready) {
    src.stop();
    if (keep) dvrs.delete(roomId);   // its source is gone too: the room has nothing left to play
    dvr.destroy();
    throw new Error(src.lastError || 'HDHomeRun produced no video (tuner busy or channel unavailable?)');
  }

  relays.set(roomId, src);
  if (keep) return src;
  dvrs.set(roomId, dvr);
  if (oldRelay) oldRelay.stop();
  if (oldDvr) oldDvr.destroy();
  return src;
}

/** Stop the relay and delete the DVR for a room. */
function stopRelay(roomId) {
  const pend = pendingTunes.get(roomId);
  if (pend) { pend.cancelled = true; pend.src.stop(); pend.dvr.destroy(); pendingTunes.delete(roomId); }
  const relay = relays.get(roomId);
  if (relay) { relay.stop(); relays.delete(roomId); }
  const dvr = dvrs.get(roomId);
  if (dvr) { dvr.destroy(); dvrs.delete(roomId); }
}

/** Get the active relay for a room, or null. */
function getRelay(roomId) {
  return relays.get(roomId) || null;
}

/** Get the DVR for a room, or null. */
function getDvr(roomId) {
  return dvrs.get(roomId) || null;
}

function dirSizeBytes(dir) {
  let total = 0;
  try {
    for (const name of fs.readdirSync(dir)) {
      try { total += fs.statSync(path.join(dir, name)).size; } catch { /* trimmed mid-scan */ }
    }
  } catch { /* dir missing */ }
  return total;
}

/** Live stats for /api/admin/health: per-room encoder/DVR usage and total DVR bytes on disk. */
function getStats() {
  const byRoom = {};
  let totalDiskBytes = 0;
  for (const [roomId, dvr] of dvrs.entries()) {
    const relay = relays.get(roomId);
    const info = dvr.info();
    const diskBytes = dirSizeBytes(dvr.dir);
    totalDiskBytes += diskBytes;
    const isHdhr = relay instanceof HdhrSource;
    byRoom[roomId] = {
      source: isHdhr ? 'hdhr' : (relay ? 'plex' : null),
      encoder: isHdhr ? relay.encoder : (relay ? 'plex' : null),
      dvrSec: Math.max(0, Math.round(info.edge - info.start)),
      segments: dvr.entries.length,
      diskBytes,
      failures: isHdhr ? relay.failures : 0,
    };
  }
  const gpu = vaapiRequested() ? vaapiDevice() : null;
  return {
    byRoom,
    totalDiskBytes,
    hdhrEnabled: hdhrEnabled(),
    vaapiRequested: vaapiRequested(),
    vaapiDevice: gpu ? `${gpu.device} (${gpu.vendor})` : null,
  };
}

/** Stop every active relay, pending tune, and DVR (called on graceful server shutdown). */
function stopAll() {
  const roomIds = new Set([...pendingTunes.keys(), ...relays.keys(), ...dvrs.keys()]);
  for (const roomId of roomIds) stopRelay(roomId);
}

module.exports = { startRelay, startHdhr, hdhrEnabled, stopRelay, stopAll, getRelay, getDvr, getStats, splitLayout, splitLayouts, splitLayoutFor, compositeFilter, SPLIT_MAX };
