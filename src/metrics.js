'use strict';

// Lightweight system & streaming performance collector for /admin/performance.
// Keeps a 5-minute in-memory ring buffer (150 samples @ 2s), zero disk writes, zero native deps.
// Combines OS/cgroup CPU, memory, disk, optional GPU telemetry (NVIDIA / AMD sysfs / VAAPI),
// Linux /proc/net/dev NIC throughput, and exact app-level stream bandwidth (including per-room Mbps).

const os = require('os');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const SAMPLE_MS  = 2000;
const MAX_POINTS = 150; // 150 * 2s = 5 minutes

const history = []; // [{ ts, cpuPct, nodeCpuPct, containerCpuPct, memPct, memUsedBytes, memTotalBytes, rssBytes, outMbps, inMbps, nicRxMbps, nicTxMbps, gpuPct, gpuEncPct, gpuMemPct, gpuTempC }]

// ── App-level streaming byte counters ────────────────────────────────────────
let totalStreamInBytes  = 0;
let totalStreamOutBytes = 0;
let prevStreamInBytes   = 0;
let prevStreamOutBytes  = 0;

// roomId -> { inBytes, outBytes, prevIn, prevOut, inMbps, outMbps, lastActiveAt }
const roomTraffic = new Map();

function ensureRoom(roomId) {
  const id = String(roomId);
  let r = roomTraffic.get(id);
  if (!r) {
    r = { inBytes: 0, outBytes: 0, prevIn: 0, prevOut: 0, inMbps: 0, outMbps: 0, lastActiveAt: Date.now() };
    roomTraffic.set(id, r);
  }
  return r;
}

function recordStreamIn(bytes, roomId = null) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return;
  totalStreamInBytes += n;
  if (roomId) {
    const r = ensureRoom(roomId);
    r.inBytes += n;
    r.lastActiveAt = Date.now();
  }
}

function recordStreamOut(bytes, roomId = null) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return;
  totalStreamOutBytes += n;
  if (roomId) {
    const r = ensureRoom(roomId);
    r.outBytes += n;
    r.lastActiveAt = Date.now();
  }
}

function getRoomBandwidth(roomId) {
  const r = roomTraffic.get(String(roomId));
  if (!r) return { outMbps: 0, inMbps: 0, totalOutBytes: 0 };
  return { outMbps: r.outMbps, inMbps: r.inMbps, totalOutBytes: r.outBytes };
}

// ── CPU helpers (OS + Node + Linux cgroup v2) ────────────────────────────────
function readOsCpuTotals() {
  const cpus = os.cpus();
  let idle = 0, total = 0;
  for (const c of cpus) {
    const t = c.times;
    idle  += t.idle;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  return { idle, total, cores: cpus.length || 1 };
}

function readCgroupCpuUsec() {
  try {
    // cgroup v2: usage_usec <N>
    const raw = fs.readFileSync('/sys/fs/cgroup/cpu.stat', 'utf8');
    const m = /^usage_usec\s+(\d+)/m.exec(raw);
    if (m) return Number(m[1]);
  } catch {}
  try {
    // cgroup v1: nanoseconds
    const ns = Number(fs.readFileSync('/sys/fs/cgroup/cpuacct/cpuacct.usage', 'utf8').trim());
    if (Number.isFinite(ns) && ns > 0) return ns / 1000;
  } catch {}
  return null;
}

function readCgroupCpuQuotaCores() {
  try {
    const raw = fs.readFileSync('/sys/fs/cgroup/cpu.max', 'utf8').trim().split(/\s+/);
    if (raw[0] !== 'max') {
      const q = Number(raw[0]), p = Number(raw[1]) || 100000;
      if (q > 0 && p > 0) return q / p;
    }
  } catch {}
  return null;
}

// ── Memory helpers (cgroup-aware in Docker) ──────────────────────────────────
function readMemory() {
  const hostTotal = os.totalmem();
  const hostUsed  = Math.max(0, hostTotal - os.freemem());
  const pm        = process.memoryUsage();
  let totalBytes  = hostTotal;
  let usedBytes   = hostUsed;
  let scope       = 'host';

  try {
    // cgroup v2
    const cur = Number(fs.readFileSync('/sys/fs/cgroup/memory.current', 'utf8').trim());
    const maxRaw = fs.readFileSync('/sys/fs/cgroup/memory.max', 'utf8').trim();
    const max = maxRaw === 'max' ? hostTotal : Number(maxRaw);
    if (Number.isFinite(cur) && cur > 0) {
      usedBytes  = cur;
      totalBytes = (Number.isFinite(max) && max > 0 && max < hostTotal) ? max : hostTotal;
      scope      = 'container';
    }
  } catch {
    try {
      // cgroup v1
      const cur = Number(fs.readFileSync('/sys/fs/cgroup/memory/memory.usage_in_bytes', 'utf8').trim());
      const max = Number(fs.readFileSync('/sys/fs/cgroup/memory/memory.limit_in_bytes', 'utf8').trim());
      if (Number.isFinite(cur) && cur > 0) {
        usedBytes  = cur;
        totalBytes = (Number.isFinite(max) && max > 0 && max < hostTotal) ? max : hostTotal;
        scope      = 'container';
      }
    } catch {}
  }

  return {
    scope,
    usedBytes,
    totalBytes,
    usedPct: totalBytes > 0 ? Math.min(100, Math.round((usedBytes / totalBytes) * 1000) / 10) : 0,
    rssBytes: pm.rss,
    heapUsedBytes: pm.heapUsed,
    heapTotalBytes: pm.heapTotal,
  };
}

// ── Linux NIC byte counters (/proc/net/dev) ──────────────────────────────────
function readLinuxNicBytes() {
  try {
    const raw = fs.readFileSync('/proc/net/dev', 'utf8');
    let rx = 0, tx = 0;
    for (const line of raw.split('\n').slice(2)) {
      const m = /^\s*([^:]+):\s*(.+)$/.exec(line);
      if (!m) continue;
      const iface = m[1].trim();
      if (iface === 'lo') continue;
      const cols = m[2].trim().split(/\s+/);
      if (cols.length >= 9) {
        rx += Number(cols[0]) || 0;
        tx += Number(cols[8]) || 0;
      }
    }
    return { rx, tx };
  } catch {
    return null;
  }
}

// ── Disk helpers (DATA_PATH statfs) ──────────────────────────────────────────
let cachedDisk = { path: process.env.DATA_PATH || '/data', totalBytes: 0, freeBytes: 0, usedBytes: 0, usedPct: 0 };
let lastDiskAt = 0;

function readDisk(now) {
  if (now - lastDiskAt < 10_000 && cachedDisk.totalBytes > 0) return cachedDisk;
  lastDiskAt = now;
  const dataPath = process.env.DATA_PATH || '/data';
  try {
    const target = fs.existsSync(dataPath) ? dataPath : process.cwd();
    if (typeof fs.statfsSync === 'function') {
      const st = fs.statfsSync(target);
      const totalBytes = Number(st.bsize) * Number(st.blocks);
      const freeBytes  = Number(st.bsize) * Number(st.bavail);
      const usedBytes  = Math.max(0, totalBytes - freeBytes);
      cachedDisk = {
        path: dataPath,
        totalBytes,
        freeBytes,
        usedBytes,
        usedPct: totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 1000) / 10 : 0,
      };
    }
  } catch {}
  return cachedDisk;
}

// ── GPU auto-detection & polling (NVIDIA / AMD sysfs / VAAPI) ────────────────
let gpuState = { available: false, vendor: null, name: null, mode: 'none', utilPct: null, encPct: null, memUsedBytes: null, memTotalBytes: null, memPct: null, tempC: null, device: null };
let nvidiaAvailable = null; // null = untested, true/false
let nvidiaBusy = false;
let amdCardDir = null;

function probeAmdSysfs() {
  try {
    const entries = fs.readdirSync('/sys/class/drm');
    for (const name of entries) {
      if (!/^card\d+$/.test(name)) continue;
      const devDir = path.join('/sys/class/drm', name, 'device');
      const busyFile = path.join(devDir, 'gpu_busy_percent');
      if (fs.existsSync(busyFile)) return devDir;
    }
  } catch {}
  return null;
}

function readAmdGpu(devDir) {
  try {
    const utilPct = Number(fs.readFileSync(path.join(devDir, 'gpu_busy_percent'), 'utf8').trim());
    let memUsedBytes = null, memTotalBytes = null, memPct = null, tempC = null;
    try { memUsedBytes = Number(fs.readFileSync(path.join(devDir, 'mem_info_vram_used'), 'utf8').trim()); } catch {}
    try { memTotalBytes = Number(fs.readFileSync(path.join(devDir, 'mem_info_vram_total'), 'utf8').trim()); } catch {}
    if (memUsedBytes != null && memTotalBytes > 0) memPct = Math.round((memUsedBytes / memTotalBytes) * 1000) / 10;
    try {
      const hwmons = fs.readdirSync(path.join(devDir, 'hwmon'));
      if (hwmons[0]) {
        const mc = Number(fs.readFileSync(path.join(devDir, 'hwmon', hwmons[0], 'temp1_input'), 'utf8').trim());
        if (Number.isFinite(mc)) tempC = Math.round(mc / 1000);
      }
    } catch {}
    gpuState = {
      available: true, vendor: 'amd', name: 'AMD GPU', mode: 'sysfs',
      utilPct: Number.isFinite(utilPct) ? utilPct : null,
      encPct: null, memUsedBytes, memTotalBytes, memPct, tempC, device: devDir,
    };
  } catch {}
}

function pollNvidia() {
  if (nvidiaAvailable === false || nvidiaBusy) return;
  nvidiaBusy = true;
  execFile('nvidia-smi', [
    '--query-gpu=name,utilization.gpu,utilization.encoder,memory.used,memory.total,temperature.gpu',
    '--format=csv,noheader,nounits',
  ], { timeout: 2500 }, (err, stdout) => {
    nvidiaBusy = false;
    if (err || !stdout || !stdout.trim()) {
      if (nvidiaAvailable === null) {
        nvidiaAvailable = false;
        detectFallbackGpu();
      }
      return;
    }
    nvidiaAvailable = true;
    const line = stdout.trim().split(/\r?\n/)[0];
    const parts = line.split(',').map(s => s.trim());
    const num = s => { const n = Number(s); return Number.isFinite(n) ? n : null; };
    const memUsedMb  = num(parts[3]);
    const memTotalMb = num(parts[4]);
    gpuState = {
      available: true,
      vendor: 'nvidia',
      name: parts[0] || 'NVIDIA GPU',
      mode: 'nvidia-smi',
      utilPct: num(parts[1]),
      encPct: num(parts[2]),
      memUsedBytes: memUsedMb != null ? Math.round(memUsedMb * 1024 * 1024) : null,
      memTotalBytes: memTotalMb != null ? Math.round(memTotalMb * 1024 * 1024) : null,
      memPct: (memUsedMb != null && memTotalMb > 0) ? Math.round((memUsedMb / memTotalMb) * 1000) / 10 : null,
      tempC: num(parts[5]),
      device: 'nvidia',
    };
  });
}

function detectFallbackGpu() {
  amdCardDir = probeAmdSysfs();
  if (amdCardDir) {
    readAmdGpu(amdCardDir);
    return;
  }
  // Check for Linux VAAPI render node (Intel / AMD iGPU passed via /dev/dri)
  try {
    const nodes = fs.readdirSync('/dev/dri').filter(n => /^renderD\d+$/.test(n)).sort();
    if (nodes.length) {
      let vendor = 'vaapi';
      let name = 'VAAPI GPU';
      try {
        const vid = fs.readFileSync(`/sys/class/drm/${nodes[0]}/device/vendor`, 'utf8').trim().toLowerCase();
        if (vid === '0x8086') { vendor = 'intel'; name = 'Intel Quick Sync (VAAPI)'; }
        else if (vid === '0x1002') { vendor = 'amd'; name = 'AMD VAAPI GPU'; }
      } catch {}
      gpuState = {
        available: true, vendor, name, mode: 'vaapi',
        utilPct: null, encPct: null, memUsedBytes: null, memTotalBytes: null, memPct: null, tempC: null,
        device: `/dev/dri/${nodes[0]}`,
      };
    }
  } catch {}
}

// ── Sampler loop ─────────────────────────────────────────────────────────────
let prevOsCpu   = readOsCpuTotals();
let prevProcCpu = process.cpuUsage();
let prevCgUsec  = readCgroupCpuUsec();
let prevNic     = readLinuxNicBytes();
let prevTs      = Date.now();
let tickCount   = 0;
let timer       = null;
const listeners = new Set();

function round1(n) { return Math.round(n * 10) / 10; }
function round2(n) { return Math.round(n * 100) / 100; }

function sampleOnce(now = Date.now()) {
  const dtSec = Math.max(0.25, (now - prevTs) / 1000);
  prevTs = now;
  tickCount++;

  // Host CPU %
  const curOs = readOsCpuTotals();
  const dTotal = curOs.total - prevOsCpu.total;
  const dIdle  = curOs.idle - prevOsCpu.idle;
  prevOsCpu = curOs;
  const cpuPct = dTotal > 0 ? Math.max(0, Math.min(100, round1(((dTotal - dIdle) / dTotal) * 100))) : 0;

  // Node process CPU % (normalized to 0..100 across available cores)
  const curProc = process.cpuUsage();
  const dProcUsec = (curProc.user - prevProcCpu.user) + (curProc.system - prevProcCpu.system);
  prevProcCpu = curProc;
  const effCores = readCgroupCpuQuotaCores() || curOs.cores;
  const nodeCpuPct = Math.max(0, Math.min(100, round1((dProcUsec / (dtSec * 1e6 * effCores)) * 100)));

  // Container CPU % (includes ffmpeg child processes on Linux Docker)
  let containerCpuPct = null;
  const curCg = readCgroupCpuUsec();
  if (curCg != null && prevCgUsec != null && curCg >= prevCgUsec) {
    containerCpuPct = Math.max(0, Math.min(100, round1(((curCg - prevCgUsec) / (dtSec * 1e6 * effCores)) * 100)));
  }
  prevCgUsec = curCg;

  // Memory & Disk
  const mem  = readMemory();
  const disk = readDisk(now);

  // App-level stream throughput (Mbps = bytes * 8 / dtSec / 1_000_000)
  const dOut = Math.max(0, totalStreamOutBytes - prevStreamOutBytes);
  const dIn  = Math.max(0, totalStreamInBytes - prevStreamInBytes);
  prevStreamOutBytes = totalStreamOutBytes;
  prevStreamInBytes  = totalStreamInBytes;
  const outMbps = round2((dOut * 8) / (dtSec * 1_000_000));
  const inMbps  = round2((dIn * 8) / (dtSec * 1_000_000));

  // Per-room throughput & stale pruning
  for (const [rid, r] of roomTraffic) {
    const rOut = Math.max(0, r.outBytes - r.prevOut);
    const rIn  = Math.max(0, r.inBytes - r.prevIn);
    r.prevOut = r.outBytes;
    r.prevIn  = r.inBytes;
    r.outMbps = round2((rOut * 8) / (dtSec * 1_000_000));
    r.inMbps  = round2((rIn * 8) / (dtSec * 1_000_000));
    if (rOut === 0 && rIn === 0 && now - r.lastActiveAt > 60_000) roomTraffic.delete(rid);
  }

  // Linux NIC throughput
  let nicRxMbps = null, nicTxMbps = null;
  const curNic = readLinuxNicBytes();
  if (curNic && prevNic) {
    nicRxMbps = round2((Math.max(0, curNic.rx - prevNic.rx) * 8) / (dtSec * 1_000_000));
    nicTxMbps = round2((Math.max(0, curNic.tx - prevNic.tx) * 8) / (dtSec * 1_000_000));
  }
  prevNic = curNic;

  // GPU refresh (every 2 ticks = 4s for nvidia-smi, every tick for AMD sysfs)
  if (nvidiaAvailable === null || (nvidiaAvailable === true && tickCount % 2 === 0)) pollNvidia();
  else if (amdCardDir) readAmdGpu(amdCardDir);

  const point = {
    ts: now,
    cpuPct,
    nodeCpuPct,
    containerCpuPct,
    memPct: mem.usedPct,
    memUsedBytes: mem.usedBytes,
    memTotalBytes: mem.totalBytes,
    rssBytes: mem.rssBytes,
    outMbps,
    inMbps,
    nicRxMbps,
    nicTxMbps,
    gpuPct: gpuState.utilPct,
    gpuEncPct: gpuState.encPct,
    gpuMemPct: gpuState.memPct,
    gpuTempC: gpuState.tempC,
  };

  history.push(point);
  if (history.length > MAX_POINTS) history.shift();

  for (const fn of listeners) {
    try { fn(point); } catch {}
  }
  return point;
}

function start() {
  if (timer) return;
  pollNvidia();
  sampleOnce();
  timer = setInterval(() => sampleOnce(), SAMPLE_MS);
  timer.unref();
}

function onSample(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function snapshot() {
  const latest = history[history.length - 1] || sampleOnce();
  const mem = readMemory();
  const disk = readDisk(Date.now());
  return {
    sampleMs: SAMPLE_MS,
    maxPoints: MAX_POINTS,
    latest,
    history: history.slice(),
    host: {
      platform: os.platform(),
      arch: os.arch(),
      cores: os.cpus().length || 1,
      cpuModel: (os.cpus()[0]?.model || '').trim(),
      loadAvg: os.platform() === 'win32' ? null : os.loadavg().map(round2),
      uptimeSec: Math.floor(process.uptime()),
      memScope: mem.scope,
      heapUsedBytes: mem.heapUsedBytes,
      heapTotalBytes: mem.heapTotalBytes,
      rssBytes: mem.rssBytes,
      totalStreamOutBytes,
      totalStreamInBytes,
    },
    disk,
    gpu: { ...gpuState },
  };
}

function resetForTests() {
  history.length = 0;
  totalStreamInBytes = totalStreamOutBytes = prevStreamInBytes = prevStreamOutBytes = 0;
  roomTraffic.clear();
}

module.exports = {
  SAMPLE_MS,
  MAX_POINTS,
  start,
  sampleOnce,
  onSample,
  snapshot,
  recordStreamIn,
  recordStreamOut,
  getRoomBandwidth,
  resetForTests,
};
