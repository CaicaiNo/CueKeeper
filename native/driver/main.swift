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
}

func processInstance(_ app: AppRecord?) -> Int? {
    guard let launchDate = app?.launchDate else { return nil }
    let seconds = Int(launchDate.timeIntervalSince1970.rounded())
    // The engine's parser accepts positive integers only.
    return seconds > 0 ? seconds : nil
}

func windowRecords() -> [WindowRecord] {
    let apps = runningApps()
    let byPid = Dictionary(uniqueKeysWithValues: apps.map { ($0.pid, $0) })
    let frontPid = NSWorkspace.shared.frontmostApplication?.processIdentifier
    let options: CGWindowListOption = [.optionAll, .excludeDesktopElements]
    guard let raw = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] else {
        return []
    }
    var records: [WindowRecord] = []
    var focusAssigned = false
    for item in raw {
        guard let number = integer(item[kCGWindowNumber as String]), number > 0,
              let ownerPid = integer(item[kCGWindowOwnerPID as String]), ownerPid > 0,
              let layer = integer(item[kCGWindowLayer as String]), layer == 0 else {
            continue
        }
        guard let box = item[kCGWindowBounds as String] as? NSDictionary,
              let frame = CGRect(dictionaryRepresentation: box),
              frame.width > 0, frame.height > 0 else {
            continue
        }
        let alpha = double(item[kCGWindowAlpha as String]) ?? 1
        guard alpha > 0 else { continue }
        let onscreen = (item[kCGWindowIsOnscreen as String] as? NSNumber)?.boolValue ?? false
        let pid = pid_t(ownerPid)
        let app = byPid[pid]
        let title = (item[kCGWindowName as String] as? String) ?? ""
        let focused = !focusAssigned && frontPid == pid
        if focused { focusAssigned = true }
        records.append(WindowRecord(
            id: "w-\(number)",
            number: CGWindowID(number),
            title: title,
            appName: app?.name ?? (item[kCGWindowOwnerName as String] as? String) ?? "",
            bundleId: app?.bundleId,
            pid: pid,
            bounds: frame,
            isFocused: focused,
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
        var records = windowRecords()
        if let app = string(args["app"]), !app.isEmpty {
            records = records.filter { $0.bundleId == app }
        }
        return ["windows": windowInventory(records), "complete": true]
    case "list-displays":
        return ["displays": displayInventory()]
    case "shutdown":
        return ["shutdown": true]
    case "snapshot", "snapshot-surface", "get", "is", "click", "double-click", "triple-click",
         "right-click", "point-click", "point-move", "point-wheel", "scroll", "drag", "type",
         "set-value", "press", "focus", "focus-window", "move-window", "clipboard-get",
         "clipboard-set", "screenshot", "launch":
        throw DriverError("UNSUPPORTED", "\(command) is not implemented in this driver slice")
    default:
        throw DriverError("UNKNOWN_COMMAND", "unknown driver command \(command)")
    }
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

// The driver is a long-lived child: read one request per line until EOF.
while let line = readLine(strippingNewline: true) {
    let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { continue }
    let response = handle(line: trimmed)
    writeLine(response)
    if (response["ok"] as? Bool) == true,
       let data = response["data"] as? [String: Any],
       data["shutdown"] as? Bool == true {
        break
    }
}
