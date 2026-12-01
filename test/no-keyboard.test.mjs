import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const recorder = readFileSync(new URL('../native/recorder.swift', import.meta.url), 'utf8');
const guide = readFileSync(new URL('../workbench/guide.js', import.meta.url), 'utf8');
const doctor = readFileSync(new URL('../src/doctor.ts', import.meta.url), 'utf8');

test('the capture helper never listens to keyboard events', () => {
  // A listen-only or filtering key tap is the thing that requires Input
  // Monitoring. The helper's event mask must contain pointer and wheel types
  // only, in both recording and replay modes.
  assert.doesNotMatch(recorder, /\.keyDown\b|\.keyUp\b/,
    'recorder must not name keyboard event types');
  assert.doesNotMatch(recorder, /CGPreflightListenEventAccess|CGRequestListenEventAccess/,
    'recorder must not probe or request Input Monitoring');
  assert.doesNotMatch(recorder, /headInsertEventTap/,
    'recorder must not install an active keyboard filter');
  assert.match(recorder, /options: \.defaultTap/,
    'the pointer tap is active so Accessibility is enough');
  assert.doesNotMatch(recorder, /options: \.listenOnly/,
    'a listen-only tap would ask macOS for Input Monitoring');
  assert.match(recorder, /"keyboardCaptured": false/,
    'the ready message states the keyboard is not captured');
});

test('keyboard text is not part of a new recording or its sidecar', () => {
  // The real path enables paste placeholders and drops any legacy text/key
  // event before it can become a step.
  assert.match(recorder, /keyboardCaptured/);
  const engine = readFileSync(new URL('../src/record-v2.ts', import.meta.url), 'utf8');
  assert.match(engine, /event\.kind === 'text' \|\| event\.kind === 'key'/);
  assert.match(engine, /KEYBOARD_IGNORED/);
  assert.match(engine, /pasteOnEditableClick: true/);
});

test('the product asks only for Accessibility, never Input Monitoring', () => {
  assert.doesNotMatch(doctor, /input-monitoring/,
    'the recording gate and doctor checks must not require Input Monitoring');
  assert.doesNotMatch(doctor, /Privacy_ListenEvent/,
    'the doctor never links to the Input Monitoring pane');
  assert.doesNotMatch(guide, /输入监控/,
    'the first-run guide does not ask for Input Monitoring');
});
