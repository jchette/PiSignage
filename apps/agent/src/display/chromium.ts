import { type ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';
import type { Content, DisplayState } from '@pisignage/shared';
import { config } from '../config.js';
import type { Display } from './index.js';

/**
 * Pi kiosk backend. Launches the configured kiosk command (Chromium under
 * Wayland, optionally wrapped in `cage`) pointed at a URL. Swapping content
 * relaunches the browser — simple and robust for Phase 1; we can move to
 * remote-debugging-port navigation later to avoid the flash.
 *
 * Page-health watchdog: a process-exit respawn alone isn't enough — when the
 * page load fails (network/server outage), Chromium stays up showing its
 * "This site can't be reached" page (chrome-error://) and never retries, and
 * show()'s skip-if-unchanged logic means a set_content replay won't fix it
 * either. So Chromium is launched with a localhost-only DevTools port, and
 * every WATCHDOG_INTERVAL_MS we ask it what the page is actually showing. On an
 * error page we relaunch via refresh() — but only once the target URL answers
 * again, so an ongoing outage doesn't cause a relaunch loop — with exponential
 * backoff if relaunching doesn't clear it.
 *
 * The same watchdog also catches a crashed page renderer ("Aw, Snap!"), which
 * the URL check can't: the URL stays the same and the browser process keeps
 * running. Each tick asks the page to evaluate `1+1` over its DevTools socket;
 * two unanswered ticks in a row count as a crash and get the same relaunch.
 *
 * NOTE: the exact kiosk command is tuned live on the Pi 5 (PISIGNAGE_KIOSK_CMD).
 */
/** Delay before relaunching a crashed kiosk browser (mild throttle vs. hot-loop). */
const RESPAWN_DELAY_MS = 3000;
/** How often the watchdog checks what's on screen. */
const WATCHDOG_INTERVAL_MS = 30_000;
/** Don't judge a page this soon after launch — it may still be loading. */
const LAUNCH_GRACE_MS = 20_000;
const DEVTOOLS_TIMEOUT_MS = 3000;
const REACHABILITY_TIMEOUT_MS = 8000;
/** How long the page gets to answer a trivial Runtime.evaluate. */
const RENDERER_PROBE_TIMEOUT_MS = 5000;
/** Consecutive unresponsive-renderer ticks before treating it as crashed. */
const CRASH_STRIKES_TO_RECOVER = 2;
/** Backoff between recovery attempts that didn't clear the error page:
 *  30s, 1m, 2m, 4m, 8m, then capped at 10m. */
const RECOVERY_BACKOFF_BASE_MS = 30_000;
const RECOVERY_BACKOFF_MAX_MS = 10 * 60_000;

export class ChromiumDisplay implements Display {
  private child: ChildProcess | null = null;
  private currentContent: Content | null = null;
  private currentZoom = 1;
  /** URL/zoom actually running under `child` — null whenever nothing is live. */
  private runningUrl: string | null = null;
  private runningZoom = 1;
  private launchedAt = 0;

  // --- page-health watchdog state ---
  private readonly devtoolsPort: number;
  /** Extra Chromium flags (DevTools port + dedicated profile) not already in
   *  the kiosk command template. */
  private readonly extraFlags: string;
  private displayState: DisplayState = 'unknown';
  private checking = false;
  /** Recovery relaunches since the page was last seen healthy. */
  private recoveryAttempts = 0;
  /** Earliest time the next recovery relaunch is allowed (backoff). */
  private nextRecoveryAt = 0;
  /** Consecutive watchdog ticks where the page renderer didn't answer. */
  private crashStrikes = 0;

  constructor() {
    const cmd = config.kioskCmd;
    const portMatch = cmd.match(/--remote-debugging-port[= ](\d+)/);
    this.devtoolsPort = portMatch ? Number(portMatch[1]) : config.devtoolsPort;
    const flags: string[] = [];
    if (!portMatch) flags.push(`--remote-debugging-port=${this.devtoolsPort}`);
    // Recent Chromium refuses remote debugging on the default profile, so the
    // kiosk gets its own. A custom command that already picks one keeps it.
    if (!/--user-data-dir[= ]/.test(cmd)) {
      const profileDir = path.join(config.stateDir, 'chromium-profile');
      flags.push(`--user-data-dir=${shellQuote(profileDir)}`);
    }
    this.extraFlags = flags.join(' ');
    setInterval(() => void this.checkPageHealth(), WATCHDOG_INTERVAL_MS);
  }

  getDisplayState(): DisplayState | undefined {
    return this.currentContent?.type === 'url' ? this.displayState : undefined;
  }

  async show(content: Content, zoom = 1): Promise<void> {
    const prev = this.currentContent;
    this.currentContent = content;
    this.currentZoom = zoom;
    // New content starts with a clean slate (no inherited backoff).
    if (
      content.type !== prev?.type ||
      (content.type === 'url' && prev?.type === 'url' && content.url !== prev.url)
    ) {
      this.recoveryAttempts = 0;
      this.nextRecoveryAt = 0;
    }
    if (content.type === 'blank') {
      this.kill();
      return;
    }
    // A WS reconnect (network blip, missed heartbeat, agent restart) re-delivers
    // the same set_content on every connect, and a redundant schedule fire can
    // do the same. Without this check we'd kill+relaunch a perfectly healthy
    // Chromium for no reason, flashing the kiosk and resetting any client-side
    // state (e.g. a rotation) the loaded page was keeping.
    if (this.child && this.runningUrl === content.url && this.runningZoom === zoom) {
      return;
    }
    this.launchUrl(content.url, zoom);
  }

  async refresh(): Promise<void> {
    if (this.currentContent?.type === 'url') {
      this.launchUrl(this.currentContent.url, this.currentZoom);
    }
  }

  async showPairingCode(code: string, serverUrl: string): Promise<void> {
    const file = this.writePairingPage(code, serverUrl);
    this.launchUrl(`file://${file}`, 1);
  }

  private launchUrl(url: string, zoom: number): void {
    this.kill();
    this.runningUrl = url;
    this.runningZoom = zoom;
    this.launchedAt = Date.now();
    this.crashStrikes = 0;
    // Extra Chromium flags go in ahead of the URL — valid anywhere before the
    // trailing positional URL argument, so this works regardless of how a
    // custom PISIGNAGE_KIOSK_CMD orders its flags.
    const flags = [this.extraFlags];
    if (zoom !== 1) flags.push(`--force-device-scale-factor=${zoom}`);
    // The URL is quoted because the command runs under `sh -c`. Unquoted, a
    // `&` in a query string (`display?court=1&mode=x`) backgrounded the browser,
    // so the shell exited at once, the exit handler respawned it 3s later, and
    // every respawn opened another Chromium tab, about 20 a minute, until
    // Chromium collapsed. It also let a URL from the dashboard run arbitrary
    // shell commands on the Pi (`;`, `$( )`, backticks).
    const target = `${flags.filter(Boolean).join(' ')} ${shellQuote(url)}`.trim();
    // Function replacer: a string replacement would treat `$&`, `$'` etc. in
    // the URL as replacement patterns.
    const cmd = config.kioskCmd.replace('{url}', () => target);
    // Launch via shell (so the command template works as written) and detached,
    // which puts chromium in its own process group we can kill wholesale.
    const child = spawn(cmd, { shell: true, detached: true, stdio: 'inherit' });
    this.child = child;
    child.on('exit', (code, signal) => {
      // If we've already moved on (relaunch/kill cleared or replaced this.child),
      // this exit was intentional — ignore it.
      if (this.child !== child) return;
      this.child = null;
      console.error(`[kiosk] browser exited unexpectedly (code=${code} signal=${signal})`);
      // 24/7 signage: respawn so a browser crash doesn't leave a black screen.
      if (this.currentContent?.type === 'url') {
        const respawnUrl = this.currentContent.url;
        const respawnZoom = this.currentZoom;
        setTimeout(() => {
          if (this.currentContent?.type === 'url' && this.currentContent.url === respawnUrl) {
            console.error('[kiosk] respawning browser');
            this.launchUrl(respawnUrl, respawnZoom);
          }
        }, RESPAWN_DELAY_MS);
      }
    });
  }

  private kill(): void {
    const child = this.child;
    const pid = child?.pid;
    if (child && pid) {
      // Clear the reference first so the exit handler treats this as intentional.
      this.child = null;
      try {
        // Negative pid signals the whole process group (shell + chromium tree).
        process.kill(-pid, 'SIGTERM');
      } catch {
        try {
          child.kill('SIGTERM');
        } catch {
          /* ignore */
        }
      }
    }
  }

  /** One watchdog tick. Only acts on URL content that's actually running —
   *  not blank, not the pairing page, not mid-respawn, not right after launch. */
  private async checkPageHealth(): Promise<void> {
    const content = this.currentContent;
    if (this.checking || content?.type !== 'url') return;
    if (!this.child || this.runningUrl !== content.url) return;
    if (Date.now() - this.launchedAt < LAUNCH_GRACE_MS) return;

    // A result is stale if the content changed or the browser was relaunched
    // while we awaited. Compared by URL, not object identity: a WS reconnect
    // replays set_content as a fresh object with the same URL — which happens
    // exactly when the network comes back — and that mustn't void the check.
    const launchedAt = this.launchedAt;
    const isStale = () =>
      this.currentContent?.type !== 'url' ||
      this.currentContent.url !== content.url ||
      this.launchedAt !== launchedAt;

    this.checking = true;
    try {
      const page = await this.probePage();
      if (isStale()) return;
      const pageUrl = page?.url ?? null;

      // A crashed renderer ("Aw, Snap!") keeps the original URL and leaves the
      // browser process running, so neither the URL check nor the exit respawn
      // sees it. Ask the page itself to evaluate something: a dead renderer
      // can't answer. Two consecutive failures (one tick apart) are required,
      // so a page that's merely busy for a few seconds isn't relaunched.
      let crashed = false;
      if (page && !page.url.startsWith('chrome-error://') && page.wsUrl) {
        const alive = await probeRendererAlive(page.wsUrl);
        if (isStale()) return;
        if (alive === 'crashed') {
          this.crashStrikes += 1;
          console.error(
            `[kiosk] page renderer not responding (strike ${this.crashStrikes}/${CRASH_STRIKES_TO_RECOVER})`,
          );
          crashed = this.crashStrikes >= CRASH_STRIKES_TO_RECOVER;
          if (!crashed) return;
        } else if (alive === 'alive') {
          this.crashStrikes = 0;
        }
      }

      const prev = this.displayState;
      if (pageUrl == null) {
        if (prev !== 'unknown') {
          console.error(
            `[kiosk] DevTools not answering on 127.0.0.1:${this.devtoolsPort}; display state unknown`,
          );
        }
        this.displayState = 'unknown';
        return;
      }

      if (!crashed && !pageUrl.startsWith('chrome-error://')) {
        if (prev === 'error-page') {
          console.log(
            `[kiosk] recovered: page healthy again after ${this.recoveryAttempts} relaunch(es) (${pageUrl})`,
          );
        } else if (prev === 'unknown') {
          console.log(`[kiosk] page healthy (${pageUrl})`);
        }
        this.displayState = 'ok';
        this.recoveryAttempts = 0;
        this.nextRecoveryAt = 0;
        return;
      }

      // Reported as 'error-page' (not a new enum value) so older servers'
      // heartbeat parsing keeps working mid-rollout.
      this.displayState = 'error-page';
      if (prev !== 'error-page') {
        console.error(
          crashed
            ? `[kiosk] detected crashed page renderer ("Aw, Snap!") while showing ${content.url}`
            : `[kiosk] detected browser error page (${pageUrl}) while showing ${content.url}`,
        );
      }

      const now = Date.now();
      if (now < this.nextRecoveryAt) {
        const waitS = Math.round((this.nextRecoveryAt - now) / 1000);
        console.error(
          `[kiosk] still on error page after ${this.recoveryAttempts} relaunch(es); backing off, next attempt in ~${waitS}s`,
        );
        return;
      }

      const reachable = await isReachable(content.url);
      if (isStale()) return;
      if (!reachable) {
        console.error(`[kiosk] target ${content.url} still unreachable; waiting before relaunch`);
        return;
      }

      this.recoveryAttempts += 1;
      const backoff = Math.min(
        RECOVERY_BACKOFF_BASE_MS * 2 ** (this.recoveryAttempts - 1),
        RECOVERY_BACKOFF_MAX_MS,
      );
      this.nextRecoveryAt = Date.now() + backoff;
      console.error(
        `[kiosk] target ${content.url} is reachable again; relaunching browser (attempt ${this.recoveryAttempts})`,
      );
      await this.refresh();
    } catch (err) {
      console.error('[kiosk] watchdog check failed:', err);
    } finally {
      this.checking = false;
    }
  }

  /** The kiosk's page target per DevTools (URL + its debugger socket), or null
   *  if DevTools didn't answer / reported no page. */
  private async probePage(): Promise<{ url: string; wsUrl?: string } | null> {
    try {
      const res = await fetch(`http://127.0.0.1:${this.devtoolsPort}/json`, {
        signal: AbortSignal.timeout(DEVTOOLS_TIMEOUT_MS),
      });
      if (!res.ok) return null;
      const targets = (await res.json()) as Array<{
        type?: string;
        url?: string;
        webSocketDebuggerUrl?: string;
      }>;
      const pages = targets.filter((t) => t.type === 'page' && typeof t.url === 'string');
      if (pages.length === 0) return null;
      // Any page on an error page counts — the kiosk should only have one.
      const page = pages.find((p) => p.url!.startsWith('chrome-error://')) ?? pages[0];
      return { url: page.url!, wsUrl: page.webSocketDebuggerUrl };
    } catch {
      return null;
    }
  }

  private writePairingPage(code: string, serverUrl: string): string {
    const html = `<!doctype html><html><head><meta charset="utf-8">
<style>
  html,body{height:100%;margin:0;background:#0b0f17;color:#e6ebf2;
    font-family:system-ui,sans-serif;display:grid;place-items:center}
  .box{text-align:center}
  .label{color:#8a97a8;font-size:2vw;margin-bottom:1vh}
  .code{font-size:14vw;font-weight:800;letter-spacing:0.1em;color:#4f8cff}
  .srv{color:#8a97a8;font-size:1.4vw;margin-top:3vh}
</style></head><body><div class="box">
  <div class="label">Enter this code in your PiSignage dashboard</div>
  <div class="code">${code}</div>
  <div class="srv">${serverUrl}</div>
</div></body></html>`;
    const file = path.join(config.stateDir, 'pairing.html');
    fs.mkdirSync(config.stateDir, { recursive: true });
    fs.writeFileSync(file, html);
    return file;
  }
}

/** Does the target URL answer at all? Any HTTP response below 500 counts —
 *  even a 404 means the network and server are back, so a relaunch will load
 *  *something* other than Chromium's error page. A network error, timeout or
 *  5xx (e.g. a proxy's 502 while the origin is down) means keep waiting. */
async function isReachable(url: string): Promise<boolean> {
  if (!/^https?:/i.test(url)) return true; // nothing to probe (e.g. file://)
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(REACHABILITY_TIMEOUT_MS),
    });
    await res.body?.cancel().catch(() => {});
    return res.status < 500;
  } catch {
    return false;
  }
}

/** Can the page's renderer still run JavaScript? Attaches to the target's
 *  DevTools socket and evaluates `1+1`. 'crashed' = connected but no sane
 *  answer in time (or Chromium said the target crashed); 'unknown' = couldn't
 *  even connect, which says nothing about the page. */
function probeRendererAlive(wsUrl: string): Promise<'alive' | 'crashed' | 'unknown'> {
  return new Promise((resolve) => {
    let settled = false;
    let opened = false;
    const sock = new WebSocket(wsUrl);
    const finish = (result: 'alive' | 'crashed' | 'unknown') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        sock.terminate();
      } catch {
        /* ignore */
      }
      resolve(result);
    };
    const timer = setTimeout(
      () => finish(opened ? 'crashed' : 'unknown'),
      RENDERER_PROBE_TIMEOUT_MS,
    );
    sock.on('open', () => {
      opened = true;
      sock.send(
        JSON.stringify({
          id: 1,
          method: 'Runtime.evaluate',
          params: { expression: '1+1', returnByValue: true },
        }),
      );
    });
    sock.on('message', (data) => {
      try {
        const msg = JSON.parse(String(data)) as {
          id?: number;
          method?: string;
          error?: unknown;
          result?: { result?: { value?: unknown } };
        };
        if (msg.method === 'Inspector.targetCrashed') finish('crashed');
        else if (msg.id === 1)
          finish(!msg.error && msg.result?.result?.value === 2 ? 'alive' : 'crashed');
      } catch {
        /* ignore unparseable frames */
      }
    });
    sock.on('error', () => finish(opened ? 'crashed' : 'unknown'));
    sock.on('close', () => finish(opened ? 'crashed' : 'unknown'));
  });
}

/** Single-quote a value for the `sh -c` the kiosk command runs under. */
function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}
