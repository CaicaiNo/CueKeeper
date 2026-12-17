import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

// One persistent accessibility session. Refs are assigned per snapshot and
// kept only for the latest tree; the engine re-reads a window before it
// dispatches an input, so a stale ref is a bug rather than a fallback.

func axAttribute(_ element: AXUIElement, _ name: String, timeout: Float = 1.5) -> CFTypeRef? {
    AXUIElementSetMessagingTimeout(element, timeout)
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success else {
        return nil
    }
    return value
}

func axString(_ element: AXUIElement, _ name: String, timeout: Float = 1.5) -> String? {
    guard let value = axAttribute(element, name, timeout: timeout) else { return nil }
    if let string = value as? String { return string }
    if let number = value as? NSNumber { return number.stringValue }
    return nil
}

func axBool(_ element: AXUIElement, _ name: String, timeout: Float = 1.5) -> Bool? {
    guard let value = axAttribute(element, name, timeout: timeout) else { return nil }
    if let number = value as? NSNumber { return number.boolValue }
    if let boolean = value as? Bool { return boolean }
    return nil
}

func axElements(_ element: AXUIElement, _ name: String, timeout: Float = 1.5) -> [AXUIElement] {
    guard let value = axAttribute(element, name, timeout: timeout),
          CFGetTypeID(value) == CFArrayGetTypeID(),
          let array = value as? [AXUIElement] else {
        return []
    }
    return array
}

func axPoint(_ element: AXUIElement, _ name: String) -> CGPoint? {
    guard let value = axAttribute(element, name), CFGetTypeID(value) == AXValueGetTypeID() else {
        return nil
    }
    var point = CGPoint.zero
    guard AXValueGetValue(value as! AXValue, .cgPoint, &point) else { return nil }
    return point
}

func axSize(_ element: AXUIElement, _ name: String) -> CGSize? {
    guard let value = axAttribute(element, name), CFGetTypeID(value) == AXValueGetTypeID() else {
        return nil
    }
    var size = CGSize.zero
    guard AXValueGetValue(value as! AXValue, .cgSize, &size) else { return nil }
    return size
}

func axActions(_ element: AXUIElement) -> [String] {
    AXUIElementSetMessagingTimeout(element, 1.5)
    var names: CFArray?
    guard AXUIElementCopyActionNames(element, &names) == .success,
          let names = names as? [String] else {
        return []
    }
    return names
}

func axChildren(_ element: AXUIElement) -> [AXUIElement] {
    let children = axElements(element, kAXChildrenAttribute as String)
    if !children.isEmpty { return children }
    // A few AppKit controls expose their content through AXContents instead of
    // AXChildren. Only use it when AXChildren is empty, so nobody is visited
    // twice.
    return axElements(element, kAXContentsAttribute as String)
}

func normalizedRole(_ raw: String) -> String {
    guard raw.hasPrefix("AX") else { return raw.lowercased() }
    let name = String(raw.dropFirst(2))
    switch name {
    case "Button": return "button"
    case "StaticText": return "statictext"
    case "TextField": return "textfield"
    case "TextArea": return "textarea"
    case "ScrollArea": return "scrollarea"
    case "Group": return "group"
    case "Window": return "window"
    case "Sheet": return "sheet"
    case "Row": return "row"
    case "Cell": return "cell"
    case "Image": return "image"
    case "CheckBox": return "checkbox"
    case "RadioButton": return "radiobutton"
    case "PopUpButton": return "pop up button"
    case "Menu": return "menu"
    case "MenuItem": return "menuitem"
    case "MenuBar": return "menubar"
    case "MenuBarItem": return "menubaritem"
    case "Toolbar": return "toolbar"
    case "TabGroup": return "tabgroup"
    case "RadioGroup": return "radiogroup"
    case "List": return "list"
    case "Outline": return "outline"
    case "Table": return "table"
    case "WebArea": return "webarea"
    case "Link": return "link"
    case "Slider": return "slider"
    case "ProgressIndicator": return "progressindicator"
    case "ComboBox": return "combobox"
    case "SplitGroup": return "splitgroup"
    case "LayoutArea": return "layoutarea"
    case "DisclosureTriangle": return "disclosure triangle"
    default: return name.lowercased()
    }
}

func windowListEntry(number: Int) -> [String: Any]? {
    guard let list = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements],
                                                kCGNullWindowID) as? [[String: Any]] else {
        return nil
    }
    return list.first { entry in
        (entry[kCGWindowNumber as String] as? NSNumber)?.intValue == number
    }
}

func windowNumber(for axWindow: AXUIElement, pid: pid_t) -> Int? {
    guard let list = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements],
                                                kCGNullWindowID) as? [[String: Any]] else {
        return nil
    }
    let owned = list.filter {
        ($0[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid &&
        ($0[kCGWindowLayer as String] as? NSNumber)?.intValue == 0
    }
    if let position = axPoint(axWindow, kAXPositionAttribute as String),
       let size = axSize(axWindow, kAXSizeAttribute as String) {
        for entry in owned {
            guard let box = entry[kCGWindowBounds as String] as? NSDictionary,
                  let rect = CGRect(dictionaryRepresentation: box),
                  abs(rect.minX - position.x) <= 4,
                  abs(rect.minY - position.y) <= 4,
                  abs(rect.width - size.width) <= 8,
                  abs(rect.height - size.height) <= 8,
                  let number = (entry[kCGWindowNumber as String] as? NSNumber)?.intValue else {
                continue
            }
            return number
        }
    }
    if owned.count == 1, let number = (owned[0][kCGWindowNumber as String] as? NSNumber)?.intValue {
        return number
    }
    return nil
}

/// Window titles and window state read through AX. CGWindowName can be empty
/// without Screen Recording, while the app's Accessibility grant already lets
/// the driver read the same title from its AX window. Only the app being listed
/// (and the frontmost app for focus) is enriched so a global inventory stays
/// cheap.
/// The accessibility role a window carries, read from the AX attributes only
/// (never from the CGWindow layer): AXSubrole first, then AXRole. A sheet is
/// `sheet`; an AXDialog is `dialog`, which is not a sheet. Anything else the
/// driver does not name is absent and treated as unknown.
func axWindowRole(_ element: AXUIElement) -> String? {
    let subrole = axString(element, kAXSubroleAttribute as String)
    if subrole == "AXSheet" { return "sheet" }
    if subrole == "AXDialog" { return "dialog" }
    let role = axString(element, kAXRoleAttribute as String)
    if role == "AXSheet" { return "sheet" }
    if role == "AXWindow" { return "window" }
    return nil
}

/// Whether a window list entry belongs to the window role: a sheet or a
/// dialog is a surface of another window, never a window of its own.
func axWindowIsSurface(role: String?) -> Bool {
    role == "sheet" || role == "dialog"
}

/// One layer-0 window of the process: its number and frame from the CGWindow
/// list.
struct AXWindowFrame: Equatable {
    let number: Int
    let x: CGFloat
    let y: CGFloat
    let width: CGFloat
    let height: CGFloat
}

/// The layer-0 windows of `pid`, read from the CGWindow window list.
private func axOwnedLayerZeroFrames(pid: pid_t) -> [AXWindowFrame] {
    guard let list = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements],
                                                kCGNullWindowID) as? [[String: Any]] else {
        return []
    }
    return axLayerZeroFrames(from: list, pid: Int(pid))
}

/// The layer-0 windows of one process from a CGWindow window list: number
/// and frame of each entry whose owner pid and layer 0 match.
func axLayerZeroFrames(from list: [[String: Any]], pid: Int) -> [AXWindowFrame] {
    list.compactMap { entry in
        guard let owner = (entry[kCGWindowOwnerPID as String] as? NSNumber)?.intValue, owner == pid,
              let layer = (entry[kCGWindowLayer as String] as? NSNumber)?.intValue, layer == 0,
              let number = (entry[kCGWindowNumber as String] as? NSNumber)?.intValue,
              let box = entry[kCGWindowBounds as String] as? NSDictionary,
              let rect = CGRect(dictionaryRepresentation: box) else { return nil }
        return AXWindowFrame(number: number, x: rect.minX, y: rect.minY, width: rect.width, height: rect.height)
    }
}

/// Matches one AX frame to a window-list entry of the process: the smallest
/// entry whose frame is within 4 px in position and 8 px in size of the AX
/// frame (`position` nil: the AX frame could not be read). A sheet or dialog
/// is only ever matched by its own frame, never by the single-window
/// fallback: that would hand it the host window's number. A host window gets
/// the single-window fallback when the process has exactly one layer-0 window
/// and the AX frame could not be matched.
func axMatchWindowFrame(position: (x: CGFloat, y: CGFloat)?, size: (width: CGFloat, height: CGFloat)?,
                        owned: [AXWindowFrame], fallback: Bool) -> Int? {
    if let position, let size {
        var best: (number: Int, distance: CGFloat)?
        for entry in owned {
            let dx = abs(entry.x - position.x), dy = abs(entry.y - position.y)
            let dw = abs(entry.width - size.width), dh = abs(entry.height - size.height)
            guard dx <= 4, dy <= 4, dw <= 8, dh <= 8 else { continue }
            let distance = dx + dy + dw + dh
            if best == nil || distance < best!.distance { best = (entry.number, distance) }
        }
        if let best { return best.number }
    }
    guard fallback, owned.count == 1 else { return nil }
    return owned[0].number
}

/// The CGWindow number of an AX window: its own frame match, or the
/// single-window fallback for a host window of a one-window process.
func axWindowNumber(_ element: AXUIElement, owned: [AXWindowFrame], fallback: Bool) -> Int? {
    let position = axPoint(element, kAXPositionAttribute as String)
    let size = axSize(element, kAXSizeAttribute as String)
    return axMatchWindowFrame(
        position: position.map { ($0.x, $0.y) },
        size: size.map { ($0.width, $0.height) },
        owned: owned, fallback: fallback)
}

/// The host AXWindow a sheet hangs from: its AXWindow attribute when that
/// differs from the sheet itself, else the nearest AXWindow ancestor.
private func axHostWindow(_ element: AXUIElement) -> AXUIElement? {
    if let window = axAttribute(element, kAXWindowAttribute as String),
       CFGetTypeID(window) == AXUIElementGetTypeID() {
        let host = unsafeBitCast(window, to: AXUIElement.self)
        if !CFEqual(host, element) { return host }
    }
    var node: AXUIElement? = element
    var depth = 0
    while let current = node, depth < 6 {
        if axString(current, kAXRoleAttribute as String) == "AXWindow" { return current }
        guard let parent = axAttribute(current, kAXParentAttribute as String),
              CFGetTypeID(parent) == AXUIElementGetTypeID() else { return nil }
        node = unsafeBitCast(parent, to: AXUIElement.self)
        depth += 1
    }
    return nil
}

/// One AX window (or sheet) as the inventory describes it.
struct AXWindowCandidate {
    let number: Int
    let role: String?
    let info: [String: Any]
}

/// Merges the AX windows (hosts first, then the sheets hanging from them)
/// into one table keyed by CGWindow number.
///
/// A number written for a host window is never taken over by a sheet: a sheet
/// that resolves to the host's number (its own geometry matched the host, or a
/// driver matched it there) is dropped with no role and no owner recorded
/// (fail-closed), and the host record stays as the host wrote it. A sheet that
/// resolves to its own number is recorded on that number. A sheet resolved
/// before any host (hosts are processed first in practice) is replaced by a
/// host record on the same number and never contributes role on its own.
func axMergeWindowCandidates(_ candidates: [AXWindowCandidate]) -> [Int: [String: Any]] {
    var result: [Int: [String: Any]] = [:]
    var writtenByWindow: Set<Int> = []
    for candidate in candidates {
        let surface = axWindowIsSurface(role: candidate.role)
        let number = candidate.number
        if surface {
            if writtenByWindow.contains(number) {
                // Never overwrite the host window record with a sheet's.
                continue
            }
            if result[number] != nil {
                // An earlier surface on this number: the later one is not trusted.
                continue
            }
            if let role = candidate.info["role"] as? String, role == "sheet",
               let owner = candidate.info["owner_window_number"] as? Int, owner == number {
                // A sheet that is its own host cannot be described: fail closed.
                continue
            }
            result[number] = candidate.info
            continue
        }
        if writtenByWindow.contains(number) {
            var merged = result[number] ?? [:]
            for (key, value) in candidate.info { merged[key] = value }
            result[number] = merged
            continue
        }
        // A window record replaces any surface record on the same number.
        result[number] = candidate.info
        writtenByWindow.insert(number)
    }
    return result
}

/// Records one AX window's title/minimized/focused flags and its role (and,
/// for a sheet, the host window's number) under its CGWindow number.
private func axWindowInfoRecord(_ window: AXUIElement, number: Int, owned: [AXWindowFrame]) -> [String: Any] {
    var info: [String: Any] = [:]
    if let title = axString(window, kAXTitleAttribute as String), !title.isEmpty {
        info["title"] = title
    }
    if let minimized = axBool(window, kAXMinimizedAttribute as String) {
        info["minimized"] = minimized
    }
    if let focused = axBool(window, kAXFocusedAttribute as String) {
        info["focused"] = focused
    }
    if let role = axWindowRole(window) {
        info["role"] = role
        if role == "sheet", let host = axHostWindow(window),
           let owner = axWindowNumber(host, owned: owned, fallback: true), owner != number {
            info["owner_window_number"] = owner
        }
    }
    return info
}

func axWindowInfo(pid: pid_t) -> [Int: [String: Any]] {
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 1.0)
    var windows = axElements(app, kAXWindowsAttribute as String, timeout: 1.0)
    // A sheet can hang under a window in the tree without being listed in
    // AXWindows (a file panel presented as a sheet). Walk the windows' direct
    // AXSheet children and the focused/main window so such a sheet is still
    // described.
    for element in [axAttribute(app, kAXFocusedWindowAttribute as String),
                    axAttribute(app, kAXMainWindowAttribute as String)] {
        guard let element, CFGetTypeID(element) == AXUIElementGetTypeID() else { continue }
        let window = unsafeBitCast(element, to: AXUIElement.self)
        if !windows.contains(where: { CFEqual($0, window) }) { windows.append(window) }
    }
    let owned = axOwnedLayerZeroFrames(pid: pid)
    var hosts: [AXUIElement] = []
    var sheets: [AXUIElement] = []
    func addHost(_ window: AXUIElement) {
        if !hosts.contains(where: { CFEqual($0, window) }) { hosts.append(window) }
    }
    for window in windows {
        // A sheet may be listed in AXWindows on its own; it is not a host.
        if axWindowIsSurface(role: axWindowRole(window)) {
            if !sheets.contains(where: { CFEqual($0, window) }) { sheets.append(window) }
            // A sheet listed in AXWindows still hangs from its host window in
            // the tree: its host keeps its own record and the sheet is matched
            // by its own frame like any other sheet.
            continue
        }
        addHost(window)
        for child in axElements(window, kAXChildrenAttribute as String, timeout: 0.5) {
            if axString(child, kAXRoleAttribute as String) == "AXSheet", !sheets.contains(where: { CFEqual($0, child) }) {
                sheets.append(child)
            }
        }
    }
    var candidates: [AXWindowCandidate] = []
    // Hosts first: a host window is matched by frame or, when it is the only
    // window, by the single-window fallback.
    for host in hosts {
        guard let number = axWindowNumber(host, owned: owned, fallback: true) else { continue }
        candidates.append(AXWindowCandidate(number: number, role: axWindowRole(host),
                                            info: axWindowInfoRecord(host, number: number, owned: owned)))
    }
    // Sheets after: matched by their own frame only, never by the fallback.
    for sheet in sheets {
        guard let number = axWindowNumber(sheet, owned: owned, fallback: false) else { continue }
        candidates.append(AXWindowCandidate(number: number, role: axWindowRole(sheet),
                                            info: axWindowInfoRecord(sheet, number: number, owned: owned)))
    }
    return axMergeWindowCandidates(candidates)
}

private var axWindowInfoCache: [pid_t: (Date, [Int: [String: Any]])] = [:]

/// Enrichment is read on every inventory; a short cache keeps a busy replay
/// from paying the AX walk repeatedly while still noticing a retitle.
func cachedAXWindowInfo(pid: pid_t) -> [Int: [String: Any]] {
    if let entry = axWindowInfoCache[pid], Date().timeIntervalSince(entry.0) < 1.0 {
        return entry.1
    }
    let info = axWindowInfo(pid: pid)
    axWindowInfoCache[pid] = (Date(), info)
    return info
}

/// The part of a window tree a step actually needs. A large, continuously
/// refreshing app (Activity Monitor's process list) exposes thousands of nodes;
/// reading only the path to the target, and only each row's primary cell when
/// that fallback is enabled, keeps a snapshot to the handful of controls the
/// step can use.
struct SnapshotScope {
    var path: [String]
    var primaryColumnOnly: Bool
}

final class AXSession {
    private var refs: [String: AXUIElement] = [:]
    private var nextRef = 0
    private var snapshotNumber = 0

    func snapshot(windowId: String, title: String?, timeoutMs: Int,
                  scope: SnapshotScope? = nil) throws -> [String: Any] {
        guard windowId.hasPrefix("w-"), let number = Int(windowId.dropFirst(2)) else {
            throw DriverError("BAD_REQUEST", "invalid window id \(windowId)")
        }
        guard let entry = windowListEntry(number: number),
              let pidNumber = entry[kCGWindowOwnerPID as String] as? NSNumber else {
            throw DriverError("WINDOW_NOT_FOUND", "no native window \(windowId)")
        }
        let pid = pid_t(pidNumber.int32Value)
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 1.5)
        // Browsers and Electron apps keep their web content hidden until an
        // assistive client asks for the enhanced interface. The recorder does
        // this for clicks; the replay driver must ask too, or Safari exposes
        // only window chrome and a click inside the page becomes a point.
        _ = AXUIElementSetAttributeValue(app, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
        _ = AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue)
        guard let window = findWindow(app: app, pid: pid, number: number, title: title) else {
            throw DriverError("WINDOW_NOT_FOUND", "window \(windowId) has no accessibility element")
        }
        refs.removeAll()
        nextRef = 0
        snapshotNumber = number
        let deadline = Date().addingTimeInterval(Double(max(200, timeoutMs)) / 1000)
        var count = 0
        var path = scope?.path ?? []
        if path.first == "window" { path.removeFirst() }
        let scoped = scope.map { SnapshotScope(path: path, primaryColumnOnly: $0.primaryColumnOnly) }
        let root = try node(window, assignRef: false, depth: 0, deadline: deadline, count: &count,
                            scope: scoped)
        let observedTitle = axString(window, kAXTitleAttribute as String) ?? title ?? ""
        let appName = NSRunningApplication(processIdentifier: pid)?.localizedName ?? ""
        return [
            "app": appName,
            "window": ["id": "w-\(number)", "title": observedTitle],
            "snapshot_id": "cuekeeper",
            "ref_count": nextRef,
            "complete": true,
            "tree": root,
        ]
    }

    /// The AX title of one window. The window inventory's title comes from
    /// CGWindow and can lag behind a Finder folder switch (the window shows
    /// the new folder while the CGWindow name still says the old one), so a
    /// navigation check reads the AX title instead. One attribute read, not a
    /// tree walk.
    func windowTitle(windowId: String) throws -> [String: Any] {
        guard windowId.hasPrefix("w-"), let number = Int(windowId.dropFirst(2)) else {
            throw DriverError("BAD_REQUEST", "invalid window id \(windowId)")
        }
        guard let entry = windowListEntry(number: number),
              let pidNumber = entry[kCGWindowOwnerPID as String] as? NSNumber else {
            throw DriverError("WINDOW_NOT_FOUND", "no native window \(windowId)")
        }
        let pid = pid_t(pidNumber.int32Value)
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 1.5)
        guard let window = findWindow(app: app, pid: pid, number: number, title: nil) else {
            throw DriverError("WINDOW_NOT_FOUND", "window \(windowId) has no accessibility element")
        }
        return ["title": axString(window, kAXTitleAttribute as String) ?? ""]
    }

    /// The open context menu or the app's menu bar. A menu is not a window: it
    /// never appears in AXWindows, so it is found from its layer-101 window or
    /// from the element under the anchor point, then walked up to its AXMenu
    /// parent. Refs are registered in the same table a window snapshot uses, so
    /// the menu item can be pressed by ref afterwards.
    func surface(_ surface: String, app: String?, x: Double?, y: Double?) throws -> [String: Any] {
        guard surface == "menu" || surface == "menubar" else {
            throw DriverError("BAD_REQUEST", "unknown surface \(surface)")
        }
        let pid: pid_t
        if let app, !app.isEmpty {
            guard let running = NSRunningApplication.runningApplications(withBundleIdentifier: app).first else {
                throw DriverError("APP_NOT_FOUND", "no running application has bundle id \(app)")
            }
            pid = running.processIdentifier
        } else if let front = NSWorkspace.shared.frontmostApplication {
            pid = front.processIdentifier
        } else {
            throw DriverError("WINDOW_NOT_FOUND", "no frontmost application")
        }
        let appElement = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(appElement, 1.5)
        _ = AXUIElementSetAttributeValue(appElement, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)

        let root: AXUIElement?
        if surface == "menubar" {
            root = axElement(appElement, kAXMenuBarAttribute as String)
        } else {
            var anchor = CGEvent(source: nil)?.location
            if let x, let y { anchor = CGPoint(x: x, y: y) }
            root = openMenu(pid: pid, app: appElement, anchor: anchor)
        }
        guard let root else {
            throw DriverError("ELEMENT_NOT_FOUND", "the \(surface) is not open")
        }
        refs.removeAll()
        nextRef = 0
        snapshotNumber = 0
        let deadline = Date().addingTimeInterval(2.0)
        var count = 0
        let tree = try node(root, assignRef: false, depth: 0, deadline: deadline, count: &count)
        return [
            "complete": true,
            "ref_count": nextRef,
            "tree": tree,
        ]
    }

    private func axElement(_ element: AXUIElement, _ name: String) -> AXUIElement? {
        guard let value = axAttribute(element, name) else { return nil }
        return unsafeBitCast(value, to: AXUIElement.self)
    }

    private func menuAncestor(_ element: AXUIElement) -> AXUIElement? {
        var current: AXUIElement? = element
        var depth = 0
        while let e = current, depth < 20 {
            if axString(e, kAXRoleAttribute as String) == "AXMenu" { return e }
            current = axElement(e, kAXParentAttribute as String)
            depth += 1
        }
        return nil
    }

    /// A menu opens at the pointer (or at the control a semantic right click
    /// pressed). Probe the anchor and, for a menu that shifted to fit the
    /// screen, the bounds of every layer-101 window this app owns.
    private func openMenu(pid: pid_t, app: AXUIElement, anchor: CGPoint?) -> AXUIElement? {
        let system = AXUIElementCreateSystemWide()
        var probes: [CGPoint] = []
        if let anchor {
            probes.append(anchor)
            probes.append(CGPoint(x: anchor.x + 8, y: anchor.y + 8))
            probes.append(CGPoint(x: anchor.x - 8, y: anchor.y - 8))
        }
        if let cursor = CGEvent(source: nil)?.location { probes.append(cursor) }
        if let list = CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as? [[String: Any]] {
            for entry in list {
                guard (entry[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid,
                      (entry[kCGWindowLayer as String] as? NSNumber)?.intValue == 101,
                      let box = entry[kCGWindowBounds as String] as? NSDictionary,
                      let rect = CGRect(dictionaryRepresentation: box) else { continue }
                probes.append(CGPoint(x: rect.minX + 8, y: rect.minY + 8))
                probes.append(CGPoint(x: rect.midX, y: rect.midY))
            }
        }
        for point in probes {
            var hit: AXUIElement?
            guard AXUIElementCopyElementAtPosition(system, Float(point.x), Float(point.y), &hit) == .success,
                  let hit else { continue }
            if let menu = menuAncestor(hit) { return menu }
        }
        // Some apps keep the open menu in the focused element chain.
        if let focused = axElement(app, kAXFocusedUIElementAttribute as String),
           let menu = menuAncestor(focused) {
            return menu
        }
        return nil
    }

    /// Whether the topmost control under a screen point belongs to the bound
    /// window. A window that is key in its app can still be covered by another
    /// window (the same app's other window, a tooltip, a panel), and a physical
    /// click at the point would go to that other window. The element's parent
    /// chain is compared with the bound AX window, so a hit in a sibling or a
    /// child window is refused instead of clicked.
    func hitTest(windowId: String, x: Double, y: Double) throws -> [String: Any] {
        guard windowId.hasPrefix("w-"), let number = Int(windowId.dropFirst(2)) else {
            throw DriverError("BAD_REQUEST", "invalid window id \(windowId)")
        }
        guard let entry = windowListEntry(number: number),
              let pidNumber = entry[kCGWindowOwnerPID as String] as? NSNumber else {
            throw DriverError("WINDOW_NOT_FOUND", "no native window \(windowId)")
        }
        let pid = pid_t(pidNumber.int32Value)
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 1.5)
        guard let window = findWindow(app: app, pid: pid, number: number, title: nil) else {
            throw DriverError("WINDOW_NOT_FOUND", "window \(windowId) has no accessibility element")
        }
        let system = AXUIElementCreateSystemWide()
        AXUIElementSetMessagingTimeout(system, 1.5)
        var hit: AXUIElement?
        guard AXUIElementCopyElementAtPosition(system, Float(x), Float(y), &hit) == .success,
              let hit else {
            return ["inside": false, "role": "", "name": ""]
        }
        var hitPid: pid_t = 0
        _ = AXUIElementGetPid(hit, &hitPid)
        var inside = false
        var current: AXUIElement? = hit
        for _ in 0..<80 {
            guard let node = current else { break }
            if CFEqual(node, window) {
                inside = true
                break
            }
            guard let parent = axAttribute(node, kAXParentAttribute as String),
                  CFGetTypeID(parent) == AXUIElementGetTypeID() else {
                break
            }
            current = (parent as! AXUIElement)
        }
        let role = normalizedRole(axString(hit, kAXRoleAttribute as String) ?? "")
        let name = axString(hit, kAXTitleAttribute as String)
            ?? axString(hit, kAXValueAttribute as String)
            ?? axString(hit, kAXDescriptionAttribute as String)
            ?? ""
        var result: [String: Any] = [
            "inside": inside,
            "pid": Int(hitPid),
            "role": role,
            "name": name,
        ]
        if let position = axPoint(hit, kAXPositionAttribute as String),
           let size = axSize(hit, kAXSizeAttribute as String) {
            result["bounds"] = [
                "x": Double(position.x), "y": Double(position.y),
                "width": Double(size.width), "height": Double(size.height),
            ]
        }
        if let hitWindow = axAttribute(hit, kAXWindowAttribute as String),
           CFGetTypeID(hitWindow) == AXUIElementGetTypeID() {
            let element = hitWindow as! AXUIElement
            result["hitWindow"] = [
                "title": axString(element, kAXTitleAttribute as String) ?? "",
                "number": windowNumber(for: element, pid: hitPid) ?? 0,
            ]
        }
        return result
    }

    private func findWindow(app: AXUIElement, pid: pid_t, number: Int, title: String?) -> AXUIElement? {
        var windows = axElements(app, kAXWindowsAttribute as String)
        if windows.isEmpty, let focused = axAttribute(app, kAXFocusedWindowAttribute as String),
           CFGetTypeID(focused) == AXUIElementGetTypeID() {
            windows = [focused as! AXUIElement]
        }
        if let match = windows.first(where: { windowNumber(for: $0, pid: pid) == number }) {
            return match
        }
        if let title, let match = windows.first(where: { axString($0, kAXTitleAttribute as String) == title }) {
            return match
        }
        if windows.count == 1 { return windows[0] }
        return nil
    }

    private func node(_ element: AXUIElement, assignRef: Bool, depth: Int,
                      deadline: Date, count: inout Int,
                      scope: SnapshotScope? = nil) throws -> [String: Any] {
        if depth > 50 {
            throw DriverError("INCOMPLETE_TREE", "accessibility tree is deeper than 50 levels")
        }
        count += 1
        if count % 48 == 0 && Date() > deadline {
            throw DriverError("INCOMPLETE_TREE", "accessibility snapshot budget expired")
        }
        let rawRole = axString(element, kAXRoleAttribute as String) ?? ""
        let subrole = axString(element, kAXSubroleAttribute as String) ?? ""
        let role = normalizedRole(rawRole)
        let secure = rawRole.localizedCaseInsensitiveContains("secure") ||
            subrole.localizedCaseInsensitiveContains("secure") ||
            rawRole.localizedCaseInsensitiveContains("password") ||
            (axBool(element, "AXProtectedContent") ?? false)
        let value: String? = secure ? nil : axString(element, kAXValueAttribute as String)
        var name = axString(element, kAXTitleAttribute as String) ??
            axString(element, kAXDescriptionAttribute as String)
        if (name == nil || name!.isEmpty) && (role == "statictext" || role == "text") {
            name = value
        }
        var record: [String: Any] = [
            "role": role,
            "states": states(element),
            "children": [],
        ]
        if let name, !name.isEmpty { record["name"] = name }
        if let value, !value.isEmpty { record["value"] = value }
        if let value, !value.isEmpty, role == "statictext" || role == "text" { record["text"] = value }
        if secure { record["secure"] = true }
        if let identifier = axString(element, kAXIdentifierAttribute as String),
           !identifier.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            record["native_id"] = ["kind": "identifier", "value": identifier]
        }
        if let position = axPoint(element, kAXPositionAttribute as String),
           let size = axSize(element, kAXSizeAttribute as String),
           size.width > 0, size.height > 0 {
            record["bounds"] = [
                "x": Double(position.x), "y": Double(position.y),
                "width": Double(size.width), "height": Double(size.height),
            ]
        }
        let actions = axActions(element)
        if !actions.isEmpty { record["available_actions"] = actions }
        if assignRef {
            nextRef += 1
            let ref = "@w\(snapshotNumber):e\(nextRef)"
            refs[ref] = element
            record["ref_id"] = ref
        }
        var children = axChildren(element)
        var childScope = scope
        if let current = scope {
            if !current.path.isEmpty {
                let wanted = current.path[0]
                children = children.filter {
                    normalizedRole(axString($0, kAXRoleAttribute as String) ?? "") == wanted
                }
                childScope = SnapshotScope(
                    path: Array(current.path.dropFirst()),
                    primaryColumnOnly: current.primaryColumnOnly
                )
            } else if current.primaryColumnOnly && role == "row" {
                // A large process list: every row's first cell is the primary
                // column (the process name). The other columns cannot be the
                // target of a row/point step in this fallback.
                children = Array(children.prefix(1))
            }
        }
        if !children.isEmpty {
            var built: [[String: Any]] = []
            built.reserveCapacity(children.count)
            for child in children {
                built.append(try node(child, assignRef: true, depth: depth + 1,
                                      deadline: deadline, count: &count, scope: childScope))
            }
            record["children"] = built
        }
        return record
    }

    private func states(_ element: AXUIElement) -> [String] {
        var result: [String] = []
        if axBool(element, kAXEnabledAttribute as String) == false { result.append("disabled") }
        if axBool(element, kAXFocusedAttribute as String) == true { result.append("focused") }
        if axBool(element, kAXSelectedAttribute as String) == true { result.append("selected") }
        if axBool(element, kAXHiddenAttribute as String) == true { result.append("hidden") }
        if axBool(element, kAXExpandedAttribute as String) == true { result.append("expanded") }
        if axBool(element, "AXOffscreen") == true { result.append("offscreen") }
        return result
    }

    private func element(ref: String) throws -> AXUIElement {
        guard let element = refs[ref] else {
            throw DriverError("STALE_REF", "ref \(ref) is not from the latest snapshot")
        }
        return element
    }

    func get(ref: String, property: String) throws -> [String: Any] {
        let element = try element(ref: ref)
        switch property {
        case "value":
            return ["value": axString(element, kAXValueAttribute as String) ?? ""]
        case "text":
            // The full content first: a text area's AXSelectedText is only the
            // current selection (often the empty caret after a click), so using
            // it first made a `text` assertion compare against "". Selected
            // text stays as the fallback for elements without AXValue.
            return ["value": axString(element, kAXValueAttribute as String) ??
                axString(element, kAXSelectedTextAttribute as String) ?? ""]
        case "visible":
            let hidden = axBool(element, kAXHiddenAttribute as String) ?? false
            let offscreen = axBool(element, "AXOffscreen") ?? false
            return ["applicable": true, "result": !hidden && !offscreen]
        case "selected":
            // Finder selects a file row without changing anything else in the
            // window. Reading AXSelected off the element the click targeted is
            // a single attribute read; re-snapshotting the whole window to see
            // it costs most of a second per click.
            guard let selected = axBool(element, kAXSelectedAttribute as String) else {
                return ["applicable": false]
            }
            return ["applicable": true, "result": selected]
        default:
            throw DriverError("BAD_REQUEST", "unsupported property \(property)")
        }
    }

    func click(ref: String, count: Int, button: String) throws -> [String: Any] {
        let element = try element(ref: ref)
        if count == 1 && button.lowercased() == "left" {
            AXUIElementSetMessagingTimeout(element, 1.5)
            if AXUIElementPerformAction(element, kAXPressAction as CFString) == .success {
                return ["delivery": "delivered_verified"]
            }
        }
        // Finder file rows expose AXOpen on the name cell/field, not AXPress.
        // A recorded double click opens the item, so use the semantic action
        // first; it also works when a floating window covers the row's point.
        if count > 1 && button.lowercased() == "left" {
            AXUIElementSetMessagingTimeout(element, 1.5)
            if AXUIElementPerformAction(element, "AXOpen" as CFString) == .success {
                return ["delivery": "delivered_verified"]
            }
        }
        guard let position = axPoint(element, kAXPositionAttribute as String),
              let size = axSize(element, kAXSizeAttribute as String),
              size.width > 0, size.height > 0 else {
            throw DriverError("ACTION_FAILED", "control has no bounds for a physical click")
        }
        let point = CGPoint(x: position.x + size.width / 2, y: position.y + size.height / 2)
        return try Input.click(point, count: count, button: button)
    }

    func semanticClick(ref: String) throws -> [String: Any] {
        let element = try element(ref: ref)
        AXUIElementSetMessagingTimeout(element, 1.5)
        guard AXUIElementPerformAction(element, kAXPressAction as CFString) == .success else {
            throw DriverError("ACTION_FAILED", "AXPress failed")
        }
        return ["delivery": "delivered_verified"]
    }

    func focus(ref: String) throws -> [String: Any] {
        let element = try element(ref: ref)
        guard AXUIElementSetAttributeValue(element, kAXFocusedAttribute as CFString,
                                           kCFBooleanTrue) == .success else {
            throw DriverError("ACTION_FAILED", "could not focus the control")
        }
        return ["delivery": "delivered_verified"]
    }

    func setValue(ref: String, value: String) throws -> [String: Any] {
        let element = try element(ref: ref)
        AXUIElementSetMessagingTimeout(element, 1.5)
        guard AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString,
                                           value as CFString) == .success else {
            throw DriverError("ACTION_FAILED", "the control rejected its accessibility value")
        }
        return ["delivery": "delivered_verified"]
    }

    func type(ref: String, text: String) throws -> [String: Any] {
        let element = try element(ref: ref)
        let subrole = axString(element, kAXSubroleAttribute as String) ?? ""
        let role = axString(element, kAXRoleAttribute as String) ?? ""
        if subrole.localizedCaseInsensitiveContains("secure") ||
            role.localizedCaseInsensitiveContains("secure") {
            return try setValue(ref: ref, value: text)
        }
        _ = AXUIElementSetAttributeValue(element, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        return try Input.type(text)
    }

    func focusWindow(windowId: String) throws -> [String: Any] {
        guard windowId.hasPrefix("w-"), let number = Int(windowId.dropFirst(2)),
              let entry = windowListEntry(number: number),
              let pidNumber = entry[kCGWindowOwnerPID as String] as? NSNumber else {
            throw DriverError("WINDOW_NOT_FOUND", "no native window \(windowId)")
        }
        let pid = pid_t(pidNumber.int32Value)
        let app = AXUIElementCreateApplication(pid)
        guard let window = findWindow(app: app, pid: pid, number: number, title: nil) else {
            throw DriverError("WINDOW_NOT_FOUND", "window \(windowId) has no accessibility element")
        }
        // A minimized window has a readable tree but no usable frame; raise
        // it only after clearing the minimized state.
        _ = AXUIElementSetAttributeValue(window, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
        // Raise alone can leave another window of the same app as its key
        // window; Finder then keeps the old window front and an AXPress in the
        // raised window aborts. Activate the app, make this the main/focused
        // window, then raise it.
        NSRunningApplication(processIdentifier: pid)?.activate(options: [])
        _ = AXUIElementSetAttributeValue(window, kAXMainAttribute as CFString, kCFBooleanTrue)
        _ = AXUIElementSetAttributeValue(window, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        _ = AXUIElementPerformAction(window, kAXRaiseAction as CFString)
        let title = axString(window, kAXTitleAttribute as String) ?? ""
        return ["focused": ["id": windowId, "title": title]]
    }

    func moveWindow(windowId: String, x: Double, y: Double) throws -> [String: Any] {
        guard windowId.hasPrefix("w-"), let number = Int(windowId.dropFirst(2)),
              let entry = windowListEntry(number: number),
              let pidNumber = entry[kCGWindowOwnerPID as String] as? NSNumber else {
            throw DriverError("WINDOW_NOT_FOUND", "no native window \(windowId)")
        }
        let app = AXUIElementCreateApplication(pid_t(pidNumber.int32Value))
        guard let window = findWindow(app: app, pid: pid_t(pidNumber.int32Value),
                                      number: number, title: nil) else {
            throw DriverError("WINDOW_NOT_FOUND", "window \(windowId) has no accessibility element")
        }
        var point = CGPoint(x: x, y: y)
        guard let value = AXValueCreate(.cgPoint, &point) else {
            throw DriverError("ACTION_FAILED", "could not build a position value")
        }
        guard AXUIElementSetAttributeValue(window, kAXPositionAttribute as CFString, value) == .success else {
            throw DriverError("ACTION_FAILED", "the window rejected its position")
        }
        return ["moved": windowId]
    }

    func scroll(ref: String, direction: String, amount: Int) throws -> [String: Any] {
        let element = try element(ref: ref)
        guard let position = axPoint(element, kAXPositionAttribute as String),
              let size = axSize(element, kAXSizeAttribute as String),
              size.width > 0, size.height > 0 else {
            throw DriverError("ACTION_FAILED", "control has no bounds for scrolling")
        }
        let point = CGPoint(x: position.x + size.width / 2, y: position.y + size.height / 2)
        let value = max(1, amount)
        switch direction.lowercased() {
        case "down": return try Input.wheel(point: point, deltaX: 0, deltaY: -value)
        case "up": return try Input.wheel(point: point, deltaX: 0, deltaY: value)
        case "right": return try Input.wheel(point: point, deltaX: value, deltaY: 0)
        case "left": return try Input.wheel(point: point, deltaX: -value, deltaY: 0)
        default: throw DriverError("BAD_REQUEST", "unsupported scroll direction \(direction)")
        }
    }

    func press(_ combo: String, windowId: String?) throws -> [String: Any] {
        try Input.press(combo, windowId: windowId)
    }
}
