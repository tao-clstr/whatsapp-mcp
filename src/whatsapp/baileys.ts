/**
 * The real WhatsApp layer, built on Baileys (WhatsApp Web multi-device).
 *
 * This is the only module that opens a socket to WhatsApp. It is imported by
 * the CLI only: tests use `FakeWhatsAppClient`. Logging goes to stderr, never
 * to stdout, because stdout carries the MCP protocol in stdio mode.
 */
import {
  BufferJSON,
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  makeWASocket,
} from 'baileys';
import type {
  AnyMessageContent,
  BaileysEventMap,
  Chat,
  Contact,
  GroupMetadata,
  WAMessage,
  WASocket,
  WAVersion,
  proto,
} from 'baileys';
import { pino } from 'pino';
import type { Logger } from 'pino';
import { ENV_PREFIX } from '../brand.js';
import type {
  Config,
  ConnectionStatus,
  GroupInfo,
  IncomingMessage,
  SendFileInput,
  SentMessage,
  StoredChat,
  StoredContact,
  WhatsAppClient,
  WhatsAppEvents,
} from '../types.js';
import { toVoiceNote } from './audio.js';
import { useSqliteAuthState } from './auth-state.js';
import type { SqliteAuthState } from './auth-state.js';
import {
  canonicalJid,
  isGroupJid,
  isLidJid,
  isPhoneJid,
  normalizeChat,
  normalizeContact,
  normalizeGroup,
  normalizeJid,
  normalizeMessage,
} from './normalize.js';
import type { NormalizeContext } from './normalize.js';

export interface BaileysClientOptions {
  /** Directory that holds `auth.db`. */
  dataDir: string;
  /** Logger for this client and for Baileys. Defaults to a stderr logger. */
  logger?: Logger;
}

/** What to do after the socket closed with a given status code. */
export type DisconnectAction =
  | { kind: 'restart' } // 515: expected right after pairing, reconnect at once
  | { kind: 'retry' } // transient: back off and reconnect
  | { kind: 'logged_out' } // 401: the session is gone
  | { kind: 'replaced' } // 440: another process uses the session
  | { kind: 'outdated' } // 405: WhatsApp refuses this client version
  | { kind: 'forbidden' }; // 403 or 411: the account or device is refused

export function classifyDisconnect(code: number | undefined): DisconnectAction {
  switch (code) {
    case DisconnectReason.restartRequired:
      return { kind: 'restart' };
    case DisconnectReason.loggedOut:
      return { kind: 'logged_out' };
    case DisconnectReason.connectionReplaced:
      return { kind: 'replaced' };
    case 405:
      return { kind: 'outdated' };
    case DisconnectReason.forbidden:
    case DisconnectReason.multideviceMismatch:
      return { kind: 'forbidden' };
    default:
      return { kind: 'retry' };
  }
}

const BACKOFF_BASE_MS = 1_000;
const BACKOFF_MAX_MS = 30_000;

/** Exponential backoff (1 s, 2 s, 4 s ... 30 s) plus up to 25 % jitter. `attempt` starts at 0. */
export function reconnectDelay(attempt: number, random: () => number = Math.random): number {
  const base = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, attempt));
  return Math.round(base + base * 0.25 * random());
}

const GROUP_CACHE_MS = 60_000;
const INDEX_LIMIT = 3_000;
const SENT_LIMIT = 500;
const MAX_RESTARTS_IN_A_ROW = 5;

function statusCodeOf(error: unknown): number | undefined {
  const e = error as { output?: { statusCode?: number }; statusCode?: number; status?: number } | undefined;
  return e?.output?.statusCode ?? e?.statusCode ?? e?.status;
}

function defaultLogger(): Logger {
  return pino({ level: process.env[`${ENV_PREFIX}LOG_LEVEL`] ?? 'warn' }, pino.destination(2));
}

type Handlers = { [E in keyof WhatsAppEvents]: Set<WhatsAppEvents[E]> };

interface NameEntry {
  name: string | null;
  pushName: string | null;
}

export class BaileysClient implements WhatsAppClient {
  private readonly dataDir: string;
  private readonly log: Logger;
  private readonly handlers: Handlers = {
    status: new Set(),
    message: new Set(),
    chats: new Set(),
    contacts: new Set(),
  };

  private current: ConnectionStatus = { state: 'idle', qr: null, me: null, lastDisconnect: null };
  private sock: WASocket | null = null;
  private auth: SqliteAuthState | null = null;
  private stopped = true;
  private attempt = 0;
  private restartsInARow = 0;
  private outdatedRetried = false;
  private useLatestVersion = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private connecting: Promise<void> | null = null;
  private meJid: string | null = null;

  private readonly names = new Map<string, NameEntry>();
  private readonly lidToPn = new Map<string, string>();
  private readonly knownChats = new Set<string>();
  private readonly namedChats = new Set<string>();
  private readonly messageIndex = new Map<string, WAMessage>();
  private readonly sentContent = new Map<string, proto.IMessage>();
  private readonly resolved = new Map<string, string>();
  private groupCache: { at: number; groups: Map<string, GroupInfo> } | null = null;

  constructor(opts: BaileysClientOptions) {
    this.dataDir = opts.dataDir;
    this.log = opts.logger ?? defaultLogger();
  }

  // ---- lifecycle ----------------------------------------------------------

  async start(): Promise<void> {
    if (!this.stopped) return;
    this.stopped = false;
    this.attempt = 0;
    this.restartsInARow = 0;
    this.outdatedRetried = false;
    this.setStatus({ state: 'connecting', qr: null, me: null, lastDisconnect: null });
    await this.openSocket();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.clearTimer();
    const sock = this.sock;
    this.sock = null;
    if (sock) {
      try {
        await sock.end(undefined);
      } catch (error) {
        this.log.debug({ err: error }, 'error while closing the socket');
      }
    }
    this.closeAuth();
    this.setStatus({ state: 'idle', qr: null, me: null, lastDisconnect: null });
  }

  async logout(): Promise<void> {
    this.stopped = true;
    this.clearTimer();
    const sock = this.sock;
    this.sock = null;
    if (sock) {
      try {
        await sock.logout();
      } catch (error) {
        // Already disconnected: the device cannot be revoked remotely, remove it from the phone.
        this.log.warn({ err: error }, 'could not revoke the device on the server');
      }
    }
    const auth = this.auth ?? (await useSqliteAuthState(this.dataDir));
    auth.clearAuthState();
    auth.close();
    this.auth = null;
    this.setStatus({
      state: 'logged_out',
      qr: null,
      me: null,
      lastDisconnect: 'Logged out on request. The session was erased: link a device again to use WhatsApp.',
    });
  }

  status(): ConnectionStatus {
    return { ...this.current };
  }

  on<E extends keyof WhatsAppEvents>(event: E, handler: WhatsAppEvents[E]): void {
    (this.handlers[event] as Set<WhatsAppEvents[E]>).add(handler);
  }

  off<E extends keyof WhatsAppEvents>(event: E, handler: WhatsAppEvents[E]): void {
    (this.handlers[event] as Set<WhatsAppEvents[E]>).delete(handler);
  }

  // ---- connection ---------------------------------------------------------

  private async openSocket(): Promise<void> {
    if (this.connecting) return this.connecting;
    this.connecting = this.createSocket().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  private async createSocket(): Promise<void> {
    this.auth ??= await useSqliteAuthState(this.dataDir);
    const auth = this.auth;

    let version: WAVersion | undefined;
    if (this.useLatestVersion) {
      const latest = await fetchLatestBaileysVersion();
      version = latest.version;
      if (latest.error) {
        this.log.warn('could not fetch the latest client version, using the bundled one');
      }
    }

    const sock = makeWASocket({
      auth: { creds: auth.state.creds, keys: makeCacheableSignalKeyStore(auth.state.keys, this.log) },
      ...(version ? { version } : {}),
      logger: this.log,
      browser: Browsers.macOS('Desktop'),
      syncFullHistory: true,
      markOnlineOnConnect: false,
      emitOwnEvents: false,
      generateHighQualityLinkPreview: false,
      shouldSyncHistoryMessage: () => true,
      getMessage: async (key) => (key.id ? this.sentContent.get(key.id) : undefined),
    });
    this.sock = sock;
    this.bind(sock, auth);
  }

  private bind(sock: WASocket, auth: SqliteAuthState): void {
    const live = <K extends keyof BaileysEventMap>(
      event: K,
      handler: (data: BaileysEventMap[K]) => void,
    ): void => {
      sock.ev.on(event, (data) => {
        if (this.sock !== sock) return;
        try {
          handler(data);
        } catch (error) {
          this.log.error({ err: error, event }, 'event handler failed');
        }
      });
    };

    let sawQr = false;

    sock.ev.on('creds.update', () => {
      auth.saveCreds().catch((error: unknown) => this.log.error({ err: error }, 'could not save credentials'));
    });

    live('connection.update', (update) => {
      if (update.qr) {
        sawQr = true;
        this.setStatus({ state: 'awaiting_qr', qr: update.qr, me: null });
      }
      if (update.connection === 'connecting' && !update.qr && this.current.state !== 'awaiting_qr') {
        this.setStatus({ state: 'connecting' });
      }
      if (update.connection === 'open') {
        this.onOpen(sock);
      }
      if (update.connection === 'close') {
        this.onClose(statusCodeOf(update.lastDisconnect?.error), update.lastDisconnect?.error, sawQr);
      }
    });

    live('messaging-history.set', (history) => {
      for (const pair of history.lidPnMappings ?? []) this.learnMapping(pair.lid, pair.pn);
      this.emitContacts(history.contacts);
      this.emitChats(history.chats);
      for (const message of history.messages) this.emitMessage(message);
    });

    live('messages.upsert', ({ messages }) => {
      for (const message of messages) this.emitMessage(message);
    });

    live('messages.update', (updates) => {
      for (const { key, update } of updates) {
        // Edits arrive here with the new content; receipts and the like carry none.
        if (!update.message) continue;
        this.emitMessage({ key, message: update.message, messageTimestamp: update.messageTimestamp });
      }
    });

    live('chats.upsert', (chats) => this.emitChats(chats));
    live('chats.update', (updates) => {
      this.emitChats(updates.filter((u): u is Chat => typeof u.id === 'string'));
    });
    live('contacts.upsert', (contacts) => this.emitContacts(contacts));
    live('contacts.update', (updates) => {
      this.emitContacts(updates.filter((u): u is Contact => typeof u.id === 'string'));
    });
    live('lid-mapping.update', (mapping) => {
      this.learnMapping(mapping.lid, mapping.pn);
      this.emitContacts([{ id: mapping.pn, lid: mapping.lid, phoneNumber: mapping.pn }]);
    });
    live('groups.upsert', (groups) => this.onGroups(groups));
    live('groups.update', (updates) => {
      this.groupCache = null;
      this.onGroups(updates.filter((u): u is GroupMetadata => typeof u.id === 'string'));
    });
  }

  private onOpen(sock: WASocket): void {
    this.attempt = 0;
    this.restartsInARow = 0;
    this.outdatedRetried = false;
    this.useLatestVersion = false;
    const user = sock.user;
    if (user) {
      const jid = canonicalJid(user.id, user.phoneNumber, this.context());
      if (user.lid && isPhoneJid(jid)) this.learnMapping(normalizeJid(user.lid), jid);
      this.meJid = jid;
    }
    this.setStatus({
      state: 'open',
      qr: null,
      me: this.meJid ? { jid: this.meJid, name: user?.name ?? user?.notify ?? null } : null,
      lastDisconnect: null,
    });
    // Group subjects make chats readable; the cache also serves listGroups.
    this.refreshGroups(sock).catch((error: unknown) => this.log.debug({ err: error }, 'group refresh failed'));
  }

  private onClose(code: number | undefined, error: unknown, sawQr: boolean): void {
    if (this.stopped) return;
    const detail = error instanceof Error ? error.message : 'connection closed';
    const action = classifyDisconnect(code);
    this.log.info({ code, action: action.kind }, 'connection closed');
    this.sock = null;

    switch (action.kind) {
      case 'restart':
        // Normal after scanning the QR: WhatsApp asks for a fresh socket with the new credentials.
        this.restartsInARow += 1;
        if (this.restartsInARow <= MAX_RESTARTS_IN_A_ROW) {
          this.setStatus({ state: 'connecting', qr: null });
          this.recreate();
          return;
        }
        this.scheduleRetry(detail, code);
        return;
      case 'logged_out':
        this.giveUp('logged_out', 'Logged out by WhatsApp: the device was removed from the phone or the session expired. The saved session was erased: start again and scan the new QR code.');
        this.auth?.clearAuthState();
        this.closeAuth();
        return;
      case 'replaced':
        this.giveUp('idle', 'Connection replaced (440): another process holds the session. Only one process can use a linked device at a time: stop the other one, then start again.');
        return;
      case 'forbidden':
        this.giveUp('idle', `WhatsApp refused the connection (${code}). The account may be restricted or the linked device is no longer accepted. Remove the device on the phone and link it again.`);
        return;
      case 'outdated':
        if (this.outdatedRetried) {
          this.giveUp('idle', 'WhatsApp rejected this client version (405, client outdated) even after fetching the latest version. Upgrade this package to a release that supports the current WhatsApp Web version.');
          return;
        }
        this.outdatedRetried = true;
        this.useLatestVersion = true;
        this.setStatus({
          state: 'reconnecting',
          qr: null,
          lastDisconnect: 'WhatsApp rejected this client version (405, client outdated). Fetching the latest version and retrying.',
        });
        this.recreate();
        return;
      case 'retry':
        if (sawQr && !this.auth?.state.creds.registered && code === DisconnectReason.timedOut) {
          this.giveUp('idle', 'The QR code expired without being scanned. Start again to get a new one.');
          this.closeAuth();
          return;
        }
        this.scheduleRetry(detail, code);
    }
  }

  private scheduleRetry(detail: string, code: number | undefined): void {
    const delay = reconnectDelay(this.attempt);
    this.attempt += 1;
    this.setStatus({
      state: 'reconnecting',
      qr: null,
      lastDisconnect: `Connection lost (${code ?? 'no code'}: ${detail}). Retrying in ${Math.round(delay / 1000)} s.`,
    });
    this.clearTimer();
    this.reconnectTimer = setTimeout(() => this.recreate(), delay);
  }

  private recreate(): void {
    this.clearTimer();
    if (this.stopped) return;
    this.openSocket().catch((error: unknown) => {
      this.log.error({ err: error }, 'could not open the socket');
      if (!this.stopped) this.scheduleRetry(error instanceof Error ? error.message : 'open failed', undefined);
    });
  }

  private giveUp(state: 'idle' | 'logged_out', message: string): void {
    this.stopped = true;
    this.clearTimer();
    this.setStatus({ state, qr: null, me: null, lastDisconnect: message });
  }

  private clearTimer(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }

  private closeAuth(): void {
    this.auth?.close();
    this.auth = null;
  }

  private setStatus(patch: Partial<ConnectionStatus>): void {
    this.current = { ...this.current, ...patch };
    this.emit('status', this.status());
  }

  // ---- events out ---------------------------------------------------------

  private emit<E extends keyof WhatsAppEvents>(event: E, ...args: Parameters<WhatsAppEvents[E]>): void {
    for (const handler of [...this.handlers[event]]) {
      try {
        (handler as (...a: Parameters<WhatsAppEvents[E]>) => void)(...args);
      } catch (error) {
        this.log.error({ err: error, event }, 'event listener threw');
      }
    }
  }

  private context(): NormalizeContext {
    return {
      meJid: this.meJid,
      pnForLid: (lid) => this.lidToPn.get(lid),
      nameFor: (jid) => this.displayName(jid),
    };
  }

  private learnMapping(lid: string, pn: string): void {
    const l = normalizeJid(lid);
    const p = normalizeJid(pn);
    if (isLidJid(l) && isPhoneJid(p)) this.lidToPn.set(l, p);
  }

  private displayName(jid: string): string | null {
    const entry = this.names.get(jid);
    return entry?.name ?? entry?.pushName ?? null;
  }

  private rememberName(jid: string, patch: Partial<NameEntry>): void {
    const entry = this.names.get(jid) ?? { name: null, pushName: null };
    this.names.set(jid, {
      name: patch.name ?? entry.name,
      pushName: patch.pushName ?? entry.pushName,
    });
  }

  private emitContacts(contacts: Contact[]): void {
    const out: StoredContact[] = [];
    for (const contact of contacts) {
      if (contact.lid && contact.phoneNumber) this.learnMapping(contact.lid, contact.phoneNumber);
      const normalized = safe(() => normalizeContact(contact, this.context()), this.log);
      if (!normalized) continue;
      this.rememberName(normalized.jid, { name: normalized.name, pushName: normalized.pushName });
      out.push(normalized);
    }
    if (out.length === 0) return;
    this.emit('contacts', out);
    // A contact name makes an already known chat readable.
    const renamed: StoredChat[] = [];
    for (const contact of out) {
      if (!this.knownChats.has(contact.jid)) continue;
      const name = this.displayName(contact.jid);
      if (!name) continue;
      this.namedChats.add(contact.jid);
      renamed.push({ jid: contact.jid, name, isGroup: false, lastMessageAt: null, unreadCount: null });
    }
    if (renamed.length > 0) this.emit('chats', renamed);
  }

  private emitChats(chats: Chat[]): void {
    const out: StoredChat[] = [];
    for (const chat of chats) {
      const normalized = safe(() => normalizeChat(chat, this.context()), this.log);
      if (!normalized) continue;
      this.knownChats.add(normalized.jid);
      if (!normalized.name && !normalized.isGroup) {
        const name = this.displayName(normalized.jid);
        if (name) normalized.name = name;
      }
      if (normalized.name) this.namedChats.add(normalized.jid);
      out.push(normalized);
    }
    if (out.length > 0) this.emit('chats', out);
  }

  private emitMessage(wa: WAMessage): void {
    const normalized = safe(() => normalizeMessage(wa, this.context()), this.log);
    if (!normalized) return;
    this.indexMessage(normalized, wa);
    if (!normalized.fromMe && normalized.senderName && normalized.senderJid) {
      this.rememberName(normalized.senderJid, { pushName: normalized.senderName });
    }
    this.noticeChat(normalized);
    this.emit('message', normalized);
  }

  /** Make sure a chat exists with a readable name as soon as its first message passes. */
  private noticeChat(message: IncomingMessage): void {
    const jid = message.chatJid;
    this.knownChats.add(jid);
    if (this.namedChats.has(jid)) return;
    const group = this.groupCache?.groups.get(jid);
    const name = group ? group.subject : isGroupJid(jid) ? null : this.displayName(jid);
    if (!name) return;
    this.namedChats.add(jid);
    this.emit('chats', [{ jid, name, isGroup: isGroupJid(jid), lastMessageAt: null, unreadCount: null }]);
  }

  private indexMessage(message: IncomingMessage, wa: WAMessage): void {
    const key = `${message.chatJid}|${message.id}`;
    this.messageIndex.delete(key);
    this.messageIndex.set(key, wa);
    if (this.messageIndex.size > INDEX_LIMIT) {
      const oldest = this.messageIndex.keys().next().value;
      if (oldest !== undefined) this.messageIndex.delete(oldest);
    }
  }

  private onGroups(groups: GroupMetadata[]): void {
    const out: StoredChat[] = [];
    for (const group of groups) {
      if (!group.subject) continue;
      this.knownChats.add(group.id);
      this.namedChats.add(group.id);
      out.push({ jid: group.id, name: group.subject, isGroup: true, lastMessageAt: null, unreadCount: null });
    }
    if (out.length > 0) this.emit('chats', out);
  }

  private async refreshGroups(sock: WASocket): Promise<Map<string, GroupInfo>> {
    const all = await sock.groupFetchAllParticipating();
    const ctx = this.context();
    const groups = new Map<string, GroupInfo>();
    for (const meta of Object.values(all)) groups.set(meta.id, normalizeGroup(meta, ctx));
    this.groupCache = { at: Date.now(), groups };
    this.onGroups(Object.values(all));
    return groups;
  }

  // ---- commands -----------------------------------------------------------

  private requireSocket(): WASocket {
    if (!this.sock || this.current.state !== 'open') {
      throw new Error(
        this.current.lastDisconnect
          ? `WhatsApp is not connected: ${this.current.lastDisconnect}`
          : `WhatsApp is not connected (state: ${this.current.state}).`,
      );
    }
    return this.sock;
  }

  async resolveJid(phoneOrJid: string): Promise<string | null> {
    const input = phoneOrJid.trim();
    if (input.includes('@')) {
      const jid = normalizeJid(input);
      return isGroupJid(jid) || isLidJid(jid) || isPhoneJid(jid) ? jid : null;
    }
    if (!/^\+?[\d\s\-().]+$/.test(input)) return null;
    const digits = input.replace(/\D/g, '');
    if (digits.length < 6 || digits.length > 15) return null;
    const jid = `${digits}@s.whatsapp.net`;
    const cached = this.resolved.get(jid);
    if (cached) return cached;
    const sock = this.requireSocket();
    const result = await sock.onWhatsApp(jid);
    const hit = result?.find((r) => r.exists);
    if (!hit) return null;
    const resolved = canonicalJid(hit.jid, jid, this.context());
    this.resolved.set(jid, resolved);
    return resolved;
  }

  private async target(chatJid: string): Promise<string> {
    const jid = await this.resolveJid(chatJid);
    if (!jid) throw new Error(`"${chatJid}" is not a valid WhatsApp number or chat id, or it is not on WhatsApp.`);
    return jid;
  }

  private quotedFor(chatJid: string, id: string): WAMessage {
    const known = this.messageIndex.get(`${chatJid}|${id}`);
    if (known) return known;
    // Not seen since startup: quote by id only. In a group the quoted author may be shown wrongly.
    return { key: { remoteJid: chatJid, id, fromMe: false }, message: { conversation: '' } };
  }

  async sendText(chatJid: string, text: string, opts?: { replyToId?: string }): Promise<SentMessage> {
    const jid = await this.target(chatJid);
    const quoted = opts?.replyToId ? this.quotedFor(jid, opts.replyToId) : undefined;
    return this.deliver(jid, { text }, quoted);
  }

  async sendFile(chatJid: string, input: SendFileInput): Promise<SentMessage> {
    const jid = await this.target(chatJid);
    const mime = input.mimeType.toLowerCase();
    const caption = input.caption;
    let content: AnyMessageContent;
    if (input.asVoice) {
      // Baileys computes the duration and the waveform of a voice note from the audio itself.
      const ogg = await toVoiceNote(input.data, input.mimeType);
      content = { audio: ogg, ptt: true, mimetype: 'audio/ogg; codecs=opus' };
    } else if (mime.startsWith('image/')) {
      content = { image: input.data, mimetype: input.mimeType, ...(caption ? { caption } : {}) };
    } else if (mime.startsWith('video/')) {
      content = { video: input.data, mimetype: input.mimeType, ...(caption ? { caption } : {}) };
    } else if (mime.startsWith('audio/')) {
      content = { audio: input.data, mimetype: input.mimeType };
    } else {
      content = {
        document: input.data,
        mimetype: input.mimeType,
        fileName: input.fileName,
        ...(caption ? { caption } : {}),
      };
    }
    return this.deliver(jid, content);
  }

  private async deliver(jid: string, content: AnyMessageContent, quoted?: WAMessage): Promise<SentMessage> {
    const sock = this.requireSocket();
    const sent = await sock.sendMessage(jid, content, quoted ? { quoted } : undefined);
    if (!sent?.key.id) throw new Error('WhatsApp did not confirm the message.');
    if (sent.message) {
      this.sentContent.set(sent.key.id, sent.message);
      if (this.sentContent.size > SENT_LIMIT) {
        const oldest = this.sentContent.keys().next().value;
        if (oldest !== undefined) this.sentContent.delete(oldest);
      }
    }
    // Sends do not always come back as an event: emit our own copy right away.
    const message: WAMessage = {
      ...sent,
      key: { ...sent.key, remoteJid: sent.key.remoteJid ?? jid, fromMe: true },
      messageTimestamp: sent.messageTimestamp ?? Math.floor(Date.now() / 1000),
    };
    this.emitMessage(message);
    const seconds = Number(message.messageTimestamp);
    return { id: sent.key.id, chatJid: canonicalJid(jid, undefined, this.context()), timestamp: seconds * 1000 };
  }

  async downloadMedia(raw: unknown): Promise<Buffer> {
    const message = JSON.parse(JSON.stringify(raw), BufferJSON.reviver) as WAMessage;
    try {
      return await downloadMediaMessage(message, 'buffer', {});
    } catch (error) {
      const status = statusCodeOf(error);
      // 403 and 404/410: the media link expired. Ask the phone to upload it again, once.
      if (status !== 403 && status !== 404 && status !== 410) throw error;
      if (!this.sock || this.current.state !== 'open') {
        throw new Error('The media link expired and WhatsApp is not connected, so it cannot be refreshed. Try again once connected.', { cause: error });
      }
      const refreshed = await this.sock.updateMediaMessage(message);
      return downloadMediaMessage(refreshed, 'buffer', {});
    }
  }

  async listGroups(): Promise<GroupInfo[]> {
    const sock = this.requireSocket();
    const cache = this.groupCache;
    const groups = cache && Date.now() - cache.at < GROUP_CACHE_MS ? cache.groups : await this.refreshGroups(sock);
    return [...groups.values()];
  }

  async getGroup(jid: string): Promise<GroupInfo | null> {
    const sock = this.requireSocket();
    const cache = this.groupCache;
    if (cache && Date.now() - cache.at < GROUP_CACHE_MS) {
      const hit = cache.groups.get(jid);
      if (hit) return hit;
    }
    try {
      const info = normalizeGroup(await sock.groupMetadata(jid), this.context());
      this.groupCache?.groups.set(info.jid, info);
      return info;
    } catch (error) {
      const status = statusCodeOf(error);
      if (status === 403 || status === 404 || status === 401) return null;
      throw error;
    }
  }

  async markRead(chatJid: string, messageIds: string[]): Promise<void> {
    const sock = this.requireSocket();
    const jid = await this.target(chatJid);
    const keys = messageIds.map((id) => {
      const known = this.messageIndex.get(`${jid}|${id}`)?.key;
      return known ?? { remoteJid: jid, id, fromMe: false };
    });
    await sock.readMessages(keys);
  }
}

function safe<T>(fn: () => T, log: Logger): T | null {
  try {
    return fn();
  } catch (error) {
    log.warn({ err: error }, 'skipped an item that could not be converted');
    return null;
  }
}

export function createBaileysClient(config: Config, logger?: Logger): WhatsAppClient {
  return new BaileysClient({ dataDir: config.dataDir, ...(logger ? { logger } : {}) });
}
