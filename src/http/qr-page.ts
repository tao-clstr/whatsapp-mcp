import type { Response } from 'express';
import { APP_NAME } from '../brand.js';
import type { ConnectionState, ConnectionStatus } from '../types.js';

/** What the link page and `/link/status` show about the WhatsApp connection. */
export interface LinkView {
  state: ConnectionState;
  label: string;
  detail: string;
  /** `data:` URI of the QR image, only while the state is `awaiting_qr`. */
  qr: string | null;
}

const LABELS: Record<ConnectionState, string> = {
  idle: 'Not started',
  connecting: 'Connecting to WhatsApp...',
  awaiting_qr: 'Scan this QR code with your phone',
  open: 'WhatsApp is linked',
  reconnecting: 'Reconnecting...',
  logged_out: 'Logged out',
};

export function describeStatus(status: ConnectionStatus, qrDataUri: string | null): LinkView {
  let detail = status.lastDisconnect ?? '';
  if (status.state === 'awaiting_qr') {
    detail = 'On your phone open WhatsApp, then Settings, Linked devices, Link a device.';
  } else if (status.state === 'open' && status.me) {
    detail = status.me.name ? `${status.me.name} (${status.me.jid})` : status.me.jid;
  } else if (status.state === 'logged_out') {
    detail = `The session was revoked. Restart the server to link again.${detail ? ` ${detail}` : ''}`;
  }
  return {
    state: status.state,
    label: LABELS[status.state],
    detail,
    qr: status.state === 'awaiting_qr' ? qrDataUri : null,
  };
}

export function esc(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const CSS = `
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f4f5f7;color:#16181d;font:16px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
main{width:100%;max-width:440px;margin:24px;padding:28px;background:#fff;border-radius:14px;box-shadow:0 2px 14px rgba(0,0,0,.08)}
h1{font-size:20px;margin:0 0 6px}
p{margin:8px 0}
.muted{color:#5b6270;font-size:14px}
.err{color:#a4161a;background:#fdecec;padding:8px 10px;border-radius:8px;font-size:14px}
label{display:block;margin:16px 0 6px;font-weight:600;font-size:14px}
input[type=password]{width:100%;padding:10px 12px;border:1px solid #c5cad3;border-radius:8px;font:inherit}
button{margin-top:16px;padding:10px 18px;border:0;border-radius:8px;background:#128c7e;color:#fff;font:inherit;font-weight:600;cursor:pointer}
button.secondary{background:#e6e8ec;color:#16181d;margin-left:8px}
code{word-break:break-all;background:#f0f1f4;padding:1px 5px;border-radius:5px;font-size:13px}
ul{padding-left:20px;margin:6px 0}
li{word-break:break-all;font-size:13px}
img.qr{display:block;margin:16px auto;width:280px;height:280px;image-rendering:pixelated}
img.qr[hidden]{display:none}
`;

function layout(nonce: string, title: string, body: string, script = ''): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>${esc(title)}</title>
<style nonce="${nonce}">${CSS}</style></head>
<body><main>${body}</main>${script ? `<script nonce="${nonce}">${script}</script>` : ''}</body></html>`;
}

/**
 * Sends an HTML page with a strict CSP (no external resource, inline CSS and
 * script only through the per-response nonce). `form-action` is left open on the
 * authorization page because the approval redirects to the client's own URI.
 */
export function sendHtml(res: Response, status: number, html: string, nonce: string, restrictForms = true): void {
  const csp = [
    "default-src 'none'",
    `style-src 'nonce-${nonce}'`,
    `script-src 'nonce-${nonce}'`,
    'img-src data:',
    "connect-src 'self'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    ...(restrictForms ? ["form-action 'self'"] : []),
  ].join('; ');
  res
    .status(status)
    .set({
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': csp,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    })
    .send(html);
}

export function renderMessagePage(opts: { nonce: string; title: string; message: string }): string {
  return layout(opts.nonce, `${APP_NAME} - ${opts.title}`, `<h1>${esc(opts.title)}</h1><p>${esc(opts.message)}</p>`);
}

export function renderLoginPage(opts: { nonce: string; error?: string }): string {
  const err = opts.error ? `<p class="err">${esc(opts.error)}</p>` : '';
  return layout(
    opts.nonce,
    `${APP_NAME} - sign in`,
    `<h1>${esc(APP_NAME)}</h1>
<p class="muted">Sign in with your owner token to link WhatsApp and see the connection state.</p>
${err}
<form method="post" action="/link/login">
<label for="owner_token">Owner token</label>
<input id="owner_token" name="owner_token" type="password" autocomplete="off" autofocus required>
<button type="submit">Sign in</button>
</form>`,
  );
}

const LINK_SCRIPT = `
var $=function(id){return document.getElementById(id)};
function show(v){
  $('state').textContent=v.label;
  $('detail').textContent=v.detail;
  var img=$('qr');
  if(v.qr){img.src=v.qr;img.hidden=false}else{img.removeAttribute('src');img.hidden=true}
}
function poll(){
  fetch('/link/status',{credentials:'same-origin',cache:'no-store'}).then(function(r){
    if(r.status===401){location.href='/link/login';return null}
    return r.json()
  }).then(function(v){if(v)show(v)}).catch(function(){}).then(function(){setTimeout(poll,2000)});
}
setTimeout(poll,2000);
`;

export function renderLinkPage(opts: { nonce: string; view: LinkView; mcpUrl: string }): string {
  const { view } = opts;
  const qr = view.qr
    ? `<img id="qr" class="qr" alt="WhatsApp link QR code" src="${esc(view.qr)}">`
    : '<img id="qr" class="qr" alt="WhatsApp link QR code" hidden>';
  return layout(
    opts.nonce,
    `${APP_NAME} - link WhatsApp`,
    `<h1 id="state">${esc(view.label)}</h1>
<p id="detail" class="muted">${esc(view.detail)}</p>
${qr}
<p class="muted">MCP endpoint for your connector: <code>${esc(opts.mcpUrl)}</code></p>
<form method="post" action="/link/logout">
<button type="submit" class="secondary">Sign out</button></form>`,
    LINK_SCRIPT,
  );
}

export interface AuthorizePageOptions {
  nonce: string;
  csrf: string;
  clientName: string;
  redirectUri: string;
  registeredRedirectUris: string[];
  /** Authorization request parameters, replayed as hidden fields. */
  fields: Record<string, string>;
  error?: string;
}

export function renderAuthorizePage(opts: AuthorizePageOptions): string {
  const hidden = Object.entries(opts.fields)
    .map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`)
    .join('\n');
  const uris = opts.registeredRedirectUris.map((u) => `<li>${esc(u)}</li>`).join('');
  const err = opts.error ? `<p class="err">${esc(opts.error)}</p>` : '';
  return layout(
    opts.nonce,
    `${APP_NAME} - authorize`,
    `<h1>Authorize <strong>${esc(opts.clientName)}</strong>?</h1>
<p>This application asks to read and send messages on your linked WhatsApp account.</p>
<p class="muted">The application name is chosen by the application itself and is not verified. Check where you will be sent back to:</p>
<p><code>${esc(opts.redirectUri)}</code></p>
<p class="muted">Redirect addresses it registered:</p>
<ul>${uris}</ul>
${err}
<form method="post" action="/authorize">
${hidden}
<input type="hidden" name="csrf" value="${esc(opts.csrf)}">
<label for="owner_token">Owner token</label>
<input id="owner_token" name="owner_token" type="password" autocomplete="off" autofocus>
<button type="submit" name="decision" value="approve">Authorize</button>
<button type="submit" name="decision" value="deny" class="secondary" formnovalidate>Deny</button>
</form>`,
  );
}
