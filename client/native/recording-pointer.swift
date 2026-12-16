import Foundation

struct PointerSample {
    let timestamp: UInt64
    let location: CGPoint
    let eventNumber: Int64
    let clickState: Int64

    var traceId: String { "\(timestamp):\(eventNumber)" }

    func squaredDistance(to other: PointerSample) -> CGFloat {
        let x = location.x - other.location.x
        let y = location.y - other.location.y
        return x * x + y * y
    }
}

/// One tap callback's single deadline, and the two facts the recorder reports
/// about it.
///
/// macOS disables an event tap whose callback overruns its budget, and every
/// event until the tap is enabled again is lost. A per-read limit is not enough:
/// a read can start just before the budget ends and still block in full. The
/// guard therefore owns one deadline and hands out the remainder before each
/// read, so the work itself — not just the check before it — is bounded. Two
/// outcomes are told apart: a *slow callback* that finished (diagnosis only —
/// nothing was lost yet, so no gap) and a *disabled tap* (always a gap, because
/// nothing about the interval it covered can be proven observed).
struct TapGuard {
    /// A callback above this is reported. The system's own disable threshold is
    /// about a second, so this is where the recorder says it is getting close.
    static let slowCallbackMs = 250
    /// How much of one callback accessibility reads may use in total.
    static let workBudgetMs = 300
    /// Pointer callbacks are the most frequent and the system is less tolerant
    /// of them: a click or hover can be named from the tree later, so its
    /// optional AX work must never approach the disable threshold.
    static let pointerBudgetMs = 120
    /// The ceiling for one accessibility read, in seconds. A read normally
    /// answers in milliseconds; this is where a wedged app gives up.
    static let readCeilingSeconds: Float = 0.1

    /// The diagnostic of one disable: how often it happened, the callback that
    /// preceded it, and what that callback was processing.
    struct Interruption {
        let count: Int
        let lastCallbackMs: Int
        let lastOperation: String
        let reason: String
    }

    private var startedAt: UInt64 = 0
    private var running = false
    private var budgetMs = TapGuard.workBudgetMs
    private(set) var operation = "idle"
    private(set) var callbackMs = 0
    private(set) var lastCallbackMs = 0
    private(set) var lastOperation = "idle"
    private(set) var slowCallbacks = 0
    private(set) var interruptions = 0

    mutating func begin(_ operation: String, now: UInt64, budgetMs: Int = TapGuard.workBudgetMs) {
        self.operation = operation
        self.budgetMs = budgetMs
        startedAt = now
        running = true
    }

    /// Ends the callback and returns its duration. A clock that did not advance
    /// reads as zero, never as a negative duration.
    @discardableResult
    mutating func end(now: UInt64) -> Int {
        let elapsed = running && now > startedAt ? now - startedAt : 0
        running = false
        callbackMs = Int(elapsed / 1_000_000)
        lastCallbackMs = callbackMs
        if !operation.isEmpty { lastOperation = operation }
        return callbackMs
    }

    /// How long the running callback has taken so far; zero when no callback is
    /// being timed, which is what work outside the tap reports.
    func elapsedMs(now: UInt64) -> Int {
        guard running, now > startedAt else { return 0 }
        return Int((now - startedAt) / 1_000_000)
    }

    /// The timeout one accessibility read may use right now, or nil when the
    /// callback has no time left for another read. Handing out the remainder is
    /// what makes the deadline real: a read that starts at the last millisecond
    /// blocks for a millisecond, not for the whole ceiling.
    func readTimeout(now: UInt64) -> Float? {
        guard running else { return Self.readCeilingSeconds }
        let leftMs = budgetMs - elapsedMs(now: now)
        guard leftMs > 0 else { return nil }
        return min(Self.readCeilingSeconds, Float(leftMs) / 1000)
    }

    /// Whether this callback should be reported as slow. Counting it keeps the
    /// caller's warning bounded without losing the number.
    mutating func noteSlowCallback() -> Int {
        slowCallbacks += 1
        return slowCallbacks
    }

    /// The system disabled the tap. Always an interruption: the diagnostic names
    /// the callback that was running before the disable notification.
    mutating func interrupted(reason: String) -> Interruption {
        interruptions += 1
        return Interruption(count: interruptions, lastCallbackMs: lastCallbackMs,
                            lastOperation: lastOperation, reason: reason)
    }
}


/// What the focused control's accessibility read proved about content safety.
///
/// There are three outcomes, not two. A control that was read and is not
/// protected may be clicked; a control that names a protected input opens a
/// manual checkpoint with no content; and a control whose role could not be read
/// is *unknown*. Unknown is not "safe": a secure field whose read timed out
/// looks exactly like an ordinary control, so a click on it becomes a checkpoint
/// rather than a blind point.
struct FocusVerdict: Equatable {
    enum Text: Equatable {
        /// Content may be recorded as a normal text step.
        case record
        /// The control is protected: one checkpoint, never the content.
        case secure
        /// The read did not answer the attributes the decision rests on.
        case unknown
    }

    /// Every attribute the decision rests on was answered.
    let classified: Bool
    /// The control names a protected input.
    let secure: Bool

    static func read(role: String?, roleFailed: Bool,
                     subrole: String?, subroleFailed: Bool) -> FocusVerdict {
        guard !roleFailed, let role, !role.isEmpty else {
            return FocusVerdict(classified: false, secure: false)
        }
        let secure = role.contains("Secure") || (subrole ?? "").contains("Secure")
        // A role that does not name a secure input says nothing about a subrole
        // that could not be read, so that is still unknown.
        guard secure || !subroleFailed else { return FocusVerdict(classified: false, secure: false) }
        return FocusVerdict(classified: true, secure: secure)
    }

    var text: Text {
        if secure { return .secure }
        return classified ? .record : .unknown
    }
}

/// A run of keystrokes whose control could not be classified, folded into one
/// gap instead of one per key. The run — not the individual press — is the
/// interval whose input the recording could not describe.


/// Quartz can name the window that received a queued press. If that field is
/// absent, a live hit is usable only if focus has not advanced past the press.
struct GlobalPointerTarget {
    let eventWindow: Int?
    let liveWindow: Int?
    let destination: Int32?
    let predatesFocus: Bool

    var window: Int? { eventWindow ?? (predatesFocus ? nil : liveWindow) }
    var canReadAX: Bool { !predatesFocus && window != nil && window == liveWindow }

    func matches(ownerPID: Int32) -> Bool {
        window != nil && (destination == nil || destination == ownerPID)
    }
}

struct GlobalPointerEvidence {
    let owner: [String: Any]
    let focusGeneration: Int
    let secureEvidence: [String]
    let targetMatches: Bool
    let isFocused: Bool
    // nil means AX could not resolve an element; false means it contradicted Quartz.
    let axOwnerMatches: Bool?
    // A click on a menu item: the menu is a separate window, so the item's
    // window evidence is the app window that opened it, never the menu itself.
    var menuAction = false
    var hit: PointerIdentity?

    private static let activationRoles: Set<String> = [
        "AXWindow", "AXSheet", "AXGroup", "AXScrollArea", "AXLayoutArea", "AXSplitGroup", "AXUnknown",
    ]

    /// The protocol's size limits count UTF-16 units; a Swift `prefix` counts
    /// graphemes and could still be too long for a non-BMP name.
    private func boundedUTF16(_ value: String?, _ limit: Int) -> String? {
        guard let value, !value.isEmpty else { return nil }
        if value.utf16.count <= limit { return value }
        var result = ""
        var used = 0
        for character in value {
            let length = String(character).utf16.count
            if used + length > limit { break }
            result.append(character)
            used += length
        }
        return result.isEmpty ? nil : result
    }

    private func hitFields() -> [String: Any]? {
        guard axOwnerMatches == true, targetMatches, secureEvidence.isEmpty,
              let hit, !hit.role.isEmpty, hit.role.utf16.count <= 128,
              let bounds = hit.bounds else { return nil }
        let x = bounds.origin.x.rounded()
        let y = bounds.origin.y.rounded()
        let width = bounds.size.width.rounded()
        let height = bounds.size.height.rounded()
        // AX can answer NaN, an infinity, or a frame far outside any screen.
        // Such a value must be dropped here: emitting it would make the strict
        // TypeScript parser reject the whole line and abort the recording.
        guard x.isFinite, y.isFinite, width.isFinite, height.isFinite,
              abs(x) <= 100_000, abs(y) <= 100_000,
              width >= 1, width <= 100_000, height >= 1, height <= 100_000 else {
            return nil
        }
        var fields: [String: Any] = [
            "role": hit.role,
            "bounds": [Int(x), Int(y), Int(width), Int(height)],
        ]
        if let name = boundedUTF16(hit.name, 256) { fields["name"] = name }
        if let identifier = boundedUTF16(hit.identifier, 512) { fields["identifier"] = identifier }
        return fields
    }

    func fields(forClick: Bool) -> [String: Any] {
        var fields: [String: Any] = [
            "owner": owner, "focusGeneration": focusGeneration, "secure": !secureEvidence.isEmpty,
        ]
        if forClick, let hit = hitFields() { fields["hit"] = hit }
        if !secureEvidence.isEmpty {
            fields["secureEvidence"] = secureEvidence
            fields["decision"] = "gap"
            fields["gapCode"] = "SECURE_INPUT"
        } else if menuAction && targetMatches && axOwnerMatches == true {
            // A menu action is a real press on the app it belongs to: the menu
            // item names the step, and the window that opened the menu is the
            // scope. Treating the menu surface as an unfocused window made every
            // context-menu choice a capture gap.
            fields["decision"] = "record"
        } else if targetMatches && isFocused && (axOwnerMatches == true || axOwnerMatches == nil) {
            // An unreadable AX answer (nil) is not a contradiction: a window
            // can be briefly unreadable while it repaints, e.g. Finder
            // switching folders. The pointer's own window already matches the
            // focused one, which is the proof a scroll uses; requiring AX here
            // turned every scroll sample of that gesture into a blocking gap.
            fields["decision"] = "record"
        } else if targetMatches && !isFocused && axOwnerMatches == true && forClick &&
                    owner["pressable"] as? Bool == false &&
                    Self.activationRoles.contains(owner["role"] as? String ?? "") {
            // A click on the surface of a background window only activates it.
            fields["decision"] = "navigate"
        } else {
            fields["decision"] = "gap"
            fields["gapCode"] = "CAPTURE_SCOPE_UNVERIFIED"
        }
        return fields
    }
}

/**
 * Turns a stream of unpressed pointer moves into at most one hover per dwell.
 * A dwell starts at the first sample, survives movement inside a small radius,
 * and is reported once it reaches the minimum duration. `flush` handles the
 * common case where the pointer stops moving and no further sample arrives.
 */
struct HoverTracker {
    static let minimumNs: UInt64 = 300_000_000
    static let radiusSquared: CGFloat = 9

    private struct Dwell {
        /// Where the dwell began; the radius is measured from here so a slow
        /// drift cannot walk the dwell across the screen.
        let origin: CGPoint
        /// The most recent sample inside the radius, which is what gets reported.
        var location: CGPoint
        let started: UInt64
        var emitted: Bool
    }

    private var dwell: Dwell?

    /// The latest valid position of the current dwell, for the emitted event.
    var location: CGPoint? { dwell?.location }

    mutating func reset() {
        dwell = nil
    }

    mutating func sample(location: CGPoint, timestamp: UInt64) -> Int? {
        guard let current = dwell, timestamp >= current.started,
              current.origin.squaredDistance(to: location) <= Self.radiusSquared else {
            dwell = Dwell(origin: location, location: location, started: timestamp, emitted: false)
            return nil
        }
        // The pointer moved inside the dwell radius: keep the start and the
        // clock, but report where it actually stopped.
        dwell?.location = location
        guard !current.emitted, timestamp - current.started >= Self.minimumNs else { return nil }
        dwell?.emitted = true
        return Int((timestamp - current.started) / 1_000_000)
    }

    mutating func flush(now: UInt64) -> Int? {
        guard let current = dwell, !current.emitted, now >= current.started,
              now - current.started >= Self.minimumNs else { return nil }
        dwell?.emitted = true
        return Int((now - current.started) / 1_000_000)
    }
}

/**
 * The hover step a dwell reports, in both coordinate spaces the recorder needs.
 *
 * A flow stores a pointer position the same way a click does: Quartz screen
 * points with the origin at the top-left, which is what the replay driver's
 * `--xy` takes. Window hit tests and the live pointer evidence need AppKit
 * points with the origin at the bottom-left. Mapping the two here, once, is
 * what keeps a hover from being written mirrored.
 */
struct HoverEmission {
    let dwellMs: Int
    /// Quartz screen point (origin top-left) — the one that goes into the flow.
    let point: CGPoint
    /// AppKit screen point (origin bottom-left) — only for hit tests.
    let hitPoint: CGPoint

    init(dwellMs: Int, screenPoint: CGPoint, primaryScreenHeight: CGFloat) {
        self.dwellMs = dwellMs
        point = screenPoint
        hitPoint = CGPoint(x: screenPoint.x, y: primaryScreenHeight - screenPoint.y)
    }

    var payloadPoint: [Int] {
        [Int(point.x.rounded()), Int(point.y.rounded())]
    }

    func payload(t: Int, seen: Int, evidence: [String: Any] = [:]) -> [String: Any] {
        var row: [String: Any] = [
            "kind": "hover",
            "point": payloadPoint,
            "dwellMs": max(300, min(60_000, dwellMs)),
            "t": t,
            "seen": seen,
        ]
        for (key, value) in evidence { row[key] = value }
        return row
    }
}

/**
 * The hover half of a capture session: a pointer that settles becomes at most
 * one hover step.
 *
 * Both ways a dwell can be reported — the sample that reaches the threshold and
 * the timer that notices the pointer stopped — ask this type, and it owns the
 * tracker, so no call site can pass the flipped point and no dwell can be
 * reported twice. Everything except the AppKit guards and the emit itself is
 * decided here, which is what the offline pointer suite drives.
 */
struct HoverRecorder {
    private var tracker = HoverTracker()

    mutating func reset() {
        tracker.reset()
    }

    /// The sample-triggered path: a move that completes the dwell.
    mutating func sample(location: CGPoint, timestamp: UInt64,
                         primaryScreenHeight: CGFloat) -> HoverEmission? {
        guard let dwellMs = tracker.sample(location: location, timestamp: timestamp),
              let anchor = tracker.location else { return nil }
        return HoverEmission(dwellMs: dwellMs, screenPoint: anchor,
                             primaryScreenHeight: primaryScreenHeight)
    }

    /// The timer path: the pointer stopped moving, so no further sample arrives.
    mutating func flush(now: UInt64, primaryScreenHeight: CGFloat) -> HoverEmission? {
        guard let dwellMs = tracker.flush(now: now), let anchor = tracker.location else { return nil }
        return HoverEmission(dwellMs: dwellMs, screenPoint: anchor,
                             primaryScreenHeight: primaryScreenHeight)
    }
}

private extension CGPoint {
    func squaredDistance(to other: CGPoint) -> CGFloat {
        let x = self.x - other.x
        let y = self.y - other.y
        return x * x + y * y
    }
}

struct PointerObservation {
    enum Phase: String { case preparing, recording, paused, stopping }
    enum Event: String { case down, up, drag }
    enum Scope: String { case activation, content, overlay, otherWindow = "other_window", unresolved }
    enum Reason: String {
        case beforeReady = "before_ready", paused, stopping
        case recorderEvent = "recorder_event", overlay, otherWindow = "other_window", noWindow = "no_window"
        case unsupportedClick = "unsupported_click", eventLimit = "event_limit"
        case awaitingRelease = "awaiting_release", unmatchedUp = "unmatched_up", dragObserved = "drag_observed"
        case dragStarted = "drag_started", dragging, dragAccepted = "drag_accepted", accepted
        case duplicateDown = "duplicate_down"

        var suppressed: Bool {
            self == .duplicateDown
        }
    }

    let phase: Phase
    let event: Event
    let plainClick: Bool
    let recorderEvent: Bool
    let overIndicator: Bool
    let hitWindow: Int?
    let targetWindow: Int
    let targetAppFrontmost: Bool?
    let frontWindow: Int?
    let button: Int64

    var scope: Scope {
        if overIndicator { return .overlay }
        guard let hitWindow else { return .unresolved }
        guard hitWindow == targetWindow else { return .otherWindow }
        if targetAppFrontmost == false || (frontWindow != nil && frontWindow != targetWindow) { return .activation }
        return .content
    }

    var reason: Reason {
        switch phase {
        case .preparing: return .beforeReady
        case .paused: return .paused
        case .stopping: return .stopping
        case .recording: break
        }
        if recorderEvent { return .recorderEvent }
        switch event {
        case .up: return .unmatchedUp
        case .drag: return .dragObserved
        case .down: break
        }
        switch scope {
        case .overlay: return .overlay
        case .otherWindow: return .otherWindow
        case .unresolved: return .noWindow
        case .activation, .content: break
        }
        guard plainClick else { return .unsupportedClick }
        return .awaitingRelease
    }

    /// Why the press was classified `.unsupportedClick` instead of a plain
    /// click: `modifiers` when a command/control/option/shift flag was held,
    /// `mouse_button` when no modifier was held (a press of a button other than
    /// a plain left click or right click). The scope was already
    /// `overlay`/`other_window`/`no_window` if the press left the window, so the
    /// caller's warning can name both without re-deriving which branch was
    /// taken.
    func unsupportedClickCause(heldModifiers: [String]) -> String {
        !plainClick && event == .down && !heldModifiers.isEmpty ? "modifiers" : "mouse_button"
    }

    /// The one-line detail an UNSUPPORTED_CLICK / UNSUPPORTED_EVENT warning
    /// carries so "why was this click not recorded" is answerable from the
    /// warning alone: where it landed, on which native window under the
    /// pointer, which focused owner the helper last saw, in which phase, with
    /// which scope and which held flags. It is diagnostic text only; nothing in
    /// it changes a decision, and it carries no screen content beyond the point
    /// the click already happened at. An absent focused owner is spelled `-`.
    func unsupportedDetail(point: CGPoint, heldModifiers: [String],
                           focusApp: String? = nil, focusWindow: Int? = nil) -> String {
        let x = Int(point.x.rounded()), y = Int(point.y.rounded())
        let hit = hitWindow.map(String.init) ?? "-"
        // Window under the pointer vs. the focused window the helper last saw:
        // equal is the focused window itself, different names the window the
        // press hit while another was focused. This is the field that tells a
        // click on a background window from one on the focused app.
        let relation: String
        if hitWindow == nil { relation = "none" }
        else if let focusWindow, hitWindow == focusWindow { relation = "focused" }
        else { relation = "other" }
        let flags = heldModifiers.isEmpty ? "-" : heldModifiers.joined(separator: ",")
        return [
            "point=\(x),\(y)",
            "phase=\(phase.rawValue)",
            "scope=\(scope.rawValue)",
            "cause=\(unsupportedClickCause(heldModifiers: heldModifiers))",
            "hit=\(hit)",
            "app=\(focusApp ?? "-")",
            "focus=\(focusWindow.map(String.init) ?? "-")",
            "window=\(relation)",
            "modifiers=\(flags)",
        ].joined(separator: " ")
    }

    func trace(sample: PointerSample, reason: Reason, down: PointerSample? = nil,
               seenAtMs: Int, button: Int64, modifierFlags: UInt64, quartzWindow: Int64) -> [String: Any] {
        let decision: String
        switch reason {
        case .accepted, .dragAccepted: decision = "accepted"
        case .awaitingRelease, .unmatchedUp, .dragObserved, .dragStarted, .dragging: decision = "observed"
        default: decision = "filtered"
        }
        var row: [String: Any] = [
            "kind": "click_trace", "stage": "native", "event": event.rawValue, "id": sample.traceId,
            "timestampNs": String(sample.timestamp), "seenAtMs": seenAtMs,
            "point": [Double(sample.location.x), Double(sample.location.y)],
            "eventNumber": sample.eventNumber, "button": button, "clickState": sample.clickState,
            "clickCount": sample.clickState, "modifierFlags": modifierFlags, "suppressed": reason.suppressed,
            "quartzWindow": quartzWindow, "targetWindow": targetWindow, "phase": phase.rawValue,
            "scope": scope.rawValue, "decision": decision, "reason": reason.rawValue,
        ]
        row["downId"] = down?.traceId
        row["hitWindow"] = hitWindow
        row["targetAppFrontmost"] = targetAppFrontmost
        row["frontWindow"] = frontWindow
        return row
    }
}

struct RecordingPointer {
    typealias Reason = PointerObservation.Reason

    struct Click {
        let down: PointerSample
        let button: Int64
        let count: Int64
        let truncated: Bool

        func payload(t: Int, seen: Int, evidence: GlobalPointerEvidence? = nil) -> [String: Any] {
            var row = evidence?.fields(forClick: true) ?? [:]
            row["kind"] = "click"
            row["point"] = [Int(down.location.x.rounded()), Int(down.location.y.rounded())]
            row["count"] = Int(count)
            if evidence != nil || button == 1 { row["button"] = button == 1 ? "right" : "left" }
            row["t"] = t
            row["seen"] = seen
            return row
        }

        func elapsedMilliseconds(since start: UInt64) -> Int? {
            guard down.timestamp != 0 else { return nil }
            return down.timestamp > start ? Int((down.timestamp - start) / 1_000_000) : 0
        }
    }

    struct Drag {
        let from: PointerSample
        let to: PointerSample
        let button: Int64
        let modifiers: [String]
        /// Intermediate samples, sampled by distance or time. Endpoints are not repeated here.
        let path: [PointerSample]
        let durationMs: Int
    }

    private struct Press {
        let down: PointerSample
        let button: Int64
        let count: Int64
        let truncated: Bool
        let modifiers: [String]
        var eventNumbers: Set<Int64>
    }

    private struct DragState {
        let from: PointerSample
        let button: Int64
        var modifiers: [String]
        var path: [PointerSample]
        var last: PointerSample
    }

    private static let debounceNs: UInt64 = 120_000_000
    private static let maxDistanceSquared: CGFloat = 9
    private static let dragSampleDistanceSquared: CGFloat = 64
    private static let dragSampleIntervalNs: UInt64 = 16_000_000
    private static let dragPathLimit = 64
    private static let maxCount: Int64 = 3
    private var lastDown: PointerSample?
    private var pending: Press?
    private var dragState: DragState?

    /// A press or drag is still waiting for its release: the pause cuts it
    /// short when it resets the pointer state.
    var hasOpenGesture: Bool { pending != nil || dragState != nil }

    mutating func press(_ sample: PointerSample, button: Int64, modifiers: [String] = []) -> Reason {
        dragState = nil
        let rawCount = button == 0 ? max(sample.clickState, 1) : 1
        let count = min(rawCount, Self.maxCount)
        if button == 0, sample.clickState <= 1 {
            defer { lastDown = sample }
            if let lastDown, sample.timestamp >= lastDown.timestamp,
               sample.timestamp - lastDown.timestamp < Self.debounceNs,
               sample.squaredDistance(to: lastDown) < Self.maxDistanceSquared {
                // A repeated down can have its own event number and matching up.
                pending?.eventNumbers.insert(sample.eventNumber)
                return .duplicateDown
            }
        }
        pending = Press(down: sample, button: button, count: count, truncated: rawCount > Self.maxCount,
                        modifiers: modifiers, eventNumbers: [sample.eventNumber])
        return .awaitingRelease
    }

    /**
     * Collects one sample per 8 points or 16 ms once the press leaves the drag
     * threshold. The first crossing emits `dragStarted` so the recorder can read
     * the pre-drop tree before the source row moves away.
     */
    mutating func drag(_ sample: PointerSample, modifiers: [String] = []) -> Reason {
        guard let pending else { return .dragObserved }
        var started = false
        if dragState == nil {
            guard sample.timestamp >= pending.down.timestamp,
                  sample.squaredDistance(to: pending.down) > Self.maxDistanceSquared else { return .dragObserved }
            dragState = DragState(from: pending.down, button: pending.button, modifiers: pending.modifiers,
                                  path: [], last: pending.down)
            started = true
        }
        guard var state = dragState else { return .dragObserved }
        if !modifiers.isEmpty {
            // Modifiers can be pressed after the mouse-down (Option-drag copy).
            let order = ["meta", "ctrl", "alt", "shift"]
            state.modifiers = order.filter { state.modifiers.contains($0) || modifiers.contains($0) }
        }
        let moved = sample.squaredDistance(to: state.last) >= Self.dragSampleDistanceSquared
        let elapsed = sample.timestamp >= state.last.timestamp &&
            sample.timestamp - state.last.timestamp >= Self.dragSampleIntervalNs
        if moved || elapsed {
            if state.path.count < Self.dragPathLimit { state.path.append(sample) }
            state.last = sample
        }
        dragState = state
        return started ? .dragStarted : .dragging
    }

    mutating func release(_ sample: PointerSample, modifiers: [String] = []) -> (reason: Reason, click: Click?, drag: Drag?) {
        guard let pending else { return (.unmatchedUp, nil, nil) }
        if let state = dragState {
            dragState = nil
            self.pending = nil
            let held = Array(Set(state.modifiers + modifiers)).sorted()
            return (.dragAccepted, nil, Drag(
                from: state.from, to: sample, button: state.button, modifiers: held,
                path: state.path, durationMs: Self.milliseconds(from: state.from, to: sample)))
        }
        guard pending.eventNumbers.contains(sample.eventNumber),
              sample.timestamp >= pending.down.timestamp else { return (.unmatchedUp, nil, nil) }
        self.pending = nil
        // A press and release far apart is a drag even when no dragged event was
        // delivered (fast gestures can coalesce).
        if sample.squaredDistance(to: pending.down) > Self.maxDistanceSquared {
            return (.dragAccepted, nil, Drag(
                from: pending.down, to: sample, button: pending.button, modifiers: pending.modifiers,
                path: [], durationMs: Self.milliseconds(from: pending.down, to: sample)))
        }
        return (.accepted, Click(down: pending.down, button: pending.button,
                                 count: pending.count, truncated: pending.truncated), nil)
    }

    private static func milliseconds(from: PointerSample, to: PointerSample) -> Int {
        guard to.timestamp >= from.timestamp else { return 0 }
        return Int((to.timestamp - from.timestamp) / 1_000_000)
    }
}
