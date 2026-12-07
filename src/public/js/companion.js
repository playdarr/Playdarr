'use strict';

(function () {
  const BUILTIN_REACTIONS = ['👍', '❤️', '😂', '😱', '😮', '👏'];
  const $ = id => document.getElementById(id);

  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function fmtTime(sec) {
    if (sec == null || !isFinite(sec) || sec < 0) return '0:00';
    const s = Math.floor(sec);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = String(s % 60).padStart(2, '0');
    return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${r}` : `${m}:${r}`;
  }

  // Parse route: /companion/expired or /companion/<roomId>
  const parts = location.pathname.split('/').filter(Boolean);
  const slug  = parts[1] || '';

  const errScreen = $('comp-error-screen');
  const errTitle  = $('comp-error-title');
  const errMsg    = $('comp-error-msg');
  const appEl     = $('comp-app');

  function showErrorScreen(title, msg) {
    appEl.style.display = 'none';
    errTitle.textContent = title;
    errMsg.textContent = msg;
    errScreen.style.display = 'flex';
  }

  if (!slug || slug === 'expired') {
    const reason = new URLSearchParams(location.search).get('reason');
    const copy = {
      closed: ['Room closed', 'That watch room has already closed.'],
      denied: ['Access denied', 'You cannot join this room.'],
      error:  ['Could not pair', 'Something went wrong while pairing. Try scanning a new QR code.'],
    }[reason] || ['QR code expired', 'This single-use companion code expired or was already used. Scan a new QR code from the video player.'];
    showErrorScreen(copy[0], copy[1]);
    return;
  }

  const roomId = decodeURIComponent(slug);
  appEl.style.display = 'flex';

  // ── iOS Safari virtual-keyboard viewport sync ────────────
  // On iOS Safari, opening the keyboard scrolls the visual viewport without shrinking 100dvh,
  // and closing it can leave window.scrollY > 0 with overflow:hidden blocking scroll-back.
  // Keeping .comp-app locked to visualViewport height/offsetTop + snapping scrollY back to 0 fixes both.
  function syncViewport() {
    const vv = window.visualViewport;
    if (vv) {
      appEl.style.height = `${Math.round(vv.height)}px`;
      appEl.style.top = `${Math.round(vv.offsetTop)}px`;
    }
    if (window.scrollY !== 0 || document.documentElement.scrollTop !== 0) {
      window.scrollTo(0, 0);
    }
    if (activeTab === 'chat' && chatLog) {
      chatLog.scrollTop = chatLog.scrollHeight;
    }
  }
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', syncViewport);
    window.visualViewport.addEventListener('scroll', syncViewport);
    syncViewport();
  }
  window.addEventListener('orientationchange', () => setTimeout(syncViewport, 200));
  document.addEventListener('focusout', e => {
    if (!e.target?.matches?.('input, textarea')) return;
    setTimeout(() => { window.scrollTo(0, 0); syncViewport(); }, 80);
    setTimeout(() => { window.scrollTo(0, 0); syncViewport(); }, 300);
  });

  // ── State ────────────────────────────────────────────────
  let me = null;
  let customEmojis = [];
  let emojiByName = new Map();
  let roomState = { playing: false, position: 0, lastUpdate: Date.now(), settings: { reactionsEnabled: true } };
  let activeTab = 'chat';
  let unreadChat = 0;
  let replyTo = null;
  let isMuted = false;
  let typingUsers = new Map();
  let lastTypingEmit = 0;
  let drawerMode = null; // 'emoji' | 'gif' | null
  let gifTimer = null;
  let gifSeq = 0;
  let activeVote = null;
  let voteResult = null;
  let toastTimer = null;
  let remoteClockTimer = null;

  function toast(msg) {
    const el = $('comp-toast');
    if (!el) return;
    el.textContent = msg;
    el.style.display = 'block';
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.style.display = 'none'; }, 2400);
  }

  function setEmojis(list) {
    if (Array.isArray(list?.defaults) && list.defaults.length) {
      BUILTIN_REACTIONS.splice(0, BUILTIN_REACTIONS.length, ...list.defaults);
    }
    customEmojis = Array.isArray(list?.custom) ? list.custom : (Array.isArray(list) ? list : []);
    emojiByName = new Map(customEmojis.map(e => [e.name, e]));
    renderReactionGrid();
    if (drawerMode === 'emoji') renderEmojiDrawer();
  }

  function renderEmojiToken(token, cls = 'custom-emoji-inline') {
    const m = /^:([a-z0-9_-]{2,24}):$/.exec(String(token || ''));
    if (!m) return esc(token);
    const e = emojiByName.get(m[1]);
    if (!e) return esc(token);
    if (e.kind === 'unicode') return `<span class="emoji-uni" title=":${esc(e.name)}:">${esc(e.char)}</span>`;
    return `<img class="${cls}" src="${esc(e.url)}" alt=":${esc(e.name)}:" title=":${esc(e.name)}:">`;
  }

  function formatChatText(text) {
    const safe = esc(text);
    return safe.replace(/:([a-z0-9_-]{2,24}):/g, (full, name) => {
      const e = emojiByName.get(name);
      if (!e) return full;
      if (e.kind === 'unicode') return `<span class="emoji-uni" title=":${esc(name)}:">${esc(e.char)}</span>`;
      return `<img class="custom-emoji-inline" src="${esc(e.url)}" alt=":${esc(name)}:" title=":${esc(name)}:">`;
    });
  }

  // ── Tabs ─────────────────────────────────────────────────
  function switchTab(name) {
    activeTab = name;
    document.querySelectorAll('.comp-tab').forEach(btn => {
      const on = btn.dataset.tab === name;
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    document.querySelectorAll('.comp-panel').forEach(p => {
      p.classList.toggle('is-active', p.id === `tab-${name}`);
    });
    if (name === 'chat') {
      unreadChat = 0;
      const b = $('comp-badge-chat');
      if (b) b.style.display = 'none';
      const log = $('comp-chat-log');
      if (log) log.scrollTop = log.scrollHeight;
    }
  }

  document.querySelectorAll('.comp-tab').forEach(btn => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  // ── Chat rendering ───────────────────────────────────────
  const chatLog = $('comp-chat-log');

  function renderReactionsBar(msgId, reactions) {
    if (!reactions || !Object.keys(reactions).length) return '';
    return `<div class="comp-msg-rx">${Object.entries(reactions).map(([em, list]) => {
      const mine = me && list.some(r => String(r.id) === String(me.id));
      return `<button type="button" class="comp-rx-chip${mine ? ' mine' : ''}" data-rx-msg="${msgId}" data-rx-emoji="${esc(em)}">${renderEmojiToken(em, 'custom-emoji-chip')} <span>${list.length}</span></button>`;
    }).join('')}</div>`;
  }

  function appendMessage(m) {
    if (!chatLog) return;
    const atBottom = chatLog.scrollHeight - chatLog.scrollTop - chatLog.clientHeight < 60;
    const div = document.createElement('div');
    div.className = `comp-msg${m.isSystem ? ' is-system' : ''}${m.deleted ? ' is-deleted' : ''}`;
    div.dataset.msgId = String(m.id);

    if (m.isSystem) {
      div.innerHTML = `<span class="comp-sys-name">${esc(m.name)}</span> ${esc(m.text)}${m.videoTime != null ? ` <span class="comp-ts">[${fmtTime(m.videoTime)}]</span>` : ''}`;
    } else if (m.deleted) {
      div.innerHTML = `<span class="comp-deleted-txt">Message deleted${m.deletedBy ? ` by ${esc(m.deletedBy)}` : ''}</span>`;
    } else {
      const quote = m.replyTo
        ? `<div class="comp-quote"><strong>${esc(m.replyTo.name)}</strong> ${esc(m.replyTo.text || '(deleted)')}</div>`
        : '';
      const bodyParts = [];
      if (m.text) bodyParts.push(`<div class="comp-msg-text">${formatChatText(m.text)}</div>`);
      if (m.gif?.url) bodyParts.push(`<img class="comp-msg-media" src="${esc(m.gif.url)}" alt="GIF" loading="lazy">`);
      if (m.image?.id) bodyParts.push(`<img class="comp-msg-media" src="/api/chat/image/${encodeURIComponent(roomId)}/${encodeURIComponent(m.image.id)}.webp" alt="Image" loading="lazy">`);
      const mine = me && String(m.fromId) === String(me.id);
      div.innerHTML = `
        <div class="comp-msg-head">
          <span class="comp-msg-name${m.isGuest ? ' is-guest' : ''}">${esc(m.name)}</span>
          ${m.videoTime != null ? `<span class="comp-ts">${fmtTime(m.videoTime)}</span>` : ''}
          <span class="comp-msg-acts">
            <button type="button" class="comp-mini-act" data-reply="${m.id}" title="Reply">↩</button>
            <button type="button" class="comp-mini-act" data-quick-rx="${m.id}" title="Like">👍</button>
            ${mine ? `<button type="button" class="comp-mini-act" data-del="${m.id}" title="Delete">🗑</button>` : ''}
          </span>
        </div>
        ${quote}
        ${bodyParts.join('')}
        <div class="comp-msg-rx-slot">${renderReactionsBar(m.id, m.reactions)}</div>
      `;
    }

    chatLog.appendChild(div);
    if (atBottom || activeTab !== 'chat') chatLog.scrollTop = chatLog.scrollHeight;
    if (activeTab !== 'chat' && !m.isSystem && (!me || String(m.fromId) !== String(me.id))) {
      unreadChat++;
      const b = $('comp-badge-chat');
      if (b) { b.textContent = unreadChat > 99 ? '99+' : String(unreadChat); b.style.display = 'inline-flex'; }
    }
  }

  chatLog?.addEventListener('click', e => {
    const rxChip = e.target.closest('[data-rx-msg]');
    if (rxChip) {
      socket.emit('chat-react', { id: Number(rxChip.dataset.rxMsg), emoji: rxChip.dataset.rxEmoji });
      return;
    }
    const quick = e.target.closest('[data-quick-rx]');
    if (quick) {
      socket.emit('chat-react', { id: Number(quick.dataset.quickRx), emoji: '👍' });
      return;
    }
    const rep = e.target.closest('[data-reply]');
    if (rep) {
      const card = rep.closest('.comp-msg');
      const name = card?.querySelector('.comp-msg-name')?.textContent || '';
      const txt  = card?.querySelector('.comp-msg-text')?.textContent || 'Media';
      replyTo = { id: Number(rep.dataset.reply), name, text: txt };
      $('comp-reply-text').textContent = `Replying to ${name}: ${txt.slice(0, 80)}`;
      $('comp-reply-bar').style.display = 'flex';
      $('comp-chat-input')?.focus();
      return;
    }
    const del = e.target.closest('[data-del]');
    if (del) {
      socket.emit('chat-delete', { id: Number(del.dataset.del) });
    }
  });

  $('comp-reply-cancel')?.addEventListener('click', () => {
    replyTo = null;
    $('comp-reply-bar').style.display = 'none';
  });

  // ── Reactions tab ────────────────────────────────────────
  function renderReactionGrid() {
    const grid = $('comp-react-grid');
    if (!grid) return;
    const enabled = roomState.settings?.reactionsEnabled !== false;
    $('comp-react-hint').textContent = enabled
      ? 'Tap an emoji to float it across everyone’s screen.'
      : 'Reactions are currently disabled by the room host.';

    const items = [
      ...BUILTIN_REACTIONS.map(em => ({ token: em, label: em, html: esc(em) })),
      ...customEmojis.filter(e => e.reaction ?? e.isReaction).map(e => ({
        token: `:${e.name}:`,
        label: `:${e.name}:`,
        html: e.kind === 'unicode' ? esc(e.char) : `<img class="comp-react-img" src="${esc(e.url)}" alt=":${esc(e.name)}:">`,
      })),
    ];

    grid.innerHTML = items.map(it => `
      <button type="button" class="comp-react-tile" data-send-rx="${esc(it.token)}" ${enabled ? '' : 'disabled'}>
        <span class="comp-react-glyph">${it.html}</span>
        ${it.token.startsWith(':') ? `<span class="comp-react-lbl">${esc(it.label)}</span>` : ''}
      </button>
    `).join('');
  }

  $('comp-react-grid')?.addEventListener('click', e => {
    const btn = e.target.closest('[data-send-rx]');
    if (!btn || btn.disabled) return;
    if (isMuted) return toast('You are muted in this room');
    socket.emit('reaction', { emoji: btn.dataset.sendRx });
    btn.classList.remove('pop');
    void btn.offsetWidth;
    btn.classList.add('pop');
    if (navigator.vibrate) navigator.vibrate(15);
  });

  // ── Emoji & GIF Drawers ──────────────────────────────────
  const drawerEl = $('comp-drawer');
  const drawerBody = $('comp-drawer-body');
  const gifRow = $('comp-gif-search-row');

  function closeDrawer() {
    drawerMode = null;
    if (drawerEl) drawerEl.style.display = 'none';
  }

  function renderEmojiDrawer() {
    if (!drawerBody) return;
    const items = [
      ...BUILTIN_REACTIONS.map(em => ({ insert: em, html: esc(em) })),
      ...customEmojis.map(e => ({
        insert: `:${e.name}:`,
        html: e.kind === 'unicode' ? esc(e.char) : `<img class="custom-emoji-chip" src="${esc(e.url)}" alt=":${esc(e.name)}:">`,
      })),
    ];
    drawerBody.className = 'comp-drawer-body comp-emoji-grid';
    drawerBody.innerHTML = items.map(it => `<button type="button" class="comp-emoji-pick" data-ins="${esc(it.insert)}">${it.html}</button>`).join('');
  }

  async function searchGifs(q = '') {
    if (!drawerBody) return;
    const seq = ++gifSeq;
    drawerBody.className = 'comp-drawer-body comp-gif-grid';
    drawerBody.innerHTML = '<div class="comp-drawer-msg">Loading GIFs…</div>';
    try {
      const res = await fetch(`/api/gifs?q=${encodeURIComponent(q)}&offset=0`, { credentials: 'same-origin' });
      const data = await res.json().catch(() => ({}));
      if (seq !== gifSeq) return;
      if (!res.ok) throw new Error(data.error || 'Could not load GIFs right now.');
      const list = Array.isArray(data.results) ? data.results : (Array.isArray(data.items) ? data.items : (Array.isArray(data) ? data : []));
      if (!list.length) { drawerBody.innerHTML = '<div class="comp-drawer-msg">No GIFs found.</div>'; return; }
      drawerBody.innerHTML = list.map(g => `
        <button type="button" class="comp-gif-pick" data-gif-id="${esc(g.id)}">
          <img src="${esc(g.preview || g.url)}" alt="${esc(g.title || 'GIF')}" loading="lazy" referrerpolicy="no-referrer">
        </button>`).join('');
    } catch (err) {
      if (seq === gifSeq) {
        drawerBody.innerHTML = `<div class="comp-drawer-msg">${esc(err?.message || 'Could not load GIFs right now.')}</div>`;
      }
    }
  }

  $('comp-emoji-btn')?.addEventListener('click', () => {
    if (drawerMode === 'emoji') return closeDrawer();
    drawerMode = 'emoji';
    $('comp-drawer-title').textContent = 'Emojis';
    gifRow.style.display = 'none';
    drawerEl.style.display = 'flex';
    renderEmojiDrawer();
  });

  $('comp-gif-btn')?.addEventListener('click', () => {
    if (drawerMode === 'gif') return closeDrawer();
    drawerMode = 'gif';
    $('comp-drawer-title').textContent = 'GIFs';
    gifRow.style.display = 'flex';
    drawerEl.style.display = 'flex';
    searchGifs($('comp-gif-input')?.value.trim() || '');
  });

  $('comp-drawer-close')?.addEventListener('click', closeDrawer);
  $('comp-gif-input')?.addEventListener('input', e => {
    if (gifTimer) clearTimeout(gifTimer);
    gifTimer = setTimeout(() => searchGifs(e.target.value.trim()), 300);
  });

  drawerBody?.addEventListener('click', e => {
    const ins = e.target.closest('[data-ins]');
    if (ins) {
      const inp = $('comp-chat-input');
      if (inp) {
        const sep = inp.value && !inp.value.endsWith(' ') ? ' ' : '';
        inp.value = `${inp.value}${sep}${ins.dataset.ins} `;
        inp.focus();
      }
      return;
    }
    const gifBtn = e.target.closest('[data-gif-id]');
    if (gifBtn) {
      if (isMuted) return toast('You are muted in this room');
      socket.emit('chat', { text: '', gif: gifBtn.dataset.gifId, replyTo: replyTo?.id ?? null, videoTime: currentPos() });
      replyTo = null; $('comp-reply-bar').style.display = 'none';
      closeDrawer();
    }
  });

  // Image upload
  $('comp-img-btn')?.addEventListener('click', () => $('comp-img-input')?.click());
  $('comp-img-input')?.addEventListener('change', async e => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (isMuted) return toast('You are muted in this room');
    toast('Uploading image…');
    try {
      const res = await fetch(`/api/chat/upload/${encodeURIComponent(roomId)}`, {
        method: 'POST',
        headers: { 'Content-Type': file.type || 'application/octet-stream' },
        body: file,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Upload failed');
      socket.emit('chat', { text: $('comp-chat-input').value.trim(), image: data.id, replyTo: replyTo?.id ?? null, videoTime: currentPos() });
      $('comp-chat-input').value = '';
      replyTo = null; $('comp-reply-bar').style.display = 'none';
    } catch (err) {
      toast(err.message || 'Image upload failed');
    }
  });

  // Composer submit & typing
  $('comp-chat-form')?.addEventListener('submit', e => {
    e.preventDefault();
    const inp = $('comp-chat-input');
    const text = inp.value.trim();
    if (!text) return;
    if (isMuted) return toast('You are muted in this room');
    socket.emit('chat', { text, replyTo: replyTo?.id ?? null, videoTime: currentPos() });
    inp.value = '';
    replyTo = null;
    $('comp-reply-bar').style.display = 'none';
    closeDrawer();
  });

  $('comp-chat-input')?.addEventListener('input', () => {
    if (isMuted) return;
    const now = Date.now();
    if (now - lastTypingEmit > 1600) {
      lastTypingEmit = now;
      socket.emit('typing');
    }
  });

  function renderTyping() {
    const el = $('comp-typing');
    if (!el) return;
    const names = [...typingUsers.values()].map(t => t.name);
    el.textContent = names.length
      ? (names.length === 1 ? `${names[0]} is typing…` : `${names.slice(0, 2).join(', ')} are typing…`)
      : '';
  }

  // ── Movie Vote tab ───────────────────────────────────────
  function renderVote() {
    const empty = $('comp-vote-empty');
    const act   = $('comp-vote-active');
    const stage = $('comp-vote-stage');
    const acts  = $('comp-vote-actions');
    const badge = $('comp-badge-vote');

    if (!activeVote && !voteResult) {
      empty.style.display = 'flex';
      act.style.display = 'none';
      if (badge) badge.style.display = 'none';
      return;
    }

    empty.style.display = 'none';
    act.style.display = 'flex';
    if (badge) badge.style.display = 'inline-block';

    if (voteResult) {
      acts.style.display = 'none';
      const w = voteResult.winner;
      const poster = w ? `/api/companion/poster/${encodeURIComponent(roomId)}/${encodeURIComponent(w.ratingKey)}` : null;
      stage.innerHTML = w ? `
        <div class="comp-vote-result">
          <div class="comp-vote-tag">${voteResult.unanimous ? '🎉 Unanimous winner!' : '🏆 Winner'}</div>
          ${poster ? `<img class="comp-vote-poster-sm" src="${esc(poster)}" alt="">` : ''}
          <h3>${esc(w.title)}${w.year ? ` (${w.year})` : ''}</h3>
          <p class="comp-hint">${w.yes} like${w.yes === 1 ? '' : 's'} · ${w.no} pass${w.no === 1 ? '' : 'es'}</p>
        </div>` : `
        <div class="comp-vote-result">
          <h3>No winner this round</h3>
          <p class="comp-hint">Nobody liked any of the movies in the deck.</p>
        </div>`;
      return;
    }

    const mine = activeVote.myVotes || {};
    const remaining = (activeVote.candidates || []).filter(c => mine[c.ratingKey] === undefined);
    if (!remaining.length) {
      acts.style.display = 'none';
      stage.innerHTML = `
        <div class="comp-vote-result">
          <div class="comp-empty-icon">✓</div>
          <h3>You’re all done!</h3>
          <p class="comp-hint">Waiting for everyone else in the room to finish swiping…</p>
        </div>`;
      return;
    }

    acts.style.display = 'flex';
    const c = remaining[0];
    const doneCount = (activeVote.candidates.length - remaining.length) + 1;
    const poster = c.thumb ? `/api/companion/poster/${encodeURIComponent(roomId)}/${encodeURIComponent(c.ratingKey)}` : null;
    stage.innerHTML = `
      <div class="comp-vote-card" id="comp-swipe-card" data-key="${esc(c.ratingKey)}">
        <div class="comp-vote-counter">${doneCount} / ${activeVote.candidates.length}</div>
        ${poster ? `<img class="comp-vote-poster" src="${esc(poster)}" alt="">` : '<div class="comp-vote-poster comp-vote-noposter">🎬</div>'}
        <div class="comp-vote-info">
          <h3>${esc(c.title)}</h3>
          <div class="comp-vote-meta">
            ${c.year ? `<span>${c.year}</span>` : ''}
            ${c.rating ? `<span>★ ${Number(c.rating).toFixed(1)}</span>` : ''}
            ${c.runtimeMin ? `<span>${c.runtimeMin}m</span>` : ''}
            ${c.contentRating ? `<span>${esc(c.contentRating)}</span>` : ''}
          </div>
          ${c.genres?.length ? `<div class="comp-vote-genres">${c.genres.slice(0, 3).map(g => `<span>${esc(g)}</span>`).join('')}</div>` : ''}
          ${c.summary ? `<p class="comp-vote-summary">${esc(c.summary)}</p>` : ''}
        </div>
      </div>`;

    // Touch / pointer swipe gesture on the card
    const card = $('comp-swipe-card');
    if (card) {
      let startX = 0, dx = 0, dragging = false;
      card.addEventListener('pointerdown', e => {
        dragging = true; startX = e.clientX; dx = 0;
        card.setPointerCapture(e.pointerId);
        card.style.transition = 'none';
      });
      card.addEventListener('pointermove', e => {
        if (!dragging) return;
        dx = e.clientX - startX;
        card.style.transform = `translateX(${dx}px) rotate(${dx * 0.05}deg)`;
        card.classList.toggle('swipe-yes', dx > 45);
        card.classList.toggle('swipe-no', dx < -45);
      });
      const finish = () => {
        if (!dragging) return;
        dragging = false;
        card.style.transition = '';
        if (dx > 85) castVote(c.ratingKey, true);
        else if (dx < -85) castVote(c.ratingKey, false);
        else { card.style.transform = ''; card.classList.remove('swipe-yes', 'swipe-no'); }
      };
      card.addEventListener('pointerup', finish);
      card.addEventListener('pointercancel', finish);
    }
  }

  function castVote(ratingKey, yes) {
    if (!activeVote) return;
    activeVote.myVotes = { ...(activeVote.myVotes || {}), [ratingKey]: yes };
    socket.emit('vote-cast', { voteId: activeVote.id, ratingKey, yes });
    if (navigator.vibrate) navigator.vibrate(12);
    renderVote();
  }

  $('comp-vote-yes')?.addEventListener('click', () => {
    const key = $('comp-swipe-card')?.dataset.key;
    if (key) castVote(key, true);
  });
  $('comp-vote-no')?.addEventListener('click', () => {
    const key = $('comp-swipe-card')?.dataset.key;
    if (key) castVote(key, false);
  });

  // ── Optional Host Remote ─────────────────────────────────
  function currentPos() {
    if (!roomState.playing) return roomState.position || 0;
    return (roomState.position || 0) + (Date.now() - (roomState.lastUpdate || Date.now())) / 1000;
  }

  function updateRemoteUi() {
    const playBtn = $('comp-rem-play');
    if (playBtn) playBtn.textContent = roomState.playing ? '⏸ Pause' : '▶ Play';
    const titleEl = $('comp-remote-title');
    if (titleEl) titleEl.textContent = roomState.movieTitle || roomState.liveTvChannelTitle || 'Nothing playing';
    const timeEl = $('comp-remote-time');
    if (timeEl) timeEl.textContent = roomState.roomType === 'livetv' ? (roomState.playing ? '● LIVE' : '⏸ PAUSED') : fmtTime(currentPos());
    const intBtn = $('comp-rem-intermission');
    if (intBtn) intBtn.textContent = roomState.intermissionEndsAt ? '✕ End Intermission' : '☕ 10m Intermission';
  }

  $('comp-rem-play')?.addEventListener('click', () => {
    const pos = currentPos();
    socket.emit(roomState.playing ? 'pause' : 'play', { position: pos });
  });
  $('comp-rem-back')?.addEventListener('click', () => {
    socket.emit('seek', { position: Math.max(0, currentPos() - 15) });
  });
  $('comp-rem-fwd')?.addEventListener('click', () => {
    socket.emit('seek', { position: currentPos() + 15 });
  });
  $('comp-rem-resync')?.addEventListener('click', () => {
    socket.emit('force-resync');
    toast('Resync requested');
  });
  $('comp-rem-countdown')?.addEventListener('click', () => {
    socket.emit('start-countdown', { seconds: 5 });
    toast('5s countdown started');
  });
  $('comp-rem-intermission')?.addEventListener('click', () => {
    if (roomState.intermissionEndsAt) socket.emit('cancel-intermission');
    else socket.emit('start-intermission', { minutes: 10 });
  });

  // ── Bootstrap config & Socket.io ─────────────────────────
  Promise.all([
    fetch('/api/me').then(r => r.json()).catch(() => ({ user: null })),
    fetch('/api/config').then(r => r.json()).catch(() => ({})),
  ]).then(([meRes, cfg]) => {
    me = meRes.user;
    if (me) $('comp-user-pill').textContent = me.displayName || me.name || 'Viewer';
    if (cfg.gifs) $('comp-gif-btn').style.display = 'inline-flex';
    if (cfg.imageUploads) $('comp-img-btn').style.display = 'inline-flex';
  });

  const socket = io();

  socket.on('connect', () => {
    $('comp-status-dot').className = 'comp-dot is-online';
    $('comp-status-dot').title = 'Connected';
    socket.emit('join-companion', { roomId });
  });

  socket.on('disconnect', () => {
    $('comp-status-dot').className = 'comp-dot is-offline';
    $('comp-status-dot').title = 'Reconnecting…';
  });

  socket.on('connect_error', () => {
    showErrorScreen('Session expired', 'Scan a new Phone Companion QR code from inside the video player.');
  });

  socket.on('room-error', msg => {
    showErrorScreen('Cannot join room', msg || 'Room not found.');
  });

  socket.on('room-closed', ({ reason } = {}) => {
    showErrorScreen('Room closed', reason || 'This watch room has ended.');
  });

  socket.on('kicked', () => {
    showErrorScreen('Removed from room', 'You were removed from this watch room.');
  });

  socket.on('room-state', state => {
    roomState = { ...roomState, ...state, lastUpdate: Date.now() };
    if (state.me) {
      me = me || state.me;
      $('comp-user-pill').textContent = state.me.name || 'Viewer';
    }
    $('comp-room-name').textContent = state.name || 'Watch Room';
    $('comp-now-playing').textContent = state.movieTitle || state.liveTvChannelTitle || 'Waiting for title…';
    if (state.emojis) setEmojis(state.emojis);
    if (state.companionRemote) {
      $('comp-tab-remote-btn').style.display = 'flex';
      if (!remoteClockTimer) remoteClockTimer = setInterval(updateRemoteUi, 1000);
    }
    renderReactionGrid();
    updateRemoteUi();
  });

  socket.on('room-settings', s => {
    roomState.settings = { ...(roomState.settings || {}), ...s };
    renderReactionGrid();
  });

  socket.on('emojis-updated', list => setEmojis(list));

  socket.on('viewers', list => {
    const n = Array.isArray(list) ? list.length : 0;
    $('comp-viewer-pill').textContent = `${n} watching`;
  });

  socket.on('chat-history', list => {
    if (!chatLog) return;
    chatLog.innerHTML = '';
    (list || []).forEach(appendMessage);
    chatLog.scrollTop = chatLog.scrollHeight;
  });

  socket.on('chat', m => appendMessage(m));

  socket.on('chat-deleted', ({ id, by }) => {
    const el = chatLog?.querySelector(`.comp-msg[data-msg-id="${id}"]`);
    if (el) {
      el.className = 'comp-msg is-deleted';
      el.innerHTML = `<span class="comp-deleted-txt">Message deleted${by ? ` by ${esc(by)}` : ''}</span>`;
    }
  });

  socket.on('chat-reactions', ({ id, reactions }) => {
    const slot = chatLog?.querySelector(`.comp-msg[data-msg-id="${id}"] .comp-msg-rx-slot`);
    if (slot) slot.innerHTML = renderReactionsBar(id, reactions);
  });

  socket.on('chat-muted', ({ muted, by }) => {
    isMuted = !!muted;
    $('comp-chat-input').placeholder = isMuted ? 'You are muted in chat' : 'Send a message…';
    if (isMuted) toast(by ? `Muted by ${by}` : 'You are muted in chat');
  });

  socket.on('typing', ({ sid, name, stop }) => {
    if (typingUsers.has(sid)) clearTimeout(typingUsers.get(sid).t);
    if (stop) typingUsers.delete(sid);
    else typingUsers.set(sid, { name, t: setTimeout(() => { typingUsers.delete(sid); renderTyping(); }, 3500) });
    renderTyping();
  });

  socket.on('vote-started', state => {
    activeVote = state;
    voteResult = null;
    renderVote();
  });

  socket.on('vote-progress', ({ done, total }) => {
    const el = $('comp-vote-progress');
    if (el) el.textContent = `${done} of ${total} viewer${total === 1 ? '' : 's'} finished`;
  });

  socket.on('vote-result', res => {
    voteResult = res;
    renderVote();
  });

  socket.on('vote-closed', () => {
    activeVote = null;
    voteResult = null;
    renderVote();
  });

  socket.on('intermission-started', ({ endsAt }) => {
    roomState.intermissionEndsAt = endsAt;
    roomState.playing = false;
    updateRemoteUi();
  });
  socket.on('intermission-ended', () => { roomState.intermissionEndsAt = null; updateRemoteUi(); });
  socket.on('intermission-cancelled', () => { roomState.intermissionEndsAt = null; updateRemoteUi(); });

  socket.on('error-msg', msg => toast(msg));
  socket.on('pause-denied', ({ waitSec }) => toast(`Wait ${waitSec}s to pause again`));
  socket.on('resync-denied', ({ waitSec }) => toast(waitSec ? `Resync available in ${waitSec}s` : 'Nothing playing to resync'));
})();
