import AppKit
import CoreGraphics
import QuartzCore

/// Places the HUD's status dot and its text as one group inside the plate.
/// Kept as plain functions with no side effects so the offline tests compile
/// this file directly and assert the same placement the panel uses.
///
/// The rule is: the dot and the text are one piece. Their combined width is
/// centred on the plate, the gap between them is fixed, and both are centred
/// vertically on the plate's midline.
enum IndicatorLayout {
    struct Frames: Equatable {
        let dot: CGRect
        let label: CGRect
    }

    /// Diameter of the status dot.
    static let dotSize: CGFloat = 8
    /// Space between the dot and the text.
    static let gap: CGFloat = 7
    /// Smallest distance the group keeps from the plate's left/right edge.
    static let padding: CGFloat = 8
    static let font = NSFont.monospacedDigitSystemFont(ofSize: 13, weight: .semibold)

    /// The label the panel draws, created here so the panel and the offline
    /// tests measure one identically configured control instead of drifting.
    static func makeLabel() -> NSTextField {
        let label = NSTextField(labelWithString: "")
        label.font = font
        label.alignment = .left
        label.lineBreakMode = .byClipping
        return label
    }

    /// The size the label really needs. Measuring the bare string under-reports
    /// by the cell's horizontal insets — 251.9 pt against the 256 pt the full
    /// recording line needs — which clipped the right edge of the final glyph.
    /// Ask the control itself instead.
    static func textSize(for label: NSTextField) -> CGSize {
        let size = label.fittingSize
        return CGSize(width: ceil(size.width), height: ceil(size.height))
    }

    /// Frames are returned in the same coordinate space as `hud`.
    ///
    /// A text wider than the plate can hold is clamped to the remaining space
    /// instead of overlapping the dot or leaving the plate; when the plate is
    /// too narrow even for the dot and the gap, the gap gives way first, so
    /// every frame still starts and ends inside the plate.
    static func frames(hud: CGRect,
                       text: CGSize,
                       dotSize: CGFloat = IndicatorLayout.dotSize,
                       gap: CGFloat = IndicatorLayout.gap,
                       padding: CGFloat = IndicatorLayout.padding) -> Frames {
        let available = max(0, hud.width - 2 * padding)
        let dotWidth = max(0, min(dotSize, available))
        let spacing = max(0, min(gap, available - dotWidth))
        let textWidth = max(0, min(text.width, available - dotWidth - spacing))
        let textHeight = max(0, text.height)
        let groupWidth = dotWidth + spacing + textWidth
        let groupMinX = hud.minX + (hud.width - groupWidth) / 2
        let midY = hud.midY

        return Frames(
            dot: CGRect(x: groupMinX, y: midY - dotWidth / 2, width: dotWidth, height: dotWidth),
            label: CGRect(x: groupMinX + dotWidth + spacing, y: midY - textHeight / 2,
                          width: textWidth, height: textHeight)
        )
    }
}

/// Placement of the clickable controls in the plate's right-hand corner.
///
/// The pause and stop buttons sit side by side on one row with a fixed gap.
/// Every button has a shortcut hint directly underneath it, so the two icons
/// share one centre line: they are the row, not two separate toggles. The row
/// and the hint row are centred vertically on the plate together, which is
/// what keeps the earlier layout from drifting: both icons were once drawn in
/// boxes that started at the same y while the stop icon was placed lower and
/// the pause icon had no hint of its own.
///
/// Kept as plain functions like `IndicatorLayout` so the offline tests compile
/// this file directly and assert the same frames the panel uses.
enum IndicatorControlsLayout {
    struct Frames: Equatable {
        let pause: CGRect?
        let pauseHint: CGRect?
        let stop: CGRect
        let stopHint: CGRect
    }

    /// Edge length of one icon button.
    static let buttonSize: CGFloat = 24
    /// Distance between the two icon buttons.
    static let gap: CGFloat = 6
    /// Distance between the button row and the hint row beneath it.
    static let hintGap: CGFloat = 2
    /// Height of one hint label.
    static let hintHeight: CGFloat = 9
    /// The control strip's distance from the plate's trailing edge.
    static let trailingPadding: CGFloat = 8
    /// Total height of a button plus its hint and the gap between them.
    static let rowHeight: CGFloat = buttonSize + hintGap + hintHeight
    static let hintFont = NSFont.monospacedSystemFont(ofSize: 8, weight: .medium)

    /// Width of the strip itself: two buttons plus the gap for a recording,
    /// one button for replay.
    static func width(recording: Bool) -> CGFloat {
        recording ? 2 * buttonSize + gap : buttonSize
    }

    /// The chord each control answers to, as drawn under its button. The pause
    /// hint names the same chord the helper registers: `SessionHotkeyShortcut.text`
    /// (in `recording-label.swift`) renders `SessionHotkey.pause` from
    /// `recorder.swift`, so the hint and the hot key cannot drift.
    static let pauseChord: String = SessionHotkeyShortcut.text
    static let stopChord = "esc"

    static func makeHintLabel() -> NSTextField {
        let label = NSTextField(labelWithString: "")
        label.font = hintFont
        label.textColor = NSColor.white.withAlphaComponent(0.62)
        label.alignment = .center
        label.lineBreakMode = .byClipping
        return label
    }

    /// Frames are in plate coordinates, in the same top-down space as `plate`.
    ///
    /// The strip is the plate's trailing corner, inset by `trailingPadding`.
    /// The button row is centred vertically together with the hint row inside
    /// the plate: the pair spans `rowHeight`, so its top sits at plate centre
    /// minus half that height. Both buttons and both hints share the same top
    /// line, so neither icon can look more pressed or more raised than the
    /// other.
    static func frames(plate: CGRect, recording: Bool) -> Frames {
        let totalHeight = rowHeight
        let top = plate.midY - totalHeight / 2
        let buttonY = top
        let hintY = top + buttonSize + hintGap
        let stripWidth = width(recording: recording)
        let trailing = plate.maxX - trailingPadding - stripWidth
        func frame(_ x: CGFloat, _ y: CGFloat) -> CGRect {
            CGRect(x: x, y: y, width: buttonSize, height: buttonSize)
        }
        func hint(_ x: CGFloat, _ y: CGFloat) -> CGRect {
            CGRect(x: x, y: y, width: buttonSize, height: hintHeight)
        }
        let stopX = recording ? trailing + buttonSize + gap : trailing
        return Frames(
            pause: recording ? frame(trailing, buttonY) : nil,
            pauseHint: recording ? hint(trailing, hintY) : nil,
            stop: frame(stopX, buttonY),
            stopHint: hint(stopX, hintY)
        )
    }

    /// Where the control strip's own window sits in the parent window, and the
    /// frames of the views it draws, in the strip window's AppKit (bottom-up)
    /// coordinates. The panel and the offline tests share this one calculation.
    struct Placement: Equatable {
        /// The strip's frame in the plate window's coordinates (the same
        /// top-down space as `plate`, which IndicatorPanel passes as the
        /// plate's frame inside the parent window's content view).
        let window: CGRect
        let pause: CGRect?
        let pauseHint: CGRect?
        let stop: CGRect
        let stopHint: CGRect
    }

    /// Translates the plate-coordinate frames into the strip window.
    ///
    /// The strip's window has the plate window as its parent (in plate
    /// coordinates the plate is `plate(minX:minY:)` inside the parent's
    /// content view), and the strip is the union of everything it draws:
    /// `stripLeft` is the leftmost button (the pause button in recording, the
    /// stop button in replay), `stripTop` the top of the button row. The
    /// views live in the strip window, whose origin is its bottom-left corner
    /// with y running up, so a frame's top-down offset from the strip's top
    /// becomes `rowHeight - offset - height`.
    static func placement(plate: CGRect, recording: Bool) -> Placement {
        let frames = frames(plate: plate, recording: recording)
        let stripLeft = min(frames.pause?.minX ?? frames.stop.minX, frames.stop.minX)
        let stripTop = frames.stop.minY
        let stripWidth = width(recording: recording)
        let window = CGRect(x: stripLeft, y: stripTop, width: stripWidth, height: rowHeight)
        func viewFrame(_ rect: CGRect) -> CGRect {
            let yInStrip = rect.minY - stripTop
            return CGRect(x: rect.minX - stripLeft,
                          y: rowHeight - yInStrip - rect.height,
                          width: rect.width, height: rect.height)
        }
        return Placement(
            window: window,
            pause: frames.pause.map(viewFrame),
            pauseHint: frames.pauseHint.map(viewFrame),
            stop: viewFrame(frames.stop),
            stopHint: viewFrame(frames.stopHint)
        )
    }
}

@MainActor
final class RecordingIndicator {
    enum Visibility {
        case waiting(String)
        case confirmed([String: Any])
    }

    enum Mode {
        case recording
        case replay
    }

    private let mode: Mode
    private var panel: IndicatorPanel?
    private var displayID = CGMainDisplayID()
    /// The plate's icon buttons call back into the recorder/replay helper.
    var onPause: (() -> Void)?
    var onStop: (() -> Void)?

    init(mode: Mode = .recording) {
        self.mode = mode
    }

    func show() -> String? {
        hide()
        displayID = CGMainDisplayID()
        let key = NSDeviceDescriptionKey("NSScreenNumber")
        guard let screen = NSScreen.screens.first(where: {
            ($0.deviceDescription[key] as? NSNumber)?.uint32Value == displayID
        }) else { return "Primary display is unavailable to AppKit" }
        guard let panel = IndicatorPanel(screen: screen, mode: mode,
                                         onPause: onPause, onStop: onStop) else {
            return "AppKit did not create the indicator backing layer"
        }
        self.panel = panel
        // `show()` only runs at the helper's ready moment, so the very first
        // frame already reads as a running capture rather than a warm-up.
        panel.update(text: IndicatorLabel.text(mode: indicatorLabelMode, elapsed: 0,
                                               paused: false, starting: false),
                     paused: false)
        panel.orderFrontRegardless()
        panel.showControls()
        panel.displayIfNeeded()
        CATransaction.flush()
        return nil
    }

    func visibility() -> Visibility {
        guard let panel else { return .waiting("Primary panel was not created") }
        guard panel.isVisible, panel.windowNumber > 0 else { return .waiting("AppKit did not order the primary panel") }
        guard let windows = CGWindowListCopyWindowInfo(.optionOnScreenOnly, kCGNullWindowID) as? [[String: Any]] else {
            return .waiting("Window Server did not return on-screen windows")
        }
        let pid = ProcessInfo.processInfo.processIdentifier
        guard let info = windows.first(where: {
            ($0[kCGWindowNumber as String] as? NSNumber)?.intValue == panel.windowNumber &&
            ($0[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid
        }) else { return .waiting("Primary panel is missing from the Window Server on-screen list") }
        guard let level = (info[kCGWindowLayer as String] as? NSNumber)?.intValue,
              level >= NSWindow.Level.statusBar.rawValue else {
            return .waiting("Primary panel layer is below the status bar level")
        }
        guard let rawBounds = info[kCGWindowBounds as String] as? NSDictionary,
              let bounds = CGRect(dictionaryRepresentation: rawBounds as CFDictionary) else {
            return .waiting("Window Server did not return primary panel bounds")
        }
        let expected = CGDisplayBounds(displayID)
        let frame = [bounds.minX, bounds.minY, bounds.width, bounds.height]
        let screen = [expected.minX, expected.minY, expected.width, expected.height]
        guard zip(frame, screen).allSatisfy({ abs($0.0 - $0.1) <= 1 }) else {
            return .waiting("Primary panel bounds \(frame) do not match display bounds \(screen)")
        }
        return .confirmed(["window": panel.windowNumber, "display": displayID, "level": level, "bounds": frame])
    }

    /// `starting` is still accepted from the recorder but no longer changes the
    /// plate: a capture looks the same at 00:00 and at 00:05. Only the wording
    /// carries the state, and a pause dims the dot.
    func update(elapsed: Int, paused: Bool, starting: Bool) {
        panel?.update(text: IndicatorLabel.text(mode: indicatorLabelMode, elapsed: elapsed,
                                                paused: paused, starting: starting),
                      paused: paused)
    }

    private var indicatorLabelMode: IndicatorLabel.Mode {
        mode == .replay ? .replay : .recording
    }

    func covers(_ point: NSPoint) -> Bool {
        panel?.covers(point) == true
    }

    func hide() {
        panel?.hide()
        panel = nil
    }
}

@MainActor
private final class IndicatorPanel: NSPanel {
    private static let recordingAccent = NSColor(srgbRed: 1, green: 0.24, blue: 0.34, alpha: 1)
    private static let replayAccent = NSColor(srgbRed: 0.24, green: 0.62, blue: 1, alpha: 1)
    /// The one plate both modes use. Recording and replay differ only in the
    /// accent colour, never in the plate, so nothing changes mid-recording.
    private static let plateColor = NSColor(white: 0.08, alpha: 0.98)
    private let accent: NSColor
    private let mode: RecordingIndicator.Mode
    /// The glow reaches this far inside the screen edge. Static, gradient-only.
    private let glowWidth: CGFloat = 48
    private let hud: NSRect
    private let label = IndicatorLayout.makeLabel()
    private var glow: [CAGradientLayer] = []
    private let badge = CALayer()
    private let dot = CALayer()
    private var controls: IndicatorControlPanel?

    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }

    init?(screen: NSScreen, mode: RecordingIndicator.Mode,
          onPause: (() -> Void)?, onStop: (() -> Void)?) {
        self.mode = mode
        self.accent = mode == .replay ? Self.replayAccent : Self.recordingAccent
        let frame = screen.frame
        let size = frame.size
        let hudWidth = min(240, size.width - 20)
        hud = NSRect(x: (size.width - hudWidth) / 2, y: screen.visibleFrame.maxY - frame.minY - 56,
                     width: hudWidth, height: 44)
        super.init(contentRect: frame, styleMask: [.borderless, .nonactivatingPanel],
                   backing: .buffered, defer: false)
        isOpaque = false
        backgroundColor = .clear
        hasShadow = false
        hidesOnDeactivate = false
        ignoresMouseEvents = true
        // A remote desktop (ToDesk, Screen Sharing) hands the operator a screen
        // capture, so a window excluded from capture is invisible there while the
        // recording keeps running. CueKeeper records accessibility events, never
        // pixels, so staying capturable cannot leak the indicator into a flow.
        // CUEKEEPER_INDICATOR_HIDDEN=1 restores the old exclusion for a clean demo.
        sharingType = ProcessInfo.processInfo.environment["CUEKEEPER_INDICATOR_HIDDEN"] == "1"
            ? .none : .readOnly
        level = .statusBar
        collectionBehavior = [.ignoresCycle]
        setFrame(frame, display: false)

        let view = NSView(frame: NSRect(origin: .zero, size: size))
        contentView = view
        view.wantsLayer = true
        guard let backing = view.layer else { return nil }

        // A static edge gradient replaces the old solid border. It is twice the
        // old particle spread and fades inward, so no animation is needed.
        glow = Self.edgeGlow(accent: accent, size: size, width: glowWidth)
        for layer in glow { backing.addSublayer(layer) }

        badge.frame = hud
        badge.cornerRadius = 12
        badge.borderWidth = 1
        badge.borderColor = accent.cgColor
        badge.backgroundColor = Self.plateColor.cgColor
        dot.cornerRadius = IndicatorLayout.dotSize / 2
        dot.backgroundColor = accent.cgColor
        badge.addSublayer(dot)
        backing.addSublayer(badge)

        label.textColor = mode == .replay ? accent : .white
        let shadow = NSShadow()
        shadow.shadowColor = NSColor.black.withAlphaComponent(0.55)
        shadow.shadowBlurRadius = 3
        shadow.shadowOffset = NSSize(width: 0, height: -1)
        label.shadow = shadow
        // The label is sized to its text and placed as half of one dot+text
        // group: the group is centred on the plate, not the text on what is
        // left of the plate after the dot.
        view.addSubview(label)
        layout()

        // The plate stays a mouse-transparent full-screen glow; only this small
        // child window over the plate accepts clicks. That keeps the rest of the
        // desktop clickable while the pause/stop icons remain real buttons. Its
        // frame is the button+hint column itself, so the control strip can sit
        // wherever `IndicatorControlsLayout` puts it and the icons and hints
        // share one placement rule.
        let recording = mode == .recording
        // The plate sits at `hud` in the screen-filling parent window, whose
        // origin is `frame`'s; the strip's window is placed at the same
        // translation of its plate-coordinate frame.
        let placement = IndicatorControlsLayout.placement(
            plate: CGRect(x: hud.minX, y: hud.minY, width: hud.width, height: hud.height),
            recording: recording)
        let controlsFrame = NSRect(x: frame.minX + placement.window.minX,
                                   y: frame.minY + placement.window.minY,
                                   width: placement.window.width,
                                   height: placement.window.height)
        controls = IndicatorControlPanel(mode: mode, accent: accent, frame: controlsFrame,
                                         placement: placement,
                                         onPause: onPause, onStop: onStop)
    }

    func showControls() {
        guard let controls else { return }
        addChildWindow(controls, ordered: .above)
        controls.orderFrontRegardless()
    }

    func hide() {
        controls?.orderOut(nil)
        orderOut(nil)
    }

    private static func edgeGlow(accent: NSColor, size: CGSize, width: CGFloat) -> [CAGradientLayer] {
        let edge = accent.withAlphaComponent(0.62).cgColor
        let mid = accent.withAlphaComponent(0.16).cgColor
        let clear = accent.withAlphaComponent(0).cgColor
        func strip(_ frame: CGRect, _ start: CGPoint, _ end: CGPoint) -> CAGradientLayer {
            let layer = CAGradientLayer()
            layer.frame = frame
            layer.colors = [edge, mid, clear]
            layer.locations = [0, 0.4, 1]
            layer.startPoint = start
            layer.endPoint = end
            return layer
        }
        return [
            strip(CGRect(x: 0, y: size.height - width, width: size.width, height: width),
                  CGPoint(x: 0.5, y: 1), CGPoint(x: 0.5, y: 0)),
            strip(CGRect(x: 0, y: 0, width: size.width, height: width),
                  CGPoint(x: 0.5, y: 0), CGPoint(x: 0.5, y: 1)),
            strip(CGRect(x: 0, y: 0, width: width, height: size.height),
                  CGPoint(x: 0, y: 0.5), CGPoint(x: 1, y: 0.5)),
            strip(CGRect(x: size.width - width, y: 0, width: width, height: size.height),
                  CGPoint(x: 1, y: 0.5), CGPoint(x: 0, y: 0.5)),
        ]
    }

    /// Sizes the label from the control's own fitting size and places the
    /// dot+text group in the plate. Only a wording change (running → paused)
    /// can move the group; the clock uses monospaced digits, so tick by tick
    /// the frames stay identical.
    private func layout() {
        let frames = IndicatorLayout.frames(
            hud: CGRect(origin: .zero, size: hud.size),
            text: IndicatorLayout.textSize(for: label))
        dot.frame = frames.dot
        dot.cornerRadius = frames.dot.width / 2
        label.frame = frames.label.offsetBy(dx: hud.minX, dy: hud.minY)
    }

    func update(text: String, paused: Bool) {
        if label.stringValue != text {
            label.stringValue = text
            layout()
        }
        controls?.update(paused: paused)
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        // The plate is fixed for the whole session in both modes. A pause
        // dims the dot and the edge glow; it never repaints the plate.
        badge.backgroundColor = Self.plateColor.cgColor
        badge.borderWidth = 1
        badge.borderColor = accent.cgColor
        dot.opacity = paused ? 0.4 : 1
        for layer in glow { layer.opacity = mode == .replay ? 1 : (paused ? 0.35 : 1) }
        CATransaction.commit()
    }

    func covers(_ point: NSPoint) -> Bool {
        guard frame.contains(point) else { return false }
        let local = convertPoint(fromScreen: point)
        return hud.contains(local)
    }
}

/// The small interactive strip over the right side of the plate. It is a
/// separate window so the full-screen edge glow can keep ignoring the mouse;
/// only these icon buttons receive clicks.
@MainActor
private final class IndicatorControlPanel: NSPanel {
    private let accent: NSColor
    private let mode: RecordingIndicator.Mode
    private let onPause: (() -> Void)?
    private let onStop: (() -> Void)?
    private var pauseButton: NSButton?
    private var stopButton: NSButton?

    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }

    init(mode: RecordingIndicator.Mode, accent: NSColor, frame: NSRect,
         placement: IndicatorControlsLayout.Placement,
         onPause: (() -> Void)?, onStop: (() -> Void)?) {
        self.mode = mode
        self.accent = accent
        self.onPause = onPause
        self.onStop = onStop
        super.init(contentRect: frame, styleMask: [.borderless, .nonactivatingPanel],
                   backing: .buffered, defer: false)
        isOpaque = false
        backgroundColor = .clear
        hasShadow = false
        hidesOnDeactivate = false
        ignoresMouseEvents = false
        isMovable = false
        level = .statusBar
        collectionBehavior = [.ignoresCycle]
        sharingType = ProcessInfo.processInfo.environment["CUEKEEPER_INDICATOR_HIDDEN"] == "1"
            ? .none : .readOnly

        let view = NSView(frame: NSRect(origin: .zero, size: frame.size))
        view.wantsLayer = true
        view.layer?.backgroundColor = NSColor.clear.cgColor
        contentView = view

        // The strip's window is the button+hint column itself; `placement`
        // holds every view's frame in this window's own bottom-up coordinates,
        // translated from the plate-coordinate layout.
        if let pauseFrame = placement.pause {
            let pause = makeButton(symbol: "pause.fill", tint: .white,
                                   tooltip: "暂停（\(IndicatorControlsLayout.pauseChord)）",
                                   action: #selector(pausePressed))
            pause.frame = pauseFrame
            view.addSubview(pause)
            pauseButton = pause
        }
        let stop = makeButton(symbol: "stop.fill", tint: accent,
                              tooltip: mode == .replay ? "结束回放（Esc）" : "停止录制（Esc）",
                              action: #selector(stopPressed))
        stop.frame = placement.stop
        view.addSubview(stop)
        stopButton = stop

        // Each button carries its own hint directly underneath it. The stop
        // button's hint is `esc`; the pause button's hint names the global
        // hot key that toggles pause. Both hints share one row and one label
        // factory, so neither can fall out of line with its button.
        let stopHint = IndicatorControlsLayout.makeHintLabel()
        stopHint.stringValue = IndicatorControlsLayout.stopChord
        stopHint.frame = placement.stopHint
        view.addSubview(stopHint)
        if let pauseHintFrame = placement.pauseHint {
            let pauseHint = IndicatorControlsLayout.makeHintLabel()
            pauseHint.stringValue = IndicatorControlsLayout.pauseChord
            pauseHint.frame = pauseHintFrame
            view.addSubview(pauseHint)
        }
    }

    private func makeButton(symbol: String, tint: NSColor, tooltip: String,
                            action: Selector) -> NSButton {
        let button = NSButton()
        button.isBordered = false
        button.setButtonType(.momentaryChange)
        button.imagePosition = .imageOnly
        button.imageScaling = .scaleProportionallyDown
        button.image = NSImage(systemSymbolName: symbol, accessibilityDescription: tooltip)
        button.contentTintColor = tint
        button.toolTip = tooltip
        button.target = self
        button.action = action
        button.focusRingType = .none
        return button
    }

    func update(paused: Bool) {
        guard let pauseButton else { return }
        let symbol = paused ? "play.fill" : "pause.fill"
        let tooltip = paused ? "继续（\(IndicatorControlsLayout.pauseChord)）"
            : "暂停（\(IndicatorControlsLayout.pauseChord)）"
        pauseButton.image = NSImage(systemSymbolName: symbol, accessibilityDescription: tooltip)
        pauseButton.toolTip = tooltip
    }

    @objc private func pausePressed() {
        onPause?()
    }

    @objc private func stopPressed() {
        onStop?()
    }
}
