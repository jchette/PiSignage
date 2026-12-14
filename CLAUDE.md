# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

npm workspaces monorepo (Node >=20, no pnpm/Docker). `packages/shared` must be
built before `apps/agent` or `apps/server` will typecheck/build — they import
its compiled `dist/`, not the TS source, via a workspace symlink:

```bash
npm install
npm run build:shared            # required before building/typechecking agent or server
npm run build                   # build all workspaces
npm run lint                    # eslint . --ext .ts,.tsx (root-level, whole repo)
npm run format                  # prettier --write across the repo
```

Per-workspace dev servers (each needs its own `.env`, copied from `.env.example`):

```bash
npm run dev:server      # apps/server   -> http://localhost:4000
npm run dev:dashboard   # apps/dashboard -> http://localhost:5173 (proxies /api)
npm run dev:agent       # apps/agent    -> console-logs instead of launching Chromium on non-Linux
```

Database (`apps/server`, Turso/libSQL via Drizzle):

```bash
npm run db:push -w @pisignage/server   # applies schema.ts directly — NO committed migration files
npm run db:seed -w @pisignage/server   # creates org + admin user
```

**No test suite exists in this repo.** There's nothing to run for tests.

### Gotchas specific to this repo's environment

- `apps/server/.env` defaults `DATABASE_URL` to a local SQLite file
  (`file:./local.db`). Running `db:push` without overriding `DATABASE_URL`
  (and `DATABASE_AUTH_TOKEN`) targets that local file, **not** the production
  Turso database — "No changes detected" from a `db:push` you expected to
  change something is a strong sign it just hit the wrong DB. To push
  production schema changes, set both env vars inline for that one command
  (values live in Railway's dashboard → server service → Variables) or use
  `railway run npm run db:push -w @pisignage/server`.
- `npx railway ...` silently resolves to the wrong package — npm's unscoped
  `railway` is Railway's *TypeScript SDK* (a root devDependency here, used
  only by `.railway/railway.ts`), not the CLI, and it fails in confusing ways
  (e.g. `railway login` errors about a missing `.railway/railway.ts` instead
  of opening a browser). Use `npx @railway/cli ...` (or `npm i -g
  @railway/cli`) instead. Login is interactive (opens a browser) and `link`
  needs `--project PiSignage` in a non-interactive shell. On Windows
  PowerShell use `npx.cmd`/`npm.cmd` if script execution is disabled.
- **Railway service settings are infrastructure-as-code** in
  `.railway/railway.ts` (migrated from the deprecated `railway.toml`). A git
  push does not change them: edit the file, then `npx @railway/cli config
  plan` and `config apply` (env vars are deliberately unmanaged — secrets
  stay in the Railway dashboard). From Git Bash, `config plan/apply` fails
  with a bogus "requires Railway CLI 5.42.1 or newer": the SDK checks the
  version by running `$_ --version`, and Git Bash's `$_` is the previous
  command. Run the CLI binary directly with `_` pointing at it (or use
  PowerShell/cmd with the CLI installed globally).
- If this working copy lives inside a cloud-synced folder (e.g. Synology
  Drive), git operations can transiently fail with `unable to append to
  '.git/logs/...'` because the sync client briefly locks the file. Just retry
  the command — don't change git config to work around it.
- Railway (hosting) has **Watch Paths** configured on the service, so a push
  only auto-deploys if it touches `apps/server/**`, `apps/dashboard/**`, or
  `packages/shared/**`. A push that only touches `apps/agent/**` or root docs
  (README, CLAUDE.md) gets silently skipped — Railway shows "no changes to
  watched files" on the deployment if you check. That's expected, not a
  problem to fix, since none of those paths affect what the server service
  builds/runs (watch paths live in `.railway/railway.ts`). If a deploy is unexpectedly skipped despite touching a watched
  path, or you need to force one, use the dashboard's manual deploy trigger.

## Architecture

```
 React Dashboard  ──HTTPS──▶  Cloud Control Plane  ◀──WSS──  Pi Agent ──▶ Chromium kiosk
 (browser)        ◀──SSE───   (Node/Fastify + Turso)  cmds            │   libcec ──▶ TV
```

Four workspaces: `packages/shared` (wire-protocol Zod schemas/types, used by
both `apps/server` and `apps/agent`), `apps/server` (Fastify API + WS device
gateway + SSE + DB), `apps/dashboard` (React/Vite admin UI, no router, no
state library — just `useState`/`useEffect` in `Dashboard.tsx`), `apps/agent`
(runs on each Pi).

**Devices are behind NAT.** Each Pi holds one persistent *outbound* WebSocket
to the server (`apps/agent/src/agent.ts` ↔ `apps/server/src/ws/gateway.ts`);
all control flows down that socket, nothing is pushed in from outside. The
server is single-instance (in-memory device registry in `ws/registry.ts` +
SSE fan-out in `events.ts`) — horizontal scaling later means backing those
with Redis pub/sub.

**Wire protocol** (`packages/shared/src/protocol.ts`) is the contract both
sides parse against with `safeParse` — unknown fields are silently dropped,
not rejected, which matters when agent and server are on different commits
(e.g. mid-rollout, one side may not know about a field the other sends).
Device→server: `hello`, `heartbeat` (health metrics + current content),
`ack`. Server→device: `set_content`, `tv_power`, `tv_volume`, `reboot`,
`refresh`, `ping`, `set_auto_update`.

**Server-side device control** funnels through `apps/server/src/services/control.ts`
(`applyContent`, `applyZoom`, `applyTvPower`, etc.) — shared by both the REST
routes (`routes/devices.ts`, `routes/groups.ts`) and `scheduler.ts` (an
edge-triggered ticker that fires `schedules` DB rows at their configured
time/weekday, deduped by `lastFiredKey`). All of these write the desired
state to the `devices` row *and* push a WS command if the device is
connected — the row is the source of truth; the WS message is best-effort
delivery, backed by the fact that `gateway.ts` replays the device's current
`content`/`autoUpdate`/`desiredTvPower` on every socket reconnect. The
`desiredTvPower` replay (added after `tv_power` was found to be the one
control that *didn't* persist/replay) is what makes a Pi + TV that both lose
mains power come back in the state they were last commanded to, instead of
whatever the TV itself defaults to — `tvState` is a separate column, the
agent's last-*reported* CEC state, not to be confused with the desired one.

**Agent-side display** (`apps/agent/src/display/chromium.ts`) launches
Chromium in `--kiosk` mode as a detached child process it can kill as a
group. `ChromiumDisplay.show()` intentionally *skips* the kill+relaunch when
the requested URL/zoom already match what's running — added because a WS
reconnect replays `set_content` unconditionally (see above), and without the
skip that flashes the kiosk and resets any client-side state the loaded page
was keeping. A crashed Chromium process is auto-respawned after a fixed
delay (`RESPAWN_DELAY_MS`). `showPairingCode`/`refresh` bypass the skip
logic deliberately — they're explicit actions that should always reload.
**The kiosk command runs under `sh -c`, so `launchUrl()` must pass the URL
through `shellQuote()`**, and substitutes `{url}` with a function replacer
(a string replacer reads `$&`/`$'` in a URL as patterns). Before this, an
unquoted `&` in a URL (`display?court=1&mode=x`) backgrounded Chromium: the
shell exited at once, the exit handler respawned every `RESPAWN_DELAY_MS`,
and each respawn opened another tab in the running browser (~20/min) until
Chromium fell over. The same hole let a dashboard URL run shell commands on
the Pi. Don't wrap `{url}` in quotes in a custom `PISIGNAGE_KIOSK_CMD`: the
extra flags are substituted there too and would become one argument.
Because a failed page load leaves Chromium *running* on its
`chrome-error://` page (no exit, so no respawn; same URL, so the replay is
skipped), a **page-health watchdog** in the same file polls a localhost-only
DevTools port (`--remote-debugging-port`, which needs the dedicated
`--user-data-dir` profile under the state dir) every 30s, and calls
`refresh()` once the target URL answers again — never during an outage, with
backoff if relaunching doesn't clear it. It also catches a crashed renderer
("Aw, Snap!" — same URL, browser still running, so neither of the above sees
it) by asking the page to `Runtime.evaluate` `1+1` each tick; two misses in a
row trigger the same relaunch. A crash is reported as `error-page`, not a new
`DisplayState` value, so an older server's heartbeat parsing doesn't break. Its result goes up the heartbeat as
`displayState` (`ok`/`error-page`/`unknown`) so the dashboard shows what's
actually on screen, not just the desired content.

**Fleet lifecycle has two independent update mechanisms**, don't conflate
them:
- *App-level*: `apps/agent/src/self-update.ts` + `deploy/self-update.sh` —
  opt-in per device (`autoUpdate` column/`set_auto_update` command; first
  check 2–10 min after it's enabled — which includes every agent start, via
  the reconnect replay — then every 6h; a bare 24h interval used to reset on
  every agent restart and rarely fired), git
  force-syncs to `origin/main`, rebuilds, exits for systemd to restart. Both
  it and `install.sh` use `npm install --no-save` so npm on the Pi doesn't
  rewrite the tracked `package-lock.json` — a dirty checkout makes
  `scripts/stamp-version.mjs` suffix `AGENT_VERSION` with `-dirty`. (The
  update that first ships a change to `self-update.sh` still runs the Pi's
  old copy, so the effect shows one update later.)
- *OS-level*: `unattended-upgrades`, configured by `install.sh` from the
  config shipped at `apps/agent/deploy/52pisignage-unattended-upgrades` —
  security-only patches, daily check, synchronized 3 AM reboot across the
  fleet (not staggered — see README § Security updates for why). Agent
  reports `osUpdateCheckedAt`/`rebootPending` (probed from
  `/var/lib/apt/periodic/update-success-stamp` and `/run/reboot-required` in
  `apps/agent/src/metrics.ts`) up through the heartbeat. **Chromium is not
  covered**: Pi OS ships it from `archive.raspberrypi.com`, outside the default
  security origins, so it never auto-updates (see README § Security updates).

**Provisioning** (`apps/agent/deploy/install.sh`) is the single source of
truth for setting up a Pi — idempotent, safe to re-run to update. It's driven
either manually (curl one-liner) or via `firstrun-pisignage.sh`, which just
installs a one-shot systemd unit that runs the same installer on first boot.
Full walkthrough in `PROVISIONING.md`.

**The server restarts itself daily at 4 AM America/New_York**
(`apps/server/src/index.ts`, `startRestartTimer`, using the same `nowInTz`
minute-tick pattern as `scheduler.ts`) to work around a memory leak in
`@libsql/client`: RSS grows continuously with query volume (confirmed against
both local sqlite and the real Turso endpoint — `heapUsed` stays flat, so
it's native/off-heap, not a bug in our code) and is never released, which was
driving Railway's memory billing up month over month. Timed an hour after the
Pi fleet's synchronized 3 AM OS-update reboot so both disruptions land in the
same overnight window; devices ride it out via the existing WS
reconnect-with-backoff + replay logic (`agent.ts`/`gateway.ts`), and
`ChromiumDisplay.show()`'s skip-relaunch-if-unchanged logic (see above) means
the kiosk doesn't flash. The restart is a clean `app.close()` +
`process.exit(0)`, which is why `.railway/railway.ts`'s `restartPolicyType`
is `"ALWAYS"` and not the more typical `"ON_FAILURE"` — that policy explicitly
ignores exit code 0. (`railway config migrate` silently dropped this setting
when converting from `railway.toml`; it was added back by hand.) If `@libsql/client` ships a real fix, both this and the
restart policy can go.

**Dashboard types are hand-mirrored, not shared.** `apps/dashboard/src/api.ts`
defines `Device`/`DeviceMetrics` by hand to match
`apps/server/src/serialize.ts`'s `serializeDevice` output — there's no
generated/shared type between server and dashboard, so a new field on one
side needs a matching manual edit on the other. Live updates use SSE
(`events.ts` → `openEventStream`) purely as a refetch trigger — the dashboard
never inspects the event payload, it just re-calls `listDevices()`.

**MCP endpoint for AI agents** (`/mcp`, Streamable HTTP, stateless — a fresh
`McpServer` per POST, so no session store and it survives the daily restart).
Tools live in `apps/server/src/mcp/server.ts`: read tools (`fleet_summary`,
`get_player`, `list_alerts`, `server_health`, `list_schedules`) plus control
tools (`restart_player_browser`, `set_tv_power`) that are only registered
when the grant has the `pisignage.control` scope and go through
`services/control.ts` like the dashboard. Player alert thresholds in
`services/health.ts` are hand-mirrored from the dashboard's `metrics.ts`
(same no-shared-code rule as the types above); server memory/CPU comes from an
in-process sampler (`services/server-metrics.ts`, cgroup memory preferred over
RSS, 24h ring buffer reset by the daily restart).
Auth is a self-contained OAuth 2.1 server in `routes/oauth.ts` (RFC 9728/8414
discovery, dynamic client registration, PKCE S256, rotating refresh tokens):
users sign in on a server-rendered page with their dashboard credentials.
Redirects are allowlisted to Claude/ChatGPT hosts + loopback
(`MCP_OAUTH_REDIRECT_HOSTS` adds more). MCP access tokens are signed with a
key *derived* from `JWT_SECRET`, so they're never accepted by the dashboard API
and vice versa. Each access token carries its grant id and `/mcp` checks the
`oauth_grants` row still exists, so Settings → Connected AI apps → Revoke cuts
an app off immediately. Issuer/resource URLs come from `PUBLIC_BASE_URL`
(normalized in `config.ts` — prod's value has no scheme).

### More environment gotchas

- `npm install` can't create the workspace symlinks when this working copy is
  on the NAS share (`EUNKNOWN ... symlink`), which is also why
  `node_modules/@pisignage/*` show up empty and `npm run build` fails here for
  agent/server. To change dependencies, use `npm install <pkg> -w <ws>
  --package-lock-only` (touches only package.json + lockfile), then build/test
  in a copy of the repo on a local disk (`npm ci` there works).
- Don't let the server's `zod` resolve to exactly 3.25.0: that release is
  broken (ships only `src/`, no `dist/`) and crashes the server at startup with
  `ERR_MODULE_NOT_FOUND .../zod/dist/esm/index.js`. It's pinned `^3.25.76`
  (the MCP SDK needs >= 3.25).
