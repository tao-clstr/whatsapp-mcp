/**
 * Pure converters from Baileys structures to the shared storage types.
 * Nothing here touches the network or a socket, so everything is testable
 * with hand-written protos.
 */
import { BufferJSON, normalizeMessageContent } from 'baileys';
import type { Chat, Contact, GroupMetadata, WAMessage } from 'baileys';
import type {
  GroupInfo,
  IncomingMessage,
  MediaInfo,
  MessageType,
  StoredChat,
  StoredContact,
} from '../types.js';

export interface NormalizeContext {
  /** JID of the linked account (phone or LID form). */
  meJid?: string | null;
  /** Phone JID known for a LID, from the session's LID mapping. */
  pnForLid?: (lid: string) => string | null | undefined;
  /** Best display name known for a JID. */
  nameFor?: (jid: string) => string | null | undefined;
}

const PHONE_SERVER = 's.whatsapp.net';

export function isLidJid(jid: string): boolean {
  return jid.endsWith('@lid');
}

export function isGroupJid(jid: string): boolean {
  return jid.endsWith('@g.us');
}

export function isPhoneJid(jid: string): boolean {
  return jid.endsWith(`@${PHONE_SERVER}`);
}

/** Strip the device and agent suffix: `123:7@s.whatsapp.net` becomes `123@s.whatsapp.net`. */
export function normalizeJid(jid: string): string {
  const at = jid.indexOf('@');
  if (at < 0) return jid;
  const user = jid.slice(0, at).replace(/[:_].*$/, '');
  return `${user}${jid.slice(at)}`;
}

/** Digits of a phone JID, or null for anything else. */
export function phoneFromJid(jid: string): string | null {
  if (!isPhoneJid(jid)) return null;
  const digits = jid.slice(0, jid.indexOf('@')).replace(/\D/g, '');
  return digits.length > 0 ? digits : null;
}

/**
 * One stable JID per person: the phone JID when it is known, the LID otherwise.
 * Keeping a single form avoids two chats for the same contact.
 */
export function canonicalJid(
  jid: string,
  alt: string | null | undefined,
  ctx: NormalizeContext = {},
): string {
  const j = normalizeJid(jid);
  if (!isLidJid(j)) return j;
  if (alt) {
    const a = normalizeJid(alt);
    if (isPhoneJid(a)) return a;
  }
  return ctx.pnForLid?.(j) ?? j;
}

/** Numbers come as numbers, strings, or protobuf Long objects. */
export function toNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const n = Number(value);
    return Number.isFinite(n) && value.trim() !== '' ? n : null;
  }
  if (typeof value === 'object') {
    const v = value as { toNumber?: () => number; low?: number; high?: number };
    if (typeof v.toNumber === 'function') return v.toNumber();
    if (typeof v.low === 'number' && typeof v.high === 'number') {
      return (v.low >>> 0) + v.high * 4294967296;
    }
  }
  return null;
}

type Content = Record<string, unknown>;

interface ContextInfoLike {
  stanzaId?: string | null;
}

function obj(value: unknown): Content | null {
  return value !== null && typeof value === 'object' ? (value as Content) : null;
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

const MESSAGE_EDIT = 14;

function isEditProtocol(proto: Content): boolean {
  return proto.type === MESSAGE_EDIT || proto.type === 'MESSAGE_EDIT';
}

function joinLines(parts: (string | null | undefined)[]): string | null {
  const lines = parts.filter((p): p is string => typeof p === 'string' && p.length > 0);
  return lines.length > 0 ? lines.join('\n') : null;
}

function bulletList(items: string[]): string | null {
  return items.length > 0 ? items.map((i) => `- ${i}`).join('\n') : null;
}

function buttonsText(content: Content): string | null {
  const buttons = Array.isArray(content.buttons) ? (content.buttons as Content[]) : [];
  const labels = buttons
    .map((b) => str(obj(b.buttonText)?.displayText))
    .filter((l): l is string => l !== null);
  return joinLines([str(content.contentText), bulletList(labels), str(content.footerText)]);
}

function listText(content: Content): string | null {
  const sections = Array.isArray(content.sections) ? (content.sections as Content[]) : [];
  const rows: string[] = [];
  for (const section of sections) {
    const sectionRows = Array.isArray(section.rows) ? (section.rows as Content[]) : [];
    for (const row of sectionRows) {
      const title = str(row.title);
      if (title) rows.push(title);
    }
  }
  return joinLines([
    str(content.title),
    str(content.description),
    bulletList(rows),
    str(content.footerText),
  ]);
}

function templateText(content: Content): string | null {
  const hydrated =
    obj(content.hydratedTemplate) ?? obj(content.hydratedFourRowTemplate) ?? obj(content.fourRowTemplate);
  if (!hydrated) return null;
  const buttons = Array.isArray(hydrated.hydratedButtons) ? (hydrated.hydratedButtons as Content[]) : [];
  const labels = buttons
    .map((b) => {
      const inner = obj(b.quickReplyButton) ?? obj(b.urlButton) ?? obj(b.callButton);
      return str(inner?.displayText);
    })
    .filter((l): l is string => l !== null);
  return joinLines([
    str(hydrated.hydratedTitleText),
    str(hydrated.hydratedContentText),
    bulletList(labels),
    str(hydrated.hydratedFooterText),
  ]);
}

function interactiveText(content: Content): string | null {
  const header = obj(content.header);
  const body = obj(content.body);
  const footer = obj(content.footer);
  const nativeFlow = obj(content.nativeFlowMessage);
  const buttons = Array.isArray(nativeFlow?.buttons) ? (nativeFlow.buttons as Content[]) : [];
  const labels: string[] = [];
  for (const b of buttons) {
    const params = str(b.buttonParamsJson);
    let label: string | null = null;
    if (params) {
      try {
        const parsed = JSON.parse(params) as Content;
        label = str(parsed.display_text) ?? str(parsed.title);
      } catch {
        label = null;
      }
    }
    labels.push(label ?? str(b.name) ?? 'button');
  }
  return joinLines([str(header?.title), str(body?.text), bulletList(labels), str(footer?.text)]);
}

function interactiveResponseText(content: Content): string | null {
  const body = obj(content.body);
  const native = obj(content.nativeFlowResponseMessage);
  let chosen: string | null = null;
  const params = str(native?.paramsJson);
  if (params) {
    try {
      const parsed = JSON.parse(params) as Content;
      chosen = str(parsed.title) ?? str(parsed.id);
    } catch {
      chosen = null;
    }
  }
  return str(body?.text) ?? chosen;
}

function pollText(content: Content): string | null {
  const options = Array.isArray(content.options) ? (content.options as Content[]) : [];
  const names = options.map((o) => str(o.optionName)).filter((n): n is string => n !== null);
  const title = str(content.name);
  return title ? joinLines([`Poll: ${title}`, bulletList(names)]) : null;
}

function locationText(content: Content): string | null {
  const name = str(content.name);
  const address = str(content.address);
  const lat = toNumber(content.degreesLatitude);
  const lon = toNumber(content.degreesLongitude);
  const coords = lat !== null && lon !== null ? `(${lat}, ${lon})` : null;
  const label = [name, address].filter(Boolean).join(', ');
  const parts = [label, coords].filter(Boolean).join(' ');
  return `Location${parts ? `: ${parts}` : ''}`;
}

function contactText(content: Content): string {
  const name = str(content.displayName);
  return `Contact${name ? `: ${name}` : ''}`;
}

function contactsText(content: Content): string {
  const list = Array.isArray(content.contacts) ? (content.contacts as Content[]) : [];
  const names = list.map((c) => str(c.displayName)).filter((n): n is string => n !== null);
  const label = names.length > 0 ? names.join(', ') : str(content.displayName);
  return `Contacts${label ? `: ${label}` : ''}`;
}

interface Extracted {
  type: MessageType;
  text: string | null;
  media: MediaInfo | null;
  contextInfo: ContextInfoLike | null;
  isMedia: boolean;
}

function mediaInfo(content: Content, withName: boolean): MediaInfo {
  return {
    mimeType: str(content.mimetype),
    fileName: withName ? str(content.fileName) : null,
    size: toNumber(content.fileLength),
    seconds: toNumber(content.seconds),
  };
}

function extract(content: Content): Extracted {
  const ctx = (c: Content | null): ContextInfoLike | null => obj(c?.contextInfo) as ContextInfoLike | null;
  const plain = (type: MessageType, text: string | null, c: Content | null = null): Extracted => ({
    type,
    text,
    media: null,
    contextInfo: ctx(c),
    isMedia: false,
  });

  if (typeof content.conversation === 'string') return plain('text', str(content.conversation));
  const ext = obj(content.extendedTextMessage);
  if (ext) return plain('text', str(ext.text), ext);

  const image = obj(content.imageMessage);
  if (image) {
    return { type: 'image', text: str(image.caption), media: mediaInfo(image, false), contextInfo: ctx(image), isMedia: true };
  }
  const video = obj(content.videoMessage) ?? obj(content.ptvMessage);
  if (video) {
    return { type: 'video', text: str(video.caption), media: mediaInfo(video, false), contextInfo: ctx(video), isMedia: true };
  }
  const document = obj(content.documentMessage);
  if (document) {
    return {
      type: 'document',
      text: str(document.caption),
      media: mediaInfo(document, true),
      contextInfo: ctx(document),
      isMedia: true,
    };
  }
  const audio = obj(content.audioMessage);
  if (audio) {
    return {
      type: audio.ptt === true ? 'voice' : 'audio',
      text: null,
      media: mediaInfo(audio, false),
      contextInfo: ctx(audio),
      isMedia: true,
    };
  }
  const sticker = obj(content.stickerMessage);
  if (sticker) {
    return { type: 'sticker', text: null, media: mediaInfo(sticker, false), contextInfo: ctx(sticker), isMedia: true };
  }

  const location = obj(content.locationMessage) ?? obj(content.liveLocationMessage);
  if (location) return plain('location', locationText(location), location);
  const contact = obj(content.contactMessage);
  if (contact) return plain('contact', contactText(contact), contact);
  const contacts = obj(content.contactsArrayMessage);
  if (contacts) return plain('contact', contactsText(contacts), contacts);

  const reaction = obj(content.reactionMessage);
  if (reaction) {
    return {
      type: 'reaction',
      text: str(reaction.text),
      media: null,
      contextInfo: { stanzaId: str(obj(reaction.key)?.id) },
      isMedia: false,
    };
  }

  const buttons = obj(content.buttonsMessage);
  if (buttons) return plain('text', buttonsText(buttons), buttons);
  const buttonsResponse = obj(content.buttonsResponseMessage);
  if (buttonsResponse) {
    return plain('text', str(buttonsResponse.selectedDisplayText) ?? str(buttonsResponse.selectedButtonId), buttonsResponse);
  }
  const list = obj(content.listMessage);
  if (list) return plain('text', listText(list), list);
  const listResponse = obj(content.listResponseMessage);
  if (listResponse) {
    return plain('text', joinLines([str(listResponse.title), str(listResponse.description)]), listResponse);
  }
  const template = obj(content.templateMessage);
  if (template) return plain('text', templateText(template), template);
  const templateReply = obj(content.templateButtonReplyMessage);
  if (templateReply) {
    return plain('text', str(templateReply.selectedDisplayText) ?? str(templateReply.selectedId), templateReply);
  }
  const interactive = obj(content.interactiveMessage);
  if (interactive) return plain('text', interactiveText(interactive), interactive);
  const interactiveResponse = obj(content.interactiveResponseMessage);
  if (interactiveResponse) {
    return plain('text', interactiveResponseText(interactiveResponse), interactiveResponse);
  }
  const poll =
    obj(content.pollCreationMessage) ?? obj(content.pollCreationMessageV2) ?? obj(content.pollCreationMessageV3);
  if (poll) return plain('other', pollText(poll), poll);

  return plain('other', null);
}

function serializeRaw(message: WAMessage): unknown {
  return JSON.parse(JSON.stringify(message, BufferJSON.replacer)) as unknown;
}

/**
 * Convert a Baileys message to the shape the store keeps. Returns null for
 * what is not a conversation message: status updates, protocol messages
 * (revokes, history notices, key sharing) and messages without an id or chat.
 */
export function normalizeMessage(wa: WAMessage, ctx: NormalizeContext = {}): IncomingMessage | null {
  const key = wa.key;
  const remote = key?.remoteJid;
  let id = key?.id;
  if (!remote || !id) return null;
  if (remote === 'status@broadcast') return null;

  let content = obj(normalizeMessageContent(wa.message ?? undefined));
  if (!content) return null;

  const protocol = obj(content.protocolMessage);
  if (protocol) {
    const edited = obj(protocol.editedMessage);
    const originalId = str(obj(protocol.key)?.id);
    if (!isEditProtocol(protocol) || !edited || !originalId) return null;
    id = originalId;
    content = obj(normalizeMessageContent(edited as never)) ?? edited;
  }

  const extracted = extract(content);
  const chatJid = canonicalJid(remote, key.remoteJidAlt, ctx);
  const fromMe = key.fromMe === true;
  const meJid = ctx.meJid ? normalizeJid(ctx.meJid) : null;

  let senderJid: string | null;
  if (isGroupJid(chatJid)) {
    senderJid = key.participant
      ? canonicalJid(key.participant, key.participantAlt, ctx)
      : fromMe
        ? meJid
        : null;
  } else {
    senderJid = fromMe ? meJid : chatJid;
  }

  const pushName = !fromMe ? str(wa.pushName) : null;
  const senderName = (senderJid ? ctx.nameFor?.(senderJid) : null) ?? pushName ?? null;
  const seconds = toNumber(wa.messageTimestamp);

  return {
    id,
    chatJid,
    senderJid,
    senderName,
    fromMe,
    timestamp: (seconds ?? Math.floor(Date.now() / 1000)) * 1000,
    type: extracted.type,
    text: extracted.text,
    replyToId: str(extracted.contextInfo?.stanzaId),
    media: extracted.media,
    raw: extracted.isMedia ? serializeRaw(wa) : null,
  };
}

export function normalizeChat(chat: Chat, ctx: NormalizeContext = {}): StoredChat | null {
  if (!chat.id || chat.id === 'status@broadcast' || chat.id.endsWith('@newsletter')) return null;
  const jid = canonicalJid(chat.id, chat.pnJid, ctx);
  const seconds = toNumber(chat.conversationTimestamp) ?? toNumber(chat.lastMessageRecvTimestamp);
  const name = str(chat.name) ?? str(chat.displayName) ?? str(chat.username);
  return {
    jid,
    name,
    isGroup: isGroupJid(jid),
    lastMessageAt: seconds !== null && seconds > 0 ? seconds * 1000 : null,
    unreadCount: toNumber(chat.unreadCount),
  };
}

export function normalizeContact(contact: Contact, ctx: NormalizeContext = {}): StoredContact | null {
  if (!contact.id || contact.id === 'status@broadcast' || isGroupJid(contact.id)) return null;
  const rawId = normalizeJid(contact.id);
  const alt = contact.phoneNumber ?? contact.lid ?? null;
  const jid = canonicalJid(rawId, contact.phoneNumber, ctx);
  let altJid: string | null = null;
  if (alt) {
    const normalizedAlt = normalizeJid(alt);
    if (normalizedAlt !== jid) altJid = normalizedAlt;
  }
  if (!altJid && jid !== rawId) altJid = rawId;
  if (!altJid && contact.lid) {
    const lid = normalizeJid(contact.lid);
    if (lid !== jid) altJid = lid;
  }
  return {
    jid,
    name: str(contact.name),
    pushName: str(contact.notify),
    phone: phoneFromJid(jid) ?? (altJid ? phoneFromJid(altJid) : null),
    altJid,
  };
}

export function normalizeGroup(group: GroupMetadata, ctx: NormalizeContext = {}): GroupInfo {
  return {
    jid: group.id,
    subject: group.subject ?? '',
    description: str(group.desc),
    ownerJid: group.owner ? canonicalJid(group.owner, group.ownerPn, ctx) : null,
    createdAt: toNumber(group.creation) !== null ? (toNumber(group.creation) as number) * 1000 : null,
    participants: (group.participants ?? []).map((p) => ({
      jid: canonicalJid(p.id, p.phoneNumber, ctx),
      isAdmin: p.isAdmin === true || p.admin === 'admin' || p.admin === 'superadmin',
      isSuperAdmin: p.isSuperAdmin === true || p.admin === 'superadmin',
    })),
  };
}
