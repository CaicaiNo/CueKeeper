import AppKit
import CoreGraphics
import Foundation

// CueKeeper's persistent macOS desktop driver.
//
// The Node engine keeps one of these processes alive for a run and sends one
// JSON object per line. This file is the M0 slice: version, window/app/display
// inventories. Snapshot, AX traversal and input are added in the next slices;
// until then those commands answer UNSUPPORTED instead of spawning a process
// per call.
//
// Protocol:
//   request  {"id":7,"command":"list-windows","args":{"app":"com.apple.finder"}}
//   success  {"id":7,"ok":true,"data":{...}}
//   failure  {"id":7,"ok":false,"error":{"code":"WINDOW_NOT_FOUND","message":"..."}}
//
// stdout carries responses only. Diagnostics go to stderr.

let driverVersion = "0.1.0"
let protocolVersion = 1
let ax = AXSession()

func writeLine(_ value: [String: Any]) {
    guard JSONSerialization.isValidJSONObject(value),
          let data = try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]) else {
        let fallback: [String: Any] = [
            "id": 0, "ok": false,
            "error": ["code": "INTERNAL", "message": "response was not JSON-serializable"],
        ]
        if let line = try? JSONSerialization.data(withJSONObject: fallback, options: [.sortedKeys]) {
            FileHandle.standardOutput.write(line)
            FileHandle.standardOutput.write(Data([0x0A]))
        }
        return
    }
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data([0x0A]))
}

func fail(id: Any, code: String, message: String) -> [String: Any] {
    ["id": id, "ok": false, "error": ["code": code, "message": message]]
}

func succeed(id: Any, data: Any) -> [String: Any] {
    ["id": id, "ok": true, "data": data]
}

func integer(_ value: Any?) -> Int? {
    if let number = value as? NSNumber { return number.intValue }
    if let text = value as? String, let number = Int(text) { return number }
    return nil
}

func double(_ value: Any?) -> Double? {
    if let number = value as? NSNumber { return number.doubleValue }
    if let text = value as? String, let number = Double(text) { return number }
    return nil
}

func string(_ value: Any?) -> String? {
    if let text = value as? String { return text }
    return nil
}

// MARK: - Applications

struct AppRecord {
    let pid: pid_t
    let bundleId: String?
    let name: String?
    let bundlePath: String?
    let launchDate: Date?
}

func runningApps() -> [AppRecord] {
    NSWorkspace.shared.runningApplications.compactMap { app in
        let pid = app.processIdentifier
        guard pid > 0 else { return nil }
        return AppRecord(
            pid: pid,
            bundleId: app.bundleIdentifier,
            name: app.localizedName,
            bundlePath: app.bundleURL?.resolvingSymlinksInPath().path,
            launchDate: app.launchDate
        )
    }
}

func appInventory(_ apps: [AppRecord]) -> [String: Any] {
    let records: [[String: Any]] = apps.map { app in
        var record: [String: Any] = ["pid": Int(app.pid)]
        if let bundleId = app.bundleId, !bundleId.isEmpty { record["bundle_id"] = bundleId }
        if let name = app.name, !name.isEmpty { record["name"] = name }
        if let path = app.bundlePath, !path.isEmpty { record["bundle_path"] = path }
        return record
    }
    return ["apps": records, "complete": true]
}

// MARK: - Windows

struct WindowRecord {
    let id: String
    let number: CGWindowID
    let title: String
    let appName: String
    let bundleId: String?
    let pid: pid_t
    let bounds: CGRect
    let isFocused: Bool
    let visible: Bool
    let minimized: Bool
    let processInstance: Int?
    /// Accessibility role of the window (`sheet`, `dialog`, `window`); absent
    /// when AX did not name one.
    var role: String? = nil
    /// For a sheet: the host window's CGWindow number, when AX proved it.
    var ownerWindowNumber: Int? = nil
}

func processInstance(_ app: AppRecord?) -> Int? {
    // The identity session compares this marker to the bound instance's PID;
    // the launch timestamp would make every window look foreign.
    guard let pid = app?.pid, pid > 0 else { return nil }
    return Int(pid)
}

/// The CGWindow list of the driver: windows in layers 0–3 large enough to
/// carry content, before AX enrichment. Split out so the sheet merge rules
/// below are testable on plain dictionaries without a window server.
func rawWindowRecords(raw: [[String: Any]], byPid: [pid_t: AppRecord]) -> [WindowRecord] {
    var records: [WindowRecord] = []
    for item in raw {
        guard let number = integer(item[kCGWindowNumber as String]), number > 0,
              let ownerPid = integer(item[kCGWindowOwnerPID as String]), ownerPid > 0,
              let layer = integer(item[kCGWindowLayer as String]), layer >= 0, layer <= 3 else {
            continue
        }
        guard let box = item[kCGWindowBounds as String] as? NSDictionary,
              let frame = CGRect(dictionaryRepresentation: box),
              frame.width >= 40, frame.height >= 40 else {
            continue
        }
        let alpha = double(item[kCGWindowAlpha as String]) ?? 1
        guard alpha > 0 else { continue }
        let onscreen = (item[kCGWindowIsOnscreen as String] as? NSNumber)?.boolValue ?? false
        let pid = pid_t(ownerPid)
        let app = byPid[pid]
        let title = (item[kCGWindowName as String] as? String) ?? ""
        records.append(WindowRecord(
            id: "w-\(number)",
            number: CGWindowID(number),
            title: title,
            appName: app?.name ?? (item[kCGWindowOwnerName as String] as? String) ?? "",
            bundleId: app?.bundleId,
            pid: pid,
            bounds: frame,
            isFocused: false,
            visible: onscreen,
            // kCGWindowIsOnscreen is false for an occluded window or one on
            // another Space, not only for a minimized one. The AX minimized
            // attribute is read in the snapshot slice; until then an unknown
            // state must not exclude the window from the engine's fallback.
            minimized: false,
            processInstance: processInstance(app)
        ))
    }
    return records
}

/// The AX facts recorded for one CGWindow number of a pid: title, minimized,
/// focused, role and, for a sheet, the host window's number. A window record
/// of the process whose AX info carries a sheet/dialog role never loses it to
/// the surface: when the value came from `axMergeWindowCandidates` such a
/// record does not exist (the colliding surface is dropped there), and a
/// caller merging raw info dicts directly gets the same fail-closed answer:
/// the window keeps no role/owner while the surface is unproven.
func enrichedWindowRecords(_ records: [WindowRecord], infoFor: (pid_t) -> [Int: [String: Any]]) -> [WindowRecord] {
    records.map { record in
        let info = infoFor(record.pid)
        guard !info.isEmpty, let enriched = info[Int(record.number)] else { return record }
        let role = enriched["role"] as? String
        return WindowRecord(
            id: record.id,
            number: record.number,
            title: (enriched["title"] as? String) ?? record.title,
            appName: record.appName,
            bundleId: record.bundleId,
            pid: record.pid,
            bounds: record.bounds,
            isFocused: record.isFocused,
            visible: record.visible,
            minimized: (enriched["minimized"] as? Bool) ?? record.minimized,
            processInstance: record.processInstance,
            role: role,
            ownerWindowNumber: enriched["owner_window_number"] as? Int
        )
    }
}

/// Marks the front window of the inventory (the system-frontmost app). The
/// frontmost app's AX key window wins when it is in the list; otherwise the
/// topmost visible window of that app is the truthful answer. A background
/// app's key window is never marked.
func markFocusedWindow(_ records: [WindowRecord], frontPid: pid_t?, keyWindow: Int?) -> [WindowRecord] {
    let frontWindows = frontPid.map { pid in records.filter { $0.pid == pid } } ?? []
    let frontVisible = frontWindows.filter { $0.visible }
    let frontFocus = (frontVisible.first ?? frontWindows.first).map { Int($0.number) }
    let focusNumber: Int? = keyWindow.flatMap { number in
        records.contains { Int($0.number) == number && $0.visible } ? number : nil
    } ?? frontFocus ?? records.first(where: { $0.visible }).map { Int($0.number) }
    return records.map { record in
        WindowRecord(
            id: record.id,
            number: record.number,
            title: record.title,
            appName: record.appName,
            bundleId: record.bundleId,
            pid: record.pid,
            bounds: record.bounds,
            isFocused: focusNumber != nil && Int(record.number) == focusNumber,
            visible: record.visible,
            minimized: record.minimized,
            processInstance: record.processInstance,
            role: record.role,
            ownerWindowNumber: record.ownerWindowNumber
        )
    }
}

func windowRecords(appFilter: String? = nil) -> [WindowRecord] {
    let apps = runningApps()
    let byPid = Dictionary(uniqueKeysWithValues: apps.map { ($0.pid, $0) })
    let frontPid = NSWorkspace.shared.frontmostApplication?.processIdentifier
    let options: CGWindowListOption = [.optionAll, .excludeDesktopElements]
    guard let raw = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] else {
        return []
    }
    // CGWindowName is empty without Screen Recording. Enrich every visible
    // app through AX so a background app's title is still addressable; a
    // one-second cache keeps repeated inventories cheap. Focus is accepted
    // only from the system-frontmost app: AX `focused` is the app's key window,
    // which can be true in the background too. The enrichment also carries
    // the window role and a sheet's host number, merged fail-closed per pid.
    let records = rawWindowRecords(raw: raw, byPid: byPid)
    var pids = Set<pid_t>()
    if let appFilter {
        for record in records where record.bundleId == appFilter { pids.insert(record.pid) }
    } else {
        for record in records where record.visible { pids.insert(record.pid) }
    }
    if let frontPid { pids.insert(frontPid) }
    let info: [pid_t: [Int: [String: Any]]] = Dictionary(uniqueKeysWithValues: pids.map { ($0, cachedAXWindowInfo(pid: $0)) })
    let enriched = enrichedWindowRecords(records, infoFor: { info[$0] ?? [:] })
    let axFocused = frontPid.flatMap { pid -> Int? in
        (info[pid] ?? [:]).first { entry in (entry.value["focused"] as? Bool) == true }?.key
    }
    return markFocusedWindow(enriched, frontPid: frontPid, keyWindow: axFocused)
}

func windowInventory(_ records: [WindowRecord]) -> [[String: Any]] {
    records.map { window in
        var record: [String: Any] = [
            "id": window.id,
            "title": window.title,
            "pid": Int(window.pid),
            "bounds": [
                "x": Double(window.bounds.origin.x),
                "y": Double(window.bounds.origin.y),
                "width": Double(window.bounds.size.width),
                "height": Double(window.bounds.size.height),
            ],
            "is_focused": window.isFocused,
            "visible": window.visible,
            "minimized": window.minimized,
        ]
        if !window.appName.isEmpty { record["app_name"] = window.appName }
        if let bundleId = window.bundleId, !bundleId.isEmpty { record["app"] = bundleId }
        if let instance = window.processInstance { record["process_instance"] = instance }
        if let role = window.role { record["role"] = role }
        if let owner = window.ownerWindowNumber { record["owner_window_number"] = owner }
        return record
    }
}

// MARK: - Displays

func displayInventory() -> [[String: Any]] {
    var count: UInt32 = 0
    guard CGGetActiveDisplayList(0, nil, &count) == .success, count > 0 else { return [] }
    var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
    guard CGGetActiveDisplayList(count, &ids, &count) == .success else { return [] }
    let primary = CGMainDisplayID()
    return ids.prefix(Int(count)).map { id in
        let bounds = CGDisplayBounds(id)
        return [
            "id": String(id),
            "bounds": [
                "x": Double(bounds.origin.x),
                "y": Double(bounds.origin.y),
                "width": Double(bounds.size.width),
                "height": Double(bounds.size.height),
            ],
            "is_primary": id == primary,
        ]
    }
}

// MARK: - Dispatch

func dispatch(command: String, args: [String: Any]) throws -> [String: Any] {
    switch command {
    case "version":
        return ["version": driverVersion, "protocol": protocolVersion, "platform": "macos"]
    case "ping":
        return ["pong": true, "version": driverVersion]
    case "list-apps":
        return appInventory(runningApps())
    case "list-windows":
        let app = string(args["app"]).flatMap { $0.isEmpty ? nil : $0 }
        let records = windowRecords(appFilter: app)
        let filtered = app == nil ? records : records.filter { $0.bundleId == app }
        return ["windows": windowInventory(filtered), "complete": true]
    case "list-displays":
        return ["displays": displayInventory()]
    case "shutdown":
        return ["shutdown": true]
    case "snapshot":
        guard let windowId = string(args["windowId"]), !windowId.isEmpty else {
            throw DriverError("BAD_REQUEST", "snapshot needs windowId")
        }
        let rawPath = (args["path"] as? [Any])?.compactMap { $0 as? String } ?? []
        let primary = (args["primaryColumnOnly"] as? Bool) ?? false
        let scope = rawPath.isEmpty && !primary
            ? nil
            : SnapshotScope(path: rawPath, primaryColumnOnly: primary)
        return try ax.snapshot(windowId: windowId, title: string(args["title"]),
                               timeoutMs: integer(args["timeoutMs"]) ?? 3000, scope: scope)
    case "get":
        guard let ref = string(args["ref"]), let property = string(args["property"]) else {
            throw DriverError("BAD_REQUEST", "get needs ref and property")
        }
        return try ax.get(ref: ref, property: property)
    case "window-title":
        guard let windowId = string(args["windowId"]), !windowId.isEmpty else {
            throw DriverError("BAD_REQUEST", "window-title needs windowId")
        }
        return try ax.windowTitle(windowId: windowId)
    case "is":
        guard let ref = string(args["ref"]), let property = string(args["property"]) else {
            throw DriverError("BAD_REQUEST", "is needs ref and property")
        }
        return try ax.get(ref: ref, property: property)
    case "click":
        guard let ref = string(args["ref"]) else {
            throw DriverError("BAD_REQUEST", "click needs ref")
        }
        return try ax.click(ref: ref, count: integer(args["count"]) ?? 1,
                            button: string(args["button"]) ?? "left")
    case "semantic-click":
        guard let ref = string(args["ref"]) else {
            throw DriverError("BAD_REQUEST", "semantic-click needs ref")
        }
        return try ax.semanticClick(ref: ref)
    case "focus":
        guard let ref = string(args["ref"]) else {
            throw DriverError("BAD_REQUEST", "focus needs ref")
        }
        return try ax.focus(ref: ref)
    case "set-value":
        guard let ref = string(args["ref"]), let value = string(args["value"]) else {
            throw DriverError("BAD_REQUEST", "set-value needs ref and value")
        }
        return try ax.setValue(ref: ref, value: value)
    case "type":
        guard let ref = string(args["ref"]), let text = string(args["text"]) else {
            throw DriverError("BAD_REQUEST", "type needs ref and text")
        }
        return try ax.type(ref: ref, text: text)
    case "press":
        guard let combo = string(args["combo"]), !combo.isEmpty else {
            throw DriverError("BAD_REQUEST", "press needs combo")
        }
        return try ax.press(combo, windowId: string(args["windowId"]))
    case "focus-window":
        guard let windowId = string(args["windowId"]), !windowId.isEmpty else {
            throw DriverError("BAD_REQUEST", "focus-window needs windowId")
        }
        return try ax.focusWindow(windowId: windowId)
    case "move-window":
        guard let windowId = string(args["windowId"]),
              let x = double(args["x"]), let y = double(args["y"]) else {
            throw DriverError("BAD_REQUEST", "move-window needs windowId, x and y")
        }
        return try ax.moveWindow(windowId: windowId, x: x, y: y)
    case "scroll":
        guard let ref = string(args["ref"]),
              let direction = string(args["direction"]) else {
            throw DriverError("BAD_REQUEST", "scroll needs ref and direction")
        }
        return try ax.scroll(ref: ref, direction: direction, amount: integer(args["amount"]) ?? 1)
    case "hit-test":
        guard let windowId = string(args["windowId"]), !windowId.isEmpty,
              let x = double(args["x"]), let y = double(args["y"]) else {
            throw DriverError("BAD_REQUEST", "hit-test needs windowId, x and y")
        }
        return try ax.hitTest(windowId: windowId, x: x, y: y)
    case "point-click":
        guard let x = double(args["x"]), let y = double(args["y"]) else {
            throw DriverError("BAD_REQUEST", "point-click needs x and y")
        }
        return try Input.click(CGPoint(x: x, y: y), count: integer(args["count"]) ?? 1,
                               button: string(args["button"]) ?? "left")
    case "point-move":
        guard let x = double(args["x"]), let y = double(args["y"]) else {
            throw DriverError("BAD_REQUEST", "point-move needs x and y")
        }
        return try Input.move(CGPoint(x: x, y: y))
    case "point-wheel":
        guard let x = double(args["x"]), let y = double(args["y"]) else {
            throw DriverError("BAD_REQUEST", "point-wheel needs x and y")
        }
        return try Input.wheel(point: CGPoint(x: x, y: y),
                               deltaX: integer(args["deltaX"]) ?? 0,
                               deltaY: integer(args["deltaY"]) ?? 0)
    case "drag":
        guard let from = args["from"] as? [String: Any],
              let to = args["to"] as? [String: Any],
              let fromX = double(from["x"]), let fromY = double(from["y"]),
              let toX = double(to["x"]), let toY = double(to["y"]) else {
            throw DriverError("BAD_REQUEST", "drag needs from/to points")
        }
        return try Input.drag(from: CGPoint(x: fromX, y: fromY), to: CGPoint(x: toX, y: toY),
                             durationMs: integer(args["durationMs"]) ?? 500,
                             button: string(args["button"]) ?? "left")
    case "launch":
        guard let app = string(args["app"]), !app.isEmpty else {
            throw DriverError("BAD_REQUEST", "launch needs an app bundle id")
        }
        return try launchApplication(app, activate: (args["activate"] as? Bool) ?? true)
    case "type-focused":
        guard let text = string(args["text"]) else {
            throw DriverError("BAD_REQUEST", "type-focused needs text")
        }
        return try Input.type(text)
    case "snapshot-surface":
        guard let surface = string(args["surface"]) else {
            throw DriverError("BAD_REQUEST", "snapshot-surface needs surface")
        }
        return try ax.surface(surface, app: string(args["app"]),
                              x: double(args["x"]), y: double(args["y"]))
    case "screenshot":
        guard let windowId = string(args["windowId"]), !windowId.isEmpty,
              let path = string(args["path"]), !path.isEmpty else {
            throw DriverError("BAD_REQUEST", "screenshot needs windowId and path")
        }
        return try captureWindow(windowId, app: string(args["app"]), path: path)
    case "clipboard-get", "clipboard-set":
        throw DriverError("UNSUPPORTED", "\(command) is not implemented in this driver slice")
    default:
        throw DriverError("UNKNOWN_COMMAND", "unknown driver command \(command)")
    }
}

func launchApplication(_ bundleId: String, activate: Bool) throws -> [String: Any] {
    guard let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleId) else {
        throw DriverError("APP_NOT_FOUND", "no installed application has bundle id \(bundleId)")
    }
    let configuration = NSWorkspace.OpenConfiguration()
    configuration.activates = activate
    let semaphore = DispatchSemaphore(value: 0)
    var launchError: Error?
    NSWorkspace.shared.openApplication(at: url, configuration: configuration) { _, error in
        launchError = error
        semaphore.signal()
    }
    if semaphore.wait(timeout: .now() + 5) == .timedOut {
        throw DriverError("LAUNCH_TIMEOUT", "launching \(bundleId) did not finish")
    }
    if let launchError {
        throw DriverError("ACTION_FAILED", "launching \(bundleId) failed: \(launchError.localizedDescription)")
    }
    return ["launched": bundleId]
}

struct DriverError: Error {
    let code: String
    let message: String
    init(_ code: String, _ message: String) {
        self.code = code
        self.message = message
    }
}

func handle(line: String) -> [String: Any] {
    guard let data = line.data(using: .utf8),
          let parsed = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
        return fail(id: 0, code: "BAD_REQUEST", message: "request is not a JSON object")
    }
    let id = parsed["id"] ?? 0
    guard let command = parsed["command"] as? String, !command.isEmpty else {
        return fail(id: id, code: "BAD_REQUEST", message: "command is required")
    }
    let args = (parsed["args"] as? [String: Any]) ?? [:]
    do {
        return succeed(id: id, data: try dispatch(command: command, args: args))
    } catch let error as DriverError {
        return fail(id: id, code: error.code, message: error.message)
    } catch {
        return fail(id: id, code: "INTERNAL", message: String(describing: error))
    }
}

/// Enter driver mode. The recorder binary calls this for `--driver`; the
/// same process image therefore carries both the recording and replay TCC
/// grants, and macOS sees one helper instead of two.
///
/// stdin is read on a background queue so the main thread stays in the run
/// loop. NSWorkspace's activation notifications are only delivered while the
/// main run loop runs; blocking the main thread in readLine() froze the
/// frontmost app and running-app list at process start. A SecurityAgent
/// dialog that appeared during a checkpoint was therefore never the front
/// window and the automatic secure-input path could not see it.
func runDriver() {
    let input = DispatchQueue(label: "cuekeeper.driver.stdin")
    input.async {
        while let line = readLine(strippingNewline: true) {
            let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.isEmpty { continue }
            DispatchQueue.main.async {
                let response = handle(line: trimmed)
                writeLine(response)
                if (response["ok"] as? Bool) == true,
                   let data = response["data"] as? [String: Any],
                   data["shutdown"] as? Bool == true {
                    exit(0)
                }
            }
        }
        DispatchQueue.main.async { exit(0) }
    }
    RunLoop.main.run()
}
