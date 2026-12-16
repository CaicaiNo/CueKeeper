import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { AppIdentitySession, IdentityFault } from './app-identity.js';
import type { IdentityDeps } from './app-identity.js';
import { evaluateAssertion } from './assertion.js';
import type { AssertionObservation } from './assertion.js';
import { findAuthorizationWindow, findSecureDialog } from './auto-checkpoint.js';
import type { AssertCheck, ElementLocator, LocatorContext, ScreenshotActual } from '@cuekeeper/shared/contracts';
import { defaultCheckpointTimeoutMs, defaultFileQuietMs, defaultWaitTimeoutMs } from '@cuekeeper/shared/contracts-v2';
import type {
  AppWaitCheck, DeliveryV2, FileExistsCheck, FileScope, FileWaitCheck, FlowV2, ProcessRunningCheck,
  ProcessScope, ReportV2, ReportV2Entry, Scope, StepV2, WindowScope, WindowWaitCheck,
} from '@cuekeeper/shared/contracts-v2';
import type { Delivery } from '@cuekeeper/shared/contracts';
import { appPathsFor } from './apps.js';
import { DesktopFault } from './desktop.js';
import type { ClickOptions, Desktop, DragEndpoint, HoverBounds, SnapshotScope, WindowInfo } from './desktop.js';
import { flowApps, menuSelectFromStep, parseFlowV2, stepSupportsWindowFallback, windowFallbackLocators } from '@cuekeeper/shared/flow-v2';
import { InstallState } from './install-state.js';
import type { InstallStateDeps } from './install-state.js';
import type { InputSourceManager } from './ime.js';
import {
  Fault, contains, elementNames, flatten, hitTest, resolve, resolveWithEvidence, toLocator,
} from '@cuekeeper/shared/locator';
import type { Located, LocatorStrategy, Node, Point, Snapshot } from '@cuekeeper/shared/locator';
import { CheckpointFault, runHandOff } from './manual-checkpoint.js';
import type { CheckpointChannel, CheckpointMetadata, CheckpointRequest } from './manual-checkpoint.js';
import { ReportV2Session } from './report-v2.js';
import type { AppIdentityRecord, StepResult } from './report-v2.js';
import {
  hasShellSecrets, planShellStep, privateShellDirectory, removeShellDirectory, runShell, shellBudget,
} from './shell.js';
import type { ShellInput } from './shell.js';
import type { ShellRunOptions } from './run.js';
import { RunLease, ScopeResolver } from './scope.js';
import type { WindowBinding } from './scope.js';
import { SystemChecks } from './system-check.js';
import type { SystemCheckDeps } from './system-check.js';
import { assertWaitCheckSupported, waitFor } from './wait.js';
import type { WaitObservation } from './wait.js';

// Cross-app replay. Every step first resolves its scope to one window of one
// running process, then prepares that window, confirms the run still owns the
// foreground, dispatches, verifies delivery and moves on. A focus the run did
// not create, a restarted process or an uncertain delivery stops the run at that
// step instead of retrying or rebinding.

export interface FlowV2RunOptions {
  desktop: Desktop;
  signal: AbortSignal;
  /** Runtime values for `input` parameters, keyed by parameter name. */
  inputs?: Readonly<Record<string, string>>;
  /** Injected identity probe/filesystem seam; production uses the native helper. */
  identityDeps?: IdentityDeps;
  /** Override identity sessions, e.g. for tests. */
  identityFor?: (app: string) => AppIdentitySession;
  /** Foreground run lease; production state lives under ~/.cuekeeper. */
  lease?: RunLease;
  leaseDirectory?: string;
  runId?: string;
  launchTimeoutMs?: number;
  /** Directory holding `baselines/<sha256>.png` next to the flow file. */
  baselineDir?: string;
  /**
   * Where a failed screenshot assertion writes `assertion-baseline.png` and
   * `assertion-actual.png`. It is `<report>.assets`, so the entry can point at
   * `assets/<stepId>/...` exactly like the v1 report.
   */
  evidenceDir?: string;
  /**
   * Input-source guard. It switches to an ASCII source before ASCII typing and
   * restores the operator's source afterwards; non-ASCII text is left alone.
   */
  ime?: InputSourceManager;
  /** Install/download/process evidence seam; production reads the local disk. */
  installState?: InstallState;
  installDeps?: InstallStateDeps;
  /** File/process state probes; production reads stat(2) and /bin/ps. */
  systemChecks?: SystemChecks;
  systemCheckDeps?: SystemCheckDeps;
  /** Streaming progress: one call per completed step. */
  onEntry?: (entry: import('@cuekeeper/shared/contracts-v2').ReportV2Entry) => void;
  /** Operator hand-off channel; a checkpoint without one blocks the run. */
  checkpoints?: CheckpointChannel;
  /**
   * Explicitly enabled automatic secure-input path. It is given the password
   * from the login keychain, types it into the active system prompt and submits
   * it; verification still uses the same secure-input/resume probes.
   */
  autoCheckpoint?: (request: CheckpointRequest) => Promise<void>;
  /** System secure input probe; a hand-off cannot prove recovery without it. */
  secureInputActive?: () => Promise<boolean>;
  /** Local user-mode shell steps; omitted means shell steps are blocked. */
  shell?: ShellRunOptions;
  /** Read-only visibility of supported macOS system dialogs. */
  systemDialogVisible?: () => Promise<boolean>;
  /**
   * Whether a secure cancel may press Escape as a last resort. When the replay
   * overlay is active, that Escape would hit the overlay's own stop hot key.
   */
  allowSyntheticEscape?: boolean;
  /** menu_select reread budget (ms) and poll interval (ms); tests shorten them. */
  menuRereadBudgetMs?: number;
  menuRereadIntervalMs?: number;
  /** Same-app/other-app foreground grace (ms) and poll interval (ms); tests shorten them. */
  sameAppFocusGraceMs?: number;
  otherAppFocusGraceMs?: number;
  focusPollMs?: number;
}

type StepOutcome = Omit<StepResult, 'status'> & { status?: 'passed' | 'failed' };

/** The steps whose first event after a window switch waits for a ready target. */
type ReadinessGatedStep = Extract<StepV2, { kind: 'click' | 'type' | 'key' }>;

const blockingCodes = new Set([
  'APP_PATH_INVALID', 'APP_AMBIGUOUS', 'APP_NOT_FOUND', 'APP_UNVERIFIED',
  'AMBIGUOUS_TARGET', 'WINDOW_NOT_FOUND', 'WINDOW_CHANGED', 'FOCUS_INTERRUPTED',
  'IDENTITY_DEPENDENCY', 'RUN_BUSY', 'RUN_LEASE_FAILED', 'INPUT_MISSING',
  'SURFACE_UNSUPPORTED', 'MANUAL_CHECKPOINT_REQUIRED', 'MANUAL_CHECKPOINT_CANCELLED',
  'MANUAL_CHECKPOINT_TIMEOUT', 'SECURE_INPUT', 'SECURE_INPUT_CANCELLED', 'SYSTEM_DIALOG_VISIBLE', 'WAIT_UNSUPPORTED',
  'UNSAFE_POINT', 'UNSAFE_TARGET', 'POINT_TARGET_UNPROVEN', 'TARGET_OBSCURED',
  'SIDEBAR_NAVIGATION_UNCONFIRMED', 'CLICK_NOT_CONFIRMED', 'DELIVERY_UNCERTAIN', 'LAUNCH_TIMEOUT',
  'COMMAND_TIMEOUT', 'TIMEOUT', 'DESKTOP_DEPENDENCY', 'UNSUPPORTED_PLATFORM',
  'DOWNLOAD_PATH_INVALID', 'DOWNLOAD_NOT_FOUND', 'DOWNLOAD_INCOMPLETE',
  'DOWNLOAD_AMBIGUOUS', 'PROCESS_MISMATCH',
  'MENU_NOT_FOUND', 'MENU_ITEM_NOT_FOUND', 'MENU_ITEM_AMBIGUOUS',
]);

// Steps that deliver input to the desktop. Before each one the run re-reads the
// system secure input flag: an unplanned password prompt stops the step.
const inputKinds = new Set<StepV2['kind']>([
  'click', 'type', 'key', 'scroll', 'drag', 'hover', 'paste', 'menu_select',
]);

// A menu that is opening or the run is waiting on is re-read within this
// wall-clock budget; a menu that is missing or unreadable for longer is
// reported as MENU_NOT_FOUND / MENU_ITEM_NOT_FOUND rather than waited on.
const defaultMenuRereadBudgetMs = 6000;
const defaultMenuRereadIntervalMs = 50;

const transientWaitCodes = new Set(['NOT_FOUND', 'WINDOW_NOT_FOUND', 'APP_NOT_FOUND', 'INCOMPLETE_TREE']);

// Paste needs a control that accepts typed text; a non-editable first responder
// would swallow Cmd+V without an error.
const pasteEditable = new Set(['textfield', 'textbox', 'textarea', 'searchfield', 'combobox']);

/** Controls a recorded point may stand in for after a window auto-location. */
const pointControlRoles = new Set([
  'button', 'checkbox', 'radio', 'radiobutton', 'switch', 'toggle', 'tab', 'link',
  'menuitem', 'menuitemcheckbox', 'menuitemradio', 'treeitem', 'row', 'cell',
  'listitem', 'outlineitem', 'outlinerow', 'pop up button', 'popupbutton',
  'segmented control', 'slider', 'stepper', 'disclosure triangle', 'menu button',
]);

/**
 * Roles that can stand for the click itself. A press action on one of these
 * is the recorded item; a press action on a group, outline or scroll area is
 * a container action, and its physical fallback lands in the container's
 * centre, not on the item the operator clicked.
 */
const pressableRoles = new Set([
  'button', 'toolbar button', 'menu button', 'pop up button', 'popupbutton',
  'checkbox', 'radio', 'radiobutton', 'switch', 'toggle', 'tab', 'link',
  'menuitem', 'menuitemcheckbox', 'menuitemradio', 'treeitem', 'row', 'cell',
  'listitem', 'outlineitem', 'outlinerow', 'statictext', 'text', 'image',
  'textfield', 'textarea', 'textbox', 'combobox', 'searchfield', 'slider',
  'segmented control', 'stepper', 'disclosure triangle',
]);

/** Containers whose hit is not proof that the point names a clickable control. */
const pointContainerRoles = new Set([
  'window', 'application', 'group', 'scrollarea', 'webarea', 'layoutarea',
  'splitgroup', 'panel', 'toolbar', 'outline', 'list', 'table', 'grid', 'text',
  'statictext', 'image', 'unknown',
]);

function pointLandsOnControl(node: Node) {
  const role = node.role.toLowerCase();
  if (node.secure || node.states.includes('hidden') || pasteEditable.has(role)) return false;
  if (pointContainerRoles.has(role)) return false;
  if (pointControlRoles.has(role)) return true;
  return (node.actions ?? []).some(action => /^(click|press|axpress)$/i.test(action));
}

function toFault(error: unknown): Fault {
  if (error instanceof Fault) return error;
  return new Fault('ACTION_FAILED', error instanceof Error ? error.message : 'Unknown error');
}

function deliveryOf(error: unknown): { delivery?: DeliveryV2 } {
  return error instanceof DesktopFault && error.delivery ? { delivery: error.delivery } : {};
}

/** A recorded element and, when one exists, the node that can press it. */
interface Actionable {
  /** The node the recorded locator resolved to. */
  node: Node;
  /** The nearest node in its chain that the driver can press. */
  press?: Node;
  /** Which ordered matcher found the node. */
  strategy?: LocatorStrategy;
  /** The ancestor evidence that separated same-named candidates. */
  matchedContext?: LocatorContext[];
}

/**
 * AppKit's "_NS:…" identifiers are assigned per window and layout. Replaying
 * one in a later window can address a different control (Installer reuses the
 * same numeric identifier for a different button), so the recorded name/path is
 * the stable address. Semantic identifiers from Chromium/Cocoa are kept.
 */
function stableLocator(locator: ElementLocator): ElementLocator {
  if (locator.identifier === undefined || !/^_NS:/.test(locator.identifier)) return locator;
  const { identifier, ...rest } = locator;
  return rest;
}

function normalizeStep(step: StepV2): StepV2 {
  if ('target' in step && step.target.kind === 'element') {
    const target = stableLocator(step.target);
    return target === step.target ? step : { ...step, target } as StepV2;
  }
  return step;
}

/** A control's identity in an operator-facing fault message. */
function describeControl(node: Node): string {
  const label = (node.name ?? node.value ?? node.text ?? '').trim() || node.identifier;
  return label ? `${node.role} "${label.slice(0, 80)}"` : node.role;
}

/**
 * The label inside a row. A Finder list row is as wide as every column, so its
 * geometric centre falls on the date/size column; a physical click there does
 * not open the file. The file name is the textfield or cell that carries the
 * row's name, and that is where the user actually clicked.
 */
function rowLabel(row: Node, name: string): Located | undefined {
  const matches: Located[] = [];
  const visit = (node: Node, path: string[]) => {
    for (const child of node.children) {
      const childPath = [...path, node.role];
      if (child.name === name || child.value === name || child.text === name) {
        matches.push({ node: child, path: [...childPath, child.role] });
      }
      visit(child, childPath);
    }
  };
  visit(row, []);
  return matches.find(entry => /^(textfield|statictext|text)$/.test(entry.node.role))
    ?? matches.find(entry => entry.node.role === 'cell')
    ?? matches[0];
}

/** The report's record of how a locator found its control. */
function locatorReport(
  locator: ElementLocator,
  strategy: LocatorStrategy,
  context?: LocatorContext[],
): NonNullable<ReportV2Entry['locator']> {
  return {
    strategy,
    role: locator.role,
    ...(locator.name === undefined ? {} : { name: locator.name }),
    ...(locator.identifier === undefined ? {} : { identifier: locator.identifier }),
    ...(locator.path === undefined ? {} : { path: locator.path }),
    ...(context === undefined || context.length === 0 ? {} : { context }),
  };
}

/** The structured same-title window evidence attached to a binding. */
function windowIdentityReport(binding: WindowBinding) {
  return binding.identity === undefined
    ? undefined
    : {
      recordedTitle: binding.identity.recordedTitle,
      selectedWindowId: binding.identity.selectedWindowId,
      selectedBy: binding.identity.selectedBy,
      candidates: binding.identity.candidates,
    };
}

function actionable(
  snapshot: Snapshot,
  locator: ElementLocator,
  { labelRow = true, openAsPress = false }: { labelRow?: boolean; openAsPress?: boolean } = {},
): Actionable {
  let found: Located;
  let strategy: LocatorStrategy | undefined;
  let matchedContext: LocatorContext[] | undefined;
  try {
    const resolution = resolveWithEvidence(snapshot, locator);
    found = resolution.located;
    strategy = resolution.strategy;
    matchedContext = resolution.context;
  } catch (error) {
    // Finder's list view names a file in the value of a textfield, while the
    // recording may address it as a row. A single name/value match is the same
    // element; anything ambiguous keeps the original NOT_FOUND.
    if (!(error instanceof Fault) || error.code !== 'NOT_FOUND' ||
        locator.identifier !== undefined || !locator.name) throw error;
    let candidates = flatten(snapshot.tree)
      .filter(({ node }) => node.name === locator.name || node.value === locator.name || node.text === locator.name);
    if (candidates.length > 1) {
      // The file name appears on the row label and on the editable text field;
      // the one that accepts input is the actionable candidate.
      const editableCandidates = candidates.filter(({ node }) => (node.actions ?? []).includes('SetValue'));
      if (editableCandidates.length === 1) {
        candidates = editableCandidates;
      } else {
        const actionableCandidates = candidates.filter(({ node }) =>
          node.ref && (node.actions ?? []).some(action => /^(click|press|rightclick)$/i.test(action)));
        if (actionableCandidates.length === 1) candidates = actionableCandidates;
      }
    }
    if (candidates.length !== 1) {
      const detail = candidates.map(({ node }) =>
        `${node.role}:${node.value ?? node.name ?? ''}[${(node.actions ?? []).join('|')}]`).join(', ');
      throw new Fault('NOT_FOUND',
        `Locator ${locator.role}:${locator.name} matched ${candidates.length} candidates fallback (${detail})`);
    }
    found = candidates[0];
    strategy = 'name-value';
  }
  if (labelRow && locator.name && /^(row|treeitem|listitem|outlinerow|outlineitem)$/.test(found.node.role)) {
    const label = rowLabel(found.node, locator.name);
    if (label) found = label;
  }
  const chain = chainTo(snapshot.tree, found.node) ?? [found.node];
  // A secure control is never pressed, nor is the container around it: a click
  // on a password field's frame is as unplanned as one on the field.
  if (found.node.secure) {
    throw new Fault('UNSAFE_TARGET', `${describeControl(found.node)} is a secure control`);
  }
  const clickable = (node: Node) => node.ref && !node.secure && (
    (node.actions ?? []).some(action => /^(click|press|axpress)$/i.test(action)) ||
    (openAsPress && (node.actions ?? []).some(action => /^(open|axopen)$/i.test(action)))
  );
  // Finder's sidebar switches folders when the row is pressed; pressing the
  // cell inside it only selects the item. Prefer the row-level container, then
  // a clickable control on the item itself, then a bare ref for older drivers.
  // A structural ancestor's AXPress can succeed without opening the item, and
  // its physical fallback would land in the container's centre; never press
  // one unless the recording named that container itself.
  const rowLevel = /^(treeitem|row|listitem|outlinerow|outlineitem)$/;
  const itemPress = (node: Node) => node === found.node || pressableRoles.has(node.role);
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    if (rowLevel.test(chain[i].role) && clickable(chain[i])) {
      return { node: found.node, press: chain[i], strategy, matchedContext };
    }
  }
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    if (clickable(chain[i]) && itemPress(chain[i])) {
      return { node: found.node, press: chain[i], strategy, matchedContext };
    }
  }
  // An older driver reports no actions but does give a reference. The window,
  // application and page roots are not controls, though: pressing one is not
  // the click the flow recorded, so the walk stops below them.
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    if (/^(window|application|webarea)$/.test(chain[i].role)) break;
    if (chain[i].ref && !chain[i].secure && itemPress(chain[i])) {
      return { node: found.node, press: chain[i], strategy, matchedContext };
    }
  }
  // Nothing in the chain carries an action reference. The element is still
  // exactly the recorded one, so a click can fall back to its own centre
  // instead of pressing a neighbouring control; a step that needs a reference
  // of its own reports which control was missing one.
  return { node: found.node, strategy, matchedContext };
}

/** The reference a step that can only press requires, or a fault naming why. */
function pressRef(target: Actionable, what: string): string {
  if (!target.press?.ref) {
    throw new Fault('UNSAFE_TARGET',
      `${describeControl(target.node)} has no action reference to ${what}; edit the step and pick the target again`);
  }
  return target.press.ref;
}

/**
 * The centre of a control that cannot be pressed. The click is physical, so the
 * point must be inside the bound window: this is the same containment the
 * coordinate path enforces, and the driver re-reads the window before delivery.
 */
function centreOf(node: Node, snapshot: Snapshot): Point {
  const bounds = node.bounds;
  if (!bounds) {
    throw new Fault('UNSAFE_TARGET',
      `${describeControl(node)} has no action reference and no bounds to click; ` +
      'edit the step and pick the target from the window again');
  }
  const window = snapshot.tree.bounds;
  const centre: Point = [
    Math.round(bounds.x + bounds.width / 2),
    Math.round(bounds.y + bounds.height / 2),
  ];
  if (contains(window, centre)) return centre;
  // A scrollable text view can report content bounds far taller than the
  // window. Its geometric centre then sits below the window and is not a place
  // the operator could have clicked. Use the centre of the visible part; it is
  // still the same control and it stays inside the window the driver proves.
  const left = window === undefined ? bounds.x : Math.max(bounds.x, window.x);
  const top = window === undefined ? bounds.y : Math.max(bounds.y, window.y);
  const right = window === undefined ? bounds.x + bounds.width : Math.min(bounds.x + bounds.width, window.x + window.width);
  const bottom = window === undefined ? bounds.y + bounds.height : Math.min(bounds.y + bounds.height, window.y + window.height);
  if (right <= left || bottom <= top) {
    throw new Fault('UNSAFE_POINT',
      `${describeControl(node)} sits outside the bound window; edit the step and pick the target again`);
  }
  const point: Point = [Math.round((left + right) / 2), Math.round((top + bottom) / 2)];
  if (!contains(window, point)) {
    throw new Fault('UNSAFE_POINT',
      `${describeControl(node)} sits outside the bound window; edit the step and pick the target again`);
  }
  return point;
}

/**
 * A semantic AX press that fails right after its window was raised is usually
 * racing the app's own re-render: the tree answered, but the control did not
 * accept a press yet. One re-read after this pause gives the app a chance to
 * settle without turning a failure into a retry loop.
 */
const clickRetryDelayMs = 300;

/**
 * A hover settles for at least this long even when the recording saw the
 * pointer leave sooner: an app that opens a tooltip or a submenu needs the
 * pointer to rest, and a next step that reads that state would otherwise race.
 */
const hoverDwellFloorMs = 400;

/**
 * The hover failures that mean "this element can no longer be proved", not
 * "the desktop is broken". Only these degrade to the recorded screen point,
 * and only when the step kept one.
 */
const hoverScreenFallbackCodes = new Set([
  'WINDOW_NOT_FOUND', 'WINDOW_CHANGED', 'AMBIGUOUS_TARGET', 'NOT_FOUND',
  // A read-only hover does not own the foreground. A system authorization
  // sheet can legitimately cover it; move to the recorded screen point, never
  // click and never raise the window.
  'HOVER_NOT_FOREGROUND',
]);

/**
 * A window that was just raised answers the accessibility read before it
 * accepts input: an Electron page in particular exposes a control's reference
 * while its press still fails. The first input after a switch therefore reads
 * the target twice, this far apart, and only delivers once both reads name the
 * same enabled control in the same place.
 */
const readinessProbeIntervalMs = 200;

/**
 * The starting bound on that proof. It is short on purpose: an app that cannot
 * expose an enabled, stable control for this long is not still loading, and the
 * run says so instead of pressing into a half-drawn page. Installer page
 * replacements get the longer cap below when no read answers at all.
 *
 * The bound grows with what the reads actually cost (see `extendProof`): a tree
 * that takes a second to read - a Finder window with a large sidebar - leaves
 * no room for the second read that has to agree with it, and refusing there
 * would report a target that is really there as "still changing". A read is not
 * a change.
 */
const readinessProofTimeoutMs = 1500;

/**
 * The hard cap on the stability phase, read time included. However slow the
 * reads are, a target that never settles stops the run here instead of hanging
 * it, and nothing is dispatched on a read that landed after this.
 */
const readinessProofMaxTimeoutMs = 4000;
/**
 * A window whose first tree read takes this long is large and/or refreshing
 * continuously (Activity Monitor's process list). Reading the whole tree a
 * second time only burns the same budget and usually catches a different
 * snapshot of the content, so one proven read is accepted after the foreground
 * is confirmed.
 */
const readinessSlowTreeMs = 1_500;
/** The first read of a slow tree may use this much of its own deadline. */
const readinessSlowTreeMaxTimeoutMs = 4_000;
/** Time allowed to confirm the foreground after a slow, single-read proof. */
const readinessSlowTreeConfirmMs = 2_500;
/** A control that is not there yet may be a page still loading (Installer). */
const readinessAbsentMaxTimeoutMs = 10_000;

/**
 * Choosing between same-titled windows is not a stability judgment: the proof
 * reads every candidate's whole tree (one driver read budget each, which a
 * Finder folder full of files can use up) before the bound window is even
 * known, and only then can it focus that window and start the two stability
 * reads. It therefore gets its own bound: the short proof above must not be
 * spent on window selection, or a target that is really there is reported as
 * never read.
 */
const readinessSelectionTimeoutMs = 3000;
/** A point fallback may wait for a sheet that the driver lists before it can read. */
const pointSelectionTimeoutMs = 5_000;
/** While the app answers ACTION_NOT_SUPPORTED, keep asking up to this cap. */
const unreadableWindowMaxTimeoutMs = 90_000;
/** Each unreadable answer buys this much more time, within the cap. */
const unreadableWindowRetryMs = 30_000;

/** Steps whose first event after a window switch waits for a ready target. */
const readinessGated = new Set<StepV2['kind']>(['click', 'type', 'key']);

/**
 * The role path inside the window a step's element target names. The driver can
 * read just that branch instead of the whole tree, which is what keeps a
 * 8,000-node Activity Monitor list from being walked for a toolbar search
 * field. A point target has no path and still reads the window (or the
 * primary-column fallback once that app is marked slow).
 *
 * Only a path rooted at the window is a branch of the window tree. Recordings
 * made by an older capture helper kept a bottom-truncated path without the
 * window root (the Electron page's last N roles); scoping a read by it walks
 * the wrong branch from the top and returns a tree with nothing in it. Such a
 * step is read whole, and its unique role+name resolves it (see
 * `resolveWithEvidence`, which refuses to guess when the name is shared).
 */
function snapshotScopeOf(step: StepV2 | undefined): SnapshotScope | undefined {
  if (step === undefined) return undefined;
  const target = (step as { target?: unknown }).target;
  if (target === null || typeof target !== 'object') return undefined;
  const locator = target as { kind?: unknown; path?: unknown };
  if (locator.kind !== 'element' || !Array.isArray(locator.path)) return undefined;
  const path = locator.path.filter(
    (role): role is string => typeof role === 'string' && role.length > 0,
  );
  if (path[0] !== 'window') return undefined;
  const trimmed = path.slice(1);
  return trimmed.length ? { path: trimmed } : undefined;
}

/** A read the proof cannot use because the window was not there yet. */
const readinessTransientCodes = new Set([...transientWaitCodes, 'WINDOW_CHANGED']);

/**
 * True when a step leaves a window the run raised in front of the next step.
 * A wait and a hover take no focus, so their declared hand-off is not one.
 */
function switchesWindow(step: StepV2): boolean {
  if (step.kind === 'activate_app' || step.kind === 'focus_window') return true;
  // A menu selection presses a menu bar item; it declares no hand-off and
  // does not take the readiness gate from the step that follows.
  if (step.kind === 'wait' || step.kind === 'hover' || step.kind === 'menu_select') return false;
  return (step as { focusAfter?: Scope }).focusAfter !== undefined;
}

/**
 * A Finder sidebar item exists in every Finder window. Its presence therefore
 * cannot prove which same-titled window the recording meant; the operator's
 * focused/activated window is the only honest choice.
 */
function finderSidebarStep(step: StepV2): boolean {
  if (step.kind !== 'click' || step.scope.app !== 'com.apple.finder' ||
      step.target.kind !== 'element') return false;
  return /^window\/splitgroup\/scrollarea\/outline\//.test((step.target.path ?? []).join('/'));
}

/** Finder's content views. A file item's name lives here, not in the sidebar. */
const finderViewNames = /^(列表视图|图标视图|分栏视图|画廊视图|as list|as icons|as columns|as gallery|list view|icon view|column view|gallery view)$/i;

/**
 * How long a Finder click may take to show its selection. A working AXPress
 * and a posted physical click both select synchronously; this only absorbs a
 * repaint.
 */
const finderClickSettleMs = 120;

/** Roles a Finder file item is exposed as, one per view. */
const finderFileRoles = new Set([
  'textfield', 'statictext', 'image', 'group', 'cell', 'row',
  'treeitem', 'listitem', 'outlinerow', 'outlineitem',
]);

/**
 * Whether a Finder node lives in a content view. The sidebar, the path bar and
 * the toolbar are not content: a click there is navigation or a command, and
 * a file's selection state says nothing about it.
 */
function finderContentChain(chain: Node[]): boolean {
  return chain.some(node => node.role === 'browser') ||
    chain.some(node => (node.role === 'list' || node.role === 'outline') &&
      finderViewNames.test((node.name ?? '').trim()));
}

/** The label a Finder item carries: its name, or the name in a field's value. */
function finderItemLabel(node: Node): string {
  return (node.name ?? node.value ?? node.text ?? '').trim();
}

/** Finder appends the file size to an icon's label ("name、45 MB"). */
function finderLabelMatches(label: string, wanted: string): boolean {
  if (label === wanted) return true;
  return ['、', ',', ' —', ' -'].some(separator => label.startsWith(`${wanted}${separator}`));
}

/**
 * The content item a recorded Finder file name addresses. The click helper can
 * name a file item as a group while the window tree spells the same file as a
 * textfield value (column/list view) or an image with a size suffix (icon
 * view). Resolving to the content item keeps the click off the path bar's copy
 * of the name and off a look-alike elsewhere in the window.
 */
function finderContentLocator(snapshot: Snapshot, name: string): ElementLocator | undefined {
  const wanted = name.trim();
  if (!wanted) return undefined;
  const exact: Node[] = [];
  const prefixed: Node[] = [];
  const visit = (node: Node, chain: Node[]) => {
    const here = [...chain, node];
    if (finderFileRoles.has(node.role) && finderContentChain(here)) {
      const label = finderItemLabel(node);
      if (label === wanted) exact.push(node);
      else if (finderLabelMatches(label, wanted)) prefixed.push(node);
    }
    for (const child of node.children) visit(child, here);
  };
  visit(snapshot.tree, []);
  const candidates = exact.length ? exact : prefixed;
  // A file name can appear on the item and in a preview pane. The item roles
  // are the controls a click can address; a label copy is the last resort.
  const rank = (node: Node) =>
    node.role === 'textfield' || node.role === 'cell' || node.role === 'row' || node.role === 'image'
      ? 0 : node.role === 'group' ? 1 : 2;
  const best = Math.min(...candidates.map(rank));
  const top = candidates.filter(node => rank(node) === best);
  if (top.length !== 1) return undefined;
  const label = finderItemLabel(top[0]);
  if (!label) return undefined;
  return { kind: 'element', role: top[0].role, name: label };
}

/** Whether the named file item, or the row that holds it, is selected. */
function finderItemSelected(snapshot: Snapshot, wanted: string): boolean {
  const visit = (node: Node, chain: Node[]): boolean => {
    const here = [...chain, node];
    if (node.states.includes('selected') && finderContentChain(here)) {
      const label = finderItemLabel(node);
      if (label && finderLabelMatches(label, wanted)) return true;
      const named = flatten(node).some(entry => {
        const child = finderItemLabel(entry.node);
        return child !== '' && finderLabelMatches(child, wanted);
      });
      if (named) return true;
    }
    return node.children.some(child => visit(child, here));
  };
  return visit(snapshot.tree, []);
}

/** What must hold still for two reads to prove the same control. */
function readinessSignature(node: Node): string {
  const bounds = node.bounds;
  return `${node.role}|${node.name ?? ''}|${node.identifier ?? ''}|` +
    (bounds ? `${bounds.x},${bounds.y},${bounds.width},${bounds.height}` : 'no-bounds');
}

/** The same proof for a step that names no control: the bound window itself. */
function windowReadinessSignature(snapshot: Snapshot): string {
  const bounds = snapshot.tree.bounds;
  return `${snapshot.windowId}|` +
    (bounds ? `${bounds.x},${bounds.y},${bounds.width},${bounds.height}` : 'no-bounds');
}

/** One read of the bound window, reduced to what the proof compares. */
interface ReadinessRead {
  /** Empty when this read proves nothing yet; two equal non-empty values pass. */
  signature?: string;
  /** Why this read did not prove the target, for the timeout message. */
  problem: string;
  /** The step's own refusal applies (secure or unpressable target); it reports it. */
  refuse?: boolean;
  /**
   * What this read saw, short enough for a timeout message. A slow target that
   * never settles names every read and where each one found it, so "still
   * changing" is never reported without the evidence behind it.
   */
  observed?: string;
}

/** Where a control was, and the state that made it unusable. */
function describeObservedNode(node: Node): string {
  const bounds = node.bounds;
  const where = bounds
    ? ` at ${bounds.x},${bounds.y} ${bounds.width}×${bounds.height}`
    : ' (no bounds)';
  const state = node.secure ? ' (secure)' : node.states.includes('disabled') ? ' (disabled)' : '';
  return `${describeControl(node)}${where}${state}`;
}

/** What one read saw of the bound window, for a timeout message. */
function describeObservedWindow(snapshot: Snapshot): string {
  const bounds = snapshot.tree.bounds;
  return bounds
    ? `the window at ${bounds.x},${bounds.y} ${bounds.width}×${bounds.height}`
    : 'the window (no bounds)';
}

/** The reads a timed-out proof made, so the message says where each one saw it. */
function describeProofReads(reads: ReadinessRead[]): string {
  // Consecutive reads that saw the same thing are one entry: a target that is
  // simply absent, or simply disabled, does not repeat for every read. A read
  // without a normal observation (no window bounds, an ambiguous target) still
  // reports the reason it was counted, so no adopted read silently disappears.
  const entries: { first: number; last: number; observed: string }[] = [];
  reads.forEach((read, index) => {
    const observed = read.observed ?? read.problem;
    const previous = entries[entries.length - 1];
    if (previous !== undefined && previous.observed === observed) {
      previous.last = index + 1;
      return;
    }
    entries.push({ first: index + 1, last: index + 1, observed });
  });
  if (!entries.length) return '';
  // Every distinct observation is kept: a timeout message that elides the middle
  // reads hides exactly the evidence that says whether the target moved, so only
  // consecutive identical observations are folded (above), never a range.
  return entries.map(entry =>
    `read ${entry.first === entry.last ? entry.first : `${entry.first}–${entry.last}`}: ${entry.observed}`)
    .join('; ');
}

/** One same-titled candidate the gate read while choosing which window to use. */
interface SameTitleRead {
  windowId: string;
  title: string;
  /** Reads started for this window, including a read that never answered. */
  attempts: number;
  /** Latest state; `reading` means the last read had not answered when it ended. */
  outcome: 'reading' | 'holds' | 'missing' | 'ambiguous' | 'error';
  /** The target description, or the driver error code for an unreadable window. */
  detail: string;
}

/**
 * The tree one candidate was read from, kept for the chosen window: choosing a
 * window reads the tree that proves the target is in it, so the stability proof
 * can start from that read instead of paying for the same whole-tree read twice.
 */
interface CandidateRead {
  snapshot: Snapshot;
  /** What the read cost, so the proof's budget follows how slow reads are. */
  tookMs: number;
}

/** One candidate read's settled answer, kept when it lands after its round. */
type SettledCandidateRead = { snapshot?: Snapshot; fault?: Fault; tookMs: number };

/**
 * What one same-titled candidate has shown across the rounds of one selection.
 * A read still in flight is kept (`pending`) and awaited on the next round
 * instead of being started again, and a tree that already proved the target
 * (`holds`) is reused without a second whole-tree read.
 */
interface SelectionRecord {
  window: WindowInfo;
  attempts: number;
  outcome?: 'holds' | 'missing' | 'ambiguous' | 'error' | 'unreadable';
  detail?: string;
  snapshot?: Snapshot;
  tookMs?: number;
  /** A read started for this candidate that has not settled yet. */
  pending?: Promise<SettledCandidateRead>;
  /** The round that last settled a result for this candidate. */
  settledRound?: number;
}

/**
 * The wait policy of one selection between same-titled windows. The gate
 * extends the selection deadline while a candidate read is still in flight or
 * unread (an unanswered read is not "does not hold"), and locks a tree that
 * already proved the target instead of failing at the 3 s selection budget.
 */
interface SelectionGate {
  records: Map<string, SelectionRecord>;
  /** Current selection deadline on the performance.now clock. */
  deadline(): number;
  /** The decision taken when the deadline passed while reads were outstanding. */
  decision(): SelectionDecision | undefined;
  /** Resolved when a decision interrupts an outstanding read. */
  wake(): Promise<void>;
  /** Candidates of this round not yet concluded; 0 means nothing left to wait for. */
  inProgress(): number;
  /** Called when the selection deadline has passed while a round is in progress. */
  reachedDeadline(): void;
}

type SelectionDecision =
  | { kind: 'lock'; window: WindowInfo; read?: CandidateRead }
  | { kind: 'conclude' };

/** One candidate read starting or finishing, reported as it happens. */
type SameTitleReadEvent =
  | { phase: 'start'; windowId: string; title: string }
  | {
    phase: 'done';
    windowId: string;
    title: string;
    outcome: 'holds' | 'missing' | 'ambiguous' | 'error';
    detail: string;
  };

/**
 * Folds a read event into the per-window list a proof reports from. A start is
 * recorded before the driver is asked, so a read that never answers is still
 * named, with the number of attempts made.
 */
function noteSameTitleRead(reads: SameTitleRead[], event: SameTitleReadEvent): void {
  let read = reads.find(candidate => candidate.windowId === event.windowId);
  if (read === undefined) {
    read = {
      windowId: event.windowId,
      title: event.title,
      attempts: 0,
      outcome: 'reading',
      detail: 'the read has not answered',
    };
    reads.push(read);
  }
  if (event.phase === 'start') {
    read.attempts += 1;
    read.outcome = 'reading';
    read.detail = 'the read has not answered';
    return;
  }
  read.outcome = event.outcome;
  read.detail = event.detail;
}

/** `w-22 "下载"`, the way a fault message names one candidate. */
function windowLabel(read: { windowId: string; title: string }): string {
  return `${read.windowId} "${read.title}"`;
}

/**
 * What the gate learned from the same-titled windows it read. A proof that ran
 * out says which windows were tried, how many reads each took, and what each of
 * them lacked, so a target that is really there is never reported as a bare
 * "0 reads".
 */
function describeSameTitleReads(reads: SameTitleRead[]): string {
  if (!reads.length) return '';
  const parts = reads.map(read => {
    const what = read.outcome === 'holds' ? `held ${read.detail}` :
      read.outcome === 'missing' ? `no ${read.detail}` :
      read.outcome === 'ambiguous' ? `${read.detail} was ambiguous in it` :
      read.outcome === 'reading' ? 'the read had not answered' :
      `read failed (${read.detail})`;
    return `${windowLabel(read)} (${read.attempts} read${read.attempts === 1 ? '' : 's'}): ${what}`;
  });
  return `${reads.length} same-title window${reads.length === 1 ? '' : 's'} read ` +
    `(${parts.join('; ')})`;
}

/**
 * What a type step's characters are typed into, decided once and shared by the
 * readiness proof and the dispatch, so the field that is proved is the field
 * that is typed into.
 */
type TypeDispatch =
  /** `type <ref> --stdin`, optionally after clicking the field for focus. */
  | {
    via: 'reference'; node: Node; clickFirst: boolean;
    strategy?: LocatorStrategy; matchedContext?: LocatorContext[];
  }
  /** Click the rename field, then type into the first responder it becomes. */
  | { via: 'rename-field'; node: Node }
  /** Finder's inline rename editor: click the row's name column, then type. */
  | { via: 'inline-rename' }
  /** The focused cell/row hosts the editor: type into the first responder. */
  | { via: 'focused-host'; node: Node }
  /** More than one control claims the characters; dispatch does not guess. */
  | { via: 'ambiguous'; reason: string }
  /** The step's own dispatch refuses this target. */
  | { via: 'refused'; reason: string };

/** A locator's identity in a readiness fault message. */
function describeLocator(locator: ElementLocator): string {
  const name = (locator.name ?? '').trim();
  if (name) return `${locator.role ?? 'element'} "${name.slice(0, 80)}"`;
  return locator.identifier
    ? `${locator.role ?? 'element'} [${locator.identifier}]`
    : (locator.role ?? 'the target');
}

/** What a gated step acts on, for a readiness fault message. */
function describeTarget(step: ReadinessGatedStep): string {
  if (step.kind === 'key') return 'the bound window';
  if (step.kind === 'click' && step.target.kind === 'point') return 'the bound window';
  return describeLocator(step.target as ElementLocator);
}

/**
 * What a step's window test asks a candidate tree for, in the wording of a
 * candidate-read diagnostic (the target itself, not the bound window).
 */
function describeTargetOf(step: StepV2): string {
  const { points, locators } = windowTestInputs(step);
  return [...locators.map(describeLocator), ...points.map(point => `the point ${point.join(',')}`)]
    .join(' and ') || 'the target';
}

/**
 * Container roles whose recorded point is the sub-control the operator aimed
 * at. Centering a card because the card's own bounds moved away from that point
 * hovers a different place and can miss the tooltip the next step needs.
 */
const hoverContainerRoles = new Set([
  'group', 'webarea', 'scrollarea', 'layoutarea', 'splitgroup', 'toolbar', 'panel', 'unknown',
]);

/** Whether a recorded point is kept for this resolved control. */
function hoverKeepsPoint(node: Node, recorded: Point | undefined) {
  return recorded !== undefined &&
    (!node.bounds || contains(node.bounds, recorded) || hoverContainerRoles.has(node.role));
}

/**
 * The screen point a hover rests on. A recorded control-relative offset is the
 * strongest evidence: it follows the control and its window. Without one the
 * absolute point is kept while it is still inside the window; a point outside
 * the moved window falls back to the resolved control's centre, so a window
 * drag cannot turn every later hover into an unsafe coordinate.
 */
function hoverPoint(
  node: Node, recorded: Point | undefined, snapshot: Snapshot, offset?: Point,
): Point {
  if (offset && node.bounds) {
    const point: Point = [
      Math.round(node.bounds.x + offset[0]),
      Math.round(node.bounds.y + offset[1]),
    ];
    if (contains(snapshot.tree.bounds, point)) return point;
  }
  if (recorded && contains(snapshot.tree.bounds, recorded) && hoverKeepsPoint(node, recorded)) {
    return recorded;
  }
  if (!node.bounds) {
    throw new Fault('HOVER_UNRESOLVED', `${describeControl(node)} has no bounds to move to`);
  }
  const centre: Point = [
    Math.round(node.bounds.x + node.bounds.width / 2),
    Math.round(node.bounds.y + node.bounds.height / 2),
  ];
  if (!contains(snapshot.tree.bounds, centre)) {
    throw new Fault('UNSAFE_POINT', `${describeControl(node)} sits outside the bound window`);
  }
  return centre;
}

/** Whether one locator resolves to a node inside another locator's node. */
function locatorInNode(snapshot: Snapshot, outer: ElementLocator, inner: ElementLocator): boolean {
  try {
    const parent = resolve(snapshot, outer).node;
    const child = resolve(snapshot, inner).node;
    return flatten(parent).some(({ node }) => node === child);
  } catch {
    return false;
  }
}

/** A stable key for one click target, for pinning a fallback proof. */
function clickLocatorKey(locator: ElementLocator): string {
  return JSON.stringify([locator.role, locator.name, locator.identifier, locator.path, locator.index]);
}

/** The item a right click on a container really targets. */
function rightClickTarget(snapshot: Snapshot, button: string | undefined, locator: ElementLocator): ElementLocator {
  if (button !== 'right') return locator;
  const containers = new Set(['outline', 'list', 'table', 'tree', 'group', 'scrollarea']);
  if (!containers.has(locator.role ?? '')) return locator;
  // Only a selected item inside the recorded container is this step's target;
  // another outline's selection is not evidence for this right click.
  let container: Node;
  try {
    container = resolve(snapshot, locator).node;
  } catch {
    return locator;
  }
  const selected = flatten(container).filter(({ node }) => node.ref && node.states.includes('selected'));
  // The file name in Finder's list view is a textfield that accepts RightClick;
  // the row around it may only accept Click.
  const rightClickable = selected.filter(({ node }) => (node.actions ?? []).includes('RightClick'));
  if (rightClickable.length === 1) {
    const locator = toLocator(snapshot, rightClickable[0]);
    if (!locator.name) locator.name = rightClickable[0].node.value ?? '';
    return locator;
  }
  const item = selected.filter(({ node }) =>
    /^(row|cell|treeitem|listitem|outlinerow|outlineitem|textfield)$/.test(node.role));
  if (item.length !== 1) return locator;
  return toLocator(snapshot, item[0]);
}

/**
 * A point inside the file-name column of a row. Finder's inline rename editor
 * replaces the name textfield without exposing a new AX node, so replay keeps
 * this point to click into the editor and give it keyboard focus.
 */
function rowNamePoint(node: Node): Point | undefined {
  if (!/^(treeitem|row|listitem|outlinerow|outlineitem)$/.test(node.role)) return undefined;
  const cell = node.children.find(child => child.role === 'cell');
  const label = cell?.children.find(child => /^(textfield|statictext)$/.test(child.role))
    ?? cell?.children.find(child => child.role === 'image');
  const bounds = label?.bounds ?? cell?.bounds;
  if (!bounds || bounds.width < 2 || bounds.height < 2) return undefined;
  return [
    bounds.x + Math.min(bounds.width / 2, 24),
    bounds.y + bounds.height / 2,
  ];
}

/** Root-to-node chain in the window tree, or undefined when the node is absent. */
function chainTo(tree: Node, target: Node): Node[] | undefined {
  if (tree === target) return [tree];
  for (const child of tree.children) {
    const chain = chainTo(child, target);
    if (chain) return [tree, ...chain];
  }
  return undefined;
}

/**
 * A click target without a name or an identifier proves nothing: the recording
 * saw an element it could not address, so any same-role element in the window
 * would satisfy it. Refusing here is what keeps an unnamed AXTextField from
 * being clicked silently. An identifier is an identity of its own — Chromium's
 * AXDOMIdentifier and Cocoa's AXIdentifier address controls that carry no name.
 */
function addressable(locator: ElementLocator): ElementLocator {
  if (locator.name === '' && !locator.identifier) {
    throw new Fault('AMBIGUOUS',
      'A recorded element target has no name or identifier; edit the step into a named element before replay');
  }
  return locator;
}

/**
 * What a step asks a window's tree about: the recorded points it must contain
 * and the element locators it must address.
 */
function stepScopeApp(step: StepV2): string {
  return (step as { scope?: { app?: string } }).scope?.app ?? '';
}

function windowTestInputs(step: StepV2): { points: Point[]; locators: ElementLocator[] } {
  const points: Point[] = [];
  const locators: ElementLocator[] = [];
  if (step.kind === 'click') {
    if (step.target.kind === 'point') points.push(step.target.point);
    else locators.push(step.target);
  } else if (step.kind === 'hover') {
    // A screen hover has no element to test a window with.
    if ('target' in step) locators.push(step.target);
  } else if (step.kind === 'scroll' || step.kind === 'type' || step.kind === 'paste') {
    locators.push(step.target);
  } else if (step.kind === 'drag') {
    locators.push(step.from, step.to);
  }
  return { points, locators };
}

/**
 * The test a window must pass to be the one a step was recorded in. A window
 * holds the step when it contains the recorded point, or when its tree
 * addresses the recorded element exactly once. A test returns undefined when
 * the tree cannot rule the window in or out.
 */
function windowTest(step: StepV2): ((snapshot: Snapshot) => boolean | undefined) | undefined {
  const { points, locators } = windowTestInputs(step);
  if (!points.length && !locators.length) return undefined;
  return snapshot => {
    if (points.length && !snapshot.tree.bounds) return undefined;
    if (!points.every(point => contains(snapshot.tree.bounds, point))) return false;
    try {
      for (const locator of locators) resolve(snapshot, addressable(locator));
      return true;
    } catch (error) {
      return error instanceof Fault && error.code === 'NOT_FOUND' ? false : undefined;
    }
  };
}

function dragEndpoint(snapshot: Snapshot, locator: ElementLocator): DragEndpoint {
  const { node } = resolve(snapshot, locator);
  if (!node.ref) throw new Fault('UNSAFE_TARGET', 'Drag endpoint has no action reference');
  if (node.secure) throw new Fault('UNSAFE_TARGET', 'Drag endpoint is secure');
  return { ref: node.ref };
}

/** Wheel intent a semantic scroll posts, from either scroll shape. */
function scrollIntent(step: Extract<StepV2, { kind: 'scroll' }>): {
  direction: 'up' | 'down' | 'left' | 'right'; amount: number;
} {
  if ('direction' in step) return { direction: step.direction, amount: step.amount };
  const { deltaX, deltaY } = step;
  const vertical = Math.abs(deltaY) >= Math.abs(deltaX) && deltaY !== 0;
  const magnitude = Math.abs(vertical ? deltaY : deltaX);
  return {
    direction: vertical ? (deltaY > 0 ? 'up' : 'down') : (deltaX > 0 ? 'right' : 'left'),
    amount: Math.max(1, Math.min(1000, Math.round(magnitude))),
  };
}

/** A wait's scope and condition for the timeout message; never a captured value. */
function waitDescription(step: Extract<StepV2, { kind: 'wait' }>): string {
  const check = step.check as { kind: string; equals?: boolean; expect?: { property?: string } };
  if (step.scope.kind === 'file') {
    const name = 'name' in step.scope ? step.scope.name : `*${step.scope.suffix}`;
    return `file ${name}; ${check.kind}`;
  }
  const condition = check.kind === 'element' || check.kind === 'window'
    ? (check.expect?.property ?? 'condition')
    : `${check.kind} = ${String(check.equals)}`;
  const scope = step.scope.kind === 'app'
    ? `app ${step.scope.app}`
    : `window ${step.scope.app}/${step.scope.windowKey}`;
  return `${scope}; ${condition}`;
}

function assertionOutcome(observation: AssertionObservation): StepOutcome {
  if (observation.passed) {
    return observation.message === undefined ? {} : { message: observation.message };
  }
  return {
    status: 'failed',
    code: observation.code ?? 'ASSERTION_FALSE',
    message: observation.message ?? 'Assertion did not match',
  };
}

function isScreenshotActual(value: AssertionObservation['actual']): value is ScreenshotActual {
  return typeof value === 'object' && value !== null && 'frameWidth' in value && 'frameHeight' in value;
}

/** The recorded title a first window bind searches for, per app. */
function recordedTitles(flow: FlowV2): Map<string, string> {
  const titles = new Map<string, string>();
  for (const step of flow.steps) {
    if (step.kind === 'gap' || step.kind === 'shell' || step.scope.kind !== 'window') continue;
    if (!titles.has(step.scope.app)) titles.set(step.scope.app, step.scope.windowTitle);
  }
  return titles;
}

class StepRunner {
  constructor(private readonly ctx: {
    desktop: Desktop;
    resolver: ScopeResolver;
    signal: AbortSignal;
    inputs: Readonly<Record<string, string>>;
    install: InstallState;
    system: SystemChecks;
    appPaths: Readonly<Record<string, string>>;
    baselineDir?: string;
    evidenceDir?: string;
    ime?: InputSourceManager;
    checkpoints?: CheckpointChannel;
    autoCheckpoint?: (request: CheckpointRequest) => Promise<void>;
    secureInputActive?: () => Promise<boolean>;
    systemDialogVisible?: () => Promise<boolean>;
    /** True when a checkpoint in the flow makes secure-state proof mandatory. */
    requireSecureState: boolean;
    /** False while the replay overlay owns Escape as its stop key. */
    allowSyntheticEscape: boolean;
    /** menu_select reread budget and poll interval (tests use a short budget). */
    menuRereadBudgetMs?: number;
    menuRereadIntervalMs?: number;
    shell?: ShellRunOptions;
  }) {}

  private get menuRereadBudgetMs() { return this.ctx.menuRereadBudgetMs ?? defaultMenuRereadBudgetMs; }
  private get menuRereadIntervalMs() { return this.ctx.menuRereadIntervalMs ?? defaultMenuRereadIntervalMs; }

  private get desktop() { return this.ctx.desktop; }
  private get resolver() { return this.ctx.resolver; }
  private get signal() { return this.ctx.signal; }

  /** The element the last left click landed on, for a container's context menu. */
  private lastClickTarget?: ElementLocator;
  /** Where that click landed, so a rename field can be found in place. */
  private lastClickPoint?: Point;
  /** Where a right click landed, so its context menu is found at replay time. */
  private lastRightClickPoint?: Point;
  /** True after a Rename menu item opened Finder's inline editor. */
  private inlineRename = false;
  /** A point in the clicked row's name column, for focusing the inline editor. */
  private lastRowNamePoint?: Point;
  /** True after this run raised a window; the next input proves its target first. */
  private pendingWindowSwitch = false;
  /** The step after the one being run, so a checkpoint can read a recorded cancel. */
  private upcomingStep?: StepV2;

  /** Per-step file stability memory: size, mtime and when they last changed. */
  private readonly fileStability = new Map<string, { size: number; mtimeMs: number; since: number }>();

  async run(step: StepV2, nextStep?: StepV2): Promise<StepOutcome> {
    step = normalizeStep(step);
    this.upcomingStep = nextStep;
    this.signal.throwIfAborted();
    if (step.kind === 'drag' && (step.path?.length ?? 0) > 0) {
      // P2 has no raw coordinates: a recorded pointer path cannot be proven to
      // belong to the bound window, so the step stops instead of replaying it.
      throw new Fault('UNSAFE_POINT', 'P2 replay does not accept recorded pointer paths');
    }
    // A password prompt the flow did not declare is an unknown secure interface.
    // The one exception is the explicit cancel/close click the operator recorded
    // to end that prompt; the password itself is never part of the flow.
    const secureClick = step.kind === 'click' && step.secure === true;
    if (inputKinds.has(step.kind) && !secureClick) {
      await this.guardSecureInput();
      if (await this.ctx.systemDialogVisible?.()) {
        throw new Fault('SYSTEM_DIALOG_VISIBLE', 'A macOS system dialog is already visible before automatic input');
      }
    }
    // A context-menu item is pressed through the menu's own surface, whose
    // open-and-retry path already outlasts a repaint; it consumes the switch
    // without the readiness proof (which reads a window, not a menu).
    if (step.kind === 'click' && step.target.kind === 'element' && step.target.role === 'menuitem') {
      this.pendingWindowSwitch = false;
    }
    const outcome = await this.dispatch(step);
    if (switchesWindow(step)) this.pendingWindowSwitch = true;
    return { ...outcome, ...await this.handOff(step) };
  }

  /**
   * The readiness proof for the first input after a window switch. It resolves
   * the bound window, brings it forward and reads it twice, readinessProbeIntervalMs
   * apart, and hands back the window and the exact snapshot the step will
   * dispatch from. Each read proves the target the step itself will act on, with
   * the step's own selection rules: the same enabled control in the same place,
   * on the same window of the same process instance. Only a read-only resolve is
   * used — preparing a window is the step's own business.
   *
   * The proof runs in two bounded phases: choosing the window (which may read
   * every same-titled candidate's tree) and proving the chosen target stable.
   * Each phase has its own monotonic deadline and cancellation, and evidence
   * that lands at or past a phase's deadline is refused before it is adopted,
   * before the budget switches, and before any focus or delivery — including a
   * driver call that never answers or that blocks the event loop past the
   * deadline. Nothing is dispatched on late evidence.
   */
  private async awaitReadyWindow(
    step: ReadinessGatedStep,
    fallback?: (candidate: WindowInfo) => Promise<Snapshot>,
    fallbackToActivated = false,
    fallbackAll = false,
  ): Promise<{ binding: WindowBinding; snapshot: Snapshot }> {
    // The same same-title disambiguation the step itself will use: the gate must
    // not turn a window the flow can prove into an ambiguity, and a window that
    // does not hold the target yet is "not ready", not ambiguous. Choosing reads
    // each candidate's tree before the bound window is known; those reads are
    // kept so a proof that runs out can name every window it tried, how many
    // reads it took, and what each one lacked.
    const candidates: SameTitleRead[] = [];
    /**
     * The tree the window choice itself read. Choosing between same-titled
     * windows reads whole trees; the one that proved the chosen window holds
     * the target is exactly the first read the stability proof would ask for,
     * so it is kept instead of paying for the same tree twice.
     */
    let selectionRead: CandidateRead | undefined;
    // The fallback proof's own tree is also the first stability read: it was
    // taken inside this proof's budget and the step dispatches from it, so it is
    // not read again just to count a read.
    let proved: Snapshot | undefined;
    let provedTookMs = 0;
    let pinnedTarget: string | undefined;

    let fallbackUsed = this.resolver.hasFallback(step.scope.windowKey);
    const fallbackProof = fallback === undefined ? undefined : async (candidate: WindowInfo) => {
      const started = performance.now();
      const snapshot = await fallback(candidate);
      provedTookMs = performance.now() - started;
      proved = snapshot;
      fallbackUsed = true;
      return snapshot;
    };
    /** Cancelled when the current phase ends; a read that starts after it is refused. */
    const cancel = new AbortController();
    /**
     * What earlier rounds of this selection proved or started. A same-titled
     * window that already holds the target is preferred (its tree is re-used
     * without a new read), a read still in flight is awaited instead of being
     * started again, and a read that has not answered yet keeps the deadline
     * open instead of being counted as "does not hold".
     */
    const selectionRecords = new Map<string, SelectionRecord>();
    let selectionDecision: SelectionDecision | undefined;
    /**
     * The window the target proved and the choice locked. Later rounds keep
     * every read on it; a transient read failure of the bound window never
     * re-opens the choice, so another same-titled window cannot be bound by a
     * single fresh read (a focused twin holding the same control included).
     */
    let lockedWindowId: string | undefined;
    let selectionRound = 0;
    let selectionInProgress = 0;
    /** The candidate window ids of the current round. */
    let selectionWindows: string[] = [];
    /** Current selection deadline is the shared phase deadline `deadline`. */
    const selectionGate: SelectionGate = {
      records: selectionRecords,
      deadline: () => deadline,
      decision: () => selectionDecision,
      wake: () => wake.promise,
      inProgress: () => selectionInProgress,
      reachedDeadline: () => selectionDeadlinePassed(),
    };
    const makeWake = () => {
      let resolve!: () => void;
      const promise = new Promise<void>(done => { resolve = done; });
      return { promise, reset: makeWake, resolve };
    };
    let wake = makeWake();
    /**
     * The selection budget ran out. Outstanding reads are not "does not hold":
     * when a candidate already proved the target, lock it and let the proof of
     * that window continue; when the remaining candidates are ambiguous or hold
     * in numbers that are already a refusal, conclude; otherwise give the
     * unread candidates and the reads still in flight more time, up to the
     * absence ceiling.
     */
    const selectionDeadlinePassed = () => {
      if (selectionDecision !== undefined) return;
      if (!selecting) return;
      const records = [...selectionRecords.values()];
      const settledHolders = records.filter(record =>
        record.outcome === 'holds' && record.snapshot !== undefined);
      const ambiguous = records.filter(record => record.outcome === 'ambiguous');
      // Any candidate whose state for this round is not settled yet: never
      // read, or a read still in flight. A settled miss is not outstanding.
      const outstanding = records.some(record =>
        record.pending !== undefined || record.outcome === undefined);
      // A target this proof has already read in two windows cannot be locked to
      // one of them by timing out (HAOC-219: "the choice is ambiguous" must name
      // every window it read, so each candidate is still read once).
      // A candidate never read yet still holds the answer: locking one holder
      // while another window is unread would let timing, not evidence, pick
      // between two candidates. Only candidates that could not be read yet are
      // skipped here; those are retried inside the stability phase.
      const unreadCandidates = selectionWindows.filter(id => {
        const record = selectionRecords.get(id);
        return record === undefined || record.outcome === undefined && record.pending === undefined;
      }).length;
      if (ambiguous.length || settledHolders.length > 1) {
        selectionDecision = { kind: 'conclude' };
        wake.resolve();
        return;
      }
      if (settledHolders.length === 1 && unreadCandidates === 0 && ambiguous.length === 0) {
        const holder = settledHolders[0];
        selectionDecision = {
          kind: 'lock', window: holder.window,
          read: { snapshot: holder.snapshot!, tookMs: holder.tookMs ?? 0 },
        };
        wake.resolve();
        return;
      }
      if ((!outstanding && unreadCandidates === 0) || selectionInProgress === 0) return;
      const next = Math.min(selectionCapAt,
        Math.max(deadline, performance.now() + readinessSlowTreeMaxTimeoutMs));
      if (next > deadline) {
        deadline = next;
        arm(deadline);
      }
    };
    const pick = async (windows: WindowInfo[]) => {
      // This round's own evidence decides why nothing was chosen. Folding every
      // round into one accumulator would let a stale "holds" from an earlier
      // round be mistaken for a second window holding the target now.
      const round: SameTitleRead[] = [];
      selectionRead = undefined;
      selectionDecision = undefined;
      wake = wake.reset();
      selectionRound += 1;
      selectionInProgress = windows.length;
      selectionWindows = windows.map(window => window.id);
      const chosen = await this.pickSameTitled(windows, step, {
        prove: true,
        signal: cancel.signal,
        ensureLive: () => live(problem),
        onRead: event => {
          noteSameTitleRead(round, event);
          noteSameTitleRead(candidates, event);
        },
        gate: selectionGate,
        round: selectionRound,
      });
      selectionInProgress = 0;
      if (chosen !== undefined) {
        selectionRead = chosen.read;
        lockedWindowId = chosen.window.id;
        return { window: chosen.window, reason: chosen.reason, ...(chosen.read === undefined ? {} : { read: chosen.read }) };
      }
      const ambiguous = round.filter(read => read.outcome === 'ambiguous');
      if (ambiguous.length) {
        // A tree full of matching controls cannot say whether this is the
        // recorded window, so neither it nor a twin that holds the target can be
        // chosen. The message keeps the two reasons apart.
        throw new Fault('AMBIGUOUS_TARGET',
          `${ambiguous.length === 1 ? windowLabel(ambiguous[0]) : `${ambiguous.length} windows`} ` +
          `cannot prove ${describeTargetOf(step)}; ` +
          `${describeSameTitleReads(round)}; no window was focused and no input was delivered`);
      }
      const holders = round.filter(read => read.outcome === 'holds');
      if (holders.length > 1) {
        // One folder open twice: several windows hold the same target and none
        // of them is the operator's. Nothing tells them apart, so the proof
        // refuses with zero input.
        throw new Fault('AMBIGUOUS_TARGET',
          `More than one window titled "${windows[0]?.title ?? ''}" holds ${describeTargetOf(step)}: ` +
          `${describeSameTitleReads(round)}; no window was focused and no input was delivered`);
      }
      return undefined;
    };
    // One monotonic deadline per phase. Selecting the window reads candidate
    // trees and gets its own, longer bound; the stability proof only starts once
    // the bound window is known, and its own budget grows with the reads it
    // actually pays for, up to a hard cap. Both are still enforced with a
    // cancellation, so a read that lands late can never start the focus command
    // it was waiting for.
    let selecting = true;
    const selectionStartedAt = performance.now();
    const selectionTimeoutMs = fallbackAll ? pointSelectionTimeoutMs : readinessSelectionTimeoutMs;
    const selectionCapAt = selectionStartedAt + unreadableWindowMaxTimeoutMs;
    let deadline = selectionStartedAt + selectionTimeoutMs;
    /** When the stability phase started, and the hard cap on all of it. */
    let proofStartedAt = 0;
    let proofCapAt = 0;
    /** Every read the stability proof adopted, for a timeout message. */
    const proofReads: ReadinessRead[] = [];
    const remaining = () => deadline - performance.now();
    const unreadProblem = 'the window has not been read yet';
    const fail = (problem: string, reads: number): Fault => {
      const elapsed = selecting
        ? `${Math.round(performance.now() - selectionStartedAt)} ms`
        : `${Math.max(0, Math.round(performance.now() - proofStartedAt))} ms`;
      const saw = reads ? describeProofReads(proofReads) : '';
      return new Fault('TARGET_NOT_READY',
        `${describeTarget(step)} was not ready ${elapsed} ` +
        `${selecting ? 'while its window was being chosen' : 'after the window was brought forward'}${binding === undefined ? '' : ` in window ${binding.windowId} "${binding.observedTitle}"`}: ` +
        `${problem === unreadProblem && candidates.length ? 'the window choice did not settle before its deadline' : problem} ` +
        `(${reads} read${reads === 1 ? '' : 's'} of the bound window` +
        `${saw ? `; ${saw}` : ''}` +
        `${candidates.length ? `; ${describeSameTitleReads(candidates)}` : ''}); no input was delivered`);
    };
    let cutoff: ReturnType<typeof setTimeout> | undefined;
    const arm = (until: number) => {
      if (cutoff !== undefined) clearTimeout(cutoff);
      cutoff = setTimeout(() => {
        // Selecting can extend its own deadline while a candidate read or an
        // unread candidate is still outstanding; the timer is then re-armed
        // for the new deadline instead of ending the proof.
        if (selecting) {
          if (selectionDecision === undefined) selectionDeadlinePassed();
          if (deadline > performance.now()) arm(deadline);
          if (selectionDecision !== undefined || selectionInProgress > 0) return;
        }
        cancel.abort(new Fault('TARGET_NOT_READY', 'The readiness deadline passed before the window could be focused'));
      }, Math.max(0, until - performance.now()));
    };
    arm(deadline);
    /**
     * Grows the stability budget by what the last read actually cost: the read
     * that has to agree with it is another read of the same size, taken after
     * the probe interval. A read that took most of the short budget therefore
     * no longer leaves its partner to be refused as "still changing"; the hard
     * cap still stops a target that never settles.
     */
    const extendProof = (tookMs: number) => {
      const next = Math.min(proofCapAt,
        Math.max(deadline, performance.now() + tookMs * 2 + readinessProbeIntervalMs));
      if (next > deadline) deadline = next;
      arm(deadline);
    };
    let previous: string | undefined;
    let problem = unreadProblem;
    let reads = 0;
    /** Consecutive reads that could not find the target at all. */
    let absentReads = 0;
    /** A page that moved to another window is looked for once. */
    let rescans = 0;
    /**
     * Evidence that landed at or past its phase's deadline, or after the proof
     * was cancelled, is not evidence. Checked before a result is adopted, before
     * the budget switches to the next phase, and before any focus or delivery:
     * a driver call that blocks the event loop past the deadline must not buy a
     * fresh budget just because its own timer could not run.
     */
    const live = (why: string) => {
      if (cancel.signal.aborted || remaining() <= 0) throw fail(why, reads);
    };
    // The window is resolved and brought forward once; every later read reuses
    // that binding and only the read itself re-proves the owner. A read that
    // says the window moved, closed or was recreated resolves it again.
    let binding: WindowBinding | undefined;
    try {
      for (;;) {
        this.signal.throwIfAborted();
        if (selectionDecision === undefined) live(problem);
        let snapshot: Snapshot | undefined;
        let read: ReadinessRead | undefined;
        let tookMs = 0;
        try {
          if (binding === undefined) {
            binding = await this.withinDeadline(
              this.resolver.resolveWindow(step.scope, pick, {
                repair: false,
                ...(fallbackProof === undefined ? {} : { fallback: fallbackProof }),
                ...(fallbackToActivated ? { fallbackToActivated: true } : {}),
                ...(fallbackAll ? { fallbackAll: true } : {}),
              }),
              () => deadline, () => fail(problem, reads), () => arm(deadline));
            if (binding.fallback) fallbackUsed = true;
            // A selection that locked a proven window at its deadline made its
            // decision in time: give the stability proof of that window its own
            // budget instead of failing the locked choice.
            if (selectionDecision !== undefined) {
              selectionDecision = undefined;
              if (selecting) {
                selecting = false;
                proofStartedAt = performance.now();
                deadline = proofStartedAt + readinessProofTimeoutMs;
                proofCapAt = proofStartedAt + readinessProofMaxTimeoutMs;
                arm(deadline);
              }
            }
            live(problem);
            if (selecting) {
              // The window is chosen. Foreground confirmation and the first
              // target read are separate costs: bound the confirmation with
              // the short proof deadline, then give the read its own budget.
              selecting = false;
              proofStartedAt = performance.now();
              deadline = proofStartedAt + readinessProofTimeoutMs;
              proofCapAt = proofStartedAt + readinessProofMaxTimeoutMs;
              arm(deadline);
            }
            await this.withinDeadline(
              this.resolver.confirmForeground(binding, cancel.signal, () => live(problem)),
              () => deadline, () => fail(problem, reads), () => arm(deadline));
            live(problem);
            if (reads === 0) {
              // The foreground check is not a target read. A slow Finder focus
              // check must not leave the tree read "0 reads" and no time.
              proofStartedAt = performance.now();
              deadline = proofStartedAt + readinessProofTimeoutMs;
              proofCapAt = proofStartedAt + readinessProofMaxTimeoutMs;
              arm(deadline);
            }
            if (fallbackUsed && proved !== undefined && step.kind === 'click' && step.target.kind === 'element') {
              // Pin the control the fallback proof accepted. Later reads may
              // settle, but they may not silently switch to another selected row.
              pinnedTarget ??= clickLocatorKey(this.clickTargetOf(step, proved).locator);
            }
          }
          const reuse = selectionRead;
          selectionRead = undefined;
          if (reuse !== undefined && reuse.snapshot.windowId === binding!.windowId) {
            // The tree that chose this window already proved the target is in
            // it. Only the agreeing read after the raise is still missing.
            snapshot = reuse.snapshot;
            tookMs = reuse.tookMs;
          } else if (proved !== undefined && proved.windowId === binding!.windowId) {
            // The fallback proof already read this tree and proved the target in
            // it; reading it again would only duplicate the same evidence.
            snapshot = proved;
            tookMs = provedTookMs;
            proved = undefined;
          } else {
            const started = performance.now();
            // The first read of a window can itself take a whole tree's time;
            // it may use the phase's cap, because a slow read is not a change.
            // Every later read is bounded by the budget grown from the read
            // before it. A large, continuously refreshing window gets a longer
            // first-read window because its tree can exceed the normal 4 s cap.
            const readDeadline = reads === 0
              ? Math.max(proofCapAt, performance.now() + readinessSlowTreeMaxTimeoutMs)
              : deadline;
            arm(readDeadline);
            snapshot = await this.withinDeadline(
              this.resolver.snapshot(
                binding!, Math.max(3000, Math.ceil(readDeadline - performance.now())),
                snapshotScopeOf(step)),
              readDeadline, () => fail(problem, reads));
            // A driver read that blocked the event loop past its own deadline
            // resolves before the deadline timer can run, so the race alone does
            // not refuse it. The deadline fixed when this read started is the
            // one that decides: evidence that landed at or past it is not
            // evidence and must not extend the budget or be dispatched from.
            if (performance.now() >= readDeadline) {
              throw fail('the read answered after its own deadline', reads);
            }
            tookMs = performance.now() - started;
          }
          reads += 1;
          read = this.readinessOf(snapshot, binding!, step);
          // The pin keeps a fallback from silently switching to a different
          // row. A target that is simply absent is a page in transition, not a
          // switched target: the rescan below may find it in another window.
          if (pinnedTarget !== undefined && step.kind === 'click' && read.signature !== undefined) {
            let current: string;
            try {
              current = clickLocatorKey(this.clickTargetOf(step, snapshot).locator);
            } catch {
              throw fail('the fallback target could not be re-proven', reads);
            }
            if (current !== pinnedTarget) throw fail('the fallback target changed after it was proven', reads);
          }
        } catch (error) {
          const fault = toFault(error);
          // A fallback the proof refused is a decision, not a slow window: the
          // run stops at once instead of retrying until the readiness budget
          // turns it into TARGET_NOT_READY. That includes a fallback candidate
          // whose tree simply does not hold the target: the step already chose
          // a window it could not prove, so a second read is another guess.
          //
          // The app is still building the window we need: a licence sheet can
          // answer "snapshot not supported" for several seconds after it is
          // listed. Give each unreadable round more time instead of turning the
          // first 15 seconds into a hard stop, but never wait past the cap.
          if (selecting && !fallbackAll && fault.reason === 'fallback_window_unreadable') {
            const extended = Math.min(selectionCapAt, performance.now() + unreadableWindowRetryMs);
            if (extended > deadline) {
              deadline = extended;
              arm(deadline);
            }
          }
          // Installer replaces the whole window between panes. Until its first
          // tree answers there is no target state to judge, only a window being
          // built; give that first read the full cap instead of the short
          // stability budget.
          if (!selecting && binding?.app === 'com.apple.installer' && reads === 0 &&
              readinessTransientCodes.has(fault.code)) {
            if (proofCapAt > deadline) {
              deadline = proofCapAt;
              arm(deadline);
            }
          }
          if (fault.reason?.startsWith('fallback_') && fault.reason !== 'fallback_window_unreadable') throw error;
          // Once a fallback window was bound, a window that closes or moves is
          // the fallback's own terminal condition, not a transient read failure.
          // Keep WINDOW_CHANGED instead of retrying until it becomes
          // TARGET_NOT_READY.
          if (fallbackUsed && fault.code === 'WINDOW_CHANGED') throw error;
          // The cancellation that ended the proof says nothing about the target;
          // the last read's own state is the message the operator needs.
          if (fault.code === 'TARGET_NOT_READY' && cancel.signal.aborted) throw fail(problem, reads);
          if (!readinessTransientCodes.has(fault.code)) throw error;
          problem = `${fault.code}: ${fault.message}`;
          // A choice that proved and locked a window has chosen it: a
          // transient read failure of that window must not re-open the
          // same-title choice (C3: a focused twin is not bound by one fresh
          // read). Keeping the binding re-reads the same window through
          // refresh; the operation's deadline is still enforced by arm/live.
          if (lockedWindowId === undefined && (!selecting || selectionDecision?.kind !== 'lock')) {
            binding = undefined;
            selectionRead = undefined;
          }
        }
        if (read !== undefined) {
          proofReads.push(read);
          // A control that is absent (or disabled) while a page rebuilds gets a
          // longer ceiling than a control that keeps moving: Installer swaps a
          // licence sheet for the next pane and briefly reports no 继续 at all.
          const missing = read.signature === undefined &&
            read.observed === 'no such control in the tree';
          if (!selecting && missing) {
            absentReads += 1;
            proofCapAt = Math.max(proofCapAt, proofStartedAt + readinessAbsentMaxTimeoutMs);
            // A control that is not there yet is a page still loading, not a
            // slow read: spend the absence ceiling waiting for it rather than
            // letting the short stability budget end the step.
            deadline = Math.max(deadline, proofCapAt);
            arm(deadline);
          } else {
            absentReads = 0;
          }
          // The timeout wording follows what the adopted reads actually saw. A
          // target has changed only when two reads name a different place or
          // state; a single observation keeps that read's own reason (missing,
          // disabled, no bounds, ambiguous) instead of claiming a change.
          const seen = new Set(proofReads.map(item => item.observed ?? item.problem));
          if (read.signature === undefined) {
            // The last read could not prove the target at all; its own reason
            // (disabled, missing, no bounds, ambiguous) is the conclusion, even
            // if an earlier read had seen it settled.
            problem = read.problem;
          } else if (seen.size > 1) {
            problem = `${describeTarget(step)} was still changing between reads`;
          } else if (reads === 1) {
            problem = `${describeTarget(step)} was read once; no second read had completed before the deadline`;
          } else {
            problem = `${describeTarget(step)} was read ${reads} times; no two in a row agreed before the deadline`;
          }
          extendProof(tookMs);
        }
        // A slow read on an app known to expose a huge list is the fallback's
        // cue: give the foreground check room and accept this one proven read.
        if (tookMs >= readinessSlowTreeMs && this.resolver.isSlowApp(binding!.app)) {
          deadline = Math.max(deadline, performance.now() + readinessSlowTreeConfirmMs);
          arm(deadline);
        }
        // A read that outlived the deadline is not evidence.
        live(problem);
        if (tookMs >= readinessSlowTreeMs && reads === 1 && this.resolver.isSlowApp(binding!.app) &&
            read !== undefined && !read.refuse && read.signature !== undefined) {
          problem = `${describeTarget(step)} was read once from a slow window`;
          await this.withinDeadline(
            this.resolver.confirmForeground(binding!, cancel.signal, () => live(problem)),
            deadline, () => fail(problem, reads));
          live(problem);
          return { binding: binding!, snapshot: snapshot! };
        }
        if (read?.refuse) return { binding: binding!, snapshot: snapshot! };
        // Installer can replace its pane with a new window while the old one
        // stays alive and readable but empty. After two misses, ask the same
        // fallback proof whether another window now holds the target. Only a
        // proven window is adopted, nothing is dispatched yet, and this happens
        // at most once so a flapping app cannot make the proof chase windows.
        if (!selecting && read !== undefined && read.signature === undefined &&
            read.observed === 'no such control in the tree' &&
            absentReads >= 2 && rescans === 0 && fallback !== undefined && binding !== undefined) {
          rescans += 1;
          absentReads = 0;
          const current = binding.windowId;
          try {
            // The resolver caches the key's window; a pane that moved to a new
            // window needs a fresh inventory, and nothing has been dispatched.
            this.resolver.forgetWindow(step.scope.windowKey);
            const next = await this.withinDeadline(
              this.resolver.resolveWindow(step.scope, pick, {
                repair: false,
                fallback: fallbackProof,
                ...(fallbackAll ? { fallbackAll: true } : {}),
              }),
              deadline, () => fail(problem, reads));
            if (next.windowId !== current) {
              binding = next;
              if (next.fallback) fallbackUsed = true;
              await this.withinDeadline(
                this.resolver.confirmForeground(next, cancel.signal, () => live(problem)),
                deadline, () => fail(problem, reads));
              previous = undefined;
              proofReads.length = 0;
              reads = 0;
              selectionRead = undefined;
              proved = undefined;
              proofStartedAt = performance.now();
              deadline = proofStartedAt + readinessProofTimeoutMs;
              proofCapAt = proofStartedAt + readinessAbsentMaxTimeoutMs;
              arm(deadline);
              problem = 'the target moved to another window';
              live(problem);
              continue;
            }
          } catch (error) {
            const fault = toFault(error);
            // No readable window holds the target yet. Stay on the current
            // binding; the absence ceiling decides whether this was a page
            // rebuild or a target that is really gone.
            if (!['WINDOW_NOT_FOUND', 'AMBIGUOUS_TARGET', 'ACTION_NOT_SUPPORTED',
                  'PERM_DENIED', 'TARGET_NOT_READY'].includes(fault.code)) throw error;
          }
        }
        if (read?.signature !== undefined && read.signature === previous) {
          // The windows were read over a moment in which the operator can take
          // the foreground away. Dispatch only happens while the run still
          // owns it; a switch since the first read stops the step with zero
          // input, and the check itself stays inside the proof's budget.
          problem = `${describeTarget(step)} was read twice the same, but the foreground ` +
            'could not be confirmed before the deadline';
          await this.withinDeadline(
            this.resolver.confirmForeground(binding!, cancel.signal, () => live(problem)),
            deadline, () => fail(problem, reads));
          live(problem);
          return { binding: binding!, snapshot: snapshot! };
        }
        previous = read?.signature;
        await sleep(Math.max(0, Math.min(readinessProbeIntervalMs, remaining())), undefined, { signal: this.signal });
      }
    } finally {
      if (cutoff !== undefined) clearTimeout(cutoff);
      // Whatever ended the proof, a read that lands afterwards must not start
      // the focus command it was waiting for, nor another candidate read.
      if (!cancel.signal.aborted) {
        cancel.abort(new Fault('TARGET_NOT_READY', 'The readiness proof ended before the window could be focused'));
      }
    }
  }

  /**
   * Runs one desktop operation under the readiness deadline. A driver call that
   * never answers cannot be cancelled, but nothing waits for it past the
   * deadline and its late result is dropped, so it can neither be acted on nor
   * turn into input.
   */
  private async withinDeadline<T>(
    work: Promise<T>,
    deadline: number | (() => number),
    fail: () => Fault,
    rearm?: (until: number) => void,
  ): Promise<T> {
    // A late result or rejection belongs to this call, not to the process.
    void work.catch(() => undefined);
    const current = () => (typeof deadline === 'number' ? deadline : deadline());
    if (current() - performance.now() <= 0) throw fail();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    void work.then(() => { settled = true; }, () => { settled = true; });
    try {
      return await Promise.race([
        work,
        new Promise<never>((_resolve, reject) => {
          const check = () => {
            if (settled) return;
            const left = current() - performance.now();
            // The deadline was extended while the work ran (a selection gate or
            // a read that grew its budget): wait for the new deadline instead.
            if (left > 0) {
              if (rearm !== undefined) rearm(current());
              timer = setTimeout(check, Math.max(1, left));
              return;
            }
            reject(fail());
          };
          timer = setTimeout(check, Math.max(1, current() - performance.now()));
        }),
      ]);
    } finally {
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /**
   * What one read says about the target, using the step's own dispatch rules:
   * the right click's selected row, or the control a type step would type into.
   * A secure or unpressable target is the step's own refusal; a target that is
   * missing, moving or disabled is not ready yet.
   */
  private readinessOf(snapshot: Snapshot, binding: WindowBinding, step: ReadinessGatedStep): ReadinessRead {
    const window = `${binding.windowId}|${binding.pid}|${binding.processInstance ?? ''}`;
    const settledWindow = (): ReadinessRead => snapshot.tree.bounds === undefined
      ? { problem: 'the window has no bounds to prove it has settled' }
      : {
        signature: `${window}|${windowReadinessSignature(snapshot)}`,
        problem: 'the window bounds were still changing between reads',
        observed: describeObservedWindow(snapshot),
      };
    if (step.kind === 'key' || (step.kind === 'click' && step.target.kind === 'point')) return settledWindow();
    if (step.kind === 'type') {
      let plan: TypeDispatch;
      try {
        plan = this.typeDispatch(snapshot, step);
      } catch (error) {
        const fault = toFault(error);
        if (fault.code === 'NOT_FOUND' || fault.code === 'AMBIGUOUS') {
          return {
            problem: `${describeTarget(step)} is still not provable (${fault.code})`,
            observed: fault.code === 'NOT_FOUND' ? 'no such control in the tree' : 'more than one control matched',
          };
        }
        if (fault.code === 'UNSAFE_TARGET') return { problem: fault.message, refuse: true };
        throw error;
      }
      if (plan.via === 'refused') return { problem: plan.reason, refuse: true };
      // A target that still names two controls is not proved yet; the next read
      // may settle it, and one that never does ends as a readiness fault.
      if (plan.via === 'ambiguous') return { problem: plan.reason };
      // The inline rename editor is not an addressable control; the window it
      // appears in is what can be proved. The focused host is a real node and
      // is proved like any other target (a secure one is refused).
      if (plan.via === 'inline-rename') return settledWindow();
      return this.proveNode(window, plan.node);
    }
    let resolved: Actionable;
    try {
      resolved = this.clickTargetOf(step, snapshot).resolved;
    } catch (error) {
      const fault = toFault(error);
      if (fault.code === 'UNSAFE_TARGET') return { problem: fault.message, refuse: true };
      if (fault.code === 'NOT_FOUND' || fault.code === 'AMBIGUOUS') {
        return {
          problem: `${describeTarget(step)} is still not provable (${fault.code})`,
          observed: fault.code === 'NOT_FOUND' ? 'no such control in the tree' : 'more than one control matched',
        };
      }
      throw error;
    }
    if (resolved.press && resolved.press !== resolved.node) {
      const press = this.proveNode(window, resolved.press);
      if (press.signature === undefined) return press;
      const node = this.proveNode(window, resolved.node);
      if (node.signature === undefined) return node;
      return {
        signature: `${node.signature}|${press.signature}`,
        problem: node.problem,
        // The recorded target and the control that is really pressed both move
        // when the tree repaints; the message keeps both places, so a Finder
        // sidebar statictext dispatched through its row says where each was.
        observed: `${node.observed}; pressed via ${press.observed}`,
      };
    }
    return this.proveNode(window, resolved.node);
  }

  /** One control's part of the readiness signature, with the window it lives in. */
  private proveNode(window: string, node: Node): ReadinessRead {
    if (node.secure) return { problem: `${describeControl(node)} is a secure control`, refuse: true };
    if (node.states.includes('disabled')) {
      return {
        problem: `${describeControl(node)} is still disabled`,
        observed: describeObservedNode(node),
      };
    }
    return {
      signature: `${window}|${readinessSignature(node)}`,
      problem: `${describeControl(node)} was still changing between reads`,
      observed: describeObservedNode(node),
    };
  }

  /**
   * The control a click step presses, chosen exactly as its own dispatch chooses
   * it: a container right click targets the row selected inside it, and the
   * previous click names it when the tree does not.
   */
  private clickTargetOf(
    step: Extract<StepV2, { kind: 'click' }>,
    snapshot: Snapshot,
  ): { locator: ElementLocator; resolved: Actionable } {
    const target = step.target as ElementLocator;
    const previous = this.lastClickTarget;
    let locator = step.button === 'right' && target.identifier === undefined
      ? (previous && locatorInNode(snapshot, target, previous)
        ? previous
        : rightClickTarget(snapshot, step.button, target))
      : target;
    // The click helper names a file icon as a group, but the window tree may
    // only carry that name on the path bar (column view) or on the icon image
    // with a size suffix (icon view). Resolve the recorded group to the file
    // item itself, so the click cannot land on the path bar's copy.
    if (step.scope.app === 'com.apple.finder' && step.button !== 'right' &&
        step.secure !== true && locator.role === 'group' && locator.name &&
        !finderSidebarStep(step)) {
      const content = finderContentLocator(snapshot, locator.name);
      if (content) locator = content;
    }
    return {
      locator,
      resolved: actionable(snapshot, addressable(locator), {
        labelRow: step.button !== 'right',
        openAsPress: step.button !== 'right' && (step.count ?? 1) > 1,
      }),
    };
  }

  /**
   * The control a type step's characters land in, decided exactly as the step
   * dispatches them. One decision, read by both the proof and the dispatch.
   */
  private typeDispatch(snapshot: Snapshot, step: Extract<StepV2, { kind: 'type' }>): TypeDispatch {
    const locator = step.target as ElementLocator;
    // An identifier or an explicit path is an identity: address that control
    // directly. The heuristics below find an unnamed inline rename editor that
    // the tree cannot address; they must never redirect a recorded target's
    // text into whichever editable control happens to be focused.
    if (locator.identifier !== undefined ||
        (locator.path !== undefined && locator.path.length > 0)) {
      const resolution = resolveWithEvidence(snapshot, locator);
      const { node } = resolution.located;
      if (!node.ref || node.secure) {
        return { via: 'refused', reason: 'Type target is secure or has no action reference' };
      }
      return {
        via: 'reference', node, clickFirst: false,
        strategy: resolution.strategy, matchedContext: resolution.context,
      };
    }
    // Finder's inline rename editor is not in the accessibility tree. The
    // Rename menu item opened it, but a semantic menu press leaves keyboard
    // focus on the list. Clicking the name column makes the field editor the
    // first responder; Cmd+A then replaces the whole name, so a recorded
    // full file name is not appended to the old base name.
    if (this.inlineRename && !locator.name) return { via: 'inline-rename' };
    // A recorded rename field has no name of its own: the editor appears in
    // place and several textfields may exist. The focused editable control is
    // the one that received the characters, and it has to be the only one: two
    // controls claiming focus cannot say which one the characters belong to.
    const focusedFields = locator.name ? [] : flatten(snapshot.tree).filter(({ node }) =>
      node.ref && node.states.includes('focused') &&
      /^(textfield|textbox|textarea|searchfield|combobox)$/.test(node.role));
    if (focusedFields.length > 1) {
      const names = focusedFields.map(({ node }) => describeControl(node)).join(', ');
      return { via: 'ambiguous', reason: `${focusedFields.length} editable controls reported focus (${names})` };
    }
    const focused = focusedFields[0];
    // A rename editor opens exactly where the file was clicked. When AX does
    // not flag the focused field, the editable control nearest that point is
    // the one the recorded characters landed in.
    // The rename editor is the text field of the file that was clicked: its
    // value still holds the old file name. That is stronger evidence than a
    // distance guess.
    const clickName = this.lastClickTarget?.name;
    const byNameMatches = focused || locator.name || !clickName ? [] : flatten(snapshot.tree).filter(({ node }) =>
      /^(textfield|textbox|textarea|searchfield|combobox)$/.test(node.role) &&
      (node.value === clickName || node.name === clickName));
    if (byNameMatches.length > 1) {
      return {
        via: 'ambiguous',
        reason: `${byNameMatches.length} editable controls carry the clicked name "${clickName}"`,
      };
    }
    const byName = byNameMatches[0];
    /** The closest candidate, or a tie when two sit at the same distance. */
    const closest = (candidates: { entry: Located; distance: number }[]): Located | 'tied' | undefined => {
      if (!candidates.length) return undefined;
      if (candidates.length > 1 && candidates[1].distance - candidates[0].distance < 0.5) return 'tied';
      return candidates[0].entry;
    };
    const nearPick = focused || byName || locator.name || !this.lastClickPoint ? undefined : closest(
      flatten(snapshot.tree).filter(({ node }) =>
        node.ref && /^(textfield|textbox|textarea|searchfield|combobox)$/.test(node.role) && node.bounds)
        .map(entry => {
          const b = entry.node.bounds!;
          const dx = b.x + b.width / 2 - this.lastClickPoint![0];
          const dy = b.y + b.height / 2 - this.lastClickPoint![1];
          return { entry, distance: Math.hypot(dx, dy) };
        })
        .filter(candidate => candidate.distance <= 120)
        .sort((a, b) => a.distance - b.distance));
    if (nearPick === 'tied') {
      return { via: 'ambiguous', reason: 'two editable controls sat equally close to the last click' };
    }
    const near = nearPick;
    // Finder's rename editor is not exposed as an editable element: AX shows
    // only the focused cell. A focused editable control elsewhere in the
    // window means the recorded characters belong there instead.
    const hosts = focused || locator.name ? [] : flatten(snapshot.tree).filter(({ node }) =>
      node.ref && node.states.includes('focused') && /^(cell|row|treeitem)$/.test(node.role));
    if (hosts.length > 1) {
      return { via: 'ambiguous', reason: `${hosts.length} rows or cells reported focus` };
    }
    const host = hosts[0];
    // The editor is usually a nameless textfield where the file name was.
    // Click it first: it has no AX focus of its own.
    const renamePick = !this.lastClickPoint || locator.name ? undefined : closest(
      flatten(snapshot.tree)
        .filter(({ node }) => node.role === 'textfield' && node.ref && node.bounds)
        .map(entry => {
          const b = entry.node.bounds!;
          const dx = b.x + b.width / 2 - this.lastClickPoint![0];
          const dy = b.y + b.height / 2 - this.lastClickPoint![1];
          return { entry, distance: Math.hypot(dx, dy) };
        })
        .filter(candidate => candidate.distance <= 120)
        .sort((a, b) => a.distance - b.distance));
    if (renamePick === 'tied') {
      return { via: 'ambiguous', reason: 'two rename fields sat equally close to the last click' };
    }
    if (renamePick) {
      return renamePick.node.secure
        ? { via: 'refused', reason: `${describeControl(renamePick.node)} is a secure control; the run does not type into it` }
        : { via: 'rename-field', node: renamePick.node };
    }
    if (host) {
      return host.node.secure
        ? { via: 'refused', reason: `${describeControl(host.node)} is a secure control; the run does not type into it` }
        : { via: 'focused-host', node: host.node };
    }
    const direct = focused ?? byName ?? near;
    if (direct) {
      return direct.node.secure
        ? { via: 'refused', reason: `${describeControl(direct.node)} is a secure control; the run does not type into it` }
        : { via: 'reference', node: direct.node, clickFirst: Boolean(byName || near) };
    }
    const resolved = actionable(snapshot, addressable(locator));
    if (!resolved.press) {
      return {
        via: 'refused',
        reason: `${describeControl(resolved.node)} has no action reference to type into; ` +
          'edit the step and pick the target again',
      };
    }
    if (resolved.press.secure) {
      return { via: 'refused', reason: `${describeControl(resolved.press)} is a secure control; the run does not type into it` };
    }
    return {
      via: 'reference', node: resolved.press, clickFirst: false,
      strategy: resolved.strategy, matchedContext: resolved.matchedContext,
    };
  }

  /**
   * The readiness wait can span a password prompt or a system dialog, so the
   * gate that ran before it is re-checked before the first event is posted.
   */
  private async recheckInputGates(): Promise<void> {
    await this.guardSecureInput();
    if (await this.ctx.systemDialogVisible?.()) {
      throw new Fault('SYSTEM_DIALOG_VISIBLE',
        'A macOS system dialog appeared while the window was becoming ready; the run stops instead of typing into it');
    }
  }

  /**
   * Reads the system secure input flag before automatic input. When the flow has
   * no checkpoint, a helper that cannot report the flag keeps the older
   * unprotected behaviour instead of blocking every existing flow.
   */
  private async guardSecureInput() {
    const probe = this.ctx.secureInputActive;
    if (!probe) {
      if (this.ctx.requireSecureState) throw this.missingSecureProbe();
      return;
    }
    let secure: boolean;
    try {
      secure = await probe();
    } catch (error) {
      if (this.ctx.requireSecureState) throw toFault(error);
      return;
    }
    if (secure) {
      throw new Fault('SECURE_INPUT',
        'macOS secure input is active; the run stops instead of typing into an unplanned password prompt');
    }
  }

  private missingSecureProbe() {
    return new Fault('MANUAL_CHECKPOINT_REQUIRED',
      'A flow with manual checkpoints needs the secure input probe; rebuild the capture helper with npm run build:recorder', true);
  }

  /**
   * Clicks an item in the open context menu. A menu is an app-level surface:
   * it never appears in the window tree, so the window replay path cannot see
   * it. The menu is read through its own surface and the item pressed by ref.
   */
  private async menuStep(step: Extract<StepV2, { kind: 'click' }>): Promise<StepOutcome> {
    const target = step.target as ElementLocator;
    const readMenu = async () => {
      for (let attempt = 0; attempt < 20; attempt += 1) {
        try {
          return await this.desktop.snapshotSurface('menu', {
            app: step.scope.app,
            ...(this.lastRightClickPoint === undefined ? {} : { point: this.lastRightClickPoint }),
          });
        } catch {
          await sleep(100);
        }
      }
      return undefined;
    };
    // A closed submenu still contributes items, but they carry no bounds. When
    // the same label exists in the open menu and a submenu, the visible one is
    // the control the operator actually pressed.
    const findItem = (menu: Snapshot) => {
      const matches = flatten(menu.tree).filter(({ node }) =>
        node.role === 'menuitem' && !node.states.includes('disabled') &&
        (node.name === target.name || node.value === target.name));
      const visible = matches.filter(({ node }) => node.bounds !== undefined);
      return visible.length > 0 ? visible : matches;
    };

    let menu = await readMenu();
    if (!menu) throw new Fault('ELEMENT_NOT_FOUND', 'The context menu did not open');
    let items = findItem(menu);
    if (items.length !== 1) {
      throw new Fault('NOT_FOUND',
        `Menu item "${target.name ?? ''}" matched ${items.length}; the context menu may not be open`);
    }

    let delivery;
    try {
      delivery = await this.desktop.clickSemantic(items[0].node.ref!);
    } catch {
      // The menu can close between the snapshot and the press. Reopen it at the
      // recorded right-click point and try once more before falling back to a
      // physical click on the item's centre.
      const anchor = this.lastRightClickPoint ?? this.lastClickPoint;
      if (anchor) {
        await this.desktop.clickScreen(anchor, { button: 'right' }).catch(() => undefined);
        await sleep(500);
        const reopened = await readMenu();
        if (reopened) {
          menu = reopened;
          items = findItem(reopened);
          if (items.length === 1) {
            try {
              delivery = await this.desktop.clickSemantic(items[0].node.ref!);
            } catch {
              // fall through to the physical click below
            }
          }
        }
      }
    }
    if (delivery === undefined) {
      const bounds = items[0]?.node.bounds;
      if (!bounds) throw new Fault('UNSAFE_TARGET', 'Menu item has no bounds to click');
      delivery = await this.desktop.clickScreen(
        [bounds.x + bounds.width / 2, bounds.y + bounds.height / 2],
        { button: step.button === 'right' ? 'right' : 'left' },
      );
    }
    // A rename item turns the file name into an inline editor that the window
    // tree does not expose. The next type step must use the keyboard focus the
    // menu just set, not click a neighbouring file name.
    if (/重新命名|重命名|rename/i.test(target.name ?? '')) this.inlineRename = true;
    // The rename editor appears after the menu closes; give Finder a moment
    // before the next step reads the window.
    await sleep(300);
    return delivery === undefined ? {} : { delivery };
  }

  /**
   * Replays a `menu_select` step: activates the app that owns the menu bar and
   * selects the item named by `menuPath` through the app's own `AXMenuBar`.
   *
   * A closed submenu still contributes its items to the accessibility tree but
   * they carry no bounds. The main path therefore expands one level at a time:
   * press the level's item through the driver (AXPress first, a physical click
   * on its own bounds centre when the press is refused), re-read the menu bar
   * from the top — every `snapshotSurface('menubar')` read invalidates the
   * previous refs — and continue in the new snapshot. The shortcut path presses
   * the final item directly only when it already carries bounds in the
   * snapshot that was just read AND its ancestor chain is exactly the path
   * prefix (the bar item `path[0]`, each intermediate item inside the `menu`
   * child of the item above, the final item inside the `menu` child of the
   * item at `path.length - 2`), i.e. the final item's own menu is open. A node
   * without bounds is never pressed or clicked.
   *
   * Matching is scoped to the menu path, never global by title. At level `l`
   * the candidates are the visible items titled `path[l]` that are children of
   * the `menu` node under the (single) visible item titled `path[l-1]` whose
   * own ancestor chain is `path[0..l-1]`. A same-titled item of another menu
   * (another top-level menu, another submenu, or a parent-level item) is never
   * a candidate for a level it does not sit at, and is never pressed. Two
   * visible candidates under the same prefix are MENU_ITEM_AMBIGUOUS (never
   * guessed). Ambiguity between the bar's top-level items titled `path[0]` is
   * MENU_ITEM_AMBIGUOUS, too; a missing bar item is MENU_NOT_FOUND.
   *
   * The menu path is matched level by level: the name of each level must equal
   * the recorded title exactly. No fuzzy match and no localisation guess is
   * made; a name that changed raises MENU_ITEM_NOT_FOUND for the operator to
   * fix in the workbench. Invisible or disabled items do not take part in the
   * choice.
   *
   * The step is not readiness-gated and leaves `pendingWindowSwitch` alone: it
   * does not declare a window hand-off. The activation runs without a
   * `focusAfter`, so it does not set the expected foreground; the next window
   * step's confirmForeground brings its bound window forward when needed.
   */
  private async menuSelectStep(
    step: Pick<Extract<StepV2, { kind: 'menu_select' }>, 'scope' | 'menuPath'>,
  ): Promise<StepOutcome> {
    const app = step.scope.app;
    const path = [...step.menuPath];
    const label = path.join(' › ');
    const budgetMs = this.menuRereadBudgetMs;
    const intervalMs = this.menuRereadIntervalMs;
    // The app must be running; a menu selection never launches it. The driver
    // reads the main menu bar of the frontmost application, so the app's menu
    // bar is brought to the front first. Unlike an `activate_app` step this
    // never sets the expected foreground and never raises a window: the next
    // window step's confirmForeground raises its own bound window.
    await this.resolver.activateMenuBar(app);
    const readMenuBar = async (): Promise<Snapshot | undefined> => {
      try {
        return await this.desktop.snapshotSurface('menubar', { app });
      } catch {
        return undefined;
      }
    };
    // Re-reads the menu bar until `accept` holds. Every read is a new snapshot
    // with new refs; refs from an earlier read are never used again. The wait
    // is bounded by wall-clock time so a step never lingers unboundedly on a
    // menu that does not respond, whatever the cost of each read; the very
    // first read counts toward that budget too.
    const reread = async (accept: (snapshot: Snapshot) => boolean): Promise<Snapshot | undefined> => {
      const deadlineAt = performance.now() + budgetMs;
      for (;;) {
        const snapshot = await readMenuBar();
        if (snapshot && accept(snapshot)) return snapshot;
        if (performance.now() >= deadlineAt || this.signal?.aborted) return undefined;
        await sleep(intervalMs, undefined, { signal: this.signal });
      }
    };
    const visibleNode = (node: Node): boolean =>
      node.bounds !== undefined && node.bounds.width > 0 && node.bounds.height > 0 &&
      !node.states.includes('hidden') && !node.states.includes('disabled');
    const named = (node: Node, title: string): boolean => node.name === title || node.value === title;

    // The menu bar root: AXMenuBar is the snapshot root, its children are the
    // top-level AXMenuBarItem nodes. A bar that nests its items under a single
    // wrapper is still read through the tree's `menubaritem` roles.
    const barItems = (snapshot: Snapshot): Node[] => {
      if (snapshot.tree.children.some(child => child.role === 'menubaritem')) {
        return snapshot.tree.children.filter(child => child.role === 'menubaritem');
      }
      return flatten(snapshot.tree).filter(({ node, path: roles }) =>
        node.role === 'menubaritem' && roles.length === 3).map(({ node }) => node);
    };
    // The visible top-level bar items titled `title`. The bar is the only
    // scope for level 0: a menu item titled like a bar item elsewhere is not
    // a bar item.
    const topShown = (snapshot: Snapshot, title: string): Node[] =>
      barItems(snapshot).filter(node => named(node, title) && visibleNode(node));
    // The `menu` node a bar item or menu item owns (its direct child menu).
    const menuOf = (node: Node): Node | undefined => node.children.find(child => child.role === 'menu');
    // The visible items titled `title` directly inside `menu`.
    const itemsIn = (menu: Node | undefined, title: string): Node[] =>
      menu === undefined ? [] : menu.children.filter(child =>
        child.role === 'menuitem' && named(child, title) && visibleNode(child));

    // The candidates for level `level` of the path under one bar item: each
    // step descends from the bar item's `menu` to the next item's `menu`, and
    // collects only the visible items at the level's exact title. When any
    // level on the way is missing or ambiguous, the result is empty at that
    // level (the caller decides NOT_FOUND or AMBIGUOUS by count).
    // Returns all candidates at `level` (with their menu child) for each bar
    // item candidate; the caller has already checked the bar item count.
    const matchesAt = (barItem: Node, level: number): Node[] => {
      if (level === 0) return [barItem];
      let items: Node[] = [barItem];
      for (let l = 1; l <= level; l += 1) {
        const next: Node[] = [];
        for (const item of items) next.push(...itemsIn(menuOf(item), path[l]));
        items = next;
        if (!items.length) return [];
      }
      return items;
    };

    // The menu bar and its top-level item are waited for once, across the
    // whole reread budget: a bar that never answers or has no item titled
    // menuPath[0] is MENU_NOT_FOUND, not a changing menu to retry. A menu bar
    // that is still being rebuilt right after activation is re-read within
    // that budget.
    let snapshot = await reread(current => topShown(current, path[0]).length > 0);
    if (!snapshot) {
      throw new Fault('MENU_NOT_FOUND',
        `The menu bar of ${app} could not be read or has no visible item titled "${path[0]}" (menu ${label})`);
    }
    let lastFault: Fault | undefined;
    // A stale ref or a refused press means the menu closed or changed under
    // the run. Starting again from the top is bounded: the activation is not
    // repeated.
    for (let round = 0; round < 3; round += 1) {
      if (round > 0) {
        const fresh = await reread(current => topShown(current, path[0]).length > 0);
        if (!fresh) {
          lastFault = new Fault('MENU_NOT_FOUND',
            `The menu bar of ${app} no longer shows the item titled "${path[0]}" (menu ${label})`);
          break;
        }
        snapshot = fresh;
      }
      const top = topShown(snapshot, path[0]);
      if (top.length > 1) {
        throw new Fault('MENU_ITEM_AMBIGUOUS',
          `The menu bar of ${app} shows ${top.length} items titled "${path[0]}" (menu ${label})`);
      }

      // Shortcut path: the final item already carries visible bounds in this
      // snapshot AND its ancestor chain is exactly the path prefix (each
      // level's item is inside the `menu` child of the item above). Its own
      // submenu is therefore the one open, and only that chain's final item
      // is pressed; a final-titled item anywhere else is not a candidate. An
      // ambiguous prefix or final level stops here (MENU_ITEM_AMBIGUOUS)
      // without pressing anything; an ambiguous intermediate level is
      // reported; an unexpanded prefix falls through to the main path.
      const last = path[path.length - 1];
      if (path.length === 2) {
        const finalNodes = matchesAt(top[0], 1);
        if (finalNodes.length > 1) {
          throw new Fault('MENU_ITEM_AMBIGUOUS',
            `Menu ${label}: 2 visible items are titled "${last}"`);
        }
        if (finalNodes.length === 1) {
          const result = await this.pressMenuNode(finalNodes[0]);
          if (result.outcome) return this.menuSelectOutcome(label, result.outcome);
          if (result.fault !== undefined && !this.restartableFault(result.fault)) {
            throw result.fault;
          }
          lastFault = result.fault;
          continue;
        }
      } else {
        // The shortcut applies when the whole chain down to the level above
        // the final item is unambiguous (the bar item through the item at
        // path[path.length - 2]); only then is the final level checked and
        // pressed. An ambiguous intermediate level is reported as such.
        let chain: Node[] = [top[0]];
        let ambiguousLevel = 0;
        for (let level = 1; level < path.length - 1; level += 1) {
          const items = matchesAt(top[0], level);
          if (items.length > 1) {
            // Two visible items with the same title at an intermediate level
            // of the prefix: the chain itself is ambiguous.
            ambiguousLevel = level;
            break;
          }
          if (items.length === 0) { chain = []; break; }
          chain.push(items[0]);
        }
        if (ambiguousLevel > 0) {
          // Only a real ambiguity under the prefix stops; if the level is
          // empty the chain is not expanded and the main path reports NOT_FOUND.
          throw new Fault('MENU_ITEM_AMBIGUOUS',
            `Menu ${label}: level ${ambiguousLevel} shows more than one visible item titled "${path[ambiguousLevel]}"`);
        }
        if (chain.length === path.length - 1) {
          const finalNodes = matchesAt(top[0], path.length - 1);
          if (finalNodes.length > 1) {
            throw new Fault('MENU_ITEM_AMBIGUOUS',
              `Menu ${label}: ${finalNodes.length} visible items are titled "${last}"`);
          }
          if (finalNodes.length === 1) {
            const result = await this.pressMenuNode(finalNodes[0]);
            if (result.outcome) return this.menuSelectOutcome(label, result.outcome);
            if (result.fault !== undefined && !this.restartableFault(result.fault)) {
              throw result.fault;
            }
            lastFault = result.fault;
            continue;
          }
        }
      }

      // Main path: expand one level at a time. Level 0 is the menu bar item,
      // which is visible already; pressing it opens its menu.
      let current: Node = top[0];
      let restarted = false;
      for (let level = 0; level < path.length - 1; level += 1) {
        const pressed = await this.pressMenuNode(current);
        if (!pressed.outcome) {
          if (pressed.fault !== undefined && !this.restartableFault(pressed.fault)) throw pressed.fault;
          lastFault = pressed.fault;
          restarted = true;
          break;
        }
        const nextTitle = path[level + 1];
        // The next level is looked for only inside the `menu` child of the
        // pressed item's chain in the fresh snapshot: a same-titled item of
        // another menu or of a parent level is never matched. The level's
        // prefix chain is re-validated on the fresh snapshot (the bar item
        // through each intermediate item at path[1..level]); only then is the
        // `menu` of the item at `level` searched for path[level + 1]. The
        // reread waits for the level to appear; an ambiguity at the level
        // stops the reread as its accept condition and is reported below.
        const levelMatches = (candidate: Snapshot): Node[] => {
          const tops = topShown(candidate, path[0]);
          if (tops.length !== 1) return [];
          return matchesAt(tops[0], level + 1);
        };
        const probe = (candidate: Snapshot): { matches: Node[]; prefixAmbiguous: number; levelAmbiguous: boolean } => {
          // Walk the prefix to the pressed level; the prefix must still be
          // unique. If an intermediate level turned ambiguous, report it.
          const tops = topShown(candidate, path[0]);
          if (tops.length !== 1) return { matches: [], prefixAmbiguous: 0, levelAmbiguous: false };
          let items: Node[] = [tops[0]];
          for (let l = 1; l <= level; l += 1) {
            const next: Node[] = [];
            for (const item of items) next.push(...itemsIn(menuOf(item), path[l]));
            if (next.length > 1) return { matches: [], prefixAmbiguous: l, levelAmbiguous: false };
            items = next;
            if (!items.length) return { matches: [], prefixAmbiguous: 0, levelAmbiguous: false };
          }
          const found: Node[] = [];
          for (const item of items) found.push(...itemsIn(menuOf(item), nextTitle));
          return { matches: found, prefixAmbiguous: 0, levelAmbiguous: found.length > 1 };
        };
        const fresh = await reread(candidate => {
          const result = probe(candidate);
          return result.matches.length > 0 || result.prefixAmbiguous > 0 || result.levelAmbiguous;
        });
        if (!fresh) {
          lastFault = new Fault('MENU_ITEM_NOT_FOUND',
            `Menu ${label}: level ${level + 1} "${nextTitle}" did not appear after opening "${path[level]}"`);
          restarted = true;
          break;
        }
        const observed = probe(fresh);
        if (observed.prefixAmbiguous > 0) {
          throw new Fault('MENU_ITEM_AMBIGUOUS',
            `Menu ${label}: level ${observed.prefixAmbiguous} shows more than one visible item titled "${path[observed.prefixAmbiguous]}"`);
        }
        const next = observed.matches;
        if (next.length > 1) {
          throw new Fault('MENU_ITEM_AMBIGUOUS',
            `Menu ${label}: level ${level + 1} shows ${next.length} visible items titled "${nextTitle}"`);
        }
        if (level + 1 === path.length - 1) {
          const result = await this.pressMenuNode(next[0]);
          if (result.outcome) return this.menuSelectOutcome(label, result.outcome);
          if (result.fault !== undefined && !this.restartableFault(result.fault)) throw result.fault;
          lastFault = result.fault;
          restarted = true;
          break;
        }
        current = next[0];
      }
      if (restarted) continue;
    }
    throw lastFault ?? new Fault('MENU_ITEM_NOT_FOUND',
      `Menu ${label} could not be selected in ${app}; the menu bar kept changing`);
  }

  /** The report entry of a pressed menu item: the delivery stays in `delivery`. */
  private menuSelectOutcome(label: string, outcome: StepOutcome): StepOutcome {
    // The pressed item closes its menu on its own; the next step reads its
    // window or the menu bar afresh, so nothing is waited for here.
    return { ...outcome, message: `menu ${label}` };
  }

  /**
   * Whether a failed press may be retried from the top of the menu bar in a
   * later round. A stale reference or a press the helper refused on a
   * control (the menu closed or changed under the run) can be retried; any
   * other failure fails the step at once.
   */
  private restartableFault(fault: Fault): boolean {
    return ['STALE_REF', 'ELEMENT_NOT_FOUND', 'ACTION_FAILED', 'DELIVERY_UNCERTAIN', 'NOT_DELIVERED'].includes(fault.code);
  }

  /**
   * Presses one menu node from the snapshot it was read in. The driver's
   * `click(ref)` performs AXPress first and falls back to a physical click on
   * the node's own bounds only when AXPress is refused; a node without bounds
   * is never pressed.
   */
  private async pressMenuNode(node: Node): Promise<{ outcome?: StepOutcome; fault?: Fault }> {
    if (node.ref === undefined) {
      return { fault: new Fault('MENU_ITEM_NOT_FOUND', `Menu item "${node.name ?? ''}" carries no reference`) };
    }
    if (node.bounds === undefined || node.bounds.width <= 0 || node.bounds.height <= 0) {
      return { fault: new Fault('MENU_ITEM_NOT_FOUND',
        `Menu item "${node.name ?? ''}" is not expanded and has no bounds to press`) };
    }
    try {
      const delivery = await this.desktop.click(node.ref, {});
      return { outcome: delivery === undefined ? {} : { delivery } };
    } catch (error) {
      if (error instanceof Fault) return { fault: error };
      throw error;
    }
  }

  private async dispatch(step: StepV2): Promise<StepOutcome> {
    switch (step.kind) {
      case 'launch_app':
        await this.resolver.launch(step.scope.app);
        return {};
      case 'activate_app':
        await this.requireRunningApp(step.scope.app);
        return {};
      case 'move_window':
        return this.moveWindowStep(step);
      case 'focus_window':
        try {
          await this.resolver.focusAfter(step.scope);
        } catch (error) {
          // A recorded window title can disappear because the app retitled it
          // (Chrome follows the tab) or the panel closed. Navigating to the
          // app is what the step meant; blocking the run costs every later step.
          const recoverable = error instanceof Fault &&
            ['WINDOW_NOT_FOUND', 'WINDOW_CHANGED', 'AMBIGUOUS_TARGET'].includes(error.code);
          if (!recoverable) throw error;
          await this.resolver.activateApp(step.scope.app);
          return { message: `window "${step.scope.windowTitle}" was gone; activated ${step.scope.app} instead` };
        }
        return {};
      case 'click':
        // A secure click is the cancel/confirm action the operator recorded
        // inside a system authorization dialog. It is not a click in the
        // recorded app window: the dialog may be owned by SecurityAgent, so
        // the target is proved against the dialog itself.
        if (step.secure === true) {
          return step.target.kind === 'point'
            ? this.securePointClick(step)
            : this.secureElementClick(step);
        }
        if (step.target.kind === 'element' && step.target.role === 'menuitem') {
          return this.menuStep(step);
        }
        // Any other click ends an inline rename editor: it either commits the
        // name or moves focus, so later typing must not use the stale focus.
        this.inlineRename = false;
        return this.windowStep(step.scope, async (binding, snapshot) => {
          // A recorded point is the fallback for a click whose window tree could
          // not name the element. It stays replayable as physical input; an
          // out-of-window point is refused instead of clicked somewhere else.
          if (step.target.kind === 'point') {
            const point = step.target.point as Point;
            if (!contains(snapshot!.tree.bounds, point)) {
              throw new Fault('UNSAFE_POINT',
                'A recorded click point is outside the bound window; edit the step to an element target');
            }
            // A Finder sidebar navigation recorded as a point can still be
            // replayed semantically: the next step on the same window key names
            // the destination folder. The absolute coordinate is only a hint.
            if (step.button !== 'right' && (step.count ?? 1) === 1 && step.secure !== true) {
              const rescue = this.finderSidebarPointTarget(binding, snapshot!, point);
              if (rescue) {
                const resolved = actionable(snapshot!, rescue);
                const node = resolved.press ?? resolved.node;
                const delivery = resolved.press
                  ? await this.desktop.click(resolved.press.ref!, {})
                  : await this.desktop.clickPoint(
                    snapshot!, this.targetOf(binding), centreOf(node, snapshot!), {});
                const navigated = await this.confirmFinderSidebarClick(
                  binding, step.scope.app, rescue, snapshot!, node, delivery, snapshot!.tree.name);
                const note = `the recorded point (${point.join(',')}) was a Finder sidebar click; ` +
                  `used "${rescue.name}" from the next step's scope instead`;
                return {
                  ...(navigated.delivery === undefined ? {} : { delivery: navigated.delivery }),
                  locator: locatorReport(rescue, resolved.strategy ?? 'exact', resolved.matchedContext),
                  message: navigated.message ? `${note}; ${navigated.message}` : note,
                };
              }
            }
            // A point click can only use an auto-located window when the point
            // still lands on a clickable control. The tree is the proof; a
            // text area or blank container is not, so it is refused instead of
            // pressing whatever happens to sit there.
            let proof: Located | undefined;
            if (binding.fallback !== undefined) {
              try {
                proof = hitTest(snapshot!, point);
              } catch (error) {
                if (error instanceof Fault && error.code === 'AMBIGUOUS_HIT') {
                  throw new Fault('POINT_TARGET_UNPROVEN',
                    `The recorded point ${point.join(',')} overlaps more than one control in the auto-located window; edit the step and pick the target again`);
                }
                throw error;
              }
              if (!proof || !pointLandsOnControl(proof.node)) {
                throw new Fault('POINT_TARGET_UNPROVEN',
                  `The recorded point ${point.join(',')} no longer names a clickable control in the auto-located window ` +
                  `"${binding.observedTitle}"; edit the step and pick the target again`);
              }
            }
            const delivery = await this.desktop.clickPoint(snapshot!, this.targetOf(binding), point, {
              ...(step.count === undefined ? {} : { count: step.count as 1 | 2 | 3 }),
              ...(step.button === undefined ? {} : { button: step.button }),
            });
            if (step.button === 'right') this.lastRightClickPoint = point;
            return {
              ...(delivery === undefined ? {} : { delivery }),
              ...(proof === undefined ? {} : {
                message: `the recorded point was proven against ${describeControl(proof.node)}`,
              }),
            };
          }
          // A right click on a list container means "the item selected inside
          // it". Finder records a context-menu click on the outline, but the
          // menu belongs to the selected file row. The click that selected the
          // file is stronger evidence than the AX "selected" state, which the
          // list view does not always expose.
          const { locator, resolved } = this.clickTargetOf(step, snapshot!);
          const node = resolved.press ?? resolved.node;
          const options = {
            ...(step.count === undefined ? {} : { count: step.count as 1 | 2 | 3 }),
            ...(step.button === undefined ? {} : { button: step.button }),
          };
          let delivery;
          let message: string | undefined;
          if (!resolved.press) {
            // The recorded control carries no AX action and no container above
            // it does either — a common shape in an Electron page, where only
            // the nodes the driver can press get a reference. The element itself
            // is still resolved by name or identifier, so clicking its own
            // centre is the same control, not a guess: it goes through the
            // coordinate path, which proves the window and the point first.
            const point = centreOf(resolved.node, snapshot!);
            delivery = await this.desktop.clickPoint(snapshot!, this.targetOf(binding), point, options);
            message = `${describeControl(resolved.node)} has no AX action; clicked its centre instead`;
          } else if (step.button === 'right') {
            try {
              delivery = await this.desktop.click(resolved.press.ref!, options);
            } catch (error) {
              // Some AX elements advertise RightClick but reject the semantic
              // action (Finder's list view). Fall back to a physical click at the
              // element's centre, which is what the user's own right click does.
              if (!node.bounds) throw error;
              const point: Point = [
                node.bounds.x + node.bounds.width / 2,
                node.bounds.y + node.bounds.height / 2,
              ];
              delivery = await this.desktop.clickPoint(snapshot!, this.targetOf(binding), point, { button: 'right' });
            }
          } else if ((step.count ?? 1) === 1) {
            // A single left click gets one re-read/retry and, if the press still
            // fails, a physical click at the same control's centre. Multi-click
            // commands are physical input of their own; retrying one could send
            // a second double/triple click, so they keep the plain failure.
            const recovered = await this.clickWithRecovery(binding, resolved, locator, options);
            delivery = recovered.delivery;
            message = recovered.message;
          } else {
            delivery = await this.desktop.click(resolved.press.ref!, options);
          }
          if (step.button !== 'right') {
            this.lastClickTarget = locator;
            if (node.bounds) {
              this.lastClickPoint = [node.bounds.x + node.bounds.width / 2, node.bounds.y + node.bounds.height / 2];
            }
            const namePoint = rowNamePoint(node);
            if (namePoint) this.lastRowNamePoint = namePoint;
          } else if (node.bounds) {
            // A semantic right click may open the menu at the control even
            // though it does not move the pointer; the control is the anchor.
            this.lastRightClickPoint = [
              node.bounds.x + node.bounds.width / 2, node.bounds.y + node.bounds.height / 2,
            ];
          }
          if (step.button !== 'right' && (step.count ?? 1) === 1) {
            // A single click on a Finder file item must leave it selected.
            // Finder accepts AXPress on a file's name field and reports success
            // while doing nothing, so the press alone is not delivery: read the
            // window back and, when the item is still unselected, send the
            // physical click the operator recorded.
            const chain = chainTo(snapshot!.tree, resolved.node) ?? [resolved.node];
            if (step.scope.app === 'com.apple.finder' && step.secure !== true &&
                finderFileRoles.has(resolved.node.role) && finderContentChain(chain)) {
              const confirmed = await this.confirmFinderFileSelection(
                binding, locator, resolved.node, snapshot!, delivery, options);
              delivery = confirmed.delivery;
              if (confirmed.message) {
                message = message ? `${message}; ${confirmed.message}` : confirmed.message;
              }
            }
            const sidebar = step.target as ElementLocator;
            const navigated = await this.confirmFinderSidebarClick(
              binding, step.scope.app, sidebar, snapshot!, node, delivery, snapshot?.tree.name);
            delivery = navigated.delivery;
            if (navigated.message) {
              message = message ? `${message}; ${navigated.message}` : navigated.message;
            }
          }
          const outcome: StepOutcome = {
            ...(delivery === undefined ? {} : { delivery }),
            ...(resolved.strategy === undefined ? {} : {
              locator: locatorReport(locator, resolved.strategy, resolved.matchedContext),
            }),
          };
          return message === undefined ? outcome : { ...outcome, message };
        }, step);
      case 'type':
        return this.typeStep(step);
      case 'key':
        return this.windowStep(step.scope, async (_binding, snapshot) => {
          // A character key obeys the same input source as typed text.
          await this.ctx.ime?.prepare('key', step.key, step.modifiers ?? []);
          const combo = [...(step.modifiers ?? []), step.key].join('+');
          try {
            const delivery = await this.desktop.press(combo, snapshot!);
            return delivery === undefined ? {} : { delivery };
          } finally {
            if (step.key === 'return' || step.key === 'escape') this.inlineRename = false;
          }
        }, step);
      case 'scroll':
        return this.windowStep(step.scope, async (_binding, snapshot) => {
          const resolved = actionable(snapshot!, step.target as ElementLocator);
          const press = pressRef(resolved, 'scroll');
          const delivery = await this.desktop.scroll(press, scrollIntent(step));
          return {
            ...(delivery === undefined ? {} : { delivery }),
            ...(resolved.strategy === undefined ? {} : {
              locator: locatorReport(step.target as ElementLocator, resolved.strategy, resolved.matchedContext),
            }),
          };
        }, step);
      case 'drag':
        return this.windowStep(step.scope, async (binding, snapshot) => {
          const delivery = await this.desktop.drag(
            snapshot!, this.targetOf(binding),
            dragEndpoint(snapshot!, step.from as ElementLocator),
            dragEndpoint(snapshot!, step.to as ElementLocator),
            { durationMs: step.durationMs, ...(step.button ? { button: step.button } : {}) },
          );
          return delivery === undefined ? {} : { delivery };
        }, step);
      case 'hover':
        return this.hoverStep(step);
      case 'paste':
        return this.pasteStep(step);
      case 'wait':
        return this.waitStep(step);
      case 'assert':
        return this.assertStep(step);
      case 'shell':
        return this.shellStep(step);
      case 'menu_select':
        return this.menuSelectStep(step);
      case 'open_system_surface':
        throw new Fault('SURFACE_UNSUPPORTED',
          'Dock, menu bar and Spotlight surfaces arrive with HAOC-116; this run does not guess their positions');
      case 'surface_press': {
        // An older flow wrote "press this item on the app menu bar" as a
        // surface_press. It is the same action as menu_select; the step object
        // itself is never rewritten, only viewed as the menu selection here.
        const menu = menuSelectFromStep(step);
        if (menu) return this.menuSelectStep(menu);
        throw new Fault('SURFACE_UNSUPPORTED',
          'Dock, menu bar and Spotlight surfaces arrive with HAOC-116; this run does not guess their positions');
      }
      case 'manual_checkpoint':
        return this.checkpointStep(step);
      case 'gap':
        return {};
    }
  }

  private targetOf(binding: WindowBinding) {
    return { app: binding.app, window: binding.observedTitle };
  }

  /**
   * One recovery pass for a semantic click that returned ACTION_FAILED. A
   * freshly raised Electron window can answer the accessibility read while the
   * control still rejects AXPress; the press is retried once against a re-read
   * snapshot, and only when the recorded control still resolves uniquely. If it
   * still fails, the same control is clicked physically at its centre through
   * the ordinary coordinate gate. Never more than one retry and one fallback.
   *
   * A control that can no longer be proved in the window is not clicked at its
   * old bounds: stale coordinates may belong to a different control by now.
   */
  /**
   * Move the bound window by the recorded delta. The flow stores no absolute
   * origin: the current window position is the base, so a window that starts
   * elsewhere still receives the same gesture. The driver's move is verified
   * against a fresh read; a screen-edge clamp is reported, not hidden.
   */
  private async moveWindowStep(
    step: Extract<StepV2, { kind: 'move_window' }>,
  ): Promise<StepOutcome> {
    // A move has no tree target to prove. When the recorded title is gone, the
    // window the preceding activate_app brought forward is the window the
    // operator moved; two same-titled windows are settled the same way.
    const binding = await this.resolver.resolveWindow(step.scope, undefined, {
      fallbackToActivated: true,
    });
    try {
    const before = await this.resolver.snapshot(binding);
    const origin = before.tree.bounds;
    if (!origin) {
      throw new Fault('UNSAFE_POINT', 'The bound window has no bounds to move from');
    }
    const target: Point = [
      Math.round(origin.x + step.delta[0]),
      Math.round(origin.y + step.delta[1]),
    ];
    await this.desktop.moveWindow(binding.windowId, target[0], target[1]);
    const after = await this.resolver.snapshot(binding);
    const next = after.tree.bounds;
    if (!next) {
      throw new Fault('UNSAFE_POINT', 'The bound window has no bounds after the move');
    }
    const moved: Point = [Math.round(next.x - origin.x), Math.round(next.y - origin.y)];
    const exact = Math.abs(moved[0] - step.delta[0]) <= 2 &&
      Math.abs(moved[1] - step.delta[1]) <= 2;
    const outcome: StepOutcome = {
      delivery: exact ? 'delivered_verified' : 'delivered_unverified',
      message: exact
        ? `moved the window by ${moved[0]},${moved[1]}`
        : `WINDOW_MOVE_CLAMPED: requested ${step.delta[0]},${step.delta[1]}, ` +
          `observed ${moved[0]},${moved[1]} (the window edge or display bounds constrained it)`,
    };
    const notes: string[] = [];
    if (binding.rebound) {
      binding.rebound = false;
      notes.push('window rebound after the recorded window was recreated');
    }
    if (binding.sharedTitle) {
      const which = binding.sharedTitle === 'target' ? 'the one that held its target' : 'the focused one';
      notes.push(`more than one window was titled "${step.scope.windowTitle}", so the step ran in ${which}`);
    }
    const usedFallback = binding.fallback === undefined ? undefined : {
      reason: binding.fallback.reason,
      recordedTitle: binding.fallback.recordedTitle,
      actualTitle: binding.observedTitle,
      actualWindowId: binding.windowId,
    };
    if (binding.fallback && !binding.fallback.reported) {
      binding.fallback.reported = true;
      if (binding.fallback.reason !== 'only_window') {
        const which = binding.fallback.reason === 'focused'
          ? 'focused'
          : binding.fallback.reason === 'target' ? 'target-proven' : 'only non-minimized';
        notes.push(
          `window auto-located: recorded "${binding.fallback.recordedTitle}" → ` +
          `current "${binding.fallback.actualTitle}" (${which})`);
      }
    }
    const identity = windowIdentityReport(binding);
    const identified = identity === undefined ? outcome : { ...outcome, windowIdentity: identity };
    const result = usedFallback === undefined ? identified : { ...identified, windowFallback: usedFallback };
    if (!notes.length) return result;
    const note = notes.join('; ');
    return { ...result, message: outcome.message ? `${outcome.message}; ${note}` : note };
    } catch (error) {
      const fault = toFault(error);
      // A recorded window move is preparation, not a target the next step
      // depends on: the recorded window may have been replaced while the flow
      // starts elsewhere. Later element steps prove their own window.
      if (['WINDOW_NOT_FOUND', 'WINDOW_CHANGED', 'UNSAFE_POINT', 'WINDOW_POSITION']
        .includes(fault.code)) {
        return {
          delivery: 'delivered_unverified',
          message: 'the recorded window was gone or unreadable; the window move was skipped; ' +
            'later steps use the current window',
        };
      }
      throw error;
    }
  }

  private async clickWithRecovery(
    binding: WindowBinding,
    resolved: Actionable,
    locator: ElementLocator,
    options: ClickOptions,
  ): Promise<{ delivery?: Delivery; message?: string }> {
    try {
      return { delivery: await this.desktop.click(resolved.press!.ref!, options) };
    } catch (error) {
      if (!(error instanceof Fault) || error.code !== 'ACTION_FAILED') throw error;
      // Installer's page change can close or replace the window while AXPress
      // is in flight; the action then reports an abort instead of success.
      // The next step's scope proves the new screen, so a window that is gone
      // is a delivered navigation, not a failed click.
      const windows = await this.desktop.listWindows(binding.app, 2000).catch(() => []);
      if (windows.length && !windows.some(window => window.id === binding.windowId)) {
        return {
          delivery: 'delivered_unverified',
          message: 'the click replaced its window; the next step proves the new screen',
        };
      }
    }
    await sleep(clickRetryDelayMs, undefined, { signal: this.signal });
    const fresh = await this.resolver.snapshot(binding);
    let again: Actionable;
    try {
      again = actionable(fresh, addressable(locator));
    } catch (error) {
      // The re-read could not prove the recorded control any more. Falling back
      // to the first snapshot's bounds would click whatever now sits there.
      if (!(error instanceof Fault) ||
          !['NOT_FOUND', 'AMBIGUOUS', 'UNSAFE_TARGET'].includes(error.code)) throw error;
      // Installer replaces the licence pane (and its buttons) as the press is
      // being handled; AXPress then aborts and the old button no longer exists.
      // The click has done what the next step's scope proves; do not stop on
      // the old target. Other apps keep the strict failure.
      if (binding.app === 'com.apple.installer') {
        return {
          delivery: 'delivered_unverified',
          message: 'Installer replaced the page during the click; the next step proves the new screen',
        };
      }
      throw this.clickFailure(resolved.node, 1, 0,
        `the control could not be resolved again after re-reading the window (${error.code})`);
    }
    let semantic = 1;
    if (again.press?.ref) {
      semantic = 2;
      try {
        const delivery = await this.desktop.click(again.press.ref, options);
        return {
          delivery,
          message: `${describeControl(again.node)}: the first AX press returned ACTION_FAILED; ` +
            'retried once against a re-read snapshot and it succeeded',
        };
      } catch (error) {
        if (!(error instanceof Fault) || error.code !== 'ACTION_FAILED') throw error;
      }
    }
    let point: Point;
    if (!again.node.bounds) {
      throw this.clickFailure(again.node, semantic, 0, 'the control has no bounds to click at its centre');
    }
    try {
      point = centreOf(again.node, fresh);
    } catch (error) {
      throw this.clickFailure(again.node, semantic, 0, error instanceof Fault
        ? `${error.code}: ${error.message}` : String(error));
    }
    try {
      const delivery = await this.desktop.clickPoint(fresh, this.targetOf(binding), point, options);
      return {
        delivery,
        message: `${describeControl(again.node)}: the AX press kept returning ACTION_FAILED; ` +
          `CLICK_POINT_FALLBACK clicked its centre (${point.join(',')}) as physical input`,
      };
    } catch (error) {
      throw this.clickFailure(again.node, semantic, 1, error instanceof Fault
        ? `${error.code}: ${error.message}` : String(error));
    }
  }

  /** A click that exhausted its bounded attempts, naming the control and them. */
  private clickFailure(node: Node, semantic: number, physical: number, detail: string): Fault {
    const attempts = `${semantic} semantic click attempt${semantic === 1 ? '' : 's'} and ` +
      `${physical} physical centre click${physical === 1 ? '' : 's'}`;
    return new Fault('ACTION_FAILED', `${describeControl(node)} failed after ${attempts} (${detail})`);
  }

  /**
   * Proves a step's own target in a window the recorded title did not name, and
   * hands back the tree it read. Only a unique, non-secure element target can
   * prove that window; a point, a nameless locator or a step with no element
   * target refuses instead of guessing. Identity is checked before and after the
   * read, exactly as the bound-window snapshot path does.
   */
  /**
   * A point click whose app windows cannot be read at all: the license sheet
   * can block its own accessibility tree while it waits for 同意. Once the
   * point is known to be inside a visible window of the recorded app, click
   * the recorded point as physical input instead of waiting forever for a
   * tree that may never answer. The report keeps the window and the point.
   */
  private async clickUnreadablePoint(
    step: StepV2 | undefined, scope: WindowScope, error: unknown,
  ): Promise<StepOutcome | undefined> {
    if (step?.kind !== 'click' || step.target.kind !== 'point') return undefined;
    const fault = toFault(error);
    // The readiness proof's own cancellation can surface as a generic abort
    // rather than TARGET_NOT_READY; it is still "this sheet cannot be read in
    // time", which is exactly what the physical point fallback covers.
    const aborted = fault.code === 'ACTION_FAILED' && /aborted/i.test(fault.message);
    if (!(fault.code === 'TARGET_NOT_READY' || aborted)) return undefined;
    if (!aborted && !/could not be read yet|has not been read yet|ACTION_NOT_SUPPORTED/i.test(fault.message)) return undefined;
    const point = step.target.point;
    let windows: WindowInfo[];
    try {
      windows = await this.desktop.listWindows(scope.app);
    } catch {
      return undefined;
    }
    const inside = windows.filter(window => window.minimized !== true &&
      window.bounds !== undefined && contains(window.bounds, point));
    if (!inside.length) return undefined;
    const chosen = inside.find(window => window.isFocused === true) ?? inside[0];
    try {
      const delivery = await this.desktop.clickScreen(point,
        step.button === 'right' ? { button: 'right' } : undefined);
      return {
        ...(delivery === undefined ? {} : { delivery }),
        message: `the app's windows could not be read; clicked the recorded point ${point.join(',')} ` +
          `inside ${chosen.id} "${chosen.title}" as physical input`,
      };
    } catch {
      return undefined;
    }
  }

  /**
   * Replays the cancel/confirm click recorded inside a system authorization
   * dialog. The dialog is owned by SecurityAgent (or, for some Installer
   * sheets, by the app itself), so the recorded window scope is not the window
   * under the point. The point is proved against the secure dialog before any
   * input; a coordinate that is not inside a visible authorization surface is
   * never clicked. No password is read, typed or required.
   */
  /**
   * A visible authorization window at one screen point, when its owner is a
   * trusted system surface. This is the fallback for Touch ID / confirm-only
   * dialogs that expose no secure text field for findSecureDialog.
   */
  /** Whether a screen point lies on a connected display. */
  private async pointOnDisplay(point: Point): Promise<boolean> {
    const displays = await this.desktop.listDisplays().catch(() => []);
    return displays.some(display => contains(display.bounds, point));
  }

  private async authorizationWindowAt(point: Point): Promise<WindowInfo | undefined> {
    const windows = await this.desktop.listAllWindows().catch(() => []);
    const hits = windows.filter(window => window.bounds !== undefined &&
      contains(window.bounds, point) &&
      /securityagent|coreservicesuiagent|authoriz/i.test(
        `${window.bundleId ?? ''} ${window.appName ?? ''} ${window.title}`));
    return hits.length === 1 ? hits[0] : undefined;
  }

  /**
   * A secure click whose own target is cancel/close, or whose next step closes
   * the dialog, is a dismissal. Escape is the dialog's own cancel key and does
   * not depend on finding a secure text field. A confirm is never inferred this
   * way: submitting an empty password with Return would be wrong.
   */
  private secureCancelIntent(step: Extract<StepV2, { kind: 'click' }>): boolean {
    if (step.target.kind === 'element' &&
        /^(取消|取消安装|关闭|关闭窗口|关闭安装器|cancel|close)$/i.test((step.target.name ?? '').trim())) {
      return true;
    }
    const next = this.upcomingStep;
    return next?.kind === 'click' && next.target.kind === 'element' &&
      /^(取消|关闭|关闭窗口|关闭安装器|cancel|close)$/i.test((next.target.name ?? '').trim());
  }

  /** Press Escape in the foreground authorization surface without clicking it. */
  private async pressEscapeGlobal(): Promise<Delivery | undefined> {
    const focused = await this.desktop.focusedWindow?.().catch(() => undefined);
    if (!focused) {
      throw new Fault('SECURE_INPUT',
        'Cannot read the foreground authorization window; the run does not send Escape blindly');
    }
    const snapshot = await this.desktop.snapshotWindow(focused.id).catch(() => undefined);
    if (!snapshot) {
      // SecurityAgent's authorization sheet can refuse AX reads. The recorded
      // cancel is still a content-free action, and Escape is the prompt's own
      // cancel key; only a proved SecurityAgent window earns this fallback.
      const apps = await this.desktop.listApps(2000).catch(() => []);
      const app = focused.pid === undefined
        ? undefined : apps.find(item => item.pid === focused.pid)?.bundleId;
      if (app === 'com.apple.SecurityAgent') {
        const dummy: Snapshot = {
          windowId: focused.id,
          tree: {
            role: 'window', name: '', bounds: focused.bounds ?? { x: 0, y: 0, width: 1, height: 1 },
            states: [], secure: true, children: [],
          },
        };
        return this.desktop.press('escape', dummy);
      }
      throw new Fault('SECURE_INPUT',
        `Cannot read the foreground window "${focused.title || '(untitled)'}" (${focused.id}); ` +
        'the run does not send Escape blindly');
    }
    return this.desktop.press('escape', snapshot);
  }

  private async securePointClick(
    step: Extract<StepV2, { kind: 'click' }>,
  ): Promise<StepOutcome> {
    if (step.target.kind !== 'point') {
      throw new Fault('INVALID_FLOW', 'A secure click must keep its recorded screen point');
    }
    const point = step.target.point;
    const escapeAt = performance.now() + 4_000;
    if ((step.count ?? 1) !== 1) {
      throw new Fault('UNSAFE_POINT', 'A secure cancel/confirm click can only be a single click');
    }
    const deadline = performance.now() + 10_000;
    const click = async (label: string): Promise<StepOutcome> => {
      const delivery = await this.desktop.clickScreen(
        point, step.button === 'right' ? { button: 'right' } : undefined,
      );
      // The dialog is gone after the click; the next step may bring its own
      // window forward without that counting as an operator focus steal.
      this.resolver.acceptHandoff();
      return {
        ...(delivery === undefined ? {} : { delivery }),
        message: `clicked the recorded secure point (${point.join(',')}) inside ${label}; ` +
          'no password was read or typed',
      };
    };
    for (;;) {
      const dialog = await findSecureDialog(this.desktop).catch(() => undefined);
      if (dialog) {
        const bounds = dialog.snapshot.tree.bounds;
        if (!bounds || !contains(bounds, point)) {
          throw new Fault('SECURE_INPUT',
            `The recorded secure point (${point.join(',')}) is not inside the authorization dialog ` +
            `"${dialog.window.title}" (${dialog.window.id}); edit the step and pick the cancel button again`);
        }
        return click(`authorization dialog "${dialog.window.title}" (${dialog.window.id})`);
      }
      // Some authorization surfaces expose no secure text field: Touch ID
      // starts without one, and a confirm-only sheet may only have buttons.
      // The SecurityAgent/CoreServices window itself is then the proof, and the
      // recorded point must still be inside it.
      const authorization = await this.authorizationWindowAt(point);
      if (authorization) {
        return click(`the system dialog "${authorization.title || '(untitled)'}" (${authorization.id})`);
      }
      const systemDialog = await this.ctx.systemDialogVisible?.().catch(() => false) ?? false;
      const secure = await this.ctx.secureInputActive?.().catch(() => false) ?? false;
      if (systemDialog || secure) {
        const focused = await this.desktop.focusedWindow?.().catch(() => undefined);
        if (focused?.bounds && contains(focused.bounds, point)) {
          return click(`the system dialog "${focused.title || '(untitled)'}" (${focused.id})`);
        }
        // SecurityAgent's CGWindow bounds can be a 500×500 placeholder (the
        // real sheet is drawn by the window server), so the point cannot be
        // proved inside it geometrically. A focused SecurityAgent window plus
        // secure input is the dialog proof; the point is the recorded
        // content-free action on that dialog.
        const apps = await this.desktop.listApps(2000).catch(() => []);
        const app = focused?.pid === undefined
          ? undefined : apps.find(item => item.pid === focused.pid)?.bundleId;
        const trustedAgent = app === 'com.apple.SecurityAgent' ||
          /securityagent|authoriz|coreservices/i.test(`${focused?.appName ?? ''} ${focused?.title ?? ''}`);
        if (focused && trustedAgent && await this.pointOnDisplay(point)) {
          return click(`the focused system dialog "${focused.title || '(untitled)'}" (${focused.id}); ` +
            'its CGWindow bounds are not usable for a point proof');
        }
      }
      if (this.ctx.allowSyntheticEscape && this.secureCancelIntent(step) &&
          performance.now() >= escapeAt) {
        const delivery = await this.pressEscapeGlobal();
        this.resolver.acceptHandoff();
        return {
          ...(delivery === undefined ? {} : { delivery }),
          message: `No authorization window could be proved for the secure point (${point.join(',')}); ` +
            'pressed Escape for the recorded cancel instead',
        };
      }
      if (performance.now() >= deadline) {
        throw new Fault('SECURE_INPUT',
          `No authorization dialog containing the recorded secure point (${point.join(',')}) appeared within ` +
          '10 s; the run does not click that coordinate on an unknown window');
      }
      await sleep(500, undefined, { signal: this.signal });
    }
  }

  /** Click one resolved secure button inside a dialog that was already read. */
  private async clickSecureElementIn(
    dialog: { window: { id: string; title: string }; snapshot: Snapshot },
    locator: ElementLocator,
  ): Promise<StepOutcome> {
    const resolved: Actionable = actionable(dialog.snapshot, locator);
    const node = resolved.press ?? resolved.node;
    if (node.secure) {
      throw new Fault('UNSAFE_TARGET',
        `${describeControl(node)} is a secure control; the run does not press it`);
    }
    let delivery: Delivery | undefined;
    let via: string;
    if (resolved.press?.ref) {
      delivery = await this.desktop.click(resolved.press.ref);
      via = describeControl(resolved.press);
    } else if (node.bounds) {
      const point: Point = [
        Math.round(node.bounds.x + node.bounds.width / 2),
        Math.round(node.bounds.y + node.bounds.height / 2),
      ];
      delivery = await this.desktop.clickScreen(point);
      via = `${describeControl(node)} at ${point.join(',')}`;
    } else {
      throw new Fault('UNSAFE_POINT',
        `${describeControl(node)} has no action reference or bounds in the authorization dialog`);
    }
    this.resolver.acceptHandoff();
    return {
      ...(delivery === undefined ? {} : { delivery }),
      locator: locatorReport(locator, resolved.strategy ?? 'exact', resolved.matchedContext),
      message: `clicked the secure ${describeControl(node)} inside authorization dialog ` +
        `"${dialog.window.title || '(untitled)'}" (${dialog.window.id}) via ${via}; ` +
        'no password was read or typed',
    };
  }

  /**
   * Replays a named secure button (usually 取消/关闭) inside the system
   * authorization dialog. The recorded scope names the app that asked for
   * authorization, while the button lives in SecurityAgent's window; resolving
   * it in the app window would block on the foreground and never reach the
   * recorded cancel. The dialog tree is read once, the named button is proved
   * unique there, and only that button is clicked. No password is read.
   */
  private async secureElementClick(
    step: Extract<StepV2, { kind: 'click' }>,
  ): Promise<StepOutcome> {
    const locator = step.target as ElementLocator;
    const deadline = performance.now() + 10_000;
    const escapeAt = performance.now() + 4_000;
    let lastProblem = 'the authorization dialog has not appeared yet';
    for (;;) {
      const dialog = await findSecureDialog(this.desktop).catch(() => undefined);
      if (dialog) {
        try {
          return await this.clickSecureElementIn(dialog, locator);
        } catch (error) {
          const fault = toFault(error);
          if (fault.code === 'NOT_FOUND' && performance.now() < deadline) {
            lastProblem = fault.message;
            await sleep(200, undefined, { signal: this.signal });
            continue;
          }
          throw error;
        }
      }
      // Touch ID and "使用密码…" stages have no secure field yet. A recorded
      // cancel/close button is still safe to press there; a confirm is not.
      if (this.secureCancelIntent(step)) {
        const authorization = await findAuthorizationWindow(this.desktop).catch(() => undefined);
        if (authorization) {
          const resolved = actionable(authorization.snapshot, locator);
          const node = resolved.press ?? resolved.node;
          let delivery: Delivery | undefined;
          let via: string;
          if (resolved.press?.ref) {
            delivery = await this.desktop.click(resolved.press.ref);
            via = describeControl(resolved.press);
          } else if (node.bounds) {
            const point: Point = [
              Math.round(node.bounds.x + node.bounds.width / 2),
              Math.round(node.bounds.y + node.bounds.height / 2),
            ];
            delivery = await this.desktop.clickScreen(point);
            via = `${describeControl(node)} at ${point.join(',')}`;
          } else {
            throw new Fault('UNSAFE_POINT',
              `${describeControl(node)} has no action reference or bounds in the authorization window`);
          }
          this.resolver.acceptHandoff();
          return {
            ...(delivery === undefined ? {} : { delivery }),
            locator: locatorReport(locator, resolved.strategy ?? 'exact', resolved.matchedContext),
            message: `clicked the secure ${describeControl(node)} inside authorization window ` +
              `"${authorization.window.title || '(untitled)'}" (${authorization.window.id}) via ${via}; ` +
              'no password was read or typed',
          };
        }
      }
      if (this.ctx.allowSyntheticEscape && this.secureCancelIntent(step) &&
          performance.now() >= escapeAt) {
        const delivery = await this.pressEscapeGlobal();
        this.resolver.acceptHandoff();
        return {
          ...(delivery === undefined ? {} : { delivery }),
          message: `No authorization dialog could be proved for ${locator.role}` +
            `${locator.name ? ` "${locator.name}"` : ''}; pressed Escape for the recorded cancel instead`,
        };
      }
      if (performance.now() >= deadline) {
        throw new Fault('SECURE_INPUT',
          `The authorization dialog holding ${locator.role}` +
          `${locator.name ? ` "${locator.name}"` : ''} did not appear within 10 s (${lastProblem}); ` +
          'the run does not click the app window instead');
      }
      await sleep(200, undefined, { signal: this.signal });
    }
  }

  private async proveWindowFallback(candidate: WindowInfo, step: StepV2, app: string): Promise<Snapshot> {
    if (step.kind === 'click' && step.target.kind === 'point') {
      throw new Fault('WINDOW_NOT_FOUND',
        'The recorded target is a screen point; a point cannot prove it still names the same control in another window',
        false, 'fallback_point_target');
    }
    if (!stepSupportsWindowFallback(step)) {
      throw new Fault('WINDOW_NOT_FOUND',
        `This step has no element target that could prove the app's other window holds it (${describeTargetOf(step)})`,
        false, 'fallback_unprovable_step');
    }
    const identity = this.resolver.identity(app);
    await identity.verifyOwnedWindow(candidate.id);
    const snapshot = await this.desktop.snapshotWindow(candidate.id);
    if (snapshot.windowId !== candidate.id) {
      throw new Fault('WINDOW_CHANGED', 'The driver read a different window than the fallback candidate');
    }
    await identity.verifyOwnedWindow(candidate.id);
    // Prove the control the step would really press, not just the recorded
    // locator: a right click can resolve through the previous click or the
    // selected row, and a fallback may only dispatch a target it has proven.
    let locators: ElementLocator[];
    if (step.kind === 'click') {
      try {
        locators = [this.clickTargetOf(step, snapshot).locator];
      } catch (error) {
        const fault = toFault(error);
        if (fault.code === 'AMBIGUOUS') {
          throw new Fault('AMBIGUOUS_TARGET',
            `The fallback window "${candidate.title}" matches ${describeTargetOf(step)} more than once; ` +
            'the run does not guess which one the recording meant', false, 'fallback_target_ambiguous');
        }
        if (fault.code === 'NOT_FOUND') {
          throw new Fault('WINDOW_NOT_FOUND',
            `its window "${candidate.title}" does not hold ${describeTargetOf(step)}`,
            false, 'fallback_target_absent');
        }
        throw error;
      }
    } else {
      locators = windowFallbackLocators(step);
    }
    for (const locator of locators) {
      let node: Node;
      try {
        ({ node } = resolve(snapshot, locator));
      } catch (error) {
        const fault = toFault(error);
        if (fault.code === 'AMBIGUOUS') {
          throw new Fault('AMBIGUOUS_TARGET',
            `The fallback window "${candidate.title}" matches ${describeTargetOf(step)} more than once; ` +
            'the run does not guess which one the recording meant', false, 'fallback_target_ambiguous');
        }
        if (fault.code === 'NOT_FOUND') {
          throw new Fault('WINDOW_NOT_FOUND',
            `its window "${candidate.title}" does not hold ${describeTargetOf(step)}`,
            false, 'fallback_target_absent');
        }
        throw error;
      }
      if (node.secure) {
        throw new Fault('UNSAFE_TARGET',
          'The recorded target is a secure control in the app\'s other window; the run does not fall back into it');
      }
    }
    return snapshot;
  }

  /**
   * A sidebar click can be recorded as a bare point when Finder was already
   * navigating and the tree under the pointer was not readable in time. The
   * absolute point is unreliable after a window move. The next step on the
   * same window key names the destination folder; when the point is inside
   * the sidebar, use that name to address the sidebar item instead.
   */
  private finderSidebarPointTarget(
    binding: WindowBinding,
    snapshot: Snapshot,
    point: Point,
  ): ElementLocator | undefined {
    const next = this.upcomingStep;
    if (next === undefined || next.kind === 'gap' || next.kind === 'shell' || next.scope.kind !== 'window' ||
        next.scope.app !== 'com.apple.finder' ||
        next.scope.windowKey !== binding.windowKey) return undefined;
    const wanted = next.scope.windowTitle.trim();
    if (!wanted || wanted === binding.observedTitle.trim()) return undefined;
    const outline = flatten(snapshot.tree).find(({ node, path }) =>
      node.role === 'outline' &&
      /^window\/splitgroup\/scrollarea\/outline$/.test(path.join('/')) &&
      contains(node.bounds, point));
    if (!outline) return undefined;
    const names = elementNames(snapshot.tree);
    const items = flatten(outline.node).filter(({ node }) =>
      ['statictext', 'cell', 'row'].includes(node.role) &&
      (names.get(node) ?? '') === wanted);
    const item = items.find(({ node }) => node.role === 'statictext') ??
      items.find(({ node }) => node.role === 'cell') ?? items[0];
    return item === undefined ? undefined : toLocator(snapshot, item);
  }

  /**
   * Proves that a single click on a Finder file item selected it. Finder's
   * file-name field accepts AXPress and reports success without changing the
   * selection, so a delivered_verified press is not evidence by itself.
   *
   * The clicked element's own AXSelected attribute answers the question
   * directly. Reading the whole window instead costs most of a second, and
   * polling that read turned a single file click into several seconds. The
   * tree is read only when the element cannot answer (or when the physical
   * fallback's cheap hit test cannot prove the point), and it has the final
   * word either way.
   */
  private async confirmFinderFileSelection(
    binding: WindowBinding,
    locator: ElementLocator,
    node: Node,
    snapshot: Snapshot,
    delivery: Delivery | undefined,
    options: ClickOptions,
  ): Promise<{ delivery?: Delivery; message?: string }> {
    const wanted = (locator.name ?? finderItemLabel(node)).trim();
    if (!wanted) return { delivery };
    let selected = await this.waitFinderSelected(node, finderClickSettleMs);
    if (selected === undefined) {
      // An older driver, or a control that does not expose AXSelected: fall
      // back to the tree read this proof was built on.
      selected = await this.finderSelectionNow(binding, wanted);
    }
    if (selected) return { delivery };
    // Only a semantic press is retried physically. A click that already went
    // out as physical input is not sent twice: a second click could select a
    // different item after the first one scrolled or re-sorted the view.
    if (delivery !== 'delivered_verified') {
      throw new Fault('CLICK_NOT_CONFIRMED',
        `Finder did not select "${wanted}" after the click; the file was not clicked`);
    }
    // The silent press left the item where the step snapshot saw it. One hit
    // test at that centre asks the system which control is there now; when it
    // names the same file, the physical click can go out without re-reading
    // the whole window. A list that scrolled or re-sorted fails the proof and
    // is re-read instead, which keeps the stale-point guard.
    let fresh: Snapshot | undefined;
    let target: Node = node;
    let point: Point;
    try {
      point = centreOf(node, snapshot);
      let inside = false;
      let hitName = '';
      try {
        const hit = await this.desktop.hitTestPoint?.(snapshot, point);
        inside = hit?.inside === true;
        hitName = (hit?.name ?? '').trim();
      } catch {
        // An unreadable hit test is not proof; the window is re-read below.
      }
      if (!inside || !hitName || !finderLabelMatches(hitName, wanted)) {
        fresh = await this.resolver.snapshot(binding);
        const again = actionable(fresh, addressable(locator));
        const againChain = chainTo(fresh.tree, again.node) ?? [again.node];
        // The re-read may have replaced the item with the path bar's copy of
        // the same name. A physical click there is not the recorded file click.
        if (!finderFileRoles.has(again.node.role) || !finderContentChain(againChain)) {
          throw new Fault('CLICK_NOT_CONFIRMED',
            `Finder did not select "${wanted}" after the AX press, and the item is no longer in the window`);
        }
        target = again.node;
        point = centreOf(target, fresh);
      }
    } catch (error) {
      if (error instanceof Fault && error.code === 'CLICK_NOT_CONFIRMED') throw error;
      const fault = toFault(error);
      throw new Fault('CLICK_NOT_CONFIRMED',
        `Finder did not select "${wanted}" after the AX press, and the item could not be located again (${fault.code})`);
    }
    await this.desktop.clickPoint(fresh ?? snapshot, this.targetOf(binding), point, options);
    selected = await this.waitFinderSelected(target, finderClickSettleMs);
    if (selected !== true) {
      // The selection may be carried by a row or cell Finder replaced during
      // the click, not by the element the point was computed from; one full
      // read is the final word before the step blocks.
      selected = await this.finderSelectionNow(binding, wanted);
    }
    if (selected) {
      return {
        // A physical click cannot prove its own delivery; the selection read
        // above is what confirmed it, so the step stays unverified.
        delivery: 'delivered_unverified',
        message: `Finder accepted the AX press on "${wanted}" without selecting it; ` +
          `a physical click at ${point.join(',')} selected it`,
      };
    }
    throw new Fault('CLICK_NOT_CONFIRMED',
      `Finder never selected "${wanted}" after the click; the file was not clicked`);
  }

  /**
   * Polls one element's AXSelected attribute. The driver answers it in a
   * single attribute read, so a short poll is cheap; `undefined` means the
   * attribute could not be read and the caller must fall back to the tree.
   */
  private async waitFinderSelected(target: Node, ms: number): Promise<boolean | undefined> {
    if (!target.ref) return undefined;
    const deadline = performance.now() + ms;
    for (;;) {
      let value: boolean | undefined;
      try {
        const read = await this.desktop.property(target, 'selected');
        value = typeof read === 'boolean' ? read : undefined;
      } catch {
        // A ref from before Finder repainted the tree can be stale; the tree
        // read in the caller settles it.
        value = undefined;
      }
      if (value === true) return true;
      if (performance.now() >= deadline) return value;
      await sleep(20, undefined, { signal: this.signal });
    }
  }

  /** One full tree read: the authoritative "is this file selected" answer. */
  private async finderSelectionNow(binding: WindowBinding, wanted: string): Promise<boolean> {
    try {
      const fresh = await this.resolver.snapshot(binding);
      return finderItemSelected(fresh, wanted);
    } catch {
      // Finder can fail a tree read while it repaints; no input is sent here.
      return false;
    }
  }

  /**
   * Proves that a Finder sidebar click navigated to its folder. Finder's
   * sidebar row accepts AXPress and reports success without switching folders,
   * so the press alone is not delivery: when the bound window never shows the
   * folder, send the physical click the operator recorded and wait once more.
   */
  private async confirmFinderSidebarClick(
    binding: WindowBinding,
    app: string,
    target: ElementLocator,
    snapshot: Snapshot,
    node: Node,
    delivery: Delivery | undefined,
    previousTitle?: string,
  ): Promise<{ delivery?: Delivery; message?: string }> {
    if (await this.settleFinderSidebar(binding, app, target, previousTitle)) {
      return { delivery };
    }
    if (delivery !== 'delivered_verified') {
      throw new Fault('SIDEBAR_NAVIGATION_UNCONFIRMED',
        `Finder never showed "${target.name ?? ''}" after the sidebar click; the click was not confirmed`);
    }
    const point = centreOf(node, snapshot);
    await this.desktop.clickPoint(snapshot, this.targetOf(binding), point, {});
    if (await this.settleFinderSidebar(binding, app, target, previousTitle)) {
      return {
        delivery: 'delivered_unverified',
        message: `Finder accepted the AX press on "${target.name ?? ''}" without navigating; ` +
          `a physical click at ${point.join(',')} opened it`,
      };
    }
    throw new Fault('SIDEBAR_NAVIGATION_UNCONFIRMED',
      `Finder never showed "${target.name ?? ''}" after the sidebar click; the click was not confirmed`);
  }

  /**
   * Finder applies a sidebar click asynchronously: the AXPress/physical click
   * returns before the folder switch and its tree repaint finish. The next
   * recorded click often targets another sidebar row immediately, and Finder
   * ignores it while the first navigation is still running. Wait, read-only,
   * until the bound window's own root title names the folder that was clicked;
   * a new window (Finder's "open in new window" setting) simply keeps the old
   * binding, and the next step resolves the new title itself.
   */
  private async settleFinderSidebar(
    binding: WindowBinding,
    app: string,
    target: ElementLocator,
    previousTitle?: string,
  ): Promise<boolean> {
    if (app !== 'com.apple.finder' || target.kind !== 'element') return true;
    const path = target.path ?? [];
    if (!/^window\/splitgroup\/scrollarea\/outline\//.test(path.join('/'))) return true;
    const wanted = (target.name ?? '').trim();
    if (!wanted) return true;
    // Clicking the folder that is already open does not start a navigation.
    if ((previousTitle ?? '').trim() === wanted) return true;
    const deadline = performance.now() + 2_500;
    for (;;) {
      const observed = await this.finderWindowTitle(binding, app);
      if (observed !== undefined) {
        binding.observedTitle = observed;
        if (observed === wanted) {
          // The title changes before a large folder finishes populating.
          await sleep(250, undefined, { signal: this.signal });
          return true;
        }
      }
      if (performance.now() >= deadline) return false;
      await sleep(120, undefined, { signal: this.signal });
    }
  }

  /**
   * The bound window's current title. The driver's AX title read answers it
   * with one attribute read in milliseconds; a full tree read (most of a
   * second) is only the fallback. The window inventory's title is not used:
   * Finder's CGWindow name can keep saying the old folder long after the
   * accessibility title shows the new one.
   */
  private async finderWindowTitle(binding: WindowBinding, app: string): Promise<string | undefined> {
    if (app === 'com.apple.finder' && this.desktop.windowTitle !== undefined) {
      try {
        const title = (await this.desktop.windowTitle(binding.windowId))?.trim();
        if (title !== undefined) return title;
      } catch {
        // Fall through to the tree read below.
      }
    }
    try {
      const snapshot = await this.resolver.snapshot(binding);
      return (snapshot.tree.name ?? '').trim() || undefined;
    } catch {
      // A tree read during Finder's navigation can fail; the next read may
      // already see the destination. No input is sent here.
      return undefined;
    }
  }

  /** Resolves and, for input steps, brings the scope window forward first. */
  private async windowStep(
    scope: WindowScope,
    work: (binding: WindowBinding, snapshot: Snapshot | undefined) => Promise<StepOutcome>,
    step?: StepV2,
  ): Promise<StepOutcome> {
    // A click that changes the window's content (Finder following a sidebar
    // folder) can answer the next step from a tree read a moment too early.
    // A NOT_FOUND from the target resolver is retried against a fresh tree;
    // the fault is raised before any input is delivered, so a retry cannot
    // double-click.
    let lastError: unknown;
    // Only the first input after a window switch pays the readiness proof, and
    // only on its first attempt: a NOT_FOUND retry is already acting on a
    // proven window.
    const gate = step !== undefined && readinessGated.has(step.kind) && this.pendingWindowSwitch;
    if (gate) this.pendingWindowSwitch = false;
    // Every input step may continue in another window of the same app when the
    // recorded title names none, but only after its own target is proven there.
    // The proof reads the candidate once and the step dispatches from that tree.
    const proofBox: { tree?: Snapshot } = {};
    const takeProof = (): Snapshot | undefined => proofBox.tree;
    // A point target cannot name a control, but it can prove which same-app
    // window the point belongs to: read each visible candidate and require the
    // point to land on one clickable control there. This is what finds an
    // Installer licence sheet that is not the focused window.
    const pointClick = step?.kind === 'click' && step.target.kind === 'point';
    const sidebarClick = step !== undefined && finderSidebarStep(step);
    const point = pointClick && step?.kind === 'click' && step.target.kind === 'point'
      ? step.target.point : undefined;
    const fallback = step === undefined || sidebarClick ? undefined : pointClick
      ? async (candidate: WindowInfo) => {
        const proof = await this.desktop.snapshotWindow(candidate.id);
        const hit = hitTest(proof, point!);
        if (!hit || !pointLandsOnControl(hit.node)) {
          throw new Fault('WINDOW_NOT_FOUND',
            `its window "${candidate.title}" has no clickable control at the recorded point ` +
            `${point!.join(',')}`, false, 'fallback_point_target');
        }
        proofBox.tree = proof;
        return proof;
      }
      : async (candidate: WindowInfo) => {
        const proof = await this.proveWindowFallback(candidate, step, scope.app);
        proofBox.tree = proof;
        return proof;
      };
    let unreadablePointFallback = false;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      let binding: WindowBinding;
      let snapshot: Snapshot;
      proofBox.tree = undefined;
      try {
      if (gate && attempt === 0) {
        // The proof hands back the very snapshot the step dispatches from, so
        // the target it accepted is the target that is pressed.
        ({ binding, snapshot } = await this.awaitReadyWindow(
          step as ReadinessGatedStep, fallback, sidebarClick, pointClick));
        await this.recheckInputGates();
      } else {
        binding = await this.resolver.resolveWindow(
          scope,
          step ? candidates => this.pickSameTitled(candidates, step) : undefined,
          sidebarClick
            ? { fallbackToActivated: true }
            : fallback === undefined ? undefined
              : { fallback, ...(pointClick ? { fallbackAll: true } : {}) },
        );
        await this.resolver.confirmForeground(binding);
        const provenTree = takeProof();
        proofBox.tree = undefined;
        snapshot = provenTree !== undefined && provenTree.windowId === binding.windowId
          ? provenTree
          : await this.resolver.snapshot(binding, undefined, snapshotScopeOf(step));
      }
        const outcome = await work(binding, snapshot);
        const notes: string[] = [];
        if (binding.rebound) {
          binding.rebound = false;
          notes.push('window rebound after the recorded window was recreated');
          if (binding.titleChanged) {
            notes.push(`window title changed from "${binding.titleChanged.recorded}" to "${binding.titleChanged.actual}"; the same window was followed`);
            binding.titleChanged = undefined;
          }
        }
        if (binding.sharedTitle) {
          const which = binding.sharedTitle === 'target' ? 'the one that held its target' : 'the focused one';
          notes.push(`more than one window was titled "${scope.windowTitle}", so the step ran in ${which}`);
        }
        if (binding.titleChanged) {
          notes.push(`window title changed from "${binding.titleChanged.recorded}" to "${binding.titleChanged.actual}"; the same window was followed`);
          binding.titleChanged = undefined;
        }
        const usedFallback = binding.fallback === undefined ? undefined : {
          reason: binding.fallback.reason,
          recordedTitle: binding.fallback.recordedTitle,
          actualTitle: binding.observedTitle,
          actualWindowId: binding.windowId,
        };
        if (binding.fallback && !binding.fallback.reported) {
          binding.fallback.reported = true;
          // The legacy single-window rebind already explains itself with the
          // rebound note; the new candidate layers say which window stood in
          // and why it was allowed to.
          if (binding.fallback.reason !== 'only_window') {
            const which = binding.fallback.reason === 'focused'
              ? 'focused'
              : binding.fallback.reason === 'target' ? 'target-proven' : 'only non-minimized';
            notes.push(
              `window auto-located: recorded "${binding.fallback.recordedTitle}" → ` +
              `current "${binding.fallback.actualTitle}" (${which})`);
          }
        }
        const identity = windowIdentityReport(binding);
        const identified = identity === undefined ? outcome : { ...outcome, windowIdentity: identity };
        const result = usedFallback === undefined ? identified : { ...identified, windowFallback: usedFallback };
        if (!notes.length) return result;
        const note = notes.join('; ');
        return { ...result, message: outcome.message ? `${outcome.message}; ${note}` : note };
      } catch (error) {
        if (!unreadablePointFallback) {
          unreadablePointFallback = true;
          const clicked = await this.clickUnreadablePoint(step, scope, error);
          if (clicked !== undefined) return clicked;
        }
        const retryable = error instanceof Fault && ['NOT_FOUND', 'WINDOW_NOT_FOUND'].includes(error.code);
        if (!retryable || attempt === 3) throw error;
        lastError = error;
        await sleep(200);
      }
    }
    throw lastError;
  }

  /**
   * A hover is read-only, and its two shapes take different proof paths. A
   * window hover keeps every check: the window identity, the foreground and the
   * element. A screen hover binds nothing: the recorded point is the address,
   * and only the display layout is read. An element hover whose window or
   * element can no longer be proved (and only those four failures) degrades to
   * the recorded point in the same step, so a re-titled or closed window no
   * longer loses a hover the recording can still place on screen.
   */
  private async hoverStep(step: Extract<StepV2, { kind: 'hover' }>): Promise<StepOutcome> {
    if (step.scope.kind === 'screen') {
      const point = step.point;
      if (point === undefined) {
        throw new Fault('INVALID_FLOW', 'A coordinate hover needs its recorded screen point');
      }
      const outcome = await this.screenHover(point, step.durationMs);
      return { ...outcome, deliveredVia: 'screen_point' };
    }
    if (!('target' in step)) {
      throw new Fault('INVALID_FLOW', 'A window hover needs its element target');
    }
    const { scope, target, point: recordedPoint, durationMs } = step;
    // Resolution only: the window, the foreground, the element, the recorded
    // point and the last window re-read before the first move are proved here,
    // and only this phase may retry or degrade.
    let prepared: {
      binding: WindowBinding; snapshot: Snapshot; point: Point; notes: string[]; bounds: HoverBounds;
      locator?: NonNullable<ReportV2Entry['locator']>;
    };
    try {
      const resolution = await this.prepareReadOnlyHover(scope, target, recordedPoint, step);
      const bounds = await this.desktop.hoverWindowBounds(
        resolution.snapshot, this.targetOf(resolution.binding),
      );
      prepared = { ...resolution, bounds };
    } catch (error) {
      // A read-only hover whose target vanished after a window move is not
      // worth blocking every later step. Report it as skipped; a secure target,
      // a lost foreground or a driver fault still fails.
      if (error instanceof Fault && error.code === 'HOVER_TARGET_MISSING') {
        return {
          delivery: 'delivered_unverified',
          message: `HOVER_SKIPPED (${error.message}); the read-only hover was skipped`,
        };
      }
      // Only a vanished/ambiguous window or element degrades. A secure target,
      // a point outside the proved window, a lost foreground or a driver fault
      // still fails: those say the desktop changed, not that the locator did.
      if (!(error instanceof Fault) || !hoverScreenFallbackCodes.has(error.code) || recordedPoint === undefined) {
        throw error;
      }
      if (error.code === 'HOVER_NOT_FOREGROUND') {
        // A lost foreground is usually an operator switch and still stops. The
        // exception is a system authorization sheet covering the read-only
        // hover window during Installer; the hover may move to its point.
        const focused = await this.desktop.focusedWindow?.().catch(() => undefined);
        const apps = await this.desktop.listApps(2000).catch(() => []);
        const app = focused?.pid === undefined
          ? undefined : apps.find(item => item.pid === focused.pid)?.bundleId;
        const trusted = app === 'com.apple.SecurityAgent' || app === 'com.cuekeeper.app' ||
          /securityagent|authoriz|coreservices|cuekeeper/i.test(`${focused?.appName ?? ''} ${focused?.title ?? ''}`);
        if (!trusted) throw error;
      }
      const outcome = await this.screenHover(recordedPoint, durationMs);
      return {
        ...outcome,
        deliveredVia: 'screen_point',
        message: `HOVER_SCREEN_FALLBACK (${error.code}: ${error.message}); ` +
          'the pointer was moved to the recorded screen point',
      };
    }
    const { binding, snapshot, point, notes, bounds, locator: locatorEvidence } = prepared;
    // Input phase: the pointer move itself is dispatched exactly once. A fault
    // here (NOT_FOUND from the driver, an uncertain delivery, a broken display
    // layout) is reported as it is, never retried and never degraded — the
    // resolution was already proved, so this is the environment, not the
    // locator.
    const delivery = await this.desktop.hoverAt(
      snapshot, this.targetOf(binding), point,
      { readOnly: true, travel: true, verifiedBounds: bounds },
    );
    // A tooltip or submenu closes the moment the pointer leaves, so the dwell is
    // what the next step sees. A recording's own dwell can be shorter than the
    // time an app needs to settle its hover state, so the step waits at least
    // the floor. The pointer is not moved away afterwards: the open tooltip is
    // state the flow may rely on.
    await sleep(Math.max(durationMs, hoverDwellFloorMs), undefined, { signal: this.signal });
    const identity = windowIdentityReport(binding);
    const outcome: StepOutcome = {
      ...(delivery === undefined ? {} : { delivery }),
      deliveredVia: 'element',
      ...(locatorEvidence === undefined ? {} : { locator: locatorEvidence }),
      ...(identity === undefined ? {} : { windowIdentity: identity }),
    };
    if (!notes.length) return outcome;
    const note = notes.join('; ');
    return { ...outcome, message: note };
  }

  /**
   * Resolves a window and proves the run may act in it without moving focus,
   * then proves the hover's own target. Hover is the one read-only input: it
   * must not raise its window, click a Finder sidebar item to reopen one, or
   * take a declared hand-off. The binding itself is the same evidence a
   * focusable step uses, and the foreground is checked by reading it, never by
   * taking it.
   *
   * A hover can land while its window is still repainting (a tooltip that
   * appears late, a list that virtualises). Like the focusable path, the
   * read-only one retries a target that is momentarily missing from a fresh
   * tree. Nothing here has moved the pointer yet, so a retry has no side effect.
   */
  private async prepareReadOnlyHover(
    scope: WindowScope,
    target: ElementLocator,
    recordedPoint: Point | undefined,
    step: StepV2,
  ): Promise<{
    binding: WindowBinding; snapshot: Snapshot; point: Point; notes: string[];
    locator?: NonNullable<ReportV2Entry['locator']>;
  }> {
    let lastError: unknown;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        const binding = await this.resolver.resolveWindow(
          scope,
          candidates => this.pickSameTitled(candidates, step),
          { repair: false },
        );
        await this.resolver.requireForeground(binding);
        const snapshot = await this.resolver.snapshot(binding);
        const recordedOutside = recordedPoint !== undefined &&
          !contains(snapshot.tree.bounds, recordedPoint);
        let node: Node;
        let evidence: NonNullable<ReportV2Entry['locator']> | undefined;
        try {
          const resolution = resolveWithEvidence(snapshot, target);
          node = resolution.located.node;
          evidence = locatorReport(target, resolution.strategy, resolution.context);
        } catch (error) {
          // A stale outside point with no resolvable control still fails as an
          // unsafe coordinate instead of silently succeeding.
          if (recordedOutside && error instanceof Fault &&
              (error.code === 'NOT_FOUND' || error.code === 'AMBIGUOUS')) {
            throw new Fault('HOVER_TARGET_MISSING',
              `The recorded hover point ${recordedPoint!.join(',')} is outside the moved window, ` +
              `and ${describeTargetOf(step)} is not in the current window`);
          }
          throw error;
        }
        if (node.secure) throw new Fault('UNSAFE_TARGET', 'Hover target is secure');
        const offset = (step as { offset?: Point }).offset;
        const point = hoverPoint(node, recordedPoint, snapshot, offset);
        const notes: string[] = [];
        if (recordedOutside) {
          notes.push('the window moved since the recording; the hover followed the resolved control');
        } else if (recordedPoint !== undefined && node.bounds && !contains(node.bounds, recordedPoint) &&
            hoverKeepsPoint(node, recordedPoint)) {
          // The point is the operator's real position; the container moved or
          // reflowed around it. Keep the point but say so in the report.
          notes.push('the recorded hover point is outside the resolved control; kept the recorded pointer position');
        }
        if (binding.rebound) {
          binding.rebound = false;
          notes.push('window rebound after the recorded window was recreated');
        }
        if (binding.titleChanged) {
          notes.push(`window title changed from "${binding.titleChanged.recorded}" to "${binding.titleChanged.actual}"; the same window was followed`);
          binding.titleChanged = undefined;
        }
        if (binding.sharedTitle) {
          const which = binding.sharedTitle === 'target' ? 'the one that held its target' : 'the focused one';
          notes.push(`more than one window was titled "${scope.windowTitle}", so the step ran in ${which}`);
        }
        return { binding, snapshot, point, notes, ...(evidence === undefined ? {} : { locator: evidence }) };
      } catch (error) {
        const retryable = error instanceof Fault && ['NOT_FOUND', 'WINDOW_NOT_FOUND'].includes(error.code);
        if (!retryable || attempt === 3) throw error;
        lastError = error;
        await sleep(200);
      }
    }
    throw lastError;
  }

  /**
   * A pointer move to a recorded screen point with no window binding. Only the
   * display layout is read; the step stays read-only and never clicks, focuses
   * or raises anything. A screen point cannot be verified against a control, so
   * the delivery is always `delivered_unverified` even when the driver reports
   * the move as delivered.
   */
  private async screenHover(point: Point, durationMs: number): Promise<StepOutcome> {
    await this.desktop.hoverScreen(point, { travel: true });
    await sleep(Math.max(durationMs, hoverDwellFloorMs), undefined, { signal: this.signal });
    return {
      delivery: 'delivered_unverified',
      message: `the pointer moved to the recorded screen point (${point.join(',')}); ` +
        'those coordinates are bound to the screen layout of the recording',
    };
  }

  /** A declared focusAfter scope, or the launched app's own front window. */
  private async handOff(step: StepV2): Promise<StepOutcome> {
    // A wait observes only. It never moves focus, even if the file declares a
    // focusAfter, because a wait that changes the desktop is not a wait.
    if (step.kind === 'wait') return {};
    // Hover is read-only for the same reason: raising another window after a
    // hover would close the tooltip it just opened, and a hover must never take
    // focus in the first place.
    if (step.kind === 'hover') return {};
    const declared = (step as { focusAfter?: ReportV2Entry['focusAfter'] }).focusAfter;
    if (declared?.kind === 'window') {
      // `activate_app` means "bring the app forward". Doing only the window
      // focus skipped that activation: the window was raised, but the app kept
      // its previous front state and the next click into the recorded control
      // could fail. Activate first, then choose the recorded window.
      let activated = false;
      if (step.kind === 'activate_app') {
        await this.resolver.activateApp(step.scope.app);
        activated = true;
      }
      try {
        await this.resolver.focusAfter(declared);
        return { focusAfter: declared };
      } catch (error) {
        // Bringing an app forward does not need one specific window, just as
        // `open -a` does not. A click that still cannot tell two same-titled
        // windows apart keeps failing; only the hand-off is relaxed. An
        // activate/launch step means exactly "open the app": the recorded window
        // may have been closed since, and opening the app again is the step.
        const opensApp = step.kind === 'activate_app' || step.kind === 'launch_app';
        const tolerable = error instanceof Fault && (
          ['AMBIGUOUS_TARGET', 'TIMEOUT', 'COMMAND_TIMEOUT'].includes(error.code) ||
          (opensApp && ['WINDOW_NOT_FOUND', 'WINDOW_CHANGED'].includes(error.code)));
        if (!tolerable || !(error instanceof Fault)) throw error;
        if (!activated) await this.resolver.activateApp(declared.app);
        return {
          focusAfter: { kind: 'app', app: declared.app },
          message: error.code === 'WINDOW_NOT_FOUND' || error.code === 'WINDOW_CHANGED' ?
            `window "${declared.windowTitle}" was gone; opened ${declared.app} instead` :
          error.code === 'AMBIGUOUS_TARGET' ?
            `more than one window is titled "${declared.windowTitle}"; brought ${declared.app} forward instead` :
            `could not focus "${declared.windowTitle}" in time; brought ${declared.app} forward instead`,
        };
      }
    }
    if (declared?.kind === 'app') {
      await this.resolver.activateApp(declared.app);
      return { focusAfter: declared };
    }
    if (step.kind === 'activate_app') {
      await this.resolver.activateApp(step.scope.app);
    } else if (step.kind === 'launch_app') {
      // A launch stays in the background unless the step declares where focus
      // should land; the next input step focuses its own window.
      await this.resolver.absorbAppForeground(step.scope.app);
    }
    return {};
  }

  /**
   * Settles which of several same-titled windows a step belongs to. A step is
   * placed in the one window its own tree evidence proves: exactly one window
   * holds the recorded target, or several hold it and the operator's focused
   * window is the only one of them. Anything less is insufficient evidence and
   * stays ambiguous — a guess here would type into the wrong document.
   */
  private async pickSameTitled(
    candidates: WindowInfo[],
    step: StepV2,
    { prove = false, signal, ensureLive, onRead, gate, round = 0 }: {
      prove?: boolean;
      /** Cancelled when the proof's phase ends; no further read starts after it. */
      signal?: AbortSignal;
      /**
       * The phase's own deadline, checked before each driver read and before a
       * result is adopted. Unlike the signal it still refuses a read that landed
       * after the deadline while the event loop was blocked.
       */
      ensureLive?: () => void;
      onRead?: (event: SameTitleReadEvent) => void;
      /**
       * Cross-round memory and wait policy of a readiness selection. Only a
       * proof passes one: it keeps a settled holder's tree, re-uses a read
       * that is still in flight instead of starting another, and extends the
       * selection deadline while a candidate has not answered.
       */
      gate?: SelectionGate;
      /** Which round of this selection the call is; 0 for a single call. */
      round?: number;
    } = {},
  ): Promise<{ window: WindowInfo; reason: 'target' | 'focused'; read?: CandidateRead; interrupted?: boolean } | undefined> {
    if (finderSidebarStep(step)) {
      // Every Finder window carries the same sidebar item, so reading trees
      // cannot identify the recorded window. The operator's own front window
      // is the only honest evidence; the sidebar click then navigates it.
      const focused = candidates.filter(window => window.isFocused === true);
      if (focused.length === 1) return { window: focused[0], reason: 'focused' };
      const activated = candidates.find(window => window.id === this.resolver.foreground);
      return activated === undefined ? undefined : { window: activated, reason: 'focused' };
    }
    // The app whose window is being read: every candidate came from it.
    const app = stepScopeApp(step);
    const test = windowTest(step);
    const target = describeTargetOf(step);
    if (!test) {
      // The step names nothing the tree can be asked about, so the operator's
      // own front window is the only evidence there is.
      const focused = candidates.filter(window => window.isFocused === true);
      return focused.length === 1 ? { window: focused[0], reason: 'focused' } : undefined;
    }
    const holders: WindowInfo[] = [];
    const ambiguous: WindowInfo[] = [];
    const unreadable: WindowInfo[] = [];
    let unreadableFault: Fault | undefined;
    /** The tree each candidate was read from, handed back for the chosen one. */
    const reads = new Map<string, CandidateRead>();
    /**
     * Candidate order for this round. A window that already proved the target
     * in an earlier round is checked first (its tree is re-used without a new
     * read), then a read still in flight is awaited, then a window never read,
     * and only last a window that was read before (a miss may have filled in).
     */
    const rank = (window: WindowInfo): number => {
      const record = gate?.records.get(window.id);
      if (record === undefined) return 2;
      if (record.outcome === 'holds') return 0;
      if (record.pending !== undefined) return 1;
      if (record.outcome === 'error' || record.outcome === 'unreadable') return 2;
      return 3;
    };
    const ordered = [...candidates].sort((a, b) => rank(a) - rank(b));
    const unfinished = () => ordered.filter(candidate => {
      const record = gate?.records.get(candidate.id);
      if (record === undefined) return true;
      if (record.pending !== undefined) return true;
      return record.settledRound !== round;
    }).length;
    /** Record a round's outcome for a candidate; returns whether the loop continues. */
    const recordOutcome = (
      candidate: WindowInfo,
      outcome: 'holds' | 'missing' | 'ambiguous' | 'error' | 'unreadable',
      extra: { snapshot?: Snapshot; tookMs?: number; detail?: string; unreadableFault?: Fault } = {},
    ): 'holds' | 'missing' | 'ambiguous' | 'continue' => {
      if (gate) {
        const record = gate.records.get(candidate.id) ?? { window: candidate, attempts: 0 };
        record.window = candidate;
        record.outcome = outcome;
        record.pending = undefined;
        record.settledRound = round;
        if (outcome === 'holds' && extra.snapshot !== undefined) {
          record.snapshot = extra.snapshot;
          record.tookMs = extra.tookMs ?? 0;
        } else if (outcome !== 'holds') {
          record.snapshot = undefined;
          record.tookMs = undefined;
        }
        gate.records.set(candidate.id, record);
      }
      return outcome === 'ambiguous' ? 'ambiguous' : outcome === 'holds' ? 'holds' : 'continue';
    };
    for (const candidate of ordered) {
      // A proof whose phase ended starts no further read: that driver call would
      // be exactly the late evidence the phase deadline exists to refuse.
      signal?.throwIfAborted();
      ensureLive?.();
      const prior = gate?.records.get(candidate.id);
      if (gate?.decision() !== undefined) break;
      // Round N+1: a tree that already proved the target this selection is
      // re-used as-is rather than read a second time.
      if (prior?.outcome === 'holds' && prior.snapshot !== undefined) {
        onRead?.({ phase: 'done', windowId: candidate.id, title: candidate.title, outcome: 'holds', detail: target });
        holders.push(candidate);
        reads.set(candidate.id, { snapshot: prior.snapshot, tookMs: prior.tookMs ?? 0 });
        if (prove) continue;
        return { window: candidate, reason: 'target', read: reads.get(candidate.id) };
      }
      // Registered before the driver is asked, so a read that never answers is
      // still named in the timeout report, with its attempt count.
      let pending = prior?.pending;
      if (pending === undefined) {
        onRead?.({ phase: 'start', windowId: candidate.id, title: candidate.title });
        const started = performance.now();
        const record = prior ?? { window: candidate, attempts: 0 };
        record.attempts += 1;
        record.window = candidate;
        // Clearing the prior outcome marks this candidate as not yet concluded.
        record.outcome = undefined;
        record.snapshot = undefined;
        record.tookMs = undefined;
        pending = this.resolver
          .snapshotCandidate(candidate.id, app)
          .then((snapshot): SettledCandidateRead => ({ snapshot, tookMs: performance.now() - started }),
            (error): SettledCandidateRead => ({ fault: toFault(error), tookMs: performance.now() - started }));
        record.pending = pending;
        gate?.records.set(candidate.id, record);
      }
      // A read that has not answered yet is waited for until the selection
      // deadline; the deadline handler may extend it (the gate decides) or lock
      // a holder that was already read (interrupts this wait).
      let settled: SettledCandidateRead | undefined;
      if (gate === undefined) {
        settled = await pending;
      } else {
        for (;;) {
          const turn = pending.then(result => ({ result }));
          const waitLeft = gate.deadline() - performance.now();
          const raced: { result: SettledCandidateRead } | { timeout: true } | { aborted: true } = waitLeft > 0
            ? await Promise.race([
              turn,
              gate.wake().then(() => ({ aborted: true as const })),
              sleep(waitLeft, undefined, { signal }).then(() => ({ timeout: true as const })),
            ])
            : { timeout: true };
          if ('result' in raced) { settled = raced.result; break; }
          // Deadline, abort, or a gate decision: re-read the state and ask the
          // gate when the deadline passed.
          signal?.throwIfAborted();
          const decision = gate.decision();
          if (decision !== undefined) break;
          if (gate.deadline() <= performance.now()) {
            gate.reachedDeadline();
            const after = gate.decision();
            if (after !== undefined) break;
            if (gate.deadline() <= performance.now()) {
              // The gate granted no more time: nothing is pending that may still answer.
              ensureLive?.();
              throw new Fault('TARGET_NOT_READY', 'The readiness deadline passed before the window could be focused');
            }
          }
        }
      }
      if (settled === undefined) {
        // The gate decided while the read was still outstanding. A lock keeps
        // the read out of this round (its record stays pending) and the proof
        // proceeds with the settled holder; the bound window is read later.
        const decision = gate?.decision();
        if (decision?.kind === 'lock') {
          return {
            window: decision.window,
            reason: 'target',
            ...(decision.read === undefined ? {} : { read: decision.read }),
            interrupted: true,
          };
        }
        break;
      }
      // The read is settled: it stays on its record only if the candidate is
      // concluded below; a late read past the deadline is refused by ensureLive.
      const record = gate?.records.get(candidate.id);
      const fault = settled.fault;
      if (fault !== undefined) {
        // A tree that cannot be read right now leaves one window in
        // contention. If another same-titled window can be read and holds the
        // target, that readable tree is still evidence; an Installer sheet with
        // unreadable siblings is the common case.
        const unreadableWindow = fault.code === 'ACTION_NOT_SUPPORTED' || fault.code === 'PERM_DENIED';
        recordOutcome(candidate, unreadableWindow ? 'unreadable' : 'error', { detail: fault.code });
        onRead?.({
          phase: 'done', windowId: candidate.id, title: candidate.title,
          outcome: 'error', detail: fault.code,
        });
        ensureLive?.();
        if (unreadableWindow) {
          unreadable.push(candidate);
          unreadableFault = fault;
          continue;
        }
        // A caller without its own proof keeps the ambiguity it would report;
        // a readiness proof retries transient reads and keeps hard faults.
        if (!prove) return undefined;
        if (!readinessTransientCodes.has(fault.code)) throw fault;
        throw fault;
      }
      const snapshot = settled.snapshot!;
      const tookMs = settled.tookMs;
      // Recorded before the deadline is re-checked: a read that landed late is
      // reported, but it never decides which window was chosen or why the choice
      // failed.
      const result = test(snapshot);
      onRead?.({
        phase: 'done', windowId: candidate.id, title: candidate.title,
        outcome: result === undefined ? 'ambiguous' : result ? 'holds' : 'missing',
        detail: target,
      });
      if (result === undefined) recordOutcome(candidate, 'ambiguous', { detail: target });
      else if (result) recordOutcome(candidate, 'holds', { snapshot, tookMs, detail: target });
      else recordOutcome(candidate, 'missing', { detail: target });
      ensureLive?.();
      if (result === undefined) {
        // This window's tree cannot rule the recorded target in or out, so the
        // window stays in contention. A plain step keeps that ambiguity; the
        // readiness gate reads the rest of the candidates and reports which
        // window was ambiguous, instead of calling the choice ambiguous because
        // a twin held the target.
        if (!prove) return undefined;
        ambiguous.push(candidate);
        continue;
      }
      if (result) {
        holders.push(candidate);
        reads.set(candidate.id, { snapshot, tookMs });
      }
    }
    // A window the tree could not rule out may be the recorded one, so no
    // candidate is chosen while one of them is ambiguous. An inaccessible
    // sibling is different: it cannot rule the target in, but it also cannot
    // invalidate a readable window that does.
    if (ambiguous.length) return undefined;
    if (holders.length === 0) {
      // No candidate holds the target yet. A caller under its own deadline
      // treats that as "not ready" and reads the windows again; a plain step
      // keeps the ambiguity it would otherwise report.
      if (!prove) return undefined;
      const unread = unreadable.length
        ? `; ${unreadable.length} window(s) could not be read (${unreadableFault?.code ?? 'UNREADABLE'})`
        : '';
      throw new Fault('WINDOW_NOT_FOUND',
        `None of the ${candidates.length} windows titled "${candidates[0]?.title ?? ''}" ` +
        `holds the recorded target yet${unread}`);
    }
    if (holders.length === 1) {
      return { window: holders[0], reason: 'target', read: reads.get(holders[0].id) };
    }
    // Several windows hold the target — the same folder open twice looks the
    // same in both — so the operator's own window decides between them.
    const focused = holders.filter(window => window.isFocused === true);
    if (focused.length === 1) {
      return { window: focused[0], reason: 'focused', read: reads.get(focused[0].id) };
    }
    // Genuinely ambiguous: more than one window holds the target and none is
    // the operator's. Retrying cannot settle this, so it stays a refusal.
    return undefined;
  }

  /**
   * A checkpoint immediately followed by the operator's recorded dismissal of
   * the same window is a cancel, not an authorization. Auto-filling the saved
   * password would overwrite the recorded Close and send the next step into a
   * dialog that is already gone.
   */
  private recordedCancel(
    step: Extract<StepV2, { kind: 'manual_checkpoint' }>,
  ): { id: string; label: string } | undefined {
    const next = this.upcomingStep;
    if (!next || (next.kind !== 'click' && next.kind !== 'key') ||
        step.scope.kind !== 'window' || next.scope.kind !== 'window' ||
        next.scope.app !== step.scope.app ||
        next.scope.windowKey !== step.scope.windowKey) return undefined;
    if (next.kind === 'click' && next.target.kind === 'element' &&
        next.target.role.toLowerCase() === 'button') {
      const label = (next.target.name ?? '').trim();
      if (/^(关闭|关闭窗口|取消|close|cancel)$/i.test(label)) return { id: next.id, label };
    }
    if (next.kind === 'key' && /^(escape|esc)$/i.test(next.key)) {
      return { id: next.id, label: 'Escape' };
    }
    return undefined;
  }

  /**
   * Waits for the operator and read-only evidence that the flow can resume.
   */
  private async checkpointStep(
    step: Extract<StepV2, { kind: 'manual_checkpoint' }>,
  ): Promise<StepOutcome> {
    const channel = this.ctx.checkpoints;
    const probe = this.ctx.secureInputActive;
    const automatic = this.ctx.autoCheckpoint !== undefined && step.reason === 'secure_input';
    if (!probe || (!channel && !automatic)) {
      throw new Fault('MANUAL_CHECKPOINT_REQUIRED',
        'A manual checkpoint needs an operator confirmation channel and the secure input probe; ' +
        'run it from an interactive terminal with the rebuilt capture helper', true);
    }
    // Proving the trigger window is still the bound window stops a hand-off that
    // would hand the operator an interface the flow no longer owns.
    await this.resolver.resolveWindow(step.scope);
    const request = {
      stepId: step.id,
      triggerStepId: step.triggerStepId,
      scope: step.scope,
      timeoutMs: step.timeoutMs ?? defaultCheckpointTimeoutMs,
      reason: step.reason,
    };
    const autoChannel: CheckpointChannel = {
      async announce() {},
      async confirm() { return 'continue'; },
    };
    if (automatic) {
      const cancel = this.recordedCancel(step);
      if (cancel) {
        throw new CheckpointFault('SECURE_INPUT_CANCELLED',
          `The recorded flow dismisses the authorization dialog at ${cancel.id} (${cancel.label}); ` +
          'the saved password was not submitted',
          { reason: step.reason, triggerStepId: step.triggerStepId, timeoutMs: request.timeoutMs });
      }
      await this.ctx.autoCheckpoint!(request);
    }
    const checkpoint: CheckpointMetadata = await runHandOff({
      request,
      channel: automatic ? autoChannel : channel!,
      signal: this.signal,
      // A submitted password either clears the prompt quickly or is wrong;
      // do not hold the desktop for the full manual timeout.
      timeoutMs: automatic ? Math.min(request.timeoutMs, 20_000) : request.timeoutMs,
      probe: {
        secureInput: probe,
        ...(this.ctx.systemDialogVisible ? { systemDialogVisible: this.ctx.systemDialogVisible } : {}),
        resume: () => this.resumeHolds(step),
      },
    });
    // The automatic path or the operator just used the desktop; the next step
    // brings its own window forward instead of treating that interaction as an
    // unexpected focus steal.
    this.resolver.acceptHandoff();
    return { checkpoint: automatic ? { ...checkpoint, confirmedBy: 'auto' } : checkpoint };
  }

  /** The checkpoint's read-only resume condition, evaluated without input. */
  private async resumeHolds(
    step: Extract<StepV2, { kind: 'manual_checkpoint' }>,
  ): Promise<boolean> {
    const check = step.resume.check as WindowWaitCheck;
    let current: WindowBinding;
    try {
      current = await this.resolver.resolveWindow(step.resume.scope);
    } catch (error) {
      if (error instanceof Fault &&
          ['WINDOW_NOT_FOUND', 'APP_NOT_FOUND', 'WINDOW_CHANGED'].includes(error.code)) {
        return check.kind === 'window_exists' && check.equals === false;
      }
      throw error;
    }
    if (check.kind === 'window_exists') return check.equals === true;
    const snapshot = await this.resolver.snapshot(current);
    if (check.kind === 'element_enabled') {
      const found = resolve(snapshot, check.target as ElementLocator);
      if (found.node.secure) return false;
      const enabled = !found.node.states.includes('disabled');
      return enabled === check.equals;
    }
    const assertion = check.kind === 'window'
      ? { target: { kind: 'window' as const }, expect: check.expect }
      : { target: check.target, expect: check.expect };
    const observation = await evaluateAssertion(assertion as AssertCheck, {
      desktop: this.desktop,
      snapshot: async () => snapshot,
      windowsFor: async () => [{ id: current.windowId, title: current.observedTitle }],
    });
    return observation.passed;
  }

  private async typeStep(step: Extract<StepV2, { kind: 'type' }>): Promise<StepOutcome> {
    const literal = 'text' in step;
    const input = literal ? undefined : step.input;
    const text = literal ? step.text : this.ctx.inputs[step.input];
    if (text === undefined) {
      throw new Fault('INPUT_MISSING', `Input parameter ${String(input)} has no value for this run`);
    }
    const outcome: StepOutcome = {
      textMode: literal ? 'literal' : 'input',
      ...(input === undefined ? {} : { input }),
    };
    return this.windowStep(step.scope, async (_binding, snapshot) => {
      // ASCII text needs an ASCII input source: a Chinese IME would compose
      // the key codes into candidates instead of sending the characters. The
      // guard leaves non-ASCII text alone.
      await this.ctx.ime?.prepare('type', text);
      const plan = this.typeDispatch(snapshot!, step);
      switch (plan.via) {
        case 'refused':
          throw new Fault('UNSAFE_TARGET', plan.reason);
        case 'ambiguous':
          throw new Fault('AMBIGUOUS', plan.reason);
        case 'inline-rename':
          // The rename editor is the first responder; clicking the row's name
          // column makes it so, and Cmd+A replaces the whole name.
          if (this.lastRowNamePoint) {
            await this.desktop.clickScreen(this.lastRowNamePoint).catch(() => undefined);
            await sleep(150);
          }
          await this.desktop.typeFocused(text, step.scope.app, { selectAll: true });
          this.inlineRename = false;
          await sleep(250);
          return outcome;
        case 'focused-host':
          await this.desktop.typeFocused(text, step.scope.app, { selectAll: true });
          await sleep(250);
          return outcome;
        case 'rename-field':
          // The editor has no AX focus of its own: click it first.
          await this.desktop.click(plan.node.ref!).catch(() => undefined);
          await sleep(150);
          await this.desktop.typeFocused(text, step.scope.app, { selectAll: true });
          await sleep(250);
          return outcome;
        case 'reference': {
          this.signal.throwIfAborted();
          const evidence = plan.strategy === undefined ? {} : {
            locator: locatorReport(step.target as ElementLocator, plan.strategy, plan.matchedContext),
          };
          // A rename field that AX does not flag as focused still needs a click
          // to take keyboard focus before the characters are typed into it.
          if (plan.clickFirst) await this.desktop.click(plan.node.ref!).catch(() => undefined);
          // Activity Monitor's search field is the one large-list control the
          // generic key path could not enter text into: AppKit accepted the
          // snapshot but never made the field the keyboard first responder.
          // Set its AX value (then verify it), and only fall back to a physical
          // click + clear + typing when the value did not take.
          if (step.scope.app === 'com.apple.ActivityMonitor' && !plan.node.secure) {
            try {
              await this.desktop.setValue(plan.node.ref!, text);
              const after = await this.desktop.property(plan.node, 'value').catch(() => undefined);
              if (typeof after === 'string' && after === text) {
                await this.desktop.focus(plan.node.ref!).catch(() => undefined);
                await this.desktop.press('return', snapshot!).catch(() => undefined);
                return { ...outcome, ...evidence, delivery: 'delivered_verified' };
              }
            } catch {
              // The control has no settable AX value; use the key path below.
            }
            // AXPress on a text field often reports success without making it
            // the keyboard first responder. Click its visible centre first.
            if (plan.node.bounds) {
              const center: Point = [
                Math.round(plan.node.bounds.x + plan.node.bounds.width / 2),
                Math.round(plan.node.bounds.y + plan.node.bounds.height / 2),
              ];
              await this.desktop.clickScreen(center).catch(() => undefined);
              await sleep(100);
            }
            // Replace the old content before the characters arrive, so a search
            // field is not appended to the previous query.
            await this.desktop.focus(plan.node.ref!).catch(() => undefined);
            await this.desktop.press('meta+a', snapshot!).catch(() => undefined);
            await this.desktop.press('backspace', snapshot!).catch(() => undefined);
          }
          const delivery = await this.desktop.type(plan.node.ref!, text);
          return delivery === undefined ? { ...outcome, ...evidence } : { ...outcome, ...evidence, delivery };
        }
      }
    }, step);
  }

  private async pasteStep(step: Extract<StepV2, { kind: 'paste' }>): Promise<StepOutcome> {
    const input = step.source.kind === 'input' ? step.source.input : undefined;
    const text = input === undefined ? undefined : this.ctx.inputs[input];
    if (input !== undefined && text === undefined) {
      throw new Fault('INPUT_MISSING', `Input parameter ${input} has no value for this run`);
    }
    return this.windowStep(step.scope, async (_binding, snapshot) => {
      const target = step.target as ElementLocator;
      const resolution = resolveWithEvidence(snapshot!, target);
      const { node } = resolution.located;
      if (!node.ref || node.secure) throw new Fault('UNSAFE_TARGET', 'Paste target is secure or has no action reference');
      if (!pasteEditable.has(node.role)) {
        throw new Fault('UNSAFE_TARGET', 'Paste target is not an editable control');
      }
      // Focus the recorded control before the shortcut: Cmd+V goes wherever the
      // app's first responder is at that moment. A copy step already put the
      // text on the clipboard; only a named input is written here.
      await this.desktop.focus(node.ref);
      if (text !== undefined) await this.desktop.writeClipboard(text);
      const delivery = await this.desktop.press('meta+v', snapshot!);
      return {
        ...(delivery === undefined ? {} : { delivery }),
        ...(input === undefined ? {} : { input }),
        locator: locatorReport(target, resolution.strategy, resolution.context),
      };
    }, step);
  }

  /**
   * A click that opens a package/app can start it a moment after the click
   * returns (Installer is the common case). `activate_app` still means "use the
   * running app", but give a just-launched process a bounded chance to appear
   * instead of failing on the first inventory read.
   */
  private async requireRunningApp(app: string): Promise<void> {
    const deadline = performance.now() + 3_000;
    for (;;) {
      try {
        await this.resolver.requireRunning(app);
        return;
      } catch (error) {
        if (!(error instanceof Fault) || error.code !== 'APP_NOT_FOUND' ||
            performance.now() >= deadline) {
          throw error;
        }
        await sleep(100);
      }
    }
  }

  private async waitStep(step: Extract<StepV2, { kind: 'wait' }>): Promise<StepOutcome> {
    const timeoutMs = step.timeoutMs ?? defaultWaitTimeoutMs;
    // A wait only observes: resolveWindow, ownedWindows, snapshots and install
    // evidence are reads, so no launch, focus, click or clipboard write happens
    // until the condition matches.
    await waitFor({
      describe: () => `${step.id} (${waitDescription(step)})`,
      observe: () => this.observeWait(step),
    }, {
      timeoutMs,
      signal: this.signal,
      transient: error => error instanceof Fault && transientWaitCodes.has(error.code),
    });
    return {};
  }

  private async observeWait(step: Extract<StepV2, { kind: 'wait' }>): Promise<WaitObservation> {
    assertWaitCheckSupported(step.check.kind);
    if (step.scope.kind === 'file') {
      return this.fileWait(step.scope, step.check as FileWaitCheck, step.id);
    }
    if (step.scope.kind === 'app') {
      const check = step.check as AppWaitCheck;
      if (check.kind === 'app_installed') {
        const app = step.scope.app;
        const evidence = await this.ctx.install.appInstalled(app, {
          ...(this.ctx.appPaths[app] === undefined ? {} : { path: this.ctx.appPaths[app] }),
        });
        return {
          matched: evidence.installed === check.equals,
          detail: `app_installed=${evidence.installed} evidence=${evidence.evidence.join(',') || 'none'}`,
        };
      }
      const running = await this.resolver.appRunning(step.scope.app);
      return { matched: running === check.equals, detail: `app_running=${running}` };
    }
    const scope = step.scope as WindowScope;
    const check = step.check as WindowWaitCheck;
    let binding: WindowBinding;
    try {
      binding = await this.resolver.resolveWindow(scope);
    } catch (error) {
      // A window that is not open yet (or no longer open) only answers
      // `window_exists`; any other condition keeps waiting for it to appear.
      if (error instanceof Fault &&
          ['WINDOW_NOT_FOUND', 'APP_NOT_FOUND', 'WINDOW_CHANGED', 'AMBIGUOUS_TARGET'].includes(error.code)) {
        const exists = false;
        if (check.kind === 'window_exists') return { matched: exists === check.equals, detail: 'window_exists=false' };
        return { matched: false, detail: `${check.kind} waiting for the window (${error.code})` };
      }
      throw error;
    }
    if (check.kind === 'window_exists') {
      return { matched: check.equals === true, detail: 'window_exists=true' };
    }
    if (check.kind === 'element_enabled') {
      const { node } = resolve(await this.resolver.snapshot(binding), check.target as ElementLocator);
      // AX omits AXEnabled when it is true, so only an explicit disabled marker
      // proves a control is not enabled.
      const enabled = node.states.includes('enabled') ? true : !node.states.includes('disabled');
      return { matched: enabled === check.equals, detail: `element_enabled=${enabled}` };
    }
    const assertion = check.kind === 'window'
      ? { target: { kind: 'window' as const }, expect: check.expect }
      : { target: check.target, expect: check.expect };
    const observation = await evaluateAssertion(assertion as AssertCheck, {
      desktop: this.desktop,
      snapshot: () => this.resolver.snapshot(binding),
      windowsFor: async () => [{ id: binding.windowId, title: binding.observedTitle }],
    });
    return {
      matched: observation.passed,
      detail: observation.passed ? undefined : (observation.message ?? 'condition did not match'),
    };
  }

  /**
   * A file wait reads the download directory only. A file that is still
   * partial, absent or recently written keeps the wait polling; an unreadable
   * directory or two matching files stop it, because neither proves completion.
   */
  private async fileWait(scope: FileScope, check: FileWaitCheck, stepId: string): Promise<WaitObservation> {
    const evidence = await this.ctx.install.fileEvidence({
      directory: scope.directory,
      ...('name' in scope ? { name: scope.name } : { suffix: scope.suffix }),
    });
    const name = evidence.name ?? ('name' in scope ? scope.name : `*${scope.suffix}`);
    if (check.kind === 'file_exists') {
      const detail = evidence.present
        ? `file_exists=true (${name})`
        : `file_exists=false${evidence.incomplete ? ' (still writing)' : ''}`;
      return { matched: evidence.present === check.equals, detail };
    }
    // `file_stable` needs two reads: the size and mtime must stay unchanged for
    // the whole quiet window, so a single instantaneous read never matches.
    const quietMs = check.quietMs ?? defaultFileQuietMs;
    const previous = this.fileStability.get(stepId);
    if (!evidence.present || evidence.size === undefined || evidence.mtimeMs === undefined) {
      this.fileStability.delete(stepId);
      return {
        matched: false,
        detail: `file_stable=false ${evidence.incomplete ? `${name} is still writing` : 'absent'}`,
      };
    }
    const now = performance.now();
    if (!previous || previous.size !== evidence.size || previous.mtimeMs !== evidence.mtimeMs) {
      this.fileStability.set(stepId, { size: evidence.size, mtimeMs: evidence.mtimeMs, since: now });
      return {
        matched: false,
        detail: `file_stable=false ${name} size=${evidence.size} still changing`,
      };
    }
    const unchangedForMs = Math.round(now - previous.since);
    const stable = unchangedForMs >= quietMs;
    return {
      matched: stable,
      detail: `file_stable=${stable} ${name} size=${evidence.size} ` +
        `unchangedForMs=${unchangedForMs} quietMs=${quietMs}`,
    };
  }

  private async assertStep(step: Extract<StepV2, { kind: 'assert' }>): Promise<StepOutcome> {
    // A system state check reads the machine only. It never resolves a window,
    // probes an app identity, takes focus or raises a permission.
    if (step.scope.kind === 'file' && 'path' in step.scope) {
      const path = step.scope.path;
      return this.systemAssert(
        step.check as FileExistsCheck,
        () => this.ctx.system.fileExists(path),
        actual => `File ${path} ${actual ? 'exists' : 'does not exist'}`,
      );
    }
    if (step.scope.kind === 'process') {
      const scope = step.scope as ProcessScope;
      const check = step.check as ProcessRunningCheck;
      const label = 'name' in scope ? `Process ${scope.name}` : `Process at ${scope.path}`;
      // An argument check compares a run of argv, so an unmatched process is
      // still running; say which fact failed without repeating the arguments.
      const describesArgs = 'args' in check && (check.args?.length ?? 0) > 0;
      return this.systemAssert(
        check,
        () => this.ctx.system.processRunning(scope, 'args' in check ? check.args : undefined),
        actual => describesArgs
          ? `${label} ${actual ? 'runs' : 'does not run'} with the expected arguments`
          : `${label} is ${actual ? 'running' : 'not running'}`,
      );
    }
    if (step.scope.kind === 'app') {
      // A missing app is an empty window inventory, so `exists: false` can still
      // pass; `evaluateAssertion` reads the inventory through `windowsFor`.
      const identity = this.resolver.identity(step.scope.app);
      const observation = await evaluateAssertion(step.check as AssertCheck, {
        desktop: this.desktop,
        snapshot: async () => {
          throw new Fault('DESKTOP_DEPENDENCY', 'An app-scoped assertion reads the window inventory', true);
        },
        windowsFor: () => identity.ownedWindows(this.desktop),
      });
      return assertionOutcome(observation);
    }
    const binding = await this.resolver.resolveWindow(step.scope);
    const identity = this.resolver.identity(step.scope.app);
    const check = step.check as AssertCheck;
    const observation = await evaluateAssertion(check, {
      desktop: this.desktop,
      snapshot: () => this.resolver.snapshot(binding),
      windowsFor: async () => [{ id: binding.windowId, title: binding.observedTitle }],
      screenshotWindow: (_app, windowId) => identity.screenshotWindow(this.desktop, windowId),
      ...(this.ctx.baselineDir === undefined ? {} : { baselineDir: this.ctx.baselineDir }),
    });
    const outcome = assertionOutcome(observation);
    const assertion = await this.assertionEvidence(step.id, check, observation);
    return assertion ? { ...outcome, assertion } : outcome;
  }

  /**
   * A failed screenshot assertion keeps its numbers in the report and, when the
   * CLI was given a report path, writes the two PNGs next to it. Evidence is
   * secondary: an unwritable directory must not turn a diff failure into a
   * different code, so a write error only drops the file references.
   */
  private async assertionEvidence(
    stepId: string, check: AssertCheck, observation: AssertionObservation,
  ): Promise<NonNullable<ReportV2Entry['assertion']> | undefined> {
    if (observation.passed || check.expect.property !== 'screenshot') return undefined;
    const expect = check.expect;
    const screenshots: { baseline?: string; actual?: string } = {};
    if (observation.evidence && this.ctx.evidenceDir !== undefined) {
      try {
        const directory = join(this.ctx.evidenceDir, stepId);
        await mkdir(directory, { recursive: true, mode: 0o700 });
        for (const role of ['baseline', 'actual'] as const) {
          const bytes = observation.evidence[role];
          const name = `assertion-${role}.png`;
          await writeFile(join(directory, name), bytes, { mode: 0o600 });
          screenshots[role] = `assets/${stepId}/${name}`;
        }
      } catch {
        // The report still says what was compared; only the files are missing.
      }
    }
    return {
      expected: expect,
      ...(isScreenshotActual(observation.actual) ? { actual: observation.actual } : {}),
      ...(Object.keys(screenshots).length ? { screenshots } : {}),
    };
  }

  /**
   * Compares one observed system value with the declared expectation. A probe
   * error is an unknown value: the step fails with `actual: null` whatever the
   * expectation was, so a reverse check can never pass by accident.
   */
  private async systemAssert(
    check: FileExistsCheck | ProcessRunningCheck,
    observe: () => Promise<boolean>,
    describe: (actual: boolean) => string,
  ): Promise<StepOutcome> {
    const stateCheck = { kind: check.kind, expected: check.equals, actual: null as boolean | null };
    let actual: boolean;
    try {
      actual = await observe();
    } catch (error) {
      const fault = toFault(error);
      return { status: 'failed', code: fault.code, message: fault.message, stateCheck };
    }
    stateCheck.actual = actual;
    if (actual === check.equals) return { stateCheck };
    return {
      status: 'failed',
      code: 'ASSERTION_FALSE',
      message: `${describe(actual)}; expected ${check.kind}=${check.equals}`,
      stateCheck,
    };
  }

  /** One local user-mode shell step; no desktop scope or focus is involved. */
  private async shellStep(step: Extract<StepV2, { kind: 'shell' }>): Promise<StepOutcome> {
    const options = this.ctx.shell;
    if (!options?.allowShell) {
      throw new Fault('SHELL_NOT_ALLOWED', 'Shell steps require --allow-shell', true);
    }
    const directory = await privateShellDirectory();
    try {
      const input = step as unknown as ShellInput;
      const plan = await planShellStep(input, {
        baseDir: options.baseDir,
        hostEnv: options.hostEnv ?? process.env,
        tempDir: directory,
      });
      const outcome = await runShell(plan, {
        signal: this.signal,
        budget: shellBudget(),
        canCapture: options.captureOutput === true && !hasShellSecrets(input),
      });
      return {
        status: outcome.status === 'passed' ? 'passed' : 'failed',
        ...(outcome.code === undefined ? {} : { code: outcome.code }),
        ...(outcome.message === undefined ? {} : { message: outcome.message }),
        shell: outcome.shell as NonNullable<StepResult['shell']>,
      };
    } finally {
      await removeShellDirectory(directory);
    }
  }
}

/**
 * Live cross-app replay of one v2 flow. Scope resolution, foreground ownership
 * and delivery verification are per step; the run stops at the first step that
 * cannot be proven and never retries an uncertain input.
 */
export async function runFlowV2(input: FlowV2, options: FlowV2RunOptions): Promise<ReportV2> {
  const flow = parseFlowV2(input);
  const report = new ReportV2Session(flow, options.onEntry);
  const apps = flowApps(flow);
  const titles = recordedTitles(flow);
  const identities = new Map<string, AppIdentitySession>();
  /** Apps whose pinned path was absent; each is proven at its first real use. */
  const deferred = new Set<string>();
  // A v2 flow records the app path it was made against. Old or hand-written
  // flows may omit it; resolve the installed path here so the run still uses
  // the v2 path identity instead of the v1 bundle-id fallback. An ambiguous
  // installation is left unresolved and fails closed when the app is used.
  const appPaths: Record<string, string> = { ...flow.appPaths };
  if (options.identityFor === undefined) {
    const missing = apps.filter(app => appPaths[app] === undefined);
    if (missing.length) {
      const resolved = await appPathsFor(missing).catch(() => ({}));
      for (const [app, path] of Object.entries(resolved)) {
        if (appPaths[app] === undefined) appPaths[app] = path;
      }
    }
  }

  function identityFor(app: string): AppIdentitySession {
    let identity = identities.get(app);
    if (!identity) {
      identity = options.identityFor?.(app) ?? new AppIdentitySession(
        {
          app,
          window: titles.get(app) ?? '',
          ...(appPaths[app] === undefined ? {} : { appPath: appPaths[app] }),
        },
        options.identityDeps,
      );
      identities.set(app, identity);
    }
    return identity;
  }

  function identityRecords(options: {
    blocked?: AppIdentityRecord; includeUnreached: boolean;
  }): AppIdentityRecord[] {
    return apps.flatMap(app => {
      if (options.blocked?.app === app) return [options.blocked];
      const identity = identities.get(app);
      if (identity?.verified) return [{ app, mode: identity.mode, status: 'verified' }];
      // A deferred pin was never accepted: a run that only waited for the
      // install never proved this app's path, so it is not reported verified.
      if (deferred.has(app)) {
        return [{
          app, mode: identity?.mode ?? 'bundle_path', status: 'blocked',
          code: 'APP_UNVERIFIED', reason: 'preflight_deferred',
        }];
      }
      // A passed run omits an app it never had to bind (e.g. only asserted as
      // absent); a stopped run lists it so the operator sees what was skipped.
      if (!options.includeUnreached) return [];
      return [{
        app,
        mode: identity?.mode ?? (appPaths[app] === undefined ? 'legacy_bundle_id' : 'bundle_path'),
        status: 'blocked',
        code: 'APP_UNVERIFIED',
        reason: 'not_reached',
      }];
    });
  }

  function blockedReport(fault: Fault, blocked?: AppIdentityRecord): ReportV2 {
    report.blockAll(fault.code, fault.message);
    report.setIdentities(identityRecords({ ...(blocked ? { blocked } : {}), includeUnreached: true }));
    return report.finish('blocked');
  }

  const expectsSystemDialog = flow.steps.some(step => step.kind === 'manual_checkpoint' && step.reason === 'system_dialog');
  // A secure cancel click can also use the dialog probe, even when the flow has
  // no checkpoint: the recorded point belongs to the system dialog, not to the
  // app window the step names. Nothing else needs the probe, so an ordinary
  // flow never fails on a helper that cannot answer it.
  const hasSecureClick = flow.steps.some(step =>
    step.kind === 'click' && step.secure === true && step.target.kind === 'point');
  const systemDialogVisible = expectsSystemDialog || hasSecureClick
    ? options.systemDialogVisible : undefined;
  if (expectsSystemDialog && (!systemDialogVisible || !options.checkpoints || !options.secureInputActive)) {
    return blockedReport(new Fault('MANUAL_CHECKPOINT_REQUIRED',
      'A system dialog checkpoint needs an operator channel and native dialog and secure-state probes', true));
  }

  // Path pinning and the identity helper are checked before any desktop call,
  // report artifact or lease file exists. A missing pinned path is deferred to
  // the app's first real use: the same flow may install it first. An existing
  // path that holds another bundle still stops here.
  for (const app of apps) {
    try {
      const outcome = await identityFor(app).preflight({ allowMissingPath: true });
      if (outcome === 'missing') deferred.add(app);
    } catch (error) {
      const fault = toFault(error);
      return blockedReport(fault,
        error instanceof IdentityFault ? error.identity() : undefined);
    }
  }
  for (const app of apps) {
    if (!await identityFor(app).probe.available()) {
      return blockedReport(new Fault('IDENTITY_DEPENDENCY',
        'Cross-app replay needs the app identity helper; build it with npm run build:recorder', true));
    }
  }

  const lease = options.lease ?? new RunLease({
    runId: options.runId ?? randomUUID(),
    ...(options.leaseDirectory === undefined ? {} : { directory: options.leaseDirectory }),
  });
  try {
    await lease.acquire();
  } catch (error) {
    return blockedReport(toFault(error));
  }

  const resolver = new ScopeResolver({
    desktop: options.desktop,
    signal: options.signal,
    identityFor,
    ...(options.launchTimeoutMs === undefined ? {} : { launchTimeoutMs: options.launchTimeoutMs }),
    ...(options.sameAppFocusGraceMs === undefined ? {} : { sameAppFocusGraceMs: options.sameAppFocusGraceMs }),
    ...(options.otherAppFocusGraceMs === undefined ? {} : { otherAppFocusGraceMs: options.otherAppFocusGraceMs }),
    ...(options.focusPollMs === undefined ? {} : { focusPollMs: options.focusPollMs }),
  });
  const runner = new StepRunner({
    desktop: options.desktop,
    resolver,
    signal: options.signal,
    inputs: options.inputs ?? {},
    install: options.installState ?? new InstallState(options.installDeps),
    system: options.systemChecks ?? new SystemChecks(options.systemCheckDeps),
    appPaths: flow.appPaths ?? {},
    ...(options.baselineDir === undefined ? {} : { baselineDir: options.baselineDir }),
    ...(options.evidenceDir === undefined ? {} : { evidenceDir: options.evidenceDir }),
    ...(options.ime === undefined ? {} : { ime: options.ime }),
    ...(options.checkpoints === undefined ? {} : { checkpoints: options.checkpoints }),
    ...(options.autoCheckpoint === undefined ? {} : { autoCheckpoint: options.autoCheckpoint }),
    ...(options.secureInputActive === undefined ? {} : { secureInputActive: options.secureInputActive }),
    ...(systemDialogVisible === undefined ? {} : { systemDialogVisible }),
    requireSecureState: flow.steps.some(step => step.kind === 'manual_checkpoint'),
    allowSyntheticEscape: options.allowSyntheticEscape ?? true,
    ...(options.menuRereadBudgetMs === undefined ? {} : { menuRereadBudgetMs: options.menuRereadBudgetMs }),
    ...(options.menuRereadIntervalMs === undefined ? {} : { menuRereadIntervalMs: options.menuRereadIntervalMs }),
    ...(options.shell === undefined ? {} : { shell: options.shell }),
  });

  let status: ReportV2['status'] = 'passed';
  let stopped = false;
  let identityBlock: AppIdentityRecord | undefined;
  try {
    for (let index = 0; index < flow.steps.length; index += 1) {
      const step = flow.steps[index];
      if (stopped) {
        report.skip(step);
        continue;
      }
      options.signal.throwIfAborted();
      const atMs = report.elapsed();
      try {
        await lease.refresh();
        const outcome = await runner.run(step, flow.steps[index + 1]);
        const stepStatus = outcome.status ?? 'passed';
        report.record(step, { ...outcome, status: stepStatus }, atMs);
        if (stepStatus === 'failed') {
          status = 'failed';
          stopped = true;
        }
      } catch (error) {
        if (options.signal.aborted) throw error;
        const fault = toFault(error);
        const blocking = fault.dependency || blockingCodes.has(fault.code);
        report.record(step, {
          status: blocking ? 'blocked' : 'failed',
          code: fault.code,
          message: fault.message,
          ...(error instanceof CheckpointFault ? { checkpoint: error.checkpoint } : {}),
          ...(fault.code === 'FOCUS_INTERRUPTED' && fault.detail !== undefined
            ? { focusInterrupted: fault.detail as NonNullable<ReportV2Entry['focusInterrupted']> }
            : {}),
          ...deliveryOf(error),
        }, atMs);
        status = blocking ? 'blocked' : 'failed';
        stopped = true;
        if (error instanceof IdentityFault) identityBlock = error.identity(step.id);
      }
    }
  } finally {
    await lease.release();
  }
  if (identityBlock) {
    report.setIdentities(identityRecords({ blocked: identityBlock, includeUnreached: true }));
  } else {
    report.setIdentities(identityRecords({ includeUnreached: status !== 'passed' }));
  }
  return report.finish(status);
}
