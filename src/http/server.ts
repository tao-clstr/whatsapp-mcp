import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { APP_NAME } from '../brand.js';
import { renderQrDataUri } from '../qr.js';
import type { Config, ConnectionStatus } from '../types.js';
import {
  AttemptLimiter,
  OwnerOAuthProvider,
  cookieHeader,
  deriveKey,
  newNonce,
  openOAuthDb,
  parseCookies,
  safeEqual,
  sign,
  ATTEMPT_WINDOW_MS,
} from './oauth.js';
import { describeStatus, renderLinkPage, renderLoginPage, renderMessagePage, sendHtml } from './qr-page.js';
import type { LinkView } from './qr-page.js';

export interface HttpServerOptions {
  config: Config;
  ownerToken: string;
  /** Called once per MCP session: every session gets its own server instance. */
  createMcpServer: () => McpServer;
  getStatus: () => ConnectionStatus;
}

export interface HttpServerHandle {
  /** Local base URL the server listens on. */
  url: string;
  port: number;
  /** OAuth issuer: `config.publicUrl` when set, the local URL otherwise. */
  issuer: string;
  /** The MCP endpoint a client connector must be given. */
  mcpUrl: string;
  close(): Promise<void>;
}

const MIN_OWNER_TOKEN_LENGTH = 16;
const SESSION_COOKIE = `${APP_NAME}_session`;
const LINK_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const MCP_SESSION_IDLE_MS = 6 * 60 * 60 * 1000;
const MAINTENANCE_INTERVAL_MS = 10 * 60 * 1000;
const MCP_BODY_LIMIT = '30mb';

function isLoopbackHost(host: string): boolean {
  const h = host.toLowerCase();
  return h === 'localhost' || h === '::1' || h === '[::1]' || h === '::ffff:127.0.0.1' || /^127(\.\d{1,3}){3}$/.test(h);
}

function hostnameOf(hostHeader: string | undefined): string | null {
  if (!hostHeader) return null;
  try {
    return new URL(`http://${hostHeader}`).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function originHostname(origin: string): string | null {
  try {
    return new URL(origin).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function rpcError(res: Response, status: number, code: number, message: string): void {
  res.status(status).json({ jsonrpc: '2.0', error: { code, message }, id: null });
}

/** Resolves and checks the public URL, the issuer and the host the server listens on. */
function resolveOrigins(config: Config): { publicOrigin: URL | null } {
  if (config.publicUrl === null) {
    if (!isLoopbackHost(config.host)) {
      throw new Error(
        `Refusing to listen on "${config.host}" without a public URL: OAuth must be served behind TLS. ` +
          'Set the public HTTPS URL (for example the address of your tunnel), or bind to 127.0.0.1.',
      );
    }
    return { publicOrigin: null };
  }
  let url: URL;
  try {
    url = new URL(config.publicUrl);
  } catch {
    throw new Error(`The public URL is not a valid URL: ${config.publicUrl}`);
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopbackHost(url.hostname))) {
    throw new Error('The public URL must use https (plain http is only accepted for localhost).');
  }
  if ((url.pathname !== '/' && url.pathname !== '') || url.search || url.hash || url.username || url.password) {
    throw new Error('The public URL must be a bare origin such as https://example.com (no path, query or credentials).');
  }
  return { publicOrigin: url };
}

export async function startHttpServer(opts: HttpServerOptions): Promise<HttpServerHandle> {
  const { config, ownerToken } = opts;
  if (ownerToken.length < MIN_OWNER_TOKEN_LENGTH) {
    throw new Error(`The owner token must be at least ${MIN_OWNER_TOKEN_LENGTH} characters long.`);
  }
  const { publicOrigin } = resolveOrigins(config);

  const db = openOAuthDb(config.dataDir);
  const httpServer = createServer();
  try {
    await new Promise<void>((resolve, reject) => {
      httpServer.once('error', reject);
      httpServer.listen(config.port, config.host, () => {
        httpServer.off('error', reject);
        resolve();
      });
    });
  } catch (err) {
    db.close();
    throw err;
  }
  const port = (httpServer.address() as AddressInfo).port;
  const hostForUrl = config.host.includes(':') && !config.host.startsWith('[') ? `[${config.host}]` : config.host;
  const localUrl = `http://${hostForUrl}:${port}`;

  const sessions = new Map<string, McpSession>();
  const timers: NodeJS.Timeout[] = [];
  let closed: Promise<void> | null = null;

  const close = (): Promise<void> => {
    closed ??= (async () => {
      timers.forEach(clearInterval);
      await Promise.allSettled([...sessions.values()].map((s) => s.transport.close()));
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeAllConnections();
      });
      db.close();
    })();
    return closed;
  };

  try {
    const issuerBase = publicOrigin
      ? publicOrigin.origin
      : `http://${config.host === '::1' || config.host === '[::1]' ? 'localhost' : hostForUrl}:${port}`;
    const issuerUrl = new URL(issuerBase);
    const resourceUrl = new URL('/mcp', issuerUrl);
    const secureCookies = issuerUrl.protocol === 'https:';

    const allowedHosts = new Set(['localhost', '127.0.0.1', '[::1]']);
    if (publicOrigin) allowedHosts.add(publicOrigin.hostname.toLowerCase());
    if (isLoopbackHost(config.host)) allowedHosts.add(config.host.toLowerCase());

    const limiter = new AttemptLimiter();
    const provider = new OwnerOAuthProvider({ db, resource: resourceUrl, ownerToken, secureCookies, limiter });
    provider.prune();
    timers.push(
      setInterval(() => {
        provider.prune();
        const cutoff = Date.now() - MCP_SESSION_IDLE_MS;
        for (const s of sessions.values()) if (s.lastSeen < cutoff) void s.transport.close();
      }, MAINTENANCE_INTERVAL_MS).unref(),
    );

    const app = express();
    app.disable('x-powered-by');
    // One hop only: the tunnel or reverse proxy in front. Trusting the whole X-Forwarded-For chain
    // would let any client choose the address the failed-login limiter sees.
    if (publicOrigin) app.set('trust proxy', 1);

    // -- DNS rebinding and cross-site protections ------------------------------
    app.use((req, res, next) => {
      const host = hostnameOf(req.headers.host);
      if (!host || !allowedHosts.has(host)) {
        res.status(403).json({ error: 'invalid_host', error_description: 'Unexpected Host header.' });
        return;
      }
      res.set('X-Content-Type-Options', 'nosniff');
      next();
    });
    const requireKnownOrigin = (req: Request, res: Response, next: NextFunction): void => {
      const origin = req.headers.origin;
      if (origin !== undefined) {
        const host = originHostname(origin);
        if (!host || !allowedHosts.has(host)) {
          res.status(403).json({ error: 'invalid_origin', error_description: 'Unexpected Origin header.' });
          return;
        }
      }
      next();
    };

    app.get('/healthz', (_req, res) => {
      res.json({ ok: true });
    });

    // -- OAuth 2.1 authorization server and protected resource metadata ---------
    app.post(['/authorize', '/link/login', '/link/logout'], requireKnownOrigin);
    app.use('/authorize', provider.router(issuerUrl.href));
    app.use(
      mcpAuthRouter({
        provider,
        issuerUrl,
        baseUrl: issuerUrl,
        resourceServerUrl: resourceUrl,
        resourceName: APP_NAME,
        clientRegistrationOptions: { clientSecretExpirySeconds: 0 },
      }),
    );
    app.get('/.well-known/oauth-protected-resource', (_req, res) => {
      res.set('Access-Control-Allow-Origin', '*').json({
        resource: resourceUrl.href,
        authorization_servers: [issuerUrl.href],
        resource_name: APP_NAME,
      });
    });

    // -- MCP over Streamable HTTP ---------------------------------------------
    const bearer = requireBearerAuth({
      verifier: provider,
      resourceMetadataUrl: new URL('/.well-known/oauth-protected-resource/mcp', issuerUrl).href,
      expectedResource: resourceUrl,
    });

    app.all('/mcp', requireKnownOrigin, bearer, express.json({ limit: MCP_BODY_LIMIT }), async (req, res) => {
      const auth = req.auth;
      if (!auth) {
        rpcError(res, 401, -32001, 'Unauthorized');
        return;
      }
      const sessionId = req.headers['mcp-session-id'];
      if (typeof sessionId === 'string') {
        const session = sessions.get(sessionId);
        // A session belongs to the client that opened it, whoever else holds a valid token.
        if (!session || session.clientId !== auth.clientId) {
          rpcError(res, 404, -32001, 'Session not found');
          return;
        }
        session.lastSeen = Date.now();
        await session.transport.handleRequest(req, res, req.body);
        return;
      }
      if (req.method !== 'POST' || !isInitializeRequest(req.body)) {
        rpcError(res, 400, -32000, 'Bad Request: no valid session ID provided');
        return;
      }
      const server = opts.createMcpServer();
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: randomUUID,
        onsessioninitialized: (id) => {
          sessions.set(id, { transport, clientId: auth.clientId, lastSeen: Date.now() });
        },
      });
      transport.onclose = () => {
        if (transport.sessionId) sessions.delete(transport.sessionId);
      };
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    });

    // -- Link page: sign in with the owner token, see the state, scan the QR ----
    const sessionKey = deriveKey(ownerToken, 'link-session-v1');
    const hasLinkSession = (req: Request): boolean => {
      const value = parseCookies(req.headers.cookie)[SESSION_COOKIE];
      if (!value) return false;
      const [expiry, signature] = value.split('.');
      if (!expiry || !signature || !(Number(expiry) > Date.now())) return false;
      return safeEqual(signature, sign(sessionKey, expiry));
    };
    const sessionCookie = (value: string, maxAgeSeconds: number): string =>
      cookieHeader(SESSION_COOKIE, value, { path: '/', maxAgeSeconds, secure: secureCookies });

    let qrCache: { qr: string; uri: string } | null = null;
    const linkView = async (): Promise<LinkView> => {
      const status = opts.getStatus();
      let uri: string | null = null;
      if (status.state === 'awaiting_qr' && status.qr) {
        if (qrCache?.qr !== status.qr) qrCache = { qr: status.qr, uri: await renderQrDataUri(status.qr) };
        uri = qrCache.uri;
      }
      return describeStatus(status, uri);
    };

    const tooManyAttempts = (res: Response): void => {
      const nonce = newNonce();
      res.set('Retry-After', String(ATTEMPT_WINDOW_MS / 1000));
      sendHtml(
        res,
        429,
        renderMessagePage({ nonce, title: 'Too many attempts', message: 'Too many failed attempts. Try again in 15 minutes.' }),
        nonce,
      );
    };

    app.get(['/', '/link'], async (req, res) => {
      if (!hasLinkSession(req)) {
        res.redirect(302, '/link/login');
        return;
      }
      const nonce = newNonce();
      sendHtml(res, 200, renderLinkPage({ nonce, view: await linkView(), mcpUrl: resourceUrl.href }), nonce);
    });

    app.get('/link/status', async (req, res) => {
      if (!hasLinkSession(req)) {
        res.status(401).json({ error: 'unauthorized' });
        return;
      }
      res.set('Cache-Control', 'no-store').json(await linkView());
    });

    app.get('/link/login', (req, res) => {
      if (hasLinkSession(req)) {
        res.redirect(302, '/link');
        return;
      }
      const nonce = newNonce();
      sendHtml(res, 200, renderLoginPage({ nonce }), nonce);
    });

    app.post('/link/login', express.urlencoded({ extended: false, limit: '8kb' }), (req, res) => {
      const ip = req.ip ?? 'unknown';
      if (limiter.isBlocked(ip)) {
        tooManyAttempts(res);
        return;
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      const candidate = typeof body.owner_token === 'string' ? body.owner_token : '';
      if (!candidate || !safeEqual(candidate, ownerToken)) {
        limiter.recordFailure(ip);
        const nonce = newNonce();
        sendHtml(res, 401, renderLoginPage({ nonce, error: 'Wrong owner token.' }), nonce);
        return;
      }
      const expiry = String(Date.now() + LINK_SESSION_TTL_MS);
      res.append('Set-Cookie', sessionCookie(`${expiry}.${sign(sessionKey, expiry)}`, LINK_SESSION_TTL_MS / 1000));
      res.redirect(303, '/link');
    });

    app.post('/link/logout', (_req, res) => {
      res.append('Set-Cookie', sessionCookie('', 0));
      res.redirect(303, '/link/login');
    });

    // -- Everything else --------------------------------------------------------
    app.use((_req, res) => {
      res.status(404).json({ error: 'not_found' });
    });
    app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
      const status = typeof err === 'object' && err !== null && 'status' in err ? Number((err as { status: unknown }).status) : 500;
      if (res.headersSent) {
        res.end();
        return;
      }
      if (req.path === '/mcp') {
        rpcError(res, status === 400 ? 400 : 500, status === 400 ? -32700 : -32603, status === 400 ? 'Parse error' : 'Internal error');
        return;
      }
      res.status(status >= 400 && status < 500 ? status : 500).json({ error: status >= 400 && status < 500 ? 'bad_request' : 'server_error' });
    });

    httpServer.on('request', app);
    return { url: localUrl, port, issuer: issuerUrl.origin, mcpUrl: resourceUrl.href, close };
  } catch (err) {
    await close();
    throw err;
  }
}

interface McpSession {
  transport: StreamableHTTPServerTransport;
  clientId: string;
  lastSeen: number;
}
