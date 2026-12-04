import { spawn as nodeSpawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { limits } from '@cuekeeper/shared/protocol';
import type {
  FlowStepProgress, FlowStepSpec, ShellStepSpec, StepResultState, TaskCounts, TaskRecord,
  TaskStep, WaitStepSpec,
} from '@cuekeeper/shared/protocol';
import type { AgentHttp } from './client.js';
import { ensureFlowFile } from './flows.js';
import { TaskEventLog, taskCounts } from './events.js';

type SpawnLike = typeof nodeSpawn;
type Sleep = (ms: number, signal?: AbortSignal) => Promise<void>;

const defaultSleep: Sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(signal.reason);
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => {
    clearTimeout(timer);
    reject(signal.reason);
  }, { once: true });
});

const outputLimit = 16_384;
const killGraceMs = 1_500;

export interface StepResult {
  state: StepResultState;
  code?: string;
  message?: string;
  exitCode?: number;
  stdout?: string;
  stderr?: string;
  outputTruncated?: boolean;
  flowSteps?: FlowStepProgress[];
}

export interface TaskRunnerOptions {
  http: AgentHttp;
  /** Private directory for temporary flow/input files. */
  workRoot?: string;
  allowShell: boolean;
  spawn?: SpawnLike;
  sleep?: Sleep;
  env?: NodeJS.ProcessEnv;
  /** Defaults to the CLI next to the compiled agent. */
  cliPath?: string;
  flowFile?: (sha256: string) => Promise<string>;
  now?: () => number;
}

function nowIso() {
  return new Date().toISOString();
}

function isAbort(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || /aborted/i.test(error.message));
}

function appendLimited(current: string, chunk: string): { text: string; truncated: boolean } {
  const room = outputLimit - current.length;
  if (chunk.length <= room) return { text: current + chunk, truncated: false };
  return { text: current + chunk.slice(0, Math.max(0, room)), truncated: true };
}

/** One task's state machine. It does not own SSE; the runtime feeds it updates. */
export class TaskRunner {
  private task: TaskRecord;
  private readonly log: TaskEventLog;
  private paused = false;
  private cancelled = false;
  private cancelReason = 'Cancelled by the operator';
  private current?: ChildProcess;
  private currentAbort?: AbortController;
  private resumeWaiters: Array<() => void> = [];
  private readonly sleep: Sleep;
  private readonly spawn: SpawnLike;
  private workRoot?: string;
  private flowReportValue?: Record<string, unknown>;
  private readonly taskLogLines: string[] = [];
  private stepLogLines: string[] = [];
  private readonly now: () => number;

  constructor(task: TaskRecord, private readonly options: TaskRunnerOptions) {
    this.task = task;
    this.log = new TaskEventLog(options.http, task.id, task.revision, (task.lastAgentSeq ?? 0) + 1, options.sleep);
    this.sleep = options.sleep ?? defaultSleep;
    this.spawn = options.spawn ?? nodeSpawn;
    this.workRoot = options.workRoot;
    this.now = options.now ?? Date.now;
  }

  /** Apply a server revision without rewriting steps that already ran. */
  update(task: TaskRecord): void {
    if (task.id !== this.task.id) return;
    if (task.revision < this.task.revision) return;
    this.task = {
      ...task,
      // The server guarantees the running prefix is byte-identical; keeping the
      // current object for the active step avoids a torn step update.
      steps: task.steps,
      stepStates: task.stepStates,
    };
    this.log.setRevision(task.revision);
    if (task.pauseRequested === true) this.paused = true;
  }

  pause(): void {
    this.paused = true;
  }

  resume(): void {
    this.paused = false;
    const waiters = this.resumeWaiters;
    this.resumeWaiters = [];
    for (const wake of waiters) wake();
  }

  cancel(reason?: string): void {
    if (this.cancelled) return;
    this.cancelled = true;
    if (reason) this.cancelReason = reason;
    this.resume();
    this.currentAbort?.abort(new Error('Task cancelled'));
    if (this.current?.pid) killGroup(this.current.pid, 'SIGTERM');
  }

  get state() { return this.task.state; }
  get id() { return this.task.id; }

  /** A plain-text execution log for the server's report page. */
  logText(): string | undefined {
    if (!this.taskLogLines.length) return undefined;
    const text = this.taskLogLines.join('\n\n');
    return text.length > limits.maxTaskLogBytes ? text.slice(0, limits.maxTaskLogBytes) : text;
  }

  private appendTaskLog(section: string, text: string) {
    if (!text.trim()) return;
    this.taskLogLines.push(`===== ${section} =====\n${text}`);
  }

  private appendStepLog(text: string) {
    if (text.trim()) this.stepLogLines.push(text);
  }

  /**
   * The final workflow report the CLI emitted for the last flow step, if any.
   * The runtime uploads it after the task finishes so the server can show the
   * full result; it is never embedded in task step state or events.
   */
  report(): { body: string; flowSha256?: string } | undefined {
    if (!this.flowReportValue) return undefined;
    return {
      body: JSON.stringify(this.flowReportValue),
      ...(typeof this.flowReportValue.flowSha256 === 'string'
        ? { flowSha256: this.flowReportValue.flowSha256 } : {}),
    };
  }

  private async waitWhilePaused(): Promise<void> {
    while (this.paused && !this.cancelled) {
      await new Promise<void>(resolve => this.resumeWaiters.push(resolve));
    }
  }

  private async flush(): Promise<void> {
    try {
      await this.log.flush();
    } catch {
      // The next hello/sync owns recovery; a progress batch that failed must
      // not take down the task executor.
    }
  }

  private stepState(index: number): StepResultState | undefined {
    return this.task.stepStates[index]?.state as StepResultState | undefined;
  }

  /**
   * The runtime points every task at `~/.cuekeeper/agent-work`, which may not
   * exist yet. A missing cwd makes spawn fail with a misleading ENOENT, and
   * mkdtemp cannot create a flow directory below a missing parent. If the
   * directory cannot be made, fall back to the system temp directory.
   */
  private async prepareWorkRoot(): Promise<void> {
    if (!this.workRoot) return;
    try {
      await mkdir(this.workRoot, { recursive: true, mode: 0o700 });
    } catch {
      this.workRoot = undefined;
    }
  }

  async run(): Promise<TaskCounts> {
    await this.prepareWorkRoot();
    this.log.emit('task.started');
    await this.flush();
    let start = this.task.stepStates.findIndex(state =>
      state.state === 'pending' || state.state === 'running');
    if (start < 0) start = this.task.steps.length;
    for (let index = start; index < this.task.steps.length; index += 1) {
      await this.waitWhilePaused();
      if (this.cancelled) break;
      const prior = this.stepState(index);
      if (prior && ['passed', 'failed', 'blocked', 'skipped', 'cancelled', 'interrupted'].includes(prior)) continue;
      const step = this.task.steps[index];
      const stepStartedAt = this.now();
      this.stepLogLines = ['started'];
      this.log.emit('step.started', { stepId: step.id, index, startedAt: nowIso() });
      await this.flush();
      let result: StepResult;
      try {
        result = await this.execute(step, index);
      } catch (error) {
        result = this.cancelled || isAbort(error)
          ? { state: 'cancelled', code: 'TASK_CANCELLED', message: this.cancelReason }
          : {
            state: 'failed', code: 'AGENT_STEP_FAILED',
            message: error instanceof Error ? error.message : String(error),
          };
      }
      const durationMs = Math.max(0, this.now() - stepStartedAt);
      this.stepLogLines.push(
        `[finished] ${result.state} · ${durationMs} ms` +
        `${result.code ? ` · ${result.code}` : ''}${result.message ? ` — ${result.message}` : ''}`,
      );
      this.appendTaskLog(
        `step ${String(index + 1).padStart(2, '0')} · ${step.kind} ${step.id}`,
        this.stepLogLines.join('\n'),
      );
      this.task.stepStates[index] = {
        ...(this.task.stepStates[index] ?? { stepId: step.id, kind: step.kind }),
        state: result.state,
        ...(result.code === undefined ? {} : { code: result.code }),
        ...(result.message === undefined ? {} : { message: result.message }),
        ...(result.exitCode === undefined ? {} : { exitCode: result.exitCode }),
        ...(result.stdout === undefined ? {} : { stdout: result.stdout }),
        ...(result.stderr === undefined ? {} : { stderr: result.stderr }),
        ...(result.outputTruncated === undefined ? {} : { outputTruncated: result.outputTruncated }),
        ...(result.flowSteps === undefined ? {} : { flowSteps: result.flowSteps }),
        finishedAt: nowIso(),
      };
      this.log.emit('step.finished', {
        stepId: step.id, index, state: result.state,
        ...(result.code === undefined ? {} : { code: result.code }),
        ...(result.message === undefined ? {} : { message: result.message }),
        ...(result.exitCode === undefined ? {} : { exitCode: result.exitCode }),
        ...(result.stdout === undefined ? {} : { stdout: result.stdout }),
        ...(result.stderr === undefined ? {} : { stderr: result.stderr }),
        ...(result.outputTruncated === undefined ? {} : { outputTruncated: result.outputTruncated }),
        ...(result.flowSteps === undefined ? {} : { flowSteps: result.flowSteps }),
      });
      this.log.emit('task.progress', { currentStepIndex: index });
      await this.flush();
      if (this.cancelled) break;
      // A task.paused event may have arrived while the step was running.
      await this.waitWhilePaused();
    }
    const state = this.cancelled ? 'cancelled'
      : this.task.stepStates.some(item => item.state === 'blocked') ? 'blocked'
        : this.task.stepStates.some(item => item.state === 'failed') ? 'failed'
          : this.task.stepStates.some(item => item.state === 'cancelled') ? 'cancelled'
            : 'passed';
    const counts = taskCounts(this.task);
    this.log.emit('task.finished', {
      state,
      counts,
      ...(state === 'cancelled' ? { code: 'TASK_CANCELLED', message: this.cancelReason } : {}),
    });
    await this.flush();
    return counts;
  }

  private async execute(step: TaskStep, index: number): Promise<StepResult> {
    switch (step.kind) {
      case 'flow': return this.executeFlow(step, index);
      case 'shell': return this.executeShell(step);
      case 'wait': return this.executeWait(step);
      case 'note': return { state: 'passed', message: step.text };
      default: return { state: 'blocked', code: 'UNKNOWN_STEP', message: 'Unknown task step kind' };
    }
  }

  private async executeWait(step: WaitStepSpec): Promise<StepResult> {
    if (!Number.isFinite(step.durationMs) || step.durationMs < 0) {
      return { state: 'failed', code: 'WAIT_INVALID', message: 'Wait duration is invalid' };
    }
    const controller = new AbortController();
    this.currentAbort = controller;
    try {
      await this.sleep(step.durationMs, controller.signal);
      return this.cancelled ? { state: 'cancelled', code: 'TASK_CANCELLED', message: this.cancelReason }
        : { state: 'passed' };
    } catch (error) {
      return this.cancelled || isAbort(error)
        ? { state: 'cancelled', code: 'TASK_CANCELLED', message: this.cancelReason }
        : { state: 'failed', code: 'WAIT_FAILED', message: error instanceof Error ? error.message : String(error) };
    } finally {
      this.currentAbort = undefined;
    }
  }

  private flowPath(step: FlowStepSpec): Promise<string> {
    if (this.options.flowFile) return this.options.flowFile(step.flowSha256);
    const directory = this.workRoot ?? tmpdir();
    return ensureFlowFile(this.options.http, step.flowSha256, directory);
  }

  private async executeFlow(step: FlowStepSpec, _index: number): Promise<StepResult> {
    const base = this.options.workRoot ?? tmpdir();
    const directory = await mkdtemp(join(base, 'cuekeeper-agent-flow-'));
    try {
      const source = await this.flowPath(step);
      const flowPath = join(directory, 'flow.json');
      const raw = await readFile(source, 'utf8');
      await writeFile(flowPath, raw, { mode: 0o600 });
      const flow = JSON.parse(raw) as { version?: unknown };
      const reportPath = join(directory, 'report.json');
      const args = ['run', flowPath, '--json', '--progress', '--report', reportPath];
      // A flow can contain shell steps; the CLI's own gate mirrors the
      // agent's --allow-shell setting. Capture the output so the retained
      // task log contains the command's stdout/stderr.
      if (this.options.allowShell) args.push('--allow-shell', '--capture-shell-output');
      if (step.dryRun === true) args.push('--dry-run');
      else {
        args.push('--headed');
        if (flow.version === 2) args.push('--foreground');
      }
      if (step.inputs && Object.keys(step.inputs).length) {
        const inputPath = join(directory, 'inputs.json');
        await writeFile(inputPath, `${JSON.stringify(step.inputs)}\n`, { mode: 0o600 });
        args.push('--inputs', inputPath);
      }
      return await this.runFlowProcess(step.id, args, directory, reportPath);
    } finally {
      await rm(directory, { recursive: true, force: true }).catch(() => {});
    }
  }

  private runFlowProcess(stepId: string, args: string[], cwd: string, reportPath?: string): Promise<StepResult> {
    const cliPath = this.options.cliPath ?? fileURLToPath(new URL('../cli.js', import.meta.url));
    return new Promise<StepResult>((resolve) => {
      const child = this.spawn(process.execPath, [cliPath, ...args], {
        cwd, env: { ...process.env, ...(this.options.env ?? {}) }, detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      this.current = child;
      let stdoutBuffer = '';
      let stderr = '';
      let finalReport: { status?: string; entries?: Array<{ id?: string; kind?: string; status?: string; code?: string; message?: string }> } | undefined;
      let failure: { code: string; message: string } | undefined;
      const flowSteps: FlowStepProgress[] = [];
      const onLine = (line: string) => {
        if (!line.trim()) return;
        let parsed: unknown;
        try { parsed = JSON.parse(line); } catch { return; }
        if (parsed === null || typeof parsed !== 'object') return;
        const value = parsed as { kind?: unknown; entry?: unknown; ok?: unknown; data?: unknown; error?: unknown };
        if (value.kind === 'step' && value.entry && typeof value.entry === 'object') {
          const entry = value.entry as Record<string, unknown>;
          const progress: FlowStepProgress = {
            id: String(entry.id ?? ''),
            kind: String(entry.kind ?? 'step'),
            status: String(entry.status ?? 'passed') as StepResultState,
            ...(typeof entry.atMs === 'number' ? { atMs: entry.atMs } : {}),
            ...(typeof entry.durationMs === 'number' ? { durationMs: entry.durationMs } : {}),
            ...(typeof entry.code === 'string' ? { code: entry.code } : {}),
            ...(typeof entry.message === 'string' ? { message: entry.message } : {}),
          };
          flowSteps.push(progress);
          this.appendStepLog(
            `[${String(flowSteps.length).padStart(2, '0')}] ${progress.kind} ${progress.id} · ${progress.status}` +
            `${progress.durationMs === undefined ? '' : ` · ${progress.durationMs} ms`}` +
            `${progress.code ? ` · ${progress.code}` : ''}${progress.message ? ` — ${progress.message}` : ''}`,
          );
          const shell = (entry as { shell?: { stdout?: { text?: unknown }; stderr?: { text?: unknown } } }).shell;
          if (typeof shell?.stdout?.text === 'string' && shell.stdout.text) {
            this.appendStepLog(`  stdout:\n${shell.stdout.text}`);
          }
          if (typeof shell?.stderr?.text === 'string' && shell.stderr.text) {
            this.appendStepLog(`  stderr:\n${shell.stderr.text}`);
          }
          this.log.emit('flow.step', { stepId, entry: progress });
          void this.log.flush().catch(() => undefined);
          return;
        }
        if (value.ok === false && value.error && typeof value.error === 'object') {
          const error = value.error as { code?: unknown; message?: unknown };
          failure = {
            code: typeof error.code === 'string' && error.code ? error.code : 'FLOW_ERROR',
            message: typeof error.message === 'string' && error.message
              ? error.message : 'The replay CLI reported a failure',
          };
          return;
        }
        if (value.data && typeof value.data === 'object' &&
            typeof (value.data as { status?: unknown }).status === 'string') {
          // `success()` emits { ok: false, data: report } on a failed replay,
          // so key off the report shape rather than the ok flag.
          finalReport = value.data as typeof finalReport;
          this.flowReportValue = value.data as Record<string, unknown>;
        }
      };
      const loadReportFile = async () => {
        if (!reportPath) return;
        try {
          const parsed = JSON.parse(await readFile(reportPath, 'utf8')) as Record<string, unknown>;
          if (parsed && typeof parsed.status === 'string') {
            finalReport = parsed as typeof finalReport;
            this.flowReportValue = parsed;
          }
        } catch {
          // The stdout report remains the fallback for an older or interrupted CLI.
        }
      };
      const finish = (code: number | null, signal: NodeJS.Signals | null) => {
        this.current = undefined;
        const diagnostic = stderr.trim();
        if (stderr) this.appendStepLog(`stderr:\n${stderr}`);
        if (this.cancelled) {
          resolve({ state: 'cancelled', code: 'TASK_CANCELLED', message: this.cancelReason, flowSteps });
          return;
        }
        if (failure) {
          resolve({
            state: 'failed', code: failure.code, message: failure.message,
            ...(diagnostic ? { stderr: diagnostic } : {}),
            flowSteps,
          });
          return;
        }
        if (finalReport) {
          const status = finalReport.status === 'passed' ? 'passed'
            : finalReport.status === 'blocked' ? 'blocked'
              : finalReport.status === 'failed' ? 'failed'
                : code === 0 ? 'passed' : 'failed';
          const failed = finalReport.entries?.find(entry => entry.status !== 'passed');
          resolve({
            state: status as StepResultState,
            ...(failed?.code === undefined ? {} : { code: failed.code }),
            ...(failed?.message === undefined ? {} : { message: failed.message }),
            ...(status !== 'passed' && diagnostic ? { stderr: diagnostic } : {}),
            flowSteps,
          });
          return;
        }
        const lastLine = diagnostic.split('\n').at(-1);
        resolve({
          state: code === 0 ? 'passed' : 'failed',
          ...(code === 0 ? {} : {
            code: 'FLOW_EXIT',
            message: `Replay exited ${code ?? signal ?? 'unknown'}${lastLine ? `: ${lastLine}` : ''}`,
            ...(diagnostic ? { stderr: diagnostic } : {}),
          }),
          flowSteps,
        });
      };
      child.stdout?.on('data', chunk => {
        stdoutBuffer += String(chunk);
        const lines = stdoutBuffer.split('\n');
        stdoutBuffer = lines.pop() ?? '';
        for (const line of lines) onLine(line);
      });
      child.stderr?.on('data', chunk => {
        const next = appendLimited(stderr, String(chunk));
        stderr = next.text;
      });
      child.once('error', error => {
        this.current = undefined;
        resolve({ state: 'blocked', code: 'FLOW_SPAWN_FAILED', message: error.message, flowSteps });
      });
      child.once('close', (code, signal) => {
        if (stdoutBuffer.trim()) onLine(stdoutBuffer);
        void loadReportFile().finally(() => finish(code, signal));
      });
      // Cancellation is handled by the runner's cancel() through currentAbort;
      // the child group gets SIGTERM directly there.
    });
  }

  private async executeShell(step: ShellStepSpec): Promise<StepResult> {
    if (!this.options.allowShell) {
      return { state: 'blocked', code: 'SHELL_NOT_ALLOWED', message: 'Local shell execution is disabled' };
    }
    const env: NodeJS.ProcessEnv = { ...process.env, ...(this.options.env ?? {}) };
    for (const [key, value] of Object.entries(step.env ?? {})) {
      if (typeof value === 'string') env[key] = value;
      else {
        const source = (this.options.env ?? process.env)[value.secretEnv];
        if (source === undefined) {
          return { state: 'blocked', code: 'SHELL_SECRET_MISSING', message: `Missing environment secret ${value.secretEnv}` };
        }
        env[key] = source;
      }
    }
    const cwd = step.cwd ?? this.workRoot ?? tmpdir();
    const program = step.argv?.[0] ?? '/bin/sh';
    const args = step.argv ? step.argv.slice(1) : ['-c', step.command ?? ''];
    const controller = new AbortController();
    this.currentAbort = controller;
    const timeoutMs = step.timeoutMs ?? 30_000;
    const expected = step.expectedExitCode ?? 0;
    const capture = step.captureOutput === true;
    return await new Promise<StepResult>((resolve) => {
      let child: ChildProcess;
      try {
        child = this.spawn(program, args, {
          cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (error) {
        this.currentAbort = undefined;
        resolve({ state: 'failed', code: 'SHELL_SPAWN_FAILED', message: error instanceof Error ? error.message : String(error) });
        return;
      }
      this.current = child;
      let stdout = '';
      let stderr = '';
      let truncated = false;
      let timedOut = false;
      let resolved = false;
      const emitOutput = (stream: 'stdout' | 'stderr', text: string) => {
        if (!capture || !text) return;
        this.log.emit('step.output', { stepId: step.id, stream, text: text.slice(0, outputLimit) });
      };
      const collect = (stream: 'stdout' | 'stderr', chunk: string) => {
        const current = stream === 'stdout' ? stdout : stderr;
        const before = current.length;
        const next = appendLimited(current, chunk);
        if (stream === 'stdout') stdout = next.text; else stderr = next.text;
        if (next.truncated) truncated = true;
        if (capture && before < outputLimit) {
          emitOutput(stream, chunk.slice(0, outputLimit - before));
          void this.log.flush().catch(() => undefined);
        }
      };
      child.stdout?.on('data', chunk => collect('stdout', String(chunk)));
      child.stderr?.on('data', chunk => collect('stderr', String(chunk)));
      const kill = (signal: NodeJS.Signals) => {
        if (child.pid) killGroup(child.pid, signal);
      };
      const timer = setTimeout(() => {
        timedOut = true;
        kill('SIGTERM');
        setTimeout(() => { if (!resolved) kill('SIGKILL'); }, killGraceMs).unref?.();
      }, timeoutMs);
      const abort = () => {
        kill('SIGTERM');
        setTimeout(() => { if (!resolved) kill('SIGKILL'); }, killGraceMs).unref?.();
      };
      controller.signal.addEventListener('abort', abort, { once: true });
      child.once('error', error => {
        if (resolved) return;
        resolved = true;
        clearTimeout(timer);
        this.current = undefined;
        this.currentAbort = undefined;
        resolve({ state: 'failed', code: 'SHELL_SPAWN_FAILED', message: error.message });
      });
      child.once('close', (code) => {
        if (resolved) return;
        resolved = true;
        clearTimeout(timer);
        this.current = undefined;
        this.currentAbort = undefined;
        const exitCode = code ?? -1;
        const state: StepResultState = this.cancelled ? 'cancelled'
          : timedOut ? 'failed'
            : exitCode === expected ? 'passed' : 'failed';
        if (stdout) this.appendStepLog(`stdout:\n${stdout}`);
        if (stderr) this.appendStepLog(`stderr:\n${stderr}`);
        if (truncated) this.appendStepLog('(output truncated)');
        resolve({
          state,
          ...(state === 'cancelled' ? { code: 'TASK_CANCELLED', message: this.cancelReason }
            : timedOut ? { code: 'SHELL_TIMEOUT', message: `Shell timed out after ${timeoutMs} ms` }
              : exitCode === expected ? {} : { code: 'SHELL_EXIT', message: `Shell exited ${exitCode}, expected ${expected}` }),
          exitCode,
          ...(capture ? { stdout, stderr } : {}),
          ...(truncated ? { outputTruncated: true } : {}),
        });
      });
    });
  }
}

function killGroup(pid: number, signal: NodeJS.Signals) {
  try {
    if (process.platform === 'win32') process.kill(pid, signal);
    else process.kill(-pid, signal);
  } catch {
    try { process.kill(pid, signal); } catch { /* already gone */ }
  }
}
