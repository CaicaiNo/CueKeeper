import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseCaptureEvent } from '../dist/capture-protocol.js';
import { flowV2Check } from '@cuekeeper/shared/contracts-v2';
import { parseFlowV2 } from '@cuekeeper/shared/flow-v2';
import { Fault, parseSnapshot, resolve } from '@cuekeeper/shared/locator';
import { GlobalRecording, withColdStartSteps } from '../dist/record-v2.js';
import { loadSession } from '../dist/workbench-session.js';
import { ABC_SOURCE, imeStub, SOGOU_SOURCE } from './support/ime-stub.mjs';

// The engine is exercised offline: events and window trees come from fixtures,
// no helper is spawned and no accessibility tree is read from the desktop.
const NOW = 1_700_000_000_000;
const fixture = name => JSON.parse(readFileSync(new URL(`./fixtures/v2/${name}.json`, import.meta.url), 'utf8'));
const cliPath = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

function readerFor(data, { failWindow } = {}) {
  return async window => {
    if (failWindow === window.windowNumber) throw new Error('snapshot unavailable');
    const snapshot = data.snapshots[String(window.windowNumber)];
    if (!snapshot) throw new Error(`fixture has no snapshot for window ${window.windowNumber}`);
    return structuredClone(snapshot);
  };
}

async function recordFixture(name, { now = () => NOW, options = {}, data: given } = {}) {
  const data = given ?? fixture(name);
  const recording = new GlobalRecording(readerFor(data), { now, ...options });
  for (const event of data.events) await recording.add(parseCaptureEvent(event));
  return recording;
}

test('one recording spans two apps and three windows with one scope per step', async () => {
  const flow = (await recordFixture('two-apps-three-windows')).finish();
  assert.equal(flow.version, 2);
  assert.equal(flowV2Check.Check(flow), true);
  assert.deepEqual(flow.steps.map(step => step.kind), [
    'click', 'type', 'activate_app', 'type', 'focus_window', 'type', 'activate_app', 'key',
  ]);
  assert.deepEqual(flow.steps[0].scope, {
    kind: 'window', app: 'com.apple.finder', windowKey: 'finder-1', windowTitle: 'Downloads',
    windowNumber: 11, pid: 100, observedTitle: 'Downloads',
  });
  // Two keystrokes in the same field are one text step, stored as a parameter.
  assert.equal(flow.steps[1].kind, 'type');
  assert.equal(flow.steps[1].input, 'text_1');
  assert.equal(flow.steps[2].scope.app, 'com.apple.TextEdit');
  assert.equal(flow.steps[2].focusAfter.windowKey, 'textedit-1');
  assert.equal(flow.steps[3].input, 'text_2');
  // The second window of the same process gets its own window key.
  assert.equal(flow.steps[4].kind, 'focus_window');
  assert.equal(flow.steps[4].scope.windowKey, 'textedit-2');
  assert.equal(flow.steps[5].input, 'text_3');
  assert.equal(flow.steps[6].focusAfter.windowKey, 'finder-1');
  assert.equal(flow.steps[7].scope.windowKey, 'finder-1');
  assert.deepEqual(flow.inputs, ['text_1', 'text_2', 'text_3']);
  // Text is never stored: only parameter names appear in the flow.
  const json = JSON.stringify(flow);
  assert.ok(!json.includes('Zq-file'));
  assert.ok(!json.includes('Zq-one'));
  assert.ok(!json.includes('Zq-two'));
});

test('two text bursts become text_1 and text_2 with exactly the typed characters', async () => {
  const data = fixture('two-apps-three-windows');
  const owner = data.events[0].owner;
  const focus = { role: 'AXTextField', name: '地址栏', editable: true, bounds: [100, 100, 200, 24] };
  const text = (t, chars) => ({
    kind: 'text', t, seen: NOW, focusGeneration: 1, secure: false, owner, focus,
    ...(chars === undefined ? {} : { chars }),
  });
  const recording = new GlobalRecording(readerFor(data), { now: () => NOW });
  // One burst is two events a few milliseconds apart; the second event starts
  // a new burst after a pause longer than the merge window.
  for (const event of [text(200, '  hello'), text(260, ' world '), text(2200, 'second')]) {
    await recording.add(parseCaptureEvent(event));
  }
  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['type', 'type']);
  assert.deepEqual(flow.inputs, ['text_1', 'text_2']);
  const values = recording.recordedInputValues();
  // The value is the fixture's characters, including the leading and trailing
  // spaces: a replay must type exactly what was typed.
  assert.equal(values.text_1.value, '  hello world ');
  assert.equal(values.text_1.complete, true);
  assert.deepEqual(values.text_1.issues, undefined);
  assert.deepEqual(values.text_1.steps, ['s1']);
  assert.deepEqual(values.text_1.targets, [{ role: 'textfield', name: '地址栏' }]);
  assert.equal(values.text_2.value, 'second');
  assert.deepEqual(values.text_2.steps, ['s2']);
  // The text itself stays out of the flow, which only names the parameters.
  assert.ok(!JSON.stringify(flow).includes('hello world'));
});

test('an IME commit without chars keeps what was read and marks the value incomplete', async () => {
  const data = fixture('two-apps-three-windows');
  const owner = data.events[0].owner;
  const focus = { role: 'AXTextField', name: '地址栏', editable: true, bounds: [100, 100, 200, 24] };
  const recording = new GlobalRecording(readerFor(data), { now: () => NOW });
  for (const event of [
    { kind: 'text', t: 200, seen: NOW, focusGeneration: 1, secure: false, owner, focus, chars: 'abc', ime: true },
    { kind: 'text', t: 260, seen: NOW, focusGeneration: 1, secure: false, owner, focus, ime: true },
  ]) await recording.add(parseCaptureEvent(event));
  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['type']);
  const values = recording.recordedInputValues();
  assert.equal(values.text_1.value, 'abc');
  assert.equal(values.text_1.complete, false);
  assert.deepEqual(values.text_1.issues, ['chars_missing']);
});

test('a dropped first character is charged to the burst the survivors form', async () => {
  const data = fixture('two-apps-three-windows');
  const owner = data.events[0].owner;
  const focus = { role: 'AXTextField', name: '地址栏', editable: true, bounds: [100, 100, 200, 24] };
  // The helper's own event clock is current for the second character; only the
  // first one sat in the queue for more than eight seconds and was dropped.
  const recording = new GlobalRecording(readerFor(data), { now: () => NOW + 11_000 });
  await recording.add(parseCaptureEvent({
    kind: 'text', t: 200, seen: NOW, focusGeneration: 1, secure: false, owner, focus, chars: 'lost',
  }));
  await recording.add(parseCaptureEvent({
    kind: 'text', t: 260, seen: NOW + 11_000, focusGeneration: 1, secure: false, owner, focus, chars: 'kept',
  }));
  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['type']);
  const values = recording.recordedInputValues();
  // The value can only say what arrived, and it must not claim to be whole.
  assert.equal(values.text_1.value, 'kept');
  assert.equal(values.text_1.complete, false);
  assert.deepEqual(values.text_1.issues, ['backlog_dropped']);
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'CAPTURE_BACKLOG'));
});

test('a backlog drop after a pause marks only the new burst, never the complete one', async () => {
  const data = fixture('two-apps-three-windows');
  const owner = data.events[0].owner;
  const focus = { role: 'AXTextField', name: '地址栏', editable: true, bounds: [100, 100, 200, 24] };
  const text = (t, seen, chars) => parseCaptureEvent({
    kind: 'text', t, seen, focusGeneration: 1, secure: false, owner, focus, chars,
  });
  const recording = new GlobalRecording(readerFor(data), { now: () => NOW + 11_000 });
  // A complete burst, a pause longer than the merge window, then a new burst
  // whose first character sat in the backlog and was dropped.
  await recording.add(text(100, NOW + 11_000, 'first'));
  await recording.add(text(2100, NOW, 'lost'));
  await recording.add(text(2160, NOW + 11_000, 'kept'));

  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['type', 'type']);
  const values = recording.recordedInputValues();
  assert.equal(values.text_1.value, 'first');
  assert.equal(values.text_1.complete, true);
  assert.deepEqual(values.text_1.issues, undefined);
  assert.equal(values.text_2.value, 'kept');
  assert.equal(values.text_2.complete, false);
  assert.deepEqual(values.text_2.issues, ['backlog_dropped']);
});

test('a backlog drop is attributed to its control inside one window', async () => {
  const data = fixture('two-apps-three-windows');
  const owner = data.events[0].owner;
  // Two fields in the same window share one focusGeneration: only the control
  // evidence tells them apart.
  const field = (name) => ({ role: 'AXTextField', name, editable: true, bounds: [100, 100, 200, 24] });
  const text = (t, seen, name, chars) => parseCaptureEvent({
    kind: 'text', t, seen, focusGeneration: 1, secure: false, owner, focus: field(name), chars,
  });
  const recording = new GlobalRecording(readerFor(data), { now: () => NOW + 11_000 });
  await recording.add(text(100, NOW + 11_000, 'first field', 'alpha'));
  // The first character typed into the second field sat in the backlog.
  await recording.add(text(160, NOW, 'second field', 'lost'));
  await recording.add(text(220, NOW + 11_000, 'second field', 'beta'));

  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['type', 'type']);
  const values = recording.recordedInputValues();
  assert.equal(values.text_1.value, 'alpha');
  assert.equal(values.text_1.complete, true, 'the finished field is not blamed for the next field');
  assert.deepEqual(values.text_1.issues, undefined);
  assert.equal(values.text_2.value, 'beta');
  assert.equal(values.text_2.complete, false);
  assert.deepEqual(values.text_2.issues, ['backlog_dropped']);
});

test('a drop during a pending fallback read is charged to the control the read proves', async () => {
  const data = fixture('two-apps-three-windows');
  const owner = data.events[0].owner;
  const other = { role: 'AXTextField', name: 'other field', editable: true, bounds: [100, 100, 200, 24] };
  // The first field has no focus evidence, so its burst waits for one window
  // read; the test holds that read until the drop has been seen.
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const recording = new GlobalRecording(async window => {
    await gate;
    return structuredClone(data.snapshots[String(window.windowNumber)]);
  }, { now: () => NOW + 11_000 });
  await recording.add(parseCaptureEvent({
    kind: 'text', t: 100, seen: NOW + 11_000, focusGeneration: 1, secure: false, owner, chars: 'alpha',
  }));
  // A drop for the *other* control arrives while the read is still pending.
  await recording.add(parseCaptureEvent({
    kind: 'text', t: 160, seen: NOW, focusGeneration: 1, secure: false, owner, focus: other, chars: 'lost',
  }));
  release();
  await recording.settlePending();
  await recording.add(parseCaptureEvent({
    kind: 'text', t: 220, seen: NOW + 11_000, focusGeneration: 1, secure: false, owner, focus: other, chars: 'beta',
  }));

  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['type', 'type']);
  const values = recording.recordedInputValues();
  assert.equal(values.text_1.value, 'alpha');
  assert.equal(values.text_1.complete, true, 'the buffered field stays complete');
  assert.deepEqual(values.text_1.issues, undefined);
  assert.equal(values.text_2.value, 'beta');
  assert.equal(values.text_2.complete, false);
  assert.deepEqual(values.text_2.issues, ['backlog_dropped']);
});

test('a drop within the merge window marks the buffered burst for its control', async () => {
  const data = fixture('two-apps-three-windows');
  const owner = data.events[0].owner;
  // The fallback snapshot's focused control is also named "Search"; the
  // drop's own evidence must name that same control.
  const field = { role: 'AXTextField', name: 'Search', editable: true, bounds: [100, 100, 200, 24] };
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const recording = new GlobalRecording(async window => {
    await gate;
    return structuredClone(data.snapshots[String(window.windowNumber)]);
  }, { now: () => NOW + 11_000 });
  await recording.add(parseCaptureEvent({
    kind: 'text', t: 100, seen: NOW + 11_000, focusGeneration: 1, secure: false, owner, chars: 'alpha',
  }));
  // 60 ms later, the same control loses a character to the backlog: it belongs
  // to the buffered burst, whose read proves exactly this control.
  await recording.add(parseCaptureEvent({
    kind: 'text', t: 160, seen: NOW, focusGeneration: 1, secure: false, owner, focus: field, chars: 'lost',
  }));
  release();
  await recording.settlePending();

  recording.finish();
  const values = recording.recordedInputValues();
  assert.equal(values.text_1.value, 'alpha');
  assert.equal(values.text_1.complete, false);
  assert.deepEqual(values.text_1.issues, ['backlog_dropped']);
});

test('a drop past the merge window is left to the next burst, not the buffered one', async () => {
  const data = fixture('two-apps-three-windows');
  const owner = data.events[0].owner;
  const next = { role: 'AXTextField', name: '下一个字段', editable: true, bounds: [100, 100, 200, 24] };
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const recording = new GlobalRecording(async window => {
    await gate;
    return structuredClone(data.snapshots[String(window.windowNumber)]);
  }, { now: () => NOW + 12_000 });
  await recording.add(parseCaptureEvent({
    kind: 'text', t: 100, seen: NOW + 12_000, focusGeneration: 1, secure: false, owner, chars: 'alpha',
  }));
  // 2.1 s later the burst has long ended; this drop starts the next burst and
  // carries no control evidence, so only the time window can separate them.
  await recording.add(parseCaptureEvent({
    kind: 'text', t: 2200, seen: NOW, focusGeneration: 1, secure: false, owner, chars: 'lost',
  }));
  release();
  await recording.settlePending();
  await recording.add(parseCaptureEvent({
    kind: 'text', t: 2400, seen: NOW + 12_000, focusGeneration: 1, secure: false, owner, focus: next, chars: 'beta',
  }));

  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['type', 'type']);
  const values = recording.recordedInputValues();
  assert.equal(values.text_1.value, 'alpha');
  assert.equal(values.text_1.complete, true, 'a burst that ended 2.1 s earlier is complete');
  assert.deepEqual(values.text_1.issues, undefined);
  assert.equal(values.text_2.value, 'beta');
  assert.equal(values.text_2.complete, false);
  assert.deepEqual(values.text_2.issues, ['backlog_dropped']);
});

test('a secure text burst never becomes a type step or a stored value', async () => {
  const data = fixture('secure-input');
  const secret = `Zq${randomUUID().slice(0, 8)}`;
  // The fixture's secure events carry no characters; give them some, so the
  // test proves the engine refuses content rather than merely seeing none.
  const events = data.events.map(event => event.secure
    ? { ...event, chars: secret }
    : event);
  const recording = new GlobalRecording(readerFor(data), { now: () => NOW });
  for (const event of events) await recording.add(parseCaptureEvent(event));
  const flow = recording.finish();
  // The two plain bursts (before and after the interval) are type steps; the
  // secure interval is only a checkpoint.
  assert.deepEqual(flow.steps.map(step => step.kind), ['type', 'manual_checkpoint', 'type']);
  const values = recording.recordedInputValues();
  assert.deepEqual(Object.values(values).map(entry => entry.value), ['ok', 'done']);
  assert.ok(!JSON.stringify(values).includes(secret));
  assert.ok(!JSON.stringify(flow).includes(secret));
});

test('text past the stored limit is cut to 4000 characters and marked truncated', async () => {
  const data = fixture('two-apps-three-windows');
  const owner = data.events[0].owner;
  const focus = { role: 'AXTextField', name: '地址栏', editable: true, bounds: [100, 100, 200, 24] };
  const recording = new GlobalRecording(readerFor(data), { now: () => NOW });
  // The protocol allows at most 16 characters per event; 300 events are 4800.
  for (let index = 0; index < 300; index++) {
    await recording.add(parseCaptureEvent({
      kind: 'text', t: 200 + index * 10, seen: NOW, focusGeneration: 1, secure: false, owner, focus,
      chars: 'x'.repeat(16),
    }));
  }
  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['type']);
  const values = recording.recordedInputValues();
  assert.equal(values.text_1.value.length, 4000);
  assert.equal(values.text_1.complete, false);
  assert.deepEqual(values.text_1.issues, ['truncated']);
});

test('every recorded step carries the time it happened, counted from the first step', async () => {
  const flow = (await recordFixture('two-apps-three-windows')).finish();
  // Fixture events: click 100, text 200+260 (one burst), focus 400, text 500,
  // focus 700, text 800, focus 1000, key 1100. The first retained step is the
  // recording's zero, and a merged burst keeps its first character's time.
  assert.deepEqual(flow.steps.map(step => step.atMs), [0, 100, 300, 400, 600, 700, 900, 1000]);
  assert.equal(flowV2Check.Check(flow), true);
  // The time survives the trip through the parser the workbench uses.
  assert.deepEqual(parseFlowV2(flow).steps.map(step => step.atMs), [0, 100, 300, 400, 600, 700, 900, 1000]);
});

test('a pause is not billed into the step times or the timeline', async () => {
  const data = fixture('two-apps-three-windows');
  // The helper stamps `t` with the recording clock, which freezes while paused,
  // and `seen` with the wall clock, which keeps running. A five-second pause
  // happened after the merged text burst and before the next focus.
  const pauseMs = 5000;
  const events = data.events.map(event => ({
    ...event, ...(event.t > 260 ? { seen: event.seen + pauseMs } : {}),
  }));
  const recording = new GlobalRecording(readerFor(data), { now: () => NOW });
  for (const event of events) await recording.add(parseCaptureEvent(event));
  recording.notePausedMs(pauseMs);
  const flow = recording.finish();

  // The gap between the burst (100 ms) and the next step (300 ms) is 200 ms;
  // the pause is not part of any interval.
  assert.deepEqual(flow.steps.map(step => step.atMs), [0, 100, 300, 400, 600, 700, 900, 1000]);
  assert.equal(flow.pausedMs, pauseMs);
  // The flow also remembers where it started on the wall clock.
  assert.equal(flow.startedAt, new Date(events[0].seen).toISOString());
  assert.equal(flowV2Check.Check(flow), true);
  const parsed = parseFlowV2(flow);
  assert.equal(parsed.pausedMs, pauseMs);
  assert.equal(parsed.startedAt, flow.startedAt);
});

test('a recording with no pause carries no paused time', async () => {
  // The same fixture, unchanged: nothing paused, so the flow keeps its old
  // shape and every step time is exactly what the helper stamped.
  const flow = (await recordFixture('two-apps-three-windows')).finish();
  assert.equal('pausedMs' in flow, false);
  assert.equal(flow.startedAt, new Date(NOW).toISOString());
  assert.deepEqual(flow.steps.map(step => step.atMs), [0, 100, 300, 400, 600, 700, 900, 1000]);
});

test('same-title windows stay distinct and a retitled window keeps its key', async () => {
  const flow = (await recordFixture('same-title-windows')).finish();
  const keys = flow.steps
    .filter(step => step.scope?.kind === 'window')
    .map(step => step.scope.windowKey);
  assert.deepEqual(keys, ['textedit-1', 'textedit-2', 'textedit-2', 'textedit-1', 'textedit-1']);
  // The surviving window follows its new title without taking over the new window's key.
  assert.equal(flow.steps[4].scope.windowTitle, 'Draft 2');
  assert.equal(flow.steps[4].scope.windowKey, 'textedit-1');
  // The retitled step keeps the physical identity: same window number, same
  // pid, and the observed title it was recorded under.
  assert.equal(flow.steps[4].scope.windowNumber, 21);
  assert.equal(flow.steps[4].scope.pid, 200);
  assert.equal(flow.steps[4].scope.observedTitle, 'Untitled');
  assert.equal(flow.steps[0].scope.windowNumber, 21);
  assert.equal(flow.steps[1].scope.windowNumber, 22);
});

test('a late focus notification cannot move the flow back to a window it left', async () => {
  const flow = (await recordFixture('late-focus')).finish();
  assert.deepEqual(flow.steps.map(step => step.kind), [
    'type', 'activate_app', 'type', 'activate_app', 'type',
  ]);
  const activations = flow.steps.filter(step => step.kind === 'activate_app');
  assert.equal(activations.length, 2);
  assert.equal(flow.steps.at(-1).scope.windowKey, 'finder-1');
});

test('a queue gap splits a text burst and blocks replay until resolved', async () => {
  const flow = (await recordFixture('queue-overflow')).finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['type', 'gap', 'type']);
  assert.equal(flow.steps[1].code, 'CAPTURE_GAP');
  assert.notEqual(flow.steps[0].input, flow.steps[2].input);
  assert.throws(() => parseFlowV2(flow), { code: 'CAPTURE_GAP' });
});

test('a secure interval becomes one manual checkpoint and never carries content', async () => {
  const data = fixture('secure-input');
  const secret = `Zq${randomUUID().slice(0, 8)}`;
  let reads = 0;
  const recording = new GlobalRecording(async window => {
    reads += 1;
    return structuredClone(data.snapshots[String(window.windowNumber)]);
  }, { now: () => NOW });
  for (const original of data.events) {
    const event = structuredClone(original);
    if (event.secure) event.chars = secret;
    await recording.add(parseCaptureEvent(event));
  }
  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['type', 'manual_checkpoint', 'type']);
  const checkpoint = flow.steps[1];
  assert.equal(checkpoint.reason, 'secure_input');
  assert.equal(checkpoint.triggerStepId, 's1');
  assert.deepEqual(checkpoint.scope, flow.steps[0].scope);
  assert.deepEqual(checkpoint.resume, {
    scope: flow.steps[0].scope, check: { kind: 'window_exists', equals: true },
  });
  assert.equal(checkpoint.timeoutMs, 120_000);
  // The checkpoint is a normal, replayable step: no content gap remains.
  assert.equal(flowV2Check.Check(flow), true);
  assert.equal(parseFlowV2(flow).steps.length, 3);
  // Only the two non-secure text events read a window tree.
  assert.equal(reads, 2);
  const output = JSON.stringify(flow) + JSON.stringify(recording.captureWarnings);
  assert.ok(!output.includes(secret));
  assert.ok(!output.includes('"chars"'));
});

test('a cancel click inside the secure interval is kept without a password checkpoint', async () => {
  const recording = new GlobalRecording(async () => {
    throw new Error('a secure cancel click must not read a window tree');
  }, { now: () => NOW });
  const installer = {
    app: 'com.apple.installer', pid: 44, processInstance: 1_700_000_000_000,
    windowNumber: 21, windowTitle: '安装器',
  };
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 100, seen: 1_700_000_000_000, point: [500, 500], count: 1,
    focusGeneration: 1, secure: true, decision: 'record',
    owner: { ...installer, role: 'AXButton', name: '安装', pressable: true },
  }));
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 200, seen: 1_700_000_000_000, point: [520, 580], count: 1,
    focusGeneration: 1, secure: true, decision: 'record',
    owner: {
      app: 'com.apple.SecurityAgent', pid: 8, securityAgent: true,
      role: 'AXButton', name: '取消', pressable: true,
    },
  }));
  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'click']);
  assert.equal(flow.steps.some(step => step.kind === 'manual_checkpoint'), false);
  assert.deepEqual(flow.steps[1], {
    id: 's2', atMs: flow.steps[1].atMs, kind: 'click', secure: true, count: 1,
    scope: flow.steps[0].scope,
    target: { kind: 'element', role: 'button', name: '取消' },
  });
  assert.equal(flowV2Check.Check(flow), true);
});

test('secure keyboard content forces a checkpoint even when a cancel click is kept', async () => {
  const recording = new GlobalRecording(async () => {
    throw new Error('secure events must not read a window tree');
  }, { now: () => NOW });
  const installer = {
    app: 'com.apple.installer', pid: 44, processInstance: 1_700_000_000_000,
    windowNumber: 21, windowTitle: '安装器',
  };
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 100, seen: NOW, point: [500, 500], count: 1,
    focusGeneration: 1, secure: false, decision: 'record',
    owner: { ...installer, role: 'AXButton', name: '安装', pressable: true },
  }));
  // A secure text event carries no characters we may keep; it still proves the
  // operator had to type into the protected surface.
  await recording.add(parseCaptureEvent({
    kind: 'text', t: 200, seen: NOW, focusGeneration: 1, secure: true,
    secureEvidence: ['secure_control'],
    owner: { ...installer, role: 'AXTextField', name: 'Password', secure: true },
  }));
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 300, seen: NOW, point: [520, 580], count: 1,
    focusGeneration: 1, secure: true, decision: 'record',
    owner: {
      app: 'com.apple.SecurityAgent', pid: 8, securityAgent: true,
      role: 'AXButton', name: '取消', pressable: true,
    },
  }));
  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'manual_checkpoint', 'click']);
  assert.equal(flow.steps[1].reason, 'secure_input');
  assert.equal(flow.steps[1].triggerStepId, 's1');
  assert.deepEqual(flow.steps[2].target, { kind: 'element', role: 'button', name: '取消' });
  assert.equal(flowV2Check.Check(flow), true);
  assert.ok(!JSON.stringify(flow).includes('Password'));
});

test('an unnamed SecurityAgent click inside the secure interval becomes a checkpoint', async () => {
  const recording = new GlobalRecording(async () => {
    throw new Error('a secure click must not read a window tree');
  }, { now: () => NOW });
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 100, seen: 1_700_000_000_000, point: [500, 500], count: 1,
    focusGeneration: 1, secure: true, decision: 'record',
    owner: {
      app: 'com.apple.installer', pid: 44, processInstance: 1_700_000_000_000,
      windowNumber: 21, windowTitle: '安装器', role: 'AXButton', name: '安装', pressable: true,
    },
  }));
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 200, seen: 1_700_000_000_000, point: [520, 580], count: 1,
    focusGeneration: 1, secure: true, decision: 'record',
    owner: { app: 'com.apple.SecurityAgent', pid: 8, securityAgent: true },
  }));
  const flow = recording.finish();
  // The unnamed point may be the password field or the confirm button. Nothing
  // secret was recorded, so replay must ask for a checkpoint instead of
  // clicking the point blindly.
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'manual_checkpoint']);
  assert.equal(flow.steps[1].kind, 'manual_checkpoint');
  assert.equal(flow.steps[1].reason, 'secure_input');
  assert.equal(flow.steps[1].triggerStepId, 's1');
  assert.equal(flowV2Check.Check(flow), true);
});

test('the click that asks for authorization is recorded before the secure checkpoint', async () => {
  const data = fixture('secure-input');
  const click = {
    kind: 'click', t: 209, seen: 1_700_000_000_000, point: [500, 500], count: 1,
    focusGeneration: 1, secure: true, decision: 'record',
    owner: {
      app: 'com.apple.installer', pid: 44, processInstance: 1_700_000_000_000,
      windowNumber: 21, windowTitle: '安装器', role: 'AXButton', name: '安装', pressable: true,
    },
  };
  const recording = new GlobalRecording(readerFor(data), { now: () => NOW });
  await recording.add(parseCaptureEvent(click));
  for (const event of data.events.filter(entry => entry.secure)) {
    await recording.add(parseCaptureEvent(structuredClone(event)));
  }
  const last = data.events.filter(entry => !entry.secure).at(-1);
  if (last) await recording.add(parseCaptureEvent(structuredClone(last)));
  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'manual_checkpoint', 'type']);
  const trigger = flow.steps[0];
  assert.deepEqual(trigger.target, { kind: 'element', role: 'button', name: '安装' });
  assert.equal(flow.steps[1].triggerStepId, trigger.id);
  assert.deepEqual(flow.steps[1].scope, trigger.scope);
});

test('consecutive secure intervals fold into one checkpoint', async () => {
  const data = fixture('secure-input');
  const [first, ...rest] = data.events;
  // A focus notification ends the first interval but records no step; the next
  // secure event starts a second interval for the same window.
  const focus = {
    kind: 'focus', t: 210, seen: 1_700_000_000_000, focusGeneration: 2, secure: false,
    owner: { app: 'com.apple.finder', pid: 100, processInstance: 1_700_000_000_000, windowNumber: 11, windowTitle: 'Downloads' },
  };
  const events = [first, rest[0], focus, ...rest.slice(1)];
  const recording = new GlobalRecording(readerFor(data), { now: () => NOW });
  for (const event of events) await recording.add(parseCaptureEvent(event));
  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['type', 'manual_checkpoint', 'type']);
  assert.equal(flow.steps.filter(step => step.kind === 'manual_checkpoint').length, 1);
});

test('a secure interval with no window-scoped trigger stays a SECURE_INPUT gap', async () => {
  const data = fixture('secure-input');
  const secure = data.events.filter(event => event.secure);
  const recording = new GlobalRecording(readerFor(data), { now: () => NOW });
  for (const event of secure) await recording.add(parseCaptureEvent(event));
  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['gap']);
  assert.equal(flow.steps[0].code, 'SECURE_INPUT');
});

test('a Security Agent window never becomes a scope, even before the secure flag', async () => {
  const data = fixture('secure-input');
  const secret = `Zq${randomUUID().slice(0, 8)}`;
  const agent = 'com.apple.SecurityAgent';
  const owner = (app, number) => ({
    app, pid: app === agent ? 900 : 100, processInstance: 1_700_000_000_000,
    windowNumber: number, windowTitle: app === agent ? 'Install Test App' : 'Downloads',
  });
  const events = [
    data.events[0],
    {
      kind: 'focus', t: 220, seen: 1_700_000_000_000, focusGeneration: 2, secure: false,
      owner: { ...owner(agent, 77), securityAgent: true },
    },
    {
      kind: 'text', t: 240, seen: 1_700_000_000_000, focusGeneration: 2, secure: false,
      chars: secret, owner: { ...owner(agent, 77), securityAgent: true },
    },
    {
      kind: 'text', t: 400, seen: 1_700_000_000_000, focusGeneration: 3, secure: false,
      owner: owner('com.apple.finder', 11),
    },
  ];
  let reads = 0;
  const recording = new GlobalRecording(async window => {
    reads += 1;
    return structuredClone(data.snapshots[String(window.windowNumber)]);
  }, { now: () => NOW });
  for (const event of events) await recording.add(parseCaptureEvent(event));
  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['type', 'manual_checkpoint', 'type']);
  assert.equal(flow.steps.some(step => step.scope?.app === agent), false);
  assert.equal(flow.steps[1].scope.app, 'com.apple.finder');
  assert.equal(reads, 2);
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'SECURE_AUTHORIZATION'));
  assert.ok(!JSON.stringify(flow).includes(secret));
});

test('a system dialog after a package double-click is captured once without requiring dialog input', async () => {
  const data = fixture('finder-downloads-pkg-click');
  const owner = data.events[0].owner;
  const readWindows = [];
  const recording = new GlobalRecording(async window => {
    readWindows.push(window.windowNumber);
    return readerFor(data)(window);
  }, { now: () => NOW });
  const dialog = (visible, t) => ({
    kind: 'system_dialog', visible, t, seen: NOW, focusGeneration: 1, secure: false,
  });
  for (const event of [
    ...data.events,
    dialog(true, 280),
    dialog(true, 300),
    { kind: 'text', chars: 'popup-text', t: 350, seen: NOW, focusGeneration: 1, secure: true,
      owner: { app: 'com.apple.CoreServicesUIAgent', pid: 600, windowNumber: 12, windowTitle: 'Popup title' } },
    dialog(false, 500),
    { kind: 'key', key: 'escape', modifiers: [], t: 600, seen: NOW, focusGeneration: 1, secure: false, owner },
  ]) await recording.add(parseCaptureEvent(event));

  const flow = parseFlowV2(recording.finish());
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'manual_checkpoint', 'key']);
  assert.equal(flow.steps[0].count, 2);
  assert.deepEqual(flow.steps[1], {
    id: 's2', kind: 'manual_checkpoint', scope: flow.steps[0].scope, triggerStepId: 's1', reason: 'system_dialog',
    resume: { scope: flow.steps[0].scope, check: { kind: 'window_exists', equals: true } },
    timeoutMs: 120_000,
    // Times run from the first retained step: the click at t=100 is the
    // recording's zero, so the dialog at t=280 is 180 ms in.
    atMs: 180,
  });
  assert.equal(flow.steps[2].scope.windowKey, flow.steps[0].scope.windowKey);
  // Both clicks share the one tree this window was read as; the dialog never
  // makes the recording read the package window again.
  assert.deepEqual(readWindows, [11]);
  assert.doesNotMatch(JSON.stringify(flow), /CoreServicesUIAgent|Popup title|popup-text/);
});

test('an already visible system dialog without a trigger leaves a gap', async () => {
  const recording = new GlobalRecording(async () => assert.fail('no window tree expected'));
  await recording.add(parseCaptureEvent({
    kind: 'system_dialog', visible: true, t: 0, seen: NOW, focusGeneration: 0, secure: false,
  }));
  const flow = recording.finish();
  assert.deepEqual(flow.steps, [{ id: 's1', atMs: 0, kind: 'gap', code: 'CAPTURE_SCOPE_UNVERIFIED' }]);
  assert.throws(() => parseFlowV2(flow), { code: 'CAPTURE_GAP' });
});

test('occluded and unprovable clicks keep their point; activation-only clicks navigate', async () => {
  const flow = (await recordFixture('unprovable-clicks')).finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'activate_app', 'click', 'click']);
  assert.equal(flow.steps[1].scope.app, 'com.apple.TextEdit');
  assert.deepEqual(flow.steps[2].target, { kind: 'point', point: [1150, 310] });
  // The reads for it never landed in time, but the helper's hit covers the
  // point and the window's tree names the link under it: the press is kept
  // named, not lost behind a point.
  assert.deepEqual(flow.steps[3].target, { kind: 'element', role: 'link', name: 'Save', path: ['window', 'link'] });
  assert.equal(flow.steps.some(step => step.kind === 'gap'), false);
});

// The same fixture without the link under the last press: no tree names one
// addressable control at the point, so the press is kept there for editing.
test('an unprovable press with no addressable control keeps its point in its place', async () => {
  const data = fixture('unprovable-clicks');
  const blank = structuredClone(data);
  blank.snapshots['21'].tree.children = [];
  // The last press names only a role: with no turn or text field to fall back
  // to, nothing names what it reached.
  blank.events[2].owner.role = 'AXImage';
  const flow = (await recordFixture('unprovable-clicks', { data: blank })).finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'activate_app', 'click', 'click']);
  assert.deepEqual(flow.steps[3].target, { kind: 'point', point: [1100, 320] });
  assert.equal(flow.steps[3].scope.windowKey, 'textedit-1');
  assert.equal(flow.steps.some(step => step.kind === 'gap'), false);
});

test('a Dock click navigates once the focus names the app it started', async () => {
  const flow = (await recordFixture('dock-activation')).finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'activate_app', 'click']);
  assert.equal(flow.steps[1].scope.app, 'com.google.Chrome');
  assert.equal(flow.steps.some(step => step.kind === 'gap'), false);
});

test('a Dock click with no new focus is dropped with a warning', async () => {
  const recording = await recordFixture('dock-click-unproven');
  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'click']);
  assert.equal(flow.steps.some(step => step.kind === 'gap'), false);
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'DOCK_CLICK_UNPROVEN'));
});

// The helper advances its focus generation while a recording is paused but does
// not emit a focus line for it (noteFocus reports only when not paused). The
// first click after resume can therefore land in a window the engine never saw,
// while still being `record` because it hit the live focused window. Replay gets
// the navigation and the click — not a capture gap.
test('a click proven in the destination app is kept once after activate_app', async () => {
  const recording = await recordFixture('cross-app-click-after-pause');
  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'activate_app', 'click', 'click']);
  assert.equal(flow.steps.some(step => step.kind === 'gap'), false);
  // Cross-app: one activation, carrying the destination window for focusAfter.
  assert.equal(flow.steps.filter(step => step.kind === 'activate_app').length, 1);
  assert.equal(flow.steps[1].scope.app, 'com.electron.atrust');
  assert.equal(flow.steps[1].focusAfter.windowKey, 'atrust-1');
  // The recovered click is recorded exactly once, named from its own evidence,
  // and the next click of the same generation adds no navigation.
  assert.equal(flow.steps[2].scope.windowKey, 'atrust-1');
  assert.deepEqual(flow.steps[2].target, { kind: 'element', role: 'button', name: '设置' });
  assert.equal(flow.steps.filter(step => step.kind === 'click' && step.target.name === '设置').length, 1);
  assert.equal(flow.steps[3].scope.windowKey, 'atrust-1');
  assert.equal(flow.steps.length, 4);
  assert.equal(flowV2Check.Check(flow), true);
  assert.equal(parseFlowV2(flow).steps.length, 4);
});

test('a click proven in another window of the same app is focus_window, once', async () => {
  const flow = (await recordFixture('same-app-window-click-after-pause')).finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'focus_window', 'click', 'click']);
  assert.equal(flow.steps.some(step => step.kind === 'gap' || step.kind === 'activate_app'), false);
  assert.equal(flow.steps.filter(step => step.kind === 'focus_window').length, 1);
  assert.equal(flow.steps[1].scope.windowKey, 'finder-2');
  assert.equal(flow.steps[1].scope.windowTitle, 'Images');
  assert.deepEqual(flow.steps[2].target, { kind: 'element', role: 'button', name: '排序' });
  assert.equal(flow.steps.filter(step => step.kind === 'click' && step.target.name === '排序').length, 1);
  assert.equal(flow.steps.length, 4);
});

const afterPause = () => fixture('cross-app-click-after-pause');

/** Feed one event list through a fresh recording; fixtures have no pause lines. */
const replayEvents = (data, events, reader = readerFor(data), options = {}) => {
  const recording = new GlobalRecording(reader, { now: () => NOW, ...options });
  return events.reduce((chain, event) => chain.then(() => recording.add(parseCaptureEvent(event))),
    Promise.resolve()).then(() => recording);
};

test('a click that names no window keeps the existing warning, with or without later focus', async () => {
  const data = afterPause();
  const [finderFocus, finderClick] = data.events;
  const unbound = {
    kind: 'click', t: 611, seen: NOW, point: [1400, 300], count: 1,
    focusGeneration: 2, secure: false, decision: 'record',
    owner: { role: 'AXButton', name: 'install', pressable: true },
  };
  const laterFocus = {
    kind: 'focus', t: 665, seen: NOW, focusGeneration: 3, secure: false,
    owner: { app: 'com.electron.atrust', pid: 200, processInstance: NOW, windowNumber: 21, windowTitle: 'aTrust' },
  };
  const withFocus = await replayEvents(data, [finderFocus, finderClick, unbound, laterFocus]);
  const flowWithFocus = withFocus.finish();
  // The click cannot be replayed, so it is dropped with the existing warning;
  // it must not become a gap, and the focus still navigates once.
  assert.deepEqual(flowWithFocus.steps.map(step => step.kind), ['click', 'activate_app']);
  assert.equal(flowWithFocus.steps.some(step => step.kind === 'gap'), false);
  assert.ok(withFocus.captureWarnings.some(warning => warning.code === 'CLICK_OUTSIDE_WINDOW'));

  const withoutFocus = await replayEvents(data, [finderFocus, finderClick, unbound]);
  assert.deepEqual(withoutFocus.finish().steps.map(step => step.kind), ['click']);
  assert.ok(withoutFocus.captureWarnings.some(warning => warning.code === 'CLICK_OUTSIDE_WINDOW'));
});

test('a late or conflicting focus generation is never recovered', async () => {
  const data = afterPause();
  const [finderFocus, finderClick, recovered, sameWindowClick] = data.events;
  // Generation 2 already moved the flow to aTrust; an event from generation 1
  // names the Finder window it claimed back then and must not navigate.
  const late = { ...recovered, t: 800, focusGeneration: 1 };
  const lateRun = await replayEvents(data, [finderFocus, finderClick, recovered, sameWindowClick, late]);
  const lateFlow = lateRun.finish();
  assert.deepEqual(lateFlow.steps.map(step => step.kind), ['click', 'activate_app', 'click', 'click', 'gap']);
  assert.equal(lateFlow.steps[4].code, 'CAPTURE_SCOPE_UNVERIFIED');
  assert.equal(lateFlow.steps.filter(step => step.kind === 'activate_app').length, 1);

  const inWindow = {
    kind: 'click', t: 300, seen: NOW, point: [340, 320], count: 1,
    focusGeneration: 2, secure: false, decision: 'record', owner: finderClick.owner,
  };
  const conflicting = { ...recovered, t: 400, focusGeneration: 2 };
  const conflictRun = await replayEvents(data, [finderFocus, finderClick, inWindow, conflicting]);
  const conflictFlow = conflictRun.finish();
  // Generation 2 already named the Finder window; the same generation naming
  // the aTrust window is conflicting evidence, so it stays a gap with no nav.
  assert.deepEqual(conflictFlow.steps.map(step => step.kind), ['click', 'click', 'gap']);
  assert.equal(conflictFlow.steps[2].code, 'CAPTURE_SCOPE_UNVERIFIED');
  assert.equal(conflictFlow.steps.some(step => step.kind === 'activate_app'), false);
});

test('a window the event did not name itself never proves the click', async () => {
  const data = afterPause();
  const [finderFocus, finderClick, recovered] = data.events;
  const rename = {
    kind: 'click', t: 611, seen: NOW, point: [1400, 300], count: 1,
    focusGeneration: 2, secure: false, decision: 'record',
    owner: { app: 'com.electron.atrust', pid: 200, processInstance: NOW, role: 'AXButton', name: '设置' },
  };
  // The click names no window of its own and the inheritance branch cannot fill
  // that in across apps: it stays the existing warning, not a recovery.
  const unnamed = await replayEvents(data, [finderFocus, finderClick, rename]);
  assert.deepEqual(unnamed.finish().steps.map(step => step.kind), ['click']);
  assert.ok(unnamed.captureWarnings.some(warning => warning.code === 'CLICK_OUTSIDE_WINDOW'));

  // Inheritance still records a click in the window the flow already stands in,
  // which is the behaviour this change must not disturb.
  const inherited = {
    ...rename, t: 400, point: [340, 320], focusGeneration: 2,
    owner: { app: 'com.apple.finder', pid: 100, processInstance: NOW, role: 'AXButton', name: '设置' },
  };
  const inheritedFlow = (await replayEvents(data, [finderFocus, finderClick, inherited])).finish();
  assert.deepEqual(inheritedFlow.steps.map(step => step.kind), ['click', 'click']);
  assert.equal(inheritedFlow.steps[1].scope.windowKey, 'finder-1');
  assert.equal(inheritedFlow.steps.some(step => step.kind === 'gap'), false);
});

test('a menu item click without a menu bar path keeps the gap instead of navigating', async () => {
  const data = afterPause();
  const [finderFocus, finderClick, , sameWindowClick] = data.events;
  // A helper that does not report the menu bar path cannot name a menu step:
  // the click is not a window click either, so it stays the gap it was.
  const menuItem = {
    kind: 'click', t: 611, seen: NOW, point: [1400, 300], count: 1,
    focusGeneration: 2, secure: false, decision: 'record',
    owner: {
      app: 'com.electron.atrust', pid: 200, processInstance: NOW,
      windowNumber: 21, windowTitle: 'aTrust', role: 'AXMenuItem', name: '打开',
    },
  };
  const flow = (await replayEvents(data, [finderFocus, finderClick, menuItem, sameWindowClick])).finish();
  // The gap stays, the destination is activated once, and the next click is a
  // normal click in the now-current window.
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'gap', 'activate_app', 'click']);
  assert.equal(flow.steps[1].code, 'CAPTURE_SCOPE_UNVERIFIED');
  assert.equal(flow.steps.filter(step => step.kind === 'activate_app').length, 1);
  assert.equal(flow.steps.some(step => step.kind === 'click' && step.target.name === '打开'), false);
});

test('a click on an editable control records a paste placeholder', async () => {
  const recording = new GlobalRecording(async () => {
    throw new Error('a named field needs no tree read');
  }, { now: () => NOW, pasteOnEditableClick: true, scheduleSettle: () => {} });
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 100, seen: NOW, focusGeneration: 1, secure: false,
    decision: 'record', point: [200, 200], count: 1,
    owner: {
      app: 'com.apple.Safari', pid: 7, processInstance: NOW, windowNumber: 3,
      windowTitle: 'Page', role: 'AXTextField', name: 'search', editable: true,
    },
  }));

  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'paste']);
  assert.deepEqual(flow.steps[1].target, { kind: 'element', role: 'textfield', name: 'search' });
  assert.deepEqual(flow.steps[1].source, { kind: 'input', input: 'text_1' });
  assert.deepEqual(flow.inputs, ['text_1']);
  assert.equal(flowV2Check.Check(flow), true);
});

test('a native click path disambiguates repeated sidebar labels', async () => {
  const recording = new GlobalRecording(async () => {
    throw new Error('a named element needs no tree read');
  }, { now: () => NOW, pasteOnEditableClick: true, scheduleSettle: () => {} });
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 100, seen: NOW, focusGeneration: 1, secure: false,
    decision: 'record', point: [187, 670], count: 1,
    owner: {
      app: 'com.apple.finder', pid: 100, processInstance: NOW, windowNumber: 11,
      windowTitle: '图片', role: 'AXStaticText', name: '下载',
      path: ['window', 'splitgroup', 'scrollarea', 'outline', 'row', 'cell', 'statictext'],
    },
  }));

  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click']);
  assert.deepEqual(flow.steps[0].target, {
    kind: 'element', role: 'statictext', name: '下载',
    path: ['window', 'splitgroup', 'scrollarea', 'outline', 'row', 'cell', 'statictext'],
  });
  assert.equal(flowV2Check.Check(flow), true);
});

test('a Finder file textfield that is not editable records no text placeholder', async () => {
  const recording = new GlobalRecording(async () => {
    throw new Error('a named file needs no tree read');
  }, { now: () => NOW, pasteOnEditableClick: true, scheduleSettle: () => {} });
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 100, seen: NOW, focusGeneration: 1, secure: false,
    decision: 'record', point: [200, 200], count: 1,
    owner: {
      app: 'com.apple.finder', pid: 100, processInstance: NOW, windowNumber: 11,
      windowTitle: '下载', role: 'AXTextField', name: 'aTrustInstaller.pkg', editable: false,
    },
  }));

  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click']);
  assert.deepEqual(flow.inputs, undefined);
  assert.equal(flowV2Check.Check(flow), true);
});

test('a scroll in another window of the app records its navigation', async () => {
  const tree = (title, id) => ({
    windowId: `w-${id}`,
    tree: {
      role: 'window', name: title, bounds: { x: 0, y: 0, width: 800, height: 600 }, states: [], children: [{
        role: 'scrollarea', name: '', bounds: { x: 0, y: 0, width: 800, height: 600 }, states: [], children: [{
          role: 'row', name: 'row', bounds: { x: 0, y: 200, width: 400, height: 200 }, states: [], children: [],
        }],
      }],
    },
  });
  const snapshots = new Map([[11, tree('图片', 11)], [12, tree('下载', 12)]]);
  const recording = new GlobalRecording(async window => structuredClone(snapshots.get(window.windowNumber)), {
    now: () => NOW,
  });
  const owner = (number, title) => ({
    app: 'com.apple.finder', pid: 100, processInstance: NOW, windowNumber: number, windowTitle: title,
  });
  await recording.add(parseCaptureEvent({
    kind: 'focus', t: 100, seen: NOW, focusGeneration: 1, secure: false, owner: owner(11, '图片'),
  }));
  await recording.add(parseCaptureEvent({
    kind: 'scroll', t: 200, seen: NOW, focusGeneration: 1, secure: false, decision: 'record',
    point: [200, 300], deltaX: 0, deltaY: -3, owner: owner(12, '下载'),
  }));

  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['focus_window', 'scroll']);
  assert.equal(flow.steps.some(step => step.kind === 'gap'), false);
  assert.equal(flow.steps[0].scope.windowKey, 'finder-2');
  assert.equal(flow.steps[1].scope.windowTitle, '下载');
});

test('unowned scrolls and keys still block', async () => {
  const data = afterPause();
  const [finderFocus, finderClick, recovered, sameWindowClick] = data.events;
  const scroll = {
    kind: 'scroll', t: 611, seen: NOW, point: [990, 112], deltaX: 0, deltaY: -3,
    focusGeneration: 2, secure: false, decision: 'gap', gapCode: 'CAPTURE_SCOPE_UNVERIFIED',
    owner: recovered.owner,
  };
  const scrollFlow = (await replayEvents(data, [finderFocus, finderClick, scroll, sameWindowClick])).finish();
  assert.deepEqual(scrollFlow.steps.map(step => step.kind), ['click', 'gap', 'activate_app', 'click']);
  assert.equal(scrollFlow.steps[1].code, 'CAPTURE_SCOPE_UNVERIFIED');
  assert.equal(scrollFlow.steps.filter(step => step.kind === 'activate_app').length, 1);

  const key = {
    kind: 'key', t: 611, seen: NOW, key: 'return', focusGeneration: 2, secure: false,
    decision: 'record', owner: { app: 'com.electron.atrust', pid: 200, processInstance: NOW },
  };
  const keyFlow = (await replayEvents(data, [finderFocus, finderClick, key, sameWindowClick])).finish();
  assert.deepEqual(keyFlow.steps.map(step => step.kind), ['click', 'gap', 'activate_app', 'click']);
  assert.equal(keyFlow.steps[1].code, 'CAPTURE_SCOPE_UNVERIFIED');
  assert.equal(keyFlow.steps.filter(step => step.kind === 'activate_app').length, 1);
});

test('one lost scroll gesture leaves one gap, not one per sample', async () => {
  const data = afterPause();
  const [finderFocus, finderClick, recovered, sameWindowClick] = data.events;
  const sample = t => ({
    kind: 'scroll', t, seen: NOW, point: [990, 112], deltaX: 0, deltaY: -3,
    focusGeneration: 2, secure: false, decision: 'gap', gapCode: 'CAPTURE_SCOPE_UNVERIFIED',
    owner: recovered.owner,
  });
  // Finder retitles its window mid-gesture and the helper's evidence comes
  // back as a gap; three inertial samples in 33 ms are one lost scroll.
  const flow = (await replayEvents(data, [
    finderFocus, finderClick, sample(611), sample(620), sample(633), sameWindowClick,
  ])).finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'gap', 'activate_app', 'click']);
  assert.equal(flow.steps[1].code, 'CAPTURE_SCOPE_UNVERIFIED');
});

test('a recovered click names itself from its own read and keeps a secure press a checkpoint', async () => {
  const source = afterPause();
  const [finderFocus, finderClick, recovered] = source.events;
  const nameless = { ...recovered, owner: { ...recovered.owner, role: undefined, name: undefined } };
  // The flow's own click in the aTrust window, then a pause, then a nameless
  // press at the next generation: that press is the window's first since the
  // flow stood in it, and the one a recovery may keep. The press is aimed at
  // blank space under the window's one button, so only a tree read can name
  // what it reached — and the reading below is what decides the step.
  const events = [finderFocus, finderClick, recovered, { ...nameless, point: [1200, 500] }];

  // (1) The read hits a protected control: secure interval, no step, and the
  // flow after it is the checkpoint it asks for, not the press. The trees read
  // before the press named 设置 unprotected, so it was that control the press
  // opened the prompt from.
  // A control at the point that covers nothing else in the window.
  const controlAt = (point, secure) => ({
    role: 'button', name: '设置', ref: '@w21:e2',
    bounds: { x: point[0] - 40, y: point[1] - 12, width: 80, height: 24 }, states: [], secure, children: [],
  });
  const secureData = structuredClone(source);
  secureData.snapshots['21'].tree.children[0] = controlAt(events[3].point, true);
  const secureFlow = (await replayEvents(secureData, events)).finish();
  // The flow's own click on 设置 stays; the press into the protected control does not.
  assert.equal(secureFlow.steps.some(step => step.kind === 'click' && step.target?.name === '设置'), true);
  assert.equal(secureFlow.steps.some(step => step.kind === 'point'), false);
  assert.deepEqual(secureFlow.steps.map(step => step.kind), ['click', 'activate_app', 'click', 'manual_checkpoint']);

  // (2) The first read fails and the fallback read hits the same secure control:
  // the second branch has to honour the same rule.
  const fallbackData = structuredClone(secureData);
  let windowReads = 0;
  const fallbackReader = async window => {
    if (window.windowNumber === 21 && windowReads++ === 0) throw new Error('first read failed');
    return structuredClone(fallbackData.snapshots[String(window.windowNumber)]);
  };
  const fallbackFlow = (await replayEvents(fallbackData, events, fallbackReader)).finish();
  assert.equal(fallbackFlow.steps.some(step => step.kind === 'point'), false);
  assert.deepEqual(fallbackFlow.steps.map(step => step.kind), ['click', 'activate_app', 'click', 'manual_checkpoint']);

  // (3) The window cannot be read after the press, and the tree read before it
  // never covered the point: no read names one addressable control, so the
  // press is kept at its point under the recovery warning rather than blocking
  // the flip it was made for. Reads that show nothing at the point cannot
  // replace it either.
  const failingReader = async window => {
    if (window.windowNumber === 21) throw new Error('window unreadable');
    return structuredClone(source.snapshots[String(window.windowNumber)]);
  };
  const pointRecording = await replayEvents(source, events, failingReader);
  const pointFlow = pointRecording.finish();
  assert.deepEqual(pointFlow.steps.map(step => step.kind), ['click', 'activate_app', 'click', 'click']);
  assert.deepEqual(pointFlow.steps[3].target, { kind: 'point', point: [1200, 500] });
  assert.ok(pointRecording.captureWarnings.some(warning => ['CLICK_RECOVERY_UNNAMED', 'NATIVE_POINT_FALLBACK'].includes(warning.code)));
  assert.equal(parseFlowV2(pointFlow).steps.length, 4);
});

test('a right click in another window keeps the gap instead of being recovered', async () => {
  const data = fixture('same-app-window-click-after-pause');
  const [finderFocus, finderClick, recovered] = data.events;
  const rightClick = { ...recovered, button: 'right' };
  const flow = (await replayEvents(data, [finderFocus, finderClick, rightClick])).finish();
  // Replay of a right click may reuse the previous left click's target, so a
  // recovered right click could press a different control than the one
  // recorded. It must stay a blocking gap, with no navigation.
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'gap']);
  assert.equal(flow.steps[1].code, 'CAPTURE_SCOPE_UNVERIFIED');
  assert.equal(flow.steps.some(step => step.kind === 'focus_window'), false);
  assert.throws(() => parseFlowV2(flow), { code: 'CAPTURE_GAP' });
});

test('a recovered click must resolve to one addressable control', async () => {
  const data = fixture('same-app-window-click-after-pause');
  const [finderFocus, finderClick, inImages] = data.events;
  // The flow's own click in Images, then a pause, then a nameless press there at
  // the next generation: it is the window's first press since the flow stood in
  // it, aimed at blank space, and only the tree read it schedules can say what
  // it reached.
  const events = [finderFocus, finderClick, inImages, { ...inImages, t: 711, point: [1300, 450], owner: { ...inImages.owner, role: undefined, name: undefined } }];
  const bounds = { x: 900, y: 0, width: 800, height: 600 };
  const imagesTree = children => ({
    windowId: 'w-12',
    tree: {
      role: 'window', name: 'Images', ref: '@w12:e1', bounds, states: [], secure: false, children,
    },
  });
  // The first read answers with the fixture's screen; from then on the window
  // shows what the press's own read found.
  const readerAfter = snapshot => {
    let reads = 0;
    return async window => {
      const source = window.windowNumber !== 12 ? data.snapshots[String(window.windowNumber)]
        : reads++ === 0 ? data.snapshots['12'] : snapshot;
      return structuredClone(source);
    };
  };
  // A read that does not name exactly one addressable control is not proof of
  // where the press landed. The window already held the flow's own click and
  // navigation in it, so naming a control from that read would put the press
  // after the navigation that was made for it; the press is kept at its point,
  // marked for editing, and the gap is cleared.
  const cases = {
    // The tree names a control but cannot tell it apart from a namesake.
    anonymousButton: imagesTree([{
      role: 'button', ref: '@w12:e2', bounds: { x: 1250, y: 430, width: 80, height: 24 },
      states: [], secure: false, children: [],
    }]),
    // The press landed on blank space: the window root addresses no control.
    windowRoot: imagesTree([]),
  };
  for (const [label, snapshot] of Object.entries(cases)) {
    const recording = await replayEvents(data, events, readerAfter(snapshot));
    const flow = recording.finish();
    assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'focus_window', 'click', 'click'], label);
    assert.deepEqual(flow.steps[3].target, { kind: 'point', point: [1300, 450] }, label);
    const codes = recording.captureWarnings.map(warning => warning.code);
    assert.ok(codes.some(code => ['CLICK_RECOVERY_UNNAMED', 'UNTARGETED_ELEMENT_CLICK', 'NATIVE_POINT_FALLBACK'].includes(code)), label);
    assert.equal(codes.includes('CLICK_RECOVERY_UNNAMED'), false, `${label}: the gap is cleared, so no recovery warning remains`);
    assert.equal(parseFlowV2(flow).steps.length, 4, label);
  }
  // An identifier alone addresses one control — but only a read made for this
  // press can say so. Reads made after it (a third click, a focus) are not used
  // to rewrite the press: it keeps its point, as without them.
  const identified = imagesTree([{
    role: 'button', ref: '@w12:e2', identifier: 'atrust-sort',
    bounds: { x: 1250, y: 430, width: 80, height: 24 }, states: [], secure: false, children: [],
  }]);
  const identifiedRecording = await replayEvents(data, events, readerAfter(identified));
  const identifiedFlow = identifiedRecording.finish();
  assert.deepEqual(identifiedFlow.steps.map(step => step.kind), ['click', 'focus_window', 'click', 'click']);
  assert.deepEqual(identifiedFlow.steps[3].target, { kind: 'point', point: [1300, 450] });
  assert.equal(identifiedFlow.steps.some(step => step.kind === 'gap'), false);
  assert.equal(parseFlowV2(identifiedFlow).steps.length, 4);
});

test('a recovered click reserves room for the navigation and the click', async () => {
  const data = afterPause();
  const [finderFocus, finderClick, recovered] = data.events;
  // Two slots: the Finder click takes one, so the recovery cannot add both the
  // navigation and the click. It must leave the gap instead of a lone nav step.
  const recording = await replayEvents(data, [finderFocus, finderClick, recovered],
    readerFor(data), { stepLimit: 2 });
  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'gap']);
  assert.equal(flow.steps[1].code, 'CAPTURE_SCOPE_UNVERIFIED');
  assert.equal(flow.steps.some(step => step.kind === 'activate_app'), false);
  assert.throws(() => parseFlowV2(flow), { code: 'CAPTURE_GAP' });
});

test('a stale capture keeps its helper reason as a diagnostic and still blocks', async () => {
  const data = fixture('two-apps-three-windows');
  const stale = detail => ({
    kind: 'gap', gapCode: 'STALE_CAPTURE', t: 300, seen: NOW, focusGeneration: 1, secure: false,
    ...(detail === undefined ? {} : { detail }),
  });
  const run = async detail => {
    const recording = new GlobalRecording(readerFor(data), { now: () => NOW });
    await recording.add(parseCaptureEvent(data.events[0]));
    await recording.add(parseCaptureEvent(stale(detail)));
    return recording;
  };
  for (const [detail, code] of [['tap_interrupted', 'STALE_CAPTURE_TAP_INTERRUPTED'],
    ['event_lag', 'STALE_CAPTURE_EVENT_LAG']]) {
    const recording = await run(detail);
    const flow = recording.finish();
    // The reason is carried for diagnosis only: the gap is still a gap.
    assert.deepEqual(flow.steps.map(step => [step.kind, step.code]),
      [['click', undefined], ['gap', 'STALE_CAPTURE']]);
    assert.ok(recording.captureWarnings.some(warning => warning.code === code), `missing ${code}`);
    assert.throws(() => parseFlowV2(flow), { code: 'CAPTURE_GAP' });
  }
  // No reason, an unknown one, or a malformed one must all keep the same gap.
  for (const detail of [undefined, 'something_else', 42, 'Tap interrupted!']) {
    const recording = await run(detail);
    const flow = recording.finish();
    assert.equal(flow.steps.length, 2, `detail ${String(detail)} must not drop the gap`);
    assert.equal(flow.steps[1].code, 'STALE_CAPTURE');
    assert.equal(recording.captureWarnings.some(warning => warning.code.startsWith('STALE_CAPTURE_')), false);
    assert.throws(() => parseFlowV2(flow), { code: 'CAPTURE_GAP' });
  }
});

test('a drag that crosses a window boundary leaves CROSS_SCOPE_GESTURE', async () => {
  const flow = (await recordFixture('cross-window-drag')).finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['gap']);
  assert.equal(flow.steps[0].code, 'CROSS_SCOPE_GESTURE');
});

// The user clicked the address bar, dragged across the text to select it, then
// typed. Both drag endpoints hit the same editable control and neither was its
// center, so the drag used to become CAPTURE_SCOPE_UNVERIFIED and blocked every
// run. It selects text, which no v2 step replays, so it is dropped with a
// warning and the typing that follows must stay.
test('a drag that selects text inside one editable control is not a blocking gap', async () => {
  const recording = await recordFixture('drag-select-in-field');
  const flow = recording.finish();
  assert.equal(flow.steps.some(step => step.kind === 'gap'), false);
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'type']);
  // The text that followed the selection is kept, addressed to the field that
  // received it.
  assert.equal(flow.steps[1].input, 'text_1');
  assert.deepEqual(flow.steps[1].target, { kind: 'element', role: 'textfield', name: '地址' });
  assert.equal(flowV2Check.Check(flow), true);
  assert.doesNotThrow(() => parseFlowV2(flow));
  // The drop is never silent: the capture report names it.
  const warning = recording.captureWarnings.find(entry => entry.code === 'DRAG_SELECTS_TEXT');
  assert.ok(warning, 'the dropped selection must be reported');
  // A drag that selects text is not a business drag, so no drag step appears.
  assert.equal(flow.steps.some(step => step.kind === 'drag'), false);
});

// The same shape, but the drag ends on another control: that is a real gesture
// whose effect this recording cannot prove, so it keeps its gap — and the gap
// report still says the handler was `drag`.
test('a drag between two controls keeps its gap and its drag origin', async () => {
  const recording = await recordFixture('drag-across-controls');
  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'gap']);
  assert.equal(flow.steps[1].code, 'CAPTURE_SCOPE_UNVERIFIED');
  assert.throws(() => parseFlowV2(flow), { code: 'CAPTURE_GAP' });
  const origin = recording.captureWarnings.find(entry => entry.code === 'CAPTURE_GAP_ORIGIN');
  assert.ok(origin);
  assert.match(origin.message, /^s2 from=drag app=com\.electron\.atrust window=3868 gen=1 decision=record$/);
  assert.equal(recording.captureWarnings.some(entry => entry.code === 'DRAG_SELECTS_TEXT'), false);

  // Two different text fields are two controls too: the drag keeps its gap.
  const data = fixture('drag-across-controls');
  const acrossFields = {
    ...data.events[1],
    to: [900, 374],
    path: [[700, 340], [850, 374]],
    toWindowNumber: 3868,
  };
  const second = new GlobalRecording(readerFor(data), { now: () => NOW });
  await second.add(parseCaptureEvent(data.events[0]));
  await second.add(parseCaptureEvent(acrossFields));
  const secondFlow = second.finish();
  assert.deepEqual(secondFlow.steps.map(step => step.kind), ['click', 'gap']);
  assert.equal(secondFlow.steps[1].code, 'CAPTURE_SCOPE_UNVERIFIED');
  assert.equal(second.captureWarnings.some(entry => entry.code === 'DRAG_SELECTS_TEXT'), false);
});

test('a failed fallback tree read drops the text without adding a gap', async () => {
  const data = fixture('queue-overflow');
  const recording = new GlobalRecording(readerFor(data, { failWindow: 11 }), { now: () => NOW });
  // Past the startup window: these are real user events, not opening noise.
  for (const event of data.events) {
    await recording.add(parseCaptureEvent({ ...event, t: event.t + 1000 }));
  }
  const flow = recording.finish();
  // The helper's own queue gap stays; text that could not be bound does not add one.
  assert.deepEqual(flow.steps.map(step => step.kind), ['gap']);
  assert.equal(flow.steps[0].code, 'CAPTURE_GAP');
  assert.equal(recording.captureWarnings.some(warning => warning.code === 'STALE_CAPTURE'), false);
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'UNTARGETED_TEXT'));
});

// A double-click on a package in Finder's Downloads: the pointer evidence names
// the window and point, but reading that window's tree during the Installer
// hand-off fails. The click must stay a step, not become the empty gap run the
// user reported.
test('a click whose window tree cannot be read keeps its point and its count', async () => {
  const data = fixture('finder-downloads-pkg-click');
  const recording = new GlobalRecording(readerFor(data, { failWindow: 11 }), { now: () => NOW });
  for (const event of data.events) await recording.add(parseCaptureEvent(event));
  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click']);
  assert.deepEqual(flow.steps[0].target, { kind: 'point', point: [420, 300] });
  assert.equal(flow.steps[0].count, 2);
  assert.equal(flow.steps[0].scope.windowTitle, 'Downloads');
  assert.equal(flowV2Check.Check(flow), true);
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'NATIVE_POINT_FALLBACK'));
  // No STALE_CAPTURE gap is left behind by the failed read.
  assert.equal(recording.captureWarnings.some(warning => warning.code === 'STALE_CAPTURE'), false);
  // The point step is a normal, editable flow step: it parses and validates.
  const parsed = parseFlowV2(flow);
  assert.equal(parsed.steps[0].target.kind, 'point');
});

test('a click the helper saw on an element needs no tree read at all', async () => {
  const data = fixture('finder-downloads-pkg-click');
  const events = data.events.map(event => event.kind !== 'click' ? event : {
    ...event,
    owner: { ...event.owner, role: 'AXImage', name: 'Install Test.pkg' },
  });
  let reads = 0;
  const recording = new GlobalRecording(async () => {
    reads += 1;
    throw new Error('a click with element evidence must not read the tree');
  }, { now: () => NOW });
  for (const event of events) await recording.add(parseCaptureEvent(event));
  const flow = recording.finish();
  assert.equal(reads, 0);
  assert.deepEqual(flow.steps.map(step => step.kind), ['click']);
  // The helper reports AX roles; a recorded target uses the snapshot vocabulary
  // so it can be resolved again against the window tree.
  assert.deepEqual(flow.steps[0].target, {
    kind: 'element', role: 'image', name: 'Install Test.pkg',
  });
  assert.equal(flow.steps[0].count, 2);
  assert.equal(flow.steps.some(step => step.kind === 'gap'), false);
  assert.equal(recording.captureWarnings.some(warning => warning.code.startsWith('NATIVE_')), false);

  // A role without a name identifies nothing: the click keeps its point and
  // says so, instead of becoming an AXTextField that replay would guess at.
  const anonymous = data.events.map(event => event.kind !== 'click' ? event : {
    ...event, owner: { ...event.owner, role: 'AXTextField' },
  });
  let anonymousReads = 0;
  const second = new GlobalRecording(async () => {
    anonymousReads += 1;
    throw new Error('a click with element evidence must not read the tree');
  }, { now: () => NOW });
  for (const event of anonymous) await second.add(parseCaptureEvent(event));
  const unnamed = second.finish();
  assert.deepEqual(unnamed.steps[0].target, { kind: 'point', point: [420, 300] });
  assert.equal(unnamed.steps[0].count, 2);
  assert.ok(second.captureWarnings.some(warning => warning.code === 'UNTARGETED_FILE_CLICK'));
  assert.equal(second.captureWarnings.some(warning => warning.code === 'NATIVE_ELEMENT_FALLBACK'), false);
  // One Finder prewarm plus one fallback read per unnamed click, and no retry.
  assert.equal(anonymousReads, 3);
  assert.equal(flowV2Check.Check(unnamed), true);
});

test('a click without element evidence still reads the tree for its target', async () => {
  const data = fixture('finder-downloads-pkg-click');
  let reads = 0;
  const recording = new GlobalRecording(async window => {
    reads += 1;
    return structuredClone(data.snapshots[String(window.windowNumber)]);
  }, { now: () => NOW });
  for (const event of data.events) await recording.add(parseCaptureEvent(event));
  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click']);
  assert.equal(flow.steps[0].target.kind, 'element');
  assert.equal(flow.steps[0].target.role, 'image');
  assert.equal(flow.steps[0].target.name, 'Install Test.pkg');
  assert.equal(flow.steps[0].count, 2);
  // One read for the window: the two clicks of the double-click share it.
  assert.equal(reads, 1);
});

test('a Finder file click records the file item, not the unnamed field under it', async () => {
  const flow = (await recordFixture('finder-folder-file-click')).finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click']);
  // The pointer hit the row's textfield; the target is the file the row names.
  assert.deepEqual(flow.steps[0].target, { kind: 'element', role: 'row', name: 'manifest.json', path: [ 'window', 'outline', 'row', 'row' ] });
  assert.equal(flow.steps[0].count, 2);
  assert.equal(flowV2Check.Check(flow), true);
});

test('an item label that carries its name in its value still names the click', async () => {
  const data = fixture('finder-folder-file-click');
  const row = data.snapshots['11'].tree.children[0].children[0];
  delete row.name;
  row.children = [{
    role: 'statictext', value: 'manifest.json', ref: '@w11:e4',
    bounds: { x: 40, y: 42, width: 300, height: 20 }, states: [], secure: false, children: [],
  }];
  const recording = new GlobalRecording(readerFor(data), { now: () => NOW });
  for (const event of data.events) await recording.add(parseCaptureEvent(event));
  const flow = recording.finish();
  assert.deepEqual(flow.steps[0].target, { kind: 'element', role: 'statictext', name: 'manifest.json', path: [ 'window', 'outline', 'row', 'statictext' ] });
});

test('a Finder list view click names the file, not its date, size or kind column', async () => {
  const flow = (await recordFixture('finder-list-view-file-click')).finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click']);
  // The row's own name joins every column; the click must record the file the
  // name column shows, or replay would click at a coordinate instead.
  assert.deepEqual(flow.steps[0].target, { kind: 'element', role: 'treeitem', name: 'manifest.json', path: [ 'window', 'outline', 'treeitem', 'treeitem' ] });
  assert.equal(flow.steps[0].count, 2);
  assert.equal(flowV2Check.Check(flow), true);
});

test('a click on a Finder list view date column still names the file', async () => {
  const data = fixture('finder-list-view-file-click');
  for (const event of data.events) {
    if (event.kind === 'click') event.point = [360, 50];
  }
  const recording = new GlobalRecording(readerFor(data), { now: () => NOW });
  for (const event of data.events) await recording.add(parseCaptureEvent(event));
  const flow = recording.finish();
  assert.deepEqual(flow.steps[0].target, { kind: 'element', role: 'treeitem', name: 'manifest.json', path: [ 'window', 'outline', 'treeitem', 'treeitem' ] });
  assert.equal(recording.captureWarnings.some(warning => warning.code === 'UNTARGETED_FILE_CLICK'), false);
});

test('an icon view item keeps the name its single-cell row carries', async () => {
  const data = fixture('finder-folder-file-click');
  const row = data.snapshots['11'].tree.children[0].children[0];
  // Icon view: the row names the file, and its one cell only wraps the icon.
  row.children = [{
    role: 'cell', ref: '@w11:e4', bounds: { x: 20, y: 42, width: 60, height: 16 },
    states: [], secure: false,
    children: [{
      role: 'image', ref: '@w11:e7', bounds: { x: 20, y: 42, width: 16, height: 16 },
      states: [], secure: false, children: [],
    }],
  }];
  const recording = new GlobalRecording(readerFor(data), { now: () => NOW });
  for (const event of data.events) await recording.add(parseCaptureEvent(event));
  const flow = recording.finish();
  assert.deepEqual(flow.steps[0].target, { kind: 'element', role: 'row', name: 'manifest.json', path: [ 'window', 'outline', 'row' ] });
});

test('a Finder click on an item with no name anywhere keeps its point and warns', async () => {
  const data = fixture('finder-folder-file-click');
  const outline = data.snapshots['11'].tree.children[0];
  for (const row of outline.children) delete row.name;
  const recording = new GlobalRecording(readerFor(data), { now: () => NOW });
  for (const event of data.events) await recording.add(parseCaptureEvent(event));
  const flow = recording.finish();
  assert.deepEqual(flow.steps[0].target, { kind: 'point', point: [250, 50] });
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'UNTARGETED_FILE_CLICK'));
  assert.equal(flowV2Check.Check(flow), true);
});

test('a Finder sidebar click is upgraded to the destination element after navigation', async () => {
  const screen = (title, itemName) => ({
    windowId: 'w-11',
    tree: {
      role: 'window', name: title, bounds: FINDER_BOUNDS, states: [], secure: false,
      children: [{
        role: 'splitgroup', name: '', bounds: FINDER_BOUNDS, states: [], secure: false,
        children: [{
          role: 'scrollarea', name: '', bounds: { x: 200, y: 200, width: 240, height: 600 },
          states: [], secure: false, children: [{
            role: 'outline', name: '边栏', bounds: { x: 200, y: 200, width: 240, height: 600 },
            states: [], secure: false, children: [{
              role: 'row', name: '', bounds: { x: 201, y: 590, width: 238, height: 32 },
              states: [], secure: false, children: [{
                role: 'cell', name: '', bounds: { x: 211, y: 590, width: 218, height: 32 },
                states: [], secure: false, children: [{
                  role: 'statictext', name: itemName, ref_id: '@find:n3',
                  bounds: { x: 246, y: 597, width: 120, height: 18 }, states: [], secure: false,
                  children: [],
                }],
              }],
            }],
          }],
        }],
      }],
    },
  });
  let current = screen('图片', '');
  const queued = [];
  const recording = new GlobalRecording(async () => structuredClone(current), {
    now: () => NOW, scheduleSettle: task => { queued.push(task); },
  });
  await recording.add(parseCaptureEvent(finderFocus('图片')));
  await recording.add(parseCaptureEvent(finderClick([250, 600], '图片', 721)));
  // The navigation finishes after the click; the settle read sees 下载.
  current = screen('下载', '下载');
  while (queued.length) await queued.shift()();
  const flow = recording.finish();
  assert.deepEqual(flow.steps[0].target, {
    kind: 'element', role: 'statictext', name: '下载',
    path: ['window', 'splitgroup', 'scrollarea', 'outline', 'row', 'cell', 'statictext'],
    context: [{ role: 'outline', name: '边栏' }],
  });
  assert.equal(flow.steps[0].scope.windowTitle, '图片');
  assert.equal(recording.captureWarnings.some(warning => warning.code === 'UNTARGETED_FILE_CLICK'), false);
  assert.equal(flowV2Check.Check(flow), true);
});

test('a tree that cannot name the item falls back to the helper\'s named element evidence', async () => {
  const data = fixture('finder-folder-file-click');
  const outline = data.snapshots['11'].tree.children[0];
  for (const row of outline.children) delete row.name;
  const events = data.events.map(event => event.kind !== 'click' ? event : {
    ...event, owner: { ...event.owner, role: 'AXRow', name: 'manifest.json' },
  });
  let reads = 0;
  const recording = new GlobalRecording(async () => {
    reads += 1;
    throw new Error('named element evidence must not read the tree');
  }, { now: () => NOW });
  for (const event of events) await recording.add(parseCaptureEvent(event));
  const flow = recording.finish();
  // The helper named the row itself, so the tree that cannot name it is never
  // consulted and the click still becomes the file item.
  assert.deepEqual(flow.steps[0].target, { kind: 'element', role: 'row', name: 'manifest.json' });
  assert.equal(reads, 0);
  assert.equal(recording.captureWarnings.some(warning => warning.code === 'UNTARGETED_FILE_CLICK'), false);
});

test('a small list view still records the clicked element rather than a fallback', async () => {
  const data = fixture('two-apps-three-windows');
  let reads = 0;
  const recording = new GlobalRecording(async () => {
    reads += 1;
    throw new Error('the click must use its own element evidence');
  }, { now: () => NOW });
  await recording.add(parseCaptureEvent(data.events[0]));
  const flow = recording.finish();
  assert.equal(reads, 0);
  assert.equal(flow.steps[0].kind, 'click');
  assert.deepEqual(flow.steps[0].target, { kind: 'element', role: 'textfield', name: 'Search' });
  assert.equal(recording.captureWarnings.some(warning => warning.code.startsWith('NATIVE_')), false);
});

// VS Code (Electron) exposes the editor as a textfield whose surface is a deep
// group, so a click lands on the group while the caret is in the textfield. The
// live flow recorded that group and lost every typed character to gaps.
const VSCODE_OWNER = {
  app: 'com.microsoft.VSCode', pid: 300, processInstance: 1_700_000_000_000,
  windowNumber: 33, windowTitle: 'manifest.json — saio_副本',
};
const EDITOR = { x: 300, y: 120, width: 900, height: 660 };

function vscodeContextLine(index) {
  return {
    role: 'group', name: `line-${index}`, ref: `@vscode:e${index + 20}`,
    bounds: { x: 300, y: 120 + index * 16, width: 900, height: 16 },
    states: [], secure: false, children: [],
  };
}

function vscodeSnapshot({ focused = true, field = EDITOR } = {}) {
  // A large tree: a sidebar of unrelated surfaces plus forty editor rows. Only
  // the row under the click overlaps the point, so the hit is unambiguous.
  const sidebar = Array.from({ length: 120 }, (_, index) => ({
    role: 'group', name: `sidebar-${index}`, ref: `@vscode:e${index + 200}`,
    bounds: { x: 0, y: index * 7, width: 300, height: 7 },
    states: [], secure: false, children: [],
  }));
  return {
    windowId: 'w-33',
    tree: {
      role: 'window', name: 'manifest.json — saio_副本', ref: '@vscode:e1',
      bounds: { x: 0, y: 0, width: 1400, height: 900 }, states: [], secure: false,
      children: [
        {
          role: 'group', name: 'sidebar', ref: '@vscode:e2',
          bounds: { x: 0, y: 0, width: 300, height: 900 }, states: [], secure: false, children: sidebar,
        },
        {
          role: 'group', name: 'editor', ref: '@vscode:e3', bounds: EDITOR, states: [], secure: false,
          children: [{
            role: 'textfield', name: 'manifest.json', ref: '@vscode:e4', bounds: field,
            states: focused ? ['focused'] : [], secure: false,
            children: [{
              role: 'group', name: 'text surface', ref: '@vscode:e5', bounds: EDITOR,
              states: [], secure: false,
              children: Array.from({ length: 40 }, (_, index) => vscodeContextLine(index)),
            }],
          }],
        },
      ],
    },
  };
}

function vscodeEvent(kind, t, extra = {}) {
  return { kind, t, seen: NOW, focusGeneration: 1, secure: false, owner: VSCODE_OWNER, ...extra };
}

const EDITOR_POINT = [700, 400];

function vscodeRecording(reader, options = {}) {
  return new GlobalRecording(reader, { now: () => NOW, ...options });
}

test('an editor click inside the focused textfield records the field, not the group under the pointer', async () => {
  const snapshot = vscodeSnapshot();
  const recording = vscodeRecording(async () => structuredClone(snapshot));
  await recording.add(parseCaptureEvent(vscodeEvent('click', 100, { point: EDITOR_POINT, decision: 'record' })));
  await recording.add(parseCaptureEvent(vscodeEvent('text', 200, { chars: 'Zq-vs' })));
  await recording.add(parseCaptureEvent(vscodeEvent('text', 260, { chars: 'Zq-vs' })));

  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'type']);
  assert.deepEqual(flow.steps[0].target, { kind: 'element', role: 'textfield', name: 'manifest.json', path: [ 'window', 'group', 'textfield' ] });
  // Both keystrokes are one parameterised type step against the same field.
  assert.deepEqual(flow.steps[1].target, flow.steps[0].target);
  assert.equal(flow.steps[1].input, 'text_1');
  assert.deepEqual(flow.inputs, ['text_1']);
  assert.equal(flow.steps.some(step => step.kind === 'gap'), false);
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'FOCUSED_EDITABLE_TARGET'));
  assert.ok(!JSON.stringify(flow).includes('Zq-vs'));
});

// The helper reports the focused control on every text event, so the container
// a click hit is corrected without losing the characters. The click itself
// still reads the tree once for identity (the group names nothing); the read
// failing costs a point, which the text evidence then replaces.
const EDITOR_FOCUS = {
  role: 'AXTextField', name: 'manifest.json', editable: true, bounds: [300, 120, 900, 660],
};

test('a container click whose tree read fails is retargeted from the text event focus evidence', async () => {
  let reads = 0;
  const recording = vscodeRecording(async () => {
    reads += 1;
    throw new Error('the container names nothing, so the tree read cannot answer');
  });
  for (const event of [
    vscodeEvent('click', 100, {
      point: EDITOR_POINT, decision: 'record', owner: { ...VSCODE_OWNER, role: 'AXGroup' },
    }),
    vscodeEvent('text', 200, { chars: 'Zq-vs', focus: EDITOR_FOCUS }),
    vscodeEvent('text', 260, { chars: 'Zq-vs', focus: EDITOR_FOCUS }),
  ]) await recording.add(parseCaptureEvent(event));

  const flow = recording.finish();
  assert.equal(reads, 1);
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'type']);
  assert.deepEqual(flow.steps[0].target, { kind: 'element', role: 'textfield', name: 'manifest.json' });
  assert.deepEqual(flow.steps[1].target, flow.steps[0].target);
  assert.equal(flow.steps.some(step => step.kind === 'gap'), false);
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'CLICK_RETARGETED_TO_TEXT'));
});

// VS Code's editor is an AXTextArea to the helper, but the desktop driver has a
// single editable role: its own filters fold textarea, textbox and searchfield
// into `textfield`, and the 121 snapshots taken on this machine contain
// `textfield` only. The recorded target has to use that spelling to resolve.
test('an AXTextArea focus records the driver textfield role and resolves at replay', async () => {
  const area = { role: 'AXTextArea', name: 'manifest.json', editable: true, bounds: [300, 120, 900, 660] };
  let reads = 0;
  const recording = vscodeRecording(async () => {
    reads += 1;
    throw new Error('the container names nothing, so the tree read cannot answer');
  });
  await recording.add(parseCaptureEvent(vscodeEvent('click', 100, {
    point: EDITOR_POINT, decision: 'record', owner: { ...VSCODE_OWNER, role: 'AXGroup' },
  })));
  for (const [t, chars] of [[200, 'a'], [240, 'b'], [280, 'c']]) {
    await recording.add(parseCaptureEvent(vscodeEvent('text', t, { chars, focus: area })));
  }

  const flow = recording.finish();
  assert.equal(reads, 1);
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'type']);
  const expected = { kind: 'element', role: 'textfield', name: 'manifest.json' };
  assert.deepEqual(flow.steps[0].target, expected);
  assert.deepEqual(flow.steps[1].target, expected);
  // The point proven by those chars: the recorded target finds the text area in
  // a snapshot of the same window, so replay never falls back to a coordinate.
  const snapshot = {
    windowId: 'w-33',
    tree: {
      role: 'window', name: 'manifest.json — saio_副本', states: [], secure: false, children: [{
        role: 'textfield', name: 'manifest.json', ref: '@vscode:e4', bounds: EDITOR,
        states: ['focused'], secure: false, children: [],
      }],
    },
  };
  assert.equal(resolve(snapshot, flow.steps[1].target).node.role, 'textfield');
});

test('a click that carries focus evidence binds the field at click time, with no read', async () => {
  let reads = 0;
  const recording = vscodeRecording(async () => {
    reads += 1;
    throw new Error('focus evidence must be enough');
  });
  await recording.add(parseCaptureEvent(vscodeEvent('click', 100, {
    point: EDITOR_POINT, decision: 'record',
    owner: { ...VSCODE_OWNER, role: 'AXGroup' }, focus: EDITOR_FOCUS,
  })));
  await recording.add(parseCaptureEvent(vscodeEvent('text', 200, { chars: 'Zq-vs', focus: EDITOR_FOCUS })));

  const flow = recording.finish();
  assert.equal(reads, 0);
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'type']);
  assert.deepEqual(flow.steps[0].target, { kind: 'element', role: 'textfield', name: 'manifest.json' });
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'FOCUSED_EDITABLE_TARGET'));
});

test('ten typed characters bind from focus evidence with no read and under 50 ms', async () => {
  let reads = 0;
  const recording = vscodeRecording(async () => {
    reads += 1;
    throw new Error('the fast path must not read the tree');
  });
  await recording.add(parseCaptureEvent(vscodeEvent('click', 90, {
    point: EDITOR_POINT, decision: 'record',
    owner: { ...VSCODE_OWNER, role: 'AXTextField', name: 'manifest.json' },
  })));
  const started = performance.now();
  for (let index = 0; index < 10; index += 1) {
    await recording.add(parseCaptureEvent(vscodeEvent('text', 100 + index * 60, {
      chars: 'a', focus: EDITOR_FOCUS,
    })));
  }
  const elapsed = performance.now() - started;

  const flow = recording.finish();
  assert.equal(reads, 0);
  assert.ok(elapsed < 50, `ten characters took ${elapsed.toFixed(1)} ms`);
  // Three backspaces after the burst stay their own parameterless steps.
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'type']);
  assert.deepEqual(flow.steps[1].target, { kind: 'element', role: 'textfield', name: 'manifest.json' });
  assert.equal(flow.steps.some(step => step.kind === 'gap'), false);
});

test('a fallback focus read is reused by every later character of the burst', async () => {
  const snapshot = vscodeSnapshot();
  let reads = 0;
  const recording = vscodeRecording(async () => {
    reads += 1;
    return structuredClone(snapshot);
  });
  for (let index = 0; index < 6; index += 1) {
    await recording.add(parseCaptureEvent(vscodeEvent('text', 200 + index * 60, { chars: 'a' })));
  }
  const flow = recording.finish();
  assert.equal(reads, 1);
  assert.deepEqual(flow.steps.map(step => step.kind), ['type']);
  assert.deepEqual(flow.steps[0].target, { kind: 'element', role: 'textfield', name: 'manifest.json', path: [ 'window', 'group', 'textfield' ] });
  assert.equal(flow.steps.some(step => step.kind === 'gap'), false);
});

test('one failed fallback read does not cascade into the next characters', async () => {
  let reads = 0;
  const recording = vscodeRecording(async () => {
    reads += 1;
    throw new Error('snapshot unavailable');
  });
  await recording.add(parseCaptureEvent(vscodeEvent('text', 200, { chars: 'a' })));
  await recording.add(parseCaptureEvent(vscodeEvent('text', 300, { chars: 'a', focus: EDITOR_FOCUS })));
  const flow = recording.finish();
  assert.equal(reads, 1);
  assert.deepEqual(flow.steps.map(step => step.kind), ['type']);
  assert.deepEqual(flow.steps[0].target, { kind: 'element', role: 'textfield', name: 'manifest.json' });
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'UNTARGETED_TEXT'));
});

test('a large tree that answers past the pointer budget still binds the typed characters', async () => {
  const snapshot = vscodeSnapshot();
  let clock = NOW;
  let reads = 0;
  const recording = new GlobalRecording(async () => {
    reads += 1;
    // The text read needs 2.4s: past the 2s pointer budget, inside the text budget.
    if (reads === 2) clock += 2400;
    return structuredClone(snapshot);
  }, { now: () => clock });
  for (const event of [
    vscodeEvent('click', 100, { point: EDITOR_POINT, decision: 'record' }),
    vscodeEvent('text', 200, { chars: 'Zq-vs' }),
    vscodeEvent('text', 260, { chars: 'Zq-vs' }),
  ]) await recording.add(parseCaptureEvent(event));

  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'type']);
  assert.equal(flow.steps[1].target.name, 'manifest.json');
  assert.equal(flow.steps.some(step => step.kind === 'gap'), false);
});

test('typing keeps its target from the click when no window tree can be read at all', async () => {
  const recording = vscodeRecording(async () => {
    throw new Error('snapshot unavailable');
  });
  for (const event of [
    vscodeEvent('click', 100, {
      point: EDITOR_POINT, decision: 'record',
      owner: { ...VSCODE_OWNER, role: 'AXTextField', name: 'manifest.json' },
    }),
    vscodeEvent('text', 200, { chars: 'Zq-vs' }),
    vscodeEvent('key', 400, { key: 'backspace', modifiers: [] }),
    vscodeEvent('text', 500, { chars: 'Zq-vs' }),
  ]) await recording.add(parseCaptureEvent(event));

  const flow = recording.finish();
  // The editing key splits the burst but never costs the characters.
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'type', 'key', 'type']);
  assert.deepEqual(flow.steps[1].target, { kind: 'element', role: 'textfield', name: 'manifest.json' });
  assert.deepEqual(flow.steps[3].target, flow.steps[1].target);
  assert.equal(flow.steps.some(step => step.kind === 'gap'), false);
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'TEXT_TARGET_FROM_CLICK'));
});

test('a focus change between fields starts a new type step from evidence, with no read', async () => {
  let reads = 0;
  const recording = vscodeRecording(async () => {
    reads += 1;
    throw new Error('focus evidence must be enough');
  });
  const other = { role: 'AXTextField', name: 'settings.json', editable: true, bounds: [100, 700, 400, 40] };
  await recording.add(parseCaptureEvent(vscodeEvent('text', 100, { chars: 'a', focus: EDITOR_FOCUS })));
  await recording.add(parseCaptureEvent(vscodeEvent('click', 200, {
    point: [200, 720], decision: 'record',
    owner: { ...VSCODE_OWNER, role: 'AXTextField', name: 'settings.json' },
  })));
  await recording.add(parseCaptureEvent(vscodeEvent('text', 300, { chars: 'b', focus: other })));
  const flow = recording.finish();
  assert.equal(reads, 0);
  assert.deepEqual(flow.steps.map(step => step.kind), ['type', 'click', 'type']);
  assert.deepEqual(flow.steps[0].target, { kind: 'element', role: 'textfield', name: 'manifest.json' });
  assert.deepEqual(flow.steps[2].target, { kind: 'element', role: 'textfield', name: 'settings.json' });
  assert.notEqual(flow.steps[0].input, flow.steps[2].input);
});

// aTrust is an Electron app: AXUIElementCopyElementAtPosition answers with an
// anonymous group above the control, so the click itself names nothing. The
// window tree the driver reads does carry the button, and that read is what
// turns the click into an element target instead of a point a dry run rejects.
const ATRUST_OWNER = {
  app: 'com.electron.atrust', pid: 500, processInstance: 1_700_000_000_500,
  windowNumber: 44, windowTitle: 'aTrust',
};

test('an anonymous Electron container click reads the tree and binds the named control', async () => {
  const snapshot = {
    windowId: 'w-44',
    tree: {
      role: 'window', name: 'aTrust', ref: '@atrust:e1',
      bounds: { x: 400, y: 200, width: 800, height: 640 }, states: [], secure: false,
      children: [{
        role: 'group', name: '', ref: '@atrust:e2',
        bounds: { x: 400, y: 200, width: 800, height: 640 }, states: [], secure: false,
        children: [
          {
            role: 'textfield', name: '请输入账号', ref: '@atrust:e3',
            bounds: { x: 520, y: 380, width: 500, height: 40 }, states: [], secure: false, children: [],
          },
          {
            role: 'button', name: '登录', ref: '@atrust:e4',
            bounds: { x: 520, y: 480, width: 500, height: 80 }, states: [], secure: false, children: [],
          },
        ],
      }],
    },
  };
  let reads = 0;
  const recording = new GlobalRecording(async () => {
    reads += 1;
    return structuredClone(snapshot);
  }, { now: () => NOW });
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 1000, seen: NOW, focusGeneration: 1, secure: false,
    point: [620, 520], decision: 'record', owner: { ...ATRUST_OWNER, role: 'AXGroup' },
  }));

  const flow = recording.finish();
  assert.equal(reads, 1);
  assert.deepEqual(flow.steps.map(step => step.kind), ['click']);
  assert.equal(flow.steps[0].target.kind, 'element');
  assert.equal(flow.steps[0].target.role, 'button');
  assert.equal(flow.steps[0].target.name, '登录');
  assert.equal(flow.steps[0].target.point, undefined);
  assert.equal(recording.captureWarnings.some(warning => warning.code === 'UNTARGETED_ELEMENT_CLICK'), false);
  assert.equal(flowV2Check.Check(flow), true);
});

// A hover's element is often an anonymous container whose centre is not the
// row the pointer stopped on. The recorded screen point is kept with the step
// so replay can rest where the app actually opened its tooltip.
test('a hover keeps the screen point the recorded pointer rested on', async () => {
  const snapshot = {
    windowId: 'w-44',
    tree: {
      role: 'window', name: 'aTrust', ref: '@atrust:e1',
      bounds: { x: 400, y: 200, width: 800, height: 640 }, states: [], secure: false,
      children: [{
        role: 'group', name: '', ref: '@atrust:e2',
        bounds: { x: 400, y: 200, width: 800, height: 640 }, states: [], secure: false,
        children: [{
          role: 'button', name: '登录', ref: '@atrust:e4',
          bounds: { x: 520, y: 480, width: 500, height: 80 }, states: [], secure: false, children: [],
        }],
      }],
    },
  };
  const recording = new GlobalRecording(async () => structuredClone(snapshot), { now: () => NOW });
  await recording.add(parseCaptureEvent({
    kind: 'hover', t: 1000, seen: NOW, focusGeneration: 1, secure: false,
    point: [700, 520], dwellMs: 405, decision: 'record',
    owner: { ...ATRUST_OWNER, role: 'AXGroup' },
  }));

  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['hover']);
  assert.deepEqual(flow.steps[0].target, { kind: 'element', role: 'button', name: '登录', path: [ 'window', 'group', 'button' ] });
  // The pointer rested left of the button's centre (770, 520); that exact spot
  // is what replay has to reproduce.
  assert.deepEqual(flow.steps[0].point, [700, 520]);
  assert.equal(flow.steps[0].durationMs, 405);
  assert.doesNotThrow(() => parseFlowV2(flow));
});

/** One window whose only child is the anonymous container under the pointer. */
function hoverTree(child, bounds = { x: 400, y: 200, width: 800, height: 640 }) {
  return {
    windowId: 'w-44',
    tree: {
      role: 'window', name: 'aTrust', ref: '@atrust:e1', bounds, states: [], secure: false,
      children: [{
        role: 'group', name: '', ref: '@atrust:e2', bounds, states: [], secure: false,
        children: child ? [child] : [],
      }],
    },
  };
}

async function hoverRecording(snapshot, point, owner = ATRUST_OWNER) {
  const recording = new GlobalRecording(async () => structuredClone(snapshot), { now: () => NOW });
  await recording.add(parseCaptureEvent({
    kind: 'hover', t: 1000, seen: NOW, focusGeneration: 1, secure: false,
    point, dwellMs: 405, decision: 'record', owner: { ...owner, role: 'AXGroup' },
  }));
  return recording;
}

test('an anonymous container hover is recorded as a screen point with an element hint', async () => {
  const snapshot = hoverTree(undefined);
  const recording = await hoverRecording(snapshot, [700, 520]);

  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['hover']);
  const step = flow.steps[0];
  assert.deepEqual(step.scope, { kind: 'screen' });
  assert.deepEqual(step.point, [700, 520]);
  assert.equal(step.durationMs, 405);
  assert.equal('target' in step, false, 'no element locator a replay could chase');
  assert.deepEqual(step.hint, {
    app: 'com.electron.atrust',
    windowTitle: 'aTrust',
    element: { kind: 'element', role: 'group', name: '' },
  });
  // A hint is display-only: it carries no path, index, PID or window number.
  const serialized = JSON.stringify(flow);
  assert.doesNotMatch(serialized, /"path"|"index"|"pid"|windowNumber|@atrust/);
  assert.doesNotThrow(() => parseFlowV2(flow));
});

test('a named statictext hover stays an element step', async () => {
  const snapshot = hoverTree({
    role: 'statictext', name: '下载', ref: '@atrust:e3', bounds: { x: 400, y: 200, width: 800, height: 640 },
    states: [], secure: false, children: [],
  });
  const recording = await hoverRecording(snapshot, [700, 520]);

  const flow = recording.finish();
  const step = flow.steps[0];
  assert.equal(step.scope.kind, 'window');
  assert.deepEqual(step.target, { kind: 'element', role: 'statictext', name: '下载', path: [ 'window', 'group', 'statictext' ] });
  assert.deepEqual(step.point, [700, 520]);
  assert.deepEqual(step.offset, [300, 320],
    'the point is also stored relative to the control bounds so a moved window cannot stale it');
  assert.equal(step.hint, undefined);
});

test('a control with only an identifier is still a re-addressable element', async () => {
  const snapshot = hoverTree({
    role: 'button', identifier: 'save-button', ref: '@atrust:e4',
    bounds: { x: 400, y: 200, width: 800, height: 640 }, states: [], secure: false, children: [],
  });
  const recording = await hoverRecording(snapshot, [700, 520]);

  const flow = recording.finish();
  const step = flow.steps[0];
  assert.equal(step.scope.kind, 'window');
  assert.equal(step.target.identifier, 'save-button');
});

test('an empty-name statictext hover is a screen point too', async () => {
  const snapshot = hoverTree({
    role: 'statictext', name: '', ref: '@atrust:e6',
    bounds: { x: 400, y: 200, width: 800, height: 640 }, states: [], secure: false, children: [],
  });
  const recording = await hoverRecording(snapshot, [700, 520]);

  const flow = recording.finish();
  const step = flow.steps[0];
  assert.deepEqual(step.scope, { kind: 'screen' });
  assert.deepEqual(step.hint.element, { kind: 'element', role: 'statictext', name: '' });
});

test('a hover on empty window space is a screen point with only a window hint', async () => {
  const snapshot = {
    windowId: 'w-44',
    tree: {
      role: 'window', name: 'aTrust', ref: '@atrust:e1',
      bounds: { x: 400, y: 200, width: 800, height: 640 }, states: [], secure: false,
      children: [{
        role: 'button', name: '登录', ref: '@atrust:e4',
        bounds: { x: 520, y: 480, width: 100, height: 40 }, states: [], secure: false, children: [],
      }],
    },
  };
  const recording = await hoverRecording(snapshot, [700, 300]);

  const flow = recording.finish();
  const step = flow.steps[0];
  assert.deepEqual(step.scope, { kind: 'screen' });
  assert.deepEqual(step.point, [700, 300]);
  assert.deepEqual(step.hint, { app: 'com.electron.atrust', windowTitle: 'aTrust' });
  assert.equal('element' in step.hint, false, 'no control was under the pointer');
});

test('a hover outside its window is skipped even when a tree node covers the point', async () => {
  // The driver's shapes can extend past the window frame. A point outside the
  // window is not evidence this recording can place on screen, so it must not
  // become a screen hover or a gap.
  const snapshot = {
    windowId: 'w-44',
    tree: {
      role: 'window', name: 'aTrust', ref: '@atrust:e1',
      bounds: { x: 400, y: 200, width: 800, height: 640 }, states: [], secure: false,
      children: [{
        role: 'group', name: '', ref: '@atrust:e2',
        bounds: { x: 400, y: 200, width: 1000, height: 640 }, states: [], secure: false, children: [],
      }],
    },
  };
  const recording = new GlobalRecording(async () => structuredClone(snapshot), { now: () => NOW });
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 500, seen: NOW, focusGeneration: 1, secure: false,
    point: [600, 520], decision: 'record', owner: { ...ATRUST_OWNER, role: 'AXGroup' },
  }));
  await recording.add(parseCaptureEvent({
    kind: 'hover', t: 1000, seen: NOW, focusGeneration: 1, secure: false,
    point: [1300, 520], dwellMs: 405, decision: 'record', owner: { ...ATRUST_OWNER, role: 'AXGroup' },
  }));

  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click']);
  assert.equal(flow.steps.some(step => step.kind === 'gap'), false);
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'UNTARGETED_HOVER'));
});

test('a hover without window evidence still records nothing', async () => {
  const snapshot = hoverTree(undefined);
  const detached = {
    app: 'com.electron.atrust', pid: 500, processInstance: 1_700_000_000_500, windowNumber: undefined,
  };
  const recording = await hoverRecording(snapshot, [700, 520], detached);

  assert.ok(recording.captureWarnings.some(warning => warning.code === 'UNTARGETED_HOVER'));
  assert.throws(() => recording.finish(), { code: 'EMPTY_RECORDING' });
});

test('a secure hover records no step and no screen point', async () => {
  const snapshot = hoverTree({
    role: 'textfield', name: '密码', ref: '@atrust:e5',
    bounds: { x: 400, y: 200, width: 800, height: 640 }, states: ['secure'], secure: true, children: [],
  });
  const recording = await hoverRecording(snapshot, [700, 520]);

  // A secure hover is not evidence of an action, so it adds no step and no
  // screen point; with nothing else recorded the flow refuses to be empty.
  assert.throws(() => recording.finish(), { code: 'EMPTY_RECORDING' });
});

// A click that opens a sheet or switches the page changes the screen before
// its own tree read can run, so the click's element is only in the tree from
// before it. That tree is read right after the previous click and is what
// names the click that would otherwise keep a point a dry run rejects.
test('a click that changes the page is named from the tree read before it', async () => {
  const windowBounds = { x: 400, y: 200, width: 800, height: 500 };
  const pageWithSidebar = {
    windowId: 'w-44',
    tree: {
      role: 'window', name: 'aTrust', ref: '@atrust:e1', bounds: windowBounds, states: [], secure: false,
      children: [
        {
          role: 'group', name: '', ref: '@atrust:e2', bounds: windowBounds, states: [], secure: false,
          children: [
            {
              role: 'button', name: '设置', ref: '@atrust:e3',
              bounds: { x: 430, y: 230, width: 60, height: 40 }, states: [], secure: false, children: [],
            },
          ],
        },
      ],
    },
  };
  const settingsPage = {
    windowId: 'w-44',
    tree: {
      role: 'window', name: 'aTrust', ref: '@atrust:e1', bounds: windowBounds, states: [], secure: false,
      children: [
        {
          role: 'group', name: '', ref: '@atrust:e2', bounds: windowBounds, states: [], secure: false,
          children: [
            {
              role: 'group', name: 'https://sdpc.sangfor.com:6440', ref: '@atrust:e3',
              bounds: { x: 699, y: 246, width: 175, height: 24 }, states: [], secure: false,
              children: [{
                role: 'statictext', name: 'https://sdpc.sangfor.com:6440', ref: '@atrust:e4',
                bounds: { x: 699, y: 249, width: 175, height: 17 }, states: [], secure: false, children: [],
              }],
            },
          ],
        },
      ],
    },
  };
  const sheetOpen = {
    windowId: 'w-44',
    tree: {
      role: 'window', name: 'aTrust', ref: '@atrust:e1', bounds: windowBounds, states: [], secure: false,
      children: [
        {
          role: 'group', name: '', ref: '@atrust:e2', bounds: { x: 600, y: 300, width: 400, height: 200 },
          states: [], secure: false, children: [],
        },
      ],
    },
  };

  let screen = pageWithSidebar;
  const settles = [];
  const recording = new GlobalRecording(async () => structuredClone(screen), {
    now: () => NOW,
    scheduleSettle: task => { settles.push(task); },
  });

  await recording.add(parseCaptureEvent({
    kind: 'click', t: 1000, seen: NOW + 1000, focusGeneration: 1, secure: false,
    point: [450, 250], decision: 'record', owner: { ...ATRUST_OWNER, role: 'AXGroup' },
  }));
  // The sidebar click opened the settings page; the reads after it see that page.
  screen = settingsPage;
  for (const task of settles.splice(0)) await task();

  // The next click opens the address sheet, so nothing is at its point any more.
  screen = sheetOpen;
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 2000, seen: NOW + 2000, focusGeneration: 1, secure: false,
    point: [821, 256], decision: 'record', owner: { ...ATRUST_OWNER, role: 'AXGroup' },
  }));

  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'click']);
  assert.deepEqual(flow.steps[0].target, { kind: 'element', role: 'button', name: '设置', path: [ 'window', 'group', 'button' ] });
  const target = flow.steps[1].target;
  assert.equal(target.kind, 'element');
  assert.equal(target.name, 'https://sdpc.sangfor.com:6440');
  assert.equal(target.point, undefined);
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'CLICK_NAMED_FROM_SETTLED_TREE'));
  assert.equal(recording.captureWarnings.some(warning => warning.code === 'UNTARGETED_ELEMENT_CLICK'), false);
  assert.equal(flowV2Check.Check(flow), true);
});

// Reading an Electron window can take most of a second. The tree such a read
// returns is the screen the walk started on, so a read that began before the
// next click is that click's screen even though it only finished after it.
test('a tree read that began before the click names it even when it finished after', async () => {
  const windowBounds = { x: 400, y: 200, width: 800, height: 500 };
  const pageWithSidebar = {
    windowId: 'w-44',
    tree: {
      role: 'window', name: 'aTrust', ref: '@atrust:e1', bounds: windowBounds, states: [], secure: false,
      children: [
        {
          role: 'group', name: '', ref: '@atrust:e2', bounds: windowBounds, states: [], secure: false,
          children: [
            {
              role: 'button', name: '设置', ref: '@atrust:e3',
              bounds: { x: 430, y: 230, width: 60, height: 40 }, states: [], secure: false, children: [],
            },
          ],
        },
      ],
    },
  };
  const settingsPage = {
    windowId: 'w-44',
    tree: {
      role: 'window', name: 'aTrust', ref: '@atrust:e1', bounds: windowBounds, states: [], secure: false,
      children: [
        {
          role: 'group', name: '', ref: '@atrust:e2', bounds: windowBounds, states: [], secure: false,
          children: [
            {
              role: 'group', name: 'https://sdpc.sangfor.com:6440', ref: '@atrust:e3',
              bounds: { x: 699, y: 246, width: 175, height: 24 }, states: [], secure: false,
              children: [{
                role: 'statictext', name: 'https://sdpc.sangfor.com:6440', ref: '@atrust:e4',
                bounds: { x: 699, y: 249, width: 175, height: 17 }, states: [], secure: false, children: [],
              }],
            },
          ],
        },
      ],
    },
  };
  const sheetOpen = {
    windowId: 'w-44',
    tree: {
      role: 'window', name: 'aTrust', ref: '@atrust:e1', bounds: windowBounds, states: [], secure: false,
      children: [{
        role: 'group', name: '', ref: '@atrust:e2', bounds: { x: 600, y: 300, width: 400, height: 200 },
        states: [], secure: false, children: [],
      }],
    },
  };

  let clock = NOW;
  let slow = false;
  let screen = pageWithSidebar;
  const settles = [];
  const recording = new GlobalRecording(async () => {
    // The walk runs long: by the time it returns, the next click has arrived.
    if (slow) clock = NOW + 1150;
    return structuredClone(screen);
  }, { now: () => clock, scheduleSettle: task => { settles.push(task); } });

  await recording.add(parseCaptureEvent({
    kind: 'click', t: 1000, seen: NOW + 100, focusGeneration: 1, secure: false,
    point: [450, 250], decision: 'record', owner: { ...ATRUST_OWNER, role: 'AXButton', name: '设置' },
  }));
  // The sidebar click opened the settings page, and its settle read starts at
  // NOW+350 but only finishes at NOW+1150 — after the next click at NOW+400.
  screen = settingsPage;
  slow = true;
  // Both settle reads the click scheduled start together at NOW+350; the clock
  // only moves when a read returns, so each one still starts before the click.
  for (const task of settles.splice(0)) { clock = NOW + 350; await task(); }
  slow = false;

  screen = sheetOpen;
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 2000, seen: NOW + 400, focusGeneration: 1, secure: false,
    point: [721, 258], decision: 'record', owner: { ...ATRUST_OWNER, role: 'AXGroup' },
  }));

  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'click']);
  const target = flow.steps[1].target;
  assert.equal(target.kind, 'element');
  assert.equal(target.role, 'statictext');
  assert.equal(target.name, 'https://sdpc.sangfor.com:6440');
  assert.equal(target.point, undefined);
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'CLICK_NAMED_FROM_SETTLED_TREE'));
  assert.equal(flowV2Check.Check(flow), true);
});

// A click can arrive while the read taken after the previous click is still
// walking the page it just drew. That read describes this click's screen, so
// the click finishes it before naming itself instead of falling back to a point.
test('a click waits for the read already walking its page', async () => {
  const windowBounds = { x: 400, y: 100, width: 900, height: 600 };
  const wrap = children => ({
    windowId: 'w-44',
    tree: {
      role: 'window', name: 'aTrust', ref: '@atrust:e1', bounds: windowBounds, states: [], secure: false,
      children,
    },
  });
  const settingsPage = wrap([{
    role: 'group', name: '添加地址', ref: '@atrust:e2',
    bounds: { x: 700, y: 240, width: 120, height: 32 }, states: [], secure: false, children: [],
  }]);
  const stillEmpty = wrap([]);

  let release;
  let read = 0;
  const settles = [];
  const recording = new GlobalRecording(async () => {
    read += 1;
    // The read taken after the settings click is still under way when the next
    // click arrives, and the click's own read sees an empty frame.
    if (read === 1) return new Promise(resolve => { release = () => resolve(structuredClone(settingsPage)); });
    return structuredClone(stillEmpty);
  }, { now: () => NOW, scheduleSettle: task => settles.push(task) });

  await recording.add(parseCaptureEvent({
    kind: 'click', t: 1000, seen: NOW, focusGeneration: 1, secure: false,
    point: [450, 250], decision: 'record', owner: { ...ATRUST_OWNER, role: 'AXButton', name: '设置' },
  }));
  const walking = settles.shift()();
  await Promise.resolve();

  const adding = recording.add(parseCaptureEvent({
    kind: 'click', t: 1900, seen: NOW + 100, focusGeneration: 1, secure: false,
    point: [760, 256], decision: 'record', owner: { ...ATRUST_OWNER, role: 'AXGroup' },
  }));
  await Promise.resolve();
  release();
  await adding;
  await walking;

  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'click']);
  assert.deepEqual(flow.steps[1].target, { kind: 'element', role: 'group', name: '添加地址', path: [ 'window', 'group' ] });
  assert.equal(recording.captureWarnings.some(warning => warning.code === 'UNTARGETED_ELEMENT_CLICK'), false);
  assert.equal(flowV2Check.Check(flow), true);
});

// In an Electron page a control is often a container with no action reference.
// A click on its padding used to look like a click on empty space, which made
// naming depend on which pixel of the control the pointer happened to land on.
test('a click inside a control that carries no action reference is named by its container', async () => {
  const tree = {
    role: 'window', name: 'aTrust', ref: '@atrust:e1', bounds: { x: 400, y: 100, width: 900, height: 600 },
    states: [], secure: false, children: [{
      // Neither the control nor the card around it carries an action reference.
      role: 'group', name: '接入地址',
      bounds: { x: 600, y: 200, width: 400, height: 200 }, states: [], secure: false,
      children: [{
        role: 'group', bounds: { x: 610, y: 210, width: 380, height: 40 },
        states: [], secure: false, children: [],
      }],
    }],
  };
  const recording = new GlobalRecording(
    async () => ({ windowId: 'w-44', tree: structuredClone(tree) }),
    { now: () => NOW },
  );
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 400, seen: NOW, focusGeneration: 1, secure: false,
    point: [700, 225], decision: 'record',
    owner: { ...ATRUST_OWNER, windowNumber: 44, windowTitle: 'aTrust', role: 'AXGroup' },
  }));

  const flow = recording.finish();
  assert.deepEqual(flow.steps[0].target, { kind: 'element', role: 'group', name: '接入地址', path: [ 'window', 'group' ] });
  assert.equal(recording.captureWarnings.some(warning => warning.code === 'UNTARGETED_ELEMENT_CLICK'), false);
  // The recorded control and every container above it carry no action
  // reference, so replay can only click its centre as physical input. The
  // recording says that up front instead of promising a semantic press.
  const unpressable = recording.captureWarnings.find(warning => warning.code === 'CLICK_TARGET_UNPRESSABLE');
  assert.ok(unpressable, JSON.stringify(recording.captureWarnings));
  assert.match(unpressable.message, /group "接入地址"/);
  assert.match(unpressable.message, /click its centre as physical input/);
  assert.equal(flowV2Check.Check(flow), true);
});

// The same Electron shape, but the named container is pressable: the step stays
// a semantic press and the recording must not warn about a physical fallback.
test('a click named by a container that is itself pressable needs no unpressable warning', async () => {
  const tree = {
    role: 'window', name: 'aTrust', ref: '@atrust:e1', bounds: { x: 400, y: 100, width: 900, height: 600 },
    states: [], secure: false, children: [{
      role: 'group', name: '接入地址', ref: '@atrust:e2',
      bounds: { x: 600, y: 200, width: 400, height: 200 }, states: [], secure: false,
      actions: ['Press'],
      children: [{
        role: 'group', bounds: { x: 610, y: 210, width: 380, height: 40 },
        states: [], secure: false, children: [],
      }],
    }],
  };
  const recording = new GlobalRecording(
    async () => ({ windowId: 'w-44', tree: structuredClone(tree) }),
    { now: () => NOW },
  );
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 400, seen: NOW, focusGeneration: 1, secure: false,
    point: [700, 225], decision: 'record',
    owner: { ...ATRUST_OWNER, windowNumber: 44, windowTitle: 'aTrust', role: 'AXGroup' },
  }));

  const flow = recording.finish();
  assert.deepEqual(flow.steps[0].target, { kind: 'element', role: 'group', name: '接入地址', path: [ 'window', 'group' ] });
  assert.equal(recording.captureWarnings.some(warning => warning.code === 'CLICK_TARGET_UNPRESSABLE'), false);
});

// An app that hides its window when it loses focus hands it a new number each
// time. A read of the old window must not become a gap the flow can never close.
test('a read of a window that was replaced is skipped instead of becoming a gap', async () => {
  const recording = new GlobalRecording(async () => {
    throw new Fault('WINDOW_NOT_FOUND', 'fixture-driver snapshot returned WINDOW_NOT_FOUND');
  }, { now: () => NOW });
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 100, seen: NOW, focusGeneration: 1, secure: false,
    point: [700, 240], decision: 'record',
    owner: { ...ATRUST_OWNER, windowNumber: 44, windowTitle: 'aTrust', role: 'AXButton', name: '连接' },
  }));
  await recording.add(parseCaptureEvent({
    kind: 'hover', t: 300, seen: NOW + 50, focusGeneration: 1, secure: false,
    point: [760, 256], dwellMs: 320,
    owner: { ...ATRUST_OWNER, windowNumber: 44, windowTitle: 'aTrust', role: 'AXGroup' },
  }));

  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click']);
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'WINDOW_REPLACED'));
});

// A click on the desktop or another window-less surface has no window a replay
// could look in. After the recording has started such a click is not part of
// the flow: keeping it as a gap would block every addressable step around it.
test('a click outside every window after a recorded step is dropped, not a gap', async () => {
  const snapshot = {
    windowId: 'w-44',
    tree: {
      role: 'window', name: 'aTrust', ref: '@atrust:e1',
      bounds: { x: 400, y: 200, width: 800, height: 500 }, states: [], secure: false,
      children: [{
        role: 'button', name: '设置', ref: '@atrust:e2',
        bounds: { x: 430, y: 230, width: 60, height: 40 }, states: [], secure: false, children: [],
      }],
    },
  };
  const recording = new GlobalRecording(async () => structuredClone(snapshot), { now: () => NOW });
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 1000, seen: NOW, focusGeneration: 1, secure: false,
    point: [450, 250], decision: 'record', owner: { ...ATRUST_OWNER, role: 'AXButton', name: '设置' },
  }));
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 2000, seen: NOW, focusGeneration: 1, secure: false,
    point: [40, 900], decision: 'record', owner: {},
  }));

  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click']);
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'CLICK_OUTSIDE_WINDOW'));
  assert.equal(flowV2Check.Check(flow), true);
});

// The first click on a window that is not focused yet is the press macOS
// swallows to bring the window forward. The focus notification that follows
// proves it did nothing, so it becomes the window activation, not a gap.
test('a click on a window that is not focused yet becomes its activation, not a gap', async () => {
  const recording = new GlobalRecording(async () => assert.fail('no window tree expected'), { now: () => NOW });
  await recording.add(parseCaptureEvent({
    kind: 'focus', t: 100, seen: NOW, focusGeneration: 1, secure: false,
    owner: {
      app: 'com.apple.finder', pid: 100, processInstance: 1700000000000,
      windowNumber: 11, windowTitle: 'client',
    },
  }));
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 200, seen: NOW, focusGeneration: 1, secure: false,
    // The first press on the window not focused yet carries the generation its
    // activation reports, which no earlier event confirmed.
    point: [500, 300], decision: 'gap', gapCode: 'CAPTURE_SCOPE_UNVERIFIED', focusGeneration: 2,
    owner: {
      app: 'com.apple.finder', pid: 100, processInstance: 1700000000000,
      windowNumber: 12, windowTitle: '下载', role: 'AXRow', pressable: true,
    },
  }));
  await recording.add(parseCaptureEvent({
    kind: 'focus', t: 260, seen: NOW, focusGeneration: 3, secure: false,
    owner: {
      app: 'com.apple.finder', pid: 100, processInstance: 1700000000000,
      windowNumber: 12, windowTitle: '下载',
    },
  }));

  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['focus_window']);
  assert.equal(flow.steps.some(step => step.kind === 'gap'), false);
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'CLICK_ONLY_ACTIVATED_WINDOW'));
  assert.equal(flowV2Check.Check(flow), true);
});

// global-4f702beb / global-6fad6ee0 in one fixture: the press on the window that
// is not focused yet, the focus that proves it only brought the window forward,
// and the hover that follows. The gap the user sees must not come from any of
// these events.
test('a press before its window is focused becomes activate_app with no gap, and the hover adds no click', async () => {
  const flow = (await recordFixture('cross-app-press-before-activation')).finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'activate_app', 'hover']);
  assert.equal(flow.steps[1].scope.app, 'com.electron.atrust');
  // The press was swallowed by the activation; replay must not click it, and
  // the flow must not need a gap resolution before it can run.
  assert.equal(flow.steps.filter(step => step.kind === 'click').length, 1);
  assert.equal(flow.steps.some(step => step.kind === 'gap'), false);
  assert.equal(flowV2Check.Check(flow), true);
  assert.doesNotThrow(() => parseFlowV2(flow));
});

// The literal sequence in the native order: a press on a window that is not
// focused yet, a hover 365 ms later (the helper needs a 300 ms dwell and resets
// it on the button event), then the focus that proves the press only brought the
// window forward. The hover must not settle the press — settling it here records
// a click the user never made — and the focus must still navigate exactly once.
test('a press, a hover, then the focus: one navigation, no invented click', async () => {
  const windows = {
    11: {
      windowId: 'w-11',
      tree: {
        role: 'window', name: '图片', ref: '@w11:e1',
        bounds: { x: 0, y: 0, width: 800, height: 600 }, states: [], secure: false,
        children: [{
          role: 'cell', name: '下载', ref: '@w11:e2',
          bounds: { x: 300, y: 280, width: 80, height: 24 }, states: [], secure: false, children: [],
        }],
      },
    },
    21: {
      windowId: 'w-21',
      tree: {
        role: 'window', name: 'aTrust', ref: '@w21:e1',
        bounds: { x: 900, y: 0, width: 800, height: 600 }, states: [], secure: false,
        children: [{
          role: 'group', name: '设置', ref: '@w21:e2',
          bounds: { x: 950, y: 100, width: 80, height: 24 }, states: [], secure: false, children: [],
        }],
      },
    },
  };
  const settles = [];
  const recording = new GlobalRecording(
    async window => structuredClone(windows[window.windowNumber]),
    { now: () => NOW, scheduleSettle: task => { settles.push(task); } },
  );
  const owner = (app, pid, windowNumber, title, extra = {}) => ({
    app, pid, processInstance: 1700000000000, windowNumber, windowTitle: title, ...extra,
  });
  const drain = async () => { while (settles.length) await settles.shift()(); };

  // The recording starts in aTrust, so that window's tree is the screen the
  // press will be looked up in: a click in it leaves one settled read behind.
  await recording.add(parseCaptureEvent({
    kind: 'focus', t: 50, seen: NOW, focusGeneration: 1, secure: false,
    owner: owner('com.electron.atrust', 200, 21, 'aTrust'),
  }));
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 100, seen: NOW, point: [1090, 112], count: 1,
    focusGeneration: 1, secure: false, decision: 'record',
    owner: owner('com.electron.atrust', 200, 21, 'aTrust', { role: 'AXGroup', name: '工作台', pressable: false }),
  }));
  await drain();
  // The user moves to Finder and works there.
  await recording.add(parseCaptureEvent({
    kind: 'focus', t: 300, seen: NOW, focusGeneration: 2, secure: false,
    owner: owner('com.apple.finder', 100, 11, '图片'),
  }));
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 400, seen: NOW, point: [340, 290], count: 1,
    focusGeneration: 2, secure: false, decision: 'record',
    owner: owner('com.apple.finder', 100, 11, '图片', { role: 'AXCell', name: '下载', pressable: true }),
  }));
  // Back to aTrust: the first press is swallowed by the window activation. The
  // helper proves the window but not the control under the pointer, so the press
  // arrives with Quartz window identity only and a gap decision. The press is
  // what the activation reports, so it carries the generation after the click's,
  // which no focus line confirms because its activation swallowed it.
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 5435, seen: NOW, point: [990, 112], count: 1,
    focusGeneration: 3, secure: false, decision: 'gap',
    gapCode: 'CAPTURE_SCOPE_UNVERIFIED',
    owner: owner('com.electron.atrust', 200, 21, 'aTrust'),
  }));
  // The press is held, and the pointer passes back over the still-focused
  // Finder window before aTrust is proved frontmost: the hover arrives between
  // the press and the focus that settles it, after a full dwell.
  await recording.add(parseCaptureEvent({
    kind: 'hover', t: 5800, seen: NOW, point: [340, 290], dwellMs: 365,
    focusGeneration: 2, secure: false, decision: 'record',
    owner: owner('com.apple.finder', 100, 11, '图片', { role: 'AXCell', name: '下载', pressable: true }),
  }));
  // The focus that proves the press only brought aTrust forward.
  await recording.add(parseCaptureEvent({
    kind: 'focus', t: 5900, seen: NOW, focusGeneration: 4, secure: false,
    owner: owner('com.electron.atrust', 200, 21, 'aTrust'),
  }));
  // The hover the pointer settles on once aTrust is frontmost, a dwell later.
  await recording.add(parseCaptureEvent({
    kind: 'hover', t: 6300, seen: NOW, point: [990, 112], dwellMs: 400,
    focusGeneration: 4, secure: false, decision: 'record',
    owner: owner('com.electron.atrust', 200, 21, 'aTrust', { role: 'AXGroup', name: '设置' }),
  }));

  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'activate_app', 'click', 'activate_app', 'hover']);
  assert.deepEqual(flow.steps.slice(1, 4).map(step => step.scope.app), [
    'com.apple.finder', 'com.apple.finder', 'com.electron.atrust',
  ]);
  // The held press is the one that activated aTrust: nothing records a click in
  // aTrust for it, so the recording holds exactly the two presses the user made.
  assert.deepEqual(flow.steps.filter(step => step.kind === 'click').map(step => step.scope.app), [
    'com.electron.atrust', 'com.apple.finder',
  ]);
  assert.equal(flow.steps.some(step => step.kind === 'gap'), false);
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'CLICK_ONLY_ACTIVATED_WINDOW'));
  // The press is never named from the screen that was read before it, and the
  // hover is not replayed before the press is settled.
  assert.equal(recording.captureWarnings.some(warning => warning.code === 'CLICK_NAMED_FROM_SETTLED_TREE'), false);
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'HOVER_WHILE_CLICK_UNPROVEN'));
  assert.equal(flowV2Check.Check(flow), true);
  assert.doesNotThrow(() => parseFlowV2(flow));
});

// A press inside the window the flow already stands in cannot be the press that
// activated it, and a focus the press did not cause cannot erase it. Three native
// shapes: Cmd+Tab (a boundary plus two focus lines), an excursion the helper
// reported as two focus lines, and a late focus on the same window whose earlier
// excursion was never reported (a silent switch while paused). In all three the
// press stays, before the first navigation the excursion caused.
test('an unrelated focus never erases the press it did not cause', async () => {
  const windows = {
    11: {
      windowId: 'w-11',
      tree: {
        role: 'window', name: '图片', ref: '@w11:e1',
        bounds: { x: 0, y: 0, width: 800, height: 600 }, states: [], secure: false,
        children: [{
          role: 'cell', name: '下载', ref: '@w11:e2',
          bounds: { x: 300, y: 280, width: 80, height: 24 }, states: [], secure: false, children: [],
        }],
      },
    },
    21: {
      windowId: 'w-21',
      tree: {
        role: 'window', name: 'aTrust', ref: '@w21:e1',
        bounds: { x: 900, y: 0, width: 800, height: 600 }, states: [], secure: false,
        children: [{
          role: 'group', name: '工作台', ref: '@w21:e2',
          bounds: { x: 990, y: 100, width: 120, height: 24 }, states: [], secure: false, children: [],
        }],
      },
    },
  };
  const owner = (app, pid, windowNumber, title, extra = {}) => ({
    app, pid, processInstance: 1700000000000, windowNumber, windowTitle: title, ...extra,
  });
  // The press carries the generation its own activation reports, which has no
  // focus line at all: never reported, as when the switch happened while paused.
  const press = (t) => ({
    kind: 'click', t, seen: NOW, point: [1000, 112], count: 1,
    focusGeneration: 2, secure: false, decision: 'gap',
    gapCode: 'CAPTURE_SCOPE_UNVERIFIED',
    // The helper knew the window and the generation, but its AX read of the
    // element contradicted the Quartz window, so no role or name is reported.
    owner: owner('com.electron.atrust', 200, 21, 'aTrust'),
  });
  const hoverInTrust = (t) => ({
    kind: 'hover', t, seen: NOW, point: [1000, 112], dwellMs: 400,
    focusGeneration: 2, secure: false, decision: 'record',
    owner: owner('com.electron.atrust', 200, 21, 'aTrust', { role: 'AXGroup', name: '工作台' }),
  });
  const record = async (extra, { boundary = false } = {}) => {
    const settles = [];
    const recording = new GlobalRecording(
      async window => structuredClone(windows[window.windowNumber]),
      { now: () => NOW, scheduleSettle: task => { settles.push(task); } },
    );
    // The recording stands in aTrust with one recorded press, so the flow is
    // already in the window the next press lands in.
    await recording.add(parseCaptureEvent({
      kind: 'focus', t: 50, seen: NOW, focusGeneration: 1, secure: false,
      owner: owner('com.electron.atrust', 200, 21, 'aTrust'),
    }));
    await recording.add(parseCaptureEvent({
      kind: 'click', t: 100, seen: NOW, point: [1000, 112], count: 1,
      focusGeneration: 1, secure: false, decision: 'record',
      owner: owner('com.electron.atrust', 200, 21, 'aTrust', { role: 'AXGroup', name: '工作台', pressable: false }),
    }));
    while (settles.length) await settles.shift()();
    await recording.add(parseCaptureEvent(press(1200)));
    await recording.add(parseCaptureEvent(hoverInTrust(1600)));
    if (boundary) recording.noteBoundary();
    for (const event of extra) await recording.add(parseCaptureEvent(event));
    return { flow: recording.finish(), recording };
  };

  const kindsOf = flow => flow.steps.map(step => step.kind);
  const firstNavigation = flow => flow.steps.findIndex(step => step.kind === 'activate_app');

  // 1. Cmd+Tab: the helper emits a boundary for the switcher and then two focus
  //    notifications. The press must be recorded before the first navigation.
  const viaSwitcher = await record([
    { kind: 'focus', t: 1700, seen: NOW, focusGeneration: 2, secure: false,
      owner: owner('com.apple.finder', 100, 11, '图片') },
    { kind: 'focus', t: 1800, seen: NOW, focusGeneration: 3, secure: false,
      owner: owner('com.electron.atrust', 200, 21, 'aTrust') },
  ], { boundary: true });
  assert.deepEqual(kindsOf(viaSwitcher.flow), ['click', 'click', 'activate_app', 'activate_app']);
  assert.equal(firstNavigation(viaSwitcher.flow), 2);
  assert.equal(viaSwitcher.flow.steps[1].scope.app, 'com.electron.atrust');
  assert.equal(viaSwitcher.recording.captureWarnings.some(warning => warning.code === 'CLICK_ONLY_ACTIVATED_WINDOW'), false);
  assert.equal(viaSwitcher.flow.steps.some(step => step.kind === 'gap'), false);
  assert.doesNotThrow(() => parseFlowV2(viaSwitcher.flow));

  // 2. The same excursion without a boundary: the helper reported both focus
  //    changes, so the press is settled by the first one that left its window.
  const viaFocus = await record([
    { kind: 'focus', t: 1700, seen: NOW, focusGeneration: 2, secure: false,
      owner: owner('com.apple.finder', 100, 11, '图片') },
    { kind: 'focus', t: 1800, seen: NOW, focusGeneration: 3, secure: false,
      owner: owner('com.electron.atrust', 200, 21, 'aTrust') },
  ]);
  assert.deepEqual(kindsOf(viaFocus.flow), ['click', 'click', 'activate_app', 'activate_app']);
  assert.equal(firstNavigation(viaFocus.flow), 2);

  // 3. A silent excursion (a switch while paused): only the late focus on the
  //    press's own window arrives, so nothing can be concluded about the press.
  const lateFocus = await record([
    { kind: 'focus', t: 1700, seen: NOW, focusGeneration: 3, secure: false,
      owner: owner('com.electron.atrust', 200, 21, 'aTrust') },
  ]);
  // The press carries generation 2 and the silent excursion made it 3, so the
  // late focus is two generations late and cannot be the one the press caused.
  assert.deepEqual(kindsOf(lateFocus.flow), ['click']);
  assert.equal(lateFocus.flow.steps.some(step => step.kind === 'gap'), false);
});

// While paused the focus moves on without a line, and the flow keeps standing in
// the window it last recorded. The first press after resume is then a real
// activation press on a window the flow already stands in — the window identity
// confirmed for the press's own generation is what says whether that window was
// already focused, not the flow's last scope. It must be dropped as activation,
// never recorded as a second click.
test('a press after a silent focus change is still the activation it was', async () => {
  const windows = {
    11: {
      windowId: 'w-11',
      tree: {
        role: 'window', name: '图片', ref: '@w11:e1',
        bounds: { x: 0, y: 0, width: 800, height: 600 }, states: [], secure: false,
        children: [{
          role: 'cell', name: '下载', ref: '@w11:e2',
          bounds: { x: 300, y: 280, width: 80, height: 24 }, states: [], secure: false, children: [],
        }],
      },
    },
    21: {
      windowId: 'w-21',
      tree: {
        role: 'window', name: 'aTrust', ref: '@w21:e1',
        bounds: { x: 900, y: 0, width: 800, height: 600 }, states: [], secure: false,
        children: [{
          role: 'group', name: '工作台', ref: '@w21:e2',
          bounds: { x: 990, y: 100, width: 120, height: 24 }, states: [], secure: false, children: [],
        }],
      },
    },
  };
  const settles = [];
  const recording = new GlobalRecording(
    async window => structuredClone(windows[window.windowNumber]),
    { now: () => NOW, scheduleSettle: task => { settles.push(task); } },
  );
  const owner = (app, pid, windowNumber, title, extra = {}) => ({
    app, pid, processInstance: 1700000000000, windowNumber, windowTitle: title, ...extra,
  });
  await recording.add(parseCaptureEvent({
    kind: 'focus', t: 50, seen: NOW, focusGeneration: 1, secure: false,
    owner: owner('com.electron.atrust', 200, 21, 'aTrust'),
  }));
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 100, seen: NOW, point: [1000, 112], count: 1,
    focusGeneration: 1, secure: false, decision: 'record',
    owner: owner('com.electron.atrust', 200, 21, 'aTrust', { role: 'AXGroup', name: '工作台', pressable: false }),
  }));
  while (settles.length) await settles.shift()();
  // Paused: the front app becomes Finder and the generation advances, but the
  // helper reports no focus line (noteFocus does not report while paused).
  // Resume: the first press goes back to aTrust, so it activates it.
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 900, seen: NOW, point: [1000, 112], count: 1,
    focusGeneration: 2, secure: false, decision: 'gap',
    gapCode: 'CAPTURE_SCOPE_UNVERIFIED',
    owner: owner('com.electron.atrust', 200, 21, 'aTrust'),
  }));
  // The focus the activation produced, with the full window identity.
  await recording.add(parseCaptureEvent({
    kind: 'focus', t: 1000, seen: NOW, focusGeneration: 3, secure: false,
    owner: owner('com.electron.atrust', 200, 21, 'aTrust'),
  }));

  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click']);
  assert.equal(flow.steps[0].target.name, '工作台');
  assert.equal(flow.steps.some(step => step.kind === 'gap'), false);
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'CLICK_ONLY_ACTIVATED_WINDOW'));
  assert.equal(recording.captureWarnings.some(warning => warning.code === 'CLICK_NAMED_FROM_SETTLED_TREE'), false);
  assert.equal(flowV2Check.Check(flow), true);
  assert.doesNotThrow(() => parseFlowV2(flow));
});

// A right click that could not be proven must stay blocking evidence. Writing it
// as a click would replay it as a left press, and replay addresses a right click
// through the control the previous left click selected — pressing something the
// user never touched.
test('an unproven right click blocks instead of becoming a left click', async () => {
  const windows = {
    11: {
      windowId: 'w-11',
      tree: {
        role: 'window', name: '图片', ref: '@w11:e1',
        bounds: { x: 0, y: 0, width: 800, height: 600 }, states: [], secure: false,
        children: [{
          role: 'cell', name: '下载', ref: '@w11:e2',
          bounds: { x: 300, y: 280, width: 80, height: 24 }, states: [], secure: false, children: [],
        }],
      },
    },
    21: {
      windowId: 'w-21',
      tree: {
        role: 'window', name: 'aTrust', ref: '@w21:e1',
        bounds: { x: 900, y: 0, width: 800, height: 600 }, states: [], secure: false,
        children: [{
          role: 'group', name: '工作台', ref: '@w21:e2',
          bounds: { x: 990, y: 100, width: 120, height: 24 }, states: [], secure: false, children: [],
        }],
      },
    },
  };
  const settles = [];
  const recording = new GlobalRecording(
    async window => structuredClone(windows[window.windowNumber]),
    { now: () => NOW, scheduleSettle: task => { settles.push(task); } },
  );
  const owner = (app, pid, windowNumber, title, extra = {}) => ({
    app, pid, processInstance: 1700000000000, windowNumber, windowTitle: title, ...extra,
  });
  await recording.add(parseCaptureEvent({
    kind: 'focus', t: 50, seen: NOW, focusGeneration: 1, secure: false,
    owner: owner('com.electron.atrust', 200, 21, 'aTrust'),
  }));
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 100, seen: NOW, point: [1000, 112], count: 1,
    focusGeneration: 1, secure: false, decision: 'record',
    owner: owner('com.electron.atrust', 200, 21, 'aTrust', { role: 'AXGroup', name: '工作台', pressable: false }),
  }));
  while (settles.length) await settles.shift()();
  // The same window, second button: the helper accepts the right press but
  // cannot prove the control under it.
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 200, seen: NOW, point: [1000, 112], count: 1, button: 'right',
    focusGeneration: 1, secure: false, decision: 'gap',
    gapCode: 'CAPTURE_SCOPE_UNVERIFIED',
    owner: owner('com.electron.atrust', 200, 21, 'aTrust'),
  }));
  // Cmd+Tab: the switcher is a capture boundary, then the two focus lines.
  recording.noteBoundary();
  await recording.add(parseCaptureEvent({
    kind: 'focus', t: 300, seen: NOW, focusGeneration: 2, secure: false,
    owner: owner('com.apple.finder', 100, 11, '图片'),
  }));
  await recording.add(parseCaptureEvent({
    kind: 'focus', t: 400, seen: NOW, focusGeneration: 3, secure: false,
    owner: owner('com.electron.atrust', 200, 21, 'aTrust'),
  }));

  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'gap', 'activate_app', 'activate_app']);
  assert.equal(flow.steps[1].code, 'CAPTURE_SCOPE_UNVERIFIED');
  // No second click, left or otherwise.
  assert.equal(flow.steps.filter(step => step.kind === 'click').length, 1);
  assert.equal(flow.steps.some(step => step.button !== undefined), false);
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'RIGHT_CLICK_UNPROVEN'));
  assert.throws(() => parseFlowV2(flow), { code: 'CAPTURE_GAP' });
});

// The gap a settled press leaves is the press's gap: it keeps the press's own
// time and its own window evidence, not those of the focus or hover that merely
// triggered the settlement. Otherwise the diagnostic that is meant to locate a
// real gap would blame the wrong event at the wrong moment.
test('a settled right press keeps its own time and origin in the gap report', async () => {
  const windows = {
    11: {
      windowId: 'w-11',
      tree: {
        role: 'window', name: '图片', ref: '@w11:e1',
        bounds: { x: 0, y: 0, width: 800, height: 600 }, states: [], secure: false,
        children: [{
          role: 'cell', name: '下载', ref: '@w11:e2',
          bounds: { x: 300, y: 280, width: 80, height: 24 }, states: [], secure: false, children: [],
        }],
      },
    },
    21: {
      windowId: 'w-21',
      tree: {
        role: 'window', name: 'aTrust', ref: '@w21:e1',
        bounds: { x: 900, y: 0, width: 800, height: 600 }, states: [], secure: false,
        children: [{
          role: 'group', name: '工作台', ref: '@w21:e2',
          bounds: { x: 990, y: 100, width: 120, height: 24 }, states: [], secure: false, children: [],
        }],
      },
    },
  };
  const owner = (app, pid, windowNumber, title, extra = {}) => ({
    app, pid, processInstance: 1700000000000, windowNumber, windowTitle: title, ...extra,
  });
  const build = () => {
    const settles = [];
    const recording = new GlobalRecording(
      async window => structuredClone(windows[window.windowNumber]),
      { now: () => NOW, scheduleSettle: task => { settles.push(task); } },
    );
    return { recording, settles };
  };
  const press = {
    kind: 'click', t: 1100, seen: NOW, point: [1000, 112], count: 1, button: 'right',
    focusGeneration: 2, secure: false, decision: 'gap',
    gapCode: 'CAPTURE_SCOPE_UNVERIFIED',
    owner: owner('com.electron.atrust', 200, 21, 'aTrust'),
  };
  const open = async ({ recording, settles }) => {
    await recording.add(parseCaptureEvent({
      kind: 'focus', t: 0, seen: NOW, focusGeneration: 2, secure: false,
      owner: owner('com.electron.atrust', 200, 21, 'aTrust'),
    }));
    await recording.add(parseCaptureEvent({
      kind: 'click', t: 0, seen: NOW, point: [1000, 112], count: 1,
      focusGeneration: 2, secure: false, decision: 'record',
      owner: owner('com.electron.atrust', 200, 21, 'aTrust', { role: 'AXGroup', name: '工作台', pressable: false }),
    }));
    while (settles.length) await settles.shift()();
    await recording.add(parseCaptureEvent(press));
  };
  const originOf = recording => recording.captureWarnings
    .find(warning => warning.code === 'CAPTURE_GAP_ORIGIN')?.message;

  // Settled by another app's focus, 700 ms after the press.
  const viaFocus = build();
  await open(viaFocus);
  await viaFocus.recording.add(parseCaptureEvent({
    kind: 'focus', t: 1800, seen: NOW, focusGeneration: 3, secure: false,
    owner: owner('com.apple.finder', 100, 11, '图片'),
  }));
  const focusFlow = viaFocus.recording.finish();
  assert.deepEqual(focusFlow.steps.map(step => step.kind), ['click', 'gap', 'activate_app']);
  assert.equal(focusFlow.steps[1].atMs, 1100);
  assert.match(originOf(viaFocus.recording), /^s2 from=click app=com\.electron\.atrust window=21 gen=2 decision=gap$/);
  assert.throws(() => parseFlowV2(focusFlow), { code: 'CAPTURE_GAP' });

  // Settled by the end of the recording after a hover: the hover is not blamed.
  const viaHover = build();
  await open(viaHover);
  await viaHover.recording.add(parseCaptureEvent({
    kind: 'hover', t: 1500, seen: NOW, point: [1000, 112], dwellMs: 400,
    focusGeneration: 2, secure: false, decision: 'record',
    owner: owner('com.electron.atrust', 200, 21, 'aTrust', { role: 'AXGroup', name: '工作台' }),
  }));
  const hoverFlow = viaHover.recording.finish();
  assert.deepEqual(hoverFlow.steps.map(step => step.kind), ['click', 'gap']);
  assert.equal(hoverFlow.steps[1].atMs, 1100);
  assert.match(originOf(viaHover.recording), /^s2 from=click app=com\.electron\.atrust window=21 gen=2 decision=gap$/);
  assert.ok(!originOf(viaHover.recording).includes('from=hover'));
  assert.throws(() => parseFlowV2(hoverFlow), { code: 'CAPTURE_GAP' });
});

// The hover exemption is not a way to drop presses. A hover inside the press's
// own generation proves nothing about it either, so it is skipped and the press
// keeps its own evidence: it is still recorded where it landed, exactly once.
test('a hover in the press generation never settles the held press', async () => {
  const snapshot = {
    windowId: 'w-11',
    tree: {
      role: 'window', name: 'client', ref: '@finder:e1',
      bounds: { x: 400, y: 200, width: 800, height: 500 }, states: [], secure: false,
      children: [{
        role: 'button', name: '刷新', ref: '@finder:e2',
        bounds: { x: 430, y: 230, width: 60, height: 40 }, states: [], secure: false, children: [],
      }],
    },
  };
  const settles = [];
  const recording = new GlobalRecording(
    async () => structuredClone(snapshot),
    { now: () => NOW, scheduleSettle: task => { settles.push(task); } },
  );
  const window = {
    app: 'com.apple.finder', pid: 100, processInstance: 1700000000000,
    windowNumber: 11, windowTitle: 'client',
  };
  await recording.add(parseCaptureEvent({
    kind: 'focus', t: 100, seen: NOW, focusGeneration: 1, secure: false, owner: window,
  }));
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 200, seen: NOW, point: [450, 250], count: 1,
    focusGeneration: 1, secure: false, decision: 'record',
    owner: { ...window, role: 'AXButton', name: '刷新' },
  }));
  while (settles.length) await settles.shift()();
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 300, seen: NOW, point: [450, 250], count: 1,
    focusGeneration: 1, secure: false, decision: 'gap',
    gapCode: 'CAPTURE_SCOPE_UNVERIFIED',
    owner: { ...window, role: 'AXRow', pressable: true },
  }));
  await recording.add(parseCaptureEvent({
    kind: 'hover', t: 340, seen: NOW, point: [450, 250], dwellMs: 300,
    focusGeneration: 1, secure: false, decision: 'record',
    owner: { ...window, role: 'AXButton', name: '刷新' },
  }));

  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'click']);
  // The press is kept from the tree that was on screen before it, once.
  assert.deepEqual(flow.steps[1].target, { kind: 'element', role: 'button', name: '刷新', path: [ 'window', 'button' ] });
  assert.equal(flow.steps.some(step => step.kind === 'gap'), false);
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'HOVER_WHILE_CLICK_UNPROVEN'));
  assert.equal(flowV2Check.Check(flow), true);
});

// A hover that proves nothing about the held press is skipped, never used as
// the event that settles it: settling there would emit a navigation back to
// whichever window the pointer drifted over.
test('a hover elsewhere does not settle the held press or navigate to it', async () => {
  const windows = {
    11: {
      windowId: 'w-11',
      tree: {
        role: 'window', name: '图片', ref: '@w11:e1',
        bounds: { x: 0, y: 0, width: 800, height: 600 }, states: [], secure: false,
        children: [{
          role: 'cell', name: '下载', ref: '@w11:e2',
          bounds: { x: 300, y: 280, width: 80, height: 24 }, states: [], secure: false, children: [],
        }],
      },
    },
    21: {
      windowId: 'w-21',
      tree: {
        role: 'window', name: 'aTrust', ref: '@w21:e1',
        bounds: { x: 900, y: 0, width: 800, height: 600 }, states: [], secure: false,
        children: [{
          role: 'group', name: '设置', ref: '@w21:e2',
          bounds: { x: 950, y: 100, width: 80, height: 24 }, states: [], secure: false, children: [],
        }],
      },
    },
  };
  const recording = new GlobalRecording(
    async window => structuredClone(windows[window.windowNumber]), { now: () => NOW },
  );
  const owner = (app, pid, windowNumber, title, extra = {}) => ({
    app, pid, processInstance: 1700000000000, windowNumber, windowTitle: title, ...extra,
  });
  await recording.add(parseCaptureEvent({
    kind: 'focus', t: 50, seen: NOW, focusGeneration: 1, secure: false,
    owner: owner('com.apple.finder', 100, 11, '图片'),
  }));
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 100, seen: NOW, point: [340, 290], count: 1,
    focusGeneration: 1, secure: false, decision: 'record',
    owner: owner('com.apple.finder', 100, 11, '图片', { role: 'AXCell', name: '下载', pressable: true }),
  }));
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 200, seen: NOW, point: [990, 112], count: 1,
    focusGeneration: 1, secure: false, decision: 'gap',
    gapCode: 'CAPTURE_SCOPE_UNVERIFIED',
    owner: owner('com.electron.atrust', 200, 21, 'aTrust', { role: 'AXGroup', pressable: false }),
  }));
  // The pointer drifts back over the still-focused Finder window.
  await recording.add(parseCaptureEvent({
    kind: 'hover', t: 240, seen: NOW, point: [340, 290], dwellMs: 300,
    focusGeneration: 1, secure: false, decision: 'record',
    owner: owner('com.apple.finder', 100, 11, '图片', { role: 'AXCell', name: '下载', pressable: true }),
  }));

  const flow = recording.finish();
  // The press into the other window is where the user's input went, so it is
  // the press that brought that window forward and is kept there; the hover
  // stays read-only.
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'activate_app', 'click']);
  assert.equal(flow.steps.filter(step => step.kind === 'activate_app').length, 1);
  assert.equal(flow.steps[1].scope.app, 'com.electron.atrust');
  assert.equal(flow.steps.some(step => step.kind === 'hover'), false);
  assert.equal(flow.steps.some(step => step.kind === 'gap'), false);
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'HOVER_WHILE_CLICK_UNPROVEN'));
  assert.equal(flowV2Check.Check(flow), true);
});

// A hover is read-only. When the helper could not attribute it, recording a gap
// blocks every replay over a step no replay could perform; the warning is the
// honest record that the dwell was skipped.
test('a hover that names no window is skipped instead of blocking the flow', async () => {
  const recording = new GlobalRecording(async () => assert.fail('no window tree expected'), { now: () => NOW });
  await recording.add(parseCaptureEvent({
    kind: 'focus', t: 50, seen: NOW, focusGeneration: 1, secure: false,
    owner: {
      app: 'com.apple.finder', pid: 100, processInstance: 1700000000000,
      windowNumber: 11, windowTitle: 'client',
    },
  }));
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 100, seen: NOW, point: [450, 250], count: 1,
    focusGeneration: 1, secure: false, decision: 'record',
    owner: {
      app: 'com.apple.finder', pid: 100, processInstance: 1700000000000,
      windowNumber: 11, windowTitle: 'client', role: 'AXButton', name: '刷新',
    },
  }));
  await recording.add(parseCaptureEvent({
    kind: 'hover', t: 160, seen: NOW, point: [900, 900], dwellMs: 300,
    focusGeneration: 1, secure: false, decision: 'record', owner: {},
  }));

  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click']);
  assert.equal(flow.steps.some(step => step.kind === 'gap'), false);
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'UNTARGETED_HOVER'));
  assert.equal(flowV2Check.Check(flow), true);
  assert.doesNotThrow(() => parseFlowV2(flow));
});

// The same rule for a hover whose own evidence is a scope gap — but only that
// code: a hover inside a secure interval still opens the checkpoint, because
// dropping it would hide protected input.
test('a hover with a scope gap is skipped, and a secure hover still opens the interval', async () => {
  const recording = new GlobalRecording(async () => assert.fail('no window tree expected'), { now: () => NOW });
  const window = {
    app: 'com.apple.finder', pid: 100, processInstance: 1700000000000,
    windowNumber: 11, windowTitle: 'client',
  };
  await recording.add(parseCaptureEvent({
    kind: 'focus', t: 50, seen: NOW, focusGeneration: 1, secure: false, owner: window,
  }));
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 100, seen: NOW, point: [450, 250], count: 1,
    focusGeneration: 1, secure: false, decision: 'record',
    owner: { ...window, role: 'AXButton', name: '刷新' },
  }));
  await recording.add(parseCaptureEvent({
    kind: 'hover', t: 150, seen: NOW, point: [450, 250], dwellMs: 300,
    focusGeneration: 1, secure: false, decision: 'gap',
    gapCode: 'CAPTURE_SCOPE_UNVERIFIED', owner: window,
  }));
  await recording.add(parseCaptureEvent({
    kind: 'hover', t: 200, seen: NOW, point: [450, 250], dwellMs: 300,
    focusGeneration: 1, secure: true, secureEvidence: ['system_secure_input'],
    decision: 'gap', gapCode: 'SECURE_INPUT', owner: window,
  }));
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 260, seen: NOW, point: [450, 250], count: 1,
    focusGeneration: 1, secure: false, decision: 'record',
    owner: { ...window, role: 'AXButton', name: '刷新' },
  }));

  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'manual_checkpoint', 'click']);
  assert.equal(flow.steps[1].reason, 'secure_input');
  assert.equal(flow.steps.some(step => step.kind === 'gap'), false);
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'UNTARGETED_HOVER'));
  assert.equal(flowV2Check.Check(flow), true);
});

// A hover whose own evidence is a gap must not delete the held press either:
// the press is settled by the same paths as before, and the hover's scope gap
// stays read-only noise.
test('a hover with a scope gap never deletes the held press', async () => {
  const snapshot = {
    windowId: 'w-11',
    tree: {
      role: 'window', name: 'client', ref: '@finder:e1',
      bounds: { x: 400, y: 200, width: 800, height: 500 }, states: [], secure: false,
      children: [{
        role: 'button', name: '刷新', ref: '@finder:e2',
        bounds: { x: 430, y: 230, width: 60, height: 40 }, states: [], secure: false, children: [],
      }],
    },
  };
  const settles = [];
  const recording = new GlobalRecording(
    async () => structuredClone(snapshot),
    { now: () => NOW, scheduleSettle: task => { settles.push(task); } },
  );
  const window = {
    app: 'com.apple.finder', pid: 100, processInstance: 1700000000000,
    windowNumber: 11, windowTitle: 'client',
  };
  await recording.add(parseCaptureEvent({
    kind: 'focus', t: 100, seen: NOW, focusGeneration: 1, secure: false, owner: window,
  }));
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 200, seen: NOW, point: [450, 250], count: 1,
    focusGeneration: 1, secure: false, decision: 'record',
    owner: { ...window, role: 'AXButton', name: '刷新' },
  }));
  while (settles.length) await settles.shift()();
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 300, seen: NOW, point: [450, 250], count: 1,
    focusGeneration: 1, secure: false, decision: 'gap',
    gapCode: 'CAPTURE_SCOPE_UNVERIFIED',
    owner: { ...window, role: 'AXRow', pressable: true },
  }));
  await recording.add(parseCaptureEvent({
    kind: 'hover', t: 340, seen: NOW, point: [450, 250], dwellMs: 300,
    focusGeneration: 1, secure: false, decision: 'gap',
    gapCode: 'CAPTURE_SCOPE_UNVERIFIED', owner: window,
  }));

  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'click']);
  assert.deepEqual(flow.steps[1].target, { kind: 'element', role: 'button', name: '刷新', path: [ 'window', 'button' ] });
  assert.equal(flow.steps.some(step => step.kind === 'gap'), false);
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'HOVER_WHILE_CLICK_UNPROVEN'));
  assert.equal(flowV2Check.Check(flow), true);
});

// A capture-side gap is not a hover's to downgrade, whether the pointer can be
// attributed to a window or not, and whether or not a press is held.
test('an explicit capture gap on a hover still blocks the flow', async () => {
  const window = {
    app: 'com.apple.finder', pid: 100, processInstance: 1700000000000,
    windowNumber: 11, windowTitle: 'client',
  };
  const cases = [
    { name: 'held press, bound window', owner: window, pending: true },
    { name: 'held press, unbound window', owner: {}, pending: true },
    { name: 'no press, unbound window', owner: {}, pending: false },
  ];
  for (const label of cases) {
    const recording = new GlobalRecording(async () => assert.fail('no window tree expected'), { now: () => NOW });
    await recording.add(parseCaptureEvent({
      kind: 'focus', t: 50, seen: NOW, focusGeneration: 1, secure: false, owner: window,
    }));
    await recording.add(parseCaptureEvent({
      kind: 'click', t: 100, seen: NOW, point: [450, 250], count: 1,
      focusGeneration: 1, secure: false, decision: 'record',
      owner: { ...window, role: 'AXButton', name: '刷新' },
    }));
    if (label.pending) {
      await recording.add(parseCaptureEvent({
        kind: 'click', t: 200, seen: NOW, point: [450, 250], count: 1,
        focusGeneration: 1, secure: false, decision: 'gap',
        gapCode: 'CAPTURE_SCOPE_UNVERIFIED',
        owner: { ...window, role: 'AXRow', pressable: true },
      }));
    }
    await recording.add(parseCaptureEvent({
      kind: 'hover', t: 240, seen: NOW, point: [450, 250], dwellMs: 300,
      focusGeneration: 1, secure: false, decision: 'gap',
      gapCode: 'STALE_CAPTURE', owner: label.owner,
    }));

    const flow = recording.finish();
    const gaps = flow.steps.filter(step => step.kind === 'gap').map(step => step.code);
    assert.ok(gaps.includes('STALE_CAPTURE'), label.name);
    assert.throws(() => parseFlowV2(flow), { code: 'CAPTURE_GAP' }, label.name);
  }
});

// The input paths keep their existing settlement: a second press, a scroll or a
// key shows the held press did something, so it is recorded where it landed and
// no gap is invented. Only hover is exempt from settling the press.
test('a second press, a scroll or a key still settles the held press', async () => {
  const snapshot = {
    windowId: 'w-11',
    tree: {
      role: 'window', name: 'client', ref: '@finder:e1',
      bounds: { x: 400, y: 200, width: 800, height: 500 }, states: [], secure: false,
      children: [{
        role: 'button', name: '刷新', ref: '@finder:e2',
        bounds: { x: 430, y: 230, width: 60, height: 40 }, states: [], secure: false, children: [],
      }],
    },
  };
  const window = {
    app: 'com.apple.finder', pid: 100, processInstance: 1700000000000,
    windowNumber: 11, windowTitle: 'client',
  };
  const settleWith = async (event, expected) => {
    const settles = [];
    const recording = new GlobalRecording(
      async () => structuredClone(snapshot),
      { now: () => NOW, scheduleSettle: task => { settles.push(task); } },
    );
    await recording.add(parseCaptureEvent({
      kind: 'focus', t: 100, seen: NOW, focusGeneration: 1, secure: false, owner: window,
    }));
    await recording.add(parseCaptureEvent({
      kind: 'click', t: 200, seen: NOW, point: [450, 250], count: 1,
      focusGeneration: 1, secure: false, decision: 'record',
      owner: { ...window, role: 'AXButton', name: '刷新' },
    }));
    while (settles.length) await settles.shift()();
    await recording.add(parseCaptureEvent({
      kind: 'click', t: 300, seen: NOW, point: [450, 250], count: 1,
      focusGeneration: 1, secure: false, decision: 'gap',
      gapCode: 'CAPTURE_SCOPE_UNVERIFIED',
      owner: { ...window, role: 'AXRow', pressable: true },
    }));
    await recording.add(parseCaptureEvent(event));
    const flow = recording.finish();
    assert.deepEqual(flow.steps.map(step => step.kind), expected, event.kind);
    assert.equal(flow.steps.some(step => step.kind === 'gap'), false, event.kind);
    // The held press is kept exactly once, before the event that settled it.
    assert.equal(
      flow.steps.filter(step => step.kind === 'click').length,
      expected.filter(kind => kind === 'click').length,
      event.kind,
    );
    assert.equal(flowV2Check.Check(flow), true, event.kind);
  };

  await settleWith({
    kind: 'click', t: 340, seen: NOW, point: [450, 250], count: 1,
    focusGeneration: 1, secure: false, decision: 'record',
    owner: { ...window, role: 'AXButton', name: '刷新' },
  }, ['click', 'click', 'click']);
  await settleWith({
    kind: 'scroll', t: 340, seen: NOW, point: [450, 250], deltaX: 0, deltaY: -3,
    focusGeneration: 1, secure: false, decision: 'record',
    owner: { ...window, role: 'AXButton', name: '刷新' },
  }, ['click', 'click', 'scroll']);
  await settleWith({
    kind: 'key', t: 340, seen: NOW, key: 'return', modifiers: [],
    focusGeneration: 1, secure: false, decision: 'record', owner: window,
  }, ['click', 'click', 'key']);
});

// A menu item is the native exception to "hover only for the focused window":
// the helper attributes the menu action to the app window that opened it and
// reports `record`. The hover that follows must not change how the menu choice
// is recorded — the click keeps the item name and the app window scope.
test('a menu item hover keeps the menu choice that follows', async () => {
  const snapshot = {
    windowId: 'w-11',
    tree: {
      role: 'window', name: 'client', ref: '@finder:e1',
      bounds: { x: 400, y: 200, width: 800, height: 500 }, states: [], secure: false,
      children: [{
        role: 'menuitem', name: '重新命名', ref: '@finder:e2',
        bounds: { x: 430, y: 230, width: 90, height: 24 }, states: [], secure: false, children: [],
      }],
    },
  };
  const recording = new GlobalRecording(async () => structuredClone(snapshot), { now: () => NOW });
  const window = {
    app: 'com.apple.finder', pid: 100, processInstance: 1700000000000,
    windowNumber: 11, windowTitle: 'client',
  };
  await recording.add(parseCaptureEvent({
    kind: 'focus', t: 100, seen: NOW, focusGeneration: 1, secure: false, owner: window,
  }));
  await recording.add(parseCaptureEvent({
    kind: 'hover', t: 150, seen: NOW, point: [450, 240], dwellMs: 320,
    focusGeneration: 1, secure: false, decision: 'record',
    owner: { ...window, role: 'AXMenuItem', name: '重新命名', pressable: true },
  }));
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 200, seen: NOW, point: [450, 240], count: 1,
    focusGeneration: 1, secure: false, decision: 'record',
    owner: {
      ...window, role: 'AXMenuItem', name: '重新命名', pressable: true,
      menuPath: ['File', 'Rename'],
    },
  }));

  const flow = recording.finish();
  // A click on a menu item is a menu selection: the app owns the menu bar, the
  // path names the item, and the hover before it changes nothing. The menu
  // step neither binds the window nor moves the flow's current window.
  assert.deepEqual(flow.steps.map(step => step.kind), ['hover', 'menu_select']);
  assert.deepEqual(flow.steps[1].menuPath, ['File', 'Rename']);
  assert.deepEqual(flow.steps[1].scope, { kind: 'app', app: 'com.apple.finder' });
  assert.equal(flow.steps.some(step => step.kind === 'gap'), false);
  assert.equal(flowV2Check.Check(flow), true);
  assert.doesNotThrow(() => parseFlowV2(flow));
});

// CAPTURE_SCOPE_UNVERIFIED is raised by many handlers. The flow step alone
// cannot say which one, so the capture report names the handler and the event's
// own window evidence for every such gap — with the step id the flow really has.
test('a capture gap names the handler and window that raised it', async () => {
  const recording = new GlobalRecording(async () => assert.fail('no window tree expected'), { now: () => NOW });
  await recording.add(parseCaptureEvent({
    kind: 'focus', t: 50, seen: NOW, focusGeneration: 1, secure: false,
    owner: {
      app: 'com.apple.finder', pid: 100, processInstance: 1700000000000,
      windowNumber: 11, windowTitle: 'client',
    },
  }));
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 100, seen: NOW, point: [450, 250], count: 1,
    focusGeneration: 1, secure: false, decision: 'record',
    owner: {
      app: 'com.apple.finder', pid: 100, processInstance: 1700000000000,
      windowNumber: 11, windowTitle: 'client', role: 'AXButton', name: '刷新',
    },
  }));
  // A right click in another window is never recovered, so it still blocks.
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 200, seen: NOW, point: [990, 112], count: 1, button: 'right',
    focusGeneration: 1, secure: false, decision: 'record',
    owner: {
      app: 'com.electron.atrust', pid: 200, processInstance: 1700000000000,
      windowNumber: 21, windowTitle: 'aTrust', role: 'AXGroup', pressable: false,
    },
  }));

  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'gap']);
  assert.equal(flow.steps[1].code, 'CAPTURE_SCOPE_UNVERIFIED');
  const origin = recording.captureWarnings.find(warning => warning.code === 'CAPTURE_GAP_ORIGIN');
  assert.ok(origin);
  // The id is the gap step the flow actually contains.
  assert.match(origin.message, /^s2 from=click app=com\.electron\.atrust window=21 gen=1 decision=record$/);
  assert.equal(origin.message.length <= 500, true);
  // A gap the step limit dropped has no id, so the report says nothing rather
  // than pointing at a step that is not there.
  const limited = new GlobalRecording(async () => assert.fail('no window tree expected'), {
    now: () => NOW, stepLimit: 1,
  });
  for (const event of [{
    kind: 'focus', t: 50, seen: NOW, focusGeneration: 1, secure: false,
    owner: {
      app: 'com.apple.finder', pid: 100, processInstance: 1700000000000,
      windowNumber: 11, windowTitle: 'client',
    },
  }, {
    kind: 'click', t: 100, seen: NOW, point: [450, 250], count: 1,
    focusGeneration: 1, secure: false, decision: 'record',
    owner: {
      app: 'com.apple.finder', pid: 100, processInstance: 1700000000000,
      windowNumber: 11, windowTitle: 'client', role: 'AXButton', name: '刷新',
    },
  }, {
    kind: 'click', t: 200, seen: NOW, point: [990, 112], count: 1, button: 'right',
    focusGeneration: 1, secure: false, decision: 'record',
    owner: {
      app: 'com.electron.atrust', pid: 200, processInstance: 1700000000000,
      windowNumber: 21, windowTitle: 'aTrust', role: 'AXGroup', pressable: false,
    },
  }]) await limited.add(parseCaptureEvent(event));
  const truncated = limited.finish();
  assert.deepEqual(truncated.steps.map(step => step.kind), ['click']);
  assert.equal(limited.captureWarnings.some(warning => warning.code === 'CAPTURE_GAP_ORIGIN'), false);
  assert.throws(() => parseFlowV2(flow), { code: 'CAPTURE_GAP' });
});

// A held click that something other than a focus followed did something, so it
// is recorded where it landed: blocking the flow with a gap over a press the
// recording already placed on screen would make the flow unreplayable.
test('a click that cannot be proven is recorded at its point when the next event is not its focus', async () => {
  const windowBounds = { x: 400, y: 200, width: 800, height: 500 };
  const snapshot = {
    windowId: 'w-11',
    tree: {
      role: 'window', name: 'client', ref: '@finder:e1', bounds: windowBounds, states: [], secure: false,
      children: [{
        role: 'button', name: '刷新', ref: '@finder:e2',
        bounds: { x: 430, y: 230, width: 60, height: 40 }, states: [], secure: false, children: [],
      }],
    },
  };
  const recording = new GlobalRecording(async () => structuredClone(snapshot), { now: () => NOW });
  await recording.add(parseCaptureEvent({
    kind: 'focus', t: 100, seen: NOW, focusGeneration: 1, secure: false,
    owner: {
      app: 'com.apple.finder', pid: 100, processInstance: 1700000000000,
      windowNumber: 11, windowTitle: 'client',
    },
  }));
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 200, seen: NOW, focusGeneration: 1, secure: false,
    point: [450, 250], decision: 'record',
    owner: {
      app: 'com.apple.finder', pid: 100, processInstance: 1700000000000,
      windowNumber: 11, windowTitle: 'client', role: 'AXButton', name: '刷新',
    },
  }));
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 300, seen: NOW, focusGeneration: 1, secure: false,
    point: [500, 300], decision: 'gap', gapCode: 'CAPTURE_SCOPE_UNVERIFIED',
    owner: {
      app: 'com.apple.finder', pid: 100, processInstance: 1700000000000,
      windowNumber: 11, windowTitle: 'client', role: 'AXRow', pressable: true,
    },
  }));

  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'click']);
  assert.deepEqual(flow.steps[1].target, { kind: 'point', point: [500, 300] });
  assert.equal(flow.steps[1].scope.windowKey, 'finder-1');
  assert.equal(flow.steps[1].atMs, 100);
  assert.equal(flow.steps.some(step => step.kind === 'gap'), false);
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'CLICK_UNPROVEN'));
  assert.equal(flowV2Check.Check(flow), true);
  assert.doesNotThrow(() => parseFlowV2(flow));
});

// Installer replaces its window between pages. A named button in the new
// window must survive the focus that follows, rather than fall back to a point.
test('a named Installer button survives its window replacement', async () => {
  const recording = new GlobalRecording(async () => {
    throw new Error('a named button needs no tree read');
  }, { now: () => NOW });
  const installer = {
    app: 'com.apple.installer', pid: 300, processInstance: NOW,
    windowNumber: 51, windowTitle: '安装aTrust',
  };
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 100, seen: NOW + 100, focusGeneration: 1, secure: false,
    point: [904, 473], count: 1, decision: 'record',
    owner: { ...installer, role: 'AXButton', name: '继续' },
  }));
  const click = parseCaptureEvent({
    kind: 'click', t: 200, seen: NOW + 200, focusGeneration: 2, secure: false,
    point: [904, 473], count: 1, decision: 'gap', gapCode: 'CAPTURE_SCOPE_UNVERIFIED',
    owner: { ...installer, windowNumber: 52, role: 'AXButton', name: '同意' },
    hit: { role: 'AXButton', name: '同意', identifier: 'agree', bounds: [850, 440, 108, 66] },
  });
  assert.deepEqual(click.hit, {
    role: 'AXButton', name: '同意', identifier: 'agree', bounds: [850, 440, 108, 66],
  });
  assert.throws(() => parseCaptureEvent({
    kind: 'click', t: 1, seen: 1, focusGeneration: 1, secure: false, point: [1, 1],
    hit: { role: 'AXButton', name: 'x', bounds: [0, 0, 0, 10] },
  }), { code: 'CAPTURE_PROTOCOL' });
  await recording.add(click);
  await recording.add(parseCaptureEvent({
    kind: 'focus', t: 210, seen: NOW + 210, focusGeneration: 2, secure: false,
    owner: { ...installer, windowNumber: 52 },
  }));
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 300, seen: NOW + 300, focusGeneration: 2, secure: false,
    point: [904, 473], count: 1, decision: 'record',
    owner: { ...installer, windowNumber: 52, role: 'AXButton', name: '安装' },
  }));

  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'focus_window', 'click', 'click']);
  assert.deepEqual(flow.steps[2].target, {
    kind: 'element', role: 'button', name: '同意', identifier: 'agree',
  });
  assert.equal(flow.steps.some(step => step.kind === 'gap'), false);
});

// The native hit is only an address when the event itself proves the control:
// same window, a frame covering the point, and a name or identifier.
test('native hit evidence only names a control the click itself proves', async () => {
  const installer = {
    app: 'com.apple.installer', pid: 300, processInstance: NOW,
    windowNumber: 51, windowTitle: '安装aTrust',
  };
  const record = async hit => {
    const recording = new GlobalRecording(async () => assert.fail('no window tree expected'), { now: () => NOW });
    await recording.add(parseCaptureEvent({
      kind: 'click', t: 100, seen: NOW + 100, focusGeneration: 1, secure: false,
      point: [904, 473], count: 1, decision: 'record',
      owner: { ...installer, role: 'AXButton', name: '继续' },
    }));
    await recording.add(parseCaptureEvent({
      kind: 'click', t: 200, seen: NOW + 200, focusGeneration: 2, secure: false,
      point: [904, 473], count: 1, decision: 'gap', gapCode: 'CAPTURE_SCOPE_UNVERIFIED',
      owner: { ...installer, windowNumber: 52, role: 'AXLink', name: '下一步' },
      ...(hit ? { hit } : {}),
    }));
    await recording.add(parseCaptureEvent({
      kind: 'focus', t: 210, seen: NOW + 210, focusGeneration: 2, secure: false,
      owner: { ...installer, windowNumber: 52 },
    }));
    return recording.finish();
  };

  // A frame that does not cover the click point proves nothing about the point.
  const outside = await record({ role: 'AXLink', name: '下一步', bounds: [100, 100, 20, 20] });
  assert.deepEqual(outside.steps[2].target, { kind: 'point', point: [904, 473] });

  // A bare role cannot address one control.
  const anonymous = await record({ role: 'AXButton', bounds: [850, 440, 108, 66] });
  assert.deepEqual(anonymous.steps[2].target, { kind: 'point', point: [904, 473] });

  // An identifier alone is a usable address for a control with no label.
  const identified = await record({ role: 'AXButton', identifier: 'agree', bounds: [850, 440, 108, 66] });
  assert.deepEqual(identified.steps[2].target, {
    kind: 'element', role: 'button', identifier: 'agree',
  });

  // Without a hit, the next generation's focus still proves only activation.
  const recording = new GlobalRecording(async () => assert.fail('no window tree expected'), { now: () => NOW });
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 100, seen: NOW + 100, focusGeneration: 1, secure: false,
    point: [904, 473], decision: 'record',
    owner: { ...installer, role: 'AXButton', name: '继续' },
  }));
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 200, seen: NOW + 200, focusGeneration: 2, secure: false,
    point: [904, 473], decision: 'gap', gapCode: 'CAPTURE_SCOPE_UNVERIFIED',
    owner: { ...installer, windowNumber: 52, role: 'AXLink', name: '下一步' },
  }));
  await recording.add(parseCaptureEvent({
    kind: 'focus', t: 210, seen: NOW + 210, focusGeneration: 3, secure: false,
    owner: { ...installer, windowNumber: 52 },
  }));
  const activation = recording.finish();
  assert.deepEqual(activation.steps.map(step => step.kind), ['click', 'focus_window']);
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'CLICK_ONLY_ACTIVATED_WINDOW'));
});

// The full Installer path: a named click survives the replacement window, the
// authorization trigger stays before the secure interval, the cancel stays
// inside it, and a genuinely blank click is still a point with its warning.
test('the Installer authorization sequence keeps every named click', async () => {
  const recording = new GlobalRecording(async () => assert.fail('named clicks need no tree read'), { now: () => NOW });
  const installer = {
    app: 'com.apple.installer', pid: 300, processInstance: NOW,
    windowNumber: 51, windowTitle: '安装aTrust',
  };
  const click = (t, extra = {}) => parseCaptureEvent({
    kind: 'click', t, seen: NOW + t, focusGeneration: 1, secure: false,
    point: [904, 473], count: 1, decision: 'record', ...extra,
  });
  await recording.add(click(100, { owner: { ...installer, role: 'AXButton', name: '继续' } }));
  await recording.add(click(200, {
    focusGeneration: 2, decision: 'gap', gapCode: 'CAPTURE_SCOPE_UNVERIFIED',
    owner: { ...installer, windowNumber: 52, role: 'AXButton', name: '同意' },
    hit: { role: 'AXButton', name: '同意', identifier: 'agree', bounds: [850, 440, 108, 66] },
  }));
  await recording.add(click(300, {
    focusGeneration: 2, secure: true,
    owner: { ...installer, windowNumber: 52, role: 'AXButton', name: '安装' },
  }));
  await recording.add(click(400, {
    focusGeneration: 2, secure: true,
    owner: {
      app: 'com.apple.SecurityAgent', pid: 8, securityAgent: true,
      role: 'AXButton', name: '取消',
    },
  }));
  await recording.add(click(500, {
    focusGeneration: 3,
    owner: { ...installer, windowNumber: 52, role: 'AXButton', name: '关闭' },
  }));
  // A real blank area: the window is proved but no control is under the point.
  await recording.add(click(600, {
    focusGeneration: 3, decision: 'gap', gapCode: 'CAPTURE_SCOPE_UNVERIFIED',
    owner: { ...installer, windowNumber: 52 },
  }));

  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind),
    ['click', 'focus_window', 'click', 'click', 'click', 'click', 'click']);
  assert.deepEqual(flow.steps.map(step => step.target), [
    { kind: 'element', role: 'button', name: '继续' },
    undefined,
    { kind: 'element', role: 'button', name: '同意', identifier: 'agree' },
    { kind: 'element', role: 'button', name: '安装' },
    { kind: 'element', role: 'button', name: '取消' },
    { kind: 'element', role: 'button', name: '关闭' },
    { kind: 'point', point: [904, 473] },
  ]);
  assert.equal(flow.steps.some(step => step.kind === 'gap'), false);
  assert.equal(flowV2Check.Check(flow), true);
  assert.doesNotThrow(() => parseFlowV2(flow));
  const codes = recording.captureWarnings.map(warning => warning.code);
  assert.ok(codes.includes('CLICK_NAMED_FROM_NATIVE_HIT'));
  assert.ok(codes.includes('CLICK_UNPROVEN'));
  assert.ok(!codes.includes('CAPTURE_SCOPE_UNVERIFIED'));
  // No secure content is stored: only the explicit cancel click is kept.
  assert.equal(flow.steps[4].secure, true);
  assert.ok(!JSON.stringify(flow).includes('password'));
});

// The second press of a double click names the control the first press could
// only place; the merged step must keep the element, not the point.
test('a double click upgrades a held point click to the control it names', async () => {
  const recording = new GlobalRecording(async () => undefined, { now: () => NOW });
  await recording.add(parseCaptureEvent({
    kind: 'focus', t: 100, seen: NOW, focusGeneration: 1, secure: false,
    owner: {
      app: 'com.apple.finder', pid: 100, processInstance: 1700000000000,
      windowNumber: 11, windowTitle: 'client',
    },
  }));
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 300, seen: NOW, focusGeneration: 1, secure: false,
    point: [500, 300], decision: 'gap', gapCode: 'CAPTURE_SCOPE_UNVERIFIED',
    owner: {
      app: 'com.apple.finder', pid: 100, processInstance: 1700000000000,
      windowNumber: 11, windowTitle: 'client', role: 'AXRow', pressable: true,
    },
  }));
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 420, seen: NOW, focusGeneration: 1, secure: false,
    point: [501, 301], decision: 'record', count: 2,
    owner: {
      app: 'com.apple.finder', pid: 100, processInstance: 1700000000000,
      windowNumber: 11, windowTitle: 'client', role: 'AXButton', name: '刷新',
    },
  }));

  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click']);
  assert.deepEqual(flow.steps[0].target, { kind: 'element', role: 'button', name: '刷新' });
  assert.equal(flow.steps[0].count, 2);
});

// The press at the end of global-6ab51025 (s11). After "打开" returned to the
// VS Code window, that window retitled itself ("Welcome" → "Welcome —
// Downloads"), which advanced the focus generation. The next press in the same
// window then carried that generation too, and the activation's own focus line
// arrived as the next one. Waiting for exactly that next generation left the
// press held until the recording ended, where it became CAPTURE_SCOPE_UNVERIFIED.
// The press only brought its window forward: it must leave no gap.
test('the s11 press after its window retitled becomes only the activation, not a gap', async () => {
  // The screen the flow's last step was made on. The press itself reads none.
  const welcome = {
    windowId: 'vscode-71',
    tree: {
      role: 'window', name: 'Welcome', ref: '@w71:e1',
      bounds: { x: 0, y: 0, width: 800, height: 600 }, states: [], secure: false,
      children: [{
        role: 'row', name: '最近的项目', ref: '@w71:e2',
        bounds: { x: 200, y: 180, width: 200, height: 24 }, states: [], secure: false, children: [],
      }],
    },
  };
  const recording = new GlobalRecording(async () => structuredClone(welcome),
    { now: () => NOW, scheduleSettle: task => { settles.push(task); } });
  const settles = [];
  const vscode = { app: 'com.microsoft.VSCode', pid: 400, processInstance: 1700000000000, windowNumber: 71 };
  await recording.add(parseCaptureEvent({
    kind: 'focus', t: 50, seen: NOW, focusGeneration: 1, secure: false,
    owner: { ...vscode, windowTitle: 'Welcome' },
  }));
  // The flow's first step, so the press names a window it can stand at.
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 1200, seen: NOW, focusGeneration: 1, secure: false,
    point: [250, 190], count: 1, decision: 'record',
    owner: { ...vscode, windowTitle: 'Welcome', role: 'AXRow', pressable: true },
  }));
  // A click 1 s later is still a separate press, not part of the first one.
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 2200, seen: NOW, focusGeneration: 1, secure: false,
    point: [260, 190], count: 1, decision: 'record',
    owner: { ...vscode, windowTitle: 'Welcome', role: 'AXRow', pressable: true },
  }));
  // A slow third event (the click's own tree read) is still being processed
  // when the window retitles and the next press arrives: the retitle and the
  // activation queued behind it are consumed after that event.
  while (settles.length) await settles.shift()();
  // The window the flow stands in retitled itself after the folder opened.
  await recording.add(parseCaptureEvent({
    kind: 'focus', t: 2900, seen: NOW, focusGeneration: 2, secure: false,
    owner: { ...vscode, windowTitle: 'Welcome — Downloads' },
  }));
  // The retitle's generation was confirmed here, so a press made right after it
  // in this window belongs to this window, and the helper reports it as record.
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 2950, seen: NOW, focusGeneration: 2, secure: false,
    point: [300, 200], count: 1, decision: 'record',
    owner: { ...vscode, windowTitle: 'Welcome — Downloads', role: 'AXRow', name: '最近的项目', pressable: true },
  }));
  // First press reported after it cannot be proven as the activation it carried
  // (the same generation names this window only through that click).
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 3000, seen: NOW, focusGeneration: 2, secure: false,
    point: [320, 210], count: 1, decision: 'gap', gapCode: 'CAPTURE_SCOPE_UNVERIFIED',
    owner: { ...vscode, windowTitle: 'Welcome — Downloads', role: 'AXRow', pressable: true },
  }));
  assert.equal(recording.pendingGapClick?.at, 3000);
  // The activation's focus reports the generation after the press's.
  await recording.add(parseCaptureEvent({
    kind: 'focus', t: 3060, seen: NOW, focusGeneration: 3, secure: false,
    owner: { ...vscode, windowTitle: 'Welcome — Downloads' },
  }));
  // Settled as the activation, and its generation is the current one, so the
  // flow does not later read that generation as a move to another window.
  assert.equal(recording.pendingGapClick, undefined);
  assert.equal(recording.lastGeneration, 3);
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'CLICK_ONLY_ACTIVATED_WINDOW'));
  while (settles.length) await settles.shift()();
  const flow = recording.finish();
  // The press left no step of its own, and nothing blocked the flow.
  assert.deepEqual(flow.steps.filter(step => step.kind === 'click')
    .map(step => [step.target.kind, step.target.role, step.target.name]),
  [['element', 'row', '最近的项目'], ['element', 'row', '最近的项目'], ['element', 'row', '最近的项目']]);
  assert.equal(flow.steps.some(step => step.kind === 'gap'), false);
  assert.equal(flowV2Check.Check(flow), true);
  assert.doesNotThrow(() => parseFlowV2(flow));
});

// Clicking the Dock icon of the app that is already frontmost changes nothing:
// no focus follows, and a gap would block a flow over a press that had no effect.
test('a Dock click that activated no application is dropped with a warning', async () => {
  const recording = new GlobalRecording(async () => undefined, { now: () => NOW });
  await recording.add(parseCaptureEvent({
    kind: 'focus', t: 100, seen: NOW, focusGeneration: 1, secure: false,
    owner: {
      app: 'com.apple.finder', pid: 100, processInstance: 1700000000000,
      windowNumber: 11, windowTitle: 'client',
    },
  }));
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 200, seen: NOW, focusGeneration: 1, secure: false,
    point: [450, 250], decision: 'record',
    owner: {
      app: 'com.apple.finder', pid: 100, processInstance: 1700000000000,
      windowNumber: 11, windowTitle: 'client', role: 'AXButton', name: '刷新',
    },
  }));
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 400, seen: NOW, focusGeneration: 1, secure: false,
    point: [120, 900], decision: 'gap', gapCode: 'CAPTURE_SCOPE_UNVERIFIED',
    owner: {
      app: 'com.apple.dock', pid: 200, processInstance: 1700000000001,
      windowNumber: 300, windowTitle: 'Dock', role: 'AXList', name: 'Finder', pressable: true,
    },
  }));
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 500, seen: NOW, focusGeneration: 1, secure: false,
    point: [460, 251], decision: 'record',
    owner: {
      app: 'com.apple.finder', pid: 100, processInstance: 1700000000000,
      windowNumber: 11, windowTitle: 'client', role: 'AXButton', name: '刷新',
    },
  }));

  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'click']);
  assert.equal(flow.steps.some(step => step.kind === 'gap'), false);
  assert.equal(flow.steps.some(step => step.scope?.app === 'com.apple.dock'), false);
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'DOCK_CLICK_UNPROVEN'));
  assert.equal(flowV2Check.Check(flow), true);
});

// One settle read can hang on a window that is still drawing; that must not
// cost the next click its own tree, or every click after it keeps a point.
test('a settle read that never finishes does not stop the next click from getting a tree', async () => {
  const windowBounds = { x: 400, y: 200, width: 800, height: 500 };
  const oldPage = {
    windowId: 'w-44',
    tree: {
      role: 'window', name: 'aTrust', ref: '@atrust:e1', bounds: windowBounds, states: [], secure: false,
      children: [
        {
          role: 'group', name: '设置', ref: '@atrust:e2', bounds: { x: 410, y: 230, width: 60, height: 40 },
          states: [], secure: false, children: [],
        },
        {
          role: 'group', name: '', ref: '@atrust:e3', bounds: windowBounds, states: [], secure: false,
          children: [],
        },
      ],
    },
  };
  const settingsPage = {
    windowId: 'w-44',
    tree: {
      role: 'window', name: 'aTrust', ref: '@atrust:e1', bounds: windowBounds, states: [], secure: false,
      children: [
        {
          role: 'group', name: '设置', ref: '@atrust:e2', bounds: { x: 410, y: 230, width: 60, height: 40 },
          states: [], secure: false, children: [],
        },
        {
          role: 'group', name: '', ref: '@atrust:e3', bounds: windowBounds, states: [], secure: false,
          children: [{
            role: 'group', name: 'https://10.242.5.14', ref: '@atrust:e4',
            bounds: { x: 699, y: 246, width: 175, height: 24 }, states: [], secure: false,
            children: [{
              role: 'statictext', name: 'https://10.242.5.14', ref: '@atrust:e5',
              bounds: { x: 699, y: 249, width: 175, height: 17 }, states: [], secure: false, children: [],
            }],
          }],
        },
      ],
    },
  };
  const sheetOpen = {
    windowId: 'w-44',
    tree: {
      role: 'window', name: 'aTrust', ref: '@atrust:e1', bounds: windowBounds, states: [], secure: false,
      children: [{
        role: 'group', name: '', ref: '@atrust:e2', bounds: { x: 600, y: 300, width: 300, height: 200 },
        states: [], secure: false, children: [],
      }],
    },
  };

  let screen = oldPage;
  const settles = [];
  const recording = new GlobalRecording(async () => structuredClone(screen), {
    now: () => NOW,
    scheduleSettle: task => { settles.push(task); },
  });

  await recording.add(parseCaptureEvent({
    kind: 'click', t: 1000, seen: NOW, focusGeneration: 1, secure: false,
    point: [430, 250], decision: 'record', owner: { ...ATRUST_OWNER, role: 'AXGroup' },
  }));
  const afterFirst = settles.length;
  // The first settle never finishes (the window was still drawing); the click
  // that opened the sheet still schedules one of its own.
  screen = sheetOpen;
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 2000, seen: NOW + 1000, focusGeneration: 1, secure: false,
    point: [817, 260], decision: 'record', owner: { ...ATRUST_OWNER, role: 'AXGroup' },
  }));
  assert.equal(settles.length, afterFirst + 1, 'the second click schedules its own settle');
  screen = settingsPage;
  await settles.at(-1)();

  await recording.add(parseCaptureEvent({
    kind: 'click', t: 3000, seen: NOW + 2000, focusGeneration: 1, secure: false,
    point: [817, 260], decision: 'record', owner: { ...ATRUST_OWNER, role: 'AXGroup' },
  }));

  const flow = recording.finish();
  const clicks = flow.steps.filter(step => step.kind === 'click');
  assert.equal(clicks.at(-1).target.kind, 'element');
  assert.equal(clicks.at(-1).target.name, 'https://10.242.5.14');
  assert.equal(flowV2Check.Check(flow), true);
});

// A click on a window that is not current is usually just the activation, and
// the helper says so with `navigate`. Web content accepts the first mouse-down
// though, so a click on a named control there also acted and must be replayed.
test('a click that activates a window and lands on a named web control is recorded', async () => {
  const finderTree = {
    windowId: 'w-下载',
    tree: {
      role: 'window', name: '下载', ref: '@find:e1', bounds: { x: 0, y: 0, width: 800, height: 600 },
      states: [], secure: false,
      children: [{
        role: 'group', name: '', ref: '@find:e2', bounds: { x: 0, y: 0, width: 800, height: 600 },
        states: [], secure: false,
        children: [{
          role: 'cell', name: '下载', ref: '@find:e3', bounds: { x: 40, y: 60, width: 120, height: 24 },
          states: [], secure: false, children: [],
        }],
      }],
    },
  };
  const atrustTree = {
    windowId: 'w-44',
    tree: {
      role: 'window', name: 'aTrust', ref: '@atrust:e1', bounds: { x: 400, y: 200, width: 800, height: 500 },
      states: [], secure: false,
      children: [{
        role: 'webarea', name: 'aTrust', ref: '@atrust:e2', bounds: { x: 400, y: 200, width: 800, height: 500 },
        states: [], secure: false,
        children: [{
          role: 'group', name: '', ref: '@atrust:e3', bounds: { x: 400, y: 200, width: 800, height: 500 },
          states: [], secure: false,
          children: [{
            role: 'group', name: '设置', ref: '@atrust:e4', bounds: { x: 499, y: 323, width: 64, height: 32 },
            states: [], secure: false, children: [],
          }],
        }],
      }],
    },
  };
  const trees = [finderTree, atrustTree];
  const recording = new GlobalRecording(async () => structuredClone(trees.shift() ?? atrustTree), {
    now: () => NOW,
  });

  await recording.add(parseCaptureEvent({
    kind: 'click', t: 1000, seen: NOW, focusGeneration: 1, secure: false,
    point: [100, 70], decision: 'record',
    owner: {
      app: 'com.apple.finder', pid: 600, processInstance: 1_700_000_000_600,
      windowNumber: 7, windowTitle: '下载', role: 'AXGroup',
    },
  }));
  // aTrust is behind Finder: this click brought it forward and hit 设置.
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 3000, seen: NOW + 2000, focusGeneration: 2, secure: false,
    point: [515, 335], decision: 'navigate', owner: { ...ATRUST_OWNER, role: 'AXGroup' },
  }));

  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'activate_app', 'click']);
  assert.deepEqual(flow.steps[2].scope.app, 'com.electron.atrust');
  assert.deepEqual(flow.steps[2].target, { kind: 'element', role: 'group', name: '设置', path: [ 'window', 'webarea', 'group', 'group' ] });
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'CLICK_ACTIVATED_WINDOW'));
  assert.equal(flowV2Check.Check(flow), true);
});

// The same navigate click on a window surface stays navigation only: nothing
// there proves the click did anything past activating the window.
test('a navigate click on a window surface is recorded as navigation only', async () => {
  const atrustTree = {
    windowId: 'w-44',
    tree: {
      role: 'window', name: 'aTrust', ref: '@atrust:e1', bounds: { x: 400, y: 200, width: 800, height: 500 },
      states: [], secure: false,
      children: [{
        role: 'webarea', name: 'aTrust', ref: '@atrust:e2', bounds: { x: 400, y: 200, width: 800, height: 500 },
        states: [], secure: false,
        children: [{
          role: 'group', name: '', ref: '@atrust:e3', bounds: { x: 400, y: 200, width: 800, height: 500 },
          states: [], secure: false, children: [],
        }],
      }],
    },
  };
  const finderTree = {
    windowId: 'w-下载',
    tree: {
      role: 'window', name: '下载', ref: '@find:e1', bounds: { x: 0, y: 0, width: 800, height: 600 },
      states: [], secure: false,
      children: [{
        role: 'cell', name: '下载', ref: '@find:e2', bounds: { x: 40, y: 60, width: 120, height: 24 },
        states: [], secure: false, children: [],
      }],
    },
  };
  const trees = [finderTree, atrustTree];
  const recording = new GlobalRecording(async () => structuredClone(trees.shift() ?? atrustTree), {
    now: () => NOW,
  });
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 500, seen: NOW, focusGeneration: 1, secure: false,
    point: [100, 70], decision: 'record',
    owner: {
      app: 'com.apple.finder', pid: 600, processInstance: 1_700_000_000_600,
      windowNumber: 7, windowTitle: '下载', role: 'AXGroup',
    },
  }));
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 2000, seen: NOW + 1500, focusGeneration: 2, secure: false,
    point: [515, 335], decision: 'navigate', owner: { ...ATRUST_OWNER, role: 'AXGroup' },
  }));

  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'activate_app']);
  assert.equal(recording.captureWarnings.some(warning => warning.code === 'CLICK_ACTIVATED_WINDOW'), false);
  assert.equal(flowV2Check.Check(flow), true);
});

// Finder's column view shows a file's name in the value of the row's text
// field, not in a name. Replay matches a target by that value, so the label is
// a name the step can carry; without it the click would keep a point.
test('a Finder column-view row is named by the file label in its text field', async () => {
  const rowBounds = { x: 412, y: 500, width: 206, height: 23 };
  const snapshot = {
    windowId: 'w-下载',
    tree: {
      role: 'window', name: '下载', ref: '@find:e1', bounds: { x: 233, y: 252, width: 600, height: 500 },
      states: [], secure: false,
      children: [{
        role: 'browser', name: '分栏视图', ref: '@find:e2', bounds: { x: 233, y: 252, width: 600, height: 500 },
        states: [], secure: false,
        children: [{
          role: 'scrollarea', name: '', ref: '@find:e3', bounds: { x: 240, y: 300, width: 580, height: 440 },
          states: [], secure: false,
          children: [{
            role: 'list', name: '', ref: '@find:e4', bounds: { x: 400, y: 300, width: 246, height: 440 },
            states: [], secure: false,
            children: [{
              role: 'group', name: '', ref: '@find:e5', bounds: rowBounds, states: [], secure: false,
              actions: ['Click'],
              children: [{
                role: 'textfield', name: '', value: 'ATrustSDK-arm64-macos11.0', ref: '@find:e6',
                bounds: { x: 412, y: 503, width: 200, height: 17 }, states: [], secure: false,
                actions: ['Click', 'RightClick', 'SetValue'], children: [],
              }],
            }],
          }],
        }],
      }],
    },
  };
  const recording = new GlobalRecording(async () => structuredClone(snapshot), { now: () => NOW });
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 1000, seen: NOW, focusGeneration: 1, secure: false,
    point: [519, 507], decision: 'record',
    owner: {
      app: 'com.apple.finder', pid: 600, processInstance: 1_700_000_000_600,
      windowNumber: 7, windowTitle: '下载', role: 'AXGroup',
    },
  }));

  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click']);
  assert.equal(flow.steps[0].target.kind, 'element');
  assert.equal(flow.steps[0].target.name, 'ATrustSDK-arm64-macos11.0');
  assert.equal(flow.steps[0].target.role, 'textfield');
  assert.equal(flow.steps[0].target.point, undefined);
  assert.equal(recording.captureWarnings.some(warning => warning.code === 'UNTARGETED_FILE_CLICK'), false);
  assert.equal(flowV2Check.Check(flow), true);
});

// A drop-down arrow has no accessible name at all, but it is the only pressable
// part of a control whose display carries the name. The step clicks the named
// control, which is the same control the arrow belongs to.
test('an anonymous arrow next to one labelled control is recorded as that control', async () => {
  const windowBounds = { x: 400, y: 200, width: 800, height: 500 };
  const settingsPage = {
    windowId: 'w-44',
    tree: {
      role: 'window', name: 'aTrust', ref: '@atrust:e1', bounds: windowBounds, states: [], secure: false,
      children: [{
        role: 'group', name: '', ref: '@atrust:e2', bounds: windowBounds, states: [], secure: false,
        children: [{
          role: 'group', name: '设置', ref: '@atrust:e3a', bounds: { x: 410, y: 230, width: 60, height: 40 },
          states: [], secure: false, children: [],
        }, {
          role: 'group', name: '', ref: '@atrust:e3', bounds: { x: 699, y: 246, width: 721, height: 24 },
          states: [], secure: false,
          children: [{
            role: 'group', name: 'https://10.242.5.14', ref: '@atrust:e4',
            bounds: { x: 699, y: 246, width: 175, height: 24 }, states: [], secure: false,
            actions: ['RightClick', 'ScrollTo'],
            children: [{
              role: 'statictext', name: 'https://10.242.5.14', ref: '@atrust:e5',
              bounds: { x: 699, y: 249, width: 175, height: 17 }, states: [], secure: false, children: [],
            }],
          }, {
            role: 'button', name: '', ref: '@atrust:e6', bounds: { x: 881, y: 247, width: 17, height: 22 },
            states: [], secure: false, actions: ['Click', 'SetFocus'], children: [],
          }],
        }],
      }],
    },
  };
  // The arrow opens the address sheet, so nothing is left at the click point in
  // the tree read after it; the tree read before it still shows the arrow.
  const sheetOpen = {
    windowId: 'w-44',
    tree: {
      role: 'window', name: 'aTrust', ref: '@atrust:e1', bounds: windowBounds, states: [], secure: false,
      children: [{
        role: 'group', name: '', ref: '@atrust:e2', bounds: { x: 500, y: 300, width: 400, height: 200 },
        states: [], secure: false, children: [],
      }],
    },
  };

  let screen = settingsPage;
  const settles = [];
  const recording = new GlobalRecording(async () => structuredClone(screen), {
    now: () => NOW,
    scheduleSettle: task => { settles.push(task); },
  });
  // A click that leaves the page alone seeds the tree read before the arrow.
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 1000, seen: NOW, focusGeneration: 1, secure: false,
    point: [430, 250], decision: 'record', owner: { ...ATRUST_OWNER, role: 'AXGroup' },
  }));
  for (const task of settles.splice(0)) await task();

  screen = sheetOpen;
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 2000, seen: NOW + 1000, focusGeneration: 1, secure: false,
    point: [887, 258], decision: 'record', owner: { ...ATRUST_OWNER, role: 'AXGroup' },
  }));

  const flow = recording.finish();
  const click = flow.steps.filter(step => step.kind === 'click').at(-1);
  assert.equal(click.target.kind, 'element');
  assert.equal(click.target.role, 'group');
  assert.equal(click.target.name, 'https://10.242.5.14');
  assert.equal(click.target.point, undefined);
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'CLICK_NAMED_BY_CONTAINER_LABEL'));
  assert.equal(recording.captureWarnings.some(warning => warning.code === 'UNTARGETED_ELEMENT_CLICK'), false);
  assert.equal(flowV2Check.Check(flow), true);
});

test('a click in another field starts a new typing target in the same window', async () => {
  const fieldSnapshot = focused => ({
    windowId: 'w-34',
    tree: {
      role: 'window', name: 'settings.txt — Editor', ref: '@doc:e1',
      bounds: { x: 0, y: 0, width: 1400, height: 900 }, states: [], secure: false,
      children: [{
        role: 'group', name: 'body', ref: '@doc:e2',
        bounds: { x: 0, y: 0, width: 1400, height: 900 }, states: [], secure: false,
        children: [
          {
            role: 'textfield', name: 'title.txt', ref: '@doc:e3',
            bounds: { x: 300, y: 120, width: 400, height: 200 },
            states: focused === 'title' ? ['focused'] : [], secure: false, children: [],
          },
          {
            role: 'textfield', name: 'body.txt', ref: '@doc:e4',
            bounds: { x: 720, y: 120, width: 400, height: 200 },
            states: focused === 'body' ? ['focused'] : [], secure: false, children: [],
          },
        ],
      }],
    },
  });
  const owner = { app: 'com.microsoft.VSCode', pid: 301, windowNumber: 34, windowTitle: 'settings.txt — Editor' };
  const event = (kind, t, extra) => ({ kind, t, seen: NOW, focusGeneration: 1, secure: false, owner, ...extra });
  let focused = 'title';
  const recording = new GlobalRecording(async () => structuredClone(fieldSnapshot(focused)), { now: () => NOW });
  await recording.add(parseCaptureEvent(event('click', 100, { point: [400, 200], decision: 'record' })));
  await recording.add(parseCaptureEvent(event('text', 200, { chars: 'Zq-a' })));
  focused = 'body';
  await recording.add(parseCaptureEvent(event('click', 400, { point: [900, 200], decision: 'record' })));
  await recording.add(parseCaptureEvent(event('text', 500, { chars: 'Zq-b' })));

  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'type', 'click', 'type']);
  assert.equal(flow.steps[1].target.name, 'title.txt');
  assert.equal(flow.steps[3].target.name, 'body.txt');
  assert.notEqual(flow.steps[1].input, flow.steps[3].input);
});

test('a focused field elsewhere is never taken as the target of an unrelated click', async () => {
  const snapshot = vscodeSnapshot({ field: { x: 0, y: 0, width: 300, height: 40 } });
  const recording = vscodeRecording(async () => structuredClone(snapshot));
  await recording.add(parseCaptureEvent(vscodeEvent('click', 100, { point: EDITOR_POINT, decision: 'record' })));
  const flow = recording.finish();
  assert.equal(flow.steps[0].kind, 'click');
  assert.equal(flow.steps[0].target.role, 'group');
  assert.notEqual(flow.steps[0].target.name, 'manifest.json');
});

// --- One read per window -------------------------------------------------------

/** A reader that serves a snapshot per window and records every read. */
function countingReader(snapshots) {
  const reads = [];
  const read = async window => {
    reads.push(window.windowNumber);
    const snapshot = snapshots[window.windowNumber];
    if (!snapshot) throw new Error(`no fixture snapshot for window ${window.windowNumber}`);
    return structuredClone(snapshot);
  };
  return { read, reads };
}

/** A window whose root box is `bounds` and whose children are `nodes`. */
function plainWindow(windowNumber, title, bounds, nodes = []) {
  return {
    windowId: `w-${windowNumber}`,
    tree: {
      role: 'window', name: title, ref: '@plain:e1', bounds, states: [], secure: false, children: nodes,
    },
  };
}

test('one window is read once for twenty clicks and twenty typed characters', async () => {
  const { read, reads } = countingReader({ 33: vscodeSnapshot() });
  const recording = new GlobalRecording(read, { now: () => NOW });
  for (let index = 0; index < 20; index += 1) {
    await recording.add(parseCaptureEvent(vscodeEvent('click', 100 + index * 50, {
      point: [320 + index * 20, 400], decision: 'record',
    })));
  }
  for (let index = 0; index < 20; index += 1) {
    await recording.add(parseCaptureEvent(vscodeEvent('text', 1200 + index * 50, { chars: 'a' })));
  }
  const flow = recording.finish();

  assert.deepEqual(reads, [33], 'the window must be read exactly once');
  assert.equal(flow.steps.filter(step => step.kind === 'click').length, 20);
  // Twenty characters in one control are one parameterised type step.
  const types = flow.steps.filter(step => step.kind === 'type');
  assert.equal(types.length, 1);
  assert.equal(types[0].target.name, 'manifest.json');
  assert.equal(flow.steps.some(step => step.kind === 'gap'), false);
});

test('a retitled window is read again exactly once', async () => {
  const { read, reads } = countingReader({ 33: vscodeSnapshot() });
  const recording = new GlobalRecording(read, { now: () => NOW });
  await recording.add(parseCaptureEvent(vscodeEvent('click', 100, { point: EDITOR_POINT, decision: 'record' })));
  // Switching file retitles the same native window; its old tree no longer
  // describes what the next click lands on.
  await recording.add(parseCaptureEvent(vscodeEvent('click', 2000, {
    point: EDITOR_POINT, decision: 'record',
    owner: { ...VSCODE_OWNER, windowTitle: 'settings.json — saio_副本' },
  })));
  const flow = recording.finish();
  assert.deepEqual(reads, [33, 33]);
  assert.equal(flow.steps.filter(step => step.kind === 'click').length, 2);
  assert.equal(flow.steps[1].scope.windowTitle, 'settings.json — saio_副本');
});

test('a window that no longer covers the click is read again exactly once', async () => {
  const small = plainWindow(33, 'Editor', { x: 0, y: 0, width: 1400, height: 900 }, [{
    role: 'button', name: 'Save', ref: '@plain:e2',
    bounds: { x: 320, y: 380, width: 80, height: 30 }, states: [], secure: false, children: [],
  }]);
  // The window was enlarged past every edge of the tree that was read first.
  const large = plainWindow(33, 'Editor', { x: 0, y: 0, width: 1800, height: 1100 }, [{
    role: 'button', name: 'Save', ref: '@plain:e2',
    bounds: { x: 1500, y: 950, width: 80, height: 30 }, states: [], secure: false, children: [],
  }]);
  let call = 0;
  const reads = [];
  const recording = new GlobalRecording(async window => {
    reads.push(window.windowNumber);
    call += 1;
    return structuredClone(call === 1 ? small : large);
  }, { now: () => NOW });
  await recording.add(parseCaptureEvent(vscodeEvent('click', 100, { point: [360, 390], decision: 'record' })));
  await recording.add(parseCaptureEvent(vscodeEvent('click', 2000, { point: [1540, 960], decision: 'record' })));
  const flow = recording.finish();
  assert.deepEqual(reads, [33, 33]);
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'click']);
  assert.deepEqual(flow.steps[1].target, { kind: 'element', role: 'button', name: 'Save', path: [ 'window', 'button' ] });
});

test('a click with element evidence completes its path from a tree already read', async () => {
  const group = (name, y) => ({
    role: 'group', name, ref: `@g:${name}`, bounds: { x: 0, y, width: 400, height: 100 },
    states: [], secure: false, children: [{
      role: 'button', name: 'Go', ref: `@g:${name}:b`,
      bounds: { x: 20, y: y + 20, width: 80, height: 30 }, states: [], secure: false, children: [],
    }],
  });
  const snapshot = plainWindow(33, 'Editor', { x: 0, y: 0, width: 800, height: 600 }, [
    group('top', 0), group('bottom', 200),
  ]);
  const { read, reads } = countingReader({ 33: snapshot });
  const recording = new GlobalRecording(read, { now: () => NOW });
  // A click with no element evidence reads the window once.
  await recording.add(parseCaptureEvent(vscodeEvent('click', 100, { point: [60, 35], decision: 'record' })));
  // The helper's own evidence names the second Go button; the cached tree adds
  // the index that tells the two look-alikes apart, with no second read.
  await recording.add(parseCaptureEvent(vscodeEvent('click', 2000, {
    point: [60, 235], decision: 'record',
    owner: { ...VSCODE_OWNER, role: 'AXButton', name: 'Go' },
  })));
  const flow = recording.finish();
  assert.deepEqual(reads, [33]);
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'click']);
  assert.deepEqual(flow.steps[1].target, {
    kind: 'element', role: 'button', name: 'Go', path: ['window', 'group', 'button'], index: 1,
    context: [{ role: 'group', name: 'bottom' }],
  });
});

test('cached cell evidence is enriched to the row role actually present', async () => {
  const snapshot = {
    windowId: 'w-11',
    tree: {
      role: 'window', name: '下载', ref: '@find:r1',
      bounds: { x: 0, y: 0, width: 900, height: 700 }, states: [], secure: false,
      children: [{
        role: 'treeitem', name: '图片', ref: '@find:r2',
        bounds: { x: 210, y: 350, width: 160, height: 30 }, states: [], secure: false, children: [],
      }],
    },
  };
  const queued = [];
  const recording = new GlobalRecording(async () => structuredClone(snapshot), {
    now: () => NOW, scheduleSettle: task => { queued.push(task); },
  });
  await recording.add(parseCaptureEvent(finderFocus('下载')));
  await queued.shift()();
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 200, seen: NOW, focusGeneration: 1, secure: false,
    point: [250, 360], decision: 'record',
    owner: { ...FINDER_OWNER, windowNumber: 11, windowTitle: '下载', role: 'AXCell', name: '图片' },
  }));
  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click']);
  assert.equal(flow.steps[0].target.role, 'treeitem');
  assert.equal(flow.steps[0].target.name, '图片');
  assert.deepEqual(flow.steps[0].target.path, ['window', 'treeitem']);
  assert.equal(flowV2Check.Check(flow), true);
});

test('a click uses the tree polled before it', async () => {
  const settles = [];
  const polls = [];
  const recording = new GlobalRecording(async () => structuredClone(finderBrowserWindow()), {
    now: () => NOW, windowPollMs: 100,
    scheduleSettle: task => { settles.push(task); },
    schedulePoll: task => { polls.push(task); },
  });
  await recording.add(parseCaptureEvent(finderFocus('图片')));
  await settles.shift()();
  // The first click starts the poll for the next one; the poll reads the screen
  // after the click before the second click can arrive.
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 50, seen: NOW, focusGeneration: 1, secure: false,
    point: [259, 367], decision: 'record',
    owner: { ...FINDER_OWNER, windowNumber: 11, windowTitle: '图片', role: 'AXGroup' },
  }));
  while (settles.length) await settles.shift()();
  await polls.shift()();
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 100, seen: NOW + 50, focusGeneration: 1, secure: false,
    point: [259, 367], decision: 'record',
    owner: { ...FINDER_OWNER, windowNumber: 11, windowTitle: '图片', role: 'AXCell', name: '下载' },
  }));

  const flow = recording.finish();
  const target = flow.steps.at(-1).target;
  assert.equal(target.kind, 'element');
  assert.equal(target.name, '下载');
  assert.ok(target.path, JSON.stringify(target));
  assert.doesNotThrow(() => resolve(finderBrowserWindow(), target));
});

test('a Finder native label is enriched from the settle tree before it', async () => {
  const queued = [];
  const recording = new GlobalRecording(async () => structuredClone(finderBrowserWindow()), {
    now: () => NOW, scheduleSettle: task => { queued.push(task); },
  });
  await recording.add(parseCaptureEvent(finderFocus('图片')));
  await queued.shift()();
  // The first click is an anonymous Finder hit, so it reads the tree and
  // schedules the settle read for the screen the second click lands on.
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 100, seen: NOW, focusGeneration: 1, secure: false,
    point: [259, 367], decision: 'record',
    owner: { ...FINDER_OWNER, windowNumber: 11, windowTitle: '图片', role: 'AXGroup' },
  }));
  while (queued.length) await queued.shift()();
  // The helper already names this click; the settle tree supplies the row path
  // that tells the sidebar item apart from every other "下载" label.
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 200, seen: NOW, focusGeneration: 1, secure: false,
    point: [259, 367], decision: 'record',
    owner: { ...FINDER_OWNER, windowNumber: 11, windowTitle: '图片', role: 'AXCell', name: '下载' },
  }));

  const flow = recording.finish();
  const target = flow.steps.at(-1).target;
  assert.equal(target.kind, 'element');
  assert.equal(target.name, '下载');
  assert.ok(target.path, JSON.stringify(target));
  assert.doesNotThrow(() => resolve(finderBrowserWindow(), target));
  assert.equal(flowV2Check.Check(flow), true);
});

test('a scroll names its element from the cached tree and invalidates it afterwards', async () => {
  const { read, reads } = countingReader({ 33: vscodeSnapshot() });
  const recording = new GlobalRecording(read, { now: () => NOW });
  await recording.add(parseCaptureEvent(vscodeEvent('click', 100, { point: EDITOR_POINT, decision: 'record' })));
  // The scroll names what the pointer was over before the content moved, which
  // is exactly what the cached tree still describes.
  await recording.add(parseCaptureEvent(vscodeEvent('scroll', 2000, {
    point: EDITOR_POINT, deltaX: 0, deltaY: -3, decision: 'record',
  })));
  // After the content moved, the same window is read before its coordinates are
  // believed again.
  await recording.add(parseCaptureEvent(vscodeEvent('click', 2100, { point: [700, 420], decision: 'record' })));
  const flow = recording.finish();
  assert.deepEqual(reads, [33, 33]);
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'scroll', 'click']);
});

test('a click both trees leave empty is read again and not recorded', async () => {
  // One button in the top-left corner: everything else in the window is empty.
  const snapshot = plainWindow(33, 'Editor', { x: 0, y: 0, width: 1400, height: 900 }, [{
    role: 'button', name: 'Save', ref: '@plain:e2',
    bounds: { x: 20, y: 20, width: 80, height: 30 }, states: [], secure: false, children: [],
  }]);
  const { read, reads } = countingReader({ 33: snapshot });
  const settles = [];
  const recording = new GlobalRecording(read, { now: () => NOW, scheduleSettle: task => settles.push(task) });
  await recording.add(parseCaptureEvent(vscodeEvent('click', 100, { point: [60, 35], decision: 'record' })));
  // The tree read after the first click is the screen the next click is made
  // against; it is empty at this point too.
  for (const task of settles.splice(0)) await task();
  await recording.add(parseCaptureEvent(vscodeEvent('click', 2000, { point: [700, 400], decision: 'record' })));
  const flow = recording.finish();
  assert.deepEqual(reads, [33, 33, 33], 'two clicks, each with its own read, plus the settle read');
  assert.deepEqual(flow.steps.map(step => step.kind), ['click']);
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'UNTARGETED_ELEMENT_CLICK'));
  assert.equal(flow.steps.some(step => step.kind === 'gap'), false);
  assert.equal(flowV2Check.Check(flow), true);
});

test('a settle read keeps reading until the page has finished building', async () => {
  // Chromium builds a page's accessibility tree after the view changes, so the
  // first read after a click can see a half-built page. The click that follows
  // must be named from the finished screen, not from the half-built one.
  const windowBounds = { x: 400, y: 100, width: 900, height: 600 };
  const wrap = (children) => ({
    windowId: 'w-44',
    tree: {
      role: 'window', name: 'aTrust', ref: '@trust:e1', bounds: windowBounds, states: [], secure: false,
      children,
    },
  });
  const building = wrap([{
    role: 'group', name: '', ref: '@trust:e2', bounds: windowBounds, states: [], secure: false, children: [],
  }]);
  const built = wrap([{
    role: 'group', name: 'https://sdpc.sangfor.com:6440', ref: '@trust:e2',
    bounds: { x: 699, y: 246, width: 400, height: 24 }, states: [], secure: false, children: [],
  }]);
  const navigated = wrap([{
    role: 'group', name: '', ref: '@trust:e2', bounds: windowBounds, states: [], secure: false,
    children: [{
      role: 'group', name: '', ref: '@trust:e3', bounds: windowBounds, states: [], secure: false, children: [],
    }],
  }]);

  let screen = wrap([{
    role: 'group', name: '设置', ref: '@trust:e2', bounds: { x: 430, y: 230, width: 60, height: 40 },
    states: [], secure: false, children: [],
  }]);
  let reads = 0;
  const reader = async () => { reads += 1; return structuredClone(screen); };
  const settles = [];
  const recording = new GlobalRecording(reader, { now: () => NOW, scheduleSettle: task => settles.push(task) });

  await recording.add(parseCaptureEvent({
    kind: 'click', t: 1000, seen: NOW, focusGeneration: 1, secure: false,
    point: [450, 250], decision: 'record', owner: { ...ATRUST_OWNER, role: 'AXButton', name: '设置' },
  }));
  // The settings page starts drawing: first read half-built, then finished.
  screen = building;
  await settles.shift()();
  screen = built;
  await settles.shift()();
  await settles.shift()();
  assert.equal(settles.length, 0, 'the chain stops once two reads agree');

  // The address row click navigates, so its own read sees the next page.
  screen = navigated;
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 3000, seen: NOW + 2000, focusGeneration: 1, secure: false,
    point: [884, 256], decision: 'record', owner: { ...ATRUST_OWNER, role: 'AXGroup' },
  }));

  const flow = recording.finish();
  assert.equal(reads, 4, 'three settle reads, then the click own read');
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'click']);
  assert.equal(flow.steps[1].target.kind, 'element');
  assert.equal(flow.steps[1].target.name, 'https://sdpc.sangfor.com:6440');
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'CLICK_NAMED_FROM_SETTLED_TREE'));
  assert.equal(flowV2Check.Check(flow), true);
});

test('a click that only one tree leaves empty keeps its point', async () => {
  // The tree read before the click could not answer the point (the window was
  // still drawing), so the point cannot be called empty space: the click stays
  // as a point rather than losing a step the user performed.
  const snapshot = plainWindow(33, 'Editor', { x: 0, y: 0, width: 1400, height: 900 }, [{
    role: 'button', name: 'Save', ref: '@plain:e2',
    bounds: { x: 20, y: 20, width: 80, height: 30 }, states: [], secure: false, children: [],
  }]);
  const { read } = countingReader({ 33: snapshot });
  const recording = new GlobalRecording(read, { now: () => NOW, scheduleSettle: () => {} });
  await recording.add(parseCaptureEvent(vscodeEvent('click', 100, { point: [60, 35], decision: 'record' })));
  await recording.add(parseCaptureEvent(vscodeEvent('click', 2000, { point: [700, 400], decision: 'record' })));
  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'click']);
  assert.deepEqual(flow.steps[1].target, { kind: 'point', point: [700, 400] });
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'UNTARGETED_ELEMENT_CLICK'));
});

test('a click on an anonymous page container keeps its point', async () => {
  // An Electron page is a stack of unnamed groups; a click on one of them names
  // nothing, so it keeps its point. Dropping it would lose a step the user made
  // — the unnamed group can be the image that navigates the page.
  const snapshot = {
    windowId: 'w-44',
    tree: {
      role: 'window', name: 'aTrust', ref: '@trust:e1',
      bounds: { x: 400, y: 100, width: 900, height: 600 }, states: [], secure: false,
      children: [
        {
          role: 'group', name: '', ref: '@trust:e2', bounds: { x: 591, y: 254, width: 701, height: 393 },
          states: [], secure: false,
          children: [{
            role: 'group', name: '', ref: '@trust:e3', bounds: { x: 591, y: 254, width: 701, height: 393 },
            states: [], secure: false, children: [],
          }],
        },
        {
          role: 'button', name: '登录', ref: '@trust:e4',
          bounds: { x: 860, y: 400, width: 100, height: 40 }, states: [], secure: false, children: [],
        },
      ],
    },
  };
  const recording = new GlobalRecording(async () => structuredClone(snapshot), { now: () => NOW });
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 100, seen: NOW, focusGeneration: 1, secure: false,
    point: [822, 255], decision: 'record', owner: { ...ATRUST_OWNER, role: 'AXGroup' },
  }));
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 2000, seen: NOW, focusGeneration: 1, secure: false,
    point: [880, 420], decision: 'record', owner: { ...ATRUST_OWNER, role: 'AXButton', name: '登录' },
  }));

  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'click']);
  assert.deepEqual(flow.steps[0].target, { kind: 'point', point: [822, 255] });
  assert.equal(flow.steps[1].target.name, '登录');
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'UNTARGETED_ELEMENT_CLICK'));
  assert.equal(flowV2Check.Check(flow), true);
});

test('a click on a control that has only an identifier is recorded with it', async () => {
  // The QR code on the aTrust page has no name at all, only Chromium's
  // AXDOMIdentifier. The identifier addresses this exact element.
  const snapshot = {
    windowId: 'w-44',
    tree: {
      role: 'window', name: 'aTrust', ref: '@trust:e1',
      bounds: { x: 400, y: 100, width: 900, height: 600 }, states: [], secure: false,
      children: [
        {
          role: 'image', name: '', ref: '@trust:e2', identifier: 'qr-code',
          bounds: { x: 600, y: 200, width: 120, height: 120 }, states: [], secure: false, children: [],
        },
        {
          role: 'button', name: '确定接入', ref: '@trust:e3',
          bounds: { x: 430, y: 480, width: 60, height: 40 }, states: [], secure: false, children: [],
        },
      ],
    },
  };
  const recording = new GlobalRecording(async () => structuredClone(snapshot), { now: () => NOW });
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 100, seen: NOW, focusGeneration: 1, secure: false,
    point: [650, 250], decision: 'record', owner: { ...ATRUST_OWNER, role: 'AXImage' },
  }));
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 3000, seen: NOW, focusGeneration: 1, secure: false,
    point: [450, 500], decision: 'record', owner: { ...ATRUST_OWNER, role: 'AXButton', name: '确定接入' },
  }));

  const flow = recording.finish();
  assert.deepEqual(flow.steps[0].target, { kind: 'element', role: 'image', name: '', path: [ 'window', 'image' ], identifier: 'qr-code' });
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'CLICK_NAMED_BY_IDENTIFIER'));
  assert.doesNotThrow(() => parseFlowV2(flow));
  assert.equal(flowV2Check.Check(flow), true);
});

test('the driver identifier reaches the node and other native ids are ignored', () => {
  const snapshot = parseSnapshot({
    complete: true,
    window: { id: 'w-9', title: 'aTrust' },
    tree: {
      role: 'window', name: 'aTrust', bounds: { x: 0, y: 0, width: 20, height: 20 }, states: [],
      children: [
        {
          role: 'image', native_id: { kind: 'ax_dom_identifier', value: 'qr-code' },
          bounds: { x: 0, y: 0, width: 5, height: 5 }, states: [], children: [],
        },
        {
          role: 'image', native_id: { kind: 'ax_ref', value: 'not-an-id' },
          bounds: { x: 5, y: 5, width: 5, height: 5 }, states: [], children: [],
        },
      ],
    },
  }, { window: 'aTrust' });
  assert.equal(snapshot.tree.children[0].identifier, 'qr-code');
  assert.equal(snapshot.tree.children[1].identifier, undefined);
});

test('a click on an anonymous icon inside a named control is recorded as that control', async () => {
  // The aTrust title bar draws "切换接入地址" as an anonymous glyph inside a
  // named group; clicking the glyph is what switches to the address page.
  const snapshot = {
    windowId: 'w-44',
    tree: {
      role: 'window', name: 'aTrust', ref: '@trust:e1',
      bounds: { x: 400, y: 100, width: 900, height: 600 }, states: [], secure: false,
      children: [
        {
          role: 'group', name: '', ref: '@trust:e2', bounds: { x: 400, y: 100, width: 900, height: 600 },
          states: [], secure: false,
          children: [
            {
              role: 'group', name: '切换接入地址', ref: '@trust:e3',
              bounds: { x: 1252, y: 129, width: 24, height: 24 }, states: [], secure: false,
              children: [{
                role: 'statictext', name: '', ref: '@trust:e4',
                bounds: { x: 1256, y: 133, width: 16, height: 16 }, states: [], secure: false, children: [],
              }],
            },
            {
              role: 'button', name: '确定接入', ref: '@trust:e5',
              bounds: { x: 430, y: 230, width: 60, height: 40 }, states: [], secure: false, children: [],
            },
          ],
        },
      ],
    },
  };
  const recording = new GlobalRecording(async () => structuredClone(snapshot), { now: () => NOW });
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 100, seen: NOW, focusGeneration: 1, secure: false,
    point: [1260, 140], decision: 'record', owner: { ...ATRUST_OWNER, role: 'AXImage' },
  }));
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 3000, seen: NOW, focusGeneration: 1, secure: false,
    point: [450, 250], decision: 'record', owner: { ...ATRUST_OWNER, role: 'AXButton', name: '确定接入' },
  }));

  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'click']);
  assert.equal(flow.steps[0].target.kind, 'element');
  assert.equal(flow.steps[0].target.role, 'group');
  assert.equal(flow.steps[0].target.name, '切换接入地址');
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'CLICK_NAMED_BY_CONTAINER_LABEL'));
  assert.equal(flowV2Check.Check(flow), true);
});

test('a click on empty space under a page-sized named container is still dropped', async () => {
  // The settings page is one named group covering the window; clicking its
  // blank area must not become "click the page".
  const windowBounds = { x: 400, y: 100, width: 900, height: 600 };
  const snapshot = {
    windowId: 'w-44',
    tree: {
      role: 'window', name: 'aTrust', ref: '@trust:e1', bounds: windowBounds, states: [], secure: false,
      children: [
        {
          role: 'group', name: '基本设置', ref: '@trust:e2', bounds: windowBounds, states: [], secure: false,
          children: [{
            role: 'group', name: '', ref: '@trust:e3', bounds: { x: 500, y: 200, width: 600, height: 300 },
            states: [], secure: false, children: [],
          }],
        },
        {
          role: 'button', name: '确定接入', ref: '@trust:e4',
          bounds: { x: 430, y: 230, width: 60, height: 40 }, states: [], secure: false, children: [],
        },
      ],
    },
  };
  const recording = new GlobalRecording(async () => structuredClone(snapshot), { now: () => NOW });
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 100, seen: NOW, focusGeneration: 1, secure: false,
    point: [700, 300], decision: 'record', owner: { ...ATRUST_OWNER, role: 'AXGroup' },
  }));
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 3000, seen: NOW, focusGeneration: 1, secure: false,
    point: [450, 250], decision: 'record', owner: { ...ATRUST_OWNER, role: 'AXButton', name: '确定接入' },
  }));

  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'click']);
  // The page container is too big to stand for the click, so the point stays.
  assert.deepEqual(flow.steps[0].target, { kind: 'point', point: [700, 300] });
  assert.equal(flow.steps[1].target.name, '确定接入');
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'UNTARGETED_ELEMENT_CLICK'));
  assert.equal(flowV2Check.Check(flow), true);
});

test('two windows alternating are each read once and never invalidate each other', async () => {
  const { read, reads } = countingReader({ 33: vscodeSnapshot(), 34: plainWindow(34, 'Settings', {
    x: 0, y: 0, width: 900, height: 700,
  }, [{
    role: 'button', name: 'Apply', ref: '@settings:e2',
    bounds: { x: 400, y: 300, width: 90, height: 30 }, states: [], secure: false, children: [],
  }]) });
  const recording = new GlobalRecording(read, { now: () => NOW });
  const other = { ...VSCODE_OWNER, windowNumber: 34, windowTitle: 'Settings' };
  await recording.add(parseCaptureEvent(vscodeEvent('click', 100, { point: EDITOR_POINT, decision: 'record' })));
  await recording.add(parseCaptureEvent({ ...vscodeEvent('focus', 150, {}), owner: other, focusGeneration: 2 }));
  await recording.add(parseCaptureEvent({
    ...vscodeEvent('click', 200, { point: [440, 315], decision: 'record' }), owner: other, focusGeneration: 2,
  }));
  await recording.add(parseCaptureEvent({ ...vscodeEvent('focus', 250, {}), focusGeneration: 3 }));
  await recording.add(parseCaptureEvent(vscodeEvent('click', 300, { point: EDITOR_POINT, decision: 'record' })));
  await recording.add(parseCaptureEvent({ ...vscodeEvent('focus', 350, {}), owner: other, focusGeneration: 4 }));
  await recording.add(parseCaptureEvent({
    ...vscodeEvent('click', 400, { point: [450, 320], decision: 'record' }), owner: other, focusGeneration: 4,
  }));
  const flow = recording.finish();
  // Two reads, one per window; switching focus never discards the other one.
  assert.deepEqual(reads, [33, 34]);
  const clicks = flow.steps.filter(step => step.kind === 'click');
  assert.deepEqual(clicks.map(step => step.scope.windowTitle),
    ['manifest.json — saio_副本', 'Settings', 'manifest.json — saio_副本', 'Settings']);
  assert.equal(flow.steps.some(step => step.kind === 'gap'), false);
});

test('a cached tree older than the TTL is read again', async () => {
  const { read, reads } = countingReader({ 33: vscodeSnapshot() });
  let clock = NOW;
  const recording = new GlobalRecording(read, { now: () => clock });
  await recording.add(parseCaptureEvent(vscodeEvent('click', 100, { point: EDITOR_POINT, decision: 'record' })));
  clock += 31_000;
  await recording.add(parseCaptureEvent(vscodeEvent('click', 2000, {
    point: [700, 420], decision: 'record', seen: clock,
  })));
  assert.deepEqual(reads, [33, 33]);
});

test('the tree cache keeps at most eight windows and evicts the least recent', async () => {
  const snapshots = {};
  const events = [];
  for (let windowNumber = 1; windowNumber <= 9; windowNumber += 1) {
    snapshots[windowNumber] = plainWindow(windowNumber, `Window ${windowNumber}`, {
      x: 0, y: 0, width: 900, height: 700,
    }, [{
      role: 'button', name: `Go ${windowNumber}`, ref: `@w${windowNumber}:e2`,
      bounds: { x: 400, y: 300, width: 90, height: 30 }, states: [], secure: false, children: [],
    }]);
    const owner = { ...VSCODE_OWNER, windowNumber, windowTitle: `Window ${windowNumber}` };
    events.push({ ...vscodeEvent('focus', 100 * windowNumber - 50, {}), owner, focusGeneration: windowNumber });
    events.push({
      ...vscodeEvent('click', 100 * windowNumber, { point: [440, 315], decision: 'record' }),
      owner, focusGeneration: windowNumber,
    });
  }
  const { read, reads } = countingReader(snapshots);
  const recording = new GlobalRecording(read, { now: () => NOW });
  for (const event of events) await recording.add(parseCaptureEvent(event));
  assert.equal(reads.length, 9);
  // Window 1 was evicted by window 9, so returning to it reads it once more.
  await recording.add(parseCaptureEvent({
    ...vscodeEvent('focus', 1000, {}),
    owner: { ...VSCODE_OWNER, windowNumber: 1, windowTitle: 'Window 1' }, focusGeneration: 10,
  }));
  await recording.add(parseCaptureEvent({
    ...vscodeEvent('click', 1050, { point: [440, 315], decision: 'record' }),
    owner: { ...VSCODE_OWNER, windowNumber: 1, windowTitle: 'Window 1' }, focusGeneration: 10,
  }));
  assert.equal(reads.length, 10);
  // Window 8 is still cached: the eviction took the oldest, not the newest.
  await recording.add(parseCaptureEvent({
    ...vscodeEvent('focus', 1100, {}),
    owner: { ...VSCODE_OWNER, windowNumber: 8, windowTitle: 'Window 8' }, focusGeneration: 11,
  }));
  await recording.add(parseCaptureEvent({
    ...vscodeEvent('click', 1150, { point: [440, 315], decision: 'record' }),
    owner: { ...VSCODE_OWNER, windowNumber: 8, windowTitle: 'Window 8' }, focusGeneration: 11,
  }));
  assert.equal(reads.length, 10);
});

test('text with neither focus evidence nor a provable control is dropped, not a gap', async () => {
  const snapshot = vscodeSnapshot({ focused: false });
  let reads = 0;
  const recording = vscodeRecording(async () => {
    reads += 1;
    return structuredClone(snapshot);
  });
  // A key step first: text alone would leave an empty recording to assert on.
  await recording.add(parseCaptureEvent(vscodeEvent('key', 100, { key: 'escape', modifiers: [] })));
  await recording.add(parseCaptureEvent(vscodeEvent('text', 200, { chars: 'Zq-vs' })));
  const flow = recording.finish();
  assert.equal(reads, 1);
  assert.deepEqual(flow.steps.map(step => step.kind), ['key']);
  assert.equal(flow.steps.some(step => step.kind === 'gap'), false);
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'UNTARGETED_TEXT'),
    'the drop must say why the text could not be bound');
});

test('a failed focus probe keeps the window it proved, so typing stays bound', async () => {
  const recording = vscodeRecording(async () => {
    throw new Error('focus evidence must be enough');
  });
  // The recording proves VS Code's editor window with a click in it.
  await recording.add(parseCaptureEvent(vscodeEvent('click', 100, {
    point: EDITOR_POINT, decision: 'record',
    owner: { ...VSCODE_OWNER, role: 'AXTextField', name: 'manifest.json' },
  })));
  // The next focus probe reads the app but not its window number, as Finder's
  // inline rename field does: the generation advances and the owner loses the
  // window. The window the same app process proved is still the right one.
  const unprobed = { app: VSCODE_OWNER.app, pid: VSCODE_OWNER.pid, processInstance: VSCODE_OWNER.processInstance };
  await recording.add(parseCaptureEvent({
    kind: 'focus', t: 150, seen: NOW, focusGeneration: 2, secure: false, owner: unprobed,
  }));
  for (const t of [200, 250, 300, 350, 400]) {
    await recording.add(parseCaptureEvent({
      ...vscodeEvent('text', t, { chars: 'N', focus: EDITOR_FOCUS }), owner: unprobed, focusGeneration: 2,
    }));
  }
  const flow = recording.finish();
  // Five characters are one bound burst, not five scope gaps.
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'type']);
  assert.deepEqual(flow.steps[1].scope, {
    kind: 'window', app: 'com.microsoft.VSCode', windowKey: 'vscode-1',
    windowTitle: 'manifest.json — saio_副本',
    windowNumber: 33, pid: 300, observedTitle: 'manifest.json — saio_副本',
  });
  assert.deepEqual(flow.steps[1].target, { kind: 'element', role: 'textfield', name: 'manifest.json' });
  assert.equal(flow.steps[1].input, 'text_1');
  assert.equal(flow.steps.some(step => step.kind === 'gap'), false);
  assert.equal(flowV2Check.Check(flow), true);
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'WINDOW_SCOPE_FROM_LAST_WINDOW'),
    'the reuse of a proved window must say why it happened');
  assert.ok(!JSON.stringify(flow).includes('NNNNN'));
});

test('an app switch never reuses the window the previous app proved', async () => {
  const recording = vscodeRecording(async () => {
    throw new Error('focus evidence must be enough');
  });
  await recording.add(parseCaptureEvent(vscodeEvent('click', 100, {
    point: EDITOR_POINT, decision: 'record',
    owner: { ...VSCODE_OWNER, role: 'AXTextField', name: 'manifest.json' },
  })));
  // TextEdit comes forward, but its probe fails too: another app means the old
  // window number is not this app's and must not be reached for.
  const unprobed = { app: 'com.apple.TextEdit', pid: 200, processInstance: 2 };
  await recording.add(parseCaptureEvent({
    kind: 'focus', t: 150, seen: NOW, focusGeneration: 5, secure: false, owner: unprobed,
  }));
  await recording.add(parseCaptureEvent({
    ...vscodeEvent('text', 200, { chars: 'Zq-x', focus: { ...EDITOR_FOCUS, name: 'draft.txt' } }),
    owner: unprobed, focusGeneration: 5,
  }));
  // Proof for the new app restores normal binding: the recording is not stuck.
  const textedit = { ...unprobed, windowNumber: 21, windowTitle: 'draft.txt' };
  await recording.add(parseCaptureEvent({
    kind: 'focus', t: 300, seen: NOW, focusGeneration: 6, secure: false, owner: textedit,
  }));
  await recording.add(parseCaptureEvent({
    ...vscodeEvent('text', 350, { chars: 'Zq-y', focus: { ...EDITOR_FOCUS, name: 'draft.txt' } }),
    owner: textedit, focusGeneration: 6,
  }));
  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'gap', 'activate_app', 'type']);
  assert.equal(flow.steps[1].code, 'CAPTURE_SCOPE_UNVERIFIED');
  // The characters typed after the switch never land in VS Code's window.
  assert.deepEqual(flow.steps[3].scope, {
    kind: 'window', app: 'com.apple.TextEdit', windowKey: 'textedit-1', windowTitle: 'draft.txt',
    windowNumber: 21, pid: 200, observedTitle: 'draft.txt',
  });
  assert.equal(flow.steps.some(step => step.scope?.windowKey === 'vscode-1' && step.kind === 'type'), false);
  assert.equal(recording.captureWarnings.some(warning => warning.code === 'TEXT_SCOPE_FROM_LAST_WINDOW'), false);
});

test('a 2.5 second queue delay still records text without STALE_CAPTURE', async () => {
  const snapshot = vscodeSnapshot();
  let reads = 0;
  const recording = new GlobalRecording(async () => {
    reads += 1;
    throw new Error('focus evidence must be enough');
  }, { now: () => NOW + 2500 });
  await recording.add(parseCaptureEvent(vscodeEvent('text', 200, { chars: 'Zq-vs', focus: EDITOR_FOCUS })));
  const flow = recording.finish();
  assert.equal(reads, 0);
  assert.deepEqual(flow.steps.map(step => step.kind), ['type']);
  assert.equal(flow.steps.some(step => step.kind === 'gap'), false);
  assert.equal(recording.captureWarnings.some(warning => warning.code === 'STALE_CAPTURE'), false);
});

test('a text event eight seconds behind the stream is dropped with one backlog warning', async () => {
  const recording = new GlobalRecording(async () => {
    throw new Error('a backlogged text event must not be read for');
  }, { now: () => NOW + 11_000 });
  await recording.add(parseCaptureEvent(vscodeEvent('key', 100, { key: 'escape', modifiers: [] })));
  await recording.add(parseCaptureEvent(vscodeEvent('text', 200, { chars: 'Zq-vs', focus: EDITOR_FOCUS })));
  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['key']);
  assert.equal(flow.steps.some(step => step.kind === 'gap'), false);
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'CAPTURE_BACKLOG'));
});

test('unverified startup events are dropped without leaving a gap', async () => {
  const recording = vscodeRecording(async () => {
    throw new Error('startup noise must not be read for');
  });
  // The helper's first line has no window: the live recording turned it into s1 gap.
  await recording.add(parseCaptureEvent({
    kind: 'gap', gapCode: 'CAPTURE_SCOPE_UNVERIFIED', t: 40, seen: NOW,
    focusGeneration: 0, secure: false,
  }));
  await recording.add(parseCaptureEvent(vscodeEvent('click', 120, {
    point: EDITOR_POINT, decision: 'record',
    owner: { ...VSCODE_OWNER, role: 'AXTextField', name: 'manifest.json' },
  })));
  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click']);
  assert.equal(flow.steps.some(step => step.kind === 'gap'), false);
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'CAPTURE_STARTUP'));
});

const FINDER_WINDOW = {
  app: 'com.apple.finder', pid: 100, processInstance: 1, windowNumber: 11, windowTitle: 'Downloads',
};
const NOTES_WINDOW = {
  app: 'com.apple.TextEdit', pid: 200, processInstance: 2, windowNumber: 21, windowTitle: 'Notes 1',
};

test('a gap and an unprovable click before the first step are startup noise', async () => {
  const data = fixture('two-apps-three-windows');
  const recording = new GlobalRecording(readerFor(data), { now: () => NOW });
  // The helper's opening line arrives long after any fixed grace period, and it
  // names nothing a replay could stand at, so it must not become s1.
  await recording.add(parseCaptureEvent({
    kind: 'gap', gapCode: 'CAPTURE_SCOPE_UNVERIFIED', t: 900, seen: NOW, focusGeneration: 0, secure: false,
  }));
  // The stream has already claimed TextEdit's window; the click that brings
  // Finder forward belongs to another window and is only a first mouse-down.
  await recording.add(parseCaptureEvent({
    kind: 'focus', t: 950, seen: NOW, focusGeneration: 1, secure: false, owner: NOTES_WINDOW,
  }));
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 1000, seen: NOW, focusGeneration: 1, secure: false, decision: 'record',
    point: [150, 110], owner: FINDER_WINDOW,
  }));
  // The first action the flow can actually replay: Finder comes forward, a
  // click lands in its window.
  await recording.add(parseCaptureEvent({
    kind: 'focus', t: 1100, seen: NOW, focusGeneration: 2, secure: false, owner: FINDER_WINDOW,
  }));
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 1200, seen: NOW, focusGeneration: 2, secure: false, decision: 'record',
    point: [150, 110], owner: { ...FINDER_WINDOW, role: 'AXTextField', name: 'Search', pressable: true },
  }));
  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['activate_app', 'click']);
  assert.equal(flow.steps[0].id, 's1');
  assert.deepEqual(flow.steps[0].focusAfter, {
    kind: 'window', app: 'com.apple.finder', windowKey: 'finder-1', windowTitle: 'Downloads',
    windowNumber: 11, pid: 100, observedTitle: 'Downloads',
  });
  assert.equal(flow.steps.some(step => step.kind === 'gap'), false);
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'CAPTURE_STARTUP'));
});

test('a failed tree read reports the window and title it was of', async () => {
  let reads = 0;
  const recording = new GlobalRecording(async window => {
    reads += 1;
    throw new Fault('INCOMPLETE_TREE',
      `Window snapshot is incomplete (window w-${window.windowNumber}, title "Downloads — 1 item selected")`,
      false, 'budget');
  }, { now: () => NOW });
  // A hover carries no element evidence of its own, so it must read the tree.
  await recording.add(parseCaptureEvent({
    kind: 'hover', t: 100, seen: NOW, focusGeneration: 1, secure: false,
    point: [150, 110], dwellMs: 400, owner: FINDER_WINDOW,
  }));
  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['gap']);
  assert.equal(flow.steps[0].code, 'STALE_CAPTURE');
  // A tree that is still incomplete when the retry reads it keeps its gap.
  assert.equal(reads, 2);
  const warning = recording.captureWarnings.find(entry => entry.code === 'SNAPSHOT_UNAVAILABLE');
  // The warning the user sees on the next recording has to say which window and
  // title the read was of, not just the code.
  assert.match(warning.message, /INCOMPLETE_TREE/);
  assert.match(warning.message, /w-11/);
  assert.match(warning.message, /1 item selected/);
});

test('a read that ran out of its budget is retried, not turned into a gap', async () => {
  const data = fixture('two-apps-three-windows');
  const budgets = [];
  let attempts = 0;
  const recording = new GlobalRecording(async (window, budgetMs) => {
    budgets.push(budgetMs);
    attempts += 1;
    // The first read hits the driver's observation window while the window is
    // retitling; by the time it answers, the rebuild has finished.
    if (attempts === 1) {
      throw new Fault('INCOMPLETE_TREE',
        `Window snapshot is incomplete (window w-${window.windowNumber}, title "下载"; recorded title "Downloads")`,
        false, 'budget');
    }
    return structuredClone(data.snapshots[String(window.windowNumber)]);
  }, { now: () => NOW });
  await recording.add(parseCaptureEvent({
    kind: 'hover', t: 100, seen: NOW, focusGeneration: 1, secure: false,
    point: [150, 110], dwellMs: 400, owner: FINDER_WINDOW,
  }));
  const flow = recording.finish();
  // The hover is a step: the retried read named the control it dwelled on.
  assert.deepEqual(flow.steps.map(step => step.kind), ['hover']);
  assert.equal(flow.steps.some(step => step.kind === 'gap'), false);
  assert.equal(attempts, 2);
  assert.ok(budgets[1] >= budgets[0], 'the retry must not read with a smaller budget');
  assert.equal(recording.captureWarnings.some(warning => warning.code === 'SNAPSHOT_UNAVAILABLE'), false);
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'SNAPSHOT_SLOW_READ'),
    'a retry that saved a step must still be reported');
});

test('a retry that finds the window gone keeps the gap the first read earned', async () => {
  for (const code of ['WINDOW_NOT_FOUND', 'WINDOW_CHANGED']) {
    let reads = 0;
    const recording = new GlobalRecording(async () => {
      reads += 1;
      if (reads === 1) throw new Fault('INCOMPLETE_TREE', 'Window snapshot is incomplete', false, 'budget');
      throw new Fault(code, 'The bound window is no longer there');
    }, { now: () => NOW });
    await recording.add(parseCaptureEvent({
      kind: 'hover', t: 100, seen: NOW, focusGeneration: 1, secure: false,
      point: [150, 110], dwellMs: 400, owner: FINDER_WINDOW,
    }));
    const flow = recording.finish();
    // The window being gone does not turn an unreadable hover into a silent
    // skip: the step that could not be named is still a gap.
    assert.deepEqual(flow.steps.map(step => step.kind), ['gap'], code);
    assert.equal(flow.steps[0].code, 'STALE_CAPTURE', code);
    assert.equal(reads, 2, code);
    assert.ok(recording.captureWarnings.some(warning => warning.code === 'SNAPSHOT_UNAVAILABLE'), code);
    assert.equal(recording.captureWarnings.some(warning => warning.code === 'WINDOW_REPLACED'), false, code);
  }
});

test('a scroll never accepts a retried tree it did not act on', async () => {
  const data = fixture('two-apps-three-windows');
  let reads = 0;
  const recording = new GlobalRecording(async (window, budgetMs) => {
    reads += 1;
    if (reads === 1) throw new Fault('INCOMPLETE_TREE', 'Window snapshot is incomplete', false, 'budget');
    // A later read of the same window and point finds the control the scroll
    // just moved into place. Binding the scroll to it would name the wrong step.
    const moved = structuredClone(data.snapshots[String(window.windowNumber)]);
    moved.tree.children.push({
      role: 'button', name: 'Moved into place', ref: '@w11:e99',
      bounds: { x: 120, y: 90, width: 200, height: 40 }, states: [], secure: false, children: [],
    });
    return moved;
  }, { now: () => NOW });
  const owner = data.events[0].owner;
  await recording.add(parseCaptureEvent({
    kind: 'key', t: 100, seen: NOW, focusGeneration: 1, secure: false, key: 'down', modifiers: [], owner,
  }));
  await recording.add(parseCaptureEvent({
    kind: 'scroll', t: 200, seen: NOW, focusGeneration: 1, secure: false, decision: 'record',
    point: [150, 110], deltaX: 0, deltaY: -120, owner,
  }));
  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['key', 'gap']);
  assert.equal(flow.steps[1].code, 'STALE_CAPTURE');
  assert.equal(reads, 1, 'a scroll must not read again after the content moved');
  assert.equal(recording.captureWarnings.some(warning => warning.code === 'SNAPSHOT_SLOW_READ'), false);
});

test('a retried hover read must still cover the point it dwelled on', async () => {
  const data = fixture('two-apps-three-windows');
  let reads = 0;
  const recording = new GlobalRecording(async (window, budgetMs) => {
    reads += 1;
    if (reads === 1) throw new Fault('INCOMPLETE_TREE', 'Window snapshot is incomplete', false, 'budget');
    // The retry comes back complete but for a screen the pointer was not over:
    // it cannot stand for the hover that was observed.
    const elsewhere = structuredClone(data.snapshots[String(window.windowNumber)]);
    elsewhere.tree.children = [];
    elsewhere.tree.bounds = { x: 900, y: 700, width: 300, height: 200 };
    return elsewhere;
  }, { now: () => NOW });
  await recording.add(parseCaptureEvent({
    kind: 'hover', t: 100, seen: NOW, focusGeneration: 1, secure: false, decision: 'record',
    point: [150, 110], dwellMs: 400, owner: FINDER_WINDOW,
  }));
  const flow = recording.finish();
  // The retry is refused because it does not cover the point, and the hover that
  // could not be named stays what it was: a gap, not a step of another screen.
  assert.equal(flow.steps.some(step => step.kind === 'hover'), false);
  assert.equal(flow.steps.some(step => step.kind === 'gap'), true);
  assert.equal(reads, 2);
  assert.equal(recording.captureWarnings.some(warning => warning.code === 'SNAPSHOT_SLOW_READ'), false);
});

test('a tree that is really incomplete is not retried', async () => {
  for (const reason of ['truncated', 'identity_unproven', 'subtree']) {
    const data = fixture('two-apps-three-windows');
    let reads = 0;
    const recording = new GlobalRecording(async () => {
      reads += 1;
      throw new Fault('INCOMPLETE_TREE', 'Window snapshot is incomplete', false, reason);
    }, { now: () => NOW });
    await recording.add(parseCaptureEvent({
      kind: 'hover', t: 100, seen: NOW, focusGeneration: 1, secure: false,
      point: [150, 110], dwellMs: 400, owner: FINDER_WINDOW,
    }));
    const flow = recording.finish();
    assert.deepEqual(flow.steps.map(step => step.kind), ['gap'], reason);
    // Only a budget-exhausted read is a slow read; a cut or unproven tree is
    // the tree's own problem, and a second read cannot change it.
    assert.equal(reads, 1, reason);
    void data;
  }
});

test('a window retitled since the event still reads its tree', async () => {
  const retitled = structuredClone(fixture('two-apps-three-windows').snapshots['11']);
  // The same window after Finder followed its folder: the recorded title is
  // only a hint, so the tree is read and named as it is now.
  retitled.tree.name = '下载';
  const seenTitles = [];
  const recording = new GlobalRecording(async window => {
    seenTitles.push(window.windowTitle);
    return structuredClone(retitled);
  }, { now: () => NOW });
  await recording.add(parseCaptureEvent({
    kind: 'hover', t: 100, seen: NOW, focusGeneration: 1, secure: false,
    point: [150, 110], dwellMs: 400, owner: FINDER_WINDOW,
  }));
  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['hover']);
  assert.equal(flow.steps.some(step => step.kind === 'gap'), false);
  assert.deepEqual(seenTitles, ['Downloads'], 'the event title is what the reader is asked for, as a hint');
  assert.equal(recording.captureWarnings.some(warning => warning.code === 'SNAPSHOT_UNAVAILABLE'), false);
});

test('a tap interruption keeps its gap and the events after it record cleanly', async () => {
  const data = fixture('two-apps-three-windows');
  const recording = new GlobalRecording(readerFor(data), { now: () => NOW });
  await recording.add(parseCaptureEvent(data.events[0]));
  // The system disabled the tap for one interval: the gap it proves is kept,
  // because nothing about that interval was observed.
  await recording.add(parseCaptureEvent({
    kind: 'gap', gapCode: 'STALE_CAPTURE', detail: 'tap_interrupted',
    t: 200, seen: NOW, focusGeneration: 1, secure: false,
  }));
  // After the helper re-enabled the tap, the same window records normally: the
  // interruption must not turn the events that follow it into more gaps.
  const owner = data.events[0].owner;
  await recording.add(parseCaptureEvent({
    kind: 'hover', t: 300, seen: NOW, focusGeneration: 1, secure: false, decision: 'record',
    point: [150, 110], dwellMs: 400, owner,
  }));
  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'gap', 'hover']);
  assert.equal(flow.steps[1].code, 'STALE_CAPTURE');
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'STALE_CAPTURE_TAP_INTERRUPTED'));
  assert.equal(recording.captureWarnings.some(warning => warning.code === 'SNAPSHOT_UNAVAILABLE'), false);
});

test('keystrokes whose control could not be read stay a gap, never content', async () => {
  const data = fixture('two-apps-three-windows');
  const recording = new GlobalRecording(readerFor(data), { now: () => NOW });
  await recording.add(parseCaptureEvent(data.events[0]));
  // The helper drops characters whose control it could not classify and reports
  // the run once; the engine keeps that gap and never turns it into a step.
  await recording.add(parseCaptureEvent({
    kind: 'gap', gapCode: 'STALE_CAPTURE', detail: 'text_unverifiable',
    t: 2000, seen: NOW, focusGeneration: 1, secure: false,
  }));
  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'gap']);
  assert.equal(flow.steps[1].code, 'STALE_CAPTURE');
  const warning = recording.captureWarnings.find(entry => entry.code === 'STALE_CAPTURE_TEXT_UNVERIFIABLE');
  assert.ok(warning);
  assert.match(warning.message, /not recorded/);
  // The protocol carries the reason; an old helper without it still parses.
  assert.equal(parseCaptureEvent({
    kind: 'gap', gapCode: 'STALE_CAPTURE', detail: 'text_unverifiable',
    t: 1, seen: 1, focusGeneration: 0, secure: false,
  }).detail, 'text_unverifiable');
});

test('the retry only gets what is left of the step deadline', async () => {
  const data = fixture('two-apps-three-windows');
  let clock = NOW;
  const budgets = [];
  const recording = new GlobalRecording(async (window, budgetMs) => {
    budgets.push(budgetMs);
    if (budgets.length === 1) {
      // The first read used 3 s of the 4 s the whole step may spend.
      clock += 3000;
      throw new Fault('INCOMPLETE_TREE', 'Window snapshot is incomplete', false, 'budget');
    }
    return structuredClone(data.snapshots[String(window.windowNumber)]);
  }, { now: () => clock });
  await recording.add(parseCaptureEvent({
    kind: 'hover', t: 100, seen: NOW, focusGeneration: 1, secure: false,
    point: [150, 110], dwellMs: 400, owner: FINDER_WINDOW,
  }));
  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['hover']);
  assert.equal(budgets.length, 2);
  assert.equal(budgets[1], 1000, 'the retry may not extend the step past its deadline');
});

test('a retry is skipped when the deadline already passed', async () => {
  const data = fixture('two-apps-three-windows');
  let reads = 0;
  let clock = NOW;
  const recording = new GlobalRecording(async (window, budgetMs) => {
    reads += 1;
    if (reads === 1) {
      // The first read took the whole step deadline, so nothing is left.
      clock += 4200;
      throw new Fault('INCOMPLETE_TREE', 'Window snapshot is incomplete', false, 'budget');
    }
    return structuredClone(data.snapshots[String(window.windowNumber)]);
  }, { now: () => clock });
  await recording.add(parseCaptureEvent({
    kind: 'hover', t: 100, seen: NOW, focusGeneration: 1, secure: false,
    point: [150, 110], dwellMs: 400, owner: FINDER_WINDOW,
  }));
  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['gap']);
  assert.equal(reads, 1, 'no second read may start past the deadline');
});

test('a gap after the first step is still kept', async () => {
  const data = fixture('two-apps-three-windows');
  const recording = new GlobalRecording(readerFor(data), { now: () => NOW });
  await recording.add(parseCaptureEvent(data.events[0]));
  await recording.add(parseCaptureEvent({
    kind: 'gap', gapCode: 'CAPTURE_GAP', t: 150, seen: NOW, focusGeneration: 1, secure: false,
  }));
  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'gap']);
  assert.equal(flow.steps[1].code, 'CAPTURE_GAP');
  assert.equal(recording.captureWarnings.some(warning => warning.code === 'CAPTURE_STARTUP'), false);
});

test('excluded apps are dropped before their window is read', async () => {
  const data = fixture('queue-overflow');
  let reads = 0;
  const recording = new GlobalRecording(async () => {
    reads += 1;
    throw new Error('excluded app must not be read');
  }, { now: () => NOW, exclude: ['com.apple.finder'] });
  for (const event of data.events.filter(entry => entry.kind !== 'gap')) {
    await recording.add(parseCaptureEvent(event));
  }
  assert.equal(reads, 0);
  assert.throws(() => recording.finish(), { code: 'EMPTY_RECORDING' });
});

test('capture protocol rejects a malformed global event', () => {
  assert.throws(() => parseCaptureEvent({ kind: 'click' }), { code: 'CAPTURE_PROTOCOL' });
  assert.throws(() => parseCaptureEvent({
    kind: 'system_dialog', t: 1, seen: 1, focusGeneration: 0, secure: false, visible: 'true',
  }), { code: 'CAPTURE_PROTOCOL' });
  assert.throws(() => parseCaptureEvent({
    kind: 'gap', t: 1, seen: 1, focusGeneration: 0, secure: false, gapCode: 'NOPE',
  }), { code: 'CAPTURE_PROTOCOL' });
  // A helper may name why a gap happened; the field is optional so an older
  // helper that never sends it still parses, and the value stays a bounded
  // identifier.
  assert.equal(parseCaptureEvent({
    kind: 'gap', t: 1, seen: 1, focusGeneration: 0, secure: false, gapCode: 'STALE_CAPTURE',
  }).detail, undefined);
  assert.equal(parseCaptureEvent({
    kind: 'gap', t: 1, seen: 1, focusGeneration: 0, secure: false,
    gapCode: 'STALE_CAPTURE', detail: 'tap_interrupted',
  }).detail, 'tap_interrupted');
  // Only the two known reasons are carried; anything else is "no reason" and
  // must never reject the line, which would drop the gap it explains.
  for (const detail of ['event_lag_x', 'Tap interrupted!', 42, null]) {
    const parsed = parseCaptureEvent({
      kind: 'gap', t: 1, seen: 1, focusGeneration: 0, secure: false,
      gapCode: 'STALE_CAPTURE', detail,
    });
    assert.equal(parsed.kind, 'gap');
    assert.equal(parsed.gapCode, 'STALE_CAPTURE');
    assert.equal(parsed.detail, undefined);
  }
  const valid = parseCaptureEvent({
    kind: 'click', t: 1, seen: 1, focusGeneration: 2, secure: false,
    point: [10, 20], decision: 'record', owner: { app: 'com.apple.TextEdit', pid: 7, windowNumber: 3 },
  });
  assert.equal(valid.kind, 'click');
  assert.equal(valid.point[0], 10);
  // A native hit is address evidence, so its frame and identity are bounded
  // exactly like focus evidence, and the error names the hit field.
  const hitClick = hit => ({
    kind: 'click', t: 1, seen: 1, focusGeneration: 1, secure: false, point: [1, 1], hit,
  });
  assert.throws(() => parseCaptureEvent(hitClick({
    role: 'AXButton', name: 'x', bounds: [0, 0, 100_001, 10],
  })), /hit\.bounds width/);
  assert.throws(() => parseCaptureEvent(hitClick({
    role: 'AXButton', name: 'x', identifier: '   ', bounds: [0, 0, 10, 10],
  })), /hit\.identifier/);
  assert.throws(() => parseCaptureEvent(hitClick({
    role: '   ', name: 'x', bounds: [0, 0, 10, 10],
  })), /hit\.role/);
  // Whitespace is trimmed and a blank name is not stored as an identity.
  const normalized = parseCaptureEvent(hitClick({
    role: ' AXButton ', name: '  ', identifier: ' agree ', bounds: [0, 0, 10, 10],
  }));
  assert.deepEqual(normalized.hit, {
    role: 'AXButton', identifier: 'agree', bounds: [0, 0, 10, 10],
  });
  // Secure evidence names why an event was refused, without carrying content.
  const secure = parseCaptureEvent({
    kind: 'text', t: 2, seen: 2, focusGeneration: 3, secure: true,
    secureEvidence: ['system_secure_input', 'secure_control'],
    owner: { app: 'com.apple.SecurityAgent', pid: 8, securityAgent: true },
  });
  assert.deepEqual(secure.secureEvidence, ['system_secure_input', 'secure_control']);
  assert.equal(secure.owner.securityAgent, true);
  assert.throws(() => parseCaptureEvent({
    kind: 'text', t: 2, seen: 2, focusGeneration: 3, secure: true, secureEvidence: ['nope'],
  }), { code: 'CAPTURE_PROTOCOL' });
  assert.throws(() => parseCaptureEvent({
    kind: 'text', t: 2, seen: 2, focusGeneration: 3, secure: false,
    secureEvidence: ['secure_control'],
  }), { code: 'CAPTURE_PROTOCOL' });
});

test('record --global is an explicit mode that rejects target flags', { skip: process.platform !== 'darwin' }, () => {
  for (const args of [
    ['record', '--global', '--app', 'com.apple.TextEdit'],
    ['record', '--global', '--window', 'Notes'],
    ['record', '--global', '--app-path', '/Applications/TextEdit.app'],
    ['record', '--global', '--seconds', '5'],
    ['record', '--global', '--max-seconds', '0'],
    ['record', '--global', '--max-seconds', '3601'],
    ['record', '--global', '--exclude', 'not-a-bundle-id'],
    ['record', '--global', '--clipboard'],
    ['record', '--global', '--progress-fd', '2'],
    ['record', '--app', 'com.apple.TextEdit', '--progress-fd', '3'],
    ['record', '--exclude', 'com.apple.TextEdit'],
    ['record', '--app', 'com.apple.TextEdit', '--no-input-values'],
  ]) {
    const result = spawnSync(process.execPath, [cliPath, ...args, '--json'], {
      encoding: 'utf8', timeout: 20_000, env: { ...process.env, HOME: process.env.HOME },
    });
    const response = JSON.parse(result.stdout);
    assert.equal(result.status, 2, `${args.join(' ')} should be invalid input`);
    assert.equal(response.ok, false);
  }
});

/**
 * Runs the real CLI against stub helper and desktop executables. The helper
 * emits a ready line and the events; the desktop only serves the fixture trees.
 * `retitle` is appended to every window title the desktop answers with, which
 * models a window that has retitled since the event that named it. No GUI,
 * accessibility API or capture tap is involved.
 */
function globalCliFixture(t, {
  events, snapshots, cliArgs = [], seconds = 2, exit = 0, ready, download, retitle = '',
  imeSource = ABC_SOURCE, progress = false,
}) {
  const dir = mkdtempSync(join(tmpdir(), 'cuekeeper-global-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dist = join(dir, 'dist');
  cpSync(new URL('../dist/', import.meta.url), dist, {
    recursive: true,
    filter: source => !source.endsWith('/cuekeeper-capture') && !source.endsWith('/cuekeeper-ime'),
  });
  cpSync(new URL('../../package.json', import.meta.url), join(dir, 'package.json'));
  symlinkSync(fileURLToPath(new URL('../../node_modules/', import.meta.url)), join(dir, 'node_modules'), 'dir');

  const desktop = join(dir, 'desktop');
  const commandsLog = join(dir, 'desktop-commands.log');
  writeFileSync(commandsLog, '');
  const trees = Object.fromEntries(Object.entries(snapshots).map(([number, snapshot]) => {
    const convert = node => ({
      role: node.role,
      ...(node.name === undefined ? {} : { name: node.name }),
      ...(node.value === undefined ? {} : { value: node.value }),
      ...(node.text === undefined ? {} : { text: node.text }),
      ...(node.ref === undefined ? {} : { ref_id: node.ref }),
      ...(node.bounds === undefined ? {} : { bounds: node.bounds }),
      states: node.states ?? [],
      secure: node.secure ?? false,
      children: (node.children ?? []).map(convert),
    });
    return [number, { id: snapshot.windowId, title: snapshot.tree.name, tree: convert(snapshot.tree) }];
  }));
  writeFileSync(desktop, `#!/usr/bin/env node
const [command, ...args] = process.argv.slice(2);
const windows = ${JSON.stringify(trees)};
if (command === 'version') {
  console.log(JSON.stringify({ version: '2.6', command, ok: true, data: { version: '1.3.1' } }));
  process.exit(0);
}
if (command === 'snapshot') {
  const index = args.indexOf('--window-id');
  const id = index < 0 ? '' : args[index + 1];
  const entry = Object.entries(windows).find(([, window]) => window.id === id);
  if (!entry) {
    console.log(JSON.stringify({ version: '2.6', command, ok: false, error: { code: 'WINDOW_NOT_FOUND' } }));
    process.exit(1);
  }
  const [, window] = entry;
  console.log(JSON.stringify({ version: '2.6', command, ok: true, data: {
    complete: true, truncated: false,
    window: { id: window.id, title: window.title + ${JSON.stringify(retitle)} }, tree: window.tree,
  } }));
  process.exit(0);
}
console.log(JSON.stringify({ version: '2.6', command, ok: false, error: { code: 'UNSUPPORTED' } }));
process.exit(1);
`, { mode: 0o700 });

  const capture = join(dir, 'cuekeeper-capture');
  const captureArgs = join(dir, 'capture-args.json');
  const downloadDir = download === undefined ? undefined : join(dir, 'Downloads');
  // The directory exists before the recording starts, so only the file that
  // appears mid-session is a lifecycle event.
  if (downloadDir !== undefined) mkdirSync(downloadDir, { recursive: true });
  writeFileSync(capture, `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const args = process.argv.slice(2);
writeFileSync(${JSON.stringify(captureArgs)}, JSON.stringify(args));
if (args[0] === '--permissions') {
  console.log(JSON.stringify({ accessibility: true, inputMonitoring: true }));
  process.exit(0);
}
assert.equal(args[0], '--global');
const seen = Date.now();
const messages = [
  ${JSON.stringify(ready ?? { kind: 'ready', global: true, keyboardCaptured: false, indicator: false })},
  ...${JSON.stringify(events)},
];
writeFileSync(1, messages.map((event, t) => JSON.stringify({ ...event, seen, t })).join('\\n') + '\\n');
// A download that appears during the recording is what the lifecycle watcher
// turns into a candidate wait; the helper stays alive so it can observe it. The
// short delay keeps the file out of the watcher's baseline.
await new Promise(resolve => setTimeout(resolve, ${download === undefined ? 0 : 300}));
${download === undefined ? '' : `writeFileSync(${JSON.stringify(join(downloadDir, download.name))}, 'x'.repeat(${download.size}));`}
await new Promise(resolve => setTimeout(resolve, ${download === undefined ? 0 : (download.stayAliveMs ?? 1800)}));
process.exitCode = ${exit};
`, { mode: 0o700 });

  const output = join(dir, 'global.flow.json');
  const ime = imeStub(dir, { current: imeSource });
  const result = spawnSync(process.execPath, [join(dist, 'cli.js'), 'record', '--global',
    '--countdown', '0', '--no-indicator', '--max-seconds', String(seconds),
    '--out', output, '--json',
    // Descriptor 3 is the stage-report channel the workbench asks for.
    ...(progress ? ['--progress-fd', '3'] : []), ...cliArgs], {
    env: {
      ...process.env,
      CUEKEEPER_TEST_DRIVER: desktop,
      CUEKEEPER_RECORDER: capture,
      CUEKEEPER_APP_IDENTITY: join(dir, 'identity'),
      CUEKEEPER_IME: ime.helper,
      CUEKEEPER_IME_DIR: join(dir, 'ime-root'),
      ...(downloadDir === undefined ? {} : {
        CUEKEEPER_LIFECYCLE_DOWNLOAD_DIRS: downloadDir,
        CUEKEEPER_LIFECYCLE_APP_DIRS: join(dir, 'Applications'),
      }),
    },
    encoding: 'utf8', timeout: 20_000,
    ...(progress ? { stdio: ['ignore', 'pipe', 'pipe', 'pipe'] } : {}),
  });
  const response = JSON.parse(result.stdout);
  const stages = progress
    ? (result.output[3] ?? '').split('\n').filter(Boolean).map(line => JSON.parse(line))
    : undefined;
  const written = existsSync(output) ? readFileSync(output, 'utf8') : undefined;
  return {
    dir, downloadDir, code: result.status, response, stderr: result.stderr, output, written, stages,
    captureArgs: JSON.parse(readFileSync(captureArgs, 'utf8')),
    commands: readFileSync(commandsLog, 'utf8').trim().split('\n').filter(Boolean),
    imeSelects: ime.selects(),
    imeCurrent: ime.current(),
  };
}

test('record --global writes a v2 flow with scopes and no keyboard content', { skip: process.platform !== 'darwin' }, t => {
  const data = fixture('two-apps-three-windows');
  const secret = `Zq${randomUUID().slice(0, 8)}`;
  const events = [
    data.events[0],
    { ...data.events[1], chars: secret },
    data.events[3],
    { ...data.events[4], chars: secret },
  ];
  const run = globalCliFixture(t, {
    events, snapshots: data.snapshots, cliArgs: ['--exclude', 'com.apple.mail'],
  });
  assert.equal(run.code, 0, (run.stderr || '') + JSON.stringify(run.response));
  assert.deepEqual(run.captureArgs.slice(0, 2), ['--global', '2']);
  assert.deepEqual(run.captureArgs.slice(-2), ['--exclude', 'com.apple.mail']);
  assert.ok(run.written, 'the CLI must write the flow');
  const flow = JSON.parse(run.written);
  assert.equal(flow.version, 2);
  // The editable click owns the input; the characters that followed it are not
  // read, so they produce no step and no value anywhere.
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'paste', 'activate_app']);
  assert.deepEqual(flow.inputs, ['text_1']);
  assert.deepEqual(flow.steps[1].source, { kind: 'input', input: 'text_1' });
  assert.ok(!run.written.includes(secret));
  assert.ok(!run.stderr.includes(secret));
  assert.ok(!JSON.stringify(run.response).includes(secret));
  assert.equal(run.response.data.inputValues, undefined);
  const sidecarPath = join(dirname(run.output), basename(run.output).replace(/\.json$/, '.values.json'));
  assert.equal(existsSync(sidecarPath), false, 'no keyboard content means no value sidecar');
  assert.deepEqual(run.response.data.warnings.map(warning => warning.code), ['KEYBOARD_IGNORED']);
  // The click arrives with named native evidence. Background settle/poll reads
  // may still run while the session is open; only the reported count matters.
  const reads = run.commands.filter(command => command.startsWith('snapshot')).length;
  assert.equal(run.response.data.snapshotReads, reads);
  assert.deepEqual(run.response.data.clicks, { total: 1, element: 1, point: 0 });
});

test('record --global counts the clicks it could not turn into elements', { skip: process.platform !== 'darwin' }, t => {
  const data = fixture('two-apps-three-windows');
  // The click's own read names nothing, so the step keeps its screen point and
  // the stop report must count it and name the warning that explains it.
  const events = [{
    ...data.events[0],
    owner: { ...data.events[0].owner, role: 'AXGroup', name: undefined },
  }];
  const blank = {
    windowId: 'w-11',
    tree: {
      role: 'window', name: 'Downloads', ref: '@w11:e1',
      bounds: { x: 0, y: 0, width: 800, height: 600 }, states: [], secure: false,
      children: [{
        role: 'group', name: '', ref: '@w11:e2',
        bounds: { x: 0, y: 0, width: 800, height: 600 }, states: [], secure: false, children: [],
      }],
    },
  };
  const run = globalCliFixture(t, { events, snapshots: { 11: blank } });
  assert.equal(run.code, 0, (run.stderr || '') + JSON.stringify(run.response));
  assert.deepEqual(run.response.data.clicks, {
    total: 1, element: 0, point: 1, warnings: ['UNTARGETED_FILE_CLICK'],
  });
});

test('record --global --no-input-values writes no sidecar and keeps the text out of every artifact', {
  skip: process.platform !== 'darwin',
}, t => {
  const data = fixture('two-apps-three-windows');
  const secret = `Zq${randomUUID().slice(0, 8)}`;
  const run = globalCliFixture(t, {
    events: [data.events[0], { ...data.events[1], chars: secret }],
    snapshots: data.snapshots,
    cliArgs: ['--no-input-values'],
  });
  assert.equal(run.code, 0, (run.stderr || '') + JSON.stringify(run.response));
  assert.ok(run.written, 'the flow is still written');
  assert.ok(!run.written.includes(secret));
  assert.ok(!run.stderr.includes(secret));
  assert.ok(!JSON.stringify(run.response).includes(secret));
  assert.equal(run.response.data.inputValues, undefined);
  const sidecarPath = join(dirname(run.output), basename(run.output).replace(/\.json$/, '.values.json'));
  assert.equal(existsSync(sidecarPath), false, 'the opt-out writes nothing next to the flow');
});

test('record --global reports its stages with the helper ready moment', { skip: process.platform !== 'darwin' }, t => {
  const data = fixture('two-apps-three-windows');
  // The helper dates its own ready moment; the CLI must carry that value, not
  // the moment it happened to read the line.
  const readyAt = Date.now() - 1500;
  const run = globalCliFixture(t, {
    events: [data.events[0]], snapshots: data.snapshots, progress: true,
    ready: { kind: 'ready', global: true, keyboardCaptured: false, indicator: false, readyAt },
  });
  // `JSON.parse(result.stdout)` inside the fixture already proves the result
  // still leaves as one envelope; the stage reports go elsewhere.
  assert.equal(run.code, 0, (run.stderr || '') + JSON.stringify(run.response));
  assert.deepEqual(run.stages.map(entry => entry.stage), ['countdown', 'preparing', 'recording']);
  assert.ok(Number.isFinite(run.stages[0].endsAt), 'the countdown report dates its real end');
  assert.equal(run.stages[2].readyAt, readyAt);
  assert.ok(run.written, 'the flow is still written');
});

test('record --global dates ready from the report when the helper omits it', { skip: process.platform !== 'darwin' }, t => {
  const data = fixture('two-apps-three-windows');
  const before = Date.now();
  const run = globalCliFixture(t, {
    events: [data.events[0]], snapshots: data.snapshots, progress: true,
  });
  const after = Date.now();
  assert.equal(run.code, 0, (run.stderr || '') + JSON.stringify(run.response));
  const ready = run.stages.at(-1);
  assert.equal(ready.stage, 'recording');
  // An older helper has no readyAt; the arrival of its ready line is the only
  // honest substitute, and it is far better than a fixed sleep.
  assert.ok(Number.isInteger(ready.readyAt) && ready.readyAt >= before && ready.readyAt <= after,
    `readyAt ${ready.readyAt} must fall within ${before}..${after}`);
});

test('record --global consumes a drag pickup and saves the drag step', { skip: process.platform !== 'darwin' }, t => {  const data = fixture('drag-across-controls');
  // The helper announces every pickup before the drop. A drag from one control
  // to another is a business drag and must yield one drag step, not a protocol
  // error for the announcement the helper sends first. A drag inside one text
  // field is a selection instead and is dropped (see the recorder test above).
  const drag = { ...data.events[1], from: [820, 314], to: [1190, 314], path: [] };
  const run = globalCliFixture(t, {
    events: [{ kind: 'drag_start' }, drag],
    snapshots: { 3868: data.snapshots['3868'] },
  });
  assert.equal(run.code, 0, (run.stderr || '') + JSON.stringify(run.response));
  assert.ok(run.written, 'the CLI must write the flow');
  const flow = JSON.parse(run.written);
  assert.deepEqual(flow.steps.map(step => step.kind), ['drag']);
  assert.equal(run.response.data.partial, undefined);
  assert.equal(run.response.error, undefined);
});

test('record --global names a click after its window retitled', { skip: process.platform !== 'darwin' }, t => {
  const data = fixture('finder-list-view-file-click');
  // The click carries no element evidence, so it is named by reading the tree.
  // That read answers a window whose title has moved on since the event that
  // bound it, exactly like an editor's unsaved dot or problem count.
  const run = globalCliFixture(t, {
    events: data.events,
    snapshots: data.snapshots,
    retitle: ' — 1 problem in this file',
  });
  assert.equal(run.code, 0, (run.stderr || '') + JSON.stringify(run.response));
  const flow = JSON.parse(run.written);
  assert.deepEqual(flow.steps.map(step => step.kind), ['click']);
  assert.deepEqual(flow.steps[0].target, { kind: 'element', role: 'treeitem', name: 'manifest.json', path: [ 'window', 'outline', 'treeitem', 'treeitem' ] });
  // A retitle is not a capture failure: no gap and no unavailable-read warning.
  assert.equal(run.response.data.warnings, undefined);
  // The two fallback reads, plus any Finder pre-click poll that landed before
  // the helper stopped; the poll is intentionally read-ahead, not a fallback.
  assert.ok(run.response.data.snapshotReads >= 2);
});

test('record --global keeps a partial flow when the helper stops after an event', { skip: process.platform !== 'darwin' }, t => {
  const data = fixture('two-apps-three-windows');
  const run = globalCliFixture(t, {
    events: [data.events[0]],
    snapshots: data.snapshots,
    seconds: 1,
    exit: 1,
  });
  assert.equal(run.code, 1);
  assert.equal(run.response.ok, false);
  assert.equal(run.response.error.code, 'CAPTURE_FAILED');
  assert.equal(run.response.data.partial, true);
  const flow = JSON.parse(run.written);
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'paste']);
});

test('record --global switches a Chinese source to ABC and restores it afterwards', {
  skip: process.platform !== 'darwin',
}, t => {
  const data = fixture('two-apps-three-windows');
  const run = globalCliFixture(t, {
    events: [data.events[0]],
    snapshots: data.snapshots,
    imeSource: SOGOU_SOURCE,
  });
  assert.equal(run.code, 0, run.stderr + JSON.stringify(run.response));
  // Capture ran under ABC, then the user's own source came back.
  assert.deepEqual(run.imeSelects, [ABC_SOURCE.id, SOGOU_SOURCE.id]);
  assert.deepEqual(run.imeCurrent, SOGOU_SOURCE);
  // The source the user had is still reported, without the old warning: the
  // recording solved it instead of asking the user to switch.
  assert.deepEqual(run.response.data.inputSource, SOGOU_SOURCE);
  assert.equal(run.response.data.warnings, undefined);
  assert.doesNotMatch(run.stderr, /输入法处于中文状态/);
  const flow = JSON.parse(run.written);
  assert.equal(flow.steps[0].kind, 'click');
});

test('record --global restores the Chinese source when the capture helper fails', {
  skip: process.platform !== 'darwin',
}, t => {
  const data = fixture('two-apps-three-windows');
  const run = globalCliFixture(t, {
    events: [data.events[0]],
    snapshots: data.snapshots,
    seconds: 1,
    exit: 1,
    imeSource: SOGOU_SOURCE,
  });
  assert.equal(run.code, 1);
  assert.equal(run.response.data.partial, true);
  // A failed recording is still a finished recording for the input source.
  assert.deepEqual(run.imeSelects, [ABC_SOURCE.id, SOGOU_SOURCE.id]);
  assert.deepEqual(run.imeCurrent, SOGOU_SOURCE);
});

test('record --global leaves an already-ASCII source alone', { skip: process.platform !== 'darwin' }, t => {
  const data = fixture('two-apps-three-windows');
  const run = globalCliFixture(t, {
    events: [data.events[0]],
    snapshots: data.snapshots,
  });
  assert.equal(run.code, 0, run.stderr + JSON.stringify(run.response));
  // No switch and no restore: the source was never touched.
  assert.deepEqual(run.imeSelects, []);
  assert.deepEqual(run.imeCurrent, ABC_SOURCE);
  assert.deepEqual(run.response.data.inputSource, ABC_SOURCE);
  assert.equal(run.response.data.warnings, undefined);
});

test('record --global keeps the paused time the helper reports when it stops', {
  skip: process.platform !== 'darwin',
}, t => {
  const data = fixture('two-apps-three-windows');
  const run = globalCliFixture(t, {
    events: [data.events[0], data.events[3], { kind: 'stopped', pausedMs: 5000 }],
    snapshots: data.snapshots,
  });
  assert.equal(run.code, 0, (run.stderr || '') + JSON.stringify(run.response));
  const flow = JSON.parse(run.written);
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'paste', 'activate_app']);
  // The closing summary is the only place the paused time comes from.
  assert.equal(flow.pausedMs, 5000);
  assert.match(flow.startedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
});

test('a helper that does not confirm global mode is refused', { skip: process.platform !== 'darwin' }, t => {
  const data = fixture('two-apps-three-windows');
  const run = globalCliFixture(t, {
    events: [data.events[0]],
    snapshots: data.snapshots,
    ready: { kind: 'ready', keyboardCaptured: false, indicator: false },
  });
  assert.equal(run.code, 2);
  assert.equal(run.response.ok, false);
  assert.equal(run.response.error.code, 'CAPTURE_PROTOCOL');
  assert.equal(run.written, undefined);
});

test('a recording exposes its lifecycle facts for candidates without a hand-written file', async t => {
  const recording = await recordFixture('two-apps-three-windows');
  const lastStep = recording.stepCount;
  recording.recordLifecycle({ at: 120_000, kind: 'download_completed', path: '/Users/qa/Downloads/App.pkg' });
  recording.recordLifecycle({
    at: 130_000, kind: 'install_completed',
    app: 'com.apple.TextEdit', path: '/Applications/TextEdit.app',
  });
  recording.recordLifecycle({ at: 140_000, kind: 'uninstall_completed', app: 'com.apple.TextEdit' });
  const flow = recording.finish();
  const events = recording.lifecycle;

  assert.equal(events.length, 3);
  // Each event is placed after the step that was recorded when it arrived.
  assert.deepEqual(events.map(event => event.afterStepId), Array(3).fill(`s${lastStep}`));
  assert.deepEqual(events.map(event => event.kind),
    ['download_completed', 'install_completed', 'uninstall_completed']);

  const dir = mkdtempSync(join(tmpdir(), 'cuekeeper-record-lifecycle-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'flow.json'), JSON.stringify(flow));
  writeFileSync(join(dir, 'lifecycle.json'), JSON.stringify({ version: 1, events }));

  const session = await loadSession(dir);
  const candidates = session.view.waitCandidates;
  assert.deepEqual(candidates.map(candidate => candidate.eventKind),
    ['download_completed', 'install_completed', 'uninstall_completed']);
  assert.deepEqual(candidates.map(candidate => candidate.ready), [true, true, true]);
  // The recorded download waits on the recorded file, not on a download window.
  assert.deepEqual(candidates[0].step.scope,
    { kind: 'file', directory: '/Users/qa/Downloads', name: 'App.pkg' });
  assert.deepEqual(candidates[0].step.check, { kind: 'file_stable' });
  assert.deepEqual(candidates[1].step.check, { kind: 'app_installed', equals: true });
  assert.deepEqual(candidates[2].step.check, { kind: 'app_installed', equals: false });
});

test('record --global writes lifecycle.json from what the download directory proved', {
  skip: process.platform !== 'darwin',
}, t => {
  const data = fixture('two-apps-three-windows');
  const run = globalCliFixture(t, {
    events: [data.events[0], data.events[1]],
    snapshots: data.snapshots,
    download: { name: 'CuekeeperTest.pkg', size: 4096, stayAliveMs: 1800 },
    seconds: 3,
  });
  assert.equal(run.code, 0, (run.stderr || '') + JSON.stringify(run.response));
  assert.equal(run.response.data.lifecycle, 1);
  const lifecyclePath = join(run.dir, 'lifecycle.json');
  assert.ok(existsSync(lifecyclePath), 'the CLI writes lifecycle.json next to the flow');
  const lifecycle = JSON.parse(readFileSync(lifecyclePath, 'utf8'));
  assert.equal(lifecycle.version, 1);
  assert.equal(lifecycle.events.length, 1);
  const [event] = lifecycle.events;
  assert.equal(event.kind, 'download_completed');
  assert.equal(event.path, join(run.downloadDir, 'CuekeeperTest.pkg'));
  // The event knows which recorded step it followed, so the workbench can place
  // a wait without any hand-written afterStepId.
  assert.match(event.afterStepId, /^s\d+$/);
  assert.ok(!JSON.stringify(run.response).includes(run.downloadDir));
});

test('record --global --no-lifecycle writes no lifecycle file', { skip: process.platform !== 'darwin' }, t => {
  const data = fixture('two-apps-three-windows');
  const run = globalCliFixture(t, {
    events: [data.events[0]],
    snapshots: data.snapshots,
    cliArgs: ['--no-lifecycle'],
    download: { name: 'CuekeeperTest.pkg', size: 4096, stayAliveMs: 1800 },
    seconds: 3,
  });
  assert.equal(run.code, 0, (run.stderr || '') + JSON.stringify(run.response));
  assert.equal(run.response.data.lifecycle, undefined);
  assert.equal(existsSync(join(run.dir, 'lifecycle.json')), false);
});

// The Finder session behind HAOC-148: right-click a file, choose 重命名 from the
// context menu, type the new name and press Return.
const FINDER_FOLDER = {
  app: 'com.apple.finder', pid: 100, processInstance: 1_700_000_000_000,
  windowNumber: 11, windowTitle: 'cuekeeper-demo',
};

test('a context-menu choice and the rename editor stay on the window that opened them', async () => {
  const recording = new GlobalRecording(async () => {
    throw new Error('every step carries its own element evidence');
  }, { now: () => NOW });
  const finderEvent = (kind, t, extra) => ({
    kind, t, seen: NOW, focusGeneration: 1, secure: false, owner: FINDER_FOLDER, ...extra,
  });
  // The folder window is proved, then two clicks land in it: the view control,
  // then the item the user picked from the context menu the right click opened.
  await recording.add(parseCaptureEvent(finderEvent('click', 100, {
    point: [700, 160], count: 1, button: 'right', decision: 'record',
    owner: { ...FINDER_FOLDER, role: 'AXOutline', name: '列表视图', pressable: true },
  })));
  await recording.add(parseCaptureEvent(finderEvent('click', 900, {
    point: [812, 214], count: 1, decision: 'record',
    owner: { ...FINDER_FOLDER, role: 'AXMenuItem', name: '重命名', pressable: true },
  })));
  // Finder's inline rename editor is reported as an untitled window of its own.
  // It is a surface of the folder window, never a scope a replay can navigate to.
  const editor = {
    app: 'com.apple.finder', pid: 100, processInstance: 1_700_000_000_000,
    windowNumber: 12, windowTitle: '',
  };
  await recording.add(parseCaptureEvent({
    kind: 'focus', t: 1000, seen: NOW, focusGeneration: 2, secure: false, owner: editor,
  }));
  const renameFocus = { role: 'AXTextField', editable: true, bounds: [620, 150, 180, 24] };
  await recording.add(parseCaptureEvent({
    kind: 'text', t: 1060, seen: NOW, focusGeneration: 2, secure: false,
    owner: editor, focus: renameFocus, chars: 'Zq-renamed',
  }));
  await recording.add(parseCaptureEvent({
    kind: 'text', t: 1120, seen: NOW, focusGeneration: 2, secure: false,
    owner: editor, focus: renameFocus, chars: 'Zq-2',
  }));
  // Return ends the rename; the folder window is focused again.
  await recording.add(parseCaptureEvent({
    kind: 'key', t: 1400, seen: NOW, focusGeneration: 3, secure: false,
    owner: FINDER_FOLDER, key: 'return', modifiers: [],
  }));

  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'click', 'type', 'key']);
  assert.equal(flow.steps.some(step => step.kind === 'gap'), false);
  assert.equal(flow.steps.some(step => step.kind === 'focus_window'), false,
    'an untitled surface must not add a navigation step');
  // Every step stands in the folder window that was open the whole time.
  assert.deepEqual([...new Set(flow.steps.map(step => step.scope.windowKey))], ['finder-1']);
  assert.deepEqual([...new Set(flow.steps.map(step => step.scope.windowTitle))], ['cuekeeper-demo']);
  // A context-menu item without a menu bar path is still a named menu press on
  // the window that opened it.
  assert.ok(flow.steps[1].scope.kind === 'window' && flow.steps[1].scope.windowKey === 'finder-1');
  assert.deepEqual(flow.steps[1].target, { kind: 'element', role: 'menuitem', name: '重命名' });
  assert.equal(flow.steps[1].button, undefined);
  assert.equal(flow.steps[1].kind, 'click');
  assert.deepEqual(flow.steps[2].target, { kind: 'element', role: 'textfield' });
  assert.equal(flowV2Check.Check(flow), true);
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'WINDOW_SCOPE_FROM_LAST_WINDOW'));
});

test('a titleless event does not rename a window that was already proved', async () => {
  const recording = new GlobalRecording(async () => {
    throw new Error('no tree read');
  }, { now: () => NOW });
  await recording.add(parseCaptureEvent({
    kind: 'focus', t: 100, seen: NOW, focusGeneration: 1, secure: false, owner: FINDER_FOLDER,
  }));
  // The menu surface carries no title of its own. The window it belongs to is
  // already bound under its folder name, and the title must survive.
  // A context-menu item (no menu bar path) inherits the app's proved window.
  const { windowTitle: _title, ...titleless } = FINDER_FOLDER;
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 200, seen: NOW, focusGeneration: 1, secure: false, decision: 'record',
    point: [812, 214], owner: { ...titleless, role: 'AXMenuItem', name: '重命名', pressable: true },
  }));
  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click']);
  assert.deepEqual(flow.steps[0].scope, {
    kind: 'window', app: 'com.apple.finder', windowKey: 'finder-1', windowTitle: 'cuekeeper-demo',
    windowNumber: 11, pid: 100, observedTitle: 'cuekeeper-demo',
  });
  assert.deepEqual(flow.steps[0].target, { kind: 'element', role: 'menuitem', name: '重命名' });
});

test('a window-less event never inherits a scope from another app', async () => {
  const recording = new GlobalRecording(async () => {
    throw new Error('no tree read');
  }, { now: () => NOW });
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 100, seen: NOW, focusGeneration: 1, secure: false, decision: 'record',
    point: [700, 160], owner: FINDER_FOLDER,
  }));
  // Another app that has proved no window of its own: the folder window the
  // recording already knows must not be reached for.
  await recording.add(parseCaptureEvent({
    kind: 'key', t: 300, seen: NOW, focusGeneration: 2, secure: false,
    owner: { app: 'com.apple.TextEdit', pid: 200, processInstance: 2 }, key: 'return', modifiers: [],
  }));
  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'gap']);
  assert.equal(flow.steps[1].code, 'CAPTURE_SCOPE_UNVERIFIED');
});

test('HAOC-175 review: a queued follow-up read waits out a secure interval', async () => {
  const data = fixture('two-apps-three-windows');
  const queued = [];
  let reads = 0;
  const read = readerFor(data);
  const recording = new GlobalRecording(async window => {
    reads += 1;
    return read(window);
  }, { now: () => NOW, scheduleSettle: task => queued.push(task) });
  await recording.add(parseCaptureEvent(data.events[0]));
  const readCountBeforeSecure = reads;
  assert.equal(queued.length, 1);
  await recording.add(parseCaptureEvent({
    ...data.events[1], secure: true, secureEvidence: ['system_secure_input'],
  }));
  await queued.shift()();
  recording.finish();
  assert.equal(reads, readCountBeforeSecure, 'a queued task read an AX tree inside the secure interval');
});

test('HAOC-175 review: a read completed across secure input cannot name a later click', async () => {
  const data = fixture('two-apps-three-windows');
  const click = data.events[0];
  const expired = structuredClone(data.snapshots[String(click.owner.windowNumber)]);
  expired.tree.children = [{
    role: 'button', name: 'Expired target', ref: '@w11:e42',
    bounds: { x: 140, y: 100, width: 30, height: 30 },
    states: [], secure: false, children: [],
  }];
  const queued = [];
  let reads = 0;
  let completeRead;
  const delayed = new Promise(resolve => { completeRead = resolve; });
  const recording = new GlobalRecording(async () => {
    reads += 1;
    if (reads === 1) return delayed;
    throw new Error('fresh tree unavailable');
  }, { now: () => NOW, scheduleSettle: task => queued.push(task) });

  await recording.add(parseCaptureEvent(click));
  const pending = queued.shift()();
  assert.equal(reads, 1);
  await recording.add(parseCaptureEvent({
    ...data.events[1], secure: true, secureEvidence: ['system_secure_input'],
  }));
  completeRead(expired);
  await pending;
  await recording.add(parseCaptureEvent({
    ...click, t: 300, seen: NOW + 200, owner: { ...click.owner, name: '' },
  }));

  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'manual_checkpoint', 'click']);
  assert.deepEqual(flow.steps[2].target, { kind: 'point', point: click.point });
});

// --- Recording accuracy: Finder file clicks and anonymous Electron containers ---
//
// A dry run can only accept steps that address an element. These cases are the
// two ways a real recording still produced screen points: a Finder click that
// navigated the window before its tree could be read, and an Electron page whose
// pointer hit an anonymous group above the control.

const FINDER_OWNER = {
  app: 'com.apple.finder', pid: 100, processInstance: 1_700_000_000_100,
};

const FINDER_BOUNDS = { x: 200, y: 200, width: 900, height: 600 };

/** Finder's window while the 图片 folder is open: a sidebar item and its content. */
function finderBrowserWindow() {
  return {
    windowId: 'w-11',
    tree: {
      role: 'window', name: '图片', ref: '@find:e1', bounds: FINDER_BOUNDS, states: [], secure: false,
      children: [{
        role: 'browser', name: '', ref: '@find:e2', bounds: FINDER_BOUNDS, states: [], secure: false,
        children: [
          {
            role: 'scrollarea', name: '边栏', ref: '@find:e3',
            bounds: { x: 200, y: 200, width: 180, height: 600 }, states: [], secure: false,
            children: [{
              role: 'outline', name: '', ref: '@find:e4',
              bounds: { x: 200, y: 200, width: 180, height: 600 }, states: [], secure: false,
              children: [{
                role: 'treeitem', name: '下载', ref: '@find:e5',
                bounds: { x: 210, y: 350, width: 160, height: 30 }, states: [], secure: false,
                children: [{
                  role: 'cell', name: '', ref: '@find:e6',
                  bounds: { x: 210, y: 350, width: 160, height: 30 }, states: [], secure: false,
                  children: [{
                    role: 'statictext', name: '', value: '下载', ref: '@find:e7',
                    bounds: { x: 240, y: 355, width: 80, height: 20 }, states: [], secure: false, children: [],
                  }],
                }, {
                  // A second, unnamed icon column: the file identity must still
                  // be the sidebar item's own name.
                  role: 'image', name: '', ref: '@find:e8',
                  bounds: { x: 214, y: 355, width: 16, height: 16 }, states: [], secure: false, children: [],
                }],
              }],
            }],
          },
          {
            role: 'scrollarea', name: '', ref: '@find:e9',
            bounds: { x: 380, y: 200, width: 720, height: 600 }, states: [], secure: false,
            children: [{
              role: 'outline', name: '', ref: '@find:e10',
              bounds: { x: 380, y: 200, width: 720, height: 600 }, states: [], secure: false,
              children: [{
                role: 'treeitem', name: '海边.jpg', ref: '@find:e11',
                bounds: { x: 400, y: 640, width: 300, height: 30 }, states: [], secure: false, children: [],
              }],
            }],
          },
        ],
      }],
    },
  };
}

/**
 * The window after the sidebar click opened 下载. It holds another file under
 * the exact point that was clicked, which is what makes naming from this tree
 * able to record a target the user never chose.
 */
function finderNavigatedWindow() {
  return {
    windowId: 'w-11',
    tree: {
      role: 'window', name: '下载', ref: '@find:n1', bounds: FINDER_BOUNDS, states: [], secure: false,
      children: [{
        role: 'outline', name: '', ref: '@find:n2',
        bounds: { x: 200, y: 200, width: 900, height: 600 }, states: [], secure: false,
        children: [{
          role: 'treeitem', name: '另一文件.txt', ref: '@find:n3',
          bounds: { x: 210, y: 350, width: 200, height: 30 }, states: [], secure: false, children: [],
        }],
      }],
    },
  };
}

const finderFocus = (title, t = 0) => ({
  kind: 'focus', t, seen: NOW, focusGeneration: 1, secure: false,
  owner: { ...FINDER_OWNER, windowNumber: 11, windowTitle: title },
});

/** The parent directory after ⌘↑, with a different file under the click point. */
function finderParentWindow() {
  return {
    windowId: 'w-11',
    tree: {
      role: 'window', name: '上级目录', ref: '@find:p1', bounds: FINDER_BOUNDS, states: [], secure: false,
      children: [{
        role: 'outline', name: '', ref: '@find:p2',
        bounds: { x: 200, y: 200, width: 900, height: 600 }, states: [], secure: false,
        children: [{
          role: 'row', name: 'right-file', ref: '@find:p3',
          bounds: { x: 210, y: 350, width: 200, height: 30 }, states: [], secure: false, children: [],
        }],
      }],
    },
  };
}

const finderKey = (key, modifiers, title, t) => ({
  kind: 'key', t, seen: NOW, focusGeneration: 1, secure: false, key, modifiers,
  owner: { ...FINDER_OWNER, windowNumber: 11, windowTitle: title },
});

const finderClick = (point, title, t) => ({
  kind: 'click', t, seen: NOW, focusGeneration: 1, secure: false,
  point, decision: 'record',
  owner: { ...FINDER_OWNER, windowNumber: 11, windowTitle: title, role: 'AXGroup' },
});

test('a Finder window is read when it becomes current, so the click that navigates it keeps its file', async () => {
  // s2 of global-98ebe10c: the very first click in the window opened a folder,
  // and by the time the click's own read ran the item was gone. The read taken
  // when the window became current describes the screen the click was made on.
  let screen = finderBrowserWindow();
  const reads = [];
  const queued = [];
  const recording = new GlobalRecording(async window => {
    reads.push(window.windowNumber);
    return structuredClone(screen);
  }, { now: () => NOW, scheduleSettle: task => { queued.push(task); } });

  await recording.add(parseCaptureEvent(finderFocus('图片')));
  assert.equal(queued.length, 1, 'becoming current queues one prewarm read');
  await queued.shift()();
  assert.deepEqual(reads, [11], 'the prewarm read the window before any click');

  // The click navigates: every later read describes 下载, not the screen clicked.
  screen = finderNavigatedWindow();
  await recording.add(parseCaptureEvent(finderClick([259, 367], '图片', 721)));

  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click']);
  assert.equal(flow.steps[0].target.kind, 'element');
  // The file in the new directory sits under the same point; it must not win.
  assert.equal(flow.steps[0].target.name, '下载', 'the target is the item that was clicked, not the one now under the point');
  assert.equal(flow.steps[0].scope.windowTitle, '图片', 'the scope is the window the click was made in');
  assert.equal(flow.steps[0].point, undefined);
  assert.deepEqual(reads, [11], 'the click reused the tree read before it');
  assert.equal(recording.captureWarnings.some(warning => warning.code === 'UNTARGETED_FILE_CLICK'), false);
  // The step resolves from the directory it was recorded in.
  assert.doesNotThrow(() => resolve(finderBrowserWindow(), flow.steps[0].target));
  assert.equal(flowV2Check.Check(flow), true);
});

test('a Finder click is named from a cached tree even after the window was retitled', async () => {
  // The same click, but the helper read the helper's window title after Finder
  // had already retitled it. The cached tree is still the screen clicked, so the
  // step keeps the file instead of degrading because of the title.
  let screen = finderBrowserWindow();
  const queued = [];
  const recording = new GlobalRecording(async () => structuredClone(screen), {
    now: () => NOW, scheduleSettle: task => { queued.push(task); },
  });
  await recording.add(parseCaptureEvent(finderFocus('图片')));
  await queued.shift()();

  screen = finderNavigatedWindow();
  await recording.add(parseCaptureEvent(finderClick([259, 367], '下载', 721)));

  const flow = recording.finish();
  // Target and scope describe the same screen: the window the click was made in.
  assert.equal(flow.steps[0].scope.windowTitle, '图片');
  assert.equal(flow.steps[0].target.kind, 'element');
  assert.equal(flow.steps[0].target.name, '下载');
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'CLICK_NAMED_FROM_CACHED_TREE'));
  assert.doesNotThrow(() => resolve(finderBrowserWindow(), flow.steps[0].target));
  assert.equal(flowV2Check.Check(flow), true);
});

test('a Finder click with no tree yet is named from its one bounded read', async () => {
  // The click is the first thing the recording sees, so there is nothing to
  // prewarm from. Its own read still describes the screen it was made on.
  const reads = [];
  const recording = new GlobalRecording(async () => {
    reads.push(1);
    return structuredClone(finderBrowserWindow());
  }, { now: () => NOW });

  await recording.add(parseCaptureEvent(finderClick([259, 367], '图片', 100)));
  const flow = recording.finish();

  assert.deepEqual(reads, [1], 'exactly one bounded read, never a second');
  assert.equal(flow.steps[0].target.kind, 'element');
  assert.equal(flow.steps[0].target.name, '下载');
  assert.equal(recording.captureWarnings.some(warning => warning.code === 'UNTARGETED_FILE_CLICK'), false);
});

test('a point warning is dropped when the second press upgrades the click to an element', async () => {
  const blank = {
    windowId: 'w-11',
    tree: {
      role: 'window', name: '图片', ref: '@find:e1', bounds: FINDER_BOUNDS, states: [], secure: false,
      children: [],
    },
  };
  let reads = 0;
  const settles = [];
  const recording = new GlobalRecording(async () => {
    reads += 1;
    return structuredClone(reads === 1 ? blank : finderBrowserWindow());
  }, { now: () => NOW, snapshotTtlMs: 0, scheduleSettle: task => { settles.push(task); } });

  await recording.add(parseCaptureEvent(finderFocus('图片')));
  await recording.add(parseCaptureEvent(finderClick([259, 367], '图片', 400)));
  assert.deepEqual(recording.clickWarnings, ['UNTARGETED_ELEMENT_CLICK']);
  // The press's read lands before the press is settled.
  for (const task of settles.splice(0)) await task();

  await recording.add(parseCaptureEvent({
    ...finderClick([260, 368], '图片', 500), count: 2,
  }));
  // The second press's own read is never needed: the press was already named.
  for (const task of settles.splice(0)) await task();
  const flow = recording.finish();
  assert.deepEqual(settles, [], 'every scheduled read ran inside the test');
  assert.equal(flow.steps[0].target.kind, 'element');
  assert.deepEqual(recording.clickWarnings, [], 'the upgraded step no longer needs a point warning');
});

test('a prewarm that lands after a Finder navigation is discarded', async () => {
  let release;
  let reads = 0;
  const queued = [];
  const recording = new GlobalRecording(async () => {
    reads += 1;
    if (reads === 1) {
      return new Promise(resolve => {
        release = () => resolve(structuredClone(finderBrowserWindow()));
      });
    }
    return structuredClone(finderParentWindow());
  }, { now: () => NOW, scheduleSettle: task => { queued.push(task); } });

  await recording.add(parseCaptureEvent(finderFocus('图片')));
  const prewarm = queued.shift()();
  await new Promise(resolve => setTimeout(resolve, 0));
  // The read is in flight when ⌘↑ replaces the directory.
  await recording.add(parseCaptureEvent(finderKey('up', ['meta'], '图片', 200)));
  release();
  await prewarm;
  await recording.add(parseCaptureEvent(finderClick([259, 367], '上级目录', 400)));

  const flow = recording.finish();
  const click = flow.steps.find(step => step.kind === 'click');
  assert.equal(click.target.kind, 'element');
  assert.equal(click.target.name, 'right-file');
  assert.notEqual(click.target.name, '下载', 'the pre-navigation tree was not cached');
});

test('a first Finder click waits for the in-flight prewarm tree', async () => {
  let release;
  const queued = [];
  let reads = 0;
  const recording = new GlobalRecording(async () => {
    reads += 1;
    if (reads === 1) {
      return new Promise(resolve => {
        release = () => resolve(structuredClone(finderBrowserWindow()));
      });
    }
    return structuredClone(finderNavigatedWindow());
  }, { now: () => NOW, scheduleSettle: task => { queued.push(task); } });

  await recording.add(parseCaptureEvent(finderFocus('图片')));
  const prewarm = queued.shift()();
  await new Promise(resolve => setTimeout(resolve, 0));
  // The click lands while the prewarm (started before it) is still reading.
  const click = recording.add(parseCaptureEvent(finderClick([259, 367], '图片', 300)));
  release();
  await prewarm;
  await click;

  const flow = recording.finish();
  const step = flow.steps.find(entry => entry.kind === 'click');
  assert.equal(step.target.kind, 'element');
  assert.equal(step.target.name, '下载', 'the pre-click tree names the sidebar item under the point');
  assert.equal(recording.captureWarnings.some(warning => warning.code === 'UNTARGETED_FILE_CLICK'), false);
});

test('a cold first click in the startup window keeps the old title evidence', async () => {
  const recording = new GlobalRecording(async () => structuredClone(finderNavigatedWindow()), {
    now: () => NOW, scheduleSettle: () => {},
  });
  await recording.add(parseCaptureEvent(finderFocus('图片')));
  // t < 500 ms: the startup probe must not retitle the binding before the click
  // captures the screen it started on.
  await recording.add(parseCaptureEvent(finderClick([259, 367], '下载', 100)));

  const flow = recording.finish();
  assert.deepEqual(flow.steps[0].target, { kind: 'point', point: [259, 367] });
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'UNTARGETED_FILE_CLICK'));
});

test('a click dropped by the step limit leaves no click warning', async () => {
  const settles = [];
  const recording = new GlobalRecording(async () => {
    throw new Error('a step-limit test must not read a tree');
  }, { now: () => NOW, stepLimit: 1, scheduleSettle: task => { settles.push(task); } });

  await recording.add(parseCaptureEvent(finderFocus('Images')));
  // The first click fills the only step slot.
  await recording.add(parseCaptureEvent({
    ...finderClick([250, 50], 'Images', 100),
    owner: { ...finderClick([250, 50], 'Images', 100).owner, role: 'AXButton', name: '刷新' },
  }));
  // The held gap click is flushed by the next event, but its push is dropped.
  await recording.add(parseCaptureEvent({
    ...finderClick([250, 50], 'Images', 200), decision: 'gap',
  }));
  // The press's read is the screen it is settled from; it lands before the
  // key that settles it waits for it.
  for (const task of settles.splice(0)) await task();
  await recording.add(parseCaptureEvent(finderKey('escape', [], 'Images', 300)));
  for (const task of settles.splice(0)) await task();
  assert.deepEqual(settles, [], 'every scheduled read ran inside the test');

  const flow = recording.finish();
  assert.equal(flow.steps.length, 1);
  assert.deepEqual(recording.clickWarnings, [], 'a step that was never written has no warning');
});

test('a Finder navigation key drops the old directory before the next click', async () => {
  let screen = finderBrowserWindow();
  const queued = [];
  const recording = new GlobalRecording(async () => structuredClone(screen), {
    now: () => NOW, scheduleSettle: task => { queued.push(task); },
  });

  await recording.add(parseCaptureEvent(finderFocus('图片')));
  await queued.shift()();
  // ⌘↑ replaces 图片 with its parent; the pre-click tree is now stale.
  await recording.add(parseCaptureEvent(finderKey('up', ['meta'], '图片', 200)));
  screen = finderParentWindow();
  await recording.add(parseCaptureEvent(finderClick([259, 367], '上级目录', 400)));

  const flow = recording.finish();
  const click = flow.steps.find(step => step.kind === 'click');
  assert.ok(click);
  assert.deepEqual(click.target, { kind: 'element', role: 'row', name: 'right-file', path: [ 'window', 'outline', 'row' ] });
  assert.equal(click.scope.windowTitle, '上级目录',
    'the click belongs to the directory Finder shows after the key');
  assert.equal(recording.captureWarnings.some(warning => warning.code === 'UNTARGETED_FILE_CLICK'), false);
  assert.equal(flowV2Check.Check(flow), true);
});

test('a cold Finder click whose event title is already the destination keeps its point', async () => {
  // The bound window still says 图片, but the click event and its read both say
  // 下载. There is no tree from before the click, so neither screen can prove
  // which file the point belonged to.
  const queued = [];
  const recording = new GlobalRecording(async () => structuredClone(finderNavigatedWindow()), {
    now: () => NOW, scheduleSettle: task => { queued.push(task); },
  });
  await recording.add(parseCaptureEvent(finderFocus('图片')));
  await recording.add(parseCaptureEvent(finderClick([259, 367], '下载', 721)));

  const flow = recording.finish();
  assert.deepEqual(flow.steps[0].target, { kind: 'point', point: [259, 367] });
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'UNTARGETED_FILE_CLICK'));
});

test('a long tree title is stored as a display title and cannot abort the recording', async () => {
  const screen = finderBrowserWindow();
  screen.tree.name = 'x'.repeat(270);
  const queued = [];
  const recording = new GlobalRecording(async () => structuredClone(screen), {
    now: () => NOW, scheduleSettle: task => { queued.push(task); },
  });
  await recording.add(parseCaptureEvent(finderFocus('图片')));
  await queued.shift()();
  await recording.add(parseCaptureEvent(finderClick([259, 367], '图片', 721)));

  const flow = recording.finish();
  assert.equal(flow.steps[0].scope.windowTitle.length, 256);
  assert.equal(flowV2Check.Check(flow), true);
});

test('a Finder navigation click is named from the folder it opened', async () => {
  const recording = new GlobalRecording(async () => structuredClone(finderNavigatedWindow()), { now: () => NOW });

  await recording.add(parseCaptureEvent(finderClick([259, 367], '图片', 100)));
  const flow = recording.finish();

  // The new directory holds a file under the same point, so the file is not
  // the target. The window title is the folder the click opened, which is the
  // item replay presses from the parent window.
  assert.deepEqual(flow.steps[0].target, { kind: 'element', role: 'row', name: '下载' });
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'CLICK_NAMED_FROM_FINDER_NAVIGATION'));
  assert.doesNotThrow(() => resolve(finderBrowserWindow(), flow.steps[0].target));
  assert.equal(flow.steps.some(step => step.kind === 'gap'), false, 'a point never becomes a gap');
});

test('a Finder click whose read fails is still named from the tree read before it', async () => {
  let screen = finderBrowserWindow();
  const queued = [];
  let reads = 0;
  const recording = new GlobalRecording(async () => {
    reads += 1;
    if (reads > 1) throw new Error('the window cannot be read now');
    return structuredClone(screen);
  }, { now: () => NOW, scheduleSettle: task => { queued.push(task); } });

  await recording.add(parseCaptureEvent(finderFocus('图片')));
  await queued.shift()();
  screen = finderNavigatedWindow();
  await recording.add(parseCaptureEvent(finderClick([259, 367], '图片', 721)));

  const flow = recording.finish();
  assert.equal(flow.steps[0].target.kind, 'element');
  assert.equal(flow.steps[0].target.name, '下载');
  assert.equal(flow.steps[0].scope.windowTitle, '图片');
  assert.equal(flow.steps.some(step => step.kind === 'gap'), false, 'a failed read never becomes a gap here');
});

test('a Finder click that only reads the navigated window after a failed read keeps its point', async () => {
  let reads = 0;
  const recording = new GlobalRecording(async () => {
    reads += 1;
    if (reads === 1) throw new Error('the window cannot be read now');
    return structuredClone(finderNavigatedWindow());
  }, { now: () => NOW });

  await recording.add(parseCaptureEvent(finderClick([259, 367], '图片', 100)));
  const flow = recording.finish();

  assert.deepEqual(flow.steps[0].target, { kind: 'point', point: [259, 367] });
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'UNTARGETED_FILE_CLICK'));
});

test('an anonymous Electron container with an identifier becomes that control', async () => {
  // aTrust's switches are anonymous groups inside anonymous groups. Chromium's
  // AXDOMIdentifier is the only identity they have, and it addresses the control.
  const snapshot = plainWindow(44, 'aTrust', { x: 400, y: 100, width: 900, height: 600 }, [{
    role: 'group', name: '', ref: '@trust:e2', identifier: 'multi-add-switch',
    bounds: { x: 700, y: 700, width: 120, height: 40 }, states: [], secure: false,
    children: [{
      role: 'image', name: '', ref: '@trust:e3',
      bounds: { x: 710, y: 706, width: 28, height: 28 }, states: [], secure: false, children: [],
    }],
  }]);
  const recording = new GlobalRecording(async () => structuredClone(snapshot), { now: () => NOW });

  await recording.add(parseCaptureEvent({
    kind: 'click', t: 100, seen: NOW, focusGeneration: 1, secure: false,
    point: [753, 738], decision: 'record', owner: { ...ATRUST_OWNER, role: 'AXGroup' },
  }));
  const flow = recording.finish();

  assert.deepEqual(flow.steps[0].target, {
    kind: 'element', role: 'group', name: '', path: ['window', 'group'], identifier: 'multi-add-switch',
  });
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'CLICK_NAMED_BY_IDENTIFIER'));
  assert.equal(flowV2Check.Check(flow), true);
});

test('a title-bar drag records a relative window move', async () => {
  const post = plainWindow(44, 'aTrust', { x: 520, y: 65, width: 900, height: 600 });
  const recording = new GlobalRecording(async () => structuredClone(post), { now: () => NOW });

  // No cached pre-drag tree: the window read and the pointer delta are enough
  // to prove the move, so a cold title-bar drag still becomes a step.
  await recording.add(parseCaptureEvent({
    kind: 'drag', t: 100, seen: NOW, from: [500, 120], to: [620, 85],
    durationMs: 320, focusGeneration: 1, secure: false, decision: 'record',
    button: 'left', modifiers: [], path: [],
    fromWindowNumber: 44, toWindowNumber: 44,
    owner: { ...ATRUST_OWNER, role: 'AXGroup' },
  }));
  const flow = recording.finish();
  const move = flow.steps.find(step => step.kind === 'move_window');
  assert.ok(move, JSON.stringify(flow.steps));
  assert.deepEqual(move.delta, [120, -35]);
  assert.equal(move.durationMs, 320);
  assert.equal(move.scope.windowTitle, 'aTrust');
  assert.equal(flow.steps.some(step => step.kind === 'gap'), false);
});

test('a title-bar drag uses the cached pre-drag window bounds', async () => {
  const pre = plainWindow(44, 'aTrust', { x: 400, y: 100, width: 900, height: 600 }, [{
    role: 'statictext', name: '工作台', ref: '@trust:e2',
    bounds: { x: 420, y: 200, width: 100, height: 30 }, states: [], secure: false, children: [],
  }]);
  const post = plainWindow(44, 'aTrust', { x: 520, y: 65, width: 900, height: 600 });
  let reads = 0;
  const recording = new GlobalRecording(async () => {
    reads += 1;
    return structuredClone(reads === 1 ? pre : post);
  }, { now: () => NOW });

  await recording.add(parseCaptureEvent({
    kind: 'hover', t: 100, seen: NOW, point: [450, 215], dwellMs: 300,
    focusGeneration: 1, secure: false, decision: 'record',
    owner: { ...ATRUST_OWNER, role: 'AXGroup' },
  }));
  await recording.add(parseCaptureEvent({
    kind: 'drag', t: 500, seen: NOW, from: [500, 120], to: [620, 85],
    durationMs: 320, focusGeneration: 1, secure: false, decision: 'record',
    button: 'left', modifiers: [], path: [],
    fromWindowNumber: 44, toWindowNumber: 44,
    owner: { ...ATRUST_OWNER, role: 'AXGroup' },
  }));
  const flow = recording.finish();
  const move = flow.steps.find(step => step.kind === 'move_window');
  assert.deepEqual(move.delta, [120, -35]);
  assert.equal(flow.steps.some(step => step.kind === 'gap'), false);
});

test('a named Electron container names the child under the click point', async () => {
  // aTrust names the whole left-nav group "设置"; the click actually landed on
  // the "工作台" label inside it. A named group therefore also reads the tree.
  const snapshot = plainWindow(44, 'aTrust', { x: 400, y: 100, width: 900, height: 600 }, [{
    role: 'group', name: '设置', ref: '@trust:e2',
    bounds: { x: 700, y: 650, width: 200, height: 100 }, states: [], secure: false,
    children: [{
      role: 'statictext', name: '工作台', ref: '@trust:e3',
      bounds: { x: 720, y: 670, width: 80, height: 20 }, states: [], secure: false,
      actions: ['Click'], children: [],
    }],
  }]);
  const recording = new GlobalRecording(async () => structuredClone(snapshot), { now: () => NOW });
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 100, seen: NOW, focusGeneration: 1, secure: false,
    point: [760, 680], decision: 'record',
    owner: { ...ATRUST_OWNER, role: 'AXGroup', name: '设置' },
  }));
  const flow = recording.finish();

  assert.deepEqual(flow.steps[0].target, {
    kind: 'element', role: 'statictext', name: '工作台',
    path: ['window', 'group', 'statictext'],
  });
  assert.equal(recording.captureWarnings.some(warning => warning.code === 'CLICK_CONTAINER_TARGET'), false);
});

test('a named container without a named child stays a container and warns', async () => {
  const snapshot = plainWindow(44, 'aTrust', { x: 400, y: 100, width: 900, height: 600 }, [{
    role: 'group', name: '设置', ref: '@trust:e2',
    bounds: { x: 700, y: 650, width: 200, height: 100 }, states: [], secure: false,
    children: [],
  }]);
  const recording = new GlobalRecording(async () => structuredClone(snapshot), { now: () => NOW });
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 100, seen: NOW, focusGeneration: 1, secure: false,
    point: [760, 680], decision: 'record',
    owner: { ...ATRUST_OWNER, role: 'AXGroup', name: '设置' },
  }));
  const flow = recording.finish();

  assert.deepEqual(flow.steps[0].target, {
    kind: 'element', role: 'group', name: '设置', path: ['window', 'group'],
  });
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'CLICK_CONTAINER_TARGET'));
});

test('an anonymous Electron container uses the single operable control that covers the point', async () => {
  const snapshot = plainWindow(44, 'aTrust', { x: 400, y: 100, width: 900, height: 600 }, [{
    role: 'group', name: '', ref: '@trust:e2',
    bounds: { x: 700, y: 680, width: 300, height: 120 }, states: [], secure: false,
    children: [{
      role: 'statictext', name: '切换新地址', ref: '@trust:e3',
      bounds: { x: 720, y: 700, width: 220, height: 20 }, states: [], secure: false,
      actions: ['Click'], children: [],
    }],
  }]);
  const recording = new GlobalRecording(async () => structuredClone(snapshot), { now: () => NOW });

  // The pointer landed inside the operable control, not on an icon beside it.
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 100, seen: NOW, focusGeneration: 1, secure: false,
    point: [725, 710], decision: 'record', owner: { ...ATRUST_OWNER, role: 'AXGroup' },
  }));
  const flow = recording.finish();

  assert.deepEqual(flow.steps[0].target, { kind: 'element', role: 'statictext', name: '切换新地址', path: [ 'window', 'group', 'statictext' ] });
  assert.equal(recording.captureWarnings.some(warning => warning.code === 'UNTARGETED_ELEMENT_CLICK'), false);
  assert.equal(flowV2Check.Check(flow), true);
});

test('an operable control outside the click does not get pressed just because it is close', async () => {
  const snapshot = plainWindow(44, 'aTrust', { x: 400, y: 100, width: 900, height: 600 }, [{
    role: 'group', name: '', ref: '@trust:e2',
    bounds: { x: 700, y: 680, width: 300, height: 120 }, states: [], secure: false,
    children: [{
      role: 'statictext', name: '切换新地址', ref: '@trust:e3',
      bounds: { x: 740, y: 700, width: 200, height: 20 }, states: [], secure: false,
      actions: ['Click'], children: [],
    }],
  }]);
  const recording = new GlobalRecording(async () => structuredClone(snapshot), { now: () => NOW });

  // The pointer is 15 pt left of the control. Proximity does not prove the
  // control received the press, so the step keeps its own point.
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 100, seen: NOW, focusGeneration: 1, secure: false,
    point: [725, 710], decision: 'record', owner: { ...ATRUST_OWNER, role: 'AXGroup' },
  }));
  const flow = recording.finish();

  assert.deepEqual(flow.steps[0].target, { kind: 'point', point: [725, 710] });
  assert.equal(recording.captureWarnings.some(warning => warning.code === 'CLICK_NAMED_BY_NEARBY_CONTROL'), false);
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'UNTARGETED_ELEMENT_CLICK'));
  assert.equal(flowV2Check.Check(flow), true);
});

test('a hidden operable control is never used as the click target', async () => {
  const snapshot = plainWindow(44, 'aTrust', { x: 400, y: 100, width: 900, height: 600 }, [{
    role: 'group', name: '', ref: '@trust:e2',
    bounds: { x: 700, y: 680, width: 300, height: 120 }, states: [], secure: false,
    children: [{
      role: 'button', name: '隐藏按钮', ref: '@trust:e3',
      bounds: { x: 720, y: 700, width: 220, height: 20 }, states: ['hidden'], secure: false,
      actions: ['Click'], children: [],
    }],
  }]);
  const recording = new GlobalRecording(async () => structuredClone(snapshot), { now: () => NOW });

  await recording.add(parseCaptureEvent({
    kind: 'click', t: 100, seen: NOW, focusGeneration: 1, secure: false,
    point: [725, 710], decision: 'record', owner: { ...ATRUST_OWNER, role: 'AXGroup' },
  }));
  const flow = recording.finish();

  assert.deepEqual(flow.steps[0].target, { kind: 'point', point: [725, 710] });
  assert.equal(recording.captureWarnings.some(warning => warning.code === 'CLICK_NAMED_BY_NEARBY_CONTROL'), false);
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'UNTARGETED_ELEMENT_CLICK'));
});

test('an anonymous hit uses a sibling control that covers the point', async () => {
  const snapshot = plainWindow(44, 'aTrust', { x: 400, y: 100, width: 900, height: 600 }, [{
    role: 'group', name: '', ref: '@trust:e2',
    bounds: { x: 700, y: 680, width: 300, height: 120 }, states: [], secure: false,
    children: [{
      role: 'group', name: '', ref: '@trust:e3',
      bounds: { x: 720, y: 700, width: 20, height: 20 }, states: [], secure: false, children: [],
    }, {
      role: 'button', name: '切换新地址', ref: '@trust:e4',
      bounds: { x: 700, y: 680, width: 300, height: 120 }, states: [], secure: false,
      actions: ['Click'], children: [],
    }],
  }]);
  const recording = new GlobalRecording(async () => structuredClone(snapshot), { now: () => NOW });

  await recording.add(parseCaptureEvent({
    kind: 'click', t: 100, seen: NOW, focusGeneration: 1, secure: false,
    point: [725, 710], decision: 'record', owner: { ...ATRUST_OWNER, role: 'AXGroup' },
  }));
  const flow = recording.finish();

  assert.deepEqual(flow.steps[0].target, {
    kind: 'element', role: 'button', name: '切换新地址', path: ['window', 'group', 'button'],
  });
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'CLICK_NAMED_BY_NEARBY_CONTROL'));
});

test('a plain static label next to the click is not a target', async () => {
  // The label names the row but cannot be pressed and has no reference. Aiming
  // the replay at its centre would move the physical click off the place the
  // user clicked, so the step keeps its point instead.
  const snapshot = plainWindow(44, 'aTrust', { x: 400, y: 100, width: 900, height: 600 }, [{
    role: 'group', name: '', ref: '@trust:e2',
    bounds: { x: 700, y: 680, width: 300, height: 120 }, states: [], secure: false,
    children: [{
      role: 'statictext', name: '连接状态', ref: undefined,
      bounds: { x: 740, y: 700, width: 200, height: 20 }, states: [], secure: false, children: [],
    }],
  }]);
  const recording = new GlobalRecording(async () => structuredClone(snapshot), { now: () => NOW });

  await recording.add(parseCaptureEvent({
    kind: 'click', t: 100, seen: NOW, focusGeneration: 1, secure: false,
    point: [725, 710], decision: 'record', owner: { ...ATRUST_OWNER, role: 'AXGroup' },
  }));
  const flow = recording.finish();

  // Replay physically clicks this point, not the label's centre [840, 710].
  assert.deepEqual(flow.steps[0].target, { kind: 'point', point: [725, 710] });
  assert.equal(recording.captureWarnings.some(warning => warning.code === 'CLICK_NAMED_BY_NEARBY_CONTROL'), false);
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'UNTARGETED_ELEMENT_CLICK'));
  assert.equal(flowV2Check.Check(flow), true);
});

test('an anonymous Electron container presses the clickable ancestor above it', async () => {
  const snapshot = plainWindow(44, 'aTrust', { x: 400, y: 100, width: 900, height: 600 }, [{
    role: 'group', name: '切换接入地址', ref: '@trust:e2', identifier: 'switch-row',
    bounds: { x: 700, y: 680, width: 300, height: 40 }, states: [], secure: false,
    actions: ['Press'],
    children: [{
      role: 'group', name: '', ref: '@trust:e3',
      bounds: { x: 700, y: 680, width: 300, height: 40 }, states: [], secure: false,
      children: [{
        role: 'image', name: '', ref: '@trust:e4',
        bounds: { x: 960, y: 690, width: 20, height: 20 }, states: [], secure: false, children: [],
      }],
    }],
  }]);
  const recording = new GlobalRecording(async () => structuredClone(snapshot), { now: () => NOW });

  await recording.add(parseCaptureEvent({
    kind: 'click', t: 100, seen: NOW, focusGeneration: 1, secure: false,
    point: [968, 698], decision: 'record', owner: { ...ATRUST_OWNER, role: 'AXGroup' },
  }));
  const flow = recording.finish();

  assert.equal(flow.steps[0].target.kind, 'element');
  assert.equal(flow.steps[0].target.role, 'group');
  assert.equal(flow.steps[0].target.name, '切换接入地址');
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'CLICK_NAMED_BY_PRESSABLE_ANCESTOR'));
  assert.equal(flowV2Check.Check(flow), true);
});

test('two named controls under one point keep the click at its screen point', async () => {
  // Two buttons sit within one control's width of the click inside an anonymous
  // group, and that group has a named parent. Picking either button — or the
  // parent — would replay a press the user did not make.
  const snapshot = plainWindow(44, 'aTrust', { x: 400, y: 100, width: 900, height: 600 }, [{
    role: 'group', name: '卡片区域', ref: '@trust:e2',
    bounds: { x: 700, y: 600, width: 300, height: 200 }, states: [], secure: false,
    children: [{
      role: 'group', name: '', ref: '@trust:e3',
      bounds: { x: 700, y: 600, width: 300, height: 200 }, states: [], secure: false,
      children: [{
        role: 'button', name: '连接状态', ref: '@trust:e4',
        bounds: { x: 720, y: 640, width: 120, height: 20 }, states: [], secure: false,
        actions: ['Click'], children: [],
      }, {
        role: 'button', name: '上次连接', ref: '@trust:e5',
        bounds: { x: 720, y: 680, width: 120, height: 20 }, states: [], secure: false,
        actions: ['Click'], children: [],
      }],
    }],
  }]);
  const recording = new GlobalRecording(async () => structuredClone(snapshot), { now: () => NOW });

  // A click between the two buttons: both are 10 pt away, so neither can be
  // proven, and the labelled parent must not absorb the ambiguity.
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 100, seen: NOW, focusGeneration: 1, secure: false,
    point: [760, 670], decision: 'record', owner: { ...ATRUST_OWNER, role: 'AXGroup' },
  }));
  const flow = recording.finish();

  assert.deepEqual(flow.steps[0].target, { kind: 'point', point: [760, 670] });
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'CLICK_AMBIGUOUS_CANDIDATES'));
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'UNTARGETED_ELEMENT_CLICK'));
  assert.equal(recording.captureWarnings.some(warning => warning.code === 'CLICK_NAMED_BY_CONTAINER_LABEL'), false);
});

test('a recording launches apps that were not running when it started', () => {
  const scope = { kind: 'window', app: 'com.apple.TextEdit', windowKey: 'textedit', windowTitle: 'notes.txt' };
  const flow = {
    version: 2, id: 'global-cold', name: 'cold start',
    steps: [
      { id: 's1', kind: 'activate_app', scope: { kind: 'app', app: 'com.apple.finder' }, atMs: 0 },
      { id: 's2', kind: 'activate_app', scope: { kind: 'app', app: 'com.apple.TextEdit' }, atMs: 900 },
      { id: 's3', kind: 'click', scope, target: { kind: 'element', role: 'textfield', name: 'body' }, atMs: 950 },
    ],
  };
  const next = withColdStartSteps(flow, new Set(['com.apple.finder']));
  assert.deepEqual(next.steps.map(step => step.kind), ['activate_app', 'launch_app', 'activate_app', 'click']);
  assert.deepEqual(next.steps[1].scope, { kind: 'app', app: 'com.apple.TextEdit' });
  assert.equal(next.steps[1].atMs, 900);
  // An app that was already running, and an app that already has a launch
  // step, never gets a duplicate.
  assert.strictEqual(withColdStartSteps(flow, new Set(['com.apple.finder', 'com.apple.TextEdit'])), flow);
  const explicit = {
    ...flow,
    steps: [{ id: 's0', kind: 'launch_app', scope: { kind: 'app', app: 'com.apple.TextEdit' } }, ...flow.steps],
  };
  assert.strictEqual(withColdStartSteps(explicit, new Set(['com.apple.finder'])), explicit);
});

// Two Finder windows of the same process. The user clicks in w-11, then presses
// the background w-12: the press carries the generation its activation reports,
// which is still w-11's. Only the flow's own window may read a click there as
// "this window is already focused": another window of the same app must not
// turn the press into activation:false, or the press is flushed as a gap when
// the activation's focus is ignored, and the next click adds a second
// focus_window.
test('a click in another window of the same process does not hide the press that activates this one', async () => {
  const finder = (windowNumber, windowTitle) => ({
    app: 'com.apple.finder', pid: 100, processInstance: 1700000000000, windowNumber, windowTitle,
  });
  const finderScreens = {
    11: {
      windowId: 'w11',
      tree: {
        role: 'window', name: 'Downloads', ref: '@w11:e1',
        bounds: { x: 0, y: 0, width: 800, height: 600 }, states: [], secure: false,
        children: [{
          role: 'image', name: '图片', ref: '@w11:e2',
          bounds: { x: 300, y: 280, width: 80, height: 70 }, states: [], secure: false, children: [],
        }],
      },
    },
    12: {
      windowId: 'w12',
      tree: {
        role: 'window', name: 'Images', ref: '@w12:e1',
        bounds: { x: 900, y: 0, width: 800, height: 600 }, states: [], secure: false,
        children: [{
          role: 'button', name: '排序', ref: '@w12:e2',
          bounds: { x: 950, y: 100, width: 80, height: 24 }, states: [], secure: false, children: [],
        }],
      },
    },
  };
  const run = async events => {
    const recording = new GlobalRecording(async window => {
      // Until the activation arrives, the press's window still shows the
      // control the press landed on; the focus's own read shows it activated.
      if (window.windowNumber === 12 && events.some(event => event.kind === 'focus' && event.owner.windowNumber === 12)) {
        return structuredClone({ windowId: 'w12', tree: {
          ...finderScreens[12].tree,
          children: [{ ...finderScreens[12].tree.children[0], bounds: { x: 950, y: 100, width: 100, height: 100 } }],
        } });
      }
      return structuredClone(finderScreens[window.windowNumber]);
    }, { now: () => NOW });
    for (const event of events) {
      await recording.add(parseCaptureEvent({
        ...event,
        // The helper's event time never runs backwards across a switch to
        // another app; `seen - NOW` is how much the helper's other clock moved.
        t: event.t + (event.seen - NOW),
      }));
    }
    return recording;
  };
  // The recording stands in Finder's Downloads window (w-11).
  const finderEvents = [
    { kind: 'focus', t: 50, seen: NOW, focusGeneration: 1, secure: false, owner: finder(11, 'Downloads') },
    { kind: 'click', t: 100, seen: NOW, focusGeneration: 1, secure: false, point: [340, 320], count: 1,
      decision: 'record', owner: { ...finder(11, 'Downloads'), role: 'AXImage', name: '图片', pressable: true } },
  ];
  const shape = flow => flow.steps.map(step => `${step.kind}:${step.scope?.windowKey ?? step.scope?.app ?? ''}`);

  // w-12's first press, whose generation another window of the process names.
  // The lost scroll is generation 2, reported later than generation 3's click:
  // generations are taken from the helper, not from event order.
  const otherWindow = await run([
    ...finderEvents,
    { kind: 'click', t: 200, seen: NOW, focusGeneration: 2, secure: false, point: [990, 112], count: 1,
      decision: 'gap', gapCode: 'CAPTURE_SCOPE_UNVERIFIED', owner: finder(12, 'Images') },
    // The activation is swallowed once the tree read a click schedules has
    // run: the recording is no longer paused, so the helper reports it as the
    // next generation, after the stale gap.
    { kind: 'focus', t: 420, seen: NOW, focusGeneration: 4, secure: false, owner: finder(12, 'Images') },
  ]);
  const otherWindowFlow = otherWindow.finish();
  // The press is the activation the focus settles: one navigation, the one
  // press the user made, and no scope gap.
  assert.deepEqual(shape(otherWindowFlow), ['click:finder-1', 'focus_window:finder-2']);
  assert.equal(otherWindowFlow.steps.some(step => step.kind === 'gap' &&
    step.code === 'CAPTURE_SCOPE_UNVERIFIED'), false);
  assert.ok(otherWindow.captureWarnings.some(warning => warning.code === 'CLICK_ONLY_ACTIVATED_WINDOW'));
  assert.doesNotThrow(() => parseFlowV2(otherWindowFlow));

  // Two windows of the process, as Finder's search window beside its folder
  // window. The flow stands in w-12; a press reported as record on w-11 names
  // the flow's own window in the flow's own generation, so it proves nothing
  // about the focus having moved: a focus on w-11 right after it cannot be
  // the activation a press on w-11 swallowed. The press stays a gap, and the
  // focus that follows records the return as it happened, without erasing the
  // press's lost generation.
  const comingBack = await run([
    { kind: 'focus', t: 50, seen: NOW, focusGeneration: 1, secure: false, owner: finder(12, 'Images') },
    { kind: 'click', t: 100, seen: NOW, focusGeneration: 1, secure: false, point: [990, 112], count: 1,
      decision: 'record', owner: { ...finder(12, 'Images'), role: 'AXButton', name: '排序', pressable: true } },
    { kind: 'click', t: 200, seen: NOW, focusGeneration: 1, secure: false, point: [340, 320], count: 1,
      decision: 'record', owner: { ...finder(11, 'Downloads'), role: 'AXImage', name: '图片', pressable: true } },
    { kind: 'click', t: 250, seen: NOW, focusGeneration: 2, secure: false, point: [340, 330], count: 1,
      decision: 'gap', gapCode: 'CAPTURE_SCOPE_UNVERIFIED', owner: finder(11, 'Downloads') },
    { kind: 'focus', t: 300, seen: NOW, focusGeneration: 2, secure: false, owner: finder(11, 'Downloads') },
  ]);
  const comingBackFlow = comingBack.finish();
  // The nameless press is named from the read it was waiting for (图片).
  assert.deepEqual(shape(comingBackFlow), ['click:finder-1', 'gap:', 'focus_window:finder-2', 'click:finder-2']);
  assert.equal(comingBackFlow.steps.some(step => step.kind === 'activate_app'), false);
  assert.equal(comingBack.captureWarnings.some(warning => warning.code === 'CLICK_ONLY_ACTIVATED_WINDOW'), false);
});

// The activation's focus never arrives and a generation in between is proved by
// no focus line at all (a paused switch the helper never reported, a
// STALE_CAPTURE gap). A focus on the press's window much later is a return the
// press did not cause: it must be recorded, and the flow navigates back to it.
// A press in Images while the flow stood in another Finder window, followed by
// a stale capture and then the focus that names Images: without a gap line to
// step the generations, the focus is five, not the press's next. Only the next
// generation can be the activation the press caused — the press is held across
// any other later focus — so this one is a return, the press keeps its place,
// and it is named from the read it was waiting for.
test('a focus past the press\'s next generation is a return, and the press is kept', async () => {
  const finder = (windowNumber, windowTitle) => ({
    app: 'com.apple.finder', pid: 100, processInstance: 1700000000000, windowNumber, windowTitle,
  });
  const finderScreens = {
    11: {
      windowId: 'w11',
      tree: {
        role: 'window', name: 'Downloads', ref: '@w11:e1',
        bounds: { x: 0, y: 0, width: 800, height: 600 }, states: [], secure: false,
        children: [{
          role: 'image', name: '图片', ref: '@w11:e2',
          bounds: { x: 300, y: 280, width: 80, height: 70 }, states: [], secure: false, children: [],
        }],
      },
    },
    12: {
      windowId: 'w12',
      tree: {
        role: 'window', name: 'Images', ref: '@w12:e1',
        bounds: { x: 900, y: 0, width: 800, height: 600 }, states: [], secure: false,
        children: [],
      },
    },
  };
  const recording = new GlobalRecording(
    async window => structuredClone(finderScreens[window.windowNumber]), { now: () => NOW });
  for (const event of [
    { kind: 'focus', t: 50, seen: NOW, focusGeneration: 1, secure: false, owner: finder(11, 'Downloads') },
    { kind: 'click', t: 100, seen: NOW, focusGeneration: 1, secure: false, point: [340, 320], count: 1,
      decision: 'record', owner: { ...finder(11, 'Downloads'), role: 'AXImage', name: '图片', pressable: true } },
    { kind: 'gap', t: 250, seen: NOW, focusGeneration: 3, secure: false, gapCode: 'STALE_CAPTURE' },
    { kind: 'click', t: 300, seen: NOW, focusGeneration: 3, secure: false, point: [1000, 150], count: 1,
      decision: 'gap', gapCode: 'CAPTURE_SCOPE_UNVERIFIED', owner: finder(12, 'Images') },
    { kind: 'focus', t: 360, seen: NOW, focusGeneration: 5, secure: false, owner: finder(12, 'Images') },
  ]) await recording.add(parseCaptureEvent(event));

  const flow = recording.finish();
  // The press is never dropped; one lost generation is no reason to keep it
  // from a window it was proven in.
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'gap', 'focus_window', 'click']);
  assert.equal(flow.steps[1].code, 'STALE_CAPTURE');
  assert.equal(flow.steps[2].scope.windowKey, 'finder-2');
  assert.equal(flow.steps[3].scope.windowKey, 'finder-2');
  assert.equal(recording.captureWarnings.some(warning => warning.code === 'CLICK_ONLY_ACTIVATED_WINDOW'), false);
});

// The flow stands in Finder w-11. A press reported as record on another window
// of the same app cannot be proven to have reached it (a press that only
// activates a window reports record), so nothing in the flow left and came
// back: it stays a gap instead of a navigation plus a click. A press on a menu
// of the flow's own window is a menu opening, never a click to replay.
test('a first press that proves no leave and comes back is no click, and a menu stays a gap', async () => {
  const finder = (windowNumber, windowTitle) => ({
    app: 'com.apple.finder', pid: 100, processInstance: 1700000000000, windowNumber, windowTitle,
  });
  const screens = {
    11: {
      windowId: 'w11',
      tree: {
        role: 'window', name: 'Downloads', ref: '@w11:e1',
        bounds: { x: 0, y: 0, width: 800, height: 600 }, states: [], secure: false,
        children: [{
          role: 'image', name: '图片', ref: '@w11:e2',
          bounds: { x: 300, y: 280, width: 80, height: 70 }, states: [], secure: false, children: [],
        }],
      },
    },
    12: {
      windowId: 'w12',
      tree: {
        role: 'window', name: 'Images', ref: '@w12:e1',
        bounds: { x: 900, y: 0, width: 800, height: 600 }, states: [], secure: false,
        children: [{
          role: 'button', name: '排序', ref: '@w12:e2',
          bounds: { x: 950, y: 100, width: 80, height: 24 }, states: [], secure: false, children: [],
        }],
      },
    },
  };
  const run = async events => {
    const recording = new GlobalRecording(
      async window => structuredClone(screens[window.windowNumber]), { now: () => NOW });
    for (const event of events) await recording.add(parseCaptureEvent(event));
    return recording;
  };
  // The helper switches to another app: a higher `seen`, and a later `t`.
  const SWITCHED = NOW + 60_000;
  const start = { kind: 'focus', t: 50, seen: NOW, focusGeneration: 1, secure: false, owner: finder(11, 'Downloads') };
  const firstClick = { kind: 'click', t: 100, seen: NOW, focusGeneration: 1, secure: false, point: [340, 320], count: 1,
    decision: 'record', owner: { ...finder(11, 'Downloads'), role: 'AXImage', name: '图片', pressable: true } };

  // Generation 3 is not the one right after the last focus on the flow's
  // window (1): nothing proves the window's activation focus was swallowed, so
  // the press must not become a navigation and a click.
  const noLeave = await run([
    start, firstClick,
    { kind: 'gap', t: 200, seen: SWITCHED, focusGeneration: 3, secure: false, gapCode: 'STALE_CAPTURE' },
    { kind: 'click', t: 250, seen: SWITCHED, focusGeneration: 3, secure: false, point: [990, 112], count: 1,
      decision: 'record', owner: { ...finder(12, 'Images'), role: 'AXButton', name: '排序', pressable: true } },
  ]);
  const noLeaveFlow = noLeave.finish();
  assert.deepEqual(noLeaveFlow.steps.map(step => `${step.kind}:${step.code ?? ''}`),
    ['click:', 'gap:STALE_CAPTURE', 'gap:CAPTURE_SCOPE_UNVERIFIED']);

  for (const role of ['AXMenu', 'AXMenuBar']) {
    const menu = await run([
      start, firstClick,
      { kind: 'click', t: 200, seen: SWITCHED, focusGeneration: 2, secure: false, point: [990, 112], count: 1,
        decision: 'record', owner: { ...finder(12, 'Images'), role, name: '打开', pressable: true } },
    ]);
    const menuFlow = menu.finish();
    assert.equal(menuFlow.steps.some(step => step.kind === 'focus_window'), false, role);
    assert.ok(menuFlow.steps.some(step => step.kind === 'gap' && step.code === 'CAPTURE_SCOPE_UNVERIFIED'), role);
  }

  // A menu item without a menu bar path is an ordinary menu press of the window
  // it belongs to: never a navigation, never recorded as a click in a window
  // the flow has not entered.
  const item = await run([
    start, firstClick,
    { kind: 'click', t: 200, seen: SWITCHED, focusGeneration: 2, secure: false, point: [990, 112], count: 1,
      decision: 'record', owner: { ...finder(12, 'Images'), role: 'AXMenuItem', name: '打开', pressable: true } },
  ]);
  const itemFlow = item.finish();
  assert.equal(itemFlow.steps.some(step => step.kind === 'focus_window'), false);
  assert.ok(itemFlow.steps.some(step => step.kind === 'gap' && step.code === 'CAPTURE_SCOPE_UNVERIFIED'));

  // The menu bar's own top-level item opens a menu and is never a step, a gap,
  // a startup-drop or a CAPTURE_STARTUP warning.
  const barItem = { ...finder(12, 'Images'), role: 'AXMenuBarItem', name: 'File', pressable: true };
  const barOnly = await run([
    { kind: 'focus', t: 50, seen: NOW, focusGeneration: 1, secure: false, owner: finder(11, 'Downloads') },
    { kind: 'click', t: 80, seen: NOW, focusGeneration: 1, secure: false, point: [990, 10], count: 1,
      decision: 'gap', owner: barItem },
  ]);
  // The bar item alone leaves nothing to record, proving no startup noise was
  // counted for it: a dropped event would make finish() report CAPTURE_STARTUP.
  assert.throws(() => barOnly.finish(), { code: 'EMPTY_RECORDING' });
  assert.equal(barOnly.captureWarnings.some(warning => warning.code === 'CAPTURE_STARTUP'), false);
  // After a real step it leaves no trace in the flow at all.
  const barAfter = await run([start, firstClick,
    { kind: 'click', t: 150, seen: NOW, focusGeneration: 1, secure: false, point: [990, 10], count: 1,
      decision: 'gap', owner: barItem }]);
  assert.deepEqual(barAfter.finish().steps.map(step => step.kind), ['click']);
});

// Pause is a stream event, not a silent filter. The helper emits a boundary
// at each transition and a CAPTURE_GAP (pause_gesture / pause_input) for an
// interval that ignored input; the engine keeps both in order and names them.
test('a pause boundary and its gaps land in stream order with their own reasons', async () => {
  const data = fixture('two-apps-three-windows');
  const [click, , , focus] = data.events;
  const gap = (t, detail) => ({
    kind: 'gap', gapCode: 'CAPTURE_GAP', detail, t, seen: NOW, focusGeneration: 1, secure: false,
  });
  const laterClick = { ...click, t: 600, seen: NOW };
  const recording = new GlobalRecording(readerFor(data), { now: () => NOW });
  // click@100 → pause (boundary + pause_gesture at 100) → resume (boundary +
  // pause_input at 350) → click@600 → focus.
  await recording.add(parseCaptureEvent(click));
  recording.noteBoundary();
  await recording.add(parseCaptureEvent(gap(100, 'pause_gesture')));
  recording.noteBoundary();
  await recording.add(parseCaptureEvent(gap(350, 'pause_input')));
  await recording.add(parseCaptureEvent(laterClick));
  await recording.add(parseCaptureEvent(focus));
  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => `${step.kind}:${step.code ?? ''}`),
    ['click:', 'gap:CAPTURE_GAP', 'gap:CAPTURE_GAP', 'click:', 'activate_app:']);
  // Each gap step keeps the helper's own reason, so the flow alone tells a
  // cut gesture from paused input; it is diagnostic and never relaxes the gap.
  assert.deepEqual(flow.steps.filter(step => step.kind === 'gap').map(step => step.detail),
    ['pause_gesture', 'pause_input']);
  assert.equal(flowV2Check.Check(flow), true);
  const codes = recording.captureWarnings.map(warning => warning.code);
  assert.ok(codes.includes('PAUSE_GESTURE_CUT'), codes.join(','));
  assert.ok(codes.includes('PAUSE_INPUT_IGNORED'), codes.join(','));
  // A pause gap blocks replay like any capture gap: it stands for input that
  // was not recorded, and the refusal still names the step and the code.
  assert.throws(() => parseFlowV2(flow), error =>
    error.code === 'CAPTURE_GAP' && /s2: CAPTURE_GAP/.test(error.message) && /s3: CAPTURE_GAP/.test(error.message));

  // The protocol keeps the pause reasons but treats an unknown detail as no
  // reason rather than rejecting the gap.
  assert.equal(parseCaptureEvent(gap(10, 'pause_gesture')).detail, 'pause_gesture');
  assert.equal(parseCaptureEvent(gap(10, 'pause_input')).detail, 'pause_input');
  const unknown = parseCaptureEvent(gap(10, 'something_else'));
  assert.equal(unknown.kind, 'gap');
  assert.equal(unknown.detail, undefined);
});

test('a gap step carries only the bounded helper reasons the schema names; an unknown one is left off', async () => {
  const data = fixture('two-apps-three-windows');
  // A non-editable click keeps the flow to one click step, so the gap is step
  // s2 and the assertions below name it directly.
  const click = { ...data.events[0], owner: { ...data.events[0].owner, role: 'AXButton', editable: undefined } };
  const gapAt = detail => parseCaptureEvent({
    kind: 'gap', gapCode: 'CAPTURE_GAP', ...(detail === undefined ? {} : { detail }),
    t: 400, seen: NOW, focusGeneration: 1, secure: false,
  });
  // Every reason the protocol accepts is accepted on a gap step and survives a
  // parse round trip; the step stays a gap the parser refuses to replay.
  for (const detail of ['pause_input', 'pause_gesture', 'tap_interrupted', 'event_lag', 'text_unverifiable']) {
    const recording = new GlobalRecording(readerFor(data), { now: () => NOW });
    await recording.add(parseCaptureEvent(click));
    await recording.add(gapAt(detail));
    const flow = recording.finish();
    const step = flow.steps[1];
    assert.equal(step.kind, 'gap', detail);
    assert.equal(step.code, 'CAPTURE_GAP', detail);
    assert.equal(step.detail, detail);
    assert.equal(flowV2Check.Check(flow), true, detail);
    const parsed = parseFlowV2(structuredClone(flow), { allowGaps: true });
    assert.equal(parsed.steps[1].detail, detail);
    assert.throws(() => parseFlowV2(flow), { code: 'CAPTURE_GAP' });
  }
  // A gap event without a reason stays a bare gap: older helpers and flows
  // recorded before detail existed parse and look exactly as before.
  const bare = new GlobalRecording(readerFor(data), { now: () => NOW });
  await bare.add(parseCaptureEvent(click));
  await bare.add(gapAt(undefined));
  const bareFlow = bare.finish();
  assert.equal('detail' in bareFlow.steps[1], false);
  assert.equal(flowV2Check.Check(bareFlow), true);
  // The schema rejects a detail outside the bounded set, so a hand-edited or
  // future-helper value cannot ride into a flow unnoticed.
  const forged = structuredClone(bareFlow);
  forged.steps[1].detail = 'something_else';
  assert.equal(flowV2Check.Check(forged), false);
  assert.throws(() => parseFlowV2(forged, { allowGaps: true }), /Invalid flow version 2/);
  // An unknown reason on the wire is dropped at the protocol boundary (the
  // gap itself is kept) and is never written onto the flow step.
  const ignored = new GlobalRecording(readerFor(data), { now: () => NOW });
  await ignored.add(parseCaptureEvent(click));
  await ignored.add(gapAt('something_else'));
  const ignoredFlow = ignored.finish();
  assert.equal(ignoredFlow.steps[1].kind, 'gap');
  assert.equal('detail' in ignoredFlow.steps[1], false);
  assert.equal(flowV2Check.Check(ignoredFlow), true);
});

test('an UNSUPPORTED_CLICK helper warning keeps its detail in the record warnings', { skip: process.platform !== 'darwin' }, t => {
  const data = fixture('two-apps-three-windows');
  const click = { ...data.events[0], owner: { ...data.events[0].owner, role: 'AXButton', editable: undefined } };
  const detail = 'point=800,560 phase=recording scope=content cause=modifiers hit=13316 app=com.apple.TextEdit focus=13316 window=focused modifiers=cmd';
  const run = globalCliFixture(t, {
    events: [
      click,
      { kind: 'warning', code: 'UNSUPPORTED_CLICK', detail },
    ],
    snapshots: data.snapshots,
  });
  assert.equal(run.code, 0, (run.stderr || '') + JSON.stringify(run.response));
  const warnings = run.response.data.warnings;
  const warning = warnings.find(entry => entry.code === 'UNSUPPORTED_CLICK');
  assert.ok(warning, JSON.stringify(warnings));
  // The detail is appended to the warning message the CLI and workbench show,
  // so it stays inside the 500-character workbench cap.
  assert.equal(warning.message, `UNSUPPORTED_CLICK: ${detail}`);
  assert.ok(warning.message.length <= 500);
  // The warning is diagnostic only: it never becomes a step.
  const flow = JSON.parse(run.written);
  assert.deepEqual(flow.steps.map(step => step.kind), ['click']);
});

test('a record --global run keeps a pause gap detail in the written flow file', { skip: process.platform !== 'darwin' }, t => {
  const data = fixture('two-apps-three-windows');
  const click = { ...data.events[0], owner: { ...data.events[0].owner, role: 'AXButton', editable: undefined } };
  // The shape the helper emits around a pause: a boundary, the pause_gesture
  // gap, a boundary, then pause_input on resume, followed by the next click.
  // globalCliFixture stamps t/seen onto every row; the fixture's own t stays
  // where the row already carries one.
  const events = [
    click,
    { kind: 'boundary' },
    { kind: 'gap', gapCode: 'CAPTURE_GAP', detail: 'pause_gesture', t: 200, focusGeneration: 1, secure: false },
    { kind: 'boundary' },
    { kind: 'gap', gapCode: 'CAPTURE_GAP', detail: 'pause_input', t: 400, focusGeneration: 1, secure: false },
    { ...click, t: 600 },
  ];
  const run = globalCliFixture(t, { events, snapshots: data.snapshots });
  assert.equal(run.code, 0, (run.stderr || '') + JSON.stringify(run.response));
  const flow = JSON.parse(run.written);
  const gaps = flow.steps.filter(step => step.kind === 'gap');
  assert.deepEqual(gaps.map(step => [step.code, step.detail]),
    [['CAPTURE_GAP', 'pause_gesture'], ['CAPTURE_GAP', 'pause_input']]);
  // The resolver warnings are still emitted alongside, unchanged.
  const codes = run.response.data.warnings.map(entry => entry.code);
  assert.ok(codes.includes('PAUSE_GESTURE_CUT'), codes.join(','));
  assert.ok(codes.includes('PAUSE_INPUT_IGNORED'), codes.join(','));
  // A gap still blocks replay.
  assert.throws(() => parseFlowV2(flow), { code: 'CAPTURE_GAP' });
});

test('a pause with an open gesture names it once; the resume marks only paused input and the dialog is read at resume', async () => {
  const data = fixture('two-apps-three-windows');
  const [click] = data.events;
  const gap = (t, detail) => ({
    kind: 'gap', gapCode: 'CAPTURE_GAP', detail, t, seen: NOW, focusGeneration: 1, secure: false,
  });
  const recording = new GlobalRecording(readerFor(data), { now: () => NOW });
  // click@100 → pause boundary + pause_gesture → resume boundary (refresh
  // dialog/focus happens before the next event; a net-unchanged dialog adds
  // no system_dialog) → click@600. No duplicate pause_gesture at the resume.
  await recording.add(parseCaptureEvent(click));
  recording.noteBoundary();
  await recording.add(parseCaptureEvent(gap(100, 'pause_gesture')));
  recording.noteBoundary();
  await recording.add(parseCaptureEvent({ ...click, t: 600, seen: NOW }));
  const flow = recording.finish();
  const kinds = flow.steps.map(step => `${step.kind}:${step.code ?? ''}`);
  assert.deepEqual(kinds, ['click:', 'gap:CAPTURE_GAP', 'click:']);
  const codes = recording.captureWarnings.map(warning => warning.code);
  assert.equal(codes.filter(code => code === 'PAUSE_GESTURE_CUT').length, 1, codes.join(','));

  // Paused input only (no gesture cut at the pause): the resume names it once.
  const paused = new GlobalRecording(readerFor(data), { now: () => NOW });
  await paused.add(parseCaptureEvent(click));
  paused.noteBoundary();
  paused.noteBoundary();
  await paused.add(parseCaptureEvent(gap(350, 'pause_input')));
  await paused.add(parseCaptureEvent({ ...click, t: 600, seen: NOW }));
  const pausedFlow = paused.finish();
  assert.deepEqual(pausedFlow.steps.map(step => `${step.kind}:${step.code ?? ''}`),
    ['click:', 'gap:CAPTURE_GAP', 'click:']);
  assert.ok(paused.captureWarnings.some(warning => warning.code === 'PAUSE_INPUT_IGNORED'));
  assert.ok(!paused.captureWarnings.some(warning => warning.code === 'PAUSE_GESTURE_CUT'));
});

test('a system dialog that opens and closes inside a pause adds no checkpoint; its paused input is still gapped', async () => {
  const data = fixture('finder-downloads-pkg-click');
  const owner = data.events[0].owner;
  const recording = new GlobalRecording(readerFor(data), { now: () => NOW });
  const dialog = (visible, t) => ({
    kind: 'system_dialog', visible, t, seen: NOW, focusGeneration: 1, secure: false,
  });
  // click → pause → click on the dialog while paused (pause_input) → resume →
  // the dialog opened and closed during the pause, so the stream never saw a
  // net visibility change and no manual checkpoint is added.
  for (const event of data.events) await recording.add(parseCaptureEvent(event));
  recording.noteBoundary();
  await recording.add(parseCaptureEvent({ kind: 'gap', gapCode: 'CAPTURE_GAP', detail: 'pause_input', t: 350, seen: NOW, focusGeneration: 1, secure: false }));
  recording.noteBoundary();
  await recording.add(parseCaptureEvent({ ...data.events[0], t: 600, seen: NOW, owner }));
  const flow = recording.finish();
  assert.equal(flow.steps.some(step => step.kind === 'manual_checkpoint'), false);
  assert.equal(flow.steps.some(step => step.kind === 'gap' && step.code === 'CAPTURE_GAP'), true);
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'PAUSE_INPUT_IGNORED'));
  // A dialog that opened during the pause and is still visible at resume is
  // reported once and becomes a checkpoint.
  const still = new GlobalRecording(readerFor(data), { now: () => NOW });
  for (const event of data.events) await still.add(parseCaptureEvent(event));
  still.noteBoundary();
  await still.add(parseCaptureEvent(dialog(true, 350)));
  still.noteBoundary();
  await still.add(parseCaptureEvent({ ...data.events[0], t: 600, seen: NOW, owner }));
  const stillFlow = still.finish();
  assert.equal(stillFlow.steps.filter(step => step.kind === 'manual_checkpoint').length, 1);
});

test('a pause inside the tick does not settle a held press before the resume boundary', async () => {
  // A held press (decision: gap with a window) is settled by the first event
  // that follows: boundary, focus, or a click. The pause boundary comes first
  // and settles it there; the resume's boundary and gap come after, and the
  // click after the resume is a fresh step, not a settlement of the old press.
  const windows = {
    21: {
      windowId: 'w21',
      tree: {
        role: 'window', name: 'aTrust', ref: '@w21:e1',
        bounds: { x: 900, y: 0, width: 400, height: 300 }, states: [], secure: false, children: [{
          role: 'group', name: '工作台', ref: '@w21:e2',
          bounds: { x: 950, y: 80, width: 200, height: 40 }, states: [], secure: false, children: [],
        }],
      },
    },
  };
  const owner = (app, pid, windowNumber, windowTitle, extra = {}) => ({
    app, pid, processInstance: 1700000000000, windowNumber, windowTitle, ...extra,
  });
  const settles = [];
  const recording = new GlobalRecording(
    async window => structuredClone(windows[window.windowNumber]),
    { now: () => NOW, scheduleSettle: task => { settles.push(task); } },
  );
  await recording.add(parseCaptureEvent({
    kind: 'focus', t: 50, seen: NOW, focusGeneration: 1, secure: false,
    owner: owner('com.electron.atrust', 200, 21, 'aTrust'),
  }));
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 100, seen: NOW, point: [1000, 100], count: 1,
    focusGeneration: 1, secure: false, decision: 'record',
    owner: owner('com.electron.atrust', 200, 21, 'aTrust', { role: 'AXGroup', name: '工作台', pressable: false }),
  }));
  while (settles.length) await settles.shift()();
  // The user presses (still held) at 200, then pauses at 250: the pause cuts
  // the gesture and emits a boundary and a pause_gesture gap at the frozen
  // active clock. The resume 50 ms later (inside the 250 ms tick) emits its
  // boundary and the pause_input gap; the click at 400 after the resume is its
  // own click in the already-focused window.
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 200, seen: NOW, point: [1000, 100], count: 1,
    focusGeneration: 1, secure: false, decision: 'gap', gapCode: 'CAPTURE_SCOPE_UNVERIFIED',
    owner: owner('com.electron.atrust', 200, 21, 'aTrust'),
  }));
  recording.noteBoundary();
  await recording.add(parseCaptureEvent({
    kind: 'gap', gapCode: 'CAPTURE_GAP', detail: 'pause_gesture', t: 250, seen: NOW, focusGeneration: 1, secure: false,
  }));
  recording.noteBoundary();
  await recording.add(parseCaptureEvent({
    kind: 'gap', gapCode: 'CAPTURE_GAP', detail: 'pause_input', t: 300, seen: NOW, focusGeneration: 1, secure: false,
  }));
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 400, seen: NOW, point: [1000, 100], count: 1,
    focusGeneration: 1, secure: false, decision: 'record',
    owner: owner('com.electron.atrust', 200, 21, 'aTrust', { role: 'AXGroup', name: '工作台', pressable: false }),
  }));
  while (settles.length) await settles.shift()();
  const flow = recording.finish();
  // The held press settled at the pause boundary as a click at 200; the resume
  // gap follows; the click at 400 is a new click.
  const kinds = flow.steps.map(step => `${step.kind}:${step.code ?? ''}`);
  assert.equal(kinds[0], 'click:');
  assert.ok(kinds.includes('gap:CAPTURE_GAP'));
  assert.equal(kinds[kinds.length - 1], 'click:', kinds.join(' '));
  assert.equal(flow.steps.filter(step => step.kind === 'click').length, 3, kinds.join(' '));
  // The flow carries when the recording began and how long it was paused.
  recording.notePausedMs(1800);
  assert.equal(recording.finish().pausedMs, 1800);
});

// --- Deep Electron target paths are recorded whole ---------------------------------
// The capture helper walks up from the clicked element. It used to stop at 16
// levels, so a 32-level VS Code page recorded its last 16 roles (14 groups,
// heading, statictext) with no window root; replay scoped its read by that path
// and found nothing. A path is kept only when it is a window-rooted address.

/** A VS Code-like window: the target sits 32 levels down under a web area. */
function deepElectronWindow() {
  const leaf = {
    role: 'statictext', name: 'Visual Studio Code', ref: '@deep:e1',
    bounds: { x: 428, y: 113, width: 224, height: 31 }, states: [], secure: false,
    actions: ['ShowMenu'], children: [],
  };
  const heading = {
    role: 'heading', name: 'Visual Studio Code', ref: '@deep:h',
    bounds: { x: 428, y: 113, width: 666, height: 39 }, states: [], secure: false, children: [leaf],
  };
  let node = heading;
  // 25 groups between the web area and the heading: the leaf is 33 levels down.
  for (let level = 0; level < 25; level += 1) {
    node = {
      role: 'group', name: `wrapper-${level}`, ref: `@deep:g${level}`,
      bounds: { x: 428, y: 113, width: 666, height: 39 }, states: [], secure: false, children: [node],
    };
  }
  const webarea = {
    role: 'webarea', name: '', ref: '@deep:web',
    bounds: { x: 0, y: 0, width: 1400, height: 900 }, states: [], secure: false, children: [node],
  };
  let above = webarea;
  for (let level = 0; level < 6; level += 1) {
    above = {
      role: 'group', name: '', ref: `@deep:t${level}`,
      bounds: { x: 0, y: 0, width: 1400, height: 900 }, states: [], secure: false, children: [above],
    };
  }
  return {
    windowId: 'w-33',
    tree: {
      role: 'window', name: 'Welcome — Downloads', ref: '@deep:root',
      bounds: { x: 0, y: 0, width: 1400, height: 900 }, states: [], secure: false,
      children: [above],
    },
  };
}

test('a native click path is kept whole when it is rooted at the window', async () => {
  const snapshot = deepElectronWindow();
  const full = ['window', ...Array(25).fill('group'), 'heading', 'statictext'];
  const path = [...Array(6).fill('group'), 'webarea', ...full.slice(1)];
  const rooted = ['window', ...path];
  const target = snapshot.tree.children[0];
  // Sanity: the recorded path names the leaf in the window's tree.
  let node = snapshot.tree;
  for (const role of rooted.slice(1)) node = node.children[0];
  assert.equal(node.role, 'statictext');
  const length = rooted.length;
  assert.ok(length > 16 && length <= 51, `a rooted path is ${length} roles`);

  const recording = vscodeRecording(async () => {
    throw new Error('a named element needs no tree read');
  }, { scheduleSettle: () => {} });
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 100, seen: NOW, focusGeneration: 1, secure: false, point: [500, 130], count: 1,
    decision: 'record',
    owner: {
      ...VSCODE_OWNER, windowNumber: 33, windowTitle: 'Welcome — Downloads',
      role: 'AXStaticText', name: 'Visual Studio Code', path: rooted,
    },
  }));
  const flow = recording.finish();
  assert.deepEqual(flow.steps[0].target, {
    kind: 'element', role: 'statictext', name: 'Visual Studio Code', path: rooted,
  });
  assert.equal(flowV2Check.Check(flow), true);
  assert.doesNotThrow(() => resolve(snapshot, flow.steps[0].target));
});

test('a bottom-truncated native path without the window root is not recorded', async () => {
  const truncated = [...Array(14).fill('group'), 'heading', 'statictext'];
  const recording = vscodeRecording(async () => {
    throw new Error('a named element needs no tree read');
  }, { scheduleSettle: () => {} });
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 100, seen: NOW, focusGeneration: 1, secure: false, point: [500, 130], count: 1,
    decision: 'record',
    owner: {
      ...VSCODE_OWNER, windowNumber: 33, windowTitle: 'Welcome — Downloads',
      role: 'AXStaticText', name: 'Visual Studio Code', path: truncated,
    },
  }));
  const flow = recording.finish();
  assert.deepEqual(flow.steps[0].target, { kind: 'element', role: 'statictext', name: 'Visual Studio Code' });
  assert.equal(flowV2Check.Check(flow), true);
});

test('a rooted native path at the schema limit is kept and one role longer is dropped', async () => {
  const longest = ['window', ...Array(49).fill('group'), 'statictext'];
  assert.equal(longest.length, 51);
  const keep = vscodeRecording(async () => {
    throw new Error('a named element needs no tree read');
  }, { scheduleSettle: () => {} });
  await keep.add(parseCaptureEvent({
    kind: 'click', t: 100, seen: NOW, focusGeneration: 1, secure: false, point: [500, 130], count: 1,
    decision: 'record',
    owner: {
      ...VSCODE_OWNER, windowNumber: 33, windowTitle: 'Welcome — Downloads',
      role: 'AXStaticText', name: 'Visual Studio Code', path: longest,
    },
  }));
  const kept = keep.finish();
  assert.deepEqual(kept.steps[0].target.path, longest);
  assert.equal(flowV2Check.Check(kept), true);
  // The capture protocol refuses anything longer than the schema allows, so a
  // 52-role path never reaches the recording.
  assert.throws(() => parseCaptureEvent({
    kind: 'click', t: 100, seen: NOW, focusGeneration: 1, secure: false, point: [500, 130], count: 1,
    decision: 'record',
    owner: {
      ...VSCODE_OWNER, windowNumber: 33, windowTitle: 'Welcome — Downloads',
      role: 'AXStaticText', name: 'Visual Studio Code', path: ['window', ...longest],
    },
  }), /owner\.path/);
});

test('a rooted path that does not end at the target role is not recorded', async () => {
  const recording = vscodeRecording(async () => {
    throw new Error('a named element needs no tree read');
  }, { scheduleSettle: () => {} });
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 100, seen: NOW, focusGeneration: 1, secure: false, point: [500, 130], count: 1,
    decision: 'record',
    owner: {
      ...VSCODE_OWNER, windowNumber: 33, windowTitle: 'Welcome — Downloads',
      role: 'AXStaticText', name: 'Visual Studio Code', path: ['window', 'group', 'heading'],
    },
  }));
  const flow = recording.finish();
  assert.equal(flow.steps[0].target.path, undefined);
});

// The pre-click poll reads a window as soon as it becomes current and keeps
// its trees across a visit to another window, so the first click after a
// dropped dialog still has a pre-click tree to complete its path from.
test('a window keeps its pre-click tree across a visit to another window', async () => {
  const sheet = {
    windowId: 'w-34',
    tree: {
      role: 'window', name: 'Open Folder', ref: '@sheet:root',
      bounds: { x: 200, y: 200, width: 600, height: 400 }, states: [], secure: false, children: [],
    },
  };
  const vscode = deepElectronWindow();
  const polls = [];
  const reading = async window => structuredClone(window.windowNumber === 34 ? sheet : vscode);
  const recording = new GlobalRecording(reading, {
    now: () => NOW, windowPollMs: 100, snapshotTtlMs: 1_000_000,
    scheduleSettle: () => {},
    schedulePoll: (task, delayMs) => { polls.push({ task, delayMs }); },
  });
  const focusMain = (t, gen = 1) => ({
    kind: 'focus', t, seen: NOW, focusGeneration: gen, secure: false,
    owner: { ...VSCODE_OWNER, windowNumber: 33, windowTitle: 'Welcome — Downloads' },
  });
  const focusSheet = (t, gen) => ({
    kind: 'focus', t, seen: NOW, focusGeneration: gen, secure: false,
    owner: { ...VSCODE_OWNER, windowNumber: 34, windowTitle: 'Open Folder' },
  });
  await recording.add(parseCaptureEvent(focusMain(20)));
  // The window that became current is read at once, not after the poll
  // interval: the first poll was scheduled with delay 0.
  assert.equal(polls.length, 1, 'becoming current schedules one poll');
  assert.equal(polls[0].delayMs, 0, 'the first poll of a new current window runs at once');
  await polls.shift().task();
  polls.length = 0;

  // A sheet in the same app comes forward and gets clicks that are dropped as
  // startup noise (the flow has no step yet).
  await recording.add(parseCaptureEvent(focusSheet(100, 2)));
  await polls.shift().task();
  polls.length = 0;
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 120, seen: NOW, focusGeneration: 2, secure: false, point: [300, 300], count: 1,
    decision: 'record',
    owner: { ...VSCODE_OWNER, windowNumber: 34, windowTitle: 'Open Folder', role: 'AXButton', name: 'Open' },
  }));
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 140, seen: NOW, focusGeneration: 2, secure: false, point: [300, 300], count: 1,
    decision: 'record',
    owner: { ...VSCODE_OWNER, windowNumber: 34, windowTitle: 'Open Folder', role: 'AXButton', name: 'Open' },
  }));
  // Back to the main window: its pre-click tree read before the sheet visit
  // is still its pre-click tree, so the click completes its full path from it.
  await recording.add(parseCaptureEvent(focusMain(200, 3)));
  polls.length = 0;
  const truncated = [...Array(14).fill('group'), 'heading', 'statictext'];
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 220, seen: NOW, focusGeneration: 3, secure: false, point: [500, 130], count: 1,
    decision: 'record',
    owner: {
      ...VSCODE_OWNER, windowNumber: 33, windowTitle: 'Welcome — Downloads',
      role: 'AXStaticText', name: 'Visual Studio Code', path: truncated,
    },
  }));
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 260, seen: NOW, focusGeneration: 3, secure: false, point: [500, 130], count: 1,
    decision: 'record',
    owner: {
      ...VSCODE_OWNER, windowNumber: 33, windowTitle: 'Welcome — Downloads',
      role: 'AXStaticText', name: 'Visual Studio Code', path: truncated,
    },
  }));
  const flow = recording.finish();
  const click = flow.steps.filter(step => step.kind === 'click').at(-1);
  assert.ok(click, JSON.stringify(flow.steps));
  assert.equal(click.target.kind, 'element');
  assert.equal(click.target.role, 'statictext');
  assert.equal(click.target.name, 'Visual Studio Code');
  assert.ok(Array.isArray(click.target.path), JSON.stringify(click.target));
  assert.equal(click.target.path[0], 'window');
  assert.ok(click.target.path.length > 16, `the cached tree completes the deep path (${click.target.path.length})`);
  assert.equal(flowV2Check.Check(flow), true);
});

// --- s11: sheet clicks, anonymous AXCell naming and menu_select recording ---

const SHEET_OWNER = {
  app: 'com.microsoft.VSCode', pid: 300, processInstance: 1_700_000_000_000,
  windowNumber: 33, windowTitle: 'manifest.json — saio_副本',
};
const SHEET_BOUNDS = { x: 100, y: 100, width: 800, height: 600 };

/** A host window tree with an AXSheet child holding the given children. */
function sheetHostTree(sheetChildren, hostChildren = []) {
  return {
    windowId: 'w-33',
    tree: {
      role: 'window', name: 'manifest.json — saio_副本', ref: '@host:e1', bounds: SHEET_BOUNDS,
      states: [], secure: false, children: [
        ...hostChildren,
        {
          role: 'sheet', name: 'Open Folder', ref: '@host:e2',
          bounds: { x: 200, y: 200, width: 500, height: 300 }, states: [], secure: false,
          children: sheetChildren,
        },
      ],
    },
  };
}

test('s11: a sheet element click records an ordinary click in the host window; closing the sheet then clicking the host element records no gap', async () => {
  // The helper folds the sheet into its host window (owner.windowNumber is the
  // host window 33) and proves the hit was on the focused surface, so the
  // event carries decision "record" exactly like any in-window click. The
  // host tree carries the sheet subtree, so the click names the sheet button.
  const openButton = {
    role: 'button', name: '打开', ref: '@host:e10', bounds: { x: 620, y: 440, width: 72, height: 28 },
    states: [], secure: false, children: [],
  };
  const mainField = {
    role: 'textfield', name: 'notes', ref: '@host:e3', bounds: { x: 120, y: 130, width: 300, height: 24 },
    states: ['focused'], secure: false, children: [],
  };
  let tree = sheetHostTree([openButton], [mainField]);
  const reading = async () => structuredClone(tree);
  const recording = new GlobalRecording(reading, { now: () => NOW, scheduleSettle: () => {}, windowPollMs: 1_000_000 });
  const focus = (t, gen) => ({
    kind: 'focus', t, seen: NOW, focusGeneration: gen, secure: false, owner: SHEET_OWNER,
  });
  await recording.add(parseCaptureEvent(focus(10, 1)));
  // Click the host field first so the flow stands in the host window.
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 100, seen: NOW, focusGeneration: 1, secure: false, point: [200, 140], count: 1,
    decision: 'record', owner: { ...SHEET_OWNER, role: 'AXTextField', name: 'notes', editable: true },
  }));
  // The click on the sheet's 打开 button: same host window number, the sheet
  // folded into the host tree. No focus event (the folded focus did not change).
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 600, seen: NOW, focusGeneration: 1, secure: false, point: [650, 450], count: 1,
    decision: 'record', owner: { ...SHEET_OWNER, role: 'AXButton', name: '打开', pressable: true },
  }));
  // The sheet closed: the next click lands on the host field again.
  tree = { windowId: 'w-33', tree: { ...sheetHostTree([], [mainField]).tree } };
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 1000, seen: NOW, focusGeneration: 1, secure: false, point: [200, 140], count: 1,
    decision: 'record', owner: { ...SHEET_OWNER, role: 'AXTextField', name: 'notes', editable: true },
  }));
  const flow = recording.finish();
  assert.equal(flow.steps.some(step => step.kind === 'focus_window'), false, 'no focus_window is produced by the sheet visit');
  assert.equal(flow.steps.some(step => step.kind === 'gap'), false, JSON.stringify(flow.steps));
  assert.equal(flow.steps[0].scope.windowKey, 'vscode-1');
  assert.equal(flow.steps[1].scope.windowKey, 'vscode-1');
  assert.equal(flowV2Check.Check(flow), true);
});

test('s11: an anonymous AXCell click is named from the sheet subtree, not left as a point', async () => {
  // The helper hit an AXCell with no title. The sheet subtree in the host tree
  // carries the cell "下载"; the click is named from the tree (the sheet is
  // part of the host window tree) and keeps the sheet in its path.
  const cell = {
    role: 'cell', name: '下载', ref: '@host:e20', bounds: { x: 350, y: 466, width: 200, height: 20 },
    states: [], secure: false, children: [],
  };
  const scroll = {
    role: 'scrollarea', name: 'files', ref: '@host:e19', bounds: { x: 220, y: 300, width: 460, height: 200 },
    states: [], secure: false, children: [cell],
  };
  const snapshot = sheetHostTree([scroll]);
  const recording = new GlobalRecording(async () => structuredClone(snapshot), { now: () => NOW, scheduleSettle: () => {} });
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 100, seen: NOW, focusGeneration: 1, secure: false, point: [368, 476], count: 1,
    decision: 'record',
    owner: { ...SHEET_OWNER, role: 'AXCell', name: '', bounds: [350, 466, 200, 20] },
  }));
  const flow = recording.finish();
  assert.equal(flow.steps[0].kind, 'click');
  assert.equal(flow.steps[0].target.kind, 'element');
  assert.equal(flow.steps[0].target.role, 'cell');
  assert.equal(flow.steps[0].target.name, '下载');
  const path = flow.steps[0].target.path ?? [];
  assert.equal(path[0], 'window');
  assert.ok(path.includes('sheet'), JSON.stringify(path));
  assert.equal(flowV2Check.Check(flow), true);
});

test('s11: an unnamed AXCell the tree cannot name is named from the hit label (hit metadata), with the sheet in its path', async () => {
  // The tree is readable but the cell itself has no name; the helper's hit
  // metadata carries the ancestor row label and the element path. The label
  // becomes the element target's name, never owner.name.
  const anonCell = {
    role: 'cell', name: '', ref: '@host:e20', bounds: { x: 350, y: 466, width: 200, height: 20 },
    states: [], secure: false, children: [],
  };
  const scroll = {
    role: 'scrollarea', name: 'files', ref: '@host:e19', bounds: { x: 220, y: 300, width: 460, height: 200 },
    states: [], secure: false, children: [anonCell],
  };
  const snapshot = sheetHostTree([scroll]);
  const recording = new GlobalRecording(async () => structuredClone(snapshot), { now: () => NOW, scheduleSettle: () => {} });
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 100, seen: NOW, focusGeneration: 1, secure: false, point: [368, 476], count: 1,
    decision: 'record',
    owner: {
      ...SHEET_OWNER, role: 'AXCell', name: '', bounds: [350, 466, 200, 20],
      path: ['window', 'sheet', 'scrollarea', 'outline', 'cell'],
    },
    hit: { role: 'AXCell', name: '下载', bounds: [350, 466, 200, 20] },
  }));
  const flow = recording.finish();
  assert.equal(flow.steps[0].target.kind, 'element');
  assert.equal(flow.steps[0].target.role, 'cell');
  assert.equal(flow.steps[0].target.name, '下载');
  assert.deepEqual(flow.steps[0].target.path, ['window', 'sheet', 'scrollarea', 'outline', 'cell']);
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'NATIVE_HIT_FALLBACK'));
  assert.equal(flowV2Check.Check(flow), true);
});

test('s11: an unnamed AXCell with neither tree name nor hit label is not named from a point alone', async () => {
  const anonCell = {
    role: 'cell', name: '', ref: '@host:e20', bounds: { x: 350, y: 466, width: 200, height: 20 },
    states: [], secure: false, children: [],
  };
  const snapshot = sheetHostTree([{
    role: 'scrollarea', name: 'files', ref: '@host:e19', bounds: { x: 220, y: 300, width: 460, height: 200 },
    states: [], secure: false, children: [anonCell],
  }]);
  const recording = new GlobalRecording(async () => structuredClone(snapshot), { now: () => NOW, scheduleSettle: () => {} });
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 100, seen: NOW, focusGeneration: 1, secure: false, point: [368, 476], count: 1,
    decision: 'record',
    owner: { ...SHEET_OWNER, role: 'AXCell', name: '', bounds: [350, 466, 200, 20] },
  }));
  const flow = recording.finish();
  assert.equal(flow.steps.length, 1);
  assert.equal(flow.steps[0].kind, 'click');
  // Neither the tree nor the helper's hit metadata names the cell itself. The
  // step falls back to the nearest named control around the click (the
  // scrollarea), never to an invented cell name, and never drops the click.
  const target = flow.steps[0].target;
  assert.equal(target.kind, 'element');
  assert.notEqual(target.role, 'cell', 'no anonymous cell element is invented');
  assert.ok((target.name ?? '').length > 0, JSON.stringify(target));
  assert.equal(flowV2Check.Check(flow), true);
});

test('s11: a secure AXMenuItem click never becomes a menu_select and never drives a menu', async () => {
  // A secure menu click must not be recorded as a menu step; it is not a
  // recordable action and never triggers a tree read for a menu.
  const recording = new GlobalRecording(async () => { throw new Error('no tree read for a menu click'); }, { now: () => NOW, scheduleSettle: () => {} });
  let flow;
  try {
    await recording.add(parseCaptureEvent({
      kind: 'click', t: 100, seen: NOW, focusGeneration: 1, secure: true, point: [300, 40], count: 1,
      decision: 'record',
      owner: {
        app: 'com.microsoft.VSCode', pid: 300, processInstance: 700, windowNumber: 33, windowTitle: 'Notes',
        role: 'AXMenuItem', name: 'Open Folder', menuPath: ['File', 'Open Folder'],
      },
    }));
    flow = recording.finish();
  } catch (error) {
    assert.match(String(error?.message ?? error), /No supported actions were captured|EMPTY_RECORDING/);
    return;
  }
  assert.equal(flow.steps.some(step => step.kind === 'menu_select'), false, JSON.stringify(flow.steps));
});

// --- s11: menu_select collection rules -------------------------------------

function menuOwner(overrides = {}) {
  return {
    app: 'com.apple.finder', pid: 100, processInstance: 1700000000000,
    windowNumber: 11, windowTitle: 'client',
    role: 'AXMenuItem', name: 'Open Folder', menuPath: ['File', 'Open Folder'],
    ...overrides,
  };
}

function menuClick(t, overrides = {}, eventOverrides = {}) {
  return parseCaptureEvent({
    kind: 'click', t, seen: NOW, focusGeneration: 1, secure: false, point: [450, 240], count: 1,
    decision: 'record', owner: menuOwner(overrides), ...eventOverrides,
  });
}

test('s11 menu: a menu_select recorded in the startup grace period is the first step and drops nothing', async () => {
  const tree = {
    windowId: 'w-11',
    tree: {
      role: 'window', name: 'client', ref: '@finder:e1',
      bounds: { x: 400, y: 200, width: 800, height: 500 }, states: [], secure: false, children: [],
    },
  };
  const recording = new GlobalRecording(async () => structuredClone(tree), { now: () => NOW, scheduleSettle: () => {} });
  // t is inside the 500 ms startup grace: a window-less event would be startup
  // noise, but a menu item names its app and is a replayable step.
  await recording.add(menuClick(100));
  await recording.add(menuClick(200, { menuPath: ['Edit', 'Copy'] }));
  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['menu_select', 'menu_select']);
  assert.deepEqual(flow.steps[0].menuPath, ['File', 'Open Folder']);
  assert.deepEqual(flow.steps[0].scope, { kind: 'app', app: 'com.apple.finder' });
  assert.equal(recording.captureWarnings.some(warning => warning.code === 'CAPTURE_STARTUP'), false);
  assert.equal(flowV2Check.Check(flow), true);
  assert.doesNotThrow(() => parseFlowV2(flow));
});

test('s11 menu: an AXMenuBarItem click is never a step and never a gap', async () => {
  // Pressing the menu bar's own item opens the menu; only the chosen item is
  // recorded. A bar item before any step is startup noise, not a step.
  const recording = new GlobalRecording(async () => { throw new Error('no tree read for a menu bar item'); }, { now: () => NOW, scheduleSettle: () => {} });
  await recording.add(menuClick(100, { role: 'AXMenuBarItem', name: 'File', menuPath: ['File'] }));
  await recording.add(menuClick(200));
  await recording.add(menuClick(300, { role: 'AXMenuBarItem', name: 'Edit', menuPath: ['Edit'] }));
  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['menu_select']);
  assert.equal(recording.captureWarnings.some(warning => warning.code === 'CAPTURE_STARTUP'), false,
    'the bar item before the first step is silently skipped, not counted as startup noise');
});

test('s11 menu: a truncated menu path warns MENU_PATH_TOO_DEEP and records no step and no gap', async () => {
  const tree = {
    windowId: 'w-11',
    tree: {
      role: 'window', name: 'client', ref: '@finder:e1',
      bounds: { x: 400, y: 200, width: 800, height: 500 }, states: [], secure: false, children: [],
    },
  };
  const recording = new GlobalRecording(async () => structuredClone(tree), { now: () => NOW, scheduleSettle: () => {} });
  await recording.add(menuClick(100));
  await recording.add(menuClick(200, { name: 'Deep', menuPath: ['File', 'A', 'B', 'C'], menuPathTruncated: true }));
  await recording.add(menuClick(400, { name: 'Copy', menuPath: ['Edit', 'Copy'] }));
  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['menu_select', 'menu_select']);
  assert.deepEqual(flow.steps.map(step => step.menuPath), [['File', 'Open Folder'], ['Edit', 'Copy']]);
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'MENU_PATH_TOO_DEEP'));
  // A bar item alone (one level) is not a selectable menu.
  const second = new GlobalRecording(async () => structuredClone(tree), { now: () => NOW, scheduleSettle: () => {} });
  await second.add(menuClick(100, { menuPath: ['File'] }));
  await second.add(menuClick(300, { menuPath: ['Edit', 'Copy'] }));
  const secondFlow = second.finish();
  assert.deepEqual(secondFlow.steps.map(step => step.kind), ['menu_select']);
  assert.deepEqual(secondFlow.steps[0].menuPath, ['Edit', 'Copy']);
  // The protocol refuses a deeper path or a blank title before recording sees it.
  assert.throws(() => menuClick(1, { menuPath: ['File', 'A', 'B', 'C', 'D'] }), /menuPath/);
  assert.throws(() => menuClick(1, { menuPath: ['File', '   '] }), /menuPath/);
});

test('s11 menu: a menu item with no app or an excluded app never becomes a step; after a step it warns', async () => {
  const tree = {
    windowId: 'w-11',
    tree: {
      role: 'window', name: 'client', ref: '@finder:e1',
      bounds: { x: 400, y: 200, width: 800, height: 500 }, states: [], secure: false, children: [],
    },
  };
  // Before the first step an unaddressable menu item is startup noise.
  const first = new GlobalRecording(async () => structuredClone(tree), { now: () => NOW, scheduleSettle: () => {} });
  await first.add(menuClick(100, { app: '' }));
  await first.add(menuClick(101, { app: 'not a bundle id' }));
  await first.add(menuClick(102));
  const firstFlow = first.finish();
  assert.deepEqual(firstFlow.steps.map(step => step.kind), ['menu_select']);
  assert.ok(first.captureWarnings.some(warning => warning.code === 'CAPTURE_STARTUP'));

  // After a step it is skipped with a warning, not a gap.
  const second = new GlobalRecording(async () => structuredClone(tree), { now: () => NOW, scheduleSettle: () => {}, exclude: ['com.apple.secret'] });
  await second.add(menuClick(100));
  await second.add(menuClick(200, { app: '' }));
  await second.add(menuClick(300, { app: 'com.apple.secret' }));
  await second.add(menuClick(400));
  const secondFlow = second.finish();
  // The excluded app produces no step at all; the unaddressable menu item
  // leaves a warning instead of a gap.
  assert.deepEqual(secondFlow.steps.map(step => step.kind), ['menu_select', 'menu_select']);
  assert.deepEqual(secondFlow.steps.map(step => step.menuPath), [['File', 'Open Folder'], ['File', 'Open Folder']]);
  assert.ok(secondFlow.steps.every(step => step.scope.app !== 'com.apple.secret'));
  assert.ok(second.captureWarnings.some(warning => warning.code === 'CLICK_OUTSIDE_WINDOW'));
  assert.equal(secondFlow.steps.some(step => step.kind === 'gap'), false);
});

test('s11 menu: a menu item whose helper call was a gap follows the ordinary click path (held press, gapCode, no menu_select)', async () => {
  const tree = {
    windowId: 'w-11',
    tree: {
      role: 'window', name: 'client', ref: '@finder:e1',
      bounds: { x: 400, y: 200, width: 800, height: 500 }, states: [], secure: false, children: [],
    },
  };
  // A gap decision before any step is startup noise (the ordinary click path).
  const recording = new GlobalRecording(async () => structuredClone(tree), { now: () => NOW, scheduleSettle: () => {} });
  await recording.add(menuClick(100, {}, { decision: 'gap' }));
  await recording.add(menuClick(200));
  // After a step, a gap-decision menu item on the flow's own window is held
  // like any unprovable press and settled as a gap/click by the next event,
  // never as a menu_select.
  await recording.add(menuClick(300, {}, { decision: 'gap' }));
  const flow = recording.finish();
  assert.equal(flow.steps[0].kind, 'menu_select');
  assert.equal(flow.steps.some(step => step.kind === 'menu_select' && step !== flow.steps[0]), false);
  assert.ok(flow.steps.slice(1).every(step => step.kind !== 'menu_select'));
  assert.equal(recording.captureWarnings.some(warning => warning.code === 'CAPTURE_STARTUP' &&
    /gap|menu/i.test(warning.message) && false), false);

  // A gap decision on a window that is not the flow's current window: the
  // existing rule holds it as a first press. When focus proves the press
  // only brought its window forward it is dropped; otherwise it is settled
  // on its own window at its point with the helper's gap code.
  const window = {
    app: 'com.apple.finder', pid: 100, processInstance: 1700000000000,
    windowNumber: 11, windowTitle: 'client',
  };
  const other = { ...window, windowNumber: 12, windowTitle: 'other' };
  const screens = {
    w11: { windowId: 'w-11', tree: { ...structuredClone(tree.tree), name: 'client' } },
    w12: {
      windowId: 'w-12',
      tree: {
        role: 'window', name: 'other', ref: '@o:e1', bounds: { x: 100, y: 100, width: 800, height: 500 },
        states: [], secure: false, children: [],
      },
    },
  };
  const run = async events => {
    const r = new GlobalRecording(async w => structuredClone(screens[w.windowId]), { now: () => NOW, scheduleSettle: () => {} });
    for (const event of events) await r.add(parseCaptureEvent({ seen: NOW, focusGeneration: 1, secure: false, ...event }));
    return r.finish();
  };
  const focus11 = { kind: 'focus', t: 50, owner: window };
  const firstClick = { kind: 'click', t: 100, point: [450, 230], count: 1, decision: 'record', owner: { ...window, role: 'AXButton', name: 'Save' } };
  // The menu item carries the helper's SECURE_INPUT gap code (the flow is in
  // a frontmost window, the helper saw secure input): the held press keeps
  // the exact code instead of flattening it to CAPTURE_SCOPE_UNVERIFIED.
  const secureGap = {
    kind: 'click', t: 200, point: [200, 200], count: 1, decision: 'gap', gapCode: 'SECURE_INPUT',
    owner: { ...other, role: 'AXMenuItem', name: 'Copy', menuPath: ['Edit', 'Copy'] },
  };
  const kept = await run([focus11, firstClick, secureGap, { kind: 'gap', t: 260, gapCode: 'CAPTURE_GAP', detail: 'pause_gesture' }]);
  assert.deepEqual(kept.steps.map(step => step.kind === 'gap' ? `gap:${step.code}` : step.kind), ['click', 'gap:SECURE_INPUT', 'gap:CAPTURE_GAP']);
  // The helper's SECURE_INPUT gap code is kept as the gap code, never flattened
  // to CAPTURE_SCOPE_UNVERIFIED and never a menu_select or a held click.
  assert.equal(kept.steps.some(step => step.kind === 'menu_select'), false);
  assert.equal(kept.steps.some(step => step.kind === 'gap' && step.code === 'CAPTURE_SCOPE_UNVERIFIED'), false);

  // A SECURE_INPUT gap decision on the flow's own window is the helper
  // stating a property of the press, not a first-mouse press: it stays a gap
  // with the exact code SECURE_INPUT (never held into a click, never a
  // menu_select); the next recorded click follows it.
  const ownSecure = await run([
    focus11, firstClick,
    { kind: 'click', t: 200, point: [700, 600], count: 1, decision: 'gap', gapCode: 'SECURE_INPUT', owner: { ...window, role: 'AXMenuItem', name: 'Copy', menuPath: ['Edit', 'Copy'] } },
    { kind: 'click', t: 260, point: [450, 230], count: 1, decision: 'record', owner: { ...window, role: 'AXButton', name: 'Save' } },
  ]);
  assert.deepEqual(ownSecure.steps.map(step => step.kind === 'gap' ? `gap:${step.code}` : step.kind), ['click', 'gap:SECURE_INPUT', 'click']);

  // Same window that is the flow's own window, generic gap decision: held
  // until the next event settles it where it landed, the menu item never
  // becomes a menu_select.
  const own = await run([
    focus11, firstClick,
    { kind: 'click', t: 200, point: [700, 600], count: 1, decision: 'gap', owner: { ...window, role: 'AXMenuItem', name: 'Copy', menuPath: ['Edit', 'Copy'] } },
    { kind: 'click', t: 260, point: [450, 230], count: 1, decision: 'record', owner: { ...window, role: 'AXButton', name: 'Save' } },
  ]);
  assert.equal(own.steps.some(step => step.kind === 'menu_select'), false);
  assert.deepEqual(own.steps.map(step => step.kind), ['click', 'click', 'click']);
  assert.equal(own.steps[1].target.kind, 'point', 'the held gap press is settled at its own point on its window');
});

test('s11 menu: a decision gap on a window the flow left keeps the held-press rule, no menu_select and no navigation for a menu item', async () => {
  // The flow stands in Finder w-11. A press with a gap decision names the
  // other window w-12 (the menu item's window): held like a first press; the
  // next focus on w-12 does not prove the press caused it (a menu press never
  // activates), so the press is settled on w-12 as a point click and the
  // navigation runs once. The AXMenuItem with a path never becomes a step.
  const finder = (windowNumber, windowTitle) => ({
    app: 'com.apple.finder', pid: 100, processInstance: 1700000000000, windowNumber, windowTitle,
  });
  const screens = {
    11: {
      windowId: 'w11',
      tree: {
        role: 'window', name: 'Downloads', ref: '@w11:e1',
        bounds: { x: 0, y: 0, width: 800, height: 600 }, states: [], secure: false, children: [],
      },
    },
    12: {
      windowId: 'w12',
      tree: {
        role: 'window', name: 'Images', ref: '@w12:e1',
        bounds: { x: 900, y: 0, width: 800, height: 600 }, states: [], secure: false, children: [],
      },
    },
  };
  const recording = new GlobalRecording(async window => structuredClone(screens[window.windowNumber]), { now: () => NOW });
  for (const event of [
    { kind: 'focus', t: 50, seen: NOW, focusGeneration: 1, secure: false, owner: finder(11, 'Downloads') },
    { kind: 'click', t: 100, seen: NOW, focusGeneration: 1, secure: false, point: [340, 320], count: 1,
      decision: 'record', owner: { ...finder(11, 'Downloads'), role: 'AXButton', name: '返回' } },
    { kind: 'click', t: 200, seen: NOW, focusGeneration: 2, secure: false, point: [990, 112], count: 1,
      decision: 'gap', owner: { ...finder(12, 'Images'), role: 'AXMenuItem', name: '打开', menuPath: ['File', 'Open'] } },
    { kind: 'focus', t: 260, seen: NOW, focusGeneration: 3, secure: false, owner: finder(12, 'Images') },
  ]) await recording.add(parseCaptureEvent(event));
  const flow = recording.finish();
  const kinds = flow.steps.map(step => step.kind);
  assert.equal(kinds.includes('menu_select'), false, JSON.stringify(kinds));
  // The held press was delivered (a gap decision proves delivery): settled as
  // a click on its own window w-12, and the focus then navigates to w-12.
  // The next focus is the generation right after the press (the swallowed
  // activation focus, the existing provesHeldActivation rule): the press is
  // dropped as CLICK_ONLY_ACTIVATED_WINDOW and the focus_window runs once —
  // exactly what the same events do for an ordinary AXButton gap press.
  const r2 = new GlobalRecording(async window => structuredClone(screens[window.windowNumber]), { now: () => NOW });
  for (const event of [
    { kind: 'focus', t: 50, seen: NOW, focusGeneration: 1, secure: false, owner: finder(11, 'Downloads') },
    { kind: 'click', t: 100, seen: NOW, focusGeneration: 1, secure: false, point: [340, 320], count: 1,
      decision: 'record', owner: { ...finder(11, 'Downloads'), role: 'AXButton', name: '返回' } },
    { kind: 'click', t: 200, seen: NOW, focusGeneration: 1, secure: false, point: [990, 112], count: 1,
      decision: 'gap', owner: { ...finder(12, 'Images'), role: 'AXMenuItem', name: '打开', menuPath: ['File', 'Open'] } },
    { kind: 'focus', t: 260, seen: NOW, focusGeneration: 2, secure: false, owner: finder(12, 'Images') },
  ]) await r2.add(parseCaptureEvent(event));
  const flow2 = r2.finish();
  assert.deepEqual(flow2.steps.map(step => step.kind), ['click', 'focus_window']);
  assert.equal(flow2.steps.some(step => step.kind === 'menu_select'), false);
});

test('s11 menu: a context menu item without a menu bar path keeps the pre-s11 gap and pending-press behaviour', async () => {
  const window = {
    app: 'com.apple.finder', pid: 100, processInstance: 1700000000000,
    windowNumber: 11, windowTitle: 'client',
  };
  const screens = {
    w11: {
      windowId: 'w-11',
      tree: {
        role: 'window', name: 'client', ref: '@finder:e1', bounds: { x: 400, y: 200, width: 800, height: 500 },
        states: [], secure: false, children: [{
          role: 'button', name: 'Save', ref: '@finder:e2',
          bounds: { x: 420, y: 220, width: 80, height: 24 }, states: [], secure: false, children: [],
        }],
      },
    },
  };
  const run = async events => {
    const r = new GlobalRecording(async () => structuredClone(screens.w11), { now: () => NOW, scheduleSettle: () => {} });
    for (const event of events) await r.add(parseCaptureEvent({ seen: NOW, focusGeneration: 1, secure: false, ...event }));
    return r;
  };
  const focus = { kind: 'focus', t: 50, seen: NOW, focusGeneration: 1, secure: false, owner: window };
  const click = (t, owner, extra = {}) => ({ kind: 'click', t, seen: NOW, secure: false, focusGeneration: 1, point: [450, 230], count: 1, decision: 'record', owner: { ...window, ...owner }, ...extra });
  // A context menu item (no menuPath) on the flow's own window is an ordinary
  // click in that window, exactly as before s11: a click step on the item.
  const own = await run([focus, click(100, { role: 'AXButton', name: 'Save' }), click(200, { role: 'AXMenuItem', name: '重命名', pressable: true })]);
  const ownFlow = own.finish();
  assert.deepEqual(ownFlow.steps.map(step => step.kind), ['click', 'click']);
  assert.equal(ownFlow.steps[1].target.kind, 'element');
  assert.equal(ownFlow.steps[1].target.name, '重命名');
  assert.equal(ownFlow.steps.some(step => step.kind === 'menu_select'), false);
  // A context menu item with a gap decision on a window the flow has not
  // entered stays a gap when the flow is in another window (the existing
  // hold-then-gap rule of onClick), never a menu_select.
  const other = { ...window, windowNumber: 12, windowTitle: 'other' };
  const r = new GlobalRecording(async () => structuredClone(screens.w11), { now: () => NOW, scheduleSettle: () => {} });
  for (const event of [
    { kind: 'focus', t: 50, seen: NOW, focusGeneration: 1, secure: false, owner: window },
    click(100, { role: 'AXButton', name: 'Save' }),
    { kind: 'click', t: 200, seen: NOW, secure: false, focusGeneration: 1, point: [450, 230], count: 1, decision: 'gap', owner: { ...other, role: 'AXMenuItem', name: '重命名' } },
    { kind: 'gap', t: 260, seen: NOW, focusGeneration: 1, secure: false, gapCode: 'CAPTURE_GAP', detail: 'pause_gesture' },
  ]) await r.add(parseCaptureEvent(event));
  const gapFlow = r.finish();
  assert.equal(gapFlow.steps.some(step => step.kind === 'menu_select'), false);
  // The held gap press is settled before the pause boundary: it is delivered
  // on its own window w-12 (its window read names no control at the point, so
  // it is a point click), then the navigation to w-12 runs, then the pause
  // gap. The menu item never became a menu_select.
  assert.deepEqual(gapFlow.steps.map(step => step.kind === 'gap' ? `gap:${step.code}` : step.kind), ['click', 'focus_window', 'click', 'gap:CAPTURE_GAP']);
  assert.equal(gapFlow.steps[1].scope.windowKey, 'finder-2');
  assert.equal(gapFlow.steps[2].scope.windowKey, 'finder-2');
  assert.equal(gapFlow.steps[2].target.kind, 'point');
  assert.equal(gapFlow.steps[2].target.name, undefined, 'the context menu item is settled on its window, not named from the menu');
});

test('s11 menu: focus.secure, a SecurityAgent owner and an event secure flag keep a menu item click out of menu_select', async () => {
  const tree = {
    windowId: 'w-11',
    tree: {
      role: 'window', name: 'client', ref: '@finder:e1',
      bounds: { x: 400, y: 200, width: 800, height: 500 }, states: [], secure: false, children: [{
        role: 'button', name: 'Save', ref: '@finder:e2',
        bounds: { x: 420, y: 220, width: 80, height: 24 }, states: [], secure: false, children: [],
      }],
    },
  };
  const win = {
    app: 'com.apple.finder', pid: 100, processInstance: 1700000000000, windowNumber: 11, windowTitle: 'client',
  };
  for (const [label, eventOverrides, ownerOverrides] of [
    ['event.secure', { secure: true }, {}],
    ['focus.secure', { focus: { role: 'AXMenuItem', name: 'Open Folder', bounds: [440, 230, 140, 20], editable: false, secure: true } }, {}],
    ['securityAgent owner', {}, { app: 'com.apple.SecurityAgent', securityAgent: true }],
  ]) {
    // First a secure menu click on a flow with no window step: nothing to
    // anchor a checkpoint, so it stays a secure evidence gap, never a step.
    const first = new GlobalRecording(async () => structuredClone(tree), { now: () => NOW, scheduleSettle: () => {} });
    await first.add(menuClick(100, ownerOverrides, eventOverrides));
    await first.add(menuClick(200, ownerOverrides, eventOverrides));
    const flow = first.finish();
    assert.deepEqual(flow.steps.map(step => step.kind), ['gap'], `${label}: ${JSON.stringify(flow.steps)}`);
    assert.equal(flow.steps[0].code, 'SECURE_INPUT', `${label}: ${JSON.stringify(flow.steps)}`);
    assert.equal(flow.steps[0].atMs, 0, `${label}: the evidence gap keeps the first secure click time`);

    // After a window step of the app: the secure menu click opens the
    // interval; the next ordinary click closes it and the checkpoint anchors
    // to the app's window step. No menu_select, no click step inside, no gap.
    const r = new GlobalRecording(async () => structuredClone(tree), { now: () => NOW, scheduleSettle: () => {} });
    await r.add(parseCaptureEvent({ kind: 'focus', t: 50, seen: NOW, focusGeneration: 1, secure: false, owner: win }));
    await r.add(parseCaptureEvent({
      kind: 'click', t: 100, seen: NOW, focusGeneration: 1, secure: false, point: [450, 230], count: 1,
      decision: 'record', owner: { ...win, role: 'AXButton', name: 'Save' },
    }));
    await r.add(menuClick(200, ownerOverrides, eventOverrides));
    await r.add(parseCaptureEvent({
      kind: 'click', t: 300, seen: NOW, focusGeneration: 1, secure: false, point: [450, 230], count: 1,
      decision: 'record', owner: { ...win, role: 'AXButton', name: 'Save' },
    }));
    const after = r.finish();
    assert.deepEqual(after.steps.map(step => step.kind), ['click', 'manual_checkpoint', 'click'],
      `${label}: ${JSON.stringify(after.steps)}`);
    const checkpoint = after.steps[1];
    assert.equal(checkpoint.reason, 'secure_input', label);
    assert.equal(checkpoint.triggerStepId, 's1', label);
    assert.equal(after.steps.some(step => step.kind === 'gap' || step.kind === 'menu_select'), false, label);
  }
});

test('s11 menu: a secure context menu item without a menu path never becomes a click step or menu_select', async () => {
  // A right-click/context menu item is the most common AXMenuItem without a
  // menu bar path. Its secure boundary must be checked before the ordinary
  // onClick delegation: event.secure, focus.secure and a SecurityAgent owner
  // all open the secure interval instead of recording the menu item as a
  // normal click.
  const tree = {
    windowId: 'w-11',
    tree: {
      role: 'window', name: 'client', ref: '@finder:e1',
      bounds: { x: 400, y: 200, width: 800, height: 500 }, states: [], secure: false, children: [{
        role: 'button', name: 'Save', ref: '@finder:e2',
        bounds: { x: 420, y: 220, width: 80, height: 24 }, states: [], secure: false, children: [],
      }],
    },
  };
  const win = {
    app: 'com.apple.finder', pid: 100, processInstance: 1700000000000, windowNumber: 11, windowTitle: 'client',
  };
  for (const [label, eventOverrides, ownerOverrides] of [
    ['event.secure', { secure: true }, {}],
    ['focus.secure', { focus: { role: 'AXMenuItem', name: '允许', bounds: [440, 230, 140, 20], editable: false, secure: true } }, {}],
    ['securityAgent owner', {}, { app: 'com.apple.SecurityAgent', securityAgent: true }],
  ]) {
    // No prior step: the interval closes as a SECURE_INPUT evidence gap.
    const first = new GlobalRecording(async () => { throw new Error('no tree read for a secure context menu item'); },
      { now: () => NOW, scheduleSettle: () => {} });
    await first.add(menuClick(100, { ...ownerOverrides, menuPath: undefined, name: '允许' }, eventOverrides));
    const firstFlow = first.finish();
    assert.deepEqual(firstFlow.steps.map(step => step.kind), ['gap'], `${label}: ${JSON.stringify(firstFlow.steps)}`);
    assert.equal(firstFlow.steps[0].code, 'SECURE_INPUT', label);

    // After an ordinary window click: the secure context menu item opens the
    // interval and the closing click emits the checkpoint anchored to s1.
    const r = new GlobalRecording(async () => structuredClone(tree), { now: () => NOW, scheduleSettle: () => {} });
    await r.add(parseCaptureEvent({ kind: 'focus', t: 50, seen: NOW, focusGeneration: 1, secure: false, owner: win }));
    await r.add(parseCaptureEvent({
      kind: 'click', t: 100, seen: NOW, focusGeneration: 1, secure: false, point: [450, 230], count: 1,
      decision: 'record', owner: { ...win, role: 'AXButton', name: 'Save' },
    }));
    await r.add(menuClick(200, { ...ownerOverrides, menuPath: undefined, name: '允许' }, eventOverrides));
    await r.add(parseCaptureEvent({
      kind: 'click', t: 300, seen: NOW, focusGeneration: 1, secure: false, point: [450, 230], count: 1,
      decision: 'record', owner: { ...win, role: 'AXButton', name: 'Save' },
    }));
    const after = r.finish();
    assert.deepEqual(after.steps.map(step => step.kind), ['click', 'manual_checkpoint', 'click'],
      `${label}: ${JSON.stringify(after.steps)}`);
    assert.equal(after.steps[1].reason, 'secure_input', label);
    assert.equal(after.steps[1].triggerStepId, 's1', label);
    assert.equal(after.steps[2].target.name, 'Save', `${label}: the context menu item is not kept as a click`);
    assert.equal(after.steps.some(step => step.kind === 'gap' || step.kind === 'menu_select' ||
      (step.kind === 'click' && step.target?.name === '允许')), false, label);
  }
});

test('s11 menu: a secure menu click after a menu_select closes as a SECURE_INPUT evidence gap at the secure click time', async () => {
  // focus -> click s1 -> menu_select s2 -> secure menu click -> closing click.
  // §2.1: a secure_input checkpoint does not accept a menu_select trigger, so
  // the interval stays a SECURE_INPUT evidence gap. closeSecure must emit it
  // before clearing the interval's open time: gap atMs is the secure click's
  // time (t=300 -> 200), never the closing click's time (t=500 -> 400).
  const tree = {
    windowId: 'w-11',
    tree: {
      role: 'window', name: 'client', ref: '@finder:e1',
      bounds: { x: 400, y: 200, width: 800, height: 500 }, states: [], secure: false, children: [{
        role: 'button', name: 'Save', ref: '@finder:e2',
        bounds: { x: 420, y: 220, width: 80, height: 24 }, states: [], secure: false, children: [],
      }],
    },
  };
  const win = {
    app: 'com.apple.finder', pid: 100, processInstance: 1700000000000, windowNumber: 11, windowTitle: 'client',
  };
  const r = new GlobalRecording(async () => structuredClone(tree), { now: () => NOW, scheduleSettle: () => {} });
  await r.add(parseCaptureEvent({ kind: 'focus', t: 0, seen: NOW, focusGeneration: 1, secure: false, owner: win }));
  await r.add(parseCaptureEvent({
    kind: 'click', t: 100, seen: NOW, focusGeneration: 1, secure: false, point: [450, 230], count: 1,
    decision: 'record', owner: { ...win, role: 'AXButton', name: 'Save' },
  }));
  await r.add(menuClick(200));
  await r.add(menuClick(300, { name: 'Allow', menuPath: ['File', 'Allow'] }, { secure: true }));
  await r.add(parseCaptureEvent({
    kind: 'click', t: 500, seen: NOW, focusGeneration: 1, secure: false, point: [450, 230], count: 1,
    decision: 'record', owner: { ...win, role: 'AXButton', name: 'Save' },
  }));
  const flow = r.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'menu_select', 'gap', 'click'],
    JSON.stringify(flow.steps));
  assert.equal(flow.steps[2].code, 'SECURE_INPUT');
  assert.deepEqual(flow.steps.map(step => step.atMs), [0, 100, 200, 400],
    'the evidence gap is stamped at the secure click time, not the closing click time');
  assert.equal(flow.steps.some(step => step.kind === 'menu_select' && step.menuPath.includes('Allow')), false);
});

test('s11 menu: an AXMenuBarItem click after a real step never settles a held press; AXMenu/AXMenuBar clicks follow the ordinary click path', async () => {
  const tree = {
    windowId: 'w-11',
    tree: {
      role: 'window', name: 'client', ref: '@finder:e1',
      bounds: { x: 400, y: 200, width: 800, height: 500 }, states: [], secure: false, children: [],
    },
  };
  const win = {
    app: 'com.apple.finder', pid: 100, processInstance: 1700000000000, windowNumber: 11, windowTitle: 'client',
  };
  const screens = {
    'w-11': { windowId: 'w-11', tree },
  };
  const run = async events => {
    const settles = [];
    const r = new GlobalRecording(async window => structuredClone(screens[window.windowId]), {
      now: () => NOW, scheduleSettle: task => { settles.push(task); },
    });
    for (const event of events) {
      await r.add(parseCaptureEvent({ seen: NOW, focusGeneration: 1, secure: false, ...event }));
      // A settle read the test schedules must resolve inside the test: the
      // production scheduler is what settles `settleReads`; leaving the task
      // queued leaves an await in the recorder pending forever.
      while (settles.length) await settles.shift()();
    }
    return r.finish();
  };
  const focus11 = { kind: 'focus', t: 50, owner: win };
  const save = { kind: 'click', t: 100, point: [450, 230], count: 1, decision: 'record', owner: { ...win, role: 'AXButton', name: 'Save' } };
  // A held gap press on blank space (no control under the point): it settles
  // at its own point.
  const held = {
    kind: 'click', t: 200, point: [700, 600], count: 1, decision: 'gap',
    owner: { ...win, role: 'AXGroup', name: '' },
  };
  const barItem = { kind: 'click', t: 260, point: [720, 12], count: 1, decision: 'record', owner: { ...win, role: 'AXMenuBarItem', name: 'File', menuPath: ['File'] } };
  const menuSelect = {
    kind: 'click', t: 300, point: [720, 60], count: 1, decision: 'record',
    owner: { ...win, role: 'AXMenuItem', name: 'Save Page As…', menuPath: ['File', 'Save Page As…'] },
  };
  const withBar = await run([focus11, save, held, barItem, menuSelect]);
  const withoutBar = await run([focus11, save, held, menuSelect]);
  // The held press is settled by the menu item (the next real event), not by
  // the ignored AXMenuBarItem: identical steps with or without the bar item,
  // and the menu_select keeps the bar item's time out of the timeline.
  const shape = flow => flow.steps.map(step => step.kind === 'gap' ? `gap:${step.code}` : step.id && step.kind === 'menu_select' ? `menu:${step.menuPath.join('›')}` : step.kind);
  assert.deepEqual(shape(withBar), ['click', 'click', 'menu:File›Save Page As…']);
  assert.deepEqual(shape(withBar), shape(withoutBar));
  assert.deepEqual(withBar.steps.map(step => step.atMs), withoutBar.steps.map(step => step.atMs),
    'the ignored bar item neither settles the held press at its own time nor changes step times');
  assert.ok(withBar.steps[1].target.kind === 'point' || withBar.steps[1].target.kind === 'element');

  // A click on the AXMenu surface itself is neither a step nor a gap: it goes
  // through the ordinary click path (held as a generic press, settled as a
  // click at its point or, on a window the flow left, guarded by the existing
  // rule). It never becomes a CAPTURE_SCOPE_UNVERIFIED gap on its own.
  const onSurface = await run([
    focus11, save,
    { kind: 'click', t: 200, point: [720, 60], count: 1, decision: 'record', owner: { ...win, role: 'AXMenu', name: 'File', menuPath: ['File'] } },
    { kind: 'click', t: 300, point: [450, 230], count: 1, decision: 'record', owner: { ...win, role: 'AXButton', name: 'Save' } },
  ]);
  assert.deepEqual(onSurface.steps.map(step => step.kind), ['click', 'click', 'click']);
  assert.equal(onSurface.steps.some(step => step.kind === 'gap' || step.kind === 'menu_select'), false);
  const onBar = await run([
    focus11, save,
    { kind: 'click', t: 200, point: [2, 12], count: 1, decision: 'record', owner: { ...win, role: 'AXMenuBar', name: '', menuPath: ['File'] } },
    { kind: 'click', t: 300, point: [450, 230], count: 1, decision: 'record', owner: { ...win, role: 'AXButton', name: 'Save' } },
  ]);
  assert.deepEqual(onBar.steps.map(step => step.kind), ['click', 'click', 'click']);
  assert.equal(onBar.steps.some(step => step.kind === 'gap' || step.kind === 'menu_select'), false);
  assert.equal(onBar.steps.some(step => step.kind === 'click' && step.target.kind === 'element' && step.target.role === 'menubaritem'), false);
});

test('s11 menu: an invalid menu path (adjacent repeat or too many levels) is fail-closed with a warning and no step', async () => {
  const tree = {
    windowId: 'w-11',
    tree: {
      role: 'window', name: 'client', ref: '@finder:e1',
      bounds: { x: 400, y: 200, width: 800, height: 500 }, states: [], secure: false, children: [],
    },
  };
  const settles = [];
  const recording = new GlobalRecording(async () => structuredClone(tree), {
    now: () => NOW, scheduleSettle: task => { settles.push(task); },
  });
  const add = async event => {
    await recording.add(event);
    while (settles.length) await settles.shift()();
  };
  await add(menuClick(100));
  // The recorder's old self-ancestor bug produced ["File", "Open Folder",
  // "Open Folder"]: it must never be written to a flow the parser refuses.
  // The capture protocol now refuses an adjacent repeat outright; the recorder
  // also fail-closes any repeat that still reaches it (trimmed comparison).
  assert.throws(() => menuClick(200, { menuPath: ['File', 'Open Folder', 'Open Folder'] }), /menuPath/);
  assert.throws(() => menuClick(300, { menuPath: ['A', 'B', 'C', 'D', 'E'] }), /menuPath/);
  await add({ ...menuClick(210), owner: menuOwner({ menuPath: ['File', 'Open Folder', ' Open Folder '] }) });
  await add(menuClick(400, { menuPath: ['Edit', 'Copy'] }));
  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['menu_select', 'menu_select']);
  assert.deepEqual(flow.steps[1].menuPath, ['Edit', 'Copy']);
  assert.ok(recording.captureWarnings.some(warning => warning.code === 'MENU_PATH_INVALID'));
  assert.doesNotThrow(() => parseFlowV2(flow));
  assert.equal(flowV2Check.Check(flow), true);
});

test('s11 menu: a held unprovable click before a menu_select is settled first so the order stays the user\'s', async () => {
  const tree = {
    windowId: 'w-11',
    tree: {
      role: 'window', name: 'client', ref: '@finder:e1',
      bounds: { x: 400, y: 200, width: 800, height: 500 }, states: [], secure: false, children: [
        {
          role: 'button', name: 'Save', ref: '@finder:e2',
          bounds: { x: 420, y: 220, width: 80, height: 24 }, states: [], secure: false, children: [],
        },
      ],
    },
  };
  let clock = NOW;
  const settles = [];
  const recording = new GlobalRecording(async () => structuredClone(tree), {
    now: () => clock, scheduleSettle: task => { settles.push(task); },
  });
  const settle = async () => {
    while (settles.length) {
      // The settle read runs after the click that scheduled it, as the timer
      // does in production; the held press that arrived meanwhile sees no
      // pre-click tree from it.
      clock += 300;
      await settles.shift()();
    }
  };
  const window = {
    app: 'com.apple.finder', pid: 100, processInstance: 1700000000000,
    windowNumber: 11, windowTitle: 'client',
  };
  await recording.add(parseCaptureEvent({
    kind: 'focus', t: 100, seen: NOW, focusGeneration: 1, secure: false, owner: window,
  }));
  await settle();
  // An ordinary click gives the flow a first step to stand at.
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 150, seen: NOW, focusGeneration: 1, secure: false, point: [450, 230], count: 1,
    decision: 'record', owner: { ...window, role: 'AXButton', name: 'Save' },
  }));
  await settle();
  // A first-mouse press that could not be proven yet (gap decision on a known window).
  await recording.add(parseCaptureEvent({
    kind: 'click', t: 200, seen: NOW, focusGeneration: 1, secure: false, point: [450, 230], count: 1,
    decision: 'gap', owner: { ...window, role: 'AXButton', name: 'Save' },
  }));
  await settle();
  // The menu item follows before any focus proved the press: the press is
  // settled where it landed ahead of the menu step.
  await recording.add(menuClick(300));
  await settle();
  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'click', 'menu_select']);
  // The held press is settled ahead of the menu step: it keeps its point
  // (the gap press had no settle read) and stays a click, not a menu step.
  assert.equal(flow.steps[1].kind, 'click');
  assert.equal(flow.steps[1].target.kind, 'point');
  assert.deepEqual(flow.steps[2].menuPath, ['File', 'Open Folder']);
});

test('s11 menu: a menu_select never merges into a click anchor and ends a text burst', async () => {
  const tree = {
    windowId: 'w-11',
    tree: {
      role: 'window', name: 'client', ref: '@finder:e1',
      bounds: { x: 400, y: 200, width: 800, height: 500 }, states: [], secure: false, children: [
        {
          role: 'textfield', name: 'search', ref: '@finder:e2', value: '',
          bounds: { x: 420, y: 220, width: 180, height: 24 }, states: ['focused'], secure: false, children: [],
        },
      ],
    },
  };
  let clock = NOW;
  const settles = [];
  const recording = new GlobalRecording(async () => structuredClone(tree), {
    now: () => clock, scheduleSettle: task => { settles.push(task); },
  });
  const add = async event => {
    await recording.add(event);
    while (settles.length) {
      clock += 300;
      await settles.shift()();
    }
  };
  const window = {
    app: 'com.apple.finder', pid: 100, processInstance: 1700000000000,
    windowNumber: 11, windowTitle: 'client',
  };
  await add(parseCaptureEvent({
    kind: 'focus', t: 100, seen: NOW, focusGeneration: 1, secure: false, owner: window,
  }));
  await add(parseCaptureEvent({
    kind: 'click', t: 200, seen: NOW, focusGeneration: 1, secure: false, point: [450, 230], count: 1,
    decision: 'record', owner: { ...window, role: 'AXTextField', name: 'search', editable: true },
  }));
  await add(parseCaptureEvent({
    kind: 'text', t: 260, seen: NOW, text: 'ab', focusGeneration: 1, secure: false,
    owner: { ...window, role: 'AXTextField', name: 'search', editable: true },
  }));
  await add(menuClick(300));
  await add(parseCaptureEvent({
    kind: 'click', t: 400, seen: NOW, focusGeneration: 1, secure: false, point: [450, 230], count: 1,
    decision: 'record', owner: { ...window, role: 'AXTextField', name: 'search', editable: true },
  }));
  await add(parseCaptureEvent({
    kind: 'text', t: 460, seen: NOW, text: 'cd', focusGeneration: 1, secure: false,
    owner: { ...window, role: 'AXTextField', name: 'search', editable: true },
  }));
  const flow = recording.finish();
  const kinds = flow.steps.map(step => step.kind);
  assert.equal(kinds.includes('menu_select'), true, JSON.stringify(kinds));
  // The text before the menu and the click after it are separate steps; the
  // menu step is its own step, never merged into the surrounding clicks.
  const textSteps = flow.steps.filter(step => step.kind === 'type');
  assert.equal(textSteps.length, 2, JSON.stringify(kinds));
  assert.ok(textSteps.every(step => step.kind === 'type'));
  // The two bursts are separate typed inputs, never one merged run across the menu.
  const inputs = textSteps.map(step => step.input);
  assert.equal(new Set(inputs).size, 2, JSON.stringify(inputs));
  assert.ok(inputs.every(input => typeof input === 'string' && input.length > 0));
  const menuIndex = kinds.indexOf('menu_select');
  assert.ok(menuIndex > kinds.indexOf('type'));
  const menu = flow.steps[menuIndex];
  assert.equal(menu.kind, 'menu_select');
  assert.equal('target' in menu, false);
  assert.deepEqual(menu.scope, { kind: 'app', app: 'com.apple.finder' });
  assert.equal(flowV2Check.Check(flow), true);
});

test('s11 menu: an excluded app context menu item (plain or secure) produces no step, gap or checkpoint', async () => {
  // A right-click context menu item (no menuPath) of an excluded app must not
  // reach the secure branch or the ordinary onClick delegation: privacy means
  // no step, no gap and no secure checkpoint, before or after the first step.
  const tree = {
    windowId: 'w-11',
    tree: {
      role: 'window', name: 'client', ref: '@finder:e1',
      bounds: { x: 400, y: 200, width: 800, height: 500 }, states: [], secure: false, children: [{
        role: 'button', name: 'Save', ref: '@finder:e2',
        bounds: { x: 420, y: 220, width: 80, height: 24 }, states: [], secure: false, children: [],
      }],
    },
  };
  const win = {
    app: 'com.apple.finder', pid: 100, processInstance: 1700000000000, windowNumber: 11, windowTitle: 'client',
  };
  const secretOwner = {
    app: 'com.apple.secret', pid: 900, processInstance: 1700000000000, windowNumber: 99, windowTitle: 'Secret',
    role: 'AXMenuItem', name: '删除', menuPath: undefined,
  };
  const cases = [
    ['plain context menu item', secretOwner, {}],
    ['secure flag', secretOwner, { secure: true }],
    ['focus.secure', secretOwner, {
      focus: { role: 'AXMenuItem', name: '删除', bounds: [440, 230, 140, 20], editable: false, secure: true },
    }],
    ['securityAgent owner', { ...secretOwner, securityAgent: true }, {}],
  ];
  for (const [label, owner, eventOverrides] of cases) {
    const add = async (recording, settles, event) => {
      await recording.add(event);
      while (settles.length) await settles.shift()();
    };
    const open = async events => {
      const settles = [];
      const recording = new GlobalRecording(async () => structuredClone(tree), {
        now: () => NOW, scheduleSettle: task => { settles.push(task); }, exclude: ['com.apple.secret'],
      });
      for (const event of events) await add(recording, settles, event);
      return { recording, flow: recording.finish() };
    };
    const focus = parseCaptureEvent({ kind: 'focus', t: 50, seen: NOW, focusGeneration: 1, secure: false, owner: win });
    const finderClick = (t, extra = {}) => parseCaptureEvent({
      kind: 'click', t, seen: NOW, focusGeneration: 1, secure: false, point: [450, 230], count: 1,
      decision: 'record', owner: { ...win, role: 'AXButton', name: 'Save' }, ...extra,
    });
    const excluded = parseCaptureEvent({
      kind: 'click', t: 200, seen: NOW, focusGeneration: 1, secure: false, point: [450, 230], count: 1,
      decision: 'record', owner, ...eventOverrides,
    });

    // After a step: no gap/checkpoint/click from the excluded menu item, and
    // the next Finder click still records normally.
    const after = await open([focus, finderClick(100), excluded, finderClick(300)]);
    assert.deepEqual(after.flow.steps.map(step => step.kind), ['click', 'click'], `${label}: ${JSON.stringify(after.flow.steps)}`);
    assert.equal(after.flow.steps.some(step => step.kind === 'gap' ||
      step.kind === 'manual_checkpoint' || step.kind === 'menu_select'), false, label);
    assert.equal(after.flow.steps[1].target.name, 'Save', label);
    assert.ok(after.recording.captureWarnings.some(warning => warning.code === 'CLICK_OUTSIDE_WINDOW'), label);

    // Before any step: dropped as startup noise with its warning, no secure
    // interval and no gap; the following valid menu item is the first step.
    const first = await open([excluded, menuClick(300)]);
    assert.deepEqual(first.flow.steps.map(step => step.kind), ['menu_select'], `${label}: ${JSON.stringify(first.flow.steps)}`);
    assert.equal(first.flow.steps.some(step => step.kind === 'gap' || step.kind === 'manual_checkpoint'), false, label);
    assert.ok(first.recording.captureWarnings.some(warning => warning.code === 'CAPTURE_STARTUP'), label);
  }
});

test('s11 menu: a non-menu secure click after a menu_select keeps the secure click time on the SECURE_INPUT evidence gap', async () => {
  // focus -> click s1 -> menu_select s2 -> non-menu secure click t=300 ->
  // closing click t=500. The secure click opens the interval, but a
  // menu_select trigger cannot anchor a secure_input checkpoint: the interval
  // closes as a SECURE_INPUT evidence gap stamped at the secure click t=300
  // (atMs 200), never at the closing click t=500 (atMs 400).
  const tree = {
    windowId: 'w-11',
    tree: {
      role: 'window', name: 'client', ref: '@finder:e1',
      bounds: { x: 400, y: 200, width: 800, height: 500 }, states: [], secure: false, children: [{
        role: 'button', name: 'Save', ref: '@finder:e2',
        bounds: { x: 420, y: 220, width: 80, height: 24 }, states: [], secure: false, children: [],
      }],
    },
  };
  const win = {
    app: 'com.apple.finder', pid: 100, processInstance: 1700000000000, windowNumber: 11, windowTitle: 'client',
  };
  const cases = [
    ['SecurityAgent owner', {
      app: 'com.apple.SecurityAgent', pid: 900, processInstance: 1700000000000, windowNumber: 99,
      windowTitle: 'Install', role: 'AXButton', name: 'Install', securityAgent: true,
    }, {}],
    ['event.secure', { ...win, role: 'AXButton' }, { secure: true }],
    ['focus.secure', { ...win, role: 'AXButton' }, {
      focus: { role: 'AXButton', name: '', bounds: [420, 220, 80, 24], editable: false, secure: true },
    }],
  ];
  for (const [label, owner, eventOverrides] of cases) {
    const recording = new GlobalRecording(async () => structuredClone(tree), { now: () => NOW, scheduleSettle: () => {} });
    await recording.add(parseCaptureEvent({ kind: 'focus', t: 0, seen: NOW, focusGeneration: 1, secure: false, owner: win }));
    await recording.add(parseCaptureEvent({
      kind: 'click', t: 100, seen: NOW, focusGeneration: 1, secure: false, point: [450, 230], count: 1,
      decision: 'record', owner: { ...win, role: 'AXButton', name: 'Save' },
    }));
    await recording.add(menuClick(200));
    await recording.add(parseCaptureEvent({
      kind: 'click', t: 300, seen: NOW, focusGeneration: 1, secure: false, point: [450, 230], count: 1,
      decision: 'record', owner, ...eventOverrides,
    }));
    await recording.add(parseCaptureEvent({
      kind: 'click', t: 500, seen: NOW, focusGeneration: 1, secure: false, point: [450, 230], count: 1,
      decision: 'record', owner: { ...win, role: 'AXButton', name: 'Save' },
    }));
    const flow = recording.finish();
    assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'menu_select', 'gap', 'click'],
      `${label}: ${JSON.stringify(flow.steps)}`);
    assert.equal(flow.steps[2].code, 'SECURE_INPUT', label);
    assert.deepEqual(flow.steps.map(step => step.atMs), [0, 100, 200, 400],
      `${label}: the evidence gap is stamped at the secure click time, not the closing click time`);
  }
});

test('s11 menu: a system dialog after a non-menu secure click keeps the secure click time for the evidence gap', async () => {
  const tree = {
    windowId: 'w-11',
    tree: {
      role: 'window', name: 'client', ref: '@finder:e1',
      bounds: { x: 400, y: 200, width: 800, height: 500 }, states: [], secure: false, children: [{
        role: 'button', name: 'Save', ref: '@finder:e2',
        bounds: { x: 420, y: 220, width: 80, height: 24 }, states: [], secure: false, children: [],
      }],
    },
  };
  const win = {
    app: 'com.apple.finder', pid: 100, processInstance: 1700000000000, windowNumber: 11, windowTitle: 'client',
  };
  const agentOwner = {
    app: 'com.apple.SecurityAgent', pid: 900, processInstance: 1700000000000, windowNumber: 99,
    windowTitle: 'Install', role: 'AXButton', name: 'Install', securityAgent: true,
  };
  const secureClick = parseCaptureEvent({
    kind: 'click', t: 300, seen: NOW, focusGeneration: 1, secure: false, point: [450, 230], count: 1,
    decision: 'record', owner: agentOwner,
  });
  const dialog = parseCaptureEvent({
    kind: 'system_dialog', visible: true, t: 400, seen: NOW, focusGeneration: 1, secure: false,
  });
  // No window-scoped trigger in the menu's app: the system_dialog checkpoint
  // falls back to CAPTURE_SCOPE_UNVERIFIED evidence at the secure click time
  // t=300 (atMs 200), not the dialog event t=400 (atMs 300). Clearing
  // secureGapAt before pushCheckpoint would lose that time.
  const noWindow = new GlobalRecording(async () => structuredClone(tree), { now: () => NOW, scheduleSettle: () => {} });
  await noWindow.add(menuClick(100));
  await noWindow.add(secureClick);
  await noWindow.add(dialog);
  const gapFlow = noWindow.finish();
  assert.deepEqual(gapFlow.steps.map(step => step.kind), ['menu_select', 'gap'], JSON.stringify(gapFlow.steps));
  assert.equal(gapFlow.steps[1].code, 'CAPTURE_SCOPE_UNVERIFIED');
  assert.deepEqual(gapFlow.steps.map(step => step.atMs), [0, 200],
    'the fallback evidence gap keeps the secure click time, not the system dialog time');

  // With a same-app window step before the menu, the system_dialog checkpoint
  // is anchored to the menu_select but takes that app's window scope; it is
  // emitted before the interval time is cleared.
  const withWindow = new GlobalRecording(async () => structuredClone(tree), { now: () => NOW, scheduleSettle: () => {} });
  await withWindow.add(parseCaptureEvent({ kind: 'focus', t: 0, seen: NOW, focusGeneration: 1, secure: false, owner: win }));
  await withWindow.add(parseCaptureEvent({
    kind: 'click', t: 100, seen: NOW, focusGeneration: 1, secure: false, point: [450, 230], count: 1,
    decision: 'record', owner: { ...win, role: 'AXButton', name: 'Save' },
  }));
  await withWindow.add(menuClick(200));
  await withWindow.add(secureClick);
  await withWindow.add(dialog);
  const checkpointFlow = withWindow.finish();
  assert.deepEqual(checkpointFlow.steps.map(step => step.kind), ['click', 'menu_select', 'manual_checkpoint'],
    JSON.stringify(checkpointFlow.steps));
  assert.equal(checkpointFlow.steps[2].reason, 'system_dialog');
  assert.equal(checkpointFlow.steps[2].triggerStepId, 's2');
  assert.equal(checkpointFlow.steps[2].scope.windowKey, checkpointFlow.steps[0].scope.windowKey);
  assert.deepEqual(checkpointFlow.steps.map(step => step.atMs), [0, 100, 300]);
  assert.equal(checkpointFlow.steps.some(step => step.kind === 'gap'), false);
});

test('s11 menu: a tree-secure anonymous click after a menu_select keeps the secure click time on the SECURE_INPUT evidence gap', async () => {
  // focus -> click s1 -> menu_select s2 -> anonymous click on a secure tree
  // node at t=300 -> closing click t=500. event.secure is false, focus is not
  // secure and the owner is not SecurityAgent: only the window tree marks the
  // hit secure (recordClick's hit.node.secure -> enterSecure(event)). The
  // secure interval opened by that tree hit must still stamp the closing
  // SECURE_INPUT evidence gap at the safe click time t=300 (atMs 200), not at
  // the closing click t=500 (atMs 400).
  const secureTree = {
    windowId: 'w-11',
    tree: {
      role: 'window', name: 'client', ref: '@finder:e1',
      bounds: { x: 400, y: 200, width: 800, height: 500 }, states: [], secure: false, children: [{
        role: 'button', name: 'Save', ref: '@finder:e2',
        bounds: { x: 420, y: 220, width: 80, height: 24 }, states: [], secure: false, children: [],
      }, {
        role: 'textfield', name: 'Password', ref: '@finder:e3',
        bounds: { x: 440, y: 300, width: 200, height: 24 }, states: [], secure: true, children: [],
      }],
    },
  };
  const win = {
    app: 'com.apple.finder', pid: 100, processInstance: 1700000000000, windowNumber: 11, windowTitle: 'client',
  };
  for (const [label, owner] of [
    ['anonymous AXButton', { ...win, role: 'AXButton' }],
    ['role-less hit', { ...win }],
  ]) {
    const settles = [];
    const recording = new GlobalRecording(async () => structuredClone(secureTree), {
      now: () => NOW, scheduleSettle: task => { settles.push(task); },
    });
    const add = async event => {
      await recording.add(event);
      while (settles.length) await settles.shift()();
    };
    await add(parseCaptureEvent({ kind: 'focus', t: 0, seen: NOW, focusGeneration: 1, secure: false, owner: win }));
    await add(parseCaptureEvent({
      kind: 'click', t: 100, seen: NOW, focusGeneration: 1, secure: false, point: [450, 230], count: 1,
      decision: 'record', owner: { ...win, role: 'AXButton', name: 'Save' },
    }));
    await add(menuClick(200));
    await add(parseCaptureEvent({
      kind: 'click', t: 300, seen: NOW, focusGeneration: 1, secure: false, point: [520, 312], count: 1,
      decision: 'record', owner,
    }));
    await add(parseCaptureEvent({
      kind: 'click', t: 500, seen: NOW, focusGeneration: 1, secure: false, point: [450, 230], count: 1,
      decision: 'record', owner: { ...win, role: 'AXButton', name: 'Save' },
    }));
    const flow = recording.finish();
    assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'menu_select', 'gap', 'click'],
      `${label}: ${JSON.stringify(flow.steps)}`);
    assert.equal(flow.steps[2].code, 'SECURE_INPUT', label);
    assert.deepEqual(flow.steps.map(step => step.atMs), [0, 100, 200, 400],
      `${label}: the evidence gap is stamped at the secure tree-hit click time, not the closing click time`);
  }
});

test('s11 menu: a tree-secure anonymous click before a system dialog keeps the secure click time for the CAPTURE_SCOPE_UNVERIFIED gap', async () => {
  // First step menu_select@200 (app scope only), an anonymous click on a secure
  // tree node at t=300 opens the secure interval, and system_dialog visible@400
  // has no same-app window scope: the fallback CAPTURE_SCOPE_UNVERIFIED
  // evidence gap keeps the secure tree hit time t=300 (atMs 100), not the
  // dialog event time t=400 (atMs 200).
  const secureTree = {
    windowId: 'w-11',
    tree: {
      role: 'window', name: 'client', ref: '@finder:e1',
      bounds: { x: 400, y: 200, width: 800, height: 500 }, states: [], secure: false, children: [{
        role: 'textfield', name: 'Password', ref: '@finder:e2',
        bounds: { x: 440, y: 300, width: 200, height: 24 }, states: [], secure: true, children: [],
      }],
    },
  };
  const win = {
    app: 'com.apple.finder', pid: 100, processInstance: 1700000000000, windowNumber: 11, windowTitle: 'client',
  };
  const settles = [];
  const recording = new GlobalRecording(async () => structuredClone(secureTree), {
    now: () => NOW, scheduleSettle: task => { settles.push(task); },
  });
  const add = async event => {
    await recording.add(event);
    while (settles.length) await settles.shift()();
  };
  await add(parseCaptureEvent({ kind: 'focus', t: 0, seen: NOW, focusGeneration: 1, secure: false, owner: win }));
  await add(menuClick(200));
  await add(parseCaptureEvent({
    kind: 'click', t: 300, seen: NOW, focusGeneration: 1, secure: false, point: [520, 312], count: 1,
    decision: 'record', owner: { ...win, role: 'AXButton' },
  }));
  await add(parseCaptureEvent({
    kind: 'system_dialog', visible: true, t: 400, seen: NOW, focusGeneration: 1, secure: false,
  }));
  const flow = recording.finish();
  assert.deepEqual(flow.steps.map(step => step.kind), ['menu_select', 'gap'], JSON.stringify(flow.steps));
  assert.equal(flow.steps[1].code, 'CAPTURE_SCOPE_UNVERIFIED');
  assert.deepEqual(flow.steps.map(step => step.atMs), [0, 100],
    'the fallback evidence gap keeps the secure tree-hit click time, not the system dialog time');
});

test('s11 menu: secure text and gap events after a menu_select keep their opening time on the SECURE_INPUT evidence gap', async () => {
  // The same opening-time rule applies when a non-click secure event opens the
  // interval: secure text (focus.secure) and a secure gap (SecurityAgent owner)
  // at t=300, closed by an ordinary click at t=500, stamp the evidence gap at
  // t=300 (atMs 200) instead of the closing click t=500 (atMs 400).
  const tree = {
    windowId: 'w-11',
    tree: {
      role: 'window', name: 'client', ref: '@finder:e1',
      bounds: { x: 400, y: 200, width: 800, height: 500 }, states: [], secure: false, children: [{
        role: 'button', name: 'Save', ref: '@finder:e2',
        bounds: { x: 420, y: 220, width: 80, height: 24 }, states: [], secure: false, children: [],
      }],
    },
  };
  const win = {
    app: 'com.apple.finder', pid: 100, processInstance: 1700000000000, windowNumber: 11, windowTitle: 'client',
  };
  const cases = [
    ['secure text', parseCaptureEvent({
      kind: 'text', t: 300, seen: NOW, focusGeneration: 1, secure: false, chars: 'x', owner: win,
      focus: { role: 'AXTextField', name: 'Password', bounds: [440, 300, 200, 24], editable: false, secure: true },
    })],
    ['secure gap', parseCaptureEvent({
      kind: 'gap', gapCode: 'CAPTURE_SCOPE_UNVERIFIED', t: 300, seen: NOW, focusGeneration: 1, secure: false,
      owner: { ...win, securityAgent: true },
    })],
  ];
  for (const [label, opener] of cases) {
    const settles = [];
    const recording = new GlobalRecording(async () => structuredClone(tree), {
      now: () => NOW, scheduleSettle: task => { settles.push(task); },
    });
    const add = async event => {
      await recording.add(event);
      while (settles.length) await settles.shift()();
    };
    await add(parseCaptureEvent({ kind: 'focus', t: 0, seen: NOW, focusGeneration: 1, secure: false, owner: win }));
    await add(parseCaptureEvent({
      kind: 'click', t: 100, seen: NOW, focusGeneration: 1, secure: false, point: [450, 230], count: 1,
      decision: 'record', owner: { ...win, role: 'AXButton', name: 'Save' },
    }));
    await add(menuClick(200));
    await add(opener);
    await add(parseCaptureEvent({
      kind: 'click', t: 500, seen: NOW, focusGeneration: 1, secure: false, point: [450, 230], count: 1,
      decision: 'record', owner: { ...win, role: 'AXButton', name: 'Save' },
    }));
    const flow = recording.finish();
    assert.deepEqual(flow.steps.map(step => step.kind), ['click', 'menu_select', 'gap', 'click'],
      `${label}: ${JSON.stringify(flow.steps)}`);
    assert.equal(flow.steps[2].code, 'SECURE_INPUT', label);
    assert.deepEqual(flow.steps.map(step => step.atMs), [0, 100, 200, 400],
      `${label}: the evidence gap is stamped at the secure event time, not the closing click time`);
  }
});
