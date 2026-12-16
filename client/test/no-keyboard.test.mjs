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
  // Replay registers Escape only: no pause handler means the pause chord is
  // never registered, so another app keeps ⌃⌥P while a replay runs.
  assert.match(recorder, /SessionHotKeys\(onStop: cancel, onTogglePause: nil\)/,
    'replay cancels on Escape and passes no pause handler');
  assert.match(recorder, /let pauseWanted = SessionHotKeys\.pauseWanted\(hasTogglePause: onTogglePause != nil\)[\s\S]*?let pauseOK = pauseWanted \? register\(SessionHotkey\.pause/,
    'replay must not register the pause chord');
  assert.doesNotMatch(recorder, /onTogglePause: \{\s*\}/,
    'replay must not pass a no-op pause handler that still registers the chord');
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

test('a pause boundary is emitted at the transition and a resume refreshes dialog and focus', () => {
  // The pause boundary used to wait in a flag until the next input or the
  // session tick, so a resume inside the tick had no boundary of its own. The
  // transition now runs the steps RecordingPause lists, in order, at once.
  assert.doesNotMatch(recorder, /pauseBoundaryPending|flushPauseBoundary/,
    'the pause boundary must not wait behind a flag for the next event');
  // The transition itself is PauseToggle.run (the seam the offline integration
  // test also drives); togglePause must apply its steps at once rather than
  // keeping a pending flag.
  assert.match(recorder, /let outcome = PauseToggle\.run\(state: pauseState, pointer: pointer, at: at, dialogStep: dialogStep\)/,
    'the pause toggle computes its transition through the PauseToggle seam');
  assert.match(recorder, /applyPauseSteps\(outcome\.steps, dialogVisible: visible\)/,
    'the pause toggle applies its own steps at the transition');
  assert.match(recorder, /func togglePauseForTest\(at now: TimeInterval, dialogVisible: Bool\)/,
    'the offline integration seam drives the same togglePause');
  assert.match(recorder, /func receivePointerForTest\(eventKind: PointerObservation\.Event,\s*\n\s*sample: PointerSample,\s*\n\s*modifiers: CGEventFlags = \[\]\) -> PointerObservation\.Reason/,
    'the offline integration seam drives the real receive/receivePointer path');
  assert.match(recorder, /PauseToggle\.dialogStep\(visible: visible, reading: systemDialogVisible\)/,
    'the resume reads the dialog once and reuses that reading for the step and the emit');
  assert.match(recorder, /case \.refreshSystemDialog:\s*\n\s*refreshSystemDialog\(whilePaused: true, visible: dialogVisible\)/,
    'the resume reads the system dialog while paused, without the paused guard that skips it, reusing its one reading');
  assert.match(recorder, /case \.refreshFocus:\s*\n\s*refreshFocus\(\)/,
    'the resume refreshes the focus');
  assert.match(recorder, /case \.clearTargetFrontmost:\s*\n\s*targetIsFrontmost = false/,
    'the resume makes the focus fresh, so hover and scroll wait for a refreshed proof');
  // The pause side of the dialog read stays skipped during the pause itself;
  // only the resume asks whilePaused.
  assert.match(recorder, /guard pauseState\.pausedAt == nil, pendingPointEvidence == nil else \{ return false \}/,
    'the ordinary dialog read is still skipped while paused');
  // Paused input is noted, not silently dropped: pointer, scroll and hover.
  assert.match(recorder, /notePausedInput\(isJoinedRelease: PausePointer\.pausedNote\(eventKind: eventKind, state: pauseState\)\)/,
    'pointer input while paused is noted, with a joined release told apart through the PausePointer seam');
  assert.match(recorder, /static func pausedNote\(eventKind: PointerObservation\.Event, state: RecordingPause\) -> Bool \{\s*\n\s*eventKind == \.up && state\.openGestureCutAtPause/,
    'a release joins only a gesture the pause cut');
  assert.match(recorder, /private func receiveScroll\(_ event: CGEvent\) \{\s*\n\s*guard started != nil, !stopped else \{ return \}\s*\n\s*guard pauseState\.pausedAt == nil else \{\s*\n\s*notePausedInput\(\)\s*\n\s*return/,
    'scroll input while paused is noted');
  assert.match(recorder, /private func receiveHover\(_ event: CGEvent\) \{\s*\n\s*guard started != nil, !stopped else \{ return \}\s*\n\s*guard pauseState\.pausedAt == nil else \{\s*\n\s*notePausedInput\(\)\s*\n\s*hover\.reset\(\)/,
    'hover input while paused is noted');
  assert.match(recorder, /let open = nextPointer\.hasOpenGesture/,
    'a pause checks whether a press or drag is still open before cutting it');
});
