import AppKit
import ApplicationServices
import Carbon
import CoreGraphics
import Foundation

private enum SystemDialog {
    private static let host = "com.apple.CoreServicesUIAgent"

    static func owns(_ application: NSRunningApplication) -> Bool {
        application.bundleIdentifier == host &&
            application.bundleURL?.path.hasPrefix("/System/Library/") == true
    }

    // The host can display dialogs without becoming the frontmost application.
    // Quartz supplies owner and bounds without reading the dialog's contents.
    static func isVisible() -> Bool? {
        let owners = Set(NSRunningApplication.runningApplications(withBundleIdentifier: host)
            .filter { owns($0) }.map { $0.processIdentifier })
        if owners.isEmpty { return false }
        guard let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements],
                                                      kCGNullWindowID) as? [[String: Any]] else { return nil }
        return windows.contains { window in
            guard let pid = (window[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
                  owners.contains(pid),
                  let bounds = window[kCGWindowBounds as String] as? NSDictionary,
                  let rect = CGRect(dictionaryRepresentation: bounds) else { return false }
            let alpha = (window[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1
            return rect.width > 1 && rect.height > 1 && alpha > 0
        }
    }
}

// Recording observes input downstream of a separate filter for its two session controls.
@MainActor
final class Capture {
    private let app: String
    private let window: Int
    private let pid: Int32?
    private let bundlePath: String?
    private let global: Bool
    private let exclude: Set<String>
    private let indicator: RecordingIndicator?
    private let sound: Bool
    private let traceClicks: Bool
    private let physicalOnly: Bool
    private let ownPID = Int64(ProcessInfo.processInfo.processIdentifier)
    private var tap: CFMachPort?
    private var pointer = RecordingPointer()
    private var hover = HoverRecorder()
    private var pauseState = RecordingPause()
    private var seconds: TimeInterval = 0
    private var readyNotBefore: TimeInterval = 0
    private var indicatorDeadline: TimeInterval = 0
    private var recordingDeadline: Timer?
    private var started: TimeInterval?
    private var startedUptimeNs: UInt64 = 0
    private var targetWasFrontmost = false
    private var targetIsFrontmost = false
    private var secureInput = false
    private var events = 0
    private var stopped = false
    private(set) var failed = false

    // Global attribution evidence. The generation advances whenever the front
    // app or its focused window changes, so a late notification can only
    // confirm evidence, never move the recording back to a window it left.
    private var focusGeneration = 0
    private var focusPid: Int32?
    private var focusApp: String?
    private var focusInstance: Int?
    private var focusWindowNumber: Int?
    /// CGWindow numbers of the sheets that belong to the focused window while
    /// a sheet holds focus. Empty otherwise; replaced by every focus probe.
    private var focusSheetNumbers: Set<Int> = []
    private var focusTitle: String?
    private var focusChangedAtNs: UInt64 = 0
    // The pointer evidence frozen on mouse-down; release uses it unchanged.
    private var pendingPointEvidence: GlobalPointerEvidence?
    private var tapGuard = TapGuard()
    private let writer = LineWriter()
    /// The stream's reader: the pipe in a real session, or the injected sink
    /// in an offline test. `emit` hands every row here.
    private let output: (@Sendable ([String: Any]) -> Void)?
    private var systemDialogVisible = false
    private var stopHotKeyAvailable = true
    private var pauseHotKeyAvailable = true
    private var automationDropped = 0
    private var systemDialogDropped = 0

    private var eventLimit: Int { global ? 20_000 : 1000 }

    init(app: String, window: Int, pid: Int32?, bundlePath: String?, global: Bool = false,
         exclude: Set<String> = [], showIndicator: Bool, sound: Bool, traceClicks: Bool,
         physicalOnly: Bool = false, output: (@Sendable ([String: Any]) -> Void)? = nil) {
        self.app = app
        self.window = window
        self.pid = pid
        self.bundlePath = bundlePath
        self.global = global
        self.exclude = exclude
        self.indicator = showIndicator ? RecordingIndicator() : nil
        self.sound = sound
        self.traceClicks = traceClicks
        self.physicalOnly = physicalOnly
        self.output = output
    }

    /**
     * Hardware input arrives with no posting process. Accessibility tools and
     * other automation post events with a source PID; when the operator asked
     * for physical input only, those must not enter the flow.
     */
    private func isPostedByAutomation(_ event: CGEvent) -> Bool {
        guard physicalOnly else { return false }
        guard event.getIntegerValueField(.eventSourceUnixProcessID) != 0 else { return false }
        // A remote-control or automation click is syntactically identical to a
        // hardware one. Dropping it silently is what made a ToDesk session look
        // like the recorder had missed buttons; say it once instead.
        if automationDropped == 0 {
            warn("AUTOMATION_INPUT_IGNORED",
                 detail: "physical-only is on; a click or key posted by another process was ignored")
        }
        automationDropped += 1
        return true
    }

    /** Owner PID of the selected native window, read without focusing it. */
    private func windowOwnerPid() -> Int32? {
        guard let list = CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(window)) as? [[String: Any]],
              let owner = list.first?[kCGWindowOwnerPID as String] as? NSNumber else { return nil }
        return owner.int32Value
    }

    // MARK: - Global attribution evidence

    private struct FocusedWindow {
        let number: Int?
        let title: String
        /// The reported window's own native number(s) when it is a sheet or a
        /// dialog attached to the host window (empty otherwise).
        var sheetNumbers: Set<Int> = []
    }

    /// The timeout one accessibility read may use right now, or nil when the
    /// tap callback has already spent its time. The guard hands out the
    /// remainder of one deadline, so the *work* is bounded and not only the
    /// check before it: a read that starts at the last millisecond blocks for a
    /// millisecond instead of the whole ceiling. Work outside a callback gets
    /// the ceiling and is never cut short.
    /// A total AX deadline for main-thread focus probes. The tap has its own
    /// per-callback deadline; work outside the callback needs a separate one,
    /// or a busy app can starve the main run loop and make macOS disable the
    /// tap even though the last tap callback was fast.
    private var probeDeadlineNs: UInt64?

    private func withFocusProbeBudget<T>(_ work: () -> T) -> T {
        let previous = probeDeadlineNs
        probeDeadlineNs = DispatchTime.now().uptimeNanoseconds + 150_000_000
        defer { probeDeadlineNs = previous }
        return work()
    }

    private func axTimeoutNow() -> Float? {
        let now = DispatchTime.now().uptimeNanoseconds
        if let deadline = probeDeadlineNs {
            guard now < deadline else { return nil }
            return min(TapGuard.readCeilingSeconds, Float(deadline - now) / 1_000_000_000)
        }
        return tapGuard.readTimeout(now: now)
    }

    /// Whether the callback has no time left for accessibility work.
    private var axBudgetSpent: Bool { axTimeoutNow() == nil }

    /// Optional click-hit metadata may be skipped. A slow answer here must not
    /// spend the callback budget or hold the tap long enough to be disabled;
    /// the normal AX answer is a fraction of this cap.
    private static let hitReadCapSeconds: Float = 0.03

    private func axAttribute(_ element: AXUIElement, _ name: String, cap: Float? = nil) -> CFTypeRef? {
        guard let remaining = axTimeoutNow() else { return nil }
        AXUIElementSetMessagingTimeout(element, cap.map { min(remaining, $0) } ?? remaining)
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success else { return nil }
        return value
    }

    /// A string attribute read that also says whether the accessibility call
    /// itself failed. "The element has no such attribute" and "the read did not
    /// answer" are different facts: only the first may be treated as a value a
    /// decision can rest on (a control without a secure role is still a control
    /// whose role was read).
    private func axStringRead(_ element: AXUIElement, _ name: String) -> (value: String?, failed: Bool) {
        guard let timeout = axTimeoutNow() else { return (nil, true) }
        AXUIElementSetMessagingTimeout(element, timeout)
        var value: CFTypeRef?
        switch AXUIElementCopyAttributeValue(element, name as CFString, &value) {
        case .success:
            return (value as? String, false)
        case .noValue, .attributeUnsupported:
            return (nil, false)
        default:
            return (nil, true)
        }
    }

    private func axString(_ element: AXUIElement, _ name: String, cap: Float? = nil) -> String? {
        axAttribute(element, name, cap: cap) as? String
    }

    private func axBool(_ element: AXUIElement, _ name: String, cap: Float? = nil) -> Bool? {
        guard let value = axAttribute(element, name, cap: cap),
              CFGetTypeID(value) == CFBooleanGetTypeID() else { return nil }
        return CFBooleanGetValue((value as! CFBoolean))
    }

    /// Roles from the window down to one element, in snapshot spelling, walked
    /// bottom-up from the element. This is what tells two identically named
    /// labels apart without a second tree read.
    ///
    /// A path is a replay address only when it is complete: replay reads it
    /// from the window root down. A walk that stops short of its window was
    /// truncated from the bottom (an Electron page is deeper than any fixed
    /// small limit), so `nil` is reported instead of a misleading partial
    /// path. The driver bounds window trees at depth 50, so a rooted path holds
    /// at most 51 roles (the driver's depth 50 plus the window itself) and the
    /// walk stops there. `application` is not a window root for a window scope:
    /// replay's tree starts at `window`.
    private func axPath(_ element: AXUIElement) -> [String]? {
        var roles: [String] = []
        var node: AXUIElement? = element
        var depth = 0
        var stoppedAt: String?
        while let current = node, depth < RecordedPath.maxDepth {
            let role = axString(current, kAXRoleAttribute as String, cap: Self.hitReadCapSeconds)
            if let role, !role.isEmpty {
                let bare = role.hasPrefix("AX") ? String(role.dropFirst(2)).lowercased() : role.lowercased()
                roles.append(bare)
            }
            if role == "AXWindow" || role == "AXApplication" {
                stoppedAt = role
                break
            }
            node = axElement(current, kAXParentAttribute as String)
            depth += 1
        }
        return RecordedPath.rooted(roles, stoppedAt: stoppedAt)
    }

    private func axElement(_ element: AXUIElement, _ name: String) -> AXUIElement? {
        guard let value = axAttribute(element, name), CFGetTypeID(value) == AXUIElementGetTypeID() else {
            return nil
        }
        return (value as! AXUIElement)
    }

    private func axPoint(_ element: AXUIElement, _ name: String, cap: Float? = nil) -> CGPoint? {
        guard let value = axAttribute(element, name, cap: cap),
              CFGetTypeID(value) == AXValueGetTypeID() else {
            return nil
        }
        var point = CGPoint.zero
        guard AXValueGetValue(value as! AXValue, .cgPoint, &point) else { return nil }
        return point
    }

    private func axSize(_ element: AXUIElement, _ name: String, cap: Float? = nil) -> CGSize? {
        guard let value = axAttribute(element, name, cap: cap),
              CFGetTypeID(value) == AXValueGetTypeID() else {
            return nil
        }
        var size = CGSize.zero
        guard AXValueGetValue(value as! AXValue, .cgSize, &size) else { return nil }
        return size
    }

    private func axActions(_ element: AXUIElement) -> [String] {
        guard let timeout = axTimeoutNow() else { return [] }
        AXUIElementSetMessagingTimeout(element, timeout)
        var names: CFArray?
        guard AXUIElementCopyActionNames(element, &names) == .success,
              let names = names as? [String] else { return [] }
        return names
    }

    private func launchMillis(_ application: NSRunningApplication) -> Int? {
        application.launchDate.map { Int($0.timeIntervalSince1970 * 1000) }
    }

    /**
     * Resolves the focused window's native number without a private AX call.
     * The AX focused window is matched to the app's layer-0 CGWindow by frame;
     * a single-window app is accepted without a frame match. When the app
     * reports no focused window (an inline rename field, a window mid-animation),
     * its main window is the same window and is read instead.
     *
     * A sheet and an inline editor are surfaces of the window they were opened
     * from, and macOS reports the rename editor as its own window with an empty
     * title. That surface is resolved to the window that owns it; when no window
     * can be proved the probe reports no number at all, so the recorder keeps
     * the window the app already proved instead of inventing a scope no replay
     * can find.
     */
    /**
     * Chromium and Electron apps keep most of their tree hidden until a client
     * asks for the enhanced interface. Without it a click on one of their
     * controls is provable only by screen point, which replays fragilely.
     */
    static func enableEnhancedAccessibility(_ app: AXUIElement, timeout: () -> Float?) {
        // Two synchronous writes, so the deadline is asked again before each: the
        // first may already have spent what the callback had left.
        if let first = timeout() {
            AXUIElementSetMessagingTimeout(app, first)
            AXUIElementSetAttributeValue(app, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
        }
        if let second = timeout() {
            AXUIElementSetMessagingTimeout(app, second)
            AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue)
        }
    }

    /// The app element, with the enhanced interface requested when there is time
    /// for it.
    static func axApplication(pid: Int32, timeout: () -> Float?) -> AXUIElement {
        let app = AXUIElementCreateApplication(pid)
        enableEnhancedAccessibility(app, timeout: timeout)
        return app
    }

    private func focusedWindowInfo(_ application: NSRunningApplication) -> FocusedWindow? {
        let axApp = Self.axApplication(pid: application.processIdentifier,
                                       timeout: { [unowned self] in self.axTimeoutNow() })
        guard let reported = axElement(axApp, kAXFocusedWindowAttribute as String) ??
                axElement(axApp, kAXMainWindowAttribute as String) else { return nil }
        let transient = isTransientSurface(reported, axApp: axApp)
        guard let axWindow = transient ? owningWindow(reported) : reported else {
            return FocusedWindow(number: nil, title: "")
        }
        let title = axString(axWindow, kAXTitleAttribute as String) ?? ""
        // A sheet folded into its host window keeps the host window's number
        // and title; the sheet's own CGWindow numbers are kept separately so a
        // click that lands on the sheet still counts as the focused surface.
        // A dialog counts like a sheet only when it hangs under a host window.
        var sheetNumbers: Set<Int> = []
        if transient {
            let role = axString(reported, kAXRoleAttribute as String)
            let subrole = axString(reported, kAXSubroleAttribute as String)
            if role == "AXSheet" || subrole == "AXSheet" ||
                ((role == "AXDialog" || subrole == "AXDialog") && !CFEqual(axWindow, reported)) {
                if let number = windowNumber(for: reported, pid: application.processIdentifier) {
                    sheetNumbers.insert(number)
                }
            }
        }
        return FocusedWindow(number: windowNumber(for: axWindow, pid: application.processIdentifier),
                             title: title, sheetNumbers: sheetNumbers)
    }

    /** The layer-0 CGWindow of one AX window, matched by its frame. */
    private func windowNumber(for axWindow: AXUIElement, pid: Int32) -> Int? {
        guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements],
                                                   kCGNullWindowID) as? [[String: Any]] else { return nil }
        let owned = list.filter {
            ($0[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid &&
            ($0[kCGWindowLayer as String] as? NSNumber)?.intValue == 0
        }
        if let position = axPoint(axWindow, kAXPositionAttribute as String),
           let size = axSize(axWindow, kAXSizeAttribute as String) {
            for entry in owned {
                guard let bounds = entry[kCGWindowBounds as String] as? NSDictionary,
                      let rect = CGRect(dictionaryRepresentation: bounds),
                      abs(rect.minX - position.x) <= 4, abs(rect.minY - position.y) <= 4,
                      abs(rect.width - size.width) <= 8, abs(rect.height - size.height) <= 8,
                      let number = (entry[kCGWindowNumber as String] as? NSNumber)?.intValue else { continue }
                return number
            }
        }
        if owned.count == 1, let number = (owned[0][kCGWindowNumber as String] as? NSNumber)?.intValue {
            return number
        }
        return nil
    }

    /**
     * Whether the reported AX window is a surface of another window rather than
     * a window the user can be sent back to. A sheet or a dialog always is, and
     * an untitled one is when the app keeps a titled window it can belong to.
     */
    private func isTransientSurface(_ element: AXUIElement, axApp: AXUIElement) -> Bool {
        let main = axElement(axApp, kAXMainWindowAttribute as String)
        return FocusEvidence.isTransientSurface(
            role: axString(element, kAXRoleAttribute as String),
            subrole: axString(element, kAXSubroleAttribute as String),
            title: axString(element, kAXTitleAttribute as String),
            mainTitle: main.flatMap { axString($0, kAXTitleAttribute as String) },
            isMainWindow: main.map { CFEqual($0, element) } ?? false)
    }

    /** The window a sheet or inline editor was opened from, when AX names one. */
    private func owningWindow(_ element: AXUIElement) -> AXUIElement? {
        if let window = axElement(element, kAXWindowAttribute as String), !CFEqual(window, element) {
            let title = (axString(window, kAXTitleAttribute as String) ?? "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if !title.isEmpty { return window }
        }
        var node = axElement(element, kAXParentAttribute as String)
        var depth = 0
        while let current = node, depth < 4 {
            if axString(current, kAXRoleAttribute as String) == "AXWindow" { return current }
            node = axElement(current, kAXParentAttribute as String)
            depth += 1
        }
        return nil
    }

    /**
     * Advances the evidence generation when the front app or window changes.
     *
     * A probe that could not read a window number does not clear the window this
     * app process already proved: the app and its process did not change, so the
     * proved window still describes it. Only another app/process or a newly read
     * window number replaces it. Clearing it made a whole typing burst a scope
     * gap per character (Finder's inline rename field).
     */
    private func noteFocus(pid: Int32?, app: String?, window: Int?, title: String?, instance: Int?, report: Bool,
                           sheetNumbers: Set<Int> = []) {
        let effectiveWindow = FocusEvidence.windowNumber(
            probed: window, pid: pid, app: app,
            previousPid: focusPid, previousApp: focusApp, previousWindow: focusWindowNumber)
        let changed = pid != focusPid || app != focusApp || effectiveWindow != focusWindowNumber
        if !changed {
            // The sheet set is not carried over from an earlier probe: each
            // probe's set replaces it, so a sheet that closed stops counting.
            focusSheetNumbers = sheetNumbers
            // A probe that could not read a title says nothing about the window
            // it kept; an empty title must not retitle a proved window.
            if let title, !title.isEmpty, title != focusTitle {
                focusTitle = title
            }
            return
        }
        focusGeneration += 1
        focusChangedAtNs = DispatchTime.now().uptimeNanoseconds
        focusPid = pid
        focusApp = app
        focusWindowNumber = effectiveWindow
        focusSheetNumbers = sheetNumbers
        focusTitle = title
        focusInstance = instance
        guard report, let pid, let app else { return }
        var owner: [String: Any] = ["app": app, "pid": Int(pid)]
        if let instance { owner["processInstance"] = instance }
        if let effectiveWindow { owner["windowNumber"] = effectiveWindow }
        if let title { owner["windowTitle"] = title }
        emit([
            "kind": "focus", "t": elapsedMs(), "seen": wallClockMs(),
            "focusGeneration": focusGeneration, "secure": IsSecureEventInputEnabled(),
            "owner": owner,
        ])
    }

    @discardableResult
    private func refreshGlobalFocus() -> NSRunningApplication? {
        guard !systemDialogVisible else { return nil }
        guard let frontmost = NSWorkspace.shared.frontmostApplication else { return nil }
        guard !SystemDialog.owns(frontmost) else { return nil }
        targetIsFrontmost = true
        targetWasFrontmost = true
        let instance = launchMillis(frontmost)
        guard frontmost.processIdentifier != Int32(ownPID) else { return nil }
        guard let app = frontmost.bundleIdentifier, !exclude.contains(app) else {
            noteFocus(pid: frontmost.processIdentifier, app: nil, window: nil, title: nil,
                      instance: instance, report: false)
            return nil
        }
        let window = withFocusProbeBudget { focusedWindowInfo(frontmost) }
        // Focus changes while paused update evidence but never become steps.
        noteFocus(pid: frontmost.processIdentifier, app: app, window: window?.number,
                  title: window?.title, instance: instance,
                  report: pauseState.pausedAt == nil,
                  sheetNumbers: window?.sheetNumbers ?? [])
        return frontmost
    }

    /// Reads whether a macOS system dialog is on screen and records a change.
    /// `whilePaused` is for the resume: the dialog may have opened or closed
    /// during the pause, when the session never asked, so the resume asks
    /// before its first event is judged.
    @discardableResult
    private func refreshSystemDialog(whilePaused: Bool = false, visible preset: Bool? = nil) -> Bool {
        if !whilePaused {
            // Finish an in-flight pointer action first. It may be what opened
            // the dialog, even if its button-up is still in the event queue.
            guard pauseState.pausedAt == nil, pendingPointEvidence == nil else { return false }
        }
        guard global, started != nil, !stopped else { return false }
        // One read per transition: the resume's PauseToggle already read the
        // dialog to decide whether its step runs; that reading is reused here
        // so the comparison and the emitted change never disagree (TOCTOU).
        let visible: Bool
        if let preset { visible = preset } else if let read = SystemDialog.isVisible() { visible = read } else { return false }
        guard visible != systemDialogVisible else { return false }
        systemDialogVisible = visible
        hover.reset()
        emit([
            "kind": "system_dialog", "visible": visible,
            "t": elapsedMs(), "seen": wallClockMs(), "focusGeneration": focusGeneration,
            "secure": IsSecureEventInputEnabled(),
        ])
        return true
    }

    private func wallClockMs() -> Int {
        Int(Date().timeIntervalSince1970 * 1000)
    }

    /** Event time: the recording's active clock, with every pause removed. */
    private func elapsedMs() -> Int {
        guard let started else { return 0 }
        return pauseState.sample(now: ProcessInfo.processInfo.systemUptime, started: started).activeMs
    }

    /** How long the user was paused, reported once the session ends. */
    private func pausedTotalMs() -> Int {
        guard let started else { return 0 }
        return pauseState.sample(now: ProcessInfo.processInfo.systemUptime, started: started).pausedMs
    }

    private func excluded(_ app: String?) -> Bool {
        guard let app else { return false }
        return exclude.contains(app)
    }

    /**
     * What AX and the native window stack can prove about the window under a
     * pointer. A missing or conflicting owner is reported as a gap; the
     * TypeScript engine never fills it in from another window's snapshot.
     */
    private func pointerEvidence(point: CGPoint, target: GlobalPointerTarget,
                                 forClick: Bool = false) -> GlobalPointerEvidence {
        let stackWindow = target.window
        var stackPid: Int32?
        var stackApp: String?
        var stackTitle: String?
        var stackInstance: Int?
        if let stackWindow,
           let list = CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(stackWindow)) as? [[String: Any]],
           let info = list.first(where: { ($0[kCGWindowNumber as String] as? NSNumber)?.intValue == stackWindow }) {
            stackPid = (info[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value
            stackTitle = info[kCGWindowName as String] as? String
            if let stackPid {
                let owner = NSRunningApplication(processIdentifier: stackPid)
                stackApp = owner?.bundleIdentifier
                stackInstance = owner.flatMap { launchMillis($0) }
            }
        }
        let targetMatches = stackApp != nil && !excluded(stackApp) &&
            (stackPid.map { target.matches(ownerPID: $0) } ?? false)
        // A click on a sheet folded into the focused window is a click on the
        // focused surface: the Quartz stack names the sheet's own window,
        // which the focus probe recorded alongside the host window.
        let isFocused = FocusEvidence.onFocusedSurface(
            stackWindow: stackWindow, focusWindow: focusWindowNumber,
            sheetNumbers: focusSheetNumbers, stackPid: stackPid, focusPid: focusPid)
        var axOwnerMatches: Bool?
        var role: String?
        var hitRole: String?
        var subrole: String?
        var name: String?
        var windowTitle = isFocused ? (focusTitle ?? stackTitle) : stackTitle
        var pressable = false
        var hitEditable: Bool?
        var identityElement: AXUIElement?
        var menuAction = false
        var menuPath: [String]?
        var menuPathTruncated = false
        var pointerHit: PointerIdentity?
        // A menu is its own Quartz window with no relation to the window the
        // user clicked in. Its item still names the action the user chose, and
        // the action belongs to the app window that was in use when it opened.
        var ownerWindow = stackWindow
        // A queued event can still prove its window after the live hit changed.
        // Only enrich it with AX while the same window is under the pointer.
        if targetMatches, target.canReadAX, let timeout = axTimeoutNow() {
            if let stackPid {
                // Open the app's full tree before hit-testing so an Electron
                // control under the pointer can be named, not merely pointed at.
                Self.enableEnhancedAccessibility(AXUIElementCreateApplication(stackPid),
                                                 timeout: { [unowned self] in self.axTimeoutNow() })
            }
            let system = AXUIElementCreateSystemWide()
            AXUIElementSetMessagingTimeout(system, timeout)
            var hit: AXUIElement?
            if axTimeoutNow() != nil,
               AXUIElementCopyElementAtPosition(system, Float(point.x), Float(point.y), &hit) == .success, let hit,
               let hitTimeout = axTimeoutNow() {
                AXUIElementSetMessagingTimeout(hit, hitTimeout)
                var elementPid: pid_t = 0
                if AXUIElementGetPid(hit, &elementPid) == .success, elementPid > 0 {
                    axOwnerMatches = elementPid == stackPid
                }
                if axOwnerMatches == true {
                    // The click names the file or item it landed on. The raw role
                    // stays available because a secure control is recognised by
                    // the element under the pointer, not by its named ancestor.
                    hitRole = axString(hit, kAXRoleAttribute as String)
                    subrole = axString(hit, kAXSubroleAttribute as String)
                    if let identity = menuItemIdentity(hit) {
                        role = identity.role
                        name = identity.name
                        // Only a menu whose app window can be proved is a step;
                        // a menu surface is never a scope of its own.
                        if let stackPid,
                           let number = menuScopeWindow(pid: stackPid, title: &windowTitle) {
                            ownerWindow = number
                            menuAction = true
                            if forClick, let menu = menuPathSelection(hit) {
                                menuPath = menu.path
                                menuPathTruncated = menu.truncated
                            }
                        }
                    } else {
                        let selection = pointerIdentitySelection(hit)
                        identityElement = selection?.element ?? hit
                        let identity = selection?.identity
                        role = identity?.role ?? hitRole
                        name = identity?.name
                        // Optional hit metadata: the element's identifier and
                        // frame, reported on every click that reaches AX (a
                        // scope gap needs it to be named later, and a focused
                        // click keeps it as evidence for an anonymous item such
                        // as a list cell). Never read for hover/scroll or a
                        // menu item, and with a small cap, so a slow AX answer
                        // cannot hold the tap callback or disable it.
                        let wantsHit = forClick && targetMatches && axOwnerMatches == true && !menuAction
                        if wantsHit, var identity = selection?.identity, let element = selection?.element {
                            identity.identifier = axString(element, "AXIdentifier", cap: Self.hitReadCapSeconds)
                            if let position = axPoint(element, kAXPositionAttribute as String,
                                                      cap: Self.hitReadCapSeconds),
                               let size = axSize(element, kAXSizeAttribute as String,
                                                 cap: Self.hitReadCapSeconds) {
                                identity.bounds = CGRect(origin: position, size: size)
                            }
                            pointerHit = identity
                        }
                        // An ancestor of an anonymous cell can carry the row's
                        // label (the natively named row/cell above the hit).
                        // The label travels in the hit metadata only; the
                        // owner stays anonymous so the recorder still names the
                        // control from its window tree, which keeps the replay
                        // target the tree's own element.
                        if forClick, identity?.name == nil, let cellLabel = cellLabelSelection(hit) {
                            if pointerHit?.name == nil {
                                pointerHit = PointerIdentity(role: cellLabel.role, name: cellLabel.name)
                                if let element = cellLabel.element {
                                    pointerHit?.identifier = axString(element, "AXIdentifier", cap: Self.hitReadCapSeconds)
                                    if let position = axPoint(element, kAXPositionAttribute as String,
                                                              cap: Self.hitReadCapSeconds),
                                       let size = axSize(element, kAXSizeAttribute as String,
                                                         cap: Self.hitReadCapSeconds) {
                                        pointerHit?.bounds = CGRect(origin: position, size: size)
                                    }
                                }
                            }
                        }
                    }
                    if windowTitle?.isEmpty != false, let axWindow = axElement(hit, kAXWindowAttribute as String) {
                        windowTitle = axString(axWindow, kAXTitleAttribute as String) ?? windowTitle
                    }
                    pressable = axActions(hit).contains(kAXPressAction as String)
                    hitEditable = axBool(hit, "AXEditable")
                }
            }
        }
        var owner: [String: Any] = ["pressable": pressable]
        if let app = stackApp { owner["app"] = app }
        if let stackPid, stackPid > 0 { owner["pid"] = Int(stackPid) }
        if let instance = stackInstance { owner["processInstance"] = instance }
        if let ownerWindow { owner["windowNumber"] = ownerWindow }
        if let windowTitle { owner["windowTitle"] = windowTitle }
        if let role { owner["role"] = role }
        if let name { owner["name"] = name }
        if let hitEditable { owner["editable"] = hitEditable }
        if forClick, !menuAction, let identityElement, let path = axPath(identityElement),
           path.count > 1 {
            owner["path"] = path
        }
        if let menuPath {
            owner["menuPath"] = menuPath
            if menuPathTruncated { owner["menuPathTruncated"] = true }
        }
        if isSecurityAgent(stackApp) { owner["securityAgent"] = true }

        var secureEvidence: [String] = []
        if IsSecureEventInputEnabled() { secureEvidence.append("system_secure_input") }
        // A protected control can receive input before the system-wide flag is
        // set; both are evidence, and neither reads the control's value.
        if secureControl(role: hitRole, subrole: subrole) { secureEvidence.append("secure_control") }
        return GlobalPointerEvidence(owner: owner, focusGeneration: focusGeneration, secureEvidence: secureEvidence,
                                     targetMatches: targetMatches, isFocused: isFocused,
                                     axOwnerMatches: axOwnerMatches, menuAction: menuAction, hit: pointerHit)
    }

    /**
     * The menu item a click landed on, named by the item itself. The element
     * under the pointer is usually the item's label, so the menu item above it
     * is the thing a replay presses. A click on the menu's background is not an
     * action and keeps whatever proof the generic path has.
     */
    private func menuItemIdentity(_ hit: AXUIElement) -> PointerIdentity? {
        var node: AXUIElement? = hit
        var depth = 0
        while let current = node, depth < 4 {
            let role = axString(current, kAXRoleAttribute as String)
            if role == "AXMenuItem" {
                return PointerIdentity(role: "AXMenuItem", name: pointerName(current, role: role))
            }
            // A menu surface only ever nests inside a menu, never a window.
            if role == "AXWindow" || role == "AXApplication" || role == "AXMenuBar" { return nil }
            node = axElement(current, kAXParentAttribute as String)
            depth += 1
        }
        return nil
    }

    /**
     * The menu path of a click on a menu item: the title of the item itself,
     * then walks up from the item's parent through its AXMenuItem /
     * AXMenuBarItem ancestors until the AXMenuBar. Bounded to the four levels
     * the flow records; a deeper chain is reported truncated.
     */
    private func menuPathSelection(_ hit: AXUIElement) -> (path: [String], truncated: Bool)? {
        // The clicked item is the nearest AXMenuItem at or above the hit (the
        // element under the pointer is usually the item's label, a static text
        // inside the item; sometimes the item itself). MenuPath.collect
        // counts the item as the deepest level through `item:`, so the
        // ancestor walk starts at the item's parent and never lists the item
        // as one of its own ancestors.
        var item: AXUIElement?
        var node: AXUIElement? = hit
        var up = 0
        while let current = node, up < 4 {
            let role = axString(current, kAXRoleAttribute as String, cap: Self.hitReadCapSeconds)
            if role == "AXMenuItem" { item = current; break }
            // A menu surface only ever nests inside a menu, never a window.
            if role == "AXWindow" || role == "AXApplication" || role == "AXMenuBar" { break }
            node = axElement(current, kAXParentAttribute as String)
            up += 1
        }
        guard let item else { return nil }
        var ancestors: [(role: String?, title: String?)] = []
        var parent = axElement(item, kAXParentAttribute as String)
        var depth = 0
        while let current = parent, depth < 12 {
            let role = axString(current, kAXRoleAttribute as String, cap: Self.hitReadCapSeconds)
            if let role {
                if role == "AXMenuBar" {
                    ancestors.append((role, nil))
                    break
                }
                let title = nonEmpty(axString(current, kAXTitleAttribute as String, cap: Self.hitReadCapSeconds)) ??
                    nonEmpty(axString(current, kAXDescriptionAttribute as String, cap: Self.hitReadCapSeconds))
                ancestors.append((role, title))
            }
            if role == "AXWindow" || role == "AXApplication" { break }
            parent = axElement(current, kAXParentAttribute as String)
            depth += 1
        }
        let itemTitle = pointerName(item, role: "AXMenuItem")
        return MenuPath.collect(item: itemTitle, ancestors: ancestors)
    }

    /**
     * The app window a menu action belongs to: the window that had focus when
     * the menu opened. A menu never becomes a scope of its own, so the window is
     * proved the same way a focus probe would prove it.
     */
    private func menuScopeWindow(pid: Int32, title: inout String?) -> Int? {
        if pid == focusPid, let number = focusWindowNumber {
            if let focusTitle, !focusTitle.isEmpty { title = focusTitle }
            return number
        }
        let axApp = Self.axApplication(pid: pid, timeout: { [unowned self] in self.axTimeoutNow() })
        guard let main = axElement(axApp, kAXMainWindowAttribute as String),
              let number = windowNumber(for: main, pid: pid) else { return nil }
        if let label = axString(main, kAXTitleAttribute as String), !label.isEmpty { title = label }
        return number
    }

    /**
     * The label of an anonymous cell (or a row that holds one): the visible
     * text of the row the click landed in. An NSOpenPanel-style list puts the
     * title on a static text child of the row while the element under the
     * pointer is a cell without a name; the name is read from the row's own
     * children so the hit metadata can carry it.
     */
    private func cellLabelSelection(_ hit: AXUIElement) -> (role: String, name: String, element: AXUIElement?)? {
        // Walk up from the hit to the nearest cell or row the click landed in.
        var node: AXUIElement? = hit
        var depth = 0
        var cell: AXUIElement?
        var row: AXUIElement?
        while let current = node, depth < 6 {
            let role = axString(current, kAXRoleAttribute as String, cap: Self.hitReadCapSeconds)
            if role == "AXWindow" || role == "AXApplication" { break }
            if cell == nil, role == "AXCell" { cell = current }
            if row == nil, role == "AXRow" || role == "AXOutlineRow" { row = current; break }
            node = axElement(current, kAXParentAttribute as String)
            depth += 1
        }
        let carrier = cell ?? row
        guard let carrier else { return nil }
        let carrierRole = axString(carrier, kAXRoleAttribute as String) ?? ""
        // Walk to the enclosing row of the cell if one was not seen yet.
        if row == nil, let cell {
            var up = axElement(cell, kAXParentAttribute as String)
            var upDepth = 0
            while let current = up, upDepth < 4 {
                let role = axString(current, kAXRoleAttribute as String, cap: Self.hitReadCapSeconds)
                if role == "AXRow" || role == "AXOutlineRow" { row = current; break }
                if role == "AXWindow" || role == "AXApplication" { break }
                up = axElement(current, kAXParentAttribute as String)
                upDepth += 1
            }
        }
        guard let container = row ?? cell else { return nil }
        // The candidates are collected in the order CellLabel.resolve weighs
        // them: (a) the clicked cell itself first (when it names itself, the
        // hit is not anonymous and resolve returns its name), then the row's
        // subtree (cells, static texts, text fields of the name column), so a
        // named sibling cell/static text of the row beats (b) the row's own
        // value, then (c) a static text covering the cell, then (d) the
        // cell's own name when it sits away from the cell frame. A neighbour
        // column's named cell carries bounds that do not intersect the clicked
        // cell and is skipped by resolve until (c)/(d).
        var candidates: [CellLabel.Candidate] = []
        func candidate(_ element: AXUIElement) -> CellLabel.Candidate {
            let role = axString(element, kAXRoleAttribute as String, cap: Self.hitReadCapSeconds)
            let name = pointerName(element, role: role) ??
                nonEmpty(axString(element, kAXValueAttribute as String, cap: Self.hitReadCapSeconds))
            var bounds: CGRect?
            if let position = axPoint(element, kAXPositionAttribute as String, cap: Self.hitReadCapSeconds),
               let size = axSize(element, kAXSizeAttribute as String, cap: Self.hitReadCapSeconds) {
                bounds = CGRect(origin: position, size: size)
            }
            return CellLabel.Candidate(role: role, name: name, bounds: bounds)
        }
        if let cell {
            candidates.append(candidate(cell))
        }
        func collect(_ element: AXUIElement, depth: Int, limit: Int) {
            guard depth < limit else { return }
            for child in axElements(element, kAXChildrenAttribute as String) {
                if let cell, CFEqual(child, cell) { continue }
                candidates.append(candidate(child))
                if depth + 1 < limit { collect(child, depth: depth + 1, limit: limit) }
            }
        }
        collect(container, depth: 0, limit: 3)
        if let containerRole = axString(container, kAXRoleAttribute as String, cap: Self.hitReadCapSeconds) {
            candidates.append(CellLabel.Candidate(
                role: containerRole,
                name: pointerName(container, role: containerRole) ??
                    nonEmpty(axString(container, kAXValueAttribute as String, cap: Self.hitReadCapSeconds))))
        }
        var cellBounds: CGRect?
        if let cell,
           let position = axPoint(cell, kAXPositionAttribute as String, cap: Self.hitReadCapSeconds),
           let size = axSize(cell, kAXSizeAttribute as String, cap: Self.hitReadCapSeconds) {
            cellBounds = CGRect(origin: position, size: size)
        }
        guard let label = CellLabel.resolve(candidates: candidates, cellBounds: cellBounds) else {
            return nil
        }
        // The nearest AXCell (or the row that holds it) is the element the
        // label stands for, matching the tree's `cell` role.
        let role = cell != nil ? "AXCell" : (carrierRole.isEmpty ? "AXRow" : carrierRole)
        return (role, label, cell ?? row)
    }

    /**
     * The element under the pointer with the nearest named item above it. Finder
     * names a file on an enclosing cell or row, or on the static text label
     * named by its value; the field under the pointer is often anonymous.
     */
    private func pointerIdentitySelection(_ hit: AXUIElement) -> (identity: PointerIdentity, element: AXUIElement)? {
        // A file item is named by its file, not by the columns its row shows.
        if let selection = fileItemIdentity(hit) { return selection }
        // Prefer the element that actually accepts the press. Finder's sidebar
        // item is a named static text inside a clickable tree item; recording
        // the label alone makes the replay walk up again and again.
        var probe: AXUIElement? = hit
        var level = 0
        var best: (rank: Int, identity: PointerIdentity, element: AXUIElement)?
        let traceIdentity = ProcessInfo.processInfo.environment["CUEKEEPER_TRACE_IDENTITY"] == "1"
        while let current = probe, level < 6 {
            let currentRole = axString(current, kAXRoleAttribute as String)
            if traceIdentity {
                let actions = axActions(current).joined(separator: ",")
                let name = pointerName(current, role: currentRole) ?? ""
                let line = "[identity] \(currentRole ?? "?") actions=[\(actions)] name=\(name)\n"
                let path = "/tmp/cuekeeper-identity.log"
                if let handle = FileHandle(forWritingAtPath: path) {
                    handle.seekToEndOfFile()
                    handle.write(Data(line.utf8))
                    handle.closeFile()
                } else {
                    FileManager.default.createFile(atPath: path, contents: Data(line.utf8))
                }
            }
            if currentRole == "AXWindow" || currentRole == "AXApplication" { break }
            if let currentRole, axActions(current).contains(kAXPressAction),
               let name = pointerName(current, role: currentRole), !name.isEmpty {
                // Rank by how much the role means "the item the user clicked":
                // a row owns the click, its cell is close, its label is only
                // text that happens to answer a press.
                let rank: Int
                switch currentRole {
                case "AXTreeItem", "AXRow", "AXListItem", "AXOutlineRow", "AXOutlineItem": rank = 4
                case "AXCell": rank = 3
                case "AXButton", "AXLink", "AXImage": rank = 2
                case "AXStaticText", "AXText": rank = 1
                default: rank = 2
                }
                if best == nil || rank > best!.rank {
                    best = (rank, PointerIdentity(role: currentRole, name: name), current)
                }
            }
            probe = axElement(current, kAXParentAttribute as String)
            level += 1
        }
        if let best { return (best.identity, best.element) }
        let role = axString(hit, kAXRoleAttribute as String)
        let element = PointerElement(role: role, name: pointerName(hit, role: role))
        // The common case is a named hit; do not touch its ancestry then.
        if let name = element.name, !name.isEmpty {
            return PointerIdentityResolver.resolve(hit: element, ancestors: []).map { ($0, hit) }
        }
        var ancestors: [PointerElement] = []
        var namedAncestor: AXUIElement?
        var node = axElement(hit, kAXParentAttribute as String)
        var depth = 0
        while let current = node, depth < 6 {
            let parentRole = axString(current, kAXRoleAttribute as String)
            // A window or application title is a scope, never a target.
            if parentRole == "AXWindow" || parentRole == "AXApplication" { break }
            let ancestor = PointerElement(role: parentRole, name: pointerName(current, role: parentRole))
            ancestors.append(ancestor)
            if let name = ancestor.name, !name.isEmpty,
               let role = ancestor.role, PointerIdentityResolver.itemRoles.contains(role) {
                namedAncestor = current
                break
            }
            node = axElement(current, kAXParentAttribute as String)
            depth += 1
        }
        return PointerIdentityResolver.resolve(hit: element, ancestors: ancestors).map { ($0, namedAncestor ?? hit) }
    }

    /**
     * The file item a click landed on, named by the file itself.
     *
     * A list view row's own name joins the columns it shows ("今天 21:36 616
     * 字节 JSON"), and the field under the pointer is anonymous. The file's
     * display name comes from AXFilename, then its file URL, then the text
     * field in the row's first (name) column. Nothing else names the item: a
     * row without a file keeps whatever proof the generic path has.
     */
    private func fileItemIdentity(_ hit: AXUIElement) -> (identity: PointerIdentity, element: AXUIElement)? {
        var node: AXUIElement? = hit
        var row: AXUIElement?
        var filename: String?
        var urlName: String?
        var depth = 0
        while let current = node, depth < 6 {
            let role = axString(current, kAXRoleAttribute as String)
            // A window or application title is a scope, never a target.
            if role == "AXWindow" || role == "AXApplication" { break }
            if filename == nil { filename = nonEmpty(axString(current, kAXFilenameAttribute as String)) }
            if urlName == nil {
                urlName = axString(current, kAXURLAttribute as String).flatMap(fileURLName)
            }
            if row == nil, role == "AXOutlineRow" || role == "AXRow" { row = current }
            node = axElement(current, kAXParentAttribute as String)
            depth += 1
        }
        let column = row.flatMap(nameColumnValue)
        guard let name = PointerFileItem.name(filename: filename, url: urlName, column: column) else { return nil }
        // The row is the item a replay clicks; without one the hit is all we have.
        let carrier = row ?? hit
        guard let role = axString(carrier, kAXRoleAttribute as String), !role.isEmpty else { return nil }
        return (PointerIdentity(role: PointerIdentityResolver.snapshotRole(role), name: name), carrier)
    }

    /** The text a row's first (name) column shows; later columns are descriptions. */
    private func nameColumnValue(_ row: AXUIElement) -> String? {
        let cells = axElements(row, kAXChildrenAttribute as String).filter {
            axString($0, kAXRoleAttribute as String) == "AXCell"
        }
        // A single cell is an icon or a sidebar row, whose own name already holds
        // the item. A list row has one cell per column and names nothing itself.
        guard cells.count >= 2, let cell = cells.first else { return nil }
        if let value = nonEmpty(axString(cell, kAXValueAttribute as String)) { return value }
        for child in axElements(cell, kAXChildrenAttribute as String) {
            let role = axString(child, kAXRoleAttribute as String)
            guard role == "AXTextField" || role == "AXStaticText" || role == "AXText" else { continue }
            if let label = pointerName(child, role: role) { return label }
            if let value = nonEmpty(axString(child, kAXValueAttribute as String)) { return value }
        }
        return nil
    }

    /** The display name in a file URL, or nil when it names no local file. */
    private func fileURLName(_ raw: String) -> String? {
        guard let url = URL(string: raw), url.isFileURL else { return nil }
        let name = url.lastPathComponent
        return name.isEmpty ? nil : name
    }

    private func nonEmpty(_ value: String?) -> String? {
        guard let value, !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        return value
    }

    private func axElements(_ element: AXUIElement, _ name: String) -> [AXUIElement] {
        guard let value = axAttribute(element, name), CFGetTypeID(value) == CFArrayGetTypeID(),
              let array = value as? [AXUIElement] else { return [] }
        return array
    }

    /** What an element names itself by; a static text label uses its value. */
    private func pointerName(_ element: AXUIElement, role: String?) -> String? {
        if let title = axString(element, kAXTitleAttribute as String), !title.isEmpty { return title }
        if let description = axString(element, kAXDescriptionAttribute as String), !description.isEmpty {
            return description
        }
        if role == "AXStaticText" || role == "AXText",
           let value = axString(element, kAXValueAttribute as String), !value.isEmpty {
            return value
        }
        return nil
    }

    private func livePointerEvidence(point: NSPoint) -> [String: Any] {
        let window = NSWindow.windowNumber(at: point, belowWindowWithWindowNumber: 0)
        let quartzY = NSScreen.screens.first.map { $0.frame.maxY - point.y } ?? point.y
        let target = GlobalPointerTarget(eventWindow: nil, liveWindow: window > 0 ? window : nil,
                                         destination: nil, predatesFocus: false)
        return pointerEvidence(point: CGPoint(x: point.x, y: quartzY), target: target).fields(forClick: false)
    }

    private func unresolvedPointerEvidence() -> GlobalPointerEvidence {
        let secureEvidence = IsSecureEventInputEnabled() ? ["system_secure_input"] : []
        return GlobalPointerEvidence(owner: [:], focusGeneration: focusGeneration, secureEvidence: secureEvidence,
                                     targetMatches: false, isFocused: false, axOwnerMatches: nil)
    }

    /** The system authorization UI is not the app that asked for the password. */
    private func isSecurityAgent(_ app: String?) -> Bool {
        guard let app else { return false }
        return app == "com.apple.SecurityAgent"
    }

    /** AX protects a control when its role or subrole names a secure input. */
    private func secureControl(role: String?, subrole: String?) -> Bool {
        (role ?? "").contains("Secure") || (subrole ?? "").contains("Secure")
    }

    private func emitGap(_ code: String, detail: String? = nil) {
        var row: [String: Any] = [
            "kind": "gap", "gapCode": code,
            "t": elapsedMs(), "seen": wallClockMs(), "focusGeneration": focusGeneration,
            "secure": IsSecureEventInputEnabled(),
        ]
        if let detail { row["detail"] = detail }
        emit(row)
    }

    /** AX roles that accept typed text. A protected field is one of them. */
    private static let editableRoles: Set<String> = [
        "AXTextField", "AXTextArea", "AXSearchField", "AXComboBox", "AXSecureTextField",
    ]

    /**
     * What reading the focused control proved, and whether it could be read at
     * all.
     *
     * "Could not read" is not "not protected": a secure field whose role read
     * timed out looks exactly like an ordinary control, and text that cannot be
     * proven non-secure must not leave the helper. Callers therefore have to
     * check `classified` before treating the absence of `secure` as safety.
     */
    private struct FocusRead {
        let fields: [String: Any]?
        let verdict: FocusVerdict

        static let unread = FocusRead(fields: nil, verdict: FocusVerdict(classified: false, secure: false))

        var classified: Bool { verdict.classified }
        var secure: Bool { verdict.secure }
    }

    /**
     * Constant-time evidence about the accessibility focused element: role,
     * label, screen frame and whether it accepts text. Only single attributes
     * are read — never kAXValueAttribute — so a secure field's content never
     * enters the stream, and no window tree is walked.
     *
     * The role and subrole are the attributes a security decision rests on, so
     * a read that does not answer them reports `unread` instead of a control
     * that merely looks unprotected. The label and bounds are enrichment: a
     * failed read of those only omits them.
     */
    private func focusElementEvidence(_ application: NSRunningApplication? = nil) -> FocusRead {
        guard let targetPid = focusPid ?? application?.processIdentifier else { return .unread }
        let axApp = Self.axApplication(pid: targetPid, timeout: { [unowned self] in self.axTimeoutNow() })
        guard let element = axElement(axApp, kAXFocusedUIElementAttribute as String) else { return .unread }
        let roleRead = axStringRead(element, kAXRoleAttribute as String)
        let subroleRead = axStringRead(element, kAXSubroleAttribute as String)
        // The decision itself is a pure function of what was read, so the helper
        // and the offline test agree on what "could not classify" means.
        let verdict = FocusVerdict.read(role: roleRead.value, roleFailed: roleRead.failed,
                                       subrole: subroleRead.value, subroleFailed: subroleRead.failed)
        guard verdict.classified, let role = roleRead.value else { return .unread }
        var evidence: [String: Any] = ["role": role]
        // Finder's filename cell is an AXTextField that is not editable until
        // a rename begins. AXEditable is the control's own answer; a role table
        // alone turns selecting a file into a text-input placeholder.
        evidence["editable"] = axBool(element, "AXEditable") ?? false
        if verdict.secure {
            // A protected control keeps its role but never a label.
            evidence["secure"] = true
        } else {
            let title = axString(element, kAXTitleAttribute as String)
            let label = title?.isEmpty == false ? title : axString(element, kAXDescriptionAttribute as String)
            if let label, !label.isEmpty { evidence["name"] = String(label.prefix(256)) }
        }
        if let position = axPoint(element, kAXPositionAttribute as String),
           let size = axSize(element, kAXSizeAttribute as String),
           size.width > 0, size.height > 0 {
            evidence["bounds"] = [Int(position.x.rounded()), Int(position.y.rounded()),
                                  Int(size.width.rounded()), Int(size.height.rounded())]
        }
        return FocusRead(fields: evidence, verdict: verdict)
    }

    /** The bound instance, or nil when no path identity was requested. */
    private func boundApplication() -> NSRunningApplication? {
        guard let pid else { return nil }
        return NSRunningApplication(processIdentifier: pid)
    }

    /// Queues one line for the engine. The callback never waits on the reader:
    /// a blocked `write` inside a tap callback is a tap the system disables.
    /// An injected offline sink receives the row instead of the pipe.
    func emit(_ object: [String: Any]) {
        if let output { output(object); return }
        do {
            var line = try JSONSerialization.data(withJSONObject: object)
            line.append(0x0A)
            writer.append(line)
        } catch {
            failed = true
            stop()
        }
    }

    /// Writes anything still queued. Only a session that is ending calls this.
    func flushOutput() {
        writer.flush()
    }

    func stop(_ code: String? = nil, detail: String? = nil) {
        guard !stopped else { return }
        stopped = true
        hover.reset()
        recordingDeadline?.invalidate()
        traceMouseLifecycle("stopped", code: code)
        if let code {
            failed = true
            var error = ["kind": "error", "code": code]
            error["detail"] = detail
            emit(error)
        }
        // The session summary closes the stream: the engine needs the paused time
        // to tell the recording's net length from its wall-clock length.
        if started != nil { emit(["kind": "stopped", "pausedMs": pausedTotalMs()]) }
        // The session is over; the last lines must reach the engine before the
        // process exits, so this is the one place that waits for the pipe.
        writer.flush()
        guard let application = NSApp else { return }
        application.stop(nil)
        // Wake only the helper's own AppKit event queue.
        if let wake = NSEvent.otherEvent(with: .applicationDefined, location: .zero,
                                        modifierFlags: [], timestamp: 0, windowNumber: 0,
                                        context: nil, subtype: 0, data1: 0, data2: 0) {
            application.postEvent(wake, atStart: true)
        }
    }

    func noteHotKeys(stop: Bool, pause: Bool) {
        stopHotKeyAvailable = stop
        pauseHotKeyAvailable = pause
    }

    func prepare(tap: CFMachPort, seconds: TimeInterval) {
        self.tap = tap
        self.seconds = seconds
        // Nothing is on screen yet. The HUD is created in `begin`, in the same
        // moment capture starts, so the tap warm-up cannot look like a running
        // recording. The tap settles here, before READY.
        CGEvent.tapEnable(tap: tap, enable: true)
        let now = ProcessInfo.processInfo.systemUptime
        readyNotBefore = now + 0.35
        indicatorDeadline = 0
        traceMouseLifecycle("tap_enable_requested")
    }

    /// Starts capture and puts the HUD on screen in the same moment. Returns
    /// `false` when the panel has not proved itself visible yet; the session
    /// retries until `indicatorDeadline` and then stops, so a recording never
    /// runs without the indicator it promised.
    @discardableResult
    private func begin() -> Bool {
        guard !stopped, let tap else { return true }
        guard CFMachPortIsValid(tap), CGEvent.tapIsEnabled(tap: tap) else {
            stop("TAP_UNAVAILABLE", detail: "The input event tap did not enable")
            return true
        }
        // A path-bound recording proves the selected window belongs to the
        // instance named by the caller before any input is attributed to it.
        var identity: [String: Any]?
        if let pid {
            guard let application = boundApplication(), !application.isTerminated,
                  application.bundleIdentifier == app else {
                stop("IDENTITY_MISMATCH", detail: "The bound process is no longer running")
                return true
            }
            let owner = windowOwnerPid()
            guard owner == pid else {
                stop("IDENTITY_MISMATCH", detail: "The selected window belongs to another process")
                return true
            }
            identity = [
                "pid": Int(pid),
                "bundlePath": bundlePath ?? application.bundleURL?.resolvingSymlinksInPath().path ?? "",
                "windowOwnerPid": Int(owner ?? 0),
            ]
        }
        var indicatorEvidence: Any = false
        if let indicator {
            // The plate's icon buttons are real controls for pause/stop; the
            // two Carbon global hot keys (Esc stop, ⌃⌥P pause) call the same
            // two actions, so clicking and the chord always land in one place.
            indicator.onPause = { [weak self] in self?.togglePauseFromControl() }
            indicator.onStop = { [weak self] in self?.stop() }
            if let detail = indicator.show() {
                stop("INDICATOR_NOT_VISIBLE", detail: detail)
                return true
            }
            switch indicator.visibility() {
            case .confirmed(let evidence):
                indicatorEvidence = evidence
            case .waiting(let detail):
                // The Window Server has not listed the panel yet. Pull it back
                // so nothing on screen claims a recording that has not started,
                // and retry from the session timer instead of recording blind.
                indicator.hide()
                let now = ProcessInfo.processInfo.systemUptime
                if indicatorDeadline == 0 { indicatorDeadline = now + 2 }
                if now >= indicatorDeadline {
                    stop("INDICATOR_NOT_VISIBLE", detail: detail)
                }
                return false
            }
        }
        startedUptimeNs = DispatchTime.now().uptimeNanoseconds
        started = ProcessInfo.processInfo.systemUptime
        // The moment capture really begins, on the same wall clock the CLI and
        // the workbench read. A supervisor that dates the recording from this
        // value cannot count the tap warm-up as recording time.
        let readyAt = Int((Date().timeIntervalSince1970 * 1000).rounded())
        let deadline = Timer(timeInterval: seconds, repeats: false) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self else { return }
                self.stop()
            }
        }
        recordingDeadline = deadline
        RunLoop.main.add(deadline, forMode: .common)
        updateIndicator()
        playCue()
        traceMouseLifecycle("ready")
        // `keyboardCaptured` is the protocol fact the CLI checks: the helper
        // never listens to the keyboard, so text is not part of a recording.
        var ready: [String: Any] = ["kind": "ready", "indicator": indicatorEvidence,
                                    "keyboardCaptured": false, "global": global, "readyAt": readyAt]
        ready["identity"] = identity
        emit(ready)
        if !stopHotKeyAvailable {
            warn("ESCAPE_KEY_UNAVAILABLE",
                 detail: "Escape could not be registered; use the HUD stop button")
        }
        if !pauseHotKeyAvailable {
            warn("PAUSE_KEY_UNAVAILABLE",
                 detail: "The pause chord \(IndicatorControlsLayout.pauseChord) could not be registered; use the HUD pause button")
        }
        refreshSystemDialog()
        refreshFocus()
        return true
    }

    func closeIndicator() {
        indicator?.hide()
        if started != nil, let cue = playCue() {
            RunLoop.current.run(until: Date().addingTimeInterval(min(cue.duration, 0.5)))
        }
    }

    @discardableResult
    private func playCue() -> NSSound? {
        guard sound, let cue = NSSound(named: NSSound.Name("Tink")) else { return nil }
        cue.play()
        return cue
    }

    func rebuildIndicator() {
        // A display change before capture begins must not create the HUD early;
        // `begin` will build it at the ready moment.
        guard started != nil, !stopped else { return }
        if let detail = indicator?.show() {
            stop("INDICATOR_NOT_VISIBLE", detail: detail)
            return
        }
        updateIndicator()
    }

    /// Offline test seam: makes the helper look like a running global session
    /// without opening a tap, a run loop or a panel. It sets the same fields
    /// `begin` sets at the ready moment; nothing else in production calls it
    /// (only the pause integration test does).
    func startForTest(now: TimeInterval) {
        started = now
        startedUptimeNs = DispatchTime.now().uptimeNanoseconds
        targetWasFrontmost = false
        targetIsFrontmost = false
        systemDialogVisible = false
        stopHotKeyAvailable = true
        pauseHotKeyAvailable = true
        readyNotBefore = 0
    }

    /// The helper fields the pause integration test reads and the pause state
    /// it drives while paused.
    var testPointer: RecordingPointer {
        get { pointer }
        set { pointer = newValue }
    }
    var testPauseState: RecordingPause { pauseState }

    /// Offline test seam: one pointer observation through the helper's own
    /// paused branch, without a real CGEvent or a screen. The paused branch is
    /// the same expression `receivePointer` uses (through PausePointer); while
    /// recording it drives the helper's own `pointer` so a press before a pause
    /// opens the gesture the pause then cuts.
    func pausedPointerForTest(eventKind: PointerObservation.Event, sample: PointerSample) {
        if pauseState.pausedAt != nil {
            notePausedInput(isJoinedRelease: PausePointer.pausedNote(eventKind: eventKind, state: pauseState))
            return
        }
        switch eventKind {
        case .down: _ = pointer.press(sample, button: 0, modifiers: [])
        case .drag: _ = pointer.drag(sample, modifiers: [])
        case .up: _ = pointer.release(sample, modifiers: [])
        }
    }

    private func updateIndicator() {
        guard let started else { return }
        let now = ProcessInfo.processInfo.systemUptime
        let sample = pauseState.sample(now: now, started: started)
        indicator?.update(elapsed: sample.activeMs / 1000, paused: sample.paused,
                          starting: !sample.paused && now - started < 3)
    }

    @discardableResult
    func refreshFocus() -> NSRunningApplication? {
        guard started != nil, !stopped else { return nil }
        if global { return refreshGlobalFocus() }
        let frontmost = NSWorkspace.shared.frontmostApplication
        let target = pid.map { frontmost?.processIdentifier == $0 ? frontmost : nil }
            ?? (frontmost?.bundleIdentifier == app ? frontmost : nil)
        let active = target != nil
        guard active != targetIsFrontmost else { return target }
        targetIsFrontmost = active
        if targetWasFrontmost {
            emit(["kind": "focus", "active": active])
        }
        targetWasFrontmost = true
        secureInput = false
        return target
    }


    func checkSession() {
        guard !stopped, let tap else { return }
        if started == nil {
            let now = ProcessInfo.processInfo.systemUptime
            guard now >= readyNotBefore else { return }
            _ = begin()
            return
        }
        // Once a recording is bound to one instance, losing that instance or
        // its window ends the capture instead of re-attributing input.
        if let pid {
            guard let application = boundApplication(), !application.isTerminated,
                  application.bundleIdentifier == app else {
                stop("IDENTITY_CHANGED", detail: "The bound process stopped during recording")
                return
            }
            guard windowOwnerPid() == pid else {
                stop("IDENTITY_CHANGED", detail: "The selected window stopped belonging to the bound process")
                return
            }
        }
        guard AXIsProcessTrusted() else {
            if global { emitGap("CAPTURE_GAP", detail: "accessibility_lost") }
            stop("ACCESSIBILITY_LOST")
            return
        }
        guard CFMachPortIsValid(tap) else { stop("TAP_UNAVAILABLE"); return }
        // A tap the callback notification could not repair (it never arrived, or
        // the system disabled it again at once) is still repaired here; the gap
        // and the diagnostic go through the same path as the notification.
        if !CGEvent.tapIsEnabled(tap: tap) { recoverTap("session_timer") }
        refreshSystemDialog()
        refreshFocus()
        flushHover()
        if targetIsFrontmost && pauseState.pausedAt == nil { checkSecureInput() }
        updateIndicator()
    }

    @discardableResult
    private func checkSecureInput() -> Bool {
        let enabled = IsSecureEventInputEnabled()
        if enabled && !secureInput { warn("SECURE_INPUT") }
        secureInput = enabled
        return enabled
    }

    private func warn(_ code: String, detail: String? = nil) {
        var row: [String: Any] = ["kind": "warning", "code": code]
        if let detail { row["detail"] = detail }
        emit(row)
    }

    /// Toggles pause from either the HUD button or the pause hot key and
    /// repaints the plate in the same turn, so the label, dot and icon all
    /// read the same state. The transition's boundary and gap are emitted here,
    /// as it happens, never delayed to the next input or the next tick.
    func togglePauseFromControl() {
        guard started != nil, !stopped else { return }
        togglePause()
        updateIndicator()
    }

    /// Offline test seam: the pause chord's handler, without the indicator
    /// repaint or the Carbon registration; it calls the same `togglePause`.
    func togglePauseForTest(at now: TimeInterval, dialogVisible: Bool) {
        guard started != nil, !stopped else { return }
        togglePause(now: now, dialogVisible: dialogVisible)
    }

    /// Offline test seam: the helper's real `receive(_:_:)` pointer path
    /// without a tap or a screen. Builds a synthetic pointer event of the
    /// given kind (mouse down/up/drag) and passes it through the helper's own
    /// `receive` (which is where the paused branch and the late release's
    /// unmatched-up drop live). The event carries no posting process, so the
    /// physical-only filter treats it as hardware input.
    func receivePointerForTest(eventKind: PointerObservation.Event,
                               sample: PointerSample,
                               modifiers: CGEventFlags = []) -> PointerObservation.Reason {
        let type: CGEventType
        switch eventKind {
        case .down: type = .leftMouseDown
        case .up: type = .leftMouseUp
        case .drag: type = .leftMouseDragged
        }
        guard let event = CGEvent(mouseEventSource: nil, mouseType: type,
                                  mouseCursorPosition: sample.location,
                                  mouseButton: .left) else { return .beforeReady }
        event.timestamp = sample.timestamp
        event.setIntegerValueField(.mouseEventNumber, value: sample.eventNumber)
        event.setIntegerValueField(.mouseEventClickState, value: sample.clickState)
        // Synthetic events get a source/target PID (the test process, which
        // owns neither ownPID... actually ownPID is the test process): clear the
        // posting/target process fields so the event classifies as hardware.
        event.setIntegerValueField(.eventSourceUnixProcessID, value: 0)
        event.setIntegerValueField(.eventTargetUnixProcessID, value: 0)
        event.flags = modifiers
        // The CGEvent reports its own location/timestamp fields; the sample
        // passed in is authoritative for the event number/click state too.
        lastPointerReason = nil
        receive(type, event)
        return lastPointerReason ?? .beforeReady
    }

    /// The reason `receivePointer` last classified (for the offline test to
    /// assert the path a pointer event actually took: e.g. `.unmatchedUp`).
    private var lastPointerReason: PointerObservation.Reason?
    /// Offline test seam: the window number the screen hit test reports for the
    /// next pointer events, so a headless test can land a synthetic press on a
    /// window it names. Never set in a real session.
    var testHitWindowOverride: Int?

    private func togglePause(now: TimeInterval? = nil, dialogVisible: Bool? = nil) {
        let at = now ?? ProcessInfo.processInfo.systemUptime
        // A resume closes the pause: its boundary and, if input arrived while
        // paused, the pause_input gap first, then the dialog and the focus are
        // read again — the pause skipped both, so the resume does them here,
        // before any event after it is judged. A pause cuts any open press or
        // drag short: the pointer state is reset by the transition, and the
        // gap says a gesture was cut. The transition itself comes from
        // PauseToggle, the same seam the offline integration test drives.
        let resuming = pauseState.pausedAt != nil
        // The dialog is read once, only for a resume: a pause never reads it
        // (the stream's dialog state keeps what it last saw). PauseToggle decides
        // from this same reading whether the resume's refresh step runs, and
        // refreshSystemDialog reuses it rather than reading again.
        var dialogStep: PauseToggle.DialogStep = .none
        var visible: Bool?
        if resuming {
            visible = dialogVisible ?? (global && started != nil && !stopped ? SystemDialog.isVisible() : nil)
            dialogStep = PauseToggle.dialogStep(visible: visible, reading: systemDialogVisible)
        }
        let outcome = PauseToggle.run(state: pauseState, pointer: pointer, at: at, dialogStep: dialogStep)
        pauseState = outcome.state
        pointer = outcome.pointer
        if pauseState.pausedAt != nil {
            pendingPointEvidence = nil
            hover.reset()
        }
        applyPauseSteps(outcome.steps, dialogVisible: visible)
    }

    /// Runs the steps `RecordingPause` lists for one transition, in that order.
    private func applyPauseSteps(_ steps: [RecordingPause.Step], dialogVisible: Bool? = nil) {
        for step in steps {
            switch step {
            case .boundary:
                emit(["kind": "boundary"])
            case .gap(let detail):
                emitGap("CAPTURE_GAP", detail: detail)
            case .refreshSystemDialog:
                refreshSystemDialog(whilePaused: true, visible: dialogVisible)
            case .clearTargetFrontmost:
                targetIsFrontmost = false
            case .refreshFocus:
                refreshFocus()
            }
        }
    }

    /// Input that arrives while paused is not recorded, but it is not silently
    /// lost either: the resume names it with a `pause_input` gap.
    private func notePausedInput(isJoinedRelease: Bool = false) {
        pauseState.notePausedInput(isJoinedRelease: isJoinedRelease)
    }


    /// Times one tap callback. macOS disables a tap whose callback overruns its
    /// budget, and the disable arrives as another callback of this same tap, so
    /// the two facts are reported here rather than in the session timer: a slow
    /// callback is a warning (nothing was lost yet), a disabled tap is a gap.
    func handleTapEvent(_ type: CGEventType, _ event: CGEvent) {
        let operation = Self.operationName(type)
        // Pointer and wheel evidence can be recovered from the window tree
        // afterwards, so callbacks get the tighter budget that keeps the system
        // from disabling the tap.
        let budget = operation == "pointer" || operation == "hover" || operation == "scroll"
            ? TapGuard.pointerBudgetMs : TapGuard.workBudgetMs
        tapGuard.begin(operation, now: DispatchTime.now().uptimeNanoseconds, budgetMs: budget)
        receive(type, event)
        let ms = tapGuard.end(now: DispatchTime.now().uptimeNanoseconds)
        if ms >= TapGuard.slowCallbackMs { noteSlowCallback(ms) }
    }

    /// What the callback is doing, in the words the diagnostic uses.
    private static func operationName(_ type: CGEventType) -> String {
        switch type {
        case .mouseMoved: return "hover"
        case .leftMouseDown, .rightMouseDown, .otherMouseDown,
             .leftMouseUp, .rightMouseUp, .otherMouseUp,
             .leftMouseDragged, .rightMouseDragged: return "pointer"
        case .scrollWheel: return "scroll"
        default: return "event"
        }
    }

    /// A callback that finished close to the system's disable threshold. This is
    /// diagnosis only: the tap was still delivering, so nothing became a gap.
    /// Nothing is reported before capture begins: there is no recording to
    /// explain, and the stream is not readable yet.
    private func noteSlowCallback(_ ms: Int) {
        guard started != nil, !stopped else { return }
        let seen = tapGuard.noteSlowCallback()
        guard seen <= 3 else { return }
        warn("TAP_SLOW_CALLBACK",
             detail: "\(tapGuard.operation) processing on the main thread took \(ms) ms; the system tap callback itself returned immediately")
    }

    /// A tap the system disabled. Re-enabling from the notification itself keeps
    /// the unobservable interval to the moment of the disable instead of leaving
    /// the stream off until the one-second session timer notices. The gap stays
    /// in either case: re-enabling proves later input is observable, not that the
    /// interval the tap was off lost nothing.
    private func recoverTap(_ reason: String) {
        guard let tap else { return }
        let notice = tapGuard.interrupted(reason: reason)
        if !CGEvent.tapIsEnabled(tap: tap) {
            CGEvent.tapEnable(tap: tap, enable: true)
            traceMouseLifecycle("tap_re_enable_requested")
        }
        // A press held across the interruption can no longer be paired with its
        // release, so the pointer state starts clean rather than guessing.
        pointer = RecordingPointer()
        pendingPointEvidence = nil
        // Before capture begins there is no recording to explain a gap to; the
        // tap is simply brought back so the session can start.
        guard started != nil, !stopped else { return }
        warn("TAP_INTERRUPTED",
             detail: "\(reason): previous callback \(notice.lastCallbackMs) ms in \(notice.lastOperation); interruption \(notice.count) this recording")
        if global { emitGap("STALE_CAPTURE", detail: "tap_interrupted") }
    }

    func receive(_ type: CGEventType, _ event: CGEvent) {
        // The system disables a tap whose callback blocked too long and reports
        // it on this same callback. Recover here, at the moment it happened.
        if type == .tapDisabledByTimeout {
            recoverTap("timeout")
            return
        }
        if type == .tapDisabledByUserInput {
            recoverTap("user_input")
            return
        }
        switch type {
        case .leftMouseDown, .rightMouseDown, .otherMouseDown, .scrollWheel:
            refreshSystemDialog()
        default:
            break
        }
        if systemDialogVisible {
            if pauseState.pausedAt != nil { notePausedInput() }
            switch type {
            case .leftMouseDown, .rightMouseDown, .otherMouseDown, .scrollWheel:
                if systemDialogDropped == 0 {
                    warn("SYSTEM_DIALOG_INPUT_IGNORED",
                         detail: "a macOS system dialog was visible; input sent to it is not recorded")
                }
                systemDialogDropped += 1
            default:
                break
            }
            return
        }
        if type == .mouseMoved {
            receiveHover(event)
            return
        }
        // Any button or wheel action ends the current dwell; a later move
        // starts a new one.
        hover.reset()
        switch type {
        case .leftMouseDown, .rightMouseDown, .otherMouseDown:
            receivePointer(type, event, eventKind: .down)
            return
        case .leftMouseUp, .rightMouseUp, .otherMouseUp:
            receivePointer(type, event, eventKind: .up)
            return
        case .leftMouseDragged, .rightMouseDragged:
            receivePointer(type, event, eventKind: .drag)
            return
        case .scrollWheel:
            receiveScroll(event)
            return
        default:
            break
        }
    }


    private func focusOwner() -> [String: Any] {
        var owner: [String: Any] = [:]
        if let focusApp { owner["app"] = focusApp }
        if let focusPid { owner["pid"] = Int(focusPid) }
        if let focusInstance { owner["processInstance"] = focusInstance }
        if let focusWindowNumber { owner["windowNumber"] = focusWindowNumber }
        if let focusTitle { owner["windowTitle"] = focusTitle }
        if isSecurityAgent(focusApp) { owner["securityAgent"] = true }
        return owner
    }

    private func registerEvent() -> Bool {
        if events < eventLimit {
            events += 1
            if events == eventLimit {
                if global {
                    emitGap("CAPTURE_GAP", detail: "event_limit")
                } else {
                    warn("EVENT_LIMIT")
                }
            }
        }
        return events <= eventLimit
    }

    private func traceMouseLifecycle(_ event: String, code: String? = nil) {
        guard traceClicks else { return }
        var row: [String: Any] = ["kind": "click_trace", "stage": "native", "event": event,
                                  "targetWindow": window, "seenAtMs": Int(Date().timeIntervalSince1970 * 1000),
                                  "observedUptimeNs": String(DispatchTime.now().uptimeNanoseconds)]
        row["code"] = code
        emit(row)
    }

    private func receivePointer(_ type: CGEventType, _ event: CGEvent, eventKind: PointerObservation.Event) {
        let phase: PointerObservation.Phase
        if stopped { phase = .stopping }
        else if started == nil { phase = .preparing }
        else if pauseState.pausedAt != nil { phase = .paused }
        else { phase = .recording }
        guard traceClicks || phase == .recording else {
            if phase == .paused {
                lastPointerReason = .paused
                // A release that joins the press from before the pause is the
                // one click pressed across the pause, not recorded and not
                // paused input; anything else here was ignored by the pause.
                notePausedInput(isJoinedRelease: PausePointer.pausedNote(eventKind: eventKind, state: pauseState))
            }
            return
        }

        let sample = PointerSample(timestamp: event.timestamp, location: event.location,
                                   eventNumber: event.getIntegerValueField(.mouseEventNumber),
                                   clickState: event.getIntegerValueField(.mouseEventClickState))
        let button = event.getIntegerValueField(.mouseEventButtonNumber)
        let screenPoint = eventKind == .down || traceClicks || global ? NSScreen.screens.first.map {
            NSPoint(x: sample.location.x, y: $0.frame.maxY - sample.location.y)
        } : nil
        let hit = testHitWindowOverride
            ?? screenPoint.map { NSWindow.windowNumber(at: $0, belowWindowWithWindowNumber: 0) }
        let frontmost = traceClicks || !global ? NSWorkspace.shared.frontmostApplication : nil
        var targetAppFrontmost: Bool?
        if !global, let frontmost {
            if let pid {
                targetAppFrontmost = frontmost.processIdentifier == pid
            } else {
                targetAppFrontmost = frontmost.bundleIdentifier == app
            }
        }
        // The top normal window is a diagnostic hint for activation within the same app.
        var frontWindow: Int?
        if !global, hit == window, let frontmost, targetAppFrontmost == true,
           let info = CGWindowListCopyWindowInfo(.optionOnScreenOnly, kCGNullWindowID) as? [[String: Any]] {
            let top = info.first {
                ($0[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == frontmost.processIdentifier &&
                ($0[kCGWindowLayer as String] as? NSNumber)?.intValue == 0
            }
            frontWindow = (top?[kCGWindowNumber as String] as? NSNumber)?.intValue
        }
        let modifiers = event.flags.intersection([.maskCommand, .maskControl, .maskAlternate, .maskShift])
        let plainClick = modifiers.isEmpty &&
            (type == .leftMouseDown || (type == .rightMouseDown && button == 1))
        let observation = PointerObservation(
            phase: phase, event: eventKind, plainClick: plainClick,
            recorderEvent: event.getIntegerValueField(.eventTargetUnixProcessID) == ownPID ||
                event.getIntegerValueField(.eventSourceUnixProcessID) == ownPID ||
                isPostedByAutomation(event),
            overIndicator: screenPoint.map { indicator?.covers($0) == true } ?? false,
            hitWindow: hit.flatMap { $0 > 0 ? $0 : nil },
            targetWindow: global ? (hit ?? 0) : window,
            targetAppFrontmost: global ? nil : targetAppFrontmost,
            frontWindow: global ? nil : frontWindow, button: button
        )
        var reason = observation.reason
        if global, reason == .noWindow, plainClick {
            // Keep the press/release pair even when its scope is unresolved,
            // so the gap carries the same point, count and button as a click.
            reason = .awaitingRelease
        }
        var click: RecordingPointer.Click?
        var drag: RecordingPointer.Drag?
        defer { if phase == .recording { lastPointerReason = reason } }
        switch reason {
        case .awaitingRelease:
            reason = pointer.press(sample, button: button, modifiers: modifierNames(modifiers))
            if global, reason == .awaitingRelease {
                let eventWindow = event.getIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent)
                let targetPID = Int32(exactly: event.getIntegerValueField(.eventTargetUnixProcessID))
                let target = GlobalPointerTarget(
                    eventWindow: (1...Int64(Int32.max)).contains(eventWindow) ? Int(eventWindow) : nil,
                    liveWindow: observation.hitWindow,
                    destination: targetPID.flatMap { $0 > 0 ? $0 : nil },
                    predatesFocus: sample.timestamp > 0 && sample.timestamp < focusChangedAtNs
                )
                pendingPointEvidence = pointerEvidence(point: sample.location, target: target, forClick: true)
            }
        case .unmatchedUp where type == .leftMouseUp || type == .rightMouseUp:
            (reason, click, drag) = pointer.release(sample, modifiers: modifierNames(modifiers))
            if (reason == .accepted || reason == .dragAccepted) && events >= eventLimit { reason = .eventLimit }
        case .dragObserved:
            reason = pointer.drag(sample, modifiers: modifierNames(modifiers))
        case .unsupportedClick, .overlay, .otherWindow, .noWindow:
            if type == .leftMouseDown || type == .rightMouseDown {
                pointer = RecordingPointer()
                pendingPointEvidence = nil
            }
        case .paused:
            // Observed only when tracing; the paused input is noted above so a
            // resume can name it.
            break
        default:
            break
        }
        if traceClicks {
            emit(observation.trace(sample: sample, reason: reason, down: click?.down,
                                   seenAtMs: Int(Date().timeIntervalSince1970 * 1000),
                                   button: button,
                                   modifierFlags: modifiers.rawValue,
                                   quartzWindow: event.getIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent)))
        }
        guard !stopped else { return }
        switch reason {
        case .accepted:
            guard started != nil, let click, registerEvent() else { return }
            if click.truncated { warn("MULTI_CLICK_TRUNCATED") }
            // A pointer timestamp is wall uptime, so the paused time has to be
            // removed here too: a click after a pause belongs on the same active
            // clock as the keys and scrolls around it.
            let captureTime = global
                ? click.elapsedMilliseconds(since: startedUptimeNs)
                    .map { max(0, $0 - Int((pauseState.totalPaused * 1000).rounded())) }
                : nil
            let evidence = global ? (pendingPointEvidence ?? unresolvedPointerEvidence()) : nil
            pendingPointEvidence = nil
            var emitted = click.payload(t: captureTime ?? elapsedMs(), seen: wallClockMs(), evidence: evidence)
            // The click's focus evidence names the control that will receive
            // typing next, so the TypeScript side can bind text without a tree
            // read and can retarget a container click to that control.
            if global, let fields = focusElementEvidence().fields { emitted["focus"] = fields }
            if traceClicks { emitted["traceId"] = click.down.traceId }
            emit(emitted)
        case .dragStarted:
            // Announce pickup before the drop so the CLI can bind both endpoints
            // against the tree the gesture started from.
            guard started != nil else { return }
            emit(["kind": "drag_start"])
        case .dragAccepted:
            guard started != nil, let drag, registerEvent() else { return }
            var emitted: [String: Any] = [
                "kind": "drag",
                "from": [Int(drag.from.location.x.rounded()), Int(drag.from.location.y.rounded())],
                "to": [Int(drag.to.location.x.rounded()), Int(drag.to.location.y.rounded())],
                "path": drag.path.map { [Int($0.location.x.rounded()), Int($0.location.y.rounded())] },
                "durationMs": drag.durationMs,
                "modifiers": drag.modifiers,
                "button": drag.button == 1 ? "right" : "left",
                "t": elapsedMs(),
                "seen": Int(Date().timeIntervalSince1970 * 1000),
            ]
            if global {
                let evidence = pendingPointEvidence ?? unresolvedPointerEvidence()
                // v2 cannot navigate and drag in one gesture.
                if let number = evidence.owner["windowNumber"] as? Int {
                    emitted["fromWindowNumber"] = number
                }
                for (key, value) in evidence.fields(forClick: false) { emitted[key] = value }
                pendingPointEvidence = nil
                if let primary = NSScreen.screens.first {
                    let dropPoint = NSPoint(x: drag.to.location.x, y: primary.frame.maxY - drag.to.location.y)
                    let dropWindow = NSWindow.windowNumber(at: dropPoint, belowWindowWithWindowNumber: 0)
                    if dropWindow > 0 { emitted["toWindowNumber"] = dropWindow }
                }
            }
            if traceClicks { emitted["traceId"] = drag.from.traceId }
            emit(emitted)
        case .unsupportedClick:
            // The warning names where the press landed, on which window and
            // focused owner, in which phase and why it was not a plain click,
            // so a recording that lacks the click can say why without tracing.
            // It is diagnostic only: the press is still not recorded.
            if registerEvent() {
                warn(type == .leftMouseDown ? "UNSUPPORTED_CLICK" : "UNSUPPORTED_EVENT",
                     detail: observation.unsupportedDetail(point: sample.location,
                                                            heldModifiers: modifierNames(modifiers),
                                                            focusApp: focusApp, focusWindow: focusWindowNumber))
            }
        case .eventLimit:
            _ = registerEvent()
        case .overlay, .otherWindow, .noWindow:
            emit(["kind": "boundary"])
        default:
            break
        }
        if eventKind == .up {
            refreshSystemDialog()
        }
    }

    private func modifierNames(_ flags: CGEventFlags) -> [String] {
        let names: [(CGEventFlags, String)] = [
            (.maskCommand, "meta"), (.maskControl, "ctrl"), (.maskAlternate, "alt"), (.maskShift, "shift"),
        ]
        return names.compactMap { flag, name in flags.contains(flag) ? name : nil }
    }

    /// An unpressed move becomes a hover step only after the pointer settles in
    /// one small area. The tracker ignores every shorter pass.
    private func receiveHover(_ event: CGEvent) {
        guard started != nil, !stopped else { return }
        guard pauseState.pausedAt == nil else {
            notePausedInput()
            hover.reset()
            return
        }
        let destination = event.getIntegerValueField(.eventTargetUnixProcessID)
        guard destination != ownPID, event.getIntegerValueField(.eventSourceUnixProcessID) != ownPID,
              !isPostedByAutomation(event) else {
            hover.reset()
            return
        }
        // Hover is read-only. A full focus probe on every mouse move spends the
        // main-thread budget for nothing; the session timer and the activation
        // notification already keep `targetIsFrontmost` current.
        guard targetIsFrontmost, let primary = NSScreen.screens.first else {
            hover.reset()
            return
        }
        let point = NSPoint(x: event.location.x, y: primary.frame.maxY - event.location.y)
        guard indicator?.covers(point) != true else {
            hover.reset()
            return
        }
        let hit = NSWindow.windowNumber(at: point, belowWindowWithWindowNumber: 0)
        if global {
            guard let focusWindowNumber, hit == focusWindowNumber else {
                hover.reset()
                return
            }
        } else {
            guard hit == window else {
                hover.reset()
                return
            }
        }
        guard let emission = hover.sample(location: event.location, timestamp: event.timestamp,
                                          primaryScreenHeight: primary.frame.maxY) else { return }
        emitHover(emission)
    }

    /// Called from the session timer: a pointer that stopped moving sends no
    /// further samples, so its dwell would otherwise never be reported.
    private func flushHover() {
        guard !systemDialogVisible, started != nil, !stopped, pauseState.pausedAt == nil,
              targetIsFrontmost, let primary = NSScreen.screens.first else {
            hover.reset()
            return
        }
        guard let emission = hover.flush(now: DispatchTime.now().uptimeNanoseconds,
                                         primaryScreenHeight: primary.frame.maxY) else { return }
        emitHover(emission)
    }

    /// `emission` already carries the Quartz point that goes into the flow and
    /// the AppKit point the window hit test needs, so this only adds the times,
    /// the ownership evidence and the event.
    private func emitHover(_ emission: HoverEmission) {
        guard started != nil, registerEvent() else { return }
        // The pointer's own times, read before the AX ownership query: a slow
        // round trip must not move the step's `atMs` or its wall clock.
        let t = elapsedMs()
        let seen = wallClockMs()
        var evidence: [String: Any] = [:]
        if global {
            // A hover outside the focused window is noise, not a step.
            let live = livePointerEvidence(point: emission.hitPoint)
            guard live["decision"] as? String == "record" else { return }
            evidence = live
        }
        emit(emission.payload(t: t, seen: seen, evidence: evidence))
    }

    /// Wheel input is scoped to the selected window and recorded as line deltas,
    /// which replay posts back through the driver's wheel command.
    private func receiveScroll(_ event: CGEvent) {
        guard started != nil, !stopped else { return }
        guard pauseState.pausedAt == nil else {
            notePausedInput()
            return
        }
        let destination = event.getIntegerValueField(.eventTargetUnixProcessID)
        guard destination != ownPID, event.getIntegerValueField(.eventSourceUnixProcessID) != ownPID,
              !isPostedByAutomation(event) else { return }
        // Scroll is read-only too; the cached foreground state is enough and
        // avoids an AX focus probe on the event stream.
        guard targetIsFrontmost else { return }
        guard let primary = NSScreen.screens.first else { return }
        let point = NSPoint(x: event.location.x, y: primary.frame.maxY - event.location.y)
        guard indicator?.covers(point) != true else {
            emit(["kind": "boundary"])
            return
        }
        if !global, NSWindow.windowNumber(at: point, belowWindowWithWindowNumber: 0) != window {
            emit(["kind": "boundary"])
            return
        }
        var deltaY = event.getIntegerValueField(.scrollWheelEventDeltaAxis1)
        var deltaX = event.getIntegerValueField(.scrollWheelEventDeltaAxis2)
        if deltaX == 0 && deltaY == 0 {
            // Continuous devices report point or fixed-point deltas instead.
            deltaY = Int64(event.getDoubleValueField(.scrollWheelEventPointDeltaAxis1).rounded())
            deltaX = Int64(event.getDoubleValueField(.scrollWheelEventPointDeltaAxis2).rounded())
        }
        if deltaX == 0 && deltaY == 0 {
            deltaY = Int64(event.getDoubleValueField(.scrollWheelEventFixedPtDeltaAxis1).rounded())
            deltaX = Int64(event.getDoubleValueField(.scrollWheelEventFixedPtDeltaAxis2).rounded())
        }
        guard deltaX != 0 || deltaY != 0 else { return }
        guard registerEvent() else { return }
        var payload: [String: Any] = [
            "kind": "scroll",
            "point": [Int(point.x.rounded()), Int(point.y.rounded())],
            "deltaX": Int(deltaX.clamped(to: -scrollDeltaLimit...scrollDeltaLimit)),
            "deltaY": Int(deltaY.clamped(to: -scrollDeltaLimit...scrollDeltaLimit)),
            "phase": scrollPhase(event.getIntegerValueField(.scrollWheelEventScrollPhase)),
            "t": elapsedMs(),
            "seen": Int(Date().timeIntervalSince1970 * 1000),
        ]
        if global {
            // Scrolling a window that is not the focused one cannot be replayed
            // as a focused step; the evidence says so and the engine gaps it.
            let evidence = livePointerEvidence(point: point)
            for (key, value) in evidence { payload[key] = value }
        }
        emit(payload)
    }

    private func scrollPhase(_ value: Int64) -> String {
        if value & 8 != 0 { return "cancelled" }
        if value & 4 != 0 { return "ended" }
        if value & 2 != 0 { return "changed" }
        if value & 1 != 0 { return "began" }
        return "none"
    }
}

/// The pause toggle as one pure step: the transition the helper emits, the
/// state it carries away, and the answer to `RecordingPause`'s resume steps.
/// `togglePause` and the offline integration test both use this, so the test
/// exercises the helper's own pause path rather than a copy of it.
struct PauseToggleOutcome {
    let state: RecordingPause
    let pointer: RecordingPointer
    let steps: [RecordingPause.Step]
}

enum PauseToggle {
    /// What the resume's one dialog read found, whether the step runs, and the
    /// reading itself (reused by refreshSystemDialog so it is read once).
    enum DialogStep: Equatable {
        case none
        case refresh(visible: Bool)
    }

    /// Whether a resume's dialog step runs, from the one visibility reading
    /// (nil when the dialogs could not be read) and the last visibility the
    /// stream reported. A dialog that opened and closed inside the pause is
    /// net unchanged: no system_dialog event is added (see RecordingPause).
    static func dialogStep(visible: Bool?, reading: Bool) -> DialogStep {
        guard let visible, visible != reading else { return .none }
        return .refresh(visible: visible)
    }

    /// The helper's pause toggle: the transition, the pointer it leaves, and
    /// the steps it runs, in order. `dialogStep` is the resume's dialog answer
    /// (`.none` for a pause). The caller already decided the transition is
    /// taken while recording.
    static func run(state: RecordingPause, pointer: RecordingPointer,
                    at now: TimeInterval, dialogStep: DialogStep = .none) -> PauseToggleOutcome {
        var next = state
        var nextPointer = pointer
        let transition: RecordingPause.Transition
        let resuming = state.pausedAt != nil
        if resuming {
            transition = next.resume(at: now)
        } else {
            let open = nextPointer.hasOpenGesture
            nextPointer = RecordingPointer()
            transition = next.pause(at: now, hasOpenGesture: open)
        }
        var steps: [RecordingPause.Step] = []
        for step in RecordingPause.steps(transition, resuming: resuming) {
            switch step {
            case .refreshSystemDialog:
                if case .refresh = dialogStep { steps.append(step) }
            default:
                steps.append(step)
            }
        }
        return PauseToggleOutcome(state: next, pointer: nextPointer, steps: steps)
    }
}

/// What a pause would do to the pointer and the stream right now, and how a
/// pointer input while paused is named.
enum PausePointer {
    /// A release that joins the press from before the pause is the one click
    /// pressed across the pause, not recorded and not paused input; anything
    /// else while paused was ignored by the pause.
    static func pausedNote(eventKind: PointerObservation.Event, state: RecordingPause) -> Bool {
        eventKind == .up && state.openGestureCutAtPause
    }
}

private let scrollDeltaLimit: Int64 = 1000

private extension Int64 {
    func clamped(to range: ClosedRange<Int64>) -> Int64 {
        Swift.min(Swift.max(self, range.lowerBound), range.upperBound)
    }
}

// ANSI virtual key codes are used only for physical shortcut keys. Printable
// text comes from the event's Unicode payload and preserves capitalization.


@MainActor
private enum ReplayIndicatorMode {
    static func run() {
        let application = NSApplication.shared
        _ = application.setActivationPolicy(.accessory)
        application.finishLaunching()
        let indicator = RecordingIndicator(mode: .replay)
        let cancel = {
            FileHandle.standardOutput.write(Data("{\"event\":\"cancel\"}\n".utf8))
            exit(0)
        }
        // The replay HUD exposes a clickable end button; Escape is the only
        // keyboard key the helper observes. Recording's pause chord is not
        // registered, because a replay neither pauses nor should hold ⌃⌥P
        // away from other apps.
        indicator.onStop = cancel
        if let detail = indicator.show() {
            FileHandle.standardError.write(Data("replay indicator: \(detail)\n".utf8))
        }
        indicator.update(elapsed: 0, paused: false, starting: false)
        let hotKeys = SessionHotKeys(onStop: cancel, onTogglePause: nil)
        let started = hotKeys.start()
        if !started.stop {
            FileHandle.standardError.write(Data("replay indicator: Escape could not be registered\n".utf8))
        }
        FileHandle.standardOutput.write(Data("{\"event\":\"ready\"}\n".utf8))
        signal(SIGTERM) { _ in exit(0) }
        signal(SIGINT) { _ in exit(0) }
        let start = Date()
        let timer = DispatchSource.makeTimerSource(queue: .main)
        timer.schedule(deadline: .now() + 1, repeating: 1)
        timer.setEventHandler {
            MainActor.assumeIsolated {
                indicator.update(elapsed: Int(Date().timeIntervalSince(start)), paused: false, starting: false)
            }
        }
        timer.resume()
        application.run()
        hotKeys.stop()
    }

}

/// The pointer event tap owns a run loop on its own thread. Its callback
/// only copies the event and hands it to the main actor, so a busy main run
/// loop (focus probes, AppKit, the indicator) can never leave the tap
/// unserviced and make macOS disable it.
final class EventTapBridge: @unchecked Sendable {
    /// The Capture lives for the whole process; the tap only forwards to it.
    let capturePointer: UnsafeMutableRawPointer
    private let lock = NSLock()
    private var tapPort: CFMachPort?
    private var runLoop: CFRunLoop?
    private let ready = DispatchSemaphore(value: 0)

    init(capture: Capture) {
        capturePointer = Unmanaged.passUnretained(capture).toOpaque()
    }

    func start(tap: CFMachPort, source: CFRunLoopSource) {
        lock.lock()
        tapPort = tap
        lock.unlock()
        let thread = Thread { [weak self] in
            guard let self else { return }
            let loop = CFRunLoopGetCurrent()
            self.lock.lock()
            self.runLoop = loop
            self.lock.unlock()
            CFRunLoopAddSource(loop, source, .commonModes)
            self.ready.signal()
            CFRunLoopRun()
        }
        thread.name = "cuekeeper.capture.tap"
        thread.start()
        // The tap is enabled by `Capture.prepare` on main only after the source
        // is attached, so no event can arrive before its run loop services it.
        _ = ready.wait(timeout: .now() + 1)
    }

    func reenable() {
        lock.lock()
        let tap = tapPort
        lock.unlock()
        if let tap, !CGEvent.tapIsEnabled(tap: tap) {
            CGEvent.tapEnable(tap: tap, enable: true)
        }
    }

    func stop() {
        lock.lock()
        let loop = runLoop
        let tap = tapPort
        lock.unlock()
        if let tap { CGEvent.tapEnable(tap: tap, enable: false) }
        if let loop { CFRunLoopStop(loop) }
    }
}

/// The keyboard chords this product observes: Escape stops recording or
/// replay, and the pause chord toggles the recording's pause. Both are Carbon
/// global hot keys, not event taps: macOS sends only the registered chords to
/// the helper, other keys never enter the process, and no Input Monitoring
/// permission is involved.
///
/// The pause chord's key code and modifiers come from `SessionHotkey`, which
/// the offline tests also compile. Only the two registered chords can ever be
/// delivered to this handler; the handler reads the hot key ID back and
/// dispatches, it never opens a keyboard event stream.
final class SessionHotKeys {
    private let onStop: () -> Void
    /// Nil in replay: the pause chord is then never registered, so another
    /// app keeps ⌃⌥P for itself.
    private let onTogglePause: (() -> Void)?
    private var stopRef: EventHotKeyRef?
    private var pauseRef: EventHotKeyRef?
    private var handler: EventHandlerRef?

    init(onStop: @escaping () -> Void, onTogglePause: (() -> Void)?) {
        self.onStop = onStop
        self.onTogglePause = onTogglePause
    }

    /// Whether a session with this pause handler registers the pause chord:
    /// only a session that gave one wants it. Replay passes nil, so it
    /// neither holds ⌃⌥P nor handles it. A pure decision so the offline test
    /// can check it without Carbon.
    static func pauseWanted(hasTogglePause: Bool) -> Bool {
        hasTogglePause
    }

    /// Registers Escape and, when a pause handler was given, the pause chord.
    /// Each answer is returned so the caller can warn about the one that could
    /// not be registered without losing the other.
    func start() -> (stop: Bool, pause: Bool) {
        var eventType = EventTypeSpec(eventClass: OSType(kEventClassKeyboard),
                                      eventKind: UInt32(kEventHotKeyPressed))
        let context = Unmanaged.passUnretained(self).toOpaque()
        let installed = InstallEventHandler(GetApplicationEventTarget(), { _, event, userData in
            guard let userData else { return noErr }
            let hotKeys = Unmanaged<SessionHotKeys>.fromOpaque(userData).takeUnretainedValue()
            hotKeys.handle(event)
            return noErr
        }, 1, &eventType, context, &handler)
        guard installed == noErr else { return (false, false) }
        // A chord is registered only for a handler that will act on it. An
        // unregistered chord stays available to other applications.
        let pauseWanted = SessionHotKeys.pauseWanted(hasTogglePause: onTogglePause != nil)
        let stopOK = register(SessionHotkey.stop, ref: &stopRef)
        let pauseOK = pauseWanted ? register(SessionHotkey.pause, ref: &pauseRef) : false
        if !stopOK && !pauseOK {
            stop()
        }
        return (stopOK, pauseOK)
    }

    private func register(_ chord: SessionHotkey.Chord, ref: inout EventHotKeyRef?) -> Bool {
        let id = EventHotKeyID(signature: SessionHotkey.signature, id: chord.id)
        let status = RegisterEventHotKey(chord.keyCode, chord.modifiers, id,
                                         GetApplicationEventTarget(), 0, &ref)
        return status == noErr
    }

    /// The handler receives only `kEventHotKeyPressed`: a chord this session
    /// registered and nothing else. The hot key ID is the dispatch key.
    private func handle(_ event: EventRef?) {
        guard let event else { return }
        var id = EventHotKeyID(signature: 0, id: 0)
        var size = MemoryLayout<EventHotKeyID>.size
        let status = withUnsafeMutablePointer(to: &id) { pointer in
            GetEventParameter(event, EventParamName(kEventParamDirectObject),
                              EventParamType(typeEventHotKeyID), nil,
                              size, &size, pointer)
        }
        guard status == noErr else { return }
        switch id.id {
        case SessionHotkey.stop.id:
            DispatchQueue.main.async { [onStop] in onStop() }
        case SessionHotkey.pause.id:
            guard let onTogglePause else { break }
            DispatchQueue.main.async { onTogglePause() }
        default:
            break
        }
    }

    func stop() {
        if let stopRef {
            UnregisterEventHotKey(stopRef)
            self.stopRef = nil
        }
        if let pauseRef {
            UnregisterEventHotKey(pauseRef)
            self.pauseRef = nil
        }
        if let handler {
            RemoveEventHandler(handler)
            self.handler = nil
        }
    }
}

/// The chord definitions shared by the hot key registration and the offline
/// tests. A chord here is the whole keyboard surface of the recorder: both
/// are registered with `RegisterEventHotKey`, which delivers only the chord
/// itself and never exposes other keystrokes to the helper.
enum SessionHotkey {
    static let signature = OSType(0x43554B45) // "CUKE"
    static let stop = Chord(id: 1, keyCode: UInt32(kVK_Escape), modifiers: 0)
    /// ⌃⌥P: the default pause chord. It sits next to the control modifiers a
    /// recording shortcut is expected to use, and unlike ⌘ shortcuts it is
    /// not claimed by most apps. Change the two constants here to move it; the
    /// HUD hint and the tooltip read them from the same place.
    static let pause = Chord(id: 2, keyCode: UInt32(kVK_ANSI_P),
                             modifiers: UInt32(controlKey | optionKey))

    struct Chord {
        let id: UInt32
        let keyCode: UInt32
        let modifiers: UInt32
    }
}


// The offline pause integration test compiles recorder.swift with
// -D CUEKEEPER_PAUSE_TESTS so only the test's own @main runs; nothing in the
// helper's command main (tap, run loop, panel) is reachable from the test.
#if !CUEKEEPER_PAUSE_TESTS
@main
struct RecorderCommand {
    @MainActor
    static func main() {
        let args = CommandLine.arguments
        // Replay's persistent desktop driver shares this binary: one code
        // signature, one Accessibility grant, and the same bundle path as the
        // recorder. Its run loop stays alive while it waits
        // for commands so NSWorkspace's activation notifications stay current.
        if args.count == 2, args[1] == "--driver" {
            runDriver()
            return
        }
        if args.count == 2, args[1] == "--driver-version" {
            print("{\"version\":\"\(driverVersion)\",\"protocol\":\(protocolVersion)}")
            exit(0)
        }
        // Ask macOS for Accessibility from inside the bundled recorder. The
        // app triggers this so the operator never has to find the helper in
        // Finder; the TCC prompt names the process that actually needs it.
        // Escape and the pointer tap both use this one grant.
        if args.count == 2, args[1] == "--request-permissions" {
            let promptKey = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
            let accessibility = AXIsProcessTrustedWithOptions([promptKey: true] as CFDictionary)
            // Screen Recording is only needed for screenshot assertions. Ask
            // for it in the same visit, but never stack both prompts: an
            // unanswered Accessibility request comes first.
            let screenRecording = screenRecordingGranted() || (accessibility && requestScreenRecording())
            // Keyboard content is not captured; only Accessibility and window
            // capture are requested.
            print("{\"accessibility\":\(accessibility),\"inputMonitoring\":false," +
                  "\"screenRecording\":\(screenRecording)}")
            exit(0)
        }
        // Read-only TCC preflight for `cuekeeper doctor`; it never prompts.
        // Screen Recording is reported but is not required to record: only
        // screenshot assertions capture window contents.
        if args.count == 2, args[1] == "--permissions" {
            let accessibility = AXIsProcessTrusted()
            print("{\"accessibility\":\(accessibility),\"inputMonitoring\":false," +
                  "\"screenRecording\":\(screenRecordingGranted())}")
            exit(0)
        }
        // Read-only secure input probe for replay hand-off verification. It
        // starts no tap, reads no accessibility tree and needs no TCC grant.
        if args.count == 2, args[1] == "--secure-state" {
            print("{\"secure\":\(IsSecureEventInputEnabled())}")
            exit(0)
        }
        if args.count == 2, args[1] == "--system-dialog-state" {
            guard let visible = SystemDialog.isVisible() else { exit(1) }
            print("{\"visible\":\(visible)}")
            exit(0)
        }
        // Replay overlay: edge particles in blue, ended from its own button.
        // It shares this binary so it reuses the recorder's TCC grant.
        if args.count == 2, args[1] == "--replay-indicator" {
            ReplayIndicatorMode.run()
            return
        }
        let global = args.count >= 2 && args[1] == "--global"
        var app = ""
        var window = 0
        var seconds: Double
        var index: Int
        if global {
            // Global capture takes no target: `<helper> --global <seconds> ...`.
            guard args.count >= 3, let value = Double(args[2]), (1...3600).contains(value) else { exit(2) }
            seconds = value
            index = 3
        } else {
            guard args.count >= 4, let value = Int(args[2]), value > 0,
                  let duration = Double(args[3]), (1...90).contains(duration) else { exit(2) }
            app = args[1]
            window = value
            seconds = duration
            index = 4
        }
        // Identity switches pair a PID and canonical path with the container's
        // window number; any other token is rejected rather than ignored.
        var switches: [String] = []
        var pid: Int32?
        var appPath: String?
        var exclude = Set<String>()
        while index < args.count {
            switch args[index] {
            case "--no-indicator", "--sound", "--trace-clicks", "--physical-only":
                switches.append(args[index])
                index += 1
            case "--pid":
                guard !global, index + 1 < args.count, let value = Int32(args[index + 1]), value > 0 else { exit(2) }
                pid = value
                index += 2
            case "--app-path":
                guard !global, index + 1 < args.count, !args[index + 1].isEmpty else { exit(2) }
                appPath = args[index + 1]
                index += 2
            case "--exclude":
                guard global, index + 1 < args.count else { exit(2) }
                let entries = args[index + 1].split(separator: ",").map {
                    String($0).trimmingCharacters(in: .whitespaces)
                }
                guard !entries.isEmpty, entries.count <= 32 else { exit(2) }
                for entry in entries {
                    guard !entry.isEmpty,
                          entry.range(of: #"^[A-Za-z0-9][A-Za-z0-9.-]*(?:\.[A-Za-z0-9][A-Za-z0-9.-]*)+$"#,
                                      options: .regularExpression) != nil else { exit(2) }
                    exclude.insert(entry)
                }
                index += 2
            default:
                exit(2)
            }
        }
        let capture = Capture(app: app, window: window, pid: pid, bundlePath: appPath,
                              global: global, exclude: exclude,
                              showIndicator: !switches.contains("--no-indicator"),
                              sound: switches.contains("--sound"),
                              traceClicks: switches.contains("--trace-clicks"),
                              physicalOnly: switches.contains("--physical-only"))
        guard AXIsProcessTrusted() else {
            capture.emit(["kind": "error", "code": "ACCESSIBILITY_REQUIRED",
                          "detail": "Recording element input requires Accessibility access for this helper"])
            exit(2)
        }
        var observedTypes: [CGEventType] = [.leftMouseDown, .leftMouseUp, .rightMouseDown, .rightMouseUp,
                                            .otherMouseDown, .leftMouseDragged, .rightMouseDragged,
                                            .scrollWheel, .mouseMoved]
        if switches.contains("--trace-clicks") { observedTypes += [.otherMouseUp] }
        let mask = observedTypes.reduce(CGEventMask(0)) { $0 | (CGEventMask(1) << $1.rawValue) }
        let tapBridge = EventTapBridge(capture: capture)
        guard let tap = CGEvent.tapCreate(
            // An active tap only needs Accessibility. A listen-only tap asks
            // macOS for Input Monitoring even though this mask has no keyboard;
            // every callback returns the event unchanged.
            tap: .cgSessionEventTap, place: .tailAppendEventTap, options: .defaultTap,
            eventsOfInterest: mask, callback: { _, type, event, context in
                guard let context else { return Unmanaged.passUnretained(event) }
                let bridge = Unmanaged<EventTapBridge>.fromOpaque(context).takeUnretainedValue()
                // Re-enable on the tap thread before main sees the notice; a
                // blocked main thread must not keep the tap off.
                let disabled = type == .tapDisabledByTimeout || type == .tapDisabledByUserInput
                if disabled { bridge.reenable() }
                // The handler only needs the type for a disable notice, so a
                // copy failure there must not swallow the recovery.
                guard let copy = event.copy() ?? (disabled ? CGEvent(source: nil) : nil) else {
                    return Unmanaged.passUnretained(event)
                }
                let capturePointer = bridge.capturePointer
                DispatchQueue.main.async {
                    MainActor.assumeIsolated {
                        Unmanaged<Capture>.fromOpaque(capturePointer).takeUnretainedValue()
                            .handleTapEvent(type, copy)
                    }
                }
                return Unmanaged.passUnretained(event)
            }, userInfo: Unmanaged.passUnretained(tapBridge).toOpaque()
        ), let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0) else {
            capture.emit(["kind": "error", "code": "TAP_UNAVAILABLE"])
            exit(2)
        }
        CGEvent.tapEnable(tap: tap, enable: false)
        tapBridge.start(tap: tap, source: source)
        let application = NSApplication.shared
        guard application.setActivationPolicy(.accessory) else {
            capture.emit(["kind": "error", "code": "CAPTURE_APPKIT_SETUP", "detail": "Could not set accessory activation policy"])
            CFMachPortInvalidate(tap)
            exit(2)
        }
        let hotKeys = SessionHotKeys(
            onStop: { MainActor.assumeIsolated { capture.stop() } },
            onTogglePause: { MainActor.assumeIsolated { capture.togglePauseFromControl() } })
        let hotKeyStatus = hotKeys.start()
        capture.noteHotKeys(stop: hotKeyStatus.stop, pause: hotKeyStatus.pause)
        NSWindow.allowsAutomaticWindowTabbing = false
        let workspace = NSWorkspace.shared.notificationCenter
        let screens = NotificationCenter.default
        let focusObserver = workspace.addObserver(forName: NSWorkspace.didActivateApplicationNotification,
                                                  object: nil, queue: .main) { _ in
            MainActor.assumeIsolated { _ = capture.refreshFocus() }
        }
        let screenObserver = screens.addObserver(forName: NSApplication.didChangeScreenParametersNotification,
                                                  object: nil, queue: .main) { _ in
            MainActor.assumeIsolated { capture.rebuildIndicator() }
        }
        let tick = Timer(timeInterval: 0.25, repeats: true) { _ in
            MainActor.assumeIsolated { capture.checkSession() }
        }
        DispatchQueue.main.async {
            capture.prepare(tap: tap, seconds: seconds)
            RunLoop.main.add(tick, forMode: .common)
        }
        application.run()
        tick.invalidate()
        workspace.removeObserver(focusObserver)
        screens.removeObserver(screenObserver)
        hotKeys.stop()
        tapBridge.stop()
        CGEvent.tapEnable(tap: tap, enable: false)
        CFMachPortInvalidate(tap)
        capture.closeIndicator()
        capture.flushOutput()
        exit(capture.failed ? 1 : 0)
    }
}
#endif
