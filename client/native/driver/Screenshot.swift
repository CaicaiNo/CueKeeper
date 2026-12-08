import AppKit
import CoreGraphics
import Foundation
import ScreenCaptureKit

// Window content capture for screenshot assertions.
//
// ScreenCaptureKit is the only supported path on current macOS: it captures a
// window by ID even when another app is in front, and it is what Screen
// Recording grants. The engine never calls this for a delivery proof; a
// screenshot is a read, and a failure here fails one assertion, not a run.

/// Whether Screen Recording is already granted to the responsible app.
/// Read-only: it never raises the system prompt.
func screenRecordingGranted() -> Bool {
    CGPreflightScreenCaptureAccess()
}

/// Ask macOS for Screen Recording. The prompt names CueKeeper, which the
/// bundled helper runs inside; a second call after a denial does nothing.
func requestScreenRecording() -> Bool {
    CGRequestScreenCaptureAccess()
}

/// Capture one window to a PNG file. `app` is optional but, when given, the
/// window must still belong to it: a recycled window ID must not silently
/// return another app's pixels.
func captureWindow(_ windowId: String, app: String?, path: String) throws -> [String: Any] {
    guard windowId.hasPrefix("w-"), let number = Int(windowId.dropFirst(2)), number > 0 else {
        throw DriverError("BAD_REQUEST", "screenshot needs a window id of the form w-<number>")
    }
    guard !path.isEmpty else {
        throw DriverError("BAD_REQUEST", "screenshot needs a destination path")
    }
    guard screenRecordingGranted() else {
        throw DriverError("PERM_DENIED",
                          "Screen Recording permission is required to capture window \(windowId)")
    }
    let candidates = windowRecords(appFilter: app)
    guard let record = candidates.first(where: { Int($0.number) == number }) else {
        throw DriverError("WINDOW_NOT_FOUND", "no window has id \(windowId)")
    }
    if let app, !app.isEmpty, record.bundleId != app {
        throw DriverError("WINDOW_CHANGED", "window \(windowId) no longer belongs to \(app)")
    }
    let image = try captureImage(windowNumber: CGWindowID(number))
    try pngData(image).write(to: URL(fileURLWithPath: path))
    return ["path": path, "width": image.width, "height": image.height]
}

/// The async ScreenCaptureKit call is bridged with a semaphore because the
/// driver answers one line per request on its own queue. The work runs off the
/// main queue, so blocking here cannot starve the run loop.
private func captureImage(windowNumber: CGWindowID) throws -> CGImage {
    let semaphore = DispatchSemaphore(value: 0)
    let box = CaptureBox()
    Task.detached(priority: .userInitiated) {
        do {
            let content = try await SCShareableContent.excludingDesktopWindows(false,
                                                                               onScreenWindowsOnly: false)
            guard let window = content.windows.first(where: { $0.windowID == windowNumber }) else {
                throw DriverError("WINDOW_NOT_FOUND",
                                  "the window is no longer on a capturable display")
            }
            let filter = SCContentFilter(desktopIndependentWindow: window)
            let configuration = SCStreamConfiguration()
            let scale = CGFloat(filter.pointPixelScale)
            configuration.width = max(1, Int((filter.contentRect.width * scale).rounded()))
            configuration.height = max(1, Int((filter.contentRect.height * scale).rounded()))
            configuration.showsCursor = false
            box.image = try await SCScreenshotManager.captureImage(contentFilter: filter,
                                                                  configuration: configuration)
        } catch {
            box.error = error
        }
        semaphore.signal()
    }
    if semaphore.wait(timeout: .now() + 15) == .timedOut {
        throw DriverError("COMMAND_TIMEOUT", "capturing the window did not finish in 15 s")
    }
    if let error = box.error {
        throw error as? DriverError ?? captureError(error)
    }
    guard let image = box.image else {
        throw DriverError("ASSERTION_CAPTURE_FAILED", "ScreenCaptureKit returned no image")
    }
    return image
}

/// A capture failure that means "not permitted" stays distinct from a window
/// that vanished; everything else becomes one capture failure.
private func captureError(_ error: Error) -> DriverError {
    let described = String(describing: error)
    if described.contains("SCStreamErrorDomain") && described.contains("-3801") {
        return DriverError("PERM_DENIED", "Screen Recording permission was denied")
    }
    if (error as NSError).domain == SCStreamErrorDomain {
        return DriverError("ASSERTION_CAPTURE_FAILED", "ScreenCaptureKit failed: \(described)")
    }
    return DriverError("ASSERTION_CAPTURE_FAILED", "capturing the window failed: \(described)")
}

/// Carries the async result back to the blocked driver queue.
private final class CaptureBox: @unchecked Sendable {
    var image: CGImage?
    var error: Error?
}

private func pngData(_ image: CGImage) throws -> Data {
    let bitmap = NSBitmapImageRep(cgImage: image)
    guard let data = bitmap.representation(using: .png, properties: [:]) else {
        throw DriverError("ASSERTION_CAPTURE_FAILED", "the captured image could not be encoded as PNG")
    }
    return data
}
