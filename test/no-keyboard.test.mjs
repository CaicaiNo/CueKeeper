import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const recorder = readFileSync(new URL('../native/recorder.swift', import.meta.url), 'utf8');
const guide = readFileSync(new URL('../workbench/guide.js', import.meta.url), 'utf8');
const doctor = readFileSync(new URL('../src/doctor.ts', import.meta.url), 'utf8');

test('the capture helper stores no keyboard content; Escape is the only key it handles', () => {
  // The pointer/wheel tap must not name keyboard types. Escape gets its own
  // dedicated tap so recording and replay can be stopped; every other key is
  // returned untouched and never reaches the capture stream.
  const escapeStart = recorder.indexOf('final class EscapeTap');
  assert.ok(escapeStart > 0, 'the Escape tap is the one keyboard consumer');
  const escapeEnd = recorder.indexOf('@main', escapeStart);
  const pointerCode = recorder.slice(0, escapeStart) + recorder.slice(escapeEnd);
  assert.doesNotMatch(pointerCode, /\.keyDown\b|\.keyUp\b/,
    'the pointer tap must not subscribe to keyboard events');
  assert.doesNotMatch(recorder, /CGPreflightListenEventAccess|CGRequestListenEventAccess/,
    'recorder must not probe or request Input Monitoring');
  assert.match(recorder.slice(escapeStart, escapeEnd), /keyboardEventKeycode\) == 53/,
    'the Escape tap acts on key code 53 only');
  assert.doesNotMatch(recorder, /\.keyUp\b/,
    'key-up events are never observed');
  assert.match(recorder, /options: \.defaultTap/,
    'active taps need only Accessibility');
  assert.doesNotMatch(recorder, /options: \.listenOnly/,
    'a listen-only tap would ask macOS for Input Monitoring');
  assert.match(recorder, /"keyboardCaptured": false/,
    'the ready message states that keyboard content is not captured');
  assert.match(recorder, /EscapeTap\(onEscape: cancel\)/,
    'replay cancels on Escape');
  assert.match(recorder, /MainActor\.assumeIsolated \{ capture\.stop\(\) \}/,
    'recording stops on Escape');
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
