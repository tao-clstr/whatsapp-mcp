import { describe, expect, it } from 'vitest';
import { APP_NAME } from '../src/brand.js';
import {
  CLIENT_NAMES,
  clientConfigPaths,
  defaultLaunch,
  renderClientConfigs,
  renderConfigHelp,
} from '../src/client-config.js';

const base = { ...defaultLaunch(), env: { WAMCP_DATA_DIR: 'C:\\Users\\Ana Maria\\.wamcp' } };

describe('renderClientConfigs', () => {
  it('uses npx -y <app> serve by default', () => {
    expect(defaultLaunch()).toEqual({ command: 'npx', args: ['-y', APP_NAME, 'serve'] });
  });

  it('produces strict JSON for every JSON client', () => {
    const out = renderClientConfigs({ ...base, platform: 'linux' });
    for (const name of CLIENT_NAMES.filter((n) => n !== 'claude-code')) {
      const parsed = JSON.parse(out[name]) as Record<string, Record<string, { command: string; args: string[] }>>;
      const servers = parsed.mcpServers ?? parsed.servers;
      expect(servers?.[APP_NAME]?.command).toBe('npx');
      expect(servers?.[APP_NAME]?.args).toEqual(['-y', APP_NAME, 'serve']);
    }
  });

  it('keeps Windows backslashes intact through a JSON round trip', () => {
    const out = renderClientConfigs({ ...base, platform: 'linux' });
    const parsed = JSON.parse(out['claude-desktop']) as { mcpServers: Record<string, { env: Record<string, string> }> };
    expect(parsed.mcpServers[APP_NAME]?.env.WAMCP_DATA_DIR).toBe('C:\\Users\\Ana Maria\\.wamcp');
    expect(out['claude-desktop']).toContain('C:\\\\Users\\\\Ana Maria');
  });

  it('wraps npx in cmd /c on Windows', () => {
    const out = renderClientConfigs({ ...base, platform: 'win32' });
    const parsed = JSON.parse(out.cursor) as { mcpServers: Record<string, { command: string; args: string[] }> };
    expect(parsed.mcpServers[APP_NAME]).toMatchObject({ command: 'cmd', args: ['/c', 'npx', '-y', APP_NAME, 'serve'] });
  });

  it('uses the servers key and a stdio type for VS Code', () => {
    const parsed = JSON.parse(renderClientConfigs({ ...base, platform: 'linux' }).vscode) as {
      servers: Record<string, { type: string }>;
    };
    expect(parsed.servers[APP_NAME]?.type).toBe('stdio');
  });

  it('omits env when it is empty', () => {
    const out = renderClientConfigs({ ...defaultLaunch(), platform: 'linux' });
    expect(out.cursor).not.toContain('"env"');
    expect(out['claude-code']).toBe(`claude mcp add ${APP_NAME} -- npx -y ${APP_NAME} serve\n`);
  });

  it('quotes the Claude Code command line', () => {
    const out = renderClientConfigs({ ...base, platform: 'linux' })['claude-code'];
    expect(out).toContain(`-e 'WAMCP_DATA_DIR=C:\\Users\\Ana Maria\\.wamcp'`);
    expect(out).toContain('-- npx -y');
  });

  it('never emits comments or an Optional type', () => {
    const all = Object.values(renderClientConfigs({ ...base, platform: 'linux' })).join('\n');
    expect(all).not.toMatch(/Optional|\/\/|\/\*/);
  });
});

describe('renderConfigHelp', () => {
  it('lists every client with its file location', () => {
    const text = renderConfigHelp({ ...base, platform: 'darwin' });
    for (const title of ['Claude Desktop', 'Claude Code', 'Cursor', 'VS Code', 'Windsurf', 'Cline']) {
      expect(text).toContain(`## ${title}`);
    }
    expect(text).toContain(clientConfigPaths('darwin')['claude-desktop']);
  });

  it('can be limited to one client', () => {
    const text = renderConfigHelp({ ...base, platform: 'linux' }, 'cursor');
    expect(text).toContain('## Cursor');
    expect(text).not.toContain('## Cline');
  });
});
