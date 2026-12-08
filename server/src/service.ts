import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const defaultLabel = 'com.cuekeeper.server';
const defaultUnit = 'cuekeeper-server.service';
const labelPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export interface ServiceOptions {
  /** Overrides for tests. */
  platform?: NodeJS.Platform;
  home?: string;
  uid?: number;
  nodePath?: string;
  cliPath?: string;
  label?: string;
  configPath: string;
  dataDir: string;
  host?: string;
  port?: number;
}

export interface CommandSpec {
  argv: string[];
  /** A non-zero exit is expected (for example, booting out a service that is not loaded). */
  optional?: boolean;
  /** launchd needs a moment after `bootout` before it can `bootstrap` again. */
  retry?: { attempts: number; delayMs: number };
}

export interface ServiceDefinition {
  platform: 'launchd' | 'systemd';
  label: string;
  path: string;
  content: string;
  /** Runs before the definition file is written, so an old definition is not loaded. */
  preInstall: CommandSpec[];
  /** Runs after the definition file is written. */
  install: CommandSpec[];
  uninstall: CommandSpec[];
  status: CommandSpec[];
}

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type CommandRunner = (command: string, args: string[]) => Promise<CommandResult>;

export interface ServiceStatus {
  platform: 'launchd' | 'systemd';
  label: string;
  path: string;
  installed: boolean;
  active: boolean;
  detail?: string;
}

export const runCommand: CommandRunner = (command, args) => new Promise((resolvePromise, reject) => {
  const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', chunk => { stdout += String(chunk); });
  child.stderr?.on('data', chunk => { stderr += String(chunk); });
  child.once('error', reject);
  child.once('close', code => resolvePromise({ code: code ?? -1, stdout, stderr }));
});

function xml(value: string): string {
  return value
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

/** Quote one ExecStart argument; systemd expands `%` specifiers even inside quotes. */
function systemdArg(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%')}"`;
}

function programArgs(options: ServiceOptions): string[] {
  const cliPath = options.cliPath ?? fileURLToPath(new URL('./cli.js', import.meta.url));
  const args = [
    options.nodePath ?? process.execPath, cliPath, 'serve',
    '--config', resolve(options.configPath), '--data', resolve(options.dataDir),
  ];
  if (options.host !== undefined) args.push('--host', options.host);
  if (options.port !== undefined) args.push('--port', String(options.port));
  return args;
}

function launchdDefinition(options: ServiceOptions, label: string, home: string, uid: number): ServiceDefinition {
  const path = join(home, 'Library', 'LaunchAgents', `${label}.plist`);
  const dataDir = resolve(options.dataDir);
  const logDir = join(dataDir, 'logs');
  const args = programArgs(options)
    .map(value => `      <string>${xml(value)}</string>`).join('\n');
  const content = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>Label</key>
    <string>${xml(label)}</string>
    <key>ProgramArguments</key>
    <array>
${args}
    </array>
    <key>WorkingDirectory</key>
    <string>${xml(home)}</string>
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
    <string>${xml(join(logDir, 'server.log'))}</string>
    <key>StandardErrorPath</key>
    <string>${xml(join(logDir, 'server.err.log'))}</string>
  </dict>
</plist>
`;
  const domain = `gui/${uid}/${label}`;
  return {
    platform: 'launchd', label, path, content,
    preInstall: [{ argv: ['launchctl', 'bootout', domain], optional: true }],
    install: [
      {
        argv: ['launchctl', 'bootstrap', `gui/${uid}`, path],
        retry: { attempts: 6, delayMs: 300 },
      },
    ],
    uninstall: [
      { argv: ['launchctl', 'bootout', domain], optional: true },
    ],
    status: [{ argv: ['launchctl', 'print', domain] }],
  };
}

function systemdDefinition(options: ServiceOptions, unit: string, home: string): ServiceDefinition {
  const path = join(home, '.config', 'systemd', 'user', unit);
  const dataDir = resolve(options.dataDir);
  const logDir = join(dataDir, 'logs');
  const exec = programArgs(options).map(systemdArg).join(' ');
  const content = `[Unit]
Description=CueKeeper server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=${home}
ExecStart=${exec}
Restart=on-failure
RestartSec=5
StandardOutput=append:${logDir}/server.log
StandardError=append:${logDir}/server.err.log
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=default.target
`;
  return {
    platform: 'systemd', label: unit, path, content,
    preInstall: [],
    install: [
      { argv: ['systemctl', '--user', 'daemon-reload'] },
      { argv: ['systemctl', '--user', 'enable', '--now', unit] },
      { argv: ['systemctl', '--user', 'restart', unit] },
    ],
    uninstall: [
      { argv: ['systemctl', '--user', 'disable', '--now', unit], optional: true },
    ],
    status: [{ argv: ['systemctl', '--user', 'is-active', unit] }],
  };
}

/** Build the launchd plist or systemd user unit for the configured server. */
export function serviceDefinition(options: ServiceOptions): ServiceDefinition {
  const platform = options.platform ?? process.platform;
  const home = options.home ?? homedir();
  const uid = options.uid ?? process.getuid?.() ?? 0;
  if (platform === 'darwin') {
    const label = options.label ?? defaultLabel;
    if (!labelPattern.test(label)) throw new Error('The service label is invalid');
    return launchdDefinition(options, label, home, uid);
  }
  if (platform === 'linux') {
    const unit = options.label ?? defaultUnit;
    if (!labelPattern.test(unit)) throw new Error('The service unit name is invalid');
    return systemdDefinition(options, unit, home);
  }
  throw new Error(`Automatic server start is not supported on ${platform}`);
}

type Sleep = (ms: number) => Promise<void>;

const defaultSleep: Sleep = ms => new Promise(resolvePromise => setTimeout(resolvePromise, ms));

async function execute(
  spec: CommandSpec, run: CommandRunner, sleep: Sleep,
): Promise<CommandResult> {
  for (let attempt = 1; ; attempt += 1) {
    const result = await run(spec.argv[0], spec.argv.slice(1));
    if (result.code === 0 || spec.optional) return result;
    if (!spec.retry || attempt >= spec.retry.attempts) {
      const detail = result.stderr.trim() || result.stdout.trim() || `exit ${result.code}`;
      throw new Error(`${spec.argv.join(' ')} failed: ${detail}`);
    }
    await sleep(spec.retry.delayMs);
  }
}

/** Write the definition and start it now. Reinstalling replaces the old definition. */
export async function installService(
  options: ServiceOptions, deps: { run?: CommandRunner; sleep?: Sleep } = {},
): Promise<ServiceDefinition> {
  const run = deps.run ?? runCommand;
  const sleep = deps.sleep ?? defaultSleep;
  const def = serviceDefinition(options);
  for (const spec of def.preInstall) await execute(spec, run, sleep);
  await mkdir(dirname(def.path), { recursive: true });
  await mkdir(join(resolve(options.dataDir), 'logs'), { recursive: true });
  await writeFile(def.path, def.content, { mode: 0o644 });
  for (const spec of def.install) await execute(spec, run, sleep);
  return def;
}

/** Stop and remove the definition. Missing services are not an error. */
export async function uninstallService(
  options: ServiceOptions, deps: { run?: CommandRunner; sleep?: Sleep } = {},
): Promise<ServiceDefinition> {
  const run = deps.run ?? runCommand;
  const sleep = deps.sleep ?? defaultSleep;
  const def = serviceDefinition(options);
  for (const spec of def.uninstall) await execute(spec, run, sleep);
  await rm(def.path, { force: true });
  if (def.platform === 'systemd') {
    await execute({ argv: ['systemctl', '--user', 'daemon-reload'] }, run, sleep);
  }
  return def;
}

export async function serviceStatus(
  options: ServiceOptions, deps: { run?: CommandRunner; sleep?: Sleep } = {},
): Promise<ServiceStatus> {
  const run = deps.run ?? runCommand;
  const sleep = deps.sleep ?? defaultSleep;
  const def = serviceDefinition(options);
  const installed = existsSync(def.path);
  const result = await execute({ ...def.status[0], optional: true }, run, sleep);
  const active = def.platform === 'systemd'
    ? result.code === 0 && result.stdout.trim() === 'active'
    : result.code === 0;
  const detail = (result.stderr.trim() || result.stdout.trim()).split('\n')[0];
  return {
    platform: def.platform, label: def.label, path: def.path, installed, active,
    ...(detail ? { detail } : {}),
  };
}

export { defaultLabel, defaultUnit, labelPattern };
