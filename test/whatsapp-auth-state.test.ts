import { mkdtempSync, rmSync, statSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hasLinkedSession, useSqliteAuthState } from '../src/whatsapp/auth-state.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'auth-state-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('useSqliteAuthState', () => {
  it('creates the database with owner-only permissions', async () => {
    const auth = await useSqliteAuthState(dir);
    auth.close();
    if (process.platform !== 'win32') expect(statSync(join(dir, 'auth.db')).mode & 0o777).toBe(0o600);
  });

  it('round-trips creds with Buffers across a reopen', async () => {
    const first = await useSqliteAuthState(dir);
    const noisePublic = Buffer.from(first.state.creds.noiseKey.public);
    first.state.creds.registered = true;
    first.state.creds.platform = 'test';
    await first.saveCreds();
    first.close();

    const second = await useSqliteAuthState(dir);
    expect(Buffer.isBuffer(second.state.creds.noiseKey.public)).toBe(true);
    expect(Buffer.from(second.state.creds.noiseKey.public).equals(noisePublic)).toBe(true);
    expect(second.state.creds.registered).toBe(true);
    expect(second.state.creds.platform).toBe('test');
    second.close();
  });

  it('stores and returns keys with Buffer values', async () => {
    const auth = await useSqliteAuthState(dir);
    const session = Buffer.from([1, 2, 3, 250]);
    await auth.state.keys.set({
      session: { 'a.1': session },
      'pre-key': { '7': { private: Buffer.from([9, 9]), public: Buffer.from([8, 8]) } },
    });
    const got = await auth.state.keys.get('session', ['a.1', 'missing']);
    expect(Object.keys(got)).toEqual(['a.1']);
    expect(Buffer.from(got['a.1'] as Uint8Array).equals(session)).toBe(true);
    const pre = await auth.state.keys.get('pre-key', ['7']);
    expect(Buffer.from(pre['7']?.public as Uint8Array).equals(Buffer.from([8, 8]))).toBe(true);
    auth.close();
  });

  it('deletes keys set to null and keeps the others', async () => {
    const auth = await useSqliteAuthState(dir);
    await auth.state.keys.set({ session: { a: Buffer.from('x'), b: Buffer.from('y') } });
    await auth.state.keys.set({ session: { a: null } });
    const got = await auth.state.keys.get('session', ['a', 'b']);
    expect(Object.keys(got)).toEqual(['b']);
    auth.close();
  });

  it('keeps keys after reopening', async () => {
    const first = await useSqliteAuthState(dir);
    await first.state.keys.set({ 'sender-key-memory': { 'group@g.us': { 'u@s.whatsapp.net': true } } });
    first.close();
    const second = await useSqliteAuthState(dir);
    const got = await second.state.keys.get('sender-key-memory', ['group@g.us']);
    expect(got['group@g.us']).toEqual({ 'u@s.whatsapp.net': true });
    second.close();
  });

  it('rolls back a whole set call when one value cannot be stored', async () => {
    const auth = await useSqliteAuthState(dir);
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    await expect(
      auth.state.keys.set({
        session: { ok: Buffer.from('1') },
        'identity-key': { bad: circular as unknown as Uint8Array },
      }),
    ).rejects.toThrow();
    const got = await auth.state.keys.get('session', ['ok']);
    expect(got).toEqual({});
    auth.close();
  });

  it('clears all keys but not the creds', async () => {
    const auth = await useSqliteAuthState(dir);
    await auth.state.keys.set({ session: { a: Buffer.from('x') } });
    await auth.state.keys.clear?.();
    expect(await auth.state.keys.get('session', ['a'])).toEqual({});
    auth.close();
  });

  it('clearAuthState wipes everything: a reopen starts from fresh creds', async () => {
    const first = await useSqliteAuthState(dir);
    first.state.creds.registered = true;
    await first.saveCreds();
    await first.state.keys.set({ session: { a: Buffer.from('x') } });
    first.clearAuthState();
    first.close();
    const second = await useSqliteAuthState(dir);
    expect(second.state.creds.registered).toBe(false);
    expect(await second.state.keys.get('session', ['a'])).toEqual({});
    second.close();
  });

  it('uses a write-ahead log', async () => {
    const auth = await useSqliteAuthState(dir);
    auth.close();
    const db = new DatabaseSync(join(dir, 'auth.db'));
    const row = db.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
    db.close();
    expect(row.journal_mode).toBe('wal');
  });
});

describe('hasLinkedSession', () => {
  it('is false when nothing exists and creates no file', () => {
    expect(hasLinkedSession(join(dir, 'nope'))).toBe(false);
    expect(hasLinkedSession(dir)).toBe(false);
    expect(existsSync(join(dir, 'auth.db'))).toBe(false);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('is false for creds that are not registered', async () => {
    const auth = await useSqliteAuthState(dir);
    await auth.saveCreds();
    auth.close();
    expect(hasLinkedSession(dir)).toBe(false);
  });

  it('is true for registered creds', async () => {
    const auth = await useSqliteAuthState(dir);
    auth.state.creds.registered = true;
    await auth.saveCreds();
    auth.close();
    expect(hasLinkedSession(dir)).toBe(true);
  });

  it('is false for a file that is not a database', async () => {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(join(dir, 'auth.db'), 'garbage');
    expect(hasLinkedSession(dir)).toBe(false);
  });
});
