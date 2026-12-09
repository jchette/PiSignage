/**
 * Server-rendered sign-in + consent page for the MCP OAuth flow. Plain HTML
 * (no dashboard bundle) so it works on any connector's popup. Colors mirror
 * the dashboard's :root theme in apps/dashboard/src/styles.css.
 */

export interface AuthorizePageParams {
  clientName: string;
  redirectHost: string;
  /** Hidden fields echoed back on submit (all re-validated server-side). */
  hidden: Record<string, string>;
  offerControl: boolean;
  email?: string;
  error?: string;
}

function esc(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const STYLE = `
  :root{--bg:#090c12;--surface:#10151e;--surface-2:#161d28;--border:#212b3a;--text:#e8edf4;
    --muted:#7c899b;--accent:#38bdf8;--accent-hover:#5fccfb;--red:#f87171;--red-dim:rgba(248,113,113,.14)}
  *{box-sizing:border-box}
  html,body{margin:0;min-height:100%;background:var(--bg);color:var(--text);
    font-family:'IBM Plex Sans',system-ui,-apple-system,'Segoe UI',sans-serif}
  main{max-width:420px;margin:8vh auto;padding:0 20px}
  .card{background:var(--surface);border:1px solid var(--border);border-radius:14px;padding:28px}
  h1{font-size:20px;margin:0 0 6px}
  p{color:var(--muted);font-size:14px;line-height:1.5;margin:0 0 18px}
  strong{color:var(--text)}
  label{display:block;font-size:13px;color:var(--muted);margin-bottom:14px}
  input[type=email],input[type=password]{display:block;width:100%;margin-top:6px;padding:10px 12px;
    background:var(--surface-2);border:1px solid var(--border);border-radius:9px;color:var(--text);font-size:15px}
  input:focus{outline:2px solid var(--accent);outline-offset:-1px}
  .check{display:flex;gap:10px;align-items:flex-start;color:var(--text);font-size:14px;
    background:var(--surface-2);border:1px solid var(--border);border-radius:9px;padding:12px}
  .check input{margin-top:3px}
  .check small{display:block;color:var(--muted);margin-top:2px}
  .perm{font-size:14px;margin:0 0 14px;padding-left:18px;color:var(--text)}
  .error{background:var(--red-dim);color:var(--red);border-radius:9px;padding:10px 12px;font-size:14px;margin-bottom:14px}
  .actions{display:flex;gap:10px;margin-top:20px}
  button{flex:1;padding:11px;border-radius:9px;font-size:15px;cursor:pointer;border:1px solid var(--border)}
  button.primary{background:var(--accent);border-color:var(--accent);color:#04121c;font-weight:600}
  button.primary:hover{background:var(--accent-hover)}
  button.ghost{background:transparent;color:var(--text)}
  .foot{color:var(--muted);font-size:12px;margin-top:14px;text-align:center}
`;

export function renderAuthorizePage(p: AuthorizePageParams): string {
  const hidden = Object.entries(p.hidden)
    .map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`)
    .join('');
  const control = p.offerControl
    ? `<label class="check"><input type="checkbox" name="allow_control" value="1" checked>
         <span>Allow controlling players<small>Restart a player's browser and turn TVs on/off.
         Uncheck for read-only access.</small></span></label>`
    : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connect ${esc(p.clientName)} to PiSignage</title><style>${STYLE}</style></head>
<body><main><div class="card">
  <h1>Connect to PiSignage</h1>
  <p><strong>${esc(p.clientName)}</strong> wants access to your PiSignage players.
     Sign in with your dashboard account to approve.</p>
  <ul class="perm"><li>See player status and health, schedules, and server health</li></ul>
  ${p.error ? `<div class="error">${esc(p.error)}</div>` : ''}
  <form method="post" action="/oauth/authorize">
    ${hidden}
    <label>Email<input type="email" name="email" autocomplete="username" required value="${esc(p.email ?? '')}"></label>
    <label>Password<input type="password" name="password" autocomplete="current-password" required></label>
    ${control}
    <div class="actions">
      <button type="submit" name="action" value="deny" class="ghost" formnovalidate>Deny</button>
      <button type="submit" name="action" value="approve" class="primary">Approve</button>
    </div>
  </form>
  <div class="foot">You'll be returned to ${esc(p.redirectHost)}. You can revoke access any time
    in the dashboard under Settings → Connected AI apps.</div>
</div></main></body></html>`;
}

export function renderErrorPage(message: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>PiSignage authorization error</title><style>${STYLE}</style></head>
<body><main><div class="card"><h1>Can't connect</h1>
<div class="error">${esc(message)}</div>
<p>Start the connection again from your AI app. If this keeps happening, remove and re-add
the PiSignage connector.</p></div></main></body></html>`;
}
