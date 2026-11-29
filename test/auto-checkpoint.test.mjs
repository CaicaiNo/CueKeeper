import assert from 'node:assert/strict';
import test from 'node:test';
import { submitSecurePassword } from '../dist/auto-checkpoint.js';

function snapshot(windowId, title, nodes) {
  return {
    complete: true,
    windowId,
    window: { id: windowId, title },
    tree: {
      role: 'window', name: title, bounds: { x: 0, y: 0, width: 500, height: 300 },
      children: nodes,
    },
  };
}

function desktopFixture({ windows, apps, snapshots }) {
  const calls = [];
  return {
    calls,
    async listApps() { return apps; },
    async listAllWindows() { return windows; },
    async snapshotWindow(id) {
      calls.push(['snapshotWindow', id]);
      const value = snapshots[id];
      if (!value) throw new Error('unreadable');
      return value;
    },
    async setValue(ref, text) { calls.push(['setValue', ref, text]); },
    async press(combo, snap) { calls.push(['press', combo, snap.windowId]); },
  };
}

test('the stored password is written only into a trusted secure dialog', async () => {
  const secure = snapshot('w-security', '认证', [{
    role: 'textfield', ref: '@s:e1', secure: true, states: [], children: [],
    bounds: { x: 100, y: 100, width: 200, height: 24 },
  }]);
  const desktop = desktopFixture({
    apps: [{ pid: 42, bundleId: 'com.apple.SecurityAgent', name: 'SecurityAgent' }],
    windows: [
      { id: 'w-security', title: '认证', pid: 42, isFocused: true },
    ],
    snapshots: { 'w-security': secure },
  });
  await submitSecurePassword(desktop, 'admin-password');
  assert.deepEqual(desktop.calls, [
    ['snapshotWindow', 'w-security'],
    ['setValue', '@s:e1', 'admin-password'],
    ['press', 'return', 'w-security'],
  ]);
});

test('an unrelated focused password field is never written', async () => {
  const secure = snapshot('w-password-manager', '密码管理器', [{
    role: 'textfield', ref: '@p:e1', secure: true, states: [], children: [],
    bounds: { x: 100, y: 100, width: 200, height: 24 },
  }]);
  const desktop = desktopFixture({
    apps: [{ pid: 43, bundleId: 'com.example.passwordmanager', name: 'Password Manager' }],
    windows: [
      { id: 'w-password-manager', title: '密码管理器', pid: 43, isFocused: true },
    ],
    snapshots: { 'w-password-manager': secure },
  });
  await assert.rejects(submitSecurePassword(desktop, 'admin-password'), error =>
    error.code === 'SECURE_INPUT_FAILED' && /password was not typed/.test(error.message));
  assert.deepEqual(desktop.calls, [], 'the untrusted window was not even read');
});
