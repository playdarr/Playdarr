'use strict';

const socket = io();

// Escapes for text *and* attribute values (quotes included)
const esc = (s = '') => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const $ = id => document.getElementById(id);

async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

const LEAD_LABEL = m => m >= 1440 ? '1 day' : m >= 60 ? `${m / 60} hour${m > 60 ? 's' : ''}` : `${m} min`;
const TYPE_LABEL = { discord: 'Discord', generic: 'Generic JSON' };

// ── Server health ──────────────────────────────────────────
function fmtBytes(b) {
  if (!b) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0, n = b;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n >= 10 || i === 0 ? Math.round(n) : n.toFixed(1)} ${u[i]}`;
}
function fmtUptime(sec) {
  const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60);
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  return `${m}m ${sec % 60}s`;
}
function fmtDvr(sec) {
  const m = Math.floor(sec / 60), s = sec % 60;
  return m ? `${m}m ${String(s).padStart(2, '0')}s` : `${s}s`;
}
const ENC_LABEL = { vaapi: 'VAAPI GPU', x264: 'x264 CPU', custom: 'Custom enc', plex: 'Plex DVR' };

async function loadHealth() {
  try {
    const h = await api('GET', '/api/admin/health');
    const tunerClass = h.liveTv.inUse >= h.liveTv.max && h.liveTv.max > 0 ? 'warn' : (h.liveTv.inUse > 0 ? 'ok' : '');
    const bufClass = h.totals.buffering > 0 ? 'warn' : (h.totals.viewers > 0 ? 'ok' : '');
    const isPlex = !h.server.provider || h.server.provider === 'plex';
    const liveSub = !isPlex ? 'Live TV rooms are only supported with Plex'
      : !h.liveTv.enabled ? 'Live TV turned off'
      : h.liveTv.hdhrEnabled
        ? (h.liveTv.vaapiDevice ? `HDHR · ${h.liveTv.vaapiDevice}` : (h.liveTv.vaapiRequested ? 'HDHR · VAAPI unavailable (x264)' : 'HDHR · x264 CPU'))
        : 'Plex DVR source';

    $('health-cards').innerHTML = `
      <div class="health-card">
        <div class="health-label">Rooms &amp; Viewers</div>
        <div class="health-val ${bufClass}">${h.totals.rooms} room${h.totals.rooms === 1 ? '' : 's'} · ${h.totals.viewers} watching</div>
        <div class="health-sub">${h.totals.buffering ? `${h.totals.buffering} buffering` : `${h.totals.sockets} active socket${h.totals.sockets === 1 ? '' : 's'}`}</div>
      </div>
      <div class="health-card">
        <div class="health-label">Live TV Tuners</div>
        <div class="health-val ${tunerClass}">${!isPlex ? 'Plex only' : (h.liveTv.enabled ? `${h.liveTv.inUse} / ${h.liveTv.max}` : 'Off')}</div>
        <div class="health-sub">${esc(liveSub)}</div>
      </div>
      <div class="health-card">
        <div class="health-label">DVR Disk</div>
        <div class="health-val">${esc(fmtBytes(h.liveTv.dvrDiskBytes))}</div>
        <div class="health-sub">${isPlex ? 'Rolling 1 h buffer across Live TV rooms' : 'Live TV is Plex only'}</div>
      </div>
      <div class="health-card">
        <div class="health-label">${esc(h.server.providerName || 'Plex')} Transcodes</div>
        <div class="health-val">${h.stream.activeTranscodes} active</div>
        <div class="health-sub">${h.stream.cachedManifests} cached manifest${h.stream.cachedManifests === 1 ? '' : 's'}</div>
      </div>
      <div class="health-card">
        <div class="health-label">Server</div>
        <div class="health-val">Up ${esc(fmtUptime(h.server.uptimeSec))}</div>
        <div class="health-sub">${esc(h.server.providerName || 'Plex')} · RSS ${esc(fmtBytes(h.server.rssBytes))} · v${esc(h.server.version)}</div>
      </div>`;

    const active = h.rooms.filter(r => r.viewerCount > 0 || (r.liveTv && r.liveTv.slots > 0));
    if (!active.length) {
      $('health-rooms').innerHTML = '';
      return;
    }
    $('health-rooms').innerHTML = active.map(r => {
      const encBadge = r.liveTv?.encoder
        ? ` <span class="sched-badge health-enc-${esc(r.liveTv.encoder)}">${esc(ENC_LABEL[r.liveTv.encoder] || r.liveTv.encoder)}</span>`
        : '';
      const liveMeta = r.liveTv && r.liveTv.slots
        ? ` · ${r.liveTv.slots} tuner${r.liveTv.slots === 1 ? '' : 's'} · DVR ${fmtDvr(r.liveTv.dvrSec)} (${fmtBytes(r.liveTv.diskBytes)})${r.liveTv.layout ? ` · ${r.liveTv.layout}` : ''}${r.liveTv.failures ? ` · ${r.liveTv.failures} restart${r.liveTv.failures === 1 ? '' : 's'}` : ''}`
        : '';
      const viewerPills = r.viewers.map(v => {
        const cls = v.buffering ? 'bad' : (v.drift == null ? '' : Math.abs(v.drift) > 2 ? 'bad' : Math.abs(v.drift) > 0.5 ? 'warn' : 'ok');
        const tag = v.buffering ? 'buffering' : (v.drift != null ? `${v.drift >= 0 ? '+' : ''}${v.drift.toFixed(1)}s` : (r.playing ? 'syncing' : 'paused'));
        return `<span class="admin-chip health-viewer ${cls}">${esc(v.name)}${v.isHost ? ' 👑' : ''} <code>${esc(tag)}</code></span>`;
      }).join('');
      return `
        <div class="admin-row health-room-row">
          <div class="admin-row-main">
            <div class="admin-row-title">${esc(r.name)} <span class="sched-badge">${esc(r.roomType)}</span>${encBadge}</div>
            <div class="admin-row-sub">${r.playing ? '▶ Playing' : '⏸ Paused'}${r.title ? ` · ${esc(r.title)}` : ''}${esc(liveMeta)}</div>
            ${viewerPills ? `<div class="admin-chips">${viewerPills}</div>` : ''}
          </div>
        </div>`;
    }).join('');
  } catch (err) {
    $('health-cards').innerHTML = `<div class="loading">${esc(err.message)}</div>`;
  }
}
$('health-refresh-btn').addEventListener('click', loadHealth);

// ── Custom emojis & reactions ──────────────────────────────
let emojiData = { defaults: [], custom: [], max: 60 };

async function loadEmojis() {
  try {
    emojiData = await api('GET', '/api/admin/emojis');
    renderEmojis();
  } catch (err) {
    $('emoji-list').innerHTML = `<div class="loading">${esc(err.message)}</div>`;
  }
}

function renderEmojis() {
  $('emoji-defaults').innerHTML = `Built-in reactions: ${emojiData.defaults.map(e => `<span class="emoji-def-pill">${esc(e)}</span>`).join('')} <span class="emoji-count-note">${emojiData.custom.length} / ${emojiData.max} custom</span>`;
  if (!emojiData.custom.length) {
    $('emoji-list').innerHTML = '<div class="loading">No custom emojis yet — add an image or Unicode emoji above.</div>';
    return;
  }
  $('emoji-list').innerHTML = emojiData.custom.map(e => `
    <div class="emoji-admin-card">
      <div class="emoji-admin-art">
        ${e.kind === 'image' ? `<img src="${esc(e.url)}" alt=":${esc(e.name)}:">` : `<span>${esc(e.char)}</span>`}
      </div>
      <div class="emoji-admin-meta">
        <div class="emoji-admin-name">:${esc(e.name)}:</div>
        <div class="emoji-admin-sub">${e.kind === 'image' ? 'image' : 'unicode'} · ${e.reaction ? 'in reaction bar' : 'chat only'}</div>
      </div>
      <div class="emoji-admin-actions">
        <button type="button" class="btn-copy" data-eact="toggle" data-id="${esc(e.id)}" data-on="${e.reaction ? '1' : '0'}" title="Toggle in video & chat reaction bar">${e.reaction ? '★ Reaction' : '☆ Chat only'}</button>
        <button type="button" class="btn-kick" data-eact="delete" data-id="${esc(e.id)}" data-name="${esc(e.name)}">Delete</button>
      </div>
    </div>`).join('');
}

function syncEmojiForm() {
  const isImg = $('emoji-kind').value === 'image';
  $('emoji-file-wrap').style.display = isImg ? 'flex' : 'none';
  $('emoji-char-wrap').style.display = isImg ? 'none' : 'flex';
  $('emoji-file').required = isImg;
  $('emoji-char').required = !isImg;
}
$('emoji-kind').addEventListener('change', syncEmojiForm);

let emojiPreviewUrl = null;
$('emoji-file').addEventListener('change', () => {
  if (emojiPreviewUrl) { URL.revokeObjectURL(emojiPreviewUrl); emojiPreviewUrl = null; }
  const file = $('emoji-file').files?.[0];
  const img = $('emoji-preview');
  if (!file) { img.style.display = 'none'; return; }
  emojiPreviewUrl = URL.createObjectURL(file);
  img.src = emojiPreviewUrl;
  img.style.display = 'block';
  // Suggest a shortcode name from the filename if empty
  if (!$('emoji-name').value.trim()) {
    const base = file.name.replace(/\.[^.]+$/, '').toLowerCase().replace(/[^a-z0-9_-]+/g, '_').replace(/^[^a-z0-9]+/, '').slice(0, 24);
    if (base.length >= 2) $('emoji-name').value = base;
  }
});

$('emoji-add-btn').addEventListener('click', () => {
  $('emoji-form').style.display = 'block';
  $('emoji-form').reset();
  $('emoji-reaction').checked = true;
  $('emoji-preview').style.display = 'none';
  $('emoji-error').style.display = 'none';
  syncEmojiForm();
  $('emoji-name').focus();
});
$('emoji-cancel').addEventListener('click', () => { $('emoji-form').style.display = 'none'; });

$('emoji-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('emoji-error').style.display = 'none';
  const btn = $('emoji-submit');
  btn.disabled = true;
  try {
    const kind = $('emoji-kind').value;
    const name = $('emoji-name').value.trim();
    const reaction = $('emoji-reaction').checked;
    if (kind === 'unicode') {
      await api('POST', '/api/admin/emojis/unicode', { name, char: $('emoji-char').value.trim(), reaction });
    } else {
      const file = $('emoji-file').files?.[0];
      if (!file) throw new Error('Choose an image file to upload.');
      const q = new URLSearchParams({ name, reaction: reaction ? '1' : '0' });
      const res = await fetch(`/api/admin/emojis/image?${q}`, {
        method: 'POST',
        headers: { 'Content-Type': file.type || 'application/octet-stream' },
        body: file,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Upload failed (${res.status})`);
    }
    $('emoji-form').style.display = 'none';
    loadEmojis();
  } catch (err) {
    $('emoji-error').textContent = err.message;
    $('emoji-error').style.display = 'block';
  } finally {
    btn.disabled = false;
  }
});

$('emoji-list').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-eact]');
  if (!btn) return;
  try {
    if (btn.dataset.eact === 'toggle') {
      await api('PUT', `/api/admin/emojis/${encodeURIComponent(btn.dataset.id)}`, { reaction: btn.dataset.on !== '1' });
      loadEmojis();
    } else if (btn.dataset.eact === 'delete') {
      if (!confirm(`Delete custom emoji :${btn.dataset.name}:?`)) return;
      await api('DELETE', `/api/admin/emojis/${encodeURIComponent(btn.dataset.id)}`);
      loadEmojis();
    }
  } catch (err) { alert(err.message); }
});

// ── Webhooks ───────────────────────────────────────────────
let meta = { events: {}, types: [], leads: [] };
let webhooks = [];

async function loadWebhooks() {
  try {
    const data = await api('GET', '/api/admin/webhooks');
    meta = data;
    webhooks = data.webhooks;
    fillFormOptions();
    renderWebhooks();
  } catch (err) {
    $('wh-list').innerHTML = `<div class="loading">${esc(err.message)}</div>`;
  }
}

function fillFormOptions() {
  $('wh-type').innerHTML = meta.types.map(t => `<option value="${t}">${esc(TYPE_LABEL[t] || t)}</option>`).join('');
  $('wh-lead').innerHTML = meta.leads.map(m => `<option value="${m}">${LEAD_LABEL(m)} before</option>`).join('');
  $('wh-events').innerHTML = Object.entries(meta.events).map(([key, label]) =>
    `<label class="admin-inline"><input type="checkbox" data-event="${esc(key)}"> ${esc(label)}</label>`).join('');
}

function renderWebhooks() {
  if (!webhooks.length) {
    $('wh-list').innerHTML = '<div class="loading">No webhooks yet — add one to post to Discord.</div>';
    return;
  }
  $('wh-list').innerHTML = webhooks.map(h => {
    const st = h.lastStatus;
    const status = st
      ? `<span class="admin-status ${st.ok ? 'ok' : 'bad'}">${st.ok ? '✓' : '✕'} ${esc(st.message)} · ${new Date(st.at).toLocaleString()}</span>`
      : '<span class="admin-status">not used yet</span>';
    return `
      <div class="admin-row${h.enabled ? '' : ' disabled'}">
        <div class="admin-row-main">
          <div class="admin-row-title">${esc(h.name)} <span class="sched-badge">${esc(TYPE_LABEL[h.type] || h.type)}</span>${h.enabled ? '' : ' <span class="sched-badge">disabled</span>'}</div>
          <div class="admin-row-sub">${esc(h.urlHint)}</div>
          <div class="admin-row-sub">${h.events.length ? h.events.map(e => esc(meta.events[e] || e)).join(' · ') : 'no events selected'}${h.events.includes('schedule.reminder') ? ` · reminder ${LEAD_LABEL(h.leadMinutes)} before` : ''}</div>
          <div class="admin-row-sub">${status}</div>
        </div>
        <div class="admin-row-actions">
          <button class="btn-copy" data-act="test" data-id="${esc(h.id)}">Send test</button>
          <button class="btn-copy" data-act="edit" data-id="${esc(h.id)}">Edit</button>
          <button class="btn-kick" data-act="delete" data-id="${esc(h.id)}">Delete</button>
        </div>
      </div>`;
  }).join('');
}

function openForm(h) {
  $('wh-form').style.display = 'block';
  $('wh-id').value      = h ? h.id : '';
  $('wh-name').value    = h ? h.name : '';
  $('wh-type').value    = h ? h.type : 'discord';
  $('wh-url').value     = '';
  $('wh-url').required  = !h;
  $('wh-url-note').textContent = h ? `Leave blank to keep the current URL (${h.urlHint}).` : 'Treat this URL like a password — anyone with it can post to the channel.';
  $('wh-lead').value    = h ? h.leadMinutes : 15;
  $('wh-enabled').checked = h ? h.enabled : true;
  const events = new Set(h ? h.events : ['schedule.created', 'schedule.reminder']);
  $('wh-events').querySelectorAll('input').forEach(cb => { cb.checked = events.has(cb.dataset.event); });
  $('wh-error').style.display = 'none';
  $('wh-name').focus();
  $('wh-form').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}
const closeForm = () => { $('wh-form').style.display = 'none'; };

$('wh-add-btn').addEventListener('click', () => openForm(null));
$('wh-cancel').addEventListener('click', closeForm);

$('wh-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const id = $('wh-id').value;
  const body = {
    name: $('wh-name').value, type: $('wh-type').value,
    events: [...$('wh-events').querySelectorAll('input:checked')].map(cb => cb.dataset.event),
    leadMinutes: $('wh-lead').value, enabled: $('wh-enabled').checked,
  };
  if ($('wh-url').value.trim()) body.url = $('wh-url').value.trim();
  try {
    await (id ? api('PUT', `/api/admin/webhooks/${id}`, body) : api('POST', '/api/admin/webhooks', body));
    closeForm();
    loadWebhooks();
  } catch (err) {
    $('wh-error').textContent = err.message;
    $('wh-error').style.display = 'block';
  }
});

$('wh-list').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const h = webhooks.find(w => w.id === btn.dataset.id);
  if (!h) return;
  if (btn.dataset.act === 'edit') return openForm(h);
  if (btn.dataset.act === 'delete') {
    if (!confirm(`Delete webhook "${h.name}"?`)) return;
    await api('DELETE', `/api/admin/webhooks/${h.id}`).catch(err => alert(err.message));
    return loadWebhooks();
  }
  if (btn.dataset.act === 'test') {
    btn.disabled = true; btn.textContent = 'Sending…';
    try {
      const { status } = await api('POST', `/api/admin/webhooks/${h.id}/test`);
      alert(status.ok ? 'Test message sent.' : `Delivery failed: ${status.message}`);
    } catch (err) { alert(err.message); }
    loadWebhooks();
  }
});

// ── Live rooms (the owner's sockets get the detailed room list) ──
socket.on('room-list', (rooms) => {
  if (!rooms.length) { $('rooms-list').innerHTML = '<div class="loading">No rooms are open.</div>'; return; }
  $('rooms-list').innerHTML = rooms.map(r => `
    <div class="admin-row">
      <div class="admin-row-main">
        <div class="admin-row-title">${esc(r.name)} <span class="sched-badge">${esc(r.roomType)}</span>${r.alwaysOn ? ' <span class="sched-badge always-on-badge">always on</span>' : ''}</div>
        <div class="admin-row-sub">${r.alwaysOn && !r.viewerCount ? 'empty — waiting for someone to arrive' : `hosted by ${esc(r.hostName)}`}${r.movieTitle ? ` · ${esc(r.movieTitle)}` : ''}${r.alwaysOn && !r.viewerCount ? '' : ` · ${r.viewerCount} watching`}</div>
        <div class="admin-chips">
          ${(r.viewers || []).map(v => `
            <span class="admin-chip">${esc(v.name)}${v.isHost ? ' 👑' : ''}${v.isGuest ? ' <em>guest</em>' : ''}${v.isHost || v.isAdmin ? '' : ` <button class="chip-x" data-kick="${esc(v.socketId)}" title="Kick and block from this room">✕</button>`}</span>`).join('')}
        </div>
      </div>
      <div class="admin-row-actions">
        <a class="btn-copy" href="/watch/${esc(r.id)}" style="text-decoration:none">Open</a>
        <button class="btn-kick" data-close="${esc(r.id)}" data-name="${esc(r.name)}"${r.alwaysOn ? ' title="Sends everyone out; the room stays open and resets"' : ''}>${r.alwaysOn ? 'Eject everyone' : 'Close room'}</button>
      </div>
    </div>`).join('');
});

$('rooms-list').addEventListener('click', (e) => {
  const kick = e.target.closest('[data-kick]');
  if (kick && confirm('Kick this viewer and block them from rejoining the room?')) socket.emit('admin-kick', { targetSocketId: kick.dataset.kick });
  const close = e.target.closest('[data-close]');
  if (close && confirm(`${close.textContent.trim() === 'Eject everyone' ? 'Send everyone out of' : 'Close'} "${close.dataset.name}"?`)) socket.emit('admin-close-room', { roomId: close.dataset.close });
});
socket.on('error-msg', msg => alert(msg));

// ── Always-on rooms ────────────────────────────────────────
const AO_TYPES = { livetv: '📡 Live TV', movie: '🎬 Movie', tv: '📺 TV show' };
let alwaysOn = [];
let guideLoaded = false;

async function loadAlwaysOn() {
  try {
    const data = await api('GET', '/api/admin/always-on');
    alwaysOn = data.rooms;
    $('ao-type').innerHTML = Object.entries(AO_TYPES)
      .filter(([t]) => data.enabledRoomTypes[t])
      .map(([t, label]) => `<option value="${t}">${label}</option>`).join('');
    renderAlwaysOn();
  } catch (err) {
    $('ao-list').innerHTML = `<div class="loading">${esc(err.message)}</div>`;
  }
}

function renderAlwaysOn() {
  if (!alwaysOn.length) { $('ao-list').innerHTML = '<div class="loading">No always-on rooms. Add one to keep a room open permanently.</div>'; return; }
  $('ao-list').innerHTML = alwaysOn.map(r => {
    const pinned = r.channels && r.channels.length ? r.channels : (r.channel ? [r.channel] : []);
    const where = pinned.length ? pinned.map(c => `${c.channel} ${c.channelTitle}`).join(' + ') + (pinned.length > 1 ? ' (split view)' : '')
      : (r.roomType === 'livetv' ? 'pick a channel in the room' : '');
    const status = !r.open ? 'Not open — that room type is turned off in .env'
      : r.viewers ? `${esc(r.hostName || 'someone')} hosting · ${r.viewers} watching${r.onChannel ? ` · on ${esc(r.onChannel)}` : ''}`
      : (r.roomType === 'livetv' ? 'Empty — tunes when someone arrives' : 'Empty — waiting for someone to arrive');
    return `
      <div class="admin-row">
        <div class="admin-row-main">
          <div class="admin-row-title">${esc(r.name)} <span class="sched-badge">${esc(AO_TYPES[r.roomType] || r.roomType)}</span></div>
          <div class="admin-row-sub">${where ? esc(where) + ' · ' : ''}${status}</div>
        </div>
        <div class="admin-row-actions">
          ${r.roomId ? `<a class="btn-copy" href="/watch/${esc(r.roomId)}" style="text-decoration:none">Open</a>` : ''}
          <button class="btn-copy" data-ao="copy" data-url="${esc(r.inviteUrl)}">Copy link</button>
          <button class="btn-kick" data-ao="remove" data-id="${esc(r.id)}" data-name="${esc(r.name)}">Remove</button>
        </div>
      </div>`;
  }).join('');
}

// Pinned channels: the first select, plus up to AO_SPLIT_MAX - 1 more for split view (each extra one has a ✕)
const AO_SPLIT_MAX = 4;
let channelOptions = '';
async function fillChannels() {
  if (guideLoaded) return;
  $('ao-channel').innerHTML = '<option value="">Loading channels…</option>';
  try {
    const { channels = [] } = await api('GET', '/api/livetv/guide');
    channels.sort((a, b) => parseFloat(a.number) - parseFloat(b.number));
    channelOptions = channels.map(c => `<option value="${esc(c.number)}">${esc(c.number)} ${esc(c.title || '')}</option>`).join('');
    $('ao-channel').innerHTML = '<option value="">No channel — pick one when joining</option>' + channelOptions;
    guideLoaded = true;
  } catch {
    $('ao-channel').innerHTML = '<option value="">Channel guide unavailable</option>';
  }
  syncSplitButton();
}

const extraChannelSelects = () => [...$('ao-extra').querySelectorAll('select')];
function syncSplitButton() {
  const count = 1 + extraChannelSelects().length;
  $('ao-add-channel').style.display = guideLoaded && $('ao-channel').value && count < AO_SPLIT_MAX ? 'inline-block' : 'none';
}
$('ao-channel').addEventListener('change', () => {
  if (!$('ao-channel').value) $('ao-extra').innerHTML = '';   // no first channel → no split either
  syncSplitButton();
});
$('ao-add-channel').addEventListener('click', () => {
  const row = document.createElement('span');
  row.className = 'ao-extra-row';
  row.innerHTML = `<select class="filter-select">${channelOptions}</select><button type="button" class="ao-remove-channel" title="Remove this channel">✕</button>`;
  row.querySelector('button').addEventListener('click', () => { row.remove(); syncSplitButton(); });
  $('ao-extra').appendChild(row);
  syncSplitButton();
});

function syncAoForm() {
  const live = $('ao-type').value === 'livetv';
  $('ao-channel-wrap').style.display = live ? 'flex' : 'none';
  if (live) fillChannels();
}

$('ao-add-btn').addEventListener('click', () => {
  $('ao-form').style.display = 'block';
  $('ao-name').value = ''; $('ao-error').style.display = 'none';
  $('ao-extra').innerHTML = ''; $('ao-channel').value = '';
  syncAoForm();
  $('ao-name').focus();
});
$('ao-cancel').addEventListener('click', () => { $('ao-form').style.display = 'none'; });
$('ao-type').addEventListener('change', syncAoForm);

$('ao-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const body = { name: $('ao-name').value, roomType: $('ao-type').value };
  if (body.roomType === 'livetv' && $('ao-channel').value) {
    body.channels = [...new Set([$('ao-channel').value, ...extraChannelSelects().map(s => s.value)].filter(Boolean))];
  }
  try {
    await api('POST', '/api/admin/always-on', body);
    $('ao-form').style.display = 'none';
    loadAlwaysOn();
  } catch (err) {
    $('ao-error').textContent = err.message;
    $('ao-error').style.display = 'block';
  }
});

$('ao-list').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-ao]');
  if (!btn) return;
  if (btn.dataset.ao === 'copy') {
    await navigator.clipboard.writeText(btn.dataset.url).catch(() => {});
    btn.textContent = 'Copied!'; setTimeout(() => { btn.textContent = 'Copy link'; }, 1500);
    return;
  }
  if (!confirm(`Remove "${btn.dataset.name}"? It closes now (everyone in it is sent to the lobby) and won't come back.`)) return;
  try { await api('DELETE', `/api/admin/always-on/${btn.dataset.id}`); loadAlwaysOn(); }
  catch (err) { alert(err.message); }
});

// ── People ─────────────────────────────────────────────────
let people = [];

function ago(iso) {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 90) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  const d = Math.round(s / 86400);
  return d < 60 ? `${d} d ago` : new Date(iso).toLocaleDateString();
}

function renderPeople() {
  const q = $('people-search').value.trim().toLowerCase();
  const list = people.filter(p => !q || `${p.name} ${p.nickname || ''}`.toLowerCase().includes(q));
  if (!people.length) { $('people-list').innerHTML = '<div class="loading">Nobody has signed in yet.</div>'; return; }
  if (!list.length)   { $('people-list').innerHTML = '<div class="loading">No one matches that search.</div>'; return; }
  $('people-list').innerHTML = list.map(p => `
    <div class="admin-row">
      ${p.picture ? `<img class="admin-avatar" src="${esc(p.picture)}" alt="">` : `<div class="admin-avatar admin-avatar-none">${esc((p.nickname || p.name || '?')[0].toUpperCase())}</div>`}
      <div class="admin-row-main">
        <div class="admin-row-title">${esc(p.nickname || p.name)}${p.online ? ' <span class="admin-online" title="Connected now"></span>' : ''}</div>
        <div class="admin-row-sub">${p.nickname ? `Plex name: ${esc(p.name)} · ` : 'No nickname set · '}${p.online ? 'online now' : `last seen ${esc(ago(p.lastSeen))}`}${p.logins ? ` · ${p.logins} sign-in${p.logins === 1 ? '' : 's'}` : ''} · first seen ${esc(new Date(p.firstSeen).toLocaleDateString())}</div>
      </div>
      <div class="admin-row-actions">
        <button class="btn-make-host" data-rename="${esc(p.id)}" data-name="${esc(p.nickname || p.name)}">Rename</button>
        ${p.nickname ? `<button class="btn-kick" data-clear="${esc(p.id)}" data-name="${esc(p.nickname)}">Reset nickname</button>` : ''}
      </div>
    </div>`).join('');
}

async function loadPeople() {
  try {
    people = (await api('GET', '/api/admin/users')).users;
    renderPeople();
  } catch (err) {
    $('people-list').innerHTML = `<div class="loading">${esc(err.message)}</div>`;
  }
}

$('people-search').addEventListener('input', renderPeople);
$('people-list').addEventListener('click', async (e) => {
  const ren = e.target.closest('[data-rename]');
  if (ren) {
    const name = prompt(`New name for ${ren.dataset.name}:`, ren.dataset.name);
    if (name === null || !name.trim() || name.trim() === ren.dataset.name) return;
    try { await api('PUT', `/api/admin/users/${encodeURIComponent(ren.dataset.rename)}/nickname`, { name: name.trim() }); loadPeople(); }
    catch (err) { alert(err.message); }
    return;
  }
  const btn = e.target.closest('[data-clear]');
  if (!btn || !confirm(`Clear the nickname "${btn.dataset.name}"? They can pick a new one.`)) return;
  try { await api('DELETE', `/api/admin/users/${encodeURIComponent(btn.dataset.clear)}/nickname`); loadPeople(); }
  catch (err) { alert(err.message); }
});

// ── Scheduled & recurring ──────────────────────────────────
async function loadScheduled() {
  try {
    const { scheduled } = await api('GET', '/api/schedule');
    if (!scheduled.length) { $('sched-list').innerHTML = '<div class="loading">Nothing scheduled.</div>'; return; }
    $('sched-list').innerHTML = scheduled.map(s => {
      let when;
      try {
        when = new Date(s.scheduledFor).toLocaleString(undefined, {
          timeZone: s.timezone || 'UTC', weekday: 'short', month: 'short', day: 'numeric',
          hour: '2-digit', minute: '2-digit', timeZoneName: 'short',
        });
      } catch { when = s.scheduledFor; }
      const repeat = s.recurrence ? ` <span class="sched-badge">repeats ${s.recurrence === 'biweekly' ? 'every 2 weeks' : 'weekly'}</span>` : '';
      return `
        <div class="admin-row">
          <div class="admin-row-main">
            <div class="admin-row-title">${esc(s.name)}${repeat}</div>
            <div class="admin-row-sub">Next: ${esc(when)} · by ${esc(s.createdBy ? s.createdBy.name : 'unknown')}</div>
          </div>
          <div class="admin-row-actions">
            <button class="btn-copy" data-url="${esc(location.origin + '/join/' + s.inviteToken)}" data-sact="copy">Copy link</button>
            ${s.recurrence ? `<button class="btn-copy" data-sact="skip" data-id="${esc(s.id)}">Skip next</button>` : ''}
            <button class="btn-kick" data-sact="cancel" data-id="${esc(s.id)}">${s.recurrence ? 'Cancel series' : 'Cancel'}</button>
          </div>
        </div>`;
    }).join('');
  } catch (err) {
    $('sched-list').innerHTML = `<div class="loading">${esc(err.message)}</div>`;
  }
}

$('sched-list').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-sact]');
  if (!btn) return;
  try {
    if (btn.dataset.sact === 'copy') {
      await navigator.clipboard.writeText(btn.dataset.url);
      btn.textContent = 'Copied!'; setTimeout(() => { btn.textContent = 'Copy link'; }, 1500);
      return;
    }
    if (btn.dataset.sact === 'skip') {
      if (!confirm('Skip the next occurrence?')) return;
      await api('POST', `/api/schedule/${btn.dataset.id}/skip`);
    } else if (btn.dataset.sact === 'cancel') {
      if (!confirm('Cancel this scheduled room?')) return;
      await api('DELETE', `/api/schedule/${btn.dataset.id}`);
    }
    loadScheduled();
  } catch (err) { alert(err.message); }
});

loadHealth();
loadEmojis();
loadWebhooks();
loadScheduled();
loadPeople();
loadAlwaysOn();
setInterval(() => { if (!document.hidden) loadHealth(); }, 5000);
setInterval(loadScheduled, 60000);
setInterval(loadAlwaysOn, 10000);
setInterval(loadPeople, 30000);
