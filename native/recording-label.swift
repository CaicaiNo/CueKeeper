import Foundation

/// The recording HUD's wording, kept apart from AppKit so it can be asserted
/// offline. The HUD is only created at the helper's ready moment, so its first
/// frame already says "录制" and the tap warm-up never has a label of its own.
enum IndicatorLabel {
    enum Mode {
        case recording
        case replay
    }

    /// The plate now draws pause/stop as icon buttons, so the text is only the
    /// short state and the clock. Keeping the label compact is what lets the
    /// controls fit without turning the HUD into a row of words.
    static func text(mode: Mode, elapsed: Int, paused: Bool, starting: Bool) -> String {
        let seconds = max(0, elapsed)
        let time = String(format: "%02d:%02d", seconds / 60, seconds % 60)
        switch mode {
        case .replay:
            return "回放  \(time)"
        case .recording:
            return "\(paused ? "暂停" : "录制")  \(time)"
        }
    }
}
