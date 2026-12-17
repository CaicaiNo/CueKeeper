import AppKit
import CoreGraphics
import Foundation

func check(_ condition: Bool, _ message: @autoclosure () -> String = "assertion failed") {
    precondition(condition, message())
}

/// Pure logic of the driver's window inventory: matching AX window frames to
/// the CGWindow list and merging host and sheet records. No window server is
/// involved: the inputs are plain frames and dictionaries, the same values the
/// driver builds from AX and CGWindow.
@main
struct RecordingWindowInfoTests {
    static func main() {
        aHostMatchesByFrameAndKeepsTheSingleWindowFallback()
        aSheetNeverTakesTheHostNumberFromTheSingleWindowFallback()
        aSheetRecordsItsOwnNumberWhenItsFrameMatches()
        aSheetNeverOverwritesTheHostRecord()
        enrichedRecordsKeepTheHostWhenASheetCollides()
        aSurfaceListedBeforeAWindowNeverKeepsTheNumber()
        aSingleHostCandidateSheetMismatchDoesNotStealHostNumber()
        print("Recording window info: 7/7 passed")
    }

    static func frame(_ number: Int, _ x: CGFloat, _ y: CGFloat, _ w: CGFloat, _ h: CGFloat) -> AXWindowFrame {
        AXWindowFrame(number: number, x: x, y: y, width: w, height: h)
    }

    /// A single-window app: the host window is matched by frame and, when its
    /// AX frame cannot be read or differs during an animation, by the
    /// single-window fallback (allowed for a host window).
    static func aHostMatchesByFrameAndKeepsTheSingleWindowFallback() {
        let owned = [frame(21, 100, 100, 800, 600)]
        check(axMatchWindowFrame(position: (100, 100), size: (800, 600), owned: owned, fallback: true) == 21,
              "exact host frame did not match")
        check(axMatchWindowFrame(position: (103, 102), size: (806, 596), owned: owned, fallback: true) == 21,
              "a frame within the tolerance did not match")
        check(axMatchWindowFrame(position: nil, size: nil, owned: owned, fallback: true) == 21,
              "an unreadable host frame lost the single-window fallback")
        check(axMatchWindowFrame(position: (600, 300), size: (500, 300), owned: owned, fallback: true) == 21,
              "a host mid-animation lost the single-window fallback")
        // Two windows: no fallback, only the frame match.
        let two = [frame(21, 100, 100, 800, 600), frame(22, 900, 100, 400, 300)]
        check(axMatchWindowFrame(position: (900, 100), size: (400, 300), owned: two, fallback: true) == 22,
              "a window frame did not match the right number")
        check(axMatchWindowFrame(position: nil, size: nil, owned: two, fallback: true) == nil,
              "a two-window process used the fallback")
        // The smallest frame among overlapping matches wins.
        let nested = [frame(21, 100, 100, 800, 600), frame(22, 180, 160, 640, 420)]
        check(axMatchWindowFrame(position: (180, 160), size: (640, 420), owned: nested, fallback: true) == 22,
              "an overlapping frame picked the larger host")
    }

    /// The sheet of a single-window app is never matched by the single-window
    /// fallback: when its own CGWindow entry is missing (another layer) or its
    /// frame is off, it has no number, instead of receiving the host's 21.
    static func aSheetNeverTakesTheHostNumberFromTheSingleWindowFallback() {
        let owned = [frame(21, 100, 100, 800, 600)]
        check(axMatchWindowFrame(position: (180, 160), size: (640, 420), owned: owned, fallback: false) == nil,
              "the sheet took the host number from the fallback")
        check(axMatchWindowFrame(position: nil, size: nil, owned: owned, fallback: false) == nil,
              "an unreadable sheet frame took the host number")
        // During the sheet animation its frame is a few points off: no fallback either.
        check(axMatchWindowFrame(position: (180, 200), size: (640, 420), owned: owned, fallback: false) == nil,
              "a mid-animation sheet took the host number")
    }

    /// A sheet that has its own layer-0 CGWindow is matched by its own frame.
    static func aSheetRecordsItsOwnNumberWhenItsFrameMatches() {
        let owned = [frame(21, 100, 100, 800, 600), frame(41, 180, 160, 640, 420)]
        check(axMatchWindowFrame(position: (180, 160), size: (640, 420), owned: owned, fallback: false) == 41,
              "the sheet did not match its own window")
        check(axMatchWindowFrame(position: (100, 100), size: (800, 600), owned: owned, fallback: true) == 21,
              "the host did not match its own window")
    }

    /// The merge keeps a sheet that has its own number, and never lets a sheet
    /// that resolved to the host's number replace the host record.
    static func aSheetNeverOverwritesTheHostRecord() {
        let host = AXWindowCandidate(number: 21, role: "window",
                                     info: ["title": "Notes", "role": "window", "focused": true])
        let ownSheet = AXWindowCandidate(number: 41, role: "sheet",
                                         info: ["title": "Open Folder", "role": "sheet", "owner_window_number": 21])
        let merged = axMergeWindowCandidates([host, ownSheet])
        check(merged[41]?["role"] as? String == "sheet", "the sheet with its own number lost its role")
        check(merged[41]?["owner_window_number"] as? Int == 21, "the sheet lost its host number")
        check(merged[21]?["role"] as? String == "window", "the host was overwritten")
        // A sheet resolved to the host's number: dropped, the host stays.
        let collide = AXWindowCandidate(number: 21, role: "sheet",
                                        info: ["title": "Open Folder", "role": "sheet", "owner_window_number": 21])
        let mergedCollision = axMergeWindowCandidates([host, collide])
        check(mergedCollision[21]?["role"] as? String == "window", "the colliding sheet overwrote the host role")
        check(mergedCollision[21]?["title"] as? String == "Notes", "the colliding sheet overwrote the host title")
        check(mergedCollision[21]?["owner_window_number"] == nil, "the host record gained a sheet owner")
        check(mergedCollision.count == 1, "the colliding sheet added a record: \(mergedCollision)")
        // Same number but a dialog: also never overwrites the host.
        let dialog = AXWindowCandidate(number: 21, role: "dialog", info: ["role": "dialog", "focused": true])
        let mergedDialog = axMergeWindowCandidates([host, dialog])
        check(mergedDialog[21]?["role"] as? String == "window", "a dialog overwrote the host role")
        // A surface that came first and a host record on the same number: the
        // window record replaces the surface.
        let surfaceFirst = axMergeWindowCandidates([collide, host])
        check(surfaceFirst[21]?["role"] as? String == "window", "a host after a surface did not win")
        check(surfaceFirst[21]?["owner_window_number"] == nil, "the surface owner survived the host record")
    }

    /// The driver's enrichment step: a window record whose number an AX info
    /// dict also marks as a sheet keeps the plain window record (no role, no
    /// owner); a sheet with its own number gets role and owner.
    static func enrichedRecordsKeepTheHostWhenASheetCollides() {
        let pid: pid_t = 601
        let box: [String: Any] = ["X": 100, "Y": 100, "Width": 800, "Height": 600]
        let raw: [[String: Any]] = [
            [kCGWindowNumber as String: 21, kCGWindowOwnerPID as String: 601, kCGWindowLayer as String: 0,
             kCGWindowBounds as String: box as NSDictionary, kCGWindowIsOnscreen as String: true, kCGWindowAlpha as String: 1.0],
        ]
        let records = rawWindowRecords(raw: raw, byPid: [:])
        check(records.count == 1 && records[0].id == "w-21", "raw records \(records.map { $0.id })")
        // A single-window app whose own host frame match failed: the host
        // candidate takes the single-window fallback; a sheet that did not
        // match its own frame has no candidate at all and is never described
        // under the host's number.
        let mergedOnlyHost = axMergeWindowCandidates([
            AXWindowCandidate(number: 21, role: "window", info: ["title": "Notes", "role": "window"]),
        ])
        check(mergedOnlyHost[21]?["role"] as? String == "window", "the host candidate lost its number")
        // The real merge drops the colliding sheet; the window stays a window.
        let mergedInfo = axMergeWindowCandidates([
            AXWindowCandidate(number: 21, role: "window", info: ["title": "Notes", "role": "window"]),
            AXWindowCandidate(number: 21, role: "sheet", info: ["title": "Open Folder", "role": "sheet", "owner_window_number": 21]),
        ])
        let host = enrichedWindowRecords(records, infoFor: { _ in mergedInfo })
        check(host[0].role == "window", "the single window lost its role: \(String(describing: host[0].role))")
        check(host[0].ownerWindowNumber == nil, "the single window gained a sheet owner")
        check(host[0].title == "Notes", "the window title was not enriched")
        let marked = markFocusedWindow(host, frontPid: pid, keyWindow: 21)
        check(marked[0].isFocused, "the front window lost focus")
        // The host window with an own role plus a sheet with its own number.
        let hostInfo: [Int: [String: Any]] = [
            21: ["title": "Notes", "role": "window", "focused": false],
            41: ["title": "Open Folder", "role": "sheet", "owner_window_number": 21, "focused": true],
        ]
        let hostRecord = enrichedWindowRecords(records, infoFor: { _ in hostInfo })
        check(hostRecord[0].role == "window", "the host lost its role")
        let sheetBox: [String: Any] = ["X": 180, "Y": 160, "Width": 640, "Height": 420]
        let withSheet = rawWindowRecords(raw: raw + [
            [kCGWindowNumber as String: 41, kCGWindowOwnerPID as String: 601, kCGWindowLayer as String: 0,
             kCGWindowBounds as String: sheetBox as NSDictionary, kCGWindowIsOnscreen as String: false, kCGWindowAlpha as String: 1.0],
        ], byPid: [:])
        let both = enrichedWindowRecords(withSheet, infoFor: { _ in hostInfo })
        let sheet = both.first { $0.id == "w-41" }
        check(sheet?.role == "sheet" && sheet?.ownerWindowNumber == 21, "the sheet record \(String(describing: sheet))")
        check(both.first { $0.id == "w-21" }?.role == "window", "the host changed beside a real sheet")
    }

    /// Deterministic regression for the single-candidate case the baseline
    /// could not trigger on a real desktop (AppKit apps still own hidden
    /// layer-0 helpers): with one same-pid layer-0 candidate (the host) and an
    /// AXSheet whose own frame does not match it, the sheet resolves to no
    /// number and the host record stays a window. With the sheet's own
    /// layer-0 entry present, the same sheet resolves to its own number and
    /// records the host as owner while the host stays a window.
    static func aSingleHostCandidateSheetMismatchDoesNotStealHostNumber() {
        let hostFrame = frame(21, 100, 100, 800, 600)
        let sheetPosition: (x: CGFloat, y: CGFloat) = (180, 160)
        let sheetSize: (width: CGFloat, height: CGFloat) = (640, 420)
        let owned = [hostFrame]
        let sheetNumber = axMatchWindowFrame(
            position: sheetPosition, size: sheetSize, owned: owned, fallback: false)
        check(sheetNumber == nil, "single host candidate gave the sheet its number: \(String(describing: sheetNumber))")
        // The sheet has no number, so it contributes no candidate: the host
        // record is all that is merged and must remain a plain window.
        let host = AXWindowCandidate(number: 21, role: "window",
                                     info: ["title": "CK Sheet Host", "role": "window", "focused": true])
        let mergedMismatch = axMergeWindowCandidates([host])
        check(mergedMismatch[21]?["role"] as? String == "window", "the host lost its window role")
        check(mergedMismatch[21]?["owner_window_number"] == nil, "the host gained a sheet owner")
        check(mergedMismatch.count == 1, "a phantom sheet record appeared: \(mergedMismatch)")

        // Positive: the sheet's own layer-0 CGWindow entry is present and its
        // frame matches; it resolves to its own number (never the host's),
        // records role sheet and owner 21, and the host stays a window.
        let ownedBoth = [hostFrame, frame(41, 180, 160, 640, 420)]
        let ownSheetNumber = axMatchWindowFrame(
            position: sheetPosition, size: sheetSize, owned: ownedBoth, fallback: false)
        check(ownSheetNumber == 41, "the sheet did not resolve to its own CGWindow: \(String(describing: ownSheetNumber))")
        let sheet = AXWindowCandidate(
            number: ownSheetNumber!, role: "sheet",
            info: ["title": "Open Folder", "role": "sheet", "owner_window_number": 21, "focused": true])
        let mergedOwnFrame = axMergeWindowCandidates([host, sheet])
        check(mergedOwnFrame[41]?["role"] as? String == "sheet", "the sheet lost its role")
        check(mergedOwnFrame[41]?["owner_window_number"] as? Int == 21, "the sheet lost its host owner")
        check(mergedOwnFrame[21]?["role"] as? String == "window", "the host was not a window beside its sheet")
        check(mergedOwnFrame[21]?["owner_window_number"] == nil, "the host gained the sheet owner")
    }

    /// Layer-0 frames from a window list: entries on another layer or of
    /// another pid are not part of the host's owned frames.
    static func aSurfaceListedBeforeAWindowNeverKeepsTheNumber() {
        let box: [String: Any] = ["X": 100, "Y": 100, "Width": 800, "Height": 600]
        let list: [[String: Any]] = [
            [kCGWindowNumber as String: 41, kCGWindowOwnerPID as String: 601, kCGWindowLayer as String: 3,
             kCGWindowBounds as String: box as NSDictionary],
            [kCGWindowNumber as String: 21, kCGWindowOwnerPID as String: 601, kCGWindowLayer as String: 0,
             kCGWindowBounds as String: box as NSDictionary],
            [kCGWindowNumber as String: 99, kCGWindowOwnerPID as String: 700, kCGWindowLayer as String: 0,
             kCGWindowBounds as String: box as NSDictionary],
        ]
        let frames = axLayerZeroFrames(from: list, pid: 601)
        check(frames.map { $0.number } == [21], "layer-0 frames \(frames.map { $0.number })")
    }
}
