import Foundation

/// The chord definitions the layout tests render. These are the exact
/// declarations in `recorder.swift` (`SessionHotkey`); the layout test script
/// compiles this file instead of `recorder.swift` because the recorder needs
/// Carbon and a screen. `no-keyboard.test.mjs` asserts that the two stay
/// identical, and the helper itself registers `SessionHotkey.pause` through
/// `RegisterEventHotKey`.
enum SessionHotkey {
    static let signature = OSType(0x43554B45) // "CUKE"
    static let stop = Chord(id: 1, keyCode: UInt32(53), modifiers: 0)
    static let pause = Chord(id: 2, keyCode: UInt32(35), modifiers: UInt32((1 << 12) | (1 << 11)))

    struct Chord {
        let id: UInt32
        let keyCode: UInt32
        let modifiers: UInt32
    }
}
