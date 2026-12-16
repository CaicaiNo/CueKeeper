import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AppIdentitySession } from '../dist/app-identity.js';
import { reportV2Check } from '@cuekeeper/shared/contracts-v2';
import { DesktopFault } from '../dist/desktop.js';
import { encodePng } from '../dist/png.js';
import { parseFlowV2 } from '@cuekeeper/shared/flow-v2';
import { Fault, parseSnapshot, parseSurface } from '@cuekeeper/shared/locator';
import { runFlowV2 } from '../dist/run-v2.js';
import { RunLease, isActivationWindow } from '../dist/scope.js';

// Cross-app replay is driven here by a fake desktop driver plus a fake identity
// probe, so launch, focus and dispatch order are asserted without any GUI or
// macOS authorization. Nothing in this file starts a real application.

const safari = 'com.apple.Safari';
const textedit = 'com.apple.TextEdit';
const appPaths = {
  [safari]: '/Applications/Safari.app',
  [textedit]: '/Applications/TextEdit.app',
};

const browserScope = { kind: 'window', app: safari, windowKey: 'browser', windowTitle: 'Browser Window' };
const notesScope = { kind: 'window', app: textedit, windowKey: 'notes', windowTitle: 'QA Notes' };
const draftScope = { kind: 'window', app: textedit, windowKey: 'draft', windowTitle: 'QA Draft' };

const inputs = { address: 'https://example.test/pkg', note: 'draft text' };

/** A minimal driver snapshot envelope; each control has a window-unique ref. */
function envelope(windowId, title, fields) {
  return {
    complete: true,
    window: { id: windowId, title },
    tree: {
      role: 'window',
      name: title,
      bounds: { x: 100, y: 100, width: 800, height: 600 },
      children: [
        {
          role: 'scrollarea',
          bounds: { x: 110, y: 120, width: 780, height: 480 },
          children: fields.map(([name, ref], index) => ({
            role: 'textfield',
            name,
            ref_id: ref,
            bounds: { x: 120, y: 150 + index * 60, width: 600, height: 40 },
            states: ['focused'],
          })),
        },
        {
          role: 'button',
          name: 'Continue',
          ref_id: `@${windowId.replace('-', '')}:e9`,
          bounds: { x: 120, y: 500, width: 120, height: 32 },
        },
      ],
    },
  };
}

function windowRecord({ id, app, pid, title, fields }) {
  return { id, app, pid, title, data: envelope(id, title, fields) };
}

const initialWindows = () => [
  windowRecord({ id: 'w-21', app: textedit, pid: 601, title: 'QA Notes', fields: [['notes', '@w21:e1']] }),
  windowRecord({ id: 'w-22', app: textedit, pid: 601, title: 'QA Draft', fields: [['draft', '@w22:e1']] }),
  windowRecord({ id: 'w-99', app: 'com.apple.finder', pid: 700, title: 'Finder', fields: [] }),
];

/**
 * One fake desktop plus one fake identity probe sharing the same window and
 * process inventory. `calls` records the driver commands the resolver used.
 */
function fakeWorld(options = {}) {
  const state = {
    windows: options.windows ?? initialWindows(),
    apps: new Map(Object.entries(options.apps ?? {
      [textedit]: [{ pid: 601, startedAt: '601.1', bundleId: textedit, bundlePath: appPaths[textedit] }],
    })),
    focused: options.focused ?? 'w-21',
    calls: [],
    hooks: options.hooks ?? {},
    delivery: options.delivery ?? (() => 'delivered_verified'),
    menu: options.menu,
  };
  const byId = id => state.windows.find(window => window.id === id);
  const instanceOf = pid => [...state.apps.values()].flat().find(instance => instance.pid === pid);
  const inventoryOf = app => state.windows
    .filter(window => window.app === app)
    .map(window => ({
      id: window.id, title: window.title, processInstance: window.pid,
      ...(window.data?.tree?.bounds === undefined ? {} : { bounds: window.data.tree.bounds }),
      ...(window.role === undefined ? {} : { role: window.role }),
      ...(window.ownerWindowNumber === undefined ? {} : { ownerWindowNumber: window.ownerWindowNumber }),
    }));

  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );

  function delivered(command) {
    const forced = state.delivery(command);
    if (forced === 'delivery_uncertain') throw new DesktopFault('DELIVERY_UNCERTAIN', command, 'delivery_uncertain');
    if (forced === 'not_delivered') throw new DesktopFault('NOT_DELIVERED', command, 'not_delivered');
    return forced;
  }

  const desktop = {
    async snapshotWindow(windowId) {
      state.calls.push(['snapshotWindow', windowId]);
      const fail = state.hooks.snapshotWindow?.(state, windowId);
      if (fail) throw fail;
      const window = byId(windowId);
      if (!window) throw new Fault('WINDOW_NOT_FOUND', 'no such window');
      return parseSnapshot(window.data, { app: '', window: window.title });
    },
    async focusWindow(windowId) {
      state.calls.push(['focusWindow', windowId]);
      state.hooks.beforeFocus?.(state, windowId);
      if (!byId(windowId)) throw new Fault('WINDOW_NOT_FOUND', 'no such window');
      state.focused = windowId;
      state.hooks.afterFocus?.(state, windowId);
    },
    async moveWindow(windowId, x, y) {
      state.calls.push(['moveWindow', windowId, x, y]);
      const window = byId(windowId);
      if (!window) throw new Fault('WINDOW_NOT_FOUND', 'no such window');
      const bounds = window.data.tree.bounds;
      if (!bounds) throw new Fault('WINDOW_POSITION', 'no window bounds');
      window.data.tree.bounds = { ...bounds, x, y };
      return delivered('moveWindow');
    },
    async focusedWindow() {
      const window = byId(state.focused);
      // The real driver's inventory shape (desktop.ts windowList): the
      // process marker is the pid as a number, like listAllWindows below.
      return window ? {
        id: window.id, title: window.title, pid: window.pid, processInstance: window.pid, bundleId: window.app,
        ...(window.role === undefined ? {} : { role: window.role }),
        ...(window.ownerWindowNumber === undefined ? {} : { ownerWindowNumber: window.ownerWindowNumber }),
        isFocused: window.id === state.focused,
      } : undefined;
    },
    async listAllWindows() {
      return state.windows.map(window => ({
        id: window.id, title: window.title, processInstance: window.pid, pid: window.pid,
        app: window.app, bundleId: window.app,
        ...(window.data?.tree?.bounds === undefined ? {} : { bounds: window.data.tree.bounds }),
        isFocused: window.id === state.focused,
        ...(window.minimized === undefined ? {} : { minimized: window.minimized }),
        ...(window.role === undefined ? {} : { role: window.role }),
        ...(window.ownerWindowNumber === undefined ? {} : { ownerWindowNumber: window.ownerWindowNumber }),
      }));
    },
    async listWindows(app) { return inventoryOf(app); },
    async listApps() {
      return [...state.apps.entries()].flatMap(([bundleId, instances]) =>
        instances.map(instance => ({ pid: instance.pid, bundleId })));
    },
    async property(node, property) {
      if (property === 'visible') return true;
      if (property === 'selected') {
        // The real driver reads AXSelected live off the element a ref names,
        // not off the snapshot's copy, so a hook that selects the item after
        // the snapshot is visible here too.
        if (node.ref === undefined) return undefined;
        for (const window of state.windows) {
          const raw = window.data?.tree === undefined
            ? undefined
            : dataNode(window.data.tree, node.ref);
          if (raw !== undefined) return (raw.states ?? []).includes('selected');
        }
        return undefined;
      }
      return node[property] ?? node.value ?? node.name ?? '';
    },
    async click(ref, options = {}) {
      state.calls.push(['click', ref]);
      const fail = state.hooks.click?.(state, ref, options);
      if (fail) throw fail;
      return delivered('click');
    },
    async clickPoint(_snapshot, _target, point, { count = 1 } = {}) {
      // The real driver refuses physical coordinate input without --headed,
      // before it posts any event.
      if (!options.headed) {
        throw new Fault('HEADED_REQUIRED', 'Physical coordinate input requires --headed');
      }
      state.calls.push(['clickPoint', point, count]);
      const fail = state.hooks.clickPoint?.(state, point, count);
      if (fail) throw fail;
      return delivered('click');
    },
    async hitTestPoint(snapshot, point) {
      const window = byId(snapshot.windowId);
      if (!window) return undefined;
      const contains = (bounds) =>
        bounds !== undefined && point[0] >= bounds.x && point[0] < bounds.x + bounds.width &&
        point[1] >= bounds.y && point[1] < bounds.y + bounds.height;
      // The system returns the topmost (deepest) control under the point,
      // which is what this tree's innermost containing node stands for.
      const visit = (node, found) => {
        const here = contains(node.bounds) ? node : found;
        return (node.children ?? []).reduce((inner, child) => visit(child, inner), here);
      };
      const hit = visit(window.data.tree, undefined);
      if (hit === undefined) return { inside: false };
      const name = hit.name ?? hit.value;
      return {
        inside: true,
        ...(hit.role ? { role: hit.role } : {}),
        ...(name ? { name } : {}),
      };
    },
    async type(ref, text) {
      state.calls.push(['type', ref, text]);
      state.hooks.beforeType?.(state);
      return delivered('type');
    },
    async typeFocused(text, app, options) {
      state.calls.push(['typeFocused', text, app, options]);
      return delivered('type');
    },
    async clickSemantic(ref) {
      state.calls.push(['clickSemantic', ref]);
      return delivered('click');
    },
    async snapshotSurface(surface, surfaceOptions) {
      state.calls.push(['snapshotSurface', surface, surfaceOptions]);
      if (!state.menu) throw new Fault('NO_SURFACE', 'no menu is open');
      return parseSurface(state.menu);
    },
    async clickScreen(point, clickOptions = {}) {
      if (!options.headed) throw new Fault('HEADED_REQUIRED', 'Physical coordinate input requires --headed');
      state.calls.push(['clickScreen', point, clickOptions.button ?? 'left']);
      return delivered('click');
    },
    async press(combo, snapshot) {
      state.calls.push(['press', combo, snapshot.windowId]);
      return delivered('press');
    },
    async scroll(ref, options) {
      state.calls.push(['scroll', ref, options.direction, options.amount]);
      return delivered('scroll');
    },
    async drag(_snapshot, _target, from, to, options) {
      state.calls.push(['drag', from.ref, to.ref, options.durationMs]);
      return delivered('drag');
    },
    async hoverAt(_snapshot, _target, point, options = {}) {
      state.calls.push(['hoverAt', point, options.travel === true, performance.now()]);
      const fail = state.hooks.hoverAt?.(state, point);
      if (fail) throw fail;
      return delivered('hover');
    },
    async hoverWindowBounds(snapshot) {
      state.calls.push(['hoverWindowBounds', snapshot.windowId]);
      const fail = state.hooks.hoverWindowBounds?.(state);
      if (fail) throw fail;
      const window = byId(snapshot.windowId);
      const bounds = window?.data?.tree?.bounds;
      if (!bounds) throw new Fault('UNSAFE_POINT', 'The hover window has no bounds to place the pointer in');
      return bounds;
    },
    async hoverScreen(point, options = {}) {
      state.calls.push(['hoverScreen', point, options.travel === true, performance.now()]);
      return delivered('hoverScreen');
    },
    async listDisplays() {
      state.calls.push(['listDisplays']);
      return [
        { id: '1', isPrimary: true, bounds: { x: 0, y: 0, width: 1470, height: 956 } },
        { id: '3', isPrimary: false, bounds: { x: 0, y: -1440, width: 2560, height: 1440 } },
      ];
    },
    async focus(ref) {
      state.calls.push(['focus', ref]);
    },
    async writeClipboard(text) {
      state.calls.push(['writeClipboard', text]);
    },
    async readClipboard() { return { type: 'empty' }; },
    async screenshotWindow(windowId) {
      state.calls.push(['screenshotWindow', windowId]);
      return png;
    },
    async screenshot(app, windowId) {
      state.calls.push(['screenshot', app, windowId]);
      return png;
    },
    async snapshot() { throw new Fault('UNSUPPORTED', 'cross-app replay reads windows by ID'); },
    async ensure() { throw new Fault('UNSUPPORTED', 'cross-app replay does not repair'); },
  };

  const probe = {
    async available() { return true; },
    async describe(pid) { return instanceOf(pid); },
    async instances(bundleId) { return [...(state.apps.get(bundleId) ?? [])].map(instance => ({ ...instance, bundlePath: instance.bundlePath ?? appPaths[bundleId] })); },
    async windows() {
      // The native owner inventory lists every CG window of the pid, a sheet
      // window included: the sheet is in the host app's process.
      return state.windows.map(window => ({
        number: Number(window.id.slice(2)), ownerPid: window.pid, title: window.title,
      }));
    },
    async validate() { return undefined; },
    async open(path, activate) {
      state.calls.push(['open', path, activate]);
      state.hooks.afterOpen?.(state, path, activate);
      if (activate) {
        // NSWorkspace activation brings the copy's existing front window forward.
        const app = Object.keys(appPaths).find(bundle => appPaths[bundle] === path);
        const window = state.windows.find(candidate => candidate.app === app);
        if (window) state.focused = window.id;
      }
    },
  };

  return { state, desktop, probe };
}

function identityFactory(world, readBundleId = {}, options = {}) {
  const sessions = new Map();
  const pathToBundle = options.pathToBundle ??
    Object.fromEntries(Object.entries(appPaths).map(([app, path]) => [path, app]));
  const present = options.present ?? (() => true);
  return app => {
    let session = sessions.get(app);
    if (!session) {
      session = new AppIdentitySession(
        { app, window: '', appPath: options.appPath?.(app) ?? appPaths[app] },
        {
          platform: 'darwin',
          probe: world.probe,
          realpath: async path => path,
          stat: async path => ({ isDirectory: () => present(path) }),
          readBundleId: async path => readBundleId[path] ?? pathToBundle[path],
          sleep: async ms => new Promise(resolve => setTimeout(resolve, ms)),
        },
      );
      sessions.set(app, session);
    }
    return session;
  };
}

/** The acceptance flow: two apps, three windows, one ordered replay. */
function crossAppFlow() {
  return parseFlowV2({
    version: 2,
    id: 'cross-app-replay',
    name: 'Cross app replay',
    appPaths,
    inputs: ['address', 'note'],
    steps: [
      { id: 'launch-browser', kind: 'launch_app', scope: { kind: 'app', app: safari }, focusAfter: browserScope },
      {
        id: 'type-address', kind: 'type', scope: browserScope,
        target: { kind: 'element', role: 'textfield', name: 'address' }, input: 'address',
      },
      { id: 'copy-address', kind: 'key', scope: browserScope, key: 'c', modifiers: ['meta'] },
      { id: 'switch-notes', kind: 'activate_app', scope: { kind: 'app', app: textedit }, focusAfter: notesScope },
      {
        id: 'paste-address', kind: 'paste', scope: notesScope,
        target: { kind: 'element', role: 'textfield', name: 'notes' },
        source: { kind: 'copy', stepId: 'copy-address' },
      },
      {
        id: 'type-draft', kind: 'type', scope: draftScope,
        target: { kind: 'element', role: 'textfield', name: 'draft' }, input: 'note',
      },
      {
        id: 'assert-draft', kind: 'assert', scope: draftScope,
        check: { target: { kind: 'window' }, expect: { property: 'exists', equals: true } },
      },
    ],
  });
}

function harness(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'cuekeeper-run-v2-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const world = fakeWorld(options);
  const controller = new AbortController();
  const run = (flow = crossAppFlow(), overrides = {}) => runFlowV2(flow, {
    desktop: world.desktop,
    signal: overrides.signal ?? controller.signal,
    identityFor: identityFactory(world, overrides.readBundleId ?? options.readBundleId,
      overrides.identityOptions ?? options.identityOptions ?? {}),
    leaseDirectory: dir,
    inputs: overrides.inputs ?? inputs,
    ...(overrides.installState === undefined ? {} : { installState: overrides.installState }),
    ...((overrides.launchTimeoutMs ?? options.launchTimeoutMs) === undefined
      ? {} : { launchTimeoutMs: overrides.launchTimeoutMs ?? options.launchTimeoutMs }),
    ...(overrides.checkpoints === undefined ? {} : { checkpoints: overrides.checkpoints }),
    ...(overrides.autoCheckpoint === undefined ? {} : { autoCheckpoint: overrides.autoCheckpoint }),
    ...(overrides.secureInputActive === undefined ? {} : { secureInputActive: overrides.secureInputActive }),
    ...(overrides.systemDialogVisible === undefined ? {} : { systemDialogVisible: overrides.systemDialogVisible }),
    ...(overrides.systemCheckDeps === undefined ? {} : { systemCheckDeps: overrides.systemCheckDeps }),
    ...(overrides.shell === undefined ? {} : { shell: overrides.shell }),
    ...(overrides.baselineDir === undefined ? {} : { baselineDir: overrides.baselineDir }),
    ...(overrides.evidenceDir === undefined ? {} : { evidenceDir: overrides.evidenceDir }),
    ...(overrides.ime === undefined ? {} : { ime: overrides.ime }),
  });
  return { dir, world, controller, run };
}
const callsOf = (world, name) => world.state.calls.filter(call => call[0] === name);
const entry = (report, id) => report.entries.find(item => item.id === id);

test('a v2 shell step runs between desktop steps and reports its exit', async t => {
  const { run } = harness(t);
  const flow = parseFlowV2({
    version: 2, id: 'shell-v2', name: 'Shell between steps',
    steps: [{ id: 'shell-1', kind: 'shell', shell: true, command: 'printf ok' }],
  });
  const report = await run(flow, {
    shell: {
      allowShell: true, allowSudo: false, baseDir: tmpdir(), captureOutput: true,
    },
  });
  assert.equal(report.status, 'passed');
  assert.equal(entry(report, 'shell-1').status, 'passed');
  assert.equal(entry(report, 'shell-1').shell.exitCode, 0);
  assert.equal(reportV2Check.Check(report), true);
});

test('a v2 shell step is blocked without the local allow-shell gate', async t => {
  const { run } = harness(t);
  const flow = parseFlowV2({
    version: 2, id: 'shell-blocked', name: 'Shell blocked',
    steps: [{ id: 'shell-1', kind: 'shell', shell: true, command: 'printf no' }],
  });
  const report = await run(flow, {
    shell: { allowShell: false, allowSudo: false, baseDir: tmpdir() },
  });
  assert.equal(report.status, 'blocked');
  assert.equal(entry(report, 'shell-1').code, 'SHELL_NOT_ALLOWED');
  assert.equal(reportV2Check.Check(report), true);
});

test('two apps and three windows replay in order; focus is handed over once per window', async t => {
  const { world, run } = harness(t, {
    hooks: {
      // Launching Safari opens its browser window without taking focus; the
      // declared focusAfter is what brings it forward.
      afterOpen(state, path) {
        if (path === appPaths[textedit]) return;
        assert.equal(path, appPaths[safari]);
        state.apps.set(safari, [{
          pid: 501, startedAt: '501.1', bundleId: safari, bundlePath: appPaths[safari],
        }]);
        state.windows.push(windowRecord({
          id: 'w-11', app: safari, pid: 501, title: 'Browser Window', fields: [['address', '@w11:e1']],
        }));
      },
    },
  });

  const report = await run();

  assert.equal(report.status, 'passed', JSON.stringify(report.entries, null, 2));
  assert.ok(reportV2Check.Check(report));
  assert.deepEqual(report.entries.map(item => [item.id, item.status]), [
    ['launch-browser', 'passed'],
    ['type-address', 'passed'],
    ['copy-address', 'passed'],
    ['switch-notes', 'passed'],
    ['paste-address', 'passed'],
    ['type-draft', 'passed'],
    ['assert-draft', 'passed'],
  ]);
  // Every entry carries the step's declared scope; the hand-offs are explicit.
  for (const step of crossAppFlow().steps) {
    if (step.kind === 'gap') continue;
    assert.deepEqual(entry(report, step.id).scope, step.scope);
  }
  assert.deepEqual(entry(report, 'launch-browser').focusAfter, browserScope);
  assert.deepEqual(entry(report, 'switch-notes').focusAfter, notesScope);

  // Launch is idempotent and path-pinned; the app switch activates TextEdit.
  assert.deepEqual(callsOf(world, 'open'), [
    ['open', appPaths[safari], false],
    ['open', appPaths[textedit], true],
  ]);
  // One focus per window transition; steps in the already-focused window pay none.
  assert.deepEqual(callsOf(world, 'focusWindow').map(call => call[1]), ['w-11', 'w-21', 'w-22']);
  // Dispatch lands on the scope window's own controls, in flow order.
  assert.deepEqual(callsOf(world, 'type').map(call => [call[1], call[2]]), [
    ['@w11:e1', inputs.address],
    ['@w22:e1', inputs.note],
  ]);
  assert.deepEqual(callsOf(world, 'press').map(call => call.slice(1)), [
    ['meta+c', 'w-11'],
    ['meta+v', 'w-21'],
  ]);
  assert.deepEqual(callsOf(world, 'focus').map(call => call[1]), ['@w21:e1']);
  // Reads only ever name a bound window ID.
  assert.ok(callsOf(world, 'snapshotWindow').every(call => ['w-11', 'w-21', 'w-22'].includes(call[1])));
  assert.deepEqual(report.appIdentities, [
    { app: safari, mode: 'bundle_path', status: 'verified' },
    { app: textedit, mode: 'bundle_path', status: 'verified' },
  ]);
});

test('a retitled, moved window keeps its key; a same-titled new window cannot take it', async t => {
  const { world, run } = harness(t, {
    hooks: {
      afterOpen(state) {
        state.apps.set(safari, [{
          pid: 501, startedAt: '501.1', bundleId: safari, bundlePath: appPaths[safari],
        }]);
        state.windows.push(windowRecord({
          id: 'w-11', app: safari, pid: 501, title: 'Browser Window', fields: [['address', '@w11:e1']],
        }));
      },
      afterFocus(state, windowId) {
        if (windowId !== 'w-11' || state.hooks.mutated) return;
        state.hooks.mutated = true;
        // The user retitles and moves the bound window, then a new window
        // appears carrying the recorded title.
        const bound = state.windows.find(window => window.id === 'w-11');
        bound.title = 'Renamed Window';
        bound.data = envelope('w-11', 'Renamed Window', [['address', '@w11:e1']]);
        const bounds = bound.data.tree.bounds;
        bounds.x += 240;
        bounds.y += 80;
        state.windows.push(windowRecord({
          id: 'w-12', app: safari, pid: 501, title: 'Browser Window', fields: [['imposter', '@w12:e1']],
        }));
      },
    },
  });

  const flow = parseFlowV2({
    version: 2,
    id: 'retitled-window',
    name: 'Retitled window',
    appPaths: { [safari]: appPaths[safari] },
    inputs: ['address'],
    steps: [
      { id: 'launch-browser', kind: 'launch_app', scope: { kind: 'app', app: safari }, focusAfter: browserScope },
      {
        id: 'type-address', kind: 'type', scope: browserScope,
        target: { kind: 'element', role: 'textfield', name: 'address' }, input: 'address',
      },
      {
        id: 'assert-title', kind: 'assert', scope: browserScope,
        check: { target: { kind: 'window' }, expect: { property: 'title', equals: 'Renamed Window' } },
      },
    ],
  });
  const report = await run(flow);

  assert.equal(report.status, 'passed', JSON.stringify(report.entries, null, 2));
  // The dispatch used the bound window's control, not the same-titled newcomer.
  assert.deepEqual(callsOf(world, 'type').map(call => [call[1], call[2]]), [['@w11:e1', inputs.address]]);
  assert.equal(callsOf(world, 'snapshotWindow').some(call => call[1] === 'w-12'), false);
  assert.deepEqual(callsOf(world, 'focusWindow').map(call => call[1]), ['w-11']);
});

test('a foreground steal reports the window title, owner and pid', async t => {
  const { world, run } = harness(t);
  const readFocused = world.desktop.focusedWindow.bind(world.desktop);
  let steal = false;
  world.desktop.focusedWindow = async () => steal ? {
    id: 'w-99', title: 'Terminal', pid: 999, appName: 'Terminal', bundleId: 'com.apple.Terminal',
  } : readFocused();
  world.state.hooks.afterFocus = () => { steal = true; };
  const flow = parseFlowV2({
    version: 2, id: 'foreground-steal', name: 'Foreground steal',
    appPaths: { [textedit]: appPaths[textedit] },
    steps: [
      { id: 'activate', kind: 'activate_app', scope: { kind: 'app', app: textedit }, focusAfter: notesScope },
      {
        id: 'click-continue', kind: 'click', scope: notesScope,
        target: { kind: 'element', role: 'button', name: 'Continue' },
      },
    ],
  });
  const report = await run(flow);
  assert.equal(report.status, 'blocked');
  const blocked = entry(report, 'click-continue');
  assert.equal(blocked.code, 'FOCUS_INTERRUPTED');
  assert.match(blocked.message, /"Terminal" \(Terminal, pid 999, w-99\) took the foreground/);
  assert.deepEqual(blocked.focusInterrupted, {
    windowId: 'w-99',
    expectedWindowId: 'w-21',
    title: 'Terminal',
    app: 'Terminal',
    bundleId: 'com.apple.Terminal',
    pid: 999,
    waitedMs: blocked.focusInterrupted.waitedMs,
  });
  assert.ok(blocked.focusInterrupted.waitedMs >= 400, 'the different-app grace was observed');
  assert.deepEqual(callsOf(world, 'click'), []);
  assert.ok(reportV2Check.Check(report));
});

test('two windows with the recorded title are told apart by what they hold', async t => {
  const windows = [
    windowRecord({ id: 'w-21', app: textedit, pid: 601, title: 'QA Notes', fields: [['notes', '@w21:e1']] }),
    windowRecord({ id: 'w-23', app: textedit, pid: 601, title: 'QA Notes', fields: [['other', '@w23:e1']] }),
  ];
  const { world, run } = harness(t, { windows });
  const flow = parseFlowV2({
    version: 2,
    id: 'same-title',
    name: 'Same title',
    appPaths: { [textedit]: appPaths[textedit] },
    steps: [
      { id: 'switch-notes', kind: 'activate_app', scope: { kind: 'app', app: textedit }, focusAfter: notesScope },
      {
        id: 'type-note', kind: 'type', scope: notesScope,
        target: { kind: 'element', role: 'textfield', name: 'notes' }, text: 'hello',
      },
    ],
  });

  const report = await run(flow);

  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.equal(entry(report, 'switch-notes').status, 'passed');
  assert.deepEqual(entry(report, 'switch-notes').focusAfter, { kind: 'app', app: textedit });
  // The window that holds the recorded field is the one that took the input.
  assert.deepEqual(callsOf(world, 'type').map(call => [call[1], call[2]]), [['@w21:e1', 'hello']]);
  assert.equal(callsOf(world, 'focusWindow').some(call => call[1] === 'w-23'), false);
  // Both windows are read and compared, but the newcomer is never typed into.
  assert.equal(callsOf(world, 'snapshotWindow').some(call => call[1] === 'w-23'), true);
  assert.match(entry(report, 'type-note').message, /more than one window was titled "QA Notes", so the step ran in the one that held its target/);
  const identity = entry(report, 'type-note').windowIdentity;
  assert.equal(identity?.recordedTitle, 'QA Notes');
  assert.equal(identity?.selectedWindowId, 'w-21');
  assert.equal(identity?.selectedBy, 'target');
  assert.deepEqual(identity?.candidates.map(candidate => candidate.windowId), ['w-21', 'w-23']);
});

test('a matching state check leaves element addressing in charge of an ambiguous window', async t => {
  // A machine fact and a window fact in one run: the file check proves the
  // export exists, and the type step must still pick the window that holds the
  // recorded field instead of the same-titled twin.
  const twin = windowRecord({
    id: 'w-23', app: textedit, pid: 601, title: 'QA Notes', fields: [['other', '@w23:e1']],
  });
  const { world, run } = harness(t, { windows: [...initialWindows(), twin] });
  const flow = parseFlowV2({
    version: 2, id: 'state-check-then-element', name: 'State check then element',
    appPaths: { [textedit]: appPaths[textedit] },
    steps: [
      {
        id: 'export-exists', kind: 'assert',
        scope: { kind: 'file', path: '/tmp/report.pdf' },
        check: { kind: 'file_exists', equals: true },
      },
      {
        id: 'type-note', kind: 'type', scope: notesScope,
        target: { kind: 'element', role: 'textfield', name: 'notes' }, text: 'hello',
      },
    ],
  });

  const report = await run(flow, { systemCheckDeps: { stat: async () => ({ isFile: () => true }) } });

  assert.equal(report.status, 'passed', JSON.stringify(report.entries, null, 2));
  // The state check reports the observed machine fact, never a bare pass.
  assert.deepEqual(entry(report, 'export-exists').stateCheck,
    { kind: 'file_exists', expected: true, actual: true });
  // Element addressing still decided which window ran the step, and only that
  // window received the input.
  assert.deepEqual(callsOf(world, 'type').map(call => [call[1], call[2]]), [['@w21:e1', 'hello']]);
  assert.equal(callsOf(world, 'focusWindow').some(call => call[1] === 'w-23'), false);
  assert.equal(callsOf(world, 'snapshotWindow').some(call => call[1] === 'w-23'), true);
  assert.match(entry(report, 'type-note').message, /the one that held its target/);
});

test('a state check that already matched is not skipped when element addressing fails', async t => {
  // Neither same-titled window addresses the recorded field, so the step cannot
  // prove its window and must not type into a guess. The file check that already
  // ran keeps its real observation; only the later step is skipped.
  const twin = windowRecord({
    id: 'w-23', app: textedit, pid: 601, title: 'QA Notes', fields: [['other', '@w23:e1']],
  });
  const { world, run } = harness(t, { windows: [...initialWindows(), twin] });
  const flow = parseFlowV2({
    version: 2, id: 'element-missing-after-check', name: 'Element missing after check',
    appPaths: { [textedit]: appPaths[textedit] },
    steps: [
      {
        id: 'export-exists', kind: 'assert',
        scope: { kind: 'file', path: '/tmp/report.pdf' },
        check: { kind: 'file_exists', equals: true },
      },
      {
        id: 'type-ghost', kind: 'type', scope: notesScope,
        target: { kind: 'element', role: 'textfield', name: 'ghost' }, text: 'nope',
      },
      {
        id: 'second-check', kind: 'assert',
        scope: { kind: 'file', path: '/tmp/never-checked.pdf' },
        check: { kind: 'file_exists', equals: true },
      },
    ],
  });

  const report = await run(flow, { systemCheckDeps: { stat: async () => ({ isFile: () => true }) } });

  assert.equal(report.status, 'blocked', JSON.stringify(report.entries, null, 2));
  // The state check that ran keeps its observation and is not relabelled.
  assert.equal(entry(report, 'export-exists').status, 'passed');
  assert.deepEqual(entry(report, 'export-exists').stateCheck,
    { kind: 'file_exists', expected: true, actual: true });
  // The element step could not prove its window and sent no input.
  assert.equal(entry(report, 'type-ghost').status, 'blocked');
  assert.equal(entry(report, 'type-ghost').code, 'AMBIGUOUS_TARGET');
  assert.deepEqual(callsOf(world, 'type'), []);
  assert.deepEqual(callsOf(world, 'press'), []);
  // The step after the failure is skipped without inventing a machine fact.
  assert.equal(entry(report, 'second-check').status, 'skipped');
  assert.equal(entry(report, 'second-check').stateCheck, undefined);
});

test('a restarted process stops the run instead of rebinding', async t => {
  const { world, run } = harness(t, {
    hooks: {
      afterOpen(state) {
        state.apps.set(safari, [{
          pid: 501, startedAt: '501.1', bundleId: safari, bundlePath: appPaths[safari],
        }]);
        state.windows.push(windowRecord({
          id: 'w-11', app: safari, pid: 501, title: 'Browser Window', fields: [['address', '@w11:e1']],
        }));
      },
      beforeType(state) {
        // Safari quits after the first input; a new copy is not this run's instance.
        state.apps.delete(safari);
      },
    },
  });

  const report = await run();

  assert.equal(report.status, 'blocked');
  assert.equal(entry(report, 'type-address').status, 'passed');
  assert.equal(entry(report, 'copy-address').status, 'blocked');
  assert.equal(entry(report, 'copy-address').code, 'APP_AMBIGUOUS');
  assert.equal(entry(report, 'switch-notes').status, 'skipped');
  assert.deepEqual(callsOf(world, 'open').length, 1, 'the run never launches a replacement copy');
  assert.deepEqual(callsOf(world, 'press'), []);
  assert.deepEqual(report.appIdentities, [
    { app: safari, mode: 'bundle_path', status: 'blocked', code: 'APP_AMBIGUOUS', reason: 'instance_changed', entryId: 'copy-address' },
    { app: textedit, mode: 'bundle_path', status: 'blocked', code: 'APP_UNVERIFIED', reason: 'not_reached' },
  ]);
});

test('a recorded title that belongs to another copy blocks before any desktop call', async t => {
  const { dir, world, run } = harness(t, {
    readBundleId: { [appPaths[safari]]: 'com.apple.SafariBeta' },
  });

  const report = await run();

  assert.equal(report.status, 'blocked');
  assert.ok(report.entries.every(item => item.status === 'blocked' && item.code === 'APP_PATH_INVALID'));
  assert.deepEqual(report.appIdentities, [
    { app: safari, mode: 'bundle_path', status: 'blocked', code: 'APP_PATH_INVALID', reason: 'bundle_id_mismatch' },
    { app: textedit, mode: 'bundle_path', status: 'blocked', code: 'APP_UNVERIFIED', reason: 'not_reached' },
  ]);
  assert.deepEqual(world.state.calls, [], 'no launch, focus or snapshot before the identity is proven');
  assert.equal(existsSync(join(dir, 'run.lock')), false, 'no lease is taken for a blocked preflight');
});

test('a launch that never produces the pinned instance reports LAUNCH_TIMEOUT', async t => {
  const { world, run } = harness(t, { launchTimeoutMs: 250 });

  const report = await run();

  assert.equal(report.status, 'blocked');
  assert.equal(entry(report, 'launch-browser').status, 'blocked');
  assert.equal(entry(report, 'launch-browser').code, 'LAUNCH_TIMEOUT');
  assert.equal(entry(report, 'type-address').status, 'skipped');
  assert.deepEqual(callsOf(world, 'focusWindow'), []);
  assert.deepEqual(callsOf(world, 'type'), []);
});

test('a user switch stops the original step without stealing focus back', async t => {
  const { world, run } = harness(t, {
    hooks: {
      afterOpen(state) {
        state.apps.set(safari, [{
          pid: 501, startedAt: '501.1', bundleId: safari, bundlePath: appPaths[safari],
        }]);
        state.windows.push(windowRecord({
          id: 'w-11', app: safari, pid: 501, title: 'Browser Window', fields: [['address', '@w11:e1']],
        }));
      },
      beforeType() {},
    },
  });
  // While the notes window is read for the paste step, the user switches to
  // Finder. The next step must notice before it moves focus or types.
  const pasteSnapshot = world.desktop.snapshotWindow.bind(world.desktop);
  let stolen = false;
  world.desktop.snapshotWindow = async windowId => {
    const snapshot = await pasteSnapshot(windowId);
    if (windowId === 'w-21' && !stolen) {
      stolen = true;
      world.state.focused = 'w-99';
    }
    return snapshot;
  };

  const report = await run();

  assert.equal(report.status, 'blocked');
  assert.equal(entry(report, 'paste-address').status, 'passed');
  assert.equal(entry(report, 'type-draft').status, 'blocked');
  assert.equal(entry(report, 'type-draft').code, 'FOCUS_INTERRUPTED');
  assert.equal(entry(report, 'assert-draft').status, 'skipped');
  assert.deepEqual(callsOf(world, 'focusWindow').map(call => call[1]), ['w-11', 'w-21'],
    'the run never focuses the draft window after the switch');
  assert.deepEqual(callsOf(world, 'type').map(call => call[1]), ['@w11:e1'],
    'the intercepted step dispatched nothing');
});

test('an uncertain delivery stops the run and is never retried', async t => {
  const { world, run } = harness(t, {
    delivery: command => (command === 'type' ? 'delivery_uncertain' : 'delivered_verified'),
    hooks: {
      afterOpen(state) {
        state.apps.set(safari, [{
          pid: 501, startedAt: '501.1', bundleId: safari, bundlePath: appPaths[safari],
        }]);
        state.windows.push(windowRecord({
          id: 'w-11', app: safari, pid: 501, title: 'Browser Window', fields: [['address', '@w11:e1']],
        }));
      },
    },
  });

  const report = await run();

  assert.equal(report.status, 'blocked');
  assert.equal(entry(report, 'type-address').status, 'blocked');
  assert.equal(entry(report, 'type-address').code, 'DELIVERY_UNCERTAIN');
  assert.equal(entry(report, 'type-address').delivery, 'delivery_uncertain');
  assert.equal(entry(report, 'copy-address').status, 'skipped');
  assert.equal(callsOf(world, 'type').length, 1, 'an uncertain input is not repeated');
  assert.deepEqual(callsOf(world, 'press'), []);
});

test('a failed assertion sends no later step', async t => {
  const { world, run } = harness(t, {
    hooks: {
      afterOpen(state) {
        state.apps.set(safari, [{
          pid: 501, startedAt: '501.1', bundleId: safari, bundlePath: appPaths[safari],
        }]);
        state.windows.push(windowRecord({
          id: 'w-11', app: safari, pid: 501, title: 'Browser Window', fields: [['address', '@w11:e1']],
        }));
      },
    },
  });
  const base = crossAppFlow();
  const steps = base.steps.slice(0, 3);
  steps.push({
    id: 'assert-title', kind: 'assert', scope: browserScope,
    check: { target: { kind: 'window' }, expect: { property: 'title', equals: 'Wrong Title' } },
  });
  steps.push({ id: 'copy-after', kind: 'key', scope: browserScope, key: 'c', modifiers: ['meta'] });
  const flow = parseFlowV2({ ...base, appPaths: { [safari]: appPaths[safari] }, steps });

  const report = await run(flow);

  assert.equal(report.status, 'failed');
  assert.equal(entry(report, 'assert-title').status, 'failed');
  assert.equal(entry(report, 'assert-title').code, 'ASSERTION_FALSE');
  assert.equal(entry(report, 'copy-after').status, 'skipped');
  // Only the earlier copy step pressed a key; the post-assertion step did not.
  assert.deepEqual(callsOf(world, 'press').map(call => call[1]), ['meta+c']);
});

test('cancelling a live replay releases the foreground lease', async t => {
  const { dir, world, controller, run } = harness(t, {
    hooks: {
      afterOpen(state) {
        state.apps.set(safari, [{
          pid: 501, startedAt: '501.1', bundleId: safari, bundlePath: appPaths[safari],
        }]);
        state.windows.push(windowRecord({
          id: 'w-11', app: safari, pid: 501, title: 'Browser Window', fields: [['address', '@w11:e1']],
        }));
      },
    },
  });
  world.state.delivery = command => {
    if (command === 'type') controller.abort(new Error('Interrupted'));
    return 'delivered_verified';
  };

  await assert.rejects(run(), /Interrupted/);
  assert.equal(existsSync(join(dir, 'run.lock')), false, 'the lease file is removed on cancel');
  // The aborted run is not failed through the generic path: no later step ran.
  assert.deepEqual(callsOf(world, 'press'), []);
});

test('a run cannot take the foreground while another lease is live', async t => {
  const { dir, world, run } = harness(t);
  const holder = new RunLease({ runId: 'other-run', directory: dir });
  await holder.acquire();
  t.after(async () => holder.release());

  const report = await run();

  assert.equal(report.status, 'blocked');
  assert.equal(entry(report, 'launch-browser').code, 'RUN_BUSY');
  assert.ok(report.entries.every(item => item.status === 'blocked'));
  assert.deepEqual(world.state.calls, [], 'a busy lease never touches the desktop');
});

test('an app-scope focusAfter activates the app and the next step consumes it', async t => {
  // Finder owns the foreground; TextEdit is running in the background.
  const { world, run } = harness(t, { focused: 'w-99' });
  const flow = parseFlowV2({
    version: 2, id: 'activate-app', name: 'Activate app',
    appPaths: { [textedit]: appPaths[textedit] },
    steps: [
      {
        id: 'activate', kind: 'activate_app', scope: { kind: 'app', app: textedit },
        focusAfter: { kind: 'app', app: textedit },
      },
      {
        id: 'type-note', kind: 'type', scope: notesScope,
        target: { kind: 'element', role: 'textfield', name: 'notes' }, text: 'typed',
      },
    ],
  });

  const report = await run(flow);

  assert.equal(report.status, 'passed', JSON.stringify(report.entries, null, 2));
  assert.deepEqual(entry(report, 'activate').focusAfter, { kind: 'app', app: textedit });
  // Activation uses the helper's exact bundle URL and asks it to activate.
  assert.deepEqual(callsOf(world, 'open'), [['open', appPaths[textedit], true]]);
  // The declared hand-off is consumed: no extra window focus before typing.
  assert.deepEqual(callsOf(world, 'focusWindow'), []);
  assert.deepEqual(callsOf(world, 'type').map(call => [call[1], call[2]]), [['@w21:e1', 'typed']]);
});

test('a window-scope focusAfter with a duplicate title still activates the app', async t => {
  // Two TextEdit windows share the recorded title, so no single window can be
  // proved. Activating the app is still well defined, exactly like `open -a`.
  const twin = windowRecord({
    id: 'w-23', app: textedit, pid: 601, title: 'QA Notes', fields: [['notes2', '@w23:e1']],
  });
  const { world, run } = harness(t, { focused: 'w-99', windows: [...initialWindows(), twin] });
  const flow = parseFlowV2({
    version: 2, id: 'activate-twin', name: 'Activate twin',
    appPaths: { [textedit]: appPaths[textedit] },
    steps: [{
      id: 'activate', kind: 'activate_app', scope: { kind: 'app', app: textedit },
      focusAfter: { kind: 'window', app: textedit, windowKey: 'notes', windowTitle: 'QA Notes' },
    }],
  });

  const report = await run(flow);

  assert.equal(report.status, 'passed', JSON.stringify(report.entries, null, 2));
  assert.deepEqual(entry(report, 'activate').focusAfter, { kind: 'app', app: textedit });
  assert.match(entry(report, 'activate').message, /more than one window/);
  assert.deepEqual(callsOf(world, 'open'), [['open', appPaths[textedit], true]]);
});

test('a focus timeout still brings the app forward for activate_app', async t => {
  // `open -a`-style hand-off: the app is what matters, a slow focus command is
  // not a reason to stop the whole replay.
  const { world, run } = harness(t, {
    hooks: { beforeFocus: () => { throw new Fault('TIMEOUT', 'focus-window timed out'); } },
  });
  const flow = parseFlowV2({
    version: 2, id: 'focus-timeout', name: 'Focus timeout',
    appPaths: { [textedit]: appPaths[textedit] },
    steps: [{
      id: 'activate', kind: 'activate_app', scope: { kind: 'app', app: textedit },
      focusAfter: { kind: 'window', app: textedit, windowKey: 'notes', windowTitle: 'QA Notes' },
    }],
  });

  const report = await run(flow);

  assert.equal(report.status, 'passed', JSON.stringify(report.entries, null, 2));
  assert.deepEqual(entry(report, 'activate').focusAfter, { kind: 'app', app: textedit });
  assert.match(entry(report, 'activate').message, /could not focus/);
  assert.deepEqual(callsOf(world, 'open'), [['open', appPaths[textedit], true]]);
});

test('a 64px auxiliary window never stands in for an app activation', () => {
  const bounds = { x: 0, y: 456, width: 64, height: 64 };
  assert.equal(isActivationWindow({ id: 'w-aux', title: '', bounds }), false);
  assert.equal(isActivationWindow({ id: 'w-real', title: '', bounds: { ...bounds, width: 900 } }), true);
  assert.equal(isActivationWindow({ id: 'w-titled', title: '下载', bounds }), true);
  assert.equal(isActivationWindow({ id: 'w-min', title: '下载', minimized: true, bounds }), false);
});

test('an activate step opens the app when its recorded window is gone', async t => {
  // The window the flow was recorded in can be closed by replay time. An
  // activate step means "open the app", as `open -a` does, so the missing
  // window must not stop the replay.
  const { world, run } = harness(t, {
    windows: [
      windowRecord({ id: 'w-31', app: safari, pid: 510, title: 'Start Page', fields: [] }),
      windowRecord({ id: 'w-32', app: safari, pid: 510, title: 'Example', fields: [] }),
    ],
    apps: {
      [safari]: [{ pid: 510, startedAt: '510.1', bundleId: safari, bundlePath: appPaths[safari] }],
    },
    focused: 'w-31',
  });
  const flow = parseFlowV2({
    version: 2, id: 'window-gone', name: 'Window gone',
    appPaths: { [safari]: appPaths[safari] },
    steps: [{
      id: 'activate', kind: 'activate_app', scope: { kind: 'app', app: safari },
      focusAfter: { kind: 'window', app: safari, windowKey: 'client', windowTitle: 'client' },
    }],
  });

  const report = await run(flow);

  assert.equal(report.status, 'passed', JSON.stringify(report.entries, null, 2));
  assert.deepEqual(entry(report, 'activate').focusAfter, { kind: 'app', app: safari });
  assert.match(entry(report, 'activate').message, /was gone/);
  assert.deepEqual(callsOf(world, 'open'), [['open', appPaths[safari], true]]);
});

test('an app-scoped window assertion can prove an app is not running', async t => {
  const absent = parseFlowV2({
    version: 2, id: 'app-absent', name: 'App absent',
    appPaths: { [textedit]: appPaths[textedit] },
    steps: [{
      id: 'assert-absent', kind: 'assert', scope: { kind: 'app', app: textedit },
      check: { target: { kind: 'window' }, expect: { property: 'exists', equals: false } },
    }],
  });
  const idle = harness(t, { apps: {}, windows: [] });

  const report = await idle.run(absent);

  assert.equal(report.status, 'passed');
  assert.equal(entry(report, 'assert-absent').status, 'passed');
  // An app the run only had to observe as absent is not reported as a failed
  // identity, and nothing was launched, focused or read from the driver.
  assert.equal(report.appIdentities, undefined);
  assert.deepEqual(idle.world.state.calls, []);
});

test('P2 refuses raw coordinates, undeclared stages and missing input values', async t => {
  // A recorded pointer path inside a drag has no window-bound meaning.
  const drag = parseFlowV2({
    version: 2,
    id: 'drag-path',
    name: 'Drag path',
    appPaths: { [textedit]: appPaths[textedit] },
    steps: [{
      id: 'drag-note', kind: 'drag', scope: notesScope,
      from: { kind: 'element', role: 'textfield', name: 'notes' },
      to: { kind: 'element', role: 'button', name: 'Continue' },
      durationMs: 30,
      path: [[200, 200], [260, 240]],
    }],
  });
  const dragRun = harness(t);
  const dragReport = await dragRun.run(drag);
  assert.equal(entry(dragReport, 'drag-note').code, 'UNSAFE_POINT');
  assert.deepEqual(dragRun.world.state.calls, [], 'no snapshot, focus or gesture for a raw path');

  // A system surface belongs to HAOC-116; replay does not guess its position.
  const surface = parseFlowV2({
    version: 2, id: 'open-dock', name: 'Open dock',
    steps: [{ id: 'open-dock', kind: 'open_system_surface', scope: { kind: 'surface', surface: 'dock' } }],
  });
  const surfaceReport = await harness(t).run(surface);
  assert.equal(entry(surfaceReport, 'open-dock').code, 'SURFACE_UNSUPPORTED');

  // An app that is not running is never launched by an activate step.
  const activate = parseFlowV2({
    version: 2, id: 'activate-only', name: 'Activate only',
    appPaths: { [textedit]: appPaths[textedit] },
    steps: [{ id: 'switch-notes', kind: 'activate_app', scope: { kind: 'app', app: textedit } }],
  });
  const idle = harness(t, { apps: {} });
  const activateReport = await idle.run(activate);
  assert.equal(entry(activateReport, 'switch-notes').code, 'APP_NOT_FOUND');
  assert.deepEqual(callsOf(idle.world, 'open'), []);

  // A named input with no runtime value stops before the window is touched.
  const type = parseFlowV2({
    version: 2, id: 'missing-input', name: 'Missing input',
    appPaths: { [textedit]: appPaths[textedit] }, inputs: ['note'],
    steps: [{
      id: 'type-note', kind: 'type', scope: notesScope,
      target: { kind: 'element', role: 'textfield', name: 'notes' }, input: 'note',
    }],
  });
  const missing = harness(t);
  const missingReport = await missing.run(type, { inputs: {} });
  assert.equal(entry(missingReport, 'type-note').code, 'INPUT_MISSING');
  assert.deepEqual(callsOf(missing.world, 'type'), []);
  assert.deepEqual(callsOf(missing.world, 'focusWindow'), []);
});

/** A window step, a secure input checkpoint, then a later window step. */
function checkpointFlow(timeoutMs = 120_000, reason = 'secure_input') {
  return parseFlowV2({
    version: 2,
    id: 'secure-install',
    name: 'Secure install',
    appPaths: { [textedit]: appPaths[textedit] },
    inputs: ['note'],
    steps: [
      { id: 'launch', kind: 'launch_app', scope: { kind: 'app', app: textedit }, focusAfter: notesScope },
      {
        id: 'install', kind: 'click', scope: notesScope,
        target: { kind: 'element', role: 'button', name: 'Continue' },
      },
      {
        id: 'auth', kind: 'manual_checkpoint', scope: notesScope, triggerStepId: 'install',
        reason,
        resume: { scope: notesScope, check: { kind: 'window_exists', equals: true } },
        timeoutMs,
      },
      {
        id: 'type-note', kind: 'type', scope: notesScope,
        target: { kind: 'element', role: 'textfield', name: 'notes' }, input: 'note',
      },
    ],
  });
}

/** A channel and probe pair that models the operator finishing the auth dialog. */
function operator() {
  const state = { secure: false, announced: 0, confirmed: 0, cancelled: 0 };
  const channel = {
    async announce() { state.announced += 1; state.secure = true; },
    async confirm() { state.confirmed += 1; state.secure = false; return 'continue'; },
  };
  return { state, channel, secureInputActive: async () => state.secure };
}

test('a checkpoint pauses, the operator confirms, and later steps run', async t => {
  const world = harness(t);
  const person = operator();
  const report = await world.run(checkpointFlow(), {
    checkpoints: person.channel,
    secureInputActive: person.secureInputActive,
  });
  assert.equal(report.status, 'passed');
  assert.deepEqual(report.entries.map(item => [item.id, item.status]), [
    ['launch', 'passed'], ['install', 'passed'], ['auth', 'passed'], ['type-note', 'passed'],
  ]);
  assert.deepEqual(entry(report, 'auth').checkpoint, {
    reason: 'secure_input', triggerStepId: 'install', timeoutMs: 120_000, confirmedBy: 'operator',
  });
  assert.equal(person.state.announced, 1);
  assert.equal(person.state.confirmed, 1);
  // The operator's work never becomes a recorded input: only the flow's own
  // parameter is typed after the hand-off.
  assert.deepEqual(callsOf(world.world, 'type'), [['type', '@w21:e1', 'draft text']]);
  assert.ok(reportV2Check.Check(report));
});

test('system dialog replay observes the trigger, waits for dismissal, then sends later input', async t => {
  const world = harness(t);
  let dismissed = false;
  const report = await world.run(checkpointFlow(120_000, 'system_dialog'), {
    checkpoints: {
      async announce(request) {
        assert.equal(request.reason, 'system_dialog');
      },
      async confirm() {
        assert.deepEqual(callsOf(world.world, 'click'), [['click', '@w21:e9']]);
        assert.deepEqual(callsOf(world.world, 'type'), []);
        dismissed = true;
        return 'continue';
      },
    },
    secureInputActive: async () => false,
    systemDialogVisible: async () => !dismissed && callsOf(world.world, 'click').length > 0,
  });
  assert.equal(report.status, 'passed');
  assert.deepEqual(entry(report, 'auth').checkpoint, {
    reason: 'system_dialog', triggerStepId: 'install', timeoutMs: 120_000, confirmedBy: 'operator',
  });
  assert.deepEqual(callsOf(world.world, 'type'), [['type', '@w21:e1', 'draft text']]);
  assert.ok(reportV2Check.Check(report));
});

test('a pre-existing system dialog prevents the trigger from sending input', async t => {
  const world = harness(t);
  const report = await world.run(checkpointFlow(120_000, 'system_dialog'), {
    checkpoints: operator().channel,
    secureInputActive: async () => false,
    systemDialogVisible: async () => true,
  });
  assert.equal(entry(report, 'install').code, 'SYSTEM_DIALOG_VISIBLE');
  assert.equal(entry(report, 'auth').status, 'skipped');
  assert.deepEqual(callsOf(world.world, 'click'), []);
});

test('a cancelled checkpoint blocks and sends no later step', async t => {
  const world = harness(t);
  let secure = false;
  const report = await world.run(checkpointFlow(), {
    checkpoints: {
      async announce() { secure = true; },
      async confirm() { return 'cancel'; },
    },
    secureInputActive: async () => secure,
  });
  assert.equal(report.status, 'blocked');
  assert.equal(entry(report, 'auth').status, 'blocked');
  assert.equal(entry(report, 'auth').code, 'MANUAL_CHECKPOINT_CANCELLED');
  assert.deepEqual(entry(report, 'auth').checkpoint, {
    reason: 'secure_input', triggerStepId: 'install', timeoutMs: 120_000,
  });
  assert.equal(entry(report, 'type-note').status, 'skipped');
  assert.deepEqual(callsOf(world.world, 'type'), []);
});

test('an automatic secure checkpoint runs without an operator channel', async t => {
  const world = harness(t);
  let automatic = 0;
  const report = await world.run(checkpointFlow(), {
    autoCheckpoint: async request => {
      automatic += 1;
      assert.equal(request.reason, 'secure_input');
      assert.equal(request.triggerStepId, 'install');
    },
    secureInputActive: async () => false,
  });
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.equal(automatic, 1);
  assert.deepEqual(entry(report, 'auth').checkpoint, {
    reason: 'secure_input', triggerStepId: 'install', timeoutMs: 20_000, confirmedBy: 'auto',
  });
  assert.deepEqual(callsOf(world.world, 'type'), [['type', '@w21:e1', 'draft text']]);
  assert.ok(reportV2Check.Check(report));
});

test('an automatic secure checkpoint does not fill when the recording dismisses the dialog', async t => {
  const world = harness(t);
  let automatic = 0;
  const flow = checkpointFlow();
  // The operator's recorded answer to the prompt was Close, not a password.
  flow.steps[3] = {
    id: 'close-auth', kind: 'click', scope: notesScope,
    target: { kind: 'element', role: 'button', name: '关闭' },
  };
  const report = await world.run(flow, {
    autoCheckpoint: async () => { automatic += 1; },
    secureInputActive: async () => false,
  });
  assert.equal(report.status, 'blocked');
  assert.equal(entry(report, 'auth').code, 'SECURE_INPUT_CANCELLED');
  assert.equal(entry(report, 'close-auth').status, 'skipped');
  assert.equal(automatic, 0, 'the saved password was never submitted');
  assert.equal(callsOf(world.world, 'click').length, 1, 'only the trigger click ran');
});

test('a recorded secure cancel point clicks the authorization dialog and needs no password', async t => {
  const secureDialog = {
    id: 'w-21', app: textedit, pid: 601, title: '安装 aTrust',
    data: {
      complete: true,
      window: { id: 'w-21', title: '安装 aTrust' },
      tree: {
        role: 'window', name: '安装 aTrust', bounds: { x: 100, y: 100, width: 800, height: 600 },
        children: [{
          role: 'textfield', name: '密码', ref_id: '@w21:e1', secure: true,
          bounds: { x: 200, y: 200, width: 300, height: 30 }, states: [],
        }, {
          role: 'button', name: '取消', ref_id: '@w21:e2',
          bounds: { x: 500, y: 300, width: 80, height: 30 }, states: [],
        }],
      },
    },
  };
  const { world, run } = harness(t, { headed: true, windows: [secureDialog], focused: 'w-21' });
  const flow = parseFlowV2({
    version: 2, id: 'secure-cancel', name: 'Secure cancel',
    appPaths: { [textedit]: appPaths[textedit] },
    steps: [{
      id: 'cancel-auth', kind: 'click', scope: notesScope,
      target: { kind: 'point', point: [600, 315] }, secure: true, count: 1,
    }],
  });
  const report = await run(flow, { secureInputActive: async () => true });
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  const passed = entry(report, 'cancel-auth');
  assert.match(passed.message ?? '', /authorization dialog "安装 aTrust" \(w-21\)/);
  assert.match(passed.message ?? '', /no password was read or typed/);
  assert.deepEqual(callsOf(world, 'clickScreen'), [['clickScreen', [600, 315], 'left']]);
  assert.deepEqual(callsOf(world, 'click'), [], 'the dialog was not pressed through the app window');
  assert.deepEqual(callsOf(world, 'type'), [], 'no password or text was typed');
  assert.ok(reportV2Check.Check(report));
});

test('a recorded secure cancel button is clicked inside the authorization dialog', async t => {
  const secureDialog = {
    id: 'w-21', app: textedit, pid: 601, title: '安装 aTrust',
    data: {
      complete: true,
      window: { id: 'w-21', title: '安装 aTrust' },
      tree: {
        role: 'window', name: '安装 aTrust', bounds: { x: 100, y: 100, width: 800, height: 600 },
        children: [{
          role: 'textfield', name: '密码', ref_id: '@w21:e1', secure: true,
          bounds: { x: 200, y: 200, width: 300, height: 30 }, states: [],
        }, {
          role: 'button', name: '取消', ref_id: '@w21:e2',
          bounds: { x: 500, y: 300, width: 80, height: 30 }, states: [],
        }],
      },
    },
  };
  const { world, run } = harness(t, { headed: true, windows: [secureDialog], focused: 'w-21' });
  const flow = parseFlowV2({
    version: 2, id: 'secure-cancel-element', name: 'Secure cancel element',
    appPaths: { [textedit]: appPaths[textedit] },
    steps: [{
      id: 'cancel-auth', kind: 'click', scope: notesScope,
      target: { kind: 'element', role: 'button', name: '取消' }, secure: true,
    }],
  });
  const report = await run(flow, { secureInputActive: async () => true });
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  const passed = entry(report, 'cancel-auth');
  assert.match(passed.message ?? '', /clicked the secure button "取消" inside authorization dialog/);
  assert.match(passed.message ?? '', /no password was read or typed/);
  assert.deepEqual(callsOf(world, 'click'), [['click', '@w21:e2']]);
  assert.deepEqual(callsOf(world, 'clickScreen'), []);
  assert.ok(reportV2Check.Check(report));
});

test('a secure point without a secure field uses the SecurityAgent window bounds', async t => {
  const dialog = {
    id: 'w-21', app: textedit, pid: 601, title: '',
    data: {
      complete: true, window: { id: 'w-21', title: '' },
      tree: {
        role: 'window', name: '', bounds: { x: 500, y: 200, width: 500, height: 300 },
        children: [{
          role: 'button', name: '取消', ref_id: '@w21:e2',
          bounds: { x: 800, y: 400, width: 80, height: 30 }, states: [],
        }],
      },
    },
  };
  const { world, run } = harness(t, { headed: true, windows: [dialog], focused: 'w-21' });
  // SecurityAgent's Touch ID sheet has no secure text field, but its window
  // bounds and owner still prove where the recorded point belongs.
  world.desktop.listAllWindows = async () => [{
    id: 'w-21', title: '', pid: 601, isFocused: true,
    bundleId: 'com.apple.SecurityAgent', appName: 'SecurityAgent',
    bounds: { x: 500, y: 200, width: 500, height: 300 },
  }];
  const flow = parseFlowV2({
    version: 2, id: 'secure-touch-id', name: 'Secure Touch ID',
    appPaths: { [textedit]: appPaths[textedit] },
    steps: [{
      id: 'cancel-touch-id', kind: 'click', scope: notesScope,
      target: { kind: 'point', point: [824, 374] }, secure: true,
    }],
  });
  const report = await run(flow, { secureInputActive: async () => false });
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.match(entry(report, 'cancel-touch-id').message ?? '', /system dialog .*w-21/);
  assert.deepEqual(callsOf(world, 'clickScreen'), [['clickScreen', [824, 374], 'left']]);
});

test('a secure cancel point falls back to Escape when no dialog can be proved', async t => {
  const window = {
    id: 'w-21', app: textedit, pid: 601, title: 'QA Notes',
    data: {
      complete: true, window: { id: 'w-21', title: 'QA Notes' },
      tree: {
        role: 'window', name: 'QA Notes', bounds: { x: 100, y: 100, width: 800, height: 600 },
        children: [{
          role: 'button', name: '关闭', ref_id: '@w21:e2',
          bounds: { x: 500, y: 300, width: 80, height: 30 }, states: [],
        }],
      },
    },
  };
  const { world, run } = harness(t, { headed: true, windows: [window], focused: 'w-21' });
  const flow = parseFlowV2({
    version: 2, id: 'secure-escape', name: 'Secure escape',
    appPaths: { [textedit]: appPaths[textedit] },
    steps: [{
      id: 'cancel-auth', kind: 'click', scope: notesScope,
      target: { kind: 'point', point: [824, 374] }, secure: true,
    }, {
      id: 'close-installer', kind: 'click', scope: notesScope,
      target: { kind: 'element', role: 'button', name: '关闭' },
    }],
  });
  const report = await run(flow, { secureInputActive: async () => false });
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  const passed = entry(report, 'cancel-auth');
  assert.match(passed.message ?? '', /pressed Escape for the recorded cancel/);
  assert.deepEqual(callsOf(world, 'press'), [['press', 'escape', 'w-21']]);
  assert.deepEqual(callsOf(world, 'clickScreen'), []);
  assert.deepEqual(callsOf(world, 'click'), [['click', '@w21:e2']]);
  assert.ok(reportV2Check.Check(report));
});

test('a secure point outside the authorization dialog is never clicked', async t => {
  const secureDialog = {
    id: 'w-21', app: textedit, pid: 601, title: '安装 aTrust',
    data: {
      complete: true,
      window: { id: 'w-21', title: '安装 aTrust' },
      tree: {
        role: 'window', name: '安装 aTrust', bounds: { x: 100, y: 100, width: 800, height: 600 },
        children: [{
          role: 'textfield', name: '密码', ref_id: '@w21:e1', secure: true,
          bounds: { x: 200, y: 200, width: 300, height: 30 }, states: [],
        }],
      },
    },
  };
  const { world, run } = harness(t, { headed: true, windows: [secureDialog], focused: 'w-21' });
  const flow = parseFlowV2({
    version: 2, id: 'secure-cancel-outside', name: 'Secure cancel outside',
    appPaths: { [textedit]: appPaths[textedit] },
    steps: [{
      id: 'cancel-auth', kind: 'click', scope: notesScope,
      target: { kind: 'point', point: [40, 40] }, secure: true,
    }],
  });
  const report = await run(flow);
  assert.equal(report.status, 'blocked');
  assert.equal(entry(report, 'cancel-auth').code, 'SECURE_INPUT');
  assert.match(entry(report, 'cancel-auth').message, /not inside the authorization dialog/);
  assert.deepEqual(callsOf(world, 'clickScreen'), []);
});

test('a checkpoint without an operator channel blocks before the hand-off', async t => {
  const world = harness(t);
  const report = await world.run(checkpointFlow(), { secureInputActive: async () => false });
  assert.equal(report.status, 'blocked');
  assert.equal(entry(report, 'auth').code, 'MANUAL_CHECKPOINT_REQUIRED');
  assert.equal(entry(report, 'type-note').status, 'skipped');
});

test('an unplanned secure input stops an automatic step before it types', async t => {
  const world = harness(t);
  const flow = parseFlowV2({
    version: 2, id: 'secure-auto', name: 'Secure automatic step',
    appPaths: { [textedit]: appPaths[textedit] }, inputs: ['note'],
    steps: [{
      id: 'type-note', kind: 'type', scope: notesScope,
      target: { kind: 'element', role: 'textfield', name: 'notes' }, input: 'note',
    }],
  });
  const report = await world.run(flow, { secureInputActive: async () => true });
  assert.equal(report.status, 'blocked');
  assert.equal(entry(report, 'type-note').code, 'SECURE_INPUT');
  assert.deepEqual(callsOf(world.world, 'type'), []);
});

// A recorded click whose window tree could not name its element keeps only a
// point. It must stay a step that can be replayed as physical input.
const finderApp = 'com.apple.finder';
const finderPath = '/System/Library/CoreServices/Finder.app';
const installerApp = 'com.apple.installer';
const installerPath = '/System/Library/CoreServices/Installer.app';
const securityAgentApp = 'com.apple.SecurityAgent';
const finderScope = { kind: 'window', app: finderApp, windowKey: 'finder', windowTitle: 'Finder' };

function pointClickFlow(point = [200, 200]) {
  return parseFlowV2({
    version: 2,
    id: 'finder-point-click',
    name: 'Finder package click',
    appPaths: { [finderApp]: finderPath },
    steps: [{
      id: 'open-pkg', kind: 'click', scope: finderScope,
      target: { kind: 'point', point }, count: 2,
    }],
  });
}

function finderWorld(t, extra = {}) {
  return harness(t, {
    apps: { [finderApp]: [{ pid: 700, startedAt: '700.1', bundleId: finderApp, bundlePath: finderPath }] },
    focused: 'w-99',
    readBundleId: { [finderPath]: finderApp },
    ...extra,
  });
}

test('a pressable outline is not pressed for a click on its item label', async t => {
  const window = {
    id: 'w-21', app: textedit, pid: 601, title: 'QA Notes',
    data: {
      complete: true, window: { id: 'w-21', title: 'QA Notes' },
      tree: {
        role: 'window', name: 'QA Notes',
        bounds: { x: 100, y: 100, width: 800, height: 600 },
        children: [{
          role: 'outline', name: '边栏', ref_id: '@w21:o', actions: ['Press'],
          bounds: { x: 100, y: 100, width: 240, height: 500 }, states: [],
          children: [{
            role: 'row', name: '', bounds: { x: 101, y: 300, width: 238, height: 32 },
            states: [], children: [{
              role: 'cell', name: '', bounds: { x: 111, y: 300, width: 218, height: 32 },
              states: [], children: [{
                role: 'statictext', name: '图片',
                bounds: { x: 146, y: 307, width: 120, height: 18 }, states: [], children: [],
              }],
            }],
          }],
        }],
      },
    },
  };
  const { world, run } = harness(t, { headed: true, windows: [window] });
  const flow = parseFlowV2({
    version: 2, id: 'sidebar-press', name: 'Sidebar press',
    appPaths: { [textedit]: appPaths[textedit] },
    steps: [{
      id: 'click-images', kind: 'click', scope: notesScope,
      target: { kind: 'element', role: 'statictext', name: '图片' },
    }],
  });
  const report = await run(flow);
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.deepEqual(callsOf(world, 'click'), [],
    'the outline container is not a stand-in for the item label');
  assert.deepEqual(callsOf(world, 'clickPoint'), [['clickPoint', [206, 316], 1]]);
});

test('a Finder sidebar click waits for the folder switch before the next click', async t => {
  const tree = (title, names) => ({
    role: 'window', name: title, bounds: { x: 100, y: 100, width: 800, height: 600 },
    children: [{
      role: 'outline', name: '边栏', bounds: { x: 100, y: 100, width: 240, height: 500 },
      states: [], children: names.map(([name, ref, y]) => ({
        role: 'row', name: '', bounds: { x: 101, y, width: 238, height: 32 },
        states: [], children: [{
          role: 'cell', name: '', bounds: { x: 111, y, width: 218, height: 32 },
          states: [], children: [{
            role: 'statictext', name, ref_id: ref,
            bounds: { x: 146, y: y + 7, width: 120, height: 18 }, states: [], children: [],
          }],
        }],
      })),
    }],
  });
  const window = {
    id: 'w-21', app: finderApp, pid: 700, title: 'exports',
    data: {
      complete: true, window: { id: 'w-21', title: 'exports' },
      tree: tree('exports', [['图片', '@w21:e1', 300]]),
    },
  };
  const { world, run } = harness(t, {
    headed: true,
    windows: [window],
    apps: { [finderApp]: [{ pid: 700, startedAt: '700.1', bundleId: finderApp, bundlePath: finderPath }] },
    focused: 'w-21',
    readBundleId: { [finderPath]: finderApp },
    hooks: {
      click(state, ref) {
        if (ref !== '@w21:e1' && ref !== '@w21:e2') return undefined;
        const next = ref === '@w21:e1' ? '图片' : '下载';
        // Finder reports the click before the folder switch repaints.
        setTimeout(() => {
          const current = state.windows.find(entry => entry.id === 'w-21');
          current.title = next;
          current.data.window.title = next;
          current.data.tree = next === '图片'
            ? tree('图片', [['下载', '@w21:e2', 500]])
            : tree('下载', [['图片', '@w21:e1', 300]]);
        }, 400);
        return undefined;
      },
    },
  });
  const flow = parseFlowV2({
    version: 2, id: 'sidebar-settle', name: 'Sidebar settle',
    appPaths: { [finderApp]: finderPath },
    steps: [{
      id: 'click-pictures', kind: 'click', scope: finderScope,
      target: {
        kind: 'element', role: 'statictext', name: '图片',
        path: ['window', 'splitgroup', 'scrollarea', 'outline', 'row', 'cell', 'statictext'],
      },
    }, {
      id: 'click-downloads', kind: 'click', scope: finderScope,
      target: {
        kind: 'element', role: 'statictext', name: '下载',
        path: ['window', 'splitgroup', 'scrollarea', 'outline', 'row', 'cell', 'statictext'],
      },
    }],
  });
  const report = await run(flow);
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.deepEqual(callsOf(world, 'click'), [['click', '@w21:e1'], ['click', '@w21:e2']]);
  assert.equal(callsOf(world, 'snapshotWindow').length >= 2, true);
});

test('a Finder sidebar click that never switches folders blocks instead of passing', async t => {
  const tree = title => ({
    role: 'window', name: title, bounds: { x: 100, y: 100, width: 800, height: 600 },
    children: [{
      role: 'outline', name: '边栏', bounds: { x: 100, y: 100, width: 240, height: 500 },
      states: [], children: [{
        role: 'row', name: '', bounds: { x: 101, y: 300, width: 238, height: 32 },
        states: [], children: [{
          role: 'cell', name: '', bounds: { x: 111, y: 300, width: 218, height: 32 },
          states: [], children: [{
            role: 'statictext', name: '图片', ref_id: '@w21:e1',
            bounds: { x: 146, y: 307, width: 120, height: 18 }, states: [], children: [],
          }],
        }],
      }],
    }],
  });
  const window = {
    id: 'w-21', app: finderApp, pid: 700, title: 'exports',
    data: {
      complete: true, window: { id: 'w-21', title: 'exports' },
      tree: tree('exports'),
    },
  };
  const { world, run } = harness(t, {
    headed: true,
    windows: [window],
    apps: { [finderApp]: [{ pid: 700, startedAt: '700.1', bundleId: finderApp, bundlePath: finderPath }] },
    focused: 'w-21',
    readBundleId: { [finderPath]: finderApp },
  });
  const flow = parseFlowV2({
    version: 2, id: 'sidebar-lost', name: 'Sidebar lost',
    appPaths: { [finderApp]: finderPath },
    steps: [{
      id: 'click-pictures', kind: 'click', scope: finderScope,
      target: {
        kind: 'element', role: 'statictext', name: '图片',
        path: ['window', 'splitgroup', 'scrollarea', 'outline', 'row', 'cell', 'statictext'],
      },
    }],
  });
  const report = await run(flow);
  assert.equal(report.status, 'blocked', JSON.stringify(report.entries));
  assert.equal(entry(report, 'click-pictures').code, 'SIDEBAR_NAVIGATION_UNCONFIRMED');
  assert.deepEqual(callsOf(world, 'click'), [['click', '@w21:e1']]);
});

test('a Finder sidebar click uses the focused window when the title is shared', async t => {
  const sidebarWindow = (id, ref) => ({
    id, app: finderApp, pid: 700, title: '下载',
    data: {
      complete: true, window: { id, title: '下载' },
      tree: {
        role: 'window', name: '下载', bounds: { x: 100, y: 100, width: 800, height: 600 },
        children: [{
          role: 'outline', name: '边栏', bounds: { x: 100, y: 100, width: 240, height: 500 },
          states: [], children: [{
            role: 'row', name: '', bounds: { x: 101, y: 300, width: 238, height: 32 },
            states: [], children: [{
              role: 'cell', name: '', bounds: { x: 111, y: 300, width: 218, height: 32 },
              states: [], children: [{
                role: 'statictext', name: '图片', ref_id: ref, actions: ['Press'],
                bounds: { x: 146, y: 307, width: 120, height: 18 }, states: [], children: [],
              }],
            }],
          }],
        }],
      },
    },
  });
  const { world, run } = harness(t, {
    windows: [sidebarWindow('w-21', '@w21:e1'), sidebarWindow('w-22', '@w22:e1')],
    apps: { [finderApp]: [{ pid: 700, startedAt: '700.1', bundleId: finderApp, bundlePath: finderPath }] },
    focused: 'w-22',
    readBundleId: { [finderPath]: finderApp },
    hooks: {
      click(state, ref) {
        if (ref !== '@w22:e1') return undefined;
        setTimeout(() => {
          const current = state.windows.find(entry => entry.id === 'w-22');
          current.title = '图片';
          current.data.window.title = '图片';
          current.data.tree.name = '图片';
        }, 200);
        return undefined;
      },
    },
  });
  const flow = parseFlowV2({
    version: 2, id: 'sidebar-shared-title', name: 'Sidebar shared title',
    appPaths: { [finderApp]: finderPath },
    steps: [{
      id: 'click-pictures', kind: 'click',
      scope: { kind: 'window', app: finderApp, windowKey: 'finder', windowTitle: '下载' },
      target: {
        kind: 'element', role: 'statictext', name: '图片',
        path: ['window', 'splitgroup', 'scrollarea', 'outline', 'row', 'cell', 'statictext'],
      },
    }],
  });
  const report = await run(flow);
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.deepEqual(callsOf(world, 'click'), [['click', '@w22:e1']]);
  assert.match(entry(report, 'click-pictures').message ?? '', /the focused one/);
});

test('a Finder sidebar point uses the next scope title instead of the coordinate', async t => {
  const tree = title => ({
    role: 'window', name: title, bounds: { x: 100, y: 100, width: 800, height: 600 },
    children: [{
      role: 'splitgroup', name: '', bounds: { x: 100, y: 100, width: 800, height: 600 },
      states: [], children: [{
        role: 'scrollarea', name: '', bounds: { x: 100, y: 100, width: 240, height: 500 },
        states: [], children: [{
          role: 'outline', name: '边栏', bounds: { x: 100, y: 100, width: 240, height: 500 },
          states: [], children: [{
            role: 'row', name: '', bounds: { x: 101, y: 590, width: 238, height: 32 },
            states: [], children: [{
              role: 'cell', name: '', bounds: { x: 111, y: 590, width: 218, height: 32 },
              states: [], children: [{
                role: 'statictext', name: '下载', ref_id: '@w21:e2', actions: ['Press'],
                bounds: { x: 146, y: 597, width: 120, height: 18 }, states: [], children: [],
              }],
            }],
          }],
        }],
      }],
    }],
  });
  const window = {
    id: 'w-21', app: finderApp, pid: 700, title: '图片',
    data: { complete: true, window: { id: 'w-21', title: '图片' }, tree: tree('图片') },
  };
  const { world, run } = harness(t, {
    windows: [window],
    apps: { [finderApp]: [{ pid: 700, startedAt: '700.1', bundleId: finderApp, bundlePath: finderPath }] },
    focused: 'w-21',
    readBundleId: { [finderPath]: finderApp },
    hooks: {
      click(state, ref) {
        if (ref !== '@w21:e2') return undefined;
        setTimeout(() => {
          const current = state.windows.find(entry => entry.id === 'w-21');
          current.title = '下载';
          current.data.window.title = '下载';
          current.data.tree = tree('下载');
        }, 200);
        return undefined;
      },
    },
  });
  const flow = parseFlowV2({
    version: 2, id: 'sidebar-point', name: 'Sidebar point',
    appPaths: { [finderApp]: finderPath },
    steps: [{
      id: 'click-by-point', kind: 'click',
      scope: { kind: 'window', app: finderApp, windowKey: 'finder', windowTitle: '图片' },
      target: { kind: 'point', point: [222, 596] },
    }, {
      id: 'assert-downloads', kind: 'assert',
      scope: { kind: 'window', app: finderApp, windowKey: 'finder', windowTitle: '下载' },
      check: { target: { kind: 'window' }, expect: { property: 'exists', equals: true } },
    }],
  });
  const report = await run(flow);
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.deepEqual(callsOf(world, 'click'), [['click', '@w21:e2']]);
  assert.match(entry(report, 'click-by-point').message ?? '', /Finder sidebar click; used "下载"/);
});

test('a recorded point click replays as physical input only when headed', async t => {
  const plain = finderWorld(t);
  const refused = await plain.run(pointClickFlow());
  assert.equal(entry(refused, 'open-pkg').status, 'failed');
  assert.equal(entry(refused, 'open-pkg').code, 'HEADED_REQUIRED');
  assert.deepEqual(callsOf(plain.world, 'clickPoint'), []);

  const headed = finderWorld(t, { headed: true });
  const report = await headed.run(pointClickFlow());
  assert.equal(report.status, 'passed');
  // The double click keeps its count and its recorded point.
  assert.deepEqual(callsOf(headed.world, 'clickPoint'), [['clickPoint', [200, 200], 2]]);
});

test('a recorded point outside the bound window is refused instead of clicked', async t => {
  const world = finderWorld(t, { headed: true });
  const report = await world.run(pointClickFlow([2000, 2000]));
  assert.equal(entry(report, 'open-pkg').status, 'blocked');
  assert.equal(entry(report, 'open-pkg').code, 'UNSAFE_POINT');
  assert.deepEqual(callsOf(world.world, 'clickPoint'), []);
});

const notesElement = { kind: 'element', role: 'textfield', name: 'notes' };

function hoverFlow(steps) {
  return parseFlowV2({
    version: 2, id: 'hover-replay', name: 'Hover replay', steps,
  });
}

function notesHover(id, extra = {}) {
  return { id, kind: 'hover', scope: notesScope, target: notesElement, durationMs: 0, ...extra };
}

/** No step of a read-only hover may raise, focus or press anything. */
const readOnlyCalls = world => [
  callsOf(world, 'focusWindow'), callsOf(world, 'click'), callsOf(world, 'clickPoint'),
  callsOf(world, 'clickScreen'), callsOf(world, 'clickSemantic'), callsOf(world, 'press'),
];

test('a hover rests on the recorded point, asks for a travel path and sends no input', async t => {
  const { world, run } = harness(t, { headed: true });
  // The pointer rested 60 px left of the field's centre when this was recorded;
  // the field's own centre is exactly what the old replay would have moved to.
  const report = await run(hoverFlow([notesHover('hover-notes', { point: [360, 170] })]));
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));

  const [, point, travel] = callsOf(world, 'hoverAt')[0];
  assert.deepEqual(point, [360, 170]);
  // The path itself is built by the driver adapter from the window it re-reads
  // at delivery time; the runner only asks for a travel hover.
  assert.equal(travel, true);
  // Read-only: no focus, no activation, no click of any kind.
  assert.deepEqual(readOnlyCalls(world), [[], [], [], [], [], []]);
});

test('a hover without a recorded point falls back to the control centre', async t => {
  const { world, run } = harness(t, { headed: true });
  const report = await run(hoverFlow([notesHover('hover-centre')]));
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  const [, point, travel] = callsOf(world, 'hoverAt')[0];
  assert.deepEqual(point, [420, 170]);
  assert.equal(travel, true);
  assert.deepEqual(readOnlyCalls(world), [[], [], [], [], [], []]);
});

test('a hover does not raise its window when another window is in front', async t => {
  const { world, run } = harness(t, { headed: true, focused: 'w-22' });
  const report = await run(hoverFlow([notesHover('hover-notes', { point: [360, 170] })]));
  assert.equal(entry(report, 'hover-notes').code, 'HOVER_NOT_FOREGROUND');
  assert.match(entry(report, 'hover-notes').message, /hover is read-only and does not bring a window forward/);
  assert.deepEqual(callsOf(world, 'hoverAt'), []);
  assert.deepEqual(readOnlyCalls(world), [[], [], [], [], [], []]);
});

test('a hover ignores a declared focusAfter instead of taking focus', async t => {
  const { world, run } = harness(t, { headed: true });
  const report = await run(hoverFlow([notesHover('hover-notes', {
    point: [360, 170], focusAfter: draftScope,
  })]));
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  // A hand-off after the hover would close the tooltip it just opened, and a
  // read-only step never moves focus in the first place.
  assert.equal('focusAfter' in entry(report, 'hover-notes'), false);
  assert.deepEqual(readOnlyCalls(world), [[], [], [], [], [], []]);
});

test('a hover keeps its recorded point when the container has no bounds', async t => {
  // A canvas-like group: addressable by name, but the driver gives it no frame.
  const { world, run } = harness(t, {
    headed: true,
    windows: [{
      id: 'w-21', app: textedit, pid: 601, title: 'QA Notes',
      data: {
        complete: true, window: { id: 'w-21', title: 'QA Notes' },
        tree: {
          role: 'window', name: 'QA Notes', bounds: { x: 100, y: 100, width: 800, height: 600 },
          children: [{ role: 'group', name: 'canvas', states: [] }],
        },
      },
    }],
  });
  const report = await run(hoverFlow([{
    id: 'hover-canvas', kind: 'hover', scope: notesScope,
    target: { kind: 'element', role: 'group', name: 'canvas' },
    durationMs: 0, point: [300, 260],
  }]));
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.deepEqual(callsOf(world, 'hoverAt')[0][1], [300, 260]);
});

test('a hover target with no bounds and no recorded point is unresolved', async t => {
  const { world, run } = harness(t, {
    headed: true,
    windows: [{
      id: 'w-21', app: textedit, pid: 601, title: 'QA Notes',
      data: {
        complete: true, window: { id: 'w-21', title: 'QA Notes' },
        tree: {
          role: 'window', name: 'QA Notes', bounds: { x: 100, y: 100, width: 800, height: 600 },
          children: [{ role: 'group', name: 'canvas', states: [] }],
        },
      },
    }],
  });
  const report = await run(hoverFlow([{
    id: 'hover-canvas', kind: 'hover', scope: notesScope,
    target: { kind: 'element', role: 'group', name: 'canvas' }, durationMs: 0,
  }]));
  assert.equal(entry(report, 'hover-canvas').code, 'HOVER_UNRESOLVED');
  assert.match(entry(report, 'hover-canvas').message, /group "canvas" has no bounds to move to/);
  assert.deepEqual(callsOf(world, 'hoverAt'), []);
});

test('a window move applies its relative delta from the current origin', async t => {
  const { world, run } = harness(t);
  const flow = parseFlowV2({
    version: 2, id: 'window-move', name: 'Window move',
    appPaths: { [textedit]: appPaths[textedit] },
    steps: [{
      id: 'move', kind: 'move_window', scope: notesScope,
      delta: [120, -35], durationMs: 320,
    }],
  });
  const report = await run(flow);
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.deepEqual(callsOf(world, 'moveWindow'), [['moveWindow', 'w-21', 220, 65]]);
  assert.equal(entry(report, 'move').delivery, 'delivered_verified');
});

test('a window move is relative when the window starts elsewhere', async t => {
  const windows = initialWindows();
  windows.find(window => window.id === 'w-21').data.tree.bounds = {
    x: 300, y: 200, width: 800, height: 600,
  };
  const { world, run } = harness(t, { windows });
  const flow = parseFlowV2({
    version: 2, id: 'window-move-relative', name: 'Window move relative',
    appPaths: { [textedit]: appPaths[textedit] },
    steps: [{
      id: 'move', kind: 'move_window', scope: notesScope, delta: [120, -35],
    }],
  });
  const report = await run(flow);
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.deepEqual(callsOf(world, 'moveWindow'), [['moveWindow', 'w-21', 420, 165]],
    'the current origin 300,200 is used, not the recorded start');
});

test('a window move takes the activated window when the recorded title is gone', async t => {
  const { world, run } = finderWorld(t, {
    windows: [
      retitledWindow('w-98', '下载', 'notes.txt'),
      retitledWindow('w-97', '访达', 'README.md'),
    ],
    focused: 'w-97',
  });
  const report = await run(parseFlowV2({
    version: 2, id: 'finder-move', name: 'Finder move',
    appPaths: { [finderApp]: finderPath },
    steps: [{
      id: 'move', kind: 'move_window',
      scope: { kind: 'window', app: finderApp, windowKey: 'finder-move', windowTitle: '应用程序' },
      delta: [63, 0], durationMs: 320,
    }],
  }));
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.deepEqual(callsOf(world, 'moveWindow'), [['moveWindow', 'w-97', 163, 100]],
    'the focused window that activation brought forward is moved by the relative delta');
  assert.deepEqual(entry(report, 'move').windowFallback, {
    reason: 'focused', recordedTitle: '应用程序', actualTitle: '访达', actualWindowId: 'w-97',
  });
  assert.match(entry(report, 'move').message ?? '', /window auto-located: recorded "应用程序" → current "访达" \(focused\)/);
});

test('a window move settles same-titled windows by the activated one', async t => {
  const { world, run } = finderWorld(t, {
    windows: [gitWindow('w-98', 'git'), gitWindow('w-97', 'git')],
    focused: 'w-97',
  });
  const report = await run(parseFlowV2({
    version: 2, id: 'finder-move-same-title', name: 'Finder move same title',
    appPaths: { [finderApp]: finderPath },
    steps: [{
      id: 'move', kind: 'move_window',
      scope: { kind: 'window', app: finderApp, windowKey: 'finder-move', windowTitle: 'git' },
      delta: [10, 20],
    }],
  }));
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.deepEqual(callsOf(world, 'moveWindow'), [['moveWindow', 'w-97', 110, 120]]);
  assert.match(entry(report, 'move').message ?? '', /the focused one/);
});

test('a window move without an activated window does not guess', async t => {
  const { world, run } = finderWorld(t, {
    windows: [
      retitledWindow('w-98', '下载', 'notes.txt'),
      retitledWindow('w-97', '桌面', 'README.md'),
    ],
    focused: undefined,
  });
  const report = await run(parseFlowV2({
    version: 2, id: 'finder-move-unproved', name: 'Finder move unproved',
    appPaths: { [finderApp]: finderPath },
    steps: [{
      id: 'move', kind: 'move_window',
      scope: { kind: 'window', app: finderApp, windowKey: 'finder-move', windowTitle: '应用程序' },
      delta: [63, 0],
    }],
  }));
  const failed = entry(report, 'move');
  assert.equal(failed.code, 'WINDOW_NOT_FOUND');
  assert.match(failed.message, /none is the activated window/);
  assert.deepEqual(callsOf(world, 'moveWindow'), []);
});

test('a recorded hover point outside the moved window follows the resolved control', async t => {
  const { world, run } = harness(t, { headed: true });
  const report = await run(hoverFlow([notesHover('hover-notes', { point: [2000, 2000] })]));
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.deepEqual(callsOf(world, 'hoverAt')[0][1], [420, 170]);
  assert.match(entry(report, 'hover-notes').message, /window moved since the recording/);
});

test('a recorded point outside the control falls back to its centre, still inside the window', async t => {
  const { world, run } = harness(t, { headed: true });
  // Inside the window, but the field now sits elsewhere: the old point proves
  // nothing about this control, so the centre is the safe resting place.
  const report = await run(hoverFlow([notesHover('hover-notes', { point: [150, 500] })]));
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.deepEqual(callsOf(world, 'hoverAt')[0][1], [420, 170]);
});

test('a control-relative hover offset follows the control after a window move', async t => {
  const { world, run } = harness(t, { headed: true });
  const report = await run(hoverFlow([
    notesHover('hover-notes', { point: [2000, 2000], offset: [30, 10] }),
  ]));
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.deepEqual(callsOf(world, 'hoverAt')[0][1], [150, 160],
    'the offset is applied to the resolved control, not the stale absolute point');
});

test('a hover dwells at least 400 ms, and a longer recorded dwell is kept', async t => {
  const { world, run } = harness(t, { headed: true });
  const report = await run(hoverFlow([
    notesHover('hover-short', { point: [360, 170] }),
    notesHover('hover-long', { point: [360, 170], durationMs: 700 }),
    notesHover('hover-tail', { point: [360, 170] }),
  ]));
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));

  const [short, long, tail] = callsOf(world, 'hoverAt');
  // Each start is the previous step's resting moment, so the gap to the next
  // start is that step's dwell plus the next step's own preparation.
  assert.ok(long[3] - short[3] >= 400, `short hover dwelled ${long[3] - short[3]} ms`);
  assert.ok(tail[3] - long[3] >= 700, `long hover dwelled ${tail[3] - long[3]} ms`);
});

const screenHover = (extra = {}) => ({
  id: 'screen-hover', kind: 'hover', scope: { kind: 'screen' },
  point: [238, 397], durationMs: 0, ...extra,
});

test('a screen hover binds no window and only moves the pointer', async t => {
  const { world, run } = harness(t, { headed: true });
  const report = await run(hoverFlow([screenHover()]));
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  const hover = entry(report, 'screen-hover');
  assert.equal(hover.deliveredVia, 'screen_point');
  assert.deepEqual(hover.scope, { kind: 'screen' });
  assert.equal(hover.delivery, 'delivered_unverified');
  assert.match(hover.message, /recorded screen point \(238,397\)/);
  const moves = callsOf(world, 'hoverScreen');
  assert.equal(moves.length, 1);
  assert.deepEqual(moves[0].slice(0, 3), ['hoverScreen', [238, 397], true]);
  // Nothing about a window was read or moved: no binding, no snapshot, no
  // foreground proof, and no input of any kind.
  assert.deepEqual([
    callsOf(world, 'listWindows'), callsOf(world, 'snapshotWindow'), callsOf(world, 'snapshot'),
    ...readOnlyCalls(world), callsOf(world, 'hoverAt'),
  ], [[], [], [], [], [], [], [], [], [], []]);
});

test('an element hover whose window is gone degrades to its recorded point', async t => {
  const { world, run } = harness(t, {
    headed: true,
    windows: initialWindows().filter(window => window.app !== textedit),
  });
  const report = await run(hoverFlow([notesHover('hover-notes', { point: [360, 170] })]));
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  const hover = entry(report, 'hover-notes');
  assert.equal(hover.deliveredVia, 'screen_point');
  assert.equal(hover.delivery, 'delivered_unverified');
  assert.match(hover.message, /HOVER_SCREEN_FALLBACK \(WINDOW_NOT_FOUND/);
  assert.deepEqual(callsOf(world, 'hoverScreen').map(call => call[1]), [[360, 170]]);
  assert.deepEqual(callsOf(world, 'hoverAt'), []);
  assert.deepEqual(readOnlyCalls(world), [[], [], [], [], [], []]);
});

test('an element hover with no point keeps WINDOW_NOT_FOUND and moves nothing', async t => {
  const { world, run } = harness(t, {
    headed: true,
    windows: initialWindows().filter(window => window.app !== textedit),
  });
  const report = await run(hoverFlow([notesHover('hover-notes')]));
  assert.equal(entry(report, 'hover-notes').code, 'WINDOW_NOT_FOUND');
  assert.equal(entry(report, 'hover-notes').deliveredVia, undefined);
  assert.deepEqual(callsOf(world, 'hoverScreen'), []);
  assert.deepEqual(callsOf(world, 'hoverAt'), []);
});

test('two same-titled windows with no front one degrade to the point', async t => {
  const { world, run } = harness(t, {
    headed: true,
    focused: 'w-99',
    windows: [
      windowRecord({ id: 'w-21', app: textedit, pid: 601, title: 'QA Notes', fields: [['notes', '@w21:e1']] }),
      windowRecord({ id: 'w-23', app: textedit, pid: 601, title: 'QA Notes', fields: [['notes', '@w23:e1']] }),
      windowRecord({ id: 'w-99', app: 'com.apple.finder', pid: 700, title: 'Finder', fields: [] }),
    ],
  });
  const report = await run(hoverFlow([notesHover('hover-notes', { point: [360, 170] })]));
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  const hover = entry(report, 'hover-notes');
  assert.equal(hover.deliveredVia, 'screen_point');
  assert.match(hover.message, /HOVER_SCREEN_FALLBACK \(AMBIGUOUS_TARGET/);
  assert.deepEqual(callsOf(world, 'hoverScreen').map(call => call[1]), [[360, 170]]);
});

test('a secure hover target refuses instead of falling back', async t => {
  const { world, run } = harness(t, {
    headed: true,
    windows: [{
      id: 'w-21', app: textedit, pid: 601, title: 'QA Notes',
      data: {
        complete: true, window: { id: 'w-21', title: 'QA Notes' },
        tree: {
          role: 'window', name: 'QA Notes', bounds: { x: 100, y: 100, width: 800, height: 600 },
          children: [{
            role: 'textfield', name: 'notes', ref_id: '@w21:e1',
            bounds: { x: 120, y: 150, width: 600, height: 40 }, states: ['secure'],
          }],
        },
      },
    }],
  });
  const report = await run(hoverFlow([notesHover('hover-notes', { point: [360, 170] })]));
  const hover = entry(report, 'hover-notes');
  assert.equal(hover.code, 'UNSAFE_TARGET');
  assert.equal(hover.deliveredVia, undefined);
  assert.deepEqual(callsOf(world, 'hoverScreen'), []);
  assert.deepEqual(callsOf(world, 'hoverAt'), []);
});

test('a point outside the bound window follows the control, while a lost foreground still stops', async t => {
  const outsideHarness = harness(t, { headed: true });
  const outside = await outsideHarness.run(
    hoverFlow([notesHover('hover-notes', { point: [2000, 2000] })]));
  assert.equal(outside.status, 'passed');
  assert.deepEqual(callsOf(outsideHarness.world, 'hoverAt')[0][1], [420, 170]);

  const background = harness(t, { headed: true, focused: 'w-22' });
  const report = await background.run(hoverFlow([notesHover('hover-notes', { point: [360, 170] })]));
  assert.equal(entry(report, 'hover-notes').code, 'HOVER_NOT_FOREGROUND');
  assert.equal(entry(report, 'hover-notes').deliveredVia, undefined);
  assert.deepEqual(callsOf(background.world, 'hoverScreen'), []);
});

test('a moved window with a missing hover target skips the read-only hover and continues', async t => {
  // The window moved; the recorded control is not in its tree at all. The
  // read-only hover is skipped; the following click still runs.
  const { world, run } = harness(t, {
    headed: true,
    windows: [{
      id: 'w-21', app: textedit, pid: 601, title: 'QA Notes',
      data: {
        complete: true, window: { id: 'w-21', title: 'QA Notes' },
        tree: {
          role: 'window', name: 'QA Notes', bounds: { x: 100, y: 100, width: 800, height: 600 },
          children: [{
            role: 'button', name: 'Continue', ref_id: '@w21:e9',
            bounds: { x: 120, y: 500, width: 120, height: 32 }, states: [],
          }],
        },
      },
    }],
  });
  const report = await run(hoverFlow([
    notesHover('hover-notes', { point: [950, 170] }),
    {
      id: 'click-continue', kind: 'click', scope: notesScope,
      target: { kind: 'element', role: 'button', name: 'Continue' },
    },
  ]));
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  const hover = entry(report, 'hover-notes');
  assert.match(hover.message, /HOVER_SKIPPED/);
  assert.equal(hover.deliveredVia, undefined);
  assert.deepEqual(callsOf(world, 'hoverScreen'), []);
  assert.deepEqual(callsOf(world, 'hoverAt'), []);
  assert.deepEqual(callsOf(world, 'click'), [['click', '@w21:e9']]);
  assert.deepEqual(entry(report, 'click-continue').locator, {
    strategy: 'exact', role: 'button', name: 'Continue',
  });
});

test('a driver fault after the move starts is reported once, never retried or degraded', async t => {
  // The pointer move itself failed after the window and element were proved.
  // Retrying it could move the pointer twice, and degrading it would call a
  // broken desktop a successful screen hover.
  const lost = harness(t, {
    headed: true,
    hooks: { hoverAt: () => new Fault('NOT_FOUND', 'the window vanished during the move') },
  });
  const lostReport = await lost.run(hoverFlow([notesHover('hover-notes', { point: [360, 170] })]));
  assert.equal(entry(lostReport, 'hover-notes').code, 'NOT_FOUND');
  assert.equal(callsOf(lost.world, 'hoverAt').length, 1);
  assert.deepEqual(callsOf(lost.world, 'hoverScreen'), []);

  const uncertain = harness(t, {
    headed: true,
    delivery: command => command === 'hover' ? 'delivery_uncertain' : 'delivered_verified',
  });
  const uncertainReport = await uncertain.run(
    hoverFlow([notesHover('hover-notes', { point: [360, 170] })]));
  assert.equal(entry(uncertainReport, 'hover-notes').code, 'DELIVERY_UNCERTAIN');
  assert.equal(callsOf(uncertain.world, 'hoverAt').length, 1);
  assert.deepEqual(callsOf(uncertain.world, 'hoverScreen'), []);
});


/** One Finder-style window: an item label whose name sits in its value. */
function finderItemsWorld(t, items) {
  return finderWorld(t, {
    windows: [{
      id: 'w-99', app: finderApp, pid: 700, title: 'cuekeeper-demo',
      data: {
        complete: true,
        window: { id: 'w-99', title: 'cuekeeper-demo' },
        tree: {
          role: 'window', name: 'cuekeeper-demo', bounds: { x: 100, y: 100, width: 800, height: 600 },
          children: [{ role: 'outline', bounds: { x: 110, y: 130, width: 780, height: 500 }, children: items }],
        },
      },
    }],
  });
}

function fileClickFlow(target) {
  return parseFlowV2({
    version: 2, id: 'finder-file-click', name: 'Finder file click',
    appPaths: { [finderApp]: finderPath },
    steps: [{
      id: 'open-file', kind: 'click', count: 2,
      scope: { kind: 'window', app: finderApp, windowKey: 'finder', windowTitle: 'cuekeeper-demo' },
      target,
    }],
  });
}

/**
 * A Finder column view with one file. The file's name sits in the textfield's
 * value, and the path bar carries the same name as a statictext: the exact
 * shape that made a recorded group target click the path bar instead of the
 * file, or press the name field without selecting anything.
 */
function finderFileWindow(selected = false) {
  const fieldStates = selected ? ['selected'] : [];
  return {
    id: 'w-99', app: finderApp, pid: 700, title: '下载',
    data: {
      complete: true,
      window: { id: 'w-99', title: '下载' },
      tree: {
        role: 'window', name: '下载', bounds: { x: 100, y: 100, width: 800, height: 600 },
        children: [{
          role: 'splitgroup', bounds: { x: 100, y: 100, width: 800, height: 600 },
          children: [{
            role: 'splitgroup', bounds: { x: 100, y: 100, width: 800, height: 600 },
            children: [{
              role: 'browser', name: '分栏视图', bounds: { x: 100, y: 100, width: 800, height: 500 },
              children: [{
                role: 'scrollarea', bounds: { x: 300, y: 120, width: 600, height: 480 },
                children: [{
                  role: 'list', bounds: { x: 300, y: 120, width: 600, height: 480 },
                  children: [{
                    role: 'group', bounds: { x: 300, y: 190, width: 300, height: 24 },
                    children: [{
                      role: 'textfield', value: 'magpie-darwin-arm64.zip', ref_id: '@w99:e1',
                      available_actions: ['Press'], states: fieldStates,
                      bounds: { x: 300, y: 190, width: 200, height: 20 },
                    }],
                  }],
                }],
              }],
            }, {
              role: 'list', name: '路径', bounds: { x: 300, y: 560, width: 600, height: 28 },
              children: [{
                role: 'statictext', name: 'magpie-darwin-arm64.zip', value: 'magpie-darwin-arm64.zip',
                ref_id: '@w99:e2', states: [],
                bounds: { x: 500, y: 560, width: 200, height: 28 },
              }],
            }],
          }],
        }],
      },
    },
  };
}

function finderFileClickFlow() {
  return parseFlowV2({
    version: 2, id: 'finder-file-select', name: 'Finder file select',
    appPaths: { [finderApp]: finderPath },
    steps: [{
      id: 'click-zip', kind: 'click',
      scope: { kind: 'window', app: finderApp, windowKey: 'finder', windowTitle: '下载' },
      target: { kind: 'element', role: 'group', name: 'magpie-darwin-arm64.zip' },
    }],
  });
}

function finderFileWorld(t, hooks) {
  return finderWorld(t, { windows: [finderFileWindow()], focused: 'w-99', headed: true, hooks });
}

/** The raw window-tree node a hook mutates, found by its ref. */
function dataNode(node, ref) {
  if (node.ref_id === ref) return node;
  for (const child of node.children ?? []) {
    const found = dataNode(child, ref);
    if (found) return found;
  }
  return undefined;
}

test('a Finder file click that AXPress silently ignores falls back to a physical click', async t => {
  const { world, run } = finderFileWorld(t, {
    // Finder accepts the AX press on the name field and reports success, but
    // nothing is selected: exactly the false pass the operator reported.
    click() {},
    clickPoint(state) {
      dataNode(state.windows[0].data.tree, '@w99:e1').states = ['selected'];
    },
  });
  const report = await run(finderFileClickFlow());
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  const step = entry(report, 'click-zip');
  assert.equal(step.delivery, 'delivered_unverified');
  assert.match(step.message, /without selecting it; a physical click/);
  // The recorded group resolved to the content item, never the path bar.
  assert.equal(step.locator.role, 'textfield');
  assert.equal(step.locator.name, 'magpie-darwin-arm64.zip');
  assert.deepEqual(callsOf(world, 'click'), [['click', '@w99:e1']]);
  assert.deepEqual(callsOf(world, 'clickPoint'), [['clickPoint', [400, 200], 1]]);
});

test('a Finder file click that never selects blocks instead of passing', async t => {
  const { world, run } = finderFileWorld(t, {
    click() {},
    clickPoint() {},
  });
  const report = await run(finderFileClickFlow());
  assert.equal(report.status, 'blocked', JSON.stringify(report.entries));
  assert.equal(entry(report, 'click-zip').code, 'CLICK_NOT_CONFIRMED');
  assert.match(entry(report, 'click-zip').message, /never selected "magpie-darwin-arm64\.zip"/);
  assert.deepEqual(callsOf(world, 'click'), [['click', '@w99:e1']]);
  assert.deepEqual(callsOf(world, 'clickPoint'), [['clickPoint', [400, 200], 1]]);
});

test('a Finder file click that really selects keeps its verified delivery', async t => {
  const { world, run } = finderFileWorld(t, {
    click(state) {
      dataNode(state.windows[0].data.tree, '@w99:e1').states = ['selected'];
    },
  });
  const report = await run(finderFileClickFlow());
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.equal(entry(report, 'click-zip').delivery, 'delivered_verified');
  assert.deepEqual(callsOf(world, 'clickPoint'), []);
});

test('a Finder file click proves its point by hit test instead of re-reading the window', async t => {
  const { world, run } = finderFileWorld(t, {
    // Finder ignores the AX press; its own hit test still names the file at
    // the recorded centre, so the physical click needs no second tree read.
    click() {},
    clickPoint(state) {
      dataNode(state.windows[0].data.tree, '@w99:e1').states = ['selected'];
    },
  });
  const report = await run(finderFileClickFlow());
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.equal(entry(report, 'click-zip').delivery, 'delivered_unverified');
  assert.deepEqual(callsOf(world, 'clickPoint'), [['clickPoint', [400, 200], 1]]);
  // One read for the step itself; the confirmation path did not add another.
  assert.equal(callsOf(world, 'snapshotWindow').length, 1);
});

test('an unnamed element target is refused instead of clicking a look-alike', async t => {
  const { world, run } = finderItemsWorld(t, [{
    role: 'textfield', ref_id: '@w99:e1', bounds: { x: 120, y: 150, width: 600, height: 40 }, states: [],
  }]);
  const report = await run(fileClickFlow({ kind: 'element', role: 'textfield', name: '' }));
  assert.equal(entry(report, 'open-file').status, 'failed');
  assert.equal(entry(report, 'open-file').code, 'AMBIGUOUS');
  // The single unnamed textfield is exactly what a silent click would have hit.
  assert.deepEqual(callsOf(world, 'click'), []);
});

function identifierClickFlow(target) {
  return parseFlowV2({
    version: 2, id: 'identifier-click', name: 'Identifier click',
    appPaths: { [finderApp]: finderPath },
    steps: [{
      id: 'click-control', kind: 'click',
      scope: { kind: 'window', app: finderApp, windowKey: 'finder', windowTitle: 'cuekeeper-demo' },
      target,
    }],
  });
}

test('a recorded identifier resolves a control whose label has changed', async t => {
  // Chromium reports AXDOMIdentifier for controls whose visible text is free to
  // change; the identifier is the identity that survives a copy edit.
  const { world, run } = finderItemsWorld(t, [{
    role: 'button', ref_id: '@w99:e1', name: '继续', native_id: { kind: 'ax_dom_identifier', value: 'continue-btn' },
    bounds: { x: 120, y: 150, width: 200, height: 40 }, states: [],
  }]);
  const report = await run(identifierClickFlow({
    kind: 'element', role: 'button', name: 'Continue', identifier: 'continue-btn',
  }));
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.deepEqual(callsOf(world, 'click'), [['click', '@w99:e1']]);
});

test('an identifier that the page no longer carries falls back to the name', async t => {
  // An older build of the app has the same control without the DOM identifier.
  const { world, run } = finderItemsWorld(t, [{
    role: 'button', ref_id: '@w99:e1', name: 'Continue',
    bounds: { x: 120, y: 150, width: 200, height: 40 }, states: [],
  }]);
  const report = await run(identifierClickFlow({
    kind: 'element', role: 'button', name: 'Continue', identifier: 'continue-btn',
  }));
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.deepEqual(callsOf(world, 'click'), [['click', '@w99:e1']]);
});

test('a renamed control without its identifier is not clicked blindly', async t => {
  const { world, run } = finderItemsWorld(t, [{
    role: 'button', ref_id: '@w99:e1', name: '继续',
    bounds: { x: 120, y: 150, width: 200, height: 40 }, states: [],
  }]);
  const report = await run(identifierClickFlow({
    kind: 'element', role: 'button', name: 'Continue', identifier: 'continue-btn',
  }));
  assert.equal(report.status, 'failed');
  assert.equal(entry(report, 'click-control').code, 'NOT_FOUND');
  assert.deepEqual(callsOf(world, 'click'), []);
});

test('a control with an identifier but no name is a usable element target', async t => {
  const { world, run } = finderItemsWorld(t, [{
    role: 'image', ref_id: '@w99:e1', native_id: { kind: 'ax_dom_identifier', value: 'qr-code' },
    bounds: { x: 200, y: 200, width: 120, height: 120 }, states: [],
  }]);
  const report = await run(identifierClickFlow({ kind: 'element', role: 'image', name: '', identifier: 'qr-code' }));
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.deepEqual(callsOf(world, 'click'), [['click', '@w99:e1']]);
});

test('a file target named by an item label value is found and clicked', async t => {
  const { world, run } = finderItemsWorld(t, [{
    role: 'row', bounds: { x: 110, y: 140, width: 780, height: 24 }, children: [{
      role: 'statictext', value: 'manifest.json', ref_id: '@w99:e1',
      bounds: { x: 140, y: 142, width: 200, height: 20 }, states: [],
    }],
  }]);
  const report = await run(fileClickFlow({ kind: 'element', role: 'statictext', name: 'manifest.json' }));
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.deepEqual(callsOf(world, 'click'), [['click', '@w99:e1']]);
});

// --- HAOC-192: a click whose control carries no action reference --------------
// A window shaped like an Electron page: the driver gives a reference only to
// the nodes it can press, so a labelled container (and everything above it in
// the tree) carries none. The recorded target is still the control the user
// clicked, and replay must not fall through to a neighbouring control.

function electronTree(children) {
  return {
    role: 'window', name: 'cuekeeper-demo', bounds: { x: 100, y: 100, width: 800, height: 600 },
    children: [{ role: 'webarea', bounds: { x: 110, y: 120, width: 780, height: 480 }, children }],
  };
}

function electronWindow(id, children) {
  return {
    id, app: finderApp, pid: 700, title: 'cuekeeper-demo',
    data: { complete: true, window: { id, title: 'cuekeeper-demo' }, tree: electronTree(children) },
  };
}

function electronWorld(t, children, options = {}) {
  return finderWorld(t, { windows: [electronWindow('w-99', children)], ...options });
}

test('a control with no action reference is pressed through its actionable container', async t => {
  // The label is what the recording could name; the container is what the
  // driver can press, and it is the same control the user clicked.
  const { world, run } = electronWorld(t, [{
    role: 'button', ref_id: '@w99:e1', bounds: { x: 600, y: 200, width: 400, height: 60 },
    children: [{
      role: 'statictext', name: '接入地址', bounds: { x: 620, y: 215, width: 180, height: 20 }, states: [],
    }],
  }]);
  const report = await run(identifierClickFlow({ kind: 'element', role: 'statictext', name: '接入地址' }));
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.deepEqual(callsOf(world, 'click'), [['click', '@w99:e1']]);
  assert.deepEqual(callsOf(world, 'clickPoint'), []);
  assert.equal(entry(report, 'click-control').message, undefined);
});

test('a scrollable control taller than its window is clicked in its visible part', async t => {
  const { world, run } = electronWorld(t, [{
    role: 'group', name: '协议正文',
    bounds: { x: 600, y: 200, width: 400, height: 2000 }, states: [],
  }], { headed: true });
  const report = await run(identifierClickFlow({ kind: 'element', role: 'group', name: '协议正文' }));
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.deepEqual(callsOf(world, 'clickPoint'), [['clickPoint', [750, 450], 1]],
    'the visible intersection is 200..700, not the content centre at y=1200');
  assert.match(entry(report, 'click-control').message ?? '', /clicked its centre instead/);
});

test('a control with no reference anywhere is clicked at its own centre, headed only', async t => {
  const children = [{
    role: 'group', name: '接入地址', bounds: { x: 600, y: 200, width: 400, height: 200 }, states: [],
  }];
  const plain = electronWorld(t, children);
  const refused = await plain.run(identifierClickFlow({ kind: 'element', role: 'group', name: '接入地址' }));
  assert.deepEqual({
    code: entry(refused, 'click-control').code, click: callsOf(plain.world, 'click'),
    point: callsOf(plain.world, 'clickPoint'),
  }, { code: 'HEADED_REQUIRED', click: [], point: [] });

  const headed = electronWorld(t, children, { headed: true });
  const report = await headed.run(identifierClickFlow({ kind: 'element', role: 'group', name: '接入地址' }));
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  // The centre of the recorded control, as physical input: the same element,
  // proven by name, never a same-role neighbour.
  assert.deepEqual(callsOf(headed.world, 'clickPoint'), [['clickPoint', [800, 300], 1]]);
  assert.deepEqual(callsOf(headed.world, 'click'), []);
  assert.match(entry(report, 'click-control').message ?? '', /has no AX action; clicked its centre instead/);
});

test('a control with neither a reference nor bounds names itself and sends nothing', async t => {
  const { world, run } = electronWorld(t, [{
    role: 'group', name: '接入地址', states: [],
  }]);
  const report = await run(identifierClickFlow({ kind: 'element', role: 'group', name: '接入地址' }));
  const blocked = entry(report, 'click-control');
  assert.equal(blocked.code, 'UNSAFE_TARGET');
  assert.match(blocked.message, /group "接入地址" has no action reference and no bounds to click/);
  assert.match(blocked.message, /pick the target/);
  assert.deepEqual([callsOf(world, 'click'), callsOf(world, 'clickPoint'), callsOf(world, 'clickScreen')],
    [[], [], []]);
});

// --- HAOC-206: a semantic press that returns ACTION_FAILED --------------------
// A window that was just raised (an Electron page, for one) can answer the
// accessibility read while the control still rejects AXPress. The run re-reads
// the tree once and retries the press; when that also fails it clicks the same
// control's centre through the ordinary coordinate gate. One retry and one
// fallback, never a loop.

function actionFailed() {
  return new DesktopFault('ACTION_FAILED', 'click', undefined);
}

const settingsGroup = () => ({
  role: 'group', name: '设置', ref_id: '@w99:e1',
  bounds: { x: 600, y: 200, width: 400, height: 200 }, states: [],
});

test('a first ACTION_FAILED is retried once against a re-read snapshot', async t => {
  const pressedAt = [];
  const { world, run } = electronWorld(t, [settingsGroup()], {
    headed: true,
    hooks: {
      click(state, ref) {
        pressedAt.push(performance.now());
        // The page finished rendering between the two presses: same control,
        // new driver reference. Reusing the stale ref cannot pass this test.
        state.windows[0].data.tree.children[0].children[0].ref_id = '@w99:e2';
        return ref === '@w99:e1' ? actionFailed() : undefined;
      },
    },
  });
  const report = await run(identifierClickFlow({ kind: 'element', role: 'group', name: '设置' }));
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.deepEqual(callsOf(world, 'click').map(call => call[1]), ['@w99:e1', '@w99:e2']);
  assert.deepEqual(callsOf(world, 'clickPoint'), []);
  assert.ok(pressedAt[1] - pressedAt[0] >= 200,
    `the retry should wait for the app to settle; it fired after ${pressedAt[1] - pressedAt[0]}ms`);
  const entryAfter = entry(report, 'click-control');
  assert.equal(entryAfter.status, 'passed');
  assert.match(entryAfter.message ?? '',
    /the first AX press returned ACTION_FAILED; retried once against a re-read snapshot and it succeeded/);
});

test('a press that keeps failing falls back to the same control\'s centre', async t => {
  const { world, run } = electronWorld(t, [settingsGroup()], {
    headed: true,
    hooks: { click: () => actionFailed() },
  });
  const report = await run(identifierClickFlow({ kind: 'element', role: 'group', name: '设置' }));
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.deepEqual(callsOf(world, 'click').map(call => call[1]), ['@w99:e1', '@w99:e1']);
  assert.deepEqual(callsOf(world, 'clickPoint'), [['clickPoint', [800, 300], 1]]);
  const entryAfter = entry(report, 'click-control');
  assert.match(entryAfter.message ?? '', /CLICK_POINT_FALLBACK/);
  assert.match(entryAfter.message ?? '', /the AX press kept returning ACTION_FAILED/);
});

test('a failed press with no bounds reports ACTION_FAILED and sends no input', async t => {
  const { world, run } = electronWorld(t, [{
    role: 'group', name: '设置', ref_id: '@w99:e1', states: [],
  }], { hooks: { click: () => actionFailed() } });
  const report = await run(identifierClickFlow({ kind: 'element', role: 'group', name: '设置' }));
  const failed = entry(report, 'click-control');
  assert.equal(report.status, 'failed');
  assert.equal(failed.status, 'failed');
  assert.equal(failed.code, 'ACTION_FAILED');
  assert.match(failed.message, /group "设置" failed after 2 semantic click attempts and 0 physical centre clicks/);
  assert.match(failed.message, /the control has no bounds to click at its centre/);
  assert.equal(callsOf(world, 'click').length, 2);
  assert.deepEqual(callsOf(world, 'clickPoint'), []);
});

test('a failed physical fallback reports ACTION_FAILED with both attempts', async t => {
  const { world, run } = electronWorld(t, [settingsGroup()], {
    headed: true,
    hooks: {
      click: () => actionFailed(),
      clickPoint: () => new Fault('UNSAFE_POINT', 'The coordinate is outside the selected window'),
    },
  });
  const report = await run(identifierClickFlow({ kind: 'element', role: 'group', name: '设置' }));
  const failed = entry(report, 'click-control');
  assert.equal(failed.code, 'ACTION_FAILED');
  assert.match(failed.message, /group "设置" failed after 2 semantic click attempts and 1 physical centre click/);
  assert.match(failed.message, /UNSAFE_POINT/);
  assert.equal(callsOf(world, 'click').length, 2);
  assert.equal(callsOf(world, 'clickPoint').length, 1);
});

test('a secure control is never retried or clicked physically', async t => {
  const { world, run } = electronWorld(t, [{
    ...settingsGroup(), states: ['secure'],
  }], {
    headed: true,
    hooks: { click: () => actionFailed() },
  });
  const report = await run(identifierClickFlow({ kind: 'element', role: 'group', name: '设置' }));
  assert.equal(entry(report, 'click-control').code, 'UNSAFE_TARGET');
  assert.deepEqual([callsOf(world, 'click'), callsOf(world, 'clickPoint')], [[], []]);
});

test('a target that no longer resolves is not clicked at its old bounds', async t => {
  const { world, run } = electronWorld(t, [settingsGroup()], {
    headed: true,
    hooks: {
      click(state) {
        // The control was replaced while the press failed: its old centre now
        // belongs to something else, so neither a retry nor a fallback is safe.
        state.windows[0].data.tree.children[0].children[0].name = '接入设置';
        return actionFailed();
      },
    },
  });
  const report = await run(identifierClickFlow({ kind: 'element', role: 'group', name: '设置' }));
  const failed = entry(report, 'click-control');
  assert.equal(failed.code, 'ACTION_FAILED');
  assert.match(failed.message, /could not be resolved again/);
  assert.equal(callsOf(world, 'click').length, 1);
  assert.deepEqual(callsOf(world, 'clickPoint'), []);
});

test('a same-titled twin that lacks the control is not clicked even when focused', async t => {
  // Both windows carry the recorded title. Only one addresses the recorded
  // control, so that one runs the step; the operator's focus is not evidence
  // strong enough to overrule the tree.
  const holder = electronWindow('w-96', [{
    role: 'group', name: '接入地址', bounds: { x: 600, y: 200, width: 400, height: 200 },
    children: [{ role: 'button', name: '继续', ref_id: '@w96:e1', bounds: { x: 620, y: 215, width: 120, height: 32 } }],
  }]);
  const twin = electronWindow('w-97', [{
    role: 'group', name: '接入地址', bounds: { x: 600, y: 200, width: 400, height: 200 },
    children: [{ role: 'button', name: '取消', ref_id: '@w97:e1', bounds: { x: 620, y: 215, width: 120, height: 32 } }],
  }]);
  const { world, run } = finderWorld(t, { windows: [holder, twin], focused: 'w-97' });
  const report = await run(identifierClickFlow({ kind: 'element', role: 'button', name: '继续' }));
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.deepEqual(callsOf(world, 'click'), [['click', '@w96:e1']]);
  assert.match(entry(report, 'click-control').message ?? '', /held its target/);
});

// A folder opened twice leaves two windows under one title. The flow was
// recorded in one of them, and the step's own target is what tells them apart.
function gitWindow(id, item) {
  return {
    id, app: finderApp, pid: 700, title: 'git',
    data: {
      complete: true,
      window: { id, title: 'git' },
      tree: {
        role: 'window', name: 'git', bounds: { x: 100, y: 100, width: 800, height: 600 }, children: [{
          role: 'outline', bounds: { x: 110, y: 130, width: 780, height: 500 }, children: [{
            role: 'row', bounds: { x: 110, y: 140, width: 780, height: 24 }, children: [{
              role: 'statictext', value: item, ref_id: `@${id.replace('-', '')}:e1`,
              bounds: { x: 140, y: 142, width: 200, height: 20 }, states: [],
            }],
          }],
        }],
      },
    },
  };
}

function gitClickFlow(name) {
  return parseFlowV2({
    version: 2, id: 'finder-git-click', name: 'Finder git click',
    appPaths: { [finderApp]: finderPath },
    steps: [{
      id: 'click-control', kind: 'click',
      scope: { kind: 'window', app: finderApp, windowKey: 'git', windowTitle: 'git' },
      target: { kind: 'element', role: 'statictext', name },
    }],
  });
}

test('a same-titled window is chosen by the target it holds', async t => {
  const { world, run } = finderWorld(t, {
    windows: [gitWindow('w-98', 'README.md'), gitWindow('w-97', 'git')],
  });
  const report = await run(gitClickFlow('git'));
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
});

test('a missing window names the windows the app does have', async t => {
  const { run } = finderWorld(t, {
    windows: [
      { id: 'w-98', app: finderApp, pid: 700, title: '下载', data: envelope('w-98', '下载', []) },
      { id: 'w-97', app: finderApp, pid: 700, title: '桌面', data: envelope('w-97', '桌面', []) },
    ],
  });
  const report = await run(gitClickFlow('git'));
  const blocked = entry(report, 'click-control');
  assert.equal(blocked.code, 'WINDOW_NOT_FOUND');
  assert.match(blocked.message, /No window titled "git" belongs to com.apple.finder \(its windows: "下载", "桌面"\)/);
});

test('an unreadable same-titled window does not hide the readable one', async t => {
  const { world, run } = finderWorld(t, {
    windows: [gitWindow('w-98', 'README.md'), gitWindow('w-97', 'README.md')],
    focused: 'w-97',
  });
  const real = world.desktop.snapshotWindow.bind(world.desktop);
  const attempted = [];
  world.desktop.snapshotWindow = async id => {
    attempted.push(id);
    if (id === 'w-98') throw new Fault('ACTION_NOT_SUPPORTED', 'AX tree is unavailable');
    return real(id);
  };
  const report = await run(gitClickFlow('README.md'));
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.deepEqual(callsOf(world, 'click'), [['click', '@w97:e1']]);
  assert.ok(attempted.includes('w-98'), 'the unreadable window was tried before the readable target holder');
});

test('a same-titled window that is focused wins over an older duplicate', async t => {
  const { world, run } = finderWorld(t, {
    windows: [gitWindow('w-98', 'git'), gitWindow('w-97', 'git')],
    focused: 'w-97',
  });
  const report = await run(gitClickFlow('git'));
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.deepEqual(callsOf(world, 'click'), [['click', '@w97:e1']]);
  assert.match(entry(report, 'click-control').message ?? '', /more than one window was titled "git".*the focused one/);
});

// --- HAOC-229: the recorded window title names no window ----------------------
// The run may continue in another window of the same app, but only one whose
// tree holds the step's own target exactly once, and only for one bind per key.

/** A Finder window under a title the flow did not record, holding one item. */
function retitledWindow(id, title, item) {
  const window = gitWindow(id, item);
  return {
    ...window, title,
    data: { ...window.data, window: { id, title }, tree: { ...window.data.tree, name: title } },
  };
}

function fallbackClickFlow(count = 1) {
  return parseFlowV2({
    version: 2, id: 'finder-fallback-click', name: 'Finder fallback click',
    appPaths: { [finderApp]: finderPath },
    steps: Array.from({ length: count }, (_, index) => ({
      id: index === 0 ? 'click-control' : `click-again-${index}`,
      kind: 'click',
      scope: { kind: 'window', app: finderApp, windowKey: 'git', windowTitle: 'git' },
      target: { kind: 'element', role: 'statictext', name: 'README.md' },
    })),
  });
}

test('a missing recorded window continues in the app\'s single focused window after its target is proven', async t => {
  const { world, run } = finderWorld(t, {
    windows: [
      retitledWindow('w-98', '下载', 'notes.txt'),
      retitledWindow('w-97', '桌面', 'README.md'),
    ],
    focused: 'w-97',
  });
  const report = await run(fallbackClickFlow());
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  const passed = entry(report, 'click-control');
  assert.deepEqual(passed.windowFallback, {
    reason: 'focused', recordedTitle: 'git', actualTitle: '桌面', actualWindowId: 'w-97',
  });
  assert.match(passed.message ?? '', /window auto-located: recorded "git"/);
  // Input went only to the proven window, and it was already in front.
  assert.deepEqual(callsOf(world, 'click'), [['click', '@w97:e1']]);
  assert.deepEqual(callsOf(world, 'focusWindow'), []);
  // One tree read proves the target and is the tree the click dispatches from.
  assert.deepEqual(callsOf(world, 'snapshotWindow'), [['snapshotWindow', 'w-97']]);
  assert.ok(
    world.state.calls.findIndex(call => call[0] === 'snapshotWindow') <
    world.state.calls.findIndex(call => call[0] === 'click'),
    'the candidate tree is read before any input');
});

test('a missing recorded window uses the target-proven default window when none is focused', async t => {
  const { world, run } = finderWorld(t, {
    windows: [
      retitledWindow('w-98', '访达', 'notes.txt'),
      retitledWindow('w-97', '访达', 'README.md'),
    ],
    focused: undefined,
  });
  const report = await run(fallbackClickFlow());
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  const passed = entry(report, 'click-control');
  assert.deepEqual(passed.windowFallback, {
    reason: 'target', recordedTitle: 'git', actualTitle: '访达', actualWindowId: 'w-97',
  });
  assert.match(passed.message ?? '', /window auto-located: recorded "git"/);
  assert.deepEqual(callsOf(world, 'click'), [['click', '@w97:e1']]);
  assert.deepEqual(callsOf(world, 'snapshotWindow').map(call => call[1]), ['w-98', 'w-97'],
    'the first window without the target is rejected, the next one proves it');
});

function gatedFallbackFlow(step) {
  return parseFlowV2({
    version: 2, id: 'finder-fallback-gated', name: 'Finder fallback gated',
    appPaths: { [finderApp]: finderPath },
    steps: [
      { id: 'activate', kind: 'activate_app', scope: { kind: 'app', app: finderApp } },
      step,
    ],
  });
}

test('a single-window fallback proves the step target before binding', async t => {
  const { world, run } = finderWorld(t, {
    windows: [retitledWindow('w-97', '桌面', 'README.md')],
    focused: 'w-97',
  });
  const report = await run(gatedFallbackFlow({
    id: 'click-control', kind: 'click',
    scope: { kind: 'window', app: finderApp, windowKey: 'git', windowTitle: 'git' },
    target: { kind: 'element', role: 'statictext', name: 'README.md' },
  }));
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  const passed = entry(report, 'click-control');
  assert.equal(passed.windowFallback?.reason, 'only_window');
  assert.match(passed.message ?? '', /window rebound after the recorded window was recreated/);
  assert.deepEqual(callsOf(world, 'click'), [['click', '@w97:e1']]);
});

test('a single-window fallback proves a coordinate click before binding', async t => {
  const { world, run } = finderWorld(t, {
    headed: true,
    windows: [retitledWindow('w-97', '桌面', 'README.md')],
    focused: 'w-97',
  });
  const report = await run(gatedFallbackFlow({
    id: 'open-pkg', kind: 'click', count: 2,
    scope: { kind: 'window', app: finderApp, windowKey: 'git', windowTitle: 'git' },
    target: { kind: 'point', point: [120, 150] },
  }));
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  const passed = entry(report, 'open-pkg');
  assert.equal(passed.windowFallback?.reason, 'only_window');
  assert.match(passed.message ?? '', /recorded point was proven against row/);
  assert.deepEqual(callsOf(world, 'clickPoint'), [['clickPoint', [120, 150], 2]]);
});

test('a single-window fallback cannot bind a key step', async t => {
  const { world, run } = finderWorld(t, {
    windows: [retitledWindow('w-97', '桌面', 'README.md')],
    focused: 'w-97',
  });
  const report = await run(gatedFallbackFlow({
    id: 'press', kind: 'key', key: 'return',
    scope: { kind: 'window', app: finderApp, windowKey: 'git', windowTitle: 'git' },
  }));
  const failed = entry(report, 'press');
  assert.equal(failed.code, 'WINDOW_NOT_FOUND');
  assert.match(failed.message, /has no element target that could prove/);
  assert.deepEqual(callsOf(world, 'press'), []);
  assert.deepEqual(callsOf(world, 'focusWindow'), []);
});

test('a readiness fallback without the target stops in WINDOW_NOT_FOUND', async t => {
  const { world, run } = finderWorld(t, {
    windows: [retitledWindow('w-97', '桌面', 'notes.txt')],
    focused: 'w-97',
  });
  const report = await run(gatedFallbackFlow({
    id: 'click-control', kind: 'click',
    scope: { kind: 'window', app: finderApp, windowKey: 'git', windowTitle: 'git' },
    target: { kind: 'element', role: 'statictext', name: 'README.md' },
  }));
  const failed = entry(report, 'click-control');
  assert.equal(failed.code, 'WINDOW_NOT_FOUND');
  assert.match(failed.message, /does not hold statictext "README\.md"/);
  assert.doesNotMatch(failed.message, /TARGET_NOT_READY/);
  assert.deepEqual(callsOf(world, 'click'), []);
});

test('a fallback binding that closes before a readiness gate keeps WINDOW_CHANGED', async t => {
  const { world, run } = finderWorld(t, {
    windows: [
      retitledWindow('w-98', '下载', 'notes.txt'),
      retitledWindow('w-97', '桌面', 'README.md'),
    ],
    focused: 'w-97',
    hooks: {
      click(state) {
        state.windows = state.windows.filter(window => window.id !== 'w-97');
        state.focused = 'w-98';
      },
    },
  });
  const report = await run(parseFlowV2({
    version: 2, id: 'finder-fallback-gated-close', name: 'Finder fallback closes',
    appPaths: { [finderApp]: finderPath },
    steps: [
      {
        id: 'click-control', kind: 'click',
        scope: { kind: 'window', app: finderApp, windowKey: 'git', windowTitle: 'git' },
        target: { kind: 'element', role: 'statictext', name: 'README.md' },
      },
      { id: 'activate', kind: 'activate_app', scope: { kind: 'app', app: finderApp } },
      {
        id: 'click-again', kind: 'click',
        scope: { kind: 'window', app: finderApp, windowKey: 'git', windowTitle: 'git' },
        target: { kind: 'element', role: 'statictext', name: 'README.md' },
      },
    ],
  }));
  const stopped = entry(report, 'click-again');
  assert.equal(stopped.code, 'WINDOW_CHANGED', JSON.stringify(report));
  assert.doesNotMatch(stopped.message ?? '', /TARGET_NOT_READY/);
  assert.deepEqual(callsOf(world, 'click'), [['click', '@w97:e1']]);
  assert.deepEqual(callsOf(world, 'focusWindow'), []);
});

function rightClickFallbackWindow(id, title) {
  return {
    id, app: finderApp, pid: 700, title,
    data: {
      complete: true,
      window: { id, title },
      tree: {
        role: 'window', name: title, bounds: { x: 100, y: 100, width: 800, height: 600 }, children: [{
          role: 'outline', name: 'Files', ref_id: `@${id.replace('-', '')}:e1`, bounds: { x: 110, y: 130, width: 780, height: 500 }, children: [{
            role: 'row', name: 'README.md', ref_id: `@${id.replace('-', '')}:e2`, bounds: { x: 110, y: 140, width: 780, height: 24 },
            states: ['selected'], available_actions: ['RightClick'], children: [{
              role: 'statictext', value: 'README.md', ref_id: `@${id.replace('-', '')}:e3`,
              bounds: { x: 140, y: 142, width: 200, height: 20 }, states: [],
            }],
          }],
        }],
      },
    },
  };
}

function fallbackRightClickFlow() {
  return parseFlowV2({
    version: 2, id: 'finder-fallback-right-click', name: 'Finder fallback right click',
    appPaths: { [finderApp]: finderPath },
    steps: [{
      id: 'right-control', kind: 'click', button: 'right',
      scope: { kind: 'window', app: finderApp, windowKey: 'git', windowTitle: 'git' },
      // The recorded container is not in the fallback window; the row selected
      // there is the control the right click would really press.
      target: { kind: 'element', role: 'outline', name: 'Files' },
    }],
  });
}

test('a right-click fallback proves the selected row it will actually press', async t => {
  const { world, run } = finderWorld(t, {
    windows: [rightClickFallbackWindow('w-97', '桌面')],
    focused: 'w-97',
  });
  const report = await run(fallbackRightClickFlow());
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  // The proof and the dispatch both address the selected row, not the missing
  // recorded outline.
  assert.deepEqual(callsOf(world, 'click'), [['click', '@w97:e2']]);
  assert.equal(entry(report, 'right-control').windowFallback?.reason, 'only_window');
});

test('a single-window fallback never clicks a Finder sidebar item before proving the target', async t => {
  const { world, run } = finderWorld(t, {
    windows: [finderWindow('w-97', '桌面', [{
      role: 'outline', name: '边栏', ref_id: '@w97:e6',
      bounds: { x: 100, y: 100, width: 180, height: 500 }, children: [{
        role: 'treeitem', name: 'git', ref_id: '@w97:e7',
        bounds: { x: 110, y: 150, width: 160, height: 24 }, states: [],
      }],
    }, {
      role: 'outline', name: 'Files', ref_id: '@w97:e2',
      bounds: { x: 300, y: 100, width: 600, height: 500 }, children: [{
        role: 'row', name: 'README.md', ref_id: '@w97:e3',
        bounds: { x: 310, y: 140, width: 500, height: 24 }, states: [], children: [],
      }],
    }])],
    focused: 'w-97',
  });
  const report = await run(parseFlowV2({
    version: 2, id: 'finder-sidebar-fallback', name: 'Finder sidebar fallback',
    appPaths: { [finderApp]: finderPath },
    steps: [{
      id: 'click-control', kind: 'click',
      scope: { kind: 'window', app: finderApp, windowKey: 'git', windowTitle: 'git' },
      target: { kind: 'element', role: 'row', name: 'README.md' },
    }],
  }));
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.deepEqual(callsOf(world, 'click'), [['click', '@w97:e3']],
    'the fallback proof does not press the sidebar item first');
  assert.equal(callsOf(world, 'snapshotWindow').length, 1, 'the proof tree is reused by the click');
});

test('a right-click fallback ignores a selected row in another container', async t => {
  const { world, run } = finderWorld(t, {
    windows: [finderWindow('w-97', '桌面', [{
      role: 'outline', name: 'Files', ref_id: '@w97:e1',
      bounds: { x: 100, y: 100, width: 300, height: 500 }, children: [],
    }, {
      role: 'outline', name: 'Other', ref_id: '@w97:e2',
      bounds: { x: 500, y: 100, width: 300, height: 500 }, children: [{
        role: 'row', name: 'Other.txt', ref_id: '@w97:e3',
        bounds: { x: 510, y: 140, width: 200, height: 24 },
        states: ['selected'], available_actions: ['RightClick'], children: [],
      }],
    }])],
    focused: 'w-97',
  });
  await run(fallbackRightClickFlow());
  // The recorded outline exists but holds no selection. Another outline's
  // selected row is not this step's evidence, so it must never be pressed.
  assert.deepEqual(callsOf(world, 'click').filter(call => call[1] === '@w97:e3'), []);
});

test('a fallback target that changes during readiness is refused with zero input', async t => {
  const window = finderWindow('w-97', '桌面', [{
    role: 'outline', name: 'Files', ref_id: '@w97:e1',
    bounds: { x: 100, y: 100, width: 800, height: 500 }, children: [{
      role: 'row', name: 'README.md', ref_id: '@w97:e2',
      bounds: { x: 110, y: 140, width: 700, height: 24 },
      states: ['selected'], available_actions: ['RightClick'], children: [],
    }, {
      role: 'row', name: 'Other.txt', ref_id: '@w97:e4',
      bounds: { x: 110, y: 170, width: 700, height: 24 },
      states: [], available_actions: ['RightClick'], children: [],
    }],
  }]);
  const { world, run } = finderWorld(t, { windows: [window], focused: 'w-97' });
  const rows = window.data.tree.children[0].children;
  paintOnRead(world, (_window, index) => {
    rows[0].states = index === 1 ? ['selected'] : [];
    rows[1].states = index === 1 ? [] : ['selected'];
  });
  const report = await run(gatedFallbackFlow({
    id: 'right-control', kind: 'click', button: 'right',
    scope: { kind: 'window', app: finderApp, windowKey: 'git', windowTitle: 'git' },
    target: { kind: 'element', role: 'outline', name: 'Files' },
  }));
  const failed = entry(report, 'right-control');
  assert.equal(failed.code, 'TARGET_NOT_READY');
  assert.match(failed.message, /fallback target changed after it was proven/);
  assert.deepEqual(callsOf(world, 'click'), []);
});

test('a slow fallback proof carries its read time into the stability budget', async t => {
  const { world, run } = finderWorld(t, {
    windows: [retitledWindow('w-97', '桌面', 'README.md')],
    focused: 'w-97',
  });
  const real = world.desktop.snapshotWindow.bind(world.desktop);
  let reads = 0;
  world.desktop.snapshotWindow = async id => {
    if (id === 'w-97') {
      reads += 1;
      await new Promise(resolve => setTimeout(resolve, 1450));
    }
    return real(id);
  };
  const report = await run(gatedFallbackFlow({
    id: 'click-control', kind: 'click',
    scope: { kind: 'window', app: finderApp, windowKey: 'git', windowTitle: 'git' },
    target: { kind: 'element', role: 'statictext', name: 'README.md' },
  }));
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.ok(reads >= 2, `the proof read slow trees twice (${reads})`);
  assert.deepEqual(callsOf(world, 'click'), [['click', '@w97:e1']]);
});

test('a fallback binding is reused by the next step on the same key without a second proof', async t => {
  const { world, run } = finderWorld(t, {
    windows: [
      retitledWindow('w-98', '下载', 'notes.txt'),
      retitledWindow('w-97', '桌面', 'README.md'),
    ],
    focused: 'w-97',
  });
  const report = await run(fallbackClickFlow(2));
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.deepEqual(callsOf(world, 'click'), [['click', '@w97:e1'], ['click', '@w97:e1']]);
  // Both entries carry the structure; only the first explains it.
  assert.equal(entry(report, 'click-again-1').windowFallback?.actualWindowId, 'w-97');
  assert.equal(entry(report, 'click-again-1').message, undefined);
  // One proof read plus one ordinary read for the second step; the other
  // window is never read.
  assert.deepEqual(callsOf(world, 'snapshotWindow'),
    [['snapshotWindow', 'w-97'], ['snapshotWindow', 'w-97']]);
  assert.deepEqual(callsOf(world, 'focusWindow'), []);
});

test('a focused fallback window that matches the target twice is ambiguous and gets no input', async t => {
  const twin = retitledWindow('w-97', '桌面', 'README.md');
  twin.data.tree.children[0].children.push({
    role: 'statictext', value: 'README.md', ref_id: '@w97:e2',
    bounds: { x: 140, y: 166, width: 200, height: 20 }, states: [],
  });
  const { world, run } = finderWorld(t, {
    windows: [retitledWindow('w-98', '下载', 'notes.txt'), twin],
    focused: 'w-97',
  });
  const report = await run(fallbackClickFlow());
  const failed = entry(report, 'click-control');
  assert.equal(failed.code, 'AMBIGUOUS_TARGET');
  assert.match(failed.message, /matches statictext "README\.md" more than once/);
  assert.deepEqual([callsOf(world, 'click'), callsOf(world, 'clickPoint'), callsOf(world, 'focusWindow')],
    [[], [], []]);
});

test('a focused fallback window without the target uses another window that proves it', async t => {
  const { world, run } = finderWorld(t, {
    windows: [
      retitledWindow('w-98', '下载', 'README.md'),
      retitledWindow('w-97', '桌面', 'notes.txt'),
    ],
    focused: 'w-97',
  });
  const report = await run(fallbackClickFlow());
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  const passed = entry(report, 'click-control');
  assert.deepEqual(passed.windowFallback, {
    reason: 'target', recordedTitle: 'git', actualTitle: '下载', actualWindowId: 'w-98',
  });
  assert.deepEqual(callsOf(world, 'click'), [['click', '@w98:e1']]);
  assert.deepEqual(callsOf(world, 'snapshotWindow').map(call => call[1]), ['w-97', 'w-98'],
    'the focused window is tried first, then the target-proven one');
});

test('a recorded point uses the activated window when the recorded title is gone', async t => {
  const { world, run } = finderWorld(t, {
    headed: true,
    windows: [
      retitledWindow('w-98', '下载', 'notes.txt'),
      retitledWindow('w-97', '桌面', 'README.md'),
    ],
    focused: 'w-97',
  });
  const report = await run(pointClickFlow([120, 150]));
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  const passed = entry(report, 'open-pkg');
  assert.deepEqual(passed.windowFallback, {
    reason: 'focused', recordedTitle: 'Finder', actualTitle: '桌面', actualWindowId: 'w-97',
  });
  assert.match(passed.message, /recorded point was proven against row/);
  assert.deepEqual(callsOf(world, 'clickPoint'), [['clickPoint', [120, 150], 2]]);
});

test('an auto-located point over a text area is refused, not clicked', async t => {
  const { world, run } = finderWorld(t, {
    headed: true,
    windows: [
      retitledWindow('w-98', '下载', 'notes.txt'),
      retitledWindow('w-97', '桌面', 'README.md'),
    ],
    focused: 'w-97',
  });
  const report = await run(pointClickFlow([200, 200]));
  const failed = entry(report, 'open-pkg');
  assert.equal(failed.code, 'WINDOW_NOT_FOUND');
  assert.match(failed.message, /has no clickable control at the recorded point 200,200/);
  assert.deepEqual(callsOf(world, 'clickPoint'), []);
});

function pointWindow(id, title, child) {
  return {
    id, app: finderApp, pid: 700, title,
    data: {
      complete: true,
      window: { id, title },
      tree: {
        role: 'window', name: title, bounds: { x: 100, y: 100, width: 800, height: 600 },
        children: [child],
      },
    },
  };
}

test('a point click inside an unreadable app window is delivered physically', async t => {
  const { world, run } = finderWorld(t, {
    headed: true,
    windows: [retitledWindow('w-97', '桌面', 'README.md')],
    focused: 'w-97',
  });
  world.desktop.snapshotWindow = async () => {
    throw new Fault('ACTION_NOT_SUPPORTED', 'the accessibility tree is unavailable');
  };
  const report = await run(gatedFallbackFlow({
    id: 'open-pkg', kind: 'click', count: 1,
    scope: { kind: 'window', app: finderApp, windowKey: 'git', windowTitle: 'Finder' },
    target: { kind: 'point', point: [200, 200] },
  }));
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  const passed = entry(report, 'open-pkg');
  assert.match(passed.message ?? '', /could not be read; clicked the recorded point 200,200/);
  assert.deepEqual(callsOf(world, 'clickScreen'), [['clickScreen', [200, 200], 'left']]);
  assert.deepEqual(callsOf(world, 'clickPoint'), [], 'the unproven coordinate path did not run');
});

test('a point click finds the same-app window that holds a control under the point', async t => {
  const { world, run } = finderWorld(t, {
    headed: true,
    windows: [
      pointWindow('w-98', '安装器', {
        role: 'textfield', name: 'notes', states: [], children: [],
        bounds: { x: 100, y: 100, width: 800, height: 600 },
      }),
      pointWindow('w-97', '安装器', {
        role: 'button', name: '同意', ref: '@w97:e1', states: [], children: [],
        bounds: { x: 180, y: 180, width: 120, height: 40 },
      }),
    ],
    focused: 'w-98',
  });
  const report = await run(pointClickFlow([200, 200]));
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  const passed = entry(report, 'open-pkg');
  assert.equal(passed.windowFallback?.reason, 'target');
  assert.equal(passed.windowFallback?.actualWindowId, 'w-97');
  assert.match(passed.message, /proven against button "同意"/);
  assert.deepEqual(callsOf(world, 'clickPoint'), [['clickPoint', [200, 200], 2]]);
});

test('a point click retries until the readable licence window appears', async t => {
  const late = pointWindow('w-97', '安装器', {
    role: 'button', name: '同意', ref: '@w97:e1', states: [], children: [],
    bounds: { x: 180, y: 180, width: 120, height: 40 },
  });
  const { world, run } = finderWorld(t, {
    headed: true,
    windows: [retitledWindow('w-98', '安装器', 'README.md')],
    focused: 'w-98',
  });
  const real = world.desktop.snapshotWindow.bind(world.desktop);
  let injected = false;
  world.desktop.snapshotWindow = async id => {
    if (id === 'w-98') {
      if (!injected) {
        injected = true;
        world.state.windows.push(late);
      }
      throw new Fault('ACTION_NOT_SUPPORTED', 'the old installer window is unreadable');
    }
    return real(id);
  };
  const report = await run(pointClickFlow([200, 200]));
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  const passed = entry(report, 'open-pkg');
  assert.equal(passed.windowFallback?.actualWindowId, 'w-97');
  assert.match(passed.message, /proven against button "同意"/);
  assert.deepEqual(callsOf(world, 'clickPoint'), [['clickPoint', [200, 200], 2]]);
});

test('a recorded point does not guess when no window was activated', async t => {
  const { world, run } = finderWorld(t, {
    headed: true,
    windows: [
      retitledWindow('w-98', '下载', 'notes.txt'),
      retitledWindow('w-97', '桌面', 'README.md'),
    ],
    focused: undefined,
  });
  const report = await run(pointClickFlow([200, 200]));
  const failed = entry(report, 'open-pkg');
  assert.equal(failed.code, 'WINDOW_NOT_FOUND');
  assert.match(failed.message, /has no clickable control at the recorded point 200,200/);
  assert.deepEqual(callsOf(world, 'clickPoint'), []);
});

test('without a focused window the only non-minimized window stands in and is focused once', async t => {
  const { world, run } = finderWorld(t, {
    windows: [
      { ...retitledWindow('w-98', '下载', 'README.md'), minimized: true },
      retitledWindow('w-97', '桌面', 'README.md'),
    ],
    focused: 'w-missing',
  });
  const report = await run(fallbackClickFlow());
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  const passed = entry(report, 'click-control');
  assert.equal(passed.windowFallback?.reason, 'sole_normal');
  assert.equal(passed.windowFallback?.actualWindowId, 'w-97');
  assert.deepEqual(callsOf(world, 'focusWindow'), [['focusWindow', 'w-97']]);
  // The proof runs before the window is raised.
  const order = world.state.calls.map(call => call[0]);
  assert.ok(order.indexOf('snapshotWindow') < order.indexOf('focusWindow'));
  assert.deepEqual(callsOf(world, 'click'), [['click', '@w97:e1']]);
});

test('two non-minimized windows without a focused one use the first target-proven window', async t => {
  const { world, run } = finderWorld(t, {
    windows: [
      retitledWindow('w-98', '下载', 'README.md'),
      retitledWindow('w-97', '桌面', 'README.md'),
    ],
    focused: 'w-missing',
  });
  const report = await run(fallbackClickFlow());
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  const passed = entry(report, 'click-control');
  assert.deepEqual(passed.windowFallback, {
    reason: 'target', recordedTitle: 'git', actualTitle: '下载', actualWindowId: 'w-98',
  });
  assert.deepEqual(callsOf(world, 'click'), [['click', '@w98:e1']]);
  assert.deepEqual(callsOf(world, 'snapshotWindow').map(call => call[1]), ['w-98'],
    'the first window whose tree proves the target is the default');
});

test('a secure target in the fallback window is refused', async t => {
  const secure = retitledWindow('w-97', '桌面', 'README.md');
  // The fixture's tree is window › outline › row › statictext; the secure flag
  // belongs to the control the step addresses.
  secure.data.tree.children[0].children[0].children[0].secure = true;
  const { world, run } = finderWorld(t, {
    windows: [{ ...retitledWindow('w-98', '下载', 'notes.txt'), minimized: true }, secure],
    focused: 'w-missing',
  });
  const report = await run(fallbackClickFlow());
  const failed = entry(report, 'click-control');
  assert.equal(failed.code, 'UNSAFE_TARGET');
  // The proof refuses before the candidate is raised, so the secure window is
  // neither focused nor clicked.
  assert.deepEqual([callsOf(world, 'click'), callsOf(world, 'focusWindow')], [[], []]);
});

test('the window a fallback bound to disappearing stops the run without a second switch', async t => {
  const { world, run } = finderWorld(t, {
    windows: [
      retitledWindow('w-98', '下载', 'notes.txt'),
      retitledWindow('w-97', '桌面', 'README.md'),
    ],
    focused: 'w-97',
    hooks: {
      // The first click succeeds; the window it landed in closes right after.
      click(state) {
        state.windows = state.windows.filter(window => window.id !== 'w-97');
        state.focused = 'w-98';
      },
    },
  });
  const report = await run(fallbackClickFlow(2));
  assert.deepEqual(callsOf(world, 'click'), [['click', '@w97:e1']]);
  const stopped = entry(report, 'click-again-1');
  assert.equal(stopped.code, 'WINDOW_CHANGED');
  assert.match(stopped.message, /does not switch a second time/);
  assert.deepEqual(callsOf(world, 'focusWindow'), []);
});

// --- Deferred path preflight (HAOC-119) ---------------------------------------
// A flow that installs the app before it uses it cannot fail before that
// install. The pin is still proven at the first real use, and an existing path
// that holds another bundle still stops before any desktop call.

const target = 'com.example.CuekeeperTest';
const targetPath = '/Applications/CuekeeperTest.app';
const targetScope = { kind: 'window', app: target, windowKey: 'target', windowTitle: 'CuekeeperTest' };

/** One fake install state that can flip the pinned path into existence. */
function installStateFake(state) {
  return {
    async appInstalled(app, options) {
      assert.equal(app, target);
      assert.equal(options.path, targetPath);
      state.reads += 1;
      if (state.reads >= 2) state.installed = true;
      return { installed: state.installed, evidence: state.installed ? ['bundle'] : [] };
    },
    async fileEvidence() { throw new Error('a file wait is not part of this flow'); },
  };
}

/** An install followed by the first real use of the installed app. */
function installThenUseFlow() {
  return parseFlowV2({
    version: 2, id: 'install-then-use', name: 'Install then use',
    appPaths: { [target]: targetPath },
    steps: [
      {
        id: 'wait-installed', kind: 'wait', scope: { kind: 'app', app: target }, timeoutMs: 5000,
        check: { kind: 'app_installed', equals: true },
      },
      { id: 'launch-target', kind: 'launch_app', scope: { kind: 'app', app: target }, focusAfter: targetScope },
      {
        id: 'click-open', kind: 'click', scope: targetScope,
        target: { kind: 'element', role: 'button', name: 'Continue' },
      },
    ],
  });
}

/** The afterOpen hook that installation and launch produce in the fake world. */
function opensTarget(state) {
  state.apps.set(target, [{ pid: 801, startedAt: '801.1', bundleId: target, bundlePath: targetPath }]);
  state.windows.push(windowRecord({
    id: 'w-51', app: target, pid: 801, title: 'CuekeeperTest', fields: [['name', '@w51:e1']],
  }));
  state.focused = 'w-51';
}

function targetIdentityOptions(state, bundleId = target) {
  return {
    appPath: () => targetPath,
    pathToBundle: { [targetPath]: bundleId },
    present: path => path !== targetPath || state.installed,
  };
}

test('a pinned path that does not exist yet is proven after the install, not before', async t => {
  const state = { reads: 0, installed: false };
  const world = harness(t, {
    hooks: { afterOpen: opensTarget },
    identityOptions: targetIdentityOptions(state),
  });

  const report = await world.run(installThenUseFlow(), {
    installState: installStateFake(state),
  });

  assert.equal(report.status, 'passed', JSON.stringify(report.entries, null, 2));
  assert.deepEqual(report.entries.map(item => item.status), ['passed', 'passed', 'passed']);
  // The wait ran before the path existed; the launch is the first desktop call
  // and it opened the exact installed bundle.
  assert.deepEqual(callsOf(world.world, 'open'), [['open', targetPath, false]]);
  assert.deepEqual(callsOf(world.world, 'click'), [['click', '@w51:e9']]);
  // Only after the window was read is the app reported verified.
  assert.deepEqual(report.appIdentities, [{ app: target, mode: 'bundle_path', status: 'verified' }]);
});

test('a pinned path that never appears stops at its first use with APP_PATH_INVALID', async t => {
  const state = { reads: 0, installed: false };
  const world = harness(t, { identityOptions: targetIdentityOptions(state) });
  const flow = parseFlowV2({
    version: 2, id: 'never-installed', name: 'Never installed',
    appPaths: { [target]: targetPath },
    steps: [
      { id: 'launch-target', kind: 'launch_app', scope: { kind: 'app', app: target } },
      {
        id: 'click-open', kind: 'click', scope: targetScope,
        target: { kind: 'element', role: 'button', name: 'Continue' },
      },
    ],
  });

  const report = await world.run(flow);

  assert.equal(report.status, 'blocked');
  assert.equal(entry(report, 'launch-target').code, 'APP_PATH_INVALID');
  assert.equal(entry(report, 'click-open').status, 'skipped');
  // The failure names the step that needed the app and never binds another copy.
  assert.deepEqual(report.appIdentities, [{
    app: target, mode: 'bundle_path', status: 'blocked', code: 'APP_PATH_INVALID',
    reason: 'invalid_bundle_path', entryId: 'launch-target',
  }]);
  assert.deepEqual(world.world.state.calls, [], 'nothing is launched, focused or read');
});

test('an installed path holding another bundle still fails closed at first use', async t => {
  const state = { reads: 0, installed: false };
  const world = harness(t, {
    hooks: { afterOpen: opensTarget },
    // The install lands, but the pinned path now declares a different bundle.
    identityOptions: targetIdentityOptions(state, 'com.example.Other'),
  });

  const report = await world.run(installThenUseFlow(), { installState: installStateFake(state) });

  assert.equal(report.status, 'blocked');
  assert.equal(entry(report, 'wait-installed').status, 'passed');
  assert.equal(entry(report, 'launch-target').code, 'APP_PATH_INVALID');
  assert.deepEqual(report.appIdentities, [{
    app: target, mode: 'bundle_path', status: 'blocked', code: 'APP_PATH_INVALID',
    reason: 'bundle_id_mismatch', entryId: 'launch-target',
  }]);
  assert.deepEqual(callsOf(world.world, 'open'), [], 'another bundle is never opened');
  assert.deepEqual(callsOf(world.world, 'click'), []);
});

test('an app_installed wait reads evidence without touching the missing pin', async t => {
  const state = { reads: 0, installed: false };
  const world = harness(t, { identityOptions: targetIdentityOptions(state) });
  const flow = parseFlowV2({
    version: 2, id: 'install-evidence', name: 'Install evidence',
    appPaths: { [target]: targetPath },
    steps: [
      {
        id: 'wait-installed', kind: 'wait', scope: { kind: 'app', app: target }, timeoutMs: 5000,
        check: { kind: 'app_installed', equals: true },
      },
    ],
  });

  const report = await world.run(flow, { installState: installStateFake(state) });

  assert.equal(report.status, 'passed');
  assert.equal(state.reads >= 2, true);
  assert.deepEqual(world.world.state.calls, []);
  // A deferred pin that was never used is not reported verified.
  assert.deepEqual(report.appIdentities, [{
    app: target, mode: 'bundle_path', status: 'blocked', code: 'APP_UNVERIFIED',
    reason: 'preflight_deferred',
  }]);
});

test('a deferred app is verified only after its window is bound', async t => {
  const state = { reads: 0, installed: true };
  const world = harness(t, {
    hooks: { afterOpen: opensTarget },
    identityOptions: targetIdentityOptions(state),
  });
  const flow = parseFlowV2({
    version: 2, id: 'deferred-then-used', name: 'Deferred then used',
    appPaths: { [target]: targetPath },
    steps: [
      { id: 'launch-target', kind: 'launch_app', scope: { kind: 'app', app: target }, focusAfter: targetScope },
      {
        id: 'click-open', kind: 'click', scope: targetScope,
        target: { kind: 'element', role: 'button', name: 'Continue' },
      },
    ],
  });

  const report = await world.run(flow);

  assert.equal(report.status, 'passed', JSON.stringify(report.entries, null, 2));
  assert.deepEqual(report.appIdentities, [{ app: target, mode: 'bundle_path', status: 'verified' }]);
  assert.deepEqual(callsOf(world.world, 'click'), [['click', '@w51:e9']]);
});

// --- Finder-style rename -------------------------------------------------------

/** A Finder list view: the file name is a textfield value inside the first cell. */
function renameWindow() {
  return {
    id: 'w-1', app: textedit, pid: 601, title: 'cuekeeper-demo',
    data: {
      complete: true,
      window: { id: 'w-1', title: 'cuekeeper-demo' },
      tree: {
        role: 'window', name: 'cuekeeper-demo', ref_id: '@w1:e1',
        bounds: { x: 100, y: 100, width: 800, height: 600 },
        children: [{
          role: 'outline', name: '列表视图', ref_id: '@w1:e2',
          bounds: { x: 110, y: 150, width: 700, height: 400 },
          children: [{
            role: 'treeitem', ref_id: '@w1:e3',
            bounds: { x: 110, y: 160, width: 700, height: 20 },
            available_actions: ['Click'],
            children: [
              {
                role: 'cell', ref_id: '@w1:e4', bounds: { x: 130, y: 160, width: 300, height: 20 },
                children: [
                  { role: 'image', ref_id: '@w1:e5', bounds: { x: 130, y: 162, width: 16, height: 16 } },
                  {
                    role: 'textfield', ref_id: '@w1:e6', value: 'manifest.json',
                    bounds: { x: 150, y: 160, width: 120, height: 20 },
                    available_actions: ['Click', 'SetValue'],
                  },
                ],
              },
              {
                role: 'cell', name: '今天 10:00', ref_id: '@w1:e7',
                bounds: { x: 500, y: 160, width: 120, height: 20 },
                children: [{
                  role: 'statictext', name: '今天 10:00', ref_id: '@w1:e8',
                  bounds: { x: 500, y: 160, width: 100, height: 20 },
                }],
              },
            ],
          }],
        }, {
          role: 'textfield', name: 'notes', ref_id: '@w1:e9',
          bounds: { x: 200, y: 500, width: 300, height: 24 },
          available_actions: ['Click', 'SetValue'], states: ['focused'],
        }],
      },
    },
  };
}

const renameScope = {
  kind: 'window', app: textedit, windowKey: 'demo', windowTitle: 'cuekeeper-demo',
};

test('a recorded rename replays through the menu and focuses the inline editor', async t => {
  const menu = {
    complete: true,
    tree: {
      role: 'menu', name: '列表视图',
      children: [{
        role: 'menuitem', name: '重新命名', ref_id: '@menu:e1',
        bounds: { x: 300, y: 300, width: 120, height: 22 },
        available_actions: ['Click'],
      }],
    },
  };
  const world = harness(t, {
    headed: true,
    windows: [renameWindow()],
    focused: 'w-1',
    menu,
    apps: {
      [textedit]: [{ pid: 601, startedAt: '601.1', bundleId: textedit, bundlePath: appPaths[textedit] }],
    },
  });
  const flow = parseFlowV2({
    version: 2, id: 'rename-replay', name: 'Rename replay',
    steps: [
      {
        id: 'click-file', kind: 'click', scope: renameScope,
        // Finder reports AXRow to the helper but treeitem in the snapshot.
        target: { kind: 'element', role: 'row', name: 'manifest.json' },
      },
      {
        id: 'open-menu', kind: 'click', scope: renameScope,
        target: { kind: 'element', role: 'outline', name: '列表视图' }, button: 'right',
      },
      {
        id: 'rename', kind: 'click', scope: renameScope,
        target: { kind: 'element', role: 'menuitem', name: '重新命名' },
      },
      {
        id: 'type-name', kind: 'type', scope: renameScope,
        target: { kind: 'element', role: 'textfield' }, text: 'manifest-e2e.json',
      },
      { id: 'commit', kind: 'key', scope: renameScope, key: 'return' },
      {
        id: 'type-normal', kind: 'type', scope: renameScope,
        target: { kind: 'element', role: 'textfield', name: 'notes' }, text: 'plain',
      },
    ],
  });

  const report = await world.run(flow);

  assert.equal(report.status, 'passed', JSON.stringify(report.entries, null, 2));
  // The row click and the right-click both address the treeitem through the
  // row-role family; the recorded role was `row`.
  assert.deepEqual(callsOf(world.world, 'click'),
    [['click', '@w1:e3'], ['click', '@w1:e3']]);
  assert.deepEqual(callsOf(world.world, 'clickSemantic'), [['clickSemantic', '@menu:e1']]);
  // The menu surface is read for the app that owns it, anchored at the control
  // the right click pressed, so the driver can find the layer-101 window.
  assert.deepEqual(callsOf(world.world, 'snapshotSurface'),
    [['snapshotSurface', 'menu', { app: textedit, point: [460, 170] }]]);
  // The rename editor is focused at the name column, not at a neighbouring row.
  assert.deepEqual(callsOf(world.world, 'clickScreen'), [['clickScreen', [174, 170], 'left']]);
  assert.deepEqual(callsOf(world.world, 'typeFocused'),
    [['typeFocused', 'manifest-e2e.json', textedit, { selectAll: true }]]);
  assert.deepEqual(callsOf(world.world, 'press'), [['press', 'return', 'w-1']]);
  // Return ended rename mode: a named field afterwards types normally.
  assert.deepEqual(callsOf(world.world, 'type'), [['type', '@w1:e9', 'plain']]);
});

function reviewTypeFlow(target = { kind: 'element', role: 'textfield', name: 'notes' }) {
  return parseFlowV2({
    version: 2, id: 'review-type', name: 'Review type',
    appPaths: { [textedit]: appPaths[textedit] },
    steps: [{ id: 'type-note', kind: 'type', scope: notesScope, target, text: 'review' }],
  });
}

for (const unreadable of [false, true]) {
  test(`HAOC-175 review: same-title window ${unreadable ? 'unreadable' : 'no unique focus'} sends zero input`, async t => {
    const twin = windowRecord({ id: 'w-23', app: textedit, pid: 601, title: 'QA Notes', fields: [['notes', '@w23:e1']] });
    if (unreadable) twin.data.complete = false;
    const { world, run } = harness(t, { windows: [...initialWindows(), twin], focused: 'w-22' });
    const report = await run(reviewTypeFlow());
    assert.deepEqual({ sent: callsOf(world, 'type'), code: entry(report, 'type-note').code },
      { sent: [], code: 'AMBIGUOUS_TARGET' });
  });
}

test('HAOC-175 review: an absent identifier alone sends zero click input', async t => {
  const { world, run } = finderItemsWorld(t, [{
    role: 'image', ref_id: '@w99:e1',
    bounds: { x: 200, y: 200, width: 120, height: 120 }, states: [],
  }]);
  const report = await run(identifierClickFlow({ kind: 'element', role: 'image', name: '', identifier: 'missing-id' }));
  assert.deepEqual({ sent: callsOf(world, 'click'), code: entry(report, 'click-control').code },
    { sent: [], code: 'NOT_FOUND' });
});

test('HAOC-175 review: an existing indexed paste refuses the wrong remaining duplicate', async t => {
  const { world, run } = harness(t);
  const flow = parseFlowV2({
    version: 2, id: 'review-paste', name: 'Review paste',
    appPaths: { [textedit]: appPaths[textedit] },
    inputs: ['note'],
    steps: [{
      id: 'paste-note', kind: 'paste', scope: notesScope,
      target: { kind: 'element', role: 'textfield', name: 'notes', index: 1 },
      source: { kind: 'input', input: 'note' },
    }],
  });
  const report = await run(flow);
  assert.deepEqual({ sent: callsOf(world, 'press'), code: entry(report, 'paste-note').code },
    { sent: [], code: 'NOT_FOUND' });
});

test('HAOC-175 review: identifier-only type goes to the identified field', async t => {
  const windows = initialWindows();
  const fields = windows[0].data.tree.children[0].children;
  fields[0].name = '';
  fields.push({
    ...fields[0], ref_id: '@w21:e2', states: [],
    native_id: { kind: 'ax_dom_identifier', value: 'recorded-field' },
  });
  const { world, run } = harness(t, { windows });
  const report = await run(reviewTypeFlow({ kind: 'element', role: 'textfield', name: '', identifier: 'recorded-field' }));
  assert.deepEqual({ sent: callsOf(world, 'type'), status: entry(report, 'type-note').status },
    { sent: [['type', '@w21:e2', 'review']], status: 'passed' });
});

test('HAOC-175 review: an ambiguous element in a same-titled window prevents choosing its twin', async t => {
  const twin = windowRecord({
    id: 'w-23', app: textedit, pid: 601, title: 'QA Notes',
    fields: [['notes', '@w23:e1'], ['notes', '@w23:e2']],
  });
  const { world, run } = harness(t, { windows: [...initialWindows(), twin], focused: 'w-22' });
  const report = await run(reviewTypeFlow());
  assert.equal(entry(report, 'type-note').code, 'AMBIGUOUS_TARGET');
  assert.deepEqual(callsOf(world, 'type'), []);
});

test('HAOC-175 review: a same-titled window with unknown bounds prevents point input', async t => {
  const twin = windowRecord({ id: 'w-23', app: textedit, pid: 601, title: 'QA Notes', fields: [] });
  delete twin.data.tree.bounds;
  const { world, run } = harness(t, { windows: [...initialWindows(), twin], headed: true });
  const flow = parseFlowV2({
    version: 2, id: 'review-point', name: 'Review point',
    appPaths: { [textedit]: appPaths[textedit] },
    steps: [{
      id: 'point', kind: 'click', scope: notesScope, target: { kind: 'point', point: [200, 200] },
    }],
  });
  const report = await run(flow);
  assert.equal(entry(report, 'point').code, 'AMBIGUOUS_TARGET');
  assert.deepEqual(callsOf(world, 'clickPoint'), []);
});

test('HAOC-175 review: a name index cannot pick among repeated exact identifiers', async t => {
  const native_id = { kind: 'ax_dom_identifier', value: 'shared' };
  const { world, run } = finderItemsWorld(t, [
    { role: 'image', ref_id: '@w99:e1', native_id },
    { role: 'image', ref_id: '@w99:e2', native_id },
  ]);
  const report = await run(identifierClickFlow({
    kind: 'element', role: 'image', name: '', identifier: 'shared', index: 1,
  }));
  assert.equal(entry(report, 'click-control').code, 'AMBIGUOUS');
  assert.deepEqual(callsOf(world, 'click'), []);
});

test('HAOC-175 review: typing with an identifier preserves the fallback name index', async t => {
  const { world, run } = harness(t);
  const report = await run(reviewTypeFlow({
    kind: 'element', role: 'textfield', name: 'notes', identifier: 'absent', index: 1,
  }));
  assert.equal(entry(report, 'type-note').code, 'NOT_FOUND');
  assert.deepEqual(callsOf(world, 'type'), []);
});

test('HAOC-175 review: a right click with an identifier ignores an earlier click on another element', async t => {
  const { world, run } = finderItemsWorld(t, [
    { role: 'button', name: 'Previous', ref_id: '@w99:e1' },
    {
      role: 'button', ref_id: '@w99:e2',
      native_id: { kind: 'ax_dom_identifier', value: 'right-clicked' },
    },
  ]);
  const flow = identifierClickFlow({ kind: 'element', role: 'button', name: '', identifier: 'right-clicked' });
  const [step] = flow.steps;
  const report = await run(parseFlowV2({
    ...flow,
    steps: [
      { id: 'previous', kind: 'click', scope: step.scope, target: { kind: 'element', role: 'button', name: 'Previous' } },
      { ...step, button: 'right' },
    ],
  }));
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.deepEqual(callsOf(world, 'click'), [['click', '@w99:e1'], ['click', '@w99:e2']]);
});

// HAOC-207: the first input after a window switch proves its target is really
// there. Every case below raises the window with `activate_app` and then presses
// one control, so only that first press pays the wait.

/** A raised window, then one control pressed in it. */
function readinessFlow(step) {
  return parseFlowV2({
    version: 2,
    id: 'readiness',
    name: 'Readiness',
    appPaths: { [textedit]: appPaths[textedit] },
    inputs: ['note'],
    steps: [
      { id: 'activate', kind: 'activate_app', scope: { kind: 'app', app: textedit } },
      step,
    ],
  });
}

const pressContinue = {
  id: 'press', kind: 'click', scope: notesScope,
  target: { kind: 'element', role: 'button', name: 'Continue' },
};

/**
 * Rewrites the notes window each time a step reads it, so a test can model an
 * app that paints its controls a few hundred milliseconds after its window was
 * raised. `script(window, readIndex)` runs before the snapshot is returned.
 */
function paintOnRead(world, script) {
  const reads = new Map();
  const real = world.desktop.snapshotWindow.bind(world.desktop);
  world.desktop.snapshotWindow = async windowId => {
    const index = (reads.get(windowId) ?? 0) + 1;
    reads.set(windowId, index);
    const window = world.state.windows.find(candidate => candidate.id === windowId);
    if (window) script(window, index);
    return real(windowId);
  };
  return reads;
}

const notesWindowOf = world => world.state.windows.find(window => window.id === 'w-21');
const continueButtonOf = world => notesWindowOf(world).data.tree.children
  .find(child => child.role === 'button' && child.name === 'Continue');

test('HAOC-207: a target that appears after the window was raised is waited for and pressed once', async t => {
  const { world, run } = harness(t);
  const button = continueButtonOf(world);
  const reads = paintOnRead(world, (window, index) => {
    const present = window.data.tree.children.includes(button);
    // The first read of the freshly raised window cannot see the control yet.
    if (index === 1 && present) {
      window.data.tree.children = window.data.tree.children.filter(child => child !== button);
    } else if (index > 1 && !present) {
      window.data.tree.children = [...window.data.tree.children, button];
    }
  });

  const report = await run(readinessFlow(pressContinue));

  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.deepEqual(callsOf(world, 'click'), [['click', '@w21:e9']], 'exactly one press was delivered');
  assert.ok(reads.get('w-21') >= 3, `the gate read the window until the control settled (${reads.get('w-21')})`);
  assert.ok(entry(report, 'press').durationMs >= 150,
    `the press waited for the second agreeing read (${entry(report, 'press').durationMs} ms)`);
});

test('HAOC-207: a control whose bounds move twice is pressed only after they hold still', async t => {
  const { world, run } = harness(t);
  const button = continueButtonOf(world);
  const original = { ...button.bounds };
  const moves = [40, 80, 0];
  paintOnRead(world, (_window, index) => {
    const offset = moves[index - 1] ?? 0;
    button.bounds = { ...original, x: original.x + offset };
  });

  const report = await run(readinessFlow(pressContinue));

  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.deepEqual(callsOf(world, 'click'), [['click', '@w21:e9']]);
  assert.ok(entry(report, 'press').durationMs >= 400,
    `two moving reads and one agreeing pair were waited for (${entry(report, 'press').durationMs} ms)`);
});

test('HAOC-207: a disabled control is pressed only once it becomes enabled', async t => {
  const { world, run } = harness(t);
  const button = continueButtonOf(world);
  paintOnRead(world, (_window, index) => {
    button.states = index <= 2 ? ['disabled'] : [];
  });

  const report = await run(readinessFlow(pressContinue));

  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.deepEqual(callsOf(world, 'click'), [['click', '@w21:e9']]);
  assert.ok(entry(report, 'press').durationMs >= 350,
    `two disabled reads were waited out (${entry(report, 'press').durationMs} ms)`);
});

test('HAOC-207: a control that never becomes enabled stops the step as TARGET_NOT_READY with zero input', async t => {
  const { world, run } = harness(t);
  const button = continueButtonOf(world);
  paintOnRead(world, () => { button.states = ['disabled']; });

  const report = await run(readinessFlow(pressContinue));

  assert.equal(report.status, 'failed');
  assert.equal(entry(report, 'press').code, 'TARGET_NOT_READY');
  assert.match(entry(report, 'press').message, /button "Continue" is still disabled/);
  assert.deepEqual(callsOf(world, 'click'), [], 'no press was ever sent');
  assert.ok(entry(report, 'press').durationMs >= 1400,
    `the wait was bounded, not endless (${entry(report, 'press').durationMs} ms)`);
});

test('HAOC-207: a control that never stops moving stops the step as TARGET_NOT_READY with zero input', async t => {
  const { world, run } = harness(t);
  const button = continueButtonOf(world);
  const original = { ...button.bounds };
  paintOnRead(world, (_window, index) => {
    button.bounds = { ...original, x: original.x + index * 7 };
  });

  const report = await run(readinessFlow(pressContinue));

  assert.equal(report.status, 'failed');
  assert.equal(entry(report, 'press').code, 'TARGET_NOT_READY');
  assert.match(entry(report, 'press').message, /still changing between reads/);
  assert.deepEqual(callsOf(world, 'click'), []);
});

test('HAOC-207: a step with no switch before it reads the tree once and does not wait', async t => {
  const { world, run } = harness(t);
  const reads = paintOnRead(world, () => {});

  const report = await run(parseFlowV2({
    version: 2, id: 'no-switch', name: 'No switch',
    appPaths: { [textedit]: appPaths[textedit] },
    steps: [pressContinue],
  }));

  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.deepEqual(callsOf(world, 'click'), [['click', '@w21:e9']]);
  assert.equal(reads.get('w-21'), 1, 'the step read the window once: no readiness proof ran');
  assert.ok(entry(report, 'press').durationMs < 100,
    `the step did not wait (${entry(report, 'press').durationMs} ms)`);
});

test('HAOC-207: typing after a switch waits for its field, then types once', async t => {
  const { world, run } = harness(t);
  const fields = notesWindowOf(world).data.tree.children[0].children;
  const field = fields.find(node => node.name === 'notes');
  const reads = paintOnRead(world, (window, index) => {
    const scrollarea = window.data.tree.children[0];
    const present = scrollarea.children.includes(field);
    if (index === 1 && present) {
      scrollarea.children = scrollarea.children.filter(node => node !== field);
    } else if (index > 1 && !present) {
      scrollarea.children = [...scrollarea.children, field];
    }
  });

  const report = await run(readinessFlow({
    id: 'type', kind: 'type', scope: notesScope,
    target: { kind: 'element', role: 'textfield', name: 'notes' }, input: 'note',
  }));

  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.deepEqual(callsOf(world, 'type'), [['type', '@w21:e1', 'draft text']]);
  assert.ok(reads.get('w-21') >= 3, 'the gate waited for the field to appear');
});

test('HAOC-207: a key after a switch waits for the window bounds to hold still', async t => {
  const { world, run } = harness(t);
  const window = notesWindowOf(world);
  const original = { ...window.data.tree.bounds };
  paintOnRead(world, (_window, index) => {
    window.data.tree.bounds = index === 1
      ? { ...original, width: original.width - 40 }
      : { ...original };
  });

  const report = await run(readinessFlow({ id: 'key', kind: 'key', scope: notesScope, key: 'a' }));

  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.deepEqual(callsOf(world, 'press').map(call => call[1]), ['a']);
  assert.ok(entry(report, 'key').durationMs >= 150, 'the key waited for a stable window');
});

test('HAOC-207: a ready target whose press still fails goes to the click recovery, not the gate', async t => {
  const { world, run } = harness(t, {
    hooks: {
      click(state, ref) {
        if (state.calls.filter(call => call[0] === 'click').length === 1) {
          throw new DesktopFault('ACTION_FAILED', 'click', 'the control rejected AXPress');
        }
      },
    },
  });

  const report = await run(readinessFlow(pressContinue));

  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.deepEqual(callsOf(world, 'click').map(call => call[1]), ['@w21:e9', '@w21:e9'],
    'the gate delivered nothing extra: the recovery retried the recorded control once');
  assert.match(entry(report, 'press').message, /retried once against a re-read snapshot/);
});

// HAOC-207 review (HAOC-209): the seven failure scenarios the reviewer
// reproduced against head 463a143, plus the evidence the proof must expose.

/** A Finder window with a tree the test spells out. */
function finderWindow(id, title, children) {
  return {
    id, app: finderApp, pid: 700, title,
    data: {
      complete: true,
      window: { id, title },
      tree: { role: 'window', name: title, bounds: { x: 100, y: 100, width: 800, height: 600 }, children },
    },
  };
}

/** A raised Finder window, then one step in a window with the recorded title. */
function finderReadinessFlow(step, windowTitle = 'cuekeeper-demo') {
  return parseFlowV2({
    version: 2,
    id: 'finder-readiness',
    name: 'Finder readiness',
    appPaths: { [finderApp]: finderPath },
    steps: [
      { id: 'activate', kind: 'activate_app', scope: { kind: 'app', app: finderApp } },
      { ...step, scope: { kind: 'window', app: finderApp, windowKey: 'finder', windowTitle } },
    ],
  });
}

/** Records when the driver read a window, so a test can measure the proof's interval. */
function timeSnapshots(world, windowId) {
  const times = [];
  const real = world.desktop.snapshotWindow.bind(world.desktop);
  world.desktop.snapshotWindow = async id => {
    const snapshot = await real(id);
    if (id === windowId) times.push(performance.now());
    return snapshot;
  };
  return times;
}

const finderClick = {
  id: 'press', kind: 'click', count: 1,
  scope: notesScope,
  target: { kind: 'element', role: 'button', name: 'Continue' },
};

test('HAOC-207 review: two agreeing reads land 150–250 ms apart and the press uses the newest read', async t => {
  const { world, run } = harness(t);
  const button = continueButtonOf(world);
  paintOnRead(world, (_window, index) => {
    // The window repaints the control under a new reference after the first read.
    if (index >= 2) button.ref_id = '@w21:e90';
  });
  const times = timeSnapshots(world, 'w-21');

  const report = await run(readinessFlow(pressContinue));

  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.deepEqual(callsOf(world, 'click'), [['click', '@w21:e90']],
    'the press used the reference of the snapshot the proof accepted');
  assert.ok(times.length >= 2, `the proof read the window at least twice (${times.length})`);
  const interval = times[1] - times[0];
  assert.ok(interval >= 150 && interval <= 300,
    `the agreeing reads were ${Math.round(interval)} ms apart, inside the 150–250 ms probe interval`);
});

test('HAOC-207 review: a snapshot that lands after the deadline is refused and never pressed', async t => {
  const { world, run } = harness(t);
  const real = world.desktop.snapshotWindow.bind(world.desktop);
  let reads = 0;
  world.desktop.snapshotWindow = async id => {
    if (id === 'w-21') {
      reads += 1;
      if (reads === 2) await new Promise(resolve => setTimeout(resolve, 2050));
    }
    return real(id);
  };

  const report = await run(readinessFlow(pressContinue));

  assert.equal(report.status, 'failed');
  assert.equal(entry(report, 'press').code, 'TARGET_NOT_READY');
  assert.deepEqual(callsOf(world, 'click'), [], 'a late read is not evidence and delivers nothing');
  assert.ok(entry(report, 'press').durationMs < 2600,
    `the step stopped at its deadline instead of using the late read (${entry(report, 'press').durationMs} ms)`);
});

test('HAOC-207 review: the proof never prepares a window — Finder sidebar clicks stay at zero', async t => {
  const { world, run } = finderWorld(t, {
    windows: [
      finderWindow('w-90', 'Documents', [{
        role: 'outline', bounds: { x: 110, y: 130, width: 200, height: 400 }, children: [{
          role: 'treeitem', name: 'cuekeeper-demo', ref_id: '@w90:e1',
          bounds: { x: 120, y: 150, width: 180, height: 22 }, states: [],
        }],
      }]),
      finderWindow('w-91', 'Downloads', []),
    ],
    focused: 'w-90',
  });

  const report = await run(finderReadinessFlow(finderClick));

  // The fallback candidate does not hold the target. That is a decision, not a
  // slow window, so the step stops before the readiness budget retries it.
  assert.equal(report.status, 'blocked');
  assert.equal(entry(report, 'press').code, 'WINDOW_NOT_FOUND');
  assert.match(entry(report, 'press').message, /does not hold button "Continue"/);
  assert.deepEqual(callsOf(world, 'click'), [], 'the readiness proof is read-only: no sidebar press');
});

test('HAOC-207 review: a read that turns disabled is re-evidenced instead of reused', async t => {
  const { world, run } = harness(t);
  const button = continueButtonOf(world);
  // The first read sees an enabled control; every later read sees it disabled.
  // The enabled read is stale, so the press must never be sent.
  paintOnRead(world, (_window, index) => {
    button.states = index === 1 ? [] : ['disabled'];
  });

  const report = await run(readinessFlow(pressContinue));

  assert.equal(report.status, 'failed');
  assert.equal(entry(report, 'press').code, 'TARGET_NOT_READY');
  assert.match(entry(report, 'press').message, /is still disabled/);
  assert.deepEqual(callsOf(world, 'click'), [], 'the snapshot the press would use shows disabled, so nothing is sent');
});

test('HAOC-207 review: a target only the name/value fallback can prove still clicks after a switch', async t => {
  // Finder's list view names a file in the value of a textfield while the
  // recording addresses it as a row; dispatch resolves it through the fallback,
  // so the proof has to accept it too instead of reporting TARGET_NOT_READY.
  const { world, run } = finderWorld(t, {
    windows: [finderWindow('w-99', 'cuekeeper-demo', [{
      role: 'outline', bounds: { x: 110, y: 130, width: 780, height: 500 }, children: [{
        role: 'row', ref_id: '@w99:e1', bounds: { x: 110, y: 140, width: 780, height: 24 },
        children: [{
          role: 'textfield', value: 'manifest.json', ref_id: '@w99:e2',
          available_actions: ['Press'],
          bounds: { x: 140, y: 142, width: 200, height: 20 }, states: [],
        }],
      }],
    }])],
    focused: 'w-99',
  });

  const report = await run(finderReadinessFlow({
    id: 'open-file', kind: 'click',
    target: { kind: 'element', role: 'row', name: 'manifest.json' },
  }));

  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.deepEqual(callsOf(world, 'click'), [['click', '@w99:e2']]);
});

test('HAOC-207 review: a step with no element target needs real window bounds before it types', async t => {
  const { world, run } = harness(t);
  const window = notesWindowOf(world);
  paintOnRead(world, () => { delete window.data.tree.bounds; });

  const report = await run(readinessFlow({ id: 'key', kind: 'key', scope: notesScope, key: 'a' }));

  assert.equal(report.status, 'failed');
  assert.equal(entry(report, 'key').code, 'TARGET_NOT_READY');
  assert.match(entry(report, 'key').message, /no bounds/);
  assert.deepEqual(callsOf(world, 'press'), [], 'a window without bounds proves nothing, so no key is posted');
});

test('HAOC-207 review: an unreadable same-title candidate is retried inside the budget, not called ambiguous', async t => {
  const { world, run } = harness(t, {
    windows: [
      windowRecord({ id: 'w-21', app: textedit, pid: 601, title: 'QA Notes', fields: [['notes', '@w21:e1']] }),
      windowRecord({ id: 'w-22', app: textedit, pid: 601, title: 'QA Notes', fields: [['draft', '@w22:e1']] }),
    ],
    focused: 'w-21',
  });
  const real = world.desktop.snapshotWindow.bind(world.desktop);
  let tries = 0;
  world.desktop.snapshotWindow = async id => {
    if (id === 'w-22') {
      tries += 1;
      if (tries === 1) throw new Fault('INCOMPLETE_TREE', 'the accessibility tree was still being built');
    }
    return real(id);
  };

  const report = await run(readinessFlow(pressContinue));

  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.deepEqual(callsOf(world, 'click'), [['click', '@w21:e9']]);
  assert.ok(tries >= 2,
    `the unreadable candidate was read again instead of ending the step as ambiguous (${tries})`);
});

test('HAOC-207 review: secure input that starts during the wait stops the first key', async t => {
  const { world, run } = harness(t);
  const real = world.desktop.snapshotWindow.bind(world.desktop);
  let secure = false;
  let reads = 0;
  world.desktop.snapshotWindow = async id => {
    const snapshot = await real(id);
    if (id === 'w-21') {
      reads += 1;
      if (reads === 1) secure = true;
    }
    return snapshot;
  };

  const report = await run(
    readinessFlow({ id: 'key', kind: 'key', scope: notesScope, key: 'a' }),
    { secureInputActive: async () => secure },
  );

  assert.equal(report.status, 'blocked');
  assert.equal(entry(report, 'key').code, 'SECURE_INPUT');
  assert.deepEqual(callsOf(world, 'press'), [], 'the secure gate that ran before the wait is re-checked after it');
});

test('HAOC-207 review: a wait or hover keeps its declared focusAfter and still leaves the next press gated', async t => {
  const withWait = harness(t);
  const waitReport = await withWait.run(parseFlowV2({
    version: 2, id: 'wait-handoff', name: 'Wait hand-off', appPaths: { [textedit]: appPaths[textedit] },
    steps: [
      { id: 'activate', kind: 'activate_app', scope: { kind: 'app', app: textedit } },
      {
        id: 'observe', kind: 'wait', scope: notesScope, focusAfter: draftScope,
        check: { kind: 'window_exists', equals: true }, timeoutMs: 5000,
      },
      pressContinue,
    ],
  }));
  assert.equal(waitReport.status, 'passed', JSON.stringify(waitReport.entries));
  assert.deepEqual(callsOf(withWait.world, 'focusWindow').map(call => call[1]), [],
    'a wait takes no focus, so its declared focusAfter is ignored');
  const waitReads = withWait.world.state.calls.filter(call => call[0] === 'snapshotWindow' && call[1] === 'w-21').length;
  assert.equal(waitReads, 2,
    'the wait did not consume the switch: the following press paid its two-read proof');

  const withHover = harness(t);
  const hoverReport = await withHover.run(parseFlowV2({
    version: 2, id: 'hover-handoff', name: 'Hover hand-off', appPaths: { [textedit]: appPaths[textedit] },
    steps: [
      { id: 'activate', kind: 'activate_app', scope: { kind: 'app', app: textedit } },
      {
        id: 'peek', kind: 'hover', scope: notesScope, focusAfter: draftScope,
        target: { kind: 'element', role: 'button', name: 'Continue' }, durationMs: 0,
      },
      pressContinue,
    ],
  }));
  assert.equal(hoverReport.status, 'passed', JSON.stringify(hoverReport.entries));
  assert.deepEqual(callsOf(withHover.world, 'focusWindow').map(call => call[1]), [],
    'a hover takes no focus, so its declared focusAfter is ignored');
  const hoverReads = withHover.world.state.calls.filter(call => call[0] === 'snapshotWindow' && call[1] === 'w-21').length;
  assert.equal(hoverReads, 3,
    'the hover read once and did not consume the switch: the press paid its two-read proof');
});

// HAOC-207 second review round (HAOC-209): deadline over a hung driver call,
// the targets the two dispatch paths really choose, window identity across a
// rebind, and same-titled selection that keeps missing, ambiguous and driver
// failures apart.

test('HAOC-207 review 2: a snapshot that never answers stops the step at its deadline', async t => {
  const { world, run } = harness(t);
  const real = world.desktop.snapshotWindow.bind(world.desktop);
  let reads = 0;
  let release;
  const held = new Promise(resolve => { release = resolve; });
  world.desktop.snapshotWindow = async id => {
    if (id === 'w-21') {
      reads += 1;
      if (reads === 2) await held;
    }
    return real(id);
  };

  const started = performance.now();
  const report = await run(readinessFlow(pressContinue));
  const elapsed = performance.now() - started;

  assert.equal(report.status, 'failed');
  assert.equal(entry(report, 'press').code, 'TARGET_NOT_READY');
  assert.ok(elapsed < 2700,
    `the deadline ended the wait while the read was still hanging (${Math.round(elapsed)} ms)`);
  assert.deepEqual(callsOf(world, 'click'), [], 'a hanging read proves nothing and delivers nothing');

  // The driver call is still in flight; releasing it later must not turn into input.
  release();
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.deepEqual(callsOf(world, 'click'), [], 'the late result of the released read is dropped');
});

test('HAOC-207 review 2: a right click proves the row its dispatch would press', async t => {
  const { world, run } = finderWorld(t, {
    windows: [finderWindow('w-99', 'cuekeeper-demo', [{
      role: 'outline', name: 'Files', bounds: { x: 110, y: 130, width: 780, height: 500 }, children: [{
        role: 'row', name: 'report.txt', ref_id: '@w99:e1', available_actions: ['RightClick'],
        states: ['selected', 'disabled'],
        bounds: { x: 120, y: 140, width: 400, height: 24 },
      }],
    }])],
    focused: 'w-99',
  });

  const report = await run(finderReadinessFlow({
    id: 'context', kind: 'click', button: 'right',
    target: { kind: 'element', role: 'outline', name: 'Files' },
  }));

  assert.equal(report.status, 'failed');
  assert.equal(entry(report, 'context').code, 'TARGET_NOT_READY');
  assert.match(entry(report, 'context').message, /row "report\.txt" is still disabled/);
  assert.deepEqual(callsOf(world, 'click'), [], 'the disabled row the right click would target is never pressed');
});

test('HAOC-207 review 2: a type step proves the field it would really type into', async t => {
  const { world, run } = harness(t, {
    windows: [{
      id: 'w-21', app: textedit, pid: 601, title: 'QA Notes',
      data: {
        complete: true,
        window: { id: 'w-21', title: 'QA Notes' },
        tree: {
          role: 'window', name: 'QA Notes', bounds: { x: 100, y: 100, width: 800, height: 600 },
          children: [{
            role: 'textfield', name: 'rename', ref_id: '@w21:e1', states: ['focused', 'disabled'],
            bounds: { x: 120, y: 150, width: 600, height: 40 },
          }],
        },
      },
    }],
    focused: 'w-21',
  });

  // An unnamed target is resolved by the text path's own focus heuristics; the
  // proof has to see the same field, disabled, and refuse to type into it.
  const report = await run(readinessFlow({
    id: 'type', kind: 'type', scope: notesScope,
    target: { kind: 'element', role: 'textfield', name: '' }, input: 'note',
  }));

  assert.equal(report.status, 'failed');
  assert.equal(entry(report, 'type').code, 'TARGET_NOT_READY');
  assert.match(entry(report, 'type').message, /is still disabled/);
  assert.deepEqual(callsOf(world, 'type'), []);
  assert.deepEqual(callsOf(world, 'typeFocused'), []);
});

test('HAOC-207 review 2: a window replaced mid-proof starts the two reads over', async t => {
  const { world, run } = harness(t);
  const real = world.desktop.snapshotWindow.bind(world.desktop);
  const order = [];
  world.desktop.snapshotWindow = async id => {
    order.push(id);
    const snapshot = await real(id);
    if (id === 'w-21') {
      // The recorded window is replaced by a same-titled one between reads.
      world.state.windows = world.state.windows.filter(window => window.id !== 'w-21');
      if (!world.state.windows.some(window => window.id === 'w-23')) {
        world.state.windows.push(windowRecord({
          id: 'w-23', app: textedit, pid: 601, title: 'QA Notes', fields: [['notes', '@w23:e1']],
        }));
      }
      world.state.focused = 'w-23';
    }
    return snapshot;
  };

  const report = await run(readinessFlow(pressContinue));

  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.deepEqual(order.slice(0, 3), ['w-21', 'w-23', 'w-23'],
    'the old window does not count toward the two agreeing reads of the new one');
  assert.deepEqual(callsOf(world, 'click'), [['click', '@w23:e9']], 'the new window\'s control is pressed once');
});

test('HAOC-207 review 2: a same-titled window that holds the target only on the second round still clicks', async t => {
  const draft = windowRecord({ id: 'w-22', app: textedit, pid: 601, title: 'QA Notes', fields: [['draft', '@w22:e1']] });
  // Only the window the flow was recorded in has the recorded control.
  draft.data.tree.children = draft.data.tree.children.filter(child => child.name !== 'Continue');
  const { world, run } = harness(t, {
    windows: [
      windowRecord({ id: 'w-21', app: textedit, pid: 601, title: 'QA Notes', fields: [['notes', '@w21:e1']] }),
      draft,
    ],
    focused: 'w-22',
  });
  const button = continueButtonOf(world);
  paintOnRead(world, (window, index) => {
    if (window.id !== 'w-21') return;
    const present = window.data.tree.children.includes(button);
    if (index === 1 && present) {
      window.data.tree.children = window.data.tree.children.filter(child => child !== button);
    } else if (index > 1 && !present) {
      window.data.tree.children = [...window.data.tree.children, button];
    }
  });

  const report = await run(readinessFlow(pressContinue));

  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.deepEqual(callsOf(world, 'click'), [['click', '@w21:e9']],
    'neither window held the target on the first round; the second round proved one and pressed it once');
});

test('HAOC-207 review 2: a driver dependency failure while choosing keeps its own code', async t => {
  const { world, run } = harness(t, {
    windows: [
      windowRecord({ id: 'w-21', app: textedit, pid: 601, title: 'QA Notes', fields: [['notes', '@w21:e1']] }),
      windowRecord({ id: 'w-22', app: textedit, pid: 601, title: 'QA Notes', fields: [['draft', '@w22:e1']] }),
    ],
    focused: 'w-21',
  });
  const real = world.desktop.snapshotWindow.bind(world.desktop);
  let tries = 0;
  world.desktop.snapshotWindow = async id => {
    if (id === 'w-22') {
      tries += 1;
      throw new DesktopFault('DESKTOP_DEPENDENCY', 'snapshot');
    }
    return real(id);
  };

  const report = await run(readinessFlow(pressContinue));

  assert.equal(entry(report, 'press').code, 'DESKTOP_DEPENDENCY',
    'a driver failure is not a readiness wait and must not be retried into TARGET_NOT_READY');
  assert.equal(tries, 1, 'the failing read was not retried');
  assert.deepEqual(callsOf(world, 'click'), []);
});

// HAOC-207 third review round (HAOC-209): a late read must not start a focus
// command, a control-level secure refusal must stop the dispatch, and the text
// target must be unique before any characters are sent.

/** A textedit window whose tree a test spells out. */
function notesWindowTree(children) {
  return {
    id: 'w-21', app: textedit, pid: 601, title: 'QA Notes',
    data: {
      complete: true,
      window: { id: 'w-21', title: 'QA Notes' },
      tree: { role: 'window', name: 'QA Notes', bounds: { x: 100, y: 100, width: 800, height: 600 }, children },
    },
  };
}


test('HAOC-207 review 3: a foreground read released after the deadline starts no focus command', async t => {
  const { world, run } = harness(t);
  const realFocused = world.desktop.focusedWindow.bind(world.desktop);
  let reads = 0;
  let release;
  const held = new Promise(resolve => { release = resolve; });
  world.desktop.focusedWindow = async () => {
    reads += 1;
    // The proof's own foreground observation hangs; the run has to end anyway.
    if (reads === 2) await held;
    return realFocused();
  };

  const started = performance.now();
  const report = await run(readinessFlow({
    id: 'press', kind: 'click', scope: draftScope,
    target: { kind: 'element', role: 'button', name: 'Continue' },
  }));
  const elapsed = performance.now() - started;

  assert.equal(report.status, 'failed');
  assert.equal(entry(report, 'press').code, 'TARGET_NOT_READY');
  assert.ok(elapsed < 2700, `the step ended at its deadline (${Math.round(elapsed)} ms)`);
  assert.deepEqual(callsOf(world, 'focusWindow'), [], 'nothing is focused while the proof is unfinished');

  // The observation the deadline gave up on lands now; it must not become a
  // focus command, and the foreground must not switch.
  release();
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.deepEqual(callsOf(world, 'focusWindow'), [], 'the late foreground read started no focus command');
  assert.equal(world.state.focused, 'w-21', 'the foreground never changed after the run ended');
  assert.deepEqual(callsOf(world, 'click'), []);
});

test('HAOC-207 review 3: a secure focused field is refused before any characters are sent', async t => {
  const { world, run } = harness(t, {
    windows: [notesWindowTree([{
      role: 'textfield', name: 'password', ref_id: '@w21:e1', secure: true, states: ['focused'],
      bounds: { x: 120, y: 150, width: 600, height: 40 },
    }])],
    focused: 'w-21',
  });

  const report = await run(readinessFlow({
    id: 'type', kind: 'type', scope: notesScope,
    target: { kind: 'element', role: 'textfield', name: '' }, input: 'note',
  }));

  assert.equal(report.status, 'blocked');
  assert.equal(entry(report, 'type').code, 'UNSAFE_TARGET');
  assert.match(entry(report, 'type').message, /secure control/);
  assert.deepEqual(callsOf(world, 'type'), [], 'no characters reach a secure field');
  assert.deepEqual(callsOf(world, 'typeFocused'), [], 'no characters reach the first responder either');
  assert.deepEqual(callsOf(world, 'click'), [], 'the field is not clicked for focus first');
});

test('HAOC-207 review 3: a text target that is momentarily ambiguous is re-read and typed once', async t => {
  const twin = {
    role: 'textfield', name: 'notes', ref_id: '@w21:e2', states: [],
    bounds: { x: 120, y: 200, width: 600, height: 40 },
  };
  const { world, run } = harness(t, {
    windows: [notesWindowTree([
      {
        role: 'textfield', name: 'notes', ref_id: '@w21:e1', states: [],
        bounds: { x: 120, y: 150, width: 600, height: 40 },
      },
      twin,
    ])],
    focused: 'w-21',
  });
  paintOnRead(world, (window, index) => {
    // The twin is there for the first read and gone from the second on.
    if (index >= 2 && window.data.tree.children.includes(twin)) {
      window.data.tree.children = window.data.tree.children.filter(child => child !== twin);
    }
  });

  const report = await run(readinessFlow({
    id: 'type', kind: 'type', scope: notesScope,
    target: { kind: 'element', role: 'textfield', name: 'notes' }, input: 'note',
  }));

  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.deepEqual(callsOf(world, 'type'), [['type', '@w21:e1', 'draft text']],
    'the single remaining field is typed into exactly once');
});

test('HAOC-207 review 3: two controls that keep claiming focus are never typed into', async t => {
  const { world, run } = harness(t, {
    windows: [notesWindowTree([
      {
        role: 'textfield', ref_id: '@w21:e1', states: ['focused'],
        bounds: { x: 120, y: 150, width: 600, height: 40 },
      },
      {
        role: 'textfield', ref_id: '@w21:e2', states: ['focused'],
        bounds: { x: 120, y: 220, width: 600, height: 40 },
      },
    ])],
    focused: 'w-21',
  });

  const report = await run(readinessFlow({
    id: 'type', kind: 'type', scope: notesScope,
    target: { kind: 'element', role: 'textfield', name: '' }, input: 'note',
  }));

  assert.equal(report.status, 'failed');
  assert.equal(entry(report, 'type').code, 'TARGET_NOT_READY');
  assert.match(entry(report, 'type').message, /2 editable controls reported focus/);
  assert.deepEqual(callsOf(world, 'type'), []);
  assert.deepEqual(callsOf(world, 'typeFocused'), []);
});

// HAOC-207 fourth review round (HAOC-209): a foreground switch during the
// proof, a secure focused host, and rename-field candidates that cannot be told
// apart.

test('HAOC-207 review 4: the operator taking the foreground during the proof sends no input', async t => {
  const { world, run } = harness(t);
  const real = world.desktop.snapshotWindow.bind(world.desktop);
  let reads = 0;
  world.desktop.snapshotWindow = async id => {
    const snapshot = await real(id);
    if (id === 'w-21') {
      reads += 1;
      // Between the two reads the operator switches to the draft window.
      if (reads === 1) world.state.focused = 'w-99';
    }
    return snapshot;
  };

  const report = await run(readinessFlow(pressContinue));

  assert.equal(report.status, 'blocked');
  assert.equal(entry(report, 'press').code, 'FOCUS_INTERRUPTED');
  assert.deepEqual(callsOf(world, 'click'), [], 'the press is not delivered into a window the run lost');
  assert.deepEqual(callsOf(world, 'focusWindow'), [], 'the run does not take the foreground back');
});

test('HAOC-207 review 4: a secure focused host is refused before the text dispatch', async t => {
  const { world, run } = harness(t, {
    windows: [notesWindowTree([{
      role: 'row', name: 'report.txt', ref_id: '@w21:e1', secure: true, states: ['focused'],
      bounds: { x: 120, y: 150, width: 400, height: 24 },
    }])],
    focused: 'w-21',
  });

  const report = await run(readinessFlow({
    id: 'type', kind: 'type', scope: notesScope,
    target: { kind: 'element', role: 'textfield', name: '' }, input: 'note',
  }));

  assert.equal(report.status, 'blocked');
  assert.equal(entry(report, 'type').code, 'UNSAFE_TARGET');
  assert.match(entry(report, 'type').message, /secure control/);
  assert.deepEqual(callsOf(world, 'typeFocused'), [], 'no characters reach the secure host');
  assert.deepEqual(callsOf(world, 'type'), []);
  assert.deepEqual(callsOf(world, 'click'), [], 'the host is not clicked first either');
});

test('HAOC-207 review 4: two rename fields the same distance away are never typed into', async t => {
  const { world, run } = harness(t, {
    windows: [notesWindowTree([
      {
        role: 'textfield', ref_id: '@w21:e1', states: [],
        // 40 pt above the anchor's centre, which sits at (180, 516).
        bounds: { x: 120, y: 456, width: 120, height: 40 },
      },
      {
        role: 'textfield', ref_id: '@w21:e2', states: [],
        // 40 pt below it: the two are equally close and cannot be told apart.
        bounds: { x: 120, y: 536, width: 120, height: 40 },
      },
      {
        role: 'button', name: 'Continue', ref_id: '@w21:e9', states: [],
        bounds: { x: 120, y: 500, width: 120, height: 32 },
      },
    ])],
    focused: 'w-21',
  });

  const report = await run(parseFlowV2({
    version: 2, id: 'rename-tie', name: 'Rename tie',
    appPaths: { [textedit]: appPaths[textedit] },
    inputs: ['note'],
    steps: [
      // The click anchors the text step to a point between two equal fields.
      { id: 'anchor', kind: 'click', scope: notesScope, target: { kind: 'element', role: 'button', name: 'Continue' } },
      { id: 'activate', kind: 'activate_app', scope: { kind: 'app', app: textedit } },
      {
        id: 'type', kind: 'type', scope: notesScope,
        target: { kind: 'element', role: 'textfield', name: '' }, input: 'note',
      },
    ],
  }));

  assert.equal(report.status, 'failed');
  assert.equal(entry(report, 'type').code, 'TARGET_NOT_READY');
  assert.match(entry(report, 'type').message, /equally close/);
  assert.deepEqual(callsOf(world, 'click').map(call => call[1]), ['@w21:e9'], 'only the anchor was clicked');
  assert.deepEqual(callsOf(world, 'type'), [], 'neither field receives characters');
  assert.deepEqual(callsOf(world, 'typeFocused'), []);
});

// HAOC-219: two windows can carry one recorded title ("下载"), and the target
// may live in only one of them. Choosing between them reads both trees before
// any window is focused — work that is not the stability proof, which stays
// short — and a proof that runs out names every window it read and what each
// one lacked instead of reporting a bare "0 reads".

/** One window record, with the `Continue` control removed from its tree. */
function withoutContinue(window) {
  window.data.tree.children = window.data.tree.children.filter(child => child.name !== 'Continue');
  return window;
}

/** Makes the first read of each window slow, as a folder full of files answers. */
function slowFirstRead(world, delayMs) {
  const seen = new Set();
  const real = world.desktop.snapshotWindow.bind(world.desktop);
  world.desktop.snapshotWindow = async id => {
    if (!seen.has(id)) {
      seen.add(id);
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
    return real(id);
  };
}

test('HAOC-219: a slow same-title choice still finds the window holding the target and presses once', async t => {
  // The operator's foreground is the twin; the recorded control is only in w-21.
  const holder = windowRecord({ id: 'w-21', app: textedit, pid: 601, title: 'QA Notes', fields: [['notes', '@w21:e1']] });
  const twin = withoutContinue(
    windowRecord({ id: 'w-22', app: textedit, pid: 601, title: 'QA Notes', fields: [['draft', '@w22:e1']] }),
  );
  // The app's first window is the twin, so activating it leaves the twin in
  // front — the window that does not hold the recorded control.
  const { world, run } = harness(t, { windows: [twin, holder], focused: 'w-22' });
  // Reading the two candidates and focusing the proved one together outlast the
  // 1500 ms stability proof; on its own that is not a reason to stop.
  slowFirstRead(world, 700);
  const realFocus = world.desktop.focusWindow.bind(world.desktop);
  world.desktop.focusWindow = async windowId => {
    await new Promise(resolve => setTimeout(resolve, 200));
    return realFocus(windowId);
  };

  const started = performance.now();
  const report = await run(readinessFlow(pressContinue));
  const elapsed = performance.now() - started;

  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.deepEqual(callsOf(world, 'click'), [['click', '@w21:e9']],
    'one press, delivered to the window that held the target');
  assert.deepEqual(callsOf(world, 'focusWindow').map(call => call[1]), ['w-21'],
    'the proved window is the one brought forward, not the one that happened to be in front');
  assert.ok(callsOf(world, 'snapshotWindow').some(call => call[1] === 'w-22'),
    'the twin was read while choosing the window');
  assert.match(entry(report, 'press').message, /the one that held its target/);
  assert.ok(elapsed >= 1500,
    `choosing and focusing took longer than the old proof (${Math.round(elapsed)} ms), so the old deadline is the regression`);
});

test('HAOC-219: when no same-title window holds the target the error names each window and sends nothing', async t => {
  // Neither window holds the recorded control (a nosy sibling opened beside it).
  const first = withoutContinue(
    windowRecord({ id: 'w-21', app: textedit, pid: 601, title: 'QA Notes', fields: [['notes', '@w21:e1']] }),
  );
  const twin = withoutContinue(
    windowRecord({ id: 'w-22', app: textedit, pid: 601, title: 'QA Notes', fields: [['draft', '@w22:e1']] }),
  );
  const { world, run } = harness(t, { windows: [first, twin], focused: 'w-21' });

  const report = await run(readinessFlow(pressContinue));

  assert.equal(report.status, 'failed');
  const failed = entry(report, 'press');
  assert.equal(failed.code, 'TARGET_NOT_READY');
  assert.match(failed.message, /2 same-title windows read/);
  assert.match(failed.message, /w-21 "QA Notes" \(\d+ reads?\): no button "Continue"/);
  assert.match(failed.message, /w-22 "QA Notes" \(\d+ reads?\): no button "Continue"/);
  assert.match(failed.message, /0 reads of the bound window/);
  assert.doesNotMatch(failed.message, /the window has not been read yet/,
    'the proof says which windows it read instead of reporting that nothing was read');
  assert.deepEqual(callsOf(world, 'click'), [], 'no window is guessed: zero input');
  assert.deepEqual(callsOf(world, 'focusWindow'), [],
    'no window is brought forward for a target none of them holds');
});

test('HAOC-219: an unreadable same-title candidate is named in the diagnostic', async t => {
  const first = withoutContinue(
    windowRecord({ id: 'w-21', app: textedit, pid: 601, title: 'QA Notes', fields: [['notes', '@w21:e1']] }),
  );
  const unreadable = windowRecord({ id: 'w-22', app: textedit, pid: 601, title: 'QA Notes', fields: [['draft', '@w22:e1']] });
  const { world, run } = harness(t, { windows: [first, unreadable], focused: 'w-22' });
  const real = world.desktop.snapshotWindow.bind(world.desktop);
  world.desktop.snapshotWindow = async id => {
    if (id === 'w-22') throw new Fault('INCOMPLETE_TREE', 'the accessibility tree was still being built');
    return real(id);
  };

  const report = await run(readinessFlow(pressContinue));

  assert.equal(report.status, 'failed');
  const failed = entry(report, 'press');
  assert.equal(failed.code, 'TARGET_NOT_READY');
  assert.match(failed.message, /w-22 "QA Notes" \(\d+ reads?\): read failed \(INCOMPLETE_TREE\)/,
    'the window that could not be read is reported with its own code');
  assert.match(failed.message, /w-21 "QA Notes" \(\d+ reads?\): no button "Continue"/);
  assert.deepEqual(callsOf(world, 'click'), [], 'an unreadable window is never guessed at');
});

test('HAOC-219: two same-title windows that both hold the target are refused, naming both', async t => {
  // One folder open twice: the target is in both, and the operator's front
  // window is a third same-titled window that has it in neither. Nothing tells
  // the two holders apart, so the gate must refuse instead of picking one.
  const front = withoutContinue(
    windowRecord({ id: 'w-23', app: textedit, pid: 601, title: 'QA Notes', fields: [['scratch', '@w23:e1']] }),
  );
  const first = windowRecord({ id: 'w-21', app: textedit, pid: 601, title: 'QA Notes', fields: [['notes', '@w21:e1']] });
  const second = windowRecord({ id: 'w-22', app: textedit, pid: 601, title: 'QA Notes', fields: [['draft', '@w22:e1']] });
  // Activation raises the app's first window, which is the one without the target.
  const { world, run } = harness(t, { windows: [front, first, second], focused: 'w-23' });

  const report = await run(readinessFlow(pressContinue));

  assert.equal(report.status, 'blocked', 'an ambiguity is a refusal of the run, not a failed delivery');
  const failed = entry(report, 'press');
  assert.equal(failed.code, 'AMBIGUOUS_TARGET');
  assert.match(failed.message, /3 same-title windows read/);
  assert.match(failed.message, /w-21 "QA Notes" \(\d+ reads?\): held button "Continue"/);
  assert.match(failed.message, /w-22 "QA Notes" \(\d+ reads?\): held button "Continue"/);
  assert.match(failed.message, /w-23 "QA Notes" \(\d+ reads?\): no button "Continue"/);
  assert.deepEqual(callsOf(world, 'click'), [], 'neither identical window is guessed at');
});

// HAOC-222 review: the two phases must hold their own monotonic deadline even
// when a driver call blocks the event loop so its timer cannot run, in-flight
// reads must be named, and the two ambiguity reasons must not be confused.

test('HAOC-222 review: a candidate that answers after the selection deadline is refused before any focus', async t => {
  // The twin is read slowly and does not hold the target; w-22 blocks the whole
  // event loop for 3100 ms and then answers that it holds the control. The
  // proof's own timer cannot run inside the block, so only a deadline check on
  // the evidence itself can keep the late answer out.
  const twin = withoutContinue(
    windowRecord({ id: 'w-21', app: textedit, pid: 601, title: 'QA Notes', fields: [['notes', '@w21:e1']] }),
  );
  const holder = windowRecord({ id: 'w-22', app: textedit, pid: 601, title: 'QA Notes', fields: [['draft', '@w22:e1']] });
  const { world, run } = harness(t, { windows: [holder, twin], focused: 'w-22' });
  const real = world.desktop.snapshotWindow.bind(world.desktop);
  let blocked = false;
  world.desktop.snapshotWindow = async id => {
    if (id === 'w-22' && !blocked) {
      blocked = true;
      // Block the loop without spinning the CPU: the proof's timer cannot run,
      // so only a deadline check on the evidence itself can refuse it.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3100);
    }
    return real(id);
  };

  const report = await run(readinessFlow(pressContinue));

  assert.equal(report.status, 'failed');
  const failed = entry(report, 'press');
  assert.equal(failed.code, 'TARGET_NOT_READY');
  assert.match(failed.message, /while its window was being chosen/);
  assert.deepEqual(callsOf(world, 'focusWindow'), [],
    'a window choice that landed after its deadline is not brought forward');
  assert.deepEqual(callsOf(world, 'click'), [], 'no late evidence becomes input');
});

test('HAOC-222 review: a candidate read that never answers is named and stops further reads', async t => {
  const hanging = withoutContinue(
    windowRecord({ id: 'w-21', app: textedit, pid: 601, title: 'QA Notes', fields: [['notes', '@w21:e1']] }),
  );
  const twin = windowRecord({ id: 'w-22', app: textedit, pid: 601, title: 'QA Notes', fields: [['draft', '@w22:e1']] });
  const { world, run } = harness(t, { windows: [hanging, twin], focused: 'w-22' });
  const real = world.desktop.snapshotWindow.bind(world.desktop);
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const originalNow = performance.now.bind(performance);
  t.after(() => { delete performance.now; });
  let offset = 0;
  let frozen;
  performance.now = () => (frozen ?? originalNow() + offset);
  const jumpClock = () => {
    if (frozen !== undefined) return;
    // The selection phase waits up to unreadableWindowMaxTimeoutMs (90s) for
    // a candidate read that never answers. Jump the injected monotonic clock
    // past that cap while the read is outstanding, so the same
    // deadline-exhaustion path runs without waiting 90 real seconds.
    frozen = originalNow() + 120_000;
  };
  let listCalls = 0;
  const listAllWindows = world.desktop.listAllWindows.bind(world.desktop);
  world.desktop.listAllWindows = async (...args) => {
    listCalls += 1;
    // The activate_app step reads the inventory once; the second inventory
    // call is the click step's window selection. Bring the injected clock
    // close to the selection deadline so its first wait is short.
    if (listCalls === 2) offset = 2_000;
    return listAllWindows(...args);
  };
  world.desktop.snapshotWindow = async id => {
    if (id === 'w-21') {
      jumpClock();
      await held;
    }
    return real(id);
  };

  let report;
  try {
    report = await run(readinessFlow(pressContinue));
  } finally {
    delete performance.now;
  }

  assert.equal(report.status, 'failed');
  const failed = entry(report, 'press');
  assert.equal(failed.code, 'TARGET_NOT_READY');
  assert.match(failed.message, /w-21 "QA Notes" \(1 read\): the read had not answered/,
    'the window whose read never answered is named, with its attempt count');
  assert.doesNotMatch(failed.message, /the window has not been read yet/);
  assert.deepEqual(callsOf(world, 'click'), []);
  assert.deepEqual(callsOf(world, 'focusWindow'), []);

  // The released read must not become the reason to start the next candidate.
  const readsOf = () => callsOf(world, 'snapshotWindow').map(call => call[1]);
  assert.deepEqual(readsOf(), [], 'the hanging read is not even recorded as an answered read');
  release();
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.ok(!readsOf().includes('w-22'),
    'after the deadline no further candidate read is started');
});

test('HAOC-222 review: one holder plus one ambiguous window is reported as ambiguity, not as several holders', async t => {
  // w-21 addresses the control exactly once; w-22 has two controls under the
  // recorded name; w-23 lacks it. The recorded window could be the ambiguous one,
  // so the choice is refused — and the message must say why, not claim two
  // windows hold the control.
  const holder = windowRecord({ id: 'w-21', app: textedit, pid: 601, title: 'QA Notes', fields: [['notes', '@w21:e1']] });
  const ambiguous = windowRecord({ id: 'w-22', app: textedit, pid: 601, title: 'QA Notes', fields: [['draft', '@w22:e1']] });
  ambiguous.data.tree.children = [
    ...ambiguous.data.tree.children.filter(child => child.role !== 'button'),
    { role: 'button', name: 'Continue', ref_id: '@w22:e8', states: [], bounds: { x: 120, y: 480, width: 120, height: 32 } },
    { role: 'button', name: 'Continue', ref_id: '@w22:e9', states: [], bounds: { x: 260, y: 480, width: 120, height: 32 } },
  ];
  const bare = withoutContinue(
    windowRecord({ id: 'w-23', app: textedit, pid: 601, title: 'QA Notes', fields: [['scratch', '@w23:e1']] }),
  );
  const { world, run } = harness(t, { windows: [holder, ambiguous, bare], focused: 'w-21' });

  const report = await run(readinessFlow(pressContinue));

  assert.equal(report.status, 'blocked');
  const failed = entry(report, 'press');
  assert.equal(failed.code, 'AMBIGUOUS_TARGET');
  assert.match(failed.message, /w-22 "QA Notes" cannot prove button "Continue"/,
    'the window whose own tree is ambiguous is named as such');
  assert.doesNotMatch(failed.message, /More than one window titled "QA Notes" holds/,
    'a single holder plus an ambiguous sibling is not "several windows hold it"');
  assert.match(failed.message, /w-21 "QA Notes" \(\d+ reads?\): held button "Continue"/);
  assert.match(failed.message, /w-23 "QA Notes" \(\d+ reads?\): no button "Continue"/,
    'the window after the ambiguous one is still read, so the message is complete');
  assert.deepEqual(callsOf(world, 'click'), [], 'an ambiguous choice sends no input');
});

// HAOC-222 second review: the deadline must be checked at the real side effect
// and at every driver read, not only where the proof happens to look next.

/** Blocks the event loop for `ms` without spinning the CPU. */
function blockLoop(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

test('HAOC-222 review 2: the first candidate read that lands late starts no second read', async t => {
  const twin = withoutContinue(
    windowRecord({ id: 'w-21', app: textedit, pid: 601, title: 'QA Notes', fields: [['notes', '@w21:e1']] }),
  );
  const holder = windowRecord({ id: 'w-22', app: textedit, pid: 601, title: 'QA Notes', fields: [['draft', '@w22:e1']] });
  const { world, run } = harness(t, { windows: [twin, holder], focused: 'w-21' });
  const real = world.desktop.snapshotWindow.bind(world.desktop);
  world.desktop.snapshotWindow = async id => {
    // w-21 answers only after the selection deadline, with its timer unable to run.
    if (id === 'w-21') blockLoop(3100);
    return real(id);
  };

  const report = await run(readinessFlow(pressContinue));

  assert.equal(report.status, 'failed');
  assert.equal(entry(report, 'press').code, 'TARGET_NOT_READY');
  assert.ok(!callsOf(world, 'snapshotWindow').some(call => call[1] === 'w-22'),
    'the late first read is not a reason to start reading the next candidate');
  assert.deepEqual(callsOf(world, 'focusWindow'), []);
  assert.deepEqual(callsOf(world, 'click'), []);
});

test('HAOC-222 review 2: the last candidate read that lands late cannot decide the ambiguity', async t => {
  const twin = withoutContinue(
    windowRecord({ id: 'w-21', app: textedit, pid: 601, title: 'QA Notes', fields: [['notes', '@w21:e1']] }),
  );
  const ambiguous = windowRecord({ id: 'w-22', app: textedit, pid: 601, title: 'QA Notes', fields: [['draft', '@w22:e1']] });
  ambiguous.data.tree.children = [
    ...ambiguous.data.tree.children.filter(child => child.role !== 'button'),
    { role: 'button', name: 'Continue', ref_id: '@w22:e8', states: [], bounds: { x: 120, y: 480, width: 120, height: 32 } },
    { role: 'button', name: 'Continue', ref_id: '@w22:e9', states: [], bounds: { x: 260, y: 480, width: 120, height: 32 } },
  ];
  const { world, run } = harness(t, { windows: [twin, ambiguous], focused: 'w-21' });
  const real = world.desktop.snapshotWindow.bind(world.desktop);
  world.desktop.snapshotWindow = async id => {
    // The last candidate answers ambiguous, but only after the deadline.
    if (id === 'w-22') blockLoop(3100);
    return real(id);
  };

  const report = await run(readinessFlow(pressContinue));

  assert.equal(report.status, 'failed');
  assert.equal(entry(report, 'press').code, 'TARGET_NOT_READY',
    'a late read is a deadline failure, not evidence that the choice was ambiguous');
  assert.deepEqual(callsOf(world, 'focusWindow'), []);
  assert.deepEqual(callsOf(world, 'click'), [], 'zero input either way');
});

// HAOC-227: a slow accessibility read is not a change. The stability proof's
// budget follows what the reads actually cost, so a target that holds still
// across two slow reads is pressed once; and the tree that chose a same-title
// window is the proof's first read instead of a second whole-tree read.

/** Delays every window read, as a large accessibility tree answers. */
function slowReads(world, delayMs) {
  const real = world.desktop.snapshotWindow.bind(world.desktop);
  world.desktop.snapshotWindow = async id => {
    await new Promise(resolve => setTimeout(resolve, delayMs));
    return real(id);
  };
}

/** How many times the proof read one window. */
const readsOfWindow = (world, windowId) =>
  callsOf(world, 'snapshotWindow').filter(call => call[1] === windowId).length;

test('HAOC-227: two slow reads of a stable target agree and press once', async t => {
  const { world, run } = harness(t);
  // Every read costs 700 ms: one whole read fits the old 1500 ms proof, the
  // second one only fits if the budget follows the read that just happened.
  slowReads(world, 700);

  const report = await run(readinessFlow(pressContinue));

  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.deepEqual(callsOf(world, 'click'), [['click', '@w21:e9']], 'exactly one press was delivered');
  assert.equal(readsOfWindow(world, 'w-21'), 2,
    'the proof compared the target across two reads instead of timing out after the first');
});

test('a target that moves to a newly appeared window is re-bound before input', async t => {
  const first = windowRecord({
    id: 'w-21', app: textedit, pid: 601, title: 'QA Notes', fields: [['notes', '@w21:e1']],
  });
  const { world, run } = harness(t, { windows: [first], focused: 'w-21' });
  const flow = parseFlowV2({
    version: 2,
    id: 'rebind-after-page',
    name: 'Rebind after page',
    appPaths: { [textedit]: appPaths[textedit] },
    steps: [
      { id: 'activate', kind: 'activate_app', scope: { kind: 'app', app: textedit } },
      {
        id: 'press', kind: 'click',
        scope: { kind: 'window', app: textedit, windowKey: 'notes', windowTitle: 'Gone Notes' },
        target: { kind: 'element', role: 'button', name: 'Continue' },
      },
    ],
  });
  const real = world.desktop.snapshotWindow.bind(world.desktop);
  let reads = 0;
  world.desktop.snapshotWindow = async id => {
    if (id === 'w-21') {
      reads += 1;
      if (reads === 2) {
        // The licence pane closes: the old window stays readable but empty,
        // and the next pane is a new window that holds 继续.
        withoutContinue(first);
        world.state.windows.push(windowRecord({
          id: 'w-22', app: textedit, pid: 601, title: 'QA Notes', fields: [['draft', '@w22:e1']],
        }));
      }
    }
    return real(id);
  };
  const report = await run(flow);
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.deepEqual(callsOf(world, 'click'), [['click', '@w22:e9']],
    'the press followed the page to the window that now holds the control');
  assert.equal(entry(report, 'press').windowFallback?.actualWindowId, 'w-22');
});

test('HAOC-227: slow reads of a target that keeps moving still time out with zero input', async t => {
  const { world, run } = harness(t);
  const button = continueButtonOf(world);
  const original = { ...button.bounds };
  paintOnRead(world, (_window, index) => {
    button.bounds = { ...original, x: original.x + index * 7 };
  });
  slowReads(world, 700);

  const started = performance.now();
  const report = await run(readinessFlow(pressContinue));
  const elapsed = performance.now() - started;

  assert.equal(report.status, 'failed');
  const failed = entry(report, 'press');
  assert.equal(failed.code, 'TARGET_NOT_READY');
  assert.match(failed.message, /still changing between reads/);
  const reads = Number(failed.message.match(/\((\d+) reads? of the bound window/)?.[1] ?? 0);
  assert.ok(reads >= 2, `the message names how many slow reads it made (${reads})`);
  assert.match(failed.message, /read 1: button "Continue"/,
    'the message says where each read found the control, not just "1 read"');
  assert.deepEqual(callsOf(world, 'click'), [], 'a moving target is never pressed');
  assert.ok(elapsed < 6000, `the slow proof stayed inside its hard cap (${Math.round(elapsed)} ms)`);
});

test('HAOC-227: slow reads of a missing target fail with zero input', async t => {
  const { world, run } = harness(t);
  paintOnRead(world, window => {
    window.data.tree.children = window.data.tree.children.filter(child => child.name !== 'Continue');
  });
  slowReads(world, 700);

  const report = await run(readinessFlow(pressContinue));

  assert.equal(report.status, 'failed');
  const failed = entry(report, 'press');
  assert.equal(failed.code, 'TARGET_NOT_READY');
  assert.match(failed.message, /is still not provable \(NOT_FOUND\)/);
  const reads = Number(failed.message.match(/\((\d+) reads? of the bound window/)?.[1] ?? 0);
  assert.ok(reads >= 2, `the proof kept reading rather than failing on the first slow read (${reads})`);
  assert.deepEqual(callsOf(world, 'click'), [], 'a target that is not there is never pressed');
});

test('HAOC-227: the tree that chose a same-title window is the proof\'s first read', async t => {
  const holder = windowRecord({ id: 'w-21', app: textedit, pid: 601, title: 'QA Notes', fields: [['notes', '@w21:e1']] });
  const twin = withoutContinue(
    windowRecord({ id: 'w-22', app: textedit, pid: 601, title: 'QA Notes', fields: [['draft', '@w22:e1']] }),
  );
  const { world, run } = harness(t, { windows: [twin, holder], focused: 'w-22' });
  // The agreeing read is the only read after the choice; it sees a fresh tree.
  const real = world.desktop.snapshotWindow.bind(world.desktop);
  let holderReads = 0;
  world.desktop.snapshotWindow = async id => {
    if (id === 'w-21') {
      holderReads += 1;
      if (holderReads === 2) continueButtonOf(world).ref_id = '@w21:e90';
    }
    return real(id);
  };

  const report = await run(readinessFlow(pressContinue));

  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.equal(readsOfWindow(world, 'w-21'), 2,
    'choosing read the holder once and the proof added exactly one agreeing read');
  assert.equal(readsOfWindow(world, 'w-22'), 1, 'the twin was read once while choosing');
  assert.deepEqual(callsOf(world, 'click'), [['click', '@w21:e90']],
    'dispatch uses the newest read, not the tree the choice was made from');
});

// HAOC-227 first review round (HAOC-230): a read is refused against the
// deadline fixed when it started, even when it blocks the event loop so its
// timer cannot run; and a timeout message keeps "no second read completed"
// apart from "the target changed", and never elides the reads it did make.

test('HAOC-227 review: a read that answers after its own deadline is not adopted as proof', async t => {
  const { world, run } = harness(t);
  const real = world.desktop.snapshotWindow.bind(world.desktop);
  let reads = 0;
  world.desktop.snapshotWindow = async id => {
    if (id === 'w-21') {
      reads += 1;
      if (reads === 2) {
        // A real accessibility read can block the event loop. The promise then
        // resolves before its deadline timer gets to run, so a race alone would
        // accept evidence that landed 250 ms past the read's 1500 ms deadline.
        await new Promise(resolve => setTimeout(resolve, 100));
        const until = performance.now() + 1450;
        while (performance.now() < until) { /* blocked driver read */ }
      }
    }
    return real(id);
  };

  const report = await run(readinessFlow(pressContinue));

  assert.equal(report.status, 'failed');
  const failed = entry(report, 'press');
  assert.equal(failed.code, 'TARGET_NOT_READY');
  assert.match(failed.message, /the read answered after its own deadline/);
  assert.match(failed.message, /1 read of the bound window/,
    'the late read is not adopted as a second read');
  assert.deepEqual(callsOf(world, 'click'), [], 'late evidence never becomes input');
  assert.equal(reads, 2, 'the proof did read twice; the second read simply landed late');
});

test('HAOC-227 review: a stable target whose second read never answers is not reported as changing', async t => {
  const { world, run } = harness(t);
  // Each read costs 2200 ms: the first fits the phase cap, the agreeing read
  // cannot, and it is still in flight when the cap stops the proof.
  slowReads(world, 2200);

  const started = performance.now();
  const report = await run(readinessFlow(pressContinue));
  const elapsed = performance.now() - started;

  assert.equal(report.status, 'failed');
  const failed = entry(report, 'press');
  assert.equal(failed.code, 'TARGET_NOT_READY');
  assert.doesNotMatch(failed.message, /still changing between reads/,
    'no change was observed: the second read had not answered');
  assert.match(failed.message, /no second read had completed before the deadline/);
  assert.match(failed.message, /1 read of the bound window/);
  assert.match(failed.message, /read 1: button "Continue" at/,
    'the read that did finish is still reported with its place');
  assert.deepEqual(callsOf(world, 'click'), [], 'nothing is dispatched without the agreeing read');
  assert.ok(elapsed >= 3800 && elapsed < 6000,
    `the proof stopped at its 4000 ms cap (${Math.round(elapsed)} ms)`);
});

test('HAOC-227 review: a timeout message keeps every distinct position it read', async t => {
  const { world, run } = harness(t);
  const button = continueButtonOf(world);
  const original = { ...button.bounds };
  // Every read sees the control somewhere else, so every read is a distinct entry.
  paintOnRead(world, (_window, index) => {
    button.bounds = { ...original, x: original.x + index * 7 };
  });

  const report = await run(readinessFlow(pressContinue));

  assert.equal(report.status, 'failed');
  const failed = entry(report, 'press');
  assert.equal(failed.code, 'TARGET_NOT_READY');
  const reads = Number(failed.message.match(/\((\d+) reads? of the bound window/)?.[1] ?? 0);
  assert.ok(reads >= 5, `the fast proof made several reads (${reads})`);
  for (let index = 1; index <= reads; index += 1) {
    assert.ok(failed.message.includes(`read ${index}:`),
      `read ${index} of ${reads} is named, not elided`);
  }
  assert.ok(!/…|more\)/.test(failed.message), 'no range of reads is folded away');
  const positions = [...failed.message.matchAll(/at (\d+),(\d+) /g)].map(match => `${match[1]},${match[2]}`);
  assert.equal(positions.length, reads, 'each counted read reports where it saw the control');
  assert.equal(new Set(positions).size, positions.length, 'every reported place is a different one');
  assert.deepEqual(callsOf(world, 'click'), []);
});

// HAOC-227 second review round (HAOC-230): the wording follows the reads that
// were really adopted, so three reads are never called one; and a target
// pressed through its parent row keeps both places, which a merged signature
// used to drop from the message entirely.

test('HAOC-227 review 2: three adopted reads are reported as three, with their states', async t => {
  const { world, run } = harness(t);
  const button = continueButtonOf(world);
  const real = world.desktop.snapshotWindow.bind(world.desktop);
  let reads = 0;
  world.desktop.snapshotWindow = async id => {
    if (id === 'w-21') {
      reads += 1;
      // Enabled, disabled, enabled again: the gate still has no agreeing pair,
      // and the fourth read never answers.
      if (reads === 2) button.states = ['disabled'];
      if (reads === 3) button.states = [];
      if (reads === 4) await new Promise(() => { /* a read that never answers */ });
    }
    return real(id);
  };

  const started = performance.now();
  const report = await run(readinessFlow(pressContinue));
  const elapsed = performance.now() - started;

  assert.equal(report.status, 'failed');
  const failed = entry(report, 'press');
  assert.equal(failed.code, 'TARGET_NOT_READY');
  assert.match(failed.message, /3 reads of the bound window/,
    'the message counts the reads it actually adopted');
  assert.match(failed.message, /still changing between reads/);
  assert.doesNotMatch(failed.message, /no second read had completed/,
    'three reads were made; the message must not claim only one completed');
  for (const label of ['read 1:', 'read 2:', 'read 3:']) {
    assert.ok(failed.message.includes(label), `the message names ${label.slice(0, -1)}`);
  }
  assert.match(failed.message, /read 2: button "Continue" at \d+,\d+ \d+×\d+ \(disabled\)/,
    'the disabled read keeps its state');
  assert.deepEqual(callsOf(world, 'click'), [], 'a target without an agreeing pair is never pressed');
  assert.ok(elapsed >= 1300 && elapsed < 2700,
    `the hanging fourth read ends the proof at its deadline (${Math.round(elapsed)} ms)`);
});

test('HAOC-227 review 2: a target pressed through its row keeps both places in the message', async t => {
  const text = {
    role: 'statictext', name: '文稿', ref_id: '@w99:e2',
    bounds: { x: 120, y: 205, width: 100, height: 18 },
  };
  const row = {
    role: 'treeitem', name: '文稿', ref_id: '@w99:e1', available_actions: ['Click'],
    bounds: { x: 110, y: 200, width: 180, height: 24 },
    children: [text],
  };
  const { world, run } = finderWorld(t, {
    windows: [finderWindow('w-99', 'cuekeeper-demo', [{
      role: 'outline', name: '文稿', ref_id: '@w99:e0',
      bounds: { x: 105, y: 120, width: 220, height: 480 },
      children: [row],
    }])],
  });
  const rowBounds = { ...row.bounds };
  const textBounds = { ...text.bounds };
  // Both the recorded statictext and the row that really gets pressed move by
  // one point on every read, so no two reads name the same place.
  paintOnRead(world, (_window, index) => {
    row.bounds = { ...rowBounds, x: rowBounds.x + index };
    text.bounds = { ...textBounds, x: textBounds.x + index };
  });

  const report = await run(finderReadinessFlow({
    id: 'sidebar', kind: 'click',
    target: { kind: 'element', role: 'statictext', name: '文稿' },
  }));

  assert.equal(report.status, 'failed');
  const failed = entry(report, 'sidebar');
  assert.equal(failed.code, 'TARGET_NOT_READY');
  const reads = Number(failed.message.match(/\((\d+) reads? of the bound window/)?.[1] ?? 0);
  assert.ok(reads >= 2, `the proof read until its deadline (${reads})`);
  for (let index = 1; index <= reads; index += 1) {
    assert.ok(failed.message.includes(`read ${index}:`),
      `read ${index} of ${reads} keeps an observation`);
  }
  assert.match(
    failed.message,
    /statictext "文稿" at \d+,\d+ \d+×\d+; pressed via treeitem "文稿" at \d+,\d+ \d+×\d+/,
    'the target and the control that would be pressed are both reported');
  assert.match(failed.message, /still changing between reads/);
  assert.ok(!/…|more\)/.test(failed.message), 'no read is elided');
  assert.deepEqual(callsOf(world, 'click'), [], 'zero input either way');
});


function installerWorld(t, extra = {}) {
  return harness(t, {
    apps: {
      [installerApp]: [{ pid: 800, startedAt: '800.1', bundleId: installerApp, bundlePath: installerPath }],
      [securityAgentApp]: [{ pid: 900, startedAt: '900.1', bundleId: securityAgentApp }],
    },
    focused: 'w-180',
    readBundleId: { [installerPath]: installerApp },
    ...extra,
  });
}

/** One Installer window with a stable button name and an internal identifier. */
function installerWindow(id = 'w-180', title = '安装aTrust', buttons = [
  { name: '同意', ref_id: `@${id.replace('-', '')}:e1` },
  // The identifier moves with AppKit layout; the name is the stable address.
  { name: '取消', ref_id: `@${id.replace('-', '')}:e2`, identifier: '_NS:168' },
]) {
  return {
    id, app: installerApp, pid: 800, title,
    data: {
      complete: true,
      window: { id, title },
      tree: {
        role: 'window', name: title, bounds: { x: 100, y: 100, width: 700, height: 420 }, children: buttons.map((button, index) => ({
          role: 'button', name: button.name, ref_id: button.ref_id,
          ...(button.identifier === undefined ? {} : { identifier: button.identifier }),
          bounds: { x: 120 + index * 180, y: 420, width: 140, height: 32 },
          available_actions: ['AXPress'], states: [],
        })),
      },
    },
  };
}

/** The system authorization sheet: its own window, no password fields read. */
function securityAgentWindow(id = 'w-190') {
  return {
    id, app: securityAgentApp, pid: 900, title: '未命名',
    data: {
      complete: true,
      window: { id, title: '未命名' },
      tree: {
        role: 'window', name: '未命名', bounds: { x: 400, y: 300, width: 500, height: 240 }, children: [{
          role: 'textfield', secure: true, ref_id: `@${id.replace('-', '')}:e2`,
          bounds: { x: 500, y: 380, width: 300, height: 26 }, states: [],
        }, {
          role: 'button', name: '取消', ref_id: `@${id.replace('-', '')}:e1`,
          bounds: { x: 540, y: 470, width: 120, height: 32 }, available_actions: ['AXPress'], states: [],
        }],
      },
    },
  };
}

function finderRowFlow() {
  return parseFlowV2({
    version: 2, id: 'finder-row-open', name: 'Finder row open',
    appPaths: { [finderApp]: finderPath },
    steps: [{
      id: 'open-pkg', kind: 'click', count: 2,
      scope: { kind: 'window', app: finderApp, windowKey: 'downloads', windowTitle: '下载' },
      target: { kind: 'element', role: 'row', name: 'aTrustInstaller.pkg' },
    }],
  });
}

function installerButtonFlow(target, { secure = false } = {}) {
  return parseFlowV2({
    version: 2, id: 'installer-button', name: 'Installer button',
    appPaths: { [installerApp]: installerPath },
    steps: [{
      id: 'agree', kind: 'click',
      scope: { kind: 'window', app: installerApp, windowKey: 'installer-1', windowTitle: '安装aTrust' },
      target: { kind: 'element', role: 'button', ...target },
      ...(secure ? { secure: true } : {}),
    }],
  });
}

/** Finder list row: the file name is the first cell, the row centre is a date. */
function finderPkgWindow(id = 'w-99') {
  return {
    id, app: finderApp, pid: 700, title: '下载',
    data: {
      complete: true,
      window: { id, title: '下载' },
      tree: {
        role: 'window', name: '下载', bounds: { x: 100, y: 100, width: 800, height: 600 }, children: [{
          role: 'outline', name: '列表视图', ref_id: `@${id.replace('-', '')}:e1`,
          bounds: { x: 110, y: 130, width: 780, height: 460 }, children: [{
            role: 'row', ref_id: `@${id.replace('-', '')}:e2`,
            bounds: { x: 110, y: 140, width: 780, height: 24 }, children: [{
              role: 'cell', ref_id: `@${id.replace('-', '')}:e3`,
              bounds: { x: 120, y: 140, width: 320, height: 24 }, available_actions: ['AXOpen'], children: [{
                role: 'textfield', value: 'aTrustInstaller.pkg', ref_id: `@${id.replace('-', '')}:e4`,
                bounds: { x: 140, y: 142, width: 180, height: 20 }, available_actions: ['AXOpen'], states: [],
              }],
            }, {
              role: 'cell', ref_id: `@${id.replace('-', '')}:e5`,
              bounds: { x: 500, y: 140, width: 300, height: 24 }, children: [{
                role: 'statictext', value: '今天 10:00', ref_id: `@${id.replace('-', '')}:e6`,
                bounds: { x: 520, y: 142, width: 100, height: 20 }, states: [],
              }],
            }],
          }],
        }],
      },
    },
  };
}


test('a Finder file double-click presses its name cell, not the row centre', async t => {
  const clicks = [];
  const world = finderWorld(t, {
    headed: true,
    windows: [finderPkgWindow()],
    focused: 'w-99',
    hooks: {
      click(_state, ref, options) { clicks.push({ ref, options }); },
    },
  });
  const report = await world.run(finderRowFlow());

  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.equal(clicks.length, 1);
  assert.equal(clicks[0].ref, '@w99:e4', 'the name textfield is pressed, not the date column');
  assert.equal(clicks[0].options.count, 2);
  assert.deepEqual(callsOf(world.world, 'clickPoint'), []);
});

test('an internal _NS identifier cannot redirect a named button', async t => {
  const clicks = [];
  const world = installerWorld(t, {
    windows: [installerWindow()],
    focused: 'w-180',
    hooks: {
      click(_state, ref) { clicks.push(ref); },
    },
  });
  // The recorded identifier now belongs to 取消; the recorded name is 同意.
  const report = await world.run(installerButtonFlow({ name: '同意', identifier: '_NS:168' }));

  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.deepEqual(clicks, ['@w180:e1'], 'the name selected 同意, not the _NS:168 取消 button');
});

test('Installer page replacement during AXPress is accepted for the next step', async t => {
  const world = installerWorld(t, {
    windows: [installerWindow()],
    focused: 'w-180',
    hooks: {
      click(state) {
        state.windows[0].data.tree.children = state.windows[0].data.tree.children
          .filter(node => node.name !== '同意');
        return new DesktopFault('ACTION_FAILED', 'click', 'the operation was aborted');
      },
    },
  });
  const report = await world.run(installerButtonFlow({ name: '同意' }));

  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  const result = entry(report, 'agree');
  assert.equal(result.delivery, 'delivered_unverified');
  assert.match(result.message ?? '', /Installer replaced the page/);
  assert.deepEqual(callsOf(world.world, 'clickPoint'), []);
});

test('a secure point clicks the focused SecurityAgent dialog when its bounds are unusable', async t => {
  const agent = securityAgentWindow();
  // Touch ID surfaces expose no secure field; the CGWindow bounds are too.
  agent.data.tree.children = agent.data.tree.children.filter(node => node.role !== 'textfield');
  const world = installerWorld(t, {
    windows: [installerWindow(), agent],
    focused: 'w-190',
    headed: true,
  });
  const flow = parseFlowV2({
    version: 2, id: 'secure-point', name: 'Secure point',
    appPaths: { [installerApp]: installerPath },
    steps: [{
      id: 'secure-cancel', kind: 'click', secure: true,
      scope: { kind: 'window', app: installerApp, windowKey: 'installer-1', windowTitle: '安装aTrust' },
      target: { kind: 'point', point: [100, 100] },
    }],
  });
  const report = await world.run(flow, { secureInputActive: async () => true });

  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.deepEqual(callsOf(world.world, 'clickScreen'), [['clickScreen', [100, 100], 'left']]);
  assert.match(entry(report, 'secure-cancel').message ?? '', /CGWindow bounds are not usable/);
});

test('a recorded secure cancel presses the system authorization window', async t => {
  const clicks = [];
  const world = installerWorld(t, {
    windows: [installerWindow(), securityAgentWindow()],
    focused: 'w-190',
    hooks: {
      click(_state, ref) { clicks.push(ref); },
    },
  });
  const report = await world.run(installerButtonFlow({ name: '取消' }, { secure: true }));

  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.deepEqual(clicks, ['@w190:e1']);
  assert.match(entry(report, 'agree').message ?? '', /authorization dialog/);
});

test('a secure cancel works on the Touch ID stage before the password field appears', async t => {
  const agent = securityAgentWindow();
  // Touch ID first: SecurityAgent has the cancel button but no secure field.
  agent.data.tree.children = agent.data.tree.children.filter(node => node.role !== 'textfield');
  const clicks = [];
  const world = installerWorld(t, {
    windows: [installerWindow(), agent],
    focused: 'w-190',
    hooks: {
      click(_state, ref) { clicks.push(ref); },
    },
  });
  const report = await world.run(installerButtonFlow({ name: '取消' }, { secure: true }));

  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.deepEqual(clicks, ['@w190:e1'], 'the recorded cancel is pressed in the authorization window');
  assert.match(entry(report, 'agree').message ?? '', /authorization window/);
  assert.deepEqual(callsOf(world.world, 'press'), [], 'no synthetic Escape is sent');
});

test('an unreadable system authorization window is cancelled with Escape', async t => {
  const world = installerWorld(t, {
    windows: [installerWindow(), securityAgentWindow()],
    focused: 'w-190',
    hooks: {
      snapshotWindow(_state, windowId) {
        if (windowId === 'w-190') {
          return new Fault('WINDOW_NOT_FOUND', 'window w-190 has no accessibility element');
        }
      },
    },
  });
  const report = await world.run(installerButtonFlow({ name: '取消' }, { secure: true }));

  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.deepEqual(callsOf(world.world, 'press'), [['press', 'escape', 'w-190']]);
  assert.match(entry(report, 'agree').message ?? '', /pressed Escape/);
});

test('the recording UI taking the foreground does not interrupt a click', async t => {
  const clicks = [];
  const { world, run } = harness(t, {
    headed: true,
    windows: [windowRecord({ id: 'w-21', app: textedit, pid: 601, title: 'QA Notes', fields: [['notes', '@w21:e1']] })],
    focused: 'w-21',
    hooks: {
      click(state, ref) {
        clicks.push(ref);
        if (clicks.length !== 1) return;
        // The workbench window comes forward between the two clicks.
        state.windows.push({
          id: 'w-run', app: 'com.cuekeeper.app', pid: 999, title: 'CueKeeper',
          data: envelope('w-run', 'CueKeeper', []),
        });
        state.focused = 'w-run';
      },
    },
  });
  const flow = parseFlowV2({
    version: 2, id: 'runner-focus', name: 'Runner focus',
    appPaths: { [textedit]: appPaths[textedit] },
    steps: [{
      id: 'first', kind: 'click', scope: notesScope,
      target: { kind: 'element', role: 'button', name: 'Continue' },
    }, {
      id: 'second', kind: 'click', scope: notesScope,
      target: { kind: 'element', role: 'button', name: 'Continue' },
    }],
  });
  const report = await run(flow);

  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.deepEqual(clicks, ['@w21:e9', '@w21:e9']);
  assert.equal(world.state.focused, 'w-21', 'the step window is brought back in front');
});

test('ASCII typing and character keys pass through the input-source guard', async t => {
  const { run } = harness(t);
  const prepared = [];
  const ime = {
    async prepare(kind, text, modifiers) { prepared.push([kind, text, modifiers]); },
    async restore() { return { warnings: [], summary: {} }; },
  };
  const flow = parseFlowV2({
    version: 2, id: 'ime-guard', name: 'IME guard',
    appPaths: { [textedit]: appPaths[textedit] },
    steps: [
      {
        id: 'type-notes', kind: 'type', scope: notesScope,
        target: { kind: 'element', role: 'textfield', name: 'notes' },
        text: 'hello',
      },
      { id: 'key-a', kind: 'key', scope: notesScope, key: 'a' },
    ],
  });
  const report = await run(flow, { ime });
  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.deepEqual(prepared, [['type', 'hello', undefined], ['key', 'a', []]]);
});

test('a failed screenshot assertion keeps its numbers and writes both PNGs', async t => {
  const { run } = harness(t);
  const baselineDir = mkdtempSync(join(tmpdir(), 'cuekeeper-baseline-'));
  const evidenceDir = mkdtempSync(join(tmpdir(), 'cuekeeper-evidence-'));
  t.after(() => {
    rmSync(baselineDir, { recursive: true, force: true });
    rmSync(evidenceDir, { recursive: true, force: true });
  });
  const baseline = encodePng({ width: 1, height: 1, data: new Uint8Array([0, 0, 0, 255]) });
  const sha256 = createHash('sha256').update(baseline).digest('hex');
  writeFileSync(join(baselineDir, `${sha256}.png`), baseline);
  const flow = parseFlowV2({
    version: 2, id: 'shot', name: 'Screenshot assertion',
    appPaths: { [textedit]: appPaths[textedit] },
    steps: [{
      id: 'assert-shot', kind: 'assert', scope: notesScope,
      check: {
        target: { kind: 'window' },
        expect: {
          property: 'screenshot', region: { x: 0, y: 0, width: 1, height: 1 },
          baseline: { sha256, frameWidth: 1, frameHeight: 1 }, maxDiffRatio: 0,
        },
      },
    }],
  });
  const report = await run(flow, { baselineDir, evidenceDir });
  assert.equal(report.status, 'failed');
  const result = entry(report, 'assert-shot');
  assert.equal(result.code, 'ASSERTION_SCREENSHOT_DIFF');
  assert.equal(result.assertion.expected.property, 'screenshot');
  assert.equal(result.assertion.actual.frameWidth, 1);
  assert.equal(result.assertion.actual.diffRatio, 1);
  assert.deepEqual(result.assertion.screenshots, {
    baseline: 'assets/assert-shot/assertion-baseline.png',
    actual: 'assets/assert-shot/assertion-actual.png',
  });
  assert.ok(Buffer.from(readFileSync(join(evidenceDir, 'assert-shot', 'assertion-baseline.png')))
    .equals(Buffer.from(baseline)));
  assert.ok(existsSync(join(evidenceDir, 'assert-shot', 'assertion-actual.png')));
  assert.ok(reportV2Check.Check(report), JSON.stringify(report, null, 2));
});


// --- A truncated recorded path is not a window-tree address --------------------
// The capture helper used to walk up from the clicked element with a 16-level
// limit, so a deep Electron page recorded a path that started at the bottom
// (14 groups, heading, statictext) without the window root. Replay scoped its
// window read by that path, the driver walked the wrong branch from the top and
// returned a tree with nothing in it, and the step ended NOT_FOUND even though
// the target was unique in the window.

/** Roles from the window root down to `leaf`, DFS with one child per level. */
function deepWindowRecord(id, title, { prefix = ['window'], depth = 30, leaf, siblings = [] } = {}) {
  let node = leaf;
  for (let level = 0; level < depth; level += 1) {
    node = {
      role: 'group',
      bounds: { x: 100, y: 100, width: 800, height: 600 - level },
      states: [],
      children: [node],
    };
  }
  return {
    id, app: textedit, pid: 601, title,
    data: {
      complete: true,
      window: { id, title },
      tree: {
        role: 'window', name: title, bounds: { x: 100, y: 100, width: 800, height: 600 },
        children: [
          node,
          ...siblings,
        ],
      },
    },
  };
}

/** The tree root-to-leaf roles for the first matching node with `role`/`name`. */
function rolesTo(record, role, name, path = []) {
  const visit = (node, trail) => {
    const here = [...trail, node.role ?? ''];
    if (node.role === role && (node.name ?? node.value) === name) return here;
    for (const child of node.children ?? []) {
      const found = visit(child, here);
      if (found) return found;
    }
    return undefined;
  };
  return visit(record.data.tree, path);
}

/**
 * Stands in for the Swift driver's scoped snapshot: `node()` filters each
 * level's children by the next scope role and returns whatever is left. A path
 * that does not start at the window's child loses the target completely.
 */
function scopedSnapshotWorld(t, record) {
  const { world, run } = harness(t, {
    windows: [record], focused: record.id,
    apps: { [textedit]: [{ pid: 601, startedAt: '601.1', bundleId: textedit, bundlePath: appPaths[textedit] }] },
  });
  const real = world.desktop.snapshotWindow.bind(world.desktop);
  const scopes = [];
  world.desktop.snapshotWindow = async (windowId, title, timeoutMs, options = {}) => {
    const scopePath = options?.scope?.path;
    scopes.push(scopePath);
    if (!scopePath?.length) return real(windowId, title, timeoutMs, options);
    const raw = structuredClone(world.state.windows.find(window => window.id === windowId).data);
    const prune = (source, path, atRoot) => {
      const wanted = atRoot ? path[0] : path[0];
      const children = (source.children ?? []).filter(child => !wanted || child.role === wanted);
      const next = path.slice(1);
      return {
        ...source,
        children: children.map(child => (next.length ? prune(child, next, false) : child)),
      };
    };
    // The driver's root is the window itself; the first requested role filters
    // the window's children.
    const pruned = prune(raw.tree, scopePath, true);
    raw.tree = pruned;
    return parseSnapshot(raw, { app: '', window: raw.window.title });
  };
  return { world, run, scopes };
}

const deepLeaf = (role, name, ref) => ({
  role, name, ref_id: ref,
  bounds: { x: 300, y: 200, width: 200, height: 30 }, states: [], actions: ['Click'], children: [],
});

function deepClickFlow(target) {
  return parseFlowV2({
    version: 2, id: 'deep-path-click', name: 'Deep path click',
    appPaths: { [textedit]: appPaths[textedit] },
    steps: [{
      id: 'click-target', kind: 'click',
      scope: { kind: 'window', app: textedit, windowKey: 'notes', windowTitle: 'Welcome — Downloads' },
      target,
    }],
  });
}

test('a deep window-tree path resolves a step whose path starts at the window root', async t => {
  const record = deepWindowRecord('w-21', 'Welcome — Downloads', {
    depth: 30, leaf: deepLeaf('statictext', 'Visual Studio Code', '@w21:e1'),
  });
  const fullPath = rolesTo(record, 'statictext', 'Visual Studio Code');
  assert.ok(fullPath.length > 31, `the tree is deeper than the old 16-level helper limit (${fullPath.length})`);
  const { world, run, scopes } = scopedSnapshotWorld(t, record);
  const report = await run(deepClickFlow({
    kind: 'element', role: 'statictext', name: 'Visual Studio Code', path: fullPath,
  }));
  assert.equal(report.status, 'passed', JSON.stringify(report.entries, null, 2));
  assert.deepEqual(callsOf(world, 'click'), [['click', '@w21:e1']]);
  // The rooted path is a branch of the window: the read is scoped to it.
  assert.ok(scopes.some(scope => scope?.length === fullPath.length - 1),
    `a rooted path still scopes the read (${JSON.stringify(scopes)})`);
});

test('a truncated path without the window root resolves its unique target unscoped', async t => {
  const record = deepWindowRecord('w-21', 'Welcome — Downloads', {
    depth: 30, leaf: deepLeaf('statictext', 'Visual Studio Code', '@w21:e1'),
  });
  const fullPath = rolesTo(record, 'statictext', 'Visual Studio Code');
  // The helper's old bottom-up walk with limit 16: the last 16 roles, the
  // window root cut off.
  const truncated = fullPath.slice(-16);
  assert.equal(truncated[0], 'group');
  assert.equal(truncated.at(-1), 'statictext');
  const { world, run, scopes } = scopedSnapshotWorld(t, record);
  const report = await run(deepClickFlow({
    kind: 'element', role: 'statictext', name: 'Visual Studio Code', path: truncated,
  }));
  assert.equal(report.status, 'passed', JSON.stringify(report.entries, null, 2));
  assert.deepEqual(callsOf(world, 'click'), [['click', '@w21:e1']]);
  assert.equal(entry(report, 'click-target').locator.strategy, 'exact');
  // The truncated path must never scope a read: the driver would walk the
  // wrong branch from the window root.
  assert.ok(scopes.every(scope => scope === undefined),
    `no read is scoped by a truncated path (${JSON.stringify(scopes)})`);
});

test('a truncated path with a shared name is not clicked', async t => {
  const record = deepWindowRecord('w-21', 'Welcome — Downloads', {
    depth: 30,
    leaf: deepLeaf('statictext', 'Visual Studio Code', '@w21:e1'),
    siblings: [deepLeaf('statictext', 'Visual Studio Code', '@w21:e2')],
  });
  const fullPath = rolesTo(record, 'statictext', 'Visual Studio Code');
  const truncated = fullPath.slice(-16);
  const { world, run } = scopedSnapshotWorld(t, record);
  const report = await run(deepClickFlow({
    kind: 'element', role: 'statictext', name: 'Visual Studio Code', path: truncated,
  }));
  assert.equal(report.status, 'failed');
  const failed = entry(report, 'click-target');
  assert.equal(failed.code, 'AMBIGUOUS');
  assert.match(failed.message ?? '', /truncated|not rooted at the window/);
  assert.deepEqual(callsOf(world, 'click'), []);
});

test('an old step with no path still clicks its unique target and refuses a shared name', async t => {
  const unique = deepWindowRecord('w-21', 'Welcome — Downloads', {
    depth: 30, leaf: deepLeaf('statictext', 'Visual Studio Code', '@w21:e1'),
  });
  {
    const { world, run, scopes } = scopedSnapshotWorld(t, unique);
    const report = await run(deepClickFlow({
      kind: 'element', role: 'statictext', name: 'Visual Studio Code',
    }));
    assert.equal(report.status, 'passed', JSON.stringify(report.entries, null, 2));
    assert.deepEqual(callsOf(world, 'click'), [['click', '@w21:e1']]);
    assert.equal(entry(report, 'click-target').locator.strategy, 'exact');
    assert.ok(scopes.every(scope => scope === undefined));
  }
  const shared = deepWindowRecord('w-21', 'Welcome — Downloads', {
    depth: 30,
    leaf: deepLeaf('statictext', 'Visual Studio Code', '@w21:e1'),
    siblings: [deepLeaf('statictext', 'Visual Studio Code', '@w21:e2')],
  });
  const { world, run } = scopedSnapshotWorld(t, shared);
  const report = await run(deepClickFlow({
    kind: 'element', role: 'statictext', name: 'Visual Studio Code',
  }));
  assert.equal(report.status, 'failed');
  assert.equal(entry(report, 'click-target').code, 'AMBIGUOUS');
  assert.deepEqual(callsOf(world, 'click'), []);
});

test('a rooted path still separates two look-alikes by its position', async t => {
  const record = deepWindowRecord('w-21', 'Welcome — Downloads', {
    depth: 30,
    leaf: deepLeaf('statictext', 'Visual Studio Code', '@w21:e1'),
    siblings: [{
      role: 'group',
      bounds: { x: 500, y: 500, width: 800, height: 600 },
      states: [],
      children: [deepLeaf('statictext', 'Visual Studio Code', '@w21:e2')],
    }],
  });
  const fullPath = rolesTo(record, 'statictext', 'Visual Studio Code');
  const { world, run } = scopedSnapshotWorld(t, record);
  // The last role is not part of the read scope, so the scoped read still holds
  // the sibling; the target's path picks it out.
  const report = await run(deepClickFlow({
    kind: 'element', role: 'statictext', name: 'Visual Studio Code', path: fullPath,
  }));
  assert.equal(report.status, 'passed', JSON.stringify(report.entries.slice(0, 3), null, 2));
  const strategies = report.entries.filter(e => e.locator).map(e => e.locator.strategy);
  assert.ok(strategies.includes('exact') || strategies.includes('path'), JSON.stringify(strategies));
  assert.deepEqual(callsOf(world, 'click'), [['click', '@w21:e1']]);
});


// --- s11: menu_select replay ------------------------------------------------

/**
 * A menu bar envelope: top-level AXMenuBarItem nodes each own an AXMenu. A
 * submenu item is visible (carries bounds) only when `open` is true; a closed
 * submenu still lists its items but they carry no bounds, like the real
 * accessibility tree.
 */
function menubarEnvelope(menus) {
  let refs = 1;
  function node(item, depth) {
    const open = item.open === true;
    const states = item.enabled === false ? ['disabled'] : item.hidden ? ['hidden'] : [];
    const out = {
      role: item.role ?? 'menuitem', name: item.title, ref_id: `@mb:e${refs++}`, states,
      ...(item.value === undefined ? {} : { value: item.value }),
      ...(open ? { bounds: { x: 10, y: 24 + depth * 20, width: 140, height: 20 } } : {}),
    };
    if (item.items) {
      out.children = [{
        role: 'menu', ref_id: `@mb:e${refs++}`,
        children: item.items.map(child => node(child, depth + 1)),
      }];
    }
    return out;
  }
  return {
    complete: true,
    ref_count: 128,
    tree: {
      role: 'menubar', ref_id: '@mb:e0', bounds: { x: 0, y: 0, width: 1440, height: 24 }, states: [],
      children: menus.map(menu => ({
        role: 'menubaritem', name: menu.title, ref_id: `@mb:e${refs++}`,
        states: menu.enabled === false ? ['disabled'] : [],
        bounds: { x: 10, y: 0, width: 50, height: 24 },
        children: [{
          role: 'menu', ref_id: `@mb:e${refs++}`,
          children: menu.items.map(item => node(item, 0)),
        }],
      })),
    },
  };
}

/**
 * Runs one or more steps against a fake desktop whose menu bar is produced by
 * `barRead` on every `snapshotSurface('menubar')` read. `onClick` may mutate
 * external state (for example open a submenu) as items are pressed.
 */
async function runMenu(t, flow, barRead, { onClick, failMenubar, ...worldOptions } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'cuekeeper-menu-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const world = fakeWorld(worldOptions);
  const clicks = [];
  let reads = 0;
  world.desktop.snapshotSurface = async (surface, surfaceOptions) => {
    world.state.calls.push(['snapshotSurface', surface, surfaceOptions]);
    if (surface !== 'menubar') throw new Fault('NO_SURFACE', 'no menu is open');
    reads += 1;
    const raw = failMenubar ? failMenubar(reads) : barRead(reads);
    if (raw instanceof Error) throw raw;
    return parseSurface(raw);
  };
  world.desktop.click = async (ref, options = {}) => {
    world.state.calls.push(['click', ref]);
    clicks.push(ref);
    if (onClick) return onClick(ref, world.state);
    return 'delivered_verified';
  };
  const report = await runFlowV2(flow, {
    desktop: world.desktop,
    signal: new AbortController().signal,
    identityFor: identityFactory(world),
    leaseDirectory: dir,
    // The fake menu bar answers synchronously, so the wall-clock reread budget
    // stays short here; one dedicated test keeps a real 250 ms budget.
    menuRereadBudgetMs: 120,
    menuRereadIntervalMs: 10,
  });
  return { report, world, clicks, dir };
}

const appMenuScope = { kind: 'app', app: textedit };
function menuFlow(steps) {
  return parseFlowV2({ version: 2, id: 'menu-flow', name: 'Menu select', steps });
}

test('menu_select expands the top-level menu bar item, re-reads, then presses the final item on a fresh ref', async t => {
  // Read 1: the File menu is closed, so "Open Folder" has no bounds. The bar
  // item is pressed. Read 2: its menu is open and the item carries bounds.
  const { report, world, clicks } = await runMenu(
    t,
    menuFlow([{ id: 'menu', kind: 'menu_select', scope: appMenuScope, menuPath: ['File', 'Open Folder'] }]),
    reads => menubarEnvelope([{ title: 'File', items: [{ title: 'Open Folder', open: reads >= 2 }] }]),
  );
  assert.equal(report.status, 'passed', JSON.stringify(report.entries, null, 2));
  assert.equal(reportV2Check.Check(report), true);
  const item = entry(report, 'menu');
  assert.equal(item.kind, 'menu_select');
  assert.equal(item.status, 'passed');
  assert.equal(item.delivery, 'delivered_verified');
  assert.equal(item.message, 'menu File › Open Folder');
  assert.deepEqual(item.scope, appMenuScope);
  assert.equal(callsOf(world, 'snapshotSurface').length, 2);
  for (const call of callsOf(world, 'snapshotSurface')) assert.deepEqual(call[2], { app: textedit });
  // Each read numbers its refs afresh: menubar @mb:e0, bar item @mb:e1, menu
  // @mb:e2, item @mb:e3. The first press uses the bar item of read 1; the
  // second press uses the item ref of read 2, not the closed item of read 1.
  assert.deepEqual(clicks, ['@mb:e1', '@mb:e3']);
});

test('menu_select presses a final item that already shows bounds directly, and never presses one without bounds', async t => {
  const open = await runMenu(
    t,
    menuFlow([{ id: 'menu', kind: 'menu_select', scope: appMenuScope, menuPath: ['File', 'Open Folder'] }]),
    () => menubarEnvelope([{ title: 'File', items: [{ title: 'Open Folder', open: true }] }]),
  );
  assert.equal(open.report.status, 'passed', JSON.stringify(open.report.entries, null, 2));
  assert.deepEqual(open.clicks, ['@mb:e3'], 'only the final item is pressed');

  const closed = await runMenu(
    t,
    menuFlow([{ id: 'menu', kind: 'menu_select', scope: appMenuScope, menuPath: ['File', 'Open Folder'] }]),
    () => menubarEnvelope([{ title: 'File', items: [{ title: 'Open Folder', open: false }] }]),
  );
  assert.equal(closed.report.status, 'blocked');
  assert.equal(entry(closed.report, 'menu').code, 'MENU_ITEM_NOT_FOUND');
  // Only the bar item was pressed; the bounds-free item was never pressed.
  assert.deepEqual(closed.clicks, ['@mb:e1', '@mb:e1', '@mb:e1'], 'each of the bounded rounds presses the bar item only');
  assert.ok(closed.clicks.every(ref => ref === '@mb:e1'), 'the bounds-free item ref @mb:e3 is never pressed');
});

test('menu_select: a multi-level path expands each level in turn and presses the final item from the newest snapshot', async t => {
  // Read 1: File menu closed. Read 2: File open, Export visible, As PDF closed.
  // Read 3: Export open, As PDF visible and carrying bounds.
  const { report, clicks } = await runMenu(
    t,
    menuFlow([{ id: 'menu', kind: 'menu_select', scope: appMenuScope, menuPath: ['File', 'Export', 'As PDF'] }]),
    reads => menubarEnvelope([{
      title: 'File',
      items: [{
        title: 'Export', open: reads >= 2,
        items: [{ title: 'As PDF', open: reads >= 3 }],
      }],
    }]),
  );
  assert.equal(report.status, 'passed', JSON.stringify(report.entries, null, 2));
  assert.equal(entry(report, 'menu').message, 'menu File › Export › As PDF');
  // Bar item (read 1), Export (read 2), As PDF (read 3). Each read numbers
  // its refs from @mb:e1 again: menubar e0, bar item e1, menu e2, Export e3,
  // submenu e4, As PDF e5.
  assert.deepEqual(clicks, ['@mb:e1', '@mb:e3', '@mb:e5']);
});

test('menu_select: unreadable menu bar or a missing bar item is MENU_NOT_FOUND and presses nothing', async t => {
  const unreadable = await runMenu(
    t,
    menuFlow([{ id: 'menu', kind: 'menu_select', scope: appMenuScope, menuPath: ['File', 'Open Folder'] }]),
    () => menubarEnvelope([]),
    { failMenubar: () => new Fault('ELEMENT_NOT_FOUND', 'the menubar is not open') },
  );
  assert.equal(unreadable.report.status, 'blocked');
  assert.equal(entry(unreadable.report, 'menu').status, 'blocked');
  assert.equal(entry(unreadable.report, 'menu').code, 'MENU_NOT_FOUND');
  assert.deepEqual(unreadable.clicks, []);

  const missing = await runMenu(
    t,
    menuFlow([{ id: 'menu', kind: 'menu_select', scope: appMenuScope, menuPath: ['Edit', 'Copy'] }]),
    () => menubarEnvelope([{ title: 'File', items: [{ title: 'New', open: true }] }]),
  );
  assert.equal(missing.report.status, 'blocked');
  assert.equal(entry(missing.report, 'menu').code, 'MENU_NOT_FOUND');
  assert.deepEqual(missing.clicks, []);
});

test('menu_select: two visible items with the same title are MENU_ITEM_AMBIGUOUS; hidden or disabled ones do not count', async t => {
  const ambiguous = await runMenu(
    t,
    menuFlow([{ id: 'menu', kind: 'menu_select', scope: appMenuScope, menuPath: ['File', 'Open Folder'] }]),
    reads => menubarEnvelope([{
      title: 'File',
      items: [
        { title: 'Open Folder', open: reads >= 2 },
        { title: 'Open Folder', open: reads >= 2 },
      ],
    }]),
  );
  assert.equal(ambiguous.report.status, 'blocked');
  assert.equal(entry(ambiguous.report, 'menu').code, 'MENU_ITEM_AMBIGUOUS');
  // The closed menu shows no item yet, so only the bar item was opened; the
  // two now-visible "Open Folder" items were never pressed.
  assert.deepEqual(ambiguous.clicks, ['@mb:e1'], 'the ambiguous items are never pressed');

  // A name that differs only in localisation is not guessed at. The bar item
  // is opened; the opened menu then offers no item with that exact title.
  const localised = await runMenu(
    t,
    menuFlow([{ id: 'menu', kind: 'menu_select', scope: appMenuScope, menuPath: ['File', '打开文件夹'] }]),
    reads => menubarEnvelope([{ title: 'File', items: [{ title: 'Open Folder', open: reads >= 2 }] }]),
  );
  assert.equal(entry(localised.report, 'menu').code, 'MENU_ITEM_NOT_FOUND');
  assert.deepEqual(localised.clicks, ['@mb:e1', '@mb:e1', '@mb:e1']);

  const visibleOnly = await runMenu(
    t,
    menuFlow([{ id: 'menu', kind: 'menu_select', scope: appMenuScope, menuPath: ['File', 'Open Folder'] }]),
    () => menubarEnvelope([{
      title: 'File',
      items: [
        { title: 'Open Folder', hidden: true, open: true },
        { title: 'Open Folder', enabled: false, open: true },
        { title: 'Open Folder', open: true },
      ],
    }]),
  );
  assert.equal(visibleOnly.report.status, 'passed', JSON.stringify(visibleOnly.report.entries, null, 2));
  assert.deepEqual(visibleOnly.clicks.length, 1, 'only the one visible item is pressed');
});


test('menu_select: an ambiguous intermediate level of a multi-level path is MENU_ITEM_AMBIGUOUS and presses nothing', async t => {
  // File › Open appears twice in File's menu and both are expanded, each
  // holding a visible Sub. The path File › Open › Sub is ambiguous at level 1:
  // no item is pressed (not even the bar item).
  const bar = menubarEnvelope([{
    title: 'File',
    items: [
      { title: 'Open', open: true, items: [{ title: 'Sub', open: true }] },
      { title: 'Open', open: true, items: [{ title: 'Sub', open: true }] },
    ],
  }]);
  const { report, clicks } = await runMenu(
    t,
    menuFlow([{ id: 'menu', kind: 'menu_select', scope: appMenuScope, menuPath: ['File', 'Open', 'Sub'] }]),
    () => bar,
  );
  assert.equal(report.status, 'blocked');
  assert.equal(entry(report, 'menu').code, 'MENU_ITEM_AMBIGUOUS');
  assert.deepEqual(clicks, []);
});

test('menu_select: while a level is being waited for, a hidden or collapsed item in another menu never satisfies the match', async t => {
  // Read 1: File closed; Calculator › Export › Sub is visible in Calculator's
  // closed menu (no bounds). After the bar item is pressed, File's Export is
  // open and its Sub becomes visible only on read 3. The Calculator Sub is
  // never pressed even though it exists in the tree from the start.
  const bar = reads => menubarEnvelope([
    { title: 'File', items: [{ title: 'Export', open: reads >= 2, items: [{ title: 'Sub', open: reads >= 3 }] }] },
    { title: 'Calculator', items: [{ title: 'Export', open: false, items: [{ title: 'Sub', open: false }] }] },
  ]);
  const { report, clicks } = await runMenu(
    t,
    menuFlow([{ id: 'menu', kind: 'menu_select', scope: appMenuScope, menuPath: ['File', 'Export', 'Sub'] }]),
    bar,
  );
  assert.equal(report.status, 'passed', JSON.stringify(report.entries, null, 2));
  // File bar item e1, File › Export e3, File › Export › Sub e5. Calculator's
  // Export e7 and Sub e9 are never pressed.
  assert.deepEqual(clicks, ['@mb:e1', '@mb:e3', '@mb:e5']);
});

test('menu_select: an uncertain press delivery stops the run and is never repeated', async t => {
  const { report, clicks } = await runMenu(
    t,
    menuFlow([{ id: 'menu', kind: 'menu_select', scope: appMenuScope, menuPath: ['File', 'Open Folder'] }]),
    () => menubarEnvelope([{ title: 'File', items: [{ title: 'Open Folder', open: true }] }]),
    { onClick: () => 'delivery_uncertain' },
  );
  // The driver's click() answers delivery_uncertain as an outcome; the step
  // records it once and nothing repeats the press.
  assert.equal(clicks.length, 1);
  assert.equal(entry(report, 'menu').delivery, 'delivery_uncertain');
});

test('menu_select: a press refused with ACTION_FAILED is not retried forever and reports the driver fault', async t => {
  const { report, clicks } = await runMenu(
    t,
    menuFlow([{ id: 'menu', kind: 'menu_select', scope: appMenuScope, menuPath: ['File', 'Open Folder'] }]),
    () => menubarEnvelope([{ title: 'File', items: [{ title: 'Open Folder', open: true }] }]),
    { onClick: () => { throw new Fault('ACTION_FAILED', 'the item refused the press'); } },
  );
  // Bounded rounds restart from the top; the last fault is what the step reports.
  assert.equal(report.status, 'failed', JSON.stringify(report.entries, null, 2));
  assert.equal(entry(report, 'menu').code, 'ACTION_FAILED');
  assert.equal(clicks.length, 3, 'three bounded rounds, never an unbounded retry loop');
});

test('menu_select does not consume pendingWindowSwitch; the next window click still proves its foreground', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cuekeeper-menu-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const world = fakeWorld({ focused: 'w-22' });
  world.desktop.snapshotSurface = async (surface) => {
    world.state.calls.push(['snapshotSurface', surface]);
    return parseSurface(menubarEnvelope([{ title: 'File', items: [{ title: 'Open Folder', open: true }] }]));
  };
  const report = await runFlowV2(menuFlow([
    { id: 'menu', kind: 'menu_select', scope: appMenuScope, menuPath: ['File', 'Open Folder'] },
    { id: 'click-notes', kind: 'click', scope: notesScope, target: { kind: 'element', role: 'textfield', name: 'notes' } },
  ]), {
    desktop: world.desktop, signal: new AbortController().signal,
    identityFor: identityFactory(world), leaseDirectory: dir,
  });
  assert.equal(report.status, 'passed', JSON.stringify(report.entries, null, 2));
  assert.equal(entry(report, 'menu').delivery, 'delivered_verified');
  assert.equal(entry(report, 'click-notes').status, 'passed');
  // The menu step brings its app to the front through the identity session
  // (open), without raising any window: the next window step's confirmForeground
  // is what raises the bound window w-21 (w-22 was focused before the menu).
  const calls = world.state.calls.map(call => call[0]);
  const menuAt = calls.indexOf('snapshotSurface');
  const beforeMenu = world.state.calls.slice(0, menuAt);
  assert.ok(beforeMenu.some(call => call[0] === 'open' && call[2] === true), 'the menu step activated the app');
  assert.equal(beforeMenu.some(call => call[0] === 'focusWindow'), false, 'the menu step raises no window itself');
  assert.equal(world.state.calls.slice(menuAt + 1).some(call => call[0] === 'focusWindow'), false,
    'the opener brought its app window forward; no raise was needed');
  assert.equal(world.state.calls.slice(menuAt + 1).some(call => call[0] === 'snapshotWindow' && call[1] === 'w-21'), true,
    'the click after the menu step resolved and read its bound window');
});

test('menu_select respects the secure-input gate', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cuekeeper-menu-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const blocked = fakeWorld();
  blocked.desktop.snapshotSurface = async (surface) => {
    blocked.state.calls.push(['snapshotSurface', surface]);
    return parseSurface(menubarEnvelope([{ title: 'File', items: [{ title: 'Open Folder', open: true }] }]));
  };
  const report = await runFlowV2(menuFlow([
    { id: 'menu', kind: 'menu_select', scope: appMenuScope, menuPath: ['File', 'Open Folder'] },
  ]), {
    desktop: blocked.desktop, signal: new AbortController().signal,
    identityFor: identityFactory(blocked), leaseDirectory: dir,
    secureInputActive: async () => true,
  });
  assert.equal(report.status, 'blocked', `${JSON.stringify(report.entries)}`);
  assert.equal(entry(report, 'menu').code, 'SECURE_INPUT');
  assert.equal(callsOf(blocked, 'snapshotSurface').length, 0, 'no menu read before the secure-input gate');
  assert.equal(callsOf(blocked, 'click').length, 0);

  // A non-blocking flag value passes: secureInputActive false is not a gate.
  const ok = fakeWorld();
  ok.desktop.snapshotSurface = async (surface) => {
    ok.state.calls.push(['snapshotSurface', surface]);
    return parseSurface(menubarEnvelope([{ title: 'File', items: [{ title: 'Open Folder', open: true }] }]));
  };
  const passed = await runFlowV2(menuFlow([
    { id: 'menu', kind: 'menu_select', scope: appMenuScope, menuPath: ['File', 'Open Folder'] },
  ]), { desktop: ok.desktop, signal: new AbortController().signal, identityFor: identityFactory(ok), leaseDirectory: dir, secureInputActive: async () => false });
  assert.equal(passed.status, 'passed', JSON.stringify(passed.entries));
});

test('menu_select checks the system-dialog probe before any menu read when the flow wires it', async t => {
  // The system-dialog probe is wired only for flows that can meet a dialog
  // (a system_dialog checkpoint or a secure cancel click), the same as for
  // every other input kind; a menu_select step in such a flow is gated too.
  const dir = mkdtempSync(join(tmpdir(), 'cuekeeper-menu-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const world = fakeWorld();
  world.desktop.snapshotSurface = async (surface) => {
    world.state.calls.push(['snapshotSurface', surface]);
    return parseSurface(menubarEnvelope([{ title: 'File', items: [{ title: 'Open Folder', open: true }] }]));
  };
  const flow = parseFlowV2({
    version: 2, id: 'menu-dialog', name: 'Menu then dialog checkpoint',
    steps: [
      { id: 'menu', kind: 'menu_select', scope: appMenuScope, menuPath: ['File', 'Open Folder'] },
      {
        id: 'dialog', kind: 'manual_checkpoint', scope: notesScope, triggerStepId: 'menu', reason: 'system_dialog',
        resume: { scope: notesScope, check: { kind: 'window_exists', equals: true } }, timeoutMs: 1000,
      },
    ],
  });
  let probed = 0;
  const report = await runFlowV2(flow, {
    desktop: world.desktop, signal: new AbortController().signal,
    identityFor: identityFactory(world), leaseDirectory: dir,
    secureInputActive: async () => false,
    systemDialogVisible: async () => { probed += 1; return true; },
    checkpoints: { async announce() {}, async confirm() { return 'continue'; } },
  });
  assert.equal(report.status, 'blocked');
  assert.equal(entry(report, 'menu').code, 'SYSTEM_DIALOG_VISIBLE');
  assert.ok(probed >= 1, 'the wired dialog probe was consulted');
  assert.equal(callsOf(world, 'snapshotSurface').length, 0, 'the dialog gate ran before any menu read');
  assert.equal(callsOf(world, 'click').length, 0);
});

test('an old surface_press{app_menu_bar, menu_item} replays as menu_select without rewriting the step', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cuekeeper-menu-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const world = fakeWorld();
  world.desktop.snapshotSurface = async (surface) => {
    world.state.calls.push(['snapshotSurface', surface]);
    return parseSurface(menubarEnvelope([{ title: 'File', items: [{ title: 'Open Folder', open: true }] }]));
  };
  const flow = parseFlowV2({
    version: 2, id: 'legacy-menu', name: 'Legacy menu',
    steps: [{
      id: 'press', kind: 'surface_press',
      scope: { kind: 'surface', surface: 'app_menu_bar', app: textedit },
      selector: { kind: 'menu_item', path: ['File', 'Open Folder'] },
    }],
  });
  const report = await runFlowV2(flow, {
    desktop: world.desktop, signal: new AbortController().signal,
    identityFor: identityFactory(world), leaseDirectory: dir,
  });
  assert.equal(report.status, 'passed', JSON.stringify(report.entries, null, 2));
  assert.equal(report.entries[0].kind, 'surface_press');
  assert.equal(report.entries[0].delivery, 'delivered_verified');
  assert.equal(callsOf(world, 'click').length, 1);
});

// --- s11: sheet surfaces in confirmForeground, resolveWindow, hover and locate ---

/** A host window tree carrying an AXSheet subtree (window → sheet → …). */
function sheetHostEnvelope(windowId, title, { toolbar = [], sheet = [] } = {}) {
  return {
    complete: true,
    window: { id: windowId, title },
    tree: {
      role: 'window', name: title, bounds: { x: 100, y: 100, width: 800, height: 600 }, states: [],
      children: [
        ...toolbar,
        {
          role: 'sheet', name: 'Open Folder', ref_id: `@${windowId.replace('-', '')}:s1`,
          bounds: { x: 180, y: 160, width: 640, height: 420 }, states: [],
          children: sheet,
        },
      ],
    },
  };
}

const sheetButton = (ref, name) => ({
  role: 'button', name, ref_id: ref, bounds: { x: 600, y: 520, width: 90, height: 30 }, states: [], children: [],
});
const toolbarButton = (ref, name) => ({
  role: 'button', name, ref_id: ref, bounds: { x: 700, y: 110, width: 90, height: 30 }, states: [], children: [],
});

function sheetWorldOptions(sheetProps = {}) {
  // Notes host window w-21 (textedit pid 601) with a sheet window w-41 in the
  // same process (the folded key focus the driver lists as is_focused: true).
  const host = {
    ...windowRecord({ id: 'w-21', app: textedit, pid: 601, title: 'QA Notes', fields: [['notes', '@w21:e1']] }),
    data: sheetHostEnvelope('w-21', 'QA Notes', {
      toolbar: [toolbarButton('@w21:e2', '打开')],
      sheet: [sheetButton('@w21:e31', '打开')],
    }),
  };
  const sheet = {
    id: 'w-41', app: textedit, pid: 601, title: 'Open Folder',
    role: sheetProps.role ?? 'sheet',
    ...(sheetProps.ownerWindowNumber === null ? {} : { ownerWindowNumber: sheetProps.ownerWindowNumber ?? 21 }),
    ...(sheetProps.pid === undefined ? {} : { pid: sheetProps.pid }),
    ...(sheetProps.app === undefined ? {} : { app: sheetProps.app }),
    ...(sheetProps.isFocused === false ? {} : {}),
    data: sheetHostEnvelope('w-41', 'Open Folder'),
  };
  return { windows: [host, sheet], focused: sheetProps.isFocused === false ? 'w-21' : 'w-41' };
}

const sheetClickFlow = (target = { kind: 'element', role: 'button', name: '打开', path: ['window', 'sheet', 'button'] }) =>
  parseFlowV2({
    version: 2, id: 'sheet-click', name: 'Sheet click', appPaths: { [textedit]: appPaths[textedit] },
    steps: [{ id: 'press', kind: 'click', scope: notesScope, target }],
  });

test('s11 sheet: confirmForeground accepts the own focused sheet of the bound window and expects it as foreground', async t => {
  const { world, run } = harness(t, sheetWorldOptions());
  const report = await run(sheetClickFlow());
  assert.equal(report.status, 'passed', JSON.stringify(report.entries, null, 2));
  assert.equal(reportV2Check.Check(report), true);
  const item = entry(report, 'press');
  assert.equal(item.status, 'passed');
  assert.equal(item.delivery, 'delivered_verified');
  // The sheet path picked the sheet's 打开, not the host toolbar's 打开.
  assert.deepEqual(callsOf(world, 'click'), [['click', '@w21:e31']]);
  // Accepted at once: no raise of the host window, no same-app grace.
  assert.deepEqual(callsOf(world, 'focusWindow'), []);
  assert.equal(callsOf(world, 'snapshotWindow').length, 1);
});

test('s11 sheet: the sheet path locator never resolves the host toolbar control of the same title', async t => {
  const { world, run } = harness(t, sheetWorldOptions());
  // Without a path (a host-rooted target) the sheet control is not a candidate.
  const hostTarget = await run(sheetClickFlow({ kind: 'element', role: 'button', name: '打开', path: ['window', 'toolbar', 'button'] }));
  assert.equal(hostTarget.status, 'passed', JSON.stringify(hostTarget.entries, null, 2));
  assert.deepEqual(callsOf(world, 'click'), [['click', '@w21:e2']],
    'a host-rooted path picks the toolbar 打开 and never the sheet one');
  assert.equal(hostTarget.entries[0].locator.strategy, 'exact');
});

test('s11 sheet: hovering while the sheet holds the foreground is HOVER_NOT_FOREGROUND (a hover never accepts a sheet)', async t => {
  const { world, run } = harness(t, sheetWorldOptions());
  const flow = hoverFlow([{
    id: 'hover', kind: 'hover', scope: notesScope, durationMs: 0,
    target: { kind: 'element', role: 'button', name: '打开', path: ['window', 'sheet', 'button'] },
  }]);
  const report = await run(flow);
  // A hover is read-only: when the foreground is a sheet window (not the bound
  // host window) it stops without raising anything, like any other background
  // window. The run reports it as a failed step, not as a blocked scope.
  assert.equal(report.status, 'failed', JSON.stringify(report.entries, null, 2));
  assert.equal(entry(report, 'hover').code, 'HOVER_NOT_FOREGROUND');
  assert.match(entry(report, 'hover').message, /hover is read-only/);
  assert.deepEqual(callsOf(world, 'hoverAt'), []);
  assert.deepEqual(callsOf(world, 'focusWindow'), []);
  assert.deepEqual(callsOf(world, 'hoverScreen'), []);
});

test('s11 sheet: a sheet or dialog window never binds a window scope; the host window does', async t => {
  // The scope names the sheet's own title: only the host (role window) may be
  // bound. The sheet is excluded from the title candidates, from only_window,
  // from focused and from the activated fallback.
  const sheetOnly = {
    id: 'w-41', app: textedit, pid: 601, title: 'Open Folder', role: 'sheet', ownerWindowNumber: 21,
    data: sheetHostEnvelope('w-41', 'Open Folder'),
  };
  const host = {
    ...windowRecord({ id: 'w-21', app: textedit, pid: 601, title: 'QA Notes', fields: [['notes', '@w21:e1']] }),
  };
  const scope = { kind: 'window', app: textedit, windowKey: 'panel', windowTitle: 'Open Folder' };
  const flow = parseFlowV2({
    version: 2, id: 'sheet-scope', name: 'Sheet scope', appPaths: { [textedit]: appPaths[textedit] },
    steps: [{ id: 'press', kind: 'click', scope, target: { kind: 'element', role: 'button', name: '打开' } }],
  });
  const { world, run } = harness(t, { windows: [host, sheetOnly], focused: 'w-41' });
  const report = await run(flow);
  // The sheet is the focused window and the only one with that title, yet it is
  // not a binding candidate: the click's target is not in the host window either.
  assert.notEqual(report.status, 'passed');
  assert.equal(callsOf(world, 'click').length, 0);
  assert.ok(callsOf(world, 'snapshotWindow').every(call => call[1] !== 'w-41'),
    'the sheet window is never read or bound as a step window');
  assert.ok(['WINDOW_NOT_FOUND', 'TARGET_NOT_READY'].includes(entry(report, 'press').code) ||
    ['WINDOW_NOT_FOUND', 'TARGET_NOT_READY'].includes(entry(report, 'press').failureCode ?? ''),
    JSON.stringify(entry(report, 'press')));
  // Now with a host window titled "Open Folder" (role window) beside the sheet
  // titled the same: the sheet never enters the candidates.
  const twinHost = {
    ...windowRecord({ id: 'w-21', app: textedit, pid: 601, title: 'Open Folder', fields: [['notes', '@w21:e1']] }),
  };
  const second = harness(t, { windows: [twinHost, sheetOnly], focused: 'w-41' });
  const flow2 = parseFlowV2({
    version: 2, id: 'sheet-scope2', name: 'Sheet scope 2', appPaths: { [textedit]: appPaths[textedit] },
    steps: [{
      id: 'press', kind: 'click', scope,
      target: { kind: 'element', role: 'button', name: 'Continue' },
    }],
  });
  const report2 = await second.run(flow2);
  assert.equal(report2.status, 'passed', JSON.stringify(report2.entries, null, 2));
  assert.deepEqual(callsOf(second.world, 'click'), [['click', '@w21:e9']],
    'bound to the host window w-21, not the sheet w-41');
  assert.equal(callsOf(second.world, 'focusWindow').every(call => call[1] === 'w-21'), true,
    'only the bound host window may be raised, never the sheet');
});

test('menu_select: a stale ref or a refused press restarts from the top within the bounded rounds; other faults stop at once', async t => {
  // First press of the bar item fails with a stale ref; the next round reads
  // the bar again and succeeds on the fresh refs.
  let failures = 0;
  const stale = await runMenu(
    t,
    menuFlow([{ id: 'menu', kind: 'menu_select', scope: appMenuScope, menuPath: ['File', 'Open Folder'] }]),
    reads => menubarEnvelope([{ title: 'File', items: [{ title: 'Open Folder', open: reads >= 3 }] }]),
    {
      onClick: () => {
        failures += 1;
        if (failures === 1) throw new Fault('STALE_REF', 'the reference expired');
        return 'delivered_verified';
      },
    },
  );
  assert.equal(stale.report.status, 'passed', JSON.stringify(stale.report.entries, null, 2));
  assert.deepEqual(stale.clicks, ['@mb:e1', '@mb:e1', '@mb:e3'], 'round 1 bar item (stale), round 2 bar item then the open item');

  // A non-restartable fault (permission denied) is reported at once, not retried.
  const denied = await runMenu(
    t,
    menuFlow([{ id: 'menu', kind: 'menu_select', scope: appMenuScope, menuPath: ['File', 'Open Folder'] }]),
    () => menubarEnvelope([{ title: 'File', items: [{ title: 'Open Folder', open: true }] }]),
    { onClick: () => { throw new Fault('PERM_DENIED', 'accessibility permission was revoked'); } },
  );
  assert.equal(denied.report.status, 'failed', JSON.stringify(denied.report.entries, null, 2));
  assert.equal(entry(denied.report, 'menu').code, 'PERM_DENIED');
  assert.equal(denied.clicks.length, 1, 'a non-restartable fault is never retried');
});

test('menu_select: a press refused by the driver as not delivered keeps the step failure code in the report', async t => {
  const { report, clicks } = await runMenu(
    t,
    menuFlow([{ id: 'menu', kind: 'menu_select', scope: appMenuScope, menuPath: ['File', 'Open Folder'] }]),
    () => menubarEnvelope([{ title: 'File', items: [{ title: 'Open Folder', open: true }] }]),
    { onClick: () => { throw new DesktopFault('NOT_DELIVERED', 'click', 'not_delivered'); } },
  );
  assert.equal(report.status, 'failed', JSON.stringify(report.entries, null, 2));
  assert.equal(entry(report, 'menu').code, 'NOT_DELIVERED');
  assert.equal(clicks.length, 3, 'a not-delivered press is restartable within the three bounded rounds');
});

test('menu_select: the three MENU_* codes block the run and carry a readable path in the message', async t => {
  const blockedCode = code => ['MENU_NOT_FOUND', 'MENU_ITEM_NOT_FOUND', 'MENU_ITEM_AMBIGUOUS'].includes(code);
  for (const code of ['MENU_NOT_FOUND', 'MENU_ITEM_NOT_FOUND', 'MENU_ITEM_AMBIGUOUS']) {
    assert.equal(blockedCode(code), true);
  }
  // MENU_NOT_FOUND (missing bar item) is a blocked run, not a failed one, and
  // its message names the whole path the operator has to fix.
  const missing = await runMenu(
    t,
    menuFlow([{ id: 'menu', kind: 'menu_select', scope: appMenuScope, menuPath: ['Edit', 'Copy'] }]),
    () => menubarEnvelope([{ title: 'File', items: [{ title: 'New', open: true }] }]),
  );
  assert.equal(missing.report.status, 'blocked');
  const item = entry(missing.report, 'menu');
  assert.equal(item.status, 'blocked');
  assert.equal(item.code, 'MENU_NOT_FOUND');
  assert.match(item.message, /Edit › Copy/);
  assert.equal(reportV2Check.Check(missing.report), true);
});

test('menu_select: matching is scoped to the path prefix; a same-titled item in another menu is never pressed', async t => {
  // Two top-level menus both carry a visible "Copy" (both menus pre-expanded,
  // as after an earlier action or a keyboard shortcut). The recorded path
  // Edit › Copy must press only the Copy inside Edit's own `menu` subtree
  // (the prefix chain), never Color's Copy, and never the Edit bar item.
  const bar = menubarEnvelope([
    { title: 'Edit', items: [{ title: 'Copy', open: true }] },
    { title: 'Color', items: [{ title: 'Copy', open: true }] },
  ]);
  const { report, clicks } = await runMenu(
    t,
    menuFlow([{ id: 'menu', kind: 'menu_select', scope: appMenuScope, menuPath: ['Edit', 'Copy'] }]),
    () => bar,
  );
  assert.equal(report.status, 'passed', JSON.stringify(report.entries, null, 2));
  // menubar e0, Edit bar item e1, Edit menu e2, Edit › Copy e3, Color bar
  // item e4, Color menu e5, Color › Copy e6. The shortcut presses e3 (inside
  // Edit's `menu` child, ancestor chain Edit › Copy), never e6.
  assert.deepEqual(clicks, ['@mb:e3']);
});

test('menu_select: a same-titled item visible in another menu does not satisfy the path; the target parent must open first', async t => {
  // Edit is closed (its Copy has no bounds); Color's Copy is visible (open).
  // Seeking Edit › Copy must press the Edit bar item and find Copy in Edit's
  // own menu once it opens — never press Color's visible Copy directly.
  const bar = reads => menubarEnvelope([
    { title: 'Edit', items: [{ title: 'Copy', open: reads >= 2 }] },
    { title: 'Color', items: [{ title: 'Copy', open: true }] },
  ]);
  const { report, clicks } = await runMenu(
    t,
    menuFlow([{ id: 'menu', kind: 'menu_select', scope: appMenuScope, menuPath: ['Edit', 'Copy'] }]),
    bar,
  );
  assert.equal(report.status, 'passed', JSON.stringify(report.entries, null, 2));
  assert.deepEqual(clicks, ['@mb:e1', '@mb:e3'], 'Edit bar item, then Copy inside the Edit menu; Color Copy is never pressed');
});

test('menu_select: the final item is matched only through the recorded prefix chain (a parent-titled item is not the final item)', async t => {
  // View has an item "Export" whose submenu holds "As PDF"; File has an item
  // "Export" whose submenu also holds "As PDF". The recorded menuPath is
  // View › Export › As PDF: only the As PDF inside View › Export's own menu
  // is pressed, never File › Export › As PDF and never a parent item.
  const bar = menubarEnvelope([
    { title: 'View', items: [{ title: 'Export', open: true, items: [{ title: 'As PDF', open: true }] }] },
    { title: 'File', items: [{ title: 'Export', open: true, items: [{ title: 'As PDF', open: true }] }] },
  ]);
  const { report, clicks } = await runMenu(
    t,
    menuFlow([{ id: 'menu', kind: 'menu_select', scope: appMenuScope, menuPath: ['View', 'Export', 'As PDF'] }]),
    () => bar,
  );
  assert.equal(report.status, 'passed', JSON.stringify(report.entries, null, 2));
  // The helper numbers the bar root e0, the first child e1. View bar item
  // e1, View menu e2, View › Export e3, its submenu e4 (inside e3), As PDF e5;
  // File bar item e6, File menu e7, File › Export e8, its submenu e9, As PDF
  // e10. Only e5 is pressed: the File branch's As PDF is never pressed.
  assert.deepEqual(clicks, ['@mb:e5'], 'only the item through the View prefix chain is pressed');
});

test('menu_select: a menu item whose value equals the title but whose name differs is not a candidate', async t => {
  // Matching is by the item's title (AXTitle/AXDescription -> name), not its
  // value: a neighbour whose value happens to equal the recorded title must
  // not be pressed.
  const bar = menubarEnvelope([
    { title: 'File', items: [{ title: 'Other', value: 'Open Folder', open: true }] },
  ]);
  const { report, clicks } = await runMenu(
    t,
    menuFlow([{ id: 'menu', kind: 'menu_select', scope: appMenuScope, menuPath: ['File', 'Open Folder'] }]),
    () => bar,
  );
  assert.equal(report.status, 'blocked');
  assert.equal(entry(report, 'menu').code, 'MENU_ITEM_NOT_FOUND');
  // View: File bar item e1, File menu e2, the value-only item e3.
  assert.ok(clicks.every(ref => ref !== '@mb:e3'), 'the value-only item is never pressed');
});

test('menu_select: two visible items with the final title under the same parent are MENU_ITEM_AMBIGUOUS even when others are hidden/disabled', async t => {
  const bar = menubarEnvelope([{
    title: 'File',
    items: [
      { title: 'Open', open: true, items: [{ title: 'Recent', open: true }, { title: 'Recent', open: true }] },
    ],
  }]);
  const { report, clicks } = await runMenu(
    t,
    menuFlow([{ id: 'menu', kind: 'menu_select', scope: appMenuScope, menuPath: ['File', 'Open', 'Recent'] }]),
    () => bar,
  );
  assert.equal(report.status, 'blocked');
  assert.equal(entry(report, 'menu').code, 'MENU_ITEM_AMBIGUOUS');
  assert.deepEqual(clicks, [], 'nothing was pressed');
});

test('menu_select: a closed parent chain does not match through another menu; the recorded prefix is followed level by level', async t => {
  // View › Export is closed (no bounds on the child "As PDF"), and Calculator
  // has a visible As PDF. Path View › Export › As PDF must open View, open
  // Export, then find the As PDF inside Export's submenu — not Calculator's.
  const bar = reads => menubarEnvelope([
    { title: 'View', items: [{ title: 'Export', open: reads >= 2, items: [{ title: 'As PDF', open: reads >= 3 }] }] },
    { title: 'Calculator', items: [{ title: 'As PDF', open: true }] },
  ]);
  const { report, clicks } = await runMenu(
    t,
    menuFlow([{ id: 'menu', kind: 'menu_select', scope: appMenuScope, menuPath: ['View', 'Export', 'As PDF'] }]),
    bar,
  );
  assert.equal(report.status, 'passed', JSON.stringify(report.entries, null, 2));
  // Read 1: View bar item e1; Calculator bar item e6, its As PDF e8 (no
  // bounds? Calculator As PDF is open, so it has bounds). Read 2: View menu
  // open: View › Export e3, Calculator As PDF e8 visible. Press e3 (opens its
  // submenu, e4). Read 3: As PDF e5 visible; press e5.
  assert.deepEqual(clicks, ['@mb:e1', '@mb:e3', '@mb:e5']);
});

test('menu_select: the real wall-clock reread budget is bounded (a missing item fails after the budget, not forever)', async t => {
  // One test keeps the wall-clock path with the production default budget
  // shortened to 250 ms so the file stays fast while the loop is real.
  const started = performance.now();
  const dir = mkdtempSync(join(tmpdir(), 'cuekeeper-menu-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const world = fakeWorld();
  let reads = 0;
  world.desktop.snapshotSurface = async (surface) => {
    world.state.calls.push(['snapshotSurface', surface]);
    reads += 1;
    return parseSurface(menubarEnvelope([{ title: 'File', items: [{ title: 'Open Folder', open: false }] }]));
  };
  const report = await runFlowV2(menuFlow([
    { id: 'menu', kind: 'menu_select', scope: appMenuScope, menuPath: ['File', 'Open Folder'] },
  ]), {
    desktop: world.desktop, signal: new AbortController().signal, identityFor: identityFactory(world), leaseDirectory: dir,
    menuRereadBudgetMs: 250, menuRereadIntervalMs: 20,
  });
  const elapsed = performance.now() - started;
  assert.equal(report.status, 'blocked');
  assert.equal(entry(report, 'menu').code, 'MENU_ITEM_NOT_FOUND');
  assert.ok(elapsed >= 200 && elapsed < 3000, `the reread waited within its wall-clock budget (${Math.round(elapsed)} ms)`);
  assert.ok(reads >= 2, 'the bar was re-read while waiting');
});

test('menu_select: a menu step followed by a sheet step (host window holds the sheet subtree) replays through the opened sheet', async t => {
  // s11 shape: File › Open Folder, then the host window's AX tree carries the
  // opened sheet whose 打开 button appears only after the menu step's press.
  const host = {
    ...windowRecord({ id: 'w-21', app: textedit, pid: 601, title: 'QA Notes', fields: [['notes', '@w21:e1']] }),
  };
  host.data = sheetHostEnvelope('w-21', 'QA Notes', { toolbar: [toolbarButton('@w21:e2', '打开')] });
  const openedHost = sheetHostEnvelope('w-21', 'QA Notes', {
    toolbar: [toolbarButton('@w21:e2', '打开')],
    sheet: [sheetButton('@w21:e31', '打开'), {
      role: 'textfield', name: 'notes', ref_id: '@w21:e1',
      bounds: { x: 220, y: 200, width: 300, height: 30 }, states: ['focused'], children: [],
    }],
  });
  const sheetWindow = {
    id: 'w-41', app: textedit, pid: 601, title: 'Open Folder', role: 'sheet', ownerWindowNumber: 21,
    data: openedHost,
  };
  const dir = mkdtempSync(join(tmpdir(), 'cuekeeper-menu-sheet-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const world = fakeWorld({ windows: [host, sheetWindow], focused: 'w-41' });
  let menuReads = 0;
  world.desktop.snapshotSurface = async (surface, surfaceOptions) => {
    world.state.calls.push(['snapshotSurface', surface, surfaceOptions]);
    menuReads += 1;
    return parseSurface(menubarEnvelope([{ title: 'File', items: [{ title: 'Open Folder', open: menuReads >= 2 }] }]));
  };
  const baseClick = world.desktop.click.bind(world.desktop);
  world.desktop.click = async (ref, options = {}) => {
    const delivery = await baseClick(ref, options);
    if (ref === '@mb:e3') {
      // Pressing the final item opens the sheet into the host window's tree.
      host.data = openedHost;
    }
    return delivery;
  };
  const flow = parseFlowV2({
    version: 2, id: 's11-shape', name: 's11 shape', appPaths: { [textedit]: appPaths[textedit] },
    steps: [
      { id: 'menu-open', kind: 'menu_select', scope: { kind: 'app', app: textedit }, menuPath: ['File', 'Open Folder'] },
      {
        id: 'click-open', kind: 'click', scope: notesScope,
        target: { kind: 'element', role: 'button', name: '打开', path: ['window', 'sheet', 'button'] },
      },
      { id: 'assert-notes', kind: 'assert', scope: notesScope, check: { target: { kind: 'element', role: 'textfield', name: 'notes' }, expect: { property: 'exists', equals: true } } },
    ],
  });
  const report = await runFlowV2(flow, {
    desktop: world.desktop, signal: new AbortController().signal,
    identityFor: identityFactory(world), leaseDirectory: dir,
  });
  assert.equal(report.status, 'passed', JSON.stringify(report.entries, null, 2));
  assert.equal(reportV2Check.Check(report), true);
  for (const id of ['menu-open', 'click-open', 'assert-notes']) assert.equal(entry(report, id).status, 'passed', id);
  assert.deepEqual(callsOf(world, 'click'), [['click', '@mb:e1'], ['click', '@mb:e3'], ['click', '@w21:e31']],
    'menu bar item, then the opened item, then the sheet 打开 (never the toolbar 打开)');
  assert.equal(report.entries.some(item => ['WINDOW_NOT_FOUND', 'FOCUS_INTERRUPTED', 'UNSAFE_POINT'].includes(item.code)), false);
  assert.deepEqual(callsOf(world, 'focusWindow'), [], 'the sheet of the bound host window needs no raise');
  // The menu step activated the app (open with activate) before reading the bar.
  const allCalls = world.state.calls.map(call => call[0]);
  assert.ok(allCalls.indexOf('open') < allCalls.indexOf('snapshotSurface'));
});
