/**
 * End to end over Streamable HTTP with the owner-only OAuth flow, the way
 * claude.ai uses a connector. The first part runs the compiled CLI
 * (`serve --http --fake --port 0`) as a child process; the second part wires the
 * same building blocks in process so the tests can also inspect what the
 * simulated WhatsApp account received. No real WhatsApp, no real DNS: a public
 * hostname is only ever a Host header sent to 127.0.0.1.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { APP_NAME } from '../src/brand.js';
import { DEMO_PDF, DEMO_PNG } from '../src/whatsapp/fake.js';
import { authorizeUrl, getConsent, pkcePair, postConsent, registerClient } from './http-support.js';
import {
  OWNER_TOKEN,
  bearerStatus,
  callOk,
  callTool,
  connectHttp,
  createGuard,
  ensureBuilt,
  fetchWithHost,
  killAllProcesses,
  oauthLogin,
  readTrace,
  refreshTokens,
  removeTempDirs,
  revokeToken,
  startHttpCli,
  startHttpRig,
  tempDir,
} from './e2e-support.js';
import type { Guard, HttpCli, HttpRig, Json, OAuthSession } from './e2e-support.js';

const ALICE = '12025550101@s.whatsapp.net';

/** A hidden tool is refused either as a protocol error or as an error result: both mean nothing was sent. */
async function refusesToSend(c: Parameters<typeof callTool>[0]): Promise<boolean> {
  try {
    return (await callTool(c, 'send_message', { chat: 'Alice Moreau', text: 'hi' })).isError;
  } catch {
    return true;
  }
}
const WRITE_TOOLS = ['send_message', 'send_file', 'send_voice_message', 'mark_read'];
const PUBLIC_HOST = 'wa.example.test';

const rigs: HttpRig[] = [];
const clients: { close(): Promise<void> }[] = [];
async function rig(opts: Parameters<typeof startHttpRig>[0] = {}): Promise<HttpRig> {
  const r = await startHttpRig(opts);
  rigs.push(r);
  return r;
}
async function stopRig(r: HttpRig): Promise<void> {
  rigs.splice(rigs.indexOf(r), 1);
  await r.stop();
}
async function connect(...args: Parameters<typeof connectHttp>): ReturnType<typeof connectHttp> {
  const c = await connectHttp(...args);
  clients.push(c.client);
  return c;
}

afterAll(async () => {
  for (const c of clients) await c.close().catch(() => undefined);
  for (const r of rigs) await r.stop().catch(() => undefined);
  killAllProcesses();
  removeTempDirs();
});

describe('compiled CLI: serve --http --fake --port 0', () => {
  let guard: Guard;
  let dir: string;
  let dataDir: string;
  let cli: HttpCli;
  let a: OAuthSession;
  let b: OAuthSession;

  beforeAll(async () => {
    await ensureBuilt();
    dir = tempDir('http-cli');
    dataDir = path.join(dir, 'data');
    guard = createGuard(dir);
    cli = await startHttpCli({ dir, guard, dataDir });
  }, 300_000);

  it('starts on a random loopback port, prints the connector URL and keeps stdout empty', async () => {
    expect(cli.port).toBeGreaterThan(0);
    expect(cli.base).toBe(`http://127.0.0.1:${cli.port}`);
    expect(cli.mcpUrl).toBe(`${cli.base}/mcp`);
    await cli.proc.waitFor('stderr', /Owner token \(shown once\)/);
    const stderr = cli.proc.stderr();
    expect(stderr).toContain(`Listening on ${cli.base}`);
    expect(stderr).toMatch(/No public URL set: .* only works locally/);
    const shown = /Owner token \(shown once\): (\S{20,})/.exec(stderr)?.[1];
    expect(shown).toBeDefined();
    expect(cli.proc.stdout()).toBe('');
    const tokenFile = path.join(dataDir, 'owner-token');
    expect(readFileSync(tokenFile, 'utf8').trim()).toBe(shown);
    expect(cli.ownerToken).toBe(shown);
    if (process.platform !== 'win32') expect(statSync(tokenFile).mode & 0o777).toBe(0o600);
  });

  it('answers /healthz and refuses /mcp without a token, pointing to the resource metadata', async () => {
    const health = await fetch(`${cli.base}/healthz`);
    expect(health.status).toBe(200);
    expect(await health.text()).toBe('{"ok":true}');
    for (const method of ['GET', 'POST']) {
      const res = await fetch(`${cli.base}/mcp`, { method, headers: { accept: 'application/json, text/event-stream' } });
      await res.arrayBuffer();
      expect(res.status, method).toBe(401);
      expect(res.headers.get('www-authenticate'), method).toContain(`resource_metadata="${cli.base}/.well-known/oauth-protected-resource/mcp"`);
    }
    const garbage = await fetch(`${cli.base}/mcp`, { method: 'POST', headers: { authorization: 'Bearer not-a-real-token' }, body: '{}' });
    expect(garbage.status).toBe(401);
  });

  it('refuses a wrong owner token and a forged CSRF token on the approval page, then completes discovery, registration, PKCE and the token exchange', async () => {
    const probeClient = await registerClient(cli.base);
    const { challenge } = pkcePair();
    const consent = await getConsent(authorizeUrl(cli.base, { clientId: probeClient.client_id, challenge }));
    expect(consent.status).toBe(200);
    expect(consent.fields['csrf']).toBeTruthy();
    const wrong = await postConsent(cli.base, consent, { owner_token: 'definitely-not-the-owner-token', decision: 'approve' });
    expect(wrong.status).toBe(401);
    expect(wrong.headers.get('location')).toBeNull();
    const forged = await postConsent(cli.base, consent, { owner_token: cli.ownerToken, decision: 'approve', csrf: 'forged' });
    expect(forged.status).toBe(400);
    expect(forged.headers.get('location')).toBeNull();

    a = await oauthLogin({ base: cli.base, ownerToken: cli.ownerToken, clientName: 'Claude (client A)' });
    expect(a.challenge).toMatch(/^Bearer .*resource_metadata=/);
    expect(a.protectedResource).toMatchObject({ resource: cli.mcpUrl, authorization_servers: [`${cli.base}/`] });
    expect(a.serverMetadata).toMatchObject({
      issuer: `${cli.base}/`,
      authorization_endpoint: `${cli.base}/authorize`,
      token_endpoint: `${cli.base}/token`,
      registration_endpoint: `${cli.base}/register`,
      revocation_endpoint: `${cli.base}/revoke`,
      code_challenge_methods_supported: ['S256'],
    });
    expect(a.registration.client_secret).toBeUndefined();
    expect(a.tokens).toMatchObject({ token_type: 'Bearer', expires_in: 3600 });
    expect(a.tokens.access_token).not.toBe(a.tokens.refresh_token);
    expect(await bearerStatus(cli.base, a.tokens.access_token)).not.toBe(401);
  });

  it('serves the 14 tools to the connector and runs a real scenario with the access token', async () => {
    const { client, transport } = await connect(cli.mcpUrl, a.tokens.access_token);
    expect(transport.sessionId).toBeTruthy();
    expect(client.getServerVersion()?.name).toBe(APP_NAME);
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(14);
    expect(tools.every((t) => t.outputSchema !== undefined)).toBe(true);

    expect(await callOk(client, 'get_connection_status')).toMatchObject({ state: 'open', linked: true, chats_in_database: 6, messages_in_database: 40 });
    const chats = await callOk(client, 'list_chats', { limit: 2 });
    expect(chats.chats.map((c: Json) => c.name)).toEqual(['Project Atlas', 'Weekend Hike']);
    expect(chats.has_more).toBe(true);
    const hit = await callOk(client, 'search_messages', { query: 'kickoff' });
    expect(hit.hits.map((h: Json) => h.message.id).sort()).toEqual(['D031', 'D032']);
    const image = await callTool(client, 'download_media', { chat: 'Weekend Hike', message_id: 'D025', mode: 'inline' });
    expect(Buffer.from(image.content.find((c: Json) => c.type === 'image').data, 'base64').equals(DEMO_PNG)).toBe(true);

    const text = 'Sent through the connector over HTTP.';
    const sent = await callOk(client, 'send_message', { chat: 'Alice Moreau', text });
    const echoed = (await callOk(client, 'list_messages', { chat: 'Alice Moreau', limit: 1 })).messages[0];
    expect(echoed).toMatchObject({ id: sent.message_id, text, from_me: true });
  });

  it('keeps the link page behind the owner token', async () => {
    const redirect = await fetch(`${cli.base}/link`, { redirect: 'manual' });
    expect(redirect.status).toBe(302);
    expect(redirect.headers.get('location')).toBe('/link/login');
    expect((await fetch(`${cli.base}/link/status`)).status).toBe(401);

    const form = (token: string): RequestInit => ({
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ owner_token: token }),
    });
    const bad = await fetch(`${cli.base}/link/login`, form('wrong'));
    expect(bad.status).toBe(401);
    expect(bad.headers.get('set-cookie')).toBeNull();

    const good = await fetch(`${cli.base}/link/login`, form(cli.ownerToken));
    expect(good.status).toBe(303);
    const cookie = (good.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    const page = await fetch(`${cli.base}/link`, { headers: { cookie } });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('WhatsApp is linked');
    expect(html).toContain('Demo User');
    expect(html).not.toContain(cli.ownerToken);
    const view = (await (await fetch(`${cli.base}/link/status`, { headers: { cookie } })).json()) as Json;
    expect(view).toMatchObject({ state: 'open', qr: null });
  });

  it('refreshes the token (rotation) and refuses the old refresh token', async () => {
    const previous = a.tokens;
    const res = await refreshTokens(cli.base, a, previous.refresh_token);
    expect(res.status).toBe(200);
    const fresh = (await res.json()) as typeof previous;
    expect(fresh.access_token).not.toBe(previous.access_token);
    expect(fresh.refresh_token).not.toBe(previous.refresh_token);
    expect(await bearerStatus(cli.base, fresh.access_token)).not.toBe(401);
    a.tokens = fresh;
  });

  it('serves two clients at the same time, each in its own session', async () => {
    b = await oauthLogin({ base: cli.base, ownerToken: cli.ownerToken, clientName: 'Claude (client B)' });
    const first = await connect(cli.mcpUrl, a.tokens.access_token);
    const second = await connect(cli.mcpUrl, b.tokens.access_token);
    expect(first.transport.sessionId).toBeTruthy();
    expect(second.transport.sessionId).toBeTruthy();
    expect(first.transport.sessionId).not.toBe(second.transport.sessionId);

    const [chatsA, chatsB, hitsA, hitsB, ctx] = await Promise.all([
      callOk(first.client, 'list_chats'),
      callOk(second.client, 'list_chats'),
      callOk(first.client, 'search_messages', { query: 'seats' }),
      callOk(second.client, 'search_messages', { query: 'seats' }),
      callOk(second.client, 'get_message_context', { chat: 'Weekend Hike', message_id: 'D022', before: 1, after: 1 }),
    ]);
    expect(chatsA.chats).toEqual(chatsB.chats.map((c: Json, i: number) => ({ ...c, ...chatsA.chats[i] })));
    expect(hitsA.hits).toEqual(hitsB.hits);
    expect(ctx.messages.map((m: Json) => m.id)).toEqual(['D021', 'D022', 'D023']);

    // Concurrent sends from both clients land in the same account.
    const [sentA, sentB] = await Promise.all([
      callOk(first.client, 'send_message', { chat: 'Ben Carter', text: 'from client A' }),
      callOk(second.client, 'send_message', { chat: 'Chloe D', text: 'from client B' }),
    ]);
    const ben = await callOk(second.client, 'list_messages', { chat: 'Ben Carter', limit: 1 });
    const chloe = await callOk(first.client, 'list_messages', { chat: 'Chloe D', limit: 1 });
    expect(ben.messages[0]).toMatchObject({ id: sentA.message_id, text: 'from client A' });
    expect(chloe.messages[0]).toMatchObject({ id: sentB.message_id, text: 'from client B' });
    expect(sentA.message_id).not.toBe(sentB.message_id);
  });

  it('survives a restart: the same access token and refresh token still work on the same data directory', async () => {
    const stopped = await cli.proc.stop('SIGTERM');
    // Windows has no POSIX signals: child.kill('SIGTERM') terminates the process without running handlers (code null).
    if (process.platform !== 'win32') expect(stopped.code).toBe(0);
    expect(cli.proc.stdout()).toBe('');
    const before = cli;

    cli = await startHttpCli({ dir, guard, dataDir, port: before.port });
    expect(cli.base).toBe(before.base);
    expect(cli.ownerToken).toBe(before.ownerToken);
    expect(cli.proc.stderr()).not.toMatch(/shown once/);

    const { client } = await connect(cli.mcpUrl, a.tokens.access_token);
    expect(await client.listTools().then((r) => r.tools.length)).toBe(14);
    // The simulated account reloads its demo data; the OAuth state is what persisted.
    expect((await callOk(client, 'get_connection_status')).messages_in_database).toBe(40);
    const refreshed = await refreshTokens(cli.base, a, a.tokens.refresh_token);
    expect(refreshed.status).toBe(200);
    a.tokens = (await refreshed.json()) as typeof a.tokens;
    expect(await bearerStatus(cli.base, b.tokens.access_token)).not.toBe(401);
  });

  it('revokes one client without touching the other', async () => {
    const res = await revokeToken(cli.base, b.clientId, b.tokens.refresh_token);
    expect(res.status).toBe(200);
    expect(await bearerStatus(cli.base, b.tokens.access_token)).toBe(401);
    expect((await refreshTokens(cli.base, b, b.tokens.refresh_token)).status).toBe(400);
    await expect(connectHttp(cli.mcpUrl, b.tokens.access_token)).rejects.toThrow();
    expect(await bearerStatus(cli.base, a.tokens.access_token)).not.toBe(401);
    const { client } = await connect(cli.mcpUrl, a.tokens.access_token);
    expect((await callOk(client, 'list_chats')).count).toBe(6);
  });

  it('stops cleanly on SIGTERM, never printed on stdout and never touched the network', async () => {
    const stopped = await cli.proc.stop('SIGTERM');
    // Windows has no POSIX signals: child.kill('SIGTERM') terminates the process without running handlers (code null).
    if (process.platform !== 'win32') expect(stopped.code).toBe(0);
    expect(cli.proc.stdout()).toBe('');
    expect(cli.proc.stderr()).not.toMatch(/error/i);
    expect(readTrace(guard)).toBe('');
    expect(existsSync(path.join(dataDir, 'oauth.db'))).toBe(true);
    if (process.platform !== 'win32') expect(readdirSync(dataDir)).not.toContain(`${APP_NAME}.lock`);
  });
});

describe('behind a public https URL (tunnel hostname sent as the Host header, no DNS)', () => {
  it('runs the whole flow with an https issuer and Secure cookies', async () => {
    const r = await rig({ publicUrl: `https://${PUBLIC_HOST}` });
    const base = r.handle.url;
    const hosted = fetchWithHost(PUBLIC_HOST);
    expect(r.handle.issuer).toBe(`https://${PUBLIC_HOST}`);
    expect(r.handle.mcpUrl).toBe(`https://${PUBLIC_HOST}/mcp`);

    const session = await oauthLogin({ base, fetchFn: hosted });
    expect(session.challenge).toContain(`resource_metadata="https://${PUBLIC_HOST}/.well-known/oauth-protected-resource/mcp"`);
    expect(session.protectedResource).toMatchObject({ resource: `https://${PUBLIC_HOST}/mcp`, authorization_servers: [`https://${PUBLIC_HOST}/`] });
    expect(session.serverMetadata).toMatchObject({
      issuer: `https://${PUBLIC_HOST}/`,
      authorization_endpoint: `https://${PUBLIC_HOST}/authorize`,
      token_endpoint: `https://${PUBLIC_HOST}/token`,
      registration_endpoint: `https://${PUBLIC_HOST}/register`,
    });
    expect(session.consentCookies.length).toBeGreaterThan(0);
    for (const cookie of session.consentCookies) expect(cookie).toMatch(/; Secure/);

    const { client } = await connect(`${base}/mcp`, session.tokens.access_token, hosted);
    expect((await client.listTools()).tools).toHaveLength(14);
    const text = 'Hello through the tunnel.';
    await callOk(client, 'send_message', { chat: 'Alice Moreau', text });
    expect(r.fake.sent).toHaveLength(1);
    expect(r.fake.sent[0]).toMatchObject({ kind: 'text', chatJid: ALICE, text });

    // Any other Host is a DNS-rebinding attempt.
    for (const host of ['evil.example', `${PUBLIC_HOST}.evil.example`]) {
      const res = await fetchWithHost(host)(`${base}/healthz`);
      expect(res.status, host).toBe(403);
    }
    // The link page signs in with the same Host, and its cookie is Secure.
    const link = await hosted(`${base}/link/login`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: `https://${PUBLIC_HOST}` },
      body: new URLSearchParams({ owner_token: OWNER_TOKEN }),
    });
    expect(link.status).toBe(303);
    expect(link.headers.get('set-cookie')).toMatch(/; Secure/);
    await stopRig(r);
  }, 60_000);
});

describe('tokens never cross issuers or audiences', () => {
  it('rejects a token on another data directory, another issuer URL and another audience, in both directions', async () => {
    const dataDir = tempDir('http-shared');
    const hosted = fetchWithHost(PUBLIC_HOST);

    const plain = await rig({ dataDir });
    const port = plain.handle.port;
    const local = await oauthLogin({ base: plain.handle.url });
    expect(await bearerStatus(plain.handle.url, local.tokens.access_token)).not.toBe(401);
    await stopRig(plain);

    // Another server with its own data directory never heard of the token.
    const stranger = await rig();
    expect(await bearerStatus(stranger.handle.url, local.tokens.access_token)).toBe(401);
    await stopRig(stranger);

    // The same database behind another public URL: the token exists, but it was issued for another audience.
    const tunnel = await rig({ dataDir, publicUrl: `https://${PUBLIC_HOST}` });
    expect(await bearerStatus(tunnel.handle.url, local.tokens.access_token, hosted)).toBe(401);
    await expect(connectHttp(`${tunnel.handle.url}/mcp`, local.tokens.access_token, hosted)).rejects.toThrow();
    const remote = await oauthLogin({ base: tunnel.handle.url, fetchFn: hosted });
    expect(await bearerStatus(tunnel.handle.url, remote.tokens.access_token, hosted)).not.toBe(401);
    const { client } = await connect(`${tunnel.handle.url}/mcp`, remote.tokens.access_token, hosted);
    expect((await client.listTools()).tools).toHaveLength(14);
    await stopRig(tunnel);

    // Back on the first issuer: its own token works again, the tunnel's does not.
    const again = await rig({ dataDir, port });
    expect(again.handle.issuer).toBe(plain.handle.issuer);
    expect(await bearerStatus(again.handle.url, remote.tokens.access_token)).toBe(401);
    const { client: back } = await connect(again.handle.mcpUrl, local.tokens.access_token);
    expect((await back.listTools()).tools).toHaveLength(14);
    await stopRig(again);
  }, 90_000);
});

describe('tools over HTTP, with the simulated account inspected', () => {
  let r: HttpRig;
  let session: OAuthSession;
  let client: Awaited<ReturnType<typeof connect>>['client'];

  beforeAll(async () => {
    const sendDir = tempDir('http-send');
    r = await rig({ sendDir });
    session = await oauthLogin({ base: r.handle.url });
    ({ client } = await connect(r.handle.mcpUrl, session.tokens.access_token));
  }, 60_000);

  it('hands the simulated account exactly the text, file and voice note it was asked to send', async () => {
    await callOk(client, 'send_message', { chat: 'Weekend Hike', text: 'Count me in.', reply_to: 'D028' });
    await callOk(client, 'send_file', { chat: 'Ben Carter', data_base64: DEMO_PDF.toString('base64'), file_name: 'notes.pdf', caption: 'Notes' });
    const voice = Buffer.concat([Buffer.from('OggS'), Buffer.alloc(32)]);
    await callOk(client, 'send_voice_message', { chat: 'Alice Moreau', data_base64: voice.toString('base64') });

    expect(r.fake.sent).toHaveLength(3);
    expect(r.fake.sent[0]).toMatchObject({ kind: 'text', chatJid: '120363000000000001@g.us', text: 'Count me in.', replyToId: 'D028' });
    const file = r.fake.sent[1];
    expect(file).toMatchObject({ kind: 'file', chatJid: '12025550102@s.whatsapp.net' });
    expect(file?.file).toMatchObject({ fileName: 'notes.pdf', mimeType: 'application/pdf', caption: 'Notes' });
    expect(file?.file?.data.equals(DEMO_PDF)).toBe(true);
    const note = r.fake.sent[2];
    expect(note?.file).toMatchObject({ asVoice: true, mimeType: 'audio/ogg; codecs=opus' });
    expect(note?.file?.data.equals(voice)).toBe(true);

    await callOk(client, 'mark_read', { chat: 'Ben Carter' });
    expect(r.fake.read).toEqual([{ chatJid: '12025550102@s.whatsapp.net', messageIds: expect.arrayContaining(['D008', 'D010', 'D012']) }]);
  });

  it('writes a hostile incoming file name as a plain file inside the media directory', async () => {
    r.fake.simulateIncoming({
      id: 'H/../1',
      chatJid: ALICE,
      senderJid: ALICE,
      senderName: 'Alice Moreau',
      fromMe: false,
      timestamp: Date.now(),
      type: 'document',
      text: null,
      replyToId: null,
      media: { mimeType: 'application/pdf', fileName: '../../../../tmp/pwned\u0000.pdf', size: DEMO_PDF.length, seconds: null },
      raw: { fakeMedia: 'D032' },
    });
    const saved = await callOk(client, 'download_media', { chat: 'Alice Moreau', message_id: 'H/../1' });
    expect(path.dirname(saved.path)).toBe(r.config.mediaDir);
    expect(saved.file_name).not.toMatch(/[\\/]/);
    expect(saved.file_name.includes('\u0000')).toBe(false);
    expect(saved.file_name.endsWith('pwned.pdf')).toBe(true);
    expect(readFileSync(saved.path).equals(DEMO_PDF)).toBe(true);
    expect(readdirSync(r.config.mediaDir)).toEqual([saved.file_name]);
    expect(existsSync('/tmp/pwned.pdf')).toBe(false);
  });

  it('shows the QR on the protected link page while awaiting a scan, and blocks live and write tools meanwhile', async () => {
    const jar = await fetch(`${r.handle.url}/link/login`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ owner_token: OWNER_TOKEN }),
    });
    const cookie = (jar.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    const sentBefore = r.fake.sent.length;

    r.fake.simulateStatus({ state: 'awaiting_qr', qr: '2@fake-qr-payload,abc123,def456==', me: null, lastDisconnect: null });
    const page = await (await fetch(`${r.handle.url}/link`, { headers: { cookie } })).text();
    expect(page).toContain('Scan this QR code with your phone');
    expect(page).toMatch(/src="data:image\/png;base64,[A-Za-z0-9+/=]+"/);
    expect(page).not.toContain('fake-qr-payload');
    const view = (await (await fetch(`${r.handle.url}/link/status`, { headers: { cookie } })).json()) as Json;
    expect(view.qr).toMatch(/^data:image\/png;base64,/);
    expect(JSON.stringify(view)).not.toContain('fake-qr-payload');

    const state = await callOk(client, 'get_connection_status');
    expect(state).toMatchObject({ state: 'awaiting_qr', linked: false });
    expect(state.hint).toMatch(/QR/);
    expect((await callOk(client, 'list_chats')).count).toBe(6);
    const refused = await callTool(client, 'send_message', { chat: 'Alice Moreau', text: 'nope' });
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/not linked/i);
    expect((await callTool(client, 'list_groups')).isError).toBe(true);
    expect(r.fake.sent).toHaveLength(sentBefore);

    r.fake.simulateStatus({ state: 'open', qr: null, me: { jid: '12025550100@s.whatsapp.net', name: 'Demo User' }, lastDisconnect: null });
    const open = (await (await fetch(`${r.handle.url}/link/status`, { headers: { cookie } })).json()) as Json;
    expect(open).toMatchObject({ state: 'open', qr: null });
    expect((await callTool(client, 'send_message', { chat: 'Alice Moreau', text: 'linked again' })).isError).toBe(false);
  });

  it('hides the write tools over HTTP in read-only mode', async () => {
    const readOnly = await rig({ readOnly: true });
    const login = await oauthLogin({ base: readOnly.handle.url });
    const { client: c } = await connect(readOnly.handle.mcpUrl, login.tokens.access_token);
    const names = (await c.listTools()).tools.map((t) => t.name);
    expect(names).toHaveLength(10);
    for (const tool of WRITE_TOOLS) expect(names).not.toContain(tool);
    expect((await callOk(c, 'get_connection_status')).read_only).toBe(true);
    expect(await refusesToSend(c)).toBe(true);
    expect(readOnly.fake.sent).toHaveLength(0);
    await stopRig(readOnly);
  }, 60_000);

  it('shares the per-minute send limit across the sessions of one connector', async () => {
    const limited = await rig({ maxSends: 2 });
    const login = await oauthLogin({ base: limited.handle.url });
    let accepted = 0;
    for (let i = 0; i < 4; i += 1) {
      const { client: c } = await connect(limited.handle.mcpUrl, login.tokens.access_token);
      const reply = await callTool(c, 'send_message', { chat: 'Alice Moreau', text: `message ${i}` });
      if (!reply.isError) accepted += 1;
    }
    expect(accepted).toBe(2);
    await stopRig(limited);
  }, 60_000);
});
