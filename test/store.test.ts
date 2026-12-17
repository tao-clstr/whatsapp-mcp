import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteStore } from '../src/db.js';
import type { IncomingMessage, StoredContact } from '../src/types.js';

const ME = '15550000000@s.whatsapp.net';
const ALICE = '15551110000@s.whatsapp.net';
const ALICE_LID = '99887766@lid';
const GROUP = '120363000000000001@g.us';

let counter = 0;

function msg(overrides: Partial<IncomingMessage> = {}): IncomingMessage {
  counter += 1;
  return {
    id: `M${counter}`,
    chatJid: ALICE,
    senderJid: ALICE,
    senderName: null,
    fromMe: false,
    timestamp: 1_700_000_000_000 + counter * 1000,
    type: 'text',
    text: `message number ${counter}`,
    replyToId: null,
    media: null,
    raw: null,
    ...overrides,
  };
}

function contact(overrides: Partial<StoredContact> = {}): StoredContact {
  return { jid: ALICE, name: null, pushName: null, phone: null, altJid: null, ...overrides };
}

describe('SqliteStore', () => {
  let store: SqliteStore;

  beforeEach(() => {
    counter = 0;
    store = new SqliteStore(':memory:');
  });
  afterEach(() => store.close());

  it('inserts a message and reads it back, creating the chat', () => {
    expect(store.saveMessage(msg({ id: 'A1', text: 'hello there', timestamp: 1000 }))).toBe(true);
    expect(store.getMessage(ALICE, 'A1')).toEqual({
      id: 'A1',
      chatJid: ALICE,
      senderJid: ALICE,
      senderName: null,
      fromMe: false,
      timestamp: 1000,
      type: 'text',
      text: 'hello there',
      replyToId: null,
      media: null,
    });
    expect(store.getChat(ALICE)).toEqual({
      jid: ALICE,
      name: null,
      isGroup: false,
      lastMessageAt: 1000,
      unreadCount: null,
    });
    expect(store.countMessages()).toBe(1);
  });

  it('marks group chats and takes the chat name from a known contact', () => {
    store.upsertContacts([contact({ name: 'Alice Martin' })]);
    store.saveMessage(msg({ chatJid: ALICE }));
    store.saveMessage(msg({ chatJid: GROUP }));
    expect(store.getChat(ALICE)?.name).toBe('Alice Martin');
    expect(store.getChat(GROUP)?.isGroup).toBe(true);
    expect(store.listChats({ groupsOnly: true }).map((c) => c.jid)).toEqual([GROUP]);
  });

  it('is idempotent: only the first save is new, edits update the text and the index', () => {
    const first = msg({ id: 'E1', text: 'original wording' });
    expect(store.saveMessage(first)).toBe(true);
    expect(store.saveMessage(first)).toBe(false);
    expect(store.countMessages()).toBe(1);
    expect(store.saveMessage({ ...first, text: 'edited wording' })).toBe(false);
    expect(store.getMessage(ALICE, 'E1')?.text).toBe('edited wording');
    expect(store.searchMessages('original')).toHaveLength(0);
    expect(store.searchMessages('edited')).toHaveLength(1);
  });

  it('keeps the same id in two different chats apart', () => {
    expect(store.saveMessage(msg({ id: 'SAME', chatJid: ALICE }))).toBe(true);
    expect(store.saveMessage(msg({ id: 'SAME', chatJid: GROUP }))).toBe(true);
    expect(store.countMessages()).toBe(2);
  });

  it('paginates 500 messages in both directions with no gap and no duplicate', () => {
    const all: IncomingMessage[] = [];
    for (let i = 0; i < 500; i++) all.push(msg({ timestamp: 2_000_000 + i * 10 }));
    for (const m of all) store.saveMessage(m);
    const expected = all.map((m) => m.id);

    const backwards: string[] = [];
    let before: number | undefined;
    for (;;) {
      const page = store.listMessages({ chatJid: ALICE, before, limit: 37 });
      if (page.length === 0) break;
      backwards.push(...page.map((m) => m.id));
      before = page[page.length - 1]?.timestamp;
    }
    expect(backwards).toEqual([...expected].reverse());

    const forwards: string[] = [];
    let after: number | undefined;
    for (;;) {
      const page = store.listMessages({ chatJid: ALICE, after, limit: 41, newestFirst: false });
      if (page.length === 0) break;
      forwards.push(...page.map((m) => m.id));
      after = page[page.length - 1]?.timestamp;
    }
    expect(forwards).toEqual(expected);
    expect(new Set(forwards).size).toBe(500);
  });

  it('filters by sender, direction and type', () => {
    store.saveMessage(msg({ fromMe: true, senderJid: ME, type: 'text' }));
    store.saveMessage(msg({ type: 'image', media: { mimeType: 'image/jpeg', fileName: null, size: 10, seconds: null } }));
    store.saveMessage(msg({ senderJid: GROUP, chatJid: GROUP }));
    expect(store.listMessages({ fromMe: true })).toHaveLength(1);
    expect(store.listMessages({ types: ['image'] })).toHaveLength(1);
    expect(store.listMessages({ types: ['image'] })[0]?.media?.mimeType).toBe('image/jpeg');
    expect(store.listMessages({ senderJid: GROUP })).toHaveLength(1);
    expect(store.listMessages({ chatJid: ALICE })).toHaveLength(2);
  });

  it('resolves the sender name from contacts at read time when it was not stored', () => {
    store.saveMessage(msg({ id: 'S1', senderName: null }));
    expect(store.getMessage(ALICE, 'S1')?.senderName).toBeNull();
    store.upsertContacts([contact({ pushName: 'Ali' })]);
    expect(store.getMessage(ALICE, 'S1')?.senderName).toBe('Ali');
    store.upsertContacts([contact({ name: 'Alice Martin' })]);
    expect(store.listMessages({ chatJid: ALICE })[0]?.senderName).toBe('Alice Martin');
    store.saveMessage(msg({ id: 'S2', senderName: 'Stored name' }));
    expect(store.getMessage(ALICE, 'S2')?.senderName).toBe('Stored name');
  });

  it('finds text with and without accents', () => {
    store.saveMessage(msg({ id: 'F1', text: 'On va au café demain' }));
    store.saveMessage(msg({ id: 'F2', text: 'Un cafe serré' }));
    store.saveMessage(msg({ id: 'F3', text: 'rien à voir' }));
    expect(store.searchMessages('cafe').map((h) => h.message.id).sort()).toEqual(['F1', 'F2']);
    expect(store.searchMessages('café').map((h) => h.message.id).sort()).toEqual(['F1', 'F2']);
    expect(store.searchMessages('CAFÉ')).toHaveLength(2);
  });

  it('returns snippets with [ ] around the match and the chat name', () => {
    store.upsertChats([{ jid: ALICE, name: 'Alice', isGroup: false, lastMessageAt: null, unreadCount: null }]);
    store.saveMessage(msg({ text: 'the invoice is attached to this thread' }));
    const hits = store.searchMessages('invoice');
    expect(hits).toHaveLength(1);
    expect(hits[0]?.snippet).toContain('[invoice]');
    expect(hits[0]?.chatName).toBe('Alice');
    expect(store.searchMessages('invoice', { chatJid: GROUP })).toHaveLength(0);
  });

  it('never throws on dangerous search input', () => {
    store.saveMessage(msg({ text: 'we NEAR the end (really) of the "line" with 5* stars' }));
    const inputs = [
      '"',
      '""',
      '*',
      'NEAR',
      'NEAR(a b)',
      '(',
      ')',
      'a AND',
      'OR',
      'NOT x',
      'text:foo',
      '"unclosed',
      "it's",
      'c++',
      '^start',
      '-minus',
      '',
      '   ',
      '\\',
      '%_',
    ];
    for (const input of inputs) {
      expect(() => store.searchMessages(input), input).not.toThrow();
    }
    expect(store.searchMessages('NEAR')).toHaveLength(1);
    expect(store.searchMessages('"line"')).toHaveLength(1);
    expect(store.searchMessages('(really)')).toHaveLength(1);
    expect(store.searchMessages('5*')).toHaveLength(1);
    expect(store.searchMessages('')).toEqual([]);
  });

  it('keeps the index consistent when text goes from null to a value', () => {
    const first = msg({ id: 'N1', text: null, type: 'image' });
    store.saveMessage(first);
    expect(store.searchMessages('caption')).toHaveLength(0);
    store.saveMessage({ ...first, text: 'a caption appears' });
    expect(store.searchMessages('caption')).toHaveLength(1);
  });

  it('returns the context of a message in chronological order', () => {
    for (let i = 1; i <= 10; i++) store.saveMessage(msg({ id: `C${i}`, timestamp: i * 1000 }));
    store.saveMessage(msg({ id: 'OTHER', chatJid: GROUP, timestamp: 5500 }));
    expect(store.getMessageContext(ALICE, 'C5', 2, 3).map((m) => m.id)).toEqual(['C3', 'C4', 'C5', 'C6', 'C7', 'C8']);
    expect(store.getMessageContext(ALICE, 'C1', 2, 1).map((m) => m.id)).toEqual(['C1', 'C2']);
    expect(store.getMessageContext(ALICE, 'C10', 1, 5).map((m) => m.id)).toEqual(['C9', 'C10']);
    expect(store.getMessageContext(ALICE, 'missing', 2, 2)).toEqual([]);
  });

  it('breaks timestamp ties by id inside the context', () => {
    for (const id of ['T1', 'T2', 'T3']) store.saveMessage(msg({ id, timestamp: 777 }));
    expect(store.getMessageContext(ALICE, 'T2', 5, 5).map((m) => m.id)).toEqual(['T1', 'T2', 'T3']);
    expect(store.listMessages({ chatJid: ALICE, newestFirst: false }).map((m) => m.id)).toEqual(['T1', 'T2', 'T3']);
  });

  it('resolves LID and phone aliases for a direct chat', () => {
    store.upsertContacts([contact({ jid: ALICE, name: 'Alice', phone: '15551110000', altJid: ALICE_LID })]);
    store.saveMessage(msg({ chatJid: ALICE_LID, senderJid: ALICE_LID }));
    store.saveMessage(msg({ chatJid: GROUP }));

    expect(store.findDirectChat(ALICE)?.jid).toBe(ALICE_LID);
    expect(store.findDirectChat('+1 (555) 111-0000')?.jid).toBe(ALICE_LID);
    expect(store.findDirectChat(ALICE_LID)?.jid).toBe(ALICE_LID);
    expect(store.findDirectChat('15559999999')).toBeNull();
    expect(store.findDirectChat('abc')).toBeNull();
    expect(store.findDirectChat(GROUP)).toBeNull();
  });

  it('prefers the chat that exactly matches when both aliases have one', () => {
    store.upsertContacts([contact({ jid: ALICE, phone: '15551110000', altJid: ALICE_LID })]);
    store.saveMessage(msg({ chatJid: ALICE_LID, timestamp: 9000 }));
    store.saveMessage(msg({ chatJid: ALICE, timestamp: 1000 }));
    expect(store.findDirectChat(ALICE)?.jid).toBe(ALICE);
    expect(store.findDirectChat(ALICE_LID)?.jid).toBe(ALICE_LID);
  });

  it('searches contacts by name, push name, digits and jid, ignoring accents', () => {
    store.upsertContacts([
      contact({ jid: ALICE, name: 'Élodie Durand', phone: '+33 6 12 34 56 78' }),
      contact({ jid: '15552220000@s.whatsapp.net', pushName: 'Bobby', phone: '15552220000' }),
    ]);
    expect(store.searchContacts('elodie').map((c) => c.jid)).toEqual([ALICE]);
    expect(store.searchContacts('bobb')).toHaveLength(1);
    expect(store.searchContacts('612345')).toHaveLength(1);
    expect(store.searchContacts('+33 6 12')).toHaveLength(1);
    expect(store.searchContacts('15552220000@s')).toHaveLength(1);
    expect(store.searchContacts('%')).toHaveLength(0);
    expect(store.searchContacts('')).toEqual([]);
    expect(store.getContact(ALICE)?.phone).toBe('33612345678');
    expect(store.getContact('nobody')).toBeNull();
  });

  it('merges contact updates without erasing known fields', () => {
    store.upsertContacts([contact({ name: 'Alice', phone: '15551110000' })]);
    store.upsertContacts([contact({ pushName: 'Ali', altJid: ALICE_LID })]);
    expect(store.getContact(ALICE)).toEqual({
      jid: ALICE,
      name: 'Alice',
      pushName: 'Ali',
      phone: '15551110000',
      altJid: ALICE_LID,
    });
  });

  it('searches chats by name or JID and sorts by recent activity', () => {
    store.upsertChats([
      { jid: ALICE, name: 'Alice Martin', isGroup: false, lastMessageAt: null, unreadCount: 2 },
      { jid: GROUP, name: 'Family', isGroup: true, lastMessageAt: null, unreadCount: null },
    ]);
    store.saveMessage(msg({ chatJid: ALICE, timestamp: 100 }));
    store.saveMessage(msg({ chatJid: GROUP, timestamp: 200 }));
    expect(store.listChats().map((c) => c.jid)).toEqual([GROUP, ALICE]);
    expect(store.listChats({ query: 'martin' }).map((c) => c.jid)).toEqual([ALICE]);
    expect(store.listChats({ query: '1203630' }).map((c) => c.jid)).toEqual([GROUP]);
    expect(store.listChats({ query: 'FAMILY' })).toHaveLength(1);
    expect(store.listChats({ limit: 1, offset: 1 }).map((c) => c.jid)).toEqual([ALICE]);
    expect(store.getChat(ALICE)?.unreadCount).toBe(2);
  });

  it('finds a chat by a contact name when the chat itself has none', () => {
    store.saveMessage(msg({ chatJid: ALICE }));
    store.upsertContacts([contact({ name: 'Zoe Laurent' })]);
    expect(store.listChats({ query: 'zoe' }).map((c) => c.jid)).toEqual([ALICE]);
    expect(store.getChat(ALICE)?.name).toBe('Zoe Laurent');
  });

  it('updates last_message_at on new messages and never moves it backwards', () => {
    store.saveMessage(msg({ timestamp: 5000 }));
    expect(store.getChat(ALICE)?.lastMessageAt).toBe(5000);
    store.saveMessage(msg({ timestamp: 9000 }));
    expect(store.getChat(ALICE)?.lastMessageAt).toBe(9000);
    store.saveMessage(msg({ timestamp: 1000 }));
    expect(store.getChat(ALICE)?.lastMessageAt).toBe(9000);
    store.upsertChats([{ jid: ALICE, name: 'Alice', isGroup: false, lastMessageAt: 3000, unreadCount: null }]);
    expect(store.getChat(ALICE)?.lastMessageAt).toBe(9000);
    expect(store.getChat(ALICE)?.name).toBe('Alice');
  });

  it('keeps raw for media only and restores Buffers', () => {
    const key = Buffer.from([1, 2, 3, 250, 251, 252]);
    const rawMedia = { url: 'https://example.invalid/x', mediaKey: key, nested: { list: [Buffer.from('hi')] } };
    store.saveMessage(
      msg({
        id: 'IMG',
        type: 'image',
        media: { mimeType: 'image/png', fileName: null, size: 3, seconds: null },
        raw: rawMedia,
      }),
    );
    store.saveMessage(msg({ id: 'TXT', raw: { shouldNotBeKept: true } }));
    store.saveMessage(msg({ id: 'VOICE', type: 'voice', raw: { k: new Uint8Array([9, 8, 7]) } }));

    const raw = store.getRaw(ALICE, 'IMG') as typeof rawMedia;
    expect(Buffer.isBuffer(raw.mediaKey)).toBe(true);
    expect(raw.mediaKey.equals(key)).toBe(true);
    expect(raw.url).toBe('https://example.invalid/x');
    expect(raw.nested.list[0]?.toString()).toBe('hi');
    expect(store.getRaw(ALICE, 'TXT')).toBeNull();
    expect((store.getRaw(ALICE, 'VOICE') as { k: Buffer }).k.equals(Buffer.from([9, 8, 7]))).toBe(true);
    expect(store.getRaw(ALICE, 'missing')).toBeNull();
  });

  it('keeps a stored raw when a later save has none', () => {
    const base = msg({ id: 'K1', type: 'image', media: { mimeType: 'image/png', fileName: null, size: 1, seconds: null } });
    store.saveMessage({ ...base, raw: { a: 1 } });
    store.saveMessage({ ...base, raw: null });
    expect(store.getRaw(ALICE, 'K1')).toEqual({ a: 1 });
  });
});

describe('SqliteStore performance (50 000 messages)', () => {
  it('lists, searches and lists chats under 50 ms each', () => {
    counter = 0;
    const store = new SqliteStore(':memory:');
    const chats = 300;
    const total = 50_000;
    const words = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india', 'juliet'];
    const t0 = performance.now();
    for (let i = 0; i < total; i++) {
      store.saveMessage(
        msg({
          id: `P${i}`,
          chatJid: `1555${String(i % chats).padStart(7, '0')}@s.whatsapp.net`,
          timestamp: 1_600_000_000_000 + i * 1000,
          text: `${words[i % 10]} ${words[(i * 7) % 10]} filler text number ${i}${i === 31_337 ? ' zebracrossing' : ''}`,
        }),
      );
    }
    const insertMs = performance.now() - t0;

    const time = <T>(label: string, fn: () => T): { value: T; ms: number } => {
      fn(); // warm the statement cache
      const start = performance.now();
      const value = fn();
      const ms = performance.now() - start;
      console.log(`${label}: ${ms.toFixed(2)} ms`);
      return { value, ms };
    };

    console.log(`insert ${total} messages: ${insertMs.toFixed(0)} ms`);
    const list = time('listMessages (one chat, page of 50)', () =>
      store.listMessages({ chatJid: '1555' + '0000007@s.whatsapp.net', limit: 50 }),
    );
    const listAll = time('listMessages (all chats, page of 50, before cursor)', () =>
      store.listMessages({ before: 1_600_000_000_000 + 40_000 * 1000, limit: 50 }),
    );
    const search = time('searchMessages (rare term)', () => store.searchMessages('zebracrossing'));
    const searchCommon = time('searchMessages (common term, limit 20)', () => store.searchMessages('filler', { limit: 20 }));
    const listChats = time('listChats (first page)', () => store.listChats({ limit: 50 }));

    expect(list.value).toHaveLength(50);
    expect(listAll.value).toHaveLength(50);
    expect(search.value).toHaveLength(1);
    expect(searchCommon.value).toHaveLength(20);
    expect(listChats.value).toHaveLength(50);
    for (const result of [list, listAll, search, searchCommon, listChats]) expect(result.ms).toBeLessThan(50);
    store.close();
  });
});
