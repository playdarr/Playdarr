'use strict';

const axios = require('axios');
const provider = require('./providers');

const PLEX_HOST        = process.env.LIVETV_PLEX_HOST || process.env.PLEX_URL || '';
const PLEX_TOKEN       = process.env.LIVETV_PLEX_TOKEN || process.env.PLEX_TOKEN || '';
const CLIENT_ID        = 'playdarr-app';
const GUIDE_TTL_MS       = 300_000; // 5 min — channel lineup is stable
const NOW_PLAYING_TTL_MS = 120_000; // 2 min — refresh program info frequently

let providerGuideCache = { at: 0, data: null };
let providerGuidePending = null;

let channelsCache     = null;
let channelsFetchedAt = 0;
let cachedEpgId       = null;
let cachedDvrKey      = null;
let nowPlayingCache     = null;
let nowPlayingFetchedAt = 0;
let nowPlayingExpiresAt = 0;   // when the first on-air program ends — the list is stale after that

// In-flight fetch promises so concurrent callers coalesce onto a single Plex request
let fetchDvrPromise = null;
let fetchChannelsPromise = null;
let fetchNowPlayingPromise = null;

function buildHeaders() {
  const headers = { Accept: 'application/json' };
  if (PLEX_TOKEN) headers['X-Plex-Token'] = PLEX_TOKEN;
  return headers;
}

async function fetchDvrInfo(headers) {
  if (cachedEpgId && cachedDvrKey) return;
  if (!fetchDvrPromise) {
    fetchDvrPromise = (async () => {
      const { data } = await axios.get(`${PLEX_HOST}/livetv/dvrs`, { headers, timeout: 10000 });
      const dvr = data?.MediaContainer?.Dvr?.[0];
      if (!dvr) throw new Error('No DVR found');
      cachedEpgId  = dvr.epgIdentifier;
      cachedDvrKey = dvr.key;
      return { cachedEpgId, cachedDvrKey };
    })().finally(() => { fetchDvrPromise = null; });
  }
  await fetchDvrPromise;
}

async function fetchChannels(headers) {
  if (!cachedEpgId || !cachedDvrKey) await fetchDvrInfo(headers);
  const { data } = await axios.get(`${PLEX_HOST}/${cachedEpgId}/lineups/dvr/channels`, { headers, timeout: 10000 });
  return (data?.MediaContainer?.Channel || []).map(ch => ({
    channelId: String(ch.id || ''),
    number:    ch.vcn || '',
    title:     ch.title || ch.callSign || '',
    thumb:     ch.thumb || null,
    callSign:  ch.callSign || ch.vcn || '',
  }));
}

// What's on air right now, per channel. The grid is filtered with Plex's own `beginsAt<=` / `endsAt>=`
// operators (axios would percent-encode them, so the query string is built by hand). Don't pass `type`:
// type=1 means movies only and drops every TV show; and begintime/endtime are ignored by Plex, which
// then returns about a week of programs per channel.
async function fetchNowPlaying(headers) {
  if (!cachedEpgId) await fetchDvrInfo(headers);
  const nowSec = Math.floor(Date.now() / 1000);
  const { data } = await axios.get(`${PLEX_HOST}/${cachedEpgId}/grid?beginsAt<=${nowSec}&endsAt>=${nowSec}`, {
    headers,
    timeout: 10000,
  });
  const programs = {};
  let firstEnd = Infinity;
  for (const v of (data?.MediaContainer?.Metadata || [])) {
    const media = (v.Media || []).find(m => m.beginsAt <= nowSec && m.endsAt > nowSec);
    if (!media) continue;
    firstEnd = Math.min(firstEnd, media.endsAt);
    const prog = v.grandparentTitle && v.grandparentTitle !== v.title
      ? `${v.grandparentTitle}: ${v.title}` : (v.title || '');
    for (const ch of (v.Channel || [])) {
      // tag = "4.1 KOMODT (ABC)" — index by both vcn (4.1) and callSign (KOMODT)
      const parts = (ch.tag || '').split(' ');
      if (parts[0]) programs[parts[0]] = prog; // vcn
      if (parts[1]) programs[parts[1]] = prog; // callSign
    }
  }
  // Refresh as soon as a program ends (usually on the :00/:30), but never more than every 30s
  nowPlayingExpiresAt = Math.max(Date.now() + 30_000,
    Math.min(firstEnd * 1000, Date.now() + NOW_PLAYING_TTL_MS));
  return programs;
}

// Stop a DVR subscription so the next tune creates a genuinely fresh session.
// Plex deduplicates tune calls — without deleting first, retune returns the
// same existing subscription (and its already-running expiry clock).
async function stopSubscription(subKey) {
  const headers = buildHeaders();
  await axios.delete(`${PLEX_HOST}/media/subscriptions/${subKey}`, {
    headers,
    params: { 'X-Plex-Client-Identifier': CLIENT_ID },
    timeout: 5000,
  }).catch(() => {}); // Ignore errors — subscription might already be gone
  console.log(`[LiveTV] Stopped subscription ${subKey}`);
}

// Tune a live TV channel via Plex DVR — returns { ratingKey, subKey }
// Pass a unique clientId to force Plex to create a fresh subscription instead of
// deduplicating and returning the same stale one (used during proactive retune).
async function tuneChannel(channelId, clientId = CLIENT_ID) {
  // Validate channelId is not empty (Plex may return numeric or string IDs)
  if (!channelId || typeof String(channelId).trim() !== 'string' || !String(channelId).trim()) {
    throw new Error('Invalid channelId: must be a non-empty string');
  }

  const headers = buildHeaders();
  if (!cachedDvrKey) await fetchDvrInfo(headers);

  const url = `${PLEX_HOST}/livetv/dvrs/${cachedDvrKey}/channels/${channelId}/tune`;
  const { data } = await axios.post(url, null, {
    headers,
    params: { 'X-Plex-Client-Identifier': clientId },
    timeout: 15000,
  });

  // The tune response nests metadata under MediaSubscription[0].MediaGrabOperation[0].Metadata
  const sub  = data?.MediaContainer?.MediaSubscription?.[0];
  const meta = sub?.MediaGrabOperation?.[0]?.Metadata;

  // If no ratingKey, wait and retry once (Plex may be slow to provision)
  if (!meta?.ratingKey) {
    console.log(`[LiveTV] Tune response missing ratingKey, waiting and retrying...`);
    await new Promise(r => setTimeout(r, 2000));
    const retry = await axios.post(url, null, {
      headers,
      params: { 'X-Plex-Client-Identifier': clientId },
      timeout: 15000,
    });
    const sub2 = retry.data?.MediaContainer?.MediaSubscription?.[0];
    const meta2 = sub2?.MediaGrabOperation?.[0]?.Metadata;
    if (!meta2?.ratingKey) {
      throw new Error('Tune response missing ratingKey (after retry)');
    }
    console.log(`[LiveTV] Retuned channel ${channelId} → ratingKey ${meta2.ratingKey} (sub ${sub2.key})`);
    return { ratingKey: String(meta2.ratingKey), subKey: sub2.key };
  }

  // meta.key is '/livetv/sessions/{uuid}' — needed as the 'key' param in /:/timeline
  // so Plex correctly associates keepalive pings with this live session.
  console.log(`[LiveTV] Tuned channel ${channelId} → ratingKey ${meta.ratingKey} (sub ${sub.key})`);
  return { ratingKey: String(meta.ratingKey), subKey: sub.key, sessionKey: meta.key };
}

async function getGuide() {
  // When using Jellyfin or Emby (and no separate Plex guide host is set), fetch the EPG from that server
  if (provider.type !== 'plex' && !process.env.LIVETV_PLEX_HOST && typeof provider.getLiveTvGuide === 'function') {
    const now = Date.now();
    if (providerGuideCache.data && now - providerGuideCache.at < 60_000) return providerGuideCache.data;
    if (!providerGuidePending) {
      providerGuidePending = provider.getLiveTvGuide()
        .then(data => { providerGuideCache = { at: Date.now(), data }; return data; })
        .catch(err => { console.error(`[LiveTV/${provider.name}] guide error:`, err.message); return providerGuideCache.data || { channels: [] }; })
        .finally(() => { providerGuidePending = null; });
    }
    return providerGuidePending;
  }

  const now     = Date.now();
  const headers = buildHeaders();

  // Channels cache with promise coalescing to prevent duplicate fetches
  if (!channelsCache || now - channelsFetchedAt >= GUIDE_TTL_MS) {
    if (!fetchChannelsPromise) {
      fetchChannelsPromise = (async () => {
        const channels = await fetchChannels(headers);
        channelsCache     = channels;
        channelsFetchedAt = Date.now();
        nowPlayingCache   = null; // Invalidate now-playing when channels change
        return channels;
      })().finally(() => { fetchChannelsPromise = null; });
    }
    try {
      await fetchChannelsPromise;
    } catch (err) {
      console.error('[LiveTV] guide fetch error:', err.message);
      if (!channelsCache) return { channels: [] };
    }
  }

  // Now playing cache with promise coalescing to prevent duplicate fetches
  if (!nowPlayingCache || now >= nowPlayingExpiresAt) {
    if (!fetchNowPlayingPromise) {
      fetchNowPlayingPromise = (async () => {
        const programs = await fetchNowPlaying(headers);
        nowPlayingCache     = programs;
        nowPlayingFetchedAt = Date.now();
        return programs;
      })().finally(() => { fetchNowPlayingPromise = null; });
    }
    try {
      await fetchNowPlayingPromise;
    } catch (err) {
      console.error('[LiveTV] now-playing fetch error:', err.message);
      nowPlayingCache = nowPlayingCache || {};
    }
  }

  return formatChannelResponse();

  function formatChannelResponse() {
    return {
      channels: channelsCache.map(ch => {
        const prog   = nowPlayingCache?.[ch.callSign] || nowPlayingCache?.[ch.number];
        const result = { channelId: ch.channelId, number: ch.number, title: ch.title, thumb: ch.thumb };
        if (prog) result.nowPlaying = prog;
        return result;
      }),
    };
  }
}

module.exports = { getGuide, tuneChannel, stopSubscription };
