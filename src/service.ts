/**
 * Run the HTTP server as a background service for the current user:
 * a LaunchAgent on macOS, a systemd USER unit on Linux, a per-user scheduled
 * task on Windows. None of them needs administrator rights or a dependency.
 *
 * The render functions are pure. `installService`, `uninstallService` and
 * `serviceStatus` take every side effect (file system, process execution,
 * home directory) as an injectable dependency so tests never touch the real
 * service manager.
 *
 * The owner token is never written to the service file. The server reads it
 * from `<dataDir>/owner-token` (or the environment of an interactive shell).
 */
import { execFile } from 'node:child_process';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, hostname, userInfo } from 'node:os';
import { posix, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { APP_NAME, ENV_PREFIX } from './brand.js';

export type ServicePlatform = 'darwin' | 'linux' | 'win32';

export const DEFAULT_SERVICE_LABEL = `com.${APP_NAME}.server`;
export const SYSTEMD_UNIT_NAME = `${APP_NAME}.service`;

export interface ServiceOptions {
  /** Reverse-DNS label of the LaunchAgent (macOS). */
  label?: string;
  /** Absolute path of the node binary. Defaults to the running one. */
  nodePath?: string;
  /** Absolute path of the compiled CLI. Defaults to the one next to this module. */
  cliPath?: string;
  /** Data directory (session, database, logs, owner-token). */
  dataDir: string;
  /** Extra environment variables, passed explicitly to the service. */
  env?: Record<string, string>;
  /** Windows account (`DOMAIN\\user`) that owns the scheduled task. Defaults to the current user. */
  user?: string;
}

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}
export type ExecFn = (command: string, args: string[]) => Promise<ExecResult>;

export interface ServiceFs {
  mkdir(path: string): Promise<void>;
  /** `utf16le` writes a BOM first: the encoding Task Scheduler's XML import expects. */
  writeFile(path: string, content: string, encoding?: 'utf8' | 'utf16le'): Promise<void>;
  rm(path: string): Promise<void>;
  exists(path: string): Promise<boolean>;
}

export interface ServiceDeps {
  fs: ServiceFs;
  exec: ExecFn;
  home: string;
  /** Numeric user id, used for the launchd domain `gui/<uid>`. */
  uid: number;
  /** Windows account name, `DOMAIN\\user`. */
  user: string;
}

export interface ServiceRequest extends ServiceOptions {
  platform: ServicePlatform;
  /** Compute and return everything, write nothing, run nothing. */
  dryRun?: boolean;
  deps?: Partial<ServiceDeps>;
}

export interface ServiceResult {
  platform: ServicePlatform;
  /** Where the service definition lives (or would live). */
  filePath: string;
  /** Content written (or that would be written). Empty on uninstall and status. */
  content: string;
  /** Commands run (or that would be run), as argv arrays. */
  commands: string[][];
  wrote: boolean;
  ran: boolean;
  notes: string[];
}

export interface ServiceStatus {
  platform: ServicePlatform;
  filePath: string;
  installed: boolean;
  running: boolean;
  detail: string;
}

const SECRET_KEY = /(TOKEN|SECRET|PASSWORD|KEY)/i;
const LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9.-]*$/;

interface Resolved {
  label: string;
  nodePath: string;
  cliPath: string;
  dataDir: string;
  logDir: string;
  env: Record<string, string>;
  programArguments: string[];
}

function resolve(opts: ServiceOptions, platform: ServicePlatform = 'linux'): Resolved {
  const path = platform === 'win32' ? win32 : posix;
  const label = opts.label ?? DEFAULT_SERVICE_LABEL;
  if (!LABEL_RE.test(label)) throw new Error(`Invalid service label: ${label}`);
  const nodePath = opts.nodePath ?? process.execPath;
  const cliPath = opts.cliPath ?? fileURLToPath(new URL('./cli.js', import.meta.url));
  for (const [name, value] of [['nodePath', nodePath], ['cliPath', cliPath], ['dataDir', opts.dataDir]] as const) {
    if (!path.isAbsolute(value)) throw new Error(`${name} must be an absolute path: ${value}`);
  }
  const extra = opts.env ?? {};
  for (const key of Object.keys(extra)) {
    if (SECRET_KEY.test(key)) {
      throw new Error(`Refusing to write ${key} into a service file: secrets are read from ${opts.dataDir}/owner-token`);
    }
  }
  const searchPath =
    platform === 'win32'
      ? [path.dirname(nodePath), 'C:\\Windows\\System32', 'C:\\Windows'].join(';')
      : [path.dirname(nodePath), '/usr/local/bin', '/usr/bin', '/bin'].filter((p, i, all) => all.indexOf(p) === i).join(':');
  const env: Record<string, string> = { PATH: searchPath, [`${ENV_PREFIX}DATA_DIR`]: opts.dataDir, ...extra };
  return {
    label,
    nodePath,
    cliPath,
    dataDir: opts.dataDir,
    logDir: path.join(opts.dataDir, 'logs'),
    env,
    programArguments: [nodePath, cliPath, 'serve', '--http'],
  };
}

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** Pure: the LaunchAgent property list for the HTTP server. */
export function renderLaunchAgentPlist(opts: ServiceOptions): string {
  const r = resolve(opts, 'darwin');
  const args = r.programArguments.map((a) => `    <string>${xmlEscape(a)}</string>`).join('\n');
  const env = Object.entries(r.env)
    .map(([k, v]) => `    <key>${xmlEscape(k)}</key>\n    <string>${xmlEscape(v)}</string>`)
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlEscape(r.label)}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${env}
  </dict>
  <key>WorkingDirectory</key>
  <string>${xmlEscape(r.dataDir)}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>StandardOutPath</key>
  <string>${xmlEscape(posix.join(r.logDir, 'out.log'))}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(posix.join(r.logDir, 'error.log'))}</string>
</dict>
</plist>
`;
}

/** Quote one word for a systemd ExecStart= or Environment= value. */
function systemdQuote(value: string): string {
  const escaped = value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/%/g, '%%')
    .replace(/\$/g, '$$$$');
  return `"${escaped}"`;
}

/** Pure: the systemd user unit for the HTTP server. */
export function renderSystemdUnit(opts: ServiceOptions): string {
  const r = resolve(opts, 'linux');
  const exec = r.programArguments.map(systemdQuote).join(' ');
  const env = Object.entries(r.env)
    .map(([k, v]) => `Environment=${systemdQuote(`${k}=${v}`)}`)
    .join('\n');
  return `[Unit]
Description=${APP_NAME}: MCP server for your personal WhatsApp (HTTP mode)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${exec}
WorkingDirectory=${r.dataDir.replace(/%/g, '%%')}
${env}
Restart=on-failure
RestartSec=10

[Install]
WantedBy=default.target
`;
}

/** Characters that cmd.exe would still interpret inside double quotes, or that cannot be quoted. */
const CMD_UNSAFE = /["%\r\n]/;

function cmdQuote(value: string, what: string): string {
  if (CMD_UNSAFE.test(value)) {
    throw new Error(`${what} contains a character that cannot be passed safely through cmd.exe (a double quote or %): ${value}`);
  }
  return `"${value}"`;
}

export const DEFAULT_TASK_NAME = APP_NAME;

/**
 * Pure: the Task Scheduler definition (XML, schema 1.3) of the HTTP server.
 *
 * Why a per-user scheduled task and not a Windows service (NSSM, sc.exe):
 * - Creating a task that runs as the current user needs no administrator
 *   rights and no extra software. `schtasks /Create` and `/Delete` are built in.
 *   https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/schtasks-create
 * - NSSM is a separate download and installs a real service, which writes to
 *   the registry and needs elevation. https://nssm.cc/usage
 * - The schema provides what a service manager would: LogonTrigger (start at
 *   logon), RestartOnFailure (restart after a crash), Hidden, and a principal
 *   with LogonType S4U (runs in the background, no window, no stored password)
 *   and RunLevel LeastPrivilege (no elevation).
 *   https://learn.microsoft.com/en-us/windows/win32/taskschd/task-scheduler-schema
 *
 * Task Scheduler has no environment block, so variables are set by a small
 * `cmd /c` wrapper, which also redirects the logs. The owner token is never
 * written: the server reads it from `<dataDir>\owner-token`.
 */
export function renderScheduledTaskXml(opts: ServiceOptions): string {
  const r = resolve(opts, 'win32');
  if (!opts.user) throw new Error('A Windows user (DOMAIN\\user) is required to render the scheduled task');
  const sets = Object.entries(r.env).map(([k, v]) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new Error(`Invalid environment variable name: ${k}`);
    return `set ${cmdQuote(`${k}=${v}`, k)}`;
  });
  const run = [r.nodePath, r.cliPath].map((p, i) => cmdQuote(p, i === 0 ? 'nodePath' : 'cliPath')).join(' ');
  const out = cmdQuote(win32.join(r.logDir, 'out.log'), 'log path');
  const err = cmdQuote(win32.join(r.logDir, 'error.log'), 'log path');
  const script = `${[...sets, `${run} serve --http >> ${out} 2>> ${err}`].join(' && ')}`;
  const user = xmlEscape(opts.user);
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.3" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>${xmlEscape(APP_NAME)}: MCP server for your personal WhatsApp (HTTP mode)</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>${user}</UserId>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>${user}</UserId>
      <LogonType>S4U</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>true</Hidden>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>255</Count>
    </RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>cmd.exe</Command>
      <Arguments>${xmlEscape(`/d /s /c "${script}"`)}</Arguments>
      <WorkingDirectory>${xmlEscape(r.dataDir)}</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
`;
}

/** Plain-language help for the `service` command, per platform. */
export function serviceHelp(platform: ServicePlatform): string {
  switch (platform) {
    case 'darwin':
      return `A LaunchAgent starts ${APP_NAME} when you log in and restarts it if it crashes. Logs: <data dir>/logs.`;
    case 'linux':
      return `A systemd user service starts ${APP_NAME} when you log in and restarts it on failure. ${LINGER_NOTE}`;
    case 'win32':
      return `A per-user scheduled task starts ${APP_NAME} when you log in, without a window and without administrator rights, and restarts it after a failure (every minute, up to 255 times). Logs: <data dir>\\logs. Remove it with the uninstall command or: schtasks /Delete /TN ${DEFAULT_TASK_NAME} /F`;
  }
}

/** The command that keeps a user service running after logout. Shown, never run automatically. */
export const LINGER_COMMAND = 'loginctl enable-linger "$USER"';

const LINGER_NOTE =
  `Optional: a systemd user service stops when you log out. To keep it running without an open session, run: ${LINGER_COMMAND}`;

const UTF16_BOM = Buffer.from([0xff, 0xfe]);

export function defaultServiceDeps(): ServiceDeps {
  return {
    home: homedir(),
    uid: process.getuid?.() ?? 0,
    user: `${process.env.USERDOMAIN ?? hostname()}\\${userInfo().username}`,
    fs: {
      mkdir: async (path) => {
        await mkdir(path, { recursive: true });
      },
      writeFile: async (path, content, encoding = 'utf8') => {
        const data = encoding === 'utf16le' ? Buffer.concat([UTF16_BOM, Buffer.from(content, 'utf16le')]) : content;
        await writeFile(path, data, { mode: 0o644 });
      },
      rm: async (path) => {
        await rm(path, { force: true });
      },
      exists: async (path) => {
        try {
          await stat(path);
          return true;
        } catch {
          return false;
        }
      },
    },
    exec: (command, args) =>
      new Promise((resolvePromise) => {
        execFile(command, args, { encoding: 'utf8', windowsHide: true }, (error, stdout, stderr) => {
          const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
          resolvePromise({ code, stdout, stderr: error && code === 1 && !stderr ? error.message : stderr });
        });
      }),
  };
}

function deps(request: { deps?: Partial<ServiceDeps> }): ServiceDeps {
  return { ...defaultServiceDeps(), ...request.deps };
}

/** Where the service definition lives. On Windows it is a temporary import file in the data directory. */
function servicePath(platform: ServicePlatform, home: string, label: string, dataDir?: string): string {
  if (platform === 'darwin') return posix.join(home, 'Library', 'LaunchAgents', `${label}.plist`);
  if (platform === 'linux') return posix.join(home, '.config', 'systemd', 'user', SYSTEMD_UNIT_NAME);
  return win32.join(dataDir ?? home, `${label}.task.xml`);
}

function nameFor(platform: ServicePlatform, label: string | undefined): string {
  const name = label ?? (platform === 'win32' ? DEFAULT_TASK_NAME : DEFAULT_SERVICE_LABEL);
  if (!LABEL_RE.test(name)) throw new Error(`Invalid service label: ${name}`);
  return name;
}

function assertPlatform(platform: string): asserts platform is ServicePlatform {
  if (platform !== 'darwin' && platform !== 'linux' && platform !== 'win32') {
    throw new Error(`Background service is supported on macOS, Linux and Windows only, not ${platform}. Run "serve --http" in a terminal instead.`);
  }
}

function argvOf(command: string[]): [string, string[]] {
  const [bin, ...args] = command as [string, ...string[]];
  return [bin, args];
}

export async function installService(request: ServiceRequest): Promise<ServiceResult> {
  assertPlatform(request.platform);
  const platform = request.platform;
  const d = deps(request);
  const name = nameFor(platform, request.label);
  const options: ServiceOptions = { ...request, label: name, user: request.user ?? d.user };
  const resolved = resolve(options, platform);
  const filePath = servicePath(platform, d.home, name, resolved.dataDir);
  const content =
    platform === 'darwin'
      ? renderLaunchAgentPlist(options)
      : platform === 'linux'
        ? renderSystemdUnit(options)
        : renderScheduledTaskXml(options);
  const domain = `gui/${d.uid}`;
  const commands: string[][] =
    platform === 'darwin'
      ? [
          ['launchctl', 'bootout', `${domain}/${name}`],
          ['launchctl', 'bootstrap', domain, filePath],
        ]
      : platform === 'linux'
        ? [
            ['systemctl', '--user', 'daemon-reload'],
            ['systemctl', '--user', 'enable', '--now', SYSTEMD_UNIT_NAME],
          ]
        : [
            ['schtasks', '/Create', '/TN', name, '/XML', filePath, '/F'],
            ['schtasks', '/Run', '/TN', name],
          ];
  const notes = platform === 'linux' ? [LINGER_NOTE] : [];
  if (platform === 'win32') notes.push(`The import file ${filePath} is deleted once the task is created.`);
  const result: ServiceResult = { platform, filePath, content, commands, wrote: false, ran: false, notes };
  if (request.dryRun) return result;

  await d.fs.mkdir(platform === 'win32' ? resolved.dataDir : posix.dirname(filePath));
  await d.fs.mkdir(resolved.logDir);
  await d.fs.writeFile(filePath, content, platform === 'win32' ? 'utf16le' : 'utf8');
  result.wrote = true;

  try {
    for (const [index, command] of commands.entries()) {
      const [bin, args] = argvOf(command);
      const out = await d.exec(bin, args);
      // On macOS the first command (bootout) fails harmlessly when nothing is loaded yet.
      const optional = platform === 'darwin' && index === 0;
      if (out.code !== 0 && !optional) {
        throw new Error(`${command.join(' ')} failed (exit ${out.code}): ${out.stderr.trim() || out.stdout.trim()}`);
      }
    }
  } finally {
    if (platform === 'win32') await d.fs.rm(filePath);
  }
  result.ran = true;
  return result;
}

export async function uninstallService(
  request: Omit<ServiceRequest, 'dataDir'> & { dataDir?: string },
): Promise<ServiceResult> {
  assertPlatform(request.platform);
  const platform = request.platform;
  const d = deps(request);
  const name = nameFor(platform, request.label);
  const filePath = servicePath(platform, d.home, name, request.dataDir);
  // The first command stops the service: it may fail when nothing is loaded, which is fine.
  const commands: string[][] =
    platform === 'darwin'
      ? [['launchctl', 'bootout', `gui/${d.uid}/${name}`]]
      : platform === 'linux'
        ? [
            ['systemctl', '--user', 'disable', '--now', SYSTEMD_UNIT_NAME],
            ['systemctl', '--user', 'daemon-reload'],
          ]
        : [
            ['schtasks', '/End', '/TN', name],
            ['schtasks', '/Delete', '/TN', name, '/F'],
          ];
  const result: ServiceResult = {
    platform,
    filePath,
    content: '',
    commands,
    wrote: false,
    ran: false,
    notes: ['Your data directory (session, messages, owner token) was not touched.'],
  };
  if (request.dryRun) return result;

  const [stop, ...rest] = commands as [string[], ...string[][]];
  const [stopBin, stopArgs] = argvOf(stop);
  await d.exec(stopBin, stopArgs);
  if (platform === 'win32') {
    const [bin, args] = argvOf(rest[0] as string[]);
    const out = await d.exec(bin, args);
    // Exit code 1 with nothing to delete is the "already gone" case.
    if (out.code !== 0 && !/cannot find|does not exist/i.test(out.stderr + out.stdout)) {
      throw new Error(`${rest[0]?.join(' ')} failed (exit ${out.code}): ${out.stderr.trim() || out.stdout.trim()}`);
    }
  } else {
    await d.fs.rm(filePath);
    result.wrote = true;
    for (const command of rest) {
      const [bin, args] = argvOf(command);
      await d.exec(bin, args);
    }
  }
  result.ran = true;
  return result;
}

export async function serviceStatus(
  request: Pick<ServiceRequest, 'platform' | 'label' | 'deps'>,
): Promise<ServiceStatus> {
  assertPlatform(request.platform);
  const platform = request.platform;
  const d = deps(request);
  const name = nameFor(platform, request.label);
  const filePath = servicePath(platform, d.home, name);
  if (platform === 'win32') {
    const out = await d.exec('schtasks', ['/Query', '/TN', name, '/FO', 'LIST', '/V']);
    if (out.code !== 0) return { platform, filePath: name, installed: false, running: false, detail: 'not installed' };
    const running = /^\s*Status:\s*Running\s*$/im.test(out.stdout);
    return { platform, filePath: name, installed: true, running, detail: running ? 'running' : 'installed, not running' };
  }
  const installed = await d.fs.exists(filePath);
  if (!installed) return { platform, filePath, installed, running: false, detail: 'not installed' };
  const out =
    platform === 'darwin'
      ? await d.exec('launchctl', ['print', `gui/${d.uid}/${name}`])
      : await d.exec('systemctl', ['--user', 'is-active', SYSTEMD_UNIT_NAME]);
  const running = platform === 'darwin' ? out.code === 0 && /state = running/.test(out.stdout) : out.code === 0;
  const detail = running ? 'running' : out.code === 0 ? 'loaded but not running' : 'installed but not loaded';
  return { platform, filePath, installed, running, detail };
}
