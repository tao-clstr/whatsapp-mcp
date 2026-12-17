/**
 * Shared helpers for the end-to-end tests: they drive the real MCP protocol
 * (stdio and Streamable HTTP with OAuth) against the compiled CLI or the same
 * building blocks in process, always on top of the simulated WhatsApp layer.
 *
 * Safety: every child process is started with a guard that records and then
 * refuses any outbound network connection and any import of Baileys, so a test
 * can never reach WhatsApp even by mistake.
 */
import { spawn, execFileSync } from 'node:child_process';
import type { ChildProcessByStdio } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  rmdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { Readable as NodeReadable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ENV_PREFIX } from '../src/brand.js';
import { loadConfig, ensureDirs } from '../src/config.js';
import { SqliteStore } from '../src/db.js';
import { startHttpServer } from '../src/http/server.js';
import type { HttpServerHandle } from '../src/http/server.js';
import { buildMcpServer } from '../src/server.js';
import { attachSync } from '../src/sync.js';
import type { Config } from '../src/types.js';
import { FakeWhatsAppClient } from '../src/whatsapp/fake.js';
import { OWNER_TOKEN, pkcePair } from './http-support.js';
import type { Tokens } from './http-support.js';

export { OWNER_TOKEN };

export const projectRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
export const cliJs = path.join(projectRoot, 'dist', 'cli.js');

/** Tool results and JSON documents are checked field by field in the tests. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Json = any;

// -- temporary directories ----------------------------------------------------

const tempDirs: string[] = [];

export function tempDir(label = 'e2e'): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), `wamcp-${label}-`)));
  tempDirs.push(dir);
  return dir;
}

export function removeTempDirs(): void {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}

// -- build ----------------------------------------------------------------------

function newestSourceMtime(dir = path.join(projectRoot, 'src')): number {
  let newest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    newest = Math.max(newest, entry.isDirectory() ? newestSourceMtime(full) : statSync(full).mtimeMs);
  }
  return newest;
}

function buildIsFresh(): boolean {
  return existsSync(cliJs) && statSync(cliJs).mtimeMs >= newestSourceMtime();
}

let built: Promise<void> | null = null;

/** Compiles `dist/` once per process, only when a source file is newer than the build. Safe across parallel test files. */
export function ensureBuilt(): Promise<void> {
  built ??= (async () => {
    if (buildIsFresh()) return;
    const lock = path.join(tmpdir(), `wamcp-e2e-build-${createHash('sha1').update(projectRoot).digest('hex').slice(0, 10)}.lock`);
    const deadline = Date.now() + 5 * 60_000;
    for (;;) {
      try {
        mkdirSync(lock);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        if (Date.now() > deadline) {
          rmSync(lock, { recursive: true, force: true });
          continue;
        }
        await new Promise((r) => setTimeout(r, 500));
        if (!existsSync(lock) && buildIsFresh()) return;
      }
    }
    try {
      if (!buildIsFresh()) {
        try {
          execFileSync('npm', ['run', 'build'], { cwd: projectRoot, stdio: 'pipe', timeout: 240_000, encoding: 'utf8' });
        } catch (error) {
          const e = error as { stdout?: string; stderr?: string };
          throw new Error(`npm run build failed:\n${e.stdout ?? ''}${e.stderr ?? ''}`, { cause: error });
        }
      }
    } finally {
      rmdirSync(lock);
    }
  })();
  return built;
}

// -- network and import guard ---------------------------------------------------

export interface Guard {
  /** Module preloaded with `--import` in every child process. */
  file: string;
  /** Lines appended by the guard: one per blocked connection, DNS lookup or Baileys import. */
  trace: string;
}

const GUARD_SOURCE = `
import { appendFileSync } from 'node:fs';
import dns from 'node:dns';
import net from 'node:net';
import { register } from 'node:module';

const trace = process.env.E2E_TRACE_FILE;
const note = (kind, detail) => appendFileSync(trace, kind + ' ' + detail + '\\n');

net.Socket.prototype.connect = function (...args) {
  note('connect', JSON.stringify(args[0]));
  throw new Error('outbound connections are blocked by the e2e guard');
};
const lookup = dns.lookup;
dns.lookup = function (host, ...rest) {
  if (net.isIP(String(host))) return lookup.call(dns, host, ...rest);
  note('dns', String(host));
  const callback = rest[rest.length - 1];
  if (typeof callback === 'function') queueMicrotask(() => callback(new Error('DNS is blocked by the e2e guard')));
};

const loader = \`
import { appendFileSync } from 'node:fs';
export async function resolve(specifier, context, next) {
  if (/baileys/i.test(specifier)) appendFileSync(process.env.E2E_TRACE_FILE, 'import ' + specifier + '\\\\n');
  return next(specifier, context);
}\`;
register('data:text/javascript,' + encodeURIComponent(loader));
`;

export function createGuard(dir: string): Guard {
  const file = path.join(dir, 'guard.mjs');
  const trace = path.join(dir, 'guard-trace.log');
  writeFileSync(file, GUARD_SOURCE);
  writeFileSync(trace, '');
  return { file, trace };
}

export function readTrace(guard: Guard): string {
  return readFileSync(guard.trace, 'utf8');
}

function childEnv(dir: string, guard: Guard, extra: Record<string, string>): Record<string, string> {
  const home = path.join(dir, 'home');
  mkdirSync(home, { recursive: true });
  // Windows needs SystemRoot (and USERPROFILE for homedir()) for Node to start and resolve paths.
  const win: Record<string, string> = process.platform === 'win32' ? { USERPROFILE: home, SystemRoot: process.env['SystemRoot'] ?? '' } : {};
  return { PATH: process.env['PATH'] ?? '', HOME: home, ...win, E2E_TRACE_FILE: guard.trace, ...extra };
}

// -- raw CLI process ----------------------------------------------------------------

export interface CliProcess {
  child: ChildProcessByStdio<Writable, Readable, Readable>;
  stdout(): string;
  stderr(): string;
  write(line: string): void;
  waitFor(stream: 'stdout' | 'stderr', pattern: RegExp, timeoutMs?: number): Promise<RegExpMatchArray>;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  /** Ends stdin (or sends the signal) and resolves with the exit status, killing the process after the timeout. */
  stop(how?: 'stdin' | NodeJS.Signals, timeoutMs?: number): Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

const running = new Set<CliProcess>();

export function killAllProcesses(): void {
  for (const p of running) p.child.kill('SIGKILL');
  running.clear();
}

export function spawnCli(
  args: string[],
  opts: { dir: string; guard: Guard; env?: Record<string, string> },
): CliProcess {
  const child = spawn(process.execPath, ['--import', pathToFileURL(opts.guard.file).href, cliJs, ...args], {
    cwd: opts.dir,
    env: childEnv(opts.dir, opts.guard, opts.env ?? {}),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  child.stdout.on('data', (d: Buffer) => (out += d.toString('utf8')));
  child.stderr.on('data', (d: Buffer) => (err += d.toString('utf8')));
  child.stdin.on('error', () => undefined);
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.on('close', (code, signal) => resolve({ code, signal }));
  });
  const proc: CliProcess = {
    child,
    stdout: () => out,
    stderr: () => err,
    write: (line) => void child.stdin.write(`${line}\n`),
    async waitFor(stream, pattern, timeoutMs = 20_000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const match = (stream === 'stdout' ? out : err).match(pattern);
        if (match) return match;
        if (Date.now() > deadline) {
          throw new Error(`Timed out waiting for ${pattern} on ${stream}.\nstdout: ${out}\nstderr: ${err}`);
        }
        await new Promise((r) => setTimeout(r, 25));
      }
    },
    exited,
    async stop(how = 'stdin', timeoutMs = 10_000) {
      if (how === 'stdin') child.stdin.end();
      else child.kill(how);
      const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
      try {
        return await exited;
      } finally {
        clearTimeout(timer);
        running.delete(proc);
      }
    },
  };
  running.add(proc);
  return proc;
}

export function jsonLines(text: string): Json[] {
  return text
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Json);
}

// -- stdio client ----------------------------------------------------------------------

export interface StdioSession {
  client: Client;
  transport: StdioClientTransport;
  dir: string;
  dataDir: string;
  stderr(): string;
  close(): Promise<void>;
}

/** Starts `wamcp serve ...args` as a child process and connects the SDK client to it over stdio. */
export async function connectStdio(opts: {
  dir: string;
  guard: Guard;
  args?: string[];
  env?: Record<string, string>;
  dataDir?: string;
}): Promise<StdioSession> {
  const dataDir = opts.dataDir ?? path.join(opts.dir, 'data');
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', pathToFileURL(opts.guard.file).href, cliJs, 'serve', ...(opts.args ?? [])],
    cwd: opts.dir,
    env: childEnv(opts.dir, opts.guard, { [`${ENV_PREFIX}DATA_DIR`]: dataDir, ...(opts.env ?? {}) }),
    stderr: 'pipe',
  });
  let stderr = '';
  transport.stderr?.on('data', (d: Buffer) => (stderr += d.toString('utf8')));
  const client = new Client({ name: 'e2e-client', version: '1.0.0' });
  await client.connect(transport);
  return {
    client,
    transport,
    dir: opts.dir,
    dataDir,
    stderr: () => stderr,
    close: () => client.close(),
  };
}

export interface ToolReply {
  isError: boolean;
  data: Json;
  text: string;
  content: Json[];
}

export async function callTool(client: Client, name: string, args: Record<string, unknown> = {}): Promise<ToolReply> {
  const result = (await client.callTool({ name, arguments: args })) as Json;
  const content = (result.content ?? []) as Json[];
  return {
    isError: result.isError === true,
    data: result.structuredContent ?? null,
    text: content
      .filter((block) => block.type === 'text')
      .map((block) => String(block.text))
      .join('\n'),
    content,
  };
}

/** Like `callTool` but fails the test with the error text when the tool reports an error. */
export async function callOk(client: Client, name: string, args: Record<string, unknown> = {}): Promise<Json> {
  const reply = await callTool(client, name, args);
  if (reply.isError) throw new Error(`${name} failed: ${reply.text}`);
  return reply.data;
}

// -- HTTP helpers ----------------------------------------------------------------------

/** A fetch that sets the Host header (the built-in fetch ignores it): lets a test pose as a public hostname without DNS. */
export function fetchWithHost(host: string): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    const body = req.body ? Buffer.from(await req.arrayBuffer()) : undefined;
    const headers: Record<string, string> = Object.fromEntries(req.headers);
    headers['host'] = host;
    if (body) headers['content-length'] = String(body.length);
    return new Promise<Response>((resolve, reject) => {
      const outgoing = httpRequest(
        { host: url.hostname, port: url.port, path: url.pathname + url.search, method: req.method, headers, signal: req.signal },
        (res) => {
          const responseHeaders = new Headers();
          for (const [name, value] of Object.entries(res.headers)) {
            if (Array.isArray(value)) value.forEach((v) => responseHeaders.append(name, v));
            else if (value !== undefined) responseHeaders.set(name, value);
          }
          const status = res.statusCode ?? 0;
          const empty = [101, 204, 205, 304].includes(status) || req.method === 'HEAD';
          resolve(
            new Response(empty ? null : (NodeReadable.toWeb(res) as ReadableStream<Uint8Array>), {
              status,
              statusText: res.statusMessage ?? '',
              headers: responseHeaders,
            }),
          );
        },
      );
      outgoing.on('error', reject);
      outgoing.end(body);
    });
  }) as typeof fetch;
}

function unescapeHtml(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

export interface OAuthSession {
  clientId: string;
  redirectUri: string;
  tokens: Tokens;
  /** The `WWW-Authenticate` header of the first unauthenticated request. */
  challenge: string;
  protectedResource: Json;
  serverMetadata: Json;
  registration: Json;
  /** Set-Cookie headers of the approval page. */
  consentCookies: string[];
}

export interface OAuthOptions {
  /** Local base URL of the server (`http://127.0.0.1:<port>`). */
  base: string;
  fetchFn?: typeof fetch;
  ownerToken?: string;
  redirectUri?: string;
  clientName?: string;
}

/**
 * What claude.ai does when it meets an unauthenticated connector: 401, protected
 * resource metadata, authorization server metadata, dynamic client registration,
 * the approval page (owner token + CSRF), PKCE S256 and the token exchange.
 * URLs found in the metadata may name a public hostname: they are followed
 * through `base` so no DNS lookup ever happens.
 */
export async function oauthLogin(opts: OAuthOptions): Promise<OAuthSession> {
  const f = opts.fetchFn ?? fetch;
  const redirectUri = opts.redirectUri ?? 'https://claude.ai/api/mcp/auth_callback';
  const local = (href: string): string => {
    const u = new URL(href);
    return `${opts.base}${u.pathname}${u.search}`;
  };

  const probe = await f(`${opts.base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'probe', version: '1' } } }),
  });
  await probe.arrayBuffer();
  const challenge = probe.headers.get('www-authenticate') ?? '';
  if (probe.status !== 401) throw new Error(`expected 401 on the first request, got ${probe.status}`);
  const metadataUrl = /resource_metadata="([^"]+)"/.exec(challenge)?.[1];
  if (!metadataUrl) throw new Error(`no resource_metadata in: ${challenge}`);

  const protectedResource = (await (await f(local(metadataUrl))).json()) as Json;
  const issuer = String((protectedResource.authorization_servers as string[])[0]);
  const serverMetadata = (await (await f(local(new URL('/.well-known/oauth-authorization-server', issuer).href))).json()) as Json;

  const registrationResponse = await f(local(String(serverMetadata.registration_endpoint)), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_name: opts.clientName ?? 'Claude',
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    }),
  });
  if (registrationResponse.status !== 201) throw new Error(`registration failed: ${registrationResponse.status}`);
  const registration = (await registrationResponse.json()) as Json;
  const clientId = String(registration.client_id);

  const { verifier, challenge: codeChallenge } = pkcePair();
  const authorize = new URL(String(serverMetadata.authorization_endpoint));
  for (const [key, value] of Object.entries({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
    state: 'e2e-state',
    resource: String(protectedResource.resource),
  })) {
    authorize.searchParams.set(key, value);
  }
  const page = await f(local(authorize.href), { redirect: 'manual' });
  const html = await page.text();
  const consentCookies = page.headers.getSetCookie();
  const cookie = consentCookies
    .map((c) => c.split(';')[0])
    .filter((c) => c && !c.endsWith('='))
    .join('; ');
  const fields: Record<string, string> = {};
  for (const m of html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)) {
    fields[unescapeHtml(m[1] ?? '')] = unescapeHtml(m[2] ?? '');
  }
  if (page.status !== 200 || !fields['csrf']) throw new Error(`approval page not served (status ${page.status})`);

  const approval = await f(local(String(serverMetadata.authorization_endpoint)), {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', cookie },
    body: new URLSearchParams({ ...fields, owner_token: opts.ownerToken ?? OWNER_TOKEN, decision: 'approve' }),
  });
  const location = approval.headers.get('location');
  if (approval.status !== 302 || !location) throw new Error(`approval refused: ${approval.status}`);
  const target = new URL(location);
  if (target.searchParams.get('state') !== 'e2e-state') throw new Error('state was not echoed back');
  const code = target.searchParams.get('code');
  if (!code) throw new Error(`no code in ${location}`);

  const tokenResponse = await f(local(String(serverMetadata.token_endpoint)), {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: clientId,
      code,
      code_verifier: verifier,
      redirect_uri: redirectUri,
      resource: String(protectedResource.resource),
    }),
  });
  if (tokenResponse.status !== 200) throw new Error(`token exchange failed: ${tokenResponse.status} ${await tokenResponse.text()}`);
  return {
    clientId,
    redirectUri,
    tokens: (await tokenResponse.json()) as Tokens,
    challenge,
    protectedResource,
    serverMetadata,
    registration,
    consentCookies,
  };
}

export async function refreshTokens(base: string, session: { clientId: string }, refreshToken: string, fetchFn: typeof fetch = fetch): Promise<Response> {
  return fetchFn(`${base}/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', client_id: session.clientId, refresh_token: refreshToken }),
  });
}

export async function revokeToken(base: string, clientId: string, token: string): Promise<Response> {
  return fetch(`${base}/revoke`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: clientId, token }),
  });
}

/** Opens an MCP session over Streamable HTTP with a bearer token, like a connector does. */
export async function connectHttp(
  mcpUrl: string,
  accessToken: string,
  fetchFn?: typeof fetch,
): Promise<{ client: Client; transport: StreamableHTTPClientTransport }> {
  const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
    requestInit: { headers: { Authorization: `Bearer ${accessToken}` } },
    ...(fetchFn ? { fetch: fetchFn } : {}),
  });
  const client = new Client({ name: 'e2e-http-client', version: '1.0.0' });
  await client.connect(transport);
  return { client, transport };
}

/** Status code of a bare authenticated request: 401 means the token was refused, anything else means it was accepted. */
export async function bearerStatus(base: string, token: string, fetchFn: typeof fetch = fetch): Promise<number> {
  const res = await fetchFn(`${base}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: '{"jsonrpc":"2.0","id":1,"method":"ping"}',
  });
  await res.arrayBuffer();
  return res.status;
}

// -- HTTP server: compiled CLI -----------------------------------------------------------

export interface HttpCli {
  proc: CliProcess;
  /** Local base URL printed by the CLI. */
  base: string;
  mcpUrl: string;
  /** The owner token: parsed from the first start, read from the token file afterwards. */
  ownerToken: string;
  port: number;
}

export async function startHttpCli(opts: { dir: string; guard: Guard; dataDir: string; port?: number }): Promise<HttpCli> {
  const proc = spawnCli(['serve', '--http', '--fake', '--port', String(opts.port ?? 0)], {
    dir: opts.dir,
    guard: opts.guard,
    env: { [`${ENV_PREFIX}DATA_DIR`]: opts.dataDir },
  });
  const [, base] = await proc.waitFor('stderr', /Listening on (http:\/\/\S+)/);
  const [, mcpUrl] = await proc.waitFor('stderr', /Connector URL to paste in claude\.ai: (\S+)/);
  const tokenFile = path.join(opts.dataDir, 'owner-token');
  // The token file is written before the server listens; the "shown once" line comes later and may not be flushed yet.
  const ownerToken = readFileSync(tokenFile, 'utf8').trim();
  return { proc, base: base as string, mcpUrl: mcpUrl as string, ownerToken, port: Number(new URL(base as string).port) };
}

// -- HTTP server: in process ----------------------------------------------------------------

export interface HttpRig {
  dataDir: string;
  config: Config;
  fake: FakeWhatsAppClient;
  store: SqliteStore;
  handle: HttpServerHandle;
  stop(): Promise<void>;
}

/** The same building blocks the CLI wires for `serve --http --fake`, with the simulated client exposed for inspection. */
export async function startHttpRig(opts: {
  dataDir?: string;
  port?: number;
  publicUrl?: string;
  readOnly?: boolean;
  sendDir?: string;
  maxSends?: number;
} = {}): Promise<HttpRig> {
  const dataDir = opts.dataDir ?? tempDir('http');
  const config = loadConfig(
    {
      [`${ENV_PREFIX}DATA_DIR`]: dataDir,
      [`${ENV_PREFIX}FAKE`]: '1',
      [`${ENV_PREFIX}PORT`]: String(opts.port ?? 0),
      ...(opts.publicUrl ? { [`${ENV_PREFIX}PUBLIC_URL`]: opts.publicUrl } : {}),
      ...(opts.readOnly ? { [`${ENV_PREFIX}READ_ONLY`]: '1' } : {}),
      ...(opts.sendDir ? { [`${ENV_PREFIX}SEND_DIR`]: opts.sendDir } : {}),
      ...(opts.maxSends ? { [`${ENV_PREFIX}MAX_SENDS_PER_MINUTE`]: String(opts.maxSends) } : {}),
    },
  );
  ensureDirs(config);
  const store = new SqliteStore(':memory:');
  const fake = new FakeWhatsAppClient({ seed: true });
  const detach = attachSync(fake, store, () => undefined);
  await fake.start();
  const handle = await startHttpServer({
    config,
    ownerToken: OWNER_TOKEN,
    createMcpServer: () => buildMcpServer({ config, store, client: fake }),
    getStatus: () => fake.status(),
  });
  return {
    dataDir,
    config,
    fake,
    store,
    handle,
    stop: async () => {
      detach();
      await handle.close();
      await fake.stop();
      store.close();
    },
  };
}
