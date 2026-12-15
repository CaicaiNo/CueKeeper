import Foundation

/// A recorded role path is a replay address only when it is complete: replay
/// reads it from the window root down, and the capture helper reports
/// `roles` walked bottom-up from the clicked element.
enum RecordedPath {
    /// The longest window-rooted path the driver's depth-50 window tree can hold.
    static let maxDepth = 51

    /// Turns the roles walked from the element upward into a path from its
    /// window down, or `nil` when the walk did not reach a window.
    ///
    /// A walk that stopped at its depth bound before reaching `AXWindow` was
    /// cut off at the bottom (an Electron page is deeper than any small fixed
    /// limit), so it is not an address inside the window tree. `AXApplication`
    /// is not a window root either: replay's tree starts at `window`. A walk
    /// that reaches the window carries more than the window itself, so a bare
    /// `["window"]` is not a path to an element.
    static func rooted(_ roles: [String], stoppedAt: String?) -> [String]? {
        guard stoppedAt == "AXWindow", roles.last == "window", roles.count > 1 else { return nil }
        return roles.reversed()
    }
}
