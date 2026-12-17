import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';
import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import {
  INITIALIZE_BODY,
  OWNER_TOKEN,
  REDIRECT_URI,
  approve,
  authorizeUrl,
  getConsent,
  mcpAuthStatus,
  mcpHeaders,
  obtainTokens,
  pkcePair,
  postConsent,
  registerClient,
  startTestServer,
  tokenRequest,
} from './http-support.js';
import type { TestServer } from './http-support.js';

const servers: TestServer[] = [];
async function start(opts?: Parameters<typeof startTestServer>[0]): Promise<TestServer> {
  const s = await startTestServer(opts);
  servers.push(s);
  return s;
}

afterEach(async () => {
  vi.useRealTimers();
  while (servers.length) await servers.pop()?.stop();
});

/** Minimal OAuth client for the MCP SDK: keeps everything in memory and records where the browser must go. */
class TestOAuthProvider implements OAuthClientProvider {
  authorizationUrl: URL | undefined;
  private info: OAuthClientInformationMixed | undefined;
  private saved: OAuthTokens | undefined;
  private verifier = '';

  get redirectUrl(): string {
    return REDIRECT_URI;
  }
  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: 'SDK test client',
      redirect_uris: [REDIRECT_URI],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    };
  }
  clientInformation(): OAuthClientInformationMixed | undefined {
    return this.info;
  }
  saveClientInformation(info: OAuthClientInformationMixed): void {
    this.info = info;
  }
  tokens(): OAuthTokens | undefined {
    return this.saved;
  }
  saveTokens(tokens: OAuthTokens): void {
    this.saved = tokens;
  }
  redirectToAuthorization(url: URL): void {
    this.authorizationUrl = url;
  }
  saveCodeVerifier(verifier: string): void {
    this.verifier = verifier;
  }
  codeVerifier(): string {
    return this.verifier;
  }
}

describe('discovery', () => {
  it('serves authorization server and protected resource metadata, both resource variants', async () => {
    const s = await start();
    const base = s.handle.url;
    const as = (await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json()) as Record<string, unknown>;
    expect(as.issuer).toBe(`${base}/`);
    expect(as.authorization_endpoint).toBe(`${base}/authorize`);
    expect(as.token_endpoint).toBe(`${base}/token`);
    expect(as.registration_endpoint).toBe(`${base}/register`);
    expect(as.revocation_endpoint).toBe(`${base}/revoke`);
    expect(as.code_challenge_methods_supported).toEqual(['S256']);
    expect(as.grant_types_supported).toEqual(['authorization_code', 'refresh_token']);

    for (const path of ['/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-protected-resource']) {
      const prm = (await (await fetch(`${base}${path}`)).json()) as Record<string, unknown>;
      expect(prm.resource).toBe(`${base}/mcp`);
      expect(prm.authorization_servers).toEqual([`${base}/`]);
    }
  });

  it('answers 401 on /mcp without a token and points to the resource metadata', async () => {
    const s = await start();
    const res = await fetch(`${s.handle.url}/mcp`, { method: 'POST', headers: mcpHeaders('x'), body: INITIALIZE_BODY });
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toContain(
      `resource_metadata="${s.handle.url}/.well-known/oauth-protected-resource/mcp"`,
    );
    const none = await fetch(`${s.handle.url}/mcp`, { method: 'POST', body: INITIALIZE_BODY });
    expect(none.status).toBe(401);
    expect(none.headers.get('www-authenticate')).toMatch(/^Bearer .*resource_metadata=/);
  });
});

describe('dynamic client registration', () => {
  it('rejects unsafe redirect URIs', async () => {
    const s = await start();
    for (const uri of ['http://evil.example/cb', 'javascript:alert(1)', 'https://example.com/cb#frag']) {
      const res = await fetch(`${s.handle.url}/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ redirect_uris: [uri], token_endpoint_auth_method: 'none' }),
      });
      expect(res.status, uri).toBe(400);
    }
  });

  it('accepts https, loopback http and app-scheme redirect URIs', async () => {
    const s = await start();
    const client = await registerClient(s.handle.url, [
      'https://claude.ai/api/mcp/auth_callback',
      'http://localhost:6274/oauth/callback',
      'cursor://anysphere.cursor-retrieval/oauth/callback',
    ]);
    expect(client.client_id).toBeTruthy();
  });
});

describe('authorization page', () => {
  it('shows the client name (escaped) and redirect URIs and never sends a token without the owner', async () => {
    const s = await start();
    const base = s.handle.url;
    const { client_id: clientId } = await registerClient(base);
    const { challenge } = pkcePair();
    const consent = await getConsent(authorizeUrl(base, { clientId, challenge }));
    expect(consent.status).toBe(200);
    expect(consent.html).toContain('Test &lt;b&gt;client&lt;/b&gt;');
    expect(consent.html).not.toContain('<b>client</b>');
    expect(consent.html).toContain(REDIRECT_URI);
    expect(consent.html).toContain('name="owner_token"');
    expect(consent.cookie).toContain('_authz=');
    expect(consent.fields.csrf).toBeTruthy();
  });

  it('refuses a wrong owner token, then accepts the right one', async () => {
    const s = await start();
    const base = s.handle.url;
    const { client_id: clientId } = await registerClient(base);
    const { challenge } = pkcePair();
    const consent = await getConsent(authorizeUrl(base, { clientId, challenge, state: 'a&b=c' }));

    const bad = await postConsent(base, consent, { owner_token: 'wrong-token', decision: 'approve' });
    expect(bad.status).toBe(401);
    expect(bad.headers.get('location')).toBeNull();
    expect(await bad.text()).toContain('Wrong owner token.');

    const good = await postConsent(base, consent, { owner_token: OWNER_TOKEN, decision: 'approve' });
    expect(good.status).toBe(302);
    const target = new URL(good.headers.get('location') ?? '');
    expect(target.origin + target.pathname).toBe(REDIRECT_URI);
    expect(target.searchParams.get('code')).toBeTruthy();
    expect(target.searchParams.get('state')).toBe('a&b=c');
  });

  it('redirects with access_denied when the owner denies', async () => {
    const s = await start();
    const base = s.handle.url;
    const { client_id: clientId } = await registerClient(base);
    const consent = await getConsent(authorizeUrl(base, { clientId, challenge: pkcePair().challenge }));
    const res = await postConsent(base, consent, { decision: 'deny' });
    expect(res.status).toBe(302);
    expect(new URL(res.headers.get('location') ?? '').searchParams.get('error')).toBe('access_denied');
  });

  it('requires PKCE with S256', async () => {
    const s = await start();
    const base = s.handle.url;
    const { client_id: clientId } = await registerClient(base);
    const { challenge } = pkcePair();
    const plain = await fetch(authorizeUrl(base, { clientId, challenge, extra: { code_challenge_method: 'plain' } }), {
      redirect: 'manual',
    });
    expect(plain.status).toBe(302);
    expect(new URL(plain.headers.get('location') ?? '').searchParams.get('error')).toBe('invalid_request');

    const url = new URL(authorizeUrl(base, { clientId, challenge }));
    url.searchParams.delete('code_challenge');
    url.searchParams.delete('code_challenge_method');
    const none = await fetch(url, { redirect: 'manual' });
    expect(new URL(none.headers.get('location') ?? '').searchParams.get('error')).toBe('invalid_request');
  });

  it('refuses an unregistered or different redirect_uri without redirecting', async () => {
    const s = await start();
    const base = s.handle.url;
    const { client_id: clientId } = await registerClient(base);
    const { challenge } = pkcePair();
    for (const redirectUri of ['http://127.0.0.1:9/other', 'http://127.0.0.1:10/callback', `${REDIRECT_URI}/`, 'https://evil.example/cb']) {
      const res = await fetch(authorizeUrl(base, { clientId, challenge, redirectUri }), { redirect: 'manual' });
      expect(res.status, redirectUri).toBe(400);
      expect(res.headers.get('location')).toBeNull();
    }
    const unknown = await fetch(authorizeUrl(base, { clientId: 'nope', challenge }), { redirect: 'manual' });
    expect(unknown.status).toBe(400);
  });

  it('refuses a resource that is not this server', async () => {
    const s = await start();
    const base = s.handle.url;
    const { client_id: clientId } = await registerClient(base);
    const res = await fetch(
      authorizeUrl(base, { clientId, challenge: pkcePair().challenge, extra: { resource: 'https://other.example/mcp' } }),
      { redirect: 'manual' },
    );
    expect(new URL(res.headers.get('location') ?? '').searchParams.get('error')).toBe('invalid_target');
  });

  it('rejects a POST without the matching CSRF token and cookie, or with altered parameters', async () => {
    const s = await start();
    const base = s.handle.url;
    const { client_id: clientId } = await registerClient(base);
    const consent = await getConsent(authorizeUrl(base, { clientId, challenge: pkcePair().challenge }));
    const form = { owner_token: OWNER_TOKEN, decision: 'approve' };

    expect((await postConsent(base, consent, form, '')).status).toBe(400);
    expect((await postConsent(base, consent, { ...form, csrf: 'forged' })).status).toBe(400);
    expect((await postConsent(base, consent, { ...form, state: 'changed' })).status).toBe(400);
    expect((await postConsent(base, consent, { ...form, code_challenge: pkcePair().challenge })).status).toBe(400);
    // The untouched request still works afterwards.
    expect((await postConsent(base, consent, form)).status).toBe(302);
  });

  it('limits failed owner token attempts per address', async () => {
    const s = await start();
    const base = s.handle.url;
    const { client_id: clientId } = await registerClient(base);
    const consent = await getConsent(authorizeUrl(base, { clientId, challenge: pkcePair().challenge }));
    for (let i = 0; i < 5; i += 1) {
      const res = await postConsent(base, consent, { owner_token: `wrong-${i}`, decision: 'approve' });
      expect(res.status).toBe(401);
    }
    const blocked = await postConsent(base, consent, { owner_token: 'wrong-again', decision: 'approve' });
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('retry-after')).toBeTruthy();
    // Even the right token is refused while blocked.
    const right = await postConsent(base, consent, { owner_token: OWNER_TOKEN, decision: 'approve' });
    expect(right.status).toBe(429);
    expect(right.headers.get('location')).toBeNull();
  });
});

describe('token endpoint', () => {
  it('issues opaque tokens and stores them hashed', async () => {
    const s = await start();
    const { tokens } = await obtainTokens(s);
    expect(tokens.token_type).toBe('Bearer');
    expect(tokens.expires_in).toBe(3600);
    expect(tokens.access_token).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    expect(tokens.refresh_token).not.toBe(tokens.access_token);
    const file = join(s.dataDir, 'oauth.db');
    const bytes = readFileSync(file).toString('latin1');
    expect(bytes).not.toContain(tokens.access_token);
    expect(bytes).not.toContain(tokens.refresh_token);
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('refuses a wrong PKCE verifier', async () => {
    const s = await start();
    const base = s.handle.url;
    const { client_id: clientId } = await registerClient(base);
    const { challenge } = pkcePair();
    const code = (await approve(base, authorizeUrl(base, { clientId, challenge }))).searchParams.get('code') ?? '';
    const res = await tokenRequest(base, {
      grant_type: 'authorization_code',
      client_id: clientId,
      code,
      code_verifier: pkcePair().verifier,
      redirect_uri: REDIRECT_URI,
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe('invalid_grant');
  });

  it('refuses a replayed code and revokes what it produced', async () => {
    const s = await start();
    const base = s.handle.url;
    const { clientId, tokens, code, verifier } = await obtainTokens(s);
    expect(await mcpAuthStatus(base, tokens.access_token)).toBe(400);
    const replay = await tokenRequest(base, {
      grant_type: 'authorization_code',
      client_id: clientId,
      code,
      code_verifier: verifier,
      redirect_uri: REDIRECT_URI,
    });
    expect(replay.status).toBe(400);
    expect(((await replay.json()) as { error: string }).error).toBe('invalid_grant');
    expect(await mcpAuthStatus(base, tokens.access_token)).toBe(401);
  });

  it('refuses a different redirect_uri at the token endpoint and burns the code', async () => {
    const s = await start();
    const base = s.handle.url;
    const { client_id: clientId } = await registerClient(base);
    const { verifier, challenge } = pkcePair();
    const code = (await approve(base, authorizeUrl(base, { clientId, challenge }))).searchParams.get('code') ?? '';
    const params = { grant_type: 'authorization_code', client_id: clientId, code, code_verifier: verifier };
    const wrong = await tokenRequest(base, { ...params, redirect_uri: 'http://127.0.0.1:9/other' });
    expect(wrong.status).toBe(400);
    const retry = await tokenRequest(base, { ...params, redirect_uri: REDIRECT_URI });
    expect(retry.status).toBe(400);
  });

  it('refuses a code presented by another client', async () => {
    const s = await start();
    const base = s.handle.url;
    const { client_id: clientId } = await registerClient(base);
    const other = await registerClient(base);
    const { verifier, challenge } = pkcePair();
    const code = (await approve(base, authorizeUrl(base, { clientId, challenge }))).searchParams.get('code') ?? '';
    const res = await tokenRequest(base, {
      grant_type: 'authorization_code',
      client_id: other.client_id,
      code,
      code_verifier: verifier,
      redirect_uri: REDIRECT_URI,
    });
    expect(res.status).toBe(400);
  });

  it('expires authorization codes after 5 minutes', async () => {
    const s = await start();
    const base = s.handle.url;
    const { client_id: clientId } = await registerClient(base);
    const { verifier, challenge } = pkcePair();
    const code = (await approve(base, authorizeUrl(base, { clientId, challenge }))).searchParams.get('code') ?? '';
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 5 * 60 * 1000 + 1000);
    const res = await tokenRequest(base, {
      grant_type: 'authorization_code',
      client_id: clientId,
      code,
      code_verifier: verifier,
      redirect_uri: REDIRECT_URI,
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe('invalid_grant');
  });

  it('expires access tokens after one hour and refresh tokens after 30 days', async () => {
    const s = await start();
    const base = s.handle.url;
    const { clientId, tokens } = await obtainTokens(s);
    expect(await mcpAuthStatus(base, tokens.access_token)).toBe(400);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 60 * 60 * 1000 + 1000);
    expect(await mcpAuthStatus(base, tokens.access_token)).toBe(401);
    const refreshed = await tokenRequest(base, { grant_type: 'refresh_token', client_id: clientId, refresh_token: tokens.refresh_token });
    expect(refreshed.status).toBe(200);
    const next = (await refreshed.json()) as { refresh_token: string };
    vi.setSystemTime(Date.now() + 30 * 24 * 60 * 60 * 1000 + 1000);
    const late = await tokenRequest(base, { grant_type: 'refresh_token', client_id: clientId, refresh_token: next.refresh_token });
    expect(late.status).toBe(400);
  });

  it('rotates refresh tokens and treats reuse of an old one as theft', async () => {
    const s = await start();
    const base = s.handle.url;
    const { clientId, tokens } = await obtainTokens(s);
    const first = await tokenRequest(base, { grant_type: 'refresh_token', client_id: clientId, refresh_token: tokens.refresh_token });
    expect(first.status).toBe(200);
    const rotated = (await first.json()) as { access_token: string; refresh_token: string };
    expect(rotated.refresh_token).not.toBe(tokens.refresh_token);
    expect(await mcpAuthStatus(base, rotated.access_token)).toBe(400);

    const old = await tokenRequest(base, { grant_type: 'refresh_token', client_id: clientId, refresh_token: tokens.refresh_token });
    expect(old.status).toBe(400);
    expect(((await old.json()) as { error: string }).error).toBe('invalid_grant');
    // The reuse burned the whole family: the new tokens stop working too.
    expect(await mcpAuthStatus(base, rotated.access_token)).toBe(401);
    const second = await tokenRequest(base, { grant_type: 'refresh_token', client_id: clientId, refresh_token: rotated.refresh_token });
    expect(second.status).toBe(400);
  });

  it('refuses a refresh token from another client and a foreign resource', async () => {
    const s = await start();
    const base = s.handle.url;
    const { clientId, tokens } = await obtainTokens(s);
    const other = await registerClient(base);
    const stolen = await tokenRequest(base, { grant_type: 'refresh_token', client_id: other.client_id, refresh_token: tokens.refresh_token });
    expect(stolen.status).toBe(400);
    const wrongResource = await tokenRequest(base, {
      grant_type: 'refresh_token',
      client_id: clientId,
      refresh_token: tokens.refresh_token,
      resource: 'https://other.example/mcp',
    });
    expect(wrongResource.status).toBe(400);
    expect(((await wrongResource.json()) as { error: string }).error).toBe('invalid_target');
  });

  it('revokes a grant through /revoke', async () => {
    const s = await start();
    const base = s.handle.url;
    const { clientId, tokens } = await obtainTokens(s);
    const res = await fetch(`${base}/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: clientId, token: tokens.refresh_token }),
    });
    expect(res.status).toBe(200);
    expect(await mcpAuthStatus(base, tokens.access_token)).toBe(401);
    const again = await tokenRequest(base, { grant_type: 'refresh_token', client_id: clientId, refresh_token: tokens.refresh_token });
    expect(again.status).toBe(400);
  });

  it('keeps tokens valid across a restart on the same data directory', async () => {
    const first = await start();
    const dataDir = first.dataDir;
    const port = first.handle.port;
    const { clientId, tokens } = await obtainTokens(first);
    await first.handle.close();
    servers.pop();
    // Let the HTTP client notice that its pooled sockets were closed by the old server.
    await new Promise((resolve) => setTimeout(resolve, 100));

    const second = await startTestServer({ dataDir, config: { port } });
    servers.push(second);
    expect(second.handle.issuer).toBe(first.handle.issuer);
    expect(await mcpAuthStatus(second.handle.url, tokens.access_token)).toBe(400);
    const refreshed = await tokenRequest(second.handle.url, { grant_type: 'refresh_token', client_id: clientId, refresh_token: tokens.refresh_token });
    expect(refreshed.status).toBe(200);
    // The registered client survived too.
    const consent = await getConsent(authorizeUrl(second.handle.url, { clientId, challenge: pkcePair().challenge }));
    expect(consent.status).toBe(200);
    await second.stop();
    servers.pop();
    // Cleanup of the shared directory (the first server did not own it).
    const { rmSync } = await import('node:fs');
    rmSync(dataDir, { recursive: true, force: true });
  });
});

describe('MCP endpoint', () => {
  it('completes the whole flow with the SDK client and calls a tool', async () => {
    const s = await start();
    const base = s.handle.url;
    const provider = new TestOAuthProvider();
    const firstTransport = new StreamableHTTPClientTransport(new URL(s.handle.mcpUrl), { authProvider: provider });
    const firstClient = new Client({ name: 'test-client', version: '1.0.0' });
    await expect(firstClient.connect(firstTransport)).rejects.toBeInstanceOf(UnauthorizedError);

    const authUrl = provider.authorizationUrl;
    expect(authUrl?.origin).toBe(base);
    expect(authUrl?.pathname).toBe('/authorize');
    expect(authUrl?.searchParams.get('resource')).toBe(`${base}/mcp`);
    expect(authUrl?.searchParams.get('code_challenge_method')).toBe('S256');

    const consent = await getConsent(authUrl?.href ?? '');
    expect(consent.html).toContain('SDK test client');
    const bad = await postConsent(base, consent, { owner_token: 'not-the-owner', decision: 'approve' });
    expect(bad.status).toBe(401);
    const good = await postConsent(base, consent, { owner_token: OWNER_TOKEN, decision: 'approve' });
    expect(good.status).toBe(302);
    const code = new URL(good.headers.get('location') ?? '').searchParams.get('code') ?? '';
    await firstTransport.finishAuth(code);
    expect(provider.tokens()?.access_token).toBeTruthy();

    const client = new Client({ name: 'test-client', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(s.handle.mcpUrl), { authProvider: provider }));
    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name)).toEqual(['ping']);
    const result = await client.callTool({ name: 'ping', arguments: {} });
    expect(result.content).toEqual([{ type: 'text', text: 'pong' }]);
    expect(s.created()).toBe(1);
    await client.close();
  });

  it('gives each session its own server instance and cleans up on DELETE', async () => {
    const s = await start();
    const base = s.handle.url;
    const { tokens } = await obtainTokens(s);
    const open = async (): Promise<string> => {
      const res = await fetch(`${base}/mcp`, { method: 'POST', headers: mcpHeaders(tokens.access_token), body: INITIALIZE_BODY });
      expect(res.status).toBe(200);
      await res.arrayBuffer();
      return res.headers.get('mcp-session-id') ?? '';
    };
    const a = await open();
    const b = await open();
    expect(a).not.toBe(b);
    expect(s.created()).toBe(2);

    const del = await fetch(`${base}/mcp`, { method: 'DELETE', headers: mcpHeaders(tokens.access_token, a) });
    expect(del.status).toBe(200);
    const gone = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: mcpHeaders(tokens.access_token, a),
      body: '{"jsonrpc":"2.0","id":2,"method":"ping"}',
    });
    expect(gone.status).toBe(404);
    const alive = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: mcpHeaders(tokens.access_token, b),
      body: '{"jsonrpc":"2.0","id":2,"method":"ping"}',
    });
    expect(alive.status).toBe(200);
    await alive.arrayBuffer();
  });

  it('does not let another client use a session it did not open', async () => {
    const s = await start();
    const base = s.handle.url;
    const owner = await obtainTokens(s);
    const other = await obtainTokens(s);
    const init = await fetch(`${base}/mcp`, { method: 'POST', headers: mcpHeaders(owner.tokens.access_token), body: INITIALIZE_BODY });
    await init.arrayBuffer();
    const sessionId = init.headers.get('mcp-session-id') ?? '';
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: mcpHeaders(other.tokens.access_token, sessionId),
      body: '{"jsonrpc":"2.0","id":2,"method":"ping"}',
    });
    expect(res.status).toBe(404);
  });

  it('refuses a request without a session that is not an initialize request', async () => {
    const s = await start();
    const { tokens } = await obtainTokens(s);
    const res = await fetch(`${s.handle.url}/mcp`, {
      method: 'POST',
      headers: mcpHeaders(tokens.access_token),
      body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
    });
    expect(res.status).toBe(400);
    const get = await fetch(`${s.handle.url}/mcp`, { headers: mcpHeaders(tokens.access_token) });
    expect(get.status).toBe(400);
  });

  it('answers a malformed JSON body with a JSON-RPC parse error', async () => {
    const s = await start();
    const { tokens } = await obtainTokens(s);
    const res = await fetch(`${s.handle.url}/mcp`, { method: 'POST', headers: mcpHeaders(tokens.access_token), body: '{not json' });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { code: number } }).error.code).toBe(-32700);
  });
});
