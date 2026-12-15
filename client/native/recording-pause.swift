import Foundation

/// The boundary a pause and its resume leave in the capture stream.
///
/// Pause is a session control, not a silent filter. Every transition emits
/// what it does to the stream at the moment of the transition — never queued
/// behind the next pointer, hover or wheel event — so a resume inside the
/// 250 ms session tick still begins with its own boundary and the first event
/// after it is judged against the state refreshed at the resume:
///
/// * A `boundary` closes the chunk before the transition and opens the one
///   after it. It is the same event the helper already emits when input leaves
///   the recorded scope, so an old engine that does not know gaps still sees a
///   clean cut.
/// * A paused interval that held input carries a `CAPTURE_GAP` right after its
///   boundary, stamped with the active time of the transition that saw the
///   input:
///   - Pausing with a press or drag still open cuts the gesture short: its
///     release, whether it arrives while paused or after the resume, is lost
///     with the paused input. The pause emits one `pause_gesture` gap and
///     records that it did (`gestureGapEmitted`); the resume never emits a
///     second `pause_gesture` for the same cut. A pause over a settled pointer
///     emits no gap by itself.
///   - Input that arrives while paused (a click, scroll, a hover sample, a new
///     press) is ignored; the resume emits a `pause_input` gap right after its
///     boundary. When the pause already opened a `pause_gesture` gap and more
///     input arrived while paused, the resume emits `pause_input` too: the
///     gesture gap names the cut press/drag, the input gap names the other
///     input that was ignored, and they are separate facts. A release that
///     joins the press from before the pause is that one click pressed across
///     the pause, not paused input: the engine sees its press `t` and its
///     `seen`, apart, and the pause already named the gesture it cut. A late
///     release after the resume is the same joined release: the helper resets
///     the pointer at the pause, so it reaches the engine as an unmatched
///     release that is dropped, and the resume adds no gap because the pause
///     already named that gesture.
///   - System-dialog state is read once at the resume (`system_dialog` when the
///     visibility changed). A dialog that opened and closed entirely during the
///     pause has the same visibility before and after it, so no `system_dialog`
///     event is emitted and no manual checkpoint is added; the `pause_input`
///     gap still records that input arrived while paused. This is the documented
///     degradation: only a net dialog change at the resume is reported.
///
/// The gap is stamped when it is emitted, on the active clock: a
/// `pause_gesture` gap at the pause (the active time of the pause, where the
/// open gesture was cut), and a `pause_input` gap at the resume, where the
/// paused time has been removed from the clock so the resume continues from
/// the same active time the pause began at. Events before and after the pause
/// use `RecordingClock.activeMs`, so the timeline stays contiguous.
struct RecordingPause: Equatable {
    var pausedAt: TimeInterval?
    var totalPaused: TimeInterval = 0
    /// A press or drag was still open when the pause began.
    private(set) var openGestureCutAtPause = false
    /// The current pause already emitted the `pause_gesture` gap for the
    /// gesture it cut; the resume must not emit it again.
    private(set) var gestureGapEmitted = false
    /// Ordinary pointer/drag/scroll/hover input arrived while paused.
    private(set) var pausedInput = false

    var paused: Bool { pausedAt != nil }

    init(pausedAt: TimeInterval? = nil, totalPaused: TimeInterval = 0) {
        self.pausedAt = pausedAt
        self.totalPaused = totalPaused
    }

    /// What one transition puts in the stream, in order. `gap` is the detail
    /// of the `CAPTURE_GAP` emitted after the boundary, or nil when the
    /// transition cut nothing short.
    struct Transition: Equatable {
        let boundary: Bool
        let gap: String?
    }

    /// One line the transition emits. The helper turns each case into the JSON
    /// row of the same name (`boundary` is `{"kind":"boundary"}`, `gap` is
    /// `emitGap("CAPTURE_GAP", detail:)`); tests assert this list in order.
    enum Emission: Equatable {
        case boundary
        case gap(String)
    }

    static func emissions(_ transition: Transition) -> [Emission] {
        guard transition.boundary else { return [] }
        if let gap = transition.gap { return [.boundary, .gap(gap)] }
        return [.boundary]
    }

    /// What the helper does, in order, for one transition as a whole. A pause
    /// only cuts the chunk and notes whether a gesture was open. A resume
    /// emits its boundary and gap, then makes the system-dialog read the pause
    /// skipped, drops the stale `targetIsFrontmost`, and refreshes the focus
    /// (which proves it again when it can) — the pause skipped both, so the
    /// resume cannot let the first event after it be judged on state the pause
    /// left behind. The system-dialog read is a `system_dialog` event only when
    /// the dialog's visibility at the resume differs from what the stream last
    /// saw: a dialog that opened and closed inside the pause is not reported
    /// (the `pause_input` gap still names that input).
    enum Step: Equatable {
        case boundary
        case gap(String)
        case refreshSystemDialog
        case refreshFocus
        case clearTargetFrontmost
    }

    static func steps(_ transition: Transition, resuming: Bool) -> [Step] {
        var steps: [Step] = []
        for emission in emissions(transition) {
            switch emission {
            case .boundary: steps.append(.boundary)
            case .gap(let detail): steps.append(.gap(detail))
            }
        }
        guard resuming, transition.boundary else { return steps }
        steps.append(.refreshSystemDialog)
        steps.append(.clearTargetFrontmost)
        steps.append(.refreshFocus)
        return steps
    }

    struct Sample: Equatable {
        let activeMs: Int
        let pausedMs: Int
        let paused: Bool
    }

    /// Pauses the recording at `now`. `hasOpenGesture` says whether a press or
    /// drag was still waiting for its release.
    mutating func pause(at now: TimeInterval, hasOpenGesture: Bool) -> Transition {
        guard pausedAt == nil else { return Transition(boundary: false, gap: nil) }
        pausedAt = now
        openGestureCutAtPause = hasOpenGesture
        gestureGapEmitted = hasOpenGesture
        pausedInput = false
        return Transition(boundary: true, gap: hasOpenGesture ? "pause_gesture" : nil)
    }

    /// Resumes the recording at `now`; the boundary closes the chunk before the
    /// resume first. A `pause_input` gap follows when input arrived while
    /// paused (even if the pause already emitted a `pause_gesture` for the
    /// cut gesture); `pause_gesture` is never emitted again.
    mutating func resume(at now: TimeInterval) -> Transition {
        guard let pausedAt else { return Transition(boundary: false, gap: nil) }
        totalPaused += max(0, now - pausedAt)
        self.pausedAt = nil
        let input = pausedInput
        openGestureCutAtPause = false
        gestureGapEmitted = false
        pausedInput = false
        // The pause already named the gesture it cut; a resume never repeats
        // that gap. Paused input is named here even when a gesture gap was
        // emitted at the pause: the two gaps name different input.
        if input { return Transition(boundary: true, gap: "pause_input") }
        return Transition(boundary: true, gap: nil)
    }

    /// One pointer, drag, scroll or hover event arrived while paused. A release
    /// that joined a press from before the pause is only the gesture the pause
    /// already named; anything else is input the pause ignored.
    mutating func notePausedInput(isJoinedRelease: Bool) {
        guard pausedAt != nil, !isJoinedRelease else { return }
        pausedInput = true
    }

    /// The recording's active clock at `now`. Both values are milliseconds.
    func sample(now: TimeInterval, started: TimeInterval) -> Sample {
        let active = RecordingClock.activeMs(now: now, started: started,
                                             pausedAt: pausedAt, totalPaused: totalPaused)
        let pausedMs = RecordingClock.pausedMs(now: now, started: started,
                                               pausedAt: pausedAt, totalPaused: totalPaused)
        return Sample(activeMs: active, pausedMs: pausedMs, paused: pausedAt != nil)
    }
}
