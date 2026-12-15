import AppKit
import Foundation

/// Offline assertions for the HUD's dot + text placement. The panel itself is
/// AppKit-only and needs a screen, so the placement lives in `IndicatorLayout`
/// and is checked here with the same label factory the panel uses.
@main
struct RecordingHudLayoutTests {
    static let running = "录制  00:00"
    static let paused = "暂停  00:12"
    static let replaying = "回放  00:03"

    static func main() {
        theLabelIsMeasuredByTheControl()
        theGroupIsCentredWhateverThePlateWidth()
        theGapIsFixedAndTheTextNeverTouchesTheDot()
        verticalCentringFollowsTheMeasuredTextHeight()
        theClockKeepsItsWidthSoTheGroupNeverJitters()
        recordingAndReplayShareThePlacement()
        aNarrowPlateClampsInsteadOfOverlapping()
        everyFrameStaysInsideEvenATinyPlate()
        theGroupFollowsThePlateOrigin()
        thePauseAndStopButtonsShareOneRow()
        bothButtonsCarryTheirHintUnderneath()
        theControlStripSitsInsideThePlateAndCentresAsARow()
        replayKeepsTheStopButtonWhereRecordingDrawsIt()
        theStripWindowAndItsViewsArePlacedAsThePanelDrawsThem()
        thePlateKeepsTheStripClearOfTheLabel()
        print("Recording HUD layout: 15/15 passed")
    }

    /// One label per measurement, configured by the panel's own factory, so the
    /// assertions see exactly the control the panel draws.
    static func size(_ text: String) -> CGSize {
        let label = IndicatorLayout.makeLabel()
        label.stringValue = text
        return IndicatorLayout.textSize(for: label)
    }

    static func check(_ condition: Bool, _ message: @autoclosure () -> String) {
        precondition(condition, message())
    }

    static func fps(_ rect: CGRect) -> String {
        String(format: "(%.2f, %.2f, %.2f, %.2f)", rect.minX, rect.minY, rect.width, rect.height)
    }

    /// The panel must size the label from the control, not from the bare
    /// string: string measurement misses the cell's insets (251.9 pt against
    /// the 256 pt the full recording line needs) and clipped the last glyph.
    static func theLabelIsMeasuredByTheControl() {
        for text in [running, paused, replaying] {
            let label = IndicatorLayout.makeLabel()
            label.stringValue = text
            let measured = IndicatorLayout.textSize(for: label)
            let naive = (text as NSString).size(withAttributes: [.font: IndicatorLayout.font])
            check(measured.width == ceil(label.fittingSize.width),
                  "\(text.prefix(6)): measured \(measured.width) is not the control's fitting width \(label.fittingSize.width)")
            check(measured.width > naive.width,
                  "\(text.prefix(6)): fixture does not expose the inset, naive \(naive.width) vs control \(measured.width)")
            let frames = IndicatorLayout.frames(hud: CGRect(x: 0, y: 0, width: 380, height: 46),
                                                text: measured)
            label.frame = frames.label
            check(label.frame.width >= label.fittingSize.width,
                  "\(text.prefix(6)): frame \(label.frame.width) narrower than fitting \(label.fittingSize.width)")
        }
    }

    /// The plate spans 320…520 pt in the field; in every case the middle of
    /// "dot + gap + text" is the middle of the plate.
    static func theGroupIsCentredWhateverThePlateWidth() {
        for width in [CGFloat(380), 320, 520, 240] {
            let hud = CGRect(x: 0, y: 0, width: width, height: 46)
            for text in [running, paused, replaying] {
                let frames = IndicatorLayout.frames(hud: hud, text: size(text))
                let centre = (frames.dot.minX + frames.label.maxX) / 2
                check(abs(centre - hud.midX) <= 1,
                      "hud w=\(width) text=\(text.prefix(6)): group centre \(centre) vs hud centre \(hud.midX)")
                if width >= 380 {
                    check(abs(centre - hud.midX) <= 0.001,
                          "hud w=\(width) text=\(text.prefix(6)): expected exact centring, centre \(centre)")
                }
                check(frames.dot.minX >= hud.minX, "hud w=\(width): dot left \(frames.dot.minX) escaped \(fps(hud))")
                check(frames.label.maxX <= hud.maxX, "hud w=\(width): label \(fps(frames.label)) escaped \(fps(hud))")
            }
        }
    }

    /// Dot and text stay a fixed distance apart when the plate has room, and
    /// neither ever covers the other.
    static func theGapIsFixedAndTheTextNeverTouchesTheDot() {
        for width in [CGFloat(380), 320, 520, 240] {
            let hud = CGRect(x: 0, y: 0, width: width, height: 46)
            for text in [running, paused, replaying] {
                let frames = IndicatorLayout.frames(hud: hud, text: size(text))
                check(abs(frames.label.minX - frames.dot.maxX - IndicatorLayout.gap) <= 0.001,
                      "hud w=\(width) text=\(text.prefix(6)): gap \(frames.label.minX - frames.dot.maxX)")
                check(frames.label.minX >= frames.dot.maxX,
                      "hud w=\(width) text=\(text.prefix(6)): text overlaps dot")
                check(frames.dot.width == IndicatorLayout.dotSize, "hud w=\(width): dot shrank to \(frames.dot.width)")
            }
        }
    }

    /// Vertical placement uses the measured text height, not a fixed offset:
    /// every text height is centred on the plate's midline.
    static func verticalCentringFollowsTheMeasuredTextHeight() {
        let hud = CGRect(x: 0, y: 720, width: 380, height: 46)
        for height in [CGFloat(14), 17, 24, 31] {
            let frames = IndicatorLayout.frames(hud: hud, text: CGSize(width: 200, height: height))
            check(abs(frames.label.midY - hud.midY) <= 0.001,
                  "text h=\(height): label midY \(frames.label.midY) vs hud midY \(hud.midY)")
            check(abs(frames.dot.midY - hud.midY) <= 0.001,
                  "text h=\(height): dot midY \(frames.dot.midY) vs hud midY \(hud.midY)")
            check(abs(frames.label.height - height) <= 0.001, "text h=\(height): label height \(frames.label.height)")
        }
    }

    /// The HUD renders the clock with monospaced digits, so 00:00 → 00:01 →
    /// 59:59 must not change the label's needed width, and therefore must not
    /// move the group.
    static func theClockKeepsItsWidthSoTheGroupNeverJitters() {
        let hud = CGRect(x: 0, y: 0, width: 380, height: 46)
        let samples = [
            "录制  00:00",
            "录制  00:01",
            "录制  09:59",
            "录制  59:59",
        ]
        let widths = samples.map { size($0).width }
        check(Set(widths).count == 1, "clock digits changed the control's width: \(widths)")
        let frames = samples.map { IndicatorLayout.frames(hud: hud, text: size($0)) }
        for (index, frame) in frames.enumerated().dropFirst() {
            check(frame == frames[0],
                  "\(samples[index]) moved the group: \(fps(frame.label)) vs \(fps(frames[0].label))")
        }
    }

    /// A pause and a replay change the wording and therefore the group width,
    /// yet both stay centred: the group is recentred, not pinned to the dot.
    static func recordingAndReplayShareThePlacement() {
        let hud = CGRect(x: 0, y: 0, width: 380, height: 46)
        let recording = IndicatorLayout.frames(hud: hud, text: size(running))
        let pause = IndicatorLayout.frames(hud: hud, text: size(paused))
        let replay = IndicatorLayout.frames(hud: hud, text: size(replaying))
        for (name, frames) in [("running", recording), ("paused", pause), ("replay", replay)] {
            let centre = (frames.dot.minX + frames.label.maxX) / 2
            check(abs(centre - hud.midX) <= 0.001, "\(name): centre \(centre) vs \(hud.midX)")
            check(abs(frames.dot.midY - hud.midY) <= 0.001, "\(name): dot not vertically centred")
        }
        let wide = IndicatorLayout.frames(hud: hud, text: size("录制  00:00 · 暂停"))
        let wideCentre = (wide.dot.minX + wide.label.maxX) / 2
        check(abs(wideCentre - hud.midX) <= 0.001, "wide fixture: centre \(wideCentre) vs \(hud.midX)")
    }

    /// A plate too narrow for the wording loses text width, never the gap or
    /// the centring: at 40 pt the label collapses to zero width beside the dot.
    static func aNarrowPlateClampsInsteadOfOverlapping() {
        let hud = CGRect(x: 0, y: 0, width: 40, height: 46)
        let frames = IndicatorLayout.frames(hud: hud, text: size(running))
        check(frames.label.minX >= frames.dot.maxX,
              "narrow plate overlapped: \(fps(frames.dot)) / \(fps(frames.label))")
        check(frames.label.maxX <= hud.maxX, "narrow plate leaked: \(fps(frames.label)) vs \(fps(hud))")
        check(frames.label.minX >= hud.minX, "narrow plate leaked left: \(fps(frames.label)) vs \(fps(hud))")
        let centre = (frames.dot.minX + frames.label.maxX) / 2
        check(abs(centre - hud.midX) <= 1, "narrow plate off centre: \(centre) vs \(hud.midX)")
    }

    /// The reviewer's boundary: with an 8 pt plate and 10 pt padding the fixed
    /// gap used to push the dot to x=-1 and the label to x=9, both outside the
    /// plate. No plate width may put a frame outside its own plate.
    static func everyFrameStaysInsideEvenATinyPlate() {
        for width in [CGFloat(8), 10, 16, 20, 24, 28, 32] {
            let hud = CGRect(x: 0, y: 0, width: width, height: 46)
            let frames = IndicatorLayout.frames(hud: hud, text: size(running))
            for (name, rect) in [("dot", frames.dot), ("label", frames.label)] {
                check(rect.minX >= hud.minX - 0.001,
                      "w=\(width): \(name) starts at \(rect.minX) before plate \(hud.minX)")
                check(rect.maxX <= hud.maxX + 0.001,
                      "w=\(width): \(name) ends at \(rect.maxX) past plate \(hud.maxX)")
            }
            check(frames.label.minX >= frames.dot.maxX,
                  "w=\(width): text overlaps dot (\(fps(frames.dot)) / \(fps(frames.label)))")
            let centre = (frames.dot.minX + frames.label.maxX) / 2
            check(abs(centre - hud.midX) <= 1, "w=\(width): centre \(centre) vs \(hud.midX)")
        }
    }

    /// The panel places the dot in the plate's own space and the label in the
    /// window view, so the placement must honour a non-zero plate origin.
    static func theGroupFollowsThePlateOrigin() {
        let hud = CGRect(x: 545, y: 720, width: 380, height: 46)
        let frames = IndicatorLayout.frames(hud: hud, text: size(running))
        let centre = (frames.dot.minX + frames.label.maxX) / 2
        check(abs(centre - hud.midX) <= 0.001, "offset plate centre \(centre) vs \(hud.midX)")
        check(abs(frames.label.midY - hud.midY) <= 0.001, "offset plate label midY \(frames.label.midY) vs \(hud.midY)")
        check(abs(frames.dot.midX - (frames.label.minX - IndicatorLayout.gap - IndicatorLayout.dotSize / 2)) <= 0.001,
              "dot not tied to the label at an offset origin")
    }

    // MARK: - Controls (pause / stop buttons and their shortcut hints)

    /// A recording's plate is 240x44 at its own origin. `frames` returns the
    /// button and hint frames in that same top-down plate space, and
    /// `placement` translates them into the strip window the panel opens.
    static func plate(_ width: CGFloat = 240, _ height: CGFloat = 44) -> CGRect {
        CGRect(x: 0, y: 0, width: width, height: height)
    }

    /// One row, left to right: the pause button, then `⌃⌥P`, then a gap,
    /// then the stop button, then `esc`. Every piece shares the plate's
    /// midline, and nothing overlaps anything.
    static func thePauseAndStopButtonsShareOneRow() {
        let frames = IndicatorControlsLayout.frames(plate: plate(), recording: true)
        guard let pause = frames.pause, let pauseHint = frames.pauseHint else {
            check(false, "recording has no pause button or hint frame")
            return
        }
        check(pause.minY == frames.stop.minY,
              "pause top \(pause.minY) vs stop top \(frames.stop.minY): icons are not aligned")
        check(pause.midY == frames.stop.midY,
              "pause midY \(pause.midY) vs stop midY \(frames.stop.midY): icons are not on one line")
        check(abs(pause.midY - plate().midY) <= 0.001,
              "pose button midY \(pause.midY) vs plate midY \(plate().midY)")
        check(pause.width == frames.stop.width && pause.height == frames.stop.height,
              "pause \(fps(pause)) and stop \(fps(frames.stop)) have different sizes")
        check(pause.width == IndicatorControlsLayout.buttonSize,
              "pause width \(pause.width) is not the button size")
        // pause → pause hint → gap → stop → stop hint
        check(pause.maxX <= pauseHint.minX,
              "pause hint starts \(pauseHint.minX) before pause ends \(pause.maxX)")
        check(pauseHint.maxX <= frames.stop.minX,
              "stop starts \(frames.stop.minX) before the pause hint ends \(pauseHint.maxX)")
        check(frames.stop.maxX <= frames.stopHint.minX,
              "stop hint starts \(frames.stopHint.minX) before stop ends \(frames.stop.maxX)")
    }

    /// Each button's hint sits to the right of its icon on the same line:
    /// `⌃⌥P` beside the pause button, `esc` beside the stop button. Both
    /// hints are the same height and vertically centred on the icons' line.
    static func bothButtonsCarryTheirHintUnderneath() {
        let frames = IndicatorControlsLayout.frames(plate: plate(), recording: true)
        guard let pause = frames.pause, let pauseHint = frames.pauseHint else {
            check(false, "recording is missing a pause button or its hint")
            return
        }
        check(IndicatorControlsLayout.stopChord == "esc", "the stop hint is \(IndicatorControlsLayout.stopChord)")
        // The hint is derived from the chord the helper registers, so the two
        // can only differ if the renderer itself is wrong.
        check(IndicatorControlsLayout.pauseChord == "⌃⌥P", "the default pause hint is \(IndicatorControlsLayout.pauseChord)")
        check(IndicatorControlsLayout.pauseChord == SessionHotkeyShortcut.describe(SessionHotkey.pause),
              "the pause hint \(IndicatorControlsLayout.pauseChord) is not SessionHotkey.pause's chord")
        check(SessionHotkeyShortcut.describe(SessionHotkey.Chord(id: 2, keyCode: 7, modifiers: SessionHotkeyShortcut.controlMask | SessionHotkeyShortcut.optionMask)) == "⌃⌥X",
              "a custom pause chord does not render as ⌃⌥X")
        check(SessionHotkeyShortcut.describe(SessionHotkey.Chord(id: 2, keyCode: 35, modifiers: SessionHotkeyShortcut.commandMask | SessionHotkeyShortcut.shiftMask)) == "⇧⌘P",
              "modifier order is not ⌃⌥⇧⌘")

        for (hint, button, label) in [(pauseHint, pause, "pause"), (frames.stopHint, frames.stop, "stop")] {
            check(hint.minX >= button.maxX + IndicatorControlsLayout.hintGap - 0.001,
                  "\(label) hint \(fps(hint)) overlaps its button \(fps(button))")
            check(abs(hint.midY - plate().midY) <= 0.5,
                  "\(label) hint midY \(hint.midY) vs plate midY \(plate().midY)")
        }
        check(abs(pauseHint.midY - frames.stopHint.midY) <= 0.001,
              "pause hint midY \(pauseHint.midY) vs stop hint \(frames.stopHint.midY)")
        check(pauseHint.height == IndicatorControlsLayout.hintLineHeight
                  && frames.stopHint.height == IndicatorControlsLayout.hintLineHeight,
              "hint height \(pauseHint.height)/\(frames.stopHint.height) vs \(IndicatorControlsLayout.hintLineHeight)")
        // The hint text uses the recording label's system font, just smaller.
        check(IndicatorControlsLayout.hintFont.familyName == IndicatorLayout.font.familyName,
              "hint font \(IndicatorControlsLayout.hintFont.fontName) vs label \(IndicatorLayout.font.fontName)")
    }

    /// The whole strip (buttons + hints beside them) sits inside the plate,
    /// vertically centred on the plate midline, and ends at the trailing
    /// padding.
    static func theControlStripSitsInsideThePlateAndCentresAsARow() {
        for width in [CGFloat(240), 200, 320, 520] {
            let hud = plate(width, 44)
            let frames = IndicatorControlsLayout.frames(plate: hud, recording: true)
            guard let pause = frames.pause, let pauseHint = frames.pauseHint else {
                check(false, "missing pause frames for w=\(width)")
                return
            }
            let strip = pause.union(frames.stop).union(pauseHint).union(frames.stopHint)
            check(strip.minX >= hud.minX, "w=\(width): strip starts at \(strip.minX) before the plate")
            check(strip.maxX <= hud.maxX, "w=\(width): strip ends at \(strip.maxX) past the plate")
            check(abs(strip.midY - hud.midY) <= 0.5,
                  "w=\(width): strip midY \(strip.midY) vs plate midY \(hud.midY)")
            check(abs((hud.maxX - strip.maxX) - IndicatorControlsLayout.trailingPadding) <= 0.5,
                  "w=\(width): trailing padding is \(hud.maxX - strip.maxX)")
            check(abs(strip.height - IndicatorControlsLayout.rowHeight) <= 0.001,
                  "w=\(width): strip height \(strip.height) vs rowHeight \(IndicatorControlsLayout.rowHeight)")
        }
    }

    /// Replay has no pause button, so it draws only the stop button with
    /// `esc` beside it, at the same trailing position recording uses.
    static func replayKeepsTheStopButtonWhereRecordingDrawsIt() {
        let recording = IndicatorControlsLayout.frames(plate: plate(), recording: true)
        let replay = IndicatorControlsLayout.frames(plate: plate(), recording: false)
        check(replay.pause == nil && replay.pauseHint == nil,
              "replay must not draw a pause button or a pause hint")
        check(replay.stop == recording.stop,
              "replay stop \(fps(replay.stop)) moved from recording stop \(fps(recording.stop))")
        check(replay.stopHint == recording.stopHint,
              "replay stop hint \(fps(replay.stopHint)) moved from \(fps(recording.stopHint))")
        let pausePart = IndicatorControlsLayout.buttonSize + IndicatorControlsLayout.hintGap + IndicatorControlsLayout.hintWidth(IndicatorControlsLayout.pauseChord)
        let stopPart = IndicatorControlsLayout.buttonSize + IndicatorControlsLayout.hintGap + IndicatorControlsLayout.hintWidth(IndicatorControlsLayout.stopChord)
        check(IndicatorControlsLayout.width(recording: true) == pausePart + IndicatorControlsLayout.gap + stopPart,
              "recording strip width is \(IndicatorControlsLayout.width(recording: true))")
        check(IndicatorControlsLayout.width(recording: false) == stopPart,
              "replay strip width is \(IndicatorControlsLayout.width(recording: false))")
    }

    /// The frames `frames` returns are plate coordinates; the panel translates
    /// them into its control-strip window and its views. This checks the
    /// window and the real view frames — bottom-up, origin at the strip's
    /// bottom-left — for both a plate at the origin and a plate at an offset,
    /// so the translation the panel uses cannot drift from the layout.
    static func theStripWindowAndItsViewsArePlacedAsThePanelDrawsThem() {
        for recording in [true, false] {
            for hud in [plate(), CGRect(x: 37, y: 520, width: 300, height: 44)] {
                let name = "\(recording ? "recording" : "replay") plate \(fps(hud))"
                let frames = IndicatorControlsLayout.frames(plate: hud, recording: recording)
                let p = IndicatorControlsLayout.placement(plate: hud, recording: recording)
                // The strip window covers everything it draws, in plate space.
                let strip = IndicatorControlsLayout.stripWindow(frames: frames, recording: recording)
                check(p.window.width == strip.size.width, "\(name): strip window is \(p.window.width) wide, expected \(strip.size.width)")
                check(p.window.height == strip.size.height,
                      "\(name): strip window is \(p.window.height) high, expected \(strip.size.height)")
                let drawn = frames.stop.union(frames.stopHint)
                    .union(frames.pause ?? .null).union(frames.pauseHint ?? .null)
                check(p.pause == nil && p.pauseHint == nil || recording,
                      "\(name): replay must not place a pause view")
                check(p.window.minX == drawn.minX && p.window.maxX == drawn.maxX,
                      "\(name): strip window x \(fps(p.window)) does not cover \(fps(drawn))")
                check(p.window.minY == drawn.minY && p.window.maxY == drawn.maxY,
                      "\(name): strip window y \(fps(p.window)) does not cover \(fps(drawn))")
                check(p.window.minX >= hud.minX && p.window.maxX <= hud.maxX,
                      "\(name): strip window \(fps(p.window)) leaves the plate \(fps(hud))")
                check(abs(p.window.midY - hud.midY) <= 0.5,
                      "\(name): strip midY \(p.window.midY) vs plate midY \(hud.midY)")
                check(abs((hud.maxX - p.window.maxX) - IndicatorControlsLayout.trailingPadding) <= 0.001,
                      "\(name): strip window is \(hud.maxX - p.window.maxX) from the plate's trailing edge")
                // Every view frame is the plate frame translated into the strip
                // window: x relative to the strip's left, y measured up from
                // the strip's bottom.
                let window = CGRect(origin: .zero, size: p.window.size)
                func expect(_ plateFrame: CGRect?, _ viewFrame: CGRect?, _ what: String) {
                    guard let plateFrame, let viewFrame else {
                        check(plateFrame == nil && viewFrame == nil, "\(name): \(what) is missing on one side only")
                        return
                    }
                    let x = plateFrame.minX - p.window.minX
                    let y = p.window.maxY - plateFrame.maxY
                    check(abs(viewFrame.minX - x) <= 0.001 && abs(viewFrame.minY - y) <= 0.001,
                          "\(name): \(what) view \(fps(viewFrame)) is not plate \(fps(plateFrame)) translated to (\(x), \(y))")
                    check(viewFrame.width == plateFrame.width && viewFrame.height == plateFrame.height,
                          "\(name): \(what) view size \(fps(viewFrame)) vs \(fps(plateFrame))")
                    check(window.contains(viewFrame),
                          "\(name): \(what) view \(fps(viewFrame)) is clipped by the strip window \(fps(window))")
                }
                expect(frames.pause, p.pause, "pause button")
                expect(frames.pauseHint, p.pauseHint, "pause hint")
                expect(frames.stop, p.stop, "stop button")
                expect(frames.stopHint, p.stopHint, "stop hint")
                // Everything in the strip sits on one line: the buttons share
                // one centre line, each hint sits to the right of its button,
                // nothing overlaps.
                check(p.stop.midY == (p.pause?.midY ?? p.stop.midY),
                      "\(name): the buttons are not on one centre line")
                check(abs(p.stopHint.midY - p.stop.midY) <= 1,
                      "\(name): stop hint \(fps(p.stopHint)) is not on the button line \(fps(p.stop))")
                if let pause = p.pause, let pauseHint = p.pauseHint {
                    check(abs(pauseHint.midY - pause.midY) <= 1,
                          "\(name): pause hint \(fps(pauseHint)) is not on the button line \(fps(pause))")
                    check(pauseHint.minX >= pause.maxX + IndicatorControlsLayout.hintGap - 0.001,
                          "\(name): pause hint \(fps(pauseHint)) overlaps its button \(fps(pause))")
                    check(p.stop.minX >= pauseHint.maxX + IndicatorControlsLayout.gap - 0.001,
                          "\(name): stop \(fps(p.stop)) overlaps the pause hint \(fps(pauseHint))")
                    check(p.stopHint.minX >= p.stop.maxX + IndicatorControlsLayout.hintGap - 0.001,
                          "\(name): stop hint \(fps(p.stopHint)) overlaps its button \(fps(p.stop))")
                } else {
                    check(recording == false, "\(name): recording lost its pause button or hint")
                }
            }
        }
    }

    /// Left/right layout: dot + label are pinned to the leading edge, the
    /// button strip is pinned to the trailing edge, and the label clamps so
    /// the controls never overlap the label's frame.
    static func thePlateKeepsTheStripClearOfTheLabel() {
        for (text, width) in [(running, CGFloat(240)), (paused, 240), (running, 320)] {
            let hud = plate(width, 44)
            let label = IndicatorLayout.frames(hud: hud, text: size(text), recording: true)
            let p = IndicatorControlsLayout.placement(plate: hud, recording: true)
            guard let pause = p.pause, let pauseHint = p.pauseHint else {
                check(false, "w=\(width) \(text): missing pause frames")
                continue
            }
            check(label.dot.minX == hud.minX + IndicatorLayout.padding,
                  "w=\(width) \(text): dot starts at \(label.dot.minX), not the leading padding")
            check(abs(label.dot.midY - hud.midY) <= 1,
                  "w=\(width) \(text): dot midY \(label.dot.midY) vs plate midY \(hud.midY)")
            check(abs(label.label.midY - hud.midY) <= 1,
                  "w=\(width) \(text): label midY \(label.label.midY) vs plate midY \(hud.midY)")
            // Translate the view frames back into plate space.
            func back(_ view: CGRect) -> CGRect {
                CGRect(x: view.minX + p.window.minX, y: p.window.maxY - view.maxY,
                       width: view.width, height: view.height)
            }
            for (view, what) in [(pause, "pause"), (pauseHint, "pause hint"),
                                 (p.stop, "stop"), (p.stopHint, "stop hint")] {
                let frame = back(view)
                check(!frame.intersects(label.label),
                      "w=\(width) \(text): \(what) \(fps(frame)) overlaps the label \(fps(label.label))")
                check(!frame.intersects(label.dot),
                      "w=\(width) \(text): \(what) \(fps(frame)) overlaps the dot \(fps(label.dot))")
                check(frame.minX >= label.label.maxX,
                      "w=\(width) \(text): \(what) \(fps(frame)) starts before the label ends at \(label.label.maxX)")
            }
        }
    }
}
