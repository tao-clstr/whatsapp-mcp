import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { APP_NAME, DEFAULT_DATA_DIR_NAME, ENV_PREFIX } from './brand.js';
import type { Config } from './types.js';

type Env = Record<string, string | undefined>;

const DEFAULT_MAX_SENDS_PER_MINUTE = 10;
const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 3939;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function expandHome(path: string): string {
  if (path === '~') return homedir();
  if (path.startsWith('~/') || path.startsWith('~\\')) return join(homedir(), path.slice(2));
  return path;
}

function resolvePath(path: string): string {
  return resolve(expandHome(path));
}

function readVar(env: Env, name: string): string | undefined {
  const value = env[`${ENV_PREFIX}${name}`]?.trim();
  return value ? value : undefined;
}

function parseBool(name: string, value: string | undefined): boolean {
  if (value === undefined) return false;
  const lower = value.toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(lower)) return true;
  if (['0', 'false', 'no', 'off'].includes(lower)) return false;
  throw new Error(`${ENV_PREFIX}${name} must be 1 or true (enabled), or 0 or false (disabled), got "${value}".`);
}

function parseInteger(name: string, value: string | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value)) {
    throw new Error(`${ENV_PREFIX}${name} must be an integer between ${min} and ${max}, got "${value}".`);
  }
  const parsed = Number(value);
  if (parsed < min || parsed > max) {
    throw new Error(`${ENV_PREFIX}${name} must be an integer between ${min} and ${max}, got "${value}".`);
  }
  return parsed;
}

function parsePublicUrl(value: string | undefined): string | null {
  if (value === undefined) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${ENV_PREFIX}PUBLIC_URL is not a valid URL: "${value}".`);
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname))) {
    throw new Error(`${ENV_PREFIX}PUBLIC_URL must use https (plain http is only allowed for localhost), got "${value}".`);
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error(`${ENV_PREFIX}PUBLIC_URL must not contain credentials, a query string or a fragment.`);
  }
  return url.href.replace(/\/+$/, '');
}

export function loadConfig(env: Env = process.env, overrides: Partial<Config> = {}): Config {
  const dataDir = overrides.dataDir ?? resolvePath(readVar(env, 'DATA_DIR') ?? join('~', DEFAULT_DATA_DIR_NAME));
  const sendDir = readVar(env, 'SEND_DIR');
  const mediaDir = readVar(env, 'MEDIA_DIR');
  const config: Config = {
    dataDir,
    readOnly: parseBool('READ_ONLY', readVar(env, 'READ_ONLY')),
    sendDir: sendDir ? resolvePath(sendDir) : null,
    maxSendsPerMinute: parseInteger(
      'MAX_SENDS_PER_MINUTE',
      readVar(env, 'MAX_SENDS_PER_MINUTE'),
      DEFAULT_MAX_SENDS_PER_MINUTE,
      1,
      Number.MAX_SAFE_INTEGER,
    ),
    publicUrl: parsePublicUrl(readVar(env, 'PUBLIC_URL')),
    host: readVar(env, 'HOST') ?? DEFAULT_HOST,
    port: parseInteger('PORT', readVar(env, 'PORT'), DEFAULT_PORT, 0, 65535),
    mediaDir: mediaDir ? resolvePath(mediaDir) : join(dataDir, 'media'),
    ownerToken: readVar(env, 'OWNER_TOKEN') ?? null,
    fake: parseBool('FAKE', readVar(env, 'FAKE')),
  };
  return { ...config, ...overrides };
}

export function dbPath(config: Config): string {
  return join(config.dataDir, 'messages.db');
}

/** Where the WhatsApp session credentials live. */
export function authDir(config: Config): string {
  return join(config.dataDir, 'auth');
}

export function lockPath(config: Config): string {
  return join(config.dataDir, `${APP_NAME}.lock`);
}

export function ownerTokenPath(config: Config): string {
  return join(config.dataDir, 'owner-token');
}

/** Create the private directories the program writes to. */
export function ensureDirs(config: Config): void {
  for (const dir of [config.dataDir, authDir(config), config.mediaDir]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
}

/**
 * The owner token: the environment variable when set, otherwise a random token
 * generated on first use and kept in `<dataDir>/owner-token` (mode 0600).
 */
export function resolveOwnerToken(config: Config): string {
  if (config.ownerToken) return config.ownerToken;
  const path = ownerTokenPath(config);
  const existing = readToken(path);
  if (existing) return existing;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const token = randomBytes(32).toString('base64url');
  try {
    writeFileSync(path, `${token}\n`, { flag: 'wx', mode: 0o600 });
    return token;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    // Another process created it between our read and write: use theirs.
    const winner = readToken(path);
    if (winner) return winner;
    writeFileSync(path, `${token}\n`, { mode: 0o600 });
    return token;
  }
}

function readToken(path: string): string | null {
  if (!existsSync(path)) return null;
  const token = readFileSync(path, 'utf8').trim();
  if (!token) return null;
  chmodSync(path, 0o600);
  return token;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Take the single-instance lock. Only one process may hold the WhatsApp
 * session: a second one makes WhatsApp disconnect both with code 440
 * (connection replaced). A lock left behind by a dead process is reclaimed.
 * Returns a function that releases the lock (also run automatically on exit).
 */
export function acquireInstanceLock(config: Config): () => void {
  const path = lockPath(config);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const mine = String(process.pid);

  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      writeFileSync(path, `${mine}\n`, { flag: 'wx', mode: 0o600 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    let content: string;
    try {
      content = readFileSync(path, 'utf8');
    } catch {
      continue; // released between our write and read: try again
    }
    const pid = Number.parseInt(content.trim(), 10);
    if (Number.isInteger(pid) && pid > 0 && pid !== process.pid && isAlive(pid)) {
      throw new Error(
        `Another ${APP_NAME} process (pid ${pid}) is already running with this data directory. ` +
          `Only one process can hold the WhatsApp session: a second one makes WhatsApp disconnect both with code 440. ` +
          `Stop the other process first (if it is not ${APP_NAME}, delete ${path}).`,
      );
    }
    // Stale lock (dead pid or garbage): remove it only if nobody replaced it meanwhile.
    try {
      if (readFileSync(path, 'utf8') === content) unlinkSync(path);
    } catch {
      // Already gone.
    }
    if (attempt === 4) throw new Error(`Could not acquire the instance lock at ${path}.`);
  }

  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    process.removeListener('exit', release);
    try {
      if (readFileSync(path, 'utf8').trim() === mine) unlinkSync(path);
    } catch {
      // Already removed.
    }
  };
  process.once('exit', release);
  return release;
}
