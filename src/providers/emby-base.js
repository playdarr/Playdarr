'use strict';

// Shared media-server provider base for Jellyfin and Emby (which share ~90% of their REST API).
// Dialect-specific details (env vars, auth header scheme, Quick Connect, strict MediaSourceId/DeviceId
// handling, and ActiveEncodings teardown) are parameterized by createEmbyBase(opts).

const axios  = require('axios');
const crypto = require('crypto');
const pkg    = require('../../package.json');

const ITEM_ID_RE   = /^[A-Za-z0-9_-]{1,64}$/;
const STREAM_ID_RE = /^\d{1,4}$/;
const TEXT_CODECS  = new Set(['srt', 'subrip', 'webvtt', 'vtt', 'ass', 'ssa', 'mov_text', 'tx3g', 'ttml', 'smi']);

// ISO 639-1 (2-letter, used in Playdarr UI) -> ISO 639-2/B (3-letter, used by Jellyfin/Emby RemoteSearch)
const LANG2_TO_3 = {
  en: 'eng', es: 'spa', fr: 'fre', de: 'ger', it: 'ita', pt: 'por',
  ja: 'jpn', ko: 'kor', zh: 'chi', ru: 'rus', nl: 'dut', pl: 'pol',
  sv: 'swe', ar: 'ara', hi: 'hin', tr: 'tur',
};

function createEmbyBase({
  type,
  name,
  urlEnv,
  apiKeyEnv,
  userIdEnv,
  authScheme = 'MediaBrowser',
  supportsQuickConnect = false,
  strictMediaSource = false,
}) {
  const baseUrl   = () => String(process.env[urlEnv] || '').replace(/\/+$/, '');
  const apiKey    = () => String(process.env[apiKeyEnv] || '');
  const deviceId  = () => process.env.PLAYDARR_DEVICE_ID || process.env.PLEX_CLIENT_ID || `playdarr-${type}`;

  let cachedAdminUserId = null;

  function authHeader(token, device = 'Server') {
    const parts = [
      `Client="Playdarr"`,
      `Device="${device}"`,
      `DeviceId="${deviceId()}"`,
      `Version="${pkg.version}"`,
    ];
    if (token) parts.push(`Token="${token}"`);
    return `${authScheme} ${parts.join(', ')}`;
  }

  function apiHeaders(token = apiKey()) {
    const h = {
      Accept: 'application/json',
      Authorization: authHeader(token),
    };
    if (token) h['X-Emby-Token'] = token;
    return h;
  }

  async function apiGet(pathUrl, params = {}, opts = {}) {
    return axios.get(`${baseUrl()}${pathUrl}`, {
      params,
      headers: apiHeaders(),
      timeout: opts.timeout || 15_000,
      ...opts,
    });
  }

  async function apiPost(pathUrl, body = null, params = {}, opts = {}) {
    return axios.post(`${baseUrl()}${pathUrl}`, body, {
      params,
      headers: { ...apiHeaders(), 'Content-Type': 'application/json' },
      timeout: opts.timeout || 15_000,
      ...opts,
    });
  }

  /** Resolve an administrator user ID on the server (needed for /Users/{id}/Views and /PlaybackInfo). */
  async function getServiceUserId() {
    if (process.env[userIdEnv]) return String(process.env[userIdEnv]).trim();
    if (cachedAdminUserId) return cachedAdminUserId;
    const { data } = await apiGet('/Users');
    const list = Array.isArray(data) ? data : [];
    const admin = list.find(u => u?.Policy?.IsAdministrator) || list[0];
    if (!admin?.Id) throw new Error(`No users found on ${name} server — check ${apiKeyEnv}`);
    cachedAdminUserId = String(admin.Id);
    return cachedAdminUserId;
  }

  // ── Item normalization (Emby/Jellyfin DTO -> Playdarr normalized metadata shape) ──
  function normalizeStream(s) {
    const typeMap = { Video: 1, Audio: 2, Subtitle: 3 };
    const st = typeMap[s.Type] || 0;
    const codec = String(s.Codec || '').toLowerCase();
    return {
      id: String(s.Index), // stream index within the MediaSource (stable per media source)
      index: Number.isInteger(s.Index) ? s.Index : null,
      streamType: st,
      codec,
      displayTitle: s.DisplayTitle || s.Title || null,
      extendedDisplayTitle: s.DisplayTitle || null,
      title: s.Title || null,
      language: s.DisplayLanguage || s.Language || null,
      languageCode: s.Language ? String(s.Language).toLowerCase() : null,
      forced: !!s.IsForced,
      hearingImpaired: !!s.IsHearingImpaired,
      default: !!s.IsDefault,
      isText: s.IsTextSubtitleStream != null ? !!s.IsTextSubtitleStream : TEXT_CODECS.has(codec),
      // Sentinel key so extractTracks() knows this text track is directly fetchable via provider.fetchSubtitleVtt
      key: st === 3 && (s.IsTextSubtitleStream || TEXT_CODECS.has(codec)) ? `/library/streams/${s.Index}` : null,
    };
  }

  function normalizeItem(item) {
    if (!item) return null;
    const ms = item.MediaSources?.[0] || null;
    const streams = Array.isArray(ms?.MediaStreams)
      ? ms.MediaStreams.map(normalizeStream)
      : (Array.isArray(item.MediaStreams) ? item.MediaStreams.map(normalizeStream) : []);
    const typeLower = item.Type === 'Episode' ? 'episode'
      : item.Type === 'Movie' ? 'movie'
      : item.Type === 'Series' ? 'show'
      : item.Type === 'Season' ? 'season'
      : String(item.Type || '').toLowerCase();

    return {
      ratingKey: String(item.Id),
      type: typeLower,
      title: item.Name || '',
      year: item.ProductionYear || null,
      summary: item.Overview || '',
      tagline: item.Taglines?.[0] || '',
      duration: item.RunTimeTicks ? Math.round(item.RunTimeTicks / 10000) : null,
      addedAt: item.DateCreated ? Math.floor(Date.parse(item.DateCreated) / 1000) : 0,
      thumb: item.ImageTags?.Primary ? `/Items/${item.Id}/Images/Primary` : null,
      art: item.BackdropImageTags?.length ? `/Items/${item.Id}/Images/Backdrop` : null,
      grandparentArt: item.ParentBackdropItemId ? `/Items/${item.ParentBackdropItemId}/Images/Backdrop` : null,
      grandparentThumb: item.SeriesId ? `/Items/${item.SeriesId}/Images/Primary` : null,
      rating: item.CommunityRating || null,
      audienceRating: item.CommunityRating || null,
      contentRating: item.OfficialRating || null,
      Genre: (item.Genres || []).map(tag => ({ tag })),
      childCount: item.ChildCount || 0,
      leafCount: item.RecursiveItemCount || item.ChildCount || 0,
      index: item.IndexNumber ?? null,
      parentIndex: item.ParentIndexNumber ?? null,
      parentRatingKey: item.SeasonId ? String(item.SeasonId) : null,
      grandparentRatingKey: item.SeriesId ? String(item.SeriesId) : null,
      grandparentTitle: item.SeriesName || '',
      mediaSourceId: ms?.Id ? String(ms.Id) : String(item.Id),
      Media: [{
        Part: [{
          id: ms?.Id ? String(ms.Id) : String(item.Id),
          key: null,
          Stream: streams,
        }],
      }],
    };
  }

  // ── Library ──────────────────────────────────────────────────────────────────

  async function getSectionsByCollectionType(collectionType) {
    const userId = await getServiceUserId();
    const { data } = await apiGet(`/Users/${userId}/Views`);
    const dirs = Array.isArray(data?.Items) ? data.Items : [];
    const matched = dirs.filter(d => String(d.CollectionType || '').toLowerCase() === collectionType);
    if (matched.length) return matched.map(d => ({ key: String(d.Id), title: d.Name, type: collectionType === 'tvshows' ? 'show' : 'movie' }));
    // Fallback: single virtual root so uncategorized libraries still work
    return [{ key: '', title: collectionType === 'tvshows' ? 'TV Shows' : 'Movies', type: collectionType === 'tvshows' ? 'show' : 'movie' }];
  }

  const getMovieSections = () => getSectionsByCollectionType('movies');
  const getShowSections  = () => getSectionsByCollectionType('tvshows');

  const ITEM_FIELDS = 'Overview,Genres,DateCreated,ProductionYear,CommunityRating,MediaSources,MediaStreams,OfficialRating,Taglines,ChildCount,RecursiveItemCount';

  async function getMovies(sectionId) {
    const userId = await getServiceUserId();
    const PAGE = 500;
    let start = 0;
    const all = [];
    while (true) {
      const params = {
        IncludeItemTypes: 'Movie',
        Recursive: true,
        Fields: ITEM_FIELDS,
        StartIndex: start,
        Limit: PAGE,
      };
      if (sectionId) params.ParentId = sectionId;
      const { data } = await apiGet(`/Users/${userId}/Items`, params);
      const page = (data?.Items || []).map(normalizeItem);
      all.push(...page);
      const total = data?.TotalRecordCount ?? all.length;
      if (all.length >= total || page.length === 0) break;
      start += PAGE;
    }
    return { movies: all, totalSize: all.length };
  }

  async function getMovieDetails(itemId) {
    const userId = await getServiceUserId();
    const { data } = await apiGet(`/Users/${userId}/Items/${encodeURIComponent(itemId)}`);
    return normalizeItem(data);
  }

  async function getShows(sectionId) {
    const userId = await getServiceUserId();
    const PAGE = 500;
    let start = 0;
    const all = [];
    while (true) {
      const params = {
        IncludeItemTypes: 'Series',
        Recursive: true,
        Fields: ITEM_FIELDS,
        StartIndex: start,
        Limit: PAGE,
      };
      if (sectionId) params.ParentId = sectionId;
      const { data } = await apiGet(`/Users/${userId}/Items`, params);
      const page = (data?.Items || []).map(normalizeItem);
      all.push(...page);
      const total = data?.TotalRecordCount ?? all.length;
      if (all.length >= total || page.length === 0) break;
      start += PAGE;
    }
    return all;
  }

  async function getShowChildren(itemId) {
    const userId = await getServiceUserId();
    const { data } = await apiGet(`/Users/${userId}/Items`, {
      ParentId: itemId,
      Fields: ITEM_FIELDS,
      SortBy: 'IndexNumber,SortName',
      SortOrder: 'Ascending',
    });
    return (data?.Items || []).map(normalizeItem);
  }

  async function getRecentMovies(sectionId, limit) {
    const userId = await getServiceUserId();
    const params = {
      IncludeItemTypes: 'Movie',
      Recursive: true,
      SortBy: 'DateCreated',
      SortOrder: 'Descending',
      Fields: 'DateCreated,ProductionYear',
      Limit: limit,
    };
    if (sectionId) params.ParentId = sectionId;
    const { data } = await apiGet(`/Users/${userId}/Items`, params);
    return (data?.Items || []).map(normalizeItem);
  }

  async function getRecentEpisodes(sectionId, limit) {
    const userId = await getServiceUserId();
    const params = {
      IncludeItemTypes: 'Episode',
      Recursive: true,
      SortBy: 'DateCreated',
      SortOrder: 'Descending',
      Fields: 'DateCreated,ProductionYear',
      Limit: limit,
    };
    if (sectionId) params.ParentId = sectionId;
    const { data } = await apiGet(`/Users/${userId}/Items`, params);
    return (data?.Items || []).map(normalizeItem);
  }

  // ── Artwork ──────────────────────────────────────────────────────────────────

  async function getThumbStream(itemId, { width = 300, height = 450 } = {}) {
    const imgRes = await axios({
      method: 'GET',
      url: `${baseUrl()}/Items/${encodeURIComponent(itemId)}/Images/Primary`,
      params: { maxWidth: width, maxHeight: height, quality: 90 },
      headers: apiHeaders(),
      responseType: 'stream',
      timeout: 10_000,
    });
    return { stream: imgRes.data, contentType: imgRes.headers['content-type'] || 'image/jpeg' };
  }

  async function getBackdropStream(itemId, { width = 1200, height = 630 } = {}) {
    const tryPaths = [
      `/Items/${encodeURIComponent(itemId)}/Images/Backdrop`,
      `/Items/${encodeURIComponent(itemId)}/Images/Primary`,
    ];
    for (const p of tryPaths) {
      try {
        const imgRes = await axios({
          method: 'GET',
          url: `${baseUrl()}${p}`,
          params: { maxWidth: width, maxHeight: height, quality: 88 },
          headers: apiHeaders(),
          responseType: 'stream',
          timeout: 10_000,
        });
        return { stream: imgRes.data, contentType: imgRes.headers['content-type'] || 'image/jpeg' };
      } catch { /* try next fallback */ }
    }
    return null;
  }

  async function getPreviewMeta(itemId) {
    const m = await getMovieDetails(itemId);
    if (!m) return null;
    return { ...m, hasArt: !!(m.art || m.grandparentArt || m.thumb || m.grandparentThumb) };
  }

  // ── Authentication ───────────────────────────────────────────────────────────

  /** Authenticate a user directly against the local Jellyfin / Emby server. */
  async function authenticate(username, password) {
    const res = await axios.post(`${baseUrl()}/Users/AuthenticateByName`, {
      Username: String(username || '').trim(),
      Pw: String(password || ''),
    }, {
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: authHeader(null, 'Web'),
      },
      timeout: 10_000,
    });
    const user = res.data?.User;
    const token = res.data?.AccessToken;
    if (!user?.Id || !token) throw new Error('Invalid credentials');
    return {
      id: `${type}:${user.Id}`,
      rawId: String(user.Id),
      name: user.Name || String(username).trim(),
      picture: user.PrimaryImageTag ? `/api/stream/user-avatar/${encodeURIComponent(user.Id)}` : null,
      isAdmin: !!user.Policy?.IsAdministrator,
      token,
    };
  }

  async function getUserAvatarStream(rawUserId) {
    const imgRes = await axios({
      method: 'GET',
      url: `${baseUrl()}/Users/${encodeURIComponent(rawUserId)}/Images/Primary`,
      params: { maxWidth: 128, maxHeight: 128, quality: 85 },
      headers: apiHeaders(),
      responseType: 'stream',
      timeout: 8000,
    });
    return { stream: imgRes.data, contentType: imgRes.headers['content-type'] || 'image/jpeg' };
  }

  // ── Shared HLS Transcoding & Proxy ───────────────────────────────────────────

  const ALLOWED_PROXY_PATH = /^\/Videos\/[A-Za-z0-9_-]+\/(master\.m3u8|main\.m3u8|live\.m3u8|hls1\/|hls\/)/i;
  const VIDEO_ITEM_PATH    = /^\/Videos\/([A-Za-z0-9_-]+)\//i;

  function proxyConfig() {
    return {
      baseUrl: baseUrl(),
      token: apiKey(),
      tokenParam: 'api_key',
      tokenHeader: 'X-Emby-Token',
      extraHeaders: {
        Authorization: authHeader(apiKey()),
      },
      allowedPathRe: ALLOWED_PROXY_PATH,
      extractTranscodeSessions(manifest) {
        const ids = [];
        const re = /PlaySessionId=([^&\s"']+)/gi;
        for (let m; (m = re.exec(manifest));) ids.push(decodeURIComponent(m[1]));
        return ids;
      },
      guestAllowed(targetPath, query, room, roomSessions) {
        if (!room) return false;
        const m = VIDEO_ITEM_PATH.exec(targetPath);
        if (!m || m[1] !== String(room.movieKey)) return false;
        if (query?.PlaySessionId && roomSessions?.size && !roomSessions.has(String(query.PlaySessionId))) {
          return false;
        }
        return true;
      },
    };
  }

  async function startHls({ itemId, sessionId, offsetMs = 0, proxyPrefix = '/api/stream/proxy', rewriteM3u8 }) {
    const userId = await getServiceUserId();
    const devId = `${deviceId()}-${sessionId}`;

    // Ask the server for MediaSources & a fresh PlaySessionId, explicitly requesting external VTT subs (never burned in)
    let mediaSourceId = String(itemId);
    let playSessionId = crypto.randomUUID().replace(/-/g, '');
    try {
      const pb = await apiPost(`/Items/${encodeURIComponent(itemId)}/PlaybackInfo`, {
        UserId: userId,
        MaxStreamingBitrate: 8000000,
        AutoOpenLiveStream: false,
        DeviceProfile: {
          MaxStreamingBitrate: 8000000,
          TranscodingProfiles: [{
            Container: 'ts',
            Type: 'Video',
            VideoCodec: 'h264',
            AudioCodec: 'aac',
            Protocol: 'hls',
            MaxAudioChannels: '2',
            BreakOnNonKeyFrames: true,
          }],
          SubtitleProfiles: [
            { Format: 'vtt', Method: 'External' },
            { Format: 'srt', Method: 'External' },
          ],
        },
      }, { UserId: userId });
      const ms = pb.data?.MediaSources?.[0];
      if (ms?.Id) mediaSourceId = String(ms.Id);
      if (pb.data?.PlaySessionId) playSessionId = String(pb.data.PlaySessionId);
    } catch (err) {
      if (strictMediaSource) throw err;
      console.warn(`[${name}] PlaybackInfo fallback for ${itemId}:`, err.message);
    }

    const params = {
      MediaSourceId: mediaSourceId,
      DeviceId: devId,
      PlaySessionId: playSessionId,
      VideoCodec: 'h264',
      AudioCodec: 'aac',
      MaxStreamingBitrate: '8000000',
      MaxWidth: '1920',
      MaxHeight: '1080',
      TranscodingMaxAudioChannels: '2',
      SegmentContainer: 'ts',
      MinSegments: '2',
      BreakOnNonKeyFrames: 'true',
      api_key: apiKey(),
      ...(offsetMs > 0 ? { StartTimeTicks: String(Math.floor(offsetMs * 10000)) } : {}),
    };

    const masterPath = `/Videos/${encodeURIComponent(itemId)}/master.m3u8`;
    console.log(`[HLS/${name}] Starting session for ${itemId} (playSession=${playSessionId.slice(0, 12)})`);
    const res = await axios.get(`${baseUrl()}${masterPath}`, {
      params,
      headers: { ...apiHeaders(), Accept: 'application/x-mpegURL' },
      responseType: 'text',
      transformResponse: [data => data],
      timeout: 20_000,
    });

    const baseDir = `/Videos/${encodeURIComponent(itemId)}/`;
    const manifest = rewriteM3u8(String(res.data || ''), baseDir, proxyPrefix);
    return {
      manifest,
      playSessionId,
      deviceId: devId,
      mediaSourceId,
      extraTranscodeSessions: [playSessionId],
    };
  }

  function keepaliveHls() {
    // Jellyfin/Emby keep HLS transcodes alive while segments are fetched; no 3s timeline ping needed.
  }

  function stopHls(session) {
    if (!session?.deviceId) return;
    axios.delete(`${baseUrl()}/Videos/ActiveEncodings`, {
      params: {
        DeviceId: session.deviceId,
        ...(session.playSessionId ? { PlaySessionId: session.playSessionId } : {}),
      },
      headers: apiHeaders(),
      timeout: 5000,
    }).catch(() => {});
  }

  // ── Per-Viewer Subtitles (native WebVTT delivery + RemoteSearch) ─────────────

  async function fetchSubtitleVtt(itemId, track, _partKey, toWebVtt) {
    const details = await getMovieDetails(itemId);
    const mediaSourceId = details?.mediaSourceId || itemId;
    const url = `${baseUrl()}/Videos/${encodeURIComponent(itemId)}/${encodeURIComponent(mediaSourceId)}/Subtitles/${encodeURIComponent(track.id)}/Stream.vtt`;
    const res = await axios.get(url, {
      headers: apiHeaders(),
      responseType: 'text',
      transformResponse: [data => data],
      timeout: 15_000,
    });
    if (typeof res.data !== 'string' || !res.data.trim()) return null;
    return toWebVtt(res.data, 'vtt');
  }

  async function searchRemoteSubtitles(itemId, { language = 'en' } = {}) {
    const lang3 = LANG2_TO_3[String(language).toLowerCase()] || 'eng';
    const { data } = await apiGet(`/Items/${encodeURIComponent(itemId)}/RemoteSearch/Subtitles/${lang3}`);
    const list = Array.isArray(data) ? data : [];
    // Normalize into the same shape subtitles.parseSearchResults expects
    return {
      MediaContainer: {
        Stream: list.map(r => ({
          key: String(r.Id || ''),
          codec: String(r.Format || 'srt').toLowerCase(),
          title: r.Name || r.Comment || 'Subtitle',
          language: r.ThreeLetterISOLanguageName || lang3,
          languageCode: r.ThreeLetterISOLanguageName || lang3,
          score: Number(r.CommunityRating || r.DownloadCount || 0),
          perfectMatch: !!r.IsHashMatch,
          hearingImpaired: !!r.HearingImpaired,
          forced: !!r.Forced,
          providerTitle: r.ProviderName || name,
        })),
      },
    };
  }

  async function downloadRemoteSubtitle(itemId, candidate) {
    await apiPost(`/Items/${encodeURIComponent(itemId)}/RemoteSearch/Subtitles/${encodeURIComponent(candidate.key)}`);
  }

  // ── Live transcode / playback sessions (for /admin/performance) ────────────
  async function getTranscodeSessions() {
    if (!baseUrl() || !apiKey()) return [];
    try {
      const { data } = await apiGet('/Sessions', {}, { timeout: 5000 });
      const list = Array.isArray(data) ? data : [];
      return list
        .filter(s => s?.NowPlayingItem || s?.TranscodingInfo)
        .map(s => {
          const item = s.NowPlayingItem || {};
          const ti = s.TranscodingInfo || null;
          const ps = s.PlayState || {};
          const title = item.Type === 'Episode' && item.SeriesName
            ? `${item.SeriesName} · ${item.Name || ''}`
            : (item.Name || 'Unknown');
          const bitrateKbps = ti?.Bitrate ? Math.round(Number(ti.Bitrate) / 1000) : null;
          const resLabel = ti?.Height ? `${ti.Height}p` : (item.Height ? `${item.Height}p` : null);
          const videoDecision = ti
            ? (ti.IsVideoDirect ? 'copy' : 'transcode')
            : (String(ps.PlayMethod || '').toLowerCase() === 'directstream' ? 'copy' : 'directplay');
          const audioDecision = ti
            ? (ti.IsAudioDirect ? 'copy' : 'transcode')
            : 'directplay';
          const hw = !!(ti?.HardwareAccelerationType && ti.HardwareAccelerationType !== 'none');
          return {
            id: String(s.Id || item.Id || ''),
            title,
            user: s.UserName || 'Unknown',
            player: s.Client || s.DeviceName || 'Client',
            state: ps.IsPaused ? 'paused' : 'playing',
            videoDecision,
            audioDecision,
            videoCodec: ti?.VideoCodec || null,
            audioCodec: ti?.AudioCodec || null,
            resolution: resLabel,
            bitrateKbps,
            hwDecode: hw,
            hwEncode: hw,
            speed: null,
            progressPct: ti?.CompletionPercentage != null ? Math.round(Number(ti.CompletionPercentage)) : null,
            throttled: false,
            isPlaydarr: /playdarr/i.test(String(s.Client || '') + ' ' + String(s.DeviceName || '')),
          };
        });
    } catch {
      return [];
    }
  }

  return {
    type,
    name,
    authMode: 'credentials',
    supportsQuickConnect,
    isValidId: id => ITEM_ID_RE.test(String(id || '')),
    isValidStreamId: id => STREAM_ID_RE.test(String(id || '')),
    baseUrl,
    apiKey,
    authHeader,
    apiHeaders,
    apiGet,
    apiPost,
    getServiceUserId,
    normalizeItem,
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
    authenticate,
    getUserAvatarStream,
    proxyConfig,
    startHls,
    keepaliveHls,
    stopHls,
    fetchSubtitleVtt,
    searchRemoteSubtitles,
    downloadRemoteSubtitle,
    getTranscodeSessions,
  };
}

module.exports = { createEmbyBase, LANG2_TO_3 };
