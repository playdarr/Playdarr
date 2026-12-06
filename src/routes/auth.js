const express = require('express');
const axios = require('axios');
const { randomUUID: uuidv4 } = require('crypto');
const router = express.Router();
const { getRoomByInviteToken } = require('../sync');
const { encryptToken, decryptToken } = require('../tokenCrypto');
const { sanitizeText } = require('../sanitize');
const wordfilter = require('../wordfilter');
const users = require('../users');
const provider = require('../providers');

if (provider.type === 'plex' && !process.env.PLEX_CLIENT_ID) {
  throw new Error('PLEX_CLIENT_ID env var must be set (use a unique stable identifier for your app)');
}
const CLIENT_ID = process.env.PLEX_CLIENT_ID || `playdarr-${provider.type}`;
const PLEX_PRODUCT = 'Playdarr';
const PLEX_API    = 'https://plex.tv/api/v2';

// Cache the server's machine identifier so we only fetch it once
let cachedMachineId = null;
async function getServerMachineId() {
  if (cachedMachineId) return cachedMachineId;
  const res = await axios.get(`${process.env.PLEX_URL}/identity`, {
    headers: { Accept: 'application/json' },
    timeout: 5000
  });
  cachedMachineId = res.data?.MediaContainer?.machineIdentifier;
  return cachedMachineId;
}

const plexHeaders = {
  'Accept': 'application/json',
  'X-Plex-Client-Identifier': CLIENT_ID,
  'X-Plex-Product': PLEX_PRODUCT,
  'X-Plex-Version': '1.0.0'
};

// Step 1: Redirect to Plex OAuth
router.get('/plex', async (req, res) => {
  // The PIN is bound to this browser's session cookie, and the Plex redirect lands on APP_URL — so the
  // flow has to start on APP_URL's host too, or the cookie set here won't be there on the way back.
  // (Redirect once only, guarded by ?h=1, so a proxy that rewrites Host can't cause a loop.)
  try {
    const appHost = process.env.APP_URL && new URL(process.env.APP_URL).host;
    if (appHost && req.get('host') !== appHost && !req.query.h) {
      return res.redirect(`${process.env.APP_URL.replace(/\/$/, '')}/auth/plex?h=1`);
    }
  } catch { /* malformed APP_URL: carry on, the callback URL below will be wrong anyway */ }
  try {
    const pinRes = await axios.post(`${PLEX_API}/pins`, null, {
      headers: plexHeaders,
      params: { strong: true }
    });
    const { id, code } = pinRes.data;

    const callbackUrl = encodeURIComponent(`${process.env.APP_URL}/auth/plex/callback/${id}`);
    // Only the browser that started this sign-in may finish it. Without this, anyone who called the
    // callback with someone else's (sequential, guessable) PIN id after they approved it got their session.
    req.session.plexPinId = String(id);
    await new Promise((resolve, reject) => req.session.save(err => (err ? reject(err) : resolve())));
    res.redirect(
      `https://app.plex.tv/auth#?clientID=${encodeURIComponent(CLIENT_ID)}` +
      `&code=${code}&forwardUrl=${callbackUrl}` +
      `&context[device][product]=${encodeURIComponent(PLEX_PRODUCT)}`
    );
  } catch (err) {
    console.error('[Auth] Plex PIN error:', err.message);
    res.redirect('/login?error=plex');
  }
});

/**
 * Turn an approved Plex auth token into a signed-in session: check the account can use this Plex server, note
 * whether it owns it (admin), and store the user on a fresh session. Shared by the browser sign-in (callback below)
 * and the TV sign-in (plex.tv/link codes). Resolves to null on success, else an error code for /login?error=…
 */
async function finishPlexSignIn(req, authToken) {
  // True when this Plex account *owns* the server Playdarr is connected to (plex.tv marks it `owned`).
  let isAdmin = false;
  try {
    const [machineId, resourcesRes] = await Promise.all([
      getServerMachineId(),
      axios.get(`${PLEX_API}/resources`, {
        headers: { ...plexHeaders, 'X-Plex-Token': authToken },
        params: { includeHttps: 1 },
        timeout: 8000
      })
    ]);
    const serverResource = resourcesRes.data.find(r => r.clientIdentifier === machineId);
    if (!serverResource) {
      console.error(`[Auth] User token has no access to server ${machineId}`);
      return 'access';
    }
    isAdmin = serverResource.owned === true;
  } catch (e) {
    console.error('[Auth] Server access check failed:', e.code, e.message, e.response?.status);
    return 'access';
  }

  const plexUser = (await axios.get(`${PLEX_API}/user`, {
    headers: { ...plexHeaders, 'X-Plex-Token': authToken }
  })).data;

  return new Promise(resolve => {
    req.session.regenerate(regenErr => {
      if (regenErr) {
        console.error('[Auth] Session regenerate error:', regenErr);
        return resolve('auth');
      }
      const name = plexUser.friendlyName || plexUser.username || plexUser.email;
      const known = users.touch({ id: plexUser.id, name, picture: plexUser.thumb }, { login: true });
      req.session.user = {
        id: String(plexUser.id),
        name,
        displayName: known.nickname || undefined,   // the nickname they chose on an earlier visit
        email: plexUser.email,
        picture: plexUser.thumb,
        plexToken: encryptToken(authToken),
        isGuest: false,
        isAdmin
      };
      if (isAdmin) console.log(`[Auth] ${req.session.user.name} signed in as server owner (admin)`);
      req.session.save(err => {
        if (err) console.error('[Auth] Session save error:', err);
        resolve(null);
      });
    });
  });
}

// Step 2: Plex OAuth callback
router.get('/plex/callback/:pinId', async (req, res) => {
  const pinId = req.params.pinId;
  if (!/^\d+$/.test(pinId) || !req.session?.plexPinId || req.session.plexPinId !== pinId) {
    console.warn(`[Auth] Callback for PIN ${String(pinId).slice(0, 20)} not started by this browser — refused`);
    return res.redirect('/login?error=auth');
  }
  delete req.session.plexPinId;   // one use
  try {
    const { authToken } = (await axios.get(`${PLEX_API}/pins/${pinId}`, { headers: plexHeaders })).data;
    console.log(`[Auth] authToken present: ${!!authToken}`);
    if (!authToken) return res.redirect('/login?error=no_token');
    const error = await finishPlexSignIn(req, authToken);
    res.redirect(error ? `/login?error=${error}` : '/');
  } catch (err) {
    console.error('[Auth] Callback error:', err.message);
    res.redirect('/login?error=auth');
  }
});

// ── TV sign-in (plex.tv/link) ─────────────────────────────────────────────────────────────────────────────────
// A TV app can't do the browser redirect above, so it asks for a short code, shows it, and the person enters it at
// plex.tv/link on their phone. The PIN id lives only in this client's session (like plexPinId above), so a guessed
// id can't be claimed by anyone else; the app polls /plex/device/status until Plex has approved it.
const DEVICE_MESSAGES = {
  access: 'That Plex account does not have access to this server',
  auth: 'Sign-in failed, please try again'
};

// POST /auth/plex/device → { code, expiresAt, linkUrl }
router.post('/plex/device', async (req, res) => {
  try {
    const pin = (await axios.post(`${PLEX_API}/pins`, null, {
      headers: { ...plexHeaders, 'X-Plex-Device-Name': 'Playdarr TV' },
      params: { strong: false },   // a short code people can type at plex.tv/link
      timeout: 8000
    })).data;
    req.session.plexDevicePin = { id: String(pin.id), expiresAt: Date.parse(pin.expiresAt) || Date.now() + 15 * 60 * 1000 };
    await new Promise((resolve, reject) => req.session.save(err => (err ? reject(err) : resolve())));
    res.json({ code: pin.code, expiresAt: req.session.plexDevicePin.expiresAt, linkUrl: 'https://plex.tv/link' });
  } catch (err) {
    console.error('[Auth] Device PIN error:', err.message);
    res.status(502).json({ error: 'Could not reach Plex' });
  }
});

// GET /auth/plex/device/status → { pending: true } | { ok: true } | 4xx { error }
// Mounted in server.js outside the /auth rate limiter (polled every few seconds), with its own limit.
async function deviceStatus(req, res) {
  const pin = req.session?.plexDevicePin;
  if (!pin) return res.status(404).json({ error: 'No sign-in in progress' });
  if (Date.now() > pin.expiresAt) {
    delete req.session.plexDevicePin;
    return res.status(410).json({ error: 'The code expired, get a new one' });
  }
  try {
    const { authToken } = (await axios.get(`${PLEX_API}/pins/${pin.id}`, { headers: plexHeaders, timeout: 8000 })).data;
    if (!authToken) return res.json({ pending: true });
    const error = await finishPlexSignIn(req, authToken);   // regenerates the session, dropping the pin
    if (error) return res.status(403).json({ error: DEVICE_MESSAGES[error] || DEVICE_MESSAGES.auth });
    res.json({ ok: true });
  } catch (err) {
    console.error('[Auth] Device status error:', err.message);
    res.status(502).json({ error: 'Could not reach Plex' });
  }
}

// Guest join via invite link — called from /join/:inviteToken page
router.post('/guest-join', express.json(), (req, res) => {
  const { name, inviteToken, roomId } = req.body || {};
  const trimmedName = sanitizeText((name || '').trim().slice(0, 40));
  if (!trimmedName) return res.status(400).json({ error: 'Name is required' });
  if (!wordfilter.isClean(trimmedName)) return res.status(400).json({ error: wordfilter.NAME_REFUSED });
  if (!inviteToken || !roomId) return res.status(400).json({ error: 'Invalid invite' });

  // Validate that the invite token actually maps to the claimed roomId
  const room = getRoomByInviteToken(inviteToken);
  if (!room || room.id !== roomId) {
    return res.status(403).json({ error: 'Invalid or expired invite' });
  }

  // Fresh session id for the new identity (no fixation; drops whatever the old session held)
  req.session.regenerate(regenErr => {
    if (regenErr) return res.status(500).json({ error: 'Session error' });
    req.session.user = {
      id: `guest-${uuidv4()}`,
      name: trimmedName,
      picture: null,
      isGuest: true,
      inviteToken  // stored so socket join-room can validate it
    };
    req.session.save(err => {
      if (err) return res.status(500).json({ error: 'Session error' });
      res.json({ ok: true, roomId });
    });
  });
});

/** Store a signed-in Jellyfin/Emby account on a freshly regenerated session. */
function finishCredentialsSignIn(req, acct) {
  return new Promise((resolve, reject) => {
    req.session.regenerate(regenErr => {
      if (regenErr) return reject(regenErr);
      const known = users.touch({ id: acct.id, name: acct.name, picture: acct.picture }, { login: true });
      req.session.user = {
        id: acct.id,
        name: acct.name,
        displayName: known.nickname || undefined,
        picture: acct.picture || null,
        plexToken: encryptToken(acct.token),
        isGuest: false,
        isAdmin: !!acct.isAdmin,
      };
      if (acct.isAdmin) console.log(`[Auth] ${acct.name} signed in as ${provider.name} administrator`);
      req.session.save(err => (err ? reject(err) : resolve()));
    });
  });
}

// Direct username/password sign-in (Jellyfin & Emby)
router.post('/login', express.json(), async (req, res) => {
  if (provider.authMode !== 'credentials' || typeof provider.authenticate !== 'function') {
    return res.status(404).json({ error: 'Password login is not enabled for this server' });
  }
  const username = String(req.body?.username || '').trim();
  const password = String(req.body?.password || '');
  if (!username) return res.status(400).json({ error: 'Username is required' });
  try {
    const acct = await provider.authenticate(username, password);
    await finishCredentialsSignIn(req, acct);
    res.json({ ok: true });
  } catch (err) {
    const status = err.response?.status;
    console.warn(`[Auth/${provider.name}] login failed for "${username}":`, status || err.message);
    if (status === 401 || status === 403 || err.message === 'Invalid credentials') {
      return res.status(401).json({ error: `Invalid ${provider.name} username or password` });
    }
    res.status(502).json({ error: `Could not reach ${provider.name} server` });
  }
});

// Jellyfin Quick Connect (optional TV / passwordless pairing)
router.post('/quickconnect', async (req, res) => {
  if (!provider.supportsQuickConnect || typeof provider.initiateQuickConnect !== 'function') {
    return res.status(404).json({ error: 'Quick Connect is not available on this server' });
  }
  try {
    const qc = await provider.initiateQuickConnect();
    req.session.quickConnect = { secret: qc.secret, expiresAt: Date.now() + 10 * 60 * 1000 };
    await new Promise((resolve, reject) => req.session.save(err => (err ? reject(err) : resolve())));
    res.json({ code: qc.code, expiresAt: req.session.quickConnect.expiresAt });
  } catch (err) {
    console.error('[Auth/Jellyfin] Quick Connect initiate error:', err.response?.status || err.message);
    res.status(502).json({ error: 'Quick Connect is unavailable or turned off on your Jellyfin server' });
  }
});

async function quickConnectStatus(req, res) {
  if (!provider.supportsQuickConnect || typeof provider.checkQuickConnect !== 'function') {
    return res.status(404).json({ error: 'Quick Connect is not available on this server' });
  }
  const qc = req.session?.quickConnect;
  if (!qc) return res.status(404).json({ error: 'No Quick Connect session in progress' });
  if (Date.now() > qc.expiresAt) {
    delete req.session.quickConnect;
    return res.status(410).json({ error: 'The code expired — request a new one' });
  }
  try {
    const acct = await provider.checkQuickConnect(qc.secret);
    if (!acct) return res.json({ pending: true });
    await finishCredentialsSignIn(req, acct);
    res.json({ ok: true });
  } catch (err) {
    console.error('[Auth/Jellyfin] Quick Connect status error:', err.response?.status || err.message);
    res.status(502).json({ error: 'Could not check Quick Connect status' });
  }
}

router.post('/logout', (req, res) => {
  req.session.destroy(() => res.redirect('/login'));
});

module.exports = router;
module.exports.deviceStatus = deviceStatus;
module.exports.quickConnectStatus = quickConnectStatus;
