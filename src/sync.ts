import type { MessageStore, WhatsAppClient, WhatsAppEvents } from './types.js';

export type SyncLogger = (message: string) => void;

const defaultLog: SyncLogger = (message) => {
  // stdout belongs to the MCP protocol: log to stderr only.
  process.stderr.write(`[sync] ${message}\n`);
};

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Wire the client events to the store. A failure on one chat, contact or
 * message is logged and skipped: it must never stop the stream.
 * Returns a function that detaches every handler.
 */
export function attachSync(client: WhatsAppClient, store: MessageStore, log: SyncLogger = defaultLog): () => void {
  const onChats: WhatsAppEvents['chats'] = (chats) => {
    try {
      store.upsertChats(chats);
    } catch (error) {
      log(`could not store ${chats.length} chats: ${describe(error)}`);
      for (const chat of chats) {
        try {
          store.upsertChats([chat]);
        } catch (inner) {
          log(`skipped chat ${chat.jid}: ${describe(inner)}`);
        }
      }
    }
  };

  const onContacts: WhatsAppEvents['contacts'] = (contacts) => {
    try {
      store.upsertContacts(contacts);
    } catch (error) {
      log(`could not store ${contacts.length} contacts: ${describe(error)}`);
      for (const contact of contacts) {
        try {
          store.upsertContacts([contact]);
        } catch (inner) {
          log(`skipped contact ${contact.jid}: ${describe(inner)}`);
        }
      }
    }
  };

  const onMessage: WhatsAppEvents['message'] = (message) => {
    try {
      store.saveMessage(message);
    } catch (error) {
      log(`skipped message ${message.id} in ${message.chatJid}: ${describe(error)}`);
    }
  };

  client.on('chats', onChats);
  client.on('contacts', onContacts);
  client.on('message', onMessage);

  return () => {
    client.off('chats', onChats);
    client.off('contacts', onContacts);
    client.off('message', onMessage);
  };
}
