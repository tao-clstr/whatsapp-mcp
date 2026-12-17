import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { APP_NAME } from '../src/brand.js';
import { clientFiles, installClients } from '../src/client-install.js';

const launch = { command: 'npx', args: ['-y', 'wamcp', 'serve'] };

// The PATH lookup follows the platform it is told about, so the fake `claude` is named for the host OS.
const platform = process.platform === 'win32' ? 'win32' : 'linux';
const claudeFile = platform === 'win32' ? 'claude.cmd' : 'claude';

function tmp(): string {
  return mkdtempSync(path.join(tmpdir(), 'client-install-'));
}

describe('installClients', () => {
  it('runs `claude mcp add` only when the binary exists', async () => {
    const bin = tmp();
    writeFileSync(path.join(bin, claudeFile), '#!/bin/sh\n');
    chmodSync(path.join(bin, claudeFile), 0o755);
    const calls: string[][] = [];
    const out = await installClients({
      selection: ['claude-code'],
      env: { HOME: tmp(), PATH: bin },
      platform,
      launch: { ...launch, env: { WAMCP_READ_ONLY: '1' } },
      exec: async (cmd, args) => void calls.push([cmd, ...args]),
    });
    expect(out[0]?.status).toBe('ran-command');
    expect(calls).toEqual([['claude', 'mcp', 'add', APP_NAME, '-e', 'WAMCP_READ_ONLY=1', '--', 'npx', '-y', 'wamcp', 'serve']]);

    const dry = await installClients({ selection: ['claude-code'], env: { HOME: tmp(), PATH: bin }, platform, launch, dryRun: true, exec: async () => Promise.reject(new Error('must not run')) });
    expect(dry[0]?.status).toBe('would-run-command');
    const missing = await installClients({ selection: ['claude-code'], env: { HOME: tmp(), PATH: '' }, platform, launch });
    expect(missing[0]?.status).toBe('manual');
  });

  it('reports a failed claude command with the block to paste', async () => {
    const bin = tmp();
    writeFileSync(path.join(bin, claudeFile), '');
    chmodSync(path.join(bin, claudeFile), 0o755);
    const out = await installClients({ selection: ['claude-code'], env: { HOME: tmp(), PATH: bin }, platform, launch, exec: async () => Promise.reject(new Error('already exists')) });
    expect(out[0]).toMatchObject({ status: 'failed' });
    expect(out[0]?.manual).toContain('claude mcp add');
  });

  it('writes the VS Code user file with the "servers" key and uses per-OS locations', async () => {
    const home = tmp();
    const out = await installClients({ selection: ['vscode'], env: { HOME: home }, platform: 'linux', launch });
    expect(out[0]?.status).toBe('written');
    const file = clientFiles({ HOME: home }, 'linux').vscode!.file;
    expect(file).toBe(path.join(home, '.config', 'Code', 'User', 'mcp.json'));
    const json = JSON.parse(readFileSync(file, 'utf8')) as { servers: Record<string, { type: string }> };
    expect(json.servers[APP_NAME]?.type).toBe('stdio');
    expect(clientFiles({ HOME: home }, 'darwin')['claude-desktop']?.file).toContain(path.join('Library', 'Application Support', 'Claude'));
    expect(clientFiles({ USERPROFILE: home, APPDATA: path.join(home, 'AppData') }, 'win32')['claude-desktop']?.file).toBe(
      path.join(home, 'AppData', 'Claude', 'claude_desktop_config.json'),
    );
  });

  it('refuses a config whose shape is wrong without touching it', async () => {
    const home = tmp();
    mkdirSync(path.join(home, '.cursor'));
    const file = path.join(home, '.cursor', 'mcp.json');
    writeFileSync(file, '{"mcpServers": []}');
    const out = await installClients({ selection: ['cursor'], env: { HOME: home }, platform: 'linux', launch });
    expect(out[0]?.status).toBe('invalid-json');
    expect(readFileSync(file, 'utf8')).toBe('{"mcpServers": []}');
  });

  it('prints a block for clients without a config file (Cline)', async () => {
    const out = await installClients({ selection: ['cline'], env: { HOME: tmp() }, platform: 'linux', launch });
    expect(out[0]?.status).toBe('manual');
  });
});
