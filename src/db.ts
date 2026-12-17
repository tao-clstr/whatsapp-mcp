import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';
import type {
  IncomingMessage,
  MediaInfo,
  MessageQuery,
  MessageStore,
  MessageType,
  SearchHit,
  StoredChat,
  StoredContact,
  StoredMessage,
} from './types.js';

/**
 * Local persistence on the built-in `node:sqlite` module.
 *
 * Design notes
 * - One connection for the whole process, every statement prepared once.
 * - Timestamps are INTEGER milliseconds. Paginated lists use the composite
 *   indexes (chat_jid, timestamp, id) and (timestamp, id): no table scan.
 * - `chats.last_message_at` is denormalised and maintained by `saveMessage`,
 *   so `listChats` is a single indexed read with no per-chat query.
 * - Full-text search is an external-content FTS5 table kept in sync by triggers.
 * - The schema is versioned with PRAGMA user_version; add a migration to the
 *   end of MIGRATIONS, never edit an existing one.
 */

const MIGRATIONS: string[] = [
  `
  CREATE TABLE chats (
    jid TEXT PRIMARY KEY,
    name TEXT,
    is_group INTEGER NOT NULL DEFAULT 0,
    last_message_at INTEGER,
    unread_count INTEGER,
    search TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX chats_last_message_at ON chats(last_message_at DESC, jid);

  CREATE TABLE contacts (
    jid TEXT PRIMARY KEY,
    name TEXT,
    push_name TEXT,
    phone TEXT,
    alt_jid TEXT,
    search TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX contacts_alt_jid ON contacts(alt_jid);
  CREATE INDEX contacts_phone ON contacts(phone);

  CREATE TABLE messages (
    seq INTEGER PRIMARY KEY,
    chat_jid TEXT NOT NULL REFERENCES chats(jid) ON DELETE CASCADE,
    id TEXT NOT NULL,
    sender_jid TEXT,
    sender_name TEXT,
    from_me INTEGER NOT NULL,
    timestamp INTEGER NOT NULL,
    type TEXT NOT NULL,
    text TEXT,
    reply_to_id TEXT,
    media TEXT,
    raw TEXT,
    UNIQUE (chat_jid, id)
  );
  CREATE INDEX messages_chat_time ON messages(chat_jid, timestamp, id);
  CREATE INDEX messages_time ON messages(timestamp, id);

  CREATE VIRTUAL TABLE messages_fts USING fts5(
    text,
    content = 'messages',
    content_rowid = 'seq',
    tokenize = 'unicode61 remove_diacritics 2'
  );
  CREATE TRIGGER messages_fts_insert AFTER INSERT ON messages WHEN new.text IS NOT NULL BEGIN
    INSERT INTO messages_fts(rowid, text) VALUES (new.seq, new.text);
  END;
  CREATE TRIGGER messages_fts_delete AFTER DELETE ON messages WHEN old.text IS NOT NULL BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', old.seq, old.text);
  END;
  CREATE TRIGGER messages_fts_update AFTER UPDATE OF text ON messages BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, text) SELECT 'delete', old.seq, old.text WHERE old.text IS NOT NULL;
    INSERT INTO messages_fts(rowid, text) SELECT new.seq, new.text WHERE new.text IS NOT NULL;
  END;
  `,
];

const MEDIA_TYPES: ReadonlySet<MessageType> = new Set<MessageType>([
  'image',
  'video',
  'audio',
  'voice',
  'document',
  'sticker',
]);

const DEFAULT_PAGE = 50;
const MAX_PAGE = 1000;

type Row = Record<string, unknown>;

/** Lowercase and strip diacritics, for accent-insensitive LIKE matching. */
function fold(value: string): string {
  return value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

/** The part of a JID before `@`: the server part (`s.whatsapp.net`, `lid`, `g.us`) must never match a search. */
function jidUser(jid: string): string {
  return jid.split('@')[0] ?? jid;
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

function digitsOnly(value: string): string {
  return value.replace(/\D/g, '');
}

function clampLimit(limit: number | undefined, fallback = DEFAULT_PAGE): number {
  if (limit === undefined || !Number.isFinite(limit)) return fallback;
  return Math.min(Math.max(Math.trunc(limit), 1), MAX_PAGE);
}

function clampOffset(offset: number | undefined): number {
  if (offset === undefined || !Number.isFinite(offset)) return 0;
  return Math.max(Math.trunc(offset), 0);
}

/**
 * Build an FTS5 MATCH expression from free user input. Every word is quoted,
 * so FTS operators (NEAR, AND, OR, NOT, *, parentheses, quotes, column
 * filters) are searched as plain words and can never raise a syntax error.
 */
export function buildFtsQuery(input: string): string | null {
  const tokens = input.normalize('NFC').match(/[\p{L}\p{N}\p{M}]+/gu);
  if (!tokens) return null;
  return tokens.map((token) => `"${token}"`).join(' ');
}

function encodeRaw(raw: unknown): string {
  return JSON.stringify(raw, function (this: Record<string, unknown>, key: string, value: unknown) {
    // JSON.stringify calls toJSON (Buffer -> {type, data}) before the replacer,
    // so read the original value from the holder.
    const original = this[key];
    if (original instanceof Uint8Array) {
      return { $bytes: Buffer.from(original.buffer, original.byteOffset, original.byteLength).toString('base64') };
    }
    return value;
  });
}

function decodeRaw(text: string): unknown {
  return JSON.parse(text, (_key, value: unknown) => {
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      const keys = Object.keys(value);
      const bytes = (value as Row)['$bytes'];
      if (keys.length === 1 && keys[0] === '$bytes' && typeof bytes === 'string') {
        return Buffer.from(bytes, 'base64');
      }
    }
    return value;
  });
}

const MESSAGE_COLUMNS = `m.id, m.chat_jid, m.sender_jid,
  COALESCE(m.sender_name, sc.name, sc.push_name) AS sender_name,
  m.from_me, m.timestamp, m.type, m.text, m.reply_to_id, m.media`;
const MESSAGE_FROM = `messages m LEFT JOIN contacts sc ON sc.jid = m.sender_jid`;

const CHAT_COLUMNS = `ch.jid, COALESCE(ch.name, c.name, c.push_name) AS name,
  ch.is_group, ch.last_message_at, ch.unread_count`;
const CHAT_FROM = `chats ch LEFT JOIN contacts c ON c.jid = ch.jid`;

function toMessage(row: Row): StoredMessage {
  const media = row['media'];
  return {
    id: row['id'] as string,
    chatJid: row['chat_jid'] as string,
    senderJid: (row['sender_jid'] as string | null) ?? null,
    senderName: (row['sender_name'] as string | null) ?? null,
    fromMe: row['from_me'] === 1,
    timestamp: row['timestamp'] as number,
    type: row['type'] as MessageType,
    text: (row['text'] as string | null) ?? null,
    replyToId: (row['reply_to_id'] as string | null) ?? null,
    media: typeof media === 'string' ? (JSON.parse(media) as MediaInfo) : null,
  };
}

function toChat(row: Row): StoredChat {
  return {
    jid: row['jid'] as string,
    name: (row['name'] as string | null) ?? null,
    isGroup: row['is_group'] === 1,
    lastMessageAt: (row['last_message_at'] as number | null) ?? null,
    unreadCount: (row['unread_count'] as number | null) ?? null,
  };
}

function toContact(row: Row): StoredContact {
  return {
    jid: row['jid'] as string,
    name: (row['name'] as string | null) ?? null,
    pushName: (row['push_name'] as string | null) ?? null,
    phone: (row['phone'] as string | null) ?? null,
    altJid: (row['alt_jid'] as string | null) ?? null,
  };
}

export class SqliteStore implements MessageStore {
  private readonly db: DatabaseSync;
  private readonly cache = new Map<string, StatementSync>();
  private txDepth = 0;

  constructor(path: string | ':memory:') {
    if (path !== ':memory:') {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    }
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA synchronous = NORMAL');
    this.db.exec('PRAGMA foreign_keys = ON');
    this.db.exec('PRAGMA busy_timeout = 5000');
    this.migrate();
    if (path !== ':memory:') {
      try {
        chmodSync(path, 0o600);
      } catch {
        // Best effort: not every filesystem supports POSIX modes.
      }
    }
  }

  private migrate(): void {
    const row = this.db.prepare('PRAGMA user_version').get() as Row;
    const current = row['user_version'] as number;
    if (current > MIGRATIONS.length) {
      throw new Error(
        `The database schema (version ${current}) is newer than this program supports (version ${MIGRATIONS.length}). Upgrade the program.`,
      );
    }
    for (let version = current; version < MIGRATIONS.length; version++) {
      this.tx(() => {
        this.db.exec(MIGRATIONS[version] as string);
        this.db.exec(`PRAGMA user_version = ${version + 1}`);
      });
    }
  }

  private stmt(sql: string): StatementSync {
    let statement = this.cache.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      this.cache.set(sql, statement);
    }
    return statement;
  }

  private all(sql: string, ...params: SQLInputValue[]): Row[] {
    return this.stmt(sql).all(...params) as Row[];
  }

  private get(sql: string, ...params: SQLInputValue[]): Row | null {
    return (this.stmt(sql).get(...params) as Row | undefined) ?? null;
  }

  private run(sql: string, ...params: SQLInputValue[]): number {
    return Number(this.stmt(sql).run(...params).changes);
  }

  private tx<T>(fn: () => T): T {
    if (this.txDepth > 0) return fn();
    this.db.exec('BEGIN IMMEDIATE');
    this.txDepth++;
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    } finally {
      this.txDepth--;
    }
  }

  upsertChats(chats: StoredChat[]): void {
    this.tx(() => {
      for (const chat of chats) {
        const existing = this.get('SELECT name, last_message_at, unread_count FROM chats WHERE jid = ?', chat.jid);
        const name = chat.name ?? (existing?.['name'] as string | null | undefined) ?? null;
        const times = [chat.lastMessageAt, existing?.['last_message_at'] as number | null | undefined].filter(
          (t): t is number => typeof t === 'number',
        );
        const lastMessageAt = times.length > 0 ? Math.max(...times) : null;
        const unread = chat.unreadCount ?? (existing?.['unread_count'] as number | null | undefined) ?? null;
        this.run(
          `INSERT INTO chats (jid, name, is_group, last_message_at, unread_count, search)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(jid) DO UPDATE SET name = excluded.name, is_group = excluded.is_group,
             last_message_at = excluded.last_message_at, unread_count = excluded.unread_count,
             search = excluded.search`,
          chat.jid,
          name,
          chat.isGroup ? 1 : 0,
          lastMessageAt,
          unread,
          fold(`${name ?? ''} ${jidUser(chat.jid)}`),
        );
      }
    });
  }

  upsertContacts(contacts: StoredContact[]): void {
    this.tx(() => {
      for (const contact of contacts) {
        const existing = this.get('SELECT name, push_name, phone, alt_jid FROM contacts WHERE jid = ?', contact.jid);
        const name = contact.name ?? (existing?.['name'] as string | null | undefined) ?? null;
        const pushName = contact.pushName ?? (existing?.['push_name'] as string | null | undefined) ?? null;
        const rawPhone = contact.phone ?? (existing?.['phone'] as string | null | undefined) ?? null;
        const phone = rawPhone ? digitsOnly(rawPhone) || null : null;
        const altJid = contact.altJid ?? (existing?.['alt_jid'] as string | null | undefined) ?? null;
        this.run(
          `INSERT INTO contacts (jid, name, push_name, phone, alt_jid, search)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(jid) DO UPDATE SET name = excluded.name, push_name = excluded.push_name,
             phone = excluded.phone, alt_jid = excluded.alt_jid, search = excluded.search`,
          contact.jid,
          name,
          pushName,
          phone,
          altJid,
          fold(`${name ?? ''} ${pushName ?? ''} ${phone ?? ''} ${jidUser(contact.jid)}`),
        );
      }
    });
  }

  saveMessage(message: IncomingMessage): boolean {
    const keepRaw = message.raw !== null && message.raw !== undefined && (message.media !== null || MEDIA_TYPES.has(message.type));
    const raw = keepRaw ? encodeRaw(message.raw) : null;
    const media = message.media ? JSON.stringify(message.media) : null;
    return this.tx(() => {
      const touched = this.run(
        'UPDATE chats SET last_message_at = MAX(COALESCE(last_message_at, 0), ?) WHERE jid = ?',
        message.timestamp,
        message.chatJid,
      );
      if (touched === 0) {
        const contact = this.get('SELECT name, push_name FROM contacts WHERE jid = ?', message.chatJid);
        const name = ((contact?.['name'] ?? contact?.['push_name']) as string | null | undefined) ?? null;
        this.run(
          'INSERT INTO chats (jid, name, is_group, last_message_at, search) VALUES (?, ?, ?, ?, ?)',
          message.chatJid,
          name,
          message.chatJid.endsWith('@g.us') ? 1 : 0,
          message.timestamp,
          fold(`${name ?? ''} ${jidUser(message.chatJid)}`),
        );
      }
      const inserted = this.run(
        `INSERT INTO messages (chat_jid, id, sender_jid, sender_name, from_me, timestamp, type, text, reply_to_id, media, raw)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(chat_jid, id) DO NOTHING`,
        message.chatJid,
        message.id,
        message.senderJid,
        message.senderName,
        message.fromMe ? 1 : 0,
        message.timestamp,
        message.type,
        message.text,
        message.replyToId,
        media,
        raw,
      );
      if (inserted > 0) return true;
      // Already known: refresh the mutable parts (edits, late media info).
      this.run(
        `UPDATE messages SET text = ?, type = ?, media = COALESCE(?, media), raw = COALESCE(?, raw),
           sender_name = COALESCE(?, sender_name)
         WHERE chat_jid = ? AND id = ?`,
        message.text,
        message.type,
        media,
        raw,
        message.senderName,
        message.chatJid,
        message.id,
      );
      return false;
    });
  }

  listChats(opts: { query?: string; groupsOnly?: boolean; limit?: number; offset?: number } = {}): StoredChat[] {
    const where: string[] = [];
    const params: SQLInputValue[] = [];
    if (opts.groupsOnly) where.push('ch.is_group = 1');
    const query = opts.query ? fold(opts.query.trim()) : '';
    if (query) {
      where.push(`(ch.search LIKE ? ESCAPE '\\' OR c.search LIKE ? ESCAPE '\\')`);
      const pattern = `%${escapeLike(query)}%`;
      params.push(pattern, pattern);
    }
    params.push(clampLimit(opts.limit), clampOffset(opts.offset));
    const sql = `SELECT ${CHAT_COLUMNS} FROM ${CHAT_FROM}
      ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY ch.last_message_at DESC, ch.jid LIMIT ? OFFSET ?`;
    return this.all(sql, ...params).map(toChat);
  }

  getChat(jid: string): StoredChat | null {
    const row = this.get(`SELECT ${CHAT_COLUMNS} FROM ${CHAT_FROM} WHERE ch.jid = ?`, jid);
    return row ? toChat(row) : null;
  }

  searchContacts(query: string, limit = 20): StoredContact[] {
    const folded = fold(query.trim());
    if (!folded) return [];
    const digits = digitsOnly(query);
    return this.all(
      `SELECT jid, name, push_name, phone, alt_jid FROM contacts
       WHERE search LIKE ? ESCAPE '\\' OR phone LIKE ? ESCAPE '\\'
       ORDER BY COALESCE(name, push_name) IS NULL, COALESCE(name, push_name) COLLATE NOCASE, jid
       LIMIT ?`,
      `%${escapeLike(folded)}%`,
      digits.length >= 3 ? `%${digits}%` : null,
      clampLimit(limit, 20),
    ).map(toContact);
  }

  getContact(jid: string): StoredContact | null {
    const row = this.get('SELECT jid, name, push_name, phone, alt_jid FROM contacts WHERE jid = ?', jid);
    return row ? toContact(row) : null;
  }

  findDirectChat(phoneOrJid: string): StoredChat | null {
    const input = phoneOrJid.trim();
    let jid: string;
    let digits: string | null = null;
    if (input.includes('@')) {
      jid = input;
      if (input.endsWith('@s.whatsapp.net')) digits = digitsOnly(input.split('@')[0] ?? '') || null;
    } else {
      digits = digitsOnly(input);
      if (!digits) return null;
      jid = `${digits}@s.whatsapp.net`;
    }
    const row = this.get(
      `SELECT ${CHAT_COLUMNS} FROM ${CHAT_FROM}
       WHERE ch.is_group = 0 AND ch.jid IN (
         SELECT ?1
         UNION SELECT alt_jid FROM contacts WHERE jid = ?1 AND alt_jid IS NOT NULL
         UNION SELECT jid FROM contacts WHERE alt_jid = ?1
         UNION SELECT jid FROM contacts WHERE ?2 IS NOT NULL AND phone = ?2
         UNION SELECT alt_jid FROM contacts WHERE ?2 IS NOT NULL AND phone = ?2 AND alt_jid IS NOT NULL
       )
       ORDER BY (ch.jid = ?1) DESC, ch.last_message_at DESC LIMIT 1`,
      jid,
      digits,
    );
    return row ? toChat(row) : null;
  }

  listMessages(query: MessageQuery): StoredMessage[] {
    const where: string[] = [];
    const params: SQLInputValue[] = [];
    if (query.chatJid !== undefined) {
      where.push('m.chat_jid = ?');
      params.push(query.chatJid);
    }
    if (query.before !== undefined) {
      where.push('m.timestamp < ?');
      params.push(query.before);
    }
    if (query.after !== undefined) {
      where.push('m.timestamp > ?');
      params.push(query.after);
    }
    if (query.senderJid !== undefined) {
      where.push('m.sender_jid = ?');
      params.push(query.senderJid);
    }
    if (query.fromMe !== undefined) {
      where.push('m.from_me = ?');
      params.push(query.fromMe ? 1 : 0);
    }
    if (query.types && query.types.length > 0) {
      where.push(`m.type IN (${query.types.map(() => '?').join(',')})`);
      params.push(...query.types);
    }
    const direction = query.newestFirst === false ? 'ASC' : 'DESC';
    params.push(clampLimit(query.limit));
    const sql = `SELECT ${MESSAGE_COLUMNS} FROM ${MESSAGE_FROM}
      ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY m.timestamp ${direction}, m.id ${direction} LIMIT ?`;
    return this.all(sql, ...params).map(toMessage);
  }

  getMessage(chatJid: string, id: string): StoredMessage | null {
    const row = this.get(`SELECT ${MESSAGE_COLUMNS} FROM ${MESSAGE_FROM} WHERE m.chat_jid = ? AND m.id = ?`, chatJid, id);
    return row ? toMessage(row) : null;
  }

  getMessageContext(chatJid: string, id: string, before: number, after: number): StoredMessage[] {
    const target = this.getMessage(chatJid, id);
    if (!target) return [];
    const preceding = this.all(
      `SELECT ${MESSAGE_COLUMNS} FROM ${MESSAGE_FROM}
       WHERE m.chat_jid = ? AND (m.timestamp, m.id) < (?, ?)
       ORDER BY m.timestamp DESC, m.id DESC LIMIT ?`,
      chatJid,
      target.timestamp,
      target.id,
      Math.max(Math.trunc(before), 0),
    ).map(toMessage);
    const following = this.all(
      `SELECT ${MESSAGE_COLUMNS} FROM ${MESSAGE_FROM}
       WHERE m.chat_jid = ? AND (m.timestamp, m.id) > (?, ?)
       ORDER BY m.timestamp ASC, m.id ASC LIMIT ?`,
      chatJid,
      target.timestamp,
      target.id,
      Math.max(Math.trunc(after), 0),
    ).map(toMessage);
    return [...preceding.reverse(), target, ...following];
  }

  searchMessages(query: string, opts: { chatJid?: string; limit?: number; offset?: number } = {}): SearchHit[] {
    const match = buildFtsQuery(query);
    if (!match) return [];
    const chatFilter = opts.chatJid !== undefined ? 'AND m.chat_jid = ?' : '';
    const params: SQLInputValue[] = [match];
    if (opts.chatJid !== undefined) params.push(opts.chatJid);
    params.push(clampLimit(opts.limit, 20), clampOffset(opts.offset), match);
    // Two phases: pick the page of rows first (cheap sort, no snippet), then
    // compute snippets for that page only. snippet() on every match is slow.
    const rows = this.all(
      `WITH page(seq) AS (
         SELECT m.seq FROM messages_fts JOIN messages m ON m.seq = messages_fts.rowid
         WHERE messages_fts MATCH ? ${chatFilter}
         ORDER BY m.timestamp DESC, m.id DESC LIMIT ? OFFSET ?
       )
       SELECT ${MESSAGE_COLUMNS},
         COALESCE(ch.name, cc.name, cc.push_name) AS chat_name,
         snippet(messages_fts, 0, '[', ']', '...', 16) AS snippet
       FROM messages_fts
       JOIN messages m ON m.seq = messages_fts.rowid
       LEFT JOIN contacts sc ON sc.jid = m.sender_jid
       LEFT JOIN chats ch ON ch.jid = m.chat_jid
       LEFT JOIN contacts cc ON cc.jid = m.chat_jid
       WHERE messages_fts MATCH ? AND messages_fts.rowid IN (SELECT seq FROM page)
       ORDER BY m.timestamp DESC, m.id DESC`,
      ...params,
    );
    return rows.map((row) => ({
      message: toMessage(row),
      chatName: (row['chat_name'] as string | null) ?? null,
      snippet: (row['snippet'] as string | null) ?? '',
    }));
  }

  getRaw(chatJid: string, id: string): unknown | null {
    const row = this.get('SELECT raw FROM messages WHERE chat_jid = ? AND id = ?', chatJid, id);
    const raw = row?.['raw'];
    return typeof raw === 'string' ? decodeRaw(raw) : null;
  }

  countMessages(): number {
    return Number((this.get('SELECT COUNT(*) AS n FROM messages') as Row)['n']);
  }

  countChats(): number {
    return Number((this.get('SELECT COUNT(*) AS n FROM chats') as Row)['n']);
  }

  close(): void {
    this.cache.clear();
    this.db.close();
  }
}
