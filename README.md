# PiSignage

Cloud-controlled Raspberry Pi digital signage. Each Pi drives a TV (currently a
URL per screen), controlled from a web dashboard — with device grouping,
scheduling, HDMI-CEC TV power, per-device health monitoring, per-TV zoom,
opt-in agent auto-update, a kiosk watchdog that recovers from browser error
pages, and an MCP endpoint so AI agents (Claude, ChatGPT) can monitor and
control the fleet.

## Architecture

```
 React Dashboard  ──HTTPS──▶  Cloud Control Plane  ◀──WSS──  Pi Agent ──▶ Chromium kiosk
 (browser)        ◀──SSE───   (Node/Fastify + Turso)  cmds            │   libcec ──▶ TV
 AI agents        ──MCP───▶   (/mcp, OAuth sign-in)
```

- **Devices sit behind NAT/firewall.** Each Pi holds one persistent **outbound**
  WebSocket to the cloud; commands are pushed down it. No port forwarding.
- **Single-instance** today (in-memory device registry + SSE fan-out). Scaling
  horizontally later means backing those with Redis pub/sub.

### Monorepo layout

| Path | What it is |
| --- | --- |
| `packages/shared` | Wire-protocol types + zod schemas shared by server and agent |
| `apps/server` | Fastify API, WebSocket device gateway, SSE, Turso/Drizzle DB |
| `apps/dashboard` | React + Vite admin dashboard |
| `apps/agent` | Node agent that runs on each Pi (pairing, kiosk, CEC, heartbeat) |

## Tech choices

- **Node/TypeScript** end to end, **React** dashboard.
- **Turso (libSQL/SQLite)** via **Drizzle** — local dev is a plain file, prod is
  Turso cloud (same `@libsql/client` driver, different `DATABASE_URL`).
- **Fastify** + `@fastify/websocket`; SSE for dashboard live updates.
- Hosting: **Railway** runs the server, which also serves the built React
  dashboard from the same origin (one deploy, no CORS). Service settings are
  infrastructure-as-code in [`.railway/railway.ts`](.railway/railway.ts) — see
  [DEPLOY.md](DEPLOY.md).

## Local development

Prereqs: Node 20+ (uses npm workspaces — no pnpm/Docker needed).

```bash
npm install

# 1. Server
cd apps/server
cp .env.example .env          # default DATABASE_URL is a local sqlite file
npm run db:push               # create tables
npm run db:seed               # create org + admin (admin@example.com / changeme)
npm run dev                   # http://localhost:4000

# 2. Dashboard (new terminal)
cd apps/dashboard
npm run dev                   # http://localhost:5173  (proxies /api to the server)

# 3. Agent (new terminal) — runs in "console display" mode on non-Linux
cd apps/agent
cp .env.example .env
npm run dev                   # prints a pairing code to the console
```

Then open the dashboard, sign in, click **Add device**, and enter the pairing
code the agent printed. Set a URL on the device card and watch the agent receive
it. On a real Pi the agent auto-detects Linux and drives a Chromium kiosk instead
of logging.

### Handy root scripts

```bash
npm run dev:server      # run a single workspace
npm run dev:dashboard
npm run dev:agent
npm run build           # build all workspaces
```

## Deploying the agent to a Pi

Use **Raspberry Pi OS (64-bit, _with desktop_)** on a Pi plugged into the TV (any
HDMI port — CEC is auto-detected). There are two ways to provision; both end with
a pairing code on the TV that you claim in the dashboard. Full walkthrough:
[PROVISIONING.md](PROVISIONING.md).

### Quick install (on a running Pi)

Boot to the desktop, get on the network, open a **Terminal as the `pi` user**
(**not** `sudo`), and run:

```bash
curl -fsSL https://raw.githubusercontent.com/jchette/PiSignage/main/apps/agent/deploy/install.sh | bash
```

You'll be prompted for the sudo password once (apt packages + autologin + linger);
everything else stays user-local. When it finishes, **reboot once** (`sudo reboot`)
so autologin and the hidden cursor take effect. **Re-running the same command
updates the agent** to the latest build.

The installer keeps a clean, user-local footprint (no `/opt`, no system service):

- installs **Node 22** at `~/.local/node` and clones the repo to `~/pisignage`
- builds and runs the agent as a **systemd _user_ service** that comes up at boot
  (Desktop Autologin + linger)
- installs `git`, Chromium, and `v4l-utils` (CEC via `cec-ctl`) only if missing
- disables screen blanking, hides the cursor for kiosk use, and persists logs
- configures `unattended-upgrades` for daily OS security patches with a fixed
  3 AM automatic reboot (see [Security updates](#security-updates))

Logs: `systemctl --user status pisignage-agent` /
`journalctl --user -u pisignage-agent -f`.

### Flash-and-go (auto-install on first boot)

No SSH or typing on the Pi: Raspberry Pi Imager sets up the OS + network, and a
first-boot hook runs the installer for you. Imager username **must** be `pi`. See
[PROVISIONING.md](PROVISIONING.md) → _Method 2_.

> The kiosk launch command (`PISIGNAGE_KIOSK_CMD`), the CEC device, and the
> server URL (`PISIGNAGE_SERVER`) are all auto-detected/defaulted and overridable
> via env vars.

### Kiosk watchdog

If a page fails to load (network or server outage), Chromium stays open on its
"This site can't be reached" page instead of retrying. The agent launches
Chromium with a localhost-only DevTools port (`PISIGNAGE_DEVTOOLS_PORT`,
default 9222) and its own profile, checks every 30s what the screen is actually
showing, and relaunches the browser once the content URL answers again — never
in a loop during an outage, with backoff if relaunching doesn't help. It also
catches a crashed page ("Aw, Snap!") — the URL doesn't change and the browser
keeps running, so it asks the page to evaluate a trivial expression each check
and relaunches after two unanswered checks in a row. The
result is reported as the **Screen** tile on each dashboard card (`OK` /
`Error page` / `Unknown`), with a red banner when a player is stuck. Look for
`[kiosk]` lines in `journalctl --user -u pisignage-agent` to see what it did.

## Security updates

Every Pi runs Debian's `unattended-upgrades` (configured by `install.sh`,
config shipped at [`apps/agent/deploy/52pisignage-unattended-upgrades`](apps/agent/deploy/52pisignage-unattended-upgrades)):
security-only patches, checked daily, with an automatic reboot at a fixed
**3 AM** across the whole fleet if one is needed. The reboot time is
deliberately synchronized rather than staggered — all screens coming back
together stays in sync; staggering would let one screen's content rotation
drift from the others. This patches the OS, kernel, and — most importantly for
a kiosk that renders a remote page 24/7 — Chromium, none of which were touched
after initial install before this existed.

Two caveats worth knowing:
- This relies on the security-origins list the `unattended-upgrades` package
  ships by default for the distro; it's not overridden here.
- Debian's Chromium package doesn't have as fast a dedicated security channel
  as some other distros' browser packages, so patches can lag upstream Chrome
  by a bit. This gets the standard mechanism, not a same-day guarantee.
- **Known gap (found 2026-12-10): Chromium is not actually being patched.**
  Raspberry Pi OS ships Chromium from `archive.raspberrypi.com`, which the
  default security-origins list doesn't cover. On pisignage-01, apt's history
  shows Chromium updated only once (a manual full upgrade on 2026-07-30), never
  by `unattended-upgrades`. Fixing it means adding that origin to
  `Unattended-Upgrade::Origins-Pattern` (or a scheduled `apt-get install
  --only-upgrade chromium`), plus restarting the kiosk after an upgrade, since
  a running Chromium whose files are replaced on disk can crash its tabs.

Each device's last successful update check and whether a reboot is pending are
reported in its heartbeat and shown on the dashboard device card.

## AI agents (MCP)

The server exposes an [MCP](https://modelcontextprotocol.io) endpoint at
`https://<your-server>/mcp` (also shown in the dashboard under **Settings →
Connected AI apps**). Add it as a custom connector in Claude.ai or ChatGPT; it
opens a PiSignage sign-in page where you log in with your dashboard account.

| Tool | What it does |
| --- | --- |
| `fleet_summary` | Every player's status, all current alerts (most severe first), and server health in one call — use it for scheduled checks |
| `get_player` | Full detail for one player by name |
| `list_alerts` | Current problems across players and the server |
| `server_health` | Server memory vs. its limit (with peak and growth), CPU, uptime, connected players |
| `list_schedules` | Scheduled content and TV-power actions |
| `restart_player_browser` | Relaunch one player's browser *(control)* |
| `set_tv_power` | Turn one player's TV on/off *(control)* |

The two control tools only exist if you leave **Allow controlling players**
checked when signing in; uncheck it for read-only access. MCP tools only answer
when asked, so for alerts, set up a scheduled task in your AI app that calls
`fleet_summary` and reports anything not `ok`. Revoke an app any time from
Settings → Connected AI apps (it's cut off immediately); control actions are
logged on the server with an `[mcp]` prefix.

## Roadmap

- **Phase 0 ✅** Monorepo scaffold, shared protocol, local dev loop.
- **Phase 1 ✅** Pair a Pi, push a URL, live online status — end to end.
- **Phase 2 ✅** HDMI-CEC TV on/off + reboot (validated on a Pi 5 → Samsung TV).
- **Phase 3 ✅** Device groups + scheduler (content changes + TV power windows).
- **Health monitoring ✅** Per-device CPU temp, uptime, memory, disk, and
  undervoltage/throttle, surfaced on the dashboard.
- **Provisioning ✅** Hardened `curl | bash` installer + flash-and-go first-boot
  setup (see [PROVISIONING.md](PROVISIONING.md)).
- **Per-TV zoom ✅** Chromium device-scale-factor per device — fixes tiny
  content on 4K panels.
- **Agent auto-update ✅** Opt-in per device from the dashboard; the agent
  checks a few minutes after starting and then every 6 hours, and pulls,
  rebuilds, and restarts itself when there's a new commit (off by default).
- **OS security updates ✅** `unattended-upgrades` on every Pi — daily
  security-only checks, synchronized 3 AM reboot; status surfaced on the
  dashboard. See [Security updates](#security-updates).
- **Kiosk watchdog ✅** Detects a player stuck on a browser error page,
  recovers it once the content is reachable, and shows the real screen state on
  the dashboard. See [Kiosk watchdog](#kiosk-watchdog).
- **AI agents (MCP) ✅** OAuth-protected MCP endpoint for Claude/ChatGPT:
  fleet health, alerts, server memory/CPU, browser restart and TV power. See
  [AI agents (MCP)](#ai-agents-mcp).
- **Next** Server-pushed alerts (email/Teams) without an AI agent, and optional
  digital media content (images/video/playlists).

## The wire protocol

Defined in `packages/shared/src/protocol.ts`. Device→server events: `hello`,
`heartbeat` (carries CPU temp/uptime/memory/disk/throttle metrics,
`osUpdateCheckedAt`/`rebootPending`, and `displayState` — what the kiosk is
actually showing), `ack`. Server→device commands: `set_content` (carries
`zoom`), `tv_power`, `tv_volume`, `reboot`, `refresh`, `ping`,
`set_auto_update`. Pairing is plain HTTPS (the device has no token yet).
