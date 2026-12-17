import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteStore } from '../src/db.js';
import { attachSync } from '../src/sync.js';
import type { IncomingMessage, MessageStore } from '../src/types.js';
import { DEMO_CHATS, DEMO_CONTACTS, DEMO_MESSAGES, FakeWhatsAppClient } from '../src/whatsapp/fake.js';

let client: FakeWhatsAppClient;
let store: SqliteStore;
const logs: string[] = [];

beforeEach(async () => {
  logs.length = 0;
  client = new FakeWhatsAppClient();
  await client.start();
  store = new SqliteStore(':memory:');
});

afterEach(() => {
  store.close();
});

describe('attachSync', () => {
  it('stores seeded chats, contacts and messages', () => {
    attachSync(client, store, (m) => logs.push(m));
    client.seedDemoData();
    expect(store.countMessages()).toBe(DEMO_MESSAGES.length);
    expect(store.listChats({ limit: 50 })).toHaveLength(DEMO_CHATS.length);
    expect(store.getContact(DEMO_CONTACTS[0]?.jid as string)?.name).toBe('Alice Moreau');
    expect(store.getChat('120363000000000001@g.us')?.name).toBe('Weekend Hike');
    expect(logs).toEqual([]);
  });

  it('keeps raw data for media only', () => {
    attachSync(client, store);
    client.seedDemoData();
    expect(store.getRaw('12025550101@s.whatsapp.net', 'D004')).toEqual({ fakeMedia: 'D004' });
    expect(store.getRaw('12025550101@s.whatsapp.net', 'D001')).toBeNull();
  });

  it('stores live messages and our own sends', async () => {
    attachSync(client, store);
    await client.sendText('12025550101@s.whatsapp.net', 'sent from sync test');
    const hits = store.searchMessages('sync test');
    expect(hits).toHaveLength(1);
    expect(hits[0]?.message.fromMe).toBe(true);
  });

  it('stops syncing after detach', () => {
    const detach = attachSync(client, store);
    detach();
    client.seedDemoData();
    expect(store.countMessages()).toBe(0);
  });

  it('survives a store that throws on one message', () => {
    const real = store;
    const flaky: MessageStore = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop === 'saveMessage') {
          return (message: IncomingMessage) => {
            if (message.id === 'D003') throw new Error('disk full');
            return target.saveMessage(message);
          };
        }
        const value = Reflect.get(target, prop, receiver) as unknown;
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
    attachSync(client, flaky, (m) => logs.push(m));
    client.seedDemoData();
    expect(real.countMessages()).toBe(DEMO_MESSAGES.length - 1);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('D003');
    expect(logs[0]).toContain('disk full');
  });

  it('falls back to one-by-one upserts when a chat batch fails', () => {
    const calls: number[] = [];
    const stub = {
      upsertChats(chats: { jid: string }[]) {
        calls.push(chats.length);
        if (chats.length > 1 || chats[0]?.jid === 'bad@s.whatsapp.net') throw new Error('boom');
      },
      upsertContacts() {},
      saveMessage: () => true,
    } as unknown as MessageStore;
    attachSync(client, stub, (m) => logs.push(m));
    client.seedDemoData();
    expect(calls[0]).toBe(DEMO_CHATS.length);
    expect(calls.slice(1)).toHaveLength(DEMO_CHATS.length);
    expect(logs.length).toBeGreaterThan(0);
  });
});
