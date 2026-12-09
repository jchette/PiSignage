import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENT_VERSION } from './version.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const defaultStateDir = path.resolve(here, '..', '.state');

export const config = {
  server: (process.env.PISIGNAGE_SERVER ?? 'http://localhost:4000').replace(/\/$/, ''),
  stateDir: process.env.PISIGNAGE_STATE_DIR ?? defaultStateDir,
  display: (process.env.PISIGNAGE_DISPLAY ?? 'auto') as 'auto' | 'chromium' | 'console',
  kioskCmd:
    process.env.PISIGNAGE_KIOSK_CMD ??
    'chromium --kiosk --ozone-platform=wayland --no-first-run --noerrdialogs ' +
      '--disable-infobars --disable-session-crashed-bubble --password-store=basic {url}',
  // Local-only Chromium DevTools port the page-health watchdog polls. Ignored
  // if a custom PISIGNAGE_KIOSK_CMD sets its own --remote-debugging-port.
  devtoolsPort: Number(process.env.PISIGNAGE_DEVTOOLS_PORT ?? 9222),
  agentVersion: AGENT_VERSION,
  heartbeatMs: 15000,
  // How often to check for updates when a device has auto-update enabled.
  autoUpdateCheckMs: Number(process.env.PISIGNAGE_AUTO_UPDATE_INTERVAL_MS ?? 24 * 60 * 60 * 1000),
};

/** Derive the WebSocket URL from the HTTP base. */
export function wsUrl(token: string): string {
  const base = config.server.replace(/^http/, 'ws');
  return `${base}/ws/device?token=${encodeURIComponent(token)}`;
}
