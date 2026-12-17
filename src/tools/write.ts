import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { connectionField, isoUtc, ok, ToolError } from '../format.js';
import {
  base64DecodedLength,
  decodeStrictBase64,
  DEFAULT_MIME,
  extensionFromMime,
  MAX_SEND_BASE64_BYTES,
  MAX_SEND_FILE_BYTES,
  mimeFromFileName,
  PathNotAllowedError,
  readFileInsideDir,
  sanitizeFileName,
} from '../media.js';
import { toVoiceNote } from '../whatsapp/audio.js';
import { resolveChat } from './resolve.js';
import { defineTool, MARK_READ, names, requireOpen, WRITE, type ToolContext } from './shared.js';

const MAX_TEXT_LENGTH = 65_536;

const sentSchema = {
  sent: z.boolean(),
  message_id: z.string(),
  chat: z.object({ jid: z.string(), name: z.string().nullable() }),
  timestamp: z.string().nullable().describe('ISO 8601, UTC'),
  timestamp_ms: z.number(),
};

const CONFIRM =
  'This sends a real WhatsApp message from the linked account and cannot be undone: only call it after the user has asked for it and confirmed the recipient and content.';
const RATE_NOTE =
  'A per-minute send limit applies; it reduces the risk of WhatsApp flagging automation but is not a guarantee against a ban.';

function takeSlot(ctx: ToolContext): void {
  const result = ctx.limiter.tryAcquire();
  if (result.ok) return;
  if (ctx.config.maxSendsPerMinute <= 0) {
    throw new ToolError('Sending is disabled: the send limit is set to 0 per minute.');
  }
  const seconds = Math.ceil(result.retryAfterMs / 1000);
  throw new ToolError(
    `Send limit reached (${ctx.config.maxSendsPerMinute} per minute). Nothing was sent. Wait about ${seconds} seconds, then try again.`,
  );
}

interface Payload {
  data: Buffer;
  fileName: string | null;
}

/** Reads the bytes to send from `path` (only inside sendDir) or from strict base64. */
async function loadPayload(
  ctx: ToolContext,
  args: { path?: string | undefined; data_base64?: string | undefined },
): Promise<Payload> {
  const hasPath = args.path !== undefined && args.path !== '';
  const hasData = args.data_base64 !== undefined && args.data_base64 !== '';
  if (hasPath === hasData) throw new ToolError('Provide exactly one of `path` or `data_base64`.');
  if (hasPath) {
    const { sendDir } = ctx.config;
    if (!sendDir) {
      throw new ToolError(
        'Sending from a path is disabled: no send directory is configured. Pass `data_base64` instead, or start the server with a send directory.',
      );
    }
    try {
      return await readFileInsideDir(sendDir, args.path as string, MAX_SEND_FILE_BYTES);
    } catch (error) {
      if (error instanceof PathNotAllowedError) throw new ToolError(error.message);
      throw error;
    }
  }
  const encoded = args.data_base64 as string;
  if (base64DecodedLength(encoded) > MAX_SEND_BASE64_BYTES) {
    throw new ToolError(`data_base64 is too large: the limit is ${MAX_SEND_BASE64_BYTES} bytes once decoded.`);
  }
  const data = decodeStrictBase64(encoded);
  if (!data || data.length === 0) {
    throw new ToolError('data_base64 is not valid base64. Use standard base64 with padding and no line breaks or data: prefix.');
  }
  return { data, fileName: null };
}

export function registerWriteTools(server: McpServer, ctx: ToolContext): void {
  const { store, client } = ctx;

  defineTool(server, {
    name: 'send_message',
    title: 'Send text message',
    description: `Send a text message to a chat. ${CONFIRM} ${RATE_NOTE} \`chat\` is a name, a phone number with country code, or a JID; if a name matches several chats the call fails and lists them. Needs a linked, connected account.`,
    inputSchema: {
      chat: z.string().describe('Recipient: chat name, phone number with country code, or JID'),
      text: z.string().max(MAX_TEXT_LENGTH).describe('Message body, plain text'),
      reply_to: z.string().optional().describe('Id of a message in the same chat to quote'),
    },
    outputSchema: sentSchema,
    annotations: WRITE,
    handler: async ({ chat, text, reply_to }) => {
      if (text.trim().length === 0) throw new ToolError('text is empty. Nothing was sent.');
      requireOpen(ctx);
      const target = await resolveChat(ctx, chat, { forSend: true });
      if (reply_to && !store.getMessage(target.jid, reply_to)) {
        throw new ToolError(`reply_to message ${reply_to} was not found in this chat. Use list_messages to find the id.`);
      }
      takeSlot(ctx);
      const sent = await client.sendText(target.jid, text, reply_to ? { replyToId: reply_to } : undefined);
      return ok({
        sent: true,
        message_id: sent.id,
        chat: { jid: sent.chatJid, name: names(ctx).name(sent.chatJid) ?? target.name },
        timestamp: isoUtc(sent.timestamp),
        timestamp_ms: sent.timestamp,
      });
    },
  });

  defineTool(server, {
    name: 'send_file',
    title: 'Send file',
    description: `Send an image, video, audio file or document. Provide either \`path\` (only files inside the configured send directory; anything else is refused) or \`data_base64\` (standard base64, at most 25 MB decoded). ${CONFIRM} ${RATE_NOTE} Needs a linked, connected account.`,
    inputSchema: {
      chat: z.string().describe('Recipient: chat name, phone number with country code, or JID'),
      path: z.string().optional().describe('File inside the send directory (relative to it, or absolute inside it)'),
      data_base64: z.string().optional().describe('File content as standard base64'),
      file_name: z.string().optional().describe('Name shown to the recipient. Defaults to the file name'),
      mime_type: z.string().optional().describe('MIME type. Detected from the file name when omitted'),
      caption: z.string().max(MAX_TEXT_LENGTH).optional().describe('Text shown with the file'),
    },
    outputSchema: {
      ...sentSchema,
      file_name: z.string(),
      mime_type: z.string(),
      size_bytes: z.number(),
    },
    annotations: WRITE,
    handler: async (args) => {
      requireOpen(ctx);
      const payload = await loadPayload(ctx, args);
      const fallback = `file.${extensionFromMime(args.mime_type) ?? 'bin'}`;
      const fileName = sanitizeFileName(args.file_name ?? payload.fileName, fallback);
      const mimeType = args.mime_type?.trim() || mimeFromFileName(fileName) || DEFAULT_MIME;
      const target = await resolveChat(ctx, args.chat, { forSend: true });
      takeSlot(ctx);
      const sent = await client.sendFile(target.jid, {
        data: payload.data,
        fileName,
        mimeType,
        ...(args.caption ? { caption: args.caption } : {}),
      });
      return ok({
        sent: true,
        message_id: sent.id,
        chat: { jid: sent.chatJid, name: names(ctx).name(sent.chatJid) ?? target.name },
        timestamp: isoUtc(sent.timestamp),
        timestamp_ms: sent.timestamp,
        file_name: fileName,
        mime_type: mimeType,
        size_bytes: payload.data.length,
      });
    },
  });

  defineTool(server, {
    name: 'send_voice_message',
    title: 'Send voice message',
    description: `Send an audio file as a WhatsApp voice note (push-to-talk). Ogg/Opus is sent as is; other formats are converted with ffmpeg, which must be installed. Provide either \`path\` (inside the send directory only) or \`data_base64\`. ${CONFIRM} ${RATE_NOTE} Needs a linked, connected account.`,
    inputSchema: {
      chat: z.string().describe('Recipient: chat name, phone number with country code, or JID'),
      path: z.string().optional().describe('Audio file inside the send directory'),
      data_base64: z.string().optional().describe('Audio content as standard base64'),
      mime_type: z.string().optional().describe('MIME type of the audio. Detected from the file name when omitted'),
    },
    outputSchema: { ...sentSchema, size_bytes: z.number() },
    annotations: WRITE,
    handler: async (args) => {
      requireOpen(ctx);
      const payload = await loadPayload(ctx, args);
      const mime = args.mime_type?.trim() || (payload.fileName ? mimeFromFileName(payload.fileName) : DEFAULT_MIME);
      const target = await resolveChat(ctx, args.chat, { forSend: true });
      let voice: Buffer;
      try {
        voice = await toVoiceNote(payload.data, mime);
      } catch (error) {
        throw new ToolError(error instanceof Error ? error.message : String(error));
      }
      takeSlot(ctx);
      const sent = await client.sendFile(target.jid, {
        data: voice,
        fileName: 'voice.ogg',
        mimeType: 'audio/ogg; codecs=opus',
        asVoice: true,
      });
      return ok({
        sent: true,
        message_id: sent.id,
        chat: { jid: sent.chatJid, name: names(ctx).name(sent.chatJid) ?? target.name },
        timestamp: isoUtc(sent.timestamp),
        timestamp_ms: sent.timestamp,
        size_bytes: voice.length,
      });
    },
  });

  defineTool(server, {
    name: 'mark_read',
    title: 'Mark chat as read',
    description:
      'Mark the recent incoming messages of a chat as read. This sends read receipts, so the other person sees the blue ticks. Needs a linked, connected account.',
    inputSchema: {
      chat: z.string().describe('Chat name, phone number with country code, or JID'),
    },
    outputSchema: {
      chat: z.object({ jid: z.string(), name: z.string().nullable() }),
      marked: z.number().describe('Number of messages marked as read'),
      connection: connectionField,
    },
    annotations: MARK_READ,
    handler: async ({ chat }) => {
      requireOpen(ctx);
      const target = await resolveChat(ctx, chat);
      const ids = store
        .listMessages({ chatJid: target.jid, fromMe: false, limit: 50, newestFirst: true })
        .map((m) => m.id);
      if (ids.length > 0) await client.markRead(target.jid, ids);
      return ok({
        chat: { jid: target.jid, name: names(ctx).name(target.jid) ?? target.name },
        marked: ids.length,
        connection: client.status().state,
      });
    },
  });
}
