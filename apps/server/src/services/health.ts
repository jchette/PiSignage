import type { InferSelectModel } from 'drizzle-orm';
import type { schema } from '../db/index.js';
import { isDeviceOnline } from '../ws/registry.js';

/**
 * Player health evaluation for the MCP tools. Thresholds are hand-mirrored from
 * the dashboard's apps/dashboard/src/metrics.ts (there's no shared module
 * between server and dashboard — see CLAUDE.md), plus server-only checks the
 * dashboard shows implicitly: how long a player has been offline, and stale
 * heartbeats from a player whose socket is still up.
 */

type DeviceRow = InferSelectModel<typeof schema.devices>;
export type Level = 'ok' | 'warn' | 'crit';

export interface Alert {
  level: 'warn' | 'crit';
  player: string | null;
  code: string;
  message: string;
}

/** A player is "offline" (critical) after this long without a socket. Shorter
 *  gaps are warnings: the fleet reboots for OS patches at 3 AM and the server
 *  restarts at 4 AM, so brief disconnects are routine. */
const OFFLINE_CRIT_MS = 10 * 60_000;
/** Heartbeats every 15s; no metrics for this long while "online" is suspect. */
const STALE_METRICS_MS = 2 * 60_000;

const FLAG = {
  underVoltageNow: 0x1,
  throttledNow: 0x4,
  softTempNow: 0x8,
  underVoltageEver: 0x10000,
  throttledEver: 0x40000,
  softTempEver: 0x80000,
};

function tempLevel(c: number | null): Level {
  if (c == null) return 'ok';
  if (c >= 80) return 'crit';
  if (c >= 70) return 'warn';
  return 'ok';
}

function pctLevel(p: number | null): Level {
  if (p == null) return 'ok';
  if (p >= 90) return 'crit';
  if (p >= 75) return 'warn';
  return 'ok';
}

function powerHealth(flags: number | null): { level: Level; label: string } | null {
  if (flags == null) return null;
  if (flags & FLAG.underVoltageNow)
    return { level: 'crit', label: 'Undervoltage now (check PSU/cable)' };
  if (flags & FLAG.throttledNow) return { level: 'warn', label: 'CPU throttled now' };
  if (flags & FLAG.softTempNow) return { level: 'warn', label: 'Temperature-limited now' };
  if (flags & FLAG.underVoltageEver)
    return { level: 'warn', label: 'Undervoltage earlier since boot' };
  if (flags & FLAG.throttledEver) return { level: 'warn', label: 'Throttled earlier since boot' };
  if (flags & FLAG.softTempEver)
    return { level: 'warn', label: 'Temperature-limited earlier since boot' };
  return null;
}

function updateCheckLevel(at: Date | null, now: number): Level {
  if (at == null) return 'ok';
  const ageHours = (now - at.getTime()) / 3_600_000;
  if (ageHours >= 96) return 'crit';
  if (ageHours >= 48) return 'warn';
  return 'ok';
}

export function ago(at: Date | null, now = Date.now()): string | null {
  if (!at) return null;
  const sec = Math.max(0, Math.round((now - at.getTime()) / 1000));
  if (sec < 60) return `${sec}s ago`;
  const m = Math.floor(sec / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${m % 60}m ago`;
  return `${Math.floor(h / 24)}d ago`;
}

export function worst(levels: Level[]): Level {
  if (levels.includes('crit')) return 'crit';
  if (levels.includes('warn')) return 'warn';
  return 'ok';
}

export function evaluatePlayer(row: DeviceRow, now = Date.now()) {
  const online = isDeviceOnline(row.id);
  const alerts: Alert[] = [];
  const add = (level: Level, code: string, message: string) => {
    if (level !== 'ok') alerts.push({ level, player: row.name, code, message });
  };

  if (!online) {
    if (!row.lastSeenAt) {
      add('warn', 'never_connected', 'Has never connected');
    } else {
      const gap = now - row.lastSeenAt.getTime();
      add(
        gap >= OFFLINE_CRIT_MS ? 'crit' : 'warn',
        'offline',
        `Offline since ${ago(row.lastSeenAt, now)}${gap < OFFLINE_CRIT_MS ? ' (may be rebooting)' : ''}`,
      );
    }
  } else {
    if (row.metricsAt && now - row.metricsAt.getTime() >= STALE_METRICS_MS) {
      add('warn', 'stale_heartbeat', `Connected but no heartbeat since ${ago(row.metricsAt, now)}`);
    }
    // Screen state is only meaningful while connected and showing a URL.
    if (row.content?.type === 'url') {
      if (row.displayState === 'error-page') {
        add('crit', 'error_page', 'Kiosk stuck on browser error page (watchdog will retry)');
      } else if (row.displayState === 'unknown') {
        add('warn', 'screen_unknown', 'Screen state unknown (DevTools not answering)');
      }
    }
  }

  add(tempLevel(row.cpuTempC), 'cpu_temp', `CPU temperature ${row.cpuTempC}°C`);
  add(pctLevel(row.memUsedPct), 'memory', `Memory ${row.memUsedPct}% used`);
  add(pctLevel(row.diskUsedPct), 'disk', `Disk ${row.diskUsedPct}% used`);
  const power = powerHealth(row.throttledFlags);
  if (power) add(power.level, 'power', power.label);
  if (row.rebootPending) add('warn', 'reboot_pending', 'OS patch waiting on a reboot');
  add(
    updateCheckLevel(row.osUpdateCheckedAt, now),
    'os_updates_stale',
    `OS update check last succeeded ${ago(row.osUpdateCheckedAt, now)}`,
  );

  const level = worst(alerts.map((a) => a.level));
  return {
    status: {
      id: row.id,
      name: row.name,
      location: row.location,
      level,
      online,
      lastSeen: row.lastSeenAt?.toISOString() ?? null,
      lastSeenAgo: ago(row.lastSeenAt, now),
      screen: row.displayState ?? null,
      showing:
        row.content?.type === 'url'
          ? row.content.url
          : row.content?.type === 'blank'
            ? 'blank'
            : null,
      zoom: row.zoom,
      tv: {
        reported: row.tvState ?? 'unknown',
        lastCommanded: row.desiredTvPower == null ? null : row.desiredTvPower ? 'on' : 'off',
      },
      cpuTempC: row.cpuTempC,
      memUsedPct: row.memUsedPct,
      diskUsedPct: row.diskUsedPct,
      uptimeSec: row.uptimeSec,
      power: power?.label ?? (row.throttledFlags == null ? null : 'OK'),
      rebootPending: row.rebootPending,
      osUpdateCheckedAt: row.osUpdateCheckedAt?.toISOString() ?? null,
      agentVersion: row.agentVersion,
      autoUpdate: row.autoUpdate,
      metricsAgo: ago(row.metricsAt, now),
    },
    alerts,
  };
}
