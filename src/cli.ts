#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { pino, type Logger } from 'pino';
import { APP_NAME, ENV_PREFIX } from './brand.js';
import {
  CLIENT_NAMES,
  defaultLaunch,
  renderConfigHelp,
  type ClientName,
} from './client-config.js';
import {
  acquireInstanceLock,
  dbPath,
  ensureDirs,
  loadConfig,
  lockPath,
  ownerTokenPath,
  resolveOwnerToken,
} from './config.js';
import { describeOutcome, installClients } from './client-install.js';
import { SqliteStore } from './db.js';
import { isoUtc, NameResolver, ToolError } from './format.js';
import { startHttpServer } from './http/server.js';
import { renderQrTerminal } from './qr.js';
import { SlidingWindowLimiter } from './rate-limit.js';
import { buildMcpServer } from './server.js';
import { installService, serviceHelp, serviceStatus, uninstallService, type ServicePlatform } from './service.js';
import { attachSync } from './sync.js';
import { resolveChat } from './tools/resolve.js';
import type { ToolContext } from './tools/shared.js';
import type { Config, MessageStore, StoredMessage, WhatsAppClient } from './types.js';
import { UnlinkedClient } from './unlinked-client.js';
import { FakeWhatsAppClient } from './whatsapp/fake.js';
import { hasLinkedSession } from './whatsapp/session.js';

type Env = Record<string, string | undefined>;

export interface Io {
  out(text: string): void;
  err(text: string): void;
}

export interface CliOptions {
  env?: Env;
  io?: Io;
  /** Replaces the real/fake client factory (tests). */
  createClient?: (config: Config) => Promise<WhatsAppClient>;
}

class UsageError extends Error {}
class CliError extends Error {}

const ALWAYS_ON =
  "Always on? WhatsApp needs a live connection, so it only runs while a machine of yours is on (a Mac mini, a desktop, a home server). There's no free way to delegate it 24/7.";

function helpText(): string {
  return `${APP_NAME}: MCP server for your personal WhatsApp. Everything runs on your machine.

Usage: ${APP_NAME} <command> [options]

Commands:
  setup                  Guided setup: link your account, then print the config for each MCP client
  link                   Link your WhatsApp account (alias of setup)
  serve                  Run the MCP server (stdio by default)
  status                 Show the link state, database size, service and connector URL
  chats                  List chats from the local database
  search <text>          Full-text search in stored messages
  messages <chat>        Show recent messages of a chat
  send <chat> <text>     Send a text message (needs --yes)
  config                 Print the MCP client configuration blocks
  install-service        Run the server in the background at login (macOS, Linux, Windows)
  uninstall-service      Remove the background service
  logout                 Unlink this device from WhatsApp

Global options:
  --data-dir <path>      Where the session, database and token live (env ${ENV_PREFIX}DATA_DIR, default ~/.wamcp)
  --version              Print the version
  --help                 Print this help (also: ${APP_NAME} <command> --help)

serve:
  --http                 Streamable HTTP with OAuth for claude.ai instead of stdio
  --host <host>          HTTP bind address (env ${ENV_PREFIX}HOST, default 127.0.0.1)
  --port <port>          HTTP port (env ${ENV_PREFIX}PORT, default 3939)
  --public-url <url>     Public https URL of your tunnel, used as OAuth issuer (env ${ENV_PREFIX}PUBLIC_URL)
  --read-only            Do not offer any sending tool (env ${ENV_PREFIX}READ_ONLY=1)
  --send-dir <path>      Folder send_file may read from (env ${ENV_PREFIX}SEND_DIR)
  --fake                 Use simulated demo data, no WhatsApp account (env ${ENV_PREFIX}FAKE=1)

setup --yes (unattended, no questions; an agent can run it):
  --client <name>        ${CLIENT_NAMES.join(', ')}, all, or auto (default: the clients found on this machine)
  --dry-run              Show what would be written, change nothing
  --no-link              Only write the client configuration
  --qr-timeout <s>       Seconds to wait for the QR scan (default 180)
  Only the "${APP_NAME}" entry is added or replaced, a .bak copy is made first, other servers are kept,
  and a config file that is not valid JSON is left untouched (the block to paste is printed instead).
  Exit codes: 0 done, 2 QR not scanned in time, 1 error. The last line starts with "NEXT:".

setup / link:
  --no-web               Do not start the local /link page
  --settle <seconds>     Seconds without new events before history sync counts as done (default 30)
  --fake                 Use simulated demo data

chats:     [--query <text>] [--groups] [--limit <n>] [--json]
search:    <text> [--chat <chat>] [--limit <n>] [--json]
messages:  <chat> [--limit <n>] [--before <ISO 8601>] [--json]
send:      <chat> <text> --yes   (without --yes it only shows what would be sent)
config:    [--client <${CLIENT_NAMES.join('|')}>]
install-service, uninstall-service: [--dry-run]

${ALWAYS_ON}
Reading commands use the local database and never connect to WhatsApp.
`;
}

function packageVersion(): string {
  const raw = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
  return (JSON.parse(raw) as { version: string }).version;
}

/** Strips terminal control sequences from third-party text before printing it. */
function safeLine(text: string | null): string {
  // eslint-disable-next-line no-control-regex
  return (text ?? '').replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim();
}

function lockHolder(config: Config): number | null {
  const path = lockPath(config);
  if (!existsSync(path)) return null;
  const pid = Number.parseInt(readFileSync(path, 'utf8').trim(), 10);
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return null;
  try {
    process.kill(pid, 0);
    return pid;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM' ? pid : null;
  }
}

function envFor(base: Env, values: Record<string, string | undefined>): Env {
  const env = { ...base };
  for (const [name, value] of Object.entries(values)) {
    if (value !== undefined) env[`${ENV_PREFIX}${name}`] = value;
  }
  return env;
}

function intOption(name: string, value: string | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value) || Number(value) < min || Number(value) > max) {
    throw new UsageError(`--${name} must be an integer between ${min} and ${max}.`);
  }
  return Number(value);
}

function stderrLogger(): Logger {
  return pino({ level: process.env[`${ENV_PREFIX}LOG_LEVEL`] ?? 'warn' }, pino.destination(2));
}

async function defaultCreateClient(config: Config): Promise<WhatsAppClient> {
  if (config.fake) return new FakeWhatsAppClient({ seed: true });
  if (!(hasLinkedSession(config.dataDir))) return new UnlinkedClient();
  // Baileys is loaded only when a real session needs it.
  const { createBaileysClient } = await import('./whatsapp/baileys.js');
  return createBaileysClient(config, stderrLogger());
}

function waitForState(client: WhatsAppClient, accept: (state: string) => boolean, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    if (accept(client.status().state)) return resolve(true);
    const handler = (status: { state: string }): void => {
      if (accept(status.state)) {
        clearTimeout(timer);
        client.off('status', handler);
        resolve(true);
      }
    };
    const timer = setTimeout(() => {
      client.off('status', handler);
      resolve(false);
    }, timeoutMs);
    client.on('status', handler);
  });
}

function openStoreAt(config: Config, mustExist: boolean): SqliteStore {
  const path = dbPath(config);
  if (mustExist && !existsSync(path)) {
    throw new CliError(`No local database at ${path}. Run \`${APP_NAME} link\` first and let the history sync.`);
  }
  ensureDirs(config);
  return new SqliteStore(path);
}

function offlineContext(config: Config, store: MessageStore): ToolContext {
  return {
    config,
    store,
    client: new UnlinkedClient({ assumeNumbersExist: true }),
    limiter: new SlidingWindowLimiter(config.maxSendsPerMinute),
  };
}

function formatMessageLine(m: StoredMessage, names: NameResolver): string {
  const out = names.message(m);
  const who = out.from_me ? 'me' : (out.sender.name ?? out.sender.jid ?? '?');
  const body = safeLine(m.text) || (m.media ? `[${m.type}${m.media.fileName ? ` ${safeLine(m.media.fileName)}` : ''}]` : `[${m.type}]`);
  return `${out.timestamp ?? '?'}  ${safeLine(who)}: ${body}`;
}

const GLOBAL = { 'data-dir': { type: 'string' }, help: { type: 'boolean', short: 'h' } } as const;

export async function run(argv: string[], options: CliOptions = {}): Promise<number> {
  const env = options.env ?? process.env;
  const io: Io = options.io ?? {
    out: (t) => void process.stdout.write(t),
    err: (t) => void process.stderr.write(t),
  };
  const say = (text = ''): void => io.out(`${text}\n`);
  const warn = (text = ''): void => io.err(`${text}\n`);

  try {
    if (argv.includes('--version') || argv.includes('-v')) {
      say(packageVersion());
      return 0;
    }
    const [command, ...rest] = argv;
    if (!command || command === '--help' || command === '-h' || command === 'help') {
      say(helpText());
      return command ? 0 : 1;
    }
    if (rest.includes('--help') || rest.includes('-h')) {
      say(helpText());
      return 0;
    }

    const make = options.createClient ?? defaultCreateClient;

    switch (command) {
      case 'setup':
      case 'link':
        return await commandLink(rest, command === 'setup');
      case 'serve':
        return await commandServe(rest);
      case 'status':
        return await commandStatus(rest);
      case 'chats':
        return commandChats(rest);
      case 'search':
        return await commandSearch(rest);
      case 'messages':
        return await commandMessages(rest);
      case 'send':
        return await commandSend(rest);
      case 'config':
        return commandConfig(rest);
      case 'install-service':
        return await commandService(rest, true);
      case 'uninstall-service':
        return await commandService(rest, false);
      case 'logout':
        return await commandLogout(rest);
      default:
        throw new UsageError(`Unknown command "${command}".`);
    }

    // ---- commands -------------------------------------------------------

    function parse<T extends Record<string, { type: 'string' | 'boolean'; short?: string }>>(args: string[], extra: T) {
      return parseArgs({ args, options: { ...GLOBAL, ...extra }, allowPositionals: true, strict: true });
    }

    function configFrom(values: Record<string, unknown>, extra: Record<string, string | undefined> = {}): Config {
      const dataDir = values['data-dir'] as string | undefined;
      const merged = envFor(env, {
        HOST: values['host'] as string | undefined,
        PORT: values['port'] as string | undefined,
        PUBLIC_URL: values['public-url'] as string | undefined,
        SEND_DIR: values['send-dir'] as string | undefined,
        READ_ONLY: values['read-only'] ? '1' : undefined,
        FAKE: values['fake'] ? '1' : undefined,
        ...(dataDir ? { DATA_DIR: dataDir } : {}),
        ...extra,
      });
      return loadConfig(merged);
    }

    function clientInput(config: Config): { command: string; args: string[]; env?: Record<string, string> } {
      const launch = defaultLaunch();
      const vars: Record<string, string> = {};
      if (env[`${ENV_PREFIX}DATA_DIR`]) vars[`${ENV_PREFIX}DATA_DIR`] = config.dataDir;
      if (config.readOnly) vars[`${ENV_PREFIX}READ_ONLY`] = '1';
      if (config.sendDir) vars[`${ENV_PREFIX}SEND_DIR`] = config.sendDir;
      return { ...launch, ...(Object.keys(vars).length > 0 ? { env: vars } : {}) };
    }

    function printClientConfigs(config: Config): void {
      say(renderConfigHelp(clientInput(config)));
    }

    async function commandLink(args: string[], guided: boolean): Promise<number> {
      const { values } = parse(args, {
        'no-web': { type: 'boolean' },
        settle: { type: 'string' },
        fake: { type: 'boolean' },
        port: { type: 'string' },
        yes: { type: 'boolean' },
        client: { type: 'string' },
        'dry-run': { type: 'boolean' },
        'no-link': { type: 'boolean' },
        'qr-timeout': { type: 'string' },
      });
      const unattended = values.yes ?? false;
      if (!guided && (unattended || values.client || values['dry-run'] || values['no-link'] || values['qr-timeout'])) {
        throw new UsageError(`These options belong to \`${APP_NAME} setup --yes\`.`);
      }
      if (!unattended && (values.client || values['dry-run'] || values['no-link'] || values['qr-timeout'])) {
        throw new UsageError('--client, --dry-run, --no-link and --qr-timeout need --yes.');
      }
      const settleMs = intOption('settle', values.settle, 30, 0, 3600) * 1000;
      const qrTimeoutMs = intOption('qr-timeout', values['qr-timeout'], 180, 1, 86_400) * 1000;
      const config = configFrom(values);
      if (unattended) {
        const wanted = values.client ?? 'auto';
        if (wanted !== 'auto' && wanted !== 'all' && !(CLIENT_NAMES as readonly string[]).includes(wanted)) {
          throw new UsageError(`--client must be one of: ${CLIENT_NAMES.join(', ')}, all, auto.`);
        }
        const outcomes = await installClients({
          selection: wanted === 'auto' || wanted === 'all' ? wanted : [wanted as ClientName],
          env,
          dryRun: values['dry-run'] ?? false,
          launch: clientInput(config),
        });
        for (const o of outcomes) say(describeOutcome(o));
        const failed = outcomes.some((o) => o.status === 'failed');
        if (values['no-link'] || values['dry-run']) {
          say(
            failed
              ? 'NEXT: fix the client configuration above, then run it again'
              : values['dry-run']
                ? `NEXT: run \`${APP_NAME} setup --yes\` without --dry-run to apply this`
                : `NEXT: restart your MCP client, then run \`${APP_NAME} link\` to link WhatsApp`,
          );
          return failed ? 1 : 0;
        }
      }
      ensureDirs(config);
      const release = config.fake ? () => undefined : acquireInstanceLock(config);
      const store = new SqliteStore(config.fake ? ':memory:' : dbPath(config));
      let client: WhatsAppClient;
      if (options.createClient || config.fake) {
        client = await make(config);
      } else {
        // `link` always needs the real client, even before a session exists.
        const { createBaileysClient } = await import('./whatsapp/baileys.js');
        client = createBaileysClient(config, stderrLogger());
      }
      const detach = attachSync(client, store, (m) => warn(`[sync] ${m}`));

      let lastEvent = Date.now();
      const touch = (): void => {
        lastEvent = Date.now();
      };
      client.on('message', touch);
      client.on('chats', touch);
      client.on('contacts', touch);
      let lastQr: string | null = null;
      client.on('status', (status) => {
        if (status.state === 'awaiting_qr' && status.qr && status.qr !== lastQr) {
          lastQr = status.qr;
          void renderQrTerminal(status.qr).then((art) => {
            say('\nScan this QR code in WhatsApp: Settings > Linked devices > Link a device\n');
            say(art);
            if (unattended) say('NEXT: scan the QR code with WhatsApp > Settings > Linked devices');
          });
        } else if (status.state === 'logged_out') {
          warn(`Logged out: ${status.lastDisconnect ?? 'the session was revoked'}. Run \`${APP_NAME} link\` again.`);
        }
      });

      const limiter = new SlidingWindowLimiter(config.maxSendsPerMinute);
      let web: Awaited<ReturnType<typeof startHttpServer>> | null = null;
      let interrupted = false;
      const onSigint = (): void => {
        interrupted = true;
      };
      process.once('SIGINT', onSigint);
      try {
        if (!values['no-web']) {
          const webConfig: Config = { ...config, host: '127.0.0.1' };
          web = await startHttpServer({
            config: webConfig,
            ownerToken: resolveOwnerToken(config),
            createMcpServer: () => buildMcpServer({ config, store, client, limiter }),
            getStatus: () => client.status(),
          });
          say(`Local link page: ${web.url}/link`);
          say(`Sign in with the owner token stored in ${ownerTokenPath(config)}`);
        }
        await client.start();
        const opened = await waitForState(client, (s) => s === 'open' || s === 'logged_out', unattended ? qrTimeoutMs : 24 * 3600 * 1000);
        if (!opened && unattended) {
          warn(`The QR code was not scanned within ${qrTimeoutMs / 1000} seconds.`);
          say(`NEXT: scan the QR code with WhatsApp > Settings > Linked devices then run \`${APP_NAME} link\` again`);
          return 2;
        }
        if (!opened || client.status().state !== 'open') {
          throw new CliError('Linking did not complete.');
        }
        const me = client.status().me;
        say(`\nLinked account: ${me?.name ?? 'unknown'} (${me?.jid ?? 'unknown'})`);
        say('Syncing history. Press Ctrl-C to stop waiting.');
        touch();
        while (!interrupted && Date.now() - lastEvent < settleMs) {
          await new Promise((r) => setTimeout(r, Math.min(250, Math.max(10, settleMs / 4))));
        }
        say(`\nDatabase: ${store.countChats()} chats, ${store.countMessages()} messages.\n`);
        printClientConfigs(config);
        if (guided) {
          say(`To keep it running in the background: ${APP_NAME} install-service`);
          if (process.platform === 'darwin' || process.platform === 'linux' || process.platform === 'win32') {
            say(serviceHelp(process.platform));
          }
          say(ALWAYS_ON);
        }
        if (unattended) say('NEXT: restart your MCP client so it loads the server, then ask it to list your WhatsApp chats');
        return 0;
      } finally {
        process.off('SIGINT', onSigint);
        detach();
        await web?.close();
        await client.stop();
        store.close();
        release();
      }
    }

    async function commandServe(args: string[]): Promise<number> {
      const { values } = parse(args, {
        http: { type: 'boolean' },
        host: { type: 'string' },
        port: { type: 'string' },
        'public-url': { type: 'string' },
        'read-only': { type: 'boolean' },
        'send-dir': { type: 'string' },
        fake: { type: 'boolean' },
      });
      const config = configFrom(values);
      const log = (text: string): void => warn(`[${APP_NAME}] ${text}`);
      ensureDirs(config);
      const release = config.fake ? () => undefined : acquireInstanceLock(config);
      const store = new SqliteStore(config.fake ? ':memory:' : dbPath(config));
      const client = await make(config);
      const detach = attachSync(client, store, log);
      if (client instanceof UnlinkedClient) {
        log(`No linked account yet: tools answer "not linked". Run \`${APP_NAME} link\`.`);
      } else {
        await client.start();
      }
      const limiter = new SlidingWindowLimiter(config.maxSendsPerMinute);
      const createServer = () => buildMcpServer({ config, store, client, limiter });

      let closeHttp: (() => Promise<void>) | null = null;
      let transport: StdioServerTransport | null = null;
      if (values.http) {
        const tokenFile = ownerTokenPath(config);
        const fresh = !config.ownerToken && !existsSync(tokenFile);
        const ownerToken = resolveOwnerToken(config);
        const handle = await startHttpServer({
          config,
          ownerToken,
          createMcpServer: createServer,
          getStatus: () => client.status(),
        });
        closeHttp = () => handle.close();
        log(`Listening on ${handle.url}`);
        log(`Connector URL to paste in claude.ai: ${handle.mcpUrl}`);
        if (!config.publicUrl) {
          log(`No public URL set: ${handle.mcpUrl} only works locally. Set ${ENV_PREFIX}PUBLIC_URL to your tunnel's https URL for claude.ai.`);
        }
        if (fresh) log(`Owner token (shown once): ${ownerToken}`);
        log(`Owner token file: ${tokenFile}`);
      } else {
        transport = new StdioServerTransport();
        await createServer().connect(transport);
        log('MCP server ready on stdio.');
      }

      await new Promise<void>((resolve) => {
        const stop = (): void => resolve();
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
        if (transport) {
          process.stdin.once('end', stop);
          process.stdin.once('close', stop);
        }
      });
      detach();
      await closeHttp?.();
      await client.stop();
      store.close();
      release();
      return 0;
    }

    async function commandStatus(args: string[]): Promise<number> {
      const { values } = parse(args, {});
      const config = configFrom(values);
      const linked = hasLinkedSession(config.dataDir);
      say(`Data directory: ${config.dataDir}`);
      say(`WhatsApp session: ${linked ? 'linked (session on disk)' : `not linked, run \`${APP_NAME} link\``}`);
      const holder = lockHolder(config);
      say(`Server process: ${holder ? `running (pid ${holder})` : 'not running'}`);
      if (existsSync(dbPath(config))) {
        const store = new SqliteStore(dbPath(config));
        say(`Database: ${store.countChats()} chats, ${store.countMessages()} messages`);
        store.close();
      } else {
        say('Database: empty');
      }
      const platform = process.platform;
      if (platform === 'darwin' || platform === 'linux' || platform === 'win32') {
        const info = await serviceStatus({ platform: platform as ServicePlatform });
        say(`Background service: ${info.installed ? info.detail : 'not installed'}`);
      } else {
        say('Background service: not supported on this OS by this command');
      }
      say(`Connector URL: ${config.publicUrl ? `${config.publicUrl}/mcp` : `http://${config.host}:${config.port}/mcp (local only, set ${ENV_PREFIX}PUBLIC_URL)`}`);
      say(`Mode: ${config.readOnly ? 'read-only' : 'read and send'}`);
      return 0;
    }

    function commandChats(args: string[]): number {
      const { values } = parse(args, {
        query: { type: 'string' },
        groups: { type: 'boolean' },
        limit: { type: 'string' },
        json: { type: 'boolean' },
      });
      const config = configFrom(values);
      const store = openStoreAt(config, true);
      try {
        const limit = intOption('limit', values.limit, 30, 1, 1000);
        const chats = store.listChats({
          ...(values.query ? { query: values.query } : {}),
          groupsOnly: values.groups ?? false,
          limit,
        });
        const names = new NameResolver(store, new UnlinkedClient().status());
        if (values.json) {
          say(JSON.stringify(chats.map((c) => names.chat(c)), null, 2));
        } else if (chats.length === 0) {
          say('No chats found.');
        } else {
          for (const c of chats) {
            say(`${isoUtc(c.lastMessageAt) ?? '-'}  ${safeLine(c.name ?? c.jid)}  ${c.jid}${c.isGroup ? '  (group)' : ''}`);
          }
        }
        return 0;
      } finally {
        store.close();
      }
    }

    async function commandSearch(args: string[]): Promise<number> {
      const { values, positionals } = parse(args, {
        chat: { type: 'string' },
        limit: { type: 'string' },
        json: { type: 'boolean' },
      });
      const text = positionals.join(' ').trim();
      if (!text) throw new UsageError('search needs the text to look for.');
      const config = configFrom(values);
      const store = openStoreAt(config, true);
      try {
        const limit = intOption('limit', values.limit, 20, 1, 500);
        let chatJid: string | undefined;
        if (values.chat) {
          chatJid = (await resolveChat(offlineContext(config, store), values.chat)).jid;
        }
        const hits = store.searchMessages(text, { ...(chatJid ? { chatJid } : {}), limit });
        const names = new NameResolver(store, new UnlinkedClient().status());
        if (values.json) {
          say(JSON.stringify(hits.map((h) => ({ message: names.message(h.message), snippet: h.snippet })), null, 2));
        } else if (hits.length === 0) {
          say('No matches.');
        } else {
          for (const h of hits) {
            say(`${safeLine(h.chatName ?? h.message.chatJid)}  ${formatMessageLine(h.message, names)}`);
          }
        }
        return 0;
      } finally {
        store.close();
      }
    }

    async function commandMessages(args: string[]): Promise<number> {
      const { values, positionals } = parse(args, {
        limit: { type: 'string' },
        before: { type: 'string' },
        json: { type: 'boolean' },
      });
      const chat = positionals.join(' ').trim();
      if (!chat) throw new UsageError('messages needs a chat name, number or JID.');
      const config = configFrom(values);
      const store = openStoreAt(config, true);
      try {
        const limit = intOption('limit', values.limit, 20, 1, 500);
        const target = await resolveChat(offlineContext(config, store), chat);
        let before: number | undefined;
        if (values.before) {
          before = Date.parse(/(Z|[+-]\d{2}:?\d{2})$/i.test(values.before) || values.before.length <= 10 ? values.before : `${values.before}Z`);
          if (Number.isNaN(before)) throw new UsageError('--before must be an ISO 8601 date.');
        }
        const rows = store.listMessages({ chatJid: target.jid, ...(before !== undefined ? { before } : {}), limit, newestFirst: true }).reverse();
        const names = new NameResolver(store, new UnlinkedClient().status());
        if (values.json) say(JSON.stringify(rows.map((m) => names.message(m)), null, 2));
        else if (rows.length === 0) say('No messages.');
        else for (const m of rows) say(formatMessageLine(m, names));
        return 0;
      } finally {
        store.close();
      }
    }

    async function commandSend(args: string[]): Promise<number> {
      const { values, positionals } = parse(args, { yes: { type: 'boolean' }, fake: { type: 'boolean' }, 'read-only': { type: 'boolean' } });
      const [chat, ...words] = positionals;
      const text = words.join(' ');
      if (!chat || text.trim() === '') throw new UsageError('send needs a chat and a non-empty text: send <chat> <text> --yes');
      const config = configFrom(values);
      if (config.readOnly) throw new CliError('Read-only mode is on: sending is disabled.');
      const store = config.fake ? new SqliteStore(':memory:') : openStoreAt(config, true);
      try {
        if (!values.yes) {
          let target;
          try {
            target = await resolveChat(offlineContext(config, store), chat, { forSend: true });
          } catch (error) {
            if (error instanceof ToolError) throw new CliError(error.message);
            throw error;
          }
          say(`Would send to ${target.name ?? target.jid} (${target.jid}):`);
          say(text);
          say('\nNothing was sent. Add --yes to send it.');
          return 0;
        }
        const holder = config.fake ? null : lockHolder(config);
        if (holder) {
          throw new CliError(`A ${APP_NAME} server is running (pid ${holder}) and holds the WhatsApp session. Send through your MCP client, or stop the server first.`);
        }
        const release = config.fake ? () => undefined : acquireInstanceLock(config);
        const client = await make(config);
        try {
          if (client instanceof UnlinkedClient) throw new CliError(`not linked: run \`${APP_NAME} link\` first.`);
          const detach = attachSync(client, store, (m) => warn(`[sync] ${m}`));
          await client.start();
          if (!(await waitForState(client, (s) => s === 'open', 30_000))) {
            throw new CliError('Could not connect to WhatsApp within 30 seconds.');
          }
          const ctx: ToolContext = { config, store, client, limiter: new SlidingWindowLimiter(config.maxSendsPerMinute) };
          let target;
          try {
            target = await resolveChat(ctx, chat, { forSend: true });
          } catch (error) {
            if (error instanceof ToolError) throw new CliError(error.message);
            throw error;
          }
          const sent = await client.sendText(target.jid, text);
          detach();
          say(`Sent to ${target.name ?? target.jid} (${target.jid}). Message id: ${sent.id}`);
          return 0;
        } finally {
          await client.stop();
          release();
        }
      } finally {
        store.close();
      }
    }

    function commandConfig(args: string[]): number {
      const { values } = parse(args, {
        client: { type: 'string' },
        'read-only': { type: 'boolean' },
        'send-dir': { type: 'string' },
      });
      const only = values.client as string | undefined;
      if (only && !(CLIENT_NAMES as readonly string[]).includes(only)) {
        throw new UsageError(`--client must be one of: ${CLIENT_NAMES.join(', ')}.`);
      }
      const config = configFrom(values);
      say(renderConfigHelp(clientInput(config), only as ClientName | undefined));
      return 0;
    }

    async function commandService(args: string[], install: boolean): Promise<number> {
      const { values } = parse(args, { 'dry-run': { type: 'boolean' } });
      const config = configFrom(values);
      const platform = process.platform;
      if (platform !== 'darwin' && platform !== 'linux' && platform !== 'win32') {
        throw new CliError(`Background service is not supported on ${platform}. Run \`${APP_NAME} serve --http\` in a terminal or use Docker.`);
      }
      const dryRun = values['dry-run'] ?? false;
      const forwarded: Record<string, string> = {};
      for (const name of ['PUBLIC_URL', 'HOST', 'PORT', 'READ_ONLY', 'SEND_DIR', 'MAX_SENDS_PER_MINUTE']) {
        const value = env[`${ENV_PREFIX}${name}`];
        if (value) forwarded[`${ENV_PREFIX}${name}`] = value;
      }
      const request = { platform: platform as ServicePlatform, dryRun };
      const result = install
        ? await installService({ ...request, dataDir: config.dataDir, env: forwarded })
        : await uninstallService({ ...request, dataDir: config.dataDir });
      say(`${install ? 'Service file' : 'Service file to remove'}: ${result.filePath}`);
      if (install && dryRun) say(`\n${result.content}`);
      for (const argv of result.commands) say(`${dryRun ? 'Would run' : 'Ran'}: ${argv.join(' ')}`);
      for (const note of result.notes) say(note);
      if (install) say(serviceHelp(result.platform));
      if (dryRun) say('\nDry run: nothing was written or run.');
      else if (install) say(`\nThe server now runs in the background. Connector URL: ${config.publicUrl ? `${config.publicUrl}/mcp` : `http://${config.host}:${config.port}/mcp`}`);
      return 0;
    }

    async function commandLogout(args: string[]): Promise<number> {
      const { values } = parse(args, { fake: { type: 'boolean' } });
      const config = configFrom(values);
      if (!config.fake && !(hasLinkedSession(config.dataDir))) {
        say('No linked account: nothing to do.');
        return 0;
      }
      const holder = config.fake ? null : lockHolder(config);
      if (holder) throw new CliError(`A ${APP_NAME} server is running (pid ${holder}). Stop it first, then run logout.`);
      ensureDirs(config);
      const release = config.fake ? () => undefined : acquireInstanceLock(config);
      const client = await make(config);
      try {
        await client.start();
        await waitForState(client, (s) => s === 'open' || s === 'logged_out', 30_000);
        await client.logout();
        say('Logged out: this device was unlinked from WhatsApp and the local session was erased.');
        say(`Your local messages were kept in ${dbPath(config)}. Delete ${config.dataDir} to remove everything.`);
        return 0;
      } finally {
        await client.stop();
        release();
      }
    }
  } catch (error) {
    if (error instanceof UsageError || (error as { code?: string }).code?.startsWith('ERR_PARSE_ARGS')) {
      warn(`Error: ${(error as Error).message}`);
      warn(`Run \`${APP_NAME} --help\` for usage.`);
      return 2;
    }
    warn(`Error: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

function isMain(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  run(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error: unknown) => {
      process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(1);
    },
  );
}
