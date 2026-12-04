import assert from 'node:assert/strict';
import test from 'node:test';
import { confirmSecureDialog, findAuthorizationWindow, revealPasswordPrompt, secureDialogVisible, submitSecurePassword } from '../dist/auto-checkpoint.js';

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
    async focus(ref) { calls.push(['focus', ref]); },
    async press(combo, snap) { calls.push(['press', combo, snap.windowId]); },
    async click(ref) { calls.push(['click', ref]); },
    async clickScreen(point) { calls.push(['clickScreen', point]); },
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
    ['focus', '@s:e1'],
    ['setValue', '@s:e1', 'admin-password'],
    ['press', 'return', 'w-security'],
    ['snapshotWindow', 'w-security'],
    ['focus', '@s:e1'],
    ['setValue', '@s:e1', 'admin-password'],
    ['snapshotWindow', 'w-security'],
  ], 'the password is re-asserted before the explicit confirm click');
});

test('an Installer authorization sheet is detected without the global secure flag', async () => {
  const secure = snapshot('w-installer', '安装器', [{
    role: 'textfield', ref: '@i:e1', secure: true, states: [], children: [],
    bounds: { x: 100, y: 100, width: 200, height: 24 },
  }]);
  const desktop = desktopFixture({
    apps: [{ pid: 44, bundleId: 'com.apple.installer', name: '安装器' }],
    windows: [{ id: 'w-installer', title: '安装器', pid: 44, isFocused: true }],
    snapshots: { 'w-installer': secure },
  });
  assert.equal(await secureDialogVisible(desktop), true);
});

test('a Touch ID authorization window is found before it shows a secure field', async () => {
  const touch = snapshot('w-touch', '未命名', [
    { role: 'statictext', name: '使用触控ID或输入密码以继续', states: [], children: [], bounds: { x: 20, y: 40, width: 220, height: 20 } },
    { role: 'button', name: '取消', ref: '@t:e7', states: [], children: [], bounds: { x: 20, y: 80, width: 220, height: 28 } },
  ]);
  const desktop = desktopFixture({
    apps: [{ pid: 42, bundleId: 'com.apple.SecurityAgent', name: 'SecurityAgent' }],
    windows: [{ id: 'w-touch', title: '未命名', pid: 42, isFocused: true }],
    snapshots: { 'w-touch': touch },
  });
  assert.equal(await secureDialogVisible(desktop), false, 'there is no secure field yet');
  const dialog = await findAuthorizationWindow(desktop);
  assert.equal(dialog?.window.id, 'w-touch');
  assert.equal(dialog?.snapshot.windowId, 'w-touch');
});

test('an Installer window without a secure field is not a password prompt', async () => {
  const plain = snapshot('w-installer', '安装器', [{
    role: 'button', name: '安装', ref: '@i:e9', states: [], children: [],
    bounds: { x: 100, y: 100, width: 80, height: 24 },
  }]);
  const desktop = desktopFixture({
    apps: [{ pid: 44, bundleId: 'com.apple.installer', name: '安装器' }],
    windows: [{ id: 'w-installer', title: '安装器', pid: 44, isFocused: true }],
    snapshots: { 'w-installer': plain },
  });
  assert.equal(await secureDialogVisible(desktop), false);
});

test('the authorization sheet confirm button is clicked after the password is set', async () => {
  const dialog = snapshot('w-installer', '安装器', [{
    role: 'textfield', ref: '@i:e1', secure: true, states: [], children: [],
    bounds: { x: 100, y: 100, width: 200, height: 24 },
  }, {
    role: 'button', name: '同意', ref: '@i:e9', states: [], children: [],
    bounds: { x: 300, y: 200, width: 80, height: 24 },
  }]);
  const desktop = desktopFixture({
    apps: [{ pid: 44, bundleId: 'com.apple.installer', name: '安装器' }],
    windows: [{ id: 'w-installer', title: '安装器', pid: 44, isFocused: true }],
    snapshots: { 'w-installer': dialog },
  });
  assert.equal(await confirmSecureDialog(desktop), true);
  assert.deepEqual(desktop.calls, [
    ['snapshotWindow', 'w-installer'],
    ['click', '@i:e9'],
  ]);
});

test('a dialog with only a cancel button is not confirmed', async () => {
  const dialog = snapshot('w-installer', '安装器', [{
    role: 'textfield', ref: '@i:e1', secure: true, states: [], children: [],
    bounds: { x: 100, y: 100, width: 200, height: 24 },
  }, {
    role: 'button', name: '取消', ref: '@i:e2', states: [], children: [],
    bounds: { x: 300, y: 200, width: 80, height: 24 },
  }]);
  const desktop = desktopFixture({
    apps: [{ pid: 44, bundleId: 'com.apple.installer', name: '安装器' }],
    windows: [{ id: 'w-installer', title: '安装器', pid: 44, isFocused: true }],
    snapshots: { 'w-installer': dialog },
  });
  assert.equal(await confirmSecureDialog(desktop), false);
  assert.deepEqual(desktop.calls, [['snapshotWindow', 'w-installer']]);
});

test('the Touch ID sheet is advanced to its password field', async () => {
  const sheet = snapshot('w-installer', '安装器', [{
    role: 'button', name: '使用密码', ref: '@i:pw', states: [], children: [],
    bounds: { x: 300, y: 200, width: 100, height: 24 },
  }]);
  const desktop = desktopFixture({
    apps: [{ pid: 44, bundleId: 'com.apple.installer', name: '安装器' }],
    windows: [{ id: 'w-installer', title: '安装器', pid: 44, isFocused: true }],
    snapshots: { 'w-installer': sheet },
  });
  assert.equal(await revealPasswordPrompt(desktop), true);
  assert.deepEqual(desktop.calls, [
    ['snapshotWindow', 'w-installer'],
    ['click', '@i:pw'],
  ]);
});

test('a password-manager window is not advanced by the reveal button', async () => {
  const sheet = snapshot('w-manager', '密码管理器', [{
    role: 'button', name: '使用密码', ref: '@m:pw', states: [], children: [],
    bounds: { x: 300, y: 200, width: 100, height: 24 },
  }]);
  const desktop = desktopFixture({
    apps: [{ pid: 45, bundleId: 'com.example.passwordmanager', name: 'Password Manager' }],
    windows: [{ id: 'w-manager', title: '密码管理器', pid: 45, isFocused: true }],
    snapshots: { 'w-manager': sheet },
  });
  assert.equal(await revealPasswordPrompt(desktop), false);
  assert.deepEqual(desktop.calls, [['snapshotWindow', 'w-manager']],
    'the untrusted window is read only to rule it out; nothing is written');
  assert.ok(!desktop.calls.some(call => ['setValue', 'press', 'click', 'clickScreen'].includes(call[0])),
    'an unrelated password manager is never typed into');
});

test('a focused authorization dialog is recognized without a bundle-id mapping', async () => {
  const dialog = snapshot('w-auth', '未命名', [{
    role: 'statictext', name: '“安装器”正在尝试安装新软件。', states: [], children: [],
    bounds: { x: 20, y: 20, width: 220, height: 16 },
  }, {
    role: 'textfield', ref: '@a:pw', secure: true, states: [], children: [],
    bounds: { x: 20, y: 60, width: 220, height: 24 },
  }]);
  const desktop = desktopFixture({
    apps: [],
    windows: [{ id: 'w-auth', title: '未命名', pid: 99, isFocused: true }],
    snapshots: { 'w-auth': dialog },
  });
  assert.equal(await secureDialogVisible(desktop), true);
});

test('the use-password button is clicked at its centre when it has no ref', async () => {
  const dialog = snapshot('w-auth', '未命名', [{
    role: 'statictext', name: '“安装器”正在尝试安装新软件。', states: [], children: [],
    bounds: { x: 20, y: 20, width: 220, height: 16 },
  }, {
    role: 'button', name: '使用密码…', states: [], children: [],
    bounds: { x: 20, y: 80, width: 220, height: 28 },
  }]);
  const desktop = desktopFixture({
    apps: [],
    windows: [{ id: 'w-auth', title: '未命名', pid: 99, isFocused: true }],
    snapshots: { 'w-auth': dialog },
  });
  assert.equal(await revealPasswordPrompt(desktop), true);
  assert.deepEqual(desktop.calls, [
    ['snapshotWindow', 'w-auth'],
    ['clickScreen', [130, 94]],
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
  assert.deepEqual(desktop.calls, [['snapshotWindow', 'w-password-manager']],
    'the untrusted window is read only to rule it out; nothing is written');
  assert.ok(!desktop.calls.some(call => ['setValue', 'press', 'click', 'clickScreen'].includes(call[0])),
    'an unrelated password manager is never typed into');
});
