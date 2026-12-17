import { describe, expect, it } from 'vitest';
import {
  DEMO_CHATS,
  DEMO_CONTACTS,
  DEMO_MESSAGES,
  FakeWhatsAppClient,
} from '../src/whatsapp/fake.js';
import type { ConnectionStatus, IncomingMessage, StoredChat } from '../src/types.js';

async function openClient(): Promise<FakeWhatsAppClient> {
  const client = new FakeWhatsAppClient({ now: () => 1_800_000_000_000 });
  await client.start();
  return client;
}

describe('demo data', () => {
  it('has 6 chats including 2 groups, about 40 messages, fictional 555 numbers', () => {
    expect(DEMO_CHATS).toHaveLength(6);
    expect(DEMO_CHATS.filter((c) => c.isGroup)).toHaveLength(2);
    expect(DEMO_MESSAGES.length).toBeGreaterThanOrEqual(38);
    expect(DEMO_MESSAGES.length).toBeLessThanOrEqual(45);
    for (const contact of DEMO_CONTACTS) expect(contact.phone).toMatch(/^1202555\d{4}$/);
  });

  it('contains a voice note, an image and a PDF with raw references', () => {
    const types = new Set(DEMO_MESSAGES.map((m) => m.type));
    for (const t of ['voice', 'image', 'document']) expect(types.has(t as never)).toBe(true);
    for (const m of DEMO_MESSAGES.filter((x) => x.media)) expect(m.raw).not.toBeNull();
  });

  it('has unique ids and messages that belong to known chats', () => {
    expect(new Set(DEMO_MESSAGES.map((m) => m.id)).size).toBe(DEMO_MESSAGES.length);
    const jids = new Set(DEMO_CHATS.map((c) => c.jid));
    for (const m of DEMO_MESSAGES) expect(jids.has(m.chatJid)).toBe(true);
  });
});

describe('FakeWhatsAppClient', () => {
  it('is open after start and emits status events', async () => {
    const client = new FakeWhatsAppClient();
    const states: string[] = [];
    client.on('status', (s) => states.push(s.state));
    expect(client.status().state).toBe('idle');
    await client.start();
    expect(client.status().state).toBe('open');
    expect(client.status().me?.jid).toBeTruthy();
    expect(states).toEqual(['connecting', 'open']);
  });

  it('seeds chats, contacts and messages through events', async () => {
    const client = await openClient();
    const chats: StoredChat[] = [];
    const messages: IncomingMessage[] = [];
    let contacts = 0;
    client.on('chats', (c) => chats.push(...c));
    client.on('contacts', (c) => (contacts += c.length));
    client.on('message', (m) => messages.push(m));
    client.seedDemoData();
    expect(chats).toHaveLength(6);
    expect(contacts).toBe(DEMO_CONTACTS.length);
    expect(messages).toHaveLength(DEMO_MESSAGES.length);
  });

  it('removes handlers with off', async () => {
    const client = await openClient();
    let n = 0;
    const handler = () => n++;
    client.on('message', handler);
    client.off('message', handler);
    client.seedDemoData();
    expect(n).toBe(0);
  });

  it('records sends without any network and emits them as own messages', async () => {
    const client = await openClient();
    const seen: IncomingMessage[] = [];
    client.on('message', (m) => seen.push(m));
    const jid = DEMO_CONTACTS[0]?.jid as string;
    const sent = await client.sendText(jid, 'hello there', { replyToId: 'D001' });
    expect(sent.chatJid).toBe(jid);
    expect(client.sent).toHaveLength(1);
    expect(client.sent[0]).toMatchObject({ kind: 'text', text: 'hello there', replyToId: 'D001', chatJid: jid });
    expect(seen[0]).toMatchObject({ fromMe: true, text: 'hello there', replyToId: 'D001', id: sent.id });
  });

  it('refuses an unknown JID like resolveJid would', async () => {
    const client = await openClient();
    await expect(client.sendText('19995550199@s.whatsapp.net', 'x')).rejects.toThrow(/Unknown recipient/);
    expect(await client.resolveJid('+1 999 555 0199')).toBeNull();
    expect(await client.resolveJid('not a number')).toBeNull();
    expect(client.sent).toHaveLength(0);
  });

  it('resolves tolerated phone formats and known JIDs', async () => {
    const client = await openClient();
    expect(await client.resolveJid('+1 (202) 555-0101')).toBe('12025550101@s.whatsapp.net');
    expect(await client.resolveJid('12025550101@s.whatsapp.net')).toBe('12025550101@s.whatsapp.net');
    expect(await client.resolveJid('120363000000000001@g.us')).toBe('120363000000000001@g.us');
  });

  it('refuses to send when not open', async () => {
    const client = new FakeWhatsAppClient();
    await expect(client.sendText('12025550101@s.whatsapp.net', 'x')).rejects.toThrow(/not connected/);
  });

  it('sends files with the right message type and keeps their bytes', async () => {
    const client = await openClient();
    const jid = '12025550102@s.whatsapp.net';
    const doc = await client.sendFile(jid, { data: Buffer.from('pdf!'), fileName: 'a.pdf', mimeType: 'application/pdf', caption: 'cap' });
    const voice = await client.sendFile(jid, { data: Buffer.from('OggS'), fileName: 'v.ogg', mimeType: 'audio/ogg', asVoice: true });
    const seen: IncomingMessage[] = [];
    client.on('message', (m) => seen.push(m));
    await client.sendFile(jid, { data: Buffer.from('png'), fileName: 'i.png', mimeType: 'image/png' });
    expect(seen[0]).toMatchObject({ type: 'image' });
    expect(client.sent.map((s) => s.kind)).toEqual(['file', 'file', 'file']);
    const raw = { fakeMedia: doc.id };
    expect((await client.downloadMedia(raw)).toString()).toBe('pdf!');
    expect(voice.id).not.toBe(doc.id);
  });

  it('serves deterministic media bytes', async () => {
    const client = await openClient();
    const byType = (t: string) => DEMO_MESSAGES.find((m) => m.type === t) as IncomingMessage;
    const png = await client.downloadMedia(byType('image').raw);
    expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const pdf = await client.downloadMedia(byType('document').raw);
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pdf.toString('latin1')).toContain('%%EOF');
    const ogg = await client.downloadMedia(byType('voice').raw);
    expect(ogg.subarray(0, 4).toString()).toBe('OggS');
    expect((await client.downloadMedia(byType('image').raw)).equals(png)).toBe(true);
    await expect(client.downloadMedia({ nothing: true })).rejects.toThrow();
  });

  it('lists groups and records read receipts', async () => {
    const client = await openClient();
    const groups = await client.listGroups();
    expect(groups).toHaveLength(2);
    expect((await client.getGroup(groups[0]?.jid as string))?.subject).toBe(groups[0]?.subject);
    expect(await client.getGroup('1@g.us')).toBeNull();
    await client.markRead('12025550101@s.whatsapp.net', ['D001']);
    expect(client.read).toEqual([{ chatJid: '12025550101@s.whatsapp.net', messageIds: ['D001'] }]);
  });

  it('simulates incoming messages, status changes and logout', async () => {
    const client = await openClient();
    const statuses: ConnectionStatus[] = [];
    const messages: IncomingMessage[] = [];
    client.on('status', (s) => statuses.push(s));
    client.on('message', (m) => messages.push(m));
    const incoming: IncomingMessage = { ...(DEMO_MESSAGES[0] as IncomingMessage), id: 'NEW1', text: 'fresh' };
    client.simulateIncoming(incoming);
    expect(messages).toEqual([incoming]);
    client.simulateStatus({ state: 'awaiting_qr', qr: 'QR-PAYLOAD', me: null, lastDisconnect: null });
    expect(client.status()).toMatchObject({ state: 'awaiting_qr', qr: 'QR-PAYLOAD' });
    client.simulateLogout();
    expect(client.status().state).toBe('logged_out');
    expect(client.status().lastDisconnect).toBeTruthy();
    expect(statuses.map((s) => s.state)).toEqual(['awaiting_qr', 'logged_out']);
  });

  it('starts seeded when asked to', async () => {
    const client = new FakeWhatsAppClient({ seed: true });
    let count = 0;
    client.on('message', () => count++);
    await client.start();
    expect(count).toBe(DEMO_MESSAGES.length);
  });
});
