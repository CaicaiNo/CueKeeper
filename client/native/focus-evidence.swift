import Foundation

/**
 * The window evidence one focus probe can prove.
 *
 * A probe reads the frontmost app and the window that app reports as focused.
 * That read can fail while the app keeps working: Finder opens an inline rename
 * field, a window is mid-animation, or a sheet makes the focused window
 * unreadable. A failed probe must not erase the window the same app process had
 * just proved, because every later event of that process would lose its scope.
 */
struct FocusEvidence {
    /**
     * The window number to keep after a probe.
     *
     * A probed number always wins. A missing one is filled from the window the
     * same app and process proved before; another app, another process, or an
     * app that cannot be named never inherits it.
     */
    static func windowNumber(probed: Int?, pid: Int32?, app: String?,
                             previousPid: Int32?, previousApp: String?,
                             previousWindow: Int?) -> Int? {
        if let probed { return probed }
        guard let app, pid != nil, pid == previousPid, app == previousApp else { return nil }
        return previousWindow
    }

    /**
     * Whether the reported AX window is a surface of another window rather than
     * a window the user can be sent back to.
     *
     * A sheet or a dialog always is. An untitled one is when the app keeps a
     * different titled window it can belong to; an app whose only window is
     * untitled keeps it, because nothing else can own it.
     */
    static func isTransientSurface(role: String?, subrole: String?, title: String?,
                                   mainTitle: String?, isMainWindow: Bool) -> Bool {
        if role == "AXSheet" || role == "AXDialog" || subrole == "AXSheet" || subrole == "AXDialog" {
            return true
        }
        guard (title ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return false }
        return !isMainWindow && !(mainTitle ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    /**
     * Whether a pointer target lies on the focused window or on a sheet that
     * belongs to it.
     *
     * The focus probe reports the host window's number: a sheet (NSOpenPanel
     * and friends) is folded into the window that presents it. The Quartz
     * window stack, however, names the sheet's own window under the pointer.
     * A hit on one of the sheet numbers the probe resolved for this focus is
     * therefore as focused as a hit on the host window itself, provided the
     * process matches. Sheet numbers are only ever supplied while a sheet of
     * the front app holds the focus; a background sheet is not in the set and
     * never qualifies.
     */
    static func onFocusedSurface(stackWindow: Int?, focusWindow: Int?, sheetNumbers: Set<Int>,
                                 stackPid: Int32?, focusPid: Int32?) -> Bool {
        guard let stackWindow, let stackPid, let focusPid, stackPid == focusPid else { return false }
        return stackWindow == focusWindow || sheetNumbers.contains(stackWindow)
    }
}

/**
 * How a table or outline cell that carries no name of its own is named from
 * its row. Free-text labels (NSOpenPanel's "下载" row, sidebar-like lists) put
 * the visible title on a child or sibling of the anonymous cell; the cell's
 * own AXTitle is not something to rely on.
 */
enum CellLabel {
    /// One candidate the resolver looks at, already read from AX.
    struct Candidate {
        var role: String?
        var name: String?
        var bounds: CGRect?

        init(role: String?, name: String?, bounds: CGRect? = nil) {
            self.role = role
            self.name = name
            self.bounds = bounds
        }
    }

    private static func clean(_ value: String?) -> String? {
        guard let value = value?.trimmingCharacters(in: .whitespacesAndNewlines),
              !value.isEmpty, value.count <= 256 else { return nil }
        return value
    }

    /**
     * The descendant elements the label collector walks, depth-first in the
     * order `resolve` weighs candidates: every child of `container` down to
     * `limit` levels. The clicked cell itself is skipped (the caller already
     * holds it as a candidate), but its subtree is still walked: an
     * NSOpenPanel row can be `AXRow > AXCell > AXStaticText "下载"`, and the
     * label lives inside the anonymous cell. Kept generic so the traversal
     * can be tested offline without an accessibility tree.
     */
    static func descendants<T>(
        of container: T,
        skipping skipped: T?,
        same: (T, T) -> Bool,
        children: (T) -> [T],
        limit: Int = 3
    ) -> [T] {
        var found: [T] = []
        func collect(_ element: T, depth: Int) {
            guard depth < limit else { return }
            for child in children(element) {
                let isSkipped = skipped.map { same(child, $0) } ?? false
                if !isSkipped { found.append(child) }
                if depth + 1 < limit { collect(child, depth: depth + 1) }
            }
        }
        collect(container, depth: 0)
        return found
    }

    /**
     * The row's label, in the order that keeps the target stable across the
     * pixels a click can land on (docs/superpowers/specs/
     * 2026-12-15-s11-menu-action-design.md R4):
     * (a) the first named cell, static text or text field of the row — the
     *     name column, the row's own children (the cell itself enters here
     *     with its title/description/value when it carries one);
     * (b) the row's own value or title;
     * (c) a static text whose frame covers the cell;
     * (d) a cell's own value/title/description that did not intersect the
     *     cell's frame (a cell value in a column that still belongs to it).
     * Candidate frames take part only in (c): a named candidate whose frame
     * does not intersect `cellBounds` is not of this row and is skipped in
     * (a), so it can only name the row through (c)/(d). Each candidate's
     * `name` is the label the helper already chose for that element (its
     * title, description, or the value of a static text). Nil when nothing
     * names the row, so the caller keeps the anonymous hit rather than
     * inventing a label.
     */
    static func resolve(candidates: [Candidate], cellBounds: CGRect? = nil) -> String? {
        func intersects(_ frame: CGRect) -> Bool {
            guard let cell = cellBounds else { return true }
            return frame.origin.x < cell.origin.x + cell.size.width &&
                frame.origin.x + frame.size.width > cell.origin.x &&
                frame.origin.y < cell.origin.y + cell.size.height &&
                frame.origin.y + frame.size.height > cell.origin.y
        }
        // (a) the first named cell/static text/text field of the row.
        for candidate in candidates {
            guard let role = candidate.role else { continue }
            if role == "AXCell" || role == "AXStaticText" || role == "AXText" || role == "AXTextField" {
                if let bounds = candidate.bounds, !intersects(bounds) { continue }
                if let name = clean(candidate.name) { return name }
            }
        }
        // (b) the row's own value or title.
        if let row = candidates.first(where: { $0.role == "AXRow" || $0.role == "AXOutlineRow" }),
           let name = clean(row.name) {
            return name
        }
        // (c) a static text whose frame covers the cell.
        if cellBounds != nil {
            for candidate in candidates where candidate.role == "AXStaticText" {
                guard let frame = candidate.bounds, intersects(frame), let name = clean(candidate.name) else { continue }
                return name
            }
        }
        // (d) a cell's own name that is positioned away from the cell frame.
        for candidate in candidates where candidate.role == "AXCell" {
            if let bounds = candidate.bounds, intersects(bounds) { continue }
            if cellBounds == nil, candidate.bounds != nil { continue }
            if let name = clean(candidate.name) { return name }
        }
        return nil
    }
}

/**
 * The menu path of a click on an AXMenuItem: from the top-level menu bar item
 * down to the chosen item.
 *
 * `ancestors` is the chain walked upward from the clicked item's parent: each
 * entry is the role and the title-ish label (AXTitle, else AXDescription) of
 * one ancestor. The path is bounded to four levels (the top-level menu bar
 * item plus three submenu levels); a chain that still holds a menu item beyond
 * the fourth level reports `truncated = true`, meaning the path is only a
 * prefix of the real one. A chain that never reaches the menu bar, or a level
 * whose title is empty, yields no path.
 */
enum MenuPath {
    static let maxLevels = 4

    /**
     * The ancestor chain to hand to `collect`, walked upward from the clicked
     * item's parent (never from the item itself: the item is the deepest
     * level, so listing it as its own ancestor repeats its title). Generic over
     * the element type so the walk can be tested offline.
     */
    static func ancestorChain<T>(
        from item: T,
        parent: (T) -> T?,
        role: (T) -> String?,
        title: (T) -> String?,
        limit: Int = 12
    ) -> [(role: String?, title: String?)] {
        var chain: [(role: String?, title: String?)] = []
        var current = parent(item)
        var depth = 0
        while let element = current, depth < limit {
            let elementRole = role(element)
            if let elementRole {
                if elementRole == "AXMenuBar" {
                    chain.append((elementRole, nil))
                    break
                }
                chain.append((elementRole, title(element)))
            }
            if elementRole == "AXWindow" || elementRole == "AXApplication" { break }
            current = parent(element)
            depth += 1
        }
        return chain
    }

    static func collect(item: String?, ancestors: [(role: String?, title: String?)]) -> (path: [String], truncated: Bool)? {
        guard let itemTitle = title(item) else { return nil }
        // The clicked item is level 1 (the deepest title). Walk up: each
        // AXMenuItem, AXMenuBarItem is a level; AXMenu and other wrappers are
        // skipped but must still lead to the menu bar.
        var path: [String] = [itemTitle]
        var reachedBar = false
        var truncated = false
        for ancestor in ancestors {
            guard let role = ancestor.role else { continue }
            if role == "AXMenuBar" {
                reachedBar = true
                break
            }
            if role == "AXMenuItem" || role == "AXMenuBarItem" {
                // The clicked item itself is not one of its own ancestors: a
                // chain walked from the item (instead of from its parent)
                // repeats the item's title right after it. Skip an adjacent
                // repeat; a title that repeats a deeper level above is a real
                // submenu item and stays.
                if path.count == maxLevels {
                    // A further menu item sits above the fourth level: the
                    // path is only its deepest four titles. An empty title at
                    // this deeper level does not discard the valid four-level
                    // prefix; a duplicate of the last kept title is still the
                    // defensive adjacent-repeat skip. A non-menu ancestor after
                    // it (the menu bar) is still scanned for.
                    if let title = title(ancestor.title), title == path.last { continue }
                    truncated = true
                    continue
                }
                guard let title = title(ancestor.title) else { return nil }
                if title == path.last { continue }
                path.append(title)
            }
        }
        guard reachedBar, path.count >= 2 else { return nil }
        return (path.reversed(), truncated)
    }

    private static func title(_ raw: String?) -> String? {
        guard let value = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
              !value.isEmpty, value.count <= 256 else { return nil }
        return value
    }
}
