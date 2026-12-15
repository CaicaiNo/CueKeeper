import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const recorder = readFileSync(new URL('../native/recorder.swift', import.meta.url), 'utf8');
const guide = readFileSync(new URL('../workbench/guide.js', import.meta.url), 'utf8');
const doctor = readFileSync(new URL('../src/doctor.ts', import.meta.url), 'utf8');

test('the capture helper stores no keyboard content; Escape and the pause chord are global hot keys', () => {
  // No key event tap and no key event type: Carbon delivers only the registered
  // chords (Esc stops, ⌃⌥P toggles pause), so other keystrokes never enter the helper.
  assert.doesNotMatch(recorder, /\.keyDown\b|\.keyUp\b|keyboardEventKeycode/,
    'the helper must not subscribe to keyboard events');
  assert.doesNotMatch(recorder, /headInsertEventTap/,
    'no active keyboard filter is installed');
  assert.doesNotMatch(recorder, /CGPreflightListenEventAccess|CGRequestListenEventAccess/,
    'recorder must not probe or request Input Monitoring');
  // Both chords are registered through the same Carbon global hot key API.
  assert.match(recorder, /static let stop = Chord\(id: 1, keyCode: UInt32\(kVK_Escape\), modifiers: 0\)/,
    'Escape is the stop chord');
  assert.match(recorder, /static let pause = Chord\(id: 2, keyCode: UInt32\(kVK_ANSI_P\),[\s\S]*?modifiers: UInt32\(controlKey \| optionKey\)\)/,
    'the default pause chord is ⌃⌥P');
  assert.match(recorder, /RegisterEventHotKey\(chord\.keyCode, chord\.modifiers, id,/,
    'chords are registered with the Carbon global hot key API, never an event tap');
  assert.match(recorder, /SessionHotKeys\(onStop: cancel, onTogglePause: \{\}\)/,
    'replay cancels on Escape');
  assert.match(recorder, /SessionHotKeys\(/,
    'recording registers the session chords');
  assert.match(recorder, /onStop: \{ MainActor\.assumeIsolated \{ capture\.stop\(\) \} \}/,
    'recording stops on Escape');
  assert.match(recorder, /onTogglePause: \{ MainActor\.assumeIsolated \{ capture\.togglePauseFromControl\(\) \} \}/,
    'recording toggles pause on the pause chord');
  assert.match(recorder, /"keyboardCaptured": false/,
    'the ready message states that keyboard content is not captured');
  assert.match(recorder, /options: \.defaultTap/,
    'the pointer tap is active so Accessibility is enough');
  assert.doesNotMatch(recorder, /options: \.listenOnly/,
    'a listen-only tap would ask macOS for Input Monitoring');
});
test('the pause chord is the same one the HUD draws under its button', () => {
  const indicator = readFileSync(new URL('../native/recording-indicator.swift', import.meta.url), 'utf8');
  const label = readFileSync(new URL('../native/recording-label.swift', import.meta.url), 'utf8');
  assert.match(indicator, /static let pauseChord: String = SessionHotkeyShortcut\.text/,
    'the HUD pause hint must be rendered from the registered chord, not typed twice');
  assert.match(label, /static var text: String \{\n\s*describe\(SessionHotkey\.pause\)/,
    'the HUD pause hint is the rendered SessionHotkey.pause');
  // The rendered chord is checked at runtime by the layout tests (⌃⌥P); the
  // descriptor's bit values must match Carbon's controlKey/optionKey, and the
  // layout test fixture must declare the same chord the helper registers.
  assert.match(label, /controlMask: UInt32 = 1 << 12/);
  assert.match(label, /optionMask: UInt32 = 1 << 11/);
  const fixture = readFileSync(new URL('./recording-hotkey-chord.swift', import.meta.url), 'utf8');
  assert.match(recorder, /static let pause = Chord\(id: 2, keyCode: UInt32\(kVK_ANSI_P\),\n\s*modifiers: UInt32\(controlKey \| optionKey\)\)/,
    'the helper registers ⌃⌥P for pause');
  assert.match(fixture, /static let pause = Chord\(id: 2, keyCode: UInt32\(35\), modifiers: UInt32\(\(1 << 12\) \| \(1 << 11\)\)\)/,
    'the layout-test chord fixture drifted from the helper: kVK_ANSI_P is 35, controlKey 1<<12, optionKey 1<<11');
  assert.match(recorder, /static let stop = Chord\(id: 1, keyCode: UInt32\(kVK_Escape\), modifiers: 0\)/);
  assert.match(fixture, /static let stop = Chord\(id: 1, keyCode: UInt32\(53\), modifiers: 0\)/,
    'kVK_Escape is 53');
  assert.match(indicator, /static let stopChord = "esc"/,
    'the stop hint stays next to the stop button');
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
