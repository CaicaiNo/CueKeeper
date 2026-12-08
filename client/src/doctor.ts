import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { hostname, release } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { swiftDriverVersion, swiftDriverProtocol } from './driver-client.js';
import { Fault } from '@cuekeeper/shared/locator';
import { buildInfo } from './version.js';
import type { BuildInfo } from './version.js';
import { workbenchAssets } from './workbench-assets.js';

/** System Settings deep link. It is printed, never opened by Cuekeeper. */
export const accessibilitySettings =
  'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility';

/** Screen Recording gates screenshot assertions only, never recording. */
export const screenRecordingSettings =
  'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture';

export const minimumNodeMajor = 22;

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
  /** The executable could not be started at all (ENOENT/EACCES). */
  missing?: boolean;
}

export type CommandRunner = (executable: string, args: string[], timeoutMs?: number) => Promise<CommandResult>;

export interface DoctorOptions {
  /** Install root that contains `dist/` and `workbench/`. */
  root?: string;
  platform?: NodeJS.Platform;
  /** Release string reported for the platform check. */
  osRelease?: string;
  arch?: string;
  nodeVersion?: string;
  host?: string;
  run?: CommandRunner;
  env?: NodeJS.ProcessEnv;
}

export type CheckStatus = 'pass' | 'fail' | 'warn' | 'skip';

export interface DoctorCheck {
  id: string;
  label: string;
  status: CheckStatus;
  detail: string;
  hint?: string;
}

export interface Permissions {
  accessibility: boolean;
  /** Reported by older helpers; recording no longer needs Input Monitoring. */
  inputMonitoring?: boolean;
  /** Only screenshot assertions capture window contents; recording does not. */
  screenRecording?: boolean;
}

export interface DoctorReport {
  ok: boolean;
  version: string;
  platform: string;
  arch: string;
  node: string;
  host: string;
  root: string;
  checks: DoctorCheck[];
  nextSteps: string[];
  /** Read-only TCC state when the recorder answered its probe. */
  permissions?: Permissions;
}

export interface PreflightIssue {
  code: 'RECORDER_MISSING' | 'RECORDER_UNUSABLE' | 'PERMISSIONS_REQUIRED';
  message: string;
  hint?: string;
}

export interface CapturePreflight {
  recorder: string;
  permissions?: Permissions;
  issues: PreflightIssue[];
}

export interface RecordHealth {
  ok: boolean;
  /** Failed doctor checks that keep `record --global` from starting. */
  blocking: DoctorCheck[];
  nextSteps: string[];
  /** Read-only TCC state; Screen Recording never gates recording. */
  permissions?: Permissions;
  /** The exact recorder binary these checks were run against. */
  recorderPath?: string;
  /** The app bundle that owns the recorder's TCC grant. */
  appPath?: string;
}

/** The checks a `record --global` run needs; anything else does not gate it. */
const recordingGate = new Set(['recorder', 'accessibility']);

function defaultRoot() {
  return resolve(fileURLToPath(new URL('../', import.meta.url)));
}

function execRunner(executable: string, args: string[], timeoutMs = 5000): Promise<CommandResult> {
  return new Promise(resolve => {
    execFile(executable, args, { timeout: timeoutMs, maxBuffer: 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        if (error && ((error as NodeJS.ErrnoException).code === 'ENOENT' ||
            (error as NodeJS.ErrnoException).code === 'EACCES')) {
          resolve({ code: 127, stdout: '', stderr: String(stderr ?? ''), missing: true });
          return;
        }
        const code = error ? typeof error.code === 'number' ? error.code : 1 : 0;
        resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
      });
  });
}

function nodeMajor(version: string) {
  const major = Number(/^v?(\d+)/.exec(version)?.[1]);
  return Number.isInteger(major) ? major : undefined;
}

function parseJsonLine(stdout: string) {
  const line = stdout.trim().split('\n').filter(Boolean).at(-1);
  if (!line) return undefined;
  try {
    const value: unknown = JSON.parse(line);
    return value !== null && typeof value === 'object' && !Array.isArray(value) ?
      value as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

function recorderPath(root: string, env: NodeJS.ProcessEnv) {
  return env.CUEKEEPER_RECORDER?.trim() || join(root, 'dist', 'cuekeeper-capture');
}

interface RecorderProbe {
  path: string;
  present: boolean;
  executable: boolean;
  permissions?: Permissions;
  /** Why the permission probe gave no answer. */
  probeError?: string;
}

async function probeRecorder(root: string, run: CommandRunner, env: NodeJS.ProcessEnv): Promise<RecorderProbe> {
  const path = recorderPath(root, env);
  let info;
  try {
    info = await stat(path);
  } catch {
    return { path, present: false, executable: false };
  }
  if (!info.isFile()) return { path, present: false, executable: false };
  try {
    await access(path, constants.X_OK);
  } catch {
    return { path, present: true, executable: false };
  }
  const result = await run(path, ['--permissions'], 5000);
  const payload = parseJsonLine(result.stdout);
  const accessibility = payload?.accessibility;
  if (result.code === 0 && typeof accessibility === 'boolean') {
    return {
      path, present: true, executable: true,
      permissions: { accessibility, ...(typeof payload?.inputMonitoring === 'boolean' ?
        { inputMonitoring: payload.inputMonitoring } : {}),
        ...(typeof payload?.screenRecording === 'boolean' ?
          { screenRecording: payload.screenRecording } : {}) },
    };
  }
  return {
    path, present: true, executable: true,
    probeError: result.code === 0 ?
      'The recorder did not report permission state' :
      `The recorder exited ${result.code} while checking permissions`,
  };
}

async function present(root: string, relative: string) {
  try {
    const info = await stat(join(root, relative));
    return info.isFile() && info.size > 0;
  } catch {
    return false;
  }
}

function permissionHint() {
  return [
    'Open System Settings → Privacy & Security, enable “cuekeeper-capture” (the Cuekeeper recorder),',
    'then quit and rerun the command. macOS attributes the grant to the recorder binary;',
    'replacing that binary can require granting it again.',
    `  Accessibility: open "${accessibilitySettings}"`,
  ].join('\n');
}

function driverHint() {
  return 'Rebuild the unified helper with `npm run build:recorder`, or reinstall the release archive; ' +
    'the desktop driver is built into cuekeeper-capture.';
}

function nextSteps(checks: DoctorCheck[], root: string) {
  const steps: string[] = [];
  for (const check of checks) {
    if (check.status !== 'fail' && check.status !== 'warn') continue;
    if (check.id === 'recorder' || check.id === 'install') {
      const hint = check.id === 'recorder' ?
        'Rebuild the recorder with `npm run build:recorder`, or reinstall the release archive.' :
        'Reinstall the release archive so the packaged files are complete.';
      if (!steps.includes(hint)) steps.push(hint);
    }
    if (check.hint && check.id !== 'accessibility' && !steps.includes(check.hint)) {
      steps.push(check.hint);
    }
  }
  if (checks.some(check => check.id === 'driver' && check.status === 'fail')) {
    steps.push(driverHint());
  }
  if (checks.some(check => check.id === 'accessibility' && check.status === 'fail')) {
    steps.push(permissionHint());
  }
  if (steps.length) {
    steps.push(`Re-run \`cuekeeper doctor\` after fixing a check; ` +
      `install root: ${root}`);
  }
  return steps;
}

/**
 * Read-only environment diagnosis. It runs the unified helper's driver probe and the
 * recorder's `--permissions` probe; neither asks macOS for new permissions,
 * opens a window, or touches the desktop.
 */
export async function diagnose(options: DoctorOptions = {}): Promise<DoctorReport> {
  const env = options.env ?? process.env;
  const root = options.root ?? defaultRoot();
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const node = options.nodeVersion ?? process.versions.node;
  const host = options.host ?? hostname();
  const run = options.run ?? execRunner;
  const info: BuildInfo = buildInfo();
  const checks: DoctorCheck[] = [];
  const mac = platform === 'darwin';
  let probedPermissions: Permissions | undefined;

  checks.push({
    id: 'platform', label: 'platform', status: mac ? 'pass' : 'fail',
    detail: mac ? `macOS ${options.osRelease ?? release()} (darwin, ${arch})` : `${platform}, not macOS`,
    ...(mac ? {} : { hint: 'Live capture and replay require macOS; offline commands still work.' }),
  });

  const major = nodeMajor(node);
  checks.push({
    id: 'runtime', label: 'runtime', status: major !== undefined && major >= minimumNodeMajor ? 'pass' : 'fail',
    detail: `node ${node}${major !== undefined ? ` (>= ${minimumNodeMajor} required)` : ''}`,
    ...(major !== undefined && major >= minimumNodeMajor ? {} : {
      hint: 'A packaged release ships its own Node runtime; a source checkout needs Node 22 or newer.',
    }),
  });

  const missing: string[] = [];
  if (!await present(root, join('dist', 'cli.js'))) missing.push('dist/cli.js');
  for (const asset of workbenchAssets) {
    if (!await present(root, join('workbench', asset.file))) missing.push(`workbench/${asset.file}`);
  }
  checks.push({
    id: 'install', label: 'files', status: missing.length ? 'fail' : 'pass',
    detail: missing.length ? `missing ${missing.join(', ')}` :
      `dist/cli.js and ${workbenchAssets.length} workbench files under ${root}`,
    ...(missing.length ? { hint: 'Reinstall the release archive; workbench files must live next to dist/.' } : {}),
  });

  if (!mac) {
    checks.push({
      id: 'recorder', label: 'recorder', status: 'skip', detail: 'macOS only',
    });
    checks.push({
      id: 'driver', label: 'driver', status: 'skip', detail: 'macOS only',
    });
    checks.push({
      id: 'accessibility', label: 'accessibility', status: 'skip', detail: 'macOS only',
    });
  } else {
    const recorder = await probeRecorder(root, run, env);
    checks.push({
      id: 'recorder', label: 'recorder',
      status: recorder.present && recorder.executable ? 'pass' : 'fail',
      detail: recorder.present && recorder.executable ? recorder.path :
        recorder.present ? `not executable: ${recorder.path}` : `missing: ${recorder.path}`,
    });
    if (!recorder.present || !recorder.executable) {
      checks.push({
        id: 'driver', label: 'driver', status: 'fail',
        detail: 'the unified helper is unavailable',
        hint: driverHint(),
      });
    } else {
      const driverResult = await run(recorder.path, ['--driver-version'], 5000);
      const driver = parseJsonLine(driverResult.stdout);
      if (driverResult.code !== 0 || driver?.version !== swiftDriverVersion ||
          driver?.protocol !== swiftDriverProtocol) {
        checks.push({
          id: 'driver', label: 'driver', status: 'fail',
          detail: driver?.version === undefined
            ? `${recorder.path} --driver-version did not answer`
            : `found ${String(driver.version)} protocol ${String(driver.protocol)}, expected ` +
              `${swiftDriverVersion} protocol ${swiftDriverProtocol}`,
          hint: driverHint(),
        });
      } else {
        checks.push({
          id: 'driver', label: 'driver', status: 'pass',
          detail: `cuekeeper-capture --driver ${swiftDriverVersion}`,
        });
      }
    }
    const permissions = recorder.permissions;
    probedPermissions = permissions;
    const probeDetail = recorder.probeError;
    checks.push({
      id: 'accessibility', label: 'accessibility',
      status: !permissions ? probeDetail ? 'warn' : 'skip' : permissions.accessibility ? 'pass' : 'fail',
      detail: !permissions ? probeDetail ?? 'Recorder unavailable' :
        permissions.accessibility ? 'granted for the recorder' : 'not granted for the recorder',
      ...(permissions && !permissions.accessibility ? { hint: `open "${accessibilitySettings}"` } : {}),
    });
    // Screen Recording is informational: it gates screenshot assertions, not
    // recording, so it must not turn a ready machine into a warning.
    if (permissions && typeof permissions.screenRecording === 'boolean') {
      checks.push({
        id: 'screen-recording', label: 'screen recording',
        status: permissions.screenRecording ? 'pass' : 'skip',
        detail: permissions.screenRecording ? 'granted for the recorder' :
          'not granted; screenshot assertions need it',
        ...(permissions.screenRecording ? {} : { hint: `open "${screenRecordingSettings}"` }),
      });
    }
  }

  return {
    ok: checks.every(check => check.status !== 'fail'),
    version: info.version,
    platform,
    arch,
    node,
    host,
    root,
    checks,
    nextSteps: nextSteps(checks, root),
    ...(probedPermissions ? { permissions: probedPermissions } : {}),
  };
}

const marks: Record<CheckStatus, string> = { pass: 'ok  ', fail: 'fail', warn: 'warn', skip: 'skip' };

/** Copyable plain-text diagnosis for a terminal or a bug report. */
export function formatDoctor(report: DoctorReport) {
  const lines = [
    `cuekeeper ${report.version} · ${report.platform} ${report.arch} · node ${report.node} · ${report.host}`,
    `install root: ${report.root}`,
    '',
    ...report.checks.map(check => {
      const hint = check.hint ? `\n         ${check.hint.replace(/\n/g, '\n         ')}` : '';
      return `[${marks[check.status]}] ${check.label.padEnd(16)} ${check.detail}${hint}`;
    }),
    '',
  ];
  const failed = report.checks.filter(check => check.status === 'fail').length;
  const warned = report.checks.filter(check => check.status === 'warn').length;
  lines.push(failed ? `Result: ${failed} check${failed === 1 ? '' : 's'} failed` :
    warned ? `Result: ready, ${warned} check${warned === 1 ? '' : 's'} could not be confirmed` :
      'Result: ready');
  if (report.nextSteps.length) lines.push('', 'Next steps', ...report.nextSteps.map((step, index) =>
    `${index + 1}. ${step.replace(/\n/g, '\n   ')}`));
  return lines.join('\n');
}

/**
 * Pre-capture check used by `record` before the capture helper starts. It reports
 * missing recorder binaries and ungranted permissions instead of failing later
 * with a bare spawn error. It never asks macOS to grant anything.
 */
export async function capturePreflight(options: DoctorOptions = {}): Promise<CapturePreflight> {
  const env = options.env ?? process.env;
  const root = options.root ?? defaultRoot();
  const recorder = await probeRecorder(root, options.run ?? execRunner, env);
  const issues: PreflightIssue[] = [];
  if (!recorder.present) {
    issues.push({
      code: 'RECORDER_MISSING',
      message: `The recorder is missing: ${recorder.path}`,
      hint: 'Rebuild it with `npm run build:recorder`, or reinstall the release archive.',
    });
  } else if (!recorder.executable) {
    issues.push({
      code: 'RECORDER_UNUSABLE',
      message: `The recorder is not executable: ${recorder.path}`,
      hint: 'Restore the executable bit, or reinstall the release archive.',
    });
  } else if (recorder.permissions && !recorder.permissions.accessibility) {
    issues.push({
      code: 'PERMISSIONS_REQUIRED',
      message: 'Recording needs Accessibility permission for the recorder before it can start.',
      hint: permissionHint(),
    });
  }
  return { recorder: recorder.path, ...(recorder.permissions ? { permissions: recorder.permissions } : {}), issues };
}

/** Turn preflight issues into one dependency fault for the CLI error path. */
export function preflightFault({ issues }: CapturePreflight) {
  if (!issues.length) return undefined;
  const lines = issues.flatMap(issue => [issue.message, ...(issue.hint ? [issue.hint] : [])]);
  return new Fault(issues[0].code, lines.join('\n'), true);
}

/**
 * The doctor subset that gates a web-driven recording: the recorder binary, its
 * macOS permissions, and the unified helper. The workbench asks
 * before it offers the record button, so a missing binary shows up on page load
 * instead of as a fault on the first press.
 */
export async function captureHealth(options: DoctorOptions = {}): Promise<RecordHealth> {
  const report = await diagnose(options);
  const blocking = report.checks.filter(check => check.status === 'fail' && recordingGate.has(check.id));
  const root = options.root ?? defaultRoot();
  const env = options.env ?? process.env;
  const appPath = env.CUEKEEPER_APP_PATH?.trim();
  return {
    ok: blocking.length === 0,
    blocking,
    nextSteps: report.nextSteps,
    recorderPath: recorderPath(root, env),
    ...(report.permissions ? { permissions: report.permissions } : {}),
    ...(appPath ? { appPath } : {}),
  };
}
