import Foundation

@main
struct RecordingPauseTests {
    static func main() {
        aPauseOverASettledPointerOnlyCutsTheChunk()
        aPressOpenAtThePauseIsCutAndNamedAsAGestureGap()
        aClickAcrossThePauseIsNotPausedInput()
        inputWhilePausedIsNamedAtTheResume()
        aResumeInsideTheTickStillEmitsItsOwnBoundary()
        theClockFreezesWhilePausedAndTheResumeCarriesTheInputsOwnTime()
        aResumeBeforeAnyPauseOrASecondPauseIsSilent()
        aResumeRefreshesDialogAndFocusAfterItsOwnEvents()
        print("Recording pause: 8/8 passed")
    }

    static func check(_ condition: Bool, _ message: @autoclosure () -> String = "assertion failed") {
        precondition(condition, message())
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
    /// pause emits a `pause_gesture` gap, and the resume names the same cut
    /// rather than calling the release ordinary paused input.
    static func aPressOpenAtThePauseIsCutAndNamedAsAGestureGap() {
        var pause = RecordingPause()
        let stopped = pause.pause(at: 10.0, hasOpenGesture: true)
        check(emissions(stopped) == [.boundary, .gap("pause_gesture")], "pause emitted \(emissions(stopped))")
        // The release arrives while paused and joins the press the pause cut.
        pause.notePausedInput(isJoinedRelease: true)
        let resumed = pause.resume(at: 11.0)
        check(emissions(resumed) == [.boundary, .gap("pause_gesture")], "resume emitted \(emissions(resumed))")
        check(!pause.openGestureCutAtPause, "the cut gesture outlived the pause")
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
        check(emissions(resumed) == [.boundary, .gap("pause_gesture")], "resume emitted \(emissions(resumed))")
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
              [.boundary, .gap("pause_gesture"), .refreshSystemDialog, .clearTargetFrontmost, .refreshFocus],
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
}
