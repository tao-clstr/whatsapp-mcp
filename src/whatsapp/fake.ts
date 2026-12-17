/**
 * Simulated WhatsApp layer for tests and demos. It never touches the network
 * and never needs a linked account: it serves a built-in set of fictional
 * conversations (names and numbers from the reserved 555 range) and records
 * what would have been sent.
 */
import type {
  ConnectionStatus,
  GroupInfo,
  IncomingMessage,
  MediaInfo,
  MessageType,
  SendFileInput,
  SentMessage,
  StoredChat,
  StoredContact,
  WhatsAppClient,
  WhatsAppEvents,
} from '../types.js';

const BASE_TIME = Date.UTC(2025, 0, 15, 9, 0, 0);
const MINUTE = 60_000;

/** A valid 1x1 PNG. */
export const DEMO_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function buildPdf(): Buffer {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    (() => {
      const stream = 'BT /F1 14 Tf 20 50 Td (Atlas kickoff notes) Tj ET';
      return `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
    })(),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) out += `${String(off).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

/** A minimal one-page PDF. */
export const DEMO_PDF = buildPdf();

/** Placeholder bytes that start like an Ogg/Opus stream (not playable audio). */
export const DEMO_OGG = Buffer.concat([
  Buffer.from('OggS', 'latin1'),
  Buffer.alloc(24),
  Buffer.from('OpusHead', 'latin1'),
  Buffer.alloc(11),
]);

export const DEMO_ME_JID = '12025550100@s.whatsapp.net';
export const DEMO_ME_NAME = 'Demo User';

const ALICE = '12025550101@s.whatsapp.net';
const BEN = '12025550102@s.whatsapp.net';
const CHLOE = '12025550103@s.whatsapp.net';
const DAVID = '12025550104@s.whatsapp.net';
const HIKE = '120363000000000001@g.us';
const ATLAS = '120363000000000002@g.us';

export const DEMO_CONTACTS: StoredContact[] = [
  { jid: ALICE, name: 'Alice Moreau', pushName: 'Alice', phone: '12025550101', altJid: '100000000000101@lid' },
  { jid: BEN, name: 'Ben Carter', pushName: 'Ben C', phone: '12025550102', altJid: null },
  { jid: CHLOE, name: null, pushName: 'Chloe D', phone: '12025550103', altJid: null },
  { jid: DAVID, name: 'David Okafor', pushName: 'Dave', phone: '12025550104', altJid: null },
];

export const DEMO_GROUPS: GroupInfo[] = [
  {
    jid: HIKE,
    subject: 'Weekend Hike',
    description: 'Trails, carpools and snacks.',
    ownerJid: ALICE,
    createdAt: BASE_TIME - 90 * 24 * 60 * MINUTE,
    participants: [
      { jid: DEMO_ME_JID, isAdmin: false, isSuperAdmin: false },
      { jid: ALICE, isAdmin: true, isSuperAdmin: true },
      { jid: BEN, isAdmin: false, isSuperAdmin: false },
      { jid: CHLOE, isAdmin: false, isSuperAdmin: false },
    ],
  },
  {
    jid: ATLAS,
    subject: 'Project Atlas',
    description: null,
    ownerJid: DEMO_ME_JID,
    createdAt: BASE_TIME - 30 * 24 * 60 * MINUTE,
    participants: [
      { jid: DEMO_ME_JID, isAdmin: true, isSuperAdmin: true },
      { jid: BEN, isAdmin: true, isSuperAdmin: false },
      { jid: DAVID, isAdmin: false, isSuperAdmin: false },
    ],
  },
];

interface MessageSpec {
  id: string;
  chat: string;
  from: string | null; // null = me
  minute: number;
  text?: string;
  type?: MessageType;
  replyTo?: string;
  media?: Partial<MediaInfo>;
}

const NAME_BY_JID = new Map<string, string>([
  [DEMO_ME_JID, DEMO_ME_NAME],
  [ALICE, 'Alice Moreau'],
  [BEN, 'Ben Carter'],
  [CHLOE, 'Chloe D'],
  [DAVID, 'David Okafor'],
]);

const SPECS: MessageSpec[] = [
  // Alice, direct
  { id: 'D001', chat: ALICE, from: ALICE, minute: 0, text: 'Hey! Are we still on for coffee on Friday?' },
  { id: 'D002', chat: ALICE, from: null, minute: 3, text: 'Yes! Same place at 10?' },
  { id: 'D003', chat: ALICE, from: ALICE, minute: 5, text: 'Perfect. I will bring the book I told you about.', replyTo: 'D002' },
  { id: 'D004', chat: ALICE, from: ALICE, minute: 6, type: 'voice', media: { mimeType: 'audio/ogg; codecs=opus', seconds: 14, size: DEMO_OGG.length } },
  { id: 'D005', chat: ALICE, from: null, minute: 9, text: 'Ha, that voice note made my day.' },
  { id: 'D006', chat: ALICE, from: ALICE, minute: 10, text: 'Also, can you send me the invoice template?' },
  { id: 'D007', chat: ALICE, from: null, minute: 14, text: 'Sending it tonight.' },
  // Ben, direct
  { id: 'D008', chat: BEN, from: BEN, minute: 60, text: 'Did you see the match last night?' },
  { id: 'D009', chat: BEN, from: null, minute: 62, text: 'Missed it. Who won?' },
  { id: 'D010', chat: BEN, from: BEN, minute: 63, text: 'Two nil. Unbelievable second half.' },
  { id: 'D011', chat: BEN, from: null, minute: 70, text: 'Next one is on me, pizza and a screen.' },
  { id: 'D012', chat: BEN, from: BEN, minute: 71, text: 'Deal.' },
  // Chloe, direct (no address-book name)
  { id: 'D013', chat: CHLOE, from: CHLOE, minute: 120, text: 'Hi, this is Chloe from the design meetup.' },
  { id: 'D014', chat: CHLOE, from: null, minute: 125, text: 'Hi Chloe, nice to meet you!' },
  { id: 'D015', chat: CHLOE, from: CHLOE, minute: 126, text: 'Here is the portfolio link: https://example.com/chloe' },
  { id: 'D016', chat: CHLOE, from: null, minute: 130, text: 'Great work, especially the poster series.' },
  // David, direct
  { id: 'D017', chat: DAVID, from: DAVID, minute: 180, text: 'Reminder: rent is due on the 1st.' },
  { id: 'D018', chat: DAVID, from: null, minute: 185, text: 'Paid this morning.' },
  { id: 'D019', chat: DAVID, from: DAVID, minute: 186, text: 'Thanks!' },
  { id: 'D020', chat: DAVID, from: null, minute: 200, type: 'location', text: 'Location: Central Park, New York (40.7829, -73.9654)' },
  // Weekend Hike, group
  { id: 'D021', chat: HIKE, from: ALICE, minute: 240, text: 'Trailhead meeting point is the north parking lot.' },
  { id: 'D022', chat: HIKE, from: BEN, minute: 242, text: 'I can drive, two seats free.' },
  { id: 'D023', chat: HIKE, from: CHLOE, minute: 244, text: 'I will take one seat, thanks Ben.' },
  { id: 'D024', chat: HIKE, from: null, minute: 250, text: 'Bringing water and trail mix for everyone.' },
  { id: 'D025', chat: HIKE, from: ALICE, minute: 255, type: 'image', text: 'The view from last time', media: { mimeType: 'image/png', size: DEMO_PNG.length } },
  { id: 'D026', chat: HIKE, from: BEN, minute: 258, text: 'Wow, we need to go back.', replyTo: 'D025' },
  { id: 'D027', chat: HIKE, from: CHLOE, minute: 260, text: 'Weather says clear skies all weekend.' },
  { id: 'D028', chat: HIKE, from: ALICE, minute: 262, text: 'Meet at 7:30 sharp.' },
  { id: 'D029', chat: HIKE, from: null, minute: 265, text: 'Confirmed.' },
  { id: 'D030', chat: HIKE, from: BEN, minute: 266, type: 'reaction', text: '\u{1F44D}', replyTo: 'D028' },
  // Project Atlas, group
  { id: 'D031', chat: ATLAS, from: BEN, minute: 300, text: 'Kickoff notes are ready.' },
  { id: 'D032', chat: ATLAS, from: BEN, minute: 301, type: 'document', text: 'Atlas kickoff notes', media: { mimeType: 'application/pdf', fileName: 'atlas-kickoff.pdf', size: DEMO_PDF.length } },
  { id: 'D033', chat: ATLAS, from: DAVID, minute: 305, text: 'Thanks Ben, reading now.' },
  { id: 'D034', chat: ATLAS, from: null, minute: 310, text: 'Milestone one is due in two weeks.' },
  { id: 'D035', chat: ATLAS, from: DAVID, minute: 312, text: 'I can take the data import task.' },
  { id: 'D036', chat: ATLAS, from: BEN, minute: 315, text: 'I will handle the API docs.' },
  { id: 'D037', chat: ATLAS, from: null, minute: 320, text: 'Great. Weekly sync on Tuesday at 4 pm.' },
  { id: 'D038', chat: ATLAS, from: DAVID, minute: 321, text: 'Works for me.' },
  { id: 'D039', chat: ATLAS, from: BEN, minute: 322, text: 'Same.', replyTo: 'D037' },
  { id: 'D040', chat: ATLAS, from: null, minute: 330, text: 'Perfect, invite going out now.' },
];

const MEDIA_TYPES = new Set<MessageType>(['image', 'video', 'audio', 'voice', 'document', 'sticker']);

function buildMessage(spec: MessageSpec): IncomingMessage {
  const type: MessageType = spec.type ?? 'text';
  const isMedia = MEDIA_TYPES.has(type);
  const senderJid = spec.from ?? DEMO_ME_JID;
  return {
    id: spec.id,
    chatJid: spec.chat,
    senderJid,
    senderName: NAME_BY_JID.get(senderJid) ?? null,
    fromMe: spec.from === null,
    timestamp: BASE_TIME + spec.minute * MINUTE,
    type,
    text: spec.text ?? null,
    replyToId: spec.replyTo ?? null,
    media: isMedia
      ? {
          mimeType: spec.media?.mimeType ?? null,
          fileName: spec.media?.fileName ?? null,
          size: spec.media?.size ?? null,
          seconds: spec.media?.seconds ?? null,
        }
      : null,
    raw: isMedia ? { fakeMedia: spec.id } : null,
  };
}

export const DEMO_MESSAGES: IncomingMessage[] = SPECS.map(buildMessage);

export const DEMO_CHATS: StoredChat[] = [ALICE, BEN, CHLOE, DAVID, HIKE, ATLAS].map((jid) => {
  const messages = DEMO_MESSAGES.filter((m) => m.chatJid === jid);
  const last = messages[messages.length - 1];
  const group = DEMO_GROUPS.find((g) => g.jid === jid);
  const contact = DEMO_CONTACTS.find((c) => c.jid === jid);
  return {
    jid,
    name: group?.subject ?? contact?.name ?? contact?.pushName ?? null,
    isGroup: group !== undefined,
    lastMessageAt: last?.timestamp ?? null,
    unreadCount: jid === HIKE ? 3 : 0,
  };
});

export interface SentRecord {
  kind: 'text' | 'file';
  chatJid: string;
  id: string;
  timestamp: number;
  text?: string;
  replyToId?: string;
  file?: SendFileInput;
}

export interface FakeOptions {
  /** Load the demo data when `start()` is called. */
  seed?: boolean;
  /** Clock used for sent messages. Defaults to `Date.now`. */
  now?: () => number;
}

type Handlers = { [E in keyof WhatsAppEvents]: Set<WhatsAppEvents[E]> };

export class FakeWhatsAppClient implements WhatsAppClient {
  /** Everything that `sendText` and `sendFile` accepted, in order. */
  readonly sent: SentRecord[] = [];
  /** Message ids passed to `markRead`, per chat. */
  readonly read: { chatJid: string; messageIds: string[] }[] = [];

  private current: ConnectionStatus = { state: 'idle', qr: null, me: null, lastDisconnect: null };
  private readonly handlers: Handlers = {
    status: new Set(),
    message: new Set(),
    chats: new Set(),
    contacts: new Set(),
  };
  private readonly known = new Set<string>();
  private readonly sentData = new Map<string, Buffer>();
  private counter = 0;
  private readonly now: () => number;
  private readonly seedOnStart: boolean;

  constructor(opts: FakeOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.seedOnStart = opts.seed ?? false;
  }

  async start(): Promise<void> {
    this.setStatus({ state: 'connecting', qr: null, me: null, lastDisconnect: null });
    this.setStatus({ state: 'open', qr: null, me: { jid: DEMO_ME_JID, name: DEMO_ME_NAME }, lastDisconnect: null });
    if (this.seedOnStart) this.seedDemoData();
  }

  async stop(): Promise<void> {
    this.setStatus({ state: 'idle', qr: null, me: null, lastDisconnect: null });
  }

  async logout(): Promise<void> {
    this.simulateLogout();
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

  /** Emit the demo chats, contacts and messages, oldest first. */
  seedDemoData(): void {
    for (const chat of DEMO_CHATS) this.known.add(chat.jid);
    for (const contact of DEMO_CONTACTS) this.known.add(contact.jid);
    this.emit('contacts', DEMO_CONTACTS.map((c) => ({ ...c })));
    this.emit('chats', DEMO_CHATS.map((c) => ({ ...c })));
    for (const message of DEMO_MESSAGES) this.emit('message', { ...message });
  }

  simulateIncoming(message: IncomingMessage): void {
    this.known.add(message.chatJid);
    this.emit('message', message);
  }

  simulateStatus(status: ConnectionStatus): void {
    this.setStatus(status);
  }

  simulateLogout(): void {
    this.setStatus({
      state: 'logged_out',
      qr: null,
      me: null,
      lastDisconnect: 'Logged out from the phone. Link the device again.',
    });
  }

  async resolveJid(phoneOrJid: string): Promise<string | null> {
    const input = phoneOrJid.trim();
    if (input.includes('@')) return this.isKnown(input) ? input : null;
    if (!/^\+?[\d\s\-()]+$/.test(input)) return null;
    const digits = input.replace(/\D/g, '');
    if (digits.length < 6) return null;
    const jid = `${digits}@s.whatsapp.net`;
    return this.isKnown(jid) ? jid : null;
  }

  async sendText(chatJid: string, text: string, opts?: { replyToId?: string }): Promise<SentMessage> {
    const jid = await this.requireTarget(chatJid);
    const sent = this.record('text', jid, { text, replyToId: opts?.replyToId });
    this.emit('message', {
      id: sent.id,
      chatJid: jid,
      senderJid: DEMO_ME_JID,
      senderName: DEMO_ME_NAME,
      fromMe: true,
      timestamp: sent.timestamp,
      type: 'text',
      text,
      replyToId: opts?.replyToId ?? null,
      media: null,
      raw: null,
    });
    return { id: sent.id, chatJid: jid, timestamp: sent.timestamp };
  }

  async sendFile(chatJid: string, input: SendFileInput): Promise<SentMessage> {
    const jid = await this.requireTarget(chatJid);
    const sent = this.record('file', jid, { file: input, text: input.caption });
    this.sentData.set(sent.id, input.data);
    const type = fileType(input);
    this.emit('message', {
      id: sent.id,
      chatJid: jid,
      senderJid: DEMO_ME_JID,
      senderName: DEMO_ME_NAME,
      fromMe: true,
      timestamp: sent.timestamp,
      type,
      text: input.caption ?? null,
      replyToId: null,
      media: {
        mimeType: input.asVoice ? 'audio/ogg; codecs=opus' : input.mimeType,
        fileName: type === 'document' ? input.fileName : null,
        size: input.data.length,
        seconds: null,
      },
      raw: { fakeMedia: sent.id },
    });
    return { id: sent.id, chatJid: jid, timestamp: sent.timestamp };
  }

  async downloadMedia(raw: unknown): Promise<Buffer> {
    const id = (raw as { fakeMedia?: unknown } | null)?.fakeMedia;
    if (typeof id !== 'string') throw new Error('Unrecognised media reference.');
    const own = this.sentData.get(id);
    if (own) return own;
    const message = DEMO_MESSAGES.find((m) => m.id === id);
    if (!message) throw new Error(`No media for message ${id}.`);
    if (message.type === 'image') return DEMO_PNG;
    if (message.type === 'document') return DEMO_PDF;
    if (message.type === 'voice' || message.type === 'audio') return DEMO_OGG;
    return Buffer.from(`demo media ${id}`, 'utf8');
  }

  async listGroups(): Promise<GroupInfo[]> {
    return DEMO_GROUPS.map((g) => structuredClone(g));
  }

  async getGroup(jid: string): Promise<GroupInfo | null> {
    const group = DEMO_GROUPS.find((g) => g.jid === jid);
    return group ? structuredClone(group) : null;
  }

  async markRead(chatJid: string, messageIds: string[]): Promise<void> {
    this.read.push({ chatJid, messageIds: [...messageIds] });
  }

  private isKnown(jid: string): boolean {
    return (
      this.known.has(jid) ||
      DEMO_CHATS.some((c) => c.jid === jid) ||
      DEMO_CONTACTS.some((c) => c.jid === jid)
    );
  }

  private async requireTarget(chatJid: string): Promise<string> {
    if (this.current.state !== 'open') throw new Error('WhatsApp is not connected.');
    const jid = await this.resolveJid(chatJid);
    if (!jid) throw new Error(`Unknown recipient: ${chatJid}`);
    return jid;
  }

  private record(
    kind: SentRecord['kind'],
    chatJid: string,
    extra: Pick<SentRecord, 'text' | 'replyToId' | 'file'>,
  ): SentRecord {
    this.counter += 1;
    const entry: SentRecord = {
      kind,
      chatJid,
      id: `FAKE${String(this.counter).padStart(4, '0')}`,
      timestamp: this.now(),
      ...extra,
    };
    this.sent.push(entry);
    return entry;
  }

  private setStatus(status: ConnectionStatus): void {
    this.current = { ...status };
    this.emit('status', this.status());
  }

  private emit<E extends keyof WhatsAppEvents>(event: E, ...args: Parameters<WhatsAppEvents[E]>): void {
    for (const handler of [...this.handlers[event]]) {
      (handler as (...a: Parameters<WhatsAppEvents[E]>) => void)(...args);
    }
  }
}

function fileType(input: SendFileInput): MessageType {
  if (input.asVoice) return 'voice';
  if (input.mimeType.startsWith('image/')) return 'image';
  if (input.mimeType.startsWith('video/')) return 'video';
  if (input.mimeType.startsWith('audio/')) return 'audio';
  return 'document';
}
