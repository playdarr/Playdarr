require('dotenv').config({ quiet: true });

// Prefix every console log/warn/error with an ISO timestamp
['log', 'warn', 'error'].forEach(level => {
  const orig = console[level].bind(console);
  console[level] = (...args) => orig(`[${new Date().toISOString()}]`, ...args);
});

// Applies admin-saved settings to process.env (anything defined in .env wins) — must run before other modules read it
const settings = require('./settings');
const emojis = require('./emojis');

const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const session = require('express-session');
const FileStore = require('session-file-store')(session);
const path = require('path');
const fs = require('fs');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');

const authRouter = require('./routes/auth');
const { sanitizeText } = require('./sanitize');
const moviesRouter = require('./routes/movies');
const showsRouter = require('./routes/shows');
const { router: streamRouter, clearRoomManifest } = require('./routes/stream');
const { setupSync, getRoomByInviteToken, createScheduledRoom, getRoom, restorePersistentRooms } = require('./sync');
const scheduler = require('./scheduler');
const scheduleRouter = require('./routes/schedule');
const adminRouter = require('./routes/admin');
const recentRouter = require('./routes/recent');
const notifier = require('./notifier');
const users = require('./users');
const { buildIcs, googleCalendarUrl } = require('./ical');
const embed = require('./embed');
const wordfilter = require('./wordfilter');
const gifs = require('./gifs');
const uploads = require('./uploads');
const liveRelay = require('./live-relay');
const provider = require('./providers');
const companion = require('./companion');
const QRCode = require('qrcode');
uploads.clearAll();   // chat images belong to rooms, which don't survive a restart

const roomTypesFromEnv = () => ({
  movie:   process.env.ROOM_TYPE_MOVIE   !== 'false',
  tv:      process.env.ROOM_TYPE_TV      !== 'false',
  youtube: process.env.ROOM_TYPE_YOUTUBE !== 'false',
  // Live TV rooms rely on Plex's EPG/DVR integration and are only supported with Plex
  livetv:  provider.type === 'plex' && process.env.ROOM_TYPE_LIVETV === 'true',
});
// One shared object (sync.js holds the same reference), updated in place when the admin changes a room-type setting
const enabledRoomTypes = roomTypesFromEnv();
if (provider.type !== 'plex' && process.env.ROOM_TYPE_LIVETV === 'true') {
  console.warn(`[LiveTV] Live TV rooms are only supported with Plex — disabled while MEDIA_SERVER=${provider.type}`);
}
settings.onChange(['roomMovie', 'roomTv', 'roomYoutube', 'roomLivetv'], () => {
  Object.assign(enabledRoomTypes, roomTypesFromEnv());
  restorePersistentRooms();   // an always-on room whose type was just switched on opens now
});

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.set('trust proxy', 1);

// Security headers
// HSTS is only valid over HTTPS — sending it over HTTP causes Firefox to cache
// the upgrade and break subsequent requests to http://localhost.
const behindHttps = process.env.COOKIE_SECURE === 'true';
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", 'https://www.youtube.com', 'https://s.ytimg.com'],
      workerSrc: ["'self'", 'blob:'],
      styleSrc: ["'self'", "'unsafe-inline'"],
      mediaSrc: ["'self'", 'blob:'],
      connectSrc: ["'self'", ...(process.env.APP_URL ? [`wss://${new URL(process.env.APP_URL).host}`, `ws://${new URL(process.env.APP_URL).host}`] : ['wss:', 'ws:'])],
      frameSrc: ["'self'", 'https://www.youtube.com'],
      frameAncestors: ["'self'"],   // only our own pages may frame us (the YouTube PiP window frames /yt-pip.html)
      imgSrc: ["'self'", 'data:', 'https:'],
      // Only send upgrade-insecure-requests when actually behind HTTPS; otherwise browsers on plain HTTP LAN IPs
      // upgrade /css/app.css and /js/*.js to https:// and fail to load them.
      upgradeInsecureRequests: behindHttps ? [] : null,
    }
  },
  // helmet's default is no-referrer, but YouTube's embedded player refuses to play without one ("Error 153").
  // This policy sends other sites only our origin (never a path, so no invite tokens), and nothing over HTTP.
  referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
  hsts: behindHttps ? { maxAge: 31536000, includeSubDomains: true } : false,
  crossOriginEmbedderPolicy: false
}));

app.use(express.json());

const sessionsDir = process.env.DATA_PATH
  ? path.join(process.env.DATA_PATH, 'sessions')
  : '/data/sessions';
fs.mkdirSync(sessionsDir, { recursive: true });

if (!process.env.SESSION_SECRET || process.env.SESSION_SECRET.length < 32) {
  throw new Error('SESSION_SECRET env var must be set and at least 32 characters long');
}

const sessionMiddleware = session({
  store: new FileStore({ path: sessionsDir, ttl: 7 * 24 * 3600, retries: 1 }),
  secret: process.env.SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: {
    secure: process.env.COOKIE_SECURE === 'true',
    httpOnly: true,
    sameSite: 'lax',
    maxAge: 7 * 24 * 60 * 60 * 1000
  }
});

app.use(sessionMiddleware);

io.use((socket, next) => {
  sessionMiddleware(socket.request, socket.request.res || {}, next);
});
io.use((socket, next) => {
  const user = socket.request.session?.user;
  if (user && !user.isGuest) {
    // The registry owns nicknames, so a reset by the owner (or a change from another device) applies here
    user.displayName = users.touch(user).nickname || undefined;
  }
  if (user) { socket.user = user; next(); }
  else next(new Error('Unauthorized'));
});

function requireAnySession(req, res, next) {
  if (req.session?.user) return next();
  const acceptsHtml = req.headers.accept?.includes('text/html');
  if (!acceptsHtml) return res.status(401).json({ error: 'Unauthorized' });
  res.redirect('/login');
}

function requireAuth(req, res, next) {
  const user = req.session?.user;
  if (user && !user.isCompanion) return next();
  if (user?.isCompanion) {
    const acceptsHtml = req.headers.accept?.includes('text/html');
    if (acceptsHtml && user.companionRoomId) return res.redirect(`/companion/${encodeURIComponent(user.companionRoomId)}`);
    return res.status(403).json({ error: 'Companion sessions are scoped to their room' });
  }
  // Non-page requests (HLS/XHR/fetch) should get a 401, not an HTML redirect —
  // a redirect causes HLS.js to silently receive a login page and stall.
  const acceptsHtml = req.headers.accept?.includes('text/html');
  if (!acceptsHtml) return res.status(401).json({ error: 'Unauthorized' });
  res.redirect('/login');
}

function requirePlexAuth(req, res, next) {
  const user = req.session?.user;
  if (user && !user.isGuest && !user.isCompanion) return next();
  if (req.headers.accept?.includes('json')) return res.status(403).json({ error: 'Signed-in server account required' });
  res.redirect(user?.isCompanion && user.companionRoomId ? `/companion/${encodeURIComponent(user.companionRoomId)}` : '/login');
}

// The server owner / administrator only (never elevated on a QR-paired companion session)
function requireAdmin(req, res, next) {
  const user = req.session?.user;
  if (user && !user.isGuest && !user.isCompanion && user.isAdmin) return next();
  if (req.headers.accept?.includes('text/html')) {
    return res.redirect(user?.isCompanion && user.companionRoomId ? `/companion/${encodeURIComponent(user.companionRoomId)}` : '/');
  }
  res.status(403).json({ error: 'Server owner only' });
}

// Rate limit auth endpoints — prevents PIN enumeration and brute-force
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests, please try again later' }
});

// The TV app polls this every few seconds while someone enters its code at plex.tv/link, which would use up the
// /auth limit above in a couple of minutes, so it gets its own (a code lasts ~15 min; 5 s polling is 180 calls).
const deviceStatusLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 300,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests, please try again later' }
});
app.get('/auth/plex/device/status', deviceStatusLimiter, authRouter.deviceStatus);
app.get('/auth/quickconnect/status', deviceStatusLimiter, authRouter.quickConnectStatus);
app.use('/auth', authLimiter, authRouter);
app.use('/api/movies', requirePlexAuth, moviesRouter);
app.use('/api/shows', requirePlexAuth, showsRouter);
app.use('/api/recent', requirePlexAuth, recentRouter);
// Segment proxy is the high-volume path (one request per .ts chunk, every few
// seconds per viewer). The manifest endpoint is called once per movie load and
// must never be rate-limited — a 429 there kills the whole stream startup.
// The segment limiter is registered first so it runs before the stream router.
const segmentLimiter = rateLimit({
  windowMs: 60 * 1000,        // 1 minute
  limit: 600,                   // 600 segment requests per minute per IP (~10/s)
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many stream requests' }
});
app.use('/api/stream/proxy', segmentLimiter);
app.use('/api/stream', requireAuth, streamRouter);
app.use('/api/schedule', requirePlexAuth, scheduleRouter);
app.use('/api/admin', requireAdmin, adminRouter);

app.get('/api/config', (req, res) => res.json({
  provider: provider.type,
  providerName: provider.name,
  authMode: provider.authMode,
  quickConnect: !!provider.supportsQuickConnect,
  enabledRoomTypes,
  gifs: gifs.enabled(),
  imageUploads: uploads.allowedFor(req.session?.user),
}));

// Chat images: paste/upload and serve (routes/chat-images.js, uploads.js)
app.use('/api/chat', requireAnySession, require('./routes/chat-images'));

// Server-level custom emojis & reactions (managed in /admin; usable by all viewers incl. guests & phone companions)
app.get('/api/emojis', requireAnySession, (req, res) => res.json(emojis.publicList()));
app.get('/api/emojis/:id', requireAnySession, (req, res) => {
  const file = emojis.filePath(req.params.id);
  if (!file) return res.status(404).send('Not found');
  res.setHeader('Content-Type', 'image/webp');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Disposition', 'inline');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.sendFile(file);
});

// GIF search for the chat picker (guests & companions too). The Giphy key never leaves the server; see gifs.js.
const gifLimiter = rateLimit({ windowMs: 60 * 1000, limit: 60, standardHeaders: true, legacyHeaders: false });
app.get('/api/gifs', requireAnySession, gifLimiter, async (req, res) => {
  if (!gifs.enabled()) return res.status(404).json({ error: 'GIFs are not set up on this server' });
  try {
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    res.json(await gifs.search(q, parseInt(req.query.offset, 10) || 0));
  } catch (err) {
    console.warn('[GIF] search failed:', err.response?.status || err.message);
    res.status(502).json({ error: 'GIF search is unavailable right now' });
  }
});

// ── Phone Companion QR Pairing ───────────────────────────────────────────────
const companionTokenLimiter = rateLimit({ windowMs: 5 * 60 * 1000, limit: 25, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many QR requests — wait a moment.' } });
const companionPairLimiter  = rateLimit({ windowMs: 15 * 60 * 1000, limit: 40, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many pairing attempts — try again shortly.' } });

app.post('/api/companion/token', requireAuth, companionTokenLimiter, async (req, res) => {
  const user = req.session.user;
  const roomId = String(req.body?.roomId || '').trim();
  const room = getRoom(roomId);
  if (!room) return res.status(404).json({ error: 'Room not found' });

  // Verify the caller is actually in this room (or authorized for it)
  const myViewer = [...room.viewers.values()].find(v => String(v.id) === String(user.id));
  const guestOk = user.isGuest && user.inviteToken === room.inviteToken;
  if (!myViewer && user.isGuest && !guestOk) {
    return res.status(403).json({ error: 'You are not in this room' });
  }
  if (room.bannedIds?.has(user.id) && !user.isAdmin) {
    return res.status(403).json({ error: 'Access denied' });
  }

  // Only allow opt-in playback remote if the caller currently has host controls in this room
  const canHost = !!(myViewer?.isHost || (!room.hostIsGuest && !user.isGuest && String(room.hostId) === String(user.id)) || (user.isAdmin && !user.isGuest));
  const allowRemote = !!(req.body?.allowRemote && canHost);

  const { token, expiresAt } = companion.createToken({ roomId: room.id, user, allowRemote });
  const origin = (process.env.APP_URL || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');
  const pairUrl = `${origin}/companion/pair/${token}`;
  try {
    const qrDataUrl = await QRCode.toDataURL(pairUrl, {
      width: 240,
      margin: 2,
      color: { dark: '#111111', light: '#ffffff' },
    });
    res.json({ url: pairUrl, qrDataUrl, expiresAt, allowRemote, canHost });
  } catch (err) {
    console.error('[Companion] QR generation error:', err.message);
    res.status(500).json({ error: 'Could not generate QR code' });
  }
});

// Scoped poster proxy for companion UI (only the room's active movie or active vote candidates)
app.get('/api/companion/poster/:roomId/:ratingKey', requireAnySession, async (req, res) => {
  const user = req.session.user;
  const { roomId, ratingKey } = req.params;
  if (!provider.isValidId(ratingKey)) return res.status(400).send('Invalid ratingKey');
  const room = getRoom(roomId);
  if (!room) return res.status(404).send('Room not found');
  if (user.isCompanion && user.companionRoomId !== room.id) return res.status(403).send('Forbidden');
  if (user.isGuest && !user.isCompanion && user.inviteToken !== room.inviteToken) return res.status(403).send('Forbidden');
  const allowedKey = String(room.movieKey || '') === String(ratingKey)
    || (room.vote?.candidates || []).some(c => String(c.ratingKey) === String(ratingKey));
  if (!allowedKey) return res.status(403).send('Forbidden');
  try {
    const img = await provider.getThumbStream(ratingKey, { width: 300, height: 450 });
    if (!img?.stream) return res.status(404).send('No thumbnail');
    res.setHeader('Content-Type', img.contentType || 'image/jpeg');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    img.stream.on('error', () => { if (!res.headersSent) res.status(502).end(); else res.end(); });
    req.on('close', () => img.stream.destroy());
    img.stream.pipe(res);
  } catch {
    res.status(404).send('Thumbnail not found');
  }
});

app.get('/companion/pair/:token', companionPairLimiter, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const payload = companion.consumeToken(req.params.token);
  if (!payload) return res.redirect('/companion/expired?reason=expired');
  const room = getRoom(payload.roomId);
  if (!room) return res.redirect('/companion/expired?reason=closed');
  if (room.bannedIds?.has(payload.userId)) return res.redirect('/companion/expired?reason=denied');

  req.session.regenerate(regenErr => {
    if (regenErr) return res.redirect('/companion/expired?reason=error');
    req.session.user = {
      id: payload.userId,
      name: payload.name,
      displayName: payload.displayName || undefined,
      picture: payload.picture || null,
      isGuest: !!payload.isGuest,
      isAdmin: false, // QR companion sessions never carry admin privileges
      isCompanion: true,
      companionRoomId: payload.roomId,
      companionAllowRemote: !!payload.allowRemote,
    };
    req.session.save(saveErr => {
      if (saveErr) return res.redirect('/companion/expired?reason=error');
      res.redirect(`/companion/${encodeURIComponent(payload.roomId)}`);
    });
  });
});

app.get('/companion/expired', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'public', 'companion.html'));
});

app.get('/companion/:roomId', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const user = req.session?.user;
  if (!user) return res.redirect('/companion/expired?reason=expired');
  if (user.isCompanion && user.companionRoomId !== req.params.roomId) {
    return res.redirect(`/companion/${encodeURIComponent(user.companionRoomId)}`);
  }
  res.sendFile(path.join(__dirname, 'public', 'companion.html'));
});

// Always mounted, so Live TV can be switched on from the admin settings without a restart (Plex only)
app.use('/api/livetv', requireAuth,
  (req, res, next) => (provider.type !== 'plex'
    ? res.status(404).json({ error: 'Live TV rooms are only supported with Plex' })
    : enabledRoomTypes.livetv ? next() : res.status(404).json({ error: 'Live TV is turned off' })),
  require('./routes/livetv'));

app.get('/api/me', (req, res) => {
    const user = req.session?.user || null;
    if (!user) return res.json({ user: null });
    const { plexToken, ...safeUser } = user;
    if (!user.isGuest) safeUser.displayName = users.touch(user).nickname || undefined;
    res.json({ user: safeUser });
});

app.post('/api/me/display-name', requirePlexAuth, (req, res) => {
  const name = sanitizeText((req.body?.name || '').trim().slice(0, 40));
  if (!name) return res.status(400).json({ error: 'Name required' });
  if (!wordfilter.isClean(name)) return res.status(400).json({ error: wordfilter.NAME_REFUSED });
  users.touch(req.session.user);
  users.setNickname(req.session.user.id, name);    // remembered across sign-ins
  req.session.user.displayName = name;
  req.session.save(err => {
    if (err) return res.status(500).json({ error: 'Session error' });
    res.json({ name });
  });
});

// The lobby page is served by the authed '/' route; direct hits on index.html must not bypass it.
app.get('/index.html', (req, res) => res.redirect('/'));
app.get('/admin.html', (req, res) => res.redirect('/admin'));
app.get('/admin-settings.html', (req, res) => res.redirect('/admin/settings'));
app.get('/admin-performance.html', (req, res) => res.redirect('/admin/performance'));
app.get('/companion.html', (req, res) => res.redirect('/companion/expired'));

app.use(express.static(path.join(__dirname, 'public'), {
  index: false,
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.css') || filePath.endsWith('.js')) {
      res.setHeader('Cache-Control', 'no-store');
    } else {
      res.setHeader('Cache-Control', 'no-cache');
    }
  }
}));

app.get('/', requireAuth, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.get('/admin', requireAdmin, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});

app.get('/admin/settings', requireAdmin, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'public', 'admin-settings.html'));
});

app.get('/admin/performance', requireAdmin, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, 'public', 'admin-performance.html'));
});

app.get('/watch/:roomId', (req, res, next) => {
  // Discord/Slack/Telegram crawlers don't have a session — intercept before requireAuth
  // and return a lightweight OG preview page so link unfurls work.
  if (embed.isCrawler(req.headers['user-agent'])) {
    res.setHeader('Cache-Control', 'no-cache');
    const room = getRoom(req.params.roomId);
    const origin = (process.env.APP_URL || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');
    const base = `${origin}/watch/${req.params.roomId}`;
    console.log(`[Embed] watch crawler ua="${String(req.headers['user-agent'] || '').slice(0, 60)}" room=${req.params.roomId} found=${!!room}`);
    return (room ? embed.forRoom(room, `${base}/preview.jpg?v=${encodeURIComponent(room.movieKey || '')}`, { invite: false }) : Promise.resolve(embed.expired()))
      .then(card => res.send(embed.page(card, base)), next);
  }
  requireAuth(req, res, () => {
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile(path.join(__dirname, 'public', 'watch.html'));
  });
});

// Info endpoint used by join.html and waiting.html to get roomId or scheduled info
app.get('/join/:inviteToken/info', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const token = req.params.inviteToken;

  // Check active rooms first
  const room = getRoomByInviteToken(token);
  if (room) return res.json({ roomId: room.id });

  // Check scheduled rooms
  const scheduled = scheduler.getByInviteToken(token);
  if (scheduled) {
    return res.json({
      scheduled:    true,
      scheduledFor: scheduled.scheduledFor,
      name:         scheduled.name,
      timezone:     scheduled.timezone,
      recurrence:   scheduled.recurrence || null,
      calendar:     { ics: `/join/${token}/event.ics`, google: googleCalendarUrl(scheduled) }
    });
  }

  res.status(404).json({ error: 'Invite expired or invalid' });
});

// Calendar file for a scheduled night — public like the invite link itself (the token is the secret)
app.get('/join/:inviteToken/event.ics', (req, res) => {
  const scheduled = scheduler.getByInviteToken(req.params.inviteToken);
  if (!scheduled) return res.status(404).send('Not found');
  res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="playdarr-watch-night.ics"');
  res.setHeader('Cache-Control', 'no-store');
  res.send(buildIcs(scheduled));
});

// Artwork for link previews (embed.js) — public like the links themselves; only ever the room's current title
app.get('/join/:inviteToken/preview.jpg', async (req, res) => {
  const room = getRoomByInviteToken(req.params.inviteToken);
  const key = room ? room.movieKey : scheduler.getByInviteToken(req.params.inviteToken)?.movieKey;
  if (!(key && await embed.sendArt(res, key))) res.status(404).send('No preview');
});
app.get('/watch/:roomId/preview.jpg', async (req, res) => {
  const key = getRoom(req.params.roomId)?.movieKey;
  if (!(key && await embed.sendArt(res, key))) res.status(404).send('No preview');
});

const joinHtmlTemplate    = fs.readFileSync(path.join(__dirname, 'public', 'join.html'), 'utf8');
const waitingHtmlTemplate = fs.readFileSync(path.join(__dirname, 'public', 'waiting.html'), 'utf8');

function buildInviteEmbed(req, token, room, scheduled, timeoutMs = 3000) {
  const origin = (process.env.APP_URL || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');
  const base = `${origin}/join/${token}`;
  const key = room ? room.movieKey : scheduled ? scheduled.movieKey : '';
  const img = `${base}/preview.jpg?v=${encodeURIComponent(key || '')}`;   // new title → new URL, so caches refresh
  const fallback = { siteName: 'Playdarr', title: room?.name || scheduled?.name || 'Playdarr', lines: ['Tap to join.'] };
  const work = room ? embed.forRoom(room, img) : scheduled ? embed.forScheduled(scheduled, img) : Promise.resolve(embed.expired());
  return Promise.race([
    work,
    new Promise(resolve => setTimeout(() => resolve(fallback), timeoutMs)),
  ]).catch(err => {
    console.warn('[Embed] preview failed:', err.message);
    return fallback;
  }).then(card => ({ card, base }));
}

// Invite link — public, no auth required
app.get('/join/:inviteToken', async (req, res) => {
  const token = req.params.inviteToken;
  const room  = getRoomByInviteToken(token);
  const scheduled = !room && scheduler.getByInviteToken(token);

  if (embed.isCrawler(req.headers['user-agent'])) {
    // no-cache (not no-store) keeps dynamic previews fresh without telling unfurlers to skip storing the card
    res.setHeader('Cache-Control', 'no-cache');
    console.log(`[Embed] join crawler ua="${String(req.headers['user-agent'] || '').slice(0, 60)}" token=${token} found=${!!room} scheduled=${!!scheduled}`);
    const { card, base } = await buildInviteEmbed(req, token, room, scheduled, 3000);
    return res.send(embed.page(card, base));
  }

  // Prevent proxies/CDNs from caching interactive join responses — room existence is dynamic
  res.setHeader('Cache-Control', 'no-store');
  console.log(`[Join] token=${token} found=${!!room}`);

  if (room) {
    // Active room exists
    if (req.session?.user && !req.session.user.isGuest) {
      req.session.user.inviteToken = token;
      return req.session.save(() => res.redirect(`/watch/${room.id}`));
    }
    // Inject Open Graph tags into join.html too so unfurlers that use a standard browser User-Agent still get a rich embed
    const { card, base } = await buildInviteEmbed(req, token, room, null, 800);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.send(embed.injectIntoHtml(joinHtmlTemplate, card, base));
  }

  // Check if it's a scheduled room not yet open
  if (scheduled) {
    // Pass data as query params so waiting.html can render immediately
    // without needing a separate async fetch for initial display
    if (!req.query.t) {
      const q = new URLSearchParams({
        n: scheduled.name,
        t: scheduled.scheduledFor,
        z: scheduled.timezone || 'UTC'
      });
      return res.redirect(`/join/${token}?${q}`);
    }
    const { card, base } = await buildInviteEmbed(req, token, null, scheduled, 800);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.send(embed.injectIntoHtml(waitingHtmlTemplate, card, base));
  }

  res.redirect('/?error=expired');
});

app.get('/login', (req, res) => {
  if (req.session?.user) return res.redirect('/');
  res.sendFile(path.join(__dirname, 'public', 'login.html'));
});

setupSync(io, enabledRoomTypes);
restorePersistentRooms();

notifier.init();
scheduler.init((scheduled) => {
  const room = createScheduledRoom(scheduled);
  console.log(`[Scheduler] Room "${room.name}" opened from schedule (roomId=${room.id})`);
  notifier.notify('schedule.started', notifier.scheduleData(scheduled), { schedule: scheduled });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, '0.0.0.0', () => console.log(`Playdarr running on port ${PORT}`));

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[Server] Received ${signal} — shutting down`);
  users.flush();
  liveRelay.stopAll();
  const forceExit = setTimeout(() => process.exit(0), 3000).unref();
  io.close(() => {
    server.close(() => { clearTimeout(forceExit); process.exit(0); });
  });
}
for (const sig of ['SIGTERM', 'SIGINT']) process.once(sig, () => shutdown(sig));
