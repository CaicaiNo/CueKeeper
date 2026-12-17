import { Type as T } from '@sinclair/typebox';
import type { Static, TProperties } from '@sinclair/typebox';
import { TypeCompiler } from '@sinclair/typebox/compiler';
import { appPathPattern } from './contracts.js';

// Flow version 2 is the global recording contract. It has no flow-level target:
// every step names its own scope, and a window scope binds one app for the whole
// flow through a stable `windowKey`. Version 1 stays a separate closed object so
// existing files keep their parser, hash and report.

const object = <P extends TProperties>(properties: P) =>
  T.Object(properties, { additionalProperties: false });
const label = T.String({ minLength: 1, maxLength: 256 });
const id = T.String({ pattern: '^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$' });
const bundleId = T.String({ pattern: '^[A-Za-z0-9][A-Za-z0-9-]*(?:\\.[A-Za-z0-9][A-Za-z0-9-]*)+$' });
const windowKey = T.String({ pattern: '^[a-z][a-z0-9_-]{0,63}$' });
const parameterName = T.String({ pattern: '^[a-zA-Z][a-zA-Z0-9_]{0,63}$' });
const text = T.String({ maxLength: 4000 });
const digest = T.String({ pattern: '^[a-f0-9]{64}$' });
const timestamp = T.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$' });
const pixel = T.Integer({ minimum: 1, maximum: 8192 });
const ratio = T.Number({ minimum: 0, maximum: 1 });

export const defaultWaitTimeoutMs = 15_000;
export const maxWaitTimeoutMs = 1_800_000;
export const defaultCheckpointTimeoutMs = 120_000;
/** A download counts as finished once its size and mtime stay quiet this long. */
export const defaultFileQuietMs = 1000;

// A named ancestor of the clicked control. Same-named siblings are common in
// lists and Web pages; the enclosing group/toolbar/row name is the cheapest
// stable evidence that tells them apart without falling back to a stale path.
const locatorContext = object({
  role: label,
  name: T.Optional(T.String({ maxLength: 256 })),
  identifier: T.Optional(T.String({ maxLength: 512 })),
});
const element = object({
  kind: T.Literal('element'),
  role: label,
  name: T.Optional(T.String({ maxLength: 256 })),
  // The accessibility identifier the element carried when it was recorded
  // (Chromium's AXDOMIdentifier, Cocoa's AXIdentifier). Replay prefers it and
  // falls back to the name, so a renamed control or a rebuilt page still lands.
  identifier: T.Optional(T.String({ maxLength: 512 })),
  path: T.Optional(T.Array(label, { minItems: 1, maxItems: 51 })),
  // Root-first named ancestors. They are tie-breakers only: a missing or
  // changed ancestor never makes a unique role+name match fail.
  context: T.Optional(T.Array(locatorContext, { maxItems: 12 })),
  index: T.Optional(T.Integer({ minimum: 0 })),
});

// A click may keep a screen point as its target when the window tree could not
// name the element under the pointer. It stays a window-scoped, editable step:
// replay delivers it only as physical input, and the workbench can turn it into
// an element target. Every other input step still requires an element.
// A point is always a Quartz screen point (origin top-left), the space the
// replay driver's `--xy` takes, so a hover and a click can be compared.
const clickPoint = T.Tuple([
  T.Integer({ minimum: -100_000, maximum: 100_000 }),
  T.Integer({ minimum: -100_000, maximum: 100_000 }),
]);
// The operator confirmed this recorded coordinate in the workbench. It is an
// audit/UX marker, not a security boundary: the digest is unkeyed and covers
// only this step's own scope and click parameters, never earlier steps.
// stepDigest = sha256(canonicalJson({ button, count, point, scope, secure })).
const pointConfirmation = object({
  by: T.Union([T.Literal('operator')]),
  at: timestamp,
  stepDigest: digest,
});
const pointTarget = object({
  kind: T.Literal('point'), point: clickPoint,
  confirmed: T.Optional(pointConfirmation),
});
const clickTarget = T.Union([element, pointTarget]);

// A coordinate hover names the whole desktop instead of one window: the recorded
// screen point is the target, and the desktop is legal only for this one step
// type. A window that happened to hold the pointer is context, never a binding.
const screenScope = object({ kind: T.Literal('screen') });

// The raw-coordinate locator is refused everywhere else: a global flow stays
// bound to a scope and an element, and only a recorded click may fall back.
//
// A recording may also persist the physical window it acted in: the native
// window number, its owner pid and the bounds/title observed at that step.
// They are all optional so an older flow (title and key only) stays valid;
// replay tries the recorded window first and falls back to the recorded title
// plus the step's own target when the window number no longer names it.
const recordedBounds = object({
  x: T.Number(), y: T.Number(),
  width: T.Integer({ minimum: 1, maximum: 8192 }),
  height: T.Integer({ minimum: 1, maximum: 8192 }),
});
const windowIdentityFields = {
  windowNumber: T.Optional(T.Integer({ minimum: 1, maximum: 2_147_483_647 })),
  pid: T.Optional(T.Integer({ minimum: 1, maximum: 2_147_483_647 })),
  bounds: T.Optional(recordedBounds),
  observedTitle: T.Optional(label),
};
const windowScope = object({
  kind: T.Literal('window'), app: bundleId, windowKey, windowTitle: label,
  ...windowIdentityFields,
});
const appScope = object({ kind: T.Literal('app'), app: bundleId });
const surfaceKind = T.Union([
  T.Literal('dock'), T.Literal('app_menu_bar'), T.Literal('app_context_menu'),
  T.Literal('menu_bar_extras'), T.Literal('spotlight'),
]);
// App menu bars belong to an app. A context menu additionally belongs to the
// window that opened it. The other system surfaces carry no app identity.
const surfaceScope = T.Union([
  object({ kind: T.Literal('surface'), surface: T.Union([
    T.Literal('dock'), T.Literal('menu_bar_extras'), T.Literal('spotlight'),
  ]) }),
  object({ kind: T.Literal('surface'), surface: T.Literal('app_menu_bar'), app: bundleId }),
  object({
    kind: T.Literal('surface'), surface: T.Literal('app_context_menu'),
    app: bundleId, windowKey, windowTitle: label,
  }),
]);
// A file scope names a local directory and exactly one file: either the exact
// name or an installer-assigned suffix such as `pkg (1).pkg`. Only a wait uses
// it; the file is read, never written, moved or deleted.
const fileDirectory = T.String({
  minLength: 1, maxLength: 4096, pattern: appPathPattern,
});
const fileName = T.String({ minLength: 1, maxLength: 255, pattern: '^[^/\\\\]+$' });
const fileDirectoryScope = T.Union([
  object({ kind: T.Literal('file'), directory: fileDirectory, name: fileName }),
  object({ kind: T.Literal('file'), directory: fileDirectory, suffix: fileName }),
]);
// A state check names one absolute POSIX path or one executable. It reads
// metadata only: nothing is launched, focused, typed into or written. The
// path rejects control characters and `..` segments at the schema level; the
// semantic validators report the same rule with words.
export const systemPathPattern =
  '^(?![\\s\\S]*[\\u0000-\\u001f\\u007f])(?!.*(?:^|/)\\.\\.(?:/|$))/(?!/)[\\s\\S]*$';
export const processNamePattern =
  '^(?![\\s\\S]*[/\\\\\\u0000-\\u001f\\u007f])[\\s\\S]+$';
// One argv element: literal text, spaces and quotes preserved, bounded, with no
// NUL or other control character. A flow only ever matches a contiguous run of
// these against `argv[1...]`.
export const processArgPattern =
  '^(?![\\s\\S]*[\\u0000-\\u001f\\u007f])[\\s\\S]+$';
export const maxProcessArgs = 32;
const systemPath = T.String({ minLength: 1, maxLength: 4096, pattern: systemPathPattern });
const processName = T.String({ minLength: 1, maxLength: 255, pattern: processNamePattern });
const processArg = T.String({
  minLength: 1, maxLength: 4096, pattern: processArgPattern,
  description: '一个字面参数（最多 4096 个字符）：空格与引号原样保留，按 UTF-8 字节比较，不能含 NUL 或控制字符',
});
// One argv element is compared literally: the same characters in another
// Unicode normalization form are a different argument. Matching is a
// contiguous, same-order run of argv[1...]; argv[0] and `path` scopes never
// carry arguments.
const processArgs = T.Array(processArg, {
  minItems: 1, maxItems: maxProcessArgs,
  description: '与 argv[1...] 中一段连续、同序、逐项字节相等的参数比较；仅 name 模式可用',
});
const filePathScope = object({ kind: T.Literal('file'), path: systemPath });
const processNameScope = object({ kind: T.Literal('process'), name: processName });
const processPathScope = object({ kind: T.Literal('process'), path: systemPath });
const processScope = T.Union([processNameScope, processPathScope]);
export const scopeSchema = T.Union([
  windowScope, appScope, surfaceScope, fileDirectoryScope, filePathScope, processScope, screenScope,
]);
const focusAfter = T.Optional(T.Union([windowScope, appScope]));

const comparator = T.Union([T.Literal('equals'), T.Literal('contains'), T.Literal('matches')]);
const normalize = object({
  ignoreCase: T.Optional(T.Boolean()),
  whitespace: T.Optional(T.Union([T.Literal('trim'), T.Literal('collapse')])),
});
const stringExpectation = <P extends 'text' | 'value' | 'title'>(property: P) => T.Union([
  object({ property: T.Literal(property), equals: text, normalize: T.Optional(normalize) }),
  object({ property: T.Literal(property), contains: T.String({ minLength: 1, maxLength: 4000 }), normalize: T.Optional(normalize) }),
  object({ property: T.Literal(property), matches: T.String({ minLength: 1, maxLength: 256 }), normalize: T.Optional(normalize) }),
]);
const booleanExpectation = object({ property: T.Union([T.Literal('exists'), T.Literal('visible')]), equals: T.Boolean() });
const elementExpectation = T.Union([
  booleanExpectation, stringExpectation('text'), stringExpectation('value'),
]);
const region = object({
  x: T.Integer({ minimum: 0, maximum: 8191 }),
  y: T.Integer({ minimum: 0, maximum: 8191 }),
  width: pixel,
  height: pixel,
});
const screenshotExpectation = object({
  property: T.Literal('screenshot'),
  region,
  baseline: object({ sha256: digest, frameWidth: pixel, frameHeight: pixel }),
  maxDiffRatio: ratio,
});
const windowTarget = object({ kind: T.Literal('window') });
const windowExpectation = T.Union([
  object({ property: T.Literal('exists'), equals: T.Boolean() }),
  stringExpectation('title'),
  screenshotExpectation,
]);
const assertCheck = T.Union([
  object({ target: element, expect: elementExpectation }),
  object({ target: windowTarget, expect: windowExpectation }),
]);
const appAssertCheck = object({
  target: windowTarget,
  expect: object({ property: T.Literal('exists'), equals: T.Boolean() }),
});

// A wait reads only; its condition names the kind of state it observes.
const windowWaitCheck = T.Union([
  object({ kind: T.Literal('window_exists'), equals: T.Boolean() }),
  object({ kind: T.Literal('element_enabled'), target: element, equals: T.Boolean() }),
  object({
    kind: T.Literal('element'), target: element,
    expect: T.Union([booleanExpectation, stringExpectation('text'), stringExpectation('value')]),
  }),
  object({
    kind: T.Literal('window'), expect: T.Union([
      object({ property: T.Literal('exists'), equals: T.Boolean() }),
      stringExpectation('title'),
    ]),
  }),
]);
const appWaitCheck = T.Union([
  object({ kind: T.Literal('app_running'), equals: T.Boolean() }),
  object({ kind: T.Literal('app_installed'), equals: T.Boolean() }),
]);
// A file wait reads the download directory: a matching file exists, or it has
// finished writing (its size and mtime have been quiet for `quietMs`).
const fileExistsCheck = object({ kind: T.Literal('file_exists'), equals: T.Boolean() });
// Arguments are only meaningful for a name scope: the full-path form matches
// the executable itself, never its argv. The two closed variants keep that
// pairing structural instead of relying on a runtime warning.
const processNameRunningCheck = object({
  kind: T.Literal('process_running'), equals: T.Boolean(), args: T.Optional(processArgs),
});
const processPathRunningCheck = object({ kind: T.Literal('process_running'), equals: T.Boolean() });
const processRunningCheck = T.Union([processNameRunningCheck, processPathRunningCheck]);
const fileWaitCheck = T.Union([
  fileExistsCheck,
  object({
    kind: T.Literal('file_stable'),
    quietMs: T.Optional(T.Integer({
      minimum: 100, maximum: 60_000, default: defaultFileQuietMs,
    })),
  }),
]);
const waitTimeout = T.Optional(T.Integer({
  minimum: 1000, maximum: maxWaitTimeoutMs, default: defaultWaitTimeoutMs,
}));
const checkpointTimeout = T.Optional(T.Integer({
  minimum: 1000, maximum: maxWaitTimeoutMs, default: defaultCheckpointTimeoutMs,
}));

const clickCount = T.Optional(T.Integer({ minimum: 1, maximum: 3 }));
const clickButton = T.Optional(T.Union([T.Literal('left'), T.Literal('right')]));
const scrollDelta = T.Integer({ minimum: -1000, maximum: 1000 });
const scrollDuration = T.Optional(T.Integer({ minimum: 0, maximum: 60_000 }));
const dragPoint = T.Tuple([T.Integer(), T.Integer()]);
const keyName = T.String({
  pattern: '^(?:[a-z0-9]|space|return|tab|escape|delete|backspace|forwarddelete|up|down|left|right|home|end|pageup|pagedown|f[1-9]|f1[0-2])$',
});
const modifiers = T.Optional(T.Array(T.Union([
  T.Literal('meta'), T.Literal('ctrl'), T.Literal('alt'), T.Literal('shift'),
]), { uniqueItems: true, maxItems: 4 }));
// A recorded step may carry when it happened, in milliseconds from the
// recording's first step. It is display evidence for the workbench only: replay
// ignores it, and a hand-written or older flow without it stays valid.
const stepAtMs = T.Optional(T.Integer({ minimum: 0 }));
const stepBase = { id, atMs: stepAtMs };

// A v2 shell step has no desktop scope: it runs one local process between UI
// steps. Only user-mode execution is accepted here; privileged shell stays on
// the v1 test-item contract with its explicit sudo/root gates.
const shellString = (minLength: number, maxLength: number) =>
  T.String({ minLength, maxLength, pattern: '^[^\\u0000]*$' });
const shellArgv = T.Array(shellString(0, 4096), { minItems: 1, maxItems: 65 });
const shellCommand = shellString(1, 16_384);
const shellCwd = shellString(1, 4096);
const shellEnvKey = T.String({
  pattern: '^(?!(?:HOME|USER|LOGNAME|TMPDIR|LANG|PATH|NODE_OPTIONS)$|(?:SUDO_|DYLD_|LD_|CUEKEEPER_))[A-Za-z_][A-Za-z0-9_]{0,63}$',
});
const shellEnv = T.Record(shellEnvKey, T.Union([
  shellString(0, 4000),
  object({ secretEnv: T.String({ pattern: '^CUEKEEPER_SECRET_[A-Z0-9_]{1,64}$' }) }),
]), { additionalProperties: false, maxProperties: 32 });
const shellTimeout = T.Optional(T.Integer({ minimum: 1, maximum: 120_000, default: 30_000 }));
const shellExpectedExit = T.Optional(T.Integer({ minimum: 0, maximum: 255, default: 0 }));
const shellStep = T.Union([
  object({
    ...stepBase, kind: T.Literal('shell'), shell: T.Optional(T.Literal(false)),
    argv: shellArgv, cwd: T.Optional(shellCwd), env: T.Optional(shellEnv),
    timeoutMs: shellTimeout, expectedExitCode: shellExpectedExit,
  }),
  object({
    ...stepBase, kind: T.Literal('shell'), shell: T.Literal(true), command: shellCommand,
    cwd: T.Optional(shellCwd), env: T.Optional(shellEnv),
    timeoutMs: shellTimeout, expectedExitCode: shellExpectedExit,
  }),
]);

const clickStep = object({
  ...stepBase, kind: T.Literal('click'), scope: windowScope, focusAfter,
  target: clickTarget, count: clickCount, button: clickButton,
  // A click recorded inside a macOS secure interval. It is the explicit
  // cancel/confirm action that ends the interval, not a password capture.
  secure: T.Optional(T.Boolean()),
});
// `text` is an explicit literal; `input` names a runtime parameter. A step has
// exactly one of them, which the two closed variants enforce.
const typeStep = T.Union([
  object({
    ...stepBase, kind: T.Literal('type'), scope: windowScope, focusAfter,
    target: element, text: T.String({ minLength: 1, maxLength: 4000 }), ime: T.Optional(T.Boolean()),
  }),
  object({
    ...stepBase, kind: T.Literal('type'), scope: windowScope, focusAfter,
    target: element, input: parameterName, ime: T.Optional(T.Boolean()),
  }),
]);
const keyStep = object({
  ...stepBase, kind: T.Literal('key'), scope: windowScope, focusAfter,
  key: keyName, modifiers,
});
const scrollStep = T.Union([
  object({
    ...stepBase, kind: T.Literal('scroll'), scope: windowScope, focusAfter,
    target: element, deltaX: scrollDelta, deltaY: scrollDelta, durationMs: scrollDuration,
  }),
  object({
    ...stepBase, kind: T.Literal('scroll'), scope: windowScope, focusAfter,
    target: element, direction: T.Union([
      T.Literal('up'), T.Literal('down'), T.Literal('left'), T.Literal('right'),
    ]), amount: T.Integer({ minimum: 1, maximum: 1000 }), durationMs: scrollDuration,
  }),
]);
const dragStep = object({
  ...stepBase, kind: T.Literal('drag'), scope: windowScope, focusAfter,
  from: element, to: element, durationMs: T.Integer({ minimum: 0, maximum: 60_000 }),
  path: T.Optional(T.Array(dragPoint, { maxItems: 64 })), button: clickButton,
});

// A window move is relative: the window and the drag vector, never the screen
// point it started or ended at. Replay applies the same delta from wherever the
// window is now, so a different starting position does not change the gesture.
const moveWindowStep = object({
  ...stepBase, kind: T.Literal('move_window'), scope: windowScope,
  delta: dragPoint,
  durationMs: T.Optional(T.Integer({ minimum: 0, maximum: 60_000 })),
});
// A hover keeps the screen point the pointer actually rested on. The element
// locator still names the control a replay resolves, so a reflowed window binds
// the same way; the point only says where inside it the pointer stopped, which
// is what made the app open its tooltip or submenu. It is optional: an older
// flow, or a hover that cannot keep a point, falls back to the element centre.
//
// A recording whose control could not be named (an anonymous container, empty
// static text, a background spot) becomes a coordinate hover instead: the screen
// point is the whole address, `hint` is a display-only note of what the
// recording saw, and replay never resolves a window or element for it.
const hoverHintElement = object({
  kind: T.Literal('element'), role: label,
  name: T.Optional(T.String({ maxLength: 256 })),
  identifier: T.Optional(T.String({ maxLength: 512 })),
});
const hoverHint = object({
  app: T.Optional(bundleId),
  windowTitle: T.Optional(label),
  element: T.Optional(hoverHintElement),
});
const windowHoverStep = object({
  ...stepBase, kind: T.Literal('hover'), scope: windowScope, focusAfter,
  target: element, durationMs: T.Integer({ minimum: 0, maximum: 60_000 }),
  point: T.Optional(clickPoint),
  // The resting point relative to the resolved control's bounds origin. A
  // window move or reflow moves the control, so the offset follows it; the
  // absolute point stays as the older fallback.
  offset: T.Optional(dragPoint),
});
// No `target` and no `focusAfter`: the point is the address, and a hover never
// takes focus anyway.
const screenHoverStep = object({
  ...stepBase, kind: T.Literal('hover'), scope: screenScope,
  point: clickPoint, durationMs: T.Integer({ minimum: 0, maximum: 60_000 }),
  hint: T.Optional(hoverHint),
});
// Paste never embeds clipboard content in v2: it names the earlier copy step or
// a runtime input parameter.
const pasteStep = object({
  ...stepBase, kind: T.Literal('paste'), scope: windowScope, focusAfter,
  target: element,
  source: T.Union([
    object({ kind: T.Literal('copy'), stepId: id }),
    object({ kind: T.Literal('input'), input: parameterName }),
  ]),
});
const waitStep = T.Union([
  object({
    ...stepBase, kind: T.Literal('wait'), scope: windowScope, focusAfter,
    check: windowWaitCheck, timeoutMs: waitTimeout,
  }),
  object({
    ...stepBase, kind: T.Literal('wait'), scope: appScope, focusAfter,
    check: appWaitCheck, timeoutMs: waitTimeout,
  }),
  object({
    ...stepBase, kind: T.Literal('wait'), scope: fileDirectoryScope,
    check: fileWaitCheck, timeoutMs: waitTimeout,
  }),
]);
// A state check is a plain assertion step scoped to the system, not to an app
// or window: the file scope names one absolute path, the process scope names
// one executable by name or by path. The pairing is closed per variant, so a
// file path can only be checked for existence and a process only for running.
const assertStep = T.Union([
  object({ ...stepBase, kind: T.Literal('assert'), scope: windowScope, check: assertCheck }),
  object({ ...stepBase, kind: T.Literal('assert'), scope: appScope, check: appAssertCheck }),
  object({ ...stepBase, kind: T.Literal('assert'), scope: filePathScope, check: fileExistsCheck }),
  object({ ...stepBase, kind: T.Literal('assert'), scope: processNameScope, check: processNameRunningCheck }),
  object({ ...stepBase, kind: T.Literal('assert'), scope: processPathScope, check: processPathRunningCheck }),
]);
const launchApp = object({
  ...stepBase, kind: T.Literal('launch_app'), scope: appScope, focusAfter,
});
const activateApp = object({
  ...stepBase, kind: T.Literal('activate_app'), scope: appScope, focusAfter,
});
const focusWindow = object({
  ...stepBase, kind: T.Literal('focus_window'), scope: windowScope,
});
const openSystemSurface = object({
  ...stepBase, kind: T.Literal('open_system_surface'), scope: surfaceScope, focusAfter,
});
// A surface press selects by meaning, never by position: a Dock icon by bundle
// ID, a menu item by its unique path, a status item by a verified identifier.
const dockItem = object({ kind: T.Literal('dock_item'), bundleId });
const menuItem = object({ kind: T.Literal('menu_item'), path: T.Array(label, { minItems: 1, maxItems: 8 }) });
const statusItem = object({ kind: T.Literal('status_item'), identifier: label });
const spotlightResult = object({ kind: T.Literal('spotlight_result'), bundleId });
const surfacePress = object({
  ...stepBase, kind: T.Literal('surface_press'), scope: surfaceScope,
  selector: T.Union([dockItem, menuItem, statusItem, spotlightResult]),
});
const checkpointReason = T.Union([T.Literal('secure_input'), T.Literal('system_dialog')]);
const manualCheckpoint = object({
  ...stepBase, kind: T.Literal('manual_checkpoint'), scope: windowScope,
  triggerStepId: id, reason: checkpointReason,
  resume: object({ scope: windowScope, check: windowWaitCheck }),
  timeoutMs: checkpointTimeout,
});
const gapCodes = T.Union([
  T.Literal('CAPTURE_SCOPE_UNVERIFIED'), T.Literal('STALE_CAPTURE'),
  T.Literal('CROSS_SCOPE_GESTURE'), T.Literal('PRIVACY_REDACTED'),
  T.Literal('SECURE_INPUT'), T.Literal('IME_COMMIT_UNVERIFIED'), T.Literal('CAPTURE_GAP'),
  T.Literal('WINDOW_MOVE_UNPROVEN'),
]);
// The helper's own bounded reason for the gap (pause_input, pause_gesture,
// tap_interrupted, event_lag, text_unverifiable). Diagnostic only: it says why
// the gap exists and never changes what the gap blocks. Optional so every flow
// recorded before it still parses.
const gapDetail = T.Union([
  T.Literal('pause_input'), T.Literal('pause_gesture'),
  T.Literal('tap_interrupted'), T.Literal('event_lag'), T.Literal('text_unverifiable'),
]);
const gapStep = object({
  ...stepBase, kind: T.Literal('gap'), code: gapCodes, detail: T.Optional(gapDetail),
});

// From the top-level menu bar item to the chosen item: menuPath[0] is the
// AXMenuBarItem title, the last entry the chosen AXMenuItem title. At least
// two levels (a menu bar item has no action of its own), at most four
// (top level + three submenu levels); deeper clicks record no step.
const menuPath = T.Array(label, { minItems: 2, maxItems: 4 });
// A menu belongs to an app, so its scope is an app scope and it never takes a
// window key. Placement is exact and literal per level (no fuzzy or localized
// guessing); replay opens the bar level by level and presses the last item.
const menuSelectStep = object({
  ...stepBase,
  kind: T.Literal('menu_select'),
  scope: object({ kind: T.Literal('app'), app: bundleId }),
  menuPath,
});

const step = T.Union([
  clickStep, typeStep, keyStep, scrollStep, dragStep, moveWindowStep, windowHoverStep, screenHoverStep, pasteStep,
  waitStep, assertStep, launchApp, activateApp, focusWindow, openSystemSurface,
  surfacePress, manualCheckpoint, gapStep, shellStep, menuSelectStep,
]);

const intent = object({
  id, action: label,
  params: T.Record(parameterName, text, { additionalProperties: false, maxProperties: 32 }),
  sourceStepIds: T.Array(id, { minItems: 1, maxItems: 500 }),
  equivalence: T.Union([T.Literal('same_ui'), T.Literal('same_end_state')]),
  skippedUiStepIds: T.Optional(T.Array(id, { maxItems: 500 })),
  observableEffects: T.Array(object({
    kind: label, scope: scopeSchema, check: T.Union([windowWaitCheck, appWaitCheck]),
  }), { minItems: 1, maxItems: 10 }),
});

const appPath = T.String({ minLength: 1, maxLength: 4096, pattern: appPathPattern });
export const flowV2Schema = object({
  version: T.Literal(2), id, name: label,
  /**
   * When the first retained step happened, as a wall clock. It is optional
   * because an older recording has no absolute time to rebuild.
   */
  startedAt: T.Optional(timestamp),
  /**
   * How long the recording was paused. Step times are active time, so this is
   * the paused span the timeline leaves out; absent means the recording never
   * paused (or predates the field).
   */
  pausedMs: T.Optional(T.Integer({ minimum: 0, maximum: 86_400_000 })),
  appPaths: T.Optional(T.Record(bundleId, appPath, { additionalProperties: false, maxProperties: 32 })),
  inputs: T.Optional(T.Array(parameterName, { uniqueItems: true, maxItems: 64 })),
  intents: T.Optional(T.Array(intent, { maxItems: 100 })),
  steps: T.Array(step, { minItems: 1, maxItems: 500 }),
});

const resultStatus = T.Union([
  T.Literal('passed'), T.Literal('failed'), T.Literal('blocked'),
  T.Literal('skipped'), T.Literal('resolved'),
]);
const deliveryState = T.Union([
  T.Literal('delivered_verified'), T.Literal('delivered_unverified'),
  T.Literal('delivery_uncertain'), T.Literal('not_delivered'), T.Literal('unknown'),
]);
const phase = T.Union([
  T.Literal('prepare'), T.Literal('observe'), T.Literal('dispatch'),
  T.Literal('verify'), T.Literal('handoff'),
]);
const entryId = T.String({ minLength: 1, maxLength: 196 });
const entryKind = T.Union([
  T.Literal('click'), T.Literal('type'), T.Literal('key'), T.Literal('scroll'),
  T.Literal('drag'), T.Literal('move_window'), T.Literal('hover'), T.Literal('paste'), T.Literal('wait'),
  T.Literal('assert'), T.Literal('launch_app'), T.Literal('activate_app'),
  T.Literal('focus_window'), T.Literal('open_system_surface'), T.Literal('surface_press'),
  T.Literal('manual_checkpoint'), T.Literal('gap'), T.Literal('shell'), T.Literal('menu_select'),
]);
const shellBytes = T.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const shellOutput = T.Union([
  object({
    kind: T.Literal('text'), bytes: shellBytes, truncated: T.Boolean(),
    text: shellString(0, 16_384),
  }),
  object({
    kind: T.Union([T.Literal('binary'), T.Literal('omitted')]),
    bytes: shellBytes, truncated: T.Boolean(),
  }),
]);
const shellExecution = T.Union([
  T.Literal('finished'), T.Literal('terminated'), T.Literal('unknown'),
]);
const shellResultV2 = T.Union([
  object({
    mode: T.Union([T.Literal('argv'), T.Literal('shell')]),
    privilege: T.Literal('user'),
    execution: T.Union([T.Literal('preview'), T.Literal('not-run')]),
  }),
  object({
    mode: T.Union([T.Literal('argv'), T.Literal('shell')]),
    privilege: T.Literal('user'),
    cleanup: T.Optional(T.Union([T.Literal('complete'), T.Literal('unknown')])),
    stdout: T.Optional(shellOutput), stderr: T.Optional(shellOutput),
    warnings: T.Optional(T.Array(T.Literal('SHELL_OUTPUT_TRUNCATED'), { maxItems: 1 })),
    execution: shellExecution,
    exitCode: T.Integer({ minimum: 0, maximum: 255 }),
  }),
  object({
    mode: T.Union([T.Literal('argv'), T.Literal('shell')]),
    privilege: T.Literal('user'),
    cleanup: T.Optional(T.Union([T.Literal('complete'), T.Literal('unknown')])),
    stdout: T.Optional(shellOutput), stderr: T.Optional(shellOutput),
    warnings: T.Optional(T.Array(T.Literal('SHELL_OUTPUT_TRUNCATED'), { maxItems: 1 })),
    execution: shellExecution,
    signal: T.String({ pattern: '^SIG[A-Z0-9]+$' }),
  }),
  object({
    mode: T.Union([T.Literal('argv'), T.Literal('shell')]),
    privilege: T.Literal('user'),
    cleanup: T.Optional(T.Union([T.Literal('complete'), T.Literal('unknown')])),
    stdout: T.Optional(shellOutput), stderr: T.Optional(shellOutput),
    warnings: T.Optional(T.Array(T.Literal('SHELL_OUTPUT_TRUNCATED'), { maxItems: 1 })),
    execution: shellExecution,
  }),
]);
const effectResult = object({
  kind: label,
  status: T.Union([T.Literal('verified'), T.Literal('failed'), T.Literal('unverified')]),
});
// A semantic result records which intent ran, the original range, the adopted
// equivalence and the verified effects. A fallback names the rejected candidate.
const intentResult = object({
  intentId: id,
  sourceStepIds: T.Array(id, { minItems: 1, maxItems: 500 }),
  equivalence: T.Union([T.Literal('same_ui'), T.Literal('same_end_state')]),
  skippedUiStepIds: T.Optional(T.Array(id, { maxItems: 500 })),
  effects: T.Array(effectResult, { maxItems: 10 }),
});
const fallbackResult = object({
  reason: label,
  candidateIntentId: T.Optional(id),
});
// A window key bound to a window the recorded title did not name. Only the
// first entry on that key carries the explanation in its message; every entry
// that ran in the fallback window carries this structure.
const windowFallbackResult = object({
  reason: T.Union([
    T.Literal('only_window'), T.Literal('focused'), T.Literal('sole_normal'), T.Literal('target'),
  ]),
  recordedTitle: label,
  actualTitle: label,
  actualWindowId: T.Optional(T.String({ pattern: '^w-[a-zA-Z0-9_.:-]+$' })),
});
// Report entries never carry the typed text or a password. They may carry
// safe metadata that explains whether a text step used a literal or a runtime
// parameter, and how a manual checkpoint was resolved.
const textMode = T.Union([T.Literal('literal'), T.Literal('input')]);
// A system state check reports the value it compared, not just whether it
// matched; `actual` is null when the probe itself could not answer.
const stateCheckResult = object({
  kind: T.Union([T.Literal('file_exists'), T.Literal('process_running')]),
  expected: T.Boolean(),
  actual: T.Union([T.Boolean(), T.Null()]),
});
const checkpointResult = object({
  reason: checkpointReason,
  triggerStepId: id,
  confirmedBy: T.Optional(T.Union([T.Literal('operator'), T.Literal('auto')])),
  timeoutMs: T.Optional(T.Integer({ minimum: 1_000, maximum: maxWaitTimeoutMs })),
});
// How a step's element target was actually found. `exact` is a unique
// role+name match; `identifier`, `role-group`, `context`, `path` and `index`
// name the ordered fallback that made the match unique. `name-value` is the
// Finder-style name/value bridge for an element whose role drifted.
const locatorStrategy = T.Union([
  T.Literal('identifier'), T.Literal('exact'), T.Literal('role-group'),
  T.Literal('context'), T.Literal('path'), T.Literal('index'), T.Literal('name-value'),
]);
const locatorResult = object({
  strategy: locatorStrategy,
  role: label,
  name: T.Optional(T.String({ maxLength: 256 })),
  identifier: T.Optional(T.String({ maxLength: 512 })),
  path: T.Optional(T.Array(label, { maxItems: 51 })),
  // The ancestor entries that separated same-named candidates, when context
  // was the deciding evidence.
  context: T.Optional(T.Array(locatorContext, { maxItems: 12 })),
});
const windowId = T.String({ pattern: '^w-[a-zA-Z0-9_.:-]+$' });
// A screenshot assertion failure keeps the numbers and, when the CLI wrote
// evidence, the two PNGs next to the report. Paths are relative to the report
// file's `.assets` directory, the same layout `report pack` reads for v1.
const assertionEvidencePath = T.String({
  pattern: '^assets/[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}/assertion-(?:baseline|actual)\\.png$',
});
const screenshotActualV2 = object({
  frameWidth: pixel,
  frameHeight: pixel,
  differentPixels: T.Optional(T.Integer({ minimum: 0 })),
  diffRatio: T.Optional(T.Number({ minimum: 0, maximum: 1 })),
});
const screenshotAssertionResult = object({
  expected: screenshotExpectation,
  actual: T.Optional(screenshotActualV2),
  screenshots: T.Optional(object({
    baseline: T.Optional(assertionEvidencePath),
    actual: T.Optional(assertionEvidencePath),
  })),
});
const windowCandidate = object({
  windowId,
  title: T.String({ maxLength: 256 }),
  app: T.Optional(T.String({ maxLength: 256 })),
  bundleId: T.Optional(T.String({ maxLength: 256 })),
  pid: T.Optional(T.Integer({ minimum: 1 })),
  isFocused: T.Optional(T.Boolean()),
  minimized: T.Optional(T.Boolean()),
});
// Evidence for a title shared by several windows: the candidate inventory is
// recorded together with the window the step actually bound.
const windowIdentityResult = object({
  recordedTitle: label,
  selectedWindowId: windowId,
  selectedBy: T.Union([
    T.Literal('target'), T.Literal('focused'), T.Literal('activated'),
    // The recorded window number + pid still named one window of the app.
    T.Literal('recorded-window'),
  ]),
  candidates: T.Array(windowCandidate, { minItems: 2, maxItems: 16 }),
});
// A foreground window the run refused to take focus back from. The title,
// owner and pid tell an Installer sheet apart from an unrelated app switch.
const focusInterruptedResult = object({
  windowId,
  expectedWindowId: windowId,
  title: T.Optional(T.String({ maxLength: 256 })),
  app: T.Optional(T.String({ maxLength: 256 })),
  bundleId: T.Optional(T.String({ maxLength: 256 })),
  pid: T.Optional(T.Integer({ minimum: 1 })),
  waitedMs: T.Integer({ minimum: 0 }),
});
const entry = object({
  id: entryId, kind: entryKind,
  scope: T.Optional(scopeSchema),
  status: resultStatus,
  atMs: T.Integer({ minimum: 0 }),
  durationMs: T.Integer({ minimum: 0 }),
  message: T.Optional(T.String()),
  code: T.Optional(T.String()),
  phase: T.Optional(phase),
  delivery: T.Optional(deliveryState),
  // Which path a hover actually took: the resolved element or the recorded
  // screen point (including the element step that fell back to it). Only hover
  // entries carry it.
  deliveredVia: T.Optional(T.Union([T.Literal('element'), T.Literal('screen_point')])),
  // The scope a step asked to leave in front, recorded after the step so a
  // later focus loss can be told apart from the step's own hand-off.
  focusAfter: T.Optional(T.Union([windowScope, appScope])),
  textMode: T.Optional(textMode),
  input: T.Optional(parameterName),
  shell: T.Optional(shellResultV2),
  checkpoint: T.Optional(checkpointResult),
  stateCheck: T.Optional(stateCheckResult),
  intent: T.Optional(intentResult),
  fallback: T.Optional(fallbackResult),
  // Which ordered matcher found an element target, so a locator fallback is
  // visible in the report instead of only in a free-form message.
  locator: T.Optional(locatorResult),
  // A screenshot assertion's expectation, measured difference and evidence.
  assertion: T.Optional(screenshotAssertionResult),
  // The recorded window title named several windows; this is the candidate
  // inventory and the evidence that selected one.
  windowIdentity: T.Optional(windowIdentityResult),
  // The foreground a step refused to take back, with enough identity evidence
  // to tell a system sheet from an unrelated app switch.
  focusInterrupted: T.Optional(focusInterruptedResult),
  // The recorded window title named no window of the app and the step ran in a
  // window this run could prove its own target in.
  windowFallback: T.Optional(windowFallbackResult),
});
const identityStatus = T.Union([
  T.Literal('verified'), T.Literal('offline_unverified'), T.Literal('blocked'),
]);
const appIdentity = object({
  app: bundleId,
  mode: T.Union([T.Literal('bundle_path'), T.Literal('legacy_bundle_id')]),
  status: identityStatus,
  code: T.Optional(T.String()),
  reason: T.Optional(T.String()),
  entryId: T.Optional(entryId),
});
// A v2 report keeps one identity record per app instead of the single v1
// `appIdentity`, and never repeats input text or absolute app paths.
export const reportV2Schema = object({
  version: T.Literal(2), flowId: id, flowSha256: digest, startedAt: timestamp,
  mode: T.Union([T.Literal('replay'), T.Literal('dry-run')]),
  status: T.Union([T.Literal('passed'), T.Literal('failed'), T.Literal('blocked')]),
  appIdentities: T.Optional(T.Array(appIdentity, { maxItems: 32 })),
  entries: T.Array(entry, { minItems: 1 }),
});

export const schemasV2 = {
  'flow-v2': flowV2Schema,
  'report-v2': reportV2Schema,
};
export const flowV2Check = TypeCompiler.Compile(flowV2Schema);
export const reportV2Check = TypeCompiler.Compile(reportV2Schema);

export type FlowV2 = Static<typeof flowV2Schema>;
export type Scope = Static<typeof scopeSchema>;
export type WindowScope = Static<typeof windowScope>;
export type AppScope = Static<typeof appScope>;
export type SurfaceScope = Static<typeof surfaceScope>;
export type SurfaceKind = Static<typeof surfaceKind>;
export type StepV2 = Static<typeof step>;
export type ShellStepV2 = Static<typeof shellStep>;
export type IntentV2 = Static<typeof intent>;
export type ReportV2 = Static<typeof reportV2Schema>;
export type ReportV2Entry = Static<typeof entry>;
export type WindowWaitCheck = Static<typeof windowWaitCheck>;
export type AppWaitCheck = Static<typeof appWaitCheck>;
export type FileWaitCheck = Static<typeof fileWaitCheck>;
export type FileScope = Static<typeof fileDirectoryScope>;
export type FilePathScope = Static<typeof filePathScope>;
export type ProcessScope = Static<typeof processScope>;
export type FileExistsCheck = Static<typeof fileExistsCheck>;
export type ProcessRunningCheck = Static<typeof processRunningCheck>;
export type StateCheckV2 = Static<typeof stateCheckResult>;
export type AssertCheckV2 = Static<typeof assertCheck>;
export type ElementV2 = Static<typeof element>;
export type DeliveryV2 = Static<typeof deliveryState>;
export type MenuSelectStepV2 = Static<typeof menuSelectStep>;
export type PointConfirmationV2 = Static<typeof pointConfirmation>;
