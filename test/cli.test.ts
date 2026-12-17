import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { APP_NAME } from '../src/brand.js';
import { run, type Io } from '../src/cli.js';
import { SqliteStore } from '../src/db.js';
import { attachSync } from '../src/sync.js';
import { UnlinkedClient } from '../src/unlinked-client.js';
import { FakeWhatsAppClient } from '../src/whatsapp/fake.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cliJs = path.join(root, 'dist', 'cli.js');
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as { version: string };

function capture(): { io: Io; out: () => string; err: () => string } {
  let out = '';
  let err = '';
  return { io: { out: (t) => (out += t), err: (t) => (err += t) }, out: () => out, err: () => err };
}

function tempDir(): string {
  return mkdtempSync(path.join(tmpdir(), 'cli-test-'));
}

/** A data directory whose database already holds the demo conversations. */
async function seededDataDir(): Promise<string> {
  const dir = tempDir();
  const store = new SqliteStore(path.join(dir, 'messages.db'));
  const fake = new FakeWhatsAppClient({ seed: true });
  attachSync(fake, store, () => undefined);
  await fake.start();
  store.close();
  return dir;
}

async function cli(argv: string[], env: Record<string, string> = {}, createClient?: () => Promise<FakeWhatsAppClient>) {
  const c = capture();
  const code = await run(argv, { env: { PATH: process.env['PATH'], ...env }, io: c.io, ...(createClient ? { createClient } : {}) });
  return { code, out: c.out(), err: c.err() };
}

describe('cli basics', () => {
  it('prints the version from package.json', async () => {
    const r = await cli(['--version']);
    expect(r.code).toBe(0);
    expect(r.out.trim()).toBe(pkg.version);
  });

  it('prints a complete help, including the always-on note', async () => {
    const r = await cli(['--help']);
    expect(r.code).toBe(0);
    for (const word of ['setup', 'link', 'serve', '--http', 'status', 'chats', 'search', 'messages', 'send', 'config', 'install-service', 'uninstall-service', 'logout', 'Always on?']) {
      expect(r.out, word).toContain(word);
    }
  });

  it('fails with a non-zero code on unknown commands and options', async () => {
    const unknown = await cli(['frobnicate']);
    expect(unknown.code).toBe(2);
    expect(unknown.err).toMatch(/Unknown command/);
    const option = await cli(['chats', '--nope']);
    expect(option.code).toBe(2);
    const empty = await cli([]);
    expect(empty.code).not.toBe(0);
  });

  it('prints the client configuration blocks', async () => {
    const r = await cli(['config']);
    expect(r.code).toBe(0);
    expect(r.out).toContain('mcpServers');
    expect(r.out).toContain('claude mcp add');
    const one = await cli(['config', '--client', 'cursor']);
    expect(one.out).toContain('mcpServers');
    expect(one.out).not.toContain('claude mcp add');
    expect((await cli(['config', '--client', 'emacs'])).code).toBe(2);
  });
});

describe('offline commands on a prefilled database', () => {
  it('chats, search and messages read the database without connecting', async () => {
    const dir = await seededDataDir();
    const env = { WAMCP_DATA_DIR: dir };
    const chats = await cli(['chats'], env);
    expect(chats.code).toBe(0);
    expect(chats.out).toContain('Alice Moreau');
    expect(chats.out).toContain('Project Atlas');
    const groups = await cli(['chats', '--groups', '--json'], env);
    expect(JSON.parse(groups.out)).toHaveLength(2);
    const search = await cli(['search', 'pizza'], env);
    expect(search.out).toContain('Next one is on me');
    const scoped = await cli(['search', 'coffee', '--chat', 'Alice Moreau'], env);
    expect(scoped.out).toContain('coffee on Friday');
    const messages = await cli(['messages', 'Ben Carter', '--limit', '2'], env);
    expect(messages.out.trim().split('\n')).toHaveLength(2);
    expect(messages.out).toContain('Deal.');
    expect(messages.out).toMatch(/2025-01-15T10:\d\d:00\.000Z/);
    const before = await cli(['messages', 'Alice Moreau', '--before', '2025-01-15T09:04:00'], env);
    expect(before.out).toContain('Same place at 10?');
    expect(before.out).not.toContain('Perfect');
  });

  it('status shows the state without a server', async () => {
    const dir = await seededDataDir();
    const r = await cli(['status'], { WAMCP_DATA_DIR: dir, WAMCP_PUBLIC_URL: 'https://example.test' });
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/not linked/);
    expect(r.out).toContain('6 chats, 40 messages');
    expect(r.out).toContain('https://example.test/mcp');
  });

  it('fails clearly when there is no database yet', async () => {
    const r = await cli(['chats'], { WAMCP_DATA_DIR: tempDir() });
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/link/);
  });

  it('strips terminal escape sequences from message text', async () => {
    const dir = await seededDataDir();
    const store = new SqliteStore(path.join(dir, 'messages.db'));
    store.saveMessage({
      id: 'ESC1',
      chatJid: '12025550101@s.whatsapp.net',
      senderJid: '12025550101@s.whatsapp.net',
      senderName: 'Alice',
      fromMe: false,
      timestamp: Date.UTC(2025, 1, 1),
      type: 'text',
      text: 'hello \u001b[31mred\u001b]0;pwned\u0007',
      replyToId: null,
      media: null,
      raw: null,
    });
    store.close();
    const r = await cli(['messages', 'Alice Moreau', '--limit', '1'], { WAMCP_DATA_DIR: dir });
    expect(r.out.includes('\u001b') || r.out.includes('\u0007')).toBe(false);
    expect(r.out).toContain('hello');
  });
});

describe('send', () => {
  it('without --yes shows the message and sends nothing', async () => {
    const dir = await seededDataDir();
    let created = 0;
    const r = await cli(['send', 'Ben Carter', 'see', 'you', 'soon'], { WAMCP_DATA_DIR: dir }, async () => {
      created += 1;
      return new FakeWhatsAppClient({ seed: true });
    });
    expect(r.code).toBe(0);
    expect(r.out).toContain('Ben Carter');
    expect(r.out).toContain('see you soon');
    expect(r.out).toMatch(/Nothing was sent/);
    expect(created).toBe(0);
  });

  it('with --yes sends through the client', async () => {
    const dir = await seededDataDir();
    const fake = new FakeWhatsAppClient({ seed: true });
    const r = await cli(['send', 'Ben Carter', 'hello there', '--yes'], { WAMCP_DATA_DIR: dir }, async () => fake);
    expect(r.code, r.err).toBe(0);
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0]?.text).toBe('hello there');
    expect(r.out).toContain('Sent to Ben Carter');
  });

  it('refuses in read-only mode and with empty text', async () => {
    const dir = await seededDataDir();
    const fake = new FakeWhatsAppClient({ seed: true });
    const ro = await cli(['send', 'Ben Carter', 'x', '--yes'], { WAMCP_DATA_DIR: dir, WAMCP_READ_ONLY: '1' }, async () => fake);
    expect(ro.code).toBe(1);
    const empty = await cli(['send', 'Ben Carter'], { WAMCP_DATA_DIR: dir });
    expect(empty.code).toBe(2);
    expect(fake.sent).toHaveLength(0);
  });
});

describe('link and logout with the simulated client', () => {
  it('link --fake reports the account, the counts and the client configs', async () => {
    const r = await cli(['link', '--fake', '--no-web', '--settle', '0'], { WAMCP_DATA_DIR: tempDir() });
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain('Linked account: Demo User');
    expect(r.out).toContain('6 chats, 40 messages');
    expect(r.out).toContain('mcpServers');
  });

  it('setup adds the install-service and always-on hints', async () => {
    const r = await cli(['setup', '--fake', '--no-web', '--settle', '0'], { WAMCP_DATA_DIR: tempDir() });
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain('install-service');
    expect(r.out).toContain('Always on?');
  });

  it('logout --fake unlinks', async () => {
    const r = await cli(['logout', '--fake'], { WAMCP_DATA_DIR: tempDir() });
    expect(r.code, r.err).toBe(0);
    expect(r.out).toMatch(/Logged out/);
  });
});

// Windows wraps `npx` in `cmd /c` (GUI clients cannot run the .cmd shim directly).
const npxCommand = process.platform === 'win32' ? 'cmd' : 'npx';

describe('setup --yes', () => {
  const cursorFile = (home: string): string => path.join(home, '.cursor', 'mcp.json');
  const base = (home: string): Record<string, string> => ({ HOME: home, USERPROFILE: home, PATH: '', WAMCP_DATA_DIR: path.join(home, 'data') });

  it('writes the client config, keeps other servers and backs the file up', async () => {
    const home = tempDir();
    mkdirSync(path.join(home, '.cursor'));
    const original = { mcpServers: { other: { command: 'x', args: ['y'] } }, theme: 'dark' };
    writeFileSync(cursorFile(home), JSON.stringify(original));
    const r = await cli(['setup', '--yes', '--no-link', '--client', 'cursor'], base(home));
    expect(r.code, r.err).toBe(0);
    const after = JSON.parse(readFileSync(cursorFile(home), 'utf8')) as typeof original & { mcpServers: Record<string, unknown> };
    expect(after.mcpServers['other']).toEqual(original.mcpServers.other);
    expect(after.mcpServers[APP_NAME]).toMatchObject({ command: npxCommand });
    expect(after.theme).toBe('dark');
    expect(JSON.parse(readFileSync(`${cursorFile(home)}.bak`, 'utf8'))).toEqual(original);
    expect(r.out.trim().split('\n').pop()).toMatch(/^NEXT: /);
    const again = await cli(['setup', '--yes', '--no-link', '--client', 'cursor'], base(home));
    expect(again.out).toContain('already configured');
  });

  it('replaces only its own entry', async () => {
    const home = tempDir();
    mkdirSync(path.join(home, '.cursor'));
    writeFileSync(cursorFile(home), JSON.stringify({ mcpServers: { [APP_NAME]: { command: 'old' }, keep: { command: 'k' } } }));
    await cli(['setup', '--yes', '--no-link', '--client', 'cursor'], base(home));
    const after = JSON.parse(readFileSync(cursorFile(home), 'utf8')) as { mcpServers: Record<string, { command: string }> };
    expect(after.mcpServers[APP_NAME]?.command).toBe(npxCommand);
    expect(after.mcpServers['keep']?.command).toBe('k');
  });

  it('never overwrites a different server that is called "whatsapp"', async () => {
    const home = tempDir();
    mkdirSync(path.join(home, '.cursor'));
    const theirs = { command: 'their-whatsapp-server', args: ['--flag'] };
    writeFileSync(cursorFile(home), JSON.stringify({ mcpServers: { whatsapp: theirs } }));
    const r = await cli(['setup', '--yes', '--no-link', '--client', 'cursor'], base(home));
    expect(r.code, r.err).toBe(0);
    const after = JSON.parse(readFileSync(cursorFile(home), 'utf8')) as { mcpServers: Record<string, unknown> };
    expect(after.mcpServers['whatsapp']).toEqual(theirs);
    expect(after.mcpServers[APP_NAME]).toMatchObject({ command: npxCommand });
  });

  it('leaves invalid JSON untouched and prints the block to paste', async () => {
    const home = tempDir();
    mkdirSync(path.join(home, '.cursor'));
    writeFileSync(cursorFile(home), '{ not json');
    const r = await cli(['setup', '--yes', '--no-link', '--client', 'cursor'], base(home));
    expect(r.code).toBe(0);
    expect(readFileSync(cursorFile(home), 'utf8')).toBe('{ not json');
    expect(existsSync(`${cursorFile(home)}.bak`)).toBe(false);
    expect(r.out).toContain('left untouched');
    expect(r.out).toContain('"mcpServers"');
  });

  it('dry run writes nothing', async () => {
    const home = tempDir();
    mkdirSync(path.join(home, '.cursor'));
    const r = await cli(['setup', '--yes', '--dry-run', '--client', 'all'], base(home));
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain('dry run');
    expect(readdirSync(path.join(home, '.cursor'))).toEqual([]);
    expect(existsSync(path.join(home, 'data'))).toBe(false);
  });

  it('auto only touches the clients it detects', async () => {
    const home = tempDir();
    mkdirSync(path.join(home, '.codeium', 'windsurf'), { recursive: true });
    const r = await cli(['setup', '--yes', '--no-link'], base(home));
    expect(r.code, r.err).toBe(0);
    expect(existsSync(path.join(home, '.codeium', 'windsurf', 'mcp_config.json'))).toBe(true);
    expect(existsSync(cursorFile(home))).toBe(false);
    const none = await cli(['setup', '--yes', '--no-link'], base(tempDir()));
    expect(none.out).toMatch(/No supported MCP client/);
  });

  it('prints the claude command when the claude binary is absent', async () => {
    const r = await cli(['setup', '--yes', '--no-link', '--client', 'claude-code'], base(tempDir()));
    expect(r.out).toContain(`claude mcp add ${APP_NAME}`);
  });

  it('exits 2 with a NEXT line when the QR is not scanned in time', async () => {
    const home = tempDir();
    const r = await cli(
      ['setup', '--yes', '--client', 'cursor', '--no-web', '--qr-timeout', '1'],
      base(home),
      async () => new UnlinkedClient() as unknown as FakeWhatsAppClient,
    );
    expect(r.code).toBe(2);
    expect(r.out.trim().split('\n').pop()).toMatch(/^NEXT: scan the QR code/);
    expect(existsSync(cursorFile(home))).toBe(true);
  });

  it('exits 0 once linked, and rejects --yes options on link', async () => {
    const home = tempDir();
    const r = await cli(['setup', '--yes', '--client', 'cursor', '--fake', '--no-web', '--settle', '0'], base(home));
    expect(r.code, r.err).toBe(0);
    expect(r.out.trim().split('\n').pop()).toMatch(/^NEXT: restart/);
    expect((await cli(['link', '--yes'], base(home))).code).toBe(2);
    expect((await cli(['setup', '--client', 'cursor'], base(home))).code).toBe(2);
  });
});

describe('install-service --dry-run', () => {
  const home = process.env['HOME'];
  afterEach(() => {
    process.env['HOME'] = home;
  });

  it('prints the plan and writes nothing', async () => {
    const fakeHome = tempDir();
    process.env['HOME'] = fakeHome;
    const r = await cli(['install-service', '--dry-run'], { WAMCP_DATA_DIR: path.join(fakeHome, 'data') });
    expect(r.code, r.err).toBe(0);
    expect(r.out).toMatch(/Dry run: nothing was written/);
    expect(readdirSync(fakeHome)).toEqual([]);
    const un = await cli(['uninstall-service', '--dry-run'], { WAMCP_DATA_DIR: path.join(fakeHome, 'data') });
    expect(un.code, un.err).toBe(0);
    expect(readdirSync(fakeHome)).toEqual([]);
  });
});

describe('compiled cli', () => {
  beforeAll(() => {
    if (!existsSync(cliJs)) execFileSync('npm', ['run', 'build'], { cwd: root, stdio: 'pipe' });
  }, 240_000);

  function hook(dir: string): { file: string; trace: string } {
    const trace = path.join(dir, 'imports.log');
    const file = path.join(dir, 'hook.mjs');
    const loader = `import { appendFileSync } from 'node:fs';
export async function resolve(specifier, context, next) {
  if (/baileys/i.test(specifier)) appendFileSync(process.env.TRACE_FILE, specifier + '\\n');
  return next(specifier, context);
}`;
    writeFileSync(file, `import { register } from 'node:module';\nregister('data:text/javascript,' + encodeURIComponent(${JSON.stringify(loader)}));\n`);
    return { file, trace };
  }

  /** Runs `serve` on stdio, asks for tools/list and the status, then closes stdin. */
  async function serveOverStdio(args: string[], dir: string): Promise<{ lines: unknown[]; stderr: string; code: number | null; imported: string }> {
    const { file, trace } = hook(dir);
    writeFileSync(trace, '');
    const child = spawn(process.execPath, ['--import', pathToFileURL(file).href, cliJs, 'serve', ...args], {
      env: { PATH: process.env['PATH'] ?? '', ...(process.platform === 'win32' ? { SystemRoot: process.env['SystemRoot'] ?? '' } : {}), WAMCP_DATA_DIR: path.join(dir, 'data'), TRACE_FILE: trace },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    const send = (m: unknown): void => void child.stdin.write(`${JSON.stringify(m)}\n`);
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_connection_status', arguments: {} } });
    const deadline = Date.now() + 20_000;
    while (!stdout.includes('"id":3') && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    child.stdin.end();
    const code = await new Promise<number | null>((resolve) => {
      const timer = setTimeout(() => {
        child.kill('SIGTERM');
      }, 10_000);
      child.on('close', (c) => {
        clearTimeout(timer);
        resolve(c);
      });
    });
    const lines = stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l) as unknown);
    return { lines, stderr, code, imported: readFileSync(trace, 'utf8') };
  }

  it('--version works from the build', () => {
    const out = execFileSync(process.execPath, [cliJs, '--version'], { encoding: 'utf8' });
    expect(out.trim()).toBe(pkg.version);
  });

  it('serve --fake speaks MCP on stdout only and never imports Baileys', async () => {
    const dir = tempDir();
    const r = await serveOverStdio(['--fake'], dir);
    expect(r.code).toBe(0);
    expect(r.imported).toBe('');
    const byId = new Map(r.lines.map((l) => [(l as { id?: number }).id, l as { result: any }])); // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(byId.get(2)?.result.tools.length).toBe(14);
    const status = JSON.parse(byId.get(3)?.result.content[0].text) as { state: string; messages_in_database: number };
    expect(status.state).toBe('open');
    expect(status.messages_in_database).toBe(40);
    expect(r.stderr).toContain('MCP server ready');
  }, 60_000);

  it('serve without a linked account still starts and answers "not linked"', async () => {
    const dir = tempDir();
    const r = await serveOverStdio([], dir);
    expect(r.code).toBe(0);
    expect(r.stderr).toMatch(/No linked account/);
    expect(r.imported).toBe('');
    const byId = new Map(r.lines.map((l) => [(l as { id?: number }).id, l as { result: any }])); // eslint-disable-line @typescript-eslint/no-explicit-any
    const status = JSON.parse(byId.get(3)?.result.content[0].text) as { state: string; hint: string };
    expect(status.state).toBe('idle');
    expect(status.hint).toMatch(/link/);
  }, 60_000);
});
