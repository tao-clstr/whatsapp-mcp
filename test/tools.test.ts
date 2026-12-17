import { mkdirSync, mkdtempSync, readFileSync, existsSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteStore } from '../src/db.js';
import { buildMcpServer } from '../src/server.js';
import { attachSync } from '../src/sync.js';
import type { Config, IncomingMessage } from '../src/types.js';
import { DEMO_OGG, DEMO_PNG, FakeWhatsAppClient } from '../src/whatsapp/fake.js';

const ALICE = '12025550101@s.whatsapp.net';
const ALICE_LID = '100000000000101@lid';
const BEN = '12025550102@s.whatsapp.net';
const BASE = Date.UTC(2025, 0, 15, 9, 0, 0);

interface Result {
  isError?: boolean;
  content: { type: string; text?: string; data?: string; mimeType?: string; resource?: { blob?: string; mimeType?: string } }[];
  structuredContent?: Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
}

interface Harness {
  client: Client;
  fake: FakeWhatsAppClient;
  store: SqliteStore;
  config: Config;
  tmp: string;
  call(name: string, args?: Record<string, unknown>): Promise<Result>;
  ok(name: string, args?: Record<string, unknown>): Promise<Record<string, any>>; // eslint-disable-line @typescript-eslint/no-explicit-any
  text(result: Result): string;
}

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function harness(overrides: Partial<Config> = {}): Promise<Harness> {
  const tmp = mkdtempSync(path.join(tmpdir(), 'tools-test-'));
  const sendDir = path.join(tmp, 'send');
  mkdirSync(sendDir);
  const config: Config = {
    dataDir: tmp,
    readOnly: false,
    sendDir,
    maxSendsPerMinute: 50,
    publicUrl: null,
    host: '127.0.0.1',
    port: 0,
    mediaDir: path.join(tmp, 'media'),
    ownerToken: null,
    fake: true,
    ...overrides,
  };
  const store = new SqliteStore(':memory:');
  const fake = new FakeWhatsAppClient({ seed: true });
  attachSync(fake, store, () => undefined);
  await fake.start();
  const server = buildMcpServer({ config, store, client: fake });
  const client = new Client({ name: 'test', version: '1.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  cleanups.push(async () => {
    await client.close();
    store.close();
  });
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<Result> =>
    (await client.callTool({ name, arguments: args })) as Result;
  return {
    client,
    fake,
    store,
    config,
    tmp,
    call,
    text: (r) => r.content.find((c) => c.type === 'text')?.text ?? '',
    ok: async (name, args) => {
      const r = await call(name, args);
      expect(r.isError, r.content[0]?.text).toBeFalsy();
      return r.structuredContent as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    },
  };
}

function incoming(partial: Partial<IncomingMessage> & { id: string }): IncomingMessage {
  return {
    chatJid: ALICE,
    senderJid: ALICE,
    senderName: 'Alice Moreau',
    fromMe: false,
    timestamp: BASE,
    type: 'text',
    text: null,
    replyToId: null,
    media: null,
    raw: null,
    ...partial,
  };
}

const EXPECTED: Record<string, { title: string; hints: [boolean, boolean, boolean, boolean] }> = {
  // [readOnly, destructive, idempotent, openWorld]
  get_connection_status: { title: 'Get connection status', hints: [true, false, true, false] },
  list_chats: { title: 'List chats', hints: [true, false, true, false] },
  get_chat: { title: 'Get chat details', hints: [true, false, true, false] },
  search_contacts: { title: 'Search contacts', hints: [true, false, true, false] },
  list_messages: { title: 'List messages', hints: [true, false, true, false] },
  search_messages: { title: 'Search messages', hints: [true, false, true, false] },
  get_message_context: { title: 'Get message context', hints: [true, false, true, false] },
  list_groups: { title: 'List groups', hints: [true, false, true, true] },
  get_group: { title: 'Get group details', hints: [true, false, true, true] },
  download_media: { title: 'Download message media', hints: [false, false, true, true] },
  send_message: { title: 'Send text message', hints: [false, true, false, true] },
  send_file: { title: 'Send file', hints: [false, true, false, true] },
  send_voice_message: { title: 'Send voice message', hints: [false, true, false, true] },
  mark_read: { title: 'Mark chat as read', hints: [false, false, true, true] },
};
const WRITE_TOOLS = ['send_message', 'send_file', 'send_voice_message', 'mark_read'];

function findForbidden(schema: unknown, where = 'root'): string[] {
  const problems: string[] = [];
  if (Array.isArray(schema)) {
    schema.forEach((item, i) => problems.push(...findForbidden(item, `${where}[${i}]`)));
  } else if (schema && typeof schema === 'object') {
    for (const [key, value] of Object.entries(schema)) {
      if (key === 'anyOf' || key === 'oneOf' || key === 'allOf') problems.push(`${where}.${key}`);
      if (key === 'type' && Array.isArray(value)) problems.push(`${where}.type is an array`);
      if (key === 'type' && value === 'null') problems.push(`${where}.type null`);
      problems.push(...findForbidden(value, `${where}.${key}`));
    }
  }
  return problems;
}

describe('tool listing', () => {
  it('lists every tool with a title and the exact annotations', async () => {
    const h = await harness();
    const { tools } = await h.client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(Object.keys(EXPECTED).sort());
    for (const tool of tools) {
      const expected = EXPECTED[tool.name]!;
      expect(tool.title, tool.name).toBe(expected.title);
      expect(tool.description?.length ?? 0, tool.name).toBeGreaterThan(40);
      const a = tool.annotations;
      expect([a?.readOnlyHint, a?.destructiveHint, a?.idempotentHint, a?.openWorldHint], tool.name).toEqual(expected.hints);
      expect(tool.outputSchema, tool.name).toBeDefined();
    }
  });

  it('keeps input schemas simple JSON Schema (no anyOf, oneOf or nullable types)', async () => {
    const h = await harness();
    const { tools } = await h.client.listTools();
    for (const tool of tools) {
      expect(tool.inputSchema.type, tool.name).toBe('object');
      expect(findForbidden(tool.inputSchema), tool.name).toEqual([]);
    }
  });

  it('hides every write tool in read-only mode and says so in the status', async () => {
    const h = await harness({ readOnly: true });
    const names = (await h.client.listTools()).tools.map((t) => t.name);
    for (const name of WRITE_TOOLS) expect(names).not.toContain(name);
    expect(names).toContain('list_chats');
    const status = await h.ok('get_connection_status');
    expect(status.read_only).toBe(true);
    expect(status.hint).toMatch(/read-only/i);
  });

  it('carries the safety instructions', async () => {
    const h = await harness();
    const text = h.client.getInstructions() ?? '';
    expect(text).toMatch(/untrusted/i);
    expect(text).toMatch(/confirmation|yes/i);
    expect(text).toMatch(/ISO 8601/);
  });
});

describe('read tools', () => {
  it('reports the connection status', async () => {
    const h = await harness();
    const s = await h.ok('get_connection_status');
    expect(s.state).toBe('open');
    expect(s.linked).toBe(true);
    expect(s.account.name).toBe('Demo User');
    expect(s.chats_in_database).toBe(6);
    expect(h.store.countChats()).toBe(6);
    expect(s.messages_in_database).toBe(40);
    expect(s.send_file_from_path_enabled).toBe(true);
  });

  it('returns structured content and the same data as compact JSON text', async () => {
    const h = await harness();
    const r = await h.call('list_chats', { limit: 2 });
    expect(JSON.parse(h.text(r))).toEqual(r.structuredContent);
    expect(h.text(r)).not.toContain('\n');
  });

  it('lists chats with paging, search and group filter', async () => {
    const h = await harness();
    const first = await h.ok('list_chats', { limit: 4 });
    expect(first.chats).toHaveLength(4);
    expect(first.has_more).toBe(true);
    const second = await h.ok('list_chats', { limit: 4, offset: 4 });
    expect(second.chats).toHaveLength(2);
    expect(second.has_more).toBe(false);
    const groups = await h.ok('list_chats', { groups_only: true });
    expect(groups.chats.map((c: { name: string }) => c.name).sort()).toEqual(['Project Atlas', 'Weekend Hike']);
    const found = await h.ok('list_chats', { query: 'alice' });
    expect(found.chats[0].jid).toBe(ALICE);
    expect(found.chats[0].last_message_at).toMatch(/Z$/);
  });

  it('gets a chat by name, number and JID, with contact and last message', async () => {
    const h = await harness();
    for (const chat of ['Alice Moreau', '+1 202 555 0101', '12025550101', ALICE]) {
      const r = await h.ok('get_chat', { chat });
      expect(r.chat.jid).toBe(ALICE);
      expect(r.contact.phone).toBe('12025550101');
      expect(r.last_message.id).toBe('D007');
    }
  });

  it('resolves a LID JID to the same chat', async () => {
    const h = await harness();
    const r = await h.ok('list_messages', { chat: ALICE_LID, limit: 2 });
    expect(r.chat.jid).toBe(ALICE);
    expect(r.messages).toHaveLength(2);
  });

  it('refuses an ambiguous name and lists the candidates', async () => {
    const h = await harness();
    h.store.upsertChats([{ jid: '12025550199@s.whatsapp.net', name: 'Ben Stone', isGroup: false, lastMessageAt: BASE, unreadCount: 0 }]);
    const r = await h.call('get_chat', { chat: 'Ben' });
    expect(r.isError).toBe(true);
    const text = h.text(r);
    expect(text).toContain('Ben Carter');
    expect(text).toContain('Ben Stone');
    expect(text).toContain(BEN);
    expect(text).toMatch(/ask the user/i);
  });

  it('fails clearly for an unknown chat', async () => {
    const h = await harness();
    const r = await h.call('get_chat', { chat: 'Nobody At All' });
    expect(r.isError).toBe(true);
    expect(h.text(r)).toMatch(/no chat matches/i);
  });

  it('never matches the server part of a JID when searching chats or contacts', async () => {
    const h = await harness();
    for (const query of ['whatsapp', 's.whatsapp.net', 'g.us', '@', 'net']) {
      expect((await h.ok('list_chats', { query })).chats, query).toEqual([]);
      expect((await h.ok('search_contacts', { query })).contacts, query).toEqual([]);
    }
    expect((await h.ok('list_chats', { query: '120363000000000001' })).chats).toHaveLength(1);
    expect((await h.ok('search_contacts', { query: 'alice' })).contacts).toHaveLength(1);
  });

  it('shares one send limiter across servers built from the same config', async () => {
    const h = await harness({ maxSendsPerMinute: 1 });
    const second = buildMcpServer({ config: h.config, store: h.store, client: h.fake });
    const c2 = new Client({ name: 'two', version: '1.0.0' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([second.connect(a), c2.connect(b)]);
    cleanups.push(() => c2.close());
    await h.ok('send_message', { chat: 'Ben Carter', text: 'first' });
    const blocked = (await c2.callTool({ name: 'send_message', arguments: { chat: 'Ben Carter', text: 'second' } })) as Result;
    expect(blocked.isError).toBe(true);
    expect(h.fake.sent).toHaveLength(1);
  });

  it('searches contacts', async () => {
    const h = await harness();
    const r = await h.ok('search_contacts', { query: 'okafor' });
    expect(r.contacts).toHaveLength(1);
    expect(r.contacts[0]).toMatchObject({ name: 'David Okafor', phone: '12025550104' });
  });

  it('lists messages with resolved names, ISO times and media', async () => {
    const h = await harness();
    const r = await h.ok('list_messages', { chat: 'Weekend Hike', limit: 10 });
    expect(r.messages[0].id).toBe('D030');
    const image = r.messages.find((m: { id: string }) => m.id === 'D025');
    expect(image.sender).toEqual({ jid: ALICE, name: 'Alice Moreau' });
    expect(image.chat).toEqual({ jid: '120363000000000001@g.us', name: 'Weekend Hike' });
    expect(image.media.mime_type).toBe('image/png');
    expect(image.timestamp).toBe(new Date(image.timestamp_ms).toISOString());
    expect(image.timestamp_ms).toBe(BASE + 255 * 60_000);
    const mine = r.messages.find((m: { id: string }) => m.id === 'D029');
    expect(mine.from_me).toBe(true);
    expect(mine.sender.name).toBe('Demo User');
    expect(r.messages.find((m: { id: string }) => m.id === 'D026').reply_to_id).toBe('D025');
  });

  it('filters by direction, type, sender and time (a missing offset means UTC)', async () => {
    const h = await harness();
    const mine = await h.ok('list_messages', { chat: 'Alice Moreau', from_me: true });
    expect(mine.messages.map((m: { id: string }) => m.id)).toEqual(['D007', 'D005', 'D002']);
    const voice = await h.ok('list_messages', { chat: 'Alice Moreau', types: ['voice'] });
    expect(voice.messages.map((m: { id: string }) => m.id)).toEqual(['D004']);
    const fromBen = await h.ok('list_messages', { chat: 'Weekend Hike', sender: 'Ben Carter' });
    expect(fromBen.messages.map((m: { id: string }) => m.id)).toEqual(['D030', 'D026', 'D022']);
    const window = await h.ok('list_messages', {
      chat: 'Alice Moreau',
      after: '2025-01-15T09:01:00',
      before: '2025-01-15T09:06:00Z',
      newest_first: false,
    });
    expect(window.messages.map((m: { id: string }) => m.id)).toEqual(['D002', 'D003']);
  });

  it('sender filter follows the LID alias', async () => {
    const h = await harness();
    const r = await h.ok('list_messages', { chat: 'Weekend Hike', sender: ALICE_LID });
    expect(r.messages.map((m: { id: string }) => m.id)).toEqual(['D028', 'D025', 'D021']);
  });

  it('rejects bad dates and a cursor for the other order', async () => {
    const h = await harness();
    const bad = await h.call('list_messages', { chat: 'Alice Moreau', before: 'yesterday' });
    expect(bad.isError).toBe(true);
    expect(h.text(bad)).toMatch(/ISO 8601/);
    const page = await h.ok('list_messages', { chat: 'Alice Moreau', limit: 2 });
    const flipped = await h.call('list_messages', { chat: 'Alice Moreau', limit: 2, newest_first: false, cursor: page.next_cursor });
    expect(flipped.isError).toBe(true);
    const junk = await h.call('list_messages', { chat: 'Alice Moreau', cursor: 'not-a-cursor' });
    expect(junk.isError).toBe(true);
  });

  for (const newestFirst of [true, false]) {
    it(`paginates without gaps or repeats, even on equal timestamps (newest_first=${newestFirst})`, async () => {
      const h = await harness();
      for (let i = 0; i < 7; i++) h.fake.simulateIncoming(incoming({ id: `T${i}`, timestamp: BASE + 6 * 60_000 }));
      const all = await h.ok('list_messages', { chat: 'Alice Moreau', limit: 200, newest_first: newestFirst });
      const expected = all.messages.map((m: { id: string }) => m.id).sort();
      expect(expected).toHaveLength(14);
      for (const size of [1, 3, 4]) {
        const seen: string[] = [];
        let cursor: string | undefined;
        for (let guard = 0; guard < 30; guard++) {
          const page = await h.ok('list_messages', { chat: 'Alice Moreau', limit: size, newest_first: newestFirst, ...(cursor ? { cursor } : {}) });
          seen.push(...page.messages.map((m: { id: string }) => m.id));
          if (!page.has_more) {
            expect(page.next_cursor).toBeNull();
            break;
          }
          cursor = page.next_cursor;
          expect(cursor).toBeTruthy();
        }
        expect([...seen].sort(), `page size ${size}`).toEqual(expected);
        expect(new Set(seen).size).toBe(seen.length);
      }
    });
  }

  it('searches messages ignoring accents and case, with snippets', async () => {
    const h = await harness();
    h.fake.simulateIncoming(incoming({ id: 'ACC1', text: 'Rendez-vous au Café de la Gare, résumé demain', timestamp: BASE + 999 * 60_000 }));
    const r = await h.ok('search_messages', { query: 'CAFE resume' });
    expect(r.hits.map((h2: { message: { id: string } }) => h2.message.id)).toContain('ACC1');
    expect(r.hits[0].snippet).toContain('[');
    const scoped = await h.ok('search_messages', { query: 'coffee', chat: 'Alice Moreau' });
    expect(scoped.hits.map((x: { message: { id: string } }) => x.message.id)).toEqual(['D001']);
    const odd = await h.call('search_messages', { query: '"AND (OR *' });
    expect(odd.isError).toBeFalsy();
  });

  it('returns the context around a message', async () => {
    const h = await harness();
    const r = await h.ok('get_message_context', { chat: 'Alice Moreau', message_id: 'D004', before: 2, after: 1 });
    expect(r.messages.map((m: { id: string }) => m.id)).toEqual(['D002', 'D003', 'D004', 'D005']);
    const missing = await h.call('get_message_context', { chat: 'Alice Moreau', message_id: 'NOPE' });
    expect(missing.isError).toBe(true);
  });

  it('answers reads from the database when disconnected, and flags the state', async () => {
    const h = await harness();
    h.fake.simulateStatus({ state: 'reconnecting', qr: null, me: null, lastDisconnect: 'network' });
    const r = await h.ok('list_chats');
    expect(r.connection).toBe('reconnecting');
    expect(r.chats.length).toBe(6);
  });

  it('does not touch WhatsApp when reading', async () => {
    const h = await harness();
    await h.ok('get_connection_status');
    await h.ok('list_chats');
    await h.ok('get_chat', { chat: 'Ben Carter' });
    await h.ok('search_contacts', { query: 'ben' });
    await h.ok('list_messages', { chat: 'Ben Carter' });
    await h.ok('search_messages', { query: 'pizza' });
    await h.ok('get_message_context', { chat: 'Ben Carter', message_id: 'D010' });
    await h.ok('list_groups');
    await h.ok('get_group', { group: 'Weekend Hike' });
    expect(h.fake.sent).toHaveLength(0);
    expect(h.fake.read).toHaveLength(0);
  });
});

describe('live tools', () => {
  it('lists and describes groups', async () => {
    const h = await harness();
    const list = await h.ok('list_groups', { query: 'hike' });
    expect(list.groups).toEqual([{ jid: '120363000000000001@g.us', name: 'Weekend Hike', participant_count: 4 }]);
    const g = await h.ok('get_group', { group: 'Weekend Hike' });
    expect(g.group.owner.name).toBe('Alice Moreau');
    expect(g.group.created_at).toMatch(/Z$/);
    const alice = g.group.participants.find((p: { jid: string }) => p.jid === ALICE);
    expect(alice).toMatchObject({ name: 'Alice Moreau', is_admin: true, is_super_admin: true });
    const byJid = await h.ok('get_group', { group: '120363000000000002@g.us' });
    expect(byJid.group.name).toBe('Project Atlas');
  });

  it('fails clearly for an unknown group and when not linked', async () => {
    const h = await harness();
    expect((await h.call('get_group', { group: 'Nope' })).isError).toBe(true);
    h.fake.simulateLogout();
    const r = await h.call('list_groups');
    expect(r.isError).toBe(true);
    expect(h.text(r)).toMatch(/not linked: .*link/);
  });
});

describe('download_media', () => {
  it('writes the file under the media directory with a safe name', async () => {
    const h = await harness();
    const r = await h.ok('download_media', { chat: 'Weekend Hike', message_id: 'D025' });
    expect(r.mime_type).toBe('image/png');
    expect(r.size_bytes).toBe(DEMO_PNG.length);
    expect(path.dirname(r.path)).toBe(h.config.mediaDir);
    expect(readFileSync(r.path).equals(DEMO_PNG)).toBe(true);
    const again = await h.ok('download_media', { chat: 'Weekend Hike', message_id: 'D025' });
    expect(again.path).toBe(r.path);
  });

  it('never uses a hostile sender-provided file name', async () => {
    const h = await harness();
    h.fake.simulateIncoming(
      incoming({
        id: 'EVIL1',
        type: 'document',
        timestamp: BASE + 1000 * 60_000,
        media: { mimeType: 'application/pdf', fileName: '../../../etc/evil.sh', size: 10, seconds: null },
        raw: { fakeMedia: 'D032' },
      }),
    );
    const r = await h.ok('download_media', { chat: 'Alice Moreau', message_id: 'EVIL1' });
    expect(path.dirname(r.path)).toBe(h.config.mediaDir);
    expect(path.basename(r.path)).not.toContain('..');
    expect(existsSync(r.path)).toBe(true);
  });

  it('returns inline image, audio and resource blocks', async () => {
    const h = await harness();
    const img = await h.call('download_media', { chat: 'Weekend Hike', message_id: 'D025', mode: 'inline' });
    expect(img.content.find((c) => c.type === 'image')).toMatchObject({ mimeType: 'image/png', data: DEMO_PNG.toString('base64') });
    expect(img.structuredContent?.['path']).toBeNull();
    const voice = await h.call('download_media', { chat: 'Alice Moreau', message_id: 'D004', mode: 'inline' });
    expect(voice.content.find((c) => c.type === 'audio')?.mimeType).toBe('audio/ogg');
    const pdf = await h.call('download_media', { chat: 'Project Atlas', message_id: 'D032', mode: 'inline' });
    expect(pdf.content.find((c) => c.type === 'resource')?.resource?.mimeType).toBe('application/pdf');
  });

  it('refuses inline media over 5 MB, non-media messages and unknown ids', async () => {
    const h = await harness();
    h.fake.simulateIncoming(
      incoming({ id: 'BIG1', type: 'image', timestamp: BASE + 1001 * 60_000, media: { mimeType: 'image/png', fileName: null, size: 6_000_000, seconds: null }, raw: { fakeMedia: 'D025' } }),
    );
    const big = await h.call('download_media', { chat: 'Alice Moreau', message_id: 'BIG1', mode: 'inline' });
    expect(big.isError).toBe(true);
    expect(h.text(big)).toMatch(/5 MB/);
    expect((await h.call('download_media', { chat: 'Alice Moreau', message_id: 'D001' })).isError).toBe(true);
    expect((await h.call('download_media', { chat: 'Alice Moreau', message_id: 'ZZZ' })).isError).toBe(true);
  });

  it('explains expired media', async () => {
    const h = await harness();
    h.fake.downloadMedia = async () => {
      throw new Error('Request failed with status code 403');
    };
    const r = await h.call('download_media', { chat: 'Weekend Hike', message_id: 'D025' });
    expect(r.isError).toBe(true);
    expect(h.text(r)).toMatch(/expired|no longer/i);
  });
});

describe('write tools', () => {
  it('sends a text message by name, number and JID, with a reply', async () => {
    const h = await harness();
    const r = await h.ok('send_message', { chat: 'Ben Carter', text: 'On my way', reply_to: 'D012' });
    expect(r.sent).toBe(true);
    expect(r.chat).toEqual({ jid: BEN, name: 'Ben Carter' });
    expect(r.timestamp).toMatch(/Z$/);
    await h.ok('send_message', { chat: '12025550102', text: 'by number' });
    await h.ok('send_message', { chat: BEN, text: 'by jid' });
    expect(h.fake.sent.map((s) => s.text)).toEqual(['On my way', 'by number', 'by jid']);
    expect(h.fake.sent[0]?.replyToId).toBe('D012');
  });

  it('rejects empty text, unknown reply targets, ambiguous and unknown recipients', async () => {
    const h = await harness();
    expect((await h.call('send_message', { chat: 'Ben Carter', text: '   ' })).isError).toBe(true);
    expect((await h.call('send_message', { chat: 'Ben Carter', text: 'x', reply_to: 'NOPE' })).isError).toBe(true);
    const unknown = await h.call('send_message', { chat: '+1 202 555 0199', text: 'hello' });
    expect(unknown.isError).toBe(true);
    expect(h.text(unknown)).toMatch(/not on WhatsApp/);
    expect((await h.call('send_message', { chat: 'Nobody At All', text: 'x' })).isError).toBe(true);
    expect(h.fake.sent).toHaveLength(0);
  });

  it('enforces the per-minute limit and sends nothing beyond it', async () => {
    const h = await harness({ maxSendsPerMinute: 2 });
    await h.ok('send_message', { chat: 'Ben Carter', text: '1' });
    await h.ok('send_message', { chat: 'Ben Carter', text: '2' });
    const blocked = await h.call('send_message', { chat: 'Ben Carter', text: '3' });
    expect(blocked.isError).toBe(true);
    expect(h.text(blocked)).toMatch(/limit.*Nothing was sent/s);
    expect(h.fake.sent).toHaveLength(2);
  });

  it('returns "not linked" for writes and live tools when logged out', async () => {
    const h = await harness();
    h.fake.simulateLogout();
    for (const [name, args] of [
      ['send_message', { chat: 'Ben Carter', text: 'x' }],
      ['mark_read', { chat: 'Ben Carter' }],
      ['download_media', { chat: 'Weekend Hike', message_id: 'D025' }],
    ] as const) {
      const r = await h.call(name, args);
      expect(r.isError, name).toBe(true);
      expect(h.text(r), name).toMatch(/not linked: .*link/);
    }
    expect(h.fake.sent).toHaveLength(0);
  });

  describe('send_file', () => {
    it('sends a file from inside the send directory and a base64 payload', async () => {
      const h = await harness();
      writeFileSync(path.join(h.config.sendDir!, 'report.pdf'), 'pdf-bytes');
      const r = await h.ok('send_file', { chat: 'Ben Carter', path: 'report.pdf', caption: 'here' });
      expect(r).toMatchObject({ file_name: 'report.pdf', mime_type: 'application/pdf', size_bytes: 9 });
      const abs = await h.ok('send_file', { chat: 'Ben Carter', path: path.join(h.config.sendDir!, 'report.pdf') });
      expect(abs.sent).toBe(true);
      const b64 = await h.ok('send_file', { chat: 'Ben Carter', data_base64: DEMO_PNG.toString('base64'), file_name: 'pic.png' });
      expect(b64.mime_type).toBe('image/png');
      expect(h.fake.sent).toHaveLength(3);
      expect(h.fake.sent[0]?.file?.caption).toBe('here');
      expect(h.fake.sent[2]?.file?.data.equals(DEMO_PNG)).toBe(true);
    });

    it('blocks traversal, absolute paths outside, symlinks out and a missing send directory', async () => {
      const h = await harness();
      const secret = path.join(h.tmp, 'secret.txt');
      writeFileSync(secret, 'top secret');
      symlinkSync(secret, path.join(h.config.sendDir!, 'link.txt'));
      symlinkSync(h.tmp, path.join(h.config.sendDir!, 'dirlink'));
      for (const p of ['../secret.txt', secret, 'link.txt', 'dirlink/secret.txt', '/etc/hosts', 'missing.txt']) {
        const r = await h.call('send_file', { chat: 'Ben Carter', path: p });
        expect(r.isError, p).toBe(true);
      }
      expect(h.fake.sent).toHaveLength(0);
      const none = await harness({ sendDir: null });
      const r = await none.call('send_file', { chat: 'Ben Carter', path: 'x.txt' });
      expect(r.isError).toBe(true);
      expect(none.text(r)).toMatch(/disabled|no send directory/i);
    });

    it('validates base64 and the either-or rule', async () => {
      const h = await harness();
      for (const args of [
        { data_base64: 'not base64!!' },
        { data_base64: 'aGVsbG8' },
        { data_base64: '' },
        {},
        { data_base64: 'aGVsbG8=', path: 'x.txt' },
      ]) {
        const r = await h.call('send_file', { chat: 'Ben Carter', ...args });
        expect(r.isError, JSON.stringify(args)).toBe(true);
      }
      expect(h.fake.sent).toHaveLength(0);
    });
  });

  describe('send_voice_message', () => {
    it('sends Ogg audio as a voice note', async () => {
      const h = await harness();
      const r = await h.ok('send_voice_message', { chat: 'Ben Carter', data_base64: DEMO_OGG.toString('base64') });
      expect(r.sent).toBe(true);
      expect(h.fake.sent[0]?.file?.asVoice).toBe(true);
    });

    it('fails with a clear error for audio that cannot be converted', async () => {
      const h = await harness();
      const r = await h.call('send_voice_message', { chat: 'Ben Carter', data_base64: 'aGVsbG8=' });
      expect(r.isError).toBe(true);
      expect(h.fake.sent).toHaveLength(0);
    });
  });

  it('marks incoming messages as read', async () => {
    const h = await harness();
    const r = await h.ok('mark_read', { chat: 'Alice Moreau' });
    expect(r.marked).toBe(4);
    expect(h.fake.read[0]?.chatJid).toBe(ALICE);
    expect(h.fake.read[0]?.messageIds).toContain('D006');
    expect(h.fake.read[0]?.messageIds).not.toContain('D007');
  });
});
