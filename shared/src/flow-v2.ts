import { createHash } from 'node:crypto';
import { flowV2Check, maxProcessArgs } from './contracts-v2.js';
import type {
  FlowV2, ReportV2, ReportV2Entry, Scope, StepV2,
} from './contracts-v2.js';
import { canonicalJson, parseFlow } from './flow.js';
import type { Flow } from './contracts.js';
import type { ElementLocator } from './contracts.js';
import { Fault, isReAddressable } from './locator.js';

// Flow v2 parsing, semantic validation, canonical hashing and the read-only
// dry-run plan. Live replay of a v2 flow belongs to the scope resolver and the
// cross-app runner; this module never touches the desktop.

export interface PlannedStepV2 {
  id: string;
  kind: StepV2['kind'];
  scope?: Scope;
  /** The recorded screen point of a coordinate hover, for its plan line. */
  point?: [number, number];
  /** Display-only: the menu path a `menu_select` step presses. Never written back. */
  menuPath?: string[];
}

/**
 * Every app a flow names, in flow order. `intents` are excluded when collecting
 * app paths, because app-path validation runs against the step scopes first.
 */
export function flowApps(flow: FlowV2, options: { intents?: boolean } = {}): string[] {
  const apps = new Set<string>();
  const add = (scope: Scope | undefined) => {
    if (!scope) return;
    if (scope.kind === 'window' || scope.kind === 'app') apps.add(scope.app);
    else if (scope.kind === 'surface' &&
        (scope.surface === 'app_menu_bar' || scope.surface === 'app_context_menu')) apps.add(scope.app);
    // A file or process scope names no app: it observes the machine only.
  };
  for (const step of flow.steps) {
    if (step.kind === 'gap' || step.kind === 'shell') continue;
    add(step.scope);
    add((step as { focusAfter?: Scope }).focusAfter);
    if (step.kind === 'manual_checkpoint') add(step.resume.scope);
  }
  if (options.intents !== false) {
    for (const intent of flow.intents ?? []) {
      for (const effect of intent.observableEffects) add(effect.scope);
    }
  }
  return [...apps];
}

const windowWaitKinds = new Set(['window_exists', 'element_enabled', 'element', 'window']);
const appWaitKinds = new Set(['app_running', 'app_installed']);
const fileWaitKinds = new Set(['file_exists', 'file_stable']);

/**
 * An entry point that still depends on the v1 contract refuses a v2 document
 * with this code before creating any desktop or file side effect.
 */
export class UnsupportedFlowVersionError extends Error {
  readonly code = 'UNSUPPORTED_FLOW_VERSION';
  constructor(message: string) {
    super(message);
  }
}

function fail(message: string): never {
  throw new Error(message);
}

export function isFlowV2(input: unknown): input is FlowV2 {
  return input !== null && typeof input === 'object' && !Array.isArray(input) &&
    (input as { version?: unknown }).version === 2;
}

/** Scope identity used for grouping and filtering; never persisted in a flow. */
export function scopeKey(scope: Scope): string {
  if (scope.kind === 'window') return `window:${scope.app}:${scope.windowKey}`;
  if (scope.kind === 'app') return `app:${scope.app}`;
  if (scope.kind === 'screen') return 'screen';
  if (scope.kind === 'file') {
    return 'path' in scope
      ? `file:${scope.path}`
      : `file:${scope.directory}/${'name' in scope ? scope.name : `*${scope.suffix}`}`;
  }
  if (scope.kind === 'process') {
    return 'name' in scope ? `process:name:${scope.name}` : `process:path:${scope.path}`;
  }
  if (scope.surface === 'app_menu_bar') return `surface:app_menu_bar:${scope.app}`;
  if (scope.surface === 'app_context_menu') {
    return `surface:app_context_menu:${scope.app}:${scope.windowKey}`;
  }
  return `surface:${scope.surface}`;
}

/** Human-readable scope label for CLI output and workbench rows. */
export function scopeLabel(scope: Scope): string {
  if (scope.kind === 'window') return `${scope.app} · ${scope.windowTitle} (${scope.windowKey})`;
  if (scope.kind === 'app') return scope.app;
  if (scope.kind === 'screen') return '整块屏幕';
  if (scope.kind === 'file') {
    if ('path' in scope) return `文件 · ${scope.path}`;
    return `文件 · ${'name' in scope ? scope.name : `*${scope.suffix}`}（${scope.directory}）`;
  }
  if (scope.kind === 'process') {
    return `进程 · ${'name' in scope ? scope.name : scope.path}`;
  }
  if (scope.surface === 'app_menu_bar') return `${scope.app} · menu bar`;
  if (scope.surface === 'app_context_menu') {
    return `${scope.app} · ${scope.windowTitle} context menu (${scope.windowKey})`;
  }
  return scope.surface;
}

function describeScope(scope: Scope): string {
  return scopeLabel(scope);
}

function waitCheckFor(kind: string) {
  return windowWaitKinds.has(kind) ? 'window'
    : appWaitKinds.has(kind) ? 'app'
      : fileWaitKinds.has(kind) ? 'file'
        : undefined;
}

function validateWaitScope(scope: Scope, check: { kind: string }, where: string) {
  if (scope.kind === 'surface') fail(`${where}: a wait cannot observe a system surface`);
  const expected = waitCheckFor(check.kind);
  if (expected !== undefined && expected !== scope.kind) {
    fail(`${where}: ${check.kind} needs a ${expected} scope, not ${scope.kind}`);
  }
}

/** Per-flow window-key bindings and app references. */
interface ScopeState {
  apps: Set<string>;
  windows: Map<string, string>;
}

function validateScope(scope: Scope, where: string, state: ScopeState) {
  if (scope.kind === 'window') {
    state.apps.add(scope.app);
    bindWindowKey(scope, where, state);
    return;
  }
  // The desktop names no app, window key or path: nothing to bind.
  if (scope.kind === 'screen') return;
  if (scope.kind === 'app') {
    state.apps.add(scope.app);
    return;
  }
  if (scope.kind === 'file') {
    if ('path' in scope) {
      // A state check reads one absolute path; it never names an app.
      if (!scope.path.startsWith('/') || scope.path.split('/').includes('..')) {
        fail(`${where}: expected an absolute POSIX path`);
      }
      return;
    }
    // A file wait names no app; only an absolute, non-climbing directory is a
    // location the run may read.
    if (!scope.directory.startsWith('/') || scope.directory.split('/').includes('..')) {
      fail(`${where}: expected an absolute download directory`);
    }
    return;
  }
  if (scope.kind === 'process') {
    // A process check names one executable and names no app. The scope shape
    // already rejects a slash in `name`; the path keeps the same rule as files.
    if ('path' in scope && (!scope.path.startsWith('/') || scope.path.split('/').includes('..'))) {
      fail(`${where}: expected an absolute executable path`);
    }
    return;
  }
  if (scope.surface === 'app_menu_bar') {
    state.apps.add(scope.app);
    return;
  }
  if (scope.surface === 'app_context_menu') {
    state.apps.add(scope.app);
    bindWindowKey(scope, where, state);
  }
}

function bindWindowKey(scope: { app: string; windowKey: string }, where: string, state: ScopeState) {
  const bound = state.windows.get(scope.windowKey);
  if (bound === undefined) {
    state.windows.set(scope.windowKey, scope.app);
    return;
  }
  if (bound !== scope.app) {
    fail(`${where}: windowKey ${scope.windowKey} is already bound to ${bound}, not ${scope.app}`);
  }
}

function validateAppPaths(flow: FlowV2, state: ScopeState) {
  for (const [app, path] of Object.entries(flow.appPaths ?? {})) {
    if (!path.startsWith('/') || path.split('/').includes('..')) {
      fail(`Flow appPaths.${app}: expected an absolute macOS app path`);
    }
    if (!/\.app$/i.test(path)) fail(`Flow appPaths.${app}: expected a .app bundle path`);
    if (!state.apps.has(app)) fail(`Flow appPaths.${app}: the app is not referenced by any step`);
  }
}

function validateInputs(flow: FlowV2) {
  const declared = new Set(flow.inputs ?? []);
  for (const step of flow.steps) {
    if (step.kind !== 'type' && step.kind !== 'paste') continue;
    if (step.kind === 'type' && 'input' in step && !declared.has(step.input)) {
      fail(`Flow step ${step.id}: input ${step.input} is not declared in inputs`);
    }
    if (step.kind === 'paste' && step.source.kind === 'input' && !declared.has(step.source.input)) {
      fail(`Flow step ${step.id}: input ${step.source.input} is not declared in inputs`);
    }
  }
}

function validateSteps(flow: FlowV2, state: ScopeState, allowGaps = false) {
  const index = new Map<string, number>();
  // A gap is named by the step it sits on and the evidence that made it, so the
  // person reading the refusal can tell a stale capture from an unattributable
  // event without opening the flow. The fault code stays CAPTURE_GAP.
  const gaps: string[] = [];
  for (const [position, step] of flow.steps.entries()) {
    if (index.has(step.id)) fail(`Flow steps: duplicate id ${step.id}`);
    index.set(step.id, position);
    const where = `Flow step ${step.id}`;
    if (step.kind === 'gap') {
      gaps.push(`${step.id}: ${step.code}`);
      continue;
    }
    // A shell step runs before or between desktop steps and names no scope.
    if (step.kind === 'shell') continue;
    validateScope(step.scope, where, state);
    if ('focusAfter' in step && step.focusAfter) {
      validateScope(step.focusAfter, `${where} focusAfter`, state);
    }

    if (step.kind === 'paste' && step.source.kind === 'copy') {
      const copy = flow.steps[index.get(step.source.stepId) ?? -1];
      const copyPosition = index.get(step.source.stepId);
      if (copyPosition === undefined) fail(`${where}: copy source ${step.source.stepId} does not exist`);
      if (copyPosition >= position) fail(`${where}: copy source ${step.source.stepId} must come earlier`);
      if (!copy || copy.kind !== 'key' || copy.key !== 'c' || !(copy.modifiers ?? []).includes('meta')) {
        fail(`${where}: copy source ${step.source.stepId} is not a Cmd+C step`);
      }
    }
    if (step.kind === 'wait') validateWaitScope(step.scope, step.check, where);
    if (step.kind === 'manual_checkpoint') {
      const trigger = flow.steps[position - 1];
      if (!trigger || trigger.id !== step.triggerStepId) {
        fail(`${where}: triggerStepId must name the immediately preceding step`);
      }
      if (trigger.kind === 'gap') fail(`${where}: a gap cannot trigger a checkpoint`);
      if (trigger.kind === 'shell') fail(`${where}: a shell step cannot trigger a checkpoint`);
      if (step.reason === 'system_dialog' && trigger.kind !== 'click' && trigger.kind !== 'key' &&
          trigger.kind !== 'menu_select') {
        fail(`${where}: a system dialog checkpoint requires a click, key or menu_select trigger`);
      }
      if (trigger.kind === 'menu_select') {
        // A menu selection opens its dialog or sheet on the app's own window:
        // it carries an app scope and no window key, so the app is the shared
        // scope. The checkpoint itself still declares its window scope.
        if (trigger.scope.app !== step.scope.app) {
          fail(`${where}: a menu_select trigger must be in the checkpoint's app ${step.scope.app}`);
        }
      } else if (trigger.scope.kind !== 'window' ||
          trigger.scope.app !== step.scope.app || trigger.scope.windowKey !== step.scope.windowKey) {
        fail(`${where}: trigger step must share the checkpoint window scope`);
      }
      if (step.resume.scope.app !== step.scope.app ||
          step.resume.scope.windowKey !== step.scope.windowKey) {
        fail(`${where}: resume scope must share the checkpoint window scope`);
      }
    }
    if (step.kind === 'menu_select') {
      // Every level is a literal title; an empty level or a level repeated
      // next to itself cannot name a menu item, so it is refused at parse.
      for (const [level, title] of step.menuPath.entries()) {
        if (!title.length) fail(`${where}: menuPath level ${level} must not be empty`);
        if (level > 0 && title === step.menuPath[level - 1]) {
          fail(`${where}: menuPath level ${level} repeats the level above`);
        }
      }
    }
    if (step.kind === 'surface_press') {
      const expected = {
        dock: 'dock_item', app_menu_bar: 'menu_item', app_context_menu: 'menu_item',
        menu_bar_extras: 'status_item', spotlight: 'spotlight_result',
      }[step.scope.surface];
      if (step.selector.kind !== expected) {
        fail(`${where}: ${step.selector.kind} cannot press a ${step.scope.surface} surface`);
      }
    }
    if (step.kind === 'assert' && step.scope.kind === 'app') {
      // An app-scoped assertion reads a window inventory; a system check has
      // no `target`/`expect` and can never be app-scoped.
      const check = step.check;
      if (!('target' in check) || check.target.kind !== 'window' || check.expect.property !== 'exists') {
        fail(`${where}: an app-scoped assertion can only check window existence`);
      }
    }
    if (step.kind === 'assert' && 'args' in step.check) {
      // Arguments only refine a name check; a full-path check matches the
      // executable itself. Values stay literal and bounded, and never reach a
      // report or a label.
      const args = step.check.args;
      if (step.scope.kind !== 'process' || !('name' in step.scope)) {
        fail(`${where}: process arguments need a process name scope`);
      }
      if (args === undefined) {
        fail(`${where}: process arguments must be a non-empty list`);
      }
      if (args.length > maxProcessArgs) {
        fail(`${where}: a process check takes at most ${maxProcessArgs} arguments`);
      }
      for (const arg of args) {
        if (!arg.length) fail(`${where}: a process argument cannot be empty`);
        if (arg.length > 4096) fail(`${where}: a process argument is longer than 4096 characters`);
        if (/[\u0000-\u001f\u007f]/.test(arg)) {
          fail(`${where}: a process argument cannot contain control characters`);
        }
      }
    }
  }
  if (gaps.length && !allowGaps) {
    throw new Fault('CAPTURE_GAP',
      `Flow ${flow.id} has unresolved capture gaps at ${gaps.join(', ')}; resolve them before any desktop call`);
  }
}

function validateIntents(flow: FlowV2, state: ScopeState) {
  const index = new Map(flow.steps.map((step, position) => [step.id, position]));
  const claimed = new Set<string>();
  const intentIds = new Set<string>();
  for (const intent of flow.intents ?? []) {
    const where = `Flow intent ${intent.id}`;
    if (intentIds.has(intent.id)) fail(`${where}: duplicate intent id`);
    intentIds.add(intent.id);
    if (!intent.sourceStepIds.length) fail(`${where}: sourceStepIds must not be empty`);
    const positions = intent.sourceStepIds.map(id => {
      const position = index.get(id);
      if (position === undefined) fail(`${where}: source step ${id} does not exist`);
      return position;
    });
    for (const [offset, position] of positions.entries()) {
      if (offset && position !== positions[offset - 1] + 1) {
        fail(`${where}: sourceStepIds must be a contiguous run in flow order`);
      }
      if (claimed.has(flow.steps[position].id)) {
        fail(`${where}: source step ${flow.steps[position].id} is claimed by another intent`);
      }
      claimed.add(flow.steps[position].id);
    }
    const skipped = intent.skippedUiStepIds ?? [];
    let cursor = -1;
    for (const id of skipped) {
      const offset = intent.sourceStepIds.indexOf(id, cursor + 1);
      if (offset === -1) fail(`${where}: skipped step ${id} is not an ordered subset of the range`);
      cursor = offset;
    }
    if (!intent.observableEffects.length) fail(`${where}: at least one observable effect is required`);
    for (const effect of intent.observableEffects) {
      validateScope(effect.scope, `${where} effect ${effect.kind}`, state);
      validateWaitScope(effect.scope, effect.check, `${where} effect ${effect.kind}`);
    }
  }
}

/**
 * Semantic validation for a structurally valid v2 flow: unique IDs, stable
 * window keys, referenced app paths and inputs, copy ranges, checkpoint
 * adjacency and non-overlapping intent ranges. Capture gaps are a hard stop
 * for execution: the flow is refused before any desktop call. A review reader
 * that only displays the recording passes `allowGaps`, because the gap is part
 * of what the operator has to see and resolve.
 */
export function validateFlowV2(flow: FlowV2, options: { allowGaps?: boolean } = {}): FlowV2 {
  const state: ScopeState = { apps: new Set(), windows: new Map() };
  validateSteps(flow, state, options.allowGaps === true);
  validateAppPaths(flow, state);
  validateInputs(flow);
  validateIntents(flow, state);
  return flow;
}

export function parseFlowV2(input: unknown, options: { allowGaps?: boolean } = {}): FlowV2 {
  if (!flowV2Check.Check(input)) {
    const error = flowV2Check.Errors(input).First();
    fail(`Invalid flow version 2 ${error?.path ?? ''}: ${error?.message ?? 'schema mismatch'}`);
  }
  return validateFlowV2(input, options);
}

/**
 * One dispatch point for readers that take a raw flow document. A v1 document
 * keeps the original parser, plan and hash; a v2 document gets its own closed
 * contract. Secret test items stay on the v1 parser, because the wrapper has no
 * top-level version.
 */
export function parseFlowDocument(input: unknown, options: { allowGaps?: boolean } = {}):
  | { version: 1; flow: Flow }
  | { version: 2; flow: FlowV2 } {
  if (isFlowV2(input)) return { version: 2, flow: parseFlowV2(input, options) };
  return { version: 1, flow: parseFlow(input) };
}

export function hashFlowV2(flow: FlowV2): string {
  return createHash('sha256').update(canonicalJson(flow)).digest('hex');
}

export function planFlowV2(flow: FlowV2): PlannedStepV2[] {
  return flow.steps.map(step => ({
    id: step.id,
    kind: step.kind,
    ...(step.kind === 'gap' || step.kind === 'shell' ? {} : { scope: step.scope }),
    ...(step.kind === 'hover' && step.scope.kind === 'screen' ? { point: step.point } : {}),
    ...(step.kind === 'menu_select' ? { menuPath: [...step.menuPath] } : {}),
  }));
}

/**
 * The menu selection a replay should perform for one step. A `menu_select`
 * step is itself; an older `surface_press` on an app menu bar with a
 * `menu_item` selector is the same action written another way and is viewed
 * as one here. This is a read-only view for the consumer side: the parsed
 * step, its canonical JSON and `hashFlowV2` are never rewritten.
 */
export function menuSelectFromStep(step: StepV2):
  | { scope: { kind: 'app'; app: string }; menuPath: string[]; legacySurfacePress: boolean }
  | undefined {
  if (step.kind === 'menu_select') {
    return { scope: step.scope, menuPath: [...step.menuPath], legacySurfacePress: false };
  }
  if (step.kind === 'surface_press' && step.scope.kind === 'surface' &&
      step.scope.surface === 'app_menu_bar' && step.selector.kind === 'menu_item') {
    return {
      scope: { kind: 'app', app: step.scope.app },
      menuPath: [...step.selector.path],
      legacySurfacePress: true,
    };
  }
  return undefined;
}

function menuPathLabel(path: readonly string[]): string {
  return path.join(' › ');
}

/**
 * Steps that a replay could only deliver as a raw screen point. A point is a
 * last-resort target: nothing in the flow proves it still lands on the same
 * control, so a dry run reports it as blocked until the operator turns it into
 * an element. Only clicks can carry one: a scroll target is always an element.
 */
export function pointTargetSteps(flow: FlowV2): StepV2[] {
  return flow.steps.filter(step => step.kind === 'click' && step.target.kind === 'point');
}

/** The steps that select a menu item from an application's menu bar. */
export function menuSelectSteps(flow: FlowV2): StepV2[] {
  return flow.steps.filter(step => step.kind === 'menu_select');
}

/**
 * The hovers that only move the pointer to a recorded screen point. They are
 * passive (no click, no focus) but their coordinates are bound to the screen
 * layout of the recording, so a run announces how many it will deliver before
 * it takes the foreground.
 */
export function screenHoverSteps(flow: FlowV2): StepV2[] {
  return flow.steps.filter(step => step.kind === 'hover' && step.scope.kind === 'screen');
}

/** The step kinds a fallback window can be proven for. */
const windowFallbackKinds = new Set<StepV2['kind']>(['click', 'scroll', 'type', 'paste', 'drag']);

/**
 * Every element a step must address uniquely before a fallback window may be
 * used. A drag needs both endpoints; the other input steps need their target.
 */
export function windowFallbackLocators(step: StepV2): ElementLocator[] {
  if (step.kind === 'drag') return [step.from, step.to];
  if (step.kind === 'click') return step.target.kind === 'point' ? [] : [step.target];
  if (step.kind === 'scroll' || step.kind === 'type' || step.kind === 'paste') return [step.target];
  return [];
}

/**
 * Whether this step can prove its own target inside another window of the same
 * app. A point target cannot (no control proves the coordinate), and a target
 * with no name or identifier cannot either. The runner and the dry-run summary
 * read this one predicate, so the two never drift apart.
 */
export function stepSupportsWindowFallback(step: StepV2): boolean {
  if (step.kind === 'gap' || step.kind === 'shell' || step.scope.kind !== 'window') return false;
  if (!windowFallbackKinds.has(step.kind)) return false;
  if (step.kind === 'click' && step.target.kind === 'point') return false;
  // Context-menu items are pressed through the menu surface, not a window;
  // counting them as window fallback candidates would promise a path the
  // runner never takes.
  if (step.kind === 'click' && step.target.kind === 'element' && step.target.role === 'menuitem') return false;
  const locators = windowFallbackLocators(step);
  return locators.length > 0 && locators.every(locator => isReAddressable(locator));
}

/**
 * The steps that may continue in the app's front window when the recorded title
 * names no window. A dry run announces the count; nothing is opened or read.
 */
export function windowFallbackSteps(flow: FlowV2): StepV2[] {
  return flow.steps.filter(step => stepSupportsWindowFallback(step));
}

/** The fields a point confirmation digest covers. */
export interface ConfirmedPointDigestInput {
  scope: Scope;
  point: [number, number];
  button: 'left' | 'right';
  count: number;
  secure: boolean;
}

/**
 * The unkeyed digest of the step parameters a coordinate confirmation was
 * made against. It covers only this step's own scope and click parameters:
 * there is no key, and an earlier step that moves the window or changes the
 * screen does not change it. It is a consistency check for one step's audit
 * marker, never a security boundary.
 */
export function pointConfirmDigest(step: {
  scope: Scope;
  target: { kind: 'point'; point: [number, number] } | { kind: 'element' };
  button?: 'left' | 'right'; count?: number; secure?: boolean;
}): string {
  if (step.target.kind !== 'point') {
    throw new Fault('INVALID_FLOW', 'Only a coordinate click carries a confirmation digest');
  }
  const input: ConfirmedPointDigestInput = {
    scope: step.scope,
    point: [step.target.point[0], step.target.point[1]],
    button: step.button === 'right' ? 'right' : 'left',
    count: step.count ?? 1,
    secure: step.secure === true,
  };
  return createHash('sha256').update(canonicalJson(input)).digest('hex');
}

/**
 * Whether a coordinate click carries a confirmation the operator made for the
 * step as it is now.
 *
 * - `absent`: no confirmation (or not a coordinate click);
 * - `stale`: a confirmation is present but its digest does not match the
 *   step's current scope, point, button, count or secure flag;
 * - `confirmed`: the digest matches and the step is one a confirmation can
 *   apply to (a non-secure, non-hover click with a point target).
 *
 * `parseFlowV2`, `validateFlowV2` and `hashFlowV2` never call this: a stale
 * confirmation is not a parse error. Only the dry run (and the workbench's
 * display and edit checks) read it, and a stale one only turns that step back
 * into `blocked` / `UNSAFE_POINT`.
 */
export function confirmedPointState(step: StepV2): 'confirmed' | 'stale' | 'absent' {
  if (step.kind !== 'click' || step.target.kind !== 'point') return 'absent';
  const confirmed = step.target.confirmed;
  if (confirmed === undefined) return 'absent';
  // A secure coordinate click is an explicit cancel/confirm of a system
  // authorization dialog with its own rule; a confirmation never applies to it.
  if (step.secure === true) return 'absent';
  if (confirmed.stepDigest !== pointConfirmDigest(step)) return 'stale';
  return 'confirmed';
}

/**
 * The date string a new confirmation is stamped with: UTC, millisecond
 * precision, the exact shape the contract requires.
 */
export function confirmationTimestamp(now: Date = new Date()): string {
  return now.toISOString();
}

/**
 * Coordinate clicks whose confirmation still matches the step as it is now.
 * `pointTargetSteps` keeps returning every point step; this names the subset
 * the dry run lets through for the operator to count.
 */
export function confirmedPointSteps(flow: FlowV2): StepV2[] {
  return pointTargetSteps(flow).filter(step => confirmedPointState(step) === 'confirmed');
}

/**
 * Structural dry run. It reports each step with its declared scope as
 * `resolved` and performs no launch, focus, clipboard or input operation. A
 * scope is only proven against a live window by the cross-app runner; until
 * then the report says exactly what the flow would bind, not that the window
 * exists. A step that would be replayed at a recorded point is the one
 * exception: no scope can prove that point still names the same control, so its
 * entry is `blocked` / `UNSAFE_POINT` and the overall report is `blocked`
 * while every other step still reports its own state. The flow as a whole is
 * not thrown away, and no desktop call is made for the blocked steps.
 */
export function dryRunFlowV2(flow: FlowV2): ReportV2 {
  const entries: ReportV2Entry[] = flow.steps.map(step => {
    // A recorded point click keeps working in a live replay (it clicks inside
    // the bound window), but a dry run cannot prove it: the step needs an
    // element target before the flow can pass. Mark only this step, so the
    // operator sees both the steps that are ready and the ones to fix.
    if (step.kind === 'click' && step.target.kind === 'point') {
      const state = confirmedPointState(step);
      if (state === 'confirmed' && step.target.confirmed !== undefined) {
        // The operator confirmed this coordinate. The entry passes, and its
        // message says plainly what the confirmation does not promise.
        return {
          id: step.id,
          kind: step.kind,
          scope: step.scope,
          status: 'resolved',
          atMs: 0,
          durationMs: 0,
          message: `坐标目标已由操作者确认（${step.target.confirmed.by} @ ${step.target.confirmed.at}）；` +
            '实时回放按窗口内坐标点击，窗口移动或前置步骤改变后可能失准',
        };
      }
      return {
        id: step.id,
        kind: step.kind,
        scope: step.scope,
        status: 'blocked',
        atMs: 0,
        durationMs: 0,
        code: 'UNSAFE_POINT',
        message: state === 'stale'
          ? `坐标 (${step.target.point.join(',')}) 的确认摘要与当前步骤不匹配，已失效；请在工作台重新确认或改成元素目标`
          : `坐标 (${step.target.point.join(',')}) 需改成元素目标才能通过 dry-run；` +
            '实时回放仍会点窗口内坐标',
      };
    }
    // A coordinate hover is passive: nothing is pressed, nothing takes focus,
    // and the pointer stops where the recording left it. It cannot prove that
    // point still names the same control, so the entry says exactly that.
    if (step.kind === 'hover' && step.scope.kind === 'screen') {
      const point = step.point;
      if (point === undefined) {
        throw new Fault('INVALID_FLOW', 'A coordinate hover needs its recorded screen point');
      }
      return {
        id: step.id,
        kind: step.kind,
        scope: step.scope,
        status: 'resolved',
        atMs: 0,
        durationMs: 0,
        deliveredVia: 'screen_point',
        message: `dry run 无法证明坐标 (${point.join(',')}) 仍落在录制时的同一控件上；` +
          '坐标与录制时的屏幕布局绑定',
      };
    }
    return {
      id: step.id,
      kind: step.kind,
      ...(step.kind === 'gap' || step.kind === 'shell' ? {} : { scope: step.scope }),
      status: 'resolved',
      atMs: 0,
      durationMs: 0,
    };
  });
  return {
    version: 2,
    flowId: flow.id,
    flowSha256: hashFlowV2(flow),
    startedAt: new Date().toISOString(),
    mode: 'dry-run',
    status: entries.some(entry => entry.status === 'blocked') ? 'blocked' : 'passed',
    entries,
  };
}

/** Dry-run report line, e.g. `s1 type resolved · com.apple.TextEdit · QA Notes (editor)`. */
export function describePlannedStep(step: PlannedStepV2): string {
  if (step.kind === 'hover' && step.scope?.kind === 'screen' && step.point) {
    return `${step.id} hover · 屏幕坐标 (${step.point.join(',')})`;
  }
  if (step.kind === 'menu_select' && step.scope && step.menuPath?.length) {
    return `${step.id} ${step.kind} · ${describeScope(step.scope)} · ${menuPathLabel(step.menuPath)}`;
  }
  return step.scope ? `${step.id} ${step.kind} · ${describeScope(step.scope)}` : `${step.id} ${step.kind}`;
}
