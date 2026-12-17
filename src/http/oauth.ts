import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { chmodSync, closeSync, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import express from 'express';
import type { Request, Response } from 'express';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import {
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidScopeError,
  InvalidTargetError,
  InvalidTokenError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { AuthorizationParams, OAuthServerProvider } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import { APP_NAME } from '../brand.js';
import { renderAuthorizePage, renderMessagePage, sendHtml } from './qr-page.js';

export const ACCESS_TOKEN_TTL_MS = 60 * 60 * 1000;
export const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const AUTH_CODE_TTL_MS = 5 * 60 * 1000;
export const MAX_FAILED_ATTEMPTS = 5;
export const ATTEMPT_WINDOW_MS = 15 * 60 * 1000;

const MAX_CLIENTS = 500;
const UNUSED_CLIENT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_REDIRECT_URIS = 10;
const FORBIDDEN_REDIRECT_SCHEMES = new Set(['javascript:', 'data:', 'file:', 'vbscript:', 'blob:', 'about:']);
const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);
const AUTHZ_COOKIE = `${APP_NAME}_authz`;

// ---------------------------------------------------------------------------
// Small security primitives, shared with the link page in server.ts.

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** Constant-time string comparison (both sides are hashed first, so lengths never leak). */
export function safeEqual(a: string, b: string): boolean {
  return timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());
}

/** Per-purpose HMAC key derived from the owner token: rotating the token invalidates everything signed. */
export function deriveKey(ownerToken: string, purpose: string): Buffer {
  return createHmac('sha256', ownerToken).update(`${APP_NAME}:${purpose}`).digest();
}

export function sign(key: Buffer, payload: string): string {
  return createHmac('sha256', key).update(payload).digest('base64url');
}

export function newNonce(): string {
  return randomBytes(16).toString('base64url');
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

export function cookieHeader(
  name: string,
  value: string,
  opts: { path: string; maxAgeSeconds: number; secure: boolean },
): string {
  return `${name}=${value}; Path=${opts.path}; Max-Age=${opts.maxAgeSeconds}; HttpOnly; SameSite=Strict${opts.secure ? '; Secure' : ''}`;
}

/** Failed-login counter per key (client IP), in memory: a restart only ever resets it in the owner's favour. */
export class AttemptLimiter {
  private readonly failures = new Map<string, number[]>();

  constructor(
    private readonly max = MAX_FAILED_ATTEMPTS,
    private readonly windowMs = ATTEMPT_WINDOW_MS,
  ) {}

  private recent(key: string): number[] {
    const cutoff = Date.now() - this.windowMs;
    const kept = (this.failures.get(key) ?? []).filter((t) => t > cutoff);
    if (kept.length) this.failures.set(key, kept);
    else this.failures.delete(key);
    return kept;
  }

  isBlocked(key: string): boolean {
    return this.recent(key).length >= this.max;
  }

  recordFailure(key: string): void {
    this.failures.set(key, [...this.recent(key), Date.now()]);
  }
}

// ---------------------------------------------------------------------------
// Storage

/** Opens (creating it with mode 0600) `<dataDir>/oauth.db` and its schema. */
export function openOAuthDb(dataDir: string): DatabaseSync {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const file = join(dataDir, 'oauth.db');
  closeSync(openSync(file, 'a', 0o600));
  chmodSync(file, 0o600);
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA secure_delete = ON;
    CREATE TABLE IF NOT EXISTS clients (
      client_id TEXT PRIMARY KEY,
      info TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS auth_codes (
      hash TEXT PRIMARY KEY,
      client_id TEXT NOT NULL,
      redirect_uri TEXT NOT NULL,
      code_challenge TEXT NOT NULL,
      scope TEXT NOT NULL,
      resource TEXT NOT NULL,
      grant_id TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      used INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS tokens (
      hash TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
      client_id TEXT NOT NULL,
      grant_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      resource TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      used INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS tokens_grant ON tokens (grant_id);
  `);
  return db;
}

interface CodeRow {
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  scope: string;
  resource: string;
  grant_id: string;
  expires_at: number;
  used: number;
}

interface TokenRow {
  kind: 'access' | 'refresh';
  client_id: string;
  grant_id: string;
  scope: string;
  resource: string;
  expires_at: number;
  used: number;
}

function validateRedirectUri(raw: string): void {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new InvalidClientMetadataError(`Invalid redirect URI: ${raw}`);
  }
  if (url.hash) throw new InvalidClientMetadataError('Redirect URIs must not contain a fragment');
  if (FORBIDDEN_REDIRECT_SCHEMES.has(url.protocol)) {
    throw new InvalidClientMetadataError(`Redirect URI scheme not allowed: ${url.protocol}`);
  }
  if (url.protocol === 'http:' && !LOOPBACK_HOSTNAMES.has(url.hostname)) {
    throw new InvalidClientMetadataError('Plain http redirect URIs are only allowed on loopback addresses');
  }
}

class SqliteClientsStore implements OAuthRegisteredClientsStore {
  constructor(private readonly db: DatabaseSync) {}

  getClient(clientId: string): OAuthClientInformationFull | undefined {
    const row = this.db.prepare('SELECT info FROM clients WHERE client_id = ?').get(clientId) as
      | { info: string }
      | undefined;
    return row ? (JSON.parse(row.info) as OAuthClientInformationFull) : undefined;
  }

  registerClient(client: OAuthClientInformationFull): OAuthClientInformationFull {
    if (client.redirect_uris.length > MAX_REDIRECT_URIS) {
      throw new InvalidClientMetadataError('Too many redirect URIs');
    }
    client.redirect_uris.forEach(validateRedirectUri);
    this.pruneUnused();
    const count = this.db.prepare('SELECT COUNT(*) AS n FROM clients').get() as { n: number };
    if (count.n >= MAX_CLIENTS) throw new InvalidClientMetadataError('Too many registered clients');
    this.db
      .prepare('INSERT INTO clients (client_id, info, created_at) VALUES (?, ?, ?)')
      .run(client.client_id, JSON.stringify(client), Date.now());
    return client;
  }

  /** Drops clients that registered but never obtained any code or token. */
  pruneUnused(): void {
    this.db
      .prepare(
        `DELETE FROM clients WHERE created_at < ?
         AND NOT EXISTS (SELECT 1 FROM tokens WHERE tokens.client_id = clients.client_id)
         AND NOT EXISTS (SELECT 1 FROM auth_codes WHERE auth_codes.client_id = clients.client_id)`,
      )
      .run(Date.now() - UNUSED_CLIENT_TTL_MS);
  }
}

// ---------------------------------------------------------------------------
// Provider

export interface ProviderOptions {
  db: DatabaseSync;
  /** Canonical resource identifier (RFC 8707): the MCP endpoint URL. Tokens are only valid for it. */
  resource: URL;
  ownerToken: string;
  secureCookies: boolean;
  limiter: AttemptLimiter;
}

function stripSlash(value: string): string {
  return value.replace(/\/$/, '');
}

export class OwnerOAuthProvider implements OAuthServerProvider {
  private readonly store: SqliteClientsStore;
  private readonly csrfKey: Buffer;

  constructor(private readonly opts: ProviderOptions) {
    this.store = new SqliteClientsStore(opts.db);
    this.csrfKey = deriveKey(opts.ownerToken, 'csrf-v1');
  }

  get clientsStore(): OAuthRegisteredClientsStore {
    return this.store;
  }

  /** Deletes expired codes and tokens and abandoned client registrations. */
  prune(): void {
    const now = Date.now();
    this.opts.db.prepare('DELETE FROM auth_codes WHERE expires_at < ?').run(now);
    this.opts.db.prepare('DELETE FROM tokens WHERE expires_at < ?').run(now);
    this.store.pruneUnused();
  }

  // -- authorization (the owner approves in the browser) --------------------

  /** Renders the approval page for a validated authorization request. */
  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    const nonce = newNonce();
    res.append(
      'Set-Cookie',
      cookieHeader(AUTHZ_COOKIE, nonce, { path: '/authorize', maxAgeSeconds: 600, secure: this.opts.secureCookies }),
    );
    this.renderConsent(res, client, params, nonce, 200);
  }

  private fieldsOf(client: OAuthClientInformationFull, p: AuthorizationParams): Record<string, string> {
    const fields: Record<string, string> = {
      client_id: client.client_id,
      redirect_uri: p.redirectUri,
      response_type: 'code',
      code_challenge: p.codeChallenge,
      code_challenge_method: 'S256',
    };
    if (p.state !== undefined) fields.state = p.state;
    if (p.scopes?.length) fields.scope = p.scopes.join(' ');
    if (p.resource) fields.resource = p.resource.href;
    return fields;
  }

  private csrfToken(nonce: string, fields: Record<string, string>): string {
    return sign(this.csrfKey, JSON.stringify([nonce, ...Object.entries(fields).sort()]));
  }

  private renderConsent(
    res: Response,
    client: OAuthClientInformationFull,
    p: AuthorizationParams,
    nonce: string,
    status: number,
    error?: string,
  ): void {
    const fields = this.fieldsOf(client, p);
    const pageNonce = newNonce();
    const html = renderAuthorizePage({
      nonce: pageNonce,
      csrf: this.csrfToken(nonce, fields),
      clientName: (client.client_name ?? client.client_id).replace(/\p{Cc}/gu, ' ').slice(0, 100),
      redirectUri: p.redirectUri,
      registeredRedirectUris: client.redirect_uris.map(String),
      fields,
      error,
    });
    sendHtml(res, status, html, pageNonce, false);
  }

  /** Normalizes a requested resource indicator to the canonical one, or null when it names another server. */
  resolveResource(requested: string | undefined): URL | null {
    if (requested === undefined) return this.opts.resource;
    let url: URL;
    try {
      url = new URL(requested);
    } catch {
      return null;
    }
    const wanted = stripSlash(url.href);
    const canonical = stripSlash(this.opts.resource.href);
    return wanted === canonical || wanted === stripSlash(this.opts.resource.origin) ? this.opts.resource : null;
  }

  // -- token endpoint --------------------------------------------------------

  private codeRow(hash: string, client: OAuthClientInformationFull): CodeRow {
    const row = this.opts.db.prepare('SELECT * FROM auth_codes WHERE hash = ?').get(hash) as CodeRow | undefined;
    if (!row || row.client_id !== client.client_id) throw new InvalidGrantError('Invalid authorization code');
    if (row.used) {
      // Replay: whatever was issued from this code can no longer be trusted.
      this.revokeGrant(row.grant_id);
      throw new InvalidGrantError('Authorization code already used');
    }
    if (row.expires_at < Date.now()) throw new InvalidGrantError('Authorization code expired');
    return row;
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, authorizationCode: string): Promise<string> {
    return this.codeRow(sha256(authorizationCode), client).code_challenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    const hash = sha256(authorizationCode);
    const row = this.codeRow(hash, client);
    // Single use: from here on the code is burned, whatever happens next.
    const burned = this.opts.db.prepare('UPDATE auth_codes SET used = 1 WHERE hash = ? AND used = 0').run(hash);
    if (Number(burned.changes) !== 1) throw new InvalidGrantError('Authorization code already used');
    if (redirectUri !== row.redirect_uri) throw new InvalidGrantError('redirect_uri does not match the authorization request');
    this.checkResource(resource, row.resource);
    return this.issueTokens(client.client_id, row.grant_id, row.scope, row.resource);
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    scopes?: string[],
    resource?: URL,
  ): Promise<OAuthTokens> {
    const hash = sha256(refreshToken);
    const row = this.opts.db.prepare("SELECT * FROM tokens WHERE hash = ? AND kind = 'refresh'").get(hash) as
      | TokenRow
      | undefined;
    if (!row || row.client_id !== client.client_id) throw new InvalidGrantError('Invalid refresh token');
    if (row.used) {
      this.revokeGrant(row.grant_id);
      throw new InvalidGrantError('Refresh token already used');
    }
    if (row.expires_at < Date.now()) throw new InvalidGrantError('Refresh token expired');
    let scope = row.scope;
    if (scopes?.length) {
      const granted = new Set(row.scope.split(' '));
      if (!scopes.every((s) => granted.has(s))) throw new InvalidScopeError('Requested scope exceeds the granted scope');
      scope = scopes.join(' ');
    }
    this.checkResource(resource, row.resource);
    const rotated = this.opts.db.prepare('UPDATE tokens SET used = 1 WHERE hash = ? AND used = 0').run(hash);
    if (Number(rotated.changes) !== 1) throw new InvalidGrantError('Refresh token already used');
    return this.issueTokens(client.client_id, row.grant_id, scope, row.resource);
  }

  private checkResource(requested: URL | undefined, bound: string): void {
    if (!requested) return;
    const canonical = this.resolveResource(requested.href);
    if (!canonical || stripSlash(canonical.href) !== stripSlash(bound)) {
      throw new InvalidTargetError('The requested resource does not match the one this grant was issued for');
    }
  }

  private issueTokens(clientId: string, grantId: string, scope: string, resource: string): OAuthTokens {
    const now = Date.now();
    const access = randomBytes(32).toString('base64url');
    const refresh = randomBytes(32).toString('base64url');
    const insert = this.opts.db.prepare(
      'INSERT INTO tokens (hash, kind, client_id, grant_id, scope, resource, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    insert.run(sha256(access), 'access', clientId, grantId, scope, resource, now + ACCESS_TOKEN_TTL_MS);
    insert.run(sha256(refresh), 'refresh', clientId, grantId, scope, resource, now + REFRESH_TOKEN_TTL_MS);
    return {
      access_token: access,
      token_type: 'Bearer',
      expires_in: ACCESS_TOKEN_TTL_MS / 1000,
      refresh_token: refresh,
      ...(scope ? { scope } : {}),
    };
  }

  private revokeGrant(grantId: string): void {
    this.opts.db.prepare('DELETE FROM tokens WHERE grant_id = ?').run(grantId);
    this.opts.db.prepare('UPDATE auth_codes SET used = 1 WHERE grant_id = ?').run(grantId);
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const row = this.opts.db.prepare("SELECT * FROM tokens WHERE hash = ? AND kind = 'access'").get(sha256(token)) as
      | TokenRow
      | undefined;
    if (!row) throw new InvalidTokenError('Invalid access token');
    if (row.expires_at < Date.now()) throw new InvalidTokenError('Access token expired');
    return {
      token,
      clientId: row.client_id,
      scopes: row.scope ? row.scope.split(' ') : [],
      expiresAt: Math.floor(row.expires_at / 1000),
      resource: new URL(row.resource),
    };
  }

  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    const row = this.opts.db.prepare('SELECT * FROM tokens WHERE hash = ?').get(sha256(request.token)) as
      | TokenRow
      | undefined;
    if (row && row.client_id === client.client_id) this.revokeGrant(row.grant_id);
  }

  // -- approval form handling ------------------------------------------------

  private issueAuthorizationCode(client: OAuthClientInformationFull, p: AuthorizationParams, resource: URL): string {
    const code = randomBytes(32).toString('base64url');
    this.opts.db
      .prepare(
        `INSERT INTO auth_codes (hash, client_id, redirect_uri, code_challenge, scope, resource, grant_id, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        sha256(code),
        client.client_id,
        p.redirectUri,
        p.codeChallenge,
        (p.scopes ?? []).join(' '),
        resource.href,
        randomUUID(),
        Date.now() + AUTH_CODE_TTL_MS,
      );
    return code;
  }

  /** The `/authorize` endpoint: approval page on GET, owner decision on POST. */
  router(issuer: string): express.Router {
    const router = express.Router();
    const clients = this.store;

    type Validated =
      | { ok: true; client: OAuthClientInformationFull; params: AuthorizationParams }
      | { ok: false; status: number; message: string; redirect?: { uri: string; error: string; state?: string } };

    const validate = (source: Record<string, unknown>): Validated => {
      const text = (key: string): string | undefined => (typeof source[key] === 'string' ? (source[key] as string) : undefined);
      const clientId = text('client_id');
      const client = clientId ? clients.getClient(clientId) : undefined;
      if (!client) return { ok: false, status: 400, message: 'Unknown client.' };
      const redirectUri = text('redirect_uri');
      if (!redirectUri || !client.redirect_uris.map(String).includes(redirectUri)) {
        return { ok: false, status: 400, message: 'The redirect URI is missing or not registered for this client.' };
      }
      const state = text('state');
      const fail = (error: string, message: string): Validated => ({
        ok: false,
        status: 400,
        message,
        redirect: { uri: redirectUri, error, state },
      });
      if (text('response_type') !== 'code') return fail('unsupported_response_type', 'Only response_type=code is supported.');
      const challenge = text('code_challenge');
      if (text('code_challenge_method') !== 'S256' || !challenge || !/^[A-Za-z0-9_-]{43,128}$/.test(challenge)) {
        return fail('invalid_request', 'PKCE with code_challenge_method=S256 is required.');
      }
      const requestedResource = text('resource');
      const resource = this.resolveResource(requestedResource);
      if (!resource) return fail('invalid_target', 'Unknown resource.');
      const scope = text('scope');
      return {
        ok: true,
        client,
        params: {
          state,
          scopes: scope ? scope.split(' ').filter(Boolean) : [],
          codeChallenge: challenge,
          redirectUri,
          resource: requestedResource === undefined ? undefined : resource,
        },
      };
    };

    const redirectTo = (res: Response, uri: string, query: Record<string, string | undefined>): void => {
      const target = new URL(uri);
      for (const [k, v] of Object.entries(query)) if (v !== undefined) target.searchParams.set(k, v);
      target.searchParams.set('iss', issuer);
      res.redirect(302, target.href);
    };

    const message = (res: Response, status: number, title: string, text: string): void => {
      const nonce = newNonce();
      sendHtml(res, status, renderMessagePage({ nonce, title, message: text }), nonce);
    };

    const refuse = (res: Response, v: Extract<Validated, { ok: false }>): void => {
      if (v.redirect) redirectTo(res, v.redirect.uri, { error: v.redirect.error, error_description: v.message, state: v.redirect.state });
      else message(res, v.status, 'Request refused', v.message);
    };

    router.get('/', async (req, res) => {
      const v = validate(req.query as Record<string, unknown>);
      if (!v.ok) return refuse(res, v);
      await this.authorize(v.client, v.params, res);
    });

    router.post('/', express.urlencoded({ extended: false, limit: '32kb' }), (req: Request, res) => {
      const ip = req.ip ?? 'unknown';
      const body = (req.body ?? {}) as Record<string, unknown>;
      if (this.opts.limiter.isBlocked(ip)) {
        res.set('Retry-After', String(ATTEMPT_WINDOW_MS / 1000));
        return message(res, 429, 'Too many attempts', 'Too many failed attempts. Try again in 15 minutes.');
      }
      const v = validate(body);
      if (!v.ok) return refuse(res, v);

      const nonce = parseCookies(req.headers.cookie)[AUTHZ_COOKIE] ?? '';
      const given = typeof body.csrf === 'string' ? body.csrf : '';
      const expected = this.csrfToken(nonce, this.fieldsOf(v.client, v.params));
      if (!nonce || !safeEqual(given, expected)) {
        return message(res, 400, 'Request expired', 'This authorization request is no longer valid. Go back to the application and start again.');
      }

      if (body.decision === 'deny') {
        return redirectTo(res, v.params.redirectUri, { error: 'access_denied', state: v.params.state });
      }
      if (body.decision !== 'approve') return message(res, 400, 'Request refused', 'Missing decision.');

      const candidate = typeof body.owner_token === 'string' ? body.owner_token : '';
      if (!candidate || !safeEqual(candidate, this.opts.ownerToken)) {
        this.opts.limiter.recordFailure(ip);
        return this.renderConsent(res, v.client, v.params, nonce, 401, 'Wrong owner token.');
      }

      const code = this.issueAuthorizationCode(v.client, v.params, v.params.resource ?? this.opts.resource);
      res.append('Set-Cookie', cookieHeader(AUTHZ_COOKIE, '', { path: '/authorize', maxAgeSeconds: 0, secure: this.opts.secureCookies }));
      redirectTo(res, v.params.redirectUri, { code, state: v.params.state });
    });

    router.all('/', (_req, res) => {
      res.set('Allow', 'GET, POST').status(405).json({ error: 'method_not_allowed' });
    });
    return router;
  }
}
