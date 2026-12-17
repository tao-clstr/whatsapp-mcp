import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SERVICE_LABEL,
  type ExecFn,
  SYSTEMD_UNIT_NAME,
  type ServiceDeps,
  type ServiceOptions,
  installService,
  renderLaunchAgentPlist,
  renderScheduledTaskXml,
  renderSystemdUnit,
  serviceHelp,
  serviceStatus,
  uninstallService,
} from '../src/service.js';

const opts: ServiceOptions = {
  nodePath: '/opt/node & co/bin/node',
  cliPath: '/opt/app/dist/cli.js',
  dataDir: '/home/ana/.wamcp',
  env: { WAMCP_PUBLIC_URL: 'https://wa.example.com', WAMCP_NOTE: 'a<b>"c"' },
};

function fakeDeps(initialFiles: string[] = []) {
  const files = new Map<string, string>(initialFiles.map((f) => [f, '']));
  const dirs: string[] = [];
  const writes: Array<{ path: string; encoding: string | undefined }> = [];
  const seenAtExec: boolean[] = [];
  const calls: string[] = [];
  let result: { code: number; stdout: string; stderr: string } = { code: 0, stdout: '', stderr: '' };
  const exec: ExecFn = async (command, args) => {
    calls.push([command, ...args].join(' '));
    seenAtExec.push([...files.keys()].some((k) => k.endsWith('.task.xml')));
    return result;
  };
  const deps: ServiceDeps = {
    home: '/home/ana',
    uid: 501,
    user: 'PC\\ana',
    exec,
    fs: {
      mkdir: async (p) => void dirs.push(p),
      writeFile: async (p, c, e) => {
        files.set(p, c);
        writes.push({ path: p, encoding: e });
      },
      rm: async (p) => void files.delete(p),
      exists: async (p) => files.has(p),
    },
  };
  return { deps, files, dirs, calls, writes, seenAtExec, setResult: (r: typeof result) => (result = r) };
}

describe('renderLaunchAgentPlist', () => {
  const plist = renderLaunchAgentPlist(opts);

  it('contains the expected keys and command', () => {
    for (const key of ['Label', 'ProgramArguments', 'EnvironmentVariables', 'RunAtLoad', 'KeepAlive', 'StandardOutPath', 'StandardErrorPath']) {
      expect(plist).toContain(`<key>${key}</key>`);
    }
    expect(plist).toContain(`<string>${DEFAULT_SERVICE_LABEL}</string>`);
    expect(plist).toContain('<string>serve</string>');
    expect(plist).toContain('<string>--http</string>');
    expect(plist).toContain('/home/ana/.wamcp/logs/out.log');
  });

  it('escapes XML and puts the node folder in PATH', () => {
    expect(plist).toContain('/opt/node &amp; co/bin/node');
    expect(plist).toContain('a&lt;b&gt;&quot;c&quot;');
    expect(plist).toMatch(/<key>PATH<\/key>\s*<string>\/opt\/node &amp; co\/bin:/);
  });

  it('never contains a secret and refuses one', () => {
    expect(plist).not.toMatch(/owner|token/i);
    expect(() => renderLaunchAgentPlist({ ...opts, env: { WAMCP_OWNER_TOKEN: 'x' } })).toThrow(/owner-token/);
  });

  it('rejects relative paths and bad labels', () => {
    expect(() => renderLaunchAgentPlist({ ...opts, cliPath: 'dist/cli.js' })).toThrow(/absolute/);
    expect(() => renderLaunchAgentPlist({ ...opts, label: 'bad label' })).toThrow(/label/);
  });

  const plutil = spawnSync('plutil', ['-help']).error === undefined;
  it.skipIf(!plutil)('passes plutil -lint (temporary file only)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'plist-'));
    try {
      const file = join(dir, 'test.plist');
      writeFileSync(file, plist);
      const res = spawnSync('plutil', ['-lint', file], { encoding: 'utf8' });
      expect(res.stdout + res.stderr).toContain('OK');
      expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('renderSystemdUnit', () => {
  const unit = renderSystemdUnit(opts);

  function parseIni(text: string): Record<string, string[]> {
    const out: Record<string, string[]> = {};
    let section = '';
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      const header = /^\[(\w+)\]$/.exec(line);
      if (header) {
        section = header[1] as string;
        continue;
      }
      expect(line).toMatch(/^\w+=/);
      (out[`${section}.${line.slice(0, line.indexOf('='))}`] ??= []).push(line.slice(line.indexOf('=') + 1));
    }
    return out;
  }

  it('has the expected structure', () => {
    const ini = parseIni(unit);
    expect(ini['Service.Restart']).toEqual(['on-failure']);
    expect(ini['Install.WantedBy']).toEqual(['default.target']);
    // WorkingDirectory= takes a bare path: systemd does not unquote it.
    expect(ini['Service.WorkingDirectory']).toEqual(['/home/ana/.wamcp']);
    expect(ini['Service.ExecStart']?.[0]).toBe('"/opt/node & co/bin/node" "/opt/app/dist/cli.js" "serve" "--http"');
    expect(ini['Service.Environment']?.some((e) => e.includes('WAMCP_DATA_DIR=/home/ana/.wamcp'))).toBe(true);
  });

  it('escapes quotes, percent and dollar signs', () => {
    const u = renderSystemdUnit({ ...opts, env: { WAMCP_X: 'a"b%c$d' } });
    expect(u).toContain('Environment="WAMCP_X=a\\"b%%c$$d"');
  });

  it('never contains a secret', () => {
    expect(unit).not.toMatch(/owner|token/i);
  });

  const analyze = spawnSync('systemd-analyze', ['--version']).error === undefined;
  it.skipIf(!analyze)('passes systemd-analyze verify', () => {
    const dir = mkdtempSync(join(tmpdir(), 'unit-'));
    try {
      const file = join(dir, SYSTEMD_UNIT_NAME);
      writeFileSync(file, renderSystemdUnit({ ...opts, nodePath: process.execPath, env: { WAMCP_PUBLIC_URL: 'https://wa.example.com' } }));
      const res = spawnSync('systemd-analyze', ['--user', 'verify', file], { encoding: 'utf8' });
      expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('installService', () => {
  it('dry run writes and runs nothing', async () => {
    const f = fakeDeps();
    const res = await installService({ ...opts, platform: 'darwin', dryRun: true, deps: f.deps });
    expect(res.wrote).toBe(false);
    expect(res.ran).toBe(false);
    expect(f.files.size).toBe(0);
    expect(f.calls).toEqual([]);
    expect(res.commands.at(-1)).toEqual(['launchctl', 'bootstrap', 'gui/501', '/home/ana/Library/LaunchAgents/com.wamcp.server.plist']);
  });

  it('installs a LaunchAgent on macOS', async () => {
    const f = fakeDeps();
    const res = await installService({ ...opts, platform: 'darwin', deps: f.deps });
    expect(f.files.get('/home/ana/Library/LaunchAgents/com.wamcp.server.plist')).toContain('<key>RunAtLoad</key>');
    expect(f.dirs).toContain('/home/ana/.wamcp/logs');
    expect(f.calls).toEqual([
      'launchctl bootout gui/501/com.wamcp.server',
      'launchctl bootstrap gui/501 /home/ana/Library/LaunchAgents/com.wamcp.server.plist',
    ]);
    expect(res.ran).toBe(true);
  });

  it('installs a user unit on Linux and only mentions linger', async () => {
    const f = fakeDeps();
    const res = await installService({ ...opts, platform: 'linux', deps: f.deps });
    expect(f.files.has(`/home/ana/.config/systemd/user/${SYSTEMD_UNIT_NAME}`)).toBe(true);
    expect(f.calls).toEqual(['systemctl --user daemon-reload', `systemctl --user enable --now ${SYSTEMD_UNIT_NAME}`]);
    expect(f.calls.join('\n')).not.toContain('linger');
    expect(res.notes.join(' ')).toContain('loginctl enable-linger');
  });

  it('reports a failing launchctl bootstrap', async () => {
    const f = fakeDeps();
    f.setResult({ code: 5, stdout: '', stderr: 'Bootstrap failed' });
    await expect(installService({ ...opts, platform: 'darwin', deps: f.deps })).rejects.toThrow(/Bootstrap failed/);
  });

  it('refuses unsupported platforms', async () => {
    await expect(installService({ ...opts, platform: 'freebsd' as never, dryRun: true })).rejects.toThrow(/macOS, Linux and Windows/);
  });
});

describe('uninstallService and serviceStatus', () => {
  it('removes the plist and unloads it, tolerating a service that is not loaded', async () => {
    const path = '/home/ana/Library/LaunchAgents/com.wamcp.server.plist';
    const f = fakeDeps([path]);
    f.setResult({ code: 3, stdout: '', stderr: 'not loaded' });
    const res = await uninstallService({ platform: 'darwin', deps: f.deps });
    expect(f.files.has(path)).toBe(false);
    expect(f.calls).toEqual(['launchctl bootout gui/501/com.wamcp.server']);
    expect(res.wrote).toBe(true);
  });

  it('removes the Linux unit and reloads systemd', async () => {
    const path = `/home/ana/.config/systemd/user/${SYSTEMD_UNIT_NAME}`;
    const f = fakeDeps([path]);
    await uninstallService({ platform: 'linux', deps: f.deps });
    expect(f.files.size).toBe(0);
    expect(f.calls).toEqual([`systemctl --user disable --now ${SYSTEMD_UNIT_NAME}`, 'systemctl --user daemon-reload']);
  });

  it('uninstall dry run changes nothing', async () => {
    const path = `/home/ana/.config/systemd/user/${SYSTEMD_UNIT_NAME}`;
    const f = fakeDeps([path]);
    await uninstallService({ platform: 'linux', dryRun: true, deps: f.deps });
    expect(f.files.has(path)).toBe(true);
    expect(f.calls).toEqual([]);
  });

  it('status reports not installed, running and loaded-but-stopped', async () => {
    const path = `/home/ana/.config/systemd/user/${SYSTEMD_UNIT_NAME}`;
    const none = fakeDeps();
    expect((await serviceStatus({ platform: 'linux', deps: none.deps })).installed).toBe(false);
    const f = fakeDeps([path]);
    expect((await serviceStatus({ platform: 'linux', deps: f.deps })).running).toBe(true);
    f.setResult({ code: 3, stdout: 'inactive', stderr: '' });
    expect((await serviceStatus({ platform: 'linux', deps: f.deps })).detail).toBe('installed but not loaded');
  });

  it('status on macOS parses launchctl print', async () => {
    const path = '/home/ana/Library/LaunchAgents/com.wamcp.server.plist';
    const f = fakeDeps([path]);
    f.setResult({ code: 0, stdout: 'state = running\n', stderr: '' });
    expect((await serviceStatus({ platform: 'darwin', deps: f.deps })).running).toBe(true);
  });
});

const winOpts: ServiceOptions = {
  nodePath: 'C:\\Program Files\\nodejs\\node.exe',
  cliPath: 'C:\\Users\\Ana & Co\\AppData\\Roaming\\npm\\node_modules\\wamcp\\dist\\cli.js',
  dataDir: 'C:\\Users\\Ana & Co\\.wamcp',
  env: { WAMCP_PUBLIC_URL: 'https://wa.example.com' },
  user: 'PC\\ana <admin>',
};

describe('renderScheduledTaskXml', () => {
  const xml = renderScheduledTaskXml(winOpts);

  it('declares the Task Scheduler schema and the expected settings', () => {
    expect(xml).toContain('xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task"');
    for (const tag of ['<LogonTrigger>', '<RestartOnFailure>', '<Hidden>true</Hidden>', '<LogonType>S4U</LogonType>', '<RunLevel>LeastPrivilege</RunLevel>', '<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>']) {
      expect(xml).toContain(tag);
    }
    expect(xml).toContain('<Count>255</Count>');
  });

  it('escapes XML in the user and in the command line', () => {
    expect(xml).toContain('PC\\ana &lt;admin&gt;');
    expect(xml).not.toContain('<admin>');
    expect(xml).toContain('Ana &amp; Co');
    expect(xml).toContain('&quot;C:\\Program Files\\nodejs\\node.exe&quot;');
  });

  it('runs node through cmd with explicit variables and logs, paths with spaces quoted', () => {
    const args = /<Arguments>([^<]*)<\/Arguments>/.exec(xml)?.[1] ?? '';
    const decoded = args.replace(/&quot;/g, '"').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    expect(decoded.startsWith('/d /s /c "')).toBe(true);
    expect(decoded).toContain('set "WAMCP_DATA_DIR=C:\\Users\\Ana & Co\\.wamcp"');
    expect(decoded).toContain('set "WAMCP_PUBLIC_URL=https://wa.example.com"');
    expect(decoded).toContain('"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\Ana & Co\\AppData\\Roaming\\npm\\node_modules\\wamcp\\dist\\cli.js" serve --http');
    expect(decoded).toContain('>> "C:\\Users\\Ana & Co\\.wamcp\\logs\\out.log" 2>> "C:\\Users\\Ana & Co\\.wamcp\\logs\\error.log"');
  });

  it('never contains a secret and refuses one', () => {
    expect(xml).not.toMatch(/owner|token/i);
    expect(() => renderScheduledTaskXml({ ...winOpts, env: { WAMCP_OWNER_TOKEN: 'x' } })).toThrow(/owner-token/);
  });

  it('refuses values cmd.exe cannot carry safely, relative paths and a missing user', () => {
    expect(() => renderScheduledTaskXml({ ...winOpts, env: { WAMCP_X: '50%PATH%' } })).toThrow(/cmd\.exe/);
    expect(() => renderScheduledTaskXml({ ...winOpts, dataDir: 'C:\\a"b' })).toThrow(/cmd\.exe/);
    expect(() => renderScheduledTaskXml({ ...winOpts, cliPath: 'dist\\cli.js' })).toThrow(/absolute/);
    expect(() => renderScheduledTaskXml({ ...winOpts, user: undefined })).toThrow(/user/);
  });

  const xmllint = spawnSync('xmllint', ['--version']).error === undefined;
  it.skipIf(!xmllint)('is well-formed XML (xmllint, temporary file only)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'task-'));
    try {
      const file = join(dir, 'task.xml');
      writeFileSync(file, xml.replace('UTF-16', 'UTF-8'));
      const res = spawnSync('xmllint', ['--noout', file], { encoding: 'utf8' });
      expect(res.status, res.stderr).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Windows install, uninstall and status', () => {
  it('dry run writes and runs nothing', async () => {
    const f = fakeDeps();
    const res = await installService({ ...winOpts, platform: 'win32', dryRun: true, deps: f.deps });
    expect(f.files.size).toBe(0);
    expect(f.calls).toEqual([]);
    expect(res.commands[0]).toEqual(['schtasks', '/Create', '/TN', 'wamcp', '/XML', 'C:\\Users\\Ana & Co\\.wamcp\\wamcp.task.xml', '/F']);
  });

  it('writes UTF-16 XML, creates then starts the task, and deletes the import file', async () => {
    const f = fakeDeps();
    await installService({ ...winOpts, user: undefined, platform: 'win32', deps: f.deps });
    expect(f.writes).toEqual([{ path: 'C:\\Users\\Ana & Co\\.wamcp\\wamcp.task.xml', encoding: 'utf16le' }]);
    expect(f.calls).toEqual([
      'schtasks /Create /TN wamcp /XML C:\\Users\\Ana & Co\\.wamcp\\wamcp.task.xml /F',
      'schtasks /Run /TN wamcp',
    ]);
    expect(f.seenAtExec[0]).toBe(true);
    expect(f.files.size).toBe(0);
  });

  it('uses the injected user when none is given', async () => {
    const f = fakeDeps();
    await installService({ ...winOpts, user: undefined, platform: 'win32', dryRun: true, deps: f.deps }).then((r) => {
      expect(r.content).toContain('<UserId>PC\\ana</UserId>');
    });
  });

  it('removes the import file even when schtasks fails', async () => {
    const f = fakeDeps();
    f.setResult({ code: 1, stdout: '', stderr: 'ERROR: Access is denied.' });
    await expect(installService({ ...winOpts, platform: 'win32', deps: f.deps })).rejects.toThrow(/Access is denied/);
    expect(f.files.size).toBe(0);
  });

  it('uninstalls with /End then /Delete, and tolerates a missing task', async () => {
    const f = fakeDeps();
    f.setResult({ code: 1, stdout: '', stderr: 'ERROR: The system cannot find the file specified.' });
    const res = await uninstallService({ platform: 'win32', deps: f.deps });
    expect(f.calls).toEqual(['schtasks /End /TN wamcp', 'schtasks /Delete /TN wamcp /F']);
    expect(res.ran).toBe(true);
    const g = fakeDeps();
    g.setResult({ code: 1, stdout: '', stderr: 'ERROR: Access is denied.' });
    await expect(uninstallService({ platform: 'win32', deps: g.deps })).rejects.toThrow(/Access is denied/);
  });

  it('uninstall dry run runs nothing', async () => {
    const f = fakeDeps();
    await uninstallService({ platform: 'win32', dryRun: true, deps: f.deps });
    expect(f.calls).toEqual([]);
  });

  it('status parses schtasks /Query output', async () => {
    const f = fakeDeps();
    f.setResult({ code: 0, stdout: 'TaskName: \\wamcp\nStatus:        Running\n', stderr: '' });
    expect(await serviceStatus({ platform: 'win32', deps: f.deps })).toMatchObject({ installed: true, running: true });
    f.setResult({ code: 0, stdout: 'Status:        Ready\n', stderr: '' });
    expect((await serviceStatus({ platform: 'win32', deps: f.deps })).detail).toBe('installed, not running');
    f.setResult({ code: 1, stdout: '', stderr: 'ERROR: not found' });
    expect((await serviceStatus({ platform: 'win32', deps: f.deps })).installed).toBe(false);
    expect(f.calls[0]).toBe('schtasks /Query /TN wamcp /FO LIST /V');
  });
});

describe('serviceHelp', () => {
  it('explains each platform', () => {
    expect(serviceHelp('darwin')).toContain('LaunchAgent');
    expect(serviceHelp('linux')).toContain('loginctl enable-linger');
    expect(serviceHelp('win32')).toContain('without administrator rights');
  });
});
