import { APP_NAME } from '../brand.js';
import { ToolError } from '../format.js';
import type { ToolContext } from './shared.js';

export interface ResolvedChat {
  jid: string;
  name: string | null;
}

export interface ResolveOptions {
  /**
   * For sending: a phone number or JID with no local chat is checked against
   * WhatsApp, and address-book contacts are accepted. For reading: only chats
   * that exist in the local database resolve.
   */
  forSend?: boolean;
}

const PHONE_RE = /^\+?[\d\s().-]+$/;
const JID_RE = /^[^@\s]+@(s\.whatsapp\.net|lid|g\.us|broadcast|newsletter)$/i;

function describe(name: string | null, jid: string): string {
  return name ? `${name} (${jid})` : jid;
}

/**
 * Resolves the `chat` parameter of the tools: exact JID, then phone number,
 * then name. An ambiguous name never guesses: it fails with the candidates so
 * the model can ask the user which one.
 */
export async function resolveChat(
  ctx: ToolContext,
  input: string,
  opts: ResolveOptions = {},
): Promise<ResolvedChat> {
  const query = input.trim();
  if (query.length === 0) throw new ToolError('chat must not be empty. Pass a chat name, a phone number or a JID.');
  const { store, client } = ctx;

  if (JID_RE.test(query)) {
    const direct = store.getChat(query) ?? store.findDirectChat(query);
    if (direct) return { jid: direct.jid, name: direct.name };
    if (!opts.forSend) throw new ToolError(`No chat with JID ${query} in the local database.`);
    if (/@s\.whatsapp\.net$/i.test(query)) {
      const jid = await client.resolveJid(query);
      if (!jid) throw new ToolError(`${query} is not on WhatsApp.`);
      return { jid, name: store.getContact(jid)?.name ?? null };
    }
    return { jid: query, name: null };
  }

  const digits = query.replace(/\D/g, '');
  if (PHONE_RE.test(query) && digits.length >= 6) {
    const chat = store.findDirectChat(digits);
    if (chat) return { jid: chat.jid, name: chat.name };
    if (!opts.forSend) {
      throw new ToolError(`No chat with the number ${query} in the local database. Try search_contacts or list_chats.`);
    }
    const jid = await client.resolveJid(digits);
    if (!jid) throw new ToolError(`${query} is not on WhatsApp. Check the number and include the country code.`);
    return { jid, name: store.getContact(jid)?.name ?? null };
  }

  const chats = store.listChats({ query, limit: 11 });
  if (chats.length === 1) {
    const only = chats[0]!;
    return { jid: only.jid, name: only.name };
  }
  if (chats.length > 1) {
    const list = chats
      .slice(0, 10)
      .map((c, i) => `${i + 1}. ${describe(c.name, c.jid)}`)
      .join('\n');
    throw new ToolError(
      `Several chats match "${query}":\n${list}\nAsk the user which one they mean, then call again with the exact JID.`,
    );
  }

  if (opts.forSend) {
    const contacts = store.searchContacts(query, 6);
    if (contacts.length === 1) {
      const c = contacts[0]!;
      return { jid: c.jid, name: c.name ?? c.pushName };
    }
    if (contacts.length > 1) {
      const list = contacts
        .slice(0, 5)
        .map((c, i) => `${i + 1}. ${describe(c.name ?? c.pushName, c.jid)}`)
        .join('\n');
      throw new ToolError(
        `Several contacts match "${query}":\n${list}\nAsk the user which one they mean, then call again with the exact JID.`,
      );
    }
  }
  throw new ToolError(
    `No chat matches "${query}". Use list_chats or search_contacts to find it, or pass a phone number with country code or a JID. (${APP_NAME} only knows chats it has synced.)`,
  );
}
