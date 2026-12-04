import assert from 'node:assert/strict';
import test from 'node:test';
import { Fault } from '@cuekeeper/shared/locator';
import { ScopeResolver } from '../dist/scope.js';

const scope = { kind: 'window', app: 'com.example.Electron', windowKey: 'main', windowTitle: 'Notes' };

/**
 * The driver focuses the window but its own settle check reports ACTION_FAILED,
 * which is what VS Code does on macOS. The observed inventory is the only
 * evidence that decides whether that failure is real.
 */
function resolverWith({ focused }) {
  const windows = [{ id: 'w-11', title: 'Notes', isFocused: focused, pid: 42 }];
  const desktop = {
    async focusWindow() {
      throw new Fault('ACTION_FAILED', 'fixture-driver focus-window returned ACTION_FAILED');
    },
    async listAllWindows() {
      return windows;
    },
  };
  const identity = {
    pid: 42,
    processInstance: 'instance-1',
    async prepare() {
      return { pid: 42, startedAt: 'instance-1' };
    },
    async ownedWindows() {
      return windows;
    },
    async focusOwnedWindow(target) {
      await target.focusWindow('w-11');
    },
  };
  return new ScopeResolver({
    desktop, identityFor: () => identity, signal: new AbortController().signal,
    wait: async () => {},
  });
}

test('a window that reports itself focused passes a failed driver settle check', async () => {
  const resolver = resolverWith({ focused: true });
  const binding = await resolver.focusAfter(scope);
  assert.equal(binding.windowId, 'w-11');
  assert.equal(binding.focusGeneration, 1);
  assert.equal(resolver.foreground, 'w-11');
});

test('the same driver failure stays fatal when the window is not focused', async () => {
  const resolver = resolverWith({ focused: false });
  await assert.rejects(() => resolver.focusAfter(scope), error => error.code === 'ACTION_FAILED');
  assert.equal(resolver.foreground, undefined);
});

function focusWorld(initial) {
  const state = { focused: initial, focusCalls: [] };
  const desktop = {
    async focusedWindow() { return state.focused; },
    async focusWindow(windowId) {
      state.focusCalls.push(windowId);
      state.focused = { id: windowId, title: 'Notes', pid: 42 };
    },
  };
  const identity = {
    pid: 42,
    processInstance: 'instance-1',
    async prepare() { return { pid: 42, startedAt: 'instance-1' }; },
    async ownedWindows() { return [{ id: 'w-11', title: 'Notes', pid: 42, isFocused: true }]; },
    async focusOwnedWindow(target) { await target.focusWindow('w-11'); },
  };
  const resolver = new ScopeResolver({
    desktop, identityFor: () => identity, signal: new AbortController().signal,
    sameAppFocusGraceMs: 200, otherAppFocusGraceMs: 20, focusPollMs: 5,
    wait: async () => {},
  });
  return { state, desktop, resolver };
}

test('a same-app sheet may keep focus while the bound window returns', async () => {
  const { desktop, resolver } = focusWorld({ id: 'w-11', title: 'Notes', pid: 42 });
  const binding = await resolver.focusAfter(scope);
  let polls = 0;
  const sheet = { id: 'w-12', title: '安装进度', pid: 42, appName: 'Installer' };
  desktop.focusedWindow = async () => {
    polls += 1;
    return polls >= 3 ? { id: 'w-11', title: 'Notes', pid: 42 } : sheet;
  };
  await resolver.confirmForeground(binding);
  assert.equal(binding.windowId, 'w-11');
  assert.ok(polls >= 3, 'the run waited for the same-app sheet to close');
});

test('an unrelated app that takes the foreground stops with its identity evidence', async () => {
  const { state, resolver } = focusWorld({ id: 'w-11', title: 'Notes', pid: 42 });
  const binding = await resolver.focusAfter(scope);
  state.focused = {
    id: 'w-12', title: 'Terminal', pid: 43, appName: 'Terminal',
    bundleId: 'com.apple.Terminal',
  };
  await assert.rejects(
    resolver.confirmForeground(binding),
    error => error.code === 'FOCUS_INTERRUPTED' &&
      /"Terminal" \(Terminal, pid 43, w-12\)/.test(error.message) &&
      error.detail?.windowId === 'w-12' &&
      error.detail?.app === 'Terminal' &&
      error.detail?.bundleId === 'com.apple.Terminal' &&
      error.detail?.pid === 43 &&
      error.detail?.expectedWindowId === 'w-11');
});

test('HAOC-222 review 2: a deadline that passed during the foreground read starts no focus', async () => {
  // The proof observed another window in front, so it would focus the bound one.
  // The caller's deadline passed while that read was in flight; the focus command
  // must not be issued even though the deadline's own timer has not fired.
  const windows = [
    { id: 'w-11', title: 'Notes', isFocused: false, pid: 42 },
    { id: 'w-12', title: 'Other', isFocused: true, pid: 43 },
  ];
  const calls = [];
  const desktop = {
    async focusedWindow() {
      return { id: 'w-12', title: 'Other' };
    },
    async focusWindow(windowId) {
      calls.push(windowId);
    },
  };
  const identity = {
    pid: 42,
    processInstance: 'instance-1',
    async prepare() {
      return { pid: 42, startedAt: 'instance-1' };
    },
    async ownedWindows() {
      return windows;
    },
    async focusOwnedWindow(target) {
      await target.focusWindow('w-11');
    },
  };
  const resolver = new ScopeResolver({
    desktop, identityFor: () => identity, signal: new AbortController().signal,
    wait: async () => {},
  });
  const binding = {
    app: 'com.example.Electron', windowKey: 'main', pid: 42, processInstance: 'instance-1',
    windowNumber: 11, windowId: 'w-11', title: 'Notes', observedTitle: 'Notes', focusGeneration: 0,
  };

  await assert.rejects(
    resolver.confirmForeground(binding, undefined, () => {
      throw new Fault('TARGET_NOT_READY', 'the readiness deadline passed during the foreground read');
    }),
    /readiness deadline passed/,
  );
  assert.deepEqual(calls, [], 'no focus command follows a foreground read that outlived the deadline');

  // Control: the same foreground state does focus when the deadline still holds.
  await resolver.confirmForeground(binding);
  assert.deepEqual(calls, ['w-11'], 'the guard is the only reason the focus was withheld');
});
