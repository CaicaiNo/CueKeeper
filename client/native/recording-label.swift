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

/// The pause chord as the HUD draws it, rendered from the chord the helper
/// registers. Carbon's modifier masks are spelled as the documented bit
/// values (controlKey is 1 << 12, optionKey 1 << 11) so the test scripts that
/// compile this file without `recorder.swift` still see the real chord.
enum SessionHotkeyShortcut {
    static let controlMask: UInt32 = 1 << 12
    static let optionMask: UInt32 = 1 << 11
    static let shiftMask: UInt32 = 1 << 9
    static let commandMask: UInt32 = 1 << 8

    static var text: String {
        describe(SessionHotkey.pause)
    }

    /// ⌃⌥⇧⌘ in the order macOS writes modifiers, then the key's name.
    static func describe(_ chord: SessionHotkey.Chord) -> String {
        var label = ""
        if chord.modifiers & controlMask != 0 { label += "⌃" }
        if chord.modifiers & optionMask != 0 { label += "⌥" }
        if chord.modifiers & shiftMask != 0 { label += "⇧" }
        if chord.modifiers & commandMask != 0 { label += "⌘" }
        return label + keyName(chord.keyCode)
    }

    /// Names for the key codes a pause chord is likely to use, by Carbon
    /// virtual key code (kVK_ANSI_A = 0 … kVK_ANSI_P = 35). Anything else
    /// shows its key code so a custom chord still reads differently from the
    /// default.
    private static let ansiNames: [Int: String] = [
        0: "A", 1: "S", 2: "D", 3: "F", 4: "H", 5: "G", 6: "Z", 7: "X", 8: "C", 9: "V",
        11: "B", 12: "Q", 13: "W", 14: "E", 15: "R", 16: "Y", 17: "T",
        18: "1", 19: "2", 20: "3", 21: "4", 23: "6", 22: "5", 26: "9", 25: "7", 28: "8", 29: "0",
        30: "]", 31: "O", 32: "U", 33: "[", 34: "I", 35: "P", 36: "↩", 37: "L", 38: "J", 39: "'",
        40: "K", 41: ";", 42: "\\", 43: ",", 44: "/", 45: "N", 46: "M", 47: ".",
        48: "⇥", 49: "Space", 51: "⌫", 53: "⎋",
        96: "F5", 97: "F6", 98: "F7", 99: "F3", 100: "F8", 101: "F9", 103: "F11",
        109: "F10", 111: "F12", 118: "F4", 120: "F2", 122: "F1",
        123: "←", 124: "→", 125: "↓", 126: "↑",
    ]

    static func keyName(_ keyCode: UInt32) -> String {
        ansiNames[Int(keyCode)] ?? "Key\(keyCode)"
    }
}
