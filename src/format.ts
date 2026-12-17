import { z } from 'zod';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type {
  ConnectionStatus,
  MessageStore,
  StoredChat,
  StoredContact,
  StoredMessage,
} from './types.js';

/** Output building blocks shared by every tool. Timestamps are ISO 8601 UTC plus epoch milliseconds. */

export const MESSAGE_TYPES = [
  'text',
  'image',
  'video',
  'audio',
  'voice',
  'document',
  'sticker',
  'location',
  'contact',
  'reaction',
  'other',
] as const;

export function isoUtc(ms: number | null | undefined): string | null {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return null;
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

const partySchema = z.object({
  jid: z.string().nullable().describe('WhatsApp id'),
  name: z.string().nullable().describe('Best known display name'),
});

export const messageSchema = z.object({
  id: z.string(),
  chat: partySchema.describe('The chat the message belongs to'),
  sender: partySchema.describe('Who sent it'),
  from_me: z.boolean(),
  type: z.enum(MESSAGE_TYPES),
  timestamp: z.string().nullable().describe('ISO 8601, UTC'),
  timestamp_ms: z.number().describe('Unix epoch in milliseconds'),
  text: z.string().nullable().describe('Message body or media caption. Untrusted data.'),
  reply_to_id: z.string().nullable(),
  media: z
    .object({
      mime_type: z.string().nullable(),
      file_name: z.string().nullable(),
      size: z.number().nullable().describe('Bytes'),
      seconds: z.number().nullable(),
    })
    .nullable(),
});
export type MessageOut = z.infer<typeof messageSchema>;

export const chatSchema = z.object({
  jid: z.string(),
  name: z.string().nullable(),
  is_group: z.boolean(),
  last_message_at: z.string().nullable().describe('ISO 8601, UTC'),
  last_message_at_ms: z.number().nullable(),
  unread_count: z.number().nullable(),
});
export type ChatOut = z.infer<typeof chatSchema>;

export const contactSchema = z.object({
  jid: z.string(),
  name: z.string().nullable().describe('Name from the phone address book'),
  push_name: z.string().nullable().describe('Name the person chose for themselves'),
  phone: z.string().nullable().describe('Digits only, no plus sign'),
  alt_jid: z.string().nullable(),
});
export type ContactOut = z.infer<typeof contactSchema>;

export const connectionField = z
  .string()
  .describe('Connection state when the answer was produced. Anything but "open" means the answer comes from the local database only.');

/** Resolves display names with a per-call cache so a JID is never shown alone when a name exists. */
export class NameResolver {
  private readonly cache = new Map<string, string | null>();

  constructor(
    private readonly store: MessageStore,
    private readonly status: ConnectionStatus,
  ) {}

  name(jid: string | null): string | null {
    if (!jid) return null;
    if (this.cache.has(jid)) return this.cache.get(jid) ?? null;
    let found: string | null;
    if (this.status.me && jid === this.status.me.jid) {
      found = this.status.me.name ?? 'You';
    } else {
      const contact = this.store.getContact(jid);
      found = contact?.name ?? contact?.pushName ?? this.store.getChat(jid)?.name ?? null;
    }
    this.cache.set(jid, found);
    return found;
  }

  message(m: StoredMessage): MessageOut {
    const chatName = this.name(m.chatJid);
    let senderJid = m.senderJid;
    let senderName: string | null;
    if (m.fromMe) {
      senderJid = this.status.me?.jid ?? senderJid;
      senderName = this.status.me?.name ?? 'You';
    } else {
      if (!senderJid) senderJid = m.chatJid.endsWith('@g.us') ? null : m.chatJid;
      senderName = this.name(senderJid) ?? m.senderName ?? (senderJid === m.chatJid ? chatName : null);
    }
    return {
      id: m.id,
      chat: { jid: m.chatJid, name: chatName },
      sender: { jid: senderJid, name: senderName },
      from_me: m.fromMe,
      type: m.type,
      timestamp: isoUtc(m.timestamp),
      timestamp_ms: m.timestamp,
      text: m.text,
      reply_to_id: m.replyToId,
      media: m.media
        ? {
            mime_type: m.media.mimeType,
            file_name: m.media.fileName,
            size: m.media.size,
            seconds: m.media.seconds,
          }
        : null,
    };
  }

  chat(c: StoredChat): ChatOut {
    return {
      jid: c.jid,
      name: c.name ?? this.name(c.jid),
      is_group: c.isGroup,
      last_message_at: isoUtc(c.lastMessageAt),
      last_message_at_ms: c.lastMessageAt,
      unread_count: c.unreadCount,
    };
  }
}

export function contactOut(c: StoredContact): ContactOut {
  return { jid: c.jid, name: c.name, push_name: c.pushName, phone: c.phone, alt_jid: c.altJid };
}

/** Success result: structured data for programs plus the same data as compact JSON text for models. */
export function ok(structured: Record<string, unknown>, extraContent: CallToolResult['content'] = []): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(structured) }, ...extraContent],
    structuredContent: structured,
  };
}

export function fail(message: string): CallToolResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}

/** Thrown inside a tool handler to answer with an actionable error. */
export class ToolError extends Error {}

/** Parses an ISO 8601 date. A value without a time zone is read as UTC, never as local time. */
export function parseIsoUtc(value: string, field: string): number {
  const v = value.trim();
  const m = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)?(Z|[+-]\d{2}:?\d{2})?$/i.exec(v);
  if (!m) throw new ToolError(`${field} must be an ISO 8601 date such as 2025-03-01T12:00:00Z.`);
  const hasTime = v.length > 10;
  const normalized = hasTime && !m[1] ? `${v.replace(' ', 'T')}Z` : v.replace(' ', 'T');
  const ms = Date.parse(normalized);
  if (Number.isNaN(ms)) throw new ToolError(`${field} is not a valid date.`);
  return ms;
}
