import AppKit
import CoreGraphics
import Foundation

// Physical input and the small key map the engine uses. The Node engine already
// decides headed/headless and proves the window; this layer only posts the
// events and reports whether delivery was semantic or physical.

enum Input {
    static let source = CGEventSource(stateID: .hidSystemState)

    static let keyCodes: [String: CGKeyCode] = [
        "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
        "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17,
        "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26,
        "-": 27, "8": 28, "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35,
        "return": 36, "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43,
        "/": 44, "n": 45, "m": 46, ".": 47, "tab": 48, "space": 49, "`": 50, "backspace": 51,
        "escape": 53, "left": 123, "right": 124, "down": 125, "up": 126,
        "home": 115, "end": 119, "pageup": 116, "pagedown": 121, "delete": 117,
    ]

    static func flags(_ modifiers: [String]) throws -> CGEventFlags {
        var flags: CGEventFlags = []
        for modifier in modifiers {
            switch modifier.lowercased() {
            case "meta", "cmd", "command": flags.insert(.maskCommand)
            case "ctrl", "control": flags.insert(.maskControl)
            case "alt", "option": flags.insert(.maskAlternate)
            case "shift": flags.insert(.maskShift)
            default: throw DriverError("UNSUPPORTED_MODIFIER", "unsupported modifier \(modifier)")
            }
        }
        return flags
    }

    static func press(_ combo: String, windowId: String?) throws -> [String: Any] {
        let parts = combo.lowercased().split(separator: "+").map(String.init)
        guard let key = parts.last, !key.isEmpty else {
            throw DriverError("BAD_REQUEST", "empty key combo")
        }
        guard let code = keyCodes[key] else {
            throw DriverError("UNSUPPORTED_KEY", "unsupported key \(key)")
        }
        let modifiers = Array(parts.dropLast())
        let eventFlags = try flags(modifiers)
        guard let down = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: true),
              let up = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: false) else {
            throw DriverError("INPUT_FAILED", "could not create keyboard events")
        }
        down.flags = eventFlags
        up.flags = eventFlags
        down.post(tap: .cghidEventTap)
        usleep(12_000)
        up.post(tap: .cghidEventTap)
        return ["delivery": "delivered_unverified"]
    }

    /// ASCII text as real key codes. Browser WebContent and some Electron views
    /// ignore a Unicode-only event (`virtualKey 0` + `keyboardSetUnicodeString`),
    /// but accept the same characters as ordinary key presses; native text views
    /// accept both. Non-ASCII falls back to Unicode events below.
    static let asciiKeys: [Character: (key: CGKeyCode, shift: Bool)] = {
        var map: [Character: (key: CGKeyCode, shift: Bool)] = [:]
        for (name, code) in keyCodes where name.count == 1 {
            map[Character(name)] = (code, false)
        }
        for (name, code) in keyCodes where name.count == 1 && name.first!.isLetter {
            map[Character(name.uppercased())] = (code, true)
        }
        let shifted: [Character: Character] = [
            "!": "1", "@": "2", "#": "3", "$": "4", "%": "5", "^": "6", "&": "7",
            "*": "8", "(": "9", ")": "0", "_": "-", "+": "=", "{": "[", "}": "]",
            "|": "\\", ":": ";", "\"": "'", "<": ",", ">": ".", "?": "/", "~": "`",
        ]
        for (character, base) in shifted {
            if let code = keyCodes[String(base)] { map[character] = (code, true) }
        }
        map["\n"] = (36, false)
        map["\r"] = (36, false)
        map["\t"] = (48, false)
        return map
    }()

    static func postUnicode(_ chunk: [UInt16]) throws {
        guard let down = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: true),
              let up = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: false) else {
            throw DriverError("INPUT_FAILED", "could not create text events")
        }
        down.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: chunk)
        up.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: chunk)
        down.post(tap: .cghidEventTap)
        usleep(3_000)
        up.post(tap: .cghidEventTap)
    }

    static func postKey(_ code: CGKeyCode, shift: Bool) throws {
        guard let down = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: true),
              let up = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: false) else {
            throw DriverError("INPUT_FAILED", "could not create keyboard events")
        }
        if shift {
            down.flags = .maskShift
            up.flags = .maskShift
        }
        down.post(tap: .cghidEventTap)
        usleep(6_000)
        up.post(tap: .cghidEventTap)
    }

    static func type(_ text: String) throws -> [String: Any] {
        var pending: [UInt16] = []
        func flush() throws {
            guard !pending.isEmpty else { return }
            try postUnicode(pending)
            pending.removeAll(keepingCapacity: true)
            usleep(3_000)
        }
        for character in text {
            if let stroke = asciiKeys[character] {
                try flush()
                try postKey(stroke.key, shift: stroke.shift)
            } else {
                pending.append(contentsOf: String(character).utf16)
                if pending.count >= 20 { try flush() }
            }
        }
        try flush()
        return ["delivery": "delivered_unverified"]
    }

    static func move(_ point: CGPoint) throws -> [String: Any] {
        guard let event = CGEvent(mouseEventSource: source, mouseType: .mouseMoved,
                                  mouseCursorPosition: point, mouseButton: .left) else {
            throw DriverError("INPUT_FAILED", "could not create mouse move")
        }
        event.post(tap: .cghidEventTap)
        return ["delivery": "delivered_unverified"]
    }

    static func click(_ point: CGPoint, count: Int, button: String) throws -> [String: Any] {
        let right = button.lowercased() == "right"
        let downType: CGEventType = right ? .rightMouseDown : .leftMouseDown
        let upType: CGEventType = right ? .rightMouseUp : .leftMouseUp
        let mouseButton: CGMouseButton = right ? .right : .left
        let clicks = max(1, min(3, count))
        for index in 1...clicks {
            guard let down = CGEvent(mouseEventSource: source, mouseType: downType,
                                     mouseCursorPosition: point, mouseButton: mouseButton),
                  let up = CGEvent(mouseEventSource: source, mouseType: upType,
                                   mouseCursorPosition: point, mouseButton: mouseButton) else {
                throw DriverError("INPUT_FAILED", "could not create mouse click")
            }
            down.setIntegerValueField(.mouseEventClickState, value: Int64(index))
            up.setIntegerValueField(.mouseEventClickState, value: Int64(index))
            down.post(tap: .cghidEventTap)
            usleep(18_000)
            up.post(tap: .cghidEventTap)
            if index < clicks { usleep(35_000) }
        }
        return ["delivery": "delivered_unverified"]
    }

    static func wheel(point: CGPoint, deltaX: Int, deltaY: Int) throws -> [String: Any] {
        guard let event = CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: 2,
                                  wheel1: Int32(deltaY), wheel2: Int32(deltaX), wheel3: 0) else {
            throw DriverError("INPUT_FAILED", "could not create wheel event")
        }
        event.location = point
        event.post(tap: .cghidEventTap)
        return ["delivery": "delivered_unverified"]
    }

    static func drag(from: CGPoint, to: CGPoint, durationMs: Int, button: String) throws -> [String: Any] {
        let right = button.lowercased() == "right"
        let downType: CGEventType = right ? .rightMouseDown : .leftMouseDown
        let dragType: CGEventType = right ? .rightMouseDragged : .leftMouseDragged
        let upType: CGEventType = right ? .rightMouseUp : .leftMouseUp
        let mouseButton: CGMouseButton = right ? .right : .left
        guard let down = CGEvent(mouseEventSource: source, mouseType: downType,
                                 mouseCursorPosition: from, mouseButton: mouseButton) else {
            throw DriverError("INPUT_FAILED", "could not create drag start")
        }
        down.post(tap: .cghidEventTap)
        let steps = max(2, min(120, durationMs / 12))
        for index in 1...steps {
            let fraction = Double(index) / Double(steps)
            let point = CGPoint(x: from.x + (to.x - from.x) * fraction,
                                y: from.y + (to.y - from.y) * fraction)
            guard let dragged = CGEvent(mouseEventSource: source, mouseType: dragType,
                                        mouseCursorPosition: point, mouseButton: mouseButton) else {
                throw DriverError("INPUT_FAILED", "could not create drag move")
            }
            dragged.post(tap: .cghidEventTap)
            usleep(UInt32(max(1, durationMs / steps)) * 1000)
        }
        guard let up = CGEvent(mouseEventSource: source, mouseType: upType,
                               mouseCursorPosition: to, mouseButton: mouseButton) else {
            throw DriverError("INPUT_FAILED", "could not create drag end")
        }
        up.post(tap: .cghidEventTap)
        return ["delivery": "delivered_unverified"]
    }
}
