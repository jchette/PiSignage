import { readFileSync } from 'node:fs';
import { config } from '../config.js';
import { connectedDeviceCount } from '../ws/registry.js';

/**
 * In-process sampler for the server's own memory/CPU, exposed through the MCP
 * `server_health` tool. Samples once a minute and keeps 24h in memory (reset
 * by the daily 4 AM self-restart, which is fine — the interesting signal is
 * growth since the last restart, i.e. the @libsql/client leak; see CLAUDE.md).
 *
 * "Memory" prefers the container's cgroup usage (what Railway meters and
 * enforces the limit against) and falls back to process RSS.
 */

const SAMPLE_MS = 60_000;
const MAX_SAMPLES = 24 * 60;
/** Minimum samples in the 15-minute window before CPU can raise an alert. */
const MIN_CPU_SAMPLES = 5;
const MB = 1024 * 1024;

interface Sample {
  at: number;
  memoryMb: number;
  rssMb: number;
  heapUsedMb: number;
  /** CPU over the last interval, as % of one core. */
  cpuPct: number;
}

const samples: Sample[] = [];
let lastCpu = process.cpuUsage();
let lastAt = Date.now();

function readNumber(path: string): number | null {
  try {
    const raw = readFileSync(path, 'utf8').trim();
    if (raw === 'max') return null;
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

/** cgroup v2, then v1. Null off-Linux / outside a container. */
function cgroupMemory(): { usedBytes: number | null; limitBytes: number | null } {
  const v2Used = readNumber('/sys/fs/cgroup/memory.current');
  if (v2Used != null) {
    return { usedBytes: v2Used, limitBytes: readNumber('/sys/fs/cgroup/memory.max') };
  }
  const v1Used = readNumber('/sys/fs/cgroup/memory/memory.usage_in_bytes');
  const v1Limit = readNumber('/sys/fs/cgroup/memory/memory.limit_in_bytes');
  // v1 reports an absurd number (~2^63) when unlimited.
  return { usedBytes: v1Used, limitBytes: v1Limit != null && v1Limit < 2 ** 50 ? v1Limit : null };
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function takeSample(): void {
  const now = Date.now();
  const cpu = process.cpuUsage(lastCpu); // delta, microseconds
  const elapsedMs = Math.max(1, now - lastAt);
  lastCpu = process.cpuUsage();
  lastAt = now;
  const mem = process.memoryUsage();
  const cg = cgroupMemory();
  samples.push({
    at: now,
    memoryMb: round1((cg.usedBytes ?? mem.rss) / MB),
    rssMb: round1(mem.rss / MB),
    heapUsedMb: round1(mem.heapUsed / MB),
    cpuPct: round1(((cpu.user + cpu.system) / 1000 / elapsedMs) * 100),
  });
  if (samples.length > MAX_SAMPLES) samples.splice(0, samples.length - MAX_SAMPLES);
}

export function startServerMetrics(): void {
  // Reset the CPU baseline once the server is up, so boot work (module loading,
  // DB connect) doesn't show as a CPU spike in the first sample after every
  // daily restart. The first sample lands a minute later.
  lastCpu = process.cpuUsage();
  lastAt = Date.now();
  setInterval(takeSample, SAMPLE_MS).unref();
}

export type Level = 'ok' | 'warn' | 'crit';

export function memoryLimitMb(): number {
  const limit = cgroupMemory().limitBytes;
  return limit != null ? Math.round(limit / MB) : config.serverMemoryLimitMb;
}

/** Memory % of the container limit: warn at 70, critical at 85. */
export function memoryLevel(pct: number): Level {
  if (pct >= 85) return 'crit';
  if (pct >= 70) return 'warn';
  return 'ok';
}

/** Sustained CPU (15-minute average, % of one core): warn at 70, critical at 90. */
export function cpuLevel(avgPct: number): Level {
  if (avgPct >= 90) return 'crit';
  if (avgPct >= 70) return 'warn';
  return 'ok';
}

function avg(xs: number[]): number {
  return xs.length ? round1(xs.reduce((a, b) => a + b, 0) / xs.length) : 0;
}

export function serverHealth() {
  if (samples.length === 0) takeSample();
  const latest = samples[samples.length - 1];
  const limitMb = memoryLimitMb();
  const memPct = round1((latest.memoryMb / limitMb) * 100);
  const since = (ms: number) => samples.filter((s) => s.at >= Date.now() - ms);
  const last15 = since(15 * 60_000);
  const cpuAvg15 = avg(last15.map((s) => s.cpuPct));
  // Don't judge CPU on a couple of minutes of data (e.g. right after a restart).
  const cpuJudged = last15.length >= MIN_CPU_SAMPLES;
  const cpuLvl: Level = cpuJudged ? cpuLevel(cpuAvg15) : 'ok';
  const hourAgo = samples.find((s) => s.at >= Date.now() - 60 * 60_000);
  const peak = samples.reduce((m, s) => (s.memoryMb > m.memoryMb ? s : m), latest);
  const level: Level =
    memoryLevel(memPct) === 'crit' || cpuLvl === 'crit'
      ? 'crit'
      : memoryLevel(memPct) === 'warn' || cpuLvl === 'warn'
        ? 'warn'
        : 'ok';
  return {
    level,
    memory: {
      usedMb: latest.memoryMb,
      limitMb,
      usedPct: memPct,
      level: memoryLevel(memPct),
      processRssMb: latest.rssMb,
      heapUsedMb: latest.heapUsedMb,
      peakSinceRestartMb: peak.memoryMb,
      peakAt: new Date(peak.at).toISOString(),
      changeLastHourMb: hourAgo ? round1(latest.memoryMb - hourAgo.memoryMb) : null,
    },
    cpu: {
      lastMinutePct: latest.cpuPct,
      avg15MinPct: cpuAvg15,
      level: cpuLvl,
      samplesInWindow: last15.length,
      note: '% of one CPU core; the service is limited to 1 vCPU',
    },
    uptimeSec: Math.round(process.uptime()),
    connectedPlayers: connectedDeviceCount(),
    dailyRestart: `${config.restartAtLocalTime} ${config.restartTimezone} (bounds the @libsql/client memory leak)`,
    sampledMinutes: samples.length,
  };
}
