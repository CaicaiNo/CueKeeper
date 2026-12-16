import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface, type Interface } from 'node:readline';
import { Fault, object, parseSnapshot } from '@cuekeeper/shared/locator';
import type { Snapshot } from '@cuekeeper/shared/locator';
import { windowRole } from './desktop.js';
import type { DisplayInfo, RunningApp, SnapshotScope, WindowInfo } from './desktop.js';

export const swiftDriverVersion = '0.1.0';
export const swiftDriverProtocol = 1;

/**
 * A persistent connection to `cuekeeper-driver`. One process serves the whole
 * run; every call is one JSON line with its own deadline, so a slow AX read
 * cannot delay the next request beyond its own timeout.
 */
export class SwiftDriverClient {
  private child: ChildProcessWithoutNullStreams | undefined;
  private lines: Interface | undefined;
  private nextId = 1;
  private readonly pending = new Map<number, {
    resolve: (value: unknown) => void;
    reject: (error: unknown) => void;
    timer: NodeJS.Timeout;
    command: string;
  }>();
  private stderr = '';
  private closed = false;

  constructor(
    private readonly binary: string,
    private readonly signal?: AbortSignal,
    private readonly args: string[] = [],
  ) {}

  async start(timeoutMs = 5000): Promise<void> {
    if (this.child) return;
    const child = spawn(this.binary, this.args, { stdio: ['pipe', 'pipe', 'pipe'] });
    this.child = child;
    this.lines = createInterface({ input: child.stdout });
    this.lines.on('line', line => this.receive(line));
    child.stderr.on('data', chunk => {
      if (this.stderr.length < 8192) this.stderr += String(chunk);
    });
    child.once('error', error => this.failAll(new Fault('DESKTOP_DEPENDENCY',
      `Cannot execute ${this.binary}: ${error.message}`, true)));
    child.once('exit', (code, signal) => {
      this.closed = true;
      this.failAll(new Fault('DRIVER_EXITED',
        `The Swift driver exited (${signal ?? code ?? 'unknown'})` +
        (this.stderr.trim() ? `: ${this.stderr.trim().split('\n').at(-1)}` : ''), true));
    });
    const abort = () => {
      this.close();
    };
    if (this.signal?.aborted) abort();
    else this.signal?.addEventListener('abort', abort, { once: true });
    const version = object(await this.request('version', {}, timeoutMs));
    if (version.version !== swiftDriverVersion || version.protocol !== swiftDriverProtocol) {
      throw new Fault('DESKTOP_VERSION',
        `Expected Swift driver ${swiftDriverVersion} protocol ${swiftDriverProtocol}, ` +
        `found ${String(version.version)} protocol ${String(version.protocol)}`, true);
    }
  }

  private receive(line: string) {
    if (!line.trim()) return;
    let response: Record<string, unknown>;
    try {
      response = object(JSON.parse(line));
    } catch {
      return;
    }
    const id = response.id;
    const pending = typeof id === 'number' ? this.pending.get(id) : undefined;
    if (!pending) return;
    this.pending.delete(id as number);
    clearTimeout(pending.timer);
    if (response.ok === true) {
      pending.resolve(response.data);
      return;
    }
    const error = object(response.error ?? {});
    pending.reject(new Fault(
      typeof error.code === 'string' ? error.code : 'ACTION_FAILED',
      typeof error.message === 'string' ? error.message : `${pending.command} failed`,
    ));
  }

  private failAll(error: Fault) {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.pending.delete(id);
    }
  }

  request<T = unknown>(command: string, args: Record<string, unknown> = {}, timeoutMs = 5000): Promise<T> {
    if (!this.child || this.closed) {
      return Promise.reject(new Fault('DESKTOP_DEPENDENCY', 'The Swift driver is not running', true));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        reject(new Fault('COMMAND_TIMEOUT', `The Swift driver did not answer ${command} in ${timeoutMs} ms`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: value => resolve(value as T),
        reject,
        timer,
        command,
      });
      this.child!.stdin.write(`${JSON.stringify({ id, command, args })}\n`, error => {
        if (!error) return;
        if (!this.pending.delete(id)) return;
        clearTimeout(timer);
        reject(new Fault('DESKTOP_DEPENDENCY', `Could not write to the Swift driver: ${error.message}`, true));
      });
    });
  }

  async version(): Promise<Record<string, unknown>> {
    return object(await this.request('version', {}));
  }

  async listWindows(app?: string, timeoutMs = 3000): Promise<WindowInfo[]> {
    const data = object(await this.request('list-windows',
      app === undefined ? { timeoutMs } : { app, timeoutMs }, timeoutMs + 2000));
    const windows = Array.isArray(data.windows) ? data.windows : [];
    return windows.map((item): WindowInfo => {
      const window = object(item);
      if (typeof window.id !== 'string' || !/^w-[a-zA-Z0-9_.:-]+$/.test(window.id)) {
        throw new Fault('BAD_RESPONSE', 'The Swift driver returned an invalid window ID');
      }
      const window_ = {
        id: window.id,
        title: typeof window.title === 'string' ? window.title : '',
        ...(positive(window.process_instance) === undefined
          ? {} : { processInstance: positive(window.process_instance) }),
        ...(positive(window.pid) === undefined ? {} : { pid: positive(window.pid) }),
        ...(typeof window.app_name === 'string' && window.app_name ? { appName: window.app_name } : {}),
        ...(typeof window.app === 'string' && window.app ? { bundleId: window.app } : {}),
        ...(typeof window.is_focused === 'boolean' ? { isFocused: window.is_focused } : {}),
        ...(typeof window.minimized === 'boolean' ? { minimized: window.minimized } : {}),
        ...(windowRole(window.role) === undefined ? {} : { role: windowRole(window.role) }),
        ...(positive(window.owner_window_number ?? window.ownerWindowNumber) === undefined
          ? {} : { ownerWindowNumber: positive(window.owner_window_number ?? window.ownerWindowNumber) }),
        ...(bounds(window.bounds) === undefined ? {} : { bounds: bounds(window.bounds) }),
      };
      return window_;
    });
  }

  async listAllWindows(timeoutMs = 3000): Promise<WindowInfo[]> {
    return this.listWindows(undefined, timeoutMs);
  }

  async focusedWindow(timeoutMs = 3000): Promise<WindowInfo | undefined> {
    return (await this.listAllWindows(timeoutMs)).find(window => window.isFocused === true);
  }

  async listApps(timeoutMs = 3000): Promise<RunningApp[]> {
    const data = object(await this.request('list-apps', { timeoutMs }, timeoutMs + 2000));
    const apps = Array.isArray(data.apps) ? data.apps : [];
    return apps.map(item => {
      const app = object(item);
      const pid = positive(app.pid);
      if (pid === undefined) throw new Fault('BAD_RESPONSE', 'The Swift driver returned an app without a PID');
      return {
        pid,
        ...(typeof app.bundle_id === 'string' && app.bundle_id ? { bundleId: app.bundle_id } : {}),
        ...(typeof app.name === 'string' && app.name ? { name: app.name } : {}),
      };
    });
  }

  async listDisplays(timeoutMs = 5000): Promise<DisplayInfo[]> {
    const data = object(await this.request('list-displays', { timeoutMs }, timeoutMs + 2000));
    const displays = Array.isArray(data.displays) ? data.displays : [];
    return displays.map(item => {
      const display = object(item);
      const box = bounds(display.bounds);
      if (!box) throw new Fault('BAD_RESPONSE', 'The Swift driver returned a display without bounds');
      return {
        ...(typeof display.id === 'string' ? { id: display.id } : {}),
        bounds: box,
        ...(typeof display.is_primary === 'boolean' ? { isPrimary: display.is_primary } : {}),
      };
    });
  }

  async snapshotWindow(
    windowId: string, title?: string, timeoutMs = 3000, scope?: SnapshotScope,
  ): Promise<Snapshot> {
    const data = object(await this.request('snapshot', {
      windowId,
      ...(title === undefined ? {} : { title }),
      timeoutMs,
      ...(scope?.path?.length ? { path: scope.path } : {}),
      ...(scope?.primaryColumnOnly ? { primaryColumnOnly: true } : {}),
    }, timeoutMs + 3000));
    const window = object(data.window);
    const observedId = typeof window.id === 'string' ? window.id : windowId;
    if (observedId !== windowId) {
      throw new Fault('WINDOW_CHANGED',
        `The accessibility read answered ${observedId} instead of the bound window ${windowId}`);
    }
    const observedTitle = typeof window.title === 'string' ? window.title : title ?? '';
    return parseSnapshot(data, { app: '', window: observedTitle });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.failAll(new Fault('DESKTOP_DEPENDENCY', 'The Swift driver was closed', true));
    this.lines?.close();
    this.child?.stdin.end();
    this.child?.kill();
    this.child = undefined;
  }
}

function positive(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function bounds(value: unknown): { x: number; y: number; width: number; height: number } | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const box = value as Record<string, unknown>;
  if (typeof box.x !== 'number' || typeof box.y !== 'number' ||
      typeof box.width !== 'number' || typeof box.height !== 'number' ||
      !Number.isFinite(box.x) || !Number.isFinite(box.y) ||
      !Number.isFinite(box.width) || !Number.isFinite(box.height) ||
      box.width <= 0 || box.height <= 0) {
    return undefined;
  }
  return { x: box.x, y: box.y, width: box.width, height: box.height };
}
