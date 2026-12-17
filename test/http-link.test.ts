import { afterEach, describe, expect, it } from 'vitest';
import { IDLE_STATUS, OWNER_TOKEN, createPingServer, makeConfig, raw, startTestServer } from './http-support.js';
import type { TestServer } from './http-support.js';
import { startHttpServer } from '../src/http/server.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const servers: TestServer[] = [];
async function start(opts?: Parameters<typeof startTestServer>[0]): Promise<TestServer> {
  const s = await startTestServer(opts);
  servers.push(s);
  return s;
}

afterEach(async () => {
  while (servers.length) await servers.pop()?.stop();
});

const FORM = { 'content-type': 'application/x-www-form-urlencoded' };

async function login(base: string, token = OWNER_TOKEN, headers: Record<string, string> = {}) {
  return raw(`${base}/link/login`, {
    method: 'POST',
    headers: { ...FORM, ...headers },
    body: new URLSearchParams({ owner_token: token }).toString(),
  });
}

function sessionCookie(res: { headers: Record<string, string | string[] | undefined> }): string {
  const header = res.headers['set-cookie'];
  const first = Array.isArray(header) ? header[0] : header;
  return (first ?? '').split(';')[0] ?? '';
}

describe('health and unknown routes', () => {
  it('answers /healthz with only {"ok":true} and nothing else without authentication', async () => {
    const s = await start();
    const base = s.handle.url;
    const health = await fetch(`${base}/healthz`);
    expect(health.status).toBe(200);
    expect(await health.text()).toBe('{"ok":true}');
    for (const path of ['/nope', '/.env', '/link/unknown', '/mcp/extra']) {
      expect((await fetch(`${base}${path}`)).status, path).toBe(404);
    }
  });
});

describe('link page', () => {
  it('redirects to the sign-in page without a cookie', async () => {
    const s = await start();
    for (const path of ['/link', '/']) {
      const res = await fetch(`${s.handle.url}${path}`, { redirect: 'manual' });
      expect(res.status, path).toBe(302);
      expect(res.headers.get('location')).toBe('/link/login');
    }
    expect((await fetch(`${s.handle.url}/link/status`)).status).toBe(401);
    const form = await fetch(`${s.handle.url}/link/login`);
    expect(form.status).toBe(200);
    expect(await form.text()).toContain('name="owner_token"');
  });

  it('refuses a wrong token and sets a hardened cookie for the right one', async () => {
    const s = await start();
    const base = s.handle.url;
    const bad = await login(base, 'wrong');
    expect(bad.status).toBe(401);
    expect(bad.headers['set-cookie']).toBeUndefined();

    const good = await login(base);
    expect(good.status).toBe(303);
    expect(good.headers.location).toBe('/link');
    const header = String(good.headers['set-cookie']);
    expect(header).toMatch(/HttpOnly/);
    expect(header).toMatch(/SameSite=Strict/);
    expect(header).not.toMatch(/Secure/);
    expect(header).not.toContain(OWNER_TOKEN);
  });

  it('rejects a forged or tampered session cookie', async () => {
    const s = await start();
    const base = s.handle.url;
    const cookie = sessionCookie(await login(base));
    const [name, value = ''] = cookie.split('=');
    const [expiry = '', signature = ''] = value.split('.');
    const forged = [
      `${name}=${Date.now() + 1e9}.${signature}`,
      `${name}=${expiry}.${signature.slice(0, -1)}${signature.endsWith('A') ? 'B' : 'A'}`,
      `${name}=${Date.now() - 1000}.${signature}`,
      `${name}=garbage`,
    ];
    for (const c of forged) {
      const res = await raw(`${base}/link/status`, { headers: { cookie: c } });
      expect(res.status, c).toBe(401);
    }
  });

  it('shows the connection state with a session cookie and the QR image while awaiting_qr', async () => {
    const s = await start();
    const base = s.handle.url;
    const cookie = sessionCookie(await login(base));

    s.setStatus({ state: 'connecting', qr: null, me: null, lastDisconnect: null });
    const connecting = await raw(`${base}/link`, { headers: { cookie } });
    expect(connecting.status).toBe(200);
    expect(connecting.text).toContain('Connecting to WhatsApp');
    expect(connecting.text).not.toContain('data:image');
    expect(connecting.headers['content-security-policy']).toMatch(/default-src 'none'/);
    expect(connecting.headers['cache-control']).toBe('no-store');
    expect(connecting.text).not.toMatch(/https?:\/\/(?!127\.0\.0\.1)/);

    s.setStatus({ state: 'awaiting_qr', qr: '2@fake-qr-payload,abc123,def456==', me: null, lastDisconnect: null });
    const page = await raw(`${base}/link`, { headers: { cookie } });
    expect(page.text).toContain('src="data:image/png;base64,');
    expect(page.text).toContain('Scan this QR code');
    const root = await raw(`${base}/`, { headers: { cookie } });
    expect(root.status).toBe(200);

    const status = await raw(`${base}/link/status`, { headers: { cookie } });
    expect(status.status).toBe(200);
    const view = JSON.parse(status.text) as { state: string; qr: string | null; label: string };
    expect(view.state).toBe('awaiting_qr');
    expect(view.qr).toMatch(/^data:image\/png;base64,[A-Za-z0-9+/=]+$/);
    expect(status.text).not.toContain('fake-qr-payload');

    s.setStatus({ state: 'open', qr: null, me: { jid: '33600000000@s.whatsapp.net', name: 'Ada' }, lastDisconnect: null });
    const open = JSON.parse((await raw(`${base}/link/status`, { headers: { cookie } })).text) as {
      state: string;
      qr: string | null;
      detail: string;
    };
    expect(open.state).toBe('open');
    expect(open.qr).toBeNull();
    expect(open.detail).toContain('Ada');
  });

  it('escapes anything WhatsApp-provided before it reaches the page', async () => {
    const s = await start();
    const base = s.handle.url;
    const cookie = sessionCookie(await login(base));
    s.setStatus({ state: 'open', qr: null, me: { jid: 'x@s.whatsapp.net', name: '<script>alert(1)</script>' }, lastDisconnect: null });
    const page = await raw(`${base}/link`, { headers: { cookie } });
    expect(page.text).not.toContain('<script>alert(1)</script>');
    expect(page.text).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  });

  it('signs out', async () => {
    const s = await start();
    const base = s.handle.url;
    const cookie = sessionCookie(await login(base));
    const out = await raw(`${base}/link/logout`, { method: 'POST', headers: { cookie } });
    expect(out.status).toBe(303);
    expect(String(out.headers['set-cookie'])).toMatch(/Max-Age=0/);
  });

  it('blocks sign-in after 5 failures from the same address', async () => {
    const s = await start();
    const base = s.handle.url;
    for (let i = 0; i < 5; i += 1) expect((await login(base, `wrong-${i}`)).status).toBe(401);
    const blocked = await login(base, 'wrong-again');
    expect(blocked.status).toBe(429);
    const right = await login(base);
    expect(right.status).toBe(429);
    expect(right.headers['set-cookie']).toBeUndefined();
  });
});

describe('host and origin checks', () => {
  it('rejects an unexpected Host header on every route', async () => {
    const s = await start();
    const base = s.handle.url;
    for (const path of ['/healthz', '/link', '/mcp', '/.well-known/oauth-authorization-server']) {
      const res = await raw(`${base}${path}`, { headers: { host: 'evil.example' } });
      expect(res.status, path).toBe(403);
    }
    const ok = await raw(`${base}/healthz`, { headers: { host: `localhost:${s.handle.port}` } });
    expect(ok.status).toBe(200);
    const v6 = await raw(`${base}/healthz`, { headers: { host: `[::1]:${s.handle.port}` } });
    expect(v6.status).toBe(200);
  });

  it('rejects a foreign Origin on state-changing and MCP routes', async () => {
    const s = await start();
    const base = s.handle.url;
    const post = await login(base, OWNER_TOKEN, { origin: 'https://evil.example' });
    expect(post.status).toBe(403);
    expect(post.headers['set-cookie']).toBeUndefined();
    const mcp = await raw(`${base}/mcp`, { method: 'POST', headers: { origin: 'https://evil.example', 'content-type': 'application/json' }, body: '{}' });
    expect(mcp.status).toBe(403);
    const same = await login(base, OWNER_TOKEN, { origin: base });
    expect(same.status).toBe(303);
  });
});

describe('startup rules', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'oauth-start-'));
  const deps = { ownerToken: OWNER_TOKEN, createMcpServer: createPingServer, getStatus: () => IDLE_STATUS };

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('refuses to listen on a non-loopback address without a public URL', async () => {
    await expect(startHttpServer({ ...deps, config: makeConfig(dataDir, { host: '0.0.0.0' }) })).rejects.toThrow(
      /without a public URL/,
    );
    await expect(startHttpServer({ ...deps, config: makeConfig(dataDir, { host: '192.168.1.20' }) })).rejects.toThrow(
      /public URL/,
    );
  });

  it('refuses a public URL that is not https, not an origin, or invalid', async () => {
    for (const publicUrl of ['http://example.com', 'https://example.com/base', 'https://example.com/?x=1', 'not a url']) {
      await expect(startHttpServer({ ...deps, config: makeConfig(dataDir, { publicUrl }) }), publicUrl).rejects.toThrow();
    }
  });

  it('refuses a short owner token', async () => {
    await expect(startHttpServer({ ...deps, ownerToken: 'short', config: makeConfig(dataDir) })).rejects.toThrow(
      /at least 16/,
    );
  });

  it('releases the port when it cannot start', async () => {
    const s = await start();
    await expect(
      startHttpServer({ ...deps, config: makeConfig(dataDir, { port: s.handle.port }) }),
    ).rejects.toThrow(/EADDRINUSE/);
  });
});

describe('behind a public HTTPS URL', () => {
  const PUBLIC_HOST = 'wamcp.example.test';

  it('uses the public URL as issuer, marks cookies Secure and accepts its Host', async () => {
    const s = await start({ config: { publicUrl: `https://${PUBLIC_HOST}` } });
    const base = s.handle.url;
    expect(s.handle.issuer).toBe(`https://${PUBLIC_HOST}`);
    expect(s.handle.mcpUrl).toBe(`https://${PUBLIC_HOST}/mcp`);

    const meta = JSON.parse(
      (await raw(`${base}/.well-known/oauth-authorization-server`, { headers: { host: PUBLIC_HOST } })).text,
    ) as Record<string, string>;
    expect(meta.issuer).toBe(`https://${PUBLIC_HOST}/`);
    expect(meta.authorization_endpoint).toBe(`https://${PUBLIC_HOST}/authorize`);
    expect(meta.token_endpoint).toBe(`https://${PUBLIC_HOST}/token`);

    const unauthorized = await raw(`${base}/mcp`, {
      method: 'POST',
      headers: { host: PUBLIC_HOST, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(unauthorized.status).toBe(401);
    expect(String(unauthorized.headers['www-authenticate'])).toContain(
      `resource_metadata="https://${PUBLIC_HOST}/.well-known/oauth-protected-resource/mcp"`,
    );

    const good = await login(base, OWNER_TOKEN, { host: PUBLIC_HOST, origin: `https://${PUBLIC_HOST}` });
    expect(good.status).toBe(303);
    expect(String(good.headers['set-cookie'])).toMatch(/; Secure/);

    const foreign = await raw(`${base}/healthz`, { headers: { host: 'evil.example' } });
    expect(foreign.status).toBe(403);
  });

  it('only trusts the last proxy hop for the client address used by the limiter', async () => {
    const s = await start({ config: { publicUrl: `https://${PUBLIC_HOST}` } });
    const base = s.handle.url;
    // A client rotating spoofed X-Forwarded-For prefixes still shares one counter: the proxy's own entry wins.
    for (let i = 0; i < 5; i += 1) {
      const res = await login(base, `wrong-${i}`, { host: PUBLIC_HOST, 'x-forwarded-for': `10.0.0.${i}, 203.0.113.7` });
      expect(res.status).toBe(401);
    }
    const blocked = await login(base, 'wrong-more', { host: PUBLIC_HOST, 'x-forwarded-for': '10.9.9.9, 203.0.113.7' });
    expect(blocked.status).toBe(429);
    const otherClient = await login(base, OWNER_TOKEN, { host: PUBLIC_HOST, 'x-forwarded-for': '10.9.9.9, 198.51.100.4' });
    expect(otherClient.status).toBe(303);
  });
});
