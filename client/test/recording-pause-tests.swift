import Foundation

func check(_ condition: Bool, _ message: @autoclosure () -> String = "assertion failed") {
    precondition(condition, message())
}

@main
struct RecordingPauseTests {
    @MainActor
    static func main() {
        aPauseOverASettledPointerOnlyCutsTheChunk()
        aPressOpenAtThePauseIsCutAndNamedAsAGestureGap()
        aClickAcrossThePauseIsNotPausedInput()
        inputWhilePausedIsNamedAtTheResume()
        aResumeInsideTheTickStillEmitsItsOwnBoundary()
        theClockFreezesWhilePausedAndTheResumeCarriesTheInputsOwnTime()
        aResumeBeforeAnyPauseOrASecondPauseIsSilent()
        aResumeRefreshesDialogAndFocusAfterItsOwnEvents()
        aLateReleaseAfterResumeIsNotNamedTwice()
        theHelperTogglePathEmitsItsStepsInOrder()
        theHelperPausePathCoversPressAcrossResume()
        theHelperPausePathNamesClickScrollAndHover()
        theHelperPausePathIsCleanWithoutGestureOrInput()
        aGestureCutPlusPausedInputEmitsBothGapsOnce()
        aGesturePauseFollowedByAnotherPauseIsClean()
        aDialogThatOpensAndClosesInsideThePauseIsNotReported()
        aDialogChangeAtResumeIsReportedOnceBeforeFocus()
        replayRegistersNoPauseChord()
        let helperCount = HelperPausePathIntegration.run()
        print("Recording pause: \(18 + helperCount)/\(18 + helperCount) passed")
    }

    static func emissions(_ transition: RecordingPause.Transition) -> [RecordingPause.Emission] {
        RecordingPause.emissions(transition)
    }

    /// Pausing with nothing pressed and coming back with no input in between
    /// leaves two bare boundaries and no gap: the pause ignored nothing.
    static func aPauseOverASettledPointerOnlyCutsTheChunk() {
        var pause = RecordingPause()
        let stopped = pause.pause(at: 10.0, hasOpenGesture: false)
        check(emissions(stopped) == [.boundary], "pause emitted \(emissions(stopped))")
        check(pause.paused, "the pause did not take")
        let resumed = pause.resume(at: 12.5)
        check(emissions(resumed) == [.boundary], "resume emitted \(emissions(resumed))")
        check(!pause.paused, "the resume did not take")
        check(abs(pause.totalPaused - 2.5) <= 0.001, "paused for \(pause.totalPaused)")
    }

    /// A press that is still open when the pause starts is cut short: the
    /// pause emits the one `pause_gesture` gap, and the resume only emits its
    /// boundary. The cut gesture was already named; it is never named twice.
    static func aPressOpenAtThePauseIsCutAndNamedAsAGestureGap() {
        var pause = RecordingPause()
        let stopped = pause.pause(at: 10.0, hasOpenGesture: true)
        check(emissions(stopped) == [.boundary, .gap("pause_gesture")], "pause emitted \(emissions(stopped))")
        check(pause.gestureGapEmitted, "the pause did not record the gesture gap it emitted")
        // The release arrives while paused and joins the press the pause cut.
        pause.notePausedInput(isJoinedRelease: true)
        let resumed = pause.resume(at: 11.0)
        check(emissions(resumed) == [.boundary], "resume re-emitted the gesture gap: \(emissions(resumed))")
        check(!pause.openGestureCutAtPause, "the cut gesture outlived the pause")
        check(!pause.gestureGapEmitted, "the gesture gap marker outlived the pause")
        // A later pause with no open gesture is a clean, bare boundary pair.
        check(emissions(pause.pause(at: 12.0, hasOpenGesture: false)) == [.boundary])
        check(emissions(pause.resume(at: 13.0)) == [.boundary])
    }

    /// A click pressed before the pause and released during it is one click
    /// clicked across the pause: the release joins the press, so the pause
    /// names the gesture and the resume does not add ordinary paused input.
    static func aClickAcrossThePauseIsNotPausedInput() {
        var pause = RecordingPause()
        let stopped = pause.pause(at: 10.0, hasOpenGesture: true)
        check(emissions(stopped) == [.boundary, .gap("pause_gesture")])
        pause.notePausedInput(isJoinedRelease: true)
        check(!pause.pausedInput, "the joined release was counted as paused input")
        let resumed = pause.resume(at: 10.2)
        check(emissions(resumed) == [.boundary], "resume emitted \(emissions(resumed))")
        check(pause.totalPaused >= 0, "totalPaused \(pause.totalPaused)")

        // Without a press open at the pause, a release that still arrives is
        // an unmatched release: the pause ignored it, so the resume names it.
        var unmatched = RecordingPause()
        _ = unmatched.pause(at: 10.0, hasOpenGesture: false)
        unmatched.notePausedInput(isJoinedRelease: false)
        check(emissions(unmatched.resume(at: 10.2)) == [.boundary, .gap("pause_input")])
    }

    /// A click (or scroll, or hover) while paused is not recorded; the resume
    /// emits a `pause_input` gap right after its boundary so it is never
    /// silently dropped.
    static func inputWhilePausedIsNamedAtTheResume() {
        var pause = RecordingPause()
        _ = pause.pause(at: 10.0, hasOpenGesture: false)
        pause.notePausedInput(isJoinedRelease: false)
        pause.notePausedInput(isJoinedRelease: false)
        let resumed = pause.resume(at: 14.0)
        check(emissions(resumed) == [.boundary, .gap("pause_input")], "resume emitted \(emissions(resumed))")
        check(!pause.pausedInput, "the paused input flag survived the resume")
        check(abs(pause.totalPaused - 4.0) <= 0.001, "paused for \(pause.totalPaused)")

        // After the resume another pause with no input is a bare boundary again.
        check(emissions(pause.pause(at: 15.0, hasOpenGesture: false)) == [.boundary])
        check(emissions(pause.resume(at: 16.0)) == [.boundary])
    }

    /// A pause and resume inside the 250 ms session tick still emits at the
    /// transition itself: each one has its own boundary, and a click right after
    /// the resume starts a fresh chunk instead of inheriting the pause's.
    static func aResumeInsideTheTickStillEmitsItsOwnBoundary() {
        var pause = RecordingPause()
        check(emissions(pause.pause(at: 10.0, hasOpenGesture: false)) == [.boundary])
        pause.notePausedInput(isJoinedRelease: false)
        let resumed = pause.resume(at: 10.05)
        check(emissions(resumed) == [.boundary, .gap("pause_input")], "resume emitted \(emissions(resumed))")
        // Nothing is left queued behind the next input: the next pause without
        // input is silent apart from its boundary.
        check(emissions(pause.pause(at: 10.2, hasOpenGesture: false)) == [.boundary])
        check(emissions(pause.resume(at: 10.25)) == [.boundary])
    }

    /// The active clock freezes while paused; input that arrives while paused
    /// is stamped with the pause's own time, and the first event after the
    /// resume with the resumed time.
    static func theClockFreezesWhilePausedAndTheResumeCarriesTheInputsOwnTime() {
        let started = 100.0
        var pause = RecordingPause()
        let before = pause.sample(now: 101.0, started: started)
        check(before.activeMs == 1000 && !before.paused, "before \(before)")
        _ = pause.pause(at: 101.0, hasOpenGesture: false)
        let paused = pause.sample(now: 104.0, started: started)
        check(paused.activeMs == 1000 && paused.paused, "paused \(paused)")
        check(paused.pausedMs == 3000, "pausedMs \(paused.pausedMs)")
        _ = pause.resume(at: 105.0)
        let after = pause.sample(now: 105.3, started: started)
        check(after.activeMs == 1300 && !after.paused, "after \(after)")
        check(after.pausedMs == 4000, "after pausedMs \(after.pausedMs)")
    }

    static func aResumeBeforeAnyPauseOrASecondPauseIsSilent() {
        var pause = RecordingPause()
        check(emissions(pause.resume(at: 1.0)).isEmpty, "a resume without a pause emitted")
        check(pause.totalPaused == 0, "totalPaused \(pause.totalPaused)")
        _ = pause.pause(at: 2.0, hasOpenGesture: false)
        check(emissions(pause.pause(at: 3.0, hasOpenGesture: true)).isEmpty, "a second pause emitted")
        check(!pause.openGestureCutAtPause, "the second pause replaced the first")
        _ = pause.resume(at: 4.0)
        check(emissions(pause.resume(at: 5.0)).isEmpty, "a second resume emitted")
    }

    /// The pause skipped the system-dialog and focus reads, so the resume does
    /// both itself, after its boundary and gap and before the first event that
    /// follows: the first click after a resume is judged on fresh state. A
    /// pause only cuts the chunk and refreshes nothing.
    static func aResumeRefreshesDialogAndFocusAfterItsOwnEvents() {
        var pause = RecordingPause()
        let stopped = pause.pause(at: 10.0, hasOpenGesture: true)
        check(RecordingPause.steps(stopped, resuming: false) == [.boundary, .gap("pause_gesture")],
              "pause steps \(RecordingPause.steps(stopped, resuming: false))")
        // Paused input: resume steps are boundary, gap, then the dialog read,
        // the stale frontmost flag dropped, and the focus read again.
        pause.notePausedInput(isJoinedRelease: false)
        let resumed = pause.resume(at: 13.0)
        check(RecordingPause.steps(resumed, resuming: true) ==
              [.boundary, .gap("pause_input"), .refreshSystemDialog, .clearTargetFrontmost, .refreshFocus],
              "resume steps \(RecordingPause.steps(resumed, resuming: true))")
        // A clean pause over a settled pointer: still both refreshes on resume.
        var clean = RecordingPause()
        _ = clean.pause(at: 10.0, hasOpenGesture: false)
        let quiet = clean.resume(at: 10.05)
        check(RecordingPause.steps(quiet, resuming: true) ==
              [.boundary, .refreshSystemDialog, .clearTargetFrontmost, .refreshFocus],
              "clean resume steps \(RecordingPause.steps(quiet, resuming: true))")
        // A resume without a pause does nothing at all, not even the refreshes.
        check(RecordingPause.steps(RecordingPause.Transition(boundary: false, gap: nil), resuming: true).isEmpty)
    }

    /// A release that arrives only after the resume: the pause already named
    /// the cut gesture, the pointer state was reset with it, the release is an
    /// unmatched release that is dropped, and the resume neither repeats the
    /// gap nor counts it as paused input.
    static func aLateReleaseAfterResumeIsNotNamedTwice() {
        var pause = RecordingPause()
        check(emissions(pause.pause(at: 10.0, hasOpenGesture: true)) == [.boundary, .gap("pause_gesture")])
        let resumed = pause.resume(at: 10.8)
        check(emissions(resumed) == [.boundary], "late release was named again: \(emissions(resumed))")
        // The late release is not an input while paused (pausedAt is nil), so
        // notePausedInput does nothing to a later pause.
        pause.notePausedInput(isJoinedRelease: true)
        check(!pause.pausedInput && !pause.openGestureCutAtPause && !pause.gestureGapEmitted,
              "the late release leaked state into the next pause")
        check(emissions(pause.pause(at: 11.0, hasOpenGesture: false)) == [.boundary])
        check(emissions(pause.resume(at: 12.0)) == [.boundary])
    }

    /// One helper-side transition via the same `PauseToggle.run` seam the
    /// helper's `togglePause` calls: the state, pointer reset and the steps
    /// the helper applies, in order.
    static func toggle(_ state: inout RecordingPause, _ pointer: inout RecordingPointer,
                       at now: TimeInterval, dialog: PauseToggle.DialogStep = .none)
        -> [RecordingPause.Step] {
        let outcome = PauseToggle.run(state: state, pointer: pointer, at: now, dialogStep: dialog)
        state = outcome.state
        pointer = outcome.pointer
        return outcome.steps
    }

    /// The resume's dialog answer from one reading, as the helper computes it.
    static func resumeDialog(visible: Bool?, reading: Bool) -> PauseToggle.DialogStep {
        PauseToggle.dialogStep(visible: visible, reading: reading)
    }

    static func sample(_ ms: UInt64, _ x: CGFloat, number: Int64 = 1) -> PointerSample {
        PointerSample(timestamp: ms * 1_000_000, location: CGPoint(x: x, y: 165),
                      eventNumber: number, clickState: 1)
    }

    /// The helper pause path itself: pause → input while paused → resume →
    /// input after resume. The resume's steps are boundary, pause_input gap,
    /// dialog read, stale frontmost dropped, focus refreshed, in that order;
    /// the pointer state is reset at the pause so a late release does not end
    /// a new press after the resume.
    static func theHelperTogglePathEmitsItsStepsInOrder() {
        var state = RecordingPause()
        var pointer = RecordingPointer()
        check(toggle(&state, &pointer, at: 10.0) == [.boundary], "pause steps")
        check(state.paused, "pause did not take")
        // A click while paused is noted (from the paused pointer branch).
        check(PausePointer.pausedNote(eventKind: .down, state: state) == false,
              "a paused press is paused input, not a joined release")
        state.notePausedInput(isJoinedRelease: PausePointer.pausedNote(eventKind: .down, state: state))
        check(!PausePointer.pausedNote(eventKind: .up, state: state),
              "a release with no gesture cut at the pause is not a joined release")
        state.notePausedInput(isJoinedRelease: PausePointer.pausedNote(eventKind: .up, state: state))
        let resumed = toggle(&state, &pointer, at: 12.0)
        check(resumed == [.boundary, .gap("pause_input"), .clearTargetFrontmost,
                          .refreshFocus], "resume steps \(resumed)")
        check(!state.paused, "resume did not take")
        check(abs(state.totalPaused - 2.0) <= 0.001, "paused for \(state.totalPaused)")
        // Input after the resume: a fresh press starts clean, no re-emitted gap.
        check(!pointer.hasOpenGesture, "pointer not reset at the pause")
        check(pointer.press(sample(30, 135), button: 0) == .awaitingRelease)
        check(pointer.hasOpenGesture)
        let (reason, click, _) = pointer.release(sample(60, 135))
        check(reason == .accepted && click != nil, "click after resume \(reason)")
        check(toggle(&state, &pointer, at: 13.0) == [.boundary])
        check(toggle(&state, &pointer, at: 13.2) == [.boundary, .clearTargetFrontmost,
                                                     .refreshFocus])
    }

    /// Press or drag open at the pause, released during the pause or after the
    /// resume: the pause emits the pause_gesture gap once, the pointer is reset
    /// so the release is dropped, and the resume only refreshes.
    static func theHelperPausePathCoversPressAcrossResume() {
        // Press before pause, released during the pause.
        var state = RecordingPause()
        var pointer = RecordingPointer()
        check(pointer.press(sample(0, 135), button: 0) == .awaitingRelease)
        check(pointer.hasOpenGesture)
        let paused = toggle(&state, &pointer, at: 0.2)
        check(paused == [.boundary, .gap("pause_gesture")], "pause steps \(paused)")
        check(!pointer.hasOpenGesture, "pointer not reset")
        check(PausePointer.pausedNote(eventKind: .up, state: state), "release joins the cut gesture")
        state.notePausedInput(isJoinedRelease: PausePointer.pausedNote(eventKind: .up, state: state))
        check(!state.pausedInput, "joined release counted as paused input")
        let resumed = toggle(&state, &pointer, at: 0.5)
        check(resumed == [.boundary, .clearTargetFrontmost, .refreshFocus],
              "resume repeated the gesture gap: \(resumed)")

        // Press before pause, released only after the resume.
        state = RecordingPause()
        pointer = RecordingPointer()
        check(pointer.press(sample(0, 135), button: 0) == .awaitingRelease)
        check(toggle(&state, &pointer, at: 0.2) == [.boundary, .gap("pause_gesture")])
        let resumedLate = toggle(&state, &pointer, at: 0.7)
        check(resumedLate == [.boundary, .clearTargetFrontmost, .refreshFocus],
              "late release repeated the gesture gap: \(resumedLate)")
        let (lateReason, lateClick, _) = pointer.release(sample(80, 135))
        check(lateReason == .unmatchedUp && lateClick == nil, "late release \(lateReason)")

        // Drag in progress before the pause: same one gap, pointer reset.
        state = RecordingPause()
        pointer = RecordingPointer()
        check(pointer.press(sample(0, 135), button: 0) == .awaitingRelease)
        check(pointer.drag(sample(10, 160), modifiers: []) == .dragStarted)
        check(pointer.hasOpenGesture)
        check(toggle(&state, &pointer, at: 0.2) == [.boundary, .gap("pause_gesture")])
        check(!pointer.hasOpenGesture)
        check(toggle(&state, &pointer, at: 0.3) == [.boundary, .clearTargetFrontmost,
                                                     .refreshFocus])
    }

    /// Click, scroll or a second press while paused is paused input and the
    /// resume names it once. A sub-250 ms pause still emits its own resume
    /// boundary before a click right after it.
    static func theHelperPausePathNamesClickScrollAndHover() {
        for event in [PointerObservation.Event.down, .drag, .up] {
            var state = RecordingPause()
            var pointer = RecordingPointer()
            check(toggle(&state, &pointer, at: 10.0) == [.boundary])
            // A press while paused is paused input; so is its release and a
            // scroll/hover note (all reach notePausedInput with joined=false).
            let joined = PausePointer.pausedNote(eventKind: event, state: state)
            check(!joined, "\(event) while paused should not join without a cut gesture")
            state.notePausedInput(isJoinedRelease: joined)
            state.notePausedInput(isJoinedRelease: false)
            state.notePausedInput(isJoinedRelease: false)
            let steps = toggle(&state, &pointer, at: 11.0)
            check(steps == [.boundary, .gap("pause_input"), .clearTargetFrontmost,
                            .refreshFocus], "\(event) steps \(steps)")
        }

        // < 250 ms pause → resume → click: the resume boundary is immediate and
        // the click after it is accepted in the fresh pointer state.
        var state = RecordingPause()
        var pointer = RecordingPointer()
        check(toggle(&state, &pointer, at: 10.0) == [.boundary])
        state.notePausedInput(isJoinedRelease: false)
        check(toggle(&state, &pointer, at: 10.05) == [.boundary, .gap("pause_input"),
                                                       .clearTargetFrontmost, .refreshFocus])
        check(pointer.press(sample(10_060, 135, number: 2), button: 0) == .awaitingRelease)
        let (reason, click, _) = pointer.release(sample(10_080, 135, number: 2))
        check(reason == .accepted && click != nil, "click after sub-tick resume \(reason)")
        check(RecordingPause.steps(state.resume(at: 10.06), resuming: true).isEmpty,
              "a second resume emitted steps")
    }

    /// A pause with no open gesture and no paused input emits only the two
    /// boundaries; the resume adds only its two refreshes (no gap, no dialog).
    static func theHelperPausePathIsCleanWithoutGestureOrInput() {
        var state = RecordingPause()
        var pointer = RecordingPointer()
        check(toggle(&state, &pointer, at: 10.0) == [.boundary])
        let steps = toggle(&state, &pointer, at: 12.0)
        check(steps == [.boundary, .clearTargetFrontmost, .refreshFocus],
              "clean resume steps \(steps)")
    }

    /// A gesture cut at the pause plus extra input during the pause is two
    /// facts: the pause names the cut gesture once (`pause_gesture`), the
    /// resume names the ignored input (`pause_input`), and neither is
    /// repeated. A release that joins the cut gesture is not paused input.
    static func aGestureCutPlusPausedInputEmitsBothGapsOnce() {
        var state = RecordingPause()
        var pointer = RecordingPointer()
        check(pointer.press(sample(0, 135), button: 0) == .awaitingRelease)
        check(toggle(&state, &pointer, at: 10.0) == [.boundary, .gap("pause_gesture")])
        // A separate click during the pause (not the cut press's release) is
        // ordinary paused input.
        state.notePausedInput(isJoinedRelease: PausePointer.pausedNote(eventKind: .down, state: state))
        state.notePausedInput(isJoinedRelease: PausePointer.pausedNote(eventKind: .up, state: state))
        check(state.pausedInput, "a separate paused click was dropped")
        let resumed = toggle(&state, &pointer, at: 12.0)
        check(resumed == [.boundary, .gap("pause_input"), .clearTargetFrontmost, .refreshFocus],
              "gesture plus paused input resume steps \(resumed)")
        check(!state.paused && !state.pausedInput && !state.openGestureCutAtPause && !state.gestureGapEmitted,
              "pause state survived the resume")

        // The joined release alone stays one gap (the gesture gap): no input gap.
        var joined = RecordingPause()
        var joinedPointer = RecordingPointer()
        check(joinedPointer.press(sample(0, 135), button: 0) == .awaitingRelease)
        check(toggle(&joined, &joinedPointer, at: 10.0) == [.boundary, .gap("pause_gesture")])
        joined.notePausedInput(isJoinedRelease: PausePointer.pausedNote(eventKind: .up, state: joined))
        check(toggle(&joined, &joinedPointer, at: 11.0) == [.boundary, .clearTargetFrontmost, .refreshFocus],
              "a joined release was named as paused input too")
    }

    /// A gesture pause followed by a second pause with paused input: the
    /// first pause's `pause_gesture` is not carried into the second pause.
    static func aGesturePauseFollowedByAnotherPauseIsClean() {
        var state = RecordingPause()
        var pointer = RecordingPointer()
        check(pointer.press(sample(0, 135), button: 0) == .awaitingRelease)
        check(toggle(&state, &pointer, at: 10.0) == [.boundary, .gap("pause_gesture")])
        check(toggle(&state, &pointer, at: 10.5) == [.boundary, .clearTargetFrontmost, .refreshFocus])
        check(toggle(&state, &pointer, at: 11.0) == [.boundary])
        state.notePausedInput(isJoinedRelease: false)
        let resumed = toggle(&state, &pointer, at: 12.0)
        check(resumed == [.boundary, .gap("pause_input"), .clearTargetFrontmost, .refreshFocus],
              "second pause steps \(resumed)")
    }

    /// A system dialog that opens and closes entirely inside the pause is net
    /// unchanged at the resume: the pause itself never reads the dialog (the
    /// transition only cuts the chunk), so the resume reads once with
    /// `visible == reading` (both false) and PauseToggle drops the dialog step:
    /// no system_dialog event and no manual checkpoint. The paused input is
    /// still named by the pause_input gap.
    static func aDialogThatOpensAndClosesInsideThePauseIsNotReported() {
        var state = RecordingPause()
        var pointer = RecordingPointer()
        check(toggle(&state, &pointer, at: 10.0) == [.boundary])
        state.notePausedInput(isJoinedRelease: false)
        // At resume the dialog is false again, same as the last reading:
        // one read, dialogStep says none.
        let dialog = resumeDialog(visible: false, reading: false)
        check(dialog == .none, "net-unchanged dialog produced \(dialog)")
        let steps = toggle(&state, &pointer, at: 12.0, dialog: dialog)
        check(!steps.contains(.refreshSystemDialog), "net-unchanged dialog must not emit: \(steps)")
        check(steps == [.boundary, .gap("pause_input"), .clearTargetFrontmost, .refreshFocus],
              "net-unchanged dialog resume steps \(steps)")
    }

    /// A dialog whose visibility changed during the pause is reported once at
    /// the resume, after the boundary/gap and before the focus refresh. The
    /// same reading PauseToggle compared is the one refreshSystemDialog
    /// reuses, so the two cannot disagree.
    static func aDialogChangeAtResumeIsReportedOnceBeforeFocus() {
        var state = RecordingPause()
        var pointer = RecordingPointer()
        check(toggle(&state, &pointer, at: 10.0) == [.boundary])
        // Opened during the pause and still visible at resume: false → true.
        let openedDialog = resumeDialog(visible: true, reading: false)
        check(openedDialog == .refresh(visible: true), "opened dialog answer \(openedDialog)")
        let opened = toggle(&state, &pointer, at: 12.0, dialog: openedDialog)
        check(opened == [.boundary, .refreshSystemDialog, .clearTargetFrontmost, .refreshFocus],
              "opened dialog steps \(opened)")
        // Unreadable at resume (visible nil): no step; the helper cannot know a
        // change, so refreshSystemDialog emits nothing.
        var again = RecordingPause()
        var p2 = RecordingPointer()
        _ = toggle(&again, &p2, at: 20.0)
        let unknownDialog = resumeDialog(visible: nil, reading: false)
        check(unknownDialog == .none, "unreadable dialog answer \(unknownDialog)")
        let unknown = toggle(&again, &p2, at: 21.0, dialog: unknownDialog)
        check(unknown == [.boundary, .clearTargetFrontmost, .refreshFocus],
              "unreadable dialog steps \(unknown)")
        // Dialog closed while paused and gone at resume: true → false.
        var closing = RecordingPause()
        var p3 = RecordingPointer()
        _ = toggle(&closing, &p3, at: 30.0)
        let closedDialog = resumeDialog(visible: false, reading: true)
        check(closedDialog == .refresh(visible: false), "closed dialog answer \(closedDialog)")
        let closed = toggle(&closing, &p3, at: 32.0, dialog: closedDialog)
        check(closed == [.boundary, .refreshSystemDialog, .clearTargetFrontmost, .refreshFocus],
              "closed dialog steps \(closed)")
    }

    /// Replay passes no pause handler; the same decision the helper uses says
    /// the pause chord is not wanted, while a recording's handler is.
    static func replayRegistersNoPauseChord() {
        check(!SessionHotKeys.pauseWanted(hasTogglePause: false), "replay wanted the pause chord")
        check(SessionHotKeys.pauseWanted(hasTogglePause: true), "recording dropped the pause chord")
    }
}

/// The helper's own pause path, driven end to end: `Capture.togglePauseForTest`
/// (the same `togglePause` the HUD button and the pause chord call),
/// `Capture`'s paused pointer/scroll note and the emitted rows, with no
/// session, tap, run loop or panel running. The `Capture` is constructed with
/// an injected `output` sink instead of the pipe.
@MainActor
final class HelperPausePathIntegration {
    var rows: [[String: Any]] = []
    let capture: Capture

    init() {
        let box = RowBox()
        capture = Capture(app: "com.example.cuekeeper-fixture", window: 1, pid: nil, bundlePath: nil,
                          global: true, exclude: [], showIndicator: false, sound: false,
                          traceClicks: false, physicalOnly: false,
                          output: { row in box.append(row) })
        self.rows = []
        self.box = box
    }
    let box: RowBox

    func rowKinds() -> [String] {
        var out: [String] = []
        for row in box.rows {
            if row["kind"] as? String == "gap", let detail = row["detail"] as? String {
                out.append("gap:\(detail)")
            } else if let kind = row["kind"] as? String { out.append(kind) }
        }
        return out
    }

    static func run() -> Int {
        let helper = HelperPausePathIntegration()
        return helper.pauseInputResumeInput() + helper.pressThenLateRelease() + helper.cleanPause()
            + helper.unsupportedClickNamesWhereAndWhy()
    }

    /// A modifier-held press never becomes a click in the helper. Driven
    /// through the helper's real `receivePointer`, the press over a window is
    /// classified `.unsupportedClick` and the warning now carries the point,
    /// phase, scope, cause, hit window, focused owner and held flags so "why no
    /// click" is answerable from the warning alone. A plain press over the same
    /// window is still an ordinary click: nothing about the classification
    /// changed. The screen hit test is overridden so the test does not depend
    /// on what is on this machine's screen.
    func unsupportedClickNamesWhereAndWhy() -> Int {
        defer { capture.testHitWindowOverride = nil }
        // An unstarted helper drops the press without a warning.
        rowsCleanup()
        let phase = capture.receivePointerForTest(eventKind: .down, sample: sample(1, 100, number: 1),
                                                  modifiers: [.maskCommand])
        check(phase != .accepted && phase != .awaitingRelease && phase != .unsupportedClick,
              "unstarted helper classified a modified press as \(phase)")
        check(!box.rows.contains { ($0["kind"] as? String) == "warning" }, "unstarted helper warned")

        capture.startForTest(now: 10.0)
        capture.testHitWindowOverride = 4242
        rowsCleanup()
        // Hold Option so the press is not a plain click.
        let down = capture.receivePointerForTest(eventKind: .down, sample: sample(2, 100, number: 2),
                                                 modifiers: [.maskAlternate])
        check(down == .unsupportedClick, "a modified press over a window should be unsupported, got \(down)")
        check(!box.rows.contains { ($0["kind"] as? String) == "click" }, "unsupported press produced a click row")
        let warning = box.rows.first {
            ($0["kind"] as? String) == "warning" && ($0["code"] as? String) == "UNSUPPORTED_CLICK"
        }
        check(warning != nil, "no UNSUPPORTED_CLICK warning row: \(box.rows)")
        let detail = warning?["detail"] as? String ?? ""
        for field in ["point=100,165", "phase=recording", "scope=content", "cause=modifiers",
                      "hit=4242", "window=", "modifiers=alt", "app=", "focus="] {
            check(detail.contains(field), "detail lacks \(field): \(detail)")
        }
        // The release that follows the unsupported press does not become a click.
        let afterUnsupported = capture.receivePointerForTest(eventKind: .up, sample: sample(3, 100, number: 2))
        check(afterUnsupported == .unmatchedUp, "release after an unsupported press went through \(afterUnsupported)")
        // A plain press without modifiers over the same window is still a click.
        rowsCleanup()
        let plainDown = capture.receivePointerForTest(eventKind: .down, sample: sample(4, 100, number: 4))
        check(plainDown == .awaitingRelease, "a plain press over the same window should await release, got \(plainDown)")
        let plainUp = capture.receivePointerForTest(eventKind: .up, sample: sample(5, 100, number: 4))
        check(plainUp == .accepted, "plain click over the same window should be accepted, got \(plainUp)")
        check(box.rows.contains { ($0["kind"] as? String) == "click" }, "plain click was not recorded")
        return 1
    }

    /// pause → input while paused → resume → input after resume, all pointer
    /// input through the helper's real `receive(_:)`/`receivePointer` path.
    func pauseInputResumeInput() -> Int {
        capture.startForTest(now: 10.0)
        capture.togglePauseForTest(at: 10.0, dialogVisible: false)
        check(rowKinds() == ["boundary"], "pause rows \(rowKinds())")
        check(capture.testPauseState.paused, "pause did not take")
        // Click (down, up) while paused through the real receive path: both are
        // paused input, named once at the resume; no row while paused.
        rowsCleanup()
        let pausedDown = capture.receivePointerForTest(eventKind: .down, sample: sample(1, 100, number: 1))
        let pausedUp = capture.receivePointerForTest(eventKind: .up, sample: sample(2, 100, number: 1))
        check(pausedDown == .paused && pausedUp == .paused, "paused click reasons \(pausedDown) \(pausedUp)")
        check(rowKinds().isEmpty, "paused click emitted rows: \(rowKinds())")
        check(!capture.testPointer.hasOpenGesture, "paused pointer input touched the pointer state")
        // A dialog read while paused (the session timer does not ask) is
        // skipped; the resume asks once, net unchanged → no system_dialog row.
        rowsCleanup()
        capture.togglePauseForTest(at: 12.0, dialogVisible: false)
        let afterResume = rowKinds()
        check(afterResume.first == "boundary", "resume rows \(afterResume)")
        check(afterResume.dropFirst().first == "gap:pause_input",
              "paused input not named after the resume boundary: \(afterResume)")
        check(!afterResume.contains("system_dialog"), "net-unchanged dialog reported: \(afterResume)")
        check(!capture.testPauseState.paused, "resume did not take")
        // Input after the resume: a fresh press/release is accepted.
        rowsCleanup()
        let freshDown = capture.receivePointerForTest(eventKind: .down, sample: sample(3, 100, number: 3))
        check(freshDown == .awaitingRelease, "press after resume reason \(freshDown)")
        check(capture.testPointer.hasOpenGesture, "press after resume not open")
        let freshUp = capture.receivePointerForTest(eventKind: .up, sample: sample(4, 100, number: 3))
        check(freshUp == .accepted, "release after resume reason \(freshUp)")
        check(!capture.testPointer.hasOpenGesture, "release after resume did not close")
        let afterClick = rowKinds()
        check(afterClick.contains("click"), "press/release after resume did not emit a click: \(afterClick)")
        return 1
    }

    /// Press before pause, released only after resume: the pause names the
    /// gesture once, the late release goes through the helper's real
    /// `receivePointer`, is an unmatched release (dropped: no rows, no gap, no
    /// pointer change), and the resume does not repeat the gesture gap.
    func pressThenLateRelease() -> Int {
        let h = HelperPausePathIntegration()
        h.capture.startForTest(now: 10.0)
        let down = h.capture.receivePointerForTest(eventKind: .down, sample: sample(5, 100, number: 5))
        check(down == .awaitingRelease, "press before pause reason \(down)")
        check(h.capture.testPointer.hasOpenGesture, "press not open")
        h.rowsCleanup()
        h.capture.togglePauseForTest(at: 10.2, dialogVisible: false)
        check(h.rowKinds() == ["boundary", "gap:pause_gesture"], "pause rows \(h.rowKinds())")
        check(!h.capture.testPointer.hasOpenGesture, "pointer not reset at pause")
        h.rowsCleanup()
        h.capture.togglePauseForTest(at: 10.8, dialogVisible: false)
        let resume = h.rowKinds()
        check(resume.first == "boundary", "resume first \(resume)")
        check(!resume.contains("gap:pause_gesture"), "resume repeated gesture gap: \(resume)")
        check(!resume.contains("gap:pause_input"), "late release counted as paused input: \(resume)")
        // The late release arrives through receivePointer (unmatched up): it
        // emits nothing at all, including no gap and no system_dialog row.
        let before = h.box.rows.count
        let late = h.capture.receivePointerForTest(eventKind: .up, sample: sample(6, 100, number: 5))
        check(late == .unmatchedUp, "late release went through \(late), not the unmatched-up drop")
        check(h.box.rows.count == before, "late release emitted rows: \(h.rowKinds())")
        check(!h.capture.testPointer.hasOpenGesture, "late release changed pointer")
        // A later pause with no input is clean again: the late release did not
        // leave paused input behind.
        h.rowsCleanup()
        h.capture.togglePauseForTest(at: 11.0, dialogVisible: false)
        check(h.rowKinds() == ["boundary"], "pause after late release: \(h.rowKinds())")
        h.rowsCleanup()
        h.capture.togglePauseForTest(at: 11.2, dialogVisible: false)
        let secondResume = h.rowKinds()
        check(secondResume.first == "boundary" && !secondResume.contains("gap:pause_input") &&
              !secondResume.contains("gap:pause_gesture"), "second resume rows \(secondResume)")
        return 1
    }

    /// Pause with no open gesture and no paused input: only two boundaries
    /// (plus the resume's own refresh rows when focus/dialog change).
    func cleanPause() -> Int {
        let h = HelperPausePathIntegration()
        h.capture.startForTest(now: 10.0)
        h.capture.togglePauseForTest(at: 10.0, dialogVisible: false)
        h.rowsCleanup()
        h.capture.togglePauseForTest(at: 10.1, dialogVisible: false)
        let resume = h.rowKinds()
        check(resume.first == "boundary" && !resume.contains("gap:pause_gesture") &&
              !resume.contains("gap:pause_input"), "clean resume rows \(resume)")
        return 1
    }

    func rowsCleanup() {
        box.rows.removeAll()
    }

    func sample(_ ms: UInt64, _ x: CGFloat, number: Int64 = 1) -> PointerSample {
        PointerSample(timestamp: ms * 1_000_000, location: CGPoint(x: x, y: 165),
                      eventNumber: number, clickState: 1)
    }
}

final class RowBox: @unchecked Sendable {
    var rows: [[String: Any]] = []
    private let lock = NSLock()
    func append(_ row: [String: Any]) {
        lock.lock(); rows.append(row); lock.unlock()
    }
}
