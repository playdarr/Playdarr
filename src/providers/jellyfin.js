'use strict';

// Jellyfin media server provider.
// Enable with MEDIA_SERVER=jellyfin, JELLYFIN_URL=http://host.docker.internal:8096, and JELLYFIN_API_KEY=<key>.

const axios = require('axios');
const { createEmbyBase } = require('./emby-base');

const base = createEmbyBase({
  type: 'jellyfin',
  name: 'Jellyfin',
  urlEnv: 'JELLYFIN_URL',
  apiKeyEnv: 'JELLYFIN_API_KEY',
  userIdEnv: 'JELLYFIN_USER_ID',
  authScheme: 'MediaBrowser',
  supportsQuickConnect: true,
  strictMediaSource: false,
});

/** Start a Jellyfin Quick Connect pairing session. Returns { code, secret }. */
async function initiateQuickConnect() {
  const res = await axios.post(`${base.baseUrl()}/QuickConnect/Initiate`, null, {
    headers: {
      Accept: 'application/json',
      Authorization: base.authHeader(null, 'Web'),
    },
    timeout: 10_000,
  });
  const code = res.data?.Code;
  const secret = res.data?.Secret;
  if (!code || !secret) throw new Error('Quick Connect did not return a pairing code');
  return { code: String(code), secret: String(secret) };
}

/**
 * Poll a Jellyfin Quick Connect secret. Returns null while pending, or the authenticated
 * Playdarr account object once the user approves the code in their Jellyfin app.
 */
async function checkQuickConnect(secret) {
  const statusRes = await axios.get(`${base.baseUrl()}/QuickConnect/Connect`, {
    params: { secret },
    headers: {
      Accept: 'application/json',
      Authorization: base.authHeader(null, 'Web'),
    },
    timeout: 10_000,
  });
  if (!statusRes.data?.Authenticated) return null;

  const authRes = await axios.post(`${base.baseUrl()}/Users/AuthenticateWithQuickConnect`, { Secret: secret }, {
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Authorization: base.authHeader(null, 'Web'),
    },
    timeout: 10_000,
  });
  const user = authRes.data?.User;
  const token = authRes.data?.AccessToken;
  if (!user?.Id || !token) throw new Error('Quick Connect authentication failed');
  return {
    id: `jellyfin:${user.Id}`,
    rawId: String(user.Id),
    name: user.Name || 'Jellyfin User',
    picture: user.PrimaryImageTag ? `/api/stream/user-avatar/${encodeURIComponent(user.Id)}` : null,
    isAdmin: !!user.Policy?.IsAdministrator,
    token,
  };
}

module.exports = {
  ...base,
  initiateQuickConnect,
  checkQuickConnect,
};
