import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AppIdentitySession } from '../dist/app-identity.js';
import { reportV2Check } from '@cuekeeper/shared/contracts-v2';
import { parseFlowV2 } from '@cuekeeper/shared/flow-v2';
import { Fault, parseSnapshot } from '@cuekeeper/shared/locator';
import { runFlowV2 } from '../dist/run-v2.js';
import { ScopeResolver } from '../dist/scope.js';

// Regression coverage for the window-identity/localization change, driven by a
// fake desktop so every case is deterministic and offline. Each test names the
// report row it guards (R2–R6, R9 of the window-localization investigation).

const textedit = 'com.apple.TextEdit';
const finderApp = 'com.apple.finder';
const appPaths = {
  [textedit]: '/Applications/TextEdit.app',
  [finderApp]: '/System/Library/CoreServices/Finder.app',
};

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
        ...(fields.some(([name]) => name === 'Continue') ? [] : [{
          role: 'button',
          name: 'Continue',
          ref_id: `@${windowId.replace('-', '')}:e9`,
          bounds: { x: 120, y: 500, width: 120, height: 32 },
        }]),
      ],
    },
  };
}

function windowRecord({ id, app, pid, title, fields, minimized }) {
  return {
    id, app, pid, title, data: envelope(id, title, fields),
    ...(minimized === undefined ? {} : { minimized }),
  };
}

const withoutContinue = window => {
  window.data.tree.children = window.data.tree.children.filter(child => child.name !== 'Continue');
  return window;
};

/**
 * A fake desktop: window inventory, focus, snapshot reads, the physical
 * pointer moves to record and the driver calls made. `options.minimizedInApp`
 * models the driver's global inventory reporting minimized: false for a
 * background app (AX enrichment only reaches visible windows) while the
 * app-filtered inventory names the real minimized window.
 */
function fakeWorld(options = {}) {
  const state = {
    windows: options.windows ?? [],
    apps: new Map(Object.entries(options.apps ?? {
      [textedit]: [{ pid: 601, startedAt: '601.1', bundleId: textedit, bundlePath: appPaths[textedit] }],
      [finderApp]: [{ pid: 700, startedAt: '700.1', bundleId: finderApp, bundlePath: appPaths[finderApp] }],
    })),
    focused: options.focused,
    calls: [],
    hooks: options.hooks ?? {},
    delivery: options.delivery ?? (() => 'delivered_verified'),
  };
  const byId = id => state.windows.find(window => window.id === id);
  const instanceOf = pid => [...state.apps.values()].flat().find(instance => instance.pid === pid);
  function delivered(command) {
    const forced = state.delivery(command);
    return forced;
  }
  const desktop = {
    async snapshotWindow(windowId, _title, timeoutMs, snapshotOptions) {
      state.calls.push(['snapshotWindow', windowId, timeoutMs, snapshotOptions]);
      const fail = state.hooks.snapshotWindow?.(state, windowId);
      if (fail) throw fail;
      const window = byId(windowId);
      if (!window) throw new Fault('WINDOW_NOT_FOUND', 'no such window');
      return parseSnapshot(window.data, { app: '', window: window.title });
    },
    async focusWindow(windowId) {
      state.calls.push(['focusWindow', windowId]);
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
      return window ? { id: window.id, title: window.title, pid: window.pid, bundleId: window.app } : undefined;
    },
    async listAllWindows() {
      return state.windows.map(window => ({
        id: window.id, title: window.title, processInstance: window.pid, pid: window.pid,
        app: window.app, bundleId: window.app,
        ...(window.data?.tree?.bounds === undefined ? {} : { bounds: window.data.tree.bounds }),
        isFocused: window.id === state.focused,
        ...(window.minimized === undefined ? {} : { minimized: window.minimized }),
      }));
    },
    async listWindows(app) {
      return state.windows.filter(window => window.app === app).map(window => ({
        id: window.id, title: window.title, processInstance: window.pid,
        ...(window.data?.tree?.bounds === undefined ? {} : { bounds: window.data.tree.bounds }),
        ...(window.isFocused === undefined ? {} : { isFocused: window.id === state.focused }),
        ...(window.minimized === undefined ? {} : { minimized: window.minimized }),
      }));
    },
    async listApps() {
      return [...state.apps.entries()].flatMap(([bundleId, instances]) =>
        instances.map(instance => ({ pid: instance.pid, bundleId })));
    },
    async click(ref) {
      state.calls.push(['click', ref]);
      return delivered('click');
    },
    async clickPoint(_snapshot, _target, point, clickOptions = {}) {
      state.calls.push(['clickPoint', point, clickOptions.count ?? 1]);
      return delivered('click');
    },
    async hoverAt(_snapshot, _target, point, hoverOptions = {}) {
      state.calls.push(['hoverAt', point, hoverOptions.travel === true]);
      return delivered('hover');
    },
    async hoverWindowBounds(snapshot) {
      const bounds = byId(snapshot.windowId)?.data?.tree?.bounds;
      if (!bounds) throw new Fault('UNSAFE_POINT', 'The hover window has no bounds');
      return bounds;
    },
    async hoverScreen(point) {
      state.calls.push(['hoverScreen', point]);
      return delivered('hover');
    },
    async listDisplays() {
      return [{ id: '1', isPrimary: true, bounds: { x: 0, y: 0, width: 1470, height: 956 } }];
    },
    async hitTestPoint(snapshot, point) {
      const window = byId(snapshot.windowId);
      const hit = window?.data?.tree?.children?.find(child =>
        child.bounds && point[0] >= child.bounds.x && point[0] < child.bounds.x + child.bounds.width &&
        point[1] >= child.bounds.y && point[1] < child.bounds.y + child.bounds.height);
      return hit ? { inside: true, role: hit.role, name: hit.name } : { inside: false };
    },
    async press(combo, snapshot) {
      state.calls.push(['press', combo, snapshot.windowId]);
      return delivered('press');
    },
    async type(ref, text) {
      state.calls.push(['type', ref, text]);
      return delivered('type');
    },
    async typeFocused(text, app) {
      state.calls.push(['typeFocused', text, app]);
      return delivered('type');
    },
    async clickSemantic(ref) {
      state.calls.push(['clickSemantic', ref]);
      return delivered('click');
    },
    async clickScreen(point) {
      state.calls.push(['clickScreen', point]);
      return delivered('click');
    },
    async scroll(ref, options) {
      state.calls.push(['scroll', ref, options.direction, options.amount]);
      return delivered('scroll');
    },
    async snapshot() { throw new Fault('UNSUPPORTED', 'replay reads windows by ID'); },
    async ensure() { throw new Fault('UNSUPPORTED', 'replay does not repair'); },
  };
  const probe = {
    async available() { return true; },
    async describe(pid) { return instanceOf(pid); },
    async instances(bundleId) { return [...(state.apps.get(bundleId) ?? [])]; },
    async windows() {
      return state.windows.map(window => ({
        number: Number(window.id.slice(2)), ownerPid: window.pid, title: window.title,
      }));
    },
    async validate() { return undefined; },
    async open() {},
  };
  return { state, desktop, probe };
}

function identityFactory(world, pathToBundle) {
  const sessions = new Map();
  return app => {
    let session = sessions.get(app);
    if (!session) {
      session = new AppIdentitySession(
        { app, window: '', appPath: appPaths[app] },
        {
          platform: 'darwin',
          probe: world.probe,
          realpath: async path => path,
          stat: async () => ({ isDirectory: () => true }),
          readBundleId: async path => pathToBundle[path],
          sleep: async ms => new Promise(resolve => setTimeout(resolve, ms)),
        },
      );
      sessions.set(app, session);
    }
    return session;
  };
}

function harness(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'cuekeeper-window-identity-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const world = fakeWorld(options);
  const controller = new AbortController();
  const run = flow => runFlowV2(flow, {
    desktop: world.desktop,
    signal: controller.signal,
    identityFor: identityFactory(world, {
      [appPaths[textedit]]: textedit,
      [appPaths[finderApp]]: finderApp,
    }),
    leaseDirectory: dir,
  });
  return { world, run };
}

const callsOf = (world, name) => world.state.calls.filter(call => call[0] === name);
const entry = (report, id) => report.entries.find(item => item.id === id);

const notesScope = { kind: 'window', app: textedit, windowKey: 'notes', windowTitle: 'QA Notes' };
const pressContinue = {
  id: 'press', kind: 'click', scope: notesScope,
  target: { kind: 'element', role: 'button', name: 'Continue' },
};

function readinessFlow(step) {
  const apps = new Set([textedit]);
  if (step.scope?.kind === 'window') apps.add(step.scope.app);
  return parseFlowV2({
    version: 2, id: 'window-identity', name: 'Window identity',
    appPaths: Object.fromEntries([...apps].map(app => [app, appPaths[app]])),
    steps: [
      { id: 'activate', kind: 'activate_app', scope: { kind: 'app', app: textedit } },
      step,
    ],
  });
}

const blockLoop = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// ---------------------------------------------------------------------------
// R2: candidate reads use the resolver's historical slow-tree budget (not a
// bare driver read), and once the target proved a window the binding is locked
// — a re-read or a focus change never rebinds a same-titled twin.
// ---------------------------------------------------------------------------

test('R2: candidate reads go through the resolver and a slow read gets the historical budget', async t => {
  // The candidate path reads through ScopeResolver.snapshotCandidate, which
  // passes no explicit timeout to the driver (the resolver applies its own
  // historical budget) and remembers how long the read took. A window that
  // read slowly once then gets the 4 s long budget on its next read instead of
  // the driver's 3 s default. The fake models the driver: a budget under 4 s
  // on a big tree expires with INCOMPLETE_TREE.
  const holder = windowRecord({ id: 'w-21', app: textedit, pid: 601, title: 'QA Notes', fields: [['notes', '@w21:e1']] });
  const twin = withoutContinue(
    windowRecord({ id: 'w-22', app: textedit, pid: 601, title: 'QA Notes', fields: [['draft', '@w22:e1']] }),
  );
  const { world } = harness(t, { windows: [twin, holder], focused: 'w-22' });
  const real = world.desktop.snapshotWindow.bind(world.desktop);
  const budgets = [];
  let reads = 0;
  world.desktop.snapshotWindow = async (id, title, timeoutMs, options) => {
    if (id === 'w-21') {
      reads += 1;
      budgets.push(timeoutMs ?? null);
      if (reads === 1) {
        // The candidate's first read is slow: the resolver remembers it.
        await new Promise(resolve => setTimeout(resolve, 1600));
      } else if ((timeoutMs ?? 3000) < 4000) {
        throw new Fault('INCOMPLETE_TREE', 'accessibility snapshot budget expired', false, 'budget');
      }
    }
    return real(id, title, timeoutMs, options);
  };

  const identity = {
    async verifyOwnedWindow(windowId) {
      if (!world.state.windows.some(window => window.id === windowId)) throw new Fault('WINDOW_CHANGED', 'gone');
    },
  };
  const resolver = new ScopeResolver({
    desktop: world.desktop, identityFor: () => identity, signal: new AbortController().signal, wait: async () => {},
  });
  // First candidate read: no explicit timeout, the resolver picks the budget.
  const first = await resolver.snapshotCandidate('w-21', textedit);
  assert.equal(first.windowId, 'w-21');
  assert.equal(budgets[0], null, 'the candidate read goes through the resolver, not a bare driver timeout');
  // The read was slow, so the resolver's history now gives the next read of
  // this window the 4 s long budget instead of the 3 s default.
  const second = await resolver.snapshotCandidate('w-21', textedit);
  assert.equal(second.windowId, 'w-21');
  assert.deepEqual(budgets, [null, 4000], `a slow candidate gets the historical 4 s budget on its next read (${JSON.stringify(budgets)})`);
  // The bound-window path shares the same history and the same budget.
  const binding = { windowId: 'w-21', app: textedit, title: 'QA Notes', observedTitle: 'QA Notes' };
  // Asked for a timeout of 3203 ms — below the 4 s slow budget — the resolver
  // raises it to the historical 4 s budget instead of honouring the short one.
  const third = await resolver.snapshot(binding, 3203);
  assert.equal(third.windowId, 'w-21');
  assert.equal(budgets[budgets.length - 1], 4000, `the bound read also gets the 4 s budget (${JSON.stringify(budgets)})`);
});

test('R2: a slow candidate read on the first round is remembered for the second round', async t => {
  // The twin never holds the target; the holder paints it only on the second
  // round. The holder's first read is slow, so the resolver remembers it and
  // gives its next read the 4 s budget; a read under 4 s of a slow tree
  // expires (INCOMPLETE_TREE) in the fake. A bare 3 s driver read would fail
  // the second round; the resolver's historical budget lets it through.
  const holder = withoutContinue(
    windowRecord({ id: 'w-21', app: textedit, pid: 601, title: 'QA Notes', fields: [['notes', '@w21:e1']] }),
  );
  const twin = withoutContinue(
    windowRecord({ id: 'w-22', app: textedit, pid: 601, title: 'QA Notes', fields: [['draft', '@w22:e1']] }),
  );
  const { world, run } = harness(t, { windows: [holder, twin], focused: 'w-22' });
  const button = { role: 'button', name: 'Continue', ref_id: '@w21:e9', bounds: { x: 120, y: 500, width: 120, height: 32 } };
  const real = world.desktop.snapshotWindow.bind(world.desktop);
  const reads = new Map();
  const budgets = [];
  world.desktop.snapshotWindow = async (id, title, timeoutMs, options) => {
    const count = (reads.get(id) ?? 0) + 1;
    reads.set(id, count);
    if (id === 'w-21') {
      budgets.push(timeoutMs ?? null);
      if (count === 1) await new Promise(resolve => setTimeout(resolve, 1600));
      if (count > 1 && !holder.data.tree.children.includes(button)) {
        holder.data.tree.children = [...holder.data.tree.children, button];
      }
      if (count > 1 && (timeoutMs ?? 3000) < 4000) {
        throw new Fault('INCOMPLETE_TREE', 'accessibility snapshot budget expired', false, 'budget');
      }
    }
    return real(id, title, timeoutMs, options);
  };

  const report = await run(readinessFlow(pressContinue));

  assert.equal(report.status, 'passed', JSON.stringify(report.entries) + ' budgets=' + JSON.stringify(budgets));
  assert.deepEqual(callsOf(world, 'click'), [['click', '@w21:e9']]);
  // The candidate reads go through the resolver (no explicit timeout).
  assert.equal(budgets[0], null, `candidate read uses the resolver (${JSON.stringify(budgets)})`);
  assert.ok(budgets.slice(1).every(budget => budget !== null && budget >= 4000),
    `the slow candidate's later reads got the 4 s slow budget (${JSON.stringify(budgets)})`);
});

// ---------------------------------------------------------------------------
// R3: a candidate read that has not answered yet is awaited, not counted as
// "does not hold" and failed at 3 s. An already-read holder is locked.
// ---------------------------------------------------------------------------

test('R3: a holder already read is locked while another candidate read is still outstanding', async t => {
  // Two same-titled windows. The holder is read quickly; the twin's read hangs
  // past the 3 s selection budget. The proof must not fail at 3 s nor treat the
  // twin's missing answer as "does not hold": it locks the proven holder and
  // presses once in it.
  const holder = windowRecord({ id: 'w-21', app: textedit, pid: 601, title: 'QA Notes', fields: [['notes', '@w21:e1']] });
  const twin = withoutContinue(
    windowRecord({ id: 'w-22', app: textedit, pid: 601, title: 'QA Notes', fields: [['draft', '@w22:e1']] }),
  );
  const { world, run } = harness(t, { windows: [holder, twin], focused: 'w-22' });
  const real = world.desktop.snapshotWindow.bind(world.desktop);
  let release;
  const held = new Promise(resolve => { release = resolve; });
  let hungOnce = false;
  world.desktop.snapshotWindow = async (id, title, timeoutMs, options) => {
    if (id === 'w-22' && !hungOnce) {
      hungOnce = true;
      await held;
    }
    return real(id, title, timeoutMs, options);
  };

  const started = performance.now();
  const report = await run(readinessFlow(pressContinue));
  const elapsed = performance.now() - started;
  release();

  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.deepEqual(callsOf(world, 'click'), [['click', '@w21:e9']],
    'the press lands in the window that was proven to hold the target');
  assert.ok(!callsOf(world, 'focusWindow').includes(['focusWindow', 'w-22']));
  assert.ok(elapsed < 8000, `the proof locked the holder instead of waiting the cap (${Math.round(elapsed)} ms)`);
});

test('R3: a read that has not answered is waited for past the 3 s selection budget, then the locked holder is proven', async t => {
  // The twin answers slowly (4 s): slower than the old 3 s selection budget.
  // Because the holder is already proven, the proof locks it at the deadline
  // and continues with its stability proof instead of failing TARGET_NOT_READY.
  const holder = windowRecord({ id: 'w-21', app: textedit, pid: 601, title: 'QA Notes', fields: [['notes', '@w21:e1']] });
  const twin = withoutContinue(
    windowRecord({ id: 'w-22', app: textedit, pid: 601, title: 'QA Notes', fields: [['draft', '@w22:e1']] }),
  );
  const { world, run } = harness(t, { windows: [twin, holder], focused: 'w-21' });
  const real = world.desktop.snapshotWindow.bind(world.desktop);
  let slowTwice = 0;
  world.desktop.snapshotWindow = async (id, title, timeoutMs, options) => {
    if (id === 'w-22' && slowTwice < 1) {
      slowTwice += 1;
      await new Promise(resolve => setTimeout(resolve, 4200));
    }
    return real(id, title, timeoutMs, options);
  };

  const report = await run(readinessFlow(pressContinue));

  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.deepEqual(callsOf(world, 'click'), [['click', '@w21:e9']]);
});

test('R3: when no candidate has answered the proof waits for the outstanding read instead of failing at 3 s', async t => {
  // The only candidate (single window) is slow by 3.5 s. The old selection
  // budget failed the step at 3 s; the selection now stays open while the read
  // is in flight and proves the window when it answers.
  const holder = windowRecord({ id: 'w-21', app: textedit, pid: 601, title: 'QA Notes', fields: [['notes', '@w21:e1']] });
  const twin = withoutContinue(
    windowRecord({ id: 'w-22', app: textedit, pid: 601, title: 'QA Notes', fields: [['draft', '@w22:e1']] }),
  );
  const { world, run } = harness(t, { windows: [holder, twin], focused: 'w-21' });
  const real = world.desktop.snapshotWindow.bind(world.desktop);
  let first = true;
  world.desktop.snapshotWindow = async (id, title, timeoutMs, options) => {
    if (id === 'w-21' && first) {
      first = false;
      await new Promise(resolve => setTimeout(resolve, 3500));
    }
    return real(id, title, timeoutMs, options);
  };

  const report = await run(readinessFlow(pressContinue));

  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.deepEqual(callsOf(world, 'click'), [['click', '@w21:e9']]);
});

test('R2: once the target proved a window the binding is locked, not re-read into a twin', async t => {
  // Round 1: only w-21 holds the control, so the choice proves and locks it.
  // Its first proof read then fails transiently while the operator's focus
  // moves to the twin w-22, which now also carries a control with the recorded
  // name. The run must never re-open the choice and "read once" the focused
  // twin into the bind: the twin gets no click and no focus, and the press
  // lands only in the locked window (or nowhere when the operator took focus).
  const holder = windowRecord({ id: 'w-21', app: textedit, pid: 601, title: 'QA Notes', fields: [['notes', '@w21:e1']] });
  const twin = withoutContinue(
    windowRecord({ id: 'w-22', app: textedit, pid: 601, title: 'QA Notes', fields: [['draft', '@w22:e1']] }),
  );
  const button = { role: 'button', name: 'Continue', ref_id: '@w21:e9', bounds: { x: 120, y: 500, width: 120, height: 32 } };
  const { world, run } = harness(t, { windows: [holder, twin], focused: 'w-21' });
  const real = world.desktop.snapshotWindow.bind(world.desktop);
  let holderReads = 0;
  let twinReads = 0;
  world.desktop.snapshotWindow = async (id, title, timeoutMs, options) => {
    if (id === 'w-21') {
      holderReads += 1;
      if (holderReads === 2) {
        // The proof's first read of the locked window fails transiently; the
        // operator's focus has moved to the twin and the twin now holds a
        // control with the recorded name too.
        world.state.focused = 'w-22';
        if (!twin.data.tree.children.some(child => child.name === 'Continue')) {
          twin.data.tree.children = [...twin.data.tree.children, { ...button, ref_id: '@w22:e9' }];
        }
        throw new Fault('INCOMPLETE_TREE', 'accessibility snapshot budget expired', false, 'budget');
      }
    }
    if (id === 'w-22') twinReads += 1;
    return real(id, title, timeoutMs, options);
  };

  const report = await run(readinessFlow(pressContinue));

  assert.notDeepEqual(callsOf(world, 'click'), [['click', '@w22:e9']],
    'the focused twin that was read once after the lock is never clicked');
  assert.deepEqual(callsOf(world, 'click'), [],
    'the operator took the focus away, so nothing is clicked in either window');
  assert.ok(!callsOf(world, 'focusWindow').some(call => call[1] === 'w-22'),
    'the twin is never brought forward as the bound window');
  assert.equal(twinReads, 1, 'the twin was read once while choosing and never again as a candidate');
  assert.equal(report.status !== 'passed', true);
});

// ---------------------------------------------------------------------------
// R4: a window that retitles itself inside the flow keeps its binding and its
// steps (including a hover) succeed through the recorded identity.
// ---------------------------------------------------------------------------

function retitleFlow(scope) {
  return parseFlowV2({
    version: 2, id: 'retitle', name: 'Retitle',
    appPaths: { [finderApp]: appPaths[finderApp] },
    steps: [
      {
        id: 'first', kind: 'click', scope: { ...scope, windowTitle: '应用程序' },
        target: { kind: 'element', role: 'button', name: 'Continue' },
      },
      {
        id: 'hover', kind: 'hover', scope: { ...scope, windowTitle: '下载' }, durationMs: 0,
        target: { kind: 'element', role: 'textfield', name: 'notes' },
      },
      {
        id: 'last', kind: 'click', scope: { ...scope, windowTitle: '下载' },
        target: { kind: 'element', role: 'button', name: 'Continue' },
      },
    ],
  });
}

test('R4: a window retitled between steps stays bound and its hover succeeds', async t => {
  const receiver = windowRecord({
    id: 'w-45', app: finderApp, pid: 700, title: '应用程序', fields: [['notes', '@w45:e1']],
  });
  const twin = windowRecord({
    id: 'w-46', app: finderApp, pid: 700, title: '下载', fields: [['notes', '@w46:e1']],
  });
  const { world, run } = harness(t, { windows: [receiver, twin], focused: 'w-45' });
  const flow = retitleFlow({
    kind: 'window', app: finderApp, windowKey: 'finder-1', windowTitle: '应用程序',
    windowNumber: 45, pid: 700, observedTitle: '应用程序',
  });
  world.state.hooks.afterFocus = (state, windowId) => {
    if (windowId !== 'w-45') return;
    // The window navigates from 应用程序 to 下载; the twin already carries 下载.
    receiver.title = '下载';
    receiver.data = envelope('w-45', '下载', [['notes', '@w45:e1']]);
    state.focused = 'w-45';
  };
  // The first step resolves by recorded window number + pid; no focus is needed
  // (the window is already in front) so retitle the window right after the
  // first click instead.
  world.desktop.click = async (ref) => {
    world.state.calls.push(['click', ref]);
    if (ref === '@w45:e9' && receiver.title === '应用程序') {
      receiver.title = '下载';
      receiver.data = envelope('w-45', '下载', [['notes', '@w45:e1']]);
    }
    return 'delivered_verified';
  };

  const report = await run(flow);

  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.deepEqual(callsOf(world, 'click').map(call => call[1]), ['@w45:e9', '@w45:e9'],
    'both clicks landed in the recorded physical window, never the same-titled twin');
  assert.deepEqual(callsOf(world, 'hoverAt').map(call => call[1]), [[420, 170]],
    'the hover resolved in the same window and succeeded');
  const hover = entry(report, 'hover');
  assert.match(hover.message ?? '', /window title changed from "应用程序" to "下载"/);
  assert.equal(hover.deliveredVia, 'element');
  assert.ok(reportV2Check.Check(report), 'the report keeps the v2 schema');
});

// ---------------------------------------------------------------------------
// R5: the recorded window number now belongs to another process: refuse it.
// ---------------------------------------------------------------------------

test('R5: a recorded window number reused by another process is refused, not bound', async t => {
  // The recording named Finder pid 700 window 45. This run Finder is pid 701
  // (it restarted); the new process happens to have a window with number 45
  // that carries the recorded title. Its identity is not the recorded one, so
  // it must not be bound by its number — nor by its title, which is now only
  // an accident of the recycled window.
  const reused = windowRecord({
    id: 'w-45', app: finderApp, pid: 701, title: '下载', fields: [['notes', '@w45:e1']],
  });
  const { world, run } = harness(t, {
    windows: [reused],
    focused: 'w-45',
    apps: { [finderApp]: [{ pid: 701, startedAt: '701.1', bundleId: finderApp, bundlePath: appPaths[finderApp] }] },
  });
  const flow = parseFlowV2({
    version: 2, id: 'window-reused', name: 'Window reused',
    appPaths: { [finderApp]: appPaths[finderApp] },
    steps: [{
      id: 'press', kind: 'click',
      scope: {
        kind: 'window', app: finderApp, windowKey: 'finder-1', windowTitle: '下载',
        windowNumber: 45, pid: 700, observedTitle: '下载',
      },
      target: { kind: 'element', role: 'button', name: 'Continue' },
    }],
  });

  const report = await run(flow);

  assert.equal(report.status, 'blocked', JSON.stringify(report.entries));
  const failed = entry(report, 'press');
  assert.equal(failed.code, 'WINDOW_NOT_FOUND');
  assert.match(failed.message, /recorded window w-45 is now owned by another process \(pid 701, recorded pid 700\)/);
  assert.deepEqual(callsOf(world, 'click'), [], 'no input reached the window that took the number');
  assert.deepEqual(callsOf(world, 'snapshotWindow'), [],
    'the reused number was never read as the bound window');
  assert.ok(reportV2Check.Check(report), 'the report keeps the v2 schema');
});

test('R5: a recorded window number still owned by the recorded process binds without a title match', async t => {
  // Finder did not restart, but the window retitled 下载 → 文稿 and a twin with
  // the recorded title exists (focused). The recorded number + pid identifies
  // the window: it is in front and bound by its identity, not the twin.
  const moved = windowRecord({
    id: 'w-45', app: finderApp, pid: 700, title: '文稿', fields: [['notes', '@w45:e1']],
  });
  const twin = windowRecord({
    id: 'w-46', app: finderApp, pid: 700, title: '下载', fields: [['notes', '@w46:e1']],
  });
  const { world, run } = harness(t, { windows: [moved, twin], focused: 'w-45' });
  const flow = parseFlowV2({
    version: 2, id: 'window-number', name: 'Window number',
    appPaths: { [finderApp]: appPaths[finderApp] },
    steps: [{
      id: 'press', kind: 'click',
      scope: {
        kind: 'window', app: finderApp, windowKey: 'finder-1', windowTitle: '下载',
        windowNumber: 45, pid: 700, observedTitle: '下载',
      },
      target: { kind: 'element', role: 'button', name: 'Continue' },
    }],
  });

  const report = await run(flow);

  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.deepEqual(callsOf(world, 'click'), [['click', '@w45:e9']]);
  const passed = entry(report, 'press');
  assert.match(passed.message ?? '', /window title changed from "下载" to "文稿"/);
  assert.equal(passed.windowIdentity?.selectedBy, 'recorded-window');
  assert.ok(reportV2Check.Check(report), 'the report keeps the v2 schema');
});

// ---------------------------------------------------------------------------
// R6: a read failure on a candidate is retried with the long (historical)
// budget instead of failing at the short default.
// ---------------------------------------------------------------------------

test('R6: candidate reads are bounded by the slow-tree budget after a slow read', async t => {
  // A candidate's read exceeds the 1.5 s slow threshold. From then on the
  // candidate path reads it through the resolver's history with the 4 s
  // budget (not the driver's 3 s default and not a raw desktop.snapshotWindow
  // call). The fake expires any later read of w-21 under 4 s.
  const holder = windowRecord({ id: 'w-21', app: textedit, pid: 601, title: 'QA Notes', fields: [['notes', '@w21:e1']] });
  const twin = withoutContinue(
    windowRecord({ id: 'w-22', app: textedit, pid: 601, title: 'QA Notes', fields: [['draft', '@w22:e1']] }),
  );
  const { world, run } = harness(t, { windows: [holder, twin], focused: 'w-21' });
  const real = world.desktop.snapshotWindow.bind(world.desktop);
  const timeouts = [];
  world.desktop.snapshotWindow = async (id, title, timeoutMs, options) => {
    if (id === 'w-21') {
      timeouts.push(timeoutMs ?? null);
      if (timeouts.length === 1) await new Promise(resolve => setTimeout(resolve, 1600));
      else if ((timeoutMs ?? 3000) < 4000) {
        throw new Fault('INCOMPLETE_TREE', 'accessibility snapshot budget expired', false, 'budget');
      }
    }
    return real(id, title, timeoutMs, options);
  };

  const report = await run(readinessFlow(pressContinue));

  assert.equal(report.status, 'passed', JSON.stringify(report.entries) + ' timeouts=' + JSON.stringify(timeouts));
  assert.equal(timeouts[0], null, `the candidate read goes through the resolver (${JSON.stringify(timeouts)})`);
  assert.ok(timeouts.slice(1).every(timeout => timeout !== null && timeout >= 4000),
    `the second read uses the resolver's 4 s slow budget (${JSON.stringify(timeouts)})`);
});

// ---------------------------------------------------------------------------
// R9: a minimized window does not take part in the choice while a visible
// same-titled window exists; once restored it can be bound.
// ---------------------------------------------------------------------------

test('R9: a minimized same-titled window is skipped in favor of the visible one', async t => {
  // The minimized window carries the control too; the visible twin is the one
  // the operator can act in. The app-filtered inventory reports the real
  // minimized state (the global inventory reports false for background apps).
  const minimized = windowRecord({
    id: 'w-22', app: textedit, pid: 601, title: 'QA Notes', fields: [['notes', '@w22:e1']], minimized: true,
  });
  const visible = windowRecord({
    id: 'w-21', app: textedit, pid: 601, title: 'QA Notes', fields: [['notes', '@w21:e1']],
  });
  visible.minimized = false;
  const { world, run } = harness(t, { windows: [minimized, visible], focused: 'w-21' });
  // The global inventory hides the minimized fact (as the real driver does for
  // a background window); only the app-filtered listWindows(app) carries it.
  const realAll = world.desktop.listAllWindows.bind(world.desktop);
  world.desktop.listAllWindows = async () => (await realAll()).map(window => ({
    ...window, minimized: false,
  }));

  const report = await run(readinessFlow(pressContinue));

  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.deepEqual(callsOf(world, 'click'), [['click', '@w21:e9']]);
  assert.ok(!callsOf(world, 'snapshotWindow').some(call => call[1] === 'w-22'),
    'the minimized window did not consume selection budget');
  assert.match(entry(report, 'press').message ?? '', /more than one window was titled "QA Notes"/);
});

test('R9: once the minimized window is restored it can be chosen by its target', async t => {
  // The focused visible window does not hold the target; the minimized window
  // does. The global inventory hides the minimized fact, the app-filtered one
  // carries it. The step waits, the operator restores the minimized window,
  // and only then can the choice be made in it: the target is never clicked
  // in the visible window that does not hold it.
  const minimized = windowRecord({
    id: 'w-22', app: textedit, pid: 601, title: 'QA Notes', fields: [['notes', '@w22:e1']], minimized: true,
  });
  const visible = withoutContinue(
    windowRecord({ id: 'w-21', app: textedit, pid: 601, title: 'QA Notes', fields: [['other', '@w21:e1']] }),
  );
  visible.minimized = false;
  const { world, run } = harness(t, { windows: [minimized, visible], focused: 'w-21' });
  const realAll = world.desktop.listAllWindows.bind(world.desktop);
  world.desktop.listAllWindows = async () => (await realAll()).map(window => ({
    ...window, minimized: false,
  }));
  const realList = world.desktop.listWindows.bind(world.desktop);
  world.desktop.listWindows = async app => (await realList(app)).map(window => ({
    ...window, ...(window.id === 'w-22' ? { minimized: minimized.minimized } : {}),
  }));
  let restoredAt = null;
  const snapshots = [];
  const realSnap = world.desktop.snapshotWindow.bind(world.desktop);
  world.desktop.snapshotWindow = async (id, title, timeoutMs, options) => {
    snapshots.push([id, restoredAt]);
    return realSnap(id, title, timeoutMs, options);
  };
  setTimeout(() => { minimized.minimized = false; restoredAt = performance.now(); }, 500);

  const report = await run(readinessFlow(pressContinue));

  assert.equal(report.status, 'passed', JSON.stringify(report.entries));
  assert.deepEqual(callsOf(world, 'click'), [['click', '@w22:e9']]);
  // The minimized window is not read while it is minimized: the visible window
  // does not hold the target, so nothing was clicked there either.
  assert.ok(snapshots.every(([id]) => id !== 'w-22' || restoredAt !== null),
    `the minimized window was not read before it was restored (${JSON.stringify(snapshots)})`);
  assert.ok(snapshots.some(([id]) => id === 'w-21'), 'the visible window was read while the other was minimized');
  assert.ok(reportV2Check.Check(report));
});

// ---------------------------------------------------------------------------
// Scope-level checks (unit): recorded window identity and title drift.
// ---------------------------------------------------------------------------

function resolverFor(world, signal = new AbortController().signal, pid = 700) {
  const identity = {
    pid,
    processInstance: '700.1',
    async prepare() { return { pid, startedAt: '700.1' }; },
    async ownedWindows() {
      return world.state.windows.filter(window => window.app === finderApp && window.pid === pid).map(window => ({
        id: window.id, title: window.title, pid: window.pid,
        ...(window.isFocused === undefined ? {} : { isFocused: window.id === world.state.focused }),
        ...(window.minimized === undefined ? {} : { minimized: window.minimized }),
      }));
    },
    async verifyOwnedWindow(windowId) {
      if (!world.state.windows.some(window => window.id === windowId)) {
        throw new Fault('WINDOW_CHANGED', 'the window is gone');
      }
    },
  };
  return new ScopeResolver({
    desktop: world.desktop, identityFor: () => identity, signal, wait: async () => {},
  });
}

test('R5 unit: a recorded window number owned by another pid is refused with the owner named', async () => {
  // The window number now belongs to Finder pid 999 (a different process than
  // the recorded pid 700). The recorded number must not bind to it.
  const world = fakeWorld({
    windows: [{ id: 'w-45', app: finderApp, pid: 999, title: '下载' }],
  });
  const resolver = resolverFor(world, new AbortController().signal, 999);
  await assert.rejects(
    resolver.resolveWindow({
      kind: 'window', app: finderApp, windowKey: 'finder-1', windowTitle: '下载',
      windowNumber: 45, pid: 700,
    }),
    error => error.code === 'WINDOW_NOT_FOUND' &&
      /w-45/.test(error.message) && /another process|pid 700/.test(error.message),
  );
});

test('R5 unit: a recorded window number survives a retitle and reports the title change once', async () => {
  const world = fakeWorld({
    windows: [{ id: 'w-45', app: finderApp, pid: 700, title: '文稿' }],
  });
  const resolver = resolverFor(world);
  const binding = await resolver.resolveWindow({
    kind: 'window', app: finderApp, windowKey: 'finder-1', windowTitle: '下载',
    windowNumber: 45, pid: 700, observedTitle: '下载',
  });
  assert.equal(binding.windowId, 'w-45');
  assert.equal(binding.boundByRecordedWindow, true);
  assert.deepEqual(binding.titleChanged, { recorded: '下载', actual: '文稿' });
});
