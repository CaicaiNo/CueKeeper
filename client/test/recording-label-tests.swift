import Foundation

@main
struct RecordingLabelTests {
    static func main() {
        aRecordingNeverAdvertisesAWarmUp()
        aRecordingShowsACompactClock()
        aPauseRelabelsTheSameRecording()
        aReplayKeepsItsOwnWording()
        secondMarksAreNotRoundedUp()
        theControlsAreIconsNotText()
        print("Recording label: 6/6 passed")
    }

    /// The HUD only exists once capture began, so a freshly started plate must
    /// already say "录制". "录制就绪" was the old warm-up label and may not
    /// come back through any input, including the starting flag.
    static func aRecordingNeverAdvertisesAWarmUp() {
        for starting in [true, false] {
            let text = IndicatorLabel.text(mode: .recording, elapsed: 0, paused: false, starting: starting)
            precondition(!text.contains("就绪"), "starting=\(starting) still says \(text)")
            precondition(!text.contains("准备"), "starting=\(starting) still says \(text)")
            precondition(text.hasPrefix("录制  00:00"), "starting=\(starting) says \(text)")
        }
    }

    /// The label names the state and the clock; pause and stop live in the icon
    /// buttons, so no shortcut copy competes with the elapsed time.
    static func aRecordingShowsACompactClock() {
        let text = IndicatorLabel.text(mode: .recording, elapsed: 83, paused: false, starting: false)
        precondition(text == "录制  01:23", "elapsed 83 s reads \(text)")
        precondition(!text.contains("⌃"), "shortcut text leaked into the plate: \(text)")
    }

    /// A pause keeps the elapsed clock frozen and changes only the short state.
    static func aPauseRelabelsTheSameRecording() {
        let text = IndicatorLabel.text(mode: .recording, elapsed: 5, paused: true, starting: false)
        precondition(text == "暂停  00:05", "paused reads \(text)")
    }

    /// Replay keeps its own wording and must not inherit recording copy.
    static func aReplayKeepsItsOwnWording() {
        for elapsed in [0, 61] {
            let text = IndicatorLabel.text(mode: .replay, elapsed: elapsed, paused: false, starting: true)
            precondition(text.hasPrefix("回放  "), "replay reads \(text)")
            precondition(!text.contains("暂停") && !text.contains("录制"), "replay reads \(text)")
        }
        let text = IndicatorLabel.text(mode: .replay, elapsed: 61, paused: false, starting: false)
        precondition(text == "回放  01:01", "replay reads \(text)")
    }

    /// A negative or partial second is floored, never rendered as a fraction
    /// or counted up: the clock may only report whole elapsed seconds.
    static func secondMarksAreNotRoundedUp() {
        let negative = IndicatorLabel.text(mode: .recording, elapsed: -2, paused: false, starting: false)
        precondition(negative.hasPrefix("录制  00:00"), "negative elapsed reads \(negative)")
        let partial = IndicatorLabel.text(mode: .recording, elapsed: 1, paused: false, starting: false)
        precondition(partial.hasPrefix("录制  00:01"), "one second reads \(partial)")
    }

    /// Hotkey wording belongs to the buttons' tooltips, not the plate.
    static func theControlsAreIconsNotText() {
        for mode in [IndicatorLabel.Mode.recording, .replay] {
            let text = IndicatorLabel.text(mode: mode, elapsed: 12, paused: false, starting: false)
            for word in ["暂停", "继续", "停止", "取消", "⌃⌥"] {
                precondition(!text.contains(word), "\(mode) still carries \(word): \(text)")
            }
        }
    }
}
