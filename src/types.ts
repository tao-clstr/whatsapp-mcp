/**
 * Shared contracts. Every module depends on these types and on nothing else of
 * its siblings, so the WhatsApp layer, the store, the MCP tools and the HTTP
 * transport can be built and tested independently.
 *
 * Conventions
 * - Timestamps are Unix epoch MILLISECONDS (number).
 * - JIDs are WhatsApp ids: `<number>@s.whatsapp.net`, `<id>@lid`, `<id>@g.us`.
 * - Nothing here imports Baileys: only `src/whatsapp/baileys.ts` does.
 */

export type MessageType =
  | 'text'
  | 'image'
  | 'video'
  | 'audio'
  | 'voice'
  | 'document'
  | 'sticker'
  | 'location'
  | 'contact'
  | 'reaction'
  | 'other';

export interface MediaInfo {
  mimeType: string | null;
  fileName: string | null;
  /** Size in bytes when WhatsApp reports it. */
  size: number | null;
  /** Duration in seconds for audio and video. */
  seconds: number | null;
}

export interface StoredMessage {
  id: string;
  chatJid: string;
  senderJid: string | null;
  /** Display name of the sender at the time it was stored. */
  senderName: string | null;
  fromMe: boolean;
  timestamp: number;
  type: MessageType;
  /** Text body, or the caption of a media message. */
  text: string | null;
  replyToId: string | null;
  media: MediaInfo | null;
}

/**
 * What the WhatsApp layer emits for each message. `raw` is an opaque,
 * JSON-serialisable blob that `WhatsAppClient.downloadMedia` can use later
 * (the store keeps it only for media messages).
 */
export interface IncomingMessage extends StoredMessage {
  raw: unknown | null;
}

export interface StoredChat {
  jid: string;
  name: string | null;
  isGroup: boolean;
  lastMessageAt: number | null;
  unreadCount: number | null;
}

export interface StoredContact {
  jid: string;
  /** Name from the phone address book. */
  name: string | null;
  /** Name the person chose for themselves (push name). */
  pushName: string | null;
  /** Digits only, no plus sign, when known. */
  phone: string | null;
  /** Alternate JID (a phone JID for a LID and the other way round) when known. */
  altJid: string | null;
}

export interface GroupParticipant {
  jid: string;
  isAdmin: boolean;
  isSuperAdmin: boolean;
}

export interface GroupInfo {
  jid: string;
  subject: string;
  description: string | null;
  ownerJid: string | null;
  createdAt: number | null;
  participants: GroupParticipant[];
}

export type ConnectionState =
  | 'idle' // not started
  | 'connecting'
  | 'awaiting_qr' // a QR is available in `qr`
  | 'open' // linked and connected
  | 'reconnecting'
  | 'logged_out'; // the session was revoked: link again

export interface ConnectionStatus {
  state: ConnectionState;
  /** Raw QR payload (render with the `qrcode` package), only in `awaiting_qr`. */
  qr: string | null;
  /** The linked account, when `open`. */
  me: { jid: string; name: string | null } | null;
  /** Human readable reason for the last disconnect, if any. */
  lastDisconnect: string | null;
}

export interface SentMessage {
  id: string;
  chatJid: string;
  timestamp: number;
}

export interface SendFileInput {
  data: Buffer;
  fileName: string;
  mimeType: string;
  caption?: string;
  /** Send as a voice note (push-to-talk). `data` must be Ogg/Opus. */
  asVoice?: boolean;
}

export interface WhatsAppEvents {
  status: (status: ConnectionStatus) => void;
  message: (message: IncomingMessage) => void;
  chats: (chats: StoredChat[]) => void;
  contacts: (contacts: StoredContact[]) => void;
}

/**
 * The only door to WhatsApp. `BaileysClient` is the real implementation,
 * `FakeWhatsAppClient` the simulated one used by tests and demos.
 */
export interface WhatsAppClient {
  start(): Promise<void>;
  /** Close the socket but keep the session on disk. */
  stop(): Promise<void>;
  /** Revoke the linked device and wipe the session. */
  logout(): Promise<void>;
  status(): ConnectionStatus;
  on<E extends keyof WhatsAppEvents>(event: E, handler: WhatsAppEvents[E]): void;
  off<E extends keyof WhatsAppEvents>(event: E, handler: WhatsAppEvents[E]): void;
  /** Resolve a phone number or JID to a sendable JID, or null if not on WhatsApp. */
  resolveJid(phoneOrJid: string): Promise<string | null>;
  sendText(chatJid: string, text: string, opts?: { replyToId?: string }): Promise<SentMessage>;
  sendFile(chatJid: string, input: SendFileInput): Promise<SentMessage>;
  /** Download and decrypt the media of a message, using its stored `raw` blob. */
  downloadMedia(raw: unknown): Promise<Buffer>;
  listGroups(): Promise<GroupInfo[]>;
  getGroup(jid: string): Promise<GroupInfo | null>;
  markRead(chatJid: string, messageIds: string[]): Promise<void>;
}

/** Filters shared by the store queries. */
export interface MessageQuery {
  chatJid?: string;
  /** Only messages strictly before this timestamp (pagination cursor, going back). */
  before?: number;
  /** Only messages strictly after this timestamp. */
  after?: number;
  senderJid?: string;
  fromMe?: boolean;
  types?: MessageType[];
  limit?: number;
  /** Newest first when true (default). */
  newestFirst?: boolean;
}

export interface SearchHit {
  message: StoredMessage;
  chatName: string | null;
  /** Snippet with matches wrapped in `[` `]`. */
  snippet: string;
}

/** Local persistence. Synchronous (node:sqlite). */
export interface MessageStore {
  upsertChats(chats: StoredChat[]): void;
  upsertContacts(contacts: StoredContact[]): void;
  /** Insert or update; returns true when the message was new. Stores `raw` only for media. */
  saveMessage(message: IncomingMessage): boolean;
  /** Chats sorted by last activity, optional name/JID search and group filter. */
  listChats(opts?: { query?: string; groupsOnly?: boolean; limit?: number; offset?: number }): StoredChat[];
  getChat(jid: string): StoredChat | null;
  /** Match on name, push name, phone digits or JID. */
  searchContacts(query: string, limit?: number): StoredContact[];
  getContact(jid: string): StoredContact | null;
  /** Find the direct chat for a phone number or JID, resolving LID/phone aliases. */
  findDirectChat(phoneOrJid: string): StoredChat | null;
  listMessages(query: MessageQuery): StoredMessage[];
  getMessage(chatJid: string, id: string): StoredMessage | null;
  /** `before` messages preceding and `after` following the target, in chronological order. */
  getMessageContext(chatJid: string, id: string, before: number, after: number): StoredMessage[];
  /** Full-text search (FTS5) over message text. */
  searchMessages(query: string, opts?: { chatJid?: string; limit?: number; offset?: number }): SearchHit[];
  getRaw(chatJid: string, id: string): unknown | null;
  countMessages(): number;
  countChats(): number;
  close(): void;
}

/** Runtime configuration, resolved once in `config.ts`. */
export interface Config {
  dataDir: string;
  readOnly: boolean;
  /** Directory `send_file` may read from. Null = path sending disabled (base64 only). */
  sendDir: string | null;
  maxSendsPerMinute: number;
  /** Public HTTPS base URL used as OAuth issuer in HTTP mode. */
  publicUrl: string | null;
  host: string;
  port: number;
  /** Where downloaded media is written. */
  mediaDir: string;
  ownerToken: string | null;
  /** Use the simulated WhatsApp layer (tests and demos). */
  fake: boolean;
}
