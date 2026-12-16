import { mkdir, open, readFile, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { AppIdentitySession, parseWindowId } from './app-identity.js';
import type { WindowScope } from '@cuekeeper/shared/contracts-v2';
import type { Desktop, SnapshotScope, WindowInfo } from './desktop.js';
import { Fault, flatten } from '@cuekeeper/shared/locator';
import type { Snapshot } from '@cuekeeper/shared/locator';

// A v2 step names a scope, not a window title: the resolver binds a window key
// to one native window number inside one running process and keeps that binding
// for the whole run. Titles are labels for the first bind only; a new window
// never takes over an existing key.

/** A tree read this slow is a large or continuously refreshing window. */
const slowSnapshotThresholdMs = 1_500;
/** The budget a window proven slow gets on later reads. */
const slowSnapshotTimeoutMs = 4_000;
/** Apps whose list is known to expose thousands of refreshing cells. */
const primaryColumnApps = new Set(['com.apple.ActivityMonitor']);
/** The recording UI itself: its own window is never an operator focus steal. */
const runnerBundleId = 'com.cuekeeper.app';

/**
 * Whether a window can stand in for an app activation. Finder keeps a 64×64
 * unreadable helper window alongside its real windows; focusing it fails with
 * WINDOW_NOT_FOUND and hides the useful window behind it. A titled window is
 * always usable; an untitled window must at least have real surface area.
 */
export function isActivationWindow(window: WindowInfo): boolean {
  if (isSheetSurface(window)) return false;
  if (window.minimized) return false;
  const title = (window.title ?? '').trim();
  if (title) return true;
  const width = window.bounds?.width ?? 0;
  const height = window.bounds?.height ?? 0;
  return width > 64 || height > 64;
}

/**
 * A sheet or dialog is a surface attached to a host window, not a window that
 * steps can bind: a step recorded inside an NSOpenPanel belongs to the host
 * window's tree. Such windows never take part in binding (same-title
 * candidates, the activated/focused/only-window fallbacks) and never approve an
 * app activation. A window whose role the driver did not report is unknown,
 * not a sheet.
 */
export function isSheetSurface(window: Pick<WindowInfo, 'role'>): boolean {
  return window.role === 'sheet' || window.role === 'dialog';
}

/**
 * Whether the foreground window is a sheet of the bound host window. Every
 * condition must hold, and a missing field fails closed:
 * - the driver's accessibility read marks it as a sheet (an AXDialog is not);
 * - it belongs to the same process instance as the bound window (an XPC file
 *   panel service is a different pid and is never accepted);
 * - the driver reports it as the focused window of the front app;
 * - the driver matched its host window to the bound window's number.
 * The title takes no part in the decision.
 */
export function isOwnSheetSurface(
  binding: Pick<WindowBinding, 'pid' | 'processInstance' | 'windowNumber'>,
  focused: WindowInfo | undefined,
): boolean {
  if (!focused) return false;
  if (focused.role !== 'sheet') return false;
  if (focused.pid === undefined || focused.pid !== binding.pid) return false;
  // processInstance is opaque (the Swift driver reports a number, the JS one a
  // string), so the two are compared only when both are present.
  const focusedInstance: unknown = focused.processInstance;
  const boundInstance: unknown = binding.processInstance;
  if (focusedInstance !== undefined && boundInstance !== undefined &&
      focusedInstance !== boundInstance) return false;
  if (focused.isFocused !== true) return false;
  return focused.ownerWindowNumber !== undefined && focused.ownerWindowNumber === binding.windowNumber;
}

/** The recorded window title no longer names a window of the app. */
export type WindowFallbackReason = 'only_window' | 'focused' | 'sole_normal' | 'target';

/**
 * The recorded title named no window and this run bound another one after the
 * step's own target was proven in it. `reported` is set once the message has
 * been written, so a later step on the same key carries only the structure.
 */
export interface WindowFallback {
  reason: WindowFallbackReason;
  recordedTitle: string;
  actualTitle: string;
  reported?: boolean;
}

/** One candidate of a title shared by several windows, with its owner proof. */
export interface WindowIdentityCandidate {
  windowId: string;
  title: string;
  app?: string;
  bundleId?: string;
  pid?: number;
  isFocused?: boolean;
  minimized?: boolean;
}

/**
 * The evidence for binding one of several same-titled windows. A title alone
 * cannot prove which window a step meant; the step's target (or the focused
 * window when the step has no target) is the deciding proof.
 */
export interface WindowIdentity {
  recordedTitle: string;
  selectedWindowId: string;
  selectedBy: 'target' | 'focused' | 'activated' | 'recorded-window';
  candidates: WindowIdentityCandidate[];
}

/** One window key bound to the running process that owns it. */
export interface WindowBinding {
  app: string;
  windowKey: string;
  pid: number;
  /** Opaque instance marker; a restarted process gets a different value. */
  processInstance: string;
  windowNumber: number;
  windowId: string;
  /** Title recorded in the flow; used only to find the window the first time. */
  title: string;
  /** Last title the driver reported for the same window; may have changed. */
  observedTitle: string;
  /**
   * The first bind matched the window number + pid the recording persisted,
   * without reading the title. Later resolves follow the window number; a
   * retitle no longer loses the binding or re-resolves by title.
   */
  boundByRecordedWindow?: boolean;
  /**
   * The window was bound by its recorded identity while its current title
   * differs from the recorded one. Set once when the difference first shows, so
   * the step's report says the title changed; a later step on the same key
   * carries only the structure.
   */
  titleChanged?: { recorded: string; actual: string };
  /** Incremented each time this run brings the window to the front. */
  focusGeneration: number;
  /** The recorded title no longer matched; the app's only window was used. */
  rebound?: boolean;
  /**
   * Several windows carried the recorded title. `target` means the step's own
   * target told them apart, `focused` that the app's focused window was used.
   */
  sharedTitle?: 'target' | 'focused' | false;
  /** Candidate inventory when several windows carried the recorded title. */
  identity?: WindowIdentity;
  /** Set when this key was bound to a window the recorded title did not name. */
  fallback?: WindowFallback;
}

export interface AppBinding {
  app: string;
  pid: number;
  processInstance: string;
}

export interface ScopeResolverOptions {
  desktop: Desktop;
  signal: AbortSignal;
  /** One pinned identity session per bundle ID. */
  identityFor(app: string): AppIdentitySession;
  launchTimeoutMs?: number;
  focusTimeoutMs?: number;
  /**
   * How long a foreground window of the target app may keep key focus while the
   * run waits for its own window to return. Installer's package validation can
   * hold a sheet for several seconds; an operator switch to another app does
   * not get this grace.
   */
  sameAppFocusGraceMs?: number;
  /** Short grace for a different app taking the foreground. */
  otherAppFocusGraceMs?: number;
  /** Foreground poll interval during either grace. */
  focusPollMs?: number;
  wait?(ms: number): Promise<void>;
}

function titleOf(window: WindowInfo): string {
  return window.title;
}

/** Enough identity to tell an Installer sheet from an operator app switch. */
function describeForeground(window: WindowInfo): string {
  const title = window.title.trim() ? `"${window.title}"` : '(untitled)';
  const owner = window.appName?.trim() || window.bundleId || 'unknown app';
  const pid = window.pid === undefined ? '' : `, pid ${window.pid}`;
  return `${title} (${owner}${pid}, ${window.id})`;
}

function focusInterruptedDetail(
  focused: WindowInfo,
  binding: WindowBinding,
  waitedMs: number,
): Record<string, unknown> {
  return {
    windowId: focused.id,
    expectedWindowId: binding.windowId,
    ...(focused.title.trim() ? { title: focused.title } : {}),
    ...(focused.appName?.trim() ? { app: focused.appName } : {}),
    ...(focused.bundleId?.trim() ? { bundleId: focused.bundleId } : {}),
    ...(focused.pid === undefined ? {} : { pid: focused.pid }),
    waitedMs: Math.max(0, Math.round(waitedMs)),
  };
}

/**
 * Resolves app and window scopes against a live desktop, proves ownership before
 * every read or input, and detects a foreground the run did not expect.
 */
export class ScopeResolver {
  private readonly desktop: Desktop;
  private readonly signal: AbortSignal;
  private readonly identityFor: (app: string) => AppIdentitySession;
  private readonly launchTimeoutMs: number;
  private readonly focusTimeoutMs: number;
  private readonly sameAppFocusGraceMs: number;
  private readonly otherAppFocusGraceMs: number;
  private readonly focusPollMs: number;
  private readonly wait: (ms: number) => Promise<void>;
  private readonly windows = new Map<string, WindowBinding>();
  private readonly processes = new Map<string, AppBinding>();
  /** Window this run last saw (or left) in front; a different one is a steal. */
  private expectedForeground: string | undefined;
  /**
   * The window the run itself left in front when it last moved elsewhere. A
   * foreground read that still names it is a slow activation, not an operator
   * takeover: the run may raise its own new window again while the hand-off is
   * recent.
   */
  private previousForeground: string | undefined;
  private previousForegroundAt = 0;
  /**
   * Last successful tree-read duration per window. A window that needs more
   * than the short budget is a large, continuously refreshing tree (Activity
   * Monitor's process list); later reads get the long budget instead of
   * expiring at the driver's default every time.
   */
  private readonly snapshotDurations = new Map<string, number>();

  /**
   * Whether a recorded window number now belongs to another process. A window
   * number is recycled by the system: the same `w-N` in this run must be owned
   * by the bound instance (it appears in `owned`); one that is absent from
   * `owned` but present in the global inventory under another owner pid is a
   * reused number and must never be bound or reported as the recorded window.
   */
  private async recordedNumberOwner(
    recordedNumber: number | undefined,
    recordedPid: number | undefined,
    boundPid: number,
    owned: WindowInfo[],
  ): Promise<{ reused: boolean; ownerPid?: number }> {
    if (recordedNumber === undefined) return { reused: false };
    if (recordedPid !== undefined && recordedPid !== boundPid) {
      // The recording named another process; this run's process is not the one
      // that owned the window, so the number cannot be bound to it — even when
      // the number now appears in the current process's own window list.
      let ownerPid: number | undefined;
      try {
        const all = await this.desktop.listAllWindows();
        ownerPid = all.find(window => parseWindowId(window.id) === recordedNumber)?.pid;
      } catch {
        ownerPid = undefined;
      }
      return { reused: true, ...(ownerPid === undefined ? {} : { ownerPid }) };
    }
    if (owned.some(window => parseWindowId(window.id) === recordedNumber)) return { reused: false };
    let all: WindowInfo[];
    try {
      all = await this.desktop.listAllWindows();
    } catch {
      return { reused: false };
    }
    const found = all.find(window => parseWindowId(window.id) === recordedNumber);
    if (found === undefined) return { reused: false };
    const ownerPid = found.pid;
    if (ownerPid === undefined || ownerPid === boundPid) return { reused: false };
    return { reused: true, ownerPid };
  }
  /**
   * Apps whose tree has needed more than the short read budget twice. For them
   * every later snapshot falls back to each list row's primary cell (the
   * process name) instead of walking every column of a continuously refreshing
   * list.
   */
  private readonly slowApps = new Set<string>();
  private readonly slowAppHits = new Map<string, number>();

  constructor(options: ScopeResolverOptions) {
    this.desktop = options.desktop;
    this.signal = options.signal;
    this.identityFor = options.identityFor;
    this.launchTimeoutMs = options.launchTimeoutMs ?? 15_000;
    this.focusTimeoutMs = options.focusTimeoutMs ?? 5_000;
    // Installer validation and authorization sheets can hold key focus for
    // longer than a UI settle; an unrelated app switch still gets only a short
    // grace. The run never takes focus back either way.
    this.sameAppFocusGraceMs = options.sameAppFocusGraceMs ?? 12_000;
    this.otherAppFocusGraceMs = options.otherAppFocusGraceMs ?? 400;
    this.focusPollMs = options.focusPollMs ?? 50;
    this.wait = options.wait ?? (ms => sleep(ms, undefined, { signal: options.signal }));
  }

  get foreground(): string | undefined { return this.expectedForeground; }

  private expectForeground(windowId: string): void {
    if (this.expectedForeground !== windowId) {
      this.previousForeground = this.expectedForeground;
      this.previousForegroundAt = performance.now();
    }
    this.expectedForeground = windowId;
  }

  /** Whether this key is already bound through a window fallback. */
  hasFallback(windowKey: string): boolean {
    return this.windows.get(windowKey)?.fallback !== undefined;
  }

  /**
   * Drop the cached binding for one key. A page can move to a window that did
   * not exist when the step first bound its key (Installer replaces its pane);
   * the next resolve must be allowed to see it. Only called before any input,
   * when a target has been absent across repeated reads.
   */
  forgetWindow(windowKey: string): void {
    this.windows.delete(windowKey);
  }

  identity(app: string): AppIdentitySession {
    return this.identityFor(app);
  }

  /** Launches the pinned copy of an app. Idempotent while it is already running. */
  async launch(app: string): Promise<AppBinding> {
    this.signal.throwIfAborted();
    const instance = await this.identityFor(app).prepare(this.desktop, {
      launch: true, timeoutMs: this.launchTimeoutMs,
    });
    const binding: AppBinding = { app, pid: instance.pid, processInstance: instance.startedAt };
    this.processes.set(app, binding);
    return binding;
  }

  /** Requires the app to be running; never launches and never rebinds. */
  async requireRunning(app: string): Promise<AppBinding> {
    this.signal.throwIfAborted();
    const instance = await this.identityFor(app).prepare(this.desktop, { launch: false, timeoutMs: 0 });
    const binding: AppBinding = { app, pid: instance.pid, processInstance: instance.startedAt };
    this.processes.set(app, binding);
    return binding;
  }

  /**
   * A fresh read-only "is any instance of this app running" check for waits. It
   * never touches the bound session, so an app that exits and is reinstalled
   * mid-flow can be observed instead of tripping over the old instance.
   */
  async appRunning(app: string): Promise<boolean> {
    this.signal.throwIfAborted();
    const instances = await this.identityFor(app).probe.instances(app);
    return instances.length > 0;
  }

  /**
   * Resolves a window scope. The first resolution matches the recorded title
   * inside the bound process; every later one follows the bound window number,
   * so a retitled or moved window keeps its key and a same-titled new window
   * cannot capture it.
   */
  async resolveWindow(
    scope: WindowScope,
    pick?: (candidates: WindowInfo[]) => Promise<{
      window: WindowInfo;
      reason: 'target' | 'focused';
      /** The tree that proved the choice, so a caller need not read it again. */
      read?: { snapshot: Snapshot; tookMs: number };
    } | undefined>,
    {
      repair = true,
      fallback,
      fallbackToActivated = false,
      fallbackAll = false,
    }: {
      repair?: boolean;
      /**
       * Proves the step's own target inside a candidate window and hands back
       * the tree it read, which the step then dispatches from. Only a caller
       * that can prove its step passes one; without it a retitled window is
       * never replaced by the app's front window.
       */
      fallback?: (candidate: WindowInfo) => Promise<Snapshot>;
      /**
       * A move_window step has no tree target to prove: moving the window is
       * the whole action. When the recorded title is gone, it may take the
       * app's activated window — the one this run last brought forward, or the
       * app's focused window — and its sole visible window. No other step
       * passes this, because every other input still needs its own target.
       */
      fallbackToActivated?: boolean;
      /**
       * Read every candidate and require a unique proof (or one focused
       * winner). Used by point clicks where the same coordinate can name a
       * control in more than one overlapping window.
       */
      fallbackAll?: boolean;
    } = {},
  ): Promise<WindowBinding> {
    this.signal.throwIfAborted();
    const existing = this.windows.get(scope.windowKey);
    if (existing) return this.refresh(existing);
    const app = await this.requireRunning(scope.app);
    const identity = this.identityFor(scope.app);
    // Sheets and dialogs are part of their host window, never binding
    // candidates: they are dropped before the recorded-number lookup, the
    // same-title candidates and every fallback below.
    const owned = (await identity.ownedWindows(this.desktop)).filter(window => !isSheetSurface(window));
    // A recording may persist the physical window it acted in (native window
    // number + owner pid). When that window still belongs to the same process
    // instance, it is the recorded window even if its title drifted since —
    // Finder and editors retitle a window on navigation. The window number is
    // never trusted across a different process: a reused number belongs to
    // somebody else and is reported, not bound.
    const recordedNumber = scope.windowNumber;
    const recordedPid = scope.pid;
    const sameProcess = recordedPid === undefined || recordedPid === app.pid;
    const reused = await this.recordedNumberOwner(recordedNumber, recordedPid, app.pid, owned);
    // The recording may also carry the process instance it was made in; a
    // window owned by a restarted process (even one that reuses the pid) is
    // not the recorded window.
    const recordedInstance = (scope as { processInstance?: string }).processInstance;
    const sameInstance = recordedInstance === undefined || recordedInstance === app.processInstance;
    if (recordedNumber !== undefined && sameProcess && !reused.reused) {
      if (!sameInstance) {
        throw new Fault('WINDOW_NOT_FOUND',
          `recorded window w-${recordedNumber} belongs to process instance ${recordedInstance}, ` +
          `and this run's ${scope.app} is instance ${app.processInstance} (pid ${app.pid}), so it is not bound`);
      }
      const recordedWindow = owned.find(window => parseWindowId(window.id) === recordedNumber);
      if (recordedWindow !== undefined) {
        const windowNumber = parseWindowId(recordedWindow.id);
        if (windowNumber === undefined) {
          throw new Fault('WINDOW_CHANGED', 'The driver reported a window ID that is not a native window number');
        }
        // Several windows of the app (a same-titled twin, or other windows
        // that now carry the recorded title): the inventory the report attaches
        // names the candidates, and the choice is attributed to the recorded
        // identity, not a title match.
        // Every window of the app is a candidate in the report (the recorded
        // window first); the schema requires at least two for an identity
        // result and at most 16.
        const others = owned.filter(window => window !== recordedWindow).slice(0, 15);
        const identityEvidence: WindowIdentity | undefined = owned.length <= 1
          ? undefined
          : {
            recordedTitle: scope.windowTitle,
            selectedWindowId: recordedWindow.id,
            selectedBy: 'recorded-window',
            candidates: [recordedWindow, ...others].map(window => ({
              windowId: window.id,
              title: window.title,
              ...(window.appName ? { app: window.appName } : {}),
              ...(window.bundleId ? { bundleId: window.bundleId } : {}),
              ...(window.pid === undefined ? {} : { pid: window.pid }),
              ...(window.isFocused === undefined ? {} : { isFocused: window.isFocused }),
              ...(window.minimized === undefined ? {} : { minimized: window.minimized }),
            })),
          };
        const binding: WindowBinding = {
          app: scope.app,
          windowKey: scope.windowKey,
          pid: app.pid,
          processInstance: app.processInstance,
          windowNumber,
          windowId: recordedWindow.id,
          title: scope.windowTitle,
          observedTitle: titleOf(recordedWindow),
          boundByRecordedWindow: true,
          focusGeneration: 0,
          ...(identityEvidence === undefined ? {} : { identity: identityEvidence }),
        };
        const observed = titleOf(recordedWindow);
        if (observed !== scope.windowTitle) {
          binding.titleChanged = { recorded: scope.windowTitle, actual: observed };
        }
        this.windows.set(scope.windowKey, binding);
        return binding;
      }
    }
    let matches = owned.filter(window => window.title === scope.windowTitle);
    if (recordedNumber !== undefined && reused.reused) {
      // The recorded window number now belongs to another process: it is never
      // this step's window, even when its title matches. Binding it by title
      // would silently accept a recycled number, so the match is removed and
      // the refusal below names why.
      matches = matches.filter(window => parseWindowId(window.id) !== recordedNumber);
    }
    // A number recycled by another process never belongs to this step: it is
    // excluded from every later fallback layer too (only_window, focused,
    // target-proven), so a recycled window cannot be bound by another route.
    if (recordedNumber !== undefined && reused.reused) {
      const usable = owned.filter(window => parseWindowId(window.id) !== recordedNumber);
      owned.length = 0;
      owned.push(...usable);
    }
    const onlyMinimizedMatch = matches.length === 1 && matches[0].minimized === true && owned.length > 1;
    if ((!matches.length || matches.length > 1 || onlyMinimizedMatch) && owned.length && scope.windowTitle) {
      // A driver's global inventory may not carry titles for a background app
      // (CGWindowName is empty without Screen Recording), and it reports a
      // background window's minimized state as false. The app-filtered
      // inventory enriches that app through AX; use it only to fill titles,
      // focus, bounds and minimized state on windows the identity cross-check
      // already proved belong to the instance. Several same-titled matches need
      // it too: a minimized twin must not take part in the choice.
      const titled = await this.desktop.listWindows(scope.app, 3000).catch(() => []);
      if (titled.length) {
        const byId = new Map(titled.map(window => [window.id, window]));
        for (const window of owned) {
          const extra = byId.get(window.id);
          if (!extra) continue;
          if (extra.title) window.title = extra.title;
          if (extra.isFocused !== undefined) window.isFocused = extra.isFocused;
          if (extra.bounds !== undefined) window.bounds = extra.bounds;
          if (extra.minimized !== undefined) window.minimized = extra.minimized;
        }
        matches = owned.filter(window => window.title === scope.windowTitle);
        if (recordedNumber !== undefined && reused.reused) {
          matches = matches.filter(window => parseWindowId(window.id) !== recordedNumber);
        }
      }
    }
    /** The message a missing title keeps, whatever explains the refusal. */
    const missing = () => {
      const open = owned.map(window => `"${titleOf(window)}"`).join(', ');
      const where = reused.reused
        ? `; recorded window w-${recordedNumber} is now owned by another process (pid ${reused.ownerPid ?? 'unknown'}, recorded pid ${recordedPid ?? 'unknown'}), so it is not bound`
        : '';
      return `No window titled "${scope.windowTitle}" belongs to ${scope.app} (its windows: ${open || 'none'})${where}`;
    };
    let chosen = matches[0];
    let rebound = false;
    let sharedTitle: WindowBinding['sharedTitle'] = false;
    let sharedSelectedBy: WindowIdentity['selectedBy'] | undefined;
    if (matches.length > 1) {
      // Two windows can carry one title — a folder open twice, two documents
      // saved under one name. The flow was recorded in one of them, and the
      // step's own target is what tells them apart, so the runner supplies that
      // test; a move_window has no target, so the activated window decides.
      if (!pick) {
        const visible = matches.filter(window => window.minimized !== true);
        const focused = visible.filter(window => window.isFocused === true);
        const activated = visible.find(window => window.id === this.expectedForeground);
        const chosenMatch = focused.length === 1 ? focused[0] : activated;
        if (!fallbackToActivated || chosenMatch === undefined) {
          throw new Fault('AMBIGUOUS_TARGET', `More than one window titled "${scope.windowTitle}" belongs to ${scope.app}`);
        }
        chosen = chosenMatch;
        sharedTitle = 'focused';
        sharedSelectedBy = chosenMatch.isFocused === true ? 'focused' : 'activated';
      } else {
        // A minimized window cannot be clicked, so it only stands in when every
        // candidate is minimized.
        const visible = matches.filter(window => window.minimized !== true);
        const picked = await pick(visible.length ? visible : matches);
        if (!picked) {
          throw new Fault('AMBIGUOUS_TARGET', `More than one window titled "${scope.windowTitle}" belongs to ${scope.app}`);
        }
        chosen = picked.window;
        sharedTitle = picked.reason;
        sharedSelectedBy = picked.reason;
      }
    }
    const identityEvidence: WindowIdentity | undefined = matches.length > 1 && sharedSelectedBy !== undefined
      ? {
        recordedTitle: scope.windowTitle,
        selectedWindowId: chosen.id,
        selectedBy: sharedSelectedBy,
        candidates: matches.map(window => ({
          windowId: window.id,
          title: window.title,
          ...(window.appName ? { app: window.appName } : {}),
          ...(window.bundleId ? { bundleId: window.bundleId } : {}),
          ...(window.pid === undefined ? {} : { pid: window.pid }),
          ...(window.isFocused === undefined ? {} : { isFocused: window.isFocused }),
          ...(window.minimized === undefined ? {} : { minimized: window.minimized }),
        })),
      }
      : undefined;
    if (!chosen && repair && scope.app === 'com.apple.finder' && fallback === undefined && !fallbackToActivated) {
      // Finder's sidebar view ("最近使用") is a window title the replay can
      // reopen: the recorded click on that view only exists because the view
      // was already open. Pressing the sidebar item is preparation, not a
      // recorded step, so it is best-effort and never fails the run by itself.
      // A fallback candidate is chosen from the window inventory alone: pressing
      // a sidebar item to prepare one of several windows would be a guess, and
      // the proof path must stay read-only.
      await this.openFinderSidebar(scope.windowTitle);
      const refreshed = (await identity.ownedWindows(this.desktop)).filter(window => !isSheetSurface(window));
      const retry = refreshed.filter(window =>
        window.title === scope.windowTitle &&
        !(recordedNumber !== undefined && reused.reused && parseWindowId(window.id) === recordedNumber));
      if (retry.length === 1) {
        chosen = retry[0];
        rebound = true;
      }
    }
    let fallbackReason: WindowFallbackReason | undefined;
    let fallbackProved = false;
    if (!chosen) {
      // Finder and editors retitle their window as the user navigates
      // ("最近使用" → a folder name, "untitled" → a file name). When the app
      // has exactly one window, that window is the recorded one; refusing it
      // would block a replay whose target is still there.
      if (owned.length === 1) {
        chosen = owned[0];
        rebound = true;
        fallbackReason = 'only_window';
        fallbackProved = fallbackToActivated;
      } else {
        // The recorded title named no window. Try the focused window first,
        // then the other visible windows, and bind the first one whose tree
        // holds the step's own target exactly once. This is the "default
        // window" fallback: the title is only a label, the target is the proof.
        const visible = owned.filter(window => window.minimized !== true);
        const focused = visible.filter(window => window.isFocused === true);
        if (!fallback) {
          const activated = visible.find(window => window.id === this.expectedForeground);
          if (focused.length === 1) {
            chosen = focused[0];
            fallbackReason = 'focused';
            fallbackProved = fallbackToActivated;
          } else if (activated !== undefined) {
            // The app was just activated and the driver did not mark a focused
            // window in this read; the run's own last foreground is the window
            // that activation brought forward.
            chosen = activated;
            fallbackReason = 'focused';
            fallbackProved = fallbackToActivated;
          } else if (visible.length === 1) {
            chosen = visible[0];
            fallbackReason = 'sole_normal';
            fallbackProved = fallbackToActivated;
          }
        } else {
          const ordered = [...focused, ...visible.filter(window => window.isFocused !== true)];
          let proofError: unknown;
          let unreadable = false;
          const proofed: WindowInfo[] = [];
          for (const candidate of ordered) {
            try {
              await fallback(candidate);
              proofed.push(candidate);
              if (!fallbackAll) break;
            } catch (error) {
              if (error instanceof Fault &&
                  ['WINDOW_NOT_FOUND', 'ACTION_NOT_SUPPORTED', 'PERM_DENIED'].includes(error.code)) {
                proofError = error;
                if (error.code === 'ACTION_NOT_SUPPORTED' || error.code === 'PERM_DENIED') unreadable = true;
                continue;
              }
              // An ambiguous target in this window is not evidence to try a
              // different window: it means the target itself needs a pick.
              throw error;
            }
          }
          if (proofed.length === 1 || (proofed.length > 1 && !fallbackAll)) {
            chosen = proofed[0];
            fallbackProved = true;
            fallbackReason = visible.length === 1
              ? 'sole_normal'
              : chosen.isFocused === true ? 'focused' : 'target';
          } else if (proofed.length > 1) {
            const focusedProofed = proofed.filter(window => window.isFocused === true);
            if (focusedProofed.length !== 1) {
              throw new Fault('AMBIGUOUS_TARGET',
                `${missing()}; ${proofed.length} non-minimized windows hold a clickable control at the recorded point`);
            }
            chosen = focusedProofed[0];
            fallbackProved = true;
            fallbackReason = 'focused';
          } else if (proofError instanceof Fault) {
            // An unreadable sibling is a transient condition: the Installer
            // licence window can appear one read after the old windows were
            // listed. Surface it as WINDOW_NOT_FOUND so the readiness proof
            // keeps retrying instead of stopping on the driver's code.
            const code = unreadable ? 'WINDOW_NOT_FOUND' : proofError.code;
            throw new Fault(code,
              `${missing()}; ${proofError.message}${unreadable ? '; some windows could not be read yet' : ''}`,
              proofError.dependency,
              unreadable ? 'fallback_window_unreadable' : proofError.reason);
          }
        }
        if (!chosen) {
          const reason = visible.length > 1
            ? 'fallback_multiple_candidates' : 'fallback_no_candidate';
          const why = visible.length > 1
            ? fallbackToActivated
              ? 'more than one non-minimized window could stand in, and none is the activated window'
              : 'more than one non-minimized window could stand in, and none is provably the step\'s own'
            : 'the app has no non-minimized window to fall back to';
          throw new Fault('WINDOW_NOT_FOUND',
            `${missing()}; ${why}; a flow starts in the window it was recorded in`, false, reason);
        }
      }
    }
    // Every candidate layer — the only window, the focused window, the only
    // non-minimized window, or a target-proven window — is only a binding when
    // the caller's own target proves it. A step with no such proof (a
    // coordinate click, a key) gets no binding and no focus; a rejected proof
    // also leaves neither behind.
    if (fallbackReason !== undefined && !fallbackProved) {
      if (!fallback) {
        throw new Fault('WINDOW_NOT_FOUND',
          `${missing()}; continuing in another window needs a target the step can prove`,
          false, 'fallback_unprovable_step');
      }
      try {
        await fallback(chosen);
      } catch (error) {
        if (error instanceof Fault &&
            ['WINDOW_NOT_FOUND', 'ACTION_NOT_SUPPORTED', 'PERM_DENIED'].includes(error.code)) {
          const unreadable = error.code !== 'WINDOW_NOT_FOUND';
          throw new Fault('WINDOW_NOT_FOUND',
            `${missing()}; ${error.message}${unreadable ? '; the window could not be read yet' : ''}`,
            error.dependency,
            unreadable ? 'fallback_window_unreadable' : error.reason);
        }
        throw error;
      }
    }
    const windowNumber = parseWindowId(chosen.id);
    if (windowNumber === undefined) {
      throw new Fault('WINDOW_CHANGED', 'The driver reported a window ID that is not a native window number');
    }
    const binding: WindowBinding = {
      app: scope.app,
      windowKey: scope.windowKey,
      pid: app.pid,
      processInstance: app.processInstance,
      windowNumber,
      windowId: chosen.id,
      title: scope.windowTitle,
      observedTitle: titleOf(chosen),
      focusGeneration: 0,
      ...(rebound ? { rebound: true } : {}),
      ...(sharedTitle ? { sharedTitle } : {}),
      ...(identityEvidence === undefined ? {} : { identity: identityEvidence }),
      ...(fallbackReason ? {
        fallback: {
          reason: fallbackReason,
          recordedTitle: scope.windowTitle,
          actualTitle: titleOf(chosen),
        },
      } : {}),
    };
    this.windows.set(scope.windowKey, binding);
    return binding;
  }

  /** Re-proves the bound window still exists inside the same process. */
  /** Press Finder's sidebar item for a view the flow expects to be open. */
  private async openFinderSidebar(title: string) {
    try {
      const windows = await this.desktop.listWindows('com.apple.finder');
      const window = windows[0];
      if (!window) return;
      const snapshot = await this.desktop.snapshotWindow(window.id, undefined, 3000);
      const item = flatten(snapshot.tree).find(({ node }) =>
        /^(treeitem|row|cell)$/.test(node.role) && node.ref &&
        (node.name === title || node.value === title));
      if (item?.node.ref) await this.desktop.click(item.node.ref);
    } catch {
      // Best-effort preparation; the caller reports a missing window.
    }
  }

  private async refresh(binding: WindowBinding): Promise<WindowBinding> {
    const identity = this.identityFor(binding.app);
    // The inventory already proves the instance and every window's owner, so a
    // single read decides whether the bound window is still open.
    const owned = (await identity.ownedWindows(this.desktop)).filter(window => !isSheetSurface(window));
    const found = owned.find(window => window.id === binding.windowId);
    if (found) {
      binding.pid = identity.pid ?? binding.pid;
      binding.processInstance = identity.processInstance ?? binding.processInstance;
      binding.observedTitle = titleOf(found);
      this.noteTitleChange(binding);
      return binding;
    }
    // The recorded window was closed or recreated (Finder reopens a window when
    // the folder is reopened). Rebind the same app's window when the recorded
    // title matches, or when that app has exactly one window, and mark the
    // binding so the report can say a rebind happened.
    if (binding.fallback) {
      // This key already left its recorded window once. Switching again would
      // walk the run through whatever windows happen to be open.
      throw new Fault('WINDOW_CHANGED',
        `The window this run fell back to (was "${binding.observedTitle}") is no longer open; ` +
        'the run does not switch a second time');
    }
    const byTitle = owned.filter(window => titleOf(window) === binding.title);
    const chosen = byTitle.length === 1 ? byTitle[0] : owned.length === 1 ? owned[0] : undefined;
    if (!chosen) {
      throw new Fault('WINDOW_CHANGED', 'The bound window is no longer open; the run does not rebind to another window');
    }
    const windowNumber = parseWindowId(chosen.id);
    if (windowNumber === undefined) {
      throw new Fault('WINDOW_CHANGED', 'The driver reported a window ID that is not a native window number');
    }
    binding.pid = identity.pid ?? binding.pid;
    binding.processInstance = identity.processInstance ?? binding.processInstance;
    binding.windowId = chosen.id;
    binding.windowNumber = windowNumber;
    binding.observedTitle = titleOf(chosen);
    binding.boundByRecordedWindow = false;
    binding.rebound = true;
    this.noteTitleChange(binding);
    return binding;
  }

  /**
   * A bound window whose title moved away from the recorded one is reported
   * once, so the operator can see the step followed the same physical window
   * instead of re-resolving by a title that no longer exists.
   */
  private noteTitleChange(binding: WindowBinding): void {
    if (binding.fallback) return;
    const actual = binding.observedTitle;
    if (actual === binding.title) return;
    binding.titleChanged ??= { recorded: binding.title, actual };
  }

  /** Reads the bound window's tree with owner checks before and after. */
  async snapshot(binding: WindowBinding, timeoutMs?: number, scope?: SnapshotScope): Promise<Snapshot> {
    this.signal.throwIfAborted();
    const identity = this.identityFor(binding.app);
    await identity.verifyOwnedWindow(binding.windowId);
    const snapshot = await this.readOwnedWindow(binding.windowId, binding.app, timeoutMs, scope);
    if (snapshot.windowId !== binding.windowId) {
      throw new Fault('WINDOW_CHANGED', 'The driver read a different window than the bound one');
    }
    await identity.verifyOwnedWindow(binding.windowId);
    return snapshot;
  }

  /**
   * Reads one candidate window while choosing between same-titled windows.
   * It obeys the same historical budget as `snapshot`: a candidate whose
   * earlier read was slow gets the long budget, and the read's own cost is
   * remembered, so selection does not re-read a large folder at the short
   * driver default and fail with INCOMPLETE_TREE on every round.
   */
  async snapshotCandidate(windowId: string, app: string, scope?: SnapshotScope): Promise<Snapshot> {
    this.signal.throwIfAborted();
    const identity = this.identityFor(app);
    await identity.verifyOwnedWindow(windowId);
    const snapshot = await this.readOwnedWindow(windowId, app, undefined, scope);
    if (snapshot.windowId !== windowId) {
      throw new Fault('WINDOW_CHANGED', 'The driver read a different window than the candidate');
    }
    await identity.verifyOwnedWindow(windowId);
    return snapshot;
  }

  /** One tree read with the slow-window budget policy shared by both callers. */
  private async readOwnedWindow(
    windowId: string, app: string, timeoutMs?: number, scope?: SnapshotScope,
  ): Promise<Snapshot> {
    // A window whose last read was slow is a large, refreshing tree. Remember
    // that and give later reads its own budget, so each step reads it once
    // instead of expiring at the driver's short default and reading again.
    const known = this.snapshotDurations.get(windowId) ?? 0;
    // A slow window is a large, refreshing tree: a caller's shorter timeout
    // (the readiness proof grows its deadline in small steps) never cuts it
    // below the 4 s budget its own history earned.
    // A window or app whose read just took 1.5 s+ (this resolver's own history)
    // gets the long budget on its next read, even when a caller asked for a
    // shorter timeout: the readiness proof grows its deadline in small steps,
    // and a large tree must not be cut below the 4 s budget it just needed.
    const slow = known >= slowSnapshotThresholdMs || this.isSlowApp(app) || (this.slowAppHits.get(app) ?? 0) >= 1;
    const requested = timeoutMs === undefined ? undefined : Math.max(0, Math.round(timeoutMs));
    const budget = slow ? Math.max(requested ?? 0, slowSnapshotTimeoutMs) : requested;
    // An app that keeps timing out or reading slowly gets the primary-column
    // fallback: each list row contributes only its first cell (the process
    // name), not the CPU/memory columns of a list that is redrawing nonstop.
    const effectiveScope: SnapshotScope | undefined = this.isSlowApp(app)
      ? {
        ...(scope?.path?.length ? { path: scope.path } : {}),
        primaryColumnOnly: true,
      }
      : scope;
    const started = performance.now();
    let snapshot;
    try {
      snapshot = await this.desktop.snapshotWindow(
        windowId, undefined, budget,
        effectiveScope === undefined ? undefined : { scope: effectiveScope });
    } catch (error) {
      if (error instanceof Fault &&
          (error.code === 'INCOMPLETE_TREE' || error.code === 'COMMAND_TIMEOUT')) {
        this.snapshotDurations.set(windowId, slowSnapshotThresholdMs);
        this.markSlowApp(app);
      }
      throw error;
    }
    const tookMs = performance.now() - started;
    this.snapshotDurations.set(windowId, tookMs);
    if (tookMs >= slowSnapshotThresholdMs) this.markSlowApp(app);
    return snapshot;
  }

  /** The second slow read or timeout makes an app's list fall back to names. */
  private markSlowApp(app: string): void {
    const hits = (this.slowAppHits.get(app) ?? 0) + 1;
    this.slowAppHits.set(app, hits);
    if (hits >= 2) this.slowApps.add(app);
  }

  /** Whether later reads of this app use the primary-column fallback. */
  isSlowApp(app: string): boolean {
    return primaryColumnApps.has(app) || this.slowApps.has(app);
  }

  /** The window the driver reports in front, without moving focus. */
  private async observedForeground(): Promise<WindowInfo | undefined> {
    if (this.desktop.focusedWindow) return this.desktop.focusedWindow();
    const windows = await this.desktop.listAllWindows();
    return windows.find(window => window.isFocused === true);
  }

  /**
   * Brings the bound window forward only when the run owns the foreground. A
   * window the run did not leave in front is a user switch, not a hand-off, so
   * the step stops instead of stealing focus back.
   *
   * `signal` is aborted when the caller's deadline passes, and `live` re-checks
   * that deadline after the foreground read and immediately before the focus
   * command. A foreground read that lands after the deadline therefore cannot
   * start the side effect it was waiting for, even when the deadline's timer
   * could not run while the driver blocked the event loop.
   */
  async confirmForeground(
    binding: WindowBinding,
    signal?: AbortSignal,
    live?: () => void,
  ): Promise<void> {
    this.signal.throwIfAborted();
    const focused = await this.observedForeground();
    // A caller that gave the observation a deadline must not have the focus
    // command it was waiting for issued by a read that landed afterwards.
    signal?.throwIfAborted();
    live?.();
    if (this.isRunnerWindow(focused) && binding.app !== runnerBundleId) {
      // The workbench/indicator is the recording UI, not an operator takeover.
      // Bring the step's window back instead of stopping the run.
      await this.focus(binding, signal, live);
      return;
    }
    // A sheet of the bound host window holding the foreground is not a
    // takeover: it belongs to the window the step acts in, and the host
    // window's tree carries the sheet's controls. Accept it before the
    // focus-hand-off branches below, which would otherwise run the same-app
    // grace wait and stop the run. The accepted sheet becomes the expected
    // foreground until it closes and the host window reports again.
    if (this.isOwnSheetSurface(binding, focused)) {
      this.expectForeground(focused!.id);
      return;
    }
    if (focused?.id === binding.windowId) {
      this.expectForeground(binding.windowId);
      return;
    }
    if (this.expectedForeground !== undefined && focused !== undefined &&
        focused.id !== this.expectedForeground) {
      // The hand-off is still in flight when the previous foreground is the
      // run's own last window: raise the step's window once more instead of
      // stopping on a race the run caused itself. An operator switch names a
      // window the run never left in front, and still fails closed below.
      if (focused.id === this.previousForeground &&
          performance.now() - this.previousForegroundAt < 5_000) {
        await this.focus(binding, signal, live);
        return;
      }
      // A just-activated app can answer the focus command before its window
      // settles; give the run's own binding a short grace instead of treating
      // the previous front window as an operator interruption. A sheet of the
      // same app (Installer's validation progress) takes key focus while it
      // runs; wait for it to close rather than calling it a takeover. An
      // operator switch to another app still fails after the short grace.
      const sameApp = (focused.pid !== undefined && focused.pid === binding.pid) ||
        (focused.bundleId !== undefined && focused.bundleId === binding.app);
      const startedAt = performance.now();
      const graceMs = sameApp ? this.sameAppFocusGraceMs : this.otherAppFocusGraceMs;
      const grace = startedAt + graceMs;
      for (;;) {
        if (performance.now() >= grace) {
          throw new Fault('FOCUS_INTERRUPTED',
            `${describeForeground(focused)} took the foreground; the run does not take focus back ` +
            `(${sameApp ? 'same-app sheet or window' : 'another app'}, waited ${Math.round(performance.now() - startedAt)} ms)`,
            false, undefined, focusInterruptedDetail(focused, binding, performance.now() - startedAt));
        }
        signal?.throwIfAborted();
        live?.();
        await sleep(this.focusPollMs, undefined, { signal });
        const again = await this.observedForeground();
        if (this.isRunnerWindow(again) && binding.app !== runnerBundleId) {
          await this.focus(binding, signal, live);
          return;
        }
        if (again?.id === binding.windowId) {
          this.expectForeground(binding.windowId);
          return;
        }
        if (this.isOwnSheetSurface(binding, again)) {
          // A sheet of the bound window opened while the grace was running
          // (an open panel raised by the app itself): accept it like the
          // sheet observed before the grace started.
          this.expectForeground(again!.id);
          return;
        }
        if (this.expectedForeground === focused.id) {
          // The accepted sheet closed but the host window has not reported as
          // focused yet (a background app whose key window is not flagged):
          // bring the bound window back instead of stopping on our own
          // hand-off.
          await this.focus(binding, signal, live);
          return;
        }
        if (again?.id === this.expectedForeground) {
          await this.focus(binding, signal, live);
          return;
        }
        // Installer keeps the key window on the main pane while a sheet (the
        // licence page) owns the recorded buttons. The app is still frontmost,
        // and the step presses a reference inside the bound sheet; refusing the
        // app's own key window would block every sheet step.
        if (binding.app === 'com.apple.installer' && again?.pid === binding.pid) {
          this.expectForeground(again.id);
          return;
        }
        if (again !== undefined && again.id !== focused.id && again.id !== binding.windowId &&
            again.id !== this.expectedForeground) {
          // A third window means the operator moved again during the grace.
          throw new Fault('FOCUS_INTERRUPTED',
            `${describeForeground(again)} took the foreground; the run does not take focus back`,
            false, undefined, focusInterruptedDetail(again, binding, performance.now() - startedAt));
        }
      }
    }
    await this.focus(binding, signal, live);
  }

  /**
   * Read-only foreground proof for a step that must not move focus (a hover).
   * A window frame does not prove a window receives pointer events, so the
   * foreground must be observable and must be the bound window: an inventory
   * without `is_focused`, or one that names another window, stops the step
   * instead of raising it.
   */
  /** Whether the foreground window is a sheet of the bound host window. */
  private isOwnSheetSurface(binding: WindowBinding, focused: WindowInfo | undefined): boolean {
    return isOwnSheetSurface(binding, focused);
  }

  private isRunnerWindow(window: WindowInfo | undefined): boolean {
    if (!window) return false;
    return window.bundleId === runnerBundleId ||
      (window.appName ?? '').trim().toLowerCase() === 'cuekeeper' ||
      (window.title ?? '').trim().toLowerCase() === 'cuekeeper';
  }

  async requireForeground(binding: WindowBinding): Promise<void> {
    this.signal.throwIfAborted();
    const focused = await this.observedForeground();
    if (focused === undefined) {
      throw new Fault('HOVER_NOT_FOREGROUND',
        `Cannot prove the hover window "${binding.title}" is in front; ` +
        'a hover is read-only and never takes focus');
    }
    if (focused.id !== binding.windowId) {
      throw new Fault('HOVER_NOT_FOREGROUND',
        `The hover window "${binding.title}" is not in front (${describeForeground(focused)} is); ` +
        'a hover is read-only and does not bring a window forward');
    }
    this.expectForeground(binding.windowId);
  }

  /**
   * After an operator hand-off the desktop focus belongs to the operator, not to
   * an earlier step. The next step may bring its own window forward without that
   * counting as an unexpected focus steal.
   */
  acceptHandoff(): void {
    this.expectedForeground = undefined;
  }

  /** Focuses a bound window and proves its owner after the driver call. */
  private async focus(binding: WindowBinding, signal?: AbortSignal, live?: () => void): Promise<void> {
    // Checked immediately before the driver command: the command is the side
    // effect, and a deadline that passed while waiting for the foreground must
    // not start it.
    signal?.throwIfAborted();
    live?.();
    const identity = this.identityFor(binding.app);
    try {
      await identity.focusOwnedWindow(this.desktop, binding.windowId, this.focusTimeoutMs);
    } catch (error) {
      // Some Electron windows do come forward while the driver's own settle
      // check still reports ACTION_FAILED. The observed inventory is the
      // authority: accept the call only when it names this window as focused.
      if (!(error instanceof Fault) || error.code !== 'ACTION_FAILED') throw error;
      const windows = await identity.ownedWindows(this.desktop, this.focusTimeoutMs);
      if (!windows.some(window => window.id === binding.windowId && window.isFocused === true)) throw error;
    }
    binding.pid = identity.pid ?? binding.pid;
    binding.processInstance = identity.processInstance ?? binding.processInstance;
    binding.focusGeneration += 1;
    // A raise can leave another window of the same app as the key window.
    // Finder then shows the raised window on top while its AX key window — and
    // every AXPress sent into it — stays with the old window. Click the title
    // bar once to make the bound window key; the next input still re-proves it.
    const observed = await this.observedForeground();
    if (observed?.id !== binding.windowId) {
      const windows = await this.identityFor(binding.app).ownedWindows(this.desktop).catch(() => []);
      const target = windows.find(window => window.id === binding.windowId);
      if (target?.bounds) {
        const point: [number, number] = [
          Math.round(target.bounds.x + target.bounds.width / 2),
          Math.round(target.bounds.y + 12),
        ];
        await this.desktop.clickScreen(point).catch(() => undefined);
      }
    }
    this.expectForeground(binding.windowId);
  }

  /** Explicitly focuses a declared window after a step. */
  async focusAfter(scope: WindowScope, timeoutMs = 5_000): Promise<WindowBinding> {
    // A window opened by the step may take a moment to appear; only wait for
    // the declared hand-off to become observable, never for a different window.
    const deadline = performance.now() + timeoutMs;
    for (;;) {
      try {
        const binding = await this.resolveWindow(scope);
        await this.focus(binding);
        return binding;
      } catch (error) {
        const transient = error instanceof Fault &&
          ['WINDOW_NOT_FOUND', 'APP_NOT_FOUND', 'WINDOW_CHANGED'].includes(error.code);
        if (!transient || performance.now() >= deadline) throw error;
        await this.wait(100);
      }
    }
  }

  /**
   * After launching or activating an app, its own front window may legitimately
   * arrive in front of the run. Accept the observed foreground only when it
   * belongs to that app; anything else stays a focus interruption.
   */
  async absorbAppForeground(app: string, timeoutMs = 2_000): Promise<void> {
    const deadline = performance.now() + timeoutMs;
    for (;;) {
      if (await this.foregroundBelongsTo(app)) return;
      if (performance.now() >= deadline) return;
      await this.wait(100);
    }
  }

  /**
   * Brings an app's menu bar to the front for a menu selection. The identity
   * session activates the app and proves the same process instance is still
   * running afterwards; nothing is raised and the expected foreground is left
   * to the next window step. The app must already be running.
   */
  async activateMenuBar(app: string): Promise<void> {
    this.signal.throwIfAborted();
    await this.requireRunning(app);
    await this.identityFor(app).activate(this.desktop);
  }

  /** A declared app-scope hand-off must actually bring one of its windows forward. */
  async activateApp(app: string, timeoutMs = 5_000): Promise<AppBinding> {
    const identity = this.identityFor(app);
    const instance = await identity.prepare(this.desktop, { launch: false, timeoutMs: 0 });
    await identity.activate(this.desktop);
    const binding: AppBinding = { app, pid: instance.pid, processInstance: instance.startedAt };
    this.processes.set(app, binding);
    const deadline = performance.now() + timeoutMs;
    // LaunchServices usually brings the app's own front window forward. Give
    // that a short chance first so an app-scope hand-off stays a single
    // activation command, as the recorded step meant.
    const settle = Math.min(deadline, performance.now() + 300);
    while (performance.now() < settle) {
      if (await this.foregroundBelongsTo(app)) return binding;
      await this.wait(100);
    }
    // An already-running app can answer success without raising a window (the
    // workbench or a System Settings pane may still own the foreground). Raise
    // one of the app's own windows through the driver and trust that raise; a
    // global foreground read here is slow (it walks every visible app) and was
    // outlasting the activation deadline. The next input still re-proves its
    // own bound window.
    let raisedId: string | undefined;
    try {
      const windows = (await this.desktop.listWindows(app))
        .filter(window => window.processInstance === undefined ||
          window.processInstance === instance.pid)
        .filter(isActivationWindow);
      raisedId = (windows.find(window => window.isFocused === true) ?? windows[0])?.id;
    } catch {
      // No window (or an unreadable inventory): the loop below decides.
    }
    if (raisedId) {
      await this.desktop.focusWindow(raisedId);
      // Trust the raise: the desktop can report the old front window for a
      // moment while the new one takes over. The next input still proves its
      // own binding, and a read that names this run's previous window is
      // treated as the same hand-off rather than an operator takeover.
      this.expectForeground(raisedId);
      return binding;
    }
    for (;;) {
      if (await this.foregroundBelongsTo(app)) return binding;
      if (performance.now() >= deadline) {
        throw new Fault('FOCUS_INTERRUPTED', `Activating ${app} did not bring one of its windows forward`);
      }
      await this.wait(100);
    }
  }

  private async foregroundBelongsTo(app: string): Promise<boolean> {
    const focused = await this.observedForeground();
    if (!focused) return false;
    const owned = await this.identityFor(app).ownedWindows(this.desktop);
    if (!owned.some(window => window.id === focused.id && isActivationWindow(window))) return false;
    this.expectForeground(focused.id);
    return true;
  }
}

// A live cross-app replay drives the shared foreground. Two of them at once
// would interleave their launches and focus changes, so a run takes one lease
// for the whole session and always releases it.

export interface RunLeaseOptions {
  runId: string;
  /** State root; defaults to CUEKEEPER_STATE_DIR or ~/.cuekeeper. */
  directory?: string;
  ttlMs?: number;
  pid?: number;
  now?(): number;
}

export interface LeaseHolder {
  runId: string;
  pid: number;
  expiresAt: string;
}

export function defaultStateDirectory(env: NodeJS.ProcessEnv = process.env) {
  const configured = env.CUEKEEPER_STATE_DIR?.trim();
  return configured ? configured : join(homedir(), '.cuekeeper');
}

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export class RunLease {
  readonly runId: string;
  readonly path: string;
  private readonly pid: number;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private owned = false;

  constructor(options: RunLeaseOptions) {
    this.runId = options.runId;
    this.path = join(options.directory ?? defaultStateDirectory(), 'run.lock');
    this.pid = options.pid ?? process.pid;
    this.ttlMs = options.ttlMs ?? 30 * 60_000;
    this.now = options.now ?? (() => Date.now());
  }

  get held(): boolean { return this.owned; }

  private expiresAt() {
    return new Date(this.now() + this.ttlMs).toISOString();
  }

  private async holder(): Promise<LeaseHolder | undefined> {
    let raw: string;
    try {
      raw = await readFile(this.path, 'utf8');
    } catch {
      return undefined;
    }
    try {
      const record = JSON.parse(raw) as Partial<LeaseHolder>;
      if (typeof record.runId !== 'string' || typeof record.pid !== 'number' ||
          typeof record.expiresAt !== 'string') return undefined;
      return { runId: record.runId, pid: record.pid, expiresAt: record.expiresAt };
    } catch {
      return undefined;
    }
  }

  private record() {
    return JSON.stringify({ runId: this.runId, pid: this.pid, expiresAt: this.expiresAt() });
  }

  /** Takes the lease or reports the run that still holds it. */
  async acquire(): Promise<void> {
    if (this.owned) {
      await writeFile(this.path, this.record(), { mode: 0o600 });
      return;
    }
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const handle = await open(this.path, 'wx', 0o600);
        try {
          await handle.writeFile(this.record());
        } finally {
          await handle.close();
        }
        this.owned = true;
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw new Fault('RUN_LEASE_FAILED', 'Could not create the foreground run lease');
        }
        const holder = await this.holder();
        const stale = !holder || Date.parse(holder.expiresAt) <= this.now() || !alive(holder.pid);
        if (!stale) {
          throw new Fault('RUN_BUSY', `Another run (${holder.runId}, pid ${holder.pid}) holds the foreground lease`);
        }
        await unlink(this.path).catch(() => {});
      }
    }
    throw new Fault('RUN_BUSY', 'Could not acquire the foreground run lease');
  }

  /** Extends the lease so a long run never expires under itself. */
  async refresh(): Promise<void> {
    if (!this.owned) return;
    await writeFile(this.path, this.record(), { mode: 0o600 }).catch(() => {});
  }

  /** Releases only this run's lease. */
  async release(): Promise<void> {
    if (!this.owned) return;
    this.owned = false;
    const holder = await this.holder();
    if (holder?.runId === this.runId) await unlink(this.path).catch(() => {});
  }
}

