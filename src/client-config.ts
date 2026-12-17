/**
 * Ready-to-paste MCP client configurations for the stdio mode.
 *
 * Every JSON block is produced with `JSON.stringify`, so backslashes in Windows
 * paths are escaped correctly and the output is strict JSON (no comments, no
 * trailing commas) that every client accepts.
 */
import { APP_NAME } from './brand.js';

export type ClientName = 'claude-desktop' | 'claude-code' | 'cursor' | 'vscode' | 'windsurf' | 'cline';

export const CLIENT_NAMES: readonly ClientName[] = [
  'claude-desktop',
  'claude-code',
  'cursor',
  'vscode',
  'windsurf',
  'cline',
];

export interface ClientConfigInput {
  command: string;
  args: string[];
  env?: Record<string, string>;
  /** Server key inside the client's config. Defaults to the app name. */
  serverName?: string;
  /** Target OS. Windows wraps `npx` in `cmd /c`, which GUI clients need. Defaults to the current OS. */
  platform?: NodeJS.Platform;
}

/** The standard launch command: `npx -y <app> serve`. */
export function defaultLaunch(): Pick<ClientConfigInput, 'command' | 'args'> {
  return { command: 'npx', args: ['-y', APP_NAME, 'serve'] };
}

function launch(input: ClientConfigInput): { command: string; args: string[] } {
  if (input.platform === 'win32' && /^npx(\.cmd)?$/i.test(input.command)) {
    return { command: 'cmd', args: ['/c', 'npx', ...input.args] };
  }
  return { command: input.command, args: input.args };
}

function hasEnv(env: Record<string, string> | undefined): env is Record<string, string> {
  return env !== undefined && Object.keys(env).length > 0;
}

function entry(input: ClientConfigInput, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const { command, args } = launch(input);
  return { ...extra, command, args, ...(hasEnv(input.env) ? { env: input.env } : {}) };
}

function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function shellQuote(word: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`;
}

export function renderClientConfigs(input: ClientConfigInput): Record<ClientName, string> {
  const name = input.serverName ?? APP_NAME;
  const { command, args } = launch(input);
  const envFlags = hasEnv(input.env) ? Object.entries(input.env).flatMap(([k, v]) => ['-e', `${k}=${v}`]) : [];
  const claudeCode = ['claude', 'mcp', 'add', name, ...envFlags, '--', command, ...args].map(shellQuote).join(' ');
  return {
    'claude-desktop': json({ mcpServers: { [name]: entry(input) } }),
    'claude-code': `${claudeCode}\n`,
    cursor: json({ mcpServers: { [name]: entry(input) } }),
    vscode: json({ servers: { [name]: entry(input, { type: 'stdio' }) } }),
    windsurf: json({ mcpServers: { [name]: entry(input) } }),
    cline: json({ mcpServers: { [name]: entry(input, { disabled: false }) } }),
  };
}

/** Where each client reads its configuration, per OS. */
export function clientConfigPaths(platform: NodeJS.Platform): Record<ClientName, string> {
  const win = platform === 'win32';
  const mac = platform === 'darwin';
  return {
    'claude-desktop': win
      ? '%APPDATA%\\Claude\\claude_desktop_config.json'
      : mac
        ? '~/Library/Application Support/Claude/claude_desktop_config.json'
        : '~/.config/Claude/claude_desktop_config.json',
    'claude-code': 'run the command in a terminal (stored in ~/.claude.json)',
    cursor: win ? '%USERPROFILE%\\.cursor\\mcp.json' : '~/.cursor/mcp.json',
    vscode: '.vscode/mcp.json in your workspace (or "MCP: Open User Configuration" in the command palette)',
    windsurf: win ? '%USERPROFILE%\\.codeium\\windsurf\\mcp_config.json' : '~/.codeium/windsurf/mcp_config.json',
    cline: 'Cline panel > MCP Servers > Configure MCP Servers (opens cline_mcp_settings.json)',
  };
}

const TITLES: Record<ClientName, string> = {
  'claude-desktop': 'Claude Desktop',
  'claude-code': 'Claude Code',
  cursor: 'Cursor',
  vscode: 'VS Code',
  windsurf: 'Windsurf',
  cline: 'Cline',
};

/** Help text for `wamcp config`: every block with its destination. */
export function renderConfigHelp(input: ClientConfigInput, only?: ClientName): string {
  const platform = input.platform ?? process.platform;
  const blocks = renderClientConfigs({ ...input, platform });
  const paths = clientConfigPaths(platform);
  const names = only ? [only] : CLIENT_NAMES;
  const sections = names.map((n) => `## ${TITLES[n]}\nFile: ${paths[n]}\n\n${blocks[n]}`);
  return [
    `Paste one of these into your MCP client, then restart the client.`,
    `Stdio mode runs ${APP_NAME} on your own machine: your WhatsApp session never leaves it.`,
    `If you add Windows paths by hand, double every backslash ("C:\\\\Users\\\\you") or use forward slashes.`,
    '',
    ...sections,
  ].join('\n');
}
