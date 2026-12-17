import { APP_NAME } from './brand.js';
import type {
  ConnectionStatus,
  GroupInfo,
  SendFileInput,
  SentMessage,
  WhatsAppClient,
  WhatsAppEvents,
} from './types.js';

/**
 * A client that is not connected to anything. The MCP server uses it when no
 * WhatsApp account is linked yet, so every tool still answers (reads from the
 * local database, everything else with a "not linked" error). The CLI also
 * uses it for offline lookups, where `assumeNumbersExist` skips the check
 * that a phone number is on WhatsApp.
 */
export class UnlinkedClient implements WhatsAppClient {
  constructor(private readonly opts: { assumeNumbersExist?: boolean } = {}) {}

  private notLinked(): Error {
    return new Error(`not linked: run \`npx ${APP_NAME} link\` to link your WhatsApp account.`);
  }

  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  async logout(): Promise<void> {}

  status(): ConnectionStatus {
    return { state: 'idle', qr: null, me: null, lastDisconnect: null };
  }

  on<E extends keyof WhatsAppEvents>(_event: E, _handler: WhatsAppEvents[E]): void {}
  off<E extends keyof WhatsAppEvents>(_event: E, _handler: WhatsAppEvents[E]): void {}

  async resolveJid(phoneOrJid: string): Promise<string | null> {
    if (!this.opts.assumeNumbersExist) throw this.notLinked();
    if (phoneOrJid.includes('@')) return phoneOrJid;
    const digits = phoneOrJid.replace(/\D/g, '');
    return digits ? `${digits}@s.whatsapp.net` : null;
  }

  async sendText(): Promise<SentMessage> {
    throw this.notLinked();
  }
  async sendFile(_chatJid: string, _input: SendFileInput): Promise<SentMessage> {
    throw this.notLinked();
  }
  async downloadMedia(): Promise<Buffer> {
    throw this.notLinked();
  }
  async listGroups(): Promise<GroupInfo[]> {
    throw this.notLinked();
  }
  async getGroup(): Promise<GroupInfo | null> {
    throw this.notLinked();
  }
  async markRead(): Promise<void> {
    throw this.notLinked();
  }
}
