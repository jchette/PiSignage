import { useEffect, useState } from 'react';
import { api, type ConnectedApp } from './api.ts';
import { relTime } from './metrics.ts';

/**
 * Settings section listing AI apps (Claude, ChatGPT, …) connected to the MCP
 * endpoint, with the URL to add as a connector and a per-app Revoke. Revoking
 * deletes the OAuth grant server-side, which cuts the app off immediately.
 */
export function ConnectedApps() {
  const [mcpUrl, setMcpUrl] = useState('');
  const [apps, setApps] = useState<ConnectedApp[] | null>(null);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);

  async function load() {
    try {
      const res = await api.listConnectedApps();
      setMcpUrl(res.mcpUrl);
      setApps(res.grants);
    } catch (e) {
      setError((e as Error).message);
    }
  }

  useEffect(() => {
    void load();
  }, []);

  async function revoke(app: ConnectedApp) {
    if (!confirm(`Revoke access for "${app.clientName}" (${app.userEmail})?`)) return;
    try {
      await api.revokeConnectedApp(app.id);
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  async function copy() {
    await navigator.clipboard.writeText(mcpUrl);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }

  return (
    <div className="field">
      <span>Connected AI apps</span>
      <p className="muted small">
        Add this URL as a custom connector in Claude or ChatGPT, then sign in with your dashboard
        account.
      </p>
      {mcpUrl && (
        <div className="url-row">
          <input readOnly value={mcpUrl} onFocus={(e) => e.target.select()} />
          <button className="ghost" onClick={copy}>
            {copied ? 'Copied' : 'Copy'}
          </button>
        </div>
      )}
      {error && <div className="error">{error}</div>}
      {apps === null ? (
        <p className="muted small">Loading…</p>
      ) : apps.length === 0 ? (
        <p className="muted small">No apps connected.</p>
      ) : (
        apps.map((app) => (
          <div key={app.id} className="connected-app">
            <div>
              <div>
                {app.clientName}{' '}
                <span className={`tag ${app.canControl ? 'on' : 'off'}`}>
                  {app.canControl ? 'control' : 'read-only'}
                </span>
              </div>
              <div className="muted small">
                {app.userEmail} · last used {relTime(app.lastUsedAt)}
              </div>
            </div>
            <button className="ghost danger" onClick={() => revoke(app)}>
              Revoke
            </button>
          </div>
        ))
      )}
    </div>
  );
}
