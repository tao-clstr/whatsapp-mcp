import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  acquireInstanceLock,
  authDir,
  dbPath,
  ensureDirs,
  loadConfig,
  lockPath,
  ownerTokenPath,
  resolveOwnerToken,
} from '../src/config.js';

let tmp: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'wamcp-config-test-'));
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe('loadConfig', () => {
  it('applies the defaults', () => {
    const config = loadConfig({});
    expect(config).toEqual({
      dataDir: join(homedir(), '.wamcp'),
      readOnly: false,
      sendDir: null,
      maxSendsPerMinute: 10,
      publicUrl: null,
      host: '127.0.0.1',
      port: 3939,
      mediaDir: join(homedir(), '.wamcp', 'media'),
      ownerToken: null,
      fake: false,
    });
  });

  it('reads every variable', () => {
    const config = loadConfig({
      WAMCP_DATA_DIR: tmp,
      WAMCP_READ_ONLY: 'true',
      WAMCP_SEND_DIR: '~/outbox',
      WAMCP_MAX_SENDS_PER_MINUTE: '3',
      WAMCP_PUBLIC_URL: 'https://wa.example.com/',
      WAMCP_HOST: '0.0.0.0',
      WAMCP_PORT: '8080',
      WAMCP_MEDIA_DIR: join(tmp, 'm'),
      WAMCP_OWNER_TOKEN: 'secret-from-env',
      WAMCP_FAKE: '1',
    });
    expect(config).toEqual({
      dataDir: tmp,
      readOnly: true,
      sendDir: join(homedir(), 'outbox'),
      maxSendsPerMinute: 3,
      publicUrl: 'https://wa.example.com',
      host: '0.0.0.0',
      port: 8080,
      mediaDir: join(tmp, 'm'),
      ownerToken: 'secret-from-env',
      fake: true,
    });
  });

  it('expands ~ in the data directory and derives the media directory from it', () => {
    const config = loadConfig({ WAMCP_DATA_DIR: '~/somewhere' });
    expect(config.dataDir).toBe(join(homedir(), 'somewhere'));
    expect(config.mediaDir).toBe(join(homedir(), 'somewhere', 'media'));
  });

  it.skipIf(process.platform !== 'win32')('expands ~\\ on Windows', () => {
    expect(loadConfig({ WAMCP_DATA_DIR: '~\\somewhere' }).dataDir).toBe(join(homedir(), 'somewhere'));
  });

  it('lets overrides win, and moves the media directory with an overridden data directory', () => {
    const config = loadConfig({ WAMCP_PORT: '1234', WAMCP_READ_ONLY: '1' }, { dataDir: tmp, port: 0, readOnly: false });
    expect(config.port).toBe(0);
    expect(config.readOnly).toBe(false);
    expect(config.mediaDir).toBe(join(tmp, 'media'));
  });

  it('accepts http for localhost only', () => {
    expect(loadConfig({ WAMCP_PUBLIC_URL: 'http://localhost:3939/' }).publicUrl).toBe('http://localhost:3939');
    expect(loadConfig({ WAMCP_PUBLIC_URL: 'https://a.example.com/base//' }).publicUrl).toBe('https://a.example.com/base');
    expect(() => loadConfig({ WAMCP_PUBLIC_URL: 'http://example.com' })).toThrow(/https/);
  });

  it('rejects invalid values with a message naming the variable', () => {
    expect(() => loadConfig({ WAMCP_PUBLIC_URL: 'not a url' })).toThrow(/WAMCP_PUBLIC_URL/);
    expect(() => loadConfig({ WAMCP_PUBLIC_URL: 'https://a.example.com/?x=1' })).toThrow(/WAMCP_PUBLIC_URL/);
    expect(() => loadConfig({ WAMCP_MAX_SENDS_PER_MINUTE: '0' })).toThrow(/WAMCP_MAX_SENDS_PER_MINUTE/);
    expect(() => loadConfig({ WAMCP_MAX_SENDS_PER_MINUTE: '2.5' })).toThrow(/WAMCP_MAX_SENDS_PER_MINUTE/);
    expect(() => loadConfig({ WAMCP_PORT: '70000' })).toThrow(/WAMCP_PORT/);
    expect(() => loadConfig({ WAMCP_PORT: 'abc' })).toThrow(/WAMCP_PORT/);
    expect(() => loadConfig({ WAMCP_READ_ONLY: 'maybe' })).toThrow(/WAMCP_READ_ONLY/);
  });

  it('treats empty variables as unset', () => {
    const config = loadConfig({ WAMCP_SEND_DIR: '', WAMCP_PORT: '  ', WAMCP_READ_ONLY: '' });
    expect(config.sendDir).toBeNull();
    expect(config.port).toBe(3939);
    expect(config.readOnly).toBe(false);
  });
});

describe('paths and directories', () => {
  it('derives the file locations from the data directory', () => {
    const config = loadConfig({}, { dataDir: tmp });
    expect(dbPath(config)).toBe(join(tmp, 'messages.db'));
    expect(authDir(config)).toBe(join(tmp, 'auth'));
    expect(lockPath(config)).toBe(join(tmp, 'wamcp.lock'));
    expect(ownerTokenPath(config)).toBe(join(tmp, 'owner-token'));
  });

  it('creates private directories', () => {
    const config = loadConfig({}, { dataDir: join(tmp, 'data') });
    ensureDirs(config);
    for (const dir of [config.dataDir, authDir(config), config.mediaDir]) {
      expect(statSync(dir).isDirectory()).toBe(true);
    }
    if (process.platform !== 'win32') expect(statSync(config.dataDir).mode & 0o077).toBe(0);
  });
});

describe('resolveOwnerToken', () => {
  it('prefers the environment token', () => {
    const config = loadConfig({}, { dataDir: tmp, ownerToken: 'from-env' });
    expect(resolveOwnerToken(config)).toBe('from-env');
    expect(existsSync(ownerTokenPath(config))).toBe(false);
  });

  it('generates a token once, stores it with mode 0600 and reads it back identically', () => {
    const config = loadConfig({}, { dataDir: join(tmp, 'fresh') });
    const first = resolveOwnerToken(config);
    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/);
    if (process.platform !== 'win32') expect(statSync(ownerTokenPath(config)).mode & 0o777).toBe(0o600);
    expect(resolveOwnerToken(config)).toBe(first);
    expect(readFileSync(ownerTokenPath(config), 'utf8').trim()).toBe(first);
  });

  it('tightens the mode of an existing token file', () => {
    const config = loadConfig({}, { dataDir: tmp });
    writeFileSync(ownerTokenPath(config), 'existing-token\n', { mode: 0o644 });
    expect(resolveOwnerToken(config)).toBe('existing-token');
    if (process.platform !== 'win32') expect(statSync(ownerTokenPath(config)).mode & 0o777).toBe(0o600);
  });
});

describe('acquireInstanceLock', () => {
  it('writes the pid and releases the file', () => {
    const config = loadConfig({}, { dataDir: tmp });
    const release = acquireInstanceLock(config);
    expect(readFileSync(lockPath(config), 'utf8').trim()).toBe(String(process.pid));
    release();
    expect(existsSync(lockPath(config))).toBe(false);
    release(); // second call is harmless
  });

  it('refuses when another live process holds the lock', () => {
    const config = loadConfig({}, { dataDir: tmp });
    writeFileSync(lockPath(config), `${process.ppid}\n`);
    expect(() => acquireInstanceLock(config)).toThrow(/Only one process can hold the WhatsApp session/);
    expect(() => acquireInstanceLock(config)).toThrow(new RegExp(`pid ${process.ppid}`));
    expect(readFileSync(lockPath(config), 'utf8').trim()).toBe(String(process.ppid));
  });

  it('reclaims a lock left by a dead process', () => {
    const config = loadConfig({}, { dataDir: tmp });
    const dead = spawnSync(process.execPath, ['-e', '']).pid;
    writeFileSync(lockPath(config), `${dead}\n`);
    const release = acquireInstanceLock(config);
    expect(readFileSync(lockPath(config), 'utf8').trim()).toBe(String(process.pid));
    release();
  });

  it('reclaims a lock with garbage content', () => {
    const config = loadConfig({}, { dataDir: tmp });
    writeFileSync(lockPath(config), 'not a pid');
    const release = acquireInstanceLock(config);
    expect(readFileSync(lockPath(config), 'utf8').trim()).toBe(String(process.pid));
    release();
  });

  it('does not delete a lock that another process has since taken', () => {
    const config = loadConfig({}, { dataDir: tmp });
    const release = acquireInstanceLock(config);
    writeFileSync(lockPath(config), `${process.ppid}\n`);
    release();
    expect(existsSync(lockPath(config))).toBe(true);
  });
});
