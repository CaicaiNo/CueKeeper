import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const recorder = readFileSync(new URL('../native/recorder.swift', import.meta.url), 'utf8');
const guide = readFileSync(new URL('../workbench/guide.js', import.meta.url), 'utf8');
const doctor = readFileSync(new URL('../src/doctor.ts', import.meta.url), 'utf8');

test('the capture helper stores no keyboard content; Escape is a global hot key', () => {
  // No key event tap and no key event type: Carbon delivers only the registered
  // Escape chord, so other keystrokes never enter the helper process.
  assert.doesNotMatch(recorder, /\.keyDown\b|\.keyUp\b|keyboardEventKeycode/,
    'the helper must not subscribe to keyboard events');
  assert.doesNotMatch(recorder, /headInsertEventTap/,
    'no active keyboard filter is installed');
  assert.doesNotMatch(recorder, /CGPreflightListenEventAccess|CGRequestListenEventAccess/,
    'recorder must not probe or request Input Monitoring');
  assert.match(recorder, /RegisterEventHotKey\(UInt32\(kVK_Escape\)/,
    'only Escape is registered as a global hot key');
  assert.match(recorder, /EscapeHotKey\(onEscape: cancel\)/,
    'replay cancels on Escape');
  assert.match(recorder, /MainActor\.assumeIsolated \{ capture\.stop\(\) \}/,
    'recording stops on Escape');
  assert.match(recorder, /"keyboardCaptured": false/,
    'the ready message states that keyboard content is not captured');
  assert.match(recorder, /options: \.defaultTap/,
    'the pointer tap is active so Accessibility is enough');
  assert.doesNotMatch(recorder, /options: \.listenOnly/,
    'a listen-only tap would ask macOS for Input Monitoring');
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
