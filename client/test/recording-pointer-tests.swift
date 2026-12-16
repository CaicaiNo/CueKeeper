import Foundation

@main
struct RecordingPointerTests {
    static func main() throws {
        let target = 1234
        func click(_ phase: PointerObservation.Phase = .recording, event: PointerObservation.Event = .down,
                   overlay: Bool = false, hit: Int? = 1234, button: Int64 = 0,
                   targetAppFrontmost: Bool = true, frontWindow: Int? = nil) -> PointerObservation {
            PointerObservation(phase: phase, event: event, plainClick: event == .down, recorderEvent: false,
                               overIndicator: overlay, hitWindow: hit, targetWindow: target,
                               targetAppFrontmost: targetAppFrontmost, frontWindow: frontWindow, button: button)
        }

        let cases: [(PointerObservation, PointerObservation.Scope, PointerObservation.Reason)] = [
            (click(.preparing), .content, .beforeReady),
            (click(targetAppFrontmost: false), .activation, .awaitingRelease),
            (click(event: .up), .content, .unmatchedUp),
            (click(frontWindow: 5678), .activation, .awaitingRelease),
            (click(), .content, .awaitingRelease),
            (click(button: 1), .content, .awaitingRelease),
            (click(overlay: true), .overlay, .overlay),
            (click(hit: 5678), .otherWindow, .otherWindow),
            (click(hit: nil), .unresolved, .noWindow),
        ]
        let emitTrace = CommandLine.arguments.contains("--emit-trace")
        if emitTrace { print("{\"source\":\"offline_fixture\",\"liveCapture\":false}") }
        for (index, (sample, scope, reason)) in cases.enumerated() {
            precondition(sample.scope == scope && sample.reason == reason, "Unexpected pointer classification at \(index)")
            let eventNumber = index == 2 ? 101 : Int64(100 + index)
            let pointerSample = PointerSample(timestamp: UInt64(10_000 + index * 100), location: CGPoint(x: 135, y: 165),
                                              eventNumber: eventNumber, clickState: 1)
            let row = sample.trace(
                sample: pointerSample, reason: reason, seenAtMs: 1_700_000_000_000 + index,
                button: 0, modifierFlags: 0, quartzWindow: Int64(sample.hitWindow ?? 0)
            )
            precondition(row["reason"] as? String == reason.rawValue)
            precondition(row["eventNumber"] as? Int64 == eventNumber)
            if emitTrace {
                let line = try JSONSerialization.data(withJSONObject: row, options: [.sortedKeys])
                print(String(decoding: line, as: UTF8.self))
            }
        }
        let count = cases.count + (try testSequences(emitTrace: emitTrace)) + testHover() + testHoverEmission()
            + testGlobalClickEvidence() + testPointerIdentity() + testFileItemIdentity()
            + testTapGuard() + testTapCallbackPath() + testFocusVerdict() + testHasOpenGesture()
            + testRecordedPath() + testUnsupportedDetail()
        if !emitTrace { print("Recording pointer: \(count)/\(count) passed") }
    }

    /// The UNSUPPORTED_CLICK warning's detail says why a press was not a plain
    /// click and where it landed: the point, phase, scope, whether a modifier
    /// was held or the button was unsupported, the window under the pointer and
    /// the focused owner the helper last saw. The classification itself is
    /// unchanged: a modified press is still `.unsupportedClick`.
    private static func testUnsupportedDetail() -> Int {
        func observation(_ phase: PointerObservation.Phase = .recording, event: PointerObservation.Event = .down,
                         plain: Bool = false, hit: Int? = 700, target: Int = 700,
                         frontmost: Bool? = true, frontWindow: Int? = nil, button: Int64 = 0) -> PointerObservation {
            PointerObservation(phase: phase, event: event, plainClick: plain, recorderEvent: false,
                               overIndicator: false, hitWindow: hit, targetWindow: target,
                               targetAppFrontmost: frontmost, frontWindow: frontWindow, button: button)
        }
        let point = CGPoint(x: 450.4, y: 300.6)
        // A command-click on the focused window: the modifier is the cause, the
        // hit window is the focused one.
        let modified = observation()
        precondition(modified.reason == .unsupportedClick)
        precondition(modified.unsupportedClickCause(heldModifiers: ["meta"]) == "modifiers")
        let modifiedDetail = modified.unsupportedDetail(point: point, heldModifiers: ["meta"],
                                                        focusApp: "com.apple.finder", focusWindow: 700)
        precondition(modifiedDetail ==
            "point=450,301 phase=recording scope=content cause=modifiers hit=700 app=com.apple.finder focus=700 window=focused modifiers=meta",
            "modified detail \(modifiedDetail)")
        // A press of a mouse button other than left/right (a middle-button
        // press reaches the pointer path from `.otherMouseDown`): the button is
        // the cause, and with no focused owner the detail says so with `-`.
        let otherButton = observation(event: .down, plain: false, hit: 700, target: 700, frontmost: nil, button: 2)
        precondition(otherButton.reason == .unsupportedClick)
        precondition(otherButton.unsupportedClickCause(heldModifiers: []) == "mouse_button")
        let buttonDetail = otherButton.unsupportedDetail(point: point, heldModifiers: [])
        precondition(buttonDetail ==
            "point=450,301 phase=recording scope=content cause=mouse_button hit=700 app=- focus=- window=other modifiers=-",
            "button detail \(buttonDetail)")
        // The hit window differs from the focused window the helper last saw:
        // the press landed on another window, which is what `window=other` says.
        let background = observation(hit: 700, target: 700, frontmost: true)
        precondition(background.reason == .unsupportedClick)
        precondition(background.unsupportedDetail(point: point, heldModifiers: ["ctrl", "shift"],
                                                  focusApp: "com.apple.TextEdit", focusWindow: 900)
                                               .contains("scope=content cause=modifiers hit=700 app=com.apple.TextEdit focus=900 window=other modifiers=ctrl,shift"))
        // A plain click with a frontmost background app is an activation, not
        // an unsupported click: the detail must not claim a different cause.
        let activation = observation(plain: true, hit: 700, target: 700, frontmost: false)
        precondition(activation.scope == .activation && activation.reason == .awaitingRelease)
        // A press that left the window is classified by its scope, not as
        // unsupported.
        let outside = observation(hit: 5678, target: 700, frontmost: true)
        precondition(outside.reason == .otherWindow)
        // No window under the pointer: `hit=-` and `window=none`, not a match.
        let noHit = observation(hit: nil, target: 700, frontmost: nil)
        precondition(noHit.reason == .noWindow)
        let none = noHit.unsupportedDetail(point: point, heldModifiers: [], focusWindow: nil)
        precondition(none.contains("hit=- ") && none.contains("window=none "), "no-hit detail \(none)")
        // The detail never changes a decision: a plain click stays a click.
        precondition(observation(plain: true).reason == .awaitingRelease)
        return 1
    }

    /// One deadline bounds the callback's work; the two facts it reports are
    /// told apart; a run of unclassifiable input becomes one gap; and the output
    /// writer keeps the order the callback produced.
    private static func testTapGuard() -> Int {
        let ms: (UInt64) -> UInt64 = { $0 * 1_000_000 }
        var guardRail = TapGuard()

        // Work outside a callback gets the ceiling and is never cut short.
        precondition(guardRail.readTimeout(now: ms(0)) == TapGuard.readCeilingSeconds)

        // A normal callback: measured, never an interruption, never refused.
        guardRail.begin("hover", now: ms(1_000))
        precondition(guardRail.readTimeout(now: ms(1_012)) == TapGuard.readCeilingSeconds)
        precondition(guardRail.end(now: ms(1_012)) == 12)
        precondition(guardRail.callbackMs < TapGuard.slowCallbackMs)
        precondition(guardRail.interruptions == 0)

        // The deadline is handed out as the remainder: a read that starts near it
        // blocks for what is left, not for the whole ceiling.
        guardRail.begin("pointer", now: ms(2_000))
        if let timeout = guardRail.readTimeout(now: ms(2_250)) {
            precondition(abs(timeout - 0.05) < 0.0001)
        } else {
            preconditionFailure("Half the budget was left")
        }
        if let timeout = guardRail.readTimeout(now: ms(2_299)) {
            precondition(timeout <= 0.0011 && timeout > 0)
        } else {
            preconditionFailure("One millisecond was left")
        }
        // No read may start once the budget is gone.
        precondition(guardRail.readTimeout(now: ms(2_300)) == nil)
        precondition(guardRail.readTimeout(now: ms(2_900)) == nil)
        let slow = guardRail.end(now: ms(2_640))
        precondition(slow == 640)
        precondition(slow >= TapGuard.slowCallbackMs)
        precondition(guardRail.noteSlowCallback() == 1)

        precondition(guardRail.interruptions == 0)

        // The disable notification is itself a callback, so the diagnostic has to
        // name the callback before it, not the notification.
        guardRail.begin("event", now: ms(3_000))
        let first = guardRail.interrupted(reason: "timeout")
        precondition(first.count == 1)
        precondition(first.lastCallbackMs == 640)
        precondition(first.lastOperation == "pointer")
        precondition(first.reason == "timeout")
        _ = guardRail.end(now: ms(3_001))

        // Recovering and then doing normal work adds no interruption.
        guardRail.begin("hover", now: ms(4_000))
        precondition(guardRail.readTimeout(now: ms(4_020)) == TapGuard.readCeilingSeconds)
        precondition(guardRail.end(now: ms(4_020)) == 20)
        precondition(guardRail.callbackMs < TapGuard.slowCallbackMs)
        precondition(guardRail.interruptions == 1)

        // Pointer callbacks get a tighter deadline than keyboard work, so a
        // slow click or hover cannot approach the system's disable threshold.
        guardRail.begin("pointer", now: ms(5_000), budgetMs: TapGuard.pointerBudgetMs)
        precondition(guardRail.readTimeout(now: ms(5_000)) == TapGuard.readCeilingSeconds)
        if let timeout = guardRail.readTimeout(now: ms(5_060)) {
            precondition(abs(timeout - 0.06) < 0.0001)
        } else {
            preconditionFailure("Pointer budget should still have time at 60 ms")
        }
        precondition(guardRail.readTimeout(now: ms(5_120)) == nil)
        _ = guardRail.end(now: ms(5_120))

        return 19
    }

    /// Content is only recorded when the control was read and is not protected;
    /// a timed-out role is "unknown", never "safe".
    /// `hasOpenGesture` is what the pause reads: it is true while a press is
    /// pending or a drag is in progress, and false before any press, after a
    /// completed click or drag, and after the pause resets the pointer.
    private static func testHasOpenGesture() -> Int {
        func sample(_ ms: UInt64, _ x: CGFloat, number: Int64 = 1) -> PointerSample {
            PointerSample(timestamp: ms * 1_000_000, location: CGPoint(x: x, y: 165),
                          eventNumber: number, clickState: 1)
        }
        // Nothing open initially.
        var pointer = RecordingPointer()
        precondition(!pointer.hasOpenGesture, "a fresh pointer reported an open gesture")

        // Pending press: open until its release.
        precondition(pointer.press(sample(0, 135), button: 0) == .awaitingRelease)
        precondition(pointer.hasOpenGesture, "a pending press is not an open gesture")
        let (reason, click, _) = pointer.release(sample(20, 135))
        precondition(reason == .accepted && click != nil)
        precondition(!pointer.hasOpenGesture, "a completed click left an open gesture")

        // Drag in progress: open from the first dragged sample through release.
        // A new press after a debounce window (outside the 120 ms duplicate
        // window) is a fresh gesture; far enough away from the prior click.
        precondition(pointer.press(sample(300, 200), button: 0) == .awaitingRelease, "press before drag not awaiting release")
        precondition(pointer.hasOpenGesture, "press before drag not open")
        precondition(pointer.drag(sample(310, 230), modifiers: []) == .dragStarted, "drag not started")
        precondition(pointer.hasOpenGesture, "a drag in progress is not an open gesture")
        let (dragReason, dragClick, drag) = pointer.release(sample(330, 230))
        precondition(dragReason == .dragAccepted && dragClick == nil && drag != nil)
        precondition(!pointer.hasOpenGesture, "a completed drag left an open gesture")

        // The pause resets the pointer to a fresh one: no open gesture.
        precondition(pointer.press(sample(600, 135), button: 0) == .awaitingRelease)
        precondition(pointer.hasOpenGesture)
        pointer = RecordingPointer()
        precondition(!pointer.hasOpenGesture, "a reset pointer reported an open gesture")
        return 1
    }

    private static func testFocusVerdict() -> Int {
        // The read that timed out (the budget was spent) cannot vouch for safety.
        let timedOut = FocusVerdict.read(role: nil, roleFailed: true,
                                         subrole: nil, subroleFailed: true)
        precondition(!timedOut.classified)
        precondition(timedOut.text == .unknown)
        // A role that was read but names no secure input, with the subrole read
        // still missing, is also unknown: the subrole could be the secure one.
        let halfRead = FocusVerdict.read(role: "AXTextField", roleFailed: false,
                                         subrole: nil, subroleFailed: true)
        precondition(!halfRead.classified)
        precondition(halfRead.text == .unknown)
        // An element without a role at all is not something to type into.
        precondition(FocusVerdict.read(role: nil, roleFailed: false,
                                       subrole: nil, subroleFailed: false).text == .unknown)
        precondition(FocusVerdict.read(role: "", roleFailed: false,
                                       subrole: nil, subroleFailed: false).text == .unknown)
        // Both attributes answered: the ordinary field may receive text.
        let field = FocusVerdict.read(role: "AXTextField", roleFailed: false,
                                      subrole: nil, subroleFailed: false)
        precondition(field.classified && !field.secure)
        precondition(field.text == .record)
        // A protected control is a checkpoint even before the system-wide flag is
        // set, by role or by subrole.
        let secureRole = FocusVerdict.read(role: "AXSecureTextField", roleFailed: false,
                                           subrole: nil, subroleFailed: false)
        precondition(secureRole.text == .secure)
        let secureSubrole = FocusVerdict.read(role: "AXTextField", roleFailed: false,
                                              subrole: "AXSecureTextField", subroleFailed: false)
        precondition(secureSubrole.text == .secure)
        // A secure role decides even when the subrole read failed.
        let secureOnly = FocusVerdict.read(role: "AXSecureTextField", roleFailed: false,
                                           subrole: nil, subroleFailed: true)
        precondition(secureOnly.text == .secure)
        return 12
    }

    /// The callback and recovery path end to end, with a clock the slow work
    /// advances: reads stop at the deadline, the events keep their order, and a
    /// real disable still produces a blocking gap.
    private static func testTapCallbackPath() -> Int {
        final class Box { var now: UInt64 = 0; var lines: [String] = []; let lock = NSLock() }
        let box = Box()
        let writer = LineWriter { data in
            box.lock.lock()
            box.lines.append(String(decoding: data, as: UTF8.self).trimmingCharacters(in: .newlines))
            box.lock.unlock()
        }
        var guardRail = TapGuard()
        let clock: () -> UInt64 = { box.now }
        let advance: (UInt64) -> Void = { box.now += $0 * 1_000_000 }

        // A whole callback, the way the recorder runs it: work asks the guard for
        // time, and the guard hands out what is left.
        func callback(_ operation: String, _ work: () -> Void) -> Int {
            guardRail.begin(operation, now: clock())
            work()
            let spent = guardRail.end(now: clock())
            if spent >= TapGuard.slowCallbackMs {
                writer.append(Data("TAP_SLOW_CALLBACK:\(operation):\(spent)\n".utf8))
            }
            return spent
        }

        // 1. A normal event.
        _ = callback("hover") {
            precondition(guardRail.readTimeout(now: clock()) != nil)
            advance(12)
            writer.append(Data("event:hover1\n".utf8))
        }

        // 2. A slow accessibility read: it keeps starting reads until the guard
        //    refuses, so the work — not just the check — is bounded.
        var reads = 0
        _ = callback("pointer") {
            while guardRail.readTimeout(now: clock()) != nil {
                reads += 1
                advance(40)
            }
            writer.append(Data("event:click2\n".utf8))
        }
        // Eight reads of 40 ms fit the 300 ms budget; the ninth would start past
        // it, and the guard refuses it while the callback is still running.
        precondition(reads == 8, "reads must stop at the 300 ms deadline, saw \(reads)")

        // 3. The system disabled the tap: the gap is what blocks replay, and the
        //    callback after it keeps delivering.
        guardRail.begin("event", now: clock())
        let notice = guardRail.interrupted(reason: "timeout")
        precondition(notice.count == 1)
        precondition(notice.lastOperation == "pointer")
        writer.append(Data("gap:tap_interrupted\n".utf8))
        _ = guardRail.end(now: clock())

        // 4. Recovered: two more events, in order.
        for index in 3...4 {
            _ = callback("key") {
                precondition(guardRail.readTimeout(now: clock()) != nil)
                advance(8)
                writer.append(Data("event:key\(index)\n".utf8))
            }
        }

        writer.flush()
        box.lock.lock()
        let lines = box.lines
        box.lock.unlock()
        // The slow callback's warning follows the line its work produced, exactly
        // as the recorder emits it, and nothing after the interruption is lost or
        // reordered.
        precondition(lines == [
            "event:hover1", "event:click2", "TAP_SLOW_CALLBACK:pointer:320",
            "gap:tap_interrupted", "event:key3", "event:key4",
        ], "unexpected output order: \(lines)")
        return 6
    }

    private static func testSequences(emitTrace: Bool) throws -> Int {
        typealias Event = PointerObservation.Event
        typealias Reason = PointerObservation.Reason
        typealias Input = (event: Event, sample: PointerSample)

        func input(_ event: Event, _ ms: UInt64, _ number: Int64, x: CGFloat = 135, state: Int64 = 1) -> Input {
            (event, PointerSample(timestamp: ms * 1_000_000, location: CGPoint(x: x, y: 165),
                                  eventNumber: number, clickState: state))
        }

        func scenario(_ name: String, _ inputs: [Input], _ reasons: [Reason],
                      _ clickNumbers: [Int64], counts: [Int64] = [])
            -> (name: String, inputs: [Input], reasons: [Reason], clickNumbers: [Int64],
                counts: [Int64]) {
            (name, inputs, reasons, clickNumbers,
             counts.isEmpty ? clickNumbers.map { _ in 1 } : counts)
        }
        let burst = (0..<5).map { input(.down, UInt64($0 * 10), Int64($0 + 1)) }
        let pairedBurst: [Input] = burst.flatMap { down -> [Input] in
            let releaseMs = down.sample.timestamp / 1_000_000 + 4
            return [down, input(.up, releaseMs, down.sample.eventNumber)]
        }
        let repeatedPair: [Reason] = [.duplicateDown, .unmatchedUp]
        let cases = [
            scenario("single click", [input(.down, 0, 1), input(.up, 10, 1, x: 136)],
             [.awaitingRelease, .accepted], [1]),
            scenario("five overlapping downs", burst + [input(.up, 50, 5), input(.up, 51, 1)],
             [.awaitingRelease, .duplicateDown, .duplicateDown, .duplicateDown, .duplicateDown, .accepted, .unmatchedUp],
             [1]),
            scenario("five complete pairs in a burst", pairedBurst,
             [.awaitingRelease, .accepted] + repeatedPair + repeatedPair + repeatedPair + repeatedPair,
             [1]),
            scenario("double click", [input(.down, 0, 1), input(.up, 10, 1),
                              input(.down, 140, 2, state: 2), input(.up, 150, 2, state: 2)],
             [.awaitingRelease, .accepted, .awaitingRelease, .accepted], [1, 2], counts: [1, 2]),
            scenario("triple click", [input(.down, 0, 1), input(.up, 10, 1),
                              input(.down, 140, 2, state: 2), input(.up, 150, 2, state: 2),
                              input(.down, 280, 3, state: 3), input(.up, 290, 3, state: 3)],
             [.awaitingRelease, .accepted, .awaitingRelease, .accepted, .awaitingRelease, .accepted],
             [1, 2, 3], counts: [1, 2, 3]),
            scenario("four fast clicks clamp to a triple click",
             [input(.down, 0, 1), input(.up, 10, 1),
              input(.down, 140, 2, state: 2), input(.up, 150, 2, state: 2),
              input(.down, 280, 3, state: 3), input(.up, 290, 3, state: 3),
              input(.down, 420, 4, state: 4), input(.up, 430, 4, state: 4)],
             [.awaitingRelease, .accepted, .awaitingRelease, .accepted, .awaitingRelease, .accepted,
              .awaitingRelease, .accepted], [1, 2, 3, 4], counts: [1, 2, 3, 3]),
            scenario("two independent clicks 300 ms apart", [input(.down, 0, 1), input(.up, 10, 1),
                                                      input(.down, 300, 2), input(.up, 310, 2)],
             [.awaitingRelease, .accepted, .awaitingRelease, .accepted], [1, 2]),
            scenario("three fast clicks at distinct positions", [input(.down, 0, 1), input(.up, 10, 1),
                                                         input(.down, 20, 2, x: 138), input(.up, 30, 2, x: 138),
                                                         input(.down, 40, 3, x: 141), input(.up, 50, 3, x: 141)],
             [.awaitingRelease, .accepted, .awaitingRelease, .accepted, .awaitingRelease, .accepted], [1, 2, 3]),
            scenario("exactly 120 ms and 3 px thresholds", [input(.down, 0, 1), input(.up, 10, 1, x: 138),
                                                     input(.down, 120, 2), input(.up, 130, 2)],
             [.awaitingRelease, .accepted, .awaitingRelease, .accepted], [1, 2]),
            scenario("drag returns to origin", [input(.down, 0, 1), input(.drag, 10, 1, x: 155),
                                         input(.drag, 20, 1), input(.up, 30, 1)],
             [.awaitingRelease, .dragStarted, .dragging, .dragAccepted], []),
            scenario("release away from origin without a dragged event",
                     [input(.down, 0, 1), input(.up, 10, 1, x: 155)],
             [.awaitingRelease, .dragAccepted], []),
            scenario("up must belong to the press", [input(.up, 0, 1), input(.down, 10, 2),
                                             input(.up, 20, 1), input(.up, 30, 2)],
             [.unmatchedUp, .awaitingRelease, .unmatchedUp, .accepted], [2]),
        ]
        for scenario in cases {
            var pointer = RecordingPointer()
            var reasons: [Reason] = []
            var clicks: [RecordingPointer.Click] = []
            var drags: [RecordingPointer.Drag] = []
            for input in scenario.inputs {
                let reason: Reason
                let click: RecordingPointer.Click?
                let drag: RecordingPointer.Drag?
                switch input.event {
                case .down:
                    reason = pointer.press(input.sample, button: 0, modifiers: [])
                    click = nil
                    drag = nil
                case .up: (reason, click, drag) = pointer.release(input.sample)
                case .drag: (reason, click, drag) = (pointer.drag(input.sample, modifiers: []), nil, nil)
                }
                reasons.append(reason)
                if reason == .accepted, let click { clicks.append(click) }
                if reason == .dragAccepted, let drag { drags.append(drag) }
                let observation = PointerObservation(
                    phase: .recording, event: input.event, plainClick: input.event == .down,
                    recorderEvent: false, overIndicator: false, hitWindow: 1234, targetWindow: 1234,
                    targetAppFrontmost: true, frontWindow: 1234, button: 0
                )
                let row = observation.trace(sample: input.sample, reason: reason, down: click?.down,
                                            seenAtMs: 1_700_000_000_000, button: 0, modifierFlags: 0, quartzWindow: 1234)
                precondition(row["reason"] as? String == reason.rawValue)
                precondition(row["clickState"] as? Int64 == input.sample.clickState)
                precondition(row["eventNumber"] as? Int64 == input.sample.eventNumber)
                precondition(row["suppressed"] as? Bool == (reason == .duplicateDown))
                precondition(row["downId"] as? String == click?.down.traceId)
                if emitTrace {
                    let line = try JSONSerialization.data(withJSONObject: row, options: [.sortedKeys])
                    print(String(decoding: line, as: UTF8.self))
                }
            }
            precondition(reasons == scenario.reasons, "Unexpected decisions for \(scenario.name): \(reasons)")
            let expectedDowns = scenario.inputs.filter { $0.event == .down && scenario.clickNumbers.contains($0.sample.eventNumber) }
            precondition(clicks.map(\.down.eventNumber) == scenario.clickNumbers, "Unexpected clicks for \(scenario.name)")
            precondition(zip(clicks, expectedDowns).allSatisfy { $0.down.squaredDistance(to: $1.sample) == 0 },
                         "Click moved from its press location")
            precondition(clicks.map(\.count) == scenario.counts, "Unexpected click counts for \(scenario.name)")
            let expectedDrags = scenario.reasons.filter { $0 == .dragAccepted }.count
            precondition(drags.count == expectedDrags, "Unexpected drags for \(scenario.name)")
        }
        return cases.count + testDrags()
    }

    private static func testGlobalClickEvidence() -> Int {
        let finderPID: Int32 = 198
        let finderWindow = 1234
        let finder: [String: Any] = [
            "app": "com.apple.finder", "pid": Int(finderPID), "windowNumber": finderWindow,
            "windowTitle": "Downloads", "role": "AXRow", "name": "Example.pkg", "pressable": true,
        ]
        let finderTarget = GlobalPointerTarget(eventWindow: finderWindow, liveWindow: finderWindow,
                                               destination: finderPID, predatesFocus: false)
        precondition(finderTarget.canReadAX)
        let finderEvidence = GlobalPointerEvidence(owner: finder, focusGeneration: 3, secureEvidence: [],
                                                    targetMatches: finderTarget.matches(ownerPID: finderPID),
                                                    isFocused: true, axOwnerMatches: true)
        let start: UInt64 = 10_000_000_000
        func click(_ pointer: inout RecordingPointer, at ms: UInt64, seen: Int, number: Int64 = 1,
                   count: Int64 = 1, button: Int64 = 0, evidence: GlobalPointerEvidence) -> [String: Any] {
            let point = CGPoint(x: 135, y: 165)
            let down = PointerSample(timestamp: start + ms * 1_000_000, location: point,
                                     eventNumber: number, clickState: count)
            let up = PointerSample(timestamp: down.timestamp + 10_000_000, location: point,
                                   eventNumber: number, clickState: count)
            precondition(pointer.press(down, button: button) == .awaitingRelease)
            let (reason, click, _) = pointer.release(up)
            guard reason == .accepted, let click, let t = click.elapsedMilliseconds(since: start) else {
                preconditionFailure("Expected the press and release to make a click")
            }
            return click.payload(t: t, seen: seen, evidence: evidence)
        }

        // A callback processed 1.9 s after the click keeps its complete owner and input evidence.
        var pointer = RecordingPointer()
        let delayed = click(&pointer, at: 100, seen: 2_000, evidence: finderEvidence)
        precondition(delayed["kind"] as? String == "click" && delayed["decision"] as? String == "record")
        precondition(delayed["gapCode"] == nil && delayed["point"] as? [Int] == [135, 165])
        precondition(delayed["button"] as? String == "left" && delayed["count"] as? Int == 1)
        precondition((delayed["owner"] as? NSDictionary)?.isEqual(to: finder) == true)

        // The second click arrives after the live hit changed. Quartz still
        // names Finder, so the point survives without taking another window's AX data.
        let queuedTarget = GlobalPointerTarget(eventWindow: finderWindow, liveWindow: 5678,
                                               destination: finderPID, predatesFocus: false)
        precondition(queuedTarget.window == finderWindow && !queuedTarget.canReadAX)
        var pointOwner = finder
        pointOwner["role"] = nil
        pointOwner["name"] = nil
        pointOwner["pressable"] = false
        let pointEvidence = GlobalPointerEvidence(owner: pointOwner, focusGeneration: 3, secureEvidence: [],
                                                   targetMatches: queuedTarget.matches(ownerPID: finderPID),
                                                   isFocused: true, axOwnerMatches: nil)
        let second = click(&pointer, at: 240, seen: 3_100, number: 2, count: 2, evidence: pointEvidence)
        let doubleClick = [delayed, second]
        precondition(doubleClick.map { $0["t"] as? Int } == [100, 240])
        precondition(doubleClick.map { $0["count"] as? Int } == [1, 2])
        precondition(doubleClick.allSatisfy { $0["decision"] as? String == "record" && $0["gapCode"] == nil })
        precondition((second["owner"] as? NSDictionary)?.isEqual(to: pointOwner) == true)

        // With no event window and a newer focus observation, the live hit
        // cannot identify the original click. The gap keeps its coordinates.
        let missing = GlobalPointerTarget(eventWindow: nil, liveWindow: 5678, destination: nil, predatesFocus: true)
        precondition(missing.window == nil)
        let missingEvidence = GlobalPointerEvidence(owner: ["pressable": false], focusGeneration: 4, secureEvidence: [],
                                                     targetMatches: missing.matches(ownerPID: finderPID),
                                                     isFocused: false, axOwnerMatches: nil)
        let gap = click(&pointer, at: 400, seen: 3_800, number: 3, button: 1, evidence: missingEvidence)
        precondition(gap["kind"] as? String == "click" && gap["decision"] as? String == "gap")
        precondition(gap["gapCode"] as? String == "CAPTURE_SCOPE_UNVERIFIED")
        precondition(gap["point"] as? [Int] == [135, 165] && gap["button"] as? String == "right")
        let missingOwner = gap["owner"] as? [String: Any]
        precondition(gap["count"] as? Int == 1 && missingOwner?["app"] == nil)
        precondition(missingOwner?["pid"] == nil && missingOwner?["windowNumber"] == nil)

        let conflicting = GlobalPointerTarget(eventWindow: finderWindow, liveWindow: finderWindow,
                                                destination: 23, predatesFocus: false)
        let conflictingEvidence = GlobalPointerEvidence(owner: finder, focusGeneration: 3, secureEvidence: [],
                                                         targetMatches: conflicting.matches(ownerPID: finderPID),
                                                         isFocused: true, axOwnerMatches: nil)
        precondition(conflictingEvidence.fields(forClick: true)["gapCode"] as? String == "CAPTURE_SCOPE_UNVERIFIED")
        let conflictingAX = GlobalPointerEvidence(owner: finder, focusGeneration: 3, secureEvidence: [],
                                                   targetMatches: true, isFocused: true, axOwnerMatches: false)
        precondition(conflictingAX.fields(forClick: true)["gapCode"] as? String == "CAPTURE_SCOPE_UNVERIFIED")

        // A scroll has no click-through risk: the pointer's window matching
        // the focused window is its proof. AX can be momentarily unreadable
        // while Finder repaints a folder switch, and that unreadable answer
        // must not turn every scroll sample of the gesture into a gap.
        precondition(pointEvidence.fields(forClick: false)["decision"] as? String == "record")
        precondition(pointEvidence.fields(forClick: false)["gapCode"] == nil)
        precondition(conflictingAX.fields(forClick: false)["gapCode"] as? String == "CAPTURE_SCOPE_UNVERIFIED")

        let secure = GlobalPointerEvidence(owner: pointOwner, focusGeneration: 3,
                                            secureEvidence: ["system_secure_input"], targetMatches: true,
                                            isFocused: true, axOwnerMatches: nil)
        precondition(secure.fields(forClick: true)["gapCode"] as? String == "SECURE_INPUT")

        // A context menu is its own window owned by the app, so the menu is
        // never the focused window. The item the user pressed is still a proven
        // action: it names the step and keeps the window that opened the menu.
        let menuItem: [String: Any] = [
            "app": "com.apple.finder", "pid": Int(finderPID), "windowNumber": finderWindow,
            "windowTitle": "Downloads", "role": "AXMenuItem", "name": "重命名", "pressable": true,
        ]
        var menuEvidence = GlobalPointerEvidence(owner: menuItem, focusGeneration: 3, secureEvidence: [],
                                                  targetMatches: true, isFocused: false, axOwnerMatches: true)
        menuEvidence.menuAction = true
        let menuFields = menuEvidence.fields(forClick: true)
        precondition(menuFields["decision"] as? String == "record", "a menu item press became a gap")
        precondition(menuFields["gapCode"] == nil)
        // The same unfocused item without menu proof is not a press the recorder
        // can attribute; only the menu path earns the record.
        let unfocusedItem = GlobalPointerEvidence(owner: menuItem, focusGeneration: 3, secureEvidence: [],
                                                   targetMatches: true, isFocused: false, axOwnerMatches: true)
        precondition(unfocusedItem.fields(forClick: true)["gapCode"] as? String == "CAPTURE_SCOPE_UNVERIFIED")

        // An unfocused Installer button still carries its exact click-time
        // identity even though its window has not yet become the active scope.
        let installerOwner: [String: Any] = [
            "app": "com.apple.installer", "pid": 300, "windowNumber": 52,
            "windowTitle": "安装aTrust", "role": "AXButton", "name": "同意", "pressable": true,
        ]
        var installerHit = PointerIdentity(role: "AXButton", name: "同意")
        installerHit.identifier = "agree"
        installerHit.bounds = CGRect(origin: CGPoint(x: 850, y: 440), size: CGSize(width: 108, height: 66))
        var installerEvidence = GlobalPointerEvidence(owner: installerOwner, focusGeneration: 4,
                                                       secureEvidence: [], targetMatches: true,
                                                       isFocused: false, axOwnerMatches: true)
        installerEvidence.hit = installerHit
        let installerFields = installerEvidence.fields(forClick: true)
        precondition(installerFields["decision"] as? String == "gap")
        precondition(installerFields["gapCode"] as? String == "CAPTURE_SCOPE_UNVERIFIED")
        let hit = installerFields["hit"] as? [String: Any]
        precondition(hit?["role"] as? String == "AXButton")
        precondition(hit?["name"] as? String == "同意")
        precondition(hit?["identifier"] as? String == "agree")
        precondition(hit?["bounds"] as? [Int] == [850, 440, 108, 66])
        precondition(installerEvidence.fields(forClick: false)["hit"] == nil)

        // A hit without matching ownership, safe-input proof and complete
        // geometry is never emitted as an address a replay could follow.
        let secureHit = GlobalPointerEvidence(owner: installerOwner, focusGeneration: 4,
                                               secureEvidence: ["secure_control"], targetMatches: true,
                                               isFocused: false, axOwnerMatches: true, hit: installerHit)
        precondition(secureHit.fields(forClick: true)["hit"] == nil)
        let mismatchedHit = GlobalPointerEvidence(owner: installerOwner, focusGeneration: 4,
                                                   secureEvidence: [], targetMatches: true,
                                                   isFocused: false, axOwnerMatches: false, hit: installerHit)
        precondition(mismatchedHit.fields(forClick: true)["hit"] == nil)
        var unpositionedHit = installerHit
        unpositionedHit.bounds = nil
        var missingGeometry = installerEvidence
        missingGeometry.hit = unpositionedHit
        precondition(missingGeometry.fields(forClick: true)["hit"] == nil)

        // Malformed AX geometry is dropped before it can reach the strict
        // protocol parser: NaN would trap the integer conversion, and a zero or
        // out-of-range frame would make the parser reject the whole event line.
        func invalidGeometry(_ bounds: CGRect) -> GlobalPointerEvidence {
            var evidence = installerEvidence
            var hit = installerHit
            hit.bounds = bounds
            evidence.hit = hit
            return evidence
        }
        let invalidFrames = [
            CGRect(origin: CGPoint(x: .nan, y: 440), size: CGSize(width: 108, height: 66)),
            CGRect(origin: CGPoint(x: 850, y: .infinity), size: CGSize(width: 108, height: 66)),
            CGRect(origin: CGPoint(x: 850, y: 440), size: CGSize(width: 0, height: 66)),
            CGRect(origin: CGPoint(x: 850, y: 440), size: CGSize(width: 108, height: -3)),
            CGRect(origin: CGPoint(x: 100_001, y: 440), size: CGSize(width: 108, height: 66)),
            CGRect(origin: CGPoint(x: 850, y: 440), size: CGSize(width: 100_001, height: 66)),
        ]
        for frame in invalidFrames {
            precondition(invalidGeometry(frame).fields(forClick: true)["hit"] == nil)
        }
        var longRole = installerHit
        longRole.role = String(repeating: "A", count: 129)
        var longRoleEvidence = installerEvidence
        longRoleEvidence.hit = longRole
        precondition(longRoleEvidence.fields(forClick: true)["hit"] == nil)

        // A non-BMP name is cut by UTF-16 units, the unit the protocol counts.
        var wideName = installerHit
        wideName.name = String(repeating: "😀", count: 200)
        var wideNameEvidence = installerEvidence
        wideNameEvidence.hit = wideName
        let boundedName = (wideNameEvidence.fields(forClick: true)["hit"] as? [String: Any])?["name"] as? String
        precondition(boundedName != nil && boundedName!.utf16.count <= 256)

        return 14
    }

    /// Finder names the clicked file, not the anonymous field under the
    /// pointer: a role alone would make a replay hit any look-alike.
    private static func testPointerIdentity() -> Int {
        let image = PointerElement(role: "AXImage", name: "manifest.json")
        precondition(PointerIdentityResolver.resolve(hit: image, ancestors: [])
            == PointerIdentity(role: "AXImage", name: "manifest.json"))

        // The name lives on the enclosing row, which is what the click means.
        let field = PointerElement(role: "AXTextField", name: nil)
        let row = PointerElement(role: "AXRow", name: "manifest.json")
        let cell = PointerElement(role: "AXCell", name: nil)
        precondition(PointerIdentityResolver.resolve(hit: field, ancestors: [row, cell])
            == PointerIdentity(role: "AXRow", name: "manifest.json"))

        // A named static text label names the file it labels.
        let label = PointerElement(role: "AXStaticText", name: "notes.txt")
        precondition(PointerIdentityResolver.resolve(hit: label, ancestors: [cell, row])
            == PointerIdentity(role: "AXStaticText", name: "notes.txt"))

        // A wrapper never becomes the target; an unnamed chain proves no name.
        let toolbar = PointerElement(role: "AXToolbar", name: "Downloads")
        let group = PointerElement(role: "AXGroup", name: "列")
        precondition(PointerIdentityResolver.resolve(hit: field, ancestors: [group, toolbar])
            == PointerIdentity(role: "AXTextField", name: nil))
        precondition(PointerIdentityResolver.resolve(hit: PointerElement(role: nil, name: nil), ancestors: []) == nil)
        return 5
    }

    /// A list view row's own name joins its columns; only the file itself names
    /// the item, so the date/size/kind description never becomes a target.
    private static func testFileItemIdentity() -> Int {
        // AXFilename is the file's display name and wins over everything else.
        precondition(PointerFileItem.name(filename: "manifest.json", url: "index.html", column: "今天 21:36")
            == "manifest.json")
        // Without it, the file URL's last path component is the same name.
        precondition(PointerFileItem.name(filename: nil, url: "manifest.json", column: "今天 21:36")
            == "manifest.json")
        // The name column's text field is the remaining source.
        precondition(PointerFileItem.name(filename: nil, url: nil, column: "manifest.json") == "manifest.json")
        // A row that names no file stays unnamed instead of taking its columns.
        precondition(PointerFileItem.name(filename: nil, url: nil, column: nil) == nil)
        precondition(PointerFileItem.name(filename: "  ", url: "", column: "\n") == nil)
        // A value is a display name, never a document.
        precondition(PointerFileItem.name(filename: nil, url: nil, column: String(repeating: "a", count: 257)) == nil)
        // Outline rows are treeitems in every window tree, so replay finds them.
        precondition(PointerIdentityResolver.snapshotRole("AXOutlineRow") == "treeitem")
        precondition(PointerIdentityResolver.snapshotRole("AXRow") == "AXRow")
        precondition(PointerIdentityResolver.snapshotRole("AXCell") == "AXCell")
        return 9
    }

    /// Drag sampling, endpoints and duration are asserted directly: a wrong
    /// path or duration would replay a different gesture than the recorded one.
    private static func testDrags() -> Int {
        func sample(_ ms: UInt64, _ x: CGFloat, _ number: Int64 = 1) -> PointerSample {
            PointerSample(timestamp: ms * 1_000_000, location: CGPoint(x: x, y: 165),
                          eventNumber: number, clickState: 1)
        }

        // A movement below the 3 pt threshold stays a click.
        var below = RecordingPointer()
        precondition(below.press(sample(0, 135), button: 0) == .awaitingRelease)
        precondition(below.drag(sample(10, 137), modifiers: []) == .dragObserved)
        let (belowReason, belowClick, belowDrag) = below.release(sample(20, 137))
        precondition(belowReason == .accepted && belowClick != nil && belowDrag == nil)

        // Distance and time sampling: 4 px in 5 ms is not a sample, 10 px is, and
        // a 20 ms pause at the same place is. Endpoints never enter the path.
        var pointer = RecordingPointer()
        precondition(pointer.press(sample(0, 135), button: 0) == .awaitingRelease)
        precondition(pointer.drag(sample(5, 139), modifiers: []) == .dragStarted)
        precondition(pointer.drag(sample(20, 145), modifiers: []) == .dragging)
        precondition(pointer.drag(sample(25, 147), modifiers: []) == .dragging)
        let (reason, click, drag) = pointer.release(sample(40, 150))
        precondition(reason == .dragAccepted && click == nil)
        guard let drag else { preconditionFailure("A drag must produce a drag record") }
        precondition(drag.from.location.x == 135, "Drag must keep its press origin")
        precondition(drag.to.location.x == 150, "Drag must keep its release point")
        precondition(drag.path.map(\.location.x) == [145], "Unexpected sampled path \(drag.path.map(\.location.x))")
        precondition(drag.durationMs == 40, "Unexpected drag duration \(drag.durationMs)")
        precondition(drag.button == 0)

        // A modifier drag keeps the modifiers so the CLI can refuse to replay it
        // instead of silently turning a copy-drag into a move-drag.
        var modified = RecordingPointer()
        precondition(modified.press(sample(0, 135), button: 0, modifiers: ["alt"]) == .awaitingRelease)
        precondition(modified.drag(sample(10, 160), modifiers: []) == .dragStarted)
        let (modifiedReason, _, modifiedDrag) = modified.release(sample(20, 160))
        precondition(modifiedReason == .dragAccepted && modifiedDrag?.modifiers == ["alt"])

        // The path is capped instead of growing without bound.
        var long = RecordingPointer()
        precondition(long.press(sample(0, 135), button: 0) == .awaitingRelease)
        for index in 1...80 {
            _ = long.drag(sample(UInt64(index * 20), 135 + CGFloat(index * 10)), modifiers: [])
        }
        let (longReason, _, longDrag) = long.release(sample(1700, 935))
        precondition(longReason == .dragAccepted && longDrag?.path.count == 64)
        return 3
    }

    /// Hover is a settled dwell, not a single move sample. Each assertion is a
    /// real tracker sequence: a short pass, a settled dwell, a moved-away point,
    /// the latest position reported by a move and by the timer, and a reset.
    private static func testHover() -> Int {
        func ms(_ value: UInt64) -> UInt64 { value * 1_000_000 }

        // A 200 ms pass never becomes a hover, and the latest sample is kept.
        var passing = HoverTracker()
        precondition(passing.sample(location: CGPoint(x: 10, y: 10), timestamp: ms(0)) == nil)
        precondition(passing.sample(location: CGPoint(x: 11, y: 10), timestamp: ms(200)) == nil)
        precondition(passing.flush(now: ms(250)) == nil)
        precondition(passing.location?.x == 11)

        // A settled point reports once with its dwell, then stays quiet.
        var settled = HoverTracker()
        precondition(settled.sample(location: CGPoint(x: 40, y: 50), timestamp: ms(0)) == nil)
        precondition(settled.sample(location: CGPoint(x: 41, y: 50), timestamp: ms(400)) == 400)
        precondition(settled.location?.x == 41)
        precondition(settled.sample(location: CGPoint(x: 41, y: 51), timestamp: ms(900)) == nil)
        precondition(settled.flush(now: ms(1200)) == nil)
        precondition(settled.location?.y == 51)

        // A move inside the radius keeps the dwell's clock but the step reports
        // where the pointer stopped, not the sample that opened the dwell.
        var drifted = HoverTracker()
        precondition(drifted.sample(location: CGPoint(x: 40, y: 50), timestamp: ms(0)) == nil)
        precondition(drifted.sample(location: CGPoint(x: 41, y: 50), timestamp: ms(150)) == nil)
        precondition(drifted.sample(location: CGPoint(x: 42, y: 50), timestamp: ms(400)) == 400)
        precondition(drifted.location?.x == 42 && drifted.location?.y == 50)

        // The timer callback (a pointer that stopped moving) reports the last
        // position inside the radius too.
        var flushed = HoverTracker()
        precondition(flushed.sample(location: CGPoint(x: 40, y: 50), timestamp: ms(0)) == nil)
        precondition(flushed.sample(location: CGPoint(x: 41.5, y: 50), timestamp: ms(120)) == nil)
        precondition(flushed.location?.x == 41.5)
        precondition(flushed.flush(now: ms(400)) == 400)
        precondition(flushed.location?.x == 41.5)

        // Moving beyond the radius starts a new dwell anchored at the new point.
        var moved = HoverTracker()
        precondition(moved.sample(location: CGPoint(x: 10, y: 10), timestamp: ms(0)) == nil)
        precondition(moved.sample(location: CGPoint(x: 50, y: 10), timestamp: ms(500)) == nil)
        precondition(moved.location?.x == 50)
        precondition(moved.flush(now: ms(900)) == 400)

        // A reset (pause, press, other window) discards the pending dwell.
        var reset = HoverTracker()
        precondition(reset.sample(location: CGPoint(x: 10, y: 10), timestamp: ms(0)) == nil)
        reset.reset()
        precondition(reset.flush(now: ms(1000)) == nil)
        return 6
    }

    /// A hover is stored in the same Quartz space as a click (origin top-left);
    /// the AppKit flip exists only for the window hit test. The cases drive
    /// `HoverRecorder` — the type both production paths call — so the sample
    /// path and the timer flush are each asserted to hand out exactly one step,
    /// with the Quartz point in the payload and the AppKit point for the hit
    /// test. `receiveHover`/`flushHover` only add the AppKit guards and emit.
    private static func testHoverEmission() -> Int {
        func ms(_ value: UInt64) -> UInt64 { value * 1_000_000 }
        let screenHeight: CGFloat = 956
        let s7 = CGPoint(x: 604, y: 671)
        let s8 = CGPoint(x: 603, y: 634)

        // A pass shorter than the dwell never becomes a hover, by either path.
        var passing = HoverRecorder()
        precondition(passing.sample(location: s7, timestamp: ms(0), primaryScreenHeight: screenHeight) == nil)
        precondition(passing.sample(location: CGPoint(x: 606, y: 671), timestamp: ms(200),
                                    primaryScreenHeight: screenHeight) == nil)
        precondition(passing.flush(now: ms(250), primaryScreenHeight: screenHeight) == nil)

        // Sample-triggered path, the s7 hover of global-9d815eb5: the pointer
        // rested at Quartz (604, 671) on a 956 pt screen.
        var settled = HoverRecorder()
        precondition(settled.sample(location: s7, timestamp: ms(0), primaryScreenHeight: screenHeight) == nil)
        let sampled = settled.sample(location: s7, timestamp: ms(319), primaryScreenHeight: screenHeight)
        let sampledRow = sampled?.payload(t: 5699, seen: 1_700_000_000_000) ?? [:]
        precondition(sampled?.dwellMs == 319)
        precondition(sampledRow["point"] as? [Int] == [604, 671], "hover must store the Quartz point")
        precondition(sampledRow["point"] as? [Int] != [604, 285], "hover must not store the AppKit point")
        precondition(sampled?.hitPoint.x == 604 && sampled?.hitPoint.y == 285, "hit test keeps the AppKit point")
        precondition(sampledRow["dwellMs"] as? Int == 319)
        // One dwell never reports twice: neither a later sample nor the timer.
        precondition(settled.sample(location: s7, timestamp: ms(600), primaryScreenHeight: screenHeight) == nil)
        precondition(settled.flush(now: ms(700), primaryScreenHeight: screenHeight) == nil)

        // Timer flush path, the s8 hover: one sample, then the pointer stops and
        // no further sample arrives, so only the session timer can report it.
        var flushed = HoverRecorder()
        precondition(flushed.sample(location: s8, timestamp: ms(0), primaryScreenHeight: screenHeight) == nil)
        let flushedOver = flushed.flush(now: ms(405), primaryScreenHeight: screenHeight)
        let flushedRow = flushedOver?.payload(t: 6621, seen: 1_700_000_000_000) ?? [:]
        precondition(flushedOver?.dwellMs == 405)
        precondition(flushedRow["point"] as? [Int] == [603, 634])
        precondition(flushedOver?.hitPoint.x == 603 && flushedOver?.hitPoint.y == 322)
        precondition(flushed.flush(now: ms(900), primaryScreenHeight: screenHeight) == nil)

        // A pause or a press resets the pending dwell: no hover comes out of it.
        var paused = HoverRecorder()
        precondition(paused.sample(location: s7, timestamp: ms(0), primaryScreenHeight: screenHeight) == nil)
        paused.reset()
        precondition(paused.flush(now: ms(900), primaryScreenHeight: screenHeight) == nil)
        precondition(paused.sample(location: s7, timestamp: ms(950), primaryScreenHeight: screenHeight) == nil)

        // The same physical spot clicked at the same moment writes the same
        // number: a hover and a click share one coordinate space.
        let click = RecordingPointer.Click(
            down: PointerSample(timestamp: 0, location: s7, eventNumber: 1, clickState: 1),
            button: 0, count: 1, truncated: false)
        precondition(click.payload(t: 0, seen: 0)["point"] as? [Int] == sampledRow["point"] as? [Int])

        // The stored point does not depend on the screen height; the hit-test
        // point does, because AppKit measures up from the primary screen's bottom.
        precondition(sampledRow["point"] as? [Int] ==
                     HoverEmission(dwellMs: 319, screenPoint: s7, primaryScreenHeight: 1080).payloadPoint)
        let tall = HoverEmission(dwellMs: 319, screenPoint: s7, primaryScreenHeight: 1080)
        precondition(tall.hitPoint.x == 604 && tall.hitPoint.y == 409)

        // Global capture merges the ownership evidence without touching the point.
        let evidenced = sampled?.payload(t: 5699, seen: 1,
                                         evidence: ["decision": "record", "owner": ["role": "AXWindow"]]) ?? [:]
        precondition(evidenced["point"] as? [Int] == [604, 671])
        precondition(evidenced["decision"] as? String == "record")

        // The dwell clamp and the rounding are unchanged.
        let plain = HoverEmission(dwellMs: 120, screenPoint: CGPoint(x: 604.4, y: 671.6),
                                  primaryScreenHeight: screenHeight)
        precondition(plain.payloadPoint == [604, 672])
        precondition(plain.payload(t: 0, seen: 0)["dwellMs"] as? Int == 300)
        precondition(HoverEmission(dwellMs: 90_000, screenPoint: s7, primaryScreenHeight: screenHeight)
            .payload(t: 0, seen: 0)["dwellMs"] as? Int == 60_000)
        return 6
    }

    /// The capture helper reports the roles walked from the clicked element
    /// upward. Only a walk that reached the window is a path replay can follow.
    private static func testRecordedPath() -> Int {
        // A deep Electron page: 32 roles up to the window. The old helper
        // stopped at 16 and reported its last 16 roles with no window root.
        let deep = ["statictext", "heading"] + Array(repeating: "group", count: 25) + ["webarea"]
            + Array(repeating: "group", count: 5) + ["window"]
        let rooted = RecordedPath.rooted(deep, stoppedAt: "AXWindow")
        precondition(rooted?.count == deep.count && rooted?.first == "window" && rooted?.last == "statictext")
        precondition(rooted == deep.reversed())

        // A walk cut off at its depth bound never stopped at a window.
        let truncated = Array(deep.prefix(51))
        precondition(RecordedPath.rooted(truncated, stoppedAt: nil) == nil)

        // Stopping at `AXApplication` is not a window root; the window roles
        // recorded but the application above them is not part of a window tree.
        let app = ["statictext"] + Array(repeating: "group", count: 5) + ["window", "application"]
        precondition(RecordedPath.rooted(app, stoppedAt: "AXApplication") == nil)

        // A window with no element under it is not a path to an element.
        precondition(RecordedPath.rooted(["window"], stoppedAt: "AXWindow") == nil)
        precondition(RecordedPath.rooted([], stoppedAt: "AXWindow") == nil)

        // A walk that stopped at its bound after visiting a window role can
        // only happen if the loop hit the bound on the window itself, which
        // never reports a window stop.
        precondition(RecordedPath.rooted(["window", "group"], stoppedAt: nil) == nil)
        precondition(RecordedPath.rooted(["window", "group"], stoppedAt: "AXWindow") == nil)

        // The bound the walk uses holds one more role than the driver's depth 50.
        precondition(RecordedPath.maxDepth == 51)
        return 7
    }
}
