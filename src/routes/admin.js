'use strict';

const express  = require('express');
const router   = express.Router();
const notifier = require('../notifier');
const users    = require('../users');
const alwaysOn = require('../always-on');
const sync     = require('../sync');
const settings = require('../settings');
const emojis   = require('../emojis');
const stream   = require('./stream');
const provider = require('../providers');
const metrics  = require('../metrics');
const pkg      = require('../../package.json');
const { onlineUserIds } = sync;
const { sanitizeText } = require('../sanitize');
const wordfilter = require('../wordfilter');

// Mounted at /api/admin behind requireAdmin (the Plex server owner) in server.js.

// Webhook form options + current webhooks
router.get('/webhooks', (req, res) => {
  res.json({
    webhooks: notifier.list(),
    events: notifier.EVENTS,
    types: notifier.TYPES,
    leads: notifier.LEADS,
  });
});

function guard(fn) {
  return (req, res) => {
    try { fn(req, res); } catch (err) { res.status(400).json({ error: err.message }); }
  };
}

router.post('/webhooks', guard((req, res) => {
  const webhook = notifier.create(req.body || {});
  console.log(`[Admin] ${req.session.user.name} added webhook "${webhook.name}" (${webhook.type})`);
  res.status(201).json({ webhook });
}));

router.put('/webhooks/:id', guard((req, res) => {
  const webhook = notifier.update(req.params.id, req.body || {});
  if (!webhook) return res.status(404).json({ error: 'Webhook not found' });
  console.log(`[Admin] ${req.session.user.name} updated webhook "${webhook.name}"`);
  res.json({ webhook });
}));

router.delete('/webhooks/:id', (req, res) => {
  const hook = notifier.get(req.params.id);
  if (!hook || !notifier.remove(req.params.id)) return res.status(404).json({ error: 'Webhook not found' });
  console.log(`[Admin] ${req.session.user.name} deleted webhook "${hook.name}"`);
  res.json({ ok: true });
});

router.post('/webhooks/:id/test', async (req, res) => {
  const status = await notifier.test(req.params.id);
  if (!status) return res.status(404).json({ error: 'Webhook not found' });
  res.json({ status });
});

// Everyone who has signed in with Plex, with the nickname they chose (most recently seen first)
router.get('/users', (req, res) => {
  const online = onlineUserIds();
  res.json({ users: users.list().map(u => ({ ...u, online: online.has(u.id) })) });
});

// Clear a nickname (e.g. an inappropriate one). They can set a new one. Applies at once wherever they're connected.
router.delete('/users/:id/nickname', (req, res) => {
  const u = users.setNickname(req.params.id, null);
  if (!u) return res.status(404).json({ error: 'User not found' });
  console.log(`[Admin] ${req.session.user.name} cleared the nickname of ${u.name}`);
  sync.applyRename(u.id, null);
  res.json({ ok: true });
});

// Rename someone (sets their nickname). They can still change it themselves later.
router.put('/users/:id/nickname', (req, res) => {
  const name = sanitizeText(String(req.body?.name || '').trim().slice(0, 40));
  if (!name) return res.status(400).json({ error: 'Enter a name' });
  if (!wordfilter.isClean(name)) return res.status(400).json({ error: wordfilter.NAME_REFUSED });
  const u = users.setNickname(req.params.id, name);
  if (!u) return res.status(404).json({ error: 'User not found' });
  console.log(`[Admin] ${req.session.user.name} renamed ${u.name} → ${name}`);
  sync.applyRename(u.id, name);
  res.json({ ok: true, nickname: name });
});

// ── Settings: the friendly, editable view of the server's configuration ──
// Never exposes variable names or secret values; anything defined in .env is reported as locked.
router.get('/settings', (req, res) => {
  res.json({ groups: settings.list() });
});

function settingResult(req, res, fn, verb) {
  try {
    const item = fn();
    console.log(`[Admin] ${req.session.user.name} ${verb} setting "${item.label}"${item.value !== undefined && item.type !== 'secret' ? ` → ${JSON.stringify(item.value)}` : ''}`);
    res.json({ setting: item });
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message });
  }
}
router.put('/settings/:id', (req, res) => settingResult(req, res, () => settings.set(req.params.id, req.body?.value), 'changed'));
router.delete('/settings/:id', (req, res) => settingResult(req, res, () => settings.reset(req.params.id), 'reset'));

// ── Always-on rooms: rooms the owner pins open (they reset, rather than close, when empty) ──
const baseUrl = () => (process.env.APP_URL || '').replace(/\/$/, '');

function alwaysOnView(def) {
  const room = sync.getPersistentRoom(def.id);
  return {
    id: def.id, name: def.name, roomType: def.roomType, channel: def.channel, channels: alwaysOn.channelsOf(def),
    inviteUrl: `${baseUrl()}/join/${def.inviteToken}`,
    createdBy: def.createdBy, createdAt: def.createdAt,
    open: !!room,                                            // false when the room type is currently turned off
    roomId: room ? room.id : null,
    viewers: room ? room.viewers.size : 0,
    hostName: room && !room.awaitingHost ? room.hostName : null,
    onChannel: room ? (room.liveTvChannels.length > 1 ? room.liveTvChannels.map(c => c.channel).join(' + ') : room.liveTvChannel) : null,
  };
}

router.get('/always-on', (req, res) => {
  res.json({ rooms: alwaysOn.list().map(alwaysOnView), enabledRoomTypes: sync.enabledRoomTypes() });
});

router.post('/always-on', async (req, res) => {
  const { name, roomType, channel, channels } = req.body || {};
  if (!['livetv', 'movie', 'tv'].includes(roomType) || !sync.enabledRoomTypes()[roomType]) {
    return res.status(400).json({ error: 'That room type is not available' });
  }
  const cleanName = sanitizeText(String(name || '').trim().slice(0, 60));
  if (!cleanName) return res.status(400).json({ error: 'Name is required' });

  // Pinned Live TV channels: one, or several for split view (each looked up in the guide)
  const wanted = [...new Set((Array.isArray(channels) ? channels : (channel ? [channel] : [])).map(String))];
  if (wanted.length > 4) return res.status(400).json({ error: 'At most 4 channels' });
  const picked = [];
  if (roomType === 'livetv' && wanted.length) {
    let guide;
    try { guide = (await require('../livetv-manager').getGuide()).channels; }
    catch { return res.status(502).json({ error: 'Could not read the channel guide' }); }
    for (const num of wanted) {
      const found = guide.find(c => c.number === num);
      if (!found) return res.status(400).json({ error: `Unknown channel ${num}` });
      picked.push({ channel: found.number, channelTitle: found.title, channelId: found.channelId });
    }
  }
  const ch = picked[0] || null;

  const def = alwaysOn.add({ name: cleanName, roomType, channels: picked, createdBy: req.session.user.name });
  sync.createPersistentRoom(def);
  console.log(`[Admin] ${req.session.user.name} created always-on room "${def.name}" (${def.roomType}${ch ? ', ' + picked.map(c => c.channel).join(' + ') : ''})`);
  res.status(201).json({ room: alwaysOnView(def) });
});

router.delete('/always-on/:id', (req, res) => {
  const def = alwaysOn.get(req.params.id);
  if (!def) return res.status(404).json({ error: 'Always-on room not found' });
  sync.removePersistentRoom(def.id);
  alwaysOn.remove(def.id);
  console.log(`[Admin] ${req.session.user.name} removed always-on room "${def.name}"`);
  res.json({ ok: true });
});

// ── Live server health ─────────────────────────────────────
router.get('/health', (req, res) => {
  const mem = process.memoryUsage();
  res.json({
    server: {
      provider: provider.type,
      providerName: provider.name,
      version: pkg.version,
      node: process.version,
      uptimeSec: Math.floor(process.uptime()),
      rssBytes: mem.rss,
      heapUsedBytes: mem.heapUsed,
    },
    stream: stream.getStats(),
    ...sync.getHealthSnapshot(),
  });
});

// ── Performance dashboard metrics (/admin/performance) ──────
let transcodeCache = { at: 0, list: [] };
async function cachedTranscodes() {
  if (Date.now() - transcodeCache.at < 3000) return transcodeCache.list;
  const list = typeof provider.getTranscodeSessions === 'function'
    ? await provider.getTranscodeSessions().catch(() => [])
    : [];
  transcodeCache = { at: Date.now(), list };
  return list;
}

router.get('/metrics', async (req, res) => {
  const transcodes = await cachedTranscodes();
  res.json({
    ...metrics.snapshot(),
    server: {
      provider: provider.type,
      providerName: provider.name,
      version: pkg.version,
      node: process.version,
    },
    stream: stream.getStats(),
    health: sync.getHealthSnapshot(),
    transcodes,
  });
});

// ── Custom emojis & reactions (server-wide) ────────────────
router.get('/emojis', (req, res) => {
  res.json(emojis.publicList());
});

router.post('/emojis/unicode', (req, res) => {
  try {
    const emoji = emojis.addUnicode({
      name: req.body?.name,
      char: req.body?.char,
      reaction: req.body?.reaction !== false,
      createdBy: req.session.user.name,
    });
    sync.broadcastEmojis();
    console.log(`[Admin] ${req.session.user.name} added custom emoji :${emoji.name}: (${emoji.char})`);
    res.status(201).json({ emoji });
  } catch (err) {
    res.status(err.status || 400).json({ error: err.userMessage || err.message });
  }
});

router.post('/emojis/image', express.raw({ type: () => true, limit: emojis.MAX_BYTES }), async (req, res) => {
  try {
    const emoji = await emojis.addImage({
      name: req.query.name,
      buffer: req.body,
      reaction: req.query.reaction !== '0' && req.query.reaction !== 'false',
      createdBy: req.session.user.name,
    });
    sync.broadcastEmojis();
    console.log(`[Admin] ${req.session.user.name} uploaded custom emoji :${emoji.name}:`);
    res.status(201).json({ emoji });
  } catch (err) {
    if (!err.userMessage) console.warn('[Emojis] upload failed:', err.message);
    res.status(err.status || 400).json({ error: err.userMessage || 'Could not save emoji image.' });
  }
});

router.put('/emojis/:id', (req, res) => {
  const emoji = emojis.update(req.params.id, { reaction: req.body?.reaction });
  if (!emoji) return res.status(404).json({ error: 'Emoji not found' });
  sync.broadcastEmojis();
  console.log(`[Admin] ${req.session.user.name} ${emoji.reaction ? 'enabled' : 'disabled'} reaction bar for :${emoji.name}:`);
  res.json({ emoji });
});

router.delete('/emojis/:id', (req, res) => {
  const removed = emojis.remove(req.params.id);
  if (!removed) return res.status(404).json({ error: 'Emoji not found' });
  sync.broadcastEmojis();
  console.log(`[Admin] ${req.session.user.name} deleted custom emoji :${removed.name}:`);
  res.json({ ok: true });
});

router.use((err, req, res, next) => {
  if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'Emoji images must be 2 MB or smaller.' });
  next(err);
});

module.exports = router;
