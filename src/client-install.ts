import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { APP_NAME } from './brand.js';
import { renderClientConfigs, type ClientConfigInput, type ClientName } from './client-config.js';

const execFileAsync = promisify(execFile);

/** Key under which this server is registered in every client. */
export const SERVER_KEY = APP_NAME;

/** Clients whose configuration this module can write by itself. */
export const INSTALLABLE_CLIENTS: readonly ClientName[] = ['claude-desktop', 'claude-code', 'cursor', 'vscode', 'windsurf'];

export type InstallStatus =
  | 'written'
  | 'unchanged'
  | 'would-write'
  | 'ran-command'
  | 'would-run-command'
  | 'invalid-json'
  | 'not-detected'
  | 'manual'
  | 'failed';

export interface InstallOutcome {
  client: ClientName;
  status: InstallStatus;
  file?: string;
  backup?: string;
  /** Block or command the user can paste by hand when nothing was written. */
  manual?: string;
  detail?: string;
}

export interface InstallOptions {
  /** Which clients: explicit names, or `auto` (detected ones) / `all`. */
  selection: ClientName[] | 'auto' | 'all';
  env: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  dryRun?: boolean;
  launch: Pick<ClientConfigInput, 'command' | 'args' | 'env'>;
  /** Runs an external command; replaced in tests. */
  exec?: (command: string, args: string[]) => Promise<void>;
}

export function homeDir(env: Record<string, string | undefined>): string {
  return env['HOME'] || env['USERPROFILE'] || homedir();
}

/** Where each JSON client keeps its user-level MCP configuration. */
export function clientFiles(
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform,
): Partial<Record<ClientName, { file: string; dirToDetect: string }>> {
  const home = homeDir(env);
  const appData = env['APPDATA'] || path.join(home, 'AppData', 'Roaming');
  const supportDir =
    platform === 'win32' ? appData : platform === 'darwin' ? path.join(home, 'Library', 'Application Support') : path.join(home, '.config');
  const claudeDir = path.join(supportDir, 'Claude');
  const codeUser = path.join(supportDir, 'Code', 'User');
  const windsurfDir = path.join(home, '.codeium', 'windsurf');
  const cursorDir = path.join(home, '.cursor');
  return {
    'claude-desktop': { file: path.join(claudeDir, 'claude_desktop_config.json'), dirToDetect: claudeDir },
    cursor: { file: path.join(cursorDir, 'mcp.json'), dirToDetect: cursorDir },
    windsurf: { file: path.join(windsurfDir, 'mcp_config.json'), dirToDetect: windsurfDir },
    vscode: { file: path.join(codeUser, 'mcp.json'), dirToDetect: codeUser },
  };
}

async function isDirectory(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isDirectory();
  } catch {
    return false;
  }
}

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

/** True when an executable called `name` is on the PATH of `env`. */
export async function findOnPath(name: string, env: Record<string, string | undefined>, platform: NodeJS.Platform): Promise<boolean> {
  const dirs = (env['PATH'] ?? '').split(platform === 'win32' ? ';' : ':').filter(Boolean);
  const exts = platform === 'win32' ? (env['PATHEXT'] ?? '.EXE;.CMD;.BAT').split(';') : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      try {
        await access(path.join(dir, name + ext), constants.X_OK);
        return true;
      } catch {
        // keep looking
      }
    }
  }
  return false;
}

async function defaultExec(command: string, args: string[]): Promise<void> {
  await execFileAsync(command, args, { timeout: 60_000 });
}

function claudeCodeArgs(launch: InstallOptions['launch']): string[] {
  const envFlags = Object.entries(launch.env ?? {}).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
  return ['mcp', 'add', SERVER_KEY, ...envFlags, '--', launch.command, ...launch.args];
}

function blockFor(client: ClientName, launch: InstallOptions['launch'], platform: NodeJS.Platform): string {
  return renderClientConfigs({ ...launch, serverName: SERVER_KEY, platform })[client];
}

/** Extracts the one server entry (and the container key it belongs under) from a rendered block. */
function entryOf(block: string): { container: string; entry: unknown } {
  const parsed = JSON.parse(block) as Record<string, Record<string, unknown>>;
  const container = Object.keys(parsed)[0] as string;
  return { container, entry: (parsed[container] as Record<string, unknown>)[SERVER_KEY] };
}

async function installJson(
  client: ClientName,
  file: string,
  block: string,
  dryRun: boolean,
): Promise<InstallOutcome> {
  const { container, entry } = entryOf(block);
  let root: Record<string, unknown> = {};
  const present = await exists(file);
  if (present) {
    const text = await readFile(file, 'utf8');
    if (text.trim().length > 0) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        return { client, status: 'invalid-json', file, manual: block, detail: 'The existing file is not valid JSON, so it was left untouched.' };
      }
      const section = (parsed as Record<string, unknown> | null)?.[container];
      const rootIsObject = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed);
      if (!rootIsObject || (section !== undefined && (section === null || typeof section !== 'object' || Array.isArray(section)))) {
        return { client, status: 'invalid-json', file, manual: block, detail: `The existing file does not have the expected shape (an object with "${container}" as an object), so it was left untouched.` };
      }
      root = parsed as Record<string, unknown>;
    }
  }
  const servers = { ...((root[container] as Record<string, unknown> | undefined) ?? {}) };
  if (JSON.stringify(servers[SERVER_KEY]) === JSON.stringify(entry)) return { client, status: 'unchanged', file };
  servers[SERVER_KEY] = entry;
  const next = `${JSON.stringify({ ...root, [container]: servers }, null, 2)}\n`;
  if (dryRun) return { client, status: 'would-write', file };
  await mkdir(path.dirname(file), { recursive: true });
  let backup: string | undefined;
  if (present) {
    backup = `${file}.bak`;
    await copyFile(file, backup);
  }
  await writeFile(file, next);
  return { client, status: 'written', file, ...(backup ? { backup } : {}) };
}

/**
 * Registers this server in the chosen MCP clients without ever dropping what
 * is already configured: only the `wamcp` entry is added or replaced, a
 * `.bak` copy is made first, and a file that is not valid JSON is not touched.
 */
export async function installClients(opts: InstallOptions): Promise<InstallOutcome[]> {
  const platform = opts.platform ?? process.platform;
  const files = clientFiles(opts.env, platform);
  const dryRun = opts.dryRun ?? false;
  const exec = opts.exec ?? defaultExec;
  const hasClaude = await findOnPath('claude', opts.env, platform);

  let clients: ClientName[];
  const auto = opts.selection === 'auto';
  if (opts.selection === 'all') clients = [...INSTALLABLE_CLIENTS];
  else if (auto) {
    clients = [];
    for (const c of INSTALLABLE_CLIENTS) {
      const info = files[c];
      if (c === 'claude-code' ? hasClaude : info && (await isDirectory(info.dirToDetect))) clients.push(c);
    }
  } else clients = opts.selection as ClientName[];

  const outcomes: InstallOutcome[] = [];
  if (auto && clients.length === 0) {
    outcomes.push({ client: 'claude-desktop', status: 'not-detected', detail: 'No supported MCP client was detected. Use --client <name>, or run `config` and paste a block.' });
    return outcomes;
  }
  for (const client of clients) {
    const block = blockFor(client, opts.launch, platform);
    try {
      if (client === 'claude-code') {
        const args = claudeCodeArgs(opts.launch);
        const command = `claude ${args.join(' ')}`;
        if (!hasClaude) {
          outcomes.push({ client, status: 'manual', manual: block, detail: 'The `claude` command was not found. Run this once it is installed.' });
        } else if (dryRun) {
          outcomes.push({ client, status: 'would-run-command', detail: command });
        } else {
          try {
            await exec('claude', args);
            outcomes.push({ client, status: 'ran-command', detail: command });
          } catch (error) {
            outcomes.push({ client, status: 'failed', manual: block, detail: `\`${command}\` failed (${error instanceof Error ? error.message.split('\n')[0] : String(error)}). It may already be registered.` });
          }
        }
        continue;
      }
      const info = files[client];
      if (!info) {
        outcomes.push({ client, status: 'manual', manual: block, detail: 'This client has no fixed user-level config file: paste the block.' });
        continue;
      }
      outcomes.push(await installJson(client, info.file, block, dryRun));
    } catch (error) {
      outcomes.push({ client, status: 'failed', manual: block, detail: error instanceof Error ? error.message : String(error) });
    }
  }
  return outcomes;
}

export function describeOutcome(o: InstallOutcome): string {
  const lines: string[] = [];
  const where = o.file ? ` ${o.file}` : '';
  switch (o.status) {
    case 'written':
      lines.push(`${o.client}: added "${SERVER_KEY}" to${where}${o.backup ? ` (backup: ${o.backup})` : ''}`);
      break;
    case 'unchanged':
      lines.push(`${o.client}: already configured in${where}`);
      break;
    case 'would-write':
      lines.push(`${o.client}: would add "${SERVER_KEY}" to${where} (dry run)`);
      break;
    case 'ran-command':
      lines.push(`${o.client}: ran ${o.detail}`);
      break;
    case 'would-run-command':
      lines.push(`${o.client}: would run ${o.detail} (dry run)`);
      break;
    case 'not-detected':
      lines.push(o.detail ?? 'No client detected.');
      break;
    default:
      lines.push(`${o.client}: ${o.status === 'invalid-json' ? 'left untouched' : 'not configured'}${where}. ${o.detail ?? ''}`.trim());
      if (o.manual) lines.push('Paste this yourself:', o.manual.trimEnd());
  }
  return lines.join('\n');
}
