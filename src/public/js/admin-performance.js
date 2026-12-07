'use strict';

(function () {
  const $ = id => document.getElementById(id);
  const esc = (s = '') => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function fmtBytes(b) {
    if (!b || !isFinite(b)) return '0 B';
    const u = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0, n = b;
    while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
    return `${n >= 10 || i === 0 ? Math.round(n) : n.toFixed(1)} ${u[i]}`;
  }

  function fmtMbps(v) {
    if (v == null || !isFinite(v)) return '0 Mbps';
    if (v >= 100) return `${Math.round(v)} Mbps`;
    if (v >= 10) return `${v.toFixed(1)} Mbps`;
    return `${v.toFixed(2)} Mbps`;
  }

  function fmtUptime(sec) {
    const s = Math.max(0, Math.floor(sec || 0));
    const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
    if (d) return `${d}d ${h}h`;
    if (h) return `${h}h ${m}m`;
    return `${m}m ${s % 60}s`;
  }

  function pctTone(p) {
    if (p == null) return '';
    if (p >= 85) return 'bad';
    if (p >= 65) return 'warn';
    return 'ok';
  }

  // ── State ────────────────────────────────────────────────
  let state = null;
  let paused = false;
  const ENC_LABEL = { vaapi: 'VAAPI GPU', x264: 'x264 CPU', custom: 'Custom enc', plex: 'Plex DVR' };

  // ── Pure inline SVG chart renderer (zero external deps) ──
  function renderChartSvg({ series, maxY = 100, unit = '%', maxPoints = 150 }) {
    const W = 460, H = 124, PAD_L = 36, PAD_R = 8, PAD_T = 10, PAD_B = 18;
    const plotW = W - PAD_L - PAD_R;
    const plotH = H - PAD_T - PAD_B;

    const top = Math.max(maxY, 1);
    const gridLines = [0, 0.5, 1].map(f => {
      const y = PAD_T + plotH * (1 - f);
      const val = top * f;
      const lbl = unit === 'Mbps' ? (val >= 10 ? Math.round(val) : val.toFixed(1)) : Math.round(val);
      return `<line x1="${PAD_L}" y1="${y.toFixed(1)}" x2="${W - PAD_R}" y2="${y.toFixed(1)}" class="perf-grid-line"/>
              <text x="${PAD_L - 6}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" class="perf-axis-lbl">${lbl}${unit === '%' ? '%' : ''}</text>`;
    }).join('');

    const paths = series.map(s => {
      const vals = s.values || [];
      if (!vals.length) return '';
      const count = vals.length;
      const startIdx = Math.max(0, maxPoints - count);
      const pts = [];
      for (let i = 0; i < count; i++) {
        const v = vals[i];
        if (v == null || !isFinite(v)) continue;
        const x = PAD_L + ((startIdx + i) / Math.max(1, maxPoints - 1)) * plotW;
        const clamped = Math.max(0, Math.min(top, v));
        const y = PAD_T + plotH * (1 - clamped / top);
        pts.push([x, y]);
      }
      if (!pts.length) return '';
      if (pts.length === 1) {
        return `<circle cx="${pts[0][0].toFixed(1)}" cy="${pts[0][1].toFixed(1)}" r="3" fill="${s.color}"/>`;
      }
      const line = pts.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
      const area = s.fill
        ? `<polygon points="${pts[0][0].toFixed(1)},${(PAD_T + plotH).toFixed(1)} ${line} ${pts[pts.length - 1][0].toFixed(1)},${(PAD_T + plotH).toFixed(1)}" fill="${s.fill}"/>`
        : '';
      return `${area}<polyline fill="none" stroke="${s.color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" points="${line}"/>`;
    }).join('');

    return `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" class="perf-svg" role="img">
      ${gridLines}
      ${paths}
    </svg>`;
  }

  // ── Renderers ────────────────────────────────────────────
  function renderKpis() {
    if (!state) return;
    const { latest, host, gpu, health } = state;
    const cpuMain = latest.containerCpuPct != null ? latest.containerCpuPct : latest.cpuPct;
    const cpuScope = latest.containerCpuPct != null ? 'Container CPU' : 'Host CPU';
    const ffmpegEst = latest.containerCpuPct != null ? Math.max(0, Math.round((latest.containerCpuPct - latest.nodeCpuPct) * 10) / 10) : null;
    const cpuSub = ffmpegEst != null
      ? `Node ${latest.nodeCpuPct}% · Child/ffmpeg ~${ffmpegEst}% · ${host.cores} core${host.cores === 1 ? '' : 's'}`
      : `Node ${latest.nodeCpuPct}% · ${host.cores} core${host.cores === 1 ? '' : 's'}${host.loadAvg ? ` · load ${host.loadAvg[0]}` : ''}`;

    const memTone = pctTone(latest.memPct);
    const cpuTone = pctTone(cpuMain);

    let gpuVal = 'CPU only';
    let gpuTone = '';
    let gpuPctBar = null;
    let gpuSub = 'No GPU telemetry detected in container';
    if (gpu?.available) {
      if (gpu.utilPct != null) {
        gpuVal = `${Math.round(gpu.utilPct)}%`;
        gpuTone = pctTone(gpu.utilPct);
        gpuPctBar = gpu.utilPct;
        const bits = [gpu.name || gpu.vendor];
        if (gpu.encPct != null) bits.push(`Enc ${Math.round(gpu.encPct)}%`);
        if (gpu.memUsedBytes != null && gpu.memTotalBytes) bits.push(`VRAM ${fmtBytes(gpu.memUsedBytes)} / ${fmtBytes(gpu.memTotalBytes)}`);
        if (gpu.tempC != null) bits.push(`${gpu.tempC}°C`);
        gpuSub = bits.join(' · ');
      } else {
        const vaapiEncodes = (health?.rooms || []).filter(r => r.liveTv?.encoder === 'vaapi').length;
        gpuVal = vaapiEncodes > 0 ? `${vaapiEncodes} active` : 'VAAPI Ready';
        gpuTone = vaapiEncodes > 0 ? 'ok' : '';
        gpuSub = `${gpu.name || 'VAAPI'} · ${gpu.device || '/dev/dri'}`;
      }
    }

    const netSub = latest.nicTxMbps != null
      ? `In ↓ ${fmtMbps(latest.inMbps)} · NIC ↑${fmtMbps(latest.nicTxMbps)} ↓${fmtMbps(latest.nicRxMbps)}`
      : `Inbound ↓ ${fmtMbps(latest.inMbps)} · Total ↑ ${fmtBytes(host.totalStreamOutBytes)}`;

    $('perf-kpis').innerHTML = `
      <div class="health-card perf-kpi-card">
        <div class="health-label">${esc(cpuScope)}</div>
        <div class="health-val ${cpuTone}">${cpuMain.toFixed(1)}%</div>
        <div class="perf-bar"><span class="${cpuTone}" style="width:${Math.min(100, cpuMain)}%"></span></div>
        <div class="health-sub">${esc(cpuSub)}</div>
      </div>

      <div class="health-card perf-kpi-card">
        <div class="health-label">Memory (${esc(host.memScope)})</div>
        <div class="health-val ${memTone}">${esc(fmtBytes(latest.memUsedBytes))} <span class="perf-dim">/ ${esc(fmtBytes(latest.memTotalBytes))}</span></div>
        <div class="perf-bar"><span class="${memTone}" style="width:${Math.min(100, latest.memPct)}%"></span></div>
        <div class="health-sub">${latest.memPct.toFixed(1)}% · Node RSS ${esc(fmtBytes(latest.rssBytes))} · Heap ${esc(fmtBytes(host.heapUsedBytes))}</div>
      </div>

      <div class="health-card perf-kpi-card">
        <div class="health-label">Streaming Bandwidth</div>
        <div class="health-val ${latest.outMbps > 0 ? 'ok' : ''}">↑ ${esc(fmtMbps(latest.outMbps))}</div>
        <div class="perf-bar"><span class="ok" style="width:${Math.min(100, (latest.outMbps / 100) * 100)}%"></span></div>
        <div class="health-sub">${esc(netSub)}</div>
      </div>

      <div class="health-card perf-kpi-card">
        <div class="health-label">GPU</div>
        <div class="health-val ${gpuTone}">${esc(gpuVal)}</div>
        <div class="perf-bar">${gpuPctBar != null ? `<span class="${gpuTone}" style="width:${Math.min(100, gpuPctBar)}%"></span>` : '<span style="width:0%"></span>'}</div>
        <div class="health-sub">${esc(gpuSub)}</div>
      </div>`;
  }

  function renderCharts() {
    if (!state) return;
    const hist = state.history || [];
    const maxPts = state.maxPoints || 150;
    const latest = state.latest || {};

    // 1. CPU chart
    const useContainer = hist.some(p => p.containerCpuPct != null);
    const cpuMainSeries = hist.map(p => (useContainer ? p.containerCpuPct : p.cpuPct));
    const nodeSeries = hist.map(p => p.nodeCpuPct);
    const curCpu = useContainer ? (latest.containerCpuPct ?? 0) : (latest.cpuPct ?? 0);
    $('chart-cpu-val').textContent = `${curCpu.toFixed(1)}%`;
    $('chart-cpu').innerHTML = renderChartSvg({
      maxY: 100, unit: '%', maxPoints: maxPts,
      series: [
        { values: cpuMainSeries, color: '#f0a500', fill: 'rgba(240,165,0,0.14)' },
        { values: nodeSeries, color: '#38bdf8' },
      ],
    });

    // 2. Memory chart
    const memSeries = hist.map(p => p.memPct);
    $('chart-mem-val').textContent = `${(latest.memPct ?? 0).toFixed(1)}%`;
    $('chart-mem-sub').textContent = `${fmtBytes(latest.memUsedBytes)} / ${fmtBytes(latest.memTotalBytes)}`;
    $('chart-mem').innerHTML = renderChartSvg({
      maxY: 100, unit: '%', maxPoints: maxPts,
      series: [{ values: memSeries, color: '#2fbf71', fill: 'rgba(47,191,113,0.14)' }],
    });

    // 3. Streaming Bandwidth chart
    const outSeries = hist.map(p => p.outMbps);
    const inSeries  = hist.map(p => p.inMbps);
    const peakNet   = Math.max(1, ...outSeries, ...inSeries);
    const niceMax   = peakNet <= 5 ? 5 : peakNet <= 20 ? 20 : peakNet <= 50 ? 50 : Math.ceil(peakNet / 25) * 25;
    $('chart-net-val').textContent = `↑ ${fmtMbps(latest.outMbps)} · ↓ ${fmtMbps(latest.inMbps)}`;
    $('chart-net-peak').textContent = `Peak ${fmtMbps(Math.max(0, ...outSeries, ...inSeries))}`;
    $('chart-net').innerHTML = renderChartSvg({
      maxY: niceMax, unit: 'Mbps', maxPoints: maxPts,
      series: [
        { values: outSeries, color: '#f0a500', fill: 'rgba(240,165,0,0.15)' },
        { values: inSeries, color: '#38bdf8' },
      ],
    });

    // 4. GPU chart (when numeric GPU telemetry exists) OR Disk & DVR gauge card
    const hasGpuSeries = hist.some(p => p.gpuPct != null);
    if (state.gpu?.available && hasGpuSeries) {
      $('chart-gpu-title').textContent = `${state.gpu.name || 'GPU'} Utilization`;
      $('chart-gpu-val').textContent = `${Math.round(latest.gpuPct ?? 0)}%${latest.gpuTempC != null ? ` · ${latest.gpuTempC}°C` : ''}`;
      $('chart-gpu').innerHTML = renderChartSvg({
        maxY: 100, unit: '%', maxPoints: maxPts,
        series: [
          { values: hist.map(p => p.gpuPct), color: '#a855f7', fill: 'rgba(168,85,247,0.16)' },
          ...(hist.some(p => p.gpuEncPct != null) ? [{ values: hist.map(p => p.gpuEncPct), color: '#f0a500' }] : []),
        ],
      });
      $('chart-gpu-legend').innerHTML = `
        <span><i class="perf-swatch swatch-purple"></i> GPU Core</span>
        ${hist.some(p => p.gpuEncPct != null) ? '<span><i class="perf-swatch swatch-amber"></i> Video Encoder</span>' : ''}
        <span class="perf-chart-span">${state.gpu.memUsedBytes != null ? `VRAM ${fmtBytes(state.gpu.memUsedBytes)} / ${fmtBytes(state.gpu.memTotalBytes)}` : 'Last 5 min'}</span>`;
    } else {
      const disk = state.disk || {};
      const dvrBytes = state.health?.liveTv?.dvrDiskBytes || 0;
      const diskTone = pctTone(disk.usedPct);
      $('chart-gpu-title').textContent = 'Storage & GPU Status';
      $('chart-gpu-val').textContent = disk.totalBytes ? `${disk.usedPct}% used` : '—';
      $('chart-gpu').innerHTML = `
        <div class="perf-storage-panel">
          <div class="perf-storage-row">
            <span>Data volume (<code>${esc(disk.path || '/data')}</code>)</span>
            <strong>${disk.totalBytes ? `${esc(fmtBytes(disk.freeBytes))} free of ${esc(fmtBytes(disk.totalBytes))}` : 'Unavailable'}</strong>
          </div>
          <div class="perf-bar perf-bar-lg"><span class="${diskTone}" style="width:${Math.min(100, disk.usedPct || 0)}%"></span></div>
          <div class="perf-storage-row">
            <span>Live TV DVR buffer</span>
            <strong>${esc(fmtBytes(dvrBytes))}</strong>
          </div>
          <div class="perf-storage-row">
            <span>Hardware GPU</span>
            <strong>${state.gpu?.available ? esc(`${state.gpu.name} (${state.gpu.device})`) : 'Not detected (CPU encoding)'}</strong>
          </div>
        </div>`;
      $('chart-gpu-legend').innerHTML = `<span>Disk refreshed every 10s</span><span class="perf-chart-span">${esc(state.host?.cpuModel || '')}</span>`;
    }
  }

  function renderTranscodes() {
    if (!state) return;
    const prov = state.server?.providerName || 'Media Server';
    const list = state.transcodes || [];
    $('perf-transcodes-heading').textContent = `${prov} Live Sessions & Transcodes`;
    $('perf-transcodes-count').textContent = `${list.length} active`;

    if (!list.length) {
      $('perf-transcodes').innerHTML = `<div class="admin-empty">No active playback sessions reported by ${esc(prov)} right now.</div>`;
      return;
    }

    $('perf-transcodes').innerHTML = list.map(s => {
      const vMode = s.videoDecision === 'transcode' ? 'Transcode' : s.videoDecision === 'copy' ? 'Direct Stream' : 'Direct Play';
      const vClass = s.videoDecision === 'transcode' ? 'warn' : 'ok';
      const hwTag = (s.hwDecode || s.hwEncode)
        ? `<span class="sched-badge health-enc-vaapi">HW${s.hwDecode && s.hwEncode ? ' Dec+Enc' : s.hwEncode ? ' Enc' : ' Dec'}</span>`
        : (s.videoDecision === 'transcode' ? '<span class="sched-badge health-enc-x264">SW CPU</span>' : '');
      const pdTag = s.isPlaydarr ? '<span class="sched-badge">Playdarr</span>' : '';
      const meta = [
        `${s.user} · ${s.player}`,
        s.resolution,
        s.videoCodec ? `Video: ${s.videoCodec.toUpperCase()} (${vMode})` : vMode,
        s.audioCodec ? `Audio: ${s.audioCodec.toUpperCase()}` : null,
        s.bitrateKbps ? `${(s.bitrateKbps / 1000).toFixed(1)} Mbps` : null,
        s.speed != null ? `${s.speed}x speed` : null,
        s.throttled ? 'Throttled' : null,
        s.progressPct != null ? `${s.progressPct}% buffered` : null,
      ].filter(Boolean).join(' · ');

      return `
        <div class="admin-row">
          <div class="admin-row-main">
            <div class="admin-row-title">
              ${esc(s.title)} ${pdTag} ${hwTag}
              <span class="perf-chip ${vClass}">${esc(vMode)}</span>
            </div>
            <div class="admin-row-sub">${esc(meta)}</div>
          </div>
        </div>`;
    }).join('');
  }

  function renderRooms() {
    if (!state) return;
    const rooms = state.health?.rooms || [];
    $('perf-rooms-count').textContent = `${rooms.length} room${rooms.length === 1 ? '' : 's'}`;
    if (!rooms.length) {
      $('perf-rooms').innerHTML = '<div class="admin-empty">No open watch rooms right now.</div>';
      return;
    }

    $('perf-rooms').innerHTML = rooms.map(r => {
      const bw = r.bandwidth || { outMbps: 0, inMbps: 0, totalOutBytes: 0 };
      const encBadge = r.liveTv?.encoder
        ? ` <span class="sched-badge health-enc-${esc(r.liveTv.encoder)}">${esc(ENC_LABEL[r.liveTv.encoder] || r.liveTv.encoder)}</span>`
        : '';
      const chips = (r.viewers || []).map(v => {
        const cls = v.buffering ? 'bad' : (v.drift == null ? '' : Math.abs(v.drift) > 2 ? 'bad' : Math.abs(v.drift) > 0.5 ? 'warn' : 'ok');
        const tag = v.buffering ? 'buffering' : (v.drift == null ? 'idle' : `${v.drift >= 0 ? '+' : ''}${v.drift.toFixed(1)}s`);
        return `<span class="admin-chip health-viewer ${cls}">${esc(v.name)}${v.isHost ? ' 👑' : ''} <code>${esc(tag)}</code></span>`;
      }).join('');
      const meta = [
        `${r.viewerCount} viewer${r.viewerCount === 1 ? '' : 's'}`,
        r.companionCount ? `${r.companionCount} phone${r.companionCount === 1 ? '' : 's'}` : null,
        `↑ ${fmtMbps(bw.outMbps)}`,
        bw.totalOutBytes ? `${fmtBytes(bw.totalOutBytes)} sent` : null,
        r.liveTv ? `${r.liveTv.slots} tuner${r.liveTv.slots === 1 ? '' : 's'} · DVR ${fmtBytes(r.liveTv.diskBytes)}` : null,
      ].filter(Boolean).join(' · ');

      return `
        <div class="admin-row health-room-row">
          <div class="admin-row-main">
            <div class="admin-row-title">${esc(r.name)}${r.title ? ` — ${esc(r.title)}` : ''}${encBadge}</div>
            <div class="admin-row-sub">${esc(meta)}</div>
            ${chips ? `<div class="admin-chips">${chips}</div>` : ''}
          </div>
          <div class="admin-row-actions">
            <a href="/watch/${encodeURIComponent(r.id)}" class="btn-copy" style="text-decoration:none">Open</a>
          </div>
        </div>`;
    }).join('');
  }

  function renderHostDetails() {
    if (!state) return;
    const { host, server, health, stream } = state;
    const isPlex = !server?.provider || server.provider === 'plex';
    $('perf-host-details').innerHTML = `
      <div class="health-card">
        <div class="health-label">Server Runtime</div>
        <div class="health-val">v${esc(server?.version || '?')}</div>
        <div class="health-sub">Up ${esc(fmtUptime(host?.uptimeSec))} · Node ${esc(server?.node || '')} · ${esc(host?.platform)}/${esc(host?.arch)}</div>
      </div>
      <div class="health-card">
        <div class="health-label">Media Backend</div>
        <div class="health-val">${esc(server?.providerName || 'Plex')}</div>
        <div class="health-sub">${stream?.activeTranscodes ?? 0} proxied stream${stream?.activeTranscodes === 1 ? '' : 's'} · ${stream?.cachedManifests ?? 0} cached manifest${stream?.cachedManifests === 1 ? '' : 's'}</div>
      </div>
      <div class="health-card">
        <div class="health-label">Connections</div>
        <div class="health-val">${health?.totals?.sockets ?? 0} sockets</div>
        <div class="health-sub">${health?.totals?.viewers ?? 0} viewers · ${health?.totals?.companions ?? 0} phone companions</div>
      </div>
      <div class="health-card">
        <div class="health-label">Live TV Tuners</div>
        <div class="health-val">${!isPlex ? 'Plex only' : (health?.liveTv?.enabled ? `${health.liveTv.inUse} / ${health.liveTv.max}` : 'Off')}</div>
        <div class="health-sub">${!isPlex ? 'Live TV is only supported with Plex' : (health?.liveTv?.vaapiDevice || (health?.liveTv?.hdhrEnabled ? 'HDHomeRun · x264' : 'Plex DVR'))}</div>
      </div>`;
  }

  function renderAll() {
    renderKpis();
    renderCharts();
    renderTranscodes();
    renderRooms();
    renderHostDetails();
  }

  async function fetchMetrics() {
    try {
      const res = await fetch('/api/admin/metrics');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      state = await res.json();
      renderAll();
    } catch (err) {
      $('perf-kpis').innerHTML = `<div class="admin-empty">Could not load metrics: ${esc(err.message)}</div>`;
    }
  }

  // ── Live Socket.io 2s stream + 6s full refresh for rooms/transcodes ──
  const socket = io();
  socket.on('connect', () => {
    if (!paused) socket.emit('admin-perf-subscribe');
  });

  socket.on('admin-perf-sample', point => {
    if (paused || !state) return;
    state.latest = point;
    state.history = state.history || [];
    state.history.push(point);
    const maxPts = state.maxPoints || 150;
    if (state.history.length > maxPts) state.history.shift();
    renderKpis();
    renderCharts();
  });

  $('perf-pause-btn')?.addEventListener('click', () => {
    paused = !paused;
    $('perf-pause-btn').textContent = paused ? 'Resume' : 'Pause';
    $('perf-live-pill').classList.toggle('is-paused', paused);
    $('perf-live-pill').innerHTML = paused
      ? '<span class="perf-live-dot"></span> Paused'
      : '<span class="perf-live-dot"></span> Live · 2s';
    socket.emit(paused ? 'admin-perf-unsubscribe' : 'admin-perf-subscribe');
    if (!paused) fetchMetrics();
  });

  $('perf-refresh-btn')?.addEventListener('click', fetchMetrics);

  fetchMetrics();
  setInterval(() => { if (!paused && !document.hidden) fetchMetrics(); }, 6000);
})();
