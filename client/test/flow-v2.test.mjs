import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { flowV2Check, reportV2Check } from '@cuekeeper/shared/contracts-v2';
import { hashFlow } from '@cuekeeper/shared/flow';
import {
  describePlannedStep, dryRunFlowV2, flowApps, hashFlowV2, parseFlowV2, planFlowV2, pointTargetSteps, scopeKey,
  scopeLabel, stepSupportsWindowFallback, windowFallbackSteps,
} from '@cuekeeper/shared/flow-v2';
import { loadSession } from '../dist/workbench-session.js';
import { startWorkbench } from '../dist/workbench.js';
import { scopeDescription, sessionDurationLabel } from '../workbench/model.js';

const example = name => JSON.parse(readFileSync(new URL(`../../examples/${name}.json`, import.meta.url), 'utf8'));
const schema = name => JSON.parse(readFileSync(new URL(`../../schemas/${name}.schema.json`, import.meta.url), 'utf8'));
const cliPath = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

function cli(args, env = {}) {
  const result = spawnSync(process.execPath, [cliPath, ...args, '--json'], {
    encoding: 'utf8', env: { ...process.env, ...env }, timeout: 20_000,
  });
  return { code: result.status, stderr: result.stderr, ...(result.stdout ? JSON.parse(result.stdout) : {}) };
}

/** Same object, different key insertion order; the canonical hash must not care. */
function reorderKeys(value) {
  if (Array.isArray(value)) return value.map(reorderKeys);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().reverse().map(key => [key, reorderKeys(value[key])]));
  }
  return value;
}

const crossApp = () => example('cross-app.flow');
const globalFlow = () => example('global-two-apps.flow');

test('v1 fixtures keep their parser, hash and dry run', () => {
  const flow = example('textedit.flow');
  // Captured from the shipped v1 implementation; a change here means a v1 file
  // would no longer be recognised as the same flow.
  assert.equal(hashFlow(flow), 'e283c7bcbff38770232a414069365a22423ebecab6b7d6328ab30b75c99288e8');
  const dry = cli(['run', 'examples/textedit.flow.json', '--dry-run', '--snapshot', 'examples/textedit.snapshot.json']);
  assert.equal(dry.code, 0, dry.stderr);
  assert.deepEqual(dry.data.entries.map(entry => [entry.kind, entry.status]), [
    ['click', 'resolved'], ['type', 'resolved'], ['key', 'resolved'],
  ]);
  assert.deepEqual(cli(['flow', 'validate', 'examples/textedit.flow.json']).data, {
    flowId: 'textedit-save', actions: 3,
  });
  // The v1 schema files are untouched by the v2 contract.
  assert.equal(schema('flow').title, 'Cuekeeper flow v1');
  assert.equal(schema('report').title, 'Cuekeeper report v1');
});

test('v2 schemas are published as closed objects', () => {
  const flow = schema('flow-v2');
  assert.equal(flow.title, 'Cuekeeper flow-v2 v2');
  assert.equal(flow.additionalProperties, false);
  assert.equal(flow.properties.version.const, 2);
  assert.equal(flow.properties.target, undefined);
  const report = schema('report-v2');
  assert.equal(report.title, 'Cuekeeper report-v2 v2');
  assert.equal(report.additionalProperties, false);
  assert.equal(report.properties.version.const, 2);
  assert.ok(report.properties.entries.items.properties.textMode);
  assert.ok(report.properties.entries.items.properties.input);
  assert.ok(report.properties.entries.items.properties.checkpoint);
  assert.ok(report.properties.entries.items.properties.focusAfter);
});

test('report v2 describes text mode and checkpoints without carrying text', () => {
  const base = {
    version: 2,
    flowId: 'metadata-smoke',
    flowSha256: 'a'.repeat(64),
    startedAt: '2026-11-22T04:30:00.000Z',
    mode: 'replay',
    status: 'passed',
  };
  const inputEntry = {
    id: 's1', kind: 'type', status: 'passed', atMs: 0, durationMs: 10,
    textMode: 'input', input: 'login_url',
  };
  const literalEntry = {
    id: 's2', kind: 'type', status: 'passed', atMs: 10, durationMs: 10,
    textMode: 'literal',
  };
  const checkpointEntry = {
    id: 's3', kind: 'manual_checkpoint', status: 'passed', atMs: 20, durationMs: 30,
    checkpoint: {
      reason: 'secure_input', triggerStepId: 's2', confirmedBy: 'operator', timeoutMs: 120_000,
    },
  };
  assert.ok(reportV2Check.Check({ ...base, entries: [inputEntry, literalEntry, checkpointEntry] }));

  // The report never accepts the typed characters; only safe metadata.
  assert.equal(reportV2Check.Check({
    ...base, entries: [{ ...inputEntry, text: 'secret' }],
  }), false);
  assert.equal(reportV2Check.Check({
    ...base, entries: [{ id: 's3', kind: 'manual_checkpoint', status: 'passed',
      atMs: 0, durationMs: 1, checkpoint: { reason: 'secure_input' } }],
  }), false);
});

test('the v2 example validates and reports its scopes', () => {
  const flow = parseFlowV2(crossApp());
  assert.equal(planFlowV2(flow).length, 3);
  assert.equal(scopeLabel(flow.steps[0].scope), 'com.apple.TextEdit · QA Notes (editor)');
  const validated = cli(['flow', 'validate', 'examples/cross-app.flow.json']);
  assert.equal(validated.code, 0, validated.stderr);
  assert.deepEqual(validated.data, { flowId: 'cross-app-smoke', actions: 3, version: 2 });

  const global = parseFlowV2(globalFlow());
  assert.equal(planFlowV2(global).length, 8);
  assert.deepEqual(
    planFlowV2(parseFlowV2(example('global-two-apps.flow'))).map(step => step.id),
    ['launch-browser', 'wait-browser', 'type-address', 'copy-address',
      'switch-notes', 'paste-address', 'type-note', 'assert-editor'],
  );

  // The contract is closed: an unknown top-level key is not silently accepted.
  assert.throws(() => parseFlowV2({ ...crossApp(), target: { app: 'com.apple.TextEdit', window: 'x' } }),
    /Invalid flow version 2/);

  // A bound window key follows its window after a title change; the title is a
  // display label, the app binding is what keeps the steps on the same window.
  const retitled = globalFlow();
  retitled.steps.find(step => step.id === 'type-note').scope.windowKey = 'notes';
  assert.equal(parseFlowV2(retitled).steps[6].scope.windowTitle, 'QA Draft');
});

test('a step time is optional, never negative, and leaves older flows valid', () => {
  const untimed = crossApp();
  assert.equal(untimed.steps.some(step => 'atMs' in step), false);
  assert.equal(flowV2Check.Check(untimed), true);

  const timed = structuredClone(untimed);
  timed.steps.forEach((step, index) => { step.atMs = index * 620; });
  assert.equal(flowV2Check.Check(timed), true);
  assert.deepEqual(parseFlowV2(timed).steps.map(step => step.atMs), [0, 620, 1240]);
  // The published schema carries the field, so a hand-written flow is not a
  // special case the workbench has to guess at.
  assert.equal(schema('flow-v2').properties.steps.items.anyOf[0].properties.atMs.minimum, 0);

  const negative = structuredClone(timed);
  negative.steps[1].atMs = -1;
  assert.equal(flowV2Check.Check(negative), false);
  const fraction = structuredClone(timed);
  fraction.steps[1].atMs = 12.5;
  assert.equal(flowV2Check.Check(fraction), false);
});

test('a window move stores a relative delta, not an absolute origin', () => {
  const flow = parseFlowV2({
    version: 2, id: 'window-move', name: 'Window move',
    steps: [{
      id: 'move', kind: 'move_window',
      scope: { kind: 'window', app: 'com.apple.TextEdit', windowKey: 'notes', windowTitle: 'QA Notes' },
      delta: [120, -35], durationMs: 320,
    }],
  });
  assert.deepEqual(flow.steps[0].delta, [120, -35]);
  assert.equal(flowV2Check.Check(flow), true);
  const short = structuredClone(flow);
  short.steps[0].delta = [120];
  assert.equal(flowV2Check.Check(short), false);
});

test('a hover point is optional, bounded and leaves older flows valid', () => {
  const hoverFlow = point => ({
    version: 2, id: 'hover-point', name: 'Hover point',
    steps: [{
      id: 'h', kind: 'hover',
      scope: { kind: 'window', app: 'com.apple.TextEdit', windowKey: 'notes', windowTitle: 'QA Notes' },
      target: { kind: 'element', role: 'group', name: 'canvas' }, durationMs: 400,
      ...(point === undefined ? {} : { point }),
    }],
  });

  // A flow recorded before the field existed stays valid and dry-runs.
  const legacy = parseFlowV2(hoverFlow(undefined));
  assert.equal('point' in legacy.steps[0], false);
  assert.doesNotThrow(() => dryRunFlowV2(legacy));

  const recorded = parseFlowV2(hoverFlow([120, 340]));
  assert.deepEqual(recorded.steps[0].point, [120, 340]);
  // The point is part of the flow the hash identifies, not display metadata.
  assert.notEqual(hashFlowV2(recorded), hashFlowV2(legacy));
  // The published schema carries the field, so a hand-written flow can use it.
  const hover = schema('flow-v2').properties.steps.items.anyOf
    .find(branch => branch.properties?.kind?.const === 'hover');
  assert.deepEqual(hover.properties.point.items.map(item => [item.minimum, item.maximum]),
    [[-100000, 100000], [-100000, 100000]]);

  assert.throws(() => parseFlowV2(hoverFlow([120.5, 340])), /Invalid flow version 2/);
  assert.throws(() => parseFlowV2(hoverFlow([100001, 0])), /Invalid flow version 2/);
  assert.throws(() => parseFlowV2(hoverFlow([120, 340, 0])), /Invalid flow version 2/);
});

/** A coordinate hover: the point itself is the target, the hint is display-only. */
const screenHover = (extra = {}) => ({
  version: 2, id: 'hover-screen', name: 'Screen hover',
  steps: [{
    id: 'h', kind: 'hover',
    scope: { kind: 'screen' },
    point: [238, 397], durationMs: 339,
    ...extra,
  }],
});

test('a coordinate hover is a screen scope with its own required point', () => {
  const flow = parseFlowV2(screenHover({
    hint: {
      app: 'com.apple.finder', windowTitle: 'multica-v1-https',
      element: { kind: 'element', role: 'group', name: '' },
    },
  }));
  assert.deepEqual(flow.steps[0].scope, { kind: 'screen' });
  assert.deepEqual(flow.steps[0].point, [238, 397]);
  assert.equal('target' in flow.steps[0], false);
  assert.equal(scopeKey(flow.steps[0].scope), 'screen');
  assert.equal(scopeLabel(flow.steps[0].scope), '整块屏幕');
  assert.equal(schema('flow-v2').properties.steps.items.anyOf
    .filter(branch => branch.properties?.kind?.const === 'hover').length, 2,
  'hover publishes one window branch and one screen branch');

  // The point is required, bound to the same pixel range as a click point.
  const { point, ...withoutPoint } = screenHover().steps[0];
  assert.throws(() => parseFlowV2({ ...screenHover(), steps: [withoutPoint] }), /Invalid flow version 2/);
  assert.doesNotThrow(() => parseFlowV2(screenHover({ point: [0, 0] })));

  // A screen hover carries no element target and no hand-off: the point is the
  // whole address, so a leftover target or focusAfter is refused rather than
  // silently ignored.
  assert.throws(() => parseFlowV2(screenHover({
    target: { kind: 'element', role: 'group', name: 'canvas' },
  })), /Invalid flow version 2/);
  assert.throws(() => parseFlowV2(screenHover({
    focusAfter: { kind: 'window', app: 'com.apple.finder', windowKey: 'f', windowTitle: 'x' },
  })), /Invalid flow version 2/);
  // A hint that looks like a locator is still the closed hint shape.
  assert.throws(() => parseFlowV2(screenHover({
    hint: { element: { kind: 'element', role: 'group', path: ['window', 'group'], index: 3 } },
  })), /Invalid flow version 2/);
});

test('the screen scope is closed to click, scroll and type', () => {
  const screen = { kind: 'screen' };
  const click = {
    version: 2, id: 'screen-click', name: 'Screen click',
    steps: [{ id: 'c', kind: 'click', scope: screen, target: { kind: 'element', role: 'button', name: '保存' } }],
  };
  assert.equal(flowV2Check.Check(click), false);
  const scroll = structuredClone(click);
  scroll.steps[0] = {
    id: 's', kind: 'scroll', scope: screen,
    target: { kind: 'element', role: 'list' }, deltaX: 0, deltaY: 120,
  };
  assert.equal(flowV2Check.Check(scroll), false);
  const type = structuredClone(click);
  type.steps[0] = {
    id: 't', kind: 'type', scope: screen,
    target: { kind: 'element', role: 'textfield', name: '搜索' }, text: 'hello',
  };
  assert.equal(flowV2Check.Check(type), false);
});

test('a coordinate hover passes the dry run and says it is unverified', () => {
  const flow = parseFlowV2(screenHover());
  const plan = planFlowV2(flow)[0];
  assert.deepEqual(plan.point, [238, 397]);
  assert.equal(describePlannedStep(plan), 'h hover · 屏幕坐标 (238,397)');

  const report = dryRunFlowV2(flow);
  const entry = report.entries[0];
  assert.equal(entry.status, 'resolved');
  assert.deepEqual(entry.scope, { kind: 'screen' });
  assert.equal(entry.deliveredVia, 'screen_point');
  assert.match(entry.message, /无法证明/);
  assert.equal(reportV2Check.Check(report), true);

  // A different point is a different flow, and a click point still blocks it.
  assert.notEqual(hashFlowV2(flow), hashFlowV2(parseFlowV2(screenHover({ point: [239, 397] }))));
  const clickPoint = structuredClone(flow);
  clickPoint.id = 'click-point';
  clickPoint.steps = [{
    id: 'c', kind: 'click',
    scope: { kind: 'window', app: 'com.apple.finder', windowKey: 'f', windowTitle: 'x' },
    target: { kind: 'point', point: [120, 80] },
  }];
  const clickReport = dryRunFlowV2(clickPoint);
  assert.equal(clickReport.status, 'blocked');
  assert.equal(clickReport.entries[0].code, 'UNSAFE_POINT');
});


test('a v2 dry run resolves every scope without starting the desktop driver', t => {
  const dir = mkdtempSync(join(tmpdir(), 'cuekeeper-v2-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const marker = join(dir, 'desktop-called');
  const stub = join(dir, 'desktop');
  writeFileSync(stub, `#!/usr/bin/env node
require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'called');
console.log(JSON.stringify({ version: '2.6', command: process.argv[2], ok: true, data: {} }));
`, { mode: 0o700 });
  const env = { CUEKEEPER_TEST_DRIVER: stub };

  const reportPath = join(dir, 'report.json');
  const dry = cli(['run', 'examples/global-two-apps.flow.json', '--dry-run', '--report', reportPath], env);
  assert.equal(dry.code, 0, dry.stderr);
  assert.equal(dry.data.mode, 'dry-run');
  assert.equal(dry.data.status, 'passed');
  assert.equal(dry.data.version, 2);
  assert.equal(dry.data.flowSha256, hashFlowV2(parseFlowV2(globalFlow())));
  assert.deepEqual(dry.data.entries.map(entry => [entry.id, entry.kind, entry.status]), [
    ['launch-browser', 'launch_app', 'resolved'],
    ['wait-browser', 'wait', 'resolved'],
    ['type-address', 'type', 'resolved'],
    ['copy-address', 'key', 'resolved'],
    ['switch-notes', 'activate_app', 'resolved'],
    ['paste-address', 'paste', 'resolved'],
    ['type-note', 'type', 'resolved'],
    ['assert-editor', 'assert', 'resolved'],
  ]);
  assert.deepEqual(dry.data.entries[1].scope, {
    kind: 'window', app: 'com.apple.Safari', windowKey: 'browser', windowTitle: 'Cuekeeper 测试页',
  });
  assert.ok(reportV2Check.Check(JSON.parse(readFileSync(reportPath, 'utf8'))));

  // A capture gap is refused before any desktop call, at both entry points.
  const gapFlow = crossApp();
  gapFlow.steps.push({ id: 'gap-1', kind: 'gap', code: 'CAPTURE_SCOPE_UNVERIFIED' });
  const gapPath = join(dir, 'gap.flow.json');
  writeFileSync(gapPath, JSON.stringify(gapFlow));
  const gapRun = cli(['run', gapPath, '--dry-run'], env);
  assert.equal(gapRun.code, 1);
  assert.equal(gapRun.error.code, 'CAPTURE_GAP');
  const gapValidate = cli(['flow', 'validate', gapPath], env);
  assert.equal(gapValidate.code, 1);
  assert.equal(gapValidate.error.code, 'CAPTURE_GAP');

  assert.equal(existsSync(marker), false, 'no desktop driver may run for validate, dry-run or a gap');
});

test('a capture refusal names every gap with its real evidence', t => {
  // The shape of the two real recordings that were blocked at replay:
  // global-6fad6ee0 had s2 STALE_CAPTURE and s6 CAPTURE_SCOPE_UNVERIFIED.
  const flow = {
    version: 2, id: 'global-6fad6ee0', name: '跨 App 录制',
    steps: [
      { id: 's2', kind: 'gap', code: 'STALE_CAPTURE' },
      { id: 's6', kind: 'gap', code: 'CAPTURE_SCOPE_UNVERIFIED' },
    ],
  };
  const refusal = (() => {
    try {
      parseFlowV2(structuredClone(flow));
      assert.fail('a flow with capture gaps must be refused');
    } catch (error) {
      return error;
    }
  })();
  // The fault code stays the machine-readable one.
  assert.equal(refusal.code, 'CAPTURE_GAP');
  // The text names the step and the evidence, not a generic label per gap.
  assert.match(refusal.message, /s2: STALE_CAPTURE/);
  assert.match(refusal.message, /s6: CAPTURE_SCOPE_UNVERIFIED/);
  assert.doesNotMatch(refusal.message, /at s2, s6;|at s2, s6$/);
  // No gap may be reported by id alone: every listed gap carries `id: code`.
  const listed = refusal.message.split('has unresolved capture gaps at ')[1].split(';')[0];
  for (const gap of listed.split(', ')) {
    assert.match(gap, /^s\d+: [A-Z_]+$/, `gap ${gap} must carry its evidence code`);
  }

  const dir = mkdtempSync(join(tmpdir(), 'cuekeeper-gap-text-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'global-6fad6ee0.flow.json');
  writeFileSync(path, JSON.stringify(flow));
  const run = cli(['run', path, '--dry-run']);
  assert.equal(run.code, 1);
  assert.equal(run.error.code, 'CAPTURE_GAP');
  assert.equal(run.error.message, refusal.message);
  const validate = cli(['flow', 'validate', path]);
  assert.equal(validate.error.message, refusal.message);
});

test('a flow that kept a recorded screen point blocks the dry run step by step', t => {
  const flow = {
    version: 2, id: 'point-flow', name: '坐标点击',
    steps: [
      {
        id: 'click-1', kind: 'click',
        scope: { kind: 'window', app: 'com.apple.finder', windowKey: 'files', windowTitle: 'Downloads' },
        target: { kind: 'point', point: [420, 300] },
      },
      {
        id: 'click-2', kind: 'click',
        scope: { kind: 'window', app: 'com.apple.finder', windowKey: 'files', windowTitle: 'Downloads' },
        target: { kind: 'point', point: [520, 340] },
      },
      {
        id: 'click-3', kind: 'click',
        scope: { kind: 'window', app: 'com.apple.finder', windowKey: 'files', windowTitle: 'Downloads' },
        target: { kind: 'element', role: 'row', name: 'manifest.json' },
      },
    ],
  };
  const parsed = parseFlowV2(flow);
  // The point is a legal v2 click target: it is recorded, and the timeline says
  // it needs confirmation. A dry run reports it per step instead of failing the
  // whole flow, so both coordinates are visible at once.
  assert.deepEqual(pointTargetSteps(parsed).map(step => step.id), ['click-1', 'click-2']);
  const report = dryRunFlowV2(parsed);
  assert.equal(report.status, 'blocked');
  assert.equal(reportV2Check.Check(report), true);
  const blocked = report.entries.slice(0, 2);
  assert.deepEqual(blocked.map(entry => [entry.id, entry.status, entry.code]),
    [['click-1', 'blocked', 'UNSAFE_POINT'], ['click-2', 'blocked', 'UNSAFE_POINT']]);
  for (const entry of blocked) {
    assert.match(entry.message, /元素目标/);
    assert.match(entry.message, /实时回放仍会点窗口内坐标/);
  }
  assert.equal(report.entries[2].status, 'resolved');
  assert.equal(report.entries[2].code, undefined);

  // The CLI keeps the same per-step report, and a blocked flow is not a pass:
  // it exits non-zero and never calls the desktop driver.
  const dir = mkdtempSync(join(tmpdir(), 'cuekeeper-point-dry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'flow.json');
  writeFileSync(path, JSON.stringify(flow));
  const marker = join(dir, 'desktop-called');
  const stub = join(dir, 'desktop');
  writeFileSync(stub, `#!/usr/bin/env node
require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'called');
console.log(JSON.stringify({ version: '2.6', command: process.argv[2], ok: true, data: {} }));
`, { mode: 0o700 });
  const run = cli(['run', path, '--dry-run'], { CUEKEEPER_TEST_DRIVER: stub });
  assert.equal(run.code, 1);
  assert.equal(run.data.status, 'blocked');
  assert.deepEqual(run.data.entries.map(entry => [entry.id, entry.status, entry.code]),
    [['click-1', 'blocked', 'UNSAFE_POINT'], ['click-2', 'blocked', 'UNSAFE_POINT'],
      ['click-3', 'resolved', undefined]]);
  assert.equal(existsSync(marker), false, 'a dry run never starts the desktop driver');

  // Once every point becomes an element target the same flow passes.
  const fixed = structuredClone(flow);
  fixed.steps[0].target = { kind: 'element', role: 'row', name: 'a.txt' };
  fixed.steps[1].target = { kind: 'element', role: 'row', name: 'b.txt' };
  assert.equal(dryRunFlowV2(parseFlowV2(fixed)).status, 'passed');
});

test('a window fallback is counted for element input steps and announced by the dry run', t => {
  const scope = { kind: 'window', app: 'com.apple.TextEdit', windowKey: 'editor', windowTitle: 'Notes' };
  const flow = {
    version: 2, id: 'window-fallback', name: '窗口回退',
    steps: [
      { id: 'click-save', kind: 'click', scope, target: { kind: 'element', role: 'button', name: 'Save' } },
      { id: 'type-body', kind: 'type', scope, target: { kind: 'element', role: 'textfield', name: 'Body' }, text: 'x' },
      {
        id: 'drag-row', kind: 'drag', scope, durationMs: 100,
        from: { kind: 'element', role: 'row', name: 'a' },
        to: { kind: 'element', role: 'row', name: 'b' },
      },
      { id: 'key-escape', kind: 'key', scope, key: 'escape' },
      { id: 'hover-screen', kind: 'hover', scope: { kind: 'screen' }, point: [10, 20], durationMs: 0 },
      { id: 'click-menu', kind: 'click', scope, target: { kind: 'element', role: 'menuitem', name: 'Rename' } },
      {
        id: 'click-nameless', kind: 'click', scope,
        target: { kind: 'element', role: 'group', name: '' },
      },
    ],
  };
  const parsed = parseFlowV2(flow);
  // Point targets, key steps, screen hovers and nameless targets cannot prove a
  // fallback window, so they are not counted.
  assert.deepEqual(windowFallbackSteps(parsed).map(step => step.id), ['click-save', 'type-body', 'drag-row']);
  assert.equal(stepSupportsWindowFallback(parsed.steps[5]), false);
  assert.equal(stepSupportsWindowFallback(parsed.steps[6]), false, 'a menu item goes through the menu surface');

  const report = dryRunFlowV2(parsed);
  assert.equal(report.status, 'passed');
  // A fallback is a runtime decision: no entry gains a field or a different
  // status from the dry run.
  assert.equal(report.entries.some(entry => 'windowFallback' in entry), false);
  assert.deepEqual(report.entries.map(entry => entry.status),
    ['resolved', 'resolved', 'resolved', 'resolved', 'resolved', 'resolved', 'resolved']);

  const dir = mkdtempSync(join(tmpdir(), 'cuekeeper-window-fallback-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'flow.json');
  writeFileSync(path, JSON.stringify(flow));
  const run = spawnSync(process.execPath, [cliPath, 'run', path, '--dry-run'], {
    encoding: 'utf8', timeout: 20_000,
  });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout,
    /注意：3 个窗口步骤会在记录窗口不存在时自动定位到该 App 的前台窗口（会先确认目标）。/);
  // A point step still fails the dry run and no fallback hint is claimed for it.
  const pointed = { ...flow, steps: [...flow.steps, {
    id: 'click-point', kind: 'click', scope, target: { kind: 'point', point: [5, 5] },
  }] };
  const pointedPath = join(dir, 'pointed.json');
  writeFileSync(pointedPath, JSON.stringify(pointed));
  const refused = cli(['run', pointedPath, '--dry-run']);
  assert.equal(refused.code, 1);
  assert.equal(refused.data.status, 'blocked');
  assert.equal(refused.data.entries.find(entry => entry.id === 'click-point')?.code, 'UNSAFE_POINT');
});

test('flowApps collects only apps named by steps unless intents are requested', () => {
  const flow = {
    version: 2, id: 'flow-apps', name: 'apps',
    steps: [
      { id: 'a', kind: 'activate_app', scope: { kind: 'app', app: 'com.example.A' } },
      { id: 'b', kind: 'click',
        scope: { kind: 'window', app: 'com.example.B', windowKey: 'w', windowTitle: 'B' },
        target: { kind: 'point', point: [10, 20] } },
      { id: 'c', kind: 'hover', scope: { kind: 'screen' }, point: [10, 20], durationMs: 300 },
    ],
    intents: [{
      id: 'i', sourceStepIds: ['b'],
      observableEffects: [{
        kind: 'window_exists',
        scope: { kind: 'window', app: 'com.example.C', windowKey: 'c', windowTitle: 'C' },
        check: { kind: 'window_exists', equals: true },
      }],
    }],
  };
  assert.deepEqual(flowApps(flow, { intents: false }), ['com.example.A', 'com.example.B']);
  assert.deepEqual(flowApps(flow), ['com.example.A', 'com.example.B', 'com.example.C']);
});

test('v2 rejects missing scope, bound window keys, app paths, surfaces, IDs and references', () => {
  const missingScope = crossApp();
  delete missingScope.steps[0].scope;
  assert.throws(() => parseFlowV2(missingScope), /Invalid flow version 2/);

  const rebound = crossApp();
  rebound.steps.push({
    id: 'rebind', kind: 'assert',
    scope: { kind: 'window', app: 'com.apple.TextEdit', windowKey: 'files', windowTitle: 'QA Files' },
    check: { target: { kind: 'window' }, expect: { property: 'exists', equals: true } },
  });
  assert.throws(() => parseFlowV2(rebound), /windowKey files is already bound to com.apple.finder/);

  const unusedPath = crossApp();
  unusedPath.appPaths['com.example.unused'] = '/Applications/Unused.app';
  assert.throws(() => parseFlowV2(unusedPath), /not referenced by any step/);

  const relativePath = crossApp();
  relativePath.appPaths['com.apple.TextEdit'] = 'Applications/TextEdit.app';
  assert.throws(() => parseFlowV2(relativePath), /Invalid flow version 2/);

  const notBundle = crossApp();
  notBundle.appPaths['com.apple.TextEdit'] = '/Applications/TextEdit';
  assert.throws(() => parseFlowV2(notBundle), /expected a \.app bundle path/);

  const unknownSurface = globalFlow();
  unknownSurface.steps.push({
    id: 'bad-surface', kind: 'open_system_surface',
    scope: { kind: 'surface', surface: 'taskbar' },
  });
  assert.throws(() => parseFlowV2(unknownSurface), /Invalid flow version 2/);

  const duplicate = crossApp();
  duplicate.steps.push(structuredClone(duplicate.steps[0]));
  assert.throws(() => parseFlowV2(duplicate), /duplicate id s1/);

  const undeclared = globalFlow();
  undeclared.steps[2].input = 'unknownInput';
  assert.throws(() => parseFlowV2(undeclared), /input unknownInput is not declared/);

  const badCopy = globalFlow();
  badCopy.steps.find(step => step.id === 'copy-address').key = 'v';
  assert.throws(() => parseFlowV2(badCopy), /is not a Cmd\+C step/);

  const forwardCopy = globalFlow();
  forwardCopy.steps.find(step => step.id === 'paste-address').source.stepId = 'type-note';
  assert.throws(() => parseFlowV2(forwardCopy), /copy source type-note/);

  const orphanCheckpoint = crossApp();
  orphanCheckpoint.steps.push({
    id: 'checkpoint', kind: 'manual_checkpoint',
    scope: { kind: 'window', app: 'com.apple.TextEdit', windowKey: 'editor', windowTitle: 'QA Notes' },
    triggerStepId: 's1', reason: 'secure_input',
    resume: {
      scope: { kind: 'window', app: 'com.apple.TextEdit', windowKey: 'editor', windowTitle: 'QA Notes' },
      check: { kind: 'window_exists', equals: true },
    },
  });
  // s1 is not adjacent: s2 and s3 sit between the trigger and the checkpoint.
  assert.throws(() => parseFlowV2(orphanCheckpoint), /must name the immediately preceding step/);
});

test('v2 intents are contiguous, non-overlapping and carried by the hash', () => {
  const intent = (id, sourceStepIds, extra = {}) => ({
    id, action: 'open_file', params: {}, sourceStepIds, equivalence: 'same_ui',
    observableEffects: [{
      kind: 'window_present',
      scope: { kind: 'window', app: 'com.apple.finder', windowKey: 'files', windowTitle: 'QA Files' },
      check: { kind: 'window_exists', equals: true },
    }],
    ...extra,
  });
  const withIntent = crossApp();
  withIntent.intents = [intent('open-notes', ['s1'])];
  const flow = parseFlowV2(withIntent);
  assert.equal(flow.intents.length, 1);
  assert.notEqual(hashFlowV2(flow), hashFlowV2(parseFlowV2(crossApp())));

  const nonContiguous = crossApp();
  nonContiguous.intents = [intent('jump', ['s1', 's3'])];
  assert.throws(() => parseFlowV2(nonContiguous), /contiguous run/);

  const overlapping = crossApp();
  overlapping.intents = [intent('first', ['s2']), intent('second', ['s2', 's3'])];
  assert.throws(() => parseFlowV2(overlapping), /claimed by another intent/);

  const duplicateIntent = crossApp();
  duplicateIntent.intents = [intent('same', ['s1']), intent('same', ['s2'])];
  assert.throws(() => parseFlowV2(duplicateIntent), /duplicate intent id/);

  const skipped = crossApp();
  skipped.intents = [intent('narrow', ['s1'], { skippedUiStepIds: ['s3'] })];
  assert.throws(() => parseFlowV2(skipped), /not an ordered subset/);

  const surfaceEffect = crossApp();
  surfaceEffect.intents = [intent('dock', ['s1'], {
    observableEffects: [{
      kind: 'dock_icon', scope: { kind: 'surface', surface: 'dock' },
      check: { kind: 'window_exists', equals: true },
    }],
  })];
  assert.throws(() => parseFlowV2(surfaceEffect), /cannot observe a system surface/);
});

test('a v2 shell step is scope-free and plans as one local command', () => {
  const flow = parseFlowV2({
    version: 2, id: 'shell-plan', name: 'Shell plan',
    steps: [
      { id: 'shell-1', kind: 'shell', shell: true, command: 'printf ok', timeoutMs: 5000 },
      { id: 'wait-1', kind: 'wait', scope: { kind: 'app', app: 'com.apple.TextEdit' },
        check: { kind: 'app_running', equals: true } },
    ],
  });
  assert.deepEqual(planFlowV2(flow).map(step => [step.id, step.scope]),
    [['shell-1', undefined], ['wait-1', { kind: 'app', app: 'com.apple.TextEdit' }]]);
  assert.equal(flowV2Check.Check(flow), true);
  assert.equal(dryRunFlowV2(flow).entries[0].scope, undefined);
});

test('a v2 shell step refuses a privileged or mixed command shape', () => {
  assert.throws(() => parseFlowV2({
    version: 2, id: 'shell-invalid', name: 'Shell invalid',
    steps: [{ id: 'shell-1', kind: 'shell', shell: true, command: 'x', argv: ['/bin/echo'] }],
  }), /Invalid flow version 2/);
  assert.throws(() => parseFlowV2({
    version: 2, id: 'shell-root', name: 'Shell root',
    steps: [{ id: 'shell-1', kind: 'shell', argv: ['/bin/echo'], privilege: 'root' }],
  }), /Invalid flow version 2/);
});

test('the v2 canonical hash ignores key order and tracks scope, order and intents', () => {
  const flow = parseFlowV2(crossApp());
  const reordered = parseFlowV2(reorderKeys(crossApp()));
  assert.equal(hashFlowV2(reordered), hashFlowV2(flow));

  const changedScope = crossApp();
  changedScope.steps[0].scope.windowKey = 'editor-2';
  assert.notEqual(hashFlowV2(parseFlowV2(changedScope)), hashFlowV2(flow));

  const reorderedSteps = crossApp();
  reorderedSteps.steps = [reorderedSteps.steps[1], reorderedSteps.steps[0], reorderedSteps.steps[2]];
  assert.notEqual(hashFlowV2(parseFlowV2(reorderedSteps)), hashFlowV2(flow));

  const withIntent = crossApp();
  withIntent.intents = [{
    id: 'switch', action: 'switch_app', params: {}, sourceStepIds: ['s2'],
    equivalence: 'same_ui',
    observableEffects: [{
      kind: 'finder_front', scope: { kind: 'app', app: 'com.apple.finder' },
      check: { kind: 'app_running', equals: true },
    }],
  }];
  assert.notEqual(hashFlowV2(parseFlowV2(withIntent)), hashFlowV2(flow));
});

test('v2 live replay needs --foreground; batch, snapshots and packing still refuse v2', t => {
  const live = cli(['run', 'examples/global-two-apps.flow.json']);
  assert.equal(live.code, 2);
  assert.equal(live.error.code, 'FOREGROUND_REQUIRED');

  const batch = cli(['run', 'examples/global-two-apps.flow.json', '--dry-run', '--data', 'rows.json']);
  assert.equal(batch.code, 2);
  assert.equal(batch.error.code, 'UNSUPPORTED_FLOW_VERSION');

  const snapshot = cli(['run', 'examples/global-two-apps.flow.json', '--dry-run',
    '--snapshot', 'examples/textedit.snapshot.json']);
  assert.equal(snapshot.code, 2);
  assert.equal(snapshot.error.code, 'UNSUPPORTED_FLOW_VERSION');

  const dir = mkdtempSync(join(tmpdir(), 'cuekeeper-v2-pack-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const flowPath = join(dir, 'flow.json');
  const reportPath = join(dir, 'report.json');
  writeFileSync(flowPath, JSON.stringify(globalFlow()));
  writeFileSync(reportPath, JSON.stringify(dryRunFlowV2(parseFlowV2(globalFlow()))));
  const pack = cli(['report', 'pack', reportPath, '--flow', flowPath, '--out', join(dir, 'report.zip'), '--no-upload']);
  assert.equal(pack.code, 2);
  assert.equal(pack.error.code, 'UNSUPPORTED_FLOW_VERSION');
});

test('the workbench labels every v2 scope kind for the timeline', () => {
  const name = id => ({ 'com.apple.TextEdit': 'TextEdit', 'com.apple.finder': 'Finder' })[id] ?? id;
  assert.equal(scopeDescription({
    kind: 'window', app: 'com.apple.TextEdit', windowKey: 'editor', windowTitle: 'QA Notes',
  }, name), 'TextEdit · QA Notes');
  assert.equal(scopeDescription({ kind: 'app', app: 'com.apple.finder' }, name), 'Finder · 应用');
  assert.equal(scopeDescription({ kind: 'surface', surface: 'dock' }, name), 'Dock');
  assert.equal(scopeDescription({ kind: 'surface', surface: 'spotlight' }, name), 'Spotlight');
  assert.equal(scopeDescription({
    kind: 'surface', surface: 'app_context_menu', app: 'com.apple.finder',
    windowKey: 'files', windowTitle: 'QA Files',
  }, name), '上下文菜单 · Finder · QA Files');
  assert.equal(scopeDescription({
    kind: 'file', directory: '/Users/qa/Downloads', name: 'App.pkg',
  }, name), '文件 · App.pkg（/Users/qa/Downloads）');
  assert.equal(scopeDescription({
    kind: 'file', directory: '/Users/qa/Downloads', suffix: '.pkg',
  }, name), '文件 · *.pkg（/Users/qa/Downloads）');
  assert.equal(scopeDescription(undefined, name), '缺口');
});

test('a v2 file wait is a closed contract that only a wait may use', () => {
  const withWait = step => parseFlowV2({
    version: 2, id: 'file-wait', name: 'File wait', steps: [step],
  });
  const fileWaits = [
    {
      id: 'wait-file', kind: 'wait', timeoutMs: 5000,
      scope: { kind: 'file', directory: '/Users/qa/Downloads', name: 'App.pkg' },
      check: { kind: 'file_stable', quietMs: 500 },
    },
    {
      id: 'wait-file', kind: 'wait', timeoutMs: 5000,
      scope: { kind: 'file', directory: '/Users/qa/Downloads', suffix: '.pkg' },
      check: { kind: 'file_exists', equals: true },
    },
  ];
  for (const step of fileWaits) assert.deepEqual(withWait(step).steps[0], step);

  // Name and suffix are alternatives, a file check needs a file scope, and the
  // quiet window stays inside its published bounds.
  for (const step of [
    { ...fileWaits[0], scope: { kind: 'file', directory: '/Users/qa/Downloads', name: 'a.pkg', suffix: '.pkg' } },
    { ...fileWaits[0], scope: { kind: 'file', directory: '/Users/qa/Downloads' } },
    { ...fileWaits[0], check: { kind: 'file_stable', quietMs: 50 } },
    { ...fileWaits[0], check: { kind: 'app_installed', equals: true } },
    { ...fileWaits[0], kind: 'click', target: { kind: 'element', role: 'button' } },
    { ...fileWaits[0], scope: { kind: 'file', directory: '/Users/qa/Downloads', name: 'a/b.pkg' } },
  ]) {
    assert.throws(() => withWait(step), /Invalid flow version 2/);
  }

  // The dry run and the published schema both carry the file scope.
  const flow = withWait(fileWaits[0]);
  assert.deepEqual(planFlowV2(flow)[0].scope, fileWaits[0].scope);
  assert.match(scopeLabel(fileWaits[0].scope), /App\.pkg/);
  const published = JSON.stringify(schema('flow-v2'));
  assert.match(published, /"file_stable"/);
  assert.match(published, /"file_exists"/);
});

test('the workbench shows a recording net of its pauses and keeps older flows valid', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cuekeeper-paused-workbench-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const paused = join(root, 'paused');
  mkdirSync(paused);
  const flow = parseFlowV2(globalFlow());
  flow.startedAt = '2026-11-22T10:00:00.000Z';
  flow.pausedMs = 5000;
  flow.steps.forEach((step, index) => { step.atMs = index * 620; });
  writeFileSync(join(paused, 'flow.json'), JSON.stringify(flow));

  const session = await loadSession(paused);
  // The step times are the recording's own, so the summary can name when it
  // started and how long it was paused.
  assert.equal(session.view.timingSource, 'capture');
  assert.equal(session.view.startedAt, '2026-11-22T10:00:00.000Z');
  assert.equal(session.view.pausedMs, 5000);
  // The duration is the net time; the paused span is called out beside it.
  assert.equal(session.view.durationMs, flow.steps.at(-1).atMs);
  assert.equal(sessionDurationLabel(session.view.durationMs, session.view.pausedMs), '4.34 s · 含暂停 5.00 s');

  // A flow recorded before these fields existed still opens, with no pause claim.
  const legacy = join(root, 'legacy');
  mkdirSync(legacy);
  const untimed = parseFlowV2(globalFlow());
  writeFileSync(join(legacy, 'flow.json'), JSON.stringify(untimed));
  const old = await loadSession(legacy);
  assert.equal(old.view.startedAt, undefined);
  assert.equal(old.view.pausedMs, undefined);
  assert.equal(sessionDurationLabel(old.view.durationMs, old.view.pausedMs), '—');
});

test('the workbench loads a v2 timeline by scope and exposes the v2 editor contract', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cuekeeper-v2-workbench-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, 'run');
  mkdirSync(directory);
  const flow = parseFlowV2(globalFlow());
  const report = dryRunFlowV2(flow);
  writeFileSync(join(directory, 'flow.json'), JSON.stringify(flow));
  writeFileSync(join(directory, 'report.json'), JSON.stringify(report));
  writeFileSync(join(directory, 'actions.json'), JSON.stringify({
    version: 2, flowId: flow.id, durationMs: 2400,
    actions: [
      { id: 'wait-browser', atMs: 500, durationMs: 20 },
      { id: 'type-address', atMs: 600, durationMs: 30 },
    ],
  }));

  const session = await loadSession(directory);
  assert.equal(session.view.version, 2);
  assert.equal(session.view.target, undefined);
  assert.deepEqual(session.view.timeline.map(row => row.id), flow.steps.map(step => step.id));
  assert.deepEqual(session.view.scopeGroups.map(group => [group.kind, group.stepIds.length]), [
    ['app', 1], ['window', 3], ['app', 1], ['window', 1], ['window', 2],
  ]);
  assert.deepEqual(session.view.timeline.map(row => row.groupStart),
    [true, true, false, false, true, true, true, false]);
  assert.equal(session.view.timeline[0].scope.app, 'com.apple.Safari');
  assert.equal(session.view.timeline[1].atMs, 500);
  assert.equal(session.view.durationMs, 2400);
  assert.equal(session.view.timingSource, 'capture');

  // A report for a different flow cannot be attached to this session.
  const foreign = join(root, 'run-foreign');
  mkdirSync(foreign);
  writeFileSync(join(foreign, 'flow.json'), JSON.stringify(flow));
  writeFileSync(join(foreign, 'report.json'), JSON.stringify({ ...report, flowSha256: '0'.repeat(64) }));
  await assert.rejects(loadSession(foreign), /does not match the selected version 2 flow/);

  const cancellation = new AbortController();
  const { url, closed } = await startWorkbench({
    port: 0, allowLive: false, library: join(root, 'library'), signal: cancellation.signal,
  });
  t.after(async () => { cancellation.abort(); await closed; });
  async function post(route, payload) {
    const response = await fetch(`${url}/api/${route}`, {
      method: 'POST',
      headers: { origin: url, 'content-type': 'application/json', 'x-cuekeeper-workbench': '1' },
      body: JSON.stringify(payload),
    });
    return { status: response.status, body: await response.json() };
  }
  const imported = await post('import', { directory });
  assert.equal(imported.status, 200, JSON.stringify(imported.body));
  assert.equal(imported.body.version, 2);
  assert.equal(imported.body.scopeGroups.length, 5);

  const state = await post('state', {});
  assert.equal(state.body.session.version, 2);
  assert.equal(state.body.session.v2.diff.changed, false);
  assert.equal(state.body.session.v2.flow.id, flow.id);
  // The v1-only plan endpoint stays closed for a v2 session.
  const planned = await post('plan', { session: imported.body.id, test: {}, mode: 'offline' });
  assert.equal(planned.status, 400, JSON.stringify(planned.body));
  assert.match(planned.body.error, /UNSUPPORTED_FLOW_VERSION/);
  // A v2 run accepts a dry run and refuses the v1 offline mode.
  const offline = await post('run', { session: imported.body.id, test: {}, mode: 'offline' });
  assert.equal(offline.status, 400);
  const dry = await post('run', { session: imported.body.id, mode: 'dry-run' });
  assert.equal(dry.status, 200, JSON.stringify(dry.body));
  assert.equal(dry.body.mode, 'dry-run');
  assert.equal(dry.body.entries.length, flow.steps.length);
  // Saving writes a sibling revision through the P2 engine.
  const saved = await post('save', { session: imported.body.id });
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  assert.match(saved.body.output, /flow\.edited-.+\.json$/);
  assert.equal(saved.body.v2.saved.length, 1);
});

test('system file and process checks are closed, app-free v2 contracts', () => {
  const steps = [
    {
      id: 'check-file', kind: 'assert',
      scope: { kind: 'file', path: '/tmp/报告 (final).pdf' },
      check: { kind: 'file_exists', equals: false },
    },
    {
      id: 'check-process', kind: 'assert',
      scope: { kind: 'process', name: 'Google Chrome' },
      check: { kind: 'process_running', equals: true },
    },
    {
      id: 'check-process-path', kind: 'assert',
      scope: { kind: 'process', path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' },
      check: { kind: 'process_running', equals: false },
    },
    {
      id: 'check-process-args', kind: 'assert',
      scope: { kind: 'process', name: 'controlled sleeper' },
      check: {
        kind: 'process_running', equals: true,
        // 1400 CJK characters are 4200 UTF-8 bytes: the save limit is in code
        // units, the probe must carry the whole value.
        args: ['--profile', 'a b', '"quoted"', '汉'.repeat(1400)],
      },
    },
  ];
  const flow = parseFlowV2({ version: 2, id: 'system-checks', name: 'System checks', steps });
  assert.deepEqual(flow.steps, steps);

  // Scope identity and labels never pretend a system check belongs to an app.
  assert.equal(scopeKey(steps[0].scope), 'file:/tmp/报告 (final).pdf');
  assert.equal(scopeLabel(steps[0].scope), '文件 · /tmp/报告 (final).pdf');
  assert.equal(scopeKey(steps[1].scope), 'process:name:Google Chrome');
  assert.equal(scopeLabel(steps[1].scope), '进程 · Google Chrome');
  // Arguments refine the name check without entering its scope or label.
  assert.equal(scopeKey(steps[3].scope), 'process:name:controlled sleeper');
  assert.equal(scopeLabel(steps[3].scope), '进程 · controlled sleeper');
  assert.deepEqual(steps[3].check.args, ['--profile', 'a b', '"quoted"', '汉'.repeat(1400)]);
  assert.equal(Buffer.byteLength(steps[3].check.args[3], 'utf8'), 4200);
  assert.equal(scopeKey(steps[2].scope),
    'process:path:/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');

  // A dry run resolves the steps without any desktop plan and never invents
  // a value for a check it did not run.
  const dry = dryRunFlowV2(flow);
  assert.equal(dry.status, 'passed');
  assert.deepEqual(dry.entries.map(entry => [entry.id, entry.status, entry.stateCheck]),
    [['check-file', 'resolved', undefined], ['check-process', 'resolved', undefined],
      ['check-process-path', 'resolved', undefined], ['check-process-args', 'resolved', undefined]]);
  assert.deepEqual(planFlowV2(flow).map(step => step.scope), flow.steps.map(step => step.scope));

  // The published schemas carry both check kinds and the structured result.
  assert.match(JSON.stringify(schema('flow-v2')), /"process_running"/);
  assert.match(JSON.stringify(schema('report-v2')), /"stateCheck"/);
  const report = {
    version: 2, flowId: 'system-checks', flowSha256: 'a'.repeat(64),
    startedAt: '2026-11-25T00:00:00.000Z', mode: 'replay', status: 'failed',
    entries: [{
      id: 'check-process', kind: 'assert', scope: steps[1].scope, status: 'failed',
      atMs: 0, durationMs: 3, code: 'SYSTEM_CHECK_FAILED',
      stateCheck: { kind: 'process_running', expected: true, actual: null },
    }],
  };
  assert.equal(reportV2Check.Check(report), true);
  assert.equal(reportV2Check.Check({
    ...report,
    entries: [{ ...report.entries[0], stateCheck: { kind: 'process_running', expected: true, actual: 'yes' } }],
  }), false);
});

test('a system check refuses a path, a process name or a check/scope pairing it cannot honour', () => {
  const withStep = step => () => parseFlowV2({
    version: 2, id: 'system-check-bad', name: 'Bad system check', steps: [step],
  });
  const fileCheck = {
    id: 'bad', kind: 'assert', scope: { kind: 'file', path: '/tmp/a.txt' },
    check: { kind: 'file_exists', equals: true },
  };
  const processCheck = {
    id: 'bad', kind: 'assert', scope: { kind: 'process', name: 'Safari' },
    check: { kind: 'process_running', equals: true },
  };
  const invalid = [
    { ...fileCheck, scope: { kind: 'file', path: 'relative/a.txt' } },
    { ...fileCheck, scope: { kind: 'file', path: '/tmp/../etc/passwd' } },
    { ...fileCheck, scope: { kind: 'file', path: '/tmp/a\nb.txt' } },
    { ...fileCheck, scope: { kind: 'file', path: '/tmp/a.txt', name: 'a.txt' } },
    { ...processCheck, scope: { kind: 'process', name: 'Safari/Contents/MacOS/Safari' } },
    { ...processCheck, scope: { kind: 'process', name: 'Safari', path: '/Applications/Safari.app' } },
    { ...processCheck, scope: { kind: 'process', path: 'relative/Safari' } },
    // Arguments belong to a name check only, and stay non-empty and bounded.
    { ...processCheck, scope: { kind: 'process', path: '/usr/bin/Safari' },
      check: { kind: 'process_running', equals: true, args: ['--profile'] } },
    { ...processCheck, check: { kind: 'process_running', equals: true, args: [] } },
    { ...processCheck, check: { kind: 'process_running', equals: true, args: [''] } },
    { ...processCheck, check: { kind: 'process_running', equals: true, args: ['a\nb'] } },
    { ...processCheck, check: { kind: 'process_running', equals: true,
      args: Array.from({ length: 33 }, () => 'x') } },
    // Legal scope shapes, illegal pairings.
    { ...fileCheck, check: { kind: 'process_running', equals: true } },
    { ...processCheck, check: { kind: 'file_exists', equals: true } },
    { kind: 'wait', id: 'bad', scope: { kind: 'file', path: '/tmp/a.txt' },
      check: { kind: 'file_exists', equals: true }, timeoutMs: 1000 },
    { kind: 'wait', id: 'bad', scope: { kind: 'process', name: 'Safari' },
      check: { kind: 'app_running', equals: true }, timeoutMs: 1000 },
    { kind: 'assert', id: 'bad', scope: { kind: 'window', app: 'com.apple.Safari',
      windowKey: 'browser', windowTitle: 'Browser' }, check: { kind: 'file_exists', equals: true } },
  ];
  for (const step of invalid) assert.throws(withStep(step), /Invalid flow version 2/, JSON.stringify(step));
});

// --- s11: menu_select contract, legacy surface_press view, confirm digest ---

const {
  confirmationTimestamp, confirmedPointState, confirmedPointSteps, menuSelectFromStep, menuSelectSteps,
  pointConfirmDigest, validateFlowV2,
} = await import('@cuekeeper/shared/flow-v2');
const { canonicalJson } = await import('@cuekeeper/shared/flow');

const appScope = app => ({ kind: 'app', app });
const menuStep = (id, app, menuPath) => ({ id, kind: 'menu_select', scope: appScope(app), menuPath });
const menuFlow = steps => ({ version: 2, id: 'menu-s11', name: 'Menu s11', steps });

test('s11: a menu_select step is a closed app-scope contract with 2-4 literal title levels', () => {
  const flow = parseFlowV2(menuFlow([
    menuStep('m1', 'com.apple.finder', ['File', 'Open Folder']),
    menuStep('m4', 'com.apple.TextEdit', ['File', 'Export', 'As', 'PDF']),
  ]));
  assert.equal(flowV2Check.Check(flow), true);
  assert.deepEqual(planFlowV2(flow).map(step => step.id), ['m1', 'm4']);
  assert.deepEqual(planFlowV2(flow)[0].menuPath, ['File', 'Open Folder']);
  assert.equal(describePlannedStep(planFlowV2(flow)[0]), 'm1 menu_select · com.apple.finder · File › Open Folder');
  assert.deepEqual(menuSelectSteps(flow).map(step => step.id), ['m1', 'm4']);
  assert.deepEqual(flowApps(flow), ['com.apple.finder', 'com.apple.TextEdit']);
  const report = dryRunFlowV2(flow);
  assert.equal(report.status, 'passed');
  assert.equal(reportV2Check.Check(report), true);
  assert.deepEqual(report.entries.map(entry => [entry.kind, entry.status]), [['menu_select', 'resolved'], ['menu_select', 'resolved']]);
  // A menu step carries no target, window key or name/identifier: unknown keys are refused.
  assert.throws(() => parseFlowV2(menuFlow([{ ...menuStep('m1', 'com.apple.finder', ['File', 'New']), target: { kind: 'element', role: 'menuitem', name: 'New' } }])), /Invalid flow version 2/);
  assert.throws(() => parseFlowV2(menuFlow([{ ...menuStep('m1', 'com.apple.finder', ['File', 'New']), identifier: 'x' }])), /Invalid flow version 2/);
  // A window scope is not the menu scope.
  assert.throws(() => parseFlowV2(menuFlow([{ id: 'm1', kind: 'menu_select', scope: { kind: 'window', app: 'com.apple.finder', windowKey: 'w' }, menuPath: ['File', 'New'] }])), /Invalid flow version 2/);
  // Levels: fewer than two, more than four, empty, or the same title twice in a row are refused.
  assert.throws(() => parseFlowV2(menuFlow([menuStep('m1', 'com.apple.finder', ['File'])])), /Invalid flow version 2|menuPath/);
  assert.throws(() => parseFlowV2(menuFlow([menuStep('m1', 'com.apple.finder', ['A', 'B', 'C', 'D', 'E'])])), /Invalid flow version 2/);
  assert.throws(() => parseFlowV2(menuFlow([menuStep('m1', 'com.apple.finder', ['File', ''])])), /menuPath|Invalid flow version 2/);
  assert.throws(() => parseFlowV2(menuFlow([menuStep('m1', 'com.apple.finder', ['View', 'View'])])), /menuPath|repeats/);
  // Whitespace-only titles parse the contract but are refused by validation as empty after trim? They are literal non-empty strings.
  assert.doesNotThrow(() => parseFlowV2(menuFlow([menuStep('m1', 'com.apple.finder', ['File', '   '])])));
});

test('s11: a manual_checkpoint triggered by a menu_select must share the app; other rules stay', () => {
  const windowScope = { kind: 'window', app: 'com.apple.TextEdit', windowKey: 'notes', windowTitle: 'QA Notes' };
  const checkpoint = (triggerStepId, extra = {}) => ({
    id: 'cp', kind: 'manual_checkpoint', scope: windowScope, timeoutMs: 5000,
    reason: 'system_dialog', triggerStepId,
    resume: { scope: windowScope, check: { kind: 'window_exists', equals: true } }, ...extra,
  });
  const base = menuStep('m1', 'com.apple.TextEdit', ['File', 'Export']);
  // Same app: a menu selection opens the dialog on that app's window.
  const same = parseFlowV2(menuFlow([base, checkpoint('m1')]));
  assert.equal(flowV2Check.Check(same), true);
  assert.equal(same.steps[1].triggerStepId, 'm1');
  assert.equal(same.steps[1].id, 'cp');
  // Different app: refused.
  assert.throws(() => parseFlowV2(menuFlow([menuStep('m1', 'com.apple.finder', ['File', 'Export']), checkpoint('m1')])),
    /menu_select trigger must be in the checkpoint's app/);
  // A secure_input checkpoint follows the same chain as a click: the launch
  // that opened the window comes first (a menu_select is never launched), and
  // the checkpoint resumes in a window of the checkpoint's app.
  const launch = { id: 'launch', kind: 'launch_app', scope: appScope('com.apple.TextEdit'), focusAfter: windowScope };
  const secureSame = parseFlowV2(menuFlow([launch, base, checkpoint('m1', { reason: 'secure_input' })]));
  assert.equal(flowV2Check.Check(secureSame), true);
  // A secure_input checkpoint triggered by a menu_select of another app is refused.
  assert.throws(() => parseFlowV2(menuFlow([
    { id: 'launch', kind: 'launch_app', scope: appScope('com.apple.finder'), focusAfter: windowScope },
    menuStep('m1', 'com.apple.finder', ['File', 'Export']), checkpoint('m1', { reason: 'secure_input' }),
  ])), /menu_select trigger must be in the checkpoint's app/);
  // A gap or shell trigger is still refused.
  assert.throws(() => parseFlowV2(menuFlow([
    { id: 'g', kind: 'gap', code: 'CAPTURE_SCOPE_UNVERIFIED' },
    checkpoint('g'),
  ])), /gap cannot trigger/);
  // A trigger step that is not before the checkpoint (missing id) is refused too.
  assert.throws(() => parseFlowV2(menuFlow([base, checkpoint('nope')])), /triggerStepId|trigger/);
});

test('s11: a legacy surface_press on the app menu bar is viewed as a menu selection without rewriting or rehashing', () => {
  const legacy = {
    id: 'old-menu', kind: 'surface_press',
    scope: { kind: 'surface', surface: 'app_menu_bar', app: 'com.apple.finder' },
    selector: { kind: 'menu_item', path: ['File', 'Rename'] },
  };
  const parsed = parseFlowV2(menuFlow([legacy]));
  assert.equal(flowV2Check.Check(parsed), true);
  const view = menuSelectFromStep(parsed.steps[0]);
  assert.deepEqual(view, {
    scope: { kind: 'app', app: 'com.apple.finder' }, menuPath: ['File', 'Rename'], legacySurfacePress: true,
  });
  // The step object, its hash and menuSelectSteps (which lists menu_select only) are unchanged.
  assert.equal(parsed.steps[0].kind, 'surface_press');
  assert.notEqual(hashFlowV2(parsed), hashFlowV2(parseFlowV2(menuFlow([menuStep('old-menu', 'com.apple.finder', ['File', 'Rename'])]))));
  assert.equal(menuSelectSteps(parsed).length, 0);
  assert.equal(menuSelectFromStep(parsed.steps[0]).legacySurfacePress, true);
  // A dock press or a context menu is not a menu selection.
  assert.equal(menuSelectFromStep({ id: 'd', kind: 'surface_press', scope: { kind: 'surface', surface: 'dock', app: 'com.apple.dock' }, selector: { kind: 'dock_item', name: 'Finder' } }), undefined);
  assert.equal(menuSelectFromStep({ id: 'c', kind: 'surface_press', scope: { kind: 'surface', surface: 'app_context_menu', app: 'com.apple.finder' }, selector: { kind: 'menu_item', path: ['Rename'] } }), undefined);
  // A menu_select itself is its own view.
  const modern = parseFlowV2(menuFlow([menuStep('m', 'com.apple.TextEdit', ['Format', 'Bold'])]));
  assert.deepEqual(menuSelectFromStep(modern.steps[0]), {
    scope: { kind: 'app', app: 'com.apple.TextEdit' }, menuPath: ['Format', 'Bold'], legacySurfacePress: false,
  });
});

test('s11: existing example flows keep their hashFlowV2 snapshots', () => {
  // Snapshotted from origin/main before s11: the new step kind and digest must not move them.
  assert.equal(hashFlowV2(parseFlowV2(crossApp())),
    '1abc98ae8554ad5e6e3237cb87768bbca25e2f6fbbabcd01d9f876d82e0612e9');
  assert.equal(hashFlowV2(parseFlowV2(globalFlow())),
    'e9ce1bcdad45b6ecd0a3e54e82a0f253d2f330b2058d004f689e6f087a5630a4');
});

test('s11: point confirmation digest covers scope, point, button, count and secure; edits make it stale', async () => {
  const { createHash } = await import('node:crypto');
  const scope = { kind: 'window', app: 'com.apple.Safari', windowKey: 'browser', windowTitle: 'Browser' };
  const base = { kind: 'click', scope, target: { kind: 'point', point: [120, 80] } };
  const digest = pointConfirmDigest(base);
  assert.match(digest, /^[a-f0-9]{64}$/);
  assert.equal(digest, createHash('sha256').update(canonicalJson({
    scope, point: [120, 80], button: 'left', count: 1, secure: false,
  })).digest('hex'));
  // Defaults compare equal to the explicit values.
  assert.equal(pointConfirmDigest({ ...base, button: 'left', count: 1, secure: false }), digest);
  const confirm = step => ({ ...step, target: { ...step.target, confirmed: { by: 'operator', at: confirmationTimestamp(new Date(Date.UTC(2026, 11, 16, 1, 2, 3, 4))), stepDigest: pointConfirmDigest(step) } } });
  const confirmed = confirm(base);
  assert.equal(confirmed.target.confirmed.at, '2026-12-16T01:02:03.004Z');
  assert.equal(confirmedPointState(confirmed), 'confirmed');
  // Each covered field changes the digest; re-digested confirmations stay valid.
  const changed = [
    { ...base, target: { kind: 'point', point: [121, 80] } },
    { ...base, target: { kind: 'point', point: [120, 81] } },
    { ...base, button: 'right' },
    { ...base, count: 2 },
    { ...base, scope: { ...scope, windowKey: 'browser-2' } },
  ];
  for (const variant of changed) {
    assert.notEqual(pointConfirmDigest(variant), digest, JSON.stringify(variant));
    assert.equal(confirmedPointState(confirm(variant)), 'confirmed');
  }
  // A forged/mismatched digest is stale; a secure point click is never confirmed; a missing marker is absent.
  assert.equal(confirmedPointState({ ...confirmed, button: 'right' }), 'stale');
  assert.equal(confirmedPointState({ ...confirmed, secure: true }), 'absent');
  assert.equal(confirmedPointState({ ...confirmed, target: { kind: 'point', point: [200, 80], confirmed: confirmed.target.confirmed } }), 'stale');
  assert.equal(confirmedPointState(base), 'absent');
  assert.equal(confirmedPointState({ id: 'e', kind: 'click', scope, target: { kind: 'element', role: 'button', name: 'x' } }), 'absent');
  // An earlier step that moves the window is not part of the digest: only the step's own parameters are.
  const withMove = parseFlowV2({
    version: 2, id: 'moved', name: 'Moved',
    steps: [
      { id: 'mv', kind: 'move_window', scope, delta: [10, 0] },
      confirm({ ...base, id: 'c' }),
    ],
  });
  assert.equal(confirmedPointState(withMove.steps[1]), 'confirmed');
  assert.deepEqual(confirmedPointSteps(withMove).map(step => step.id), ['c']);
  // A non-point step is refused by the digest function.
  assert.throws(() => pointConfirmDigest({ scope, target: { kind: 'element', role: 'button', name: 'x' } }), /coordinate click|point/i);
});

test('s11: the dry run resolves confirmed points, blocks stale ones as UNSAFE_POINT, and never treats stale as a parse error', () => {
  const scope = { kind: 'window', app: 'com.apple.Safari', windowKey: 'browser', windowTitle: 'Browser' };
  const base = { id: 'pt', kind: 'click', scope, target: { kind: 'point', point: [120, 80] } };
  const confirmed = { ...base, target: { ...base.target, confirmed: { by: 'operator', at: '2026-12-16T01:02:03.004Z', stepDigest: pointConfirmDigest(base) } } };
  const good = parseFlowV2(menuFlow([confirmed]));
  const ok = dryRunFlowV2(good);
  assert.equal(ok.status, 'passed');
  assert.equal(ok.entries[0].status, 'resolved');
  assert.match(ok.entries[0].message, /操作者确认/);
  assert.equal(reportV2Check.Check(ok), true);

  const staleStep = { ...confirmed, button: 'right' };
  const staleFlow = parseFlowV2(menuFlow([staleStep]));
  assert.doesNotThrow(() => validateFlowV2(staleFlow));
  const stale = dryRunFlowV2(staleFlow);
  assert.equal(stale.status, 'blocked');
  assert.equal(stale.entries[0].code, 'UNSAFE_POINT');
  assert.equal(stale.entries[0].status, 'blocked');
  assert.match(stale.entries[0].message, /失效/);
  assert.equal(staleFlow.steps[0].target.confirmed.stepDigest, confirmed.target.confirmed.stepDigest,
    'the dry run never rewrites the step');
  // The confirmation changes the canonical hash: confirmed and unconfirmed differ.
  assert.notEqual(hashFlowV2(good), hashFlowV2(parseFlowV2(menuFlow([base]))));
  // A secure point click is still UNSAFE_POINT with its secure rule, never resolved by a marker.
  const secure = parseFlowV2(menuFlow([{ ...confirmed, secure: true }]));
  const secureReport = dryRunFlowV2(secure);
  assert.equal(secureReport.status, 'blocked');
  assert.equal(secureReport.entries[0].code, 'UNSAFE_POINT');
  assert.doesNotMatch(secureReport.entries[0].message, /操作者确认/);
});

test('s11: the workbench labels a menu_select step with its menu path', async () => {
  const { v2StepLabel } = await import('../workbench/model.js');
  const step = { id: 'm', kind: 'menu_select', scope: { kind: 'app', app: 'com.apple.TextEdit' }, menuPath: ['File', 'Export', 'As PDF'] };
  assert.equal(v2StepLabel(step), '菜单 File › Export › As PDF');
  assert.equal(v2StepLabel({ ...step, kind: 'click', target: { kind: 'element', role: 'button', name: '打开' } }), '点击 打开');
});
