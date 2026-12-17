import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { callMcpTool } from '../dist/mcp-tools.js';
import { handleMcpMessage } from '../dist/mcp-protocol.js';

const notesFlow = () => ({
  version: 2,
  id: 'notes-smoke',
  name: 'Notes smoke',
  steps: [
    {
      id: 'activate', kind: 'activate_app',
      scope: { kind: 'app', app: 'com.apple.TextEdit' },
    },
    {
      id: 'click-save', kind: 'click',
      scope: {
        kind: 'window', app: 'com.apple.TextEdit', windowKey: 'notes', windowTitle: 'Untitled',
      },
      target: { kind: 'element', role: 'button', name: 'Save' },
    },
  ],
});

async function state(t) {
  const root = await mkdtemp(join(tmpdir(), 'cuekeeper-mcp-tools-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, options: { stateRoot: root } };
}

test('the guide carries copyable step shapes without a desktop read', async t => {
  const { options } = await state(t);
  const guide = await callMcpTool('cuekeeper_guide', {}, options);
  assert.match(guide.guide, /CueKeeper flow v2 authoring guide/);
  assert.match(guide.guide, /cuekeeper_inspect_window/);
  assert.ok(guide.tools.includes('cuekeeper_create_flow'));
});

test('validate and dry-run accept a from-scratch flow without writing it', async t => {
  const { options, root } = await state(t);
  const validated = await callMcpTool('cuekeeper_validate_flow', { flow: notesFlow() }, options);
  assert.equal(validated.valid, true);
  assert.equal(validated.id, 'notes-smoke');
  assert.equal(validated.steps, 2);
  const dry = await callMcpTool('cuekeeper_dry_run_flow', { flow: notesFlow() }, options);
  assert.equal(dry.status, 'passed');
  assert.deepEqual(dry.entries.map(entry => [entry.id, entry.status]), [
    ['activate', 'resolved'], ['click-save', 'resolved'],
  ]);
  await assert.rejects(stat(join(root, 'generated')), /ENOENT/);
});

test('a schema or semantic mistake is a validation result, not a crash', async t => {
  const { options } = await state(t);
  const flow = notesFlow();
  flow.steps[1].target = { kind: 'element', role: 'button' };
  flow.steps[1].scope.windowKey = 'NOT A KEY';
  const result = await callMcpTool('cuekeeper_validate_flow', { flow }, options);
  assert.equal(result.valid, false);
  assert.equal(result.code, 'FLOW_INVALID');
  assert.match(result.message, /Invalid flow version 2/);
});

test('create writes a new flow and a collision gets a suffix', async t => {
  const { options } = await state(t);
  const first = await callMcpTool('cuekeeper_create_flow', { flow: notesFlow() }, options);
  const second = await callMcpTool('cuekeeper_create_flow', { flow: notesFlow() }, options);
  assert.notEqual(first.path, second.path);
  assert.match(first.path, /notes-smoke\/flow\.json$/);
  assert.match(second.path, /notes-smoke-2\/flow\.json$/);
  assert.equal(first.directory.endsWith('/notes-smoke'), true);
  assert.deepEqual(JSON.parse(await readFile(first.path, 'utf8')), notesFlow());
  const listed = await callMcpTool('cuekeeper_list_flows', {}, options);
  assert.equal(listed.flows.length, 2);
  const read = await callMcpTool('cuekeeper_get_flow', { path: first.path }, options);
  assert.equal(read.id, 'notes-smoke');
  assert.equal(read.flow.steps.length, 2);
});

test('a generated flow can only be read from CueKeeper state', async t => {
  const { options, root } = await state(t);
  const outside = join(root, 'outside.flow.json');
  await (await import('node:fs/promises')).writeFile(outside, JSON.stringify(notesFlow()));
  const result = await callMcpTool('cuekeeper_validate_flow', { path: outside }, options);
  assert.equal(result.valid, false);
  assert.equal(result.code, 'FLOW_OUTSIDE_STATE');
});

test('the workbench session directory is readable through extraRoots', async t => {
  const { options, root } = await state(t);
  const session = join(root, 'session');
  await (await import('node:fs/promises')).mkdir(session, { recursive: true });
  await (await import('node:fs/promises')).writeFile(
    join(session, 'flow.json'), JSON.stringify(notesFlow()));
  const result = await callMcpTool('cuekeeper_validate_flow', {
    path: join(session, 'flow.json'),
  }, { ...options, extraRoots: [session] });
  assert.equal(result.valid, true);
  assert.equal(result.id, 'notes-smoke');
});

test('inspect_window returns locator-ready candidates from a live tree', async t => {
  const { options } = await state(t);
  const snapshot = {
    complete: true,
    windowId: 'w-1',
    window: { id: 'w-1', title: 'Untitled' },
    tree: {
      role: 'window', name: 'Untitled', bounds: { x: 10, y: 20, width: 800, height: 600 },
      children: [{
        role: 'button', name: 'Save', ref: '@w1:e1',
        bounds: { x: 700, y: 30, width: 80, height: 30 }, states: [], children: [],
      }],
    },
  };
  const desktop = {
    async listApps() { return [{ pid: 42, bundleId: 'com.apple.TextEdit', name: 'TextEdit' }]; },
    async listAllWindows() {
      return [{ id: 'w-1', title: 'Untitled', pid: 42, isFocused: true }];
    },
    async snapshotWindow(id) {
      assert.equal(id, 'w-1');
      return snapshot;
    },
  };
  const result = await callMcpTool('cuekeeper_inspect_window', {
    app: 'com.apple.TextEdit', title: 'Untitled',
  }, { ...options, withDesktop: async work => work(desktop) });
  assert.equal(result.window.windowId, 'w-1');
  assert.equal(result.total, 1);
  assert.deepEqual(result.candidates[0].locator, {
    kind: 'element', role: 'button', name: 'Save',
    path: ['window', 'button'],
  });
});

test('inspect_window reads a text field value on demand', async t => {
  const { options } = await state(t);
  const snapshot = {
    complete: true,
    windowId: 'w-1',
    window: { id: 'w-1', title: 'aTrust' },
    tree: {
      role: 'window', name: 'aTrust', bounds: { x: 0, y: 0, width: 800, height: 600 },
      children: [{
        role: 'textfield', name: '请输入地址', ref: '@w1:e1',
        bounds: { x: 100, y: 100, width: 300, height: 30 }, states: [], children: [],
      }],
    },
  };
  const desktop = {
    async listApps() { return [{ pid: 42, bundleId: 'com.electron.atrust', name: 'aTrust' }]; },
    async listAllWindows() { return [{ id: 'w-1', title: 'aTrust', pid: 42 }]; },
    async snapshotWindow() { return snapshot; },
    async property(node, property) {
      assert.equal(node.ref, '@w1:e1');
      assert.equal(property, 'value');
      return 'https://10.242.5.14';
    },
  };
  const result = await callMcpTool('cuekeeper_inspect_window', {
    windowId: 'w-1', limit: 5,
  }, { ...options, withDesktop: async work => work(desktop) });
  assert.equal(result.candidates[0].value, 'https://10.242.5.14');
});

test('inspect_window reports Web AX coverage without page text or values', async t => {
  const { options } = await state(t);
  const snapshot = {
    complete: true,
    windowId: 'w-1',
    window: { id: 'w-1', title: 'Web' },
    tree: {
      role: 'window', name: 'Web', bounds: { x: 0, y: 0, width: 800, height: 600 },
      children: [{
        role: 'webarea', name: 'Page', ref: '@w1:e0', states: [],
        bounds: { x: 0, y: 80, width: 800, height: 520 },
        children: [{
          role: 'button', name: 'Save', ref: '@w1:e1',
          bounds: { x: 10, y: 90, width: 80, height: 30 }, states: [], children: [],
        }, {
          role: 'button', name: '', ref: '@w1:e2',
          bounds: { x: 100, y: 90, width: 30, height: 30 }, states: [], children: [],
        }, {
          role: 'canvas', name: '', ref: '@w1:e3',
          bounds: { x: 10, y: 150, width: 300, height: 120 }, states: [], children: [],
        }],
      }],
    },
  };
  const desktop = {
    async listApps() { return [{ pid: 42, bundleId: 'com.apple.Safari', name: 'Safari' }]; },
    async listAllWindows() { return [{ id: 'w-1', title: 'Web', pid: 42 }]; },
    async snapshotWindow() { return snapshot; },
  };
  const result = await callMcpTool('cuekeeper_inspect_window', {
    windowId: 'w-1',
  }, { ...options, withDesktop: async work => work(desktop) });
  assert.equal(result.coverage.webareaCount, 1);
  assert.equal(result.coverage.webNodes, 3);
  assert.equal(result.coverage.webInteractiveNodes, 2);
  assert.equal(result.coverage.unnamedWebInteractiveCount, 1);
  assert.equal(result.coverage.canvasNodes, 1);
  assert.deepEqual(result.coverage.gaps, ['unnamed_interactive_controls', 'canvas_pixels']);
});

test('list_windows filters by bundle id and never invents one from a pid', async t => {
  const { options } = await state(t);
  const desktop = {
    async listApps() {
      return [
        { pid: 42, bundleId: 'com.apple.TextEdit', name: 'TextEdit' },
        { pid: 43, name: 'Unknown' },
      ];
    },
    async listAllWindows() {
      return [
        { id: 'w-1', title: 'Untitled', pid: 42 },
        { id: 'w-2', title: 'Unknown window', pid: 43 },
      ];
    },
  };
  const result = await callMcpTool('cuekeeper_list_windows', {
    app: 'com.apple.TextEdit',
  }, { ...options, withDesktop: async work => work(desktop) });
  assert.deepEqual(result.windows.map(window => window.windowId), ['w-1']);
});

test('the protocol exposes tools and turns a tool failure into an MCP result', async () => {
  const initialized = await handleMcpMessage({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-06-18' },
  }, async () => ({}));
  assert.equal(initialized.result.protocolVersion, '2025-06-18');
  assert.equal(initialized.result.serverInfo.name, 'cuekeeper');

  const listed = await handleMcpMessage({
    jsonrpc: '2.0', id: 2, method: 'tools/list',
  }, async () => ({}));
  assert.ok(listed.result.tools.some(tool => tool.name === 'cuekeeper_create_flow'));

  const failed = await handleMcpMessage({
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'cuekeeper_create_flow', arguments: {} },
  }, async () => { throw new Error('bad flow'); });
  assert.equal(failed.result.isError, true);
  assert.match(failed.result.content[0].text, /bad flow/);

  const notification = await handleMcpMessage({
    jsonrpc: '2.0', method: 'notifications/initialized',
  }, async () => ({}));
  assert.equal(notification, undefined);
});

test('s11: validate and dry-run count menu selections and confirmed point clicks, and block a stale confirmation', async t => {
  const { options } = await state(t);
  const { pointConfirmDigest } = await import('@cuekeeper/shared/flow-v2');
  const scope = { kind: 'window', app: 'com.apple.TextEdit', windowKey: 'notes', windowTitle: 'QA Notes' };
  const pointStep = { id: 'point', kind: 'click', scope, target: { kind: 'point', point: [120, 80] } };
  const flow = {
    version: 2, id: 'mcp-s11', name: 'MCP s11',
    steps: [
      { id: 'menu', kind: 'menu_select', scope: { kind: 'app', app: 'com.apple.TextEdit' }, menuPath: ['File', 'Save'] },
      pointStep,
      { id: 'menu2', kind: 'menu_select', scope: { kind: 'app', app: 'com.apple.TextEdit' }, menuPath: ['Format', 'Bold'] },
    ],
  };
  const validated = await callMcpTool('cuekeeper_validate_flow', { flow }, options);
  assert.equal(validated.valid, true, JSON.stringify(validated));
  assert.equal(validated.menuSelections, 2);
  assert.equal(validated.pointClicks, 1);
  assert.equal(validated.confirmedPointClicks, 0);

  // Unconfirmed: the dry run blocks the point click and resolves the menu steps.
  const blocked = await callMcpTool('cuekeeper_dry_run_flow', { flow }, options);
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.menuSelections, 2);
  assert.equal(blocked.confirmedPointClicks, 0);
  assert.deepEqual(blocked.entries.map(entry => [entry.id, entry.kind, entry.status, entry.code]),
    [['menu', 'menu_select', 'resolved', undefined], ['point', 'click', 'blocked', 'UNSAFE_POINT'],
      ['menu2', 'menu_select', 'resolved', undefined]]);

  // Confirmed with a matching digest: the dry run passes and counts it.
  const confirmed = structuredClone(flow);
  confirmed.steps[1].target.confirmed = {
    by: 'operator', at: '2026-12-16T01:02:03.004Z', stepDigest: pointConfirmDigest(pointStep),
  };
  const passed = await callMcpTool('cuekeeper_dry_run_flow', { flow: confirmed }, options);
  assert.equal(passed.status, 'passed', JSON.stringify(passed));
  assert.equal(passed.confirmedPointClicks, 1);
  assert.equal(passed.entries[1].status, 'resolved');
  assert.match(passed.entries[1].message, /operator/);

  // A forged or stale digest is still valid to validate, but the dry run blocks it.
  const stale = structuredClone(confirmed);
  stale.steps[1].target.confirmed.stepDigest = '0'.repeat(64);
  const staleValid = await callMcpTool('cuekeeper_validate_flow', { flow: stale }, options);
  assert.equal(staleValid.valid, true);
  assert.equal(staleValid.confirmedPointClicks, 0);
  const staleDry = await callMcpTool('cuekeeper_dry_run_flow', { flow: stale }, options);
  assert.equal(staleDry.status, 'blocked');
  assert.equal(staleDry.entries[1].code, 'UNSAFE_POINT');
  assert.equal(staleDry.confirmedPointClicks, 0);

  // A malformed menu_select (single level) is a validation error, not a crash.
  const bad = structuredClone(flow);
  bad.steps[0].menuPath = ['File'];
  const invalid = await callMcpTool('cuekeeper_validate_flow', { flow: bad }, options);
  assert.equal(invalid.valid, false);
});
