import { createHash, randomBytes } from 'node:crypto';
import { request } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Config, ConnectionStatus } from '../src/types.js';
import { startHttpServer } from '../src/http/server.js';
import type { HttpServerHandle } from '../src/http/server.js';

export const OWNER_TOKEN = 'test-owner-token-0123456789abcdef';
export const REDIRECT_URI = 'http://127.0.0.1:9/callback';

export const IDLE_STATUS: ConnectionStatus = { state: 'idle', qr: null, me: null, lastDisconnect: null };

export interface TestServer {
  handle: HttpServerHandle;
  dataDir: string;
  /** Number of MCP server instances created so far (one per session). */
  created: () => number;
  setStatus: (status: ConnectionStatus) => void;
  stop: () => Promise<void>;
}

export function makeConfig(dataDir: string, over: Partial<Config> = {}): Config {
  return {
    dataDir,
    readOnly: false,
    sendDir: null,
    maxSendsPerMinute: 10,
    publicUrl: null,
    host: '127.0.0.1',
    port: 0,
    mediaDir: join(dataDir, 'media'),
    ownerToken: OWNER_TOKEN,
    fake: true,
    ...over,
  };
}

export function createPingServer(): McpServer {
  const server = new McpServer({ name: 'test', version: '0.0.0' });
  server.registerTool('ping', { description: 'Replies pong' }, async () => ({
    content: [{ type: 'text', text: 'pong' }],
  }));
  return server;
}

export async function startTestServer(opts: { dataDir?: string; config?: Partial<Config> } = {}): Promise<TestServer> {
  const dataDir = opts.dataDir ?? mkdtempSync(join(tmpdir(), 'oauth-test-'));
  let created = 0;
  let status = IDLE_STATUS;
  const handle = await startHttpServer({
    config: makeConfig(dataDir, opts.config),
    ownerToken: OWNER_TOKEN,
    createMcpServer: () => {
      created += 1;
      return createPingServer();
    },
    getStatus: () => status,
  });
  return {
    handle,
    dataDir,
    created: () => created,
    setStatus: (s) => {
      status = s;
    },
    stop: async () => {
      await handle.close();
      if (!opts.dataDir) rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

// -- raw HTTP (lets a test choose the Host and Origin headers) ----------------

export interface RawResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
}

export function raw(
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<RawResponse> {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: target.hostname,
        port: target.port,
        path: target.pathname + target.search,
        method: init.method ?? 'GET',
        headers: init.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }),
        );
      },
    );
    req.on('error', reject);
    req.end(init.body);
  });
}

// -- OAuth helpers -------------------------------------------------------------

export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(48).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

export async function registerClient(
  base: string,
  redirectUris: string[] = [REDIRECT_URI],
): Promise<{ client_id: string; client_secret?: string }> {
  const res = await fetch(`${base}/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Test <b>client</b>',
      redirect_uris: redirectUris,
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    }),
  });
  if (res.status !== 201) throw new Error(`registration failed: ${res.status} ${await res.text()}`);
  return (await res.json()) as { client_id: string };
}

export function authorizeUrl(
  base: string,
  p: { clientId: string; challenge: string; redirectUri?: string; state?: string; extra?: Record<string, string> },
): string {
  const url = new URL('/authorize', base);
  const q = url.searchParams;
  q.set('response_type', 'code');
  q.set('client_id', p.clientId);
  q.set('redirect_uri', p.redirectUri ?? REDIRECT_URI);
  q.set('code_challenge', p.challenge);
  q.set('code_challenge_method', 'S256');
  q.set('state', p.state ?? 'state-1');
  for (const [k, v] of Object.entries(p.extra ?? {})) q.set(k, v);
  return url.href;
}

function unescapeHtml(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

export function cookiesFrom(res: Response): string {
  return res.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .filter((c) => c && !c.endsWith('='))
    .join('; ');
}

export interface Consent {
  status: number;
  html: string;
  cookie: string;
  fields: Record<string, string>;
}

/** Opens the approval page the way a browser would. */
export async function getConsent(url: string): Promise<Consent> {
  const res = await fetch(url, { redirect: 'manual' });
  const html = await res.text();
  const fields: Record<string, string> = {};
  for (const m of html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)) {
    fields[unescapeHtml(m[1] ?? '')] = unescapeHtml(m[2] ?? '');
  }
  return { status: res.status, html, cookie: cookiesFrom(res), fields };
}

export async function postConsent(
  base: string,
  consent: Consent,
  form: Record<string, string>,
  cookie = consent.cookie,
): Promise<Response> {
  return fetch(`${base}/authorize`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...(cookie ? { cookie } : {}) },
    body: new URLSearchParams({ ...consent.fields, ...form }),
  });
}

/** Full browser step: open the page and approve with the given owner token. Returns the redirect target. */
export async function approve(base: string, url: string, ownerToken = OWNER_TOKEN): Promise<URL> {
  const consent = await getConsent(url);
  const res = await postConsent(base, consent, { owner_token: ownerToken, decision: 'approve' });
  const location = res.headers.get('location');
  if (res.status !== 302 || !location) throw new Error(`approval failed: ${res.status}`);
  return new URL(location);
}

export interface Tokens {
  access_token: string;
  refresh_token: string;
  token_type: string;
  expires_in: number;
}

export async function tokenRequest(base: string, params: Record<string, string>): Promise<Response> {
  return fetch(`${base}/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params),
  });
}

/** Registers a client and walks the whole authorization code + PKCE flow. */
export async function obtainTokens(
  server: TestServer,
): Promise<{ clientId: string; tokens: Tokens; code: string; verifier: string }> {
  const base = server.handle.url;
  const { client_id: clientId } = await registerClient(base);
  const { verifier, challenge } = pkcePair();
  const redirect = await approve(base, authorizeUrl(base, { clientId, challenge }));
  const code = redirect.searchParams.get('code');
  if (!code) throw new Error('no code issued');
  const res = await tokenRequest(base, {
    grant_type: 'authorization_code',
    client_id: clientId,
    code,
    code_verifier: verifier,
    redirect_uri: REDIRECT_URI,
  });
  if (res.status !== 200) throw new Error(`token request failed: ${res.status} ${await res.text()}`);
  return { clientId, tokens: (await res.json()) as Tokens, code, verifier };
}

export const INITIALIZE_BODY = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'raw-test', version: '0.0.0' } },
});

export function mcpHeaders(token: string, sessionId?: string): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
  };
}

/** POST /mcp with a body that is not an initialize request: 401 means the token was refused, 400 means it was accepted. */
export async function mcpAuthStatus(base: string, token: string): Promise<number> {
  const res = await fetch(`${base}/mcp`, { method: 'POST', headers: mcpHeaders(token), body: '{"jsonrpc":"2.0","id":1,"method":"ping"}' });
  await res.arrayBuffer();
  return res.status;
}
