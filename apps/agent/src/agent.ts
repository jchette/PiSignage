import WebSocket from 'ws';
import {
  parseServerMessage,
  type Content,
  type DeviceMessage,
  type TvState,
} from '@pisignage/shared';
import { adjustTvVolume, setTvPower } from './cec.js';
import { config, wsUrl } from './config.js';
import type { Display } from './display/index.js';
import { collectMetrics } from './metrics.js';
import { runSelfUpdate } from './self-update.js';

/** First self-update check runs 2–10 minutes after auto-update is enabled. */
const AUTO_UPDATE_FIRST_CHECK_MIN_MS = 2 * 60_000;
const AUTO_UPDATE_FIRST_CHECK_JITTER_MS = 8 * 60_000;

/**
 * Maintains the persistent outbound WebSocket to the cloud: sends hello +
 * heartbeats, executes commands on the display/CEC, and reconnects with
 * exponential backoff so a Pi rides out network blips unattended.
 */
export class Agent {
  private ws: WebSocket | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private reconnectDelay = 1000;
  private currentContent: Content | null = null;
  private tvState: TvState = 'unknown';
  private stopped = false;
  private autoUpdateTimer: NodeJS.Timeout | null = null;
  private updating = false;

  constructor(
    private readonly token: string,
    private readonly display: Display,
  ) {}

  start(): void {
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.clearHeartbeat();
    this.setAutoUpdate(false);
    this.ws?.close();
  }

  private connect(): void {
    if (this.stopped) return;
    console.log(`[agent] connecting to ${config.server} …`);
    const ws = new WebSocket(wsUrl(this.token));
    this.ws = ws;

    ws.on('open', () => {
      console.log('[agent] connected');
      this.reconnectDelay = 1000;
      this.send({
        t: 'hello',
        protocol: 1,
        agentVersion: config.agentVersion,
        model: process.env.PISIGNAGE_MODEL,
        os: process.platform,
      });
      this.sendHeartbeat();
      this.startHeartbeat();
    });

    ws.on('message', (raw) => this.onMessage(raw.toString()));
    ws.on('close', () => this.onClose());
    ws.on('error', (err) => console.error(`[agent] ws error: ${err.message}`));
  }

  private onClose(): void {
    this.clearHeartbeat();
    if (this.stopped) return;
    const delay = this.reconnectDelay;
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, 30000);
    console.log(`[agent] disconnected; reconnecting in ${delay}ms`);
    setTimeout(() => this.connect(), delay);
  }

  private async onMessage(raw: string): Promise<void> {
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      return;
    }
    const msg = parseServerMessage(json);
    if (!msg) return;

    switch (msg.t) {
      case 'set_content':
        this.currentContent = msg.content;
        await this.display.show(msg.content, msg.zoom);
        if (msg.commandId !== 'initial') this.ack(msg.commandId, true);
        break;
      case 'refresh':
        await this.display.refresh();
        this.ack(msg.commandId, true);
        break;
      case 'tv_power':
        this.tvState = await setTvPower(msg.on);
        this.ack(msg.commandId, true);
        this.sendHeartbeat();
        break;
      case 'tv_volume':
        await adjustTvVolume(msg.action);
        this.ack(msg.commandId, true);
        break;
      case 'reboot':
        this.ack(msg.commandId, true);
        this.reboot();
        break;
      case 'ping':
        this.sendHeartbeat();
        break;
      case 'set_auto_update':
        this.setAutoUpdate(msg.enabled);
        if (msg.commandId !== 'initial') this.ack(msg.commandId, true);
        break;
    }
  }

  /** Start/stop the periodic self-update check. Idempotent.
   *
   *  The first check runs a few minutes after enabling (which also happens on
   *  every agent start, via the server's set_auto_update replay), not one full
   *  interval later. With only a fixed interval, any agent restart — reboot,
   *  power blip, crash — reset the clock, so a device could go days without
   *  ever checking. The random delay keeps the fleet from all pulling and
   *  relaunching their kiosks at the same moment. */
  private setAutoUpdate(enabled: boolean): void {
    if (enabled && !this.autoUpdateTimer) {
      const firstDelay =
        AUTO_UPDATE_FIRST_CHECK_MIN_MS + Math.random() * AUTO_UPDATE_FIRST_CHECK_JITTER_MS;
      console.log(
        `[agent] auto-update enabled (first check in ${Math.round(firstDelay / 1000)}s, then every ${config.autoUpdateCheckMs}ms)`,
      );
      this.autoUpdateTimer = setTimeout(() => {
        this.autoUpdateTimer = setInterval(() => this.checkForUpdate(), config.autoUpdateCheckMs);
        void this.checkForUpdate();
      }, firstDelay);
    } else if (!enabled && this.autoUpdateTimer) {
      console.log('[agent] auto-update disabled');
      // clearTimeout and clearInterval are interchangeable in Node.
      clearInterval(this.autoUpdateTimer);
      this.autoUpdateTimer = null;
    }
  }

  private async checkForUpdate(): Promise<void> {
    if (this.updating) return;
    this.updating = true;
    try {
      const shouldRestart = await runSelfUpdate();
      if (shouldRestart) {
        // The kiosk browser runs detached (its own process group), so it keeps
        // showing content through this exit; systemd (Restart=always) brings the
        // agent back up on the new build and it reconnects.
        this.stop();
        process.exit(0);
      }
    } finally {
      this.updating = false;
    }
  }

  private reboot(): void {
    if (process.platform !== 'linux') {
      console.log('[agent] (dev) would reboot now');
      return;
    }
    // `sudo -n` so a missing NOPASSWD rule fails fast instead of hanging on a
    // password prompt nobody can answer; then fall back to `systemctl reboot`,
    // which polkit allows for the active (autologin) session user.
    import('node:child_process').then(({ exec }) =>
      exec('sudo -n /sbin/reboot || systemctl reboot', (err, _out, stderr) => {
        if (err) console.error(`[agent] reboot failed: ${stderr || err.message}`);
      }),
    );
  }

  private startHeartbeat(): void {
    this.clearHeartbeat();
    this.heartbeatTimer = setInterval(() => this.sendHeartbeat(), config.heartbeatMs);
  }

  private clearHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private async sendHeartbeat(): Promise<void> {
    const metrics = await collectMetrics();
    this.send({
      t: 'heartbeat',
      currentContent: this.currentContent,
      tvState: this.tvState,
      displayState: this.display.getDisplayState?.(),
      agentVersion: config.agentVersion,
      ...metrics,
    });
  }

  private ack(commandId: string, ok: boolean, error?: string): void {
    this.send({ t: 'ack', commandId, ok, error });
  }

  private send(msg: DeviceMessage): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }
}
