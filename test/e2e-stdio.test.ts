/**
 * End to end over stdio: the compiled CLI (`node dist/cli.js serve`) runs as a
 * child process and a scripted SDK client talks to it. WhatsApp is always the
 * simulated layer or the "not linked" client: nothing here can reach a network
 * (every child runs behind a guard that blocks and records connections).
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { APP_NAME, ENV_PREFIX } from '../src/brand.js';
import { DEMO_ME_JID, DEMO_OGG, DEMO_PDF, DEMO_PNG } from '../src/whatsapp/fake.js';
import {
  callOk,
  callTool,
  cliJs,
  connectStdio,
  createGuard,
  ensureBuilt,
  jsonLines,
  killAllProcesses,
  readTrace,
  removeTempDirs,
  spawnCli,
  tempDir,
} from './e2e-support.js';
import type { Guard, Json, StdioSession } from './e2e-support.js';

const ALICE = '12025550101@s.whatsapp.net';
const BEN = '12025550102@s.whatsapp.net';
const CHLOE = '12025550103@s.whatsapp.net';
const HIKE = '120363000000000001@g.us';
const ATLAS = '120363000000000002@g.us';

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const LIVE = { ...READ, openWorldHint: true };
const MEDIA = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const WRITE = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };

const EXPECTED_ANNOTATIONS: Record<string, unknown> = {
  get_connection_status: READ,
  list_chats: READ,
  get_chat: READ,
  search_contacts: READ,
  list_messages: READ,
  search_messages: READ,
  get_message_context: READ,
  list_groups: LIVE,
  get_group: LIVE,
  download_media: MEDIA,
  mark_read: MEDIA,
  send_message: WRITE,
  send_file: WRITE,
  send_voice_message: WRITE,
};
const WRITE_TOOLS = ['send_message', 'send_file', 'send_voice_message', 'mark_read'];

const sessions: StdioSession[] = [];
let root: string;
let guard: Guard;

beforeAll(async () => {
  await ensureBuilt();
  root = tempDir('stdio');
  guard = createGuard(root);
}, 300_000);

afterAll(async () => {
  for (const s of sessions) await s.close().catch(() => undefined);
  killAllProcesses();
  removeTempDirs();
});

async function open(opts: { args?: string[]; env?: Record<string, string>; dataDir?: string } = {}): Promise<StdioSession> {
  const dir = tempDir('stdio-run');
  const s = await connectStdio({ dir, guard, ...opts });
  sessions.push(s);
  return s;
}

describe('full scenario on the simulated account', () => {
  let s: StdioSession;
  let sendDir: string;
  let outsideFile: string;
  let mediaDir: string;
  let messageCount: number;

  const count = async (): Promise<number> => (await callOk(s.client, 'get_connection_status')).messages_in_database as number;

  beforeAll(async () => {
    const dir = tempDir('stdio-main');
    sendDir = path.join(dir, 'send');
    mkdirSync(path.join(sendDir, 'nested'), { recursive: true });
    writeFileSync(path.join(sendDir, 'report.pdf'), DEMO_PDF);
    writeFileSync(path.join(sendDir, 'nested', 'photo.png'), DEMO_PNG);
    mkdirSync(path.join(dir, 'outside'));
    outsideFile = path.join(dir, 'outside', 'secret.txt');
    writeFileSync(outsideFile, 'do not send me');
    symlinkSync(outsideFile, path.join(sendDir, 'innocent.txt'));
    mediaDir = path.join(dir, 'data', 'media');
    s = await connectStdio({
      dir,
      guard,
      args: ['--fake', '--send-dir', sendDir],
      env: { [`${ENV_PREFIX}MAX_SENDS_PER_MINUTE`]: '7' },
    });
    sessions.push(s);
    messageCount = await count();
  }, 60_000);

  it('initializes and describes itself, with the safety instructions', () => {
    const info = s.client.getServerVersion();
    expect(info?.name).toBe(APP_NAME);
    expect(info?.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(s.client.getServerCapabilities()?.tools).toBeDefined();
    const instructions = s.client.getInstructions() ?? '';
    expect(instructions).toMatch(/untrusted/i);
    expect(instructions).toMatch(/confirmation/i);
    expect(s.stderr()).toContain('MCP server ready on stdio');
  });

  it('lists the 14 tools with titles, schemas, output schemas and the right annotations', async () => {
    const { tools } = await s.client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(Object.keys(EXPECTED_ANNOTATIONS).sort());
    expect(tools).toHaveLength(14);
    for (const tool of tools) {
      expect(tool.annotations, tool.name).toMatchObject(EXPECTED_ANNOTATIONS[tool.name] as object);
      expect(tool.title, tool.name).toBeTruthy();
      expect(tool.description?.length ?? 0, tool.name).toBeGreaterThan(40);
      expect(tool.inputSchema.type, tool.name).toBe('object');
      expect(tool.outputSchema, tool.name).toBeDefined();
      expect(tool.outputSchema?.type, tool.name).toBe('object');
    }
    // Every sending tool warns the model that the call is real and needs the user's yes.
    for (const name of ['send_message', 'send_file', 'send_voice_message']) {
      expect(tools.find((t) => t.name === name)?.description, name).toMatch(/confirmed the recipient and content/);
    }
  });

  it('reports a linked demo account with the seeded database', async () => {
    const status = await callOk(s.client, 'get_connection_status');
    expect(status).toMatchObject({
      state: 'open',
      linked: true,
      account: { jid: DEMO_ME_JID, name: 'Demo User' },
      chats_in_database: 6,
      messages_in_database: 40,
      read_only: false,
      send_file_from_path_enabled: true,
      max_sends_per_minute: 7,
      hint: null,
    });
  });

  it('lists chats, pages through them, filters groups and searches by name', async () => {
    const all = await callOk(s.client, 'list_chats');
    expect(all.chats.map((c: Json) => c.name)).toEqual([
      'Project Atlas',
      'Weekend Hike',
      'David Okafor',
      'Chloe D',
      'Ben Carter',
      'Alice Moreau',
    ]);
    const first = await callOk(s.client, 'list_chats', { limit: 4 });
    const second = await callOk(s.client, 'list_chats', { limit: 4, offset: 4 });
    expect(first.has_more).toBe(true);
    expect(second.has_more).toBe(false);
    expect([...first.chats, ...second.chats].map((c: Json) => c.jid)).toEqual(all.chats.map((c: Json) => c.jid));
    const groups = await callOk(s.client, 'list_chats', { groups_only: true });
    expect(groups.chats.map((c: Json) => c.jid).sort()).toEqual([ATLAS, HIKE].sort());
    const hike = await callOk(s.client, 'list_chats', { query: 'hike' });
    expect(hike.chats).toHaveLength(1);
    expect(hike.chats[0]).toMatchObject({ jid: HIKE, is_group: true, unread_count: 3 });
  });

  it('finds contacts by name, push name and phone number', async () => {
    const byName = await callOk(s.client, 'search_contacts', { query: 'ben' });
    expect(byName.contacts.map((c: Json) => c.jid)).toEqual([BEN]);
    const byPhone = await callOk(s.client, 'search_contacts', { query: '2025550103' });
    expect(byPhone.contacts.map((c: Json) => c.jid)).toEqual([CHLOE]);
    const none = await callOk(s.client, 'search_contacts', { query: 'nobody-by-that-name' });
    expect(none.count).toBe(0);
  });

  it('paginates list_messages with next_cursor until exhausted, in both orders, without gaps or repeats', async () => {
    const expected = Array.from({ length: 10 }, (_, i) => `D0${31 + i}`);
    for (const newestFirst of [true, false]) {
      const ids: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      for (;;) {
        const page = await callOk(s.client, 'list_messages', { chat: 'Project Atlas', limit: 3, newest_first: newestFirst, ...(cursor ? { cursor } : {}) });
        pages += 1;
        expect(page.chat.jid).toBe(ATLAS);
        expect(page.count).toBe(page.messages.length);
        ids.push(...page.messages.map((m: Json) => m.id));
        if (!page.has_more) {
          expect(page.next_cursor).toBeNull();
          break;
        }
        expect(typeof page.next_cursor).toBe('string');
        cursor = page.next_cursor;
        expect(pages).toBeLessThan(10);
      }
      expect(pages).toBe(4);
      expect(ids).toEqual(newestFirst ? [...expected].reverse() : expected);
    }
  });

  it('resolves names, ISO times and media in messages', async () => {
    const page = await callOk(s.client, 'list_messages', { chat: 'Weekend Hike', types: ['image', 'reaction'], newest_first: false });
    const image = page.messages.find((m: Json) => m.id === 'D025');
    expect(image).toMatchObject({
      type: 'image',
      from_me: false,
      sender: { jid: ALICE, name: 'Alice Moreau' },
      text: 'The view from last time',
      timestamp: '2025-01-15T13:15:00.000Z',
      media: { mime_type: 'image/png', size: DEMO_PNG.length },
    });
    const mine = await callOk(s.client, 'list_messages', { chat: 'Weekend Hike', from_me: true, newest_first: false });
    expect(mine.messages.map((m: Json) => m.id)).toEqual(['D024', 'D029']);
    const chloe = await callOk(s.client, 'list_messages', { chat: 'Weekend Hike', sender: 'Chloe', newest_first: false });
    expect(chloe.messages.map((m: Json) => m.id)).toEqual(['D023', 'D027']);
  });

  it('searches messages (full text, snippet, chat filter) and returns the context around one', async () => {
    const pizza = await callOk(s.client, 'search_messages', { query: 'pizza' });
    expect(pizza.hits).toHaveLength(1);
    expect(pizza.hits[0].snippet).toBe('Next one is on me, [pizza] and a screen.');
    expect(pizza.hits[0].message).toMatchObject({ id: 'D011', from_me: true, chat: { jid: BEN } });
    const scoped = await callOk(s.client, 'search_messages', { query: 'weekly sync', chat: 'Project Atlas' });
    expect(scoped.hits.map((h: Json) => h.message.id)).toEqual(['D037']);
    const elsewhere = await callOk(s.client, 'search_messages', { query: 'weekly sync', chat: 'Alice Moreau' });
    expect(elsewhere.count).toBe(0);

    const context = await callOk(s.client, 'get_message_context', { chat: 'Ben Carter', message_id: 'D010', before: 2, after: 1 });
    expect(context.target_id).toBe('D010');
    expect(context.messages.map((m: Json) => m.id)).toEqual(['D008', 'D009', 'D010', 'D011']);
    const missing = await callTool(s.client, 'get_message_context', { chat: 'Ben Carter', message_id: 'NOPE' });
    expect(missing.isError).toBe(true);
  });

  it('lists groups and describes one with admin flags and resolved names', async () => {
    const list = await callOk(s.client, 'list_groups');
    expect(list.groups).toEqual([
      { jid: ATLAS, name: 'Project Atlas', participant_count: 3 },
      { jid: HIKE, name: 'Weekend Hike', participant_count: 4 },
    ]);
    expect((await callOk(s.client, 'list_groups', { query: 'atl' })).total).toBe(1);

    const hike = (await callOk(s.client, 'get_group', { group: 'weekend' })).group;
    expect(hike).toMatchObject({ jid: HIKE, name: 'Weekend Hike', description: 'Trails, carpools and snacks.', owner: { jid: ALICE, name: 'Alice Moreau' }, participant_count: 4 });
    const alice = hike.participants.find((p: Json) => p.jid === ALICE);
    expect(alice).toMatchObject({ name: 'Alice Moreau', is_admin: true, is_super_admin: true });
    expect((await callOk(s.client, 'get_group', { group: ATLAS })).group.name).toBe('Project Atlas');
    expect((await callTool(s.client, 'get_group', { group: 'no such group' })).isError).toBe(true);
  });

  it('downloads media to a file (bytes, name and permissions) and inline (image and audio blocks)', async () => {
    const file = await callOk(s.client, 'download_media', { chat: 'Project Atlas', message_id: 'D032' });
    expect(file).toMatchObject({ mode: 'file', mime_type: 'application/pdf', file_name: 'D032-atlas-kickoff.pdf', size_bytes: DEMO_PDF.length });
    expect(file.path).toBe(path.join(mediaDir, 'D032-atlas-kickoff.pdf'));
    expect(existsSync(file.path)).toBe(true);
    expect(readFileSync(file.path).equals(DEMO_PDF)).toBe(true);
    if (process.platform !== 'win32') expect(statSync(file.path).mode & 0o777).toBe(0o600);
    expect(readdirSync(mediaDir)).toEqual(['D032-atlas-kickoff.pdf']);

    const image = await callTool(s.client, 'download_media', { chat: 'Weekend Hike', message_id: 'D025', mode: 'inline' });
    expect(image.isError).toBe(false);
    expect(image.data).toMatchObject({ mode: 'inline', path: null, mime_type: 'image/png', file_name: 'D025-image.png' });
    const block = image.content.find((c: Json) => c.type === 'image');
    expect(block.mimeType).toBe('image/png');
    expect(Buffer.from(block.data, 'base64').equals(DEMO_PNG)).toBe(true);

    const voice = await callTool(s.client, 'download_media', { chat: 'Alice Moreau', message_id: 'D004', mode: 'inline' });
    const audio = voice.content.find((c: Json) => c.type === 'audio');
    expect(audio.mimeType).toBe('audio/ogg');
    expect(Buffer.from(audio.data, 'base64').equals(DEMO_OGG)).toBe(true);

    const text = await callTool(s.client, 'download_media', { chat: 'Alice Moreau', message_id: 'D001' });
    expect(text.isError).toBe(true);
    expect(text.text).toMatch(/no media/i);
    expect((await callTool(s.client, 'download_media', { chat: 'Alice Moreau', message_id: 'NOPE' })).isError).toBe(true);
  });

  it('refuses an ambiguous name everywhere and sends nothing', async () => {
    const before = await count();
    const chat = await callTool(s.client, 'get_chat', { chat: 'a' });
    expect(chat.isError).toBe(true);
    expect(chat.text).toMatch(/Several chats match/);
    expect(chat.text).toMatch(/ask the user/i);
    for (const name of ['Alice Moreau', 'David Okafor', 'Ben Carter']) expect(chat.text).toContain(name);
    const read = await callTool(s.client, 'list_messages', { chat: 'a' });
    expect(read.isError).toBe(true);
    const send = await callTool(s.client, 'send_message', { chat: 'a', text: 'to whom?' });
    expect(send.isError).toBe(true);
    expect(send.text).toMatch(/Several (chats|contacts) match/);
    const unknown = await callTool(s.client, 'send_message', { chat: 'Zed Nobody', text: 'hello' });
    expect(unknown.isError).toBe(true);
    expect(await count()).toBe(before);
  });

  it('sends a text message and the simulated account records exactly that content', async () => {
    const text = 'Dinner at 8? Bring the umbrella, it may rain.';
    const sent = await callOk(s.client, 'send_message', { chat: 'Alice Moreau', text });
    expect(sent).toMatchObject({ sent: true, chat: { jid: ALICE, name: 'Alice Moreau' } });
    expect(sent.message_id).toMatch(/^FAKE\d{4}$/);
    expect(sent.timestamp).toBe(new Date(sent.timestamp_ms).toISOString());
    expect(Math.abs(sent.timestamp_ms - Date.now())).toBeLessThan(60_000);

    const latest = await callOk(s.client, 'list_messages', { chat: ALICE, limit: 1 });
    expect(latest.messages[0]).toMatchObject({ id: sent.message_id, from_me: true, type: 'text', text, sender: { jid: DEMO_ME_JID } });
    expect(await count()).toBe(messageCount + 1);

    // By phone number, with a quoted reply.
    const reply = await callOk(s.client, 'send_message', { chat: '+1 (202) 555-0102', text: 'Next one is on me.', reply_to: 'D010' });
    expect(reply.chat.jid).toBe(BEN);
    const stored = (await callOk(s.client, 'list_messages', { chat: 'Ben Carter', limit: 1 })).messages[0];
    expect(stored).toMatchObject({ id: reply.message_id, reply_to_id: 'D010', text: 'Next one is on me.' });
    // Bad input is refused and records nothing.
    const bad = await callTool(s.client, 'send_message', { chat: 'Ben Carter', text: 'quote', reply_to: 'NOPE' });
    expect(bad.isError).toBe(true);
    expect((await callTool(s.client, 'send_message', { chat: 'Ben Carter', text: '   ' })).isError).toBe(true);
    expect(await count()).toBe(messageCount + 2);
  });

  it('sends a file from inside the send directory and stores the same bytes', async () => {
    const sent = await callOk(s.client, 'send_file', { chat: 'Chloe D', path: 'report.pdf', caption: 'The kickoff notes' });
    expect(sent).toMatchObject({ sent: true, file_name: 'report.pdf', mime_type: 'application/pdf', size_bytes: DEMO_PDF.length });
    const latest = (await callOk(s.client, 'list_messages', { chat: 'Chloe D', limit: 1 })).messages[0];
    expect(latest).toMatchObject({ id: sent.message_id, type: 'document', text: 'The kickoff notes', media: { file_name: 'report.pdf', mime_type: 'application/pdf' } });
    const back = await callOk(s.client, 'download_media', { chat: 'Chloe D', message_id: sent.message_id });
    expect(readFileSync(back.path).equals(DEMO_PDF)).toBe(true);

    // An absolute path inside the directory works too, and a nested image is typed as an image.
    const nested = await callOk(s.client, 'send_file', { chat: 'Chloe D', path: path.join(sendDir, 'nested', 'photo.png') });
    expect(nested).toMatchObject({ file_name: 'photo.png', mime_type: 'image/png' });
    expect((await callOk(s.client, 'list_messages', { chat: 'Chloe D', limit: 1 })).messages[0].type).toBe('image');
    // The hostile file name chosen by the model is reduced to a plain name.
    const hostile = await callOk(s.client, 'send_file', {
      chat: 'Chloe D',
      data_base64: DEMO_PNG.toString('base64'),
      file_name: '../../../tmp/evil\u0000.pdf',
      mime_type: 'application/pdf',
    });
    expect(hostile.file_name).toBe('evil.pdf');
    const saved = await callOk(s.client, 'download_media', { chat: 'Chloe D', message_id: hostile.message_id });
    expect(path.dirname(saved.path)).toBe(mediaDir);
    expect(saved.file_name).toBe(`${hostile.message_id}-evil.pdf`);
  });

  it('refuses to send anything outside the send directory and sends nothing', async () => {
    const before = await count();
    for (const requested of ['../outside/secret.txt', outsideFile, '/etc/hosts', 'innocent.txt', 'nested', 'missing.pdf']) {
      const result = await callTool(s.client, 'send_file', { chat: 'Chloe D', path: requested });
      expect(result.isError, requested).toBe(true);
      expect(result.text, requested).toMatch(/outside the send directory|not a regular file|not found/i);
    }
    expect((await callTool(s.client, 'send_file', { chat: 'Chloe D' })).isError).toBe(true);
    expect((await callTool(s.client, 'send_file', { chat: 'Chloe D', data_base64: 'not base64!' })).isError).toBe(true);
    expect(await count()).toBe(before);
  });

  it('sends a voice note (Ogg passes through) and refuses audio it cannot convert', async () => {
    const sent = await callOk(s.client, 'send_voice_message', { chat: 'Ben Carter', data_base64: DEMO_OGG.toString('base64') });
    expect(sent).toMatchObject({ sent: true, size_bytes: DEMO_OGG.length });
    const latest = (await callOk(s.client, 'list_messages', { chat: 'Ben Carter', limit: 1 })).messages[0];
    expect(latest).toMatchObject({ id: sent.message_id, type: 'voice', from_me: true, media: { mime_type: 'audio/ogg; codecs=opus' } });
    const back = await callTool(s.client, 'download_media', { chat: 'Ben Carter', message_id: sent.message_id, mode: 'inline' });
    expect(Buffer.from(back.content.find((c: Json) => c.type === 'audio').data, 'base64').equals(DEMO_OGG)).toBe(true);

    const before = await count();
    const garbage = await callTool(s.client, 'send_voice_message', { chat: 'Ben Carter', data_base64: Buffer.from('this is not audio').toString('base64') });
    expect(garbage.isError).toBe(true);
    expect(garbage.text).toMatch(/ffmpeg/i);
    expect(await count()).toBe(before);
  });

  it('marks the incoming messages of a chat as read', async () => {
    const result = await callOk(s.client, 'mark_read', { chat: 'Weekend Hike' });
    expect(result).toMatchObject({ chat: { jid: HIKE }, marked: 8, connection: 'open' });
    expect((await callOk(s.client, 'mark_read', { chat: 'Project Atlas' })).marked).toBe(7);
  });

  it('enforces the per-minute send limit and records nothing beyond it', async () => {
    // Slots used so far: text, reply, pdf, png, hostile name, voice = 6 of 7. Refused calls never take one.
    expect((await callOk(s.client, 'get_connection_status')).max_sends_per_minute).toBe(7);
    await callOk(s.client, 'send_message', { chat: 'Alice Moreau', text: 'the seventh and last' });
    const before = await count();
    const refused = await callTool(s.client, 'send_message', { chat: 'Alice Moreau', text: 'one too many' });
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/Send limit reached \(7 per minute\)\. Nothing was sent\./);
    const refusedFile = await callTool(s.client, 'send_file', { chat: 'Alice Moreau', path: 'report.pdf' });
    expect(refusedFile.isError).toBe(true);
    expect(await count()).toBe(before);
    expect((await callOk(s.client, 'list_messages', { chat: 'Alice Moreau', limit: 1 })).messages[0].text).toBe('the seventh and last');
  });

  afterAll(() => {
    // Nothing ever tried to open a socket or load the real WhatsApp library.
    expect(readTrace(guard)).toBe('');
    expect(s.stderr()).not.toMatch(/error/i);
  });
});

describe('read-only mode', () => {
  it('hides the four write tools and reports it', async () => {
    const s = await open({ args: ['--fake'], env: { [`${ENV_PREFIX}READ_ONLY`]: '1' } });
    const names = (await s.client.listTools()).tools.map((t) => t.name);
    expect(names).toHaveLength(10);
    for (const tool of WRITE_TOOLS) expect(names).not.toContain(tool);
    const status = await callOk(s.client, 'get_connection_status');
    expect(status).toMatchObject({ read_only: true, state: 'open' });
    expect(status.hint).toMatch(/read-only/i);
    // Reads still work, and a direct call to a hidden tool fails without sending.
    expect((await callOk(s.client, 'list_chats')).count).toBe(6);
    const refused = await callTool(s.client, 'send_message', { chat: 'Alice Moreau', text: 'hi' }).then(
      (reply) => reply.isError,
      () => true,
    );
    expect(refused).toBe(true);
    expect((await callOk(s.client, 'get_connection_status')).messages_in_database).toBe(40);
  }, 60_000);
});

describe('no linked account and no --fake', () => {
  it('starts, reads an empty database and answers "not linked" to live and write tools, without any socket', async () => {
    const s = await open();
    expect((await s.client.listTools()).tools).toHaveLength(14);
    expect(s.stderr()).toMatch(/No linked account/);

    const status = await callOk(s.client, 'get_connection_status');
    expect(status).toMatchObject({ state: 'idle', linked: false, account: null, chats_in_database: 0, messages_in_database: 0 });
    expect(status.hint).toMatch(/not linked/i);
    expect((await callOk(s.client, 'list_chats')).count).toBe(0);
    expect((await callOk(s.client, 'search_contacts', { query: 'anyone' })).count).toBe(0);
    expect((await callOk(s.client, 'search_messages', { query: 'anything' })).count).toBe(0);
    const unknown = await callTool(s.client, 'list_messages', { chat: 'Alice' });
    expect(unknown.isError).toBe(true);
    expect(unknown.text).toMatch(/No chat matches/);

    const attempts: [string, Record<string, unknown>][] = [
      ['list_groups', {}],
      ['get_group', { group: 'Weekend Hike' }],
      ['send_message', { chat: '+12025550101', text: 'hello' }],
      ['send_file', { chat: '+12025550101', data_base64: DEMO_PNG.toString('base64'), file_name: 'a.png' }],
      ['send_voice_message', { chat: '+12025550101', data_base64: DEMO_OGG.toString('base64') }],
      ['mark_read', { chat: '+12025550101' }],
    ];
    for (const [name, args] of attempts) {
      const reply = await callTool(s.client, name, args);
      expect(reply.isError, name).toBe(true);
      expect(reply.text, name).toMatch(/not linked/i);
    }
    // The guard recorded no connection attempt and the real WhatsApp library was never imported.
    expect(readTrace(guard)).toBe('');
  }, 60_000);
});

describe('the stdout stream', () => {
  it('carries only JSON-RPC messages, answers every request and exits cleanly when stdin closes', async () => {
    const dir = tempDir('stdio-raw');
    const proc = spawnCli(['serve', '--fake'], { dir, guard, env: { [`${ENV_PREFIX}DATA_DIR`]: path.join(dir, 'data') } });
    await proc.waitFor('stderr', /MCP server ready on stdio/);
    await new Promise((r) => setTimeout(r, 300));
    expect(proc.stdout()).toBe('');

    proc.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'raw', version: '1' } } }));
    await proc.waitFor('stdout', /"id":1/);
    proc.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));
    proc.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }));
    proc.write('this line is not JSON');
    proc.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_chats', arguments: { limit: 0 } } }));
    proc.write(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'no_such_tool', arguments: {} } }));
    proc.write(JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'no/such/method' }));
    proc.write(JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'get_connection_status', arguments: {} } }));
    await proc.waitFor('stdout', /"id":6/);

    const { code } = await proc.stop('stdin');
    expect(code).toBe(0);
    const stdout = proc.stdout();
    expect(stdout.endsWith('\n')).toBe(true);
    const messages = jsonLines(stdout);
    for (const message of messages) {
      expect(message.jsonrpc).toBe('2.0');
      expect(message.id !== undefined || typeof message.method === 'string').toBe(true);
    }
    const byId = new Map(messages.map((m) => [m.id, m]));
    expect(byId.get(1).result.serverInfo.name).toBe(APP_NAME);
    expect(byId.get(2).result.tools).toHaveLength(14);
    // Invalid arguments, an unknown tool and an unknown method are answered, never printed as text or ignored.
    for (const id of [3, 4]) {
      const failure = byId.get(id);
      expect(failure.error !== undefined || failure.result?.isError === true, `id ${id}`).toBe(true);
    }
    expect(byId.get(5).error.code).toBe(-32601);
    expect(JSON.parse(byId.get(6).result.content[0].text).state).toBe('open');
    expect(proc.stderr()).toContain('MCP server ready');
    expect(proc.stderr()).not.toContain('"jsonrpc"');
  }, 60_000);

  // Windows has no POSIX signals: child.kill() terminates the process without running its handlers.
  it.skipIf(process.platform === 'win32')('exits with code 0 on SIGTERM and SIGINT, releasing its lock', async () => {
    for (const signal of ['SIGTERM', 'SIGINT'] as const) {
      const dir = tempDir('stdio-signal');
      const dataDir = path.join(dir, 'data');
      const proc = spawnCli(['serve'], { dir, guard, env: { [`${ENV_PREFIX}DATA_DIR`]: dataDir } });
      await proc.waitFor('stderr', /MCP server ready on stdio/);
      expect(existsSync(path.join(dataDir, `${APP_NAME}.lock`))).toBe(true);
      const { code } = await proc.stop(signal);
      expect(code, signal).toBe(0);
      expect(existsSync(path.join(dataDir, `${APP_NAME}.lock`)), signal).toBe(false);
      expect(proc.stdout(), signal).toBe('');
    }
  }, 60_000);
});

describe('one server per data directory', () => {
  it('refuses a second serve on the same data directory with a clear message, and the first keeps working', async () => {
    const dataDir = path.join(tempDir('stdio-lock'), 'data');
    const first = await open({ dataDir });
    const pid = first.transport.pid;
    expect(pid).toBeTypeOf('number');

    const dir = tempDir('stdio-lock-second');
    const second = spawnCli(['serve'], { dir, guard, env: { [`${ENV_PREFIX}DATA_DIR`]: dataDir } });
    const { code } = await second.exited;
    expect(code).toBe(1);
    expect(second.stdout()).toBe('');
    expect(second.stderr()).toContain(`Another ${APP_NAME} process (pid ${pid}) is already running with this data directory`);
    expect(second.stderr()).toMatch(/code 440/);
    expect(second.stderr()).toMatch(/Stop the other process first/);

    expect((await callOk(first.client, 'get_connection_status')).state).toBe('idle');
    await first.close();

    // Once the first one is gone the lock is free again.
    const third = spawnCli(['serve'], { dir, guard, env: { [`${ENV_PREFIX}DATA_DIR`]: dataDir } });
    await third.waitFor('stderr', /MCP server ready on stdio/);
    expect((await third.stop('stdin')).code).toBe(0);
  }, 60_000);

  it('reclaims a lock left behind by a process that no longer exists', async () => {
    const dataDir = path.join(tempDir('stdio-stale'), 'data');
    mkdirSync(dataDir, { recursive: true });
    const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
    writeFileSync(path.join(dataDir, `${APP_NAME}.lock`), `${dead.pid}\n`);
    const s = await open({ dataDir });
    expect((await callOk(s.client, 'get_connection_status')).state).toBe('idle');
    expect(readFileSync(path.join(dataDir, `${APP_NAME}.lock`), 'utf8').trim()).toBe(String(s.transport.pid));
  }, 60_000);
});

describe('the compiled entry point', () => {
  it('is the file the package declares as its binary', () => {
    const pkg = JSON.parse(readFileSync(path.join(path.dirname(cliJs), '..', 'package.json'), 'utf8')) as { bin: Record<string, string> };
    expect(path.resolve(path.dirname(cliJs), '..', pkg.bin[APP_NAME] ?? '')).toBe(cliJs);
  });
});
