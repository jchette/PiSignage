import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { eq } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { z } from 'zod';
import { db, schema } from '../db/index.js';
import { SCOPE_CONTROL, type McpAuth } from '../oauth/tokens.js';
import { applyRefresh, applyTvPower } from '../services/control.js';
import { type Alert, evaluatePlayer, worst } from '../services/health.js';
import { serverHealth } from '../services/server-metrics.js';
import { isDeviceOnline } from '../ws/registry.js';

/**
 * PiSignage MCP server: one instance per request (the endpoint is stateless),
 * scoped to the caller's org and granted scopes. Read tools are always
 * registered; control tools only with the `pisignage.control` scope, and they
 * go through the same services/control.ts paths as the dashboard.
 */

const INSTRUCTIONS = `PiSignage manages Raspberry Pi digital-signage players (each drives one TV
showing a web page). Start with fleet_summary: it gives every player's status, all current
alerts (most severe first) and the server's own health in one call — ideal for scheduled
checks. "crit" means act now (player offline >10 min, kiosk stuck on an error page,
undervoltage, overheating, disk/memory >=90%, server memory >=85% of its limit); "warn" is
worth mentioning. Brief disconnects around 3-4 AM US Eastern are routine (OS-patch reboots
and the server's daily restart).`;

type DeviceRow = typeof schema.devices.$inferSelect;

function json(value: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }] };
}

function fail(message: string) {
  return { content: [{ type: 'text' as const, text: message }], isError: true };
}

async function orgDevices(orgId: string): Promise<DeviceRow[]> {
  const rows = await db.query.devices.findMany({ where: eq(schema.devices.orgId, orgId) });
  return rows.sort((a, b) => a.name.localeCompare(b.name));
}

/** Resolve a player by id, exact name (case-insensitive), or unique partial name. */
function resolvePlayer(
  rows: DeviceRow[],
  query: string,
): { device: DeviceRow } | { error: string } {
  const q = query.trim().toLowerCase();
  const byId = rows.find((d) => d.id === query.trim());
  if (byId) return { device: byId };
  const exact = rows.filter((d) => d.name.toLowerCase() === q);
  if (exact.length === 1) return { device: exact[0] };
  const partial = rows.filter((d) => d.name.toLowerCase().includes(q));
  if (partial.length === 1) return { device: partial[0] };
  const names = rows.map((d) => d.name).join(', ');
  return {
    error:
      partial.length > 1
        ? `"${query}" matches several players (${partial.map((d) => d.name).join(', ')}); be more specific.`
        : `No player named "${query}". Players: ${names || 'none'}.`,
  };
}

const LEVEL_ORDER = { crit: 0, warn: 1 } as const;

function serverAlerts(health: ReturnType<typeof serverHealth>): Alert[] {
  const alerts: Alert[] = [];
  if (health.memory.level !== 'ok') {
    alerts.push({
      level: health.memory.level,
      player: null,
      code: 'server_memory',
      message: `Server memory ${health.memory.usedMb} MB = ${health.memory.usedPct}% of its ${health.memory.limitMb} MB limit`,
    });
  }
  if (health.cpu.level !== 'ok') {
    alerts.push({
      level: health.cpu.level,
      player: null,
      code: 'server_cpu',
      message: `Server CPU averaging ${health.cpu.avg15MinPct}% over 15 min`,
    });
  }
  return alerts;
}

async function snapshot(orgId: string) {
  const rows = await orgDevices(orgId);
  const now = Date.now();
  const players = rows.map((r) => evaluatePlayer(r, now));
  const server = serverHealth();
  const alerts = [...players.flatMap((p) => p.alerts), ...serverAlerts(server)].sort(
    (a, b) => LEVEL_ORDER[a.level] - LEVEL_ORDER[b.level],
  );
  return { rows, players, server, alerts };
}

export function buildMcpServer(auth: McpAuth, log: FastifyBaseLogger): McpServer {
  const server = new McpServer(
    { name: 'pisignage', title: 'PiSignage', version: '1.0.0' },
    { instructions: INSTRUCTIONS },
  );
  const canControl = auth.scopes.includes(SCOPE_CONTROL);
  const read = { readOnlyHint: true, openWorldHint: false } as const;

  server.registerTool(
    'fleet_summary',
    {
      title: 'Fleet summary',
      description:
        'One-call health check: every player (online, screen state, key metrics), all current alerts sorted most-severe first, and the server’s memory/CPU. Use this for scheduled status checks.',
      annotations: read,
    },
    async () => {
      const { players, server: health, alerts } = await snapshot(auth.orgId);
      const online = players.filter((p) => p.status.online).length;
      const crit = alerts.filter((a) => a.level === 'crit').length;
      const warn = alerts.length - crit;
      const overall = worst([...players.map((p) => p.status.level), health.level]);
      return json({
        checkedAt: new Date().toISOString(),
        overall,
        headline:
          overall === 'ok'
            ? `All ${players.length} players healthy (${online}/${players.length} online); server OK.`
            : `${crit} critical and ${warn} warning alert(s); ${online}/${players.length} players online.`,
        alerts,
        players: players.map(({ status: s }) => ({
          name: s.name,
          level: s.level,
          online: s.online,
          lastSeenAgo: s.lastSeenAgo,
          screen: s.screen,
          showing: s.showing,
          cpuTempC: s.cpuTempC,
          memUsedPct: s.memUsedPct,
          diskUsedPct: s.diskUsedPct,
          tv: s.tv.reported,
        })),
        server: {
          level: health.level,
          memoryUsedMb: health.memory.usedMb,
          memoryLimitMb: health.memory.limitMb,
          memoryUsedPct: health.memory.usedPct,
          cpuAvg15MinPct: health.cpu.avg15MinPct,
          uptimeSec: health.uptimeSec,
        },
      });
    },
  );

  server.registerTool(
    'get_player',
    {
      title: 'Get player details',
      description:
        'Full status for one player by name (or id): online/last seen, what the screen is actually showing, URL, CPU temp, memory, disk, power/undervoltage, TV power, pending reboot, OS-update check, agent version, groups, and its alerts.',
      inputSchema: {
        player: z.string().describe('Player name (case-insensitive, partial OK) or id'),
      },
      annotations: read,
    },
    async ({ player }) => {
      const rows = await orgDevices(auth.orgId);
      const found = resolvePlayer(rows, player);
      if ('error' in found) return fail(found.error);
      const { status, alerts } = evaluatePlayer(found.device);
      const groups = await db
        .select({ name: schema.groups.name })
        .from(schema.deviceGroups)
        .innerJoin(schema.groups, eq(schema.groups.id, schema.deviceGroups.groupId))
        .where(eq(schema.deviceGroups.deviceId, found.device.id));
      return json({ ...status, groups: groups.map((g) => g.name), alerts });
    },
  );

  server.registerTool(
    'list_alerts',
    {
      title: 'List alerts',
      description:
        'Every current problem across players and the server, most severe first. Empty list means all healthy.',
      inputSchema: {
        min_level: z
          .enum(['warn', 'crit'])
          .optional()
          .describe('Only alerts at or above this level (default: warn = all)'),
      },
      annotations: read,
    },
    async ({ min_level }) => {
      const { alerts } = await snapshot(auth.orgId);
      return json({
        checkedAt: new Date().toISOString(),
        alerts: min_level === 'crit' ? alerts.filter((a) => a.level === 'crit') : alerts,
      });
    },
  );

  server.registerTool(
    'server_health',
    {
      title: 'Server health',
      description:
        'The PiSignage cloud server’s own memory (vs. its container limit, with peak and last-hour growth — it has a known slow leak bounded by a daily restart) and CPU, uptime, and connected player count.',
      annotations: read,
    },
    async () => {
      const health = serverHealth();
      return json({ ...health, alerts: serverAlerts(health) });
    },
  );

  server.registerTool(
    'list_schedules',
    {
      title: 'List schedules',
      description:
        'Scheduled actions (show a URL, blank the screen, or TV on/off) with their target player/group, time, and days, in the org’s time zone.',
      annotations: read,
    },
    async () => {
      const [rows, devices, groups, org] = await Promise.all([
        db.query.schedules.findMany({ where: eq(schema.schedules.orgId, auth.orgId) }),
        orgDevices(auth.orgId),
        db.query.groups.findMany({ where: eq(schema.groups.orgId, auth.orgId) }),
        db.query.orgs.findFirst({ where: eq(schema.orgs.id, auth.orgId) }),
      ]);
      const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
      const targetName = (type: string, id: string) =>
        (type === 'device' ? devices.find((d) => d.id === id) : groups.find((g) => g.id === id))
          ?.name ?? '(deleted)';
      return json({
        timezone: org?.timezone ?? null,
        schedules: rows.map((s) => {
          const p = s.payload as Record<string, unknown>;
          return {
            name: s.name,
            enabled: s.enabled,
            target: `${s.targetType} ${targetName(s.targetType, s.targetId)}`,
            action:
              s.action === 'tv_power'
                ? `TV ${p.on ? 'on' : 'off'}`
                : p.type === 'url'
                  ? `show ${String(p.url)}`
                  : 'blank screen',
            when:
              s.kind === 'once'
                ? `${s.date} at ${s.time}`
                : `${s.time} on ${(s.daysOfWeek ?? '')
                    .split(',')
                    .filter(Boolean)
                    .map((d) => DAYS[Number(d)])
                    .join(', ')}`,
          };
        }),
      });
    },
  );

  if (canControl) {
    const audit = (action: string, device: DeviceRow, extra: Record<string, unknown> = {}) =>
      log.info(
        {
          user: auth.email,
          clientId: auth.clientId,
          deviceId: device.id,
          player: device.name,
          ...extra,
        },
        `[mcp] ${action}`,
      );

    server.registerTool(
      'restart_player_browser',
      {
        title: 'Restart player browser',
        description:
          'Relaunch the kiosk browser on one player (same as the dashboard’s "Restart browser"). Use to clear a stuck or frozen screen. The TV flashes briefly. Only works while the player is online.',
        inputSchema: {
          player: z.string().describe('Player name (case-insensitive, partial OK) or id'),
        },
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async ({ player }) => {
        const found = resolvePlayer(await orgDevices(auth.orgId), player);
        if ('error' in found) return fail(found.error);
        const d = found.device;
        if (!isDeviceOnline(d.id)) {
          return fail(
            `${d.name} is offline (last seen ${evaluatePlayer(d).status.lastSeenAgo ?? 'never'}); nothing was sent.`,
          );
        }
        const delivered = applyRefresh(d.id);
        audit('restart_player_browser', d, { delivered });
        return delivered
          ? json({
              ok: true,
              player: d.name,
              message: `Browser restart sent to ${d.name}. Its screen state should read "ok" within about a minute.`,
            })
          : fail(`Couldn't deliver the restart to ${d.name}.`);
      },
    );

    server.registerTool(
      'set_tv_power',
      {
        title: 'Set TV power',
        description:
          'Turn one player’s TV on or off over HDMI-CEC. The setting is remembered and re-applied if the player reconnects or loses power. Note schedules may change it again later.',
        inputSchema: {
          player: z.string().describe('Player name (case-insensitive, partial OK) or id'),
          on: z.boolean().describe('true = turn TV on, false = turn TV off'),
        },
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async ({ player, on }) => {
        const found = resolvePlayer(await orgDevices(auth.orgId), player);
        if ('error' in found) return fail(found.error);
        const d = found.device;
        const delivered = await applyTvPower(d.id, auth.orgId, on);
        audit('set_tv_power', d, { on, delivered });
        return json({
          ok: true,
          player: d.name,
          tv: on ? 'on' : 'off',
          delivered,
          message: delivered
            ? `TV ${on ? 'on' : 'off'} sent to ${d.name}.`
            : `${d.name} is offline; the TV will be turned ${on ? 'on' : 'off'} when it reconnects.`,
        });
      },
    );
  }

  return server;
}
