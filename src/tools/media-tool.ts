import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { connectionField, ok, ToolError } from '../format.js';
import { extensionFromMime, isInside, MAX_DOWNLOAD_BYTES, MAX_INLINE_BYTES, sanitizeFileName } from '../media.js';
import { resolveChat } from './resolve.js';
import { defineTool, MEDIA, requireOpen, type ToolContext } from './shared.js';

/** Local file name for a downloaded message: never the sender's name as is. */
function localFileName(messageId: string, senderName: string | null, mime: string | null, type: string): string {
  const id = sanitizeFileName(messageId, 'message').slice(0, 48);
  const base = sanitizeFileName(senderName, type);
  const ext = path.extname(base) ? '' : `.${extensionFromMime(mime) ?? 'bin'}`;
  return `${id}-${base}${ext}`;
}

function expiredHint(error: unknown): string {
  const detail = error instanceof Error ? error.message : String(error);
  if (/40[34]|410|expired|not found|gone|forbidden|media key|no longer/i.test(detail)) {
    return `WhatsApp no longer serves this media (it expired or was removed, HTTP 403/404/410). Ask the sender to send it again. Details: ${detail}`;
  }
  return `Could not download the media: ${detail}`;
}

export function registerMediaTool(server: McpServer, ctx: ToolContext): void {
  const { store, client, config } = ctx;

  defineTool(server, {
    name: 'download_media',
    title: 'Download message media',
    description:
      'Download the media of a message (image, video, audio, voice note, document, sticker). mode "file" writes it to the media directory of this machine and returns the local path, which only helps when the MCP client runs on the same machine. mode "inline" returns images and audio as a base64 content block of at most 5 MB, which also works over remote HTTP. Find the message id with list_messages or search_messages. Needs a linked, connected account. Media that WhatsApp already expired cannot be recovered.',
    inputSchema: {
      chat: z.string().describe('Chat name, phone number with country code, or JID'),
      message_id: z.string().min(1).describe('Id of the message that carries the media'),
      mode: z.enum(['file', 'inline']).default('file').describe('"file" saves to disk, "inline" returns the bytes in the reply'),
    },
    outputSchema: {
      message_id: z.string(),
      mode: z.enum(['file', 'inline']),
      path: z.string().nullable().describe('Absolute local path (mode file only)'),
      mime_type: z.string(),
      file_name: z.string(),
      size_bytes: z.number(),
      connection: connectionField,
    },
    annotations: MEDIA,
    handler: async ({ chat, message_id, mode }) => {
      const target = await resolveChat(ctx, chat);
      const message = store.getMessage(target.jid, message_id);
      if (!message) {
        throw new ToolError(`Message ${message_id} was not found in chat ${target.jid}. Use list_messages or search_messages to find its id.`);
      }
      if (!message.media) throw new ToolError(`Message ${message_id} has no media (type: ${message.type}).`);
      if (mode === 'inline' && message.media.size !== null && message.media.size > MAX_INLINE_BYTES) {
        throw new ToolError(`This media is ${message.media.size} bytes, over the 5 MB inline limit. Use mode "file" on the machine that runs the server.`);
      }
      const raw = store.getRaw(target.jid, message_id);
      if (raw === null || raw === undefined) {
        throw new ToolError('The download reference of this message was not stored (it was synced without media keys). It cannot be downloaded.');
      }
      requireOpen(ctx);
      let data: Buffer;
      try {
        data = await client.downloadMedia(raw);
      } catch (error) {
        throw new ToolError(expiredHint(error));
      }
      if (data.length > MAX_DOWNLOAD_BYTES) {
        throw new ToolError(`The media is ${data.length} bytes, over the ${MAX_DOWNLOAD_BYTES} byte limit.`);
      }
      const mime = (message.media.mimeType ?? 'application/octet-stream').split(';')[0]!.trim().toLowerCase();
      const fileName = localFileName(message_id, message.media.fileName, message.media.mimeType, message.type);
      const base = { message_id, mode, mime_type: mime, file_name: fileName, size_bytes: data.length };
      const state = client.status().state;

      if (mode === 'inline') {
        if (data.length > MAX_INLINE_BYTES) {
          throw new ToolError(`The media is ${data.length} bytes, over the 5 MB inline limit. Use mode "file" on the machine that runs the server.`);
        }
        const b64 = data.toString('base64');
        const block =
          mime.startsWith('image/')
            ? { type: 'image' as const, data: b64, mimeType: mime }
            : mime.startsWith('audio/')
              ? { type: 'audio' as const, data: b64, mimeType: mime }
              : {
                  type: 'resource' as const,
                  resource: { uri: `whatsapp-media://${encodeURIComponent(message_id)}`, mimeType: mime, blob: b64 },
                };
        return ok({ ...base, path: null, connection: state }, [block]);
      }

      const dir = path.resolve(config.mediaDir);
      const target_ = path.join(dir, fileName);
      if (!isInside(dir, target_)) throw new ToolError('Refusing to write outside the media directory.');
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await writeFile(target_, data, { mode: 0o600 });
      return ok({ ...base, path: target_, connection: state });
    },
  });
}
