import Foundation
import CoreGraphics

@main
struct RecordingFocusTests {
    static func main() {
        aFailedProbeKeepsTheWindowItProved()
        anotherAppNeverInheritsTheWindow()
        anotherProcessNeverInheritsTheWindow()
        aProbedWindowReplacesTheOldOne()
        aSheetIsASurfaceOfTheWindowThatOwnsIt()
        anUntitledSurfaceIsNotANewWindow()
        anOnlyUntitledWindowKeepsItsOwnScope()
        aSheetHitIsOnTheFocusedSurface()
        aHitOnAnotherWindowOrProcessIsNotFocused()
        aBackgroundSheetIsNotInTheFocusedSet()
        anAnonymousCellIsNamedFromItsRow()
        cellLabelPrefersTheRowLabelOverTheCellName()
        anUnnamedCellResolvesToNil()
        aCellLabelWalksIntoTheClickedCellsSubtree()
        aMenuPathRunsFromTheBarItemToTheItem()
        aDeepMenuPathIsTruncatedAtFourLevels()
        aDeepMenuPathWithAnEmptyFifthLevelIsStillTruncated()
        aMenuPathNeedsTheMenuBarAndTitledLevels()
        theClickedItemIsNeverItsOwnAncestor()
        aMenuPathWalkStartsAtTheClickedItemsParent()
        print("Recording focus: 20/20 passed")
    }

    /// Finder's inline rename field makes the window probe fail. The app and its
    /// process did not change, so the window it proved before is kept and the
    /// characters typed into the field still have a scope.
    static func aFailedProbeKeepsTheWindowItProved() {
        let kept = FocusEvidence.windowNumber(
            probed: nil, pid: 501, app: "com.apple.finder",
            previousPid: 501, previousApp: "com.apple.finder", previousWindow: 42)
        precondition(kept == 42, "a failed probe of the same app kept \(String(describing: kept))")
    }

    /// Switching to another app and failing to probe its window must not reuse
    /// the window the previous app proved.
    static func anotherAppNeverInheritsTheWindow() {
        let dropped = FocusEvidence.windowNumber(
            probed: nil, pid: 777, app: "com.apple.TextEdit",
            previousPid: 501, previousApp: "com.apple.finder", previousWindow: 42)
        precondition(dropped == nil, "another app inherited window \(String(describing: dropped))")
    }

    /// A relaunch of the same bundle is another process; its windows are not the
    /// ones the old process proved.
    static func anotherProcessNeverInheritsTheWindow() {
        let dropped = FocusEvidence.windowNumber(
            probed: nil, pid: 999, app: "com.apple.finder",
            previousPid: 501, previousApp: "com.apple.finder", previousWindow: 42)
        precondition(dropped == nil, "a relaunched app inherited window \(String(describing: dropped))")
        let unnamed = FocusEvidence.windowNumber(
            probed: nil, pid: 501, app: nil,
            previousPid: 501, previousApp: "com.apple.finder", previousWindow: 42)
        precondition(unnamed == nil, "an unnamed app inherited window \(String(describing: unnamed))")
    }

    /// A successful probe always wins, including when the app moved to another
    /// window or the window number changed.
    static func aProbedWindowReplacesTheOldOne() {
        let replaced = FocusEvidence.windowNumber(
            probed: 77, pid: 501, app: "com.apple.finder",
            previousPid: 501, previousApp: "com.apple.finder", previousWindow: 42)
        precondition(replaced == 77, "a probed window became \(String(describing: replaced))")
    }

    /// A sheet is drawn inside the window that presented it. Recording the
    /// sheet as a window of its own sends the typing that follows to a surface
    /// no replay can navigate to, so it resolves to the window that owns it.
    static func aSheetIsASurfaceOfTheWindowThatOwnsIt() {
        let sheet = FocusEvidence.isTransientSurface(
            role: "AXSheet", subrole: "AXStandardWindow", title: "",
            mainTitle: "cuekeeper-demo", isMainWindow: false)
        precondition(sheet, "a sheet was reported as its own window")
        let titled = FocusEvidence.isTransientSurface(
            role: "AXSheet", subrole: nil, title: "Save",
            mainTitle: "Untitled", isMainWindow: false)
        precondition(titled, "a titled sheet was reported as its own window")
    }

    /// Finder's inline rename editor is reported as an untitled window while
    /// the file list stays open. That surface belongs to the titled window the
    /// app keeps, so it must not become a second window key.
    static func anUntitledSurfaceIsNotANewWindow() {
        let editor = FocusEvidence.isTransientSurface(
            role: "AXWindow", subrole: nil, title: "", mainTitle: "cuekeeper-demo",
            isMainWindow: false)
        precondition(editor, "an untitled rename editor was reported as its own window")
        let titled = FocusEvidence.isTransientSurface(
            role: "AXWindow", subrole: "AXStandardWindow", title: "cuekeeper-demo",
            mainTitle: "cuekeeper-demo", isMainWindow: true)
        precondition(!titled, "a titled window was reported as a surface")
    }

    /// An app whose only window has no title yet keeps it: nothing else can own
    /// it, and dropping its number would leave every event without a scope.
    static func anOnlyUntitledWindowKeepsItsOwnScope() {
        let only = FocusEvidence.isTransientSurface(
            role: "AXWindow", subrole: nil, title: "", mainTitle: "", isMainWindow: true)
        precondition(!only, "the app's only untitled window lost its scope")
        let untitledMain = FocusEvidence.isTransientSurface(
            role: "AXWindow", subrole: nil, title: "  ", mainTitle: nil, isMainWindow: false)
        precondition(!untitledMain, "an untitled window without a titled owner lost its scope")
    }

    // MARK: - s11: focused surface (sheet fold)

    /// A click that lands on the sheet's own CGWindow (its number is in the
    /// focused sheet set the probe resolved) is as focused as the host window.
    static func aSheetHitIsOnTheFocusedSurface() {
        let onSheet = FocusEvidence.onFocusedSurface(
            stackWindow: 13746, focusWindow: 13316, sheetNumbers: [13746], stackPid: 601, focusPid: 601)
        precondition(onSheet, "a hit on the focused sheet was not on the focused surface")
        let onHost = FocusEvidence.onFocusedSurface(
            stackWindow: 13316, focusWindow: 13316, sheetNumbers: [], stackPid: 601, focusPid: 601)
        precondition(onHost, "a hit on the host window was not on the focused surface")
    }

    /// A hit on a window number outside the focused surface, from another
    /// process, or a missing pid or window number is never focused.
    static func aHitOnAnotherWindowOrProcessIsNotFocused() {
        let elsewhere = FocusEvidence.onFocusedSurface(
            stackWindow: 13761, focusWindow: 13316, sheetNumbers: [13746], stackPid: 601, focusPid: 601)
        precondition(!elsewhere, "a hit on another window counted as focused")
        let otherPid = FocusEvidence.onFocusedSurface(
            stackWindow: 13746, focusWindow: 13316, sheetNumbers: [13746], stackPid: 777, focusPid: 601)
        precondition(!otherPid, "a hit from another process counted as focused")
        let noStack = FocusEvidence.onFocusedSurface(
            stackWindow: nil, focusWindow: 13316, sheetNumbers: [13746], stackPid: 601, focusPid: 601)
        precondition(!noStack, "a missing stack window counted as focused")
        let noFocus = FocusEvidence.onFocusedSurface(
            stackWindow: 13746, focusWindow: nil, sheetNumbers: [13746], stackPid: 601, focusPid: nil)
        precondition(!noFocus, "a missing focus pid counted as focused")
    }

    /// Sheet numbers are only resolved while the sheet holds the focus; when
    /// the host window is focused (or the app is in the background) the set is
    /// empty and a sheet hit never qualifies.
    static func aBackgroundSheetIsNotInTheFocusedSet() {
        let behind = FocusEvidence.onFocusedSurface(
            stackWindow: 13746, focusWindow: 13316, sheetNumbers: [], stackPid: 601, focusPid: 601)
        precondition(!behind, "a sheet hit qualified while the sheet was not focused")
        let hostHit = FocusEvidence.onFocusedSurface(
            stackWindow: 13316, focusWindow: 13316, sheetNumbers: [], stackPid: 601, focusPid: 601)
        precondition(hostHit, "the host window hit stopped qualifying")
    }

    // MARK: - s11: anonymous AXCell label

    /// The NSOpenPanel row cell has no name of its own; the row's named
    /// static text ("下载") names it.
    static func anAnonymousCellIsNamedFromItsRow() {
        let label = CellLabel.resolve(candidates: [
            CellLabel.Candidate(role: "AXCell", name: nil, bounds: CGRect(x: 350, y: 466, width: 200, height: 20)),
            CellLabel.Candidate(role: "AXStaticText", name: "下载", bounds: CGRect(x: 360, y: 468, width: 80, height: 16)),
            CellLabel.Candidate(role: "AXCell", name: nil),
        ], cellBounds: CGRect(x: 350, y: 466, width: 200, height: 20))
        precondition(label == "下载", "an anonymous cell was named \(String(describing: label))")
    }

    /// Priority: (a) a named cell/static text/text field of the row, then (b)
    /// the row's own value/title, then (c) a static text covering the cell,
    /// then (d) the cell's own name. The row label wins over an overlapping
    /// covering label and the cell's own name.
    static func cellLabelPrefersTheRowLabelOverTheCellName() {
        // (a) a named text field in the row beats the row's own value.
        let field = CellLabel.resolve(candidates: [
            CellLabel.Candidate(role: "AXRow", name: "Row value"),
            CellLabel.Candidate(role: "AXTextField", name: "文件名"),
            CellLabel.Candidate(role: "AXCell", name: "Cell name"),
        ])
        precondition(field == "文件名", "the row ordering changed: \(String(describing: field))")
        // (b) the row value is used when no child is named; a child with empty name does not block it.
        let rowValue = CellLabel.resolve(candidates: [
            CellLabel.Candidate(role: "AXOutlineRow", name: "下载项"),
            CellLabel.Candidate(role: "AXCell", name: "  "),
        ])
        precondition(rowValue == "下载项", "the row value was not used: \(String(describing: rowValue))")
        // (c) an unnamed cell with a covering static text sibling (not in the row).
        let covering = CellLabel.resolve(candidates: [
            CellLabel.Candidate(role: "AXCell", name: nil, bounds: CGRect(x: 350, y: 466, width: 200, height: 20)),
            CellLabel.Candidate(role: "AXStaticText", name: "下载", bounds: CGRect(x: 340, y: 460, width: 120, height: 30)),
        ], cellBounds: CGRect(x: 350, y: 466, width: 200, height: 20))
        precondition(covering == "下载", "the covering label was not used: \(String(describing: covering))")
        // Priority: the cell's own name wins over a covering static text; a
        // static text that does not intersect the cell bounds is ignored when
        // the cell is named through its own value.
        let namedCell = CellLabel.resolve(candidates: [
            CellLabel.Candidate(role: "AXCell", name: "单元格名", bounds: CGRect(x: 350, y: 466, width: 200, height: 20)),
            CellLabel.Candidate(role: "AXStaticText", name: "别的", bounds: CGRect(x: 340, y: 460, width: 120, height: 30)),
        ], cellBounds: CGRect(x: 350, y: 466, width: 200, height: 20))
        precondition(namedCell == "单元格名", "the named cell lost to the covering label: \(String(describing: namedCell))")
        let noCover = CellLabel.resolve(candidates: [
            CellLabel.Candidate(role: "AXCell", name: nil, bounds: CGRect(x: 350, y: 466, width: 200, height: 20)),
            CellLabel.Candidate(role: "AXStaticText", name: nil, bounds: CGRect(x: 340, y: 460, width: 120, height: 30)),
        ], cellBounds: CGRect(x: 350, y: 466, width: 200, height: 20))
        precondition(noCover == nil, "an unnamed covering label named the cell: \(String(describing: noCover))")
        // A named cell whose frame does not intersect the clicked cell is a
        // neighbour column, not this row's label: (b) the row value and then
        // (c) a covering static text come first, then (d) the cell's own
        // name that sits away from the frame.
        let neighbour = CellLabel.resolve(candidates: [
            CellLabel.Candidate(role: "AXRow", name: "行值"),
            CellLabel.Candidate(role: "AXCell", name: "名称列", bounds: CGRect(x: 100, y: 466, width: 120, height: 20)),
        ], cellBounds: CGRect(x: 350, y: 466, width: 200, height: 20))
        precondition(neighbour == "行值", "a neighbour column beat the row value: \(String(describing: neighbour))")
        let ownCell = CellLabel.resolve(candidates: [
            CellLabel.Candidate(role: "AXCell", name: "名称列", bounds: CGRect(x: 100, y: 466, width: 120, height: 20)),
            CellLabel.Candidate(role: "AXCell", name: "大小列", bounds: CGRect(x: 350, y: 466, width: 200, height: 20)),
        ], cellBounds: CGRect(x: 350, y: 466, width: 200, height: 20))
        precondition(ownCell == "大小列", "the clicked cell's own name was not used: \(String(describing: ownCell))")
        // A covering static text beats a named cell of another column too.
        let covered = CellLabel.resolve(candidates: [
            CellLabel.Candidate(role: "AXCell", name: "名称列", bounds: CGRect(x: 100, y: 466, width: 120, height: 20)),
            CellLabel.Candidate(role: "AXStaticText", name: "覆盖标签", bounds: CGRect(x: 340, y: 460, width: 120, height: 30)),
        ], cellBounds: CGRect(x: 350, y: 466, width: 200, height: 20))
        precondition(covered == "覆盖标签", "the covering label lost to a neighbour column: \(String(describing: covered))")
    }

    /// A cell with no named candidate and no covering label stays unnamed: the
    /// caller keeps the anonymous hit instead of inventing a label.
    static func anUnnamedCellResolvesToNil() {
        let unnamed = CellLabel.resolve(candidates: [
            CellLabel.Candidate(role: "AXCell", name: "", bounds: CGRect(x: 350, y: 466, width: 200, height: 20)),
            CellLabel.Candidate(role: "AXGroup", name: "容器"),
            CellLabel.Candidate(role: nil, name: "无角色"),
        ], cellBounds: CGRect(x: 350, y: 466, width: 200, height: 20))
        precondition(unnamed == nil, "an unnamed cell got a label \(String(describing: unnamed))")
        let tooLong = CellLabel.resolve(candidates: [
            CellLabel.Candidate(role: "AXStaticText", name: String(repeating: "长", count: 257)),
        ])
        precondition(tooLong == nil, "an over-long label was accepted")
    }

    /// The clicked anonymous cell is not listed twice, but its subtree is
    /// walked: on `AXRow > AXCell (anonymous) > AXStaticText "下载"` the label
    /// sits inside the skipped cell, so skipping the cell's descendants would
    /// leave the row unnamed.
    static func aCellLabelWalksIntoTheClickedCellsSubtree() {
        let tree: [String: [String]] = [
            "row": ["cell"],
            "cell": ["label"],
            "label": [],
        ]
        let visited = CellLabel.descendants(
            of: "row", skipping: "cell", same: { $0 == $1 }, children: { tree[$0] ?? [] })
        precondition(visited == ["label"],
            "the clicked cell's label was not collected: \(visited)")
        let wider: [String: [String]] = [
            "row": ["cell", "other"],
            "cell": ["label"],
            "label": [],
            "other": [],
        ]
        let order = CellLabel.descendants(
            of: "row", skipping: "cell", same: { $0 == $1 }, children: { wider[$0] ?? [] })
        precondition(order == ["label", "other"], "collect order was \(order)")
        let resolved = CellLabel.resolve(candidates: [
            CellLabel.Candidate(role: "AXCell", name: nil,
                bounds: CGRect(x: 350, y: 466, width: 200, height: 20)),
            CellLabel.Candidate(role: "AXStaticText", name: "下载",
                bounds: CGRect(x: 360, y: 470, width: 80, height: 16)),
        ], cellBounds: CGRect(x: 350, y: 466, width: 200, height: 20))
        precondition(resolved == "下载", "the anonymous cell label was \(String(describing: resolved))")
    }

    // MARK: - s11: menu path

    /// [clicked item, …ancestors upward] -> path from the top-level bar item to
    /// the chosen item. A context menu that never reaches the menu bar yields nil.
    static func aMenuPathRunsFromTheBarItemToTheItem() {
        let path = MenuPath.collect(item: "Open Folder", ancestors: [
            (role: "AXMenu", title: nil),
            (role: "AXMenuBarItem", title: "File"),
            (role: "AXMenuBar", title: nil),
            (role: "AXApplication", title: "TextEdit"),
        ])
        precondition(path?.path == ["File", "Open Folder"] && path?.truncated == false,
            "menu path was \(String(describing: path))")
        let submenu = MenuPath.collect(item: "As PDF", ancestors: [
            (role: "AXMenu", title: nil),
            (role: "AXMenuItem", title: "Export"),
            (role: "AXMenu", title: nil),
            (role: "AXMenuBarItem", title: "File"),
            (role: "AXMenuBar", title: nil),
        ])
        precondition(submenu?.path == ["File", "Export", "As PDF"] && submenu?.truncated == false,
            "submenu path was \(String(describing: submenu))")
        let context = MenuPath.collect(item: "Rename", ancestors: [
            (role: "AXMenu", title: nil),
            (role: "AXApplication", title: "Finder"),
        ])
        precondition(context == nil, "a context menu got a menu bar path \(String(describing: context))")
    }

    /// Four levels is the limit: a fifth level sets truncated and keeps the
    /// four titles (the item plus the three levels above it).
    static func aDeepMenuPathIsTruncatedAtFourLevels() {
        let deep = MenuPath.collect(item: "E", ancestors: [
            (role: "AXMenu", title: nil),
            (role: "AXMenuItem", title: "D"),
            (role: "AXMenuItem", title: "C"),
            (role: "AXMenuItem", title: "B"),
            (role: "AXMenuBarItem", title: "A"),
            (role: "AXMenuBar", title: nil),
        ])
        // The deepest four titles are kept (item plus the three levels just above it);
        // the bar item A is the fifth and only sets truncated.
        precondition(deep?.path == ["B", "C", "D", "E"] && deep?.truncated == true,
            "a five-level path was \(String(describing: deep))")
        let fiveFromBar = MenuPath.collect(item: "F", ancestors: [
            (role: "AXMenu", title: nil),
            (role: "AXMenuItem", title: "E"),
            (role: "AXMenuItem", title: "D"),
            (role: "AXMenuItem", title: "C"),
            (role: "AXMenuBarItem", title: "B"),
            (role: "AXMenuItem", title: "A"),
            (role: "AXMenuBar", title: nil),
        ])
        precondition(fiveFromBar?.path == ["C", "D", "E", "F"] && fiveFromBar?.truncated == true,
            "a deeper path was \(String(describing: fiveFromBar))")
        let exact = MenuPath.collect(item: "D", ancestors: [
            (role: "AXMenu", title: nil),
            (role: "AXMenuItem", title: "C"),
            (role: "AXMenuItem", title: "B"),
            (role: "AXMenuBarItem", title: "A"),
            (role: "AXMenuBar", title: nil),
        ])
        precondition(exact?.path == ["A", "B", "C", "D"] && exact?.truncated == false,
            "a four-level path was \(String(describing: exact))")
    }

    /// An empty title at any level, a single-level path, or a chain without a
    /// menu bar yields no path.
    /// The recorder's walk used to start at the clicked AXMenuItem itself and
    /// hand the item to MenuPath.collect as an ancestor too, producing
    /// ["File", "Open Folder", "Open Folder"] (rejected by the flow parser).
    /// collect skips an adjacent repeat of the item's own title; a real
    /// submenu item with the same title two levels up is not adjacent and
    /// stays. Starting the walk at the item's parent already prevents the
    /// repeat (see menuPathSelection in recorder.swift).
    static func theClickedItemIsNeverItsOwnAncestor() {
        let selfListed = MenuPath.collect(item: "Open Folder", ancestors: [
            (role: "AXMenuItem", title: "Open Folder"),
            (role: "AXMenu", title: nil),
            (role: "AXMenuBarItem", title: "File"),
            (role: "AXMenuBar", title: nil),
        ])
        precondition(selfListed?.path == ["File", "Open Folder"] && selfListed?.truncated == false,
            "the item itself leaked into the path: \(String(describing: selfListed))")
        let deepSelf = MenuPath.collect(item: "As PDF", ancestors: [
            (role: "AXMenuItem", title: "As PDF"),
            (role: "AXMenu", title: nil),
            (role: "AXMenuItem", title: "Export"),
            (role: "AXMenu", title: nil),
            (role: "AXMenuBarItem", title: "File"),
            (role: "AXMenuBar", title: nil),
        ])
        precondition(deepSelf?.path == ["File", "Export", "As PDF"] && deepSelf?.truncated == false,
            "a repeated self on a submenu item: \(String(describing: deepSelf))")
        // A real submenu item whose title repeats the one two levels up
        // ("Export" > "As PDF" > "Export"): it is not adjacent, so both stay.
        let repeatedDeeper = MenuPath.collect(item: "Export", ancestors: [
            (role: "AXMenu", title: nil),
            (role: "AXMenuItem", title: "As PDF"),
            (role: "AXMenu", title: nil),
            (role: "AXMenuItem", title: "Export"),
            (role: "AXMenu", title: nil),
            (role: "AXMenuBarItem", title: "File"),
            (role: "AXMenuBar", title: nil),
        ])
        precondition(repeatedDeeper?.path == ["File", "Export", "As PDF", "Export"] && repeatedDeeper?.truncated == false,
            "a title repeated deeper in the path: \(String(describing: repeatedDeeper))")
    }

    /// A fifth menu-item ancestor with an empty title is still deeper than the
    /// four recorded levels: the valid four-level prefix stays and truncation
    /// is reported instead of discarding the whole path.
    static func aDeepMenuPathWithAnEmptyFifthLevelIsStillTruncated() {
        let path = MenuPath.collect(item: "E", ancestors: [
            (role: "AXMenu", title: nil),
            (role: "AXMenuItem", title: "D"),
            (role: "AXMenuItem", title: "C"),
            (role: "AXMenuItem", title: "B"),
            (role: "AXMenuBarItem", title: "   "),
            (role: "AXMenuBar", title: nil),
        ])
        precondition(path?.path == ["B", "C", "D", "E"] && path?.truncated == true,
            "an empty fifth level discarded the path: \(String(describing: path))")
    }

    /// The ancestor walk starts at the clicked item's parent, so the clicked
    /// item is never its own ancestor and the recorded path has no adjacent
    /// duplicate (the PR #55 B2 root cause in menuPathSelection).
    static func aMenuPathWalkStartsAtTheClickedItemsParent() {
        let parents: [Int: Int] = [0: 1, 1: 2, 2: 3, 3: 4]
        let roles: [Int: String] = [1: "AXMenu", 2: "AXMenuBarItem", 3: "AXMenuBar", 4: "AXApplication"]
        let titles: [Int: String] = [0: "Open Folder", 2: "File"]
        let ancestors = MenuPath.ancestorChain(
            from: 0, parent: { parents[$0] }, role: { roles[$0] }, title: { titles[$0] })
        precondition(ancestors.count == 3 &&
            ancestors[0].role == "AXMenu" && ancestors[1].role == "AXMenuBarItem" &&
            ancestors[1].title == "File" && ancestors[2].role == "AXMenuBar",
            "the ancestor walk was \(ancestors)")
        let path = MenuPath.collect(item: titles[0], ancestors: ancestors)
        precondition(path?.path == ["File", "Open Folder"] && path?.truncated == false,
            "the walked menu path was \(String(describing: path))")
    }

    static func aMenuPathNeedsTheMenuBarAndTitledLevels() {
        let emptyItem = MenuPath.collect(item: "  ", ancestors: [
            (role: "AXMenuBarItem", title: "File"), (role: "AXMenuBar", title: nil),
        ])
        precondition(emptyItem == nil, "an untitled item got a path")
        let emptyLevel = MenuPath.collect(item: "Open", ancestors: [
            (role: "AXMenuItem", title: ""), (role: "AXMenuBarItem", title: "File"), (role: "AXMenuBar", title: nil),
        ])
        precondition(emptyLevel == nil, "an empty level was skipped: \(String(describing: emptyLevel))")
        let oneLevel = MenuPath.collect(item: "Open", ancestors: [(role: "AXMenuBar", title: nil)])
        precondition(oneLevel == nil, "a one-level path was returned")
    }
}
