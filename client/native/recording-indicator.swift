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
        /// The whole dot + text + control strip, in the same top-down plate
        /// coordinates as `dot`. The centred group is returned by
        /// `frames(hud:text:recording:controls:)`; the dot/label-only call
        /// leaves the other three nil.
        let controls: IndicatorControlsLayout.Frames?
        let pauseButton: CGRect?
        let stopButton: CGRect?

        init(dot: CGRect, label: CGRect,
             controls: IndicatorControlsLayout.Frames? = nil,
             pauseButton: CGRect? = nil,
             stopButton: CGRect? = nil) {
            self.dot = dot
            self.label = label
            self.controls = controls
            self.pauseButton = pauseButton
            self.stopButton = stopButton
        }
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
    ///
    /// With `recording` non-nil the dot, the text and the pause/stop button
    /// strip are one group centred on the plate: dot at the left, then the
    /// text, then the buttons at the right end of the group. The dot and text
    /// are vertically centred on the plate's midline; the buttons share one
    /// row on that same midline with their hints underneath. Everything is
    /// returned in top-down plate coordinates.
    static func frames(hud: CGRect,
                       text: CGSize,
                       dotSize: CGFloat = IndicatorLayout.dotSize,
                       gap: CGFloat = IndicatorLayout.gap,
                       padding: CGFloat = IndicatorLayout.padding,
                       recording: Bool? = nil) -> Frames {
        let available = max(0, hud.width - 2 * padding)
        let dotWidth = max(0, min(dotSize, available))
        let spacing = max(0, min(gap, available - dotWidth))
        let textHeight = max(0, text.height)
        let midY = hud.midY

        guard let recording else {
            let textWidth = max(0, min(text.width, available - dotWidth - spacing))
            let groupMinX = hud.minX + (hud.width - (dotWidth + spacing + textWidth)) / 2
            return Frames(
                dot: CGRect(x: groupMinX, y: midY - dotWidth / 2, width: dotWidth, height: dotWidth),
                label: CGRect(x: groupMinX + dotWidth + spacing, y: midY - textHeight / 2,
                              width: textWidth, height: textHeight)
            )
        }

        // Left/right layout: dot+text pinned to the leading edge, the button
        // strip pinned to the trailing edge, each inset by `padding`. The
        // buttons sit on the plate's midline like the dot and the text, so
        // all three line up horizontally; the gap between text and strip is
        // whatever the plate width leaves, and never less than `minGap`.
        let controlsWidth = IndicatorControlsLayout.width(recording: recording)
        let textRoom = max(0, available - dotWidth - spacing - controlsWidth - IndicatorControlsLayout.minGroupGap)
        let textWidth = max(0, min(text.width, textRoom))
        let leading = hud.minX + padding
        let controlsMinX = hud.maxX - padding - controlsWidth
        let controlsPlate = CGRect(x: controlsMinX, y: hud.minY, width: controlsWidth, height: hud.height)
        let controls = IndicatorControlsLayout.frames(plate: controlsPlate, recording: recording)
        return Frames(
            dot: CGRect(x: leading, y: midY - dotWidth / 2, width: dotWidth, height: dotWidth),
            label: CGRect(x: leading + dotWidth + spacing, y: midY - textHeight / 2,
                          width: textWidth, height: textHeight),
            controls: controls,
            pauseButton: controls.pause.map {
                CGRect(x: $0.minX - controlsMinX, y: $0.minY, width: $0.width, height: $0.height)
            },
            stopButton: CGRect(x: controls.stop.minX - controlsMinX, y: controls.stop.minY,
                               width: controls.stop.width, height: controls.stop.height)
        )
    }
}

extension IndicatorLayout {
    /// `frames` returns the button frames in plate coordinates; this gives the
    /// same frames in the strip window's own coordinates, so the panel and the
    /// tests can read one rectangle per button. `recording` nil keeps the
    /// dot+text-only mode.
    static func controls(hud: CGRect, text: CGSize, recording: Bool?) -> IndicatorControlsLayout.Placement? {
        let frames = IndicatorLayout.frames(hud: hud, text: text, recording: recording)
        guard let controls = frames.controls, let recording else { return nil }
        return IndicatorControlsLayout.placement(plate: hud, recording: recording, frames: controls)
    }
}

/// Placement of the clickable controls in the plate's right-hand corner.
///
/// The pause and stop buttons sit side by side on one row, vertically centred
/// on the plate's midline. Each button's shortcut hint sits *beside* its icon
/// on that same midline: `⌃⌥P` to the right of the pause icon, `esc` to the
/// right of the stop icon. So the three parts of the plate (dot, label,
/// buttons) all share one horizontal line, and each hint reads left-to-right
/// next to the icon it labels instead of hanging below it.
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
    /// Smallest space the left-aligned dot+text leaves to the trailing button
    /// strip when the plate is too narrow for both.
    static let minGroupGap: CGFloat = 12
    /// Distance between an icon button and its own hint label (to its right).
    static let hintGap: CGFloat = 2
    /// Width reserved for the hint label beside each button at the current
    /// chord's text size; the label is sized to its own text, so a longer
    /// custom chord widens the strip instead of clipping.
    static let hintPadding: CGFloat = 2
    /// The control strip's distance from the plate's trailing edge.
    static let trailingPadding: CGFloat = 8
    /// Height of the single control row: one icon button. Hints sit beside
    /// the icons, so the row is exactly the button height.
    static let rowHeight: CGFloat = buttonSize
    /// Hints use the same text style as the recording label: the label's
    /// system font, sized so its taller glyphs (⌃ ⌥) still fit inside a 24 pt
    /// row, with the label's anti-aliased, non-monospaced rendering. The
    /// recording label is 13 pt semibold; hints step down two points and stay
    /// semibold so they read as the same family without competing with it.
    static let hintFontSize: CGFloat = 11
    static let hintFont = NSFont.systemFont(ofSize: hintFontSize, weight: .semibold)
    static let hintTextColor = NSColor.white.withAlphaComponent(0.72)
    /// Height of the text line the hint sits on (the font's ascender through
    /// descender), used to centre the hint on the plate's midline.
    static let hintLineHeight: CGFloat = ceil(hintFont.ascender - hintFont.descender + hintFont.leading)

    /// Width of the strip: each part is `[icon][gap][hint]`, parts separated
    /// by `gap`. Recording draws pause (`⌃⌥P`) then stop (`esc`); replay draws
    /// only the stop part (`esc`).
    static func width(recording: Bool) -> CGFloat { width(pauseHint: pauseChord, stopHint: stopChord, recording: recording) }

    static func width(pauseHint: String, stopHint: String, recording: Bool) -> CGFloat {
        func part(_ hint: String) -> CGFloat { buttonSize + hintGap + hintWidth(hint) }
        return recording ? part(pauseHint) + gap + part(stopHint) : part(stopHint)
    }

    /// Width of a hint label at the hint font, rounded up.
    static func hintWidth(_ text: String) -> CGFloat {
        let label = makeHintLabel()
        label.stringValue = text
        return ceil(max(label.fittingSize.width, 1)) + hintPadding
    }

    /// The chord each control answers to, as drawn beside its button. The pause
    /// hint names the same chord the helper registers: `SessionHotkeyShortcut.text`
    /// (in `recording-label.swift`) renders `SessionHotkey.pause` from
    /// `recorder.swift`, so the hint and the hot key cannot drift.
    static let pauseChord: String = SessionHotkeyShortcut.text
    static let stopChord = "esc"

    /// Translates the top-down plate frames of one strip into the strip
    /// window's AppKit (bottom-up) view frames. The strip's window sits at the
    /// union of everything it draws: the leftmost part and the top of the
    /// row. Shared by `placement` and `IndicatorLayout.frames` so the plate,
    /// the label and the buttons all agree on where the strip's window starts.
    static func stripWindow(frames: Frames, recording: Bool) -> (origin: CGPoint, size: CGSize) {
        let left = min(frames.pause?.minX ?? frames.stop.minX, frames.stop.minX)
        let top = min(frames.pause?.minY ?? frames.stop.minY, frames.stop.minY)
        let right = max(frames.stopHint.maxX, frames.pauseHint?.maxX ?? frames.stopHint.maxX)
        let bottom = max(frames.stopHint.maxY, frames.pauseHint?.maxY ?? frames.stopHint.maxY, frames.stop.maxY)
        return (CGPoint(x: left, y: top), CGSize(width: right - left, height: bottom - top))
    }

    static func viewFrame(_ rect: CGRect, frames: Frames, recording: Bool) -> CGRect {
        let strip = stripWindow(frames: frames, recording: recording)
        let yInStrip = rect.minY - strip.origin.y
        return CGRect(x: rect.minX - strip.origin.x,
                      y: strip.size.height - yInStrip - rect.height,
                      width: rect.width, height: rect.height)
    }

    static func makeHintLabel() -> NSTextField {
        let label = NSTextField(labelWithString: "")
        label.font = hintFont
        label.textColor = hintTextColor
        label.alignment = .left
        label.lineBreakMode = .byClipping
        return label
    }

    /// Frames are in plate coordinates, in the same top-down space as `plate`.
    ///
    /// The strip is the plate's trailing corner, inset by `trailingPadding`.
    /// Every icon and its hint share one vertical centre: the plate's midline.
    /// Recording draws pause (icon then `⌃⌥P`), a gap, then stop (icon then
    /// `esc`); replay draws only stop (icon then `esc`) at the same trailing
    /// position. The dot and label are leading-aligned by `IndicatorLayout`,
    /// so replay's dot, label and stop button also share one row.
    static func frames(plate: CGRect, recording: Bool) -> Frames {
        let buttonY = plate.midY - buttonSize / 2
        // The label's ascender/descender are not centred on its box: a hint is
        // centred on the icon's midline by its own text line height, so `esc`
        // and `⌃⌥P` share a baseline with the icon and with the recording text.
        let hintY = plate.midY - hintLineHeight / 2
        let pauseW = pauseChord.isEmpty ? 0 : hintWidth(pauseChord)
        let stopW = hintWidth(stopChord)
        let stopX = plate.maxX - trailingPadding - stopW - hintGap - buttonSize
        let pauseX = stopX - gap - (buttonSize + hintGap + pauseW)
        func button(_ x: CGFloat) -> CGRect {
            CGRect(x: x, y: buttonY, width: buttonSize, height: buttonSize)
        }
        func hint(_ x: CGFloat, _ width: CGFloat) -> CGRect {
            CGRect(x: x, y: hintY, width: width, height: hintLineHeight)
        }
        return Frames(
            pause: recording ? button(pauseX) : nil,
            pauseHint: recording ? hint(pauseX + buttonSize + hintGap, pauseW) : nil,
            stop: button(stopX),
            stopHint: hint(stopX + buttonSize + hintGap, stopW)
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
    /// content view), and the strip is the union of everything it draws. The
    /// views live in the strip window, whose origin is its bottom-left corner
    /// with y running up, so a frame's top-down offset from the strip's top
    /// becomes `stripHeight - offset - height`.
    static func placement(plate: CGRect, recording: Bool, frames override: Frames? = nil) -> Placement {
        let frames = override ?? frames(plate: plate, recording: recording)
        let strip = stripWindow(frames: frames, recording: recording)
        let window = CGRect(origin: strip.origin, size: strip.size)
        func viewFrame(_ rect: CGRect) -> CGRect { IndicatorControlsLayout.viewFrame(rect, frames: frames, recording: recording) }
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
        // The dot, the text and the button strip are one group centred on the
        // plate. `layout()` computes the group and places the strip's child
        // window at the right end of it; the strip is created after the first
        // layout so it starts at the position the label already reserved.
        layout()
        controls = IndicatorControlPanel(mode: mode, accent: accent,
                                         frame: controlsFrame(),
                                         placement: controlsPlacement(),
                                         onPause: onPause, onStop: onStop)
    }

    /// The group frames in the plate's own top-down coordinates: dot + text +
    /// the button strip, centred together on the plate.
    private func groupFrames() -> IndicatorLayout.Frames {
        IndicatorLayout.frames(
            hud: CGRect(origin: .zero, size: hud.size),
            text: IndicatorLayout.textSize(for: label),
            recording: mode == .recording)
    }

    private func controlsPlacement() -> IndicatorControlsLayout.Placement {
        IndicatorLayout.controls(hud: CGRect(origin: .zero, size: hud.size),
                                 text: IndicatorLayout.textSize(for: label),
                                 recording: mode == .recording)!
    }

    private func controlsFrame() -> NSRect {
        let placement = controlsPlacement()
        return NSRect(x: frame.minX + hud.minX + placement.window.minX,
                      y: frame.minY + hud.minY + placement.window.minY,
                      width: placement.window.width,
                      height: placement.window.height)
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
        let frames = groupFrames()
        dot.frame = frames.dot
        dot.cornerRadius = frames.dot.width / 2
        label.frame = frames.label.offsetBy(dx: hud.minX, dy: hud.minY)
        guard let controls else { return }
        controls.setFrame(controlsFrame(), display: false)
        controls.apply(controlsPlacement())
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
    private var stopHintLabel: NSTextField?
    private var pauseHintLabel: NSTextField?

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
        view.autoresizingMask = [.width, .height]
        contentView = view

        // Buttons and hints are created once and placed by `apply(_:)`, which
        // the plate calls from `layout()` with the plate-coordinate frames
        // translated into this strip window. `frame` here is only the initial
        // window frame.
        // The strip's window is the button+hint column itself; the frames
        // are in this window's own bottom-up coordinates.
        if placement.pause != nil {
            let pause = makeButton(symbol: "pause.fill", tint: .white,
                                   tooltip: "暂停（\(IndicatorControlsLayout.pauseChord)）",
                                   action: #selector(pausePressed))
            view.addSubview(pause)
            pauseButton = pause
        }
        let stop = makeButton(symbol: "stop.fill", tint: accent,
                              tooltip: mode == .replay ? "结束回放（Esc）" : "停止录制（Esc）",
                              action: #selector(stopPressed))
        view.addSubview(stop)
        stopButton = stop

        // Each button carries its own hint directly underneath it. The stop
        // button's hint is `esc`; the pause button's hint names the global
        // hot key that toggles pause. Both hints share one row and one label
        // factory, so neither can fall out of line with its button.
        let stopHint = IndicatorControlsLayout.makeHintLabel()
        stopHint.stringValue = IndicatorControlsLayout.stopChord
        view.addSubview(stopHint)
        stopHintLabel = stopHint
        if placement.pauseHint != nil {
            let pauseHint = IndicatorControlsLayout.makeHintLabel()
            pauseHint.stringValue = IndicatorControlsLayout.pauseChord
            view.addSubview(pauseHint)
            pauseHintLabel = pauseHint
        }
        apply(placement)
    }

    /// Moves the buttons and hints to the frames `placement` gives them in
    /// this strip window (translated from the plate-coordinate layout).
    func apply(_ placement: IndicatorControlsLayout.Placement) {
        if let pauseButton, let frame = placement.pause { pauseButton.frame = frame }
        stopButton?.frame = placement.stop
        stopHintLabel?.frame = placement.stopHint
        if let pauseHintLabel, let frame = placement.pauseHint { pauseHintLabel.frame = frame }
        contentView?.frame = NSRect(origin: .zero, size: placement.window.size)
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
