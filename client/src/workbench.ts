import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { chmod, lstat, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { listApps } from './app-catalog.js';
import { appIconPng } from './apps.js';
import { loadBaseline } from './assertion.js';
import { BuiltinBehaviorError, builtinBehaviorViews } from './builtin-behaviors.js';
import { fixtureAppPath, offlineDesktop, withDesktop } from './desktop.js';
import { captureHealth } from './doctor.js';
import type { RecordHealth } from './doctor.js';
import { readJson, writeNew } from './files.js';
import { hashFlow, plan } from '@cuekeeper/shared/flow';
import { dryRunFlowV2, hashFlowV2, isFlowV2, windowFallbackSteps } from '@cuekeeper/shared/flow-v2';
import type { FlowV2, StepV2, WindowScope } from '@cuekeeper/shared/contracts-v2';
import { Fault, object } from '@cuekeeper/shared/locator';
import {
  mergeValues, resolveValues, usableValues, valuesPath, writeValues,
} from './input-values.js';
import type { InputValuesDocument, InputValuesRead } from './input-values.js';
import { crop, decodePng, encodePng } from './png.js';
import { runFlow } from './run.js';
import type { ShellRunOptions } from './run.js';
import { createRootPrivilegeRunner } from './shell-privilege.js';
import { createSudoKeychainStore } from './sudo-credential.js';
import { startReplayIndicator } from './indicator.js';
import { WorkbenchAgent } from './workbench-agent.js';
import type { ReplayIndicator } from './indicator.js';
import type { SudoKeychainStore } from './sudo-credential.js';
import {
  describeShellStep, hasShellSecrets, reachableShells, shellGate, shellPrivilege,
} from './shell.js';
import { keepConfirmedSetup } from './setup.js';
import { parseLibraryItem, parseTestItem, resolveSecrets } from './test-item.js';
import { callMcpTool } from './mcp-tools.js';
import { workbenchAssets } from './workbench-assets.js';
import {
  BatchError, BatchRunner, copyBatchWorkflow, deleteBatchWorkflows, listBatchCandidates, setBatchAlias,
} from './workbench-batch.js';
import { createRecordController } from './workbench-record.js';
import type { RecordStatus } from './workbench-record.js';
import { loadSession, openSessionPath, sameTarget } from './workbench-session.js';
import { readWorkbenchSession, writeWorkbenchSession } from './workbench-session-state.js';
import { EditError, loadEditableFlow } from './workbench-edit.js';
import type { EditableFlowV2, EditOp } from './workbench-edit.js';
import { parseCheckpointWait } from './manual-checkpoint.js';
import { pickWindowCandidates } from './workbench-pick.js';
import type { WindowPickResult } from './workbench-pick.js';
import { confirmWaitCandidate } from './wait-candidates.js';
import type { WaitCandidate } from './wait-candidates.js';
import {
  applyTemplate, createTemplate, deleteTemplate, listTemplates, parseTemplate, saveTemplate,
  templateCandidates, templateDirectory,
} from './templates.js';
import type { TemplateSelection } from './templates.js';
import { createDesktopWorkdir, prepareWorkdir, workdirEnv, workdirRoot } from './workdir.js';

const staticFiles = new Map(workbenchAssets.map(asset => [asset.path, [asset.file, asset.type] as const]));

async function readBody(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    // The baseline preview sends one window PNG back as base64; other requests
    // stay far below this. The limit applies before any JSON decoding.
    if (bytes > 24 * 1024 * 1024) throw new Error('Workbench input exceeds 24 MiB');
    chunks.push(chunk);
  }
  return object(JSON.parse(Buffer.concat(chunks).toString()));
}

function send(response: ServerResponse, status: number, data: unknown) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(data));
}

function readRegion(input: unknown) {
  const value = object(input);
  const numbers = ['x', 'y', 'width', 'height'].map(key => value[key]);
  if (!numbers.every(item => typeof item === 'number' && Number.isSafeInteger(item))) {
    throw new Error('Region coordinates must be whole pixels');
  }
  const [x, y, width, height] = numbers as number[];
  if (x < 0 || y < 0 || x > 8191 || y > 8191 || width < 1 || height < 1 || width > 8192 || height > 8192) {
    throw new Error('Region is outside the supported pixel area');
  }
  if (width * height > 16_777_216) throw new Error('Region exceeds the pixel limit');
  return { x, y, width, height };
}

/**
 * The window scope an explicit `scope` field names. A step that does not exist
 * yet (an element assertion being inserted) has no step id to look up, so both
 * the capture and pick routes accept the same three fields directly.
 */
function requestedWindowScope(input: unknown, action: string): WindowScope {
  const value = input as
    | { kind?: unknown; app?: unknown; windowTitle?: unknown; windowKey?: unknown }
    | undefined;
  if (value?.kind !== 'window' || typeof value.app !== 'string' || !value.app ||
      typeof value.windowTitle !== 'string' || !value.windowTitle ||
      typeof value.windowKey !== 'string' || !value.windowKey) {
    throw new Error(`${action} needs a window scope with an app, title and key`);
  }
  return {
    kind: 'window', app: value.app,
    windowTitle: value.windowTitle, windowKey: value.windowKey,
  };
}

async function saveBaseline(directory: string, source: string, region: ReturnType<typeof readRegion>) {
  const path = isAbsolute(source) ? source : join(directory, source);
  const info = await lstat(path);
  if (info.isSymbolicLink() || !info.isFile()) throw new Error('Choose a regular full-window PNG file');
  if (info.size > 64 * 1024 * 1024) throw new Error('The baseline source is too large');
  return saveBaselineBytes(directory, new Uint8Array(await readFile(path)), region);
}

/** Crop a captured window PNG and store the crop as a baseline file. */
async function saveBaselineBytes(
  directory: string, bytes: Uint8Array, region: ReturnType<typeof readRegion>,
) {
  let image;
  try {
    image = decodePng(bytes);
  } catch {
    throw new Error('The baseline source is not a usable PNG');
  }
  if (region.x + region.width > image.width || region.y + region.height > image.height) {
    throw new Error('The screenshot region is outside the full-window image');
  }
  const cropped = encodePng(crop(image, region.x, region.y, region.width, region.height));
  const sha256 = createHash('sha256').update(cropped).digest('hex');
  const baselines = join(directory, 'baselines');
  await mkdir(baselines, { recursive: true, mode: 0o700 });
  const target = join(baselines, `${sha256}.png`);
  try {
    const existing = await readFile(target);
    if (!Buffer.from(existing).equals(Buffer.from(cropped))) {
      throw new Error('A different baseline file already uses this digest');
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    await writeFile(target, cropped, { mode: 0o600 });
  }
  return { sha256, frameWidth: image.width, frameHeight: image.height };
}

async function writeProposedWaitFlow(directory: string, flow: FlowV2): Promise<string> {
  for (let nth = 1; nth <= 50; nth++) {
    const path = join(directory, nth === 1 ? 'flow.with-waits.json' : `flow.with-waits-${nth}.json`);
    try {
      await writeNew(path, JSON.stringify(flow, null, 2) + '\n');
      return path;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  throw new Error('No free flow.with-waits name left in this run directory');
}

/**
 * An applied template becomes an ordinary workflow in its own directory, so it
 * is saved, edited and replayed exactly like a recording. Nothing is written
 * back into the template or the recording it came from.
 */
async function writeAppliedTemplate(flow: FlowV2, root: string, directoryName: string): Promise<string> {
  const directory = join(root, directoryName);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, 'flow.json');
  await writeFile(path, `${JSON.stringify(flow, null, 2)}\n`, { mode: 0o600 });
  return path;
}

function newTemplateId(): string {
  return `tpl-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`;
}


interface ConfirmationToken {
  sessionId: string;
  flowSha256: string;
  planHash: string;
  expiresAt: number;
}

const confirmationTtlMs = 120_000;

function stepsNeedLive(planned: ReturnType<typeof plan>) {
  return planned.some(({ action }) =>
    action.kind === 'hover' ||
    ((action.kind === 'click' || action.kind === 'scroll') && action.target.kind === 'point') ||
    (action.kind === 'drag' && (action.from.kind === 'point' || action.to.kind === 'point')));
}

function planHash(sessionId: string, flowSha256: string, steps: unknown, captureOutput: boolean) {
  return createHash('sha256')
    .update(JSON.stringify({ sessionId, flowSha256, steps, captureOutput }))
    .digest('hex');
}

/** Runtime values for a live v2 replay, one string per declared parameter. */
function inputValues(names: readonly string[], raw: unknown): Record<string, string> {
  const source = raw === undefined ? {} : object(raw);
  const values: Record<string, string> = {};
  for (const name of names) {
    const value = source[name];
    if (typeof value !== 'string' || value.length === 0 || value.length > 4000) {
      throw new Error(`Input ${name} needs a value before a live replay`);
    }
    values[name] = value;
  }
  return values;
}

/**
 * The sidecar as the page may see it: declared parameters only, and never the
 * text of a sensitive entry. `path` is where a value would be written, so the
 * page can name the file without guessing a suffix.
 */
function inputValuesView(doc: InputValuesDocument | undefined, declared: ReadonlySet<string>) {
  const values: Record<string, Record<string, unknown>> = {};
  for (const [name, entry] of Object.entries(doc?.values ?? {})) {
    if (!declared.has(name)) continue;
    values[name] = {
      ...(entry.sensitive ? { sensitive: true } : {}),
      ...(entry.value === undefined ? {} : { value: entry.value }),
      complete: entry.complete,
      ...(entry.issues ? { issues: entry.issues } : {}),
      ...(entry.steps ? { steps: entry.steps } : {}),
      ...(entry.targets ? { targets: entry.targets } : {}),
    };
  }
  return values;
}

/** The v2 report a `run` subprocess printed as its last JSON line. */
function cliReport(stdout: string, stderr = ''): unknown {
  const detail = stderr.trim().split('\n').at(-1);
  const suffix = detail ? `: ${detail}` : '';
  const line = stdout.trim().split('\n').filter(Boolean).at(-1);
  if (!line) throw new Error(`The replay process printed no report${suffix}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(line) as unknown;
  } catch {
    throw new Error(`The replay process did not print a JSON report${suffix}`);
  }
  const envelope = object(parsed);
  // A CLI that refused before running prints `{ok:false,error}` with no report.
  // Surface that reason instead of calling a well-formed error an unexpected report.
  if (envelope.ok === false && envelope.data === undefined) {
    let code = 'REPLAY_FAILED';
    let message = 'The replay process failed';
    try {
      const failure = object(envelope.error);
      if (typeof failure.code === 'string' && failure.code) code = failure.code;
      if (typeof failure.message === 'string' && failure.message) message = failure.message;
    } catch {
      // Keep the generic words when the envelope itself is malformed.
    }
    // A stop is not a failure and the last stderr line is usually an unrelated
    // setup warning (screen hovers, permissions). Do not append it to the stop.
    throw new Error(`${code}: ${message}${code === 'INTERRUPTED' ? '' : suffix}`);
  }
  if (envelope.data === undefined) throw new Error(`The replay process printed an unexpected report${suffix}`);
  return envelope.data;
}

/** A checkpoint the CLI announced on stderr and the page may still answer. */
interface CheckpointState {
  stepId: string;
  triggerStepId: string;
  timeoutMs: number;
  scope?: WindowScope;
  /** Wall-clock budget the CLI applies to the hand-off. */
  deadline: number;
}

interface CliRunResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

interface CliRunHandle {
  done: Promise<CliRunResult>;
  /** Writes one answer line to the child's stdin; false when it is closed. */
  write(line: string): boolean;
}

/** A preparation step interrupted by /api/stop before the CLI exists. */
class PreparationStopped extends Error {
  constructor() {
    super('Stopped while preparing');
  }
}

/**
 * A caller may name the replay target it confirmed. A different current target
 * means another tab saved a revision in between; the caller's values, clear or
 * run belong to the file it saw, not to the new one.
 */
function targetChanged(expected: unknown, current: string | undefined) {
  return typeof expected === 'string' && expected !== current;
}

function targetChangedBody() {
  return {
    error: 'REPLAY_TARGET_CHANGED',
    message: 'The replay target changed since this dialog opened; reopen the replay dialog',
  };
}

function sendTargetChanged(response: ServerResponse) {
  return send(response, 409, targetChangedBody());
}

export async function startWorkbench(options: {
  directory?: string; port: number; library?: string; allowLive: boolean;
  allowShell?: boolean; allowSudo?: boolean; signal: AbortSignal;
  /** The CLI used by a live v2 replay; tests point it at a stub. */
  cliPath?: string;
  /**
   * The read-only window snapshot the v2 editor picks elements from; tests
   * replace the live desktop call with a fake desktop.
   */
  pickWindow?: (scope: WindowScope, signal: AbortSignal) => Promise<WindowPickResult>;
  /**
   * A screenshot-assertion preview read. It only captures the named window;
   * tests replace it so the baseline editor never touches the desktop.
   */
  captureWindow?: (scope: WindowScope, signal: AbortSignal) => Promise<Uint8Array>;
  /**
   * The authenticated local MCP endpoint used by the stdio bridge. Disabled by
   * default; the app shell enables it because it owns the TCC grant. A token
   * and config path are generated when omitted.
   */
  mcp?: boolean | { token?: string; configPath?: string; stateRoot?: string };
  /**
   * Use the login-keychain administrator password for secure-input checkpoints
   * instead of pausing for the operator. Enabled by the app shell; tests and
   * source workbenches keep the manual path unless they opt in.
   */
  autoCheckpoints?: boolean;
  record?: { cli?: string; recordings?: string; stopTimeoutMs?: number };
  /** Tests replace the read-only probe that gates the record button. */
  recordHealth?: () => Promise<RecordHealth>;
  /** Test override for the local agent configuration. */
  agentConfigPath?: string;
  /** Tests replace the macOS Settings opener used by the first-run guide. */
  openSettings?: (id: 'accessibility' | 'screen-recording') => void;
  /** Tests replace the Finder reveal for the app that owns the TCC grant. */
  revealRecorder?: () => void;
  /** Tests replace copying the app path to the macOS clipboard. */
  copyRecorderPath?: () => void;
  /** Tests replace the in-app recorder permission prompt. */
  requestRecorderPermissions?: () => void;
  /** Tests replace where a replay report is exported; defaults to ~/.cuekeeper/exports. */
  exportsRoot?: string;
  /** Tests replace the Finder reveal after a report export. */
  openReportFolder?: (path: string) => void;
  /** Tests replace opening a workflow's folder from the queue context menu. */
  openWorkflowFolder?: (path: string) => void;
  /** Tests replace the sidecar reader a live run uses to prefill parameters. */
  resolveInputValues?: (flowPath: string, flowId: string) => Promise<InputValuesRead>;
  /** Tests replace the private directory a live run writes its inputs file to. */
  createWorkdir?: (root: string) => Promise<{ directory: string }>;
  /** The login-keychain store the page writes an administrator password to. */
  sudoStore?: SudoKeychainStore;
  /** Tests replace the batch's blue overlay; the release spawns the helper. */
  startIndicator?: (onCancel: () => void) => ReplayIndicator;
  /** Where saved templates live; defaults to ~/.cuekeeper/templates. */
  templates?: string;
  /** Where an applied template writes its new workflow; defaults to ~/.cuekeeper/applied. */
  applied?: string;
  /**
   * The app shell remembers the last opened run directory or flow file here and
   * reopens it on launch. A source workbench leaves this unset.
   */
  sessionState?: string;
  /** Opened when no session was remembered; the app uses its recordings folder. */
  defaultDirectory?: string;
}) {
  const sessionState = options.sessionState ? resolve(options.sessionState) : undefined;
  /** Persist the exact input path, not just the folder, so a flow file reopens. */
  const remember = async (source: string) => {
    if (!sessionState) return;
    await writeWorkbenchSession(sessionState, resolve(source)).catch(() => undefined);
  };
  let session = options.directory ? await loadSession(options.directory) : undefined;
  /** The file the editor is currently using, when the session loader exposes it. */
  let activeWorkflowPath: string | undefined =
    session?.view.version === 2 ? (session.view as { flowPath?: string }).flowPath : undefined;
  const currentWorkflowPath = () => {
    const fromView = (session?.view as { flowPath?: unknown } | undefined)?.flowPath;
    if (typeof fromView === 'string') return resolve(fromView);
    return activeWorkflowPath ? resolve(activeWorkflowPath) : undefined;
  };
  if (!session && sessionState) {
    const remembered = await readWorkbenchSession(sessionState);
    if (remembered) session = await openSessionPath(remembered).catch(() => undefined);
  }
  // The first launch after installing has no state yet. Opening the newest
  // recording keeps the app useful without asking for a path first.
  if (!session && options.defaultDirectory) {
    session = await openSessionPath(options.defaultDirectory).catch(() => undefined);
  }
  let importedRecording: string | undefined;
  // A v2 session keeps its editing state in this server process; the P2 engine
  // owns mutations, undo/redo, validation, the diff and revision writes.
  const openEditor = async (loaded: Awaited<ReturnType<typeof loadSession>> | undefined, recording?: string) => {
    if (!loaded || loaded.view.version !== 2) return undefined;
    const flowPath = recording ?? (loaded.view as { flowPath?: string }).flowPath;
    if (!flowPath) throw new Error('The version 2 session has no recording path');
    return loadEditableFlow(flowPath);
  };
  let editable = await openEditor(session);
  const library = resolve(options.library ?? join(homedir(), '.cuekeeper', 'behaviors'));
  const templateRoot = resolve(options.templates ?? templateDirectory());
  const appliedRoot = resolve(options.applied ?? join(homedir(), '.cuekeeper', 'applied'));
  const allowLive = options.allowLive && process.platform === 'darwin';
  const allowShell = options.allowShell ?? false;
  const allowSudo = options.allowSudo ?? false;
  // Create the durable work root before the first recording, so a workbench
  // started from a shell whose TMPDIR is already gone still has somewhere to
  // put per-run desktop state.
  const openSettings = options.openSettings ?? ((id: 'accessibility' | 'screen-recording') => {
    if (process.platform !== 'darwin') throw new Error('System Settings shortcuts are available on macOS only');
    // Fixed panes only: the page never chooses a URL or a command.
    const pane = id === 'screen-recording' ? 'Privacy_ScreenCapture' : 'Privacy_Accessibility';
    spawn('/usr/bin/open',
      [`x-apple.systempreferences:com.apple.preference.security?${pane}`], {
        stdio: 'ignore', detached: true,
      }).unref();
  });
  const recorderBinary = () => process.env.CUEKEEPER_RECORDER?.trim()
    || fileURLToPath(new URL('./cuekeeper-capture', import.meta.url));
  const revealRecorder = options.revealRecorder ?? (() => {
    if (process.platform !== 'darwin') throw new Error('Finder reveal is available on macOS only');
    // The path is resolved on the server; the page cannot ask Finder to reveal
    // an arbitrary file. macOS attributes the recorder's TCC grant to the app
    // that launched it, so the Privacy lists need CueKeeper.app.
    spawn('/usr/bin/open', ['-R', process.env.CUEKEEPER_APP_PATH?.trim() || recorderBinary()], {
      stdio: 'ignore', detached: true,
    }).unref();
  });
  const copyRecorderPath = options.copyRecorderPath ?? (() => {
    if (process.platform !== 'darwin') throw new Error('Clipboard access is available on macOS only');
    // pbcopy is the clipboard the System Settings file picker pastes from.
    const child = spawn('/usr/bin/pbcopy', [], { stdio: ['pipe', 'ignore', 'ignore'] });
    child.stdin?.end(process.env.CUEKEEPER_APP_PATH?.trim() || recorderBinary());
  });
  const requestRecorderPermissions = options.requestRecorderPermissions ?? (() => {
    if (process.platform !== 'darwin') throw new Error('Recorder permission prompts are available on macOS only');
    // Spawn the recorder as a child of the workbench, so macOS attributes the
    // request to CueKeeper.app: the same responsible process used for recording.
    spawn(recorderBinary(), ['--request-permissions'], { stdio: 'ignore', detached: true }).unref();
  });
  const exportRoot = options.exportsRoot ?? join(homedir(), '.cuekeeper', 'exports');
  const openReportFolder = options.openReportFolder ?? (path => {
    if (process.platform !== 'darwin') return;
    // A fixed file the server just wrote; the page cannot name a path here.
    spawn('/usr/bin/open', ['-R', path], { stdio: 'ignore', detached: true }).unref();
  });
  const openWorkflowFolder = options.openWorkflowFolder ?? (path => {
    if (process.platform !== 'darwin') return;
    spawn('/usr/bin/open', [dirname(path)], { stdio: 'ignore', detached: true }).unref();
  });
  const workRoot = workdirRoot();
  const workdirFailure = await prepareWorkdir(workRoot);
  if (workdirFailure) {
    console.error(`无法准备临时目录 ${workRoot}（${workdirFailure}）；录制会自动回退到系统临时目录。`);
  }
  const tokens = new Map<string, ConfirmationToken>();
  const cliPath = options.cliPath ?? fileURLToPath(new URL('./cli.js', import.meta.url));
  const sudoStore = options.sudoStore ?? createSudoKeychainStore();
  const readInputValues = options.resolveInputValues ?? resolveValues;
  const makeWorkdir = options.createWorkdir ?? createDesktopWorkdir;
  // A pick reads one window snapshot; it never focuses, captures or types.
  const pickWindow = options.pickWindow ?? ((scope: WindowScope, signal: AbortSignal) =>
    withDesktop({ headed: false, signal, workRoot }, desktop => pickWindowCandidates(desktop, scope)));
  // A baseline preview is a read-only capture of the window the assertion
  // names. The title must still be unique: capturing another window's pixels
  // would make the baseline compare the wrong thing.
  const captureWindow = options.captureWindow ?? ((scope: WindowScope, signal: AbortSignal) =>
    withDesktop({ headed: false, signal, workRoot }, async desktop => {
      const windows = await desktop.listWindows(scope.app, 5000);
      const matches = windows.filter(window => window.title === scope.windowTitle);
      if (!matches.length) {
        throw new Fault('WINDOW_NOT_FOUND', `No window titled ${scope.windowTitle} is open`);
      }
      if (matches.length > 1) {
        throw new Fault('AMBIGUOUS_TARGET', 'More than one window matches this assertion');
      }
      return desktop.screenshotWindow(matches[0].id, 15_000);
    }));
  let running = false;
  /**
   * One reader → merge → writer at a time: two dialogs saving different fields
   * must both survive, and a replay must never read a half-applied file.
   */
  let inputValuesQueue: Promise<unknown> = Promise.resolve();
  function queueInputValues<T>(action: () => Promise<T>): Promise<T> {
    const next = inputValuesQueue.then(action, action);
    inputValuesQueue = next.then(() => undefined, () => undefined);
    return next;
  }
  let currentRun: AbortController | undefined;
  let currentChild: ChildProcess | undefined;
  /** Step entries the replay has already finished, for the live timeline. */
  let liveEntries: Record<string, unknown>[] = [];
  let childStopped = false;
  /** The checkpoint the waiting CLI child announced, while the page may answer. */
  let checkpointWait: CheckpointState | undefined;
  /** Writes one answer line to the CLI child's stdin; only set for a checkpoint run. */
  let checkpointAnswer: ((line: string) => boolean) | undefined;
  // The batch queue owns the same desktop as a single replay: beginning a batch
  // flips the single-run guard too, so the two can never overlap.
  const batch = new BatchRunner({
    directory: () => session?.directory ?? '',
    cliPath,
    workRoot,
    allowLive: () => allowLive,
    allowShell: () => allowShell,
    allowSudo: () => allowSudo,
    begin: () => { running = true; },
    end: () => { running = false; },
    ...(options.startIndicator ? { startIndicator: options.startIndicator } : {}),
  });
  let origin: string;
  const mcpOption = options.mcp;
  const mcpEnabled = mcpOption === true || (typeof mcpOption === 'object' && mcpOption !== null);
  const mcpToken = mcpEnabled
    ? (typeof mcpOption === 'object' && mcpOption.token ? mcpOption.token : randomBytes(32).toString('hex'))
    : undefined;
  const mcpConfigPath = typeof mcpOption === 'object' && mcpOption.configPath
    ? mcpOption.configPath
    : join(homedir(), '.cuekeeper', 'mcp.json');
  const mcpStateRoot = typeof mcpOption === 'object' ? mcpOption.stateRoot : undefined;
  const autoCheckpoints = options.autoCheckpoints === true;
  const agent = new WorkbenchAgent({
    ...(options.agentConfigPath === undefined ? {} : { configPath: options.agentConfigPath }),
    cliPath,
  });
  const recorder = createRecordController({
    cli: options.record?.cli ?? fileURLToPath(new URL('./cli.js', import.meta.url)),
    recordings: options.record?.recordings,
    stopTimeoutMs: options.record?.stopTimeoutMs,
    workRoot,
    busy: () => running,
  });

  /** The editing snapshot the page renders after every v2 call. */
  function v2View() {
    if (!editable) return undefined;
    const flow = editable.flow;
    const saved = editable.savedRevisions;
    const flowSha256 = hashFlowV2(flow);
    // The page names the file a live replay would run, so an untouched import
    // replays the recording itself instead of demanding a revision.
    const target = editable.replayTarget();
    return {
      flowPath: editable.source.path,
      originalSha256: editable.source.sha256,
      originalFlowSha256: editable.source.flowSha256,
      flow,
      diff: editable.diff(),
      // Dirty means "differs from the last saved revision"; with no revision
      // yet it means "differs from the recording".
      dirty: saved.length
        ? saved.at(-1)!.flowSha256 !== flowSha256
        : flowSha256 !== editable.source.flowSha256,
      live: target && { path: target.path, revision: target.kind === 'revision' },
      // One canonical count for the page: the runner and CLI use the same
      // predicate, so the workbench never re-implements fallback eligibility.
      windowFallbackCount: windowFallbackSteps(flow).length,
      validation: editable.validate(),
      canUndo: editable.canUndo,
      canRedo: editable.canRedo,
      saved: saved.map(revision => ({
        path: revision.path,
        createdAt: revision.createdAt,
        flowSha256: revision.flowSha256,
        changed: revision.diff.changed,
      })),
    };
  }

  async function autoSaveV2(): Promise<{ status: number; body: unknown } | undefined> {
    if (!editable) return undefined;
    try {
      await editable.saveWorkingCopy();
      return undefined;
    } catch (error) {
      if (error instanceof EditError) {
        return { status: 400, body: { error: error.code, message: error.message, detail: error.toDetail() } };
      }
      throw error;
    }
  }

  function sessionView(loaded: NonNullable<typeof session>) {
    const view = { ...loaded.view } as Record<string, unknown>;
    const editor = v2View();
    if (editor) view.v2 = editor;
    return view;
  }

  /**
   * Starts the replay CLI. A checkpoint run keeps stdin open so the page can
   * answer with one `continue` or `cancel` line, and its stderr is also read
   * line by line for the fixed CHECKPOINT_WAIT marker.
   */
  function startCli(args: string[], cwd: string, options: {
    stdin?: boolean;
    onStderrLine?: (line: string) => void;
  } = {}): CliRunHandle {
    let child: ChildProcess | undefined;
    const done = new Promise<CliRunResult>((resolveRun, rejectRun) => {
      child = spawn(process.execPath, [cliPath, ...args], {
        cwd, stdio: [options.stdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        // The replay child holds no durable root of its own; hand it ours so
        // its desktop state never depends on the inherited TMPDIR.
        env: { ...process.env, [workdirEnv]: workRoot },
      });
      currentChild = child;
      liveEntries = [];
      let stdout = '';
      let stderr = '';
      let pending = '';
      const readLine = (line: string) => {
        if (options.onStderrLine && line) options.onStderrLine(line);
      };
      let pendingStdout = '';
      child.stdout?.on('data', chunk => {
        const text = String(chunk);
        stdout += text;
        pendingStdout += text;
        const lines = pendingStdout.split('\n');
        pendingStdout = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const parsed = object(JSON.parse(line));
            if (parsed.kind === 'step' && parsed.entry !== undefined) {
              liveEntries.push(object(parsed.entry));
            }
          } catch {
            // The final report line is parsed once the process exits.
          }
        }
      });
      child.stderr?.on('data', chunk => {
        const text = String(chunk);
        stderr += text;
        if (!options.onStderrLine) return;
        pending += text;
        const lines = pending.split('\n');
        pending = lines.pop() ?? '';
        for (const line of lines) readLine(line);
      });
      child.once('error', error => {
        currentChild = undefined;
        rejectRun(error);
      });
      child.once('close', (code, signal) => {
        currentChild = undefined;
        // A last line without a newline still carries its marker.
        if (pending) readLine(pending);
        resolveRun({ code, signal, stdout, stderr });
      });
    });
    return {
      done,
      write(line) {
        if (!child?.stdin?.writable) return false;
        child.stdin.write(line);
        return true;
      },
    };
  }

  function libraryEntry(item: Awaited<ReturnType<typeof parseLibraryItem>>) {
    const shells = item.behavior.steps.filter(step => step.kind === 'shell');
    return {
      ...item,
      source: 'custom' as const,
      editable: true,
      shell: {
        steps: shells.length,
        privileged: shells.filter(step => step.kind === 'shell' && shellPrivilege(step) !== 'user').length,
      },
    };
  }

  /**
   * A stopped recording enters the workbench through the same session loader
   * the import button uses, so the timeline reflects it without a second
   * reader. A flow the CLI never wrote (killed after the stop timeout, empty
   * run) becomes a warning on the stop result, not a failed request.
   */
  async function importRecording(result: RecordStatus) {
    if (!result.flowPath) return undefined;
    const warn = (code: string, message: string) => {
      // A repeated stop returns the same result object; keep its warnings stable.
      if (!result.warnings.some(warning => warning.code === code)) result.warnings.push({ code, message });
    };
    // A repeated stop must not pull an older recording back over a session the
    // operator imported by hand afterwards.
    if (result.flowPath === importedRecording) return undefined;
    let present = false;
    try {
      present = (await lstat(result.flowPath)).isFile();
    } catch {
      present = false;
    }
    if (!present) {
      warn('RECORD_NOT_SAVED', 'The recording stopped before CueKeeper wrote a flow file.');
      return undefined;
    }
    try {
      const imported = await loadSession(dirname(result.flowPath), { flowFile: basename(result.flowPath) });
      // The freed recording becomes the editor state too, so the page can edit
      // and replay what was just recorded without a second import.
      const nextEditable = await openEditor(imported, result.flowPath);
      session = imported;
      editable = nextEditable;
      importedRecording = result.flowPath;
      activeWorkflowPath = resolve(result.flowPath);
      await remember(result.flowPath);
      return imported.view;
    } catch (error) {
      warn('RECORD_IMPORT_FAILED',
        `The recording was saved but could not be imported: ${error instanceof Error ? error.message : 'unknown error'}`);
      return undefined;
    }
  }

  /**
   * The library has two groups that never mix: built-in behaviors ship with the
   * product (read-only, inserted as real steps) and custom behaviors live in the
   * library directory the CLI wrote.
   */
  async function listLibrary() {
    const builtin = builtinBehaviorViews();
    let names;
    try {
      names = await readdir(library, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { builtin, custom: [] };
      throw error;
    }
    const custom = await Promise.all(names
      .filter(entry => entry.isFile() && /^[a-z0-9_-]+\.behavior\.json$/i.test(entry.name))
      .map(async entry => libraryEntry(await parseLibraryItem(await readJson(join(library, entry.name))))));
    return { builtin, custom };
  }

  async function requestHandler(request: IncomingMessage, response: ServerResponse) {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    // `data:` images are the app icons and the screenshot-assertion preview the
    // server hands the page; neither can make a network request.
    response.setHeader('Content-Security-Policy',
      "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    if (`http://${request.headers.host}` !== origin) return send(response, 403, { error: 'Invalid workbench host' });
    const path = request.url ?? '';
    const asset = staticFiles.get(path);
    if (request.method === 'GET' && asset) {
      const data = await readFile(new URL(`../workbench/${asset[0]}`, import.meta.url));
      const type = asset[1].startsWith('image/') ? asset[1] : asset[1] + '; charset=utf-8';
      response.writeHead(200, { 'Content-Type': type }).end(data);
      return;
    }
    if (request.method === 'GET' && path.startsWith('/app-icon/')) {
      const bundleId = decodeURIComponent(path.slice('/app-icon/'.length).split('?')[0]);
      const app = (await listApps()).find(item => item.bundleId === bundleId);
      const png = app ? await appIconPng(app.paths[0]) : undefined;
      if (!png) return send(response, 404, { error: 'Icon unavailable' });
      response.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'private, max-age=3600' }).end(png);
      return;
    }
    if (request.method === 'GET' && session && path.startsWith(`/thumbnail/${session.view.id}/`)) {
      const image = session.images.get(path.split('/').at(-1)!);
      if (!image || path.split('/').length !== 4) return send(response, 404, { error: 'Thumbnail unavailable' });
      const data = await readFile(image.path);
      response.writeHead(200, { 'Content-Type': image.type }).end(data);
      return;
    }
    // Record status is polled while a recording runs, so it answers GET. A
    // cross-origin caller cannot set this header without a preflight that this
    // server never approves, which keeps the read same-origin.
    if (request.method === 'GET' && path === '/api/record/status') {
      if (request.headers['x-cuekeeper-workbench'] !== '1') {
        return send(response, 403, { error: 'Use the local CueKeeper workbench' });
      }
      return send(response, 200, recorder.status());
    }
    // Read-only like the status poll: no desktop access, no permission prompt.
    if (request.method === 'GET' && path === '/api/record/health') {
      if (request.headers['x-cuekeeper-workbench'] !== '1') {
        return send(response, 403, { error: 'Use the local CueKeeper workbench' });
      }
      return send(response, 200, await (options.recordHealth ?? (() => captureHealth()))());
    }
    // The stdio bridge authenticates with a per-run token, not the browser's
    // workbench header. This endpoint only discovers and authors flows; it
    // never runs one, so a model cannot deliver input through it.
    if (path === '/mcp') {
      if (!mcpToken) return send(response, 404, { error: 'MCP is disabled for this workbench' });
      if (request.method !== 'POST') return send(response, 405, { error: 'Use POST for MCP' });
      if (request.headers['x-cuekeeper-mcp'] !== mcpToken) {
        return send(response, 403, { error: 'Invalid CueKeeper MCP token' });
      }
      if (request.headers['content-type'] !== 'application/json') {
        return send(response, 415, { error: 'MCP needs application/json' });
      }
      const input = await readBody(request);
      if (typeof input.tool !== 'string' || !input.tool) {
        return send(response, 400, { ok: false, error: { code: 'MCP_INVALID_ARGUMENT', message: 'tool is required' } });
      }
      try {
        const result = await callMcpTool(input.tool, input.args ?? {}, {
          signal: AbortSignal.timeout(120_000),
          ...(mcpStateRoot === undefined ? {} : { stateRoot: mcpStateRoot }),
          ...(session === undefined ? {} : { extraRoots: [session.directory] }),
        });
        return send(response, 200, { ok: true, result });
      } catch (error) {
        const code = error instanceof Fault ? error.code : 'MCP_TOOL_FAILED';
        return send(response, 400, {
          ok: false,
          error: { code, message: error instanceof Error ? error.message : String(error) },
        });
      }
    }
    if (request.method !== 'POST' || request.headers.origin !== origin ||
        request.headers['x-cuekeeper-workbench'] !== '1' || request.headers['content-type'] !== 'application/json') {
      return send(response, 403, { error: 'Use the local CueKeeper workbench' });
    }
    const data = await readBody(request);
    if (path === '/api/state') {
      return send(response, 200, {
        session: session ? sessionView(session) : undefined,
        record: recorder.status(),
        agent: await agent.status(),
        allowLive, allowShell, allowSudo, library: await listLibrary(),
      });
    }
    if (path === '/api/apps') return send(response, 200, { apps: await listApps() });
    if (path === '/api/guide/open-settings') {
      const id = data.id;
      if (id !== 'accessibility' && id !== 'screen-recording') throw new Error('Unknown settings pane');
      openSettings(id);
      return send(response, 200, { opened: true });
    }
    if (path === '/api/guide/reveal-recorder') {
      revealRecorder();
      return send(response, 200, { opened: true });
    }
    if (path === '/api/guide/copy-recorder-path') {
      copyRecorderPath();
      return send(response, 200, { copied: true });
    }
    if (path === '/api/guide/request-recorder-permissions') {
      requestRecorderPermissions();
      return send(response, 200, { opened: true });
    }
    if (path === '/api/agent/state') return send(response, 200, await agent.status());
    if (path === '/api/agent/start') {
      return send(response, 200, await agent.start({
        ...(typeof data.server === 'string' ? { server: data.server } : {}),
        ...(typeof data.enrollmentToken === 'string' ? { enrollmentToken: data.enrollmentToken } : {}),
        ...(typeof data.name === 'string' ? { name: data.name } : {}),
        ...(typeof data.flowsDir === 'string' ? { flowsDir: data.flowsDir } : {}),
        ...(typeof data.allowShell === 'boolean' ? { allowShell: data.allowShell } : {}),
        ...(typeof data.autoUpdate === 'boolean' ? { autoUpdate: data.autoUpdate } : {}),
      }));
    }
    if (path === '/api/agent/stop') return send(response, 200, agent.stop());
    if (path === '/api/record/start') return send(response, 200, await recorder.start(data));
    if (path === '/api/record/stop') {
      const result = await recorder.stop();
      const view = await importRecording(result);
      return send(response, 200, { ...result, ...(view ? { session: view } : {}) });
    }
    if (path === '/api/report/export') {
      const report = data.report;
      if (report === null || typeof report !== 'object' || Array.isArray(report)) {
        throw new Error('Export needs a replay report');
      }
      const flowId = typeof data.flowId === 'string' && data.flowId.trim()
        ? data.flowId.trim() : 'report';
      const safe = flowId.replace(/[^a-zA-Z0-9._-]+/g, '-')
        .replace(/^[.-]+/, '').slice(0, 80) || 'report';
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const text = `${JSON.stringify(report, null, 2)}\n`;
      if (Buffer.byteLength(text) > 16 * 1024 * 1024) throw new Error('The report is too large to export');
      const target = join(exportRoot, `report-${safe}-${stamp}.json`);
      await mkdir(exportRoot, { recursive: true, mode: 0o700 });
      await writeFile(target, text, { mode: 0o600 });
      openReportFolder(target);
      return send(response, 200, { path: target });
    }
    if (path === '/api/import') {
      if (typeof data.directory !== 'string' || !data.directory.trim()) throw new Error('Enter a workflow file or run directory');
      if (running) throw new Error('A test is running');
      if (recorder.recording) throw new Error('Stop the recording before importing another run directory');
      const requested = data.directory.trim();
      const expanded = requested.startsWith('~/') ? join(homedir(), requested.slice(2)) : requested;
      // Share one flow file without building a directory around it: a path to
      // flow.json is imported from its own folder.
      const info = await lstat(expanded).catch(() => undefined);
      const isFile = info?.isFile() === true;
      const directory = isFile ? dirname(expanded) : expanded;
      const flowFile = isFile ? basename(expanded) : undefined;
      const imported = await loadSession(directory, flowFile ? { flowFile } : {});
      if (running) throw new Error('A test is running');
      const nextEditable = await openEditor(imported);
      session = imported;
      editable = nextEditable;
      activeWorkflowPath = isFile ? resolve(expanded) : undefined;
      await remember(expanded);
      // The queue belongs to the previous run directory; a new import starts
      // with an empty one instead of listing another session's saved items.
      batch.reset();
      return send(response, 200, sessionView(imported));
    }
    if (path === '/api/sudo/status') {
      return send(response, 200, await sudoStore.status());
    }
    if (path === '/api/sudo/set') {
      // Storing the credential is only meaningful (and only allowed) when the
      // workbench can use it, and never while a replay owns the keychain.
      if (!allowSudo) throw new Error('Storing an administrator password needs --allow-sudo');
      if (running) throw new Error('A test is running');
      if (data.confirm !== true) {
        throw new Error('Confirm that the password may be stored in the login keychain');
      }
      const password = data.password;
      if (typeof password !== 'string' || password.length === 0 || password.length > 1024 ||
          /[\r\n\0]/.test(password)) {
        throw new Error('Enter the administrator password');
      }
      const stored = await sudoStore.setWithPassword(password);
      return send(response, 201, { ...stored, configured: true });
    }
    if (path === '/api/sudo/clear') {
      if (running) throw new Error('A test is running');
      if (data.confirm !== true) throw new Error('Confirm removal of the stored password');
      return send(response, 200, await sudoStore.clear());
    }
    if (path === '/api/batch/state') {
      return send(response, 200, await batch.snapshot());
    }
    if (path === '/api/batch/open') {
      // Opening a queued workflow is the edit entry from the batch list, not a
      // new import: the queue and its results stay in place.
      if (running) throw new Error('A test is running');
      const directory = session?.directory;
      if (!directory) throw new Error('Import a run directory first');
      if (typeof data.path !== 'string') throw new Error('Choose a workflow');
      const target = resolve(data.path);
      const candidates = await listBatchCandidates(directory);
      const found = candidates.find(candidate => candidate.path === target);
      if (!found) throw new Error('That workflow is not in this queue');
      const loaded = await loadSession(directory, { flowFile: found.file });
      const nextEditable = await openEditor(loaded, join(directory, found.file));
      session = loaded;
      editable = nextEditable;
      activeWorkflowPath = resolve(join(directory, found.file));
      await remember(join(directory, found.file));
      return send(response, 200, sessionView(loaded));
    }
    if (path === '/api/batch/reveal') {
      const directory = session?.directory;
      if (!directory) throw new Error('Import a run directory first');
      if (typeof data.path !== 'string') throw new Error('Choose a workflow');
      const target = resolve(data.path);
      const candidates = await listBatchCandidates(directory);
      if (!candidates.some(candidate => candidate.path === target)) {
        throw new Error('That workflow is not in this queue');
      }
      openWorkflowFolder(target);
      return send(response, 200, { opened: true, path: target });
    }
    const queueDirectory = () => {
      if (batch.running) throw new Error('Stop the batch before editing the queue');
      if (running) throw new Error('A test is running');
      if (recorder.recording) throw new Error('Stop the recording before editing the queue');
      const directory = session?.directory;
      if (!directory) throw new Error('Import a run directory first');
      return directory;
    };
    if (path === '/api/batch/alias') {
      const directory = queueDirectory();
      if (typeof data.path !== 'string' || typeof data.alias !== 'string') {
        throw new Error('Choose a workflow and an alias');
      }
      try {
        const item = await setBatchAlias(directory, data.path, data.alias);
        const snapshot = await batch.snapshot();
        return send(response, 200, {
          item: snapshot.items.find(entry => entry.path === item.path) ?? item,
          snapshot,
        });
      } catch (error) {
        if (error instanceof BatchError) {
          return send(response, 400, { error: error.code, message: error.message });
        }
        throw error;
      }
    }
    if (path === '/api/batch/copy') {
      const directory = queueDirectory();
      if (typeof data.path !== 'string') throw new Error('Choose a workflow');
      try {
        const item = await copyBatchWorkflow(directory, data.path);
        return send(response, 201, {
          item,
          snapshot: await batch.snapshot(),
        });
      } catch (error) {
        if (error instanceof BatchError) {
          return send(response, 400, { error: error.code, message: error.message });
        }
        throw error;
      }
    }
    if (path === '/api/batch/delete') {
      const directory = queueDirectory();
      const paths = Array.isArray(data.paths) ? data.paths
        : typeof data.path === 'string' ? [data.path] : [];
      if (!paths.length || paths.length > 10_000 || !paths.every(entry => typeof entry === 'string')) {
        throw new Error('Choose one or more workflows');
      }
      const active = currentWorkflowPath();
      if (active && paths.some(entry => resolve(entry) === active)) {
        return send(response, 409, {
          error: 'ACTIVE_WORKFLOW',
          message: '当前编辑器正在使用这个工作流；先切换到其他工作流再删除。',
        });
      }
      try {
        const deleted = await deleteBatchWorkflows(directory, paths);
        return send(response, 200, {
          deleted,
          snapshot: await batch.snapshot(),
        });
      } catch (error) {
        if (error instanceof BatchError) {
          return send(response, 400, { error: error.code, message: error.message });
        }
        throw error;
      }
    }
    if (path === '/api/batch/start') {
      // A single replay owns the desktop too; a batch must wait for it.
      if (running && !batch.running) {
        return send(response, 409, { error: 'BUSY', message: 'A single test is running' });
      }
      if (recorder.recording) {
        return send(response, 409, { error: 'RECORDING', message: 'Stop the recording before starting a batch' });
      }
      try {
        return send(response, 202, await batch.start(data));
      } catch (error) {
        if (error instanceof BatchError) {
          return send(response, 400, { error: error.code, message: error.message });
        }
        throw error;
      }
    }
    if (path === '/api/batch/stop') {
      return send(response, 200, { stopped: batch.stop() });
    }
    if (path === '/api/batch/report') {
      // Only a report the batch itself wrote under this session may be read.
      const raw = data.path;
      const directory = session?.directory;
      if (typeof raw !== 'string' || !directory) throw new Error('Choose a batch report');
      const target = await realpath(resolve(raw));
      const rel = relative(await realpath(directory), target);
      if (!rel || rel.startsWith('..') || isAbsolute(rel) ||
          !/(^|[\\/])batch-[^\\/]+[\\/]round-\d+-\d+[\\/]report\.json$/.test(rel)) {
        throw new Error('That file is not a report from this batch');
      }
      const info = await lstat(target);
      if (!info.isFile() || info.size > 16 * 1024 * 1024) throw new Error('The report is too large to open');
      return send(response, 200, JSON.parse(await readFile(target, 'utf8')));
    }
    if (path === '/api/stop') {
      // A batch stops its own child and keeps the rows it already finished.
      if (batch.running) return send(response, 200, { stopped: batch.stop() });
      // A live v2 replay is a CLI child process; stopping it signals the CLI so
      // its report still records which step was interrupted. A waiting
      // checkpoint ends with its own cancel answer so the report names it.
      if (currentChild) {
        childStopped = true;
        if (checkpointWait && checkpointAnswer?.('cancel\n')) {
          checkpointWait = undefined;
        } else {
          currentChild.kill('SIGINT');
        }
        return send(response, 200, { stopped: true });
      }
      // Stop is bound to the server run, not to a session snapshot.
      if (!currentRun) return send(response, 200, { stopped: false });
      currentRun.abort(new Error('Stopped from the workbench'));
      return send(response, 200, { stopped: true });
    }
    // Templates are saved workflows with `{{name}}` placeholders. They live
    // outside any run directory, so listing one never depends on the open
    // session. Applying one writes an ordinary flow and switches the session.
    if (path.startsWith('/api/templates/')) {
      const failTemplate = (error: unknown) => send(response, 400, {
        error: error instanceof Fault ? error.code : 'TEMPLATE_INVALID',
        message: error instanceof Error ? error.message : 'Template request failed',
      });
      if (path === '/api/templates/list') {
        return send(response, 200, {
          templates: await listTemplates(templateRoot), directory: templateRoot,
        });
      }
      if (path === '/api/templates/create') {
        if (running) return send(response, 409, { error: 'A test is running' });
        if (recorder.recording) return send(response, 409, { error: 'Stop the recording before creating a template' });
        if (!editable) return send(response, 409, { error: 'Open a version 2 workflow before creating a template' });
        try {
          const template = createTemplate({
            id: newTemplateId(),
            name: typeof data.name === 'string' ? data.name : '',
            description: typeof data.description === 'string' ? data.description : undefined,
            flow: editable.flow,
            selections: Array.isArray(data.selections) ? data.selections as TemplateSelection[] : [],
          });
          const saved = await saveTemplate(template, templateRoot);
          return send(response, 201, { template, path: saved });
        } catch (error) {
          return failTemplate(error);
        }
      }
      if (path === '/api/templates/import') {
        try {
          const parsed = parseTemplate(data.template);
          // An import never overwrites an existing template; the same id from
          // another machine gets a fresh one and the page says so.
          const existing = (await listTemplates(templateRoot)).some(item => item.id === parsed.id);
          const template = existing ? { ...parsed, id: newTemplateId() } : parsed;
          const saved = await saveTemplate(template, templateRoot);
          return send(response, 201, { template, path: saved, renamed: existing });
        } catch (error) {
          return failTemplate(error);
        }
      }
      if (path === '/api/templates/candidates') {
        if (!editable) return send(response, 409, { error: 'Open a version 2 workflow first' });
        return send(response, 200, { candidates: templateCandidates(editable.flow) });
      }
      if (path === '/api/templates/delete') {
        if (typeof data.templateId !== 'string') {
          return send(response, 400, { error: 'TEMPLATE_ID_INVALID', message: 'Delete needs a template id' });
        }
        try {
          await deleteTemplate(data.templateId, templateRoot);
        } catch (error) {
          return failTemplate(error);
        }
        return send(response, 200, { deleted: true });
      }
      if (path === '/api/templates/apply') {
        if (running) return send(response, 409, { error: 'A test is running' });
        if (recorder.recording) return send(response, 409, { error: 'Stop the recording before applying a template' });
        if (typeof data.templateId !== 'string' || !data.templateId) {
          return send(response, 400, { error: 'TEMPLATE_ID_INVALID', message: 'Apply needs a template id' });
        }
        if (editable && v2View()?.dirty && data.discardEdits !== true) {
          return send(response, 409, {
            error: 'UNSAVED_EDITS',
            message: '保存当前工作流，或确认应用模板会切换会话',
          });
        }
        const template = (await listTemplates(templateRoot)).find(item => item.id === data.templateId);
        if (!template) return send(response, 404, { error: 'TEMPLATE_NOT_FOUND', message: 'Template not found' });
        try {
          const rawValues = data.values;
          const values: Record<string, string> = {};
          if (rawValues && typeof rawValues === 'object' && !Array.isArray(rawValues)) {
            for (const [key, value] of Object.entries(rawValues)) {
              if (typeof value === 'string') values[key] = value;
            }
          }
          const flow = applyTemplate(template, values, {
            id: randomUUID(),
            name: typeof data.name === 'string' && data.name.trim() ? data.name : template.name,
          });
          const output = await writeAppliedTemplate(flow, appliedRoot,
            `${template.id}-${Date.now().toString(36)}-${flow.id.slice(0, 8)}`);
          const imported = await loadSession(dirname(output));
          const nextEditable = await openEditor(imported, output);
          session = imported;
          editable = nextEditable;
          activeWorkflowPath = resolve(output);
          await remember(output);
          return send(response, 201, { session: sessionView(imported), output });
        } catch (error) {
          return failTemplate(error);
        }
      }
      return send(response, 404, { error: 'Unknown template endpoint' });
    }
    const current = session;
    if (!current || data.session !== current.view.id) return send(response, 409, { error: 'Reload the current session' });
    const activeFlow = current.flow;
    // A confirmed wait candidate writes a new flow copy; it never edits the
    // reviewed flow.json, and it never starts the desktop.
    if (path === '/api/wait-candidate') {
      if (running) throw new Error('A test is running');
      if (!isFlowV2(activeFlow)) throw new Error('Only a version 2 session has wait candidates');
      const candidates = (current.view as { waitCandidates?: WaitCandidate[] }).waitCandidates ?? [];
      const candidate = candidates.find(item => item.id === data.candidate);
      if (!candidate) throw new Error('Unknown wait candidate; reload the session');
      let next: FlowV2;
      try {
        next = confirmWaitCandidate(activeFlow, candidate);
      } catch (error) {
        // The workbench API carries one message, so keep the explicit code.
        if (error instanceof Fault) throw new Error(`${error.code}: ${error.message}`);
        throw error;
      }
      const output = await writeProposedWaitFlow(current.directory, next);
      return send(response, 201, {
        output, steps: next.steps.length, candidate: candidate.id, ready: candidate.ready,
      });
    }
    // Version 2 is edited and replayed through the P2 engine: every mutation is
    // one EditOp, a revision is written next to the recording and the original
    // file is only ever read. The v1 single-window path below is untouched.
    if (isFlowV2(activeFlow)) {
      if (!editable) return send(response, 409, { error: 'Reload the current session' });
      // A pick reads the live window the step's scope names, so the page can
      // replace a stale or coordinate target with the element under it. A step
      // that does not exist yet (the insert dialog's element assertion) sends
      // the window scope it is about to insert with instead of a step id.
      if (path === '/api/v2/pick') {
        if (running) return send(response, 409, { error: 'A test is running' });
        let scope: unknown;
        let stepId: string | undefined;
        if (data.scope !== undefined) {
          scope = requestedWindowScope(data.scope, 'Pick');
        } else {
          if (typeof data.stepId !== 'string' || !data.stepId) {
            throw new Error('Pick needs the step being edited, or a window scope with an app, title and key');
          }
          const step = editable.flow.steps.find(entry => entry.id === data.stepId);
          if (!step) {
            return send(response, 404, { error: `No step ${data.stepId} in this flow`, code: 'UNKNOWN_STEP' });
          }
          stepId = step.id;
          scope = (step as { scope?: unknown }).scope;
        }
        try {
          return send(response, 200, {
            ...(stepId === undefined ? {} : { stepId }), scope,
            ...await pickWindow(scope as WindowScope, options.signal),
          });
        } catch (error) {
          // The page shows the reason, so keep both the stable code and words.
          if (error instanceof Fault) {
            return send(response, 400, { error: error.message, code: error.code });
          }
          throw error;
        }
      }
      // A screenshot assertion's preview: capture the named window once and
      // send the PNG to the page, which selects a region on it. Nothing is
      // written until the operator confirms the region.
      if (path === '/api/v2/capture-window') {
        if (running) return send(response, 409, { error: 'A test is running' });
        const scope = requestedWindowScope(data.scope, 'Capture');
        try {
          const bytes = await captureWindow(scope, options.signal);
          const image = decodePng(bytes);
          return send(response, 200, {
            png: Buffer.from(bytes).toString('base64'),
            width: image.width, height: image.height,
          });
        } catch (error) {
          if (error instanceof Fault) {
            return send(response, 400, { error: error.message, code: error.code });
          }
          throw error;
        }
      }
      // The operator confirmed a region on the captured PNG. The server crops
      // it, stores it as `baselines/<sha256>.png` and answers with the fields
      // the assertion step needs; the page then inserts or updates the step.
      if (path === '/api/v2/baseline') {
        if (running) return send(response, 409, { error: 'A test is running' });
        if (typeof data.png !== 'string' || !data.png) throw new Error('Baseline needs the captured PNG');
        const bytes = Buffer.from(data.png, 'base64');
        if (bytes.length > 24 * 1024 * 1024) throw new Error('The captured PNG is too large');
        const region = readRegion(data.region);
        const saved = await saveBaselineBytes(current.directory, new Uint8Array(bytes), region);
        return send(response, 201, { ...saved, region });
      }
      if (path === '/api/v2/behavior') {
        if (running) return send(response, 409, { error: 'A test is running' });
        // One built-in behavior becomes several real steps in one undo entry;
        // its parameters are runtime inputs, so no value enters the flow. The
        // engine commits the draft only when every step passes the schema.
        try {
          editable.insertBuiltinBehavior(data);
        } catch (error) {
          if (error instanceof BuiltinBehaviorError) {
            return send(response, 400, { error: error.message, code: error.code });
          }
          if (error instanceof EditError) {
            return send(response, 400, { error: error.code, message: error.message, detail: error.toDetail() });
          }
          throw error;
        }
        const saveFailure = await autoSaveV2();
        if (saveFailure) return send(response, saveFailure.status, saveFailure.body);
        return send(response, 200, v2View());
      }
      if (path === '/api/v2/edit') {
        if (running) return send(response, 409, { error: 'A test is running' });
        if (data.op === null || typeof data.op !== 'object' || Array.isArray(data.op)) {
          throw new Error('An edit needs one operation');
        }
        const result = editable.apply(data.op as EditOp);
        if (!result.ok) {
          return send(response, 400, {
            error: result.error.code, message: result.error.message, detail: result.error,
          });
        }
        const saveFailure = await autoSaveV2();
        if (saveFailure) return send(response, saveFailure.status, saveFailure.body);
        return send(response, 200, v2View());
      }
      if (path === '/api/v2/replace') {
        if (running) return send(response, 409, { error: 'A test is running' });
        if (typeof data.id !== 'string' || data.step === null || typeof data.step !== 'object') {
          throw new Error('Replacing a gap needs its step id and the new step');
        }
        try {
          editable.replaceStep(data.id, data.step as StepV2);
        } catch (error) {
          if (error instanceof EditError) {
            return send(response, 400, { error: error.code, message: error.message, detail: error.toDetail() });
          }
          throw error;
        }
        const saveFailure = await autoSaveV2();
        if (saveFailure) return send(response, saveFailure.status, saveFailure.body);
        return send(response, 200, v2View());
      }
      if (path === '/api/v2/undo' || path === '/api/v2/redo') {
        if (running) return send(response, 409, { error: 'A test is running' });
        const changed = path === '/api/v2/undo' ? editable.undo() : editable.redo();
        if (!changed) {
          return send(response, 409, {
            error: path === '/api/v2/undo' ? 'NOTHING_TO_UNDO' : 'NOTHING_TO_REDO',
          });
        }
        const saveFailure = await autoSaveV2();
        if (saveFailure) return send(response, saveFailure.status, saveFailure.body);
        return send(response, 200, v2View());
      }
      if (path === '/api/v2/revert') {
        if (running) return send(response, 409, { error: 'A test is running' });
        if (!editable.revert()) return send(response, 409, { error: 'NOTHING_TO_REVERT' });
        const saveFailure = await autoSaveV2();
        if (saveFailure) return send(response, saveFailure.status, saveFailure.body);
        return send(response, 200, v2View());
      }
      // Runtime values live next to the flow, not in it: the page reads them to
      // prefill the replay dialog and saves only what the operator confirmed.
      if (path === '/api/v2/inputs') {
        const flow = editable.flow;
        const live = editable.replayTarget();
        if (targetChanged(data.target, live?.path)) return sendTargetChanged(response);
        const targetPath = live?.path ?? editable.source.path;
        const resolved = await resolveValues(targetPath, flow.id);
        return send(response, 200, {
          // A missing file still names the path a save would create, so the
          // page and the operator see the same target as the writer.
          path: resolved.doc ? resolved.path : valuesPath(targetPath),
          values: inputValuesView(resolved.doc, new Set(flow.inputs ?? [])),
          ...(resolved.warning ? { warning: resolved.warning } : {}),
        });
      }
      if (path === '/api/v2/inputs/save') {
        const flow = editable.flow;
        const declaredNames = flow.inputs ?? [];
        const declared = new Set(declaredNames);
        const raw = data.values === undefined ? {} : object(data.values);
        const patch: Record<string, string | null> = {};
        for (const [name, value] of Object.entries(raw)) {
          if (!declared.has(name)) {
            return send(response, 400, {
              error: 'UNKNOWN_INPUT', message: `${name} is not an input of this flow`,
            });
          }
          if (value !== null && typeof value !== 'string') {
            return send(response, 400, {
              error: 'INPUT_VALUES_INVALID', message: `A value for ${name} is text or null`,
            });
          }
          patch[name] = value;
        }
        const source = editable.source;
        const editor = editable;
        const outcome = await queueInputValues(async () => {
          // The run guard is re-read inside the queue: a replay that started
          // while this save was waiting must win, not receive a late write.
          if (running) return { status: 409, body: { error: 'A test is running' } };
          // The dialog confirmed one replay target. Another tab may have saved
          // a new revision while this request waited, and writing to it would
          // confirm a file this operator never saw.
          const targetPath = editor.replayTarget()?.path ?? editor.source.path;
          if (targetChanged(data.target, editor.replayTarget()?.path)) {
            return { status: 409, body: targetChangedBody() };
          }
          try {
            const resolved = await resolveValues(targetPath, flow.id);
            const doc = mergeValues(resolved.doc, flow.id, patch, {
              recordedFlowSha256: source.flowSha256,
              declaredNames,
            });
            // Write the file the lookup actually reads. With a revision the
            // recording's sidecar is what /api/v2/inputs returned, so a clear
            // must land there instead of creating a revision-only copy.
            const output = resolved.doc ? resolved.path : valuesPath(targetPath);
            await writeValues(output, doc);
            return { status: 200, body: { path: output, values: inputValuesView(doc, declared) } };
          } catch (error) {
            return {
              status: 400,
              body: {
                error: (error as { code?: string }).code ?? 'INPUT_VALUES_INVALID',
                message: error instanceof Error ? error.message : String(error),
              },
            };
          }
        });
        return send(response, outcome.status, outcome.body);
      }
      if (path === '/api/save') {
        if (running) return send(response, 409, { error: 'A test is running' });
        let revision;
        try {
          revision = await editable.saveRevision();
        } catch (error) {
          if (error instanceof EditError) {
            return send(response, 400, { error: error.code, message: error.message, detail: error.toDetail() });
          }
          throw error;
        }
        // Saving never rewrites the recording; the revision is a sibling file.
        return send(response, 201, {
          output: revision.path, createdAt: revision.createdAt, flowSha256: revision.flowSha256,
          originalSha256: editable.source.sha256, diff: revision.diff, v2: v2View(),
        });
      }
      if (path === '/api/run') {
        if (running) throw new Error('A test is already running');
        if (data.mode !== 'dry-run' && data.mode !== 'live') throw new Error('Choose a dry run or a live replay');
        const flow = editable.flow;
        const gaps = flow.steps.filter(step => step.kind === 'gap');
        if (gaps.length) {
          return send(response, 400, {
            error: 'GAP_UNRESOLVED',
            message: `Resolve the capture gap at ${gaps[0].id} before running; a gap has no replayable scope`,
            detail: { stepId: gaps[0].id, stepIds: gaps.map(step => step.id) },
          });
        }
        const validation = editable.validate();
        if (!validation.ok) {
          const first = validation.errors[0];
          return send(response, 400, { error: first.code, message: first.message, detail: first });
        }
        // A dry run reports the structural scope plan without opening a window.
        // A point target is reported as blocked step by step (yellow in the
        // timeline) instead of failing the whole request: the operator sees
        // which steps to turn into element targets, and a live replay still
        // clicks the recorded coordinate inside its window.
        if (data.mode === 'dry-run') {
          return send(response, 200, { ...dryRunFlowV2(flow), stopped: false });
        }
        if (!allowLive || data.confirm !== true) {
          throw new Error('Live replay requires --allow-live-replay and explicit confirmation');
        }
        const live = editable.replayTarget();
        if (!live) {
          throw new Error('The flow has unsaved edits; save the workflow before a live replay');
        }
        // The page names the file it confirmed; a revision written by another
        // tab since then is not that file.
        if (targetChanged(data.target, live.path)) return sendTargetChanged(response);
        const checkpoints = flow.steps.filter(step => step.kind === 'manual_checkpoint');
        const secureCheckpoints = checkpoints.filter(step => step.reason === 'secure_input');
        if (autoCheckpoints && secureCheckpoints.length) {
          const credential = await sudoStore.status();
          if (!credential.configured) {
            return send(response, 400, {
              error: 'AUTO_CREDENTIAL_REQUIRED',
              message: 'This flow needs automatic secure input, but no administrator password is stored in the login keychain. ' +
                'Open the live replay dialog and save it once under 自动授权, or run cuekeeper sudo set, then start again.',
            });
          }
        }
        // Claim the one desktop slot before the first await. Two requests that
        // both passed the check above would otherwise both reach startCli.
        running = true;
        childStopped = false;
        checkpointWait = undefined;
        // The same guard a v1 run uses: /api/stop aborts it even while this
        // request is still preparing, before any CLI child exists.
        const guard = new AbortController();
        currentRun = guard;
        let inputsDir: string | undefined;
        let handle: CliRunHandle | undefined;
        const sendStopped = () => send(response, 200, {
          version: 2, flowId: flow.id, flowSha256: hashFlowV2(flow),
          startedAt: new Date().toISOString(), mode: 'replay', status: 'failed',
          stopped: true,
          // A stop after some steps still exports what actually ran. The CLI
          // streams one entry per finished step before the interrupt envelope.
          entries: liveEntries,
        });
        /** Reports a stop that arrived while the run was still preparing. */
        const stoppedBeforeStart = () => {
          if (!guard.signal.aborted) return false;
          sendStopped();
          return true;
        };
        // A preparation step must not hold the run slot after a stop: race it
        // against the abort, so a blocked read cannot delay the release.
        const stopPreparation = new Promise<never>((_, reject) => {
          const abort = () => reject(new PreparationStopped());
          if (guard.signal.aborted) abort();
          else guard.signal.addEventListener('abort', abort, { once: true });
        });
        stopPreparation.catch(() => { /* only ever observed through the race */ });
        const prepare = <T>(work: Promise<T>): Promise<T> => Promise.race([work, stopPreparation]);
        try {
          // A save already in flight finishes first: this run must read the
          // values the operator confirmed, never a half-written file.
          await prepare(inputValuesQueue);
          if (stoppedBeforeStart()) return;
          // Values the page did not send fall back to the sidecar, so a caller
          // of /api/run gets the recorded text exactly like the CLI does.
          const stored = usableValues((await prepare(readInputValues(live.path, flow.id))).doc, flow.inputs ?? []);
          if (stoppedBeforeStart()) return;
          const requested = data.inputs === undefined ? {} : object(data.inputs);
          const inputs = (flow.inputs ?? []).length
            ? inputValues(flow.inputs as string[], { ...stored, ...requested })
            : undefined;
          const args = ['run', live.path, '--foreground', '--headed', '--json', '--progress',
            '--input-source-switch'];
          if (allowShell) args.push('--allow-shell');
          if (allowSudo) args.push('--allow-sudo');
          if (autoCheckpoints && secureCheckpoints.length) args.push('--auto-checkpoints');
          // A checkpoint flow uses the machine channel: the CLI announces the
          // wait on stderr and reads one answer line from stdin.
          if (checkpoints.length) args.push('--checkpoint-events');
          if (inputs) {
            // Values stay out of the flow: they travel to the CLI as a private,
            // short-lived file and are removed once the replay exits. The file
            // sits in the durable work root, never in the inherited TMPDIR.
            const workdir = makeWorkdir(workRoot);
            // A stop may win the race below; a directory created afterwards
            // still has to be removed, or an empty durable root leaks.
            void workdir.then(result => {
              if (guard.signal.aborted) {
                void rm(result.directory, { recursive: true, force: true }).catch(() => { /* best effort */ });
              }
            }, () => { /* the race reports the failure */ });
            inputsDir = (await prepare(workdir)).directory;
            const inputsFile = join(inputsDir, 'inputs.json');
            await prepare(writeFile(inputsFile, `${JSON.stringify(inputs)}\n`, { mode: 0o600 }));
            args.push('--inputs', inputsFile);
          }
          // Last check before spawning: a stop that arrived during preparation
          // must leave zero CLI processes behind.
          if (stoppedBeforeStart()) return;
          handle = startCli(args, current.directory, checkpoints.length ? {
            stdin: true,
            onStderrLine: line => {
              const event = parseCheckpointWait(line);
              if (!event) return;
              const step = flow.steps.find(entry => entry.id === event.stepId);
              checkpointWait = {
                ...event,
                ...(step && step.kind !== 'gap' && step.kind !== 'shell'
                  ? { scope: step.scope as WindowScope } : {}),
                deadline: Date.now() + event.timeoutMs,
              };
            },
          } : {});
          if (checkpoints.length) checkpointAnswer = line => handle!.write(line);
          const result = await handle.done;
          const report = cliReport(result.stdout, result.stderr);
          return send(response, 200, {
            ...(report as object), exitCode: result.code, signal: result.signal, stopped: childStopped,
          });
        } catch (error) {
          // The abort also interrupts a preparation step that is still waiting;
          // it ends this request now instead of after the wait.
          if (guard.signal.aborted ||
              (error instanceof Error && /^INTERRUPTED\b/.test(error.message))) {
            // Escape in the replay overlay stops the CLI itself, not this
            // request's guard. Both paths mean the operator stopped the run.
            sendStopped();
            return;
          }
          throw error;
        } finally {
          running = false;
          currentRun = undefined;
          checkpointWait = undefined;
          checkpointAnswer = undefined;
          if (inputsDir) await rm(inputsDir, { recursive: true, force: true });
        }
      }
      // The page polls while /api/run is in flight: a waiting checkpoint is
      // reported here instead of as a hard --json refusal.
      if (path === '/api/run/status') {
        return send(response, 200, { running, checkpoint: checkpointWait, entries: liveEntries });
      }
      if (path === '/api/run/checkpoint') {
        if (data.answer !== 'continue' && data.answer !== 'cancel') {
          throw new Error('A checkpoint answer is continue or cancel');
        }
        if (!running || !checkpointAnswer) {
          return send(response, 409, { error: 'No checkpoint run is waiting' });
        }
        if (!checkpointWait) {
          return send(response, 409, { error: 'The run is not waiting for a checkpoint' });
        }
        if (!checkpointAnswer(`${data.answer}\n`)) {
          return send(response, 409, { error: 'The replay process closed its input; reload the report' });
        }
        checkpointWait = undefined;
        return send(response, 200, { sent: true, answer: data.answer });
      }
      return send(response, 400, {
        error: 'UNSUPPORTED_FLOW_VERSION',
        message: 'A version 2 session supports edit, undo/redo, save and run endpoints',
      });
    }
    if (path === '/api/library') {
      const item = parseLibraryItem(data.item);
      if (!sameTarget(item.target, activeFlow.target)) throw new Error('Behavior target must match the session');
      await mkdir(library, { mode: 0o700, recursive: true });
      await writeNew(join(library, `${item.behavior.id}.behavior.json`), JSON.stringify(item, null, 2) + '\n');
      return send(response, 201, libraryEntry(item));
    }
    if (path === '/api/baseline') {
      const source = typeof data.source === 'string' ? data.source.trim() : '';
      if (!source) throw new Error('Choose a full-window PNG file');
      const region = readRegion(data.region);
      const saved = await saveBaseline(current.directory, source, region);
      return send(response, 201, { ...saved, region });
    }
    if (path === '/api/plan') {
      const { flow, secrets } = parseTestItem(data.test);
      if (!sameTarget(flow.target, activeFlow.target)) throw new Error('Test target must match the session');
      const planned = plan(flow);
      const shells = reachableShells(planned);
      const captureOutput = data.captureOutput === true;
      const captureAllowed = secrets.size === 0 &&
        !shells.some(step => hasShellSecrets(step.action)) &&
        !shells.some(step => shellPrivilege(step.action) !== 'user');
      const steps = planned.map(({ id, action }) => action.kind === 'shell'
        ? { kind: 'shell', ...describeShellStep(action, { baseDir: current.directory }) }
        : { id, kind: action.kind });
      const flowSha256 = hashFlow(flow);
      const hash = planHash(current.view.id, flowSha256, steps, captureOutput);
      const token = randomUUID();
      const now = Date.now();
      for (const [key, value] of tokens) if (value.expiresAt <= now) tokens.delete(key);
      tokens.set(token, {
        sessionId: current.view.id, flowSha256, planHash: hash, expiresAt: now + confirmationTtlMs,
      });
      return send(response, 200, {
        steps, shell: { reachable: shells.length, privileged: shells.filter(step => shellPrivilege(step.action) !== 'user').length },
        captureOutput, captureAllowed, allowShell, allowSudo,
        needsDesktop: (flow.setup?.length ?? 0) > 0 ||
          planned.some(step => step.action.kind !== 'shell' || (step.action.setup?.length ?? 0) > 0),
        token,
      });
    }
    if (path !== '/api/save' && path !== '/api/run') return send(response, 404, { error: 'Unknown workbench endpoint' });
    const baselines = join(current.directory, 'baselines');
    if (path === '/api/save') {
      // Only confirmed conditions belong in a saved test item; the runner already
      // skips the rest, but a saved file should not carry unapproved setup.
      const test = keepConfirmedSetup(data.test);
      const { flow, secrets } = parseTestItem(test);
      if (!sameTarget(flow.target, activeFlow.target)) throw new Error('Test target must match the session');
      for (const { action } of plan(flow)) {
        if (action.kind === 'assert' && action.check.target.kind === 'window' &&
            action.check.expect.property === 'screenshot') {
          await loadBaseline(baselines, action.check.expect);
        }
      }
      const extension = secrets.size ? 'test' : 'flow';
      const output = join(current.directory, `test-${randomUUID()}.${extension}.json`);
      await writeNew(output, JSON.stringify(test, null, 2) + '\n');
      return send(response, 201, { output });
    }
    const { flow, secrets } = parseTestItem(data.test);
    if (!sameTarget(flow.target, activeFlow.target)) throw new Error('Test target must match the session');
    if (data.mode !== 'offline' && data.mode !== 'live') throw new Error('Choose a replay mode');
    if (running) throw new Error('A test is already running');
    if (recorder.recording) throw new Error('A recording is in progress; stop it before replaying');
    const dryRun = data.mode === 'offline';
    const planned = plan(flow);
    const shells = reachableShells(planned);
    const interactive = !dryRun && data.confirm === true;
    const gate = dryRun ? undefined : shellGate(flow, planned, { allowShell, allowSudo, interactive });
    if (gate) {
      throw new Error(gate.message ?? (gate.code === 'SHELL_NOT_ALLOWED'
        ? 'Shell steps require the workbench to start with --allow-shell'
        : 'Privileged shell steps require --allow-sudo'));
    }
    if (!dryRun && (!allowLive || data.confirm !== true)) {
      throw new Error('Live replay requires explicit opt-in and confirmation');
    }
    if (!dryRun && shells.length > 0) {
      const captureOutput = data.captureOutput === true;
      const tokenId = typeof data.token === 'string' ? data.token : undefined;
      const token = tokenId ? tokens.get(tokenId) : undefined;
      if (!tokenId || !token) throw new Error('Run preview expired. Review the plan again before starting');
      const steps = planned.map(({ id, action }) => action.kind === 'shell'
        ? { kind: 'shell', ...describeShellStep(action, { baseDir: current.directory }) }
        : { id, kind: action.kind });
      const expected = planHash(current.view.id, hashFlow(flow), steps, captureOutput);
      if (token.sessionId !== current.view.id || token.flowSha256 !== hashFlow(flow) ||
          token.planHash !== expected || token.expiresAt <= Date.now()) {
        throw new Error('Run confirmation no longer matches this test or session');
      }
      if (captureOutput && (secrets.size || shells.some(step => hasShellSecrets(step.action)) ||
          shells.some(step => shellPrivilege(step.action) !== 'user'))) {
        throw new Error('Shell output stays metadata-only while secrets or privileged steps are present');
      }
      // Consume only a valid token, immediately before the plan starts.
      tokens.delete(tokenId);
    }
    running = true;
    currentRun = new AbortController();
    try {
      const signal = AbortSignal.any([options.signal, currentRun.signal]);
      const needsDesktop = (flow.setup?.length ?? 0) > 0 ||
        planned.some(step => step.action.kind !== 'shell' || (step.action.setup?.length ?? 0) > 0);
      if (dryRun && needsDesktop && current.snapshot === undefined) {
        throw new Error('Offline replay requires snapshot.json in the run directory');
      }
      if (!dryRun && stepsNeedLive(planned)) {
        throw new Error('Save and run hover or coordinate steps explicitly with the CLI --headed option');
      }
      const shell: ShellRunOptions = {
        allowShell, allowSudo, interactive, baseDir: current.directory,
        captureOutput: data.captureOutput === true,
        privilege: createRootPrivilegeRunner(),
      };
      const secretTexts = dryRun ? undefined : resolveSecrets(secrets, process.env);
      const baselineDir = join(current.directory, 'baselines');
      // A live workbench replay manages no input source: the default is to
      // leave the user's IME alone, so no TIS read, no switch and no report
      // `ime` field. Unicode injection delivers the recorded text anyway.
      // A live v1 replay gets the same blue overlay the CLI shows; a dry run
      // only reads fixtures and needs no indicator.
      const indicator = startReplayIndicator({
        enabled: !dryRun,
        onCancel: () => currentRun?.abort(new Error('Cancelled from the replay overlay')),
      });
      try {
        const report = dryRun
          ? await runFlow(flow, needsDesktop ? offlineDesktop(current.snapshot, flow.target) : undefined, {
            dryRun, signal, baselineDir, shell, offline: true,
            ...(needsDesktop && current.snapshot !== undefined && fixtureAppPath(current.snapshot)
              ? { fixtureAppPath: fixtureAppPath(current.snapshot)! } : {}),
          })
          : await (needsDesktop
            ? withDesktop({ headed: true, signal, workRoot },
              desktop => runFlow(flow, desktop, { dryRun, signal, secretTexts, baselineDir, shell }))
            : runFlow(flow, undefined, { dryRun, signal, secretTexts, baselineDir, shell }));
        return send(response, 200, { ...report, stopped: currentRun.signal.aborted });
      } finally {
        indicator.stop();
      }
    } finally {
      running = false;
      currentRun = undefined;
    }
  }

  const server = createServer((request, response) => {
    void requestHandler(request, response).catch((error: unknown) => {
      if (!response.headersSent) send(response, 400, { error: error instanceof Error ? error.message : 'Workbench request failed' });
      else response.destroy();
    });
  });
  server.once('close', () => agent.stop());
  const closed = new Promise<void>(resolve => server.once('close', resolve));
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, '127.0.0.1', () => {
      server.off('error', reject);
      const address = server.address();
      if (!address || typeof address === 'string') return reject(new Error('Could not bind workbench'));
      origin = `http://127.0.0.1:${address.port}`;
      agent.workbenchUrl = origin;
      resolve();
    });
  });
  if (mcpToken) {
    const config = {
      version: 1,
      url: `${origin!}/mcp`,
      token: mcpToken,
      pid: process.pid,
      startedAt: new Date().toISOString(),
    };
    await mkdir(dirname(mcpConfigPath), { recursive: true, mode: 0o700 });
    await writeFile(mcpConfigPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    await chmod(mcpConfigPath, 0o600);
  }
  const stop = () => {
    // A recording or a batch outlives no server: stop it before the port closes.
    recorder.cancel();
    batch.stop();
    server.close();
  };
  options.signal.addEventListener('abort', stop, { once: true });
  if (options.signal.aborted) stop();
  return { url: origin!, closed };
}
