import type { ElementLocator, LocatorContext, Target } from './contracts.js';

type Bounds = { x: number; y: number; width: number; height: number };
export type Point = [number, number];

/** The ordered matchers a replay can use to find a recorded element. */
export type LocatorStrategy =
  | 'identifier' | 'exact' | 'role-group' | 'context' | 'path' | 'index' | 'name-value';

export interface Resolution {
  located: Located;
  strategy: LocatorStrategy;
  /** The ancestor entries that separated the candidates, when context decided. */
  context?: LocatorContext[];
}

export interface Node {
  role: string;
  name?: string;
  value?: string;
  text?: string;
  ref?: string;
  /**
   * The accessibility identifier the platform exposes for this element:
   * Chromium's AXDOMIdentifier for web content, Cocoa's AXIdentifier for native
   * controls. It can stay stable across copy changes; replay prefers a unique
   * identifier match and falls back to the name when the identifier is absent.
   */
  identifier?: string;
  states: string[];
  secure: boolean;
  bounds?: Bounds;
  /** Actions the driver reports for this node (e.g. ["Click"], ["Press"]). */
  actions?: string[];
  children: Node[];
}

export interface Snapshot {
  windowId: string;
  tree: Node;
}

export interface Located {
  node: Node;
  path: string[];
  index?: number;
}

export class Fault extends Error {
  /**
   * A bounded qualification of `code` when one code covers several causes.
   * `INCOMPLETE_TREE` carries the one that matters to callers: `budget` means
   * the driver ran out of its observation window (a slow read), while
   * `truncated`, `identity_unproven` and `subtree` mean the answer really does
   * not describe the whole tree. Only `budget` may be retried.
   */
  constructor(
    public code: string,
    message: string,
    public dependency = false,
    public reason?: string,
    /** Safe structured evidence for a report; never typed text or a secret. */
    public detail?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Fault('BAD_RESPONSE', 'Expected a JSON object');
  }
  return value as Record<string, unknown>;
}

function optionalString(value: unknown) {
  return typeof value === 'string' ? value : undefined;
}

function parseBounds(value: unknown): Bounds | undefined {
  if (value === undefined || value === null) return undefined;
  const { x, y, width, height } = object(value);
  if (typeof x === 'number' && typeof y === 'number' && typeof width === 'number' && typeof height === 'number' &&
      [x, y, width, height].every(Number.isFinite) && width > 0 && height > 0) {
    return { x, y, width, height };
  }
}

/** The driver's native identifier, whatever attribute the platform took it from. */
function parseIdentifier(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const native = object(value);
  if (typeof native.value !== 'string') return undefined;
  if (typeof native.kind === 'string' && !/identifier/i.test(native.kind)) return undefined;
  const trimmed = native.value.trim();
  return trimmed && trimmed.length <= 512 ? trimmed : undefined;
}

function parseNode(input: unknown, depth: number): Node {
  const node = object(input);
  if (node.subtree_truncated === true || node.identity_unproven === true || depth > 50 ||
      (typeof node.children_count === 'number' && node.children_count >
        (Array.isArray(node.children) ? node.children.length : 0))) {
    throw new Fault('INCOMPLETE_TREE', 'Window snapshot contains an incomplete subtree', false, 'subtree');
  }
  if (typeof node.role !== 'string' || !node.role ||
      (node.children !== undefined && !Array.isArray(node.children))) {
    throw new Fault('BAD_RESPONSE', 'Invalid snapshot node');
  }
  const states = Array.isArray(node.states) ? node.states.filter((state): state is string => typeof state === 'string') : [];
  const actions = Array.isArray(node.available_actions)
    ? node.available_actions.filter((action): action is string => typeof action === 'string')
    : undefined;
  return {
    role: node.role,
    name: optionalString(node.name),
    value: optionalString(node.value),
    text: optionalString(node.text),
    identifier: parseIdentifier(node.native_id),
    ref: typeof node.ref_id === 'string' && /^@[a-z\d]+:e\d+$/i.test(node.ref_id) ? node.ref_id : undefined,
    bounds: parseBounds(node.bounds),
    states,
    actions,
    secure: node.secure === true || node.protected === true || states.includes('secure') ||
      states.includes('protected') || /password|secure/i.test(`${node.role} ${node.subrole ?? ''}`),
    children: (node.children ?? []).map((child: unknown) => parseNode(child, depth + 1)),
  };
}

export function parseSnapshot(data: unknown, target: Target): Snapshot {  const input = object(data);
  // Three different facts answer `false` here, and only the first is about the
  // read rather than the tree: `complete` is false when the driver's observation
  // window ended before the walk did, `truncated` when the answer itself was cut,
  // and `identity_unproven` when the driver could not prove its refs unique.
  if (input.complete !== true) {
    throw new Fault('INCOMPLETE_TREE', 'Window snapshot is incomplete', false, 'budget');
  }
  if (input.truncated === true) {
    throw new Fault('INCOMPLETE_TREE', 'Window snapshot is incomplete', false, 'truncated');
  }
  if (Boolean(input.identity_unproven)) {
    throw new Fault('INCOMPLETE_TREE', 'Window snapshot is incomplete', false, 'identity_unproven');
  }
  const window = object(input.window);
  if (window.title !== target.window) {
    throw new Fault('WINDOW_MISMATCH', 'Observed window does not match the flow target');
  }
  if (typeof window.id !== 'string' || !/^w-[a-zA-Z0-9_.:-]+$/.test(window.id)) {
    throw new Fault('BAD_RESPONSE', 'Missing or invalid window ID');
  }
  return { windowId: window.id, tree: parseNode(input.tree, 0) };
}

/** A menu or menubar surface has no window title; parse it without one. */
export function parseSurface(data: unknown): Snapshot {
  const input = object(data);
  if (input.complete !== true || input.truncated === true) {
    throw new Fault('INCOMPLETE_TREE', 'Surface snapshot is incomplete');
  }
  if (input.tree === undefined) throw new Fault('BAD_RESPONSE', 'Surface snapshot has no tree');
  return { windowId: '', tree: parseNode(input.tree, 0) };
}

export function flatten(tree: Node): Located[] {
  const entries: Located[] = [];
  function visit(node: Node, parents: string[]) {
    const path = [...parents, node.role];
    entries.push({ node, path });
    for (const child of node.children) visit(child, path);
  }
  visit(tree, []);
  return entries;
}

/** Roles that hold items rather than content: a list, outline or collection. */
const itemContainers = new Set([
  'row', 'cell', 'listitem', 'outlineitem', 'outlinerow', 'treeitem', 'table', 'list', 'outline', 'grid',
]);

/** Roles that can stand for the clicked item itself, not for a wrapper. */
const itemRoles = new Set([
  'row', 'cell', 'listitem', 'outlineitem', 'outlinerow', 'treeitem', 'statictext', 'text', 'image', 'link',
]);

/**
 * Item roles whose value is the visible label, not typed content. An editable
 * field's value is content and never becomes a target name on its own.
 */
const labelValueRoles = new Set(['statictext', 'text']);

/** Roles that stand for a whole row: in a list view, one file per row. */
const rowRoles = new Set(['row', 'outlinerow', 'treeitem', 'outlineitem']);

/** Roles that carry a visible label inside a row's name column. */
const columnLabelRoles = new Set(['statictext', 'text', 'textfield']);

/**
 * The name an element can be re-addressed by. An item label carries its name in
 * the value instead of a title (Finder shows a file name that way), so a value
 * counts only inside a row, cell or other item: a document's text content never
 * becomes a recorded target name.
 */
function nameOf(node: Node, item: boolean): string {
  const name = node.name;
  if (name !== undefined && name.trim() !== '') return name;
  if (!item || !labelValueRoles.has(node.role)) return '';
  const value = (node.value ?? node.text ?? '').trim();
  return value === '' || value.length > 256 ? '' : value;
}

/** The file name a row's first cell shows; an editable field holds it in its value. */
function columnLabel(cell: Node): string {
  const own = (cell.name ?? '').trim();
  if (own !== '') return own;
  const pending = [...cell.children];
  while (pending.length) {
    const node = pending.shift()!;
    if (columnLabelRoles.has(node.role)) {
      const name = (node.name ?? '').trim();
      if (name !== '') return name;
      const value = (node.value ?? node.text ?? '').trim();
      if (value !== '' && value.length <= 256) return value;
    }
    pending.push(...node.children);
  }
  return '';
}

/**
 * The name a list row addresses, taken from its first cell only. A list view
 * gives every row one cell per column, and the row's own name is the columns
 * joined together ("今天 21:36 616 字节 JSON"). A row with one cell (icon view,
 * sidebar) already names itself and is left alone.
 */
function listRowColumn(row: Node): { cells: Node[]; label: string } | undefined {
  const cells = row.children.filter(child => child.role === 'cell');
  if (cells.length < 2) return undefined;
  return { cells, label: columnLabel(cells[0]) };
}

/**
 * The name every node in one tree is addressed by. Recording a target and
 * matching it at replay share this single rule, so an item label named by its
 * value is both recorded and found again.
 */
export function elementNames(tree: Node): Map<Node, string> {
  const names = new Map<Node, string>();
  function visit(node: Node, item: boolean, described: boolean) {
    const withinItem = item || itemContainers.has(node.role);
    const columns = rowRoles.has(node.role) ? listRowColumn(node) : undefined;
    // A list row is named by its file column, never by its date, size or kind.
    const name = described ? '' : columns ? columns.label : nameOf(node, withinItem);
    names.set(node, name);
    for (const child of node.children) {
      // Every other column describes the file; its text is not its name.
      visit(child, withinItem, described || (!!columns && child.role === 'cell' && child !== columns.cells[0]));
    }
  }
  visit(tree, false, false);
  return names;
}

/** Root-first ancestors of one node; undefined when it is not in the tree. */
function ancestry(tree: Node, target: Node): Node[] | undefined {
  if (tree === target) return [];
  for (const child of tree.children) {
    const chain = ancestry(child, target);
    if (chain) return [tree, ...chain];
  }
  return undefined;
}

/**
 * Whether a candidate sits inside a `sheet` subtree the way the recorded path
 * says it does. The host window carries the sheet's controls (folded by the
 * recorder) beside its own, and the host can have a same-named control (a
 * toolbar "Open" next to the sheet's "Open" button):
 * - a path that contains a `sheet` segment addresses a control of that sheet
 *   only: the candidate must sit inside a `sheet` subtree;
 * - a path whose window root is `window` and that carries no `sheet` segment
 *   addresses the host window: a candidate inside a sheet is never it;
 * - a path that is absent or is not window-rooted (truncated) leaves the sheet
 *   placement unconstrained.
 */
function sheetEligible(tree: Node, candidate: Located, recordedPath: readonly string[] | undefined): boolean {
  if (recordedPath === undefined || recordedPath.length === 0) return true;
  if (recordedPath[0] !== 'window') return true;
  const insideSheetPath = recordedPath.includes('sheet');
  const entry = flatten(tree).find(item => item.node === candidate.node);
  if (!entry) return false;
  const insideSheet = entry.path.slice(0, entry.path.length - 1).includes('sheet');
  return insideSheetPath ? insideSheet : !insideSheet;
}

/**
 * The named ancestors a locator keeps as context. Only entries that carry a
 * name or identifier are useful; anonymous layout containers would only repeat
 * the role path. The nearest twelve are enough to separate a list's sections
 * without turning every step into a copy of the tree.
 */
export function locatorContextOf(
  tree: Node,
  target: Node,
  names = elementNames(tree),
): LocatorContext[] {
  const chain = ancestry(tree, target) ?? [];
  const context: LocatorContext[] = [];
  for (const node of chain) {
    // The window/application roots are shared by every candidate inside this
    // snapshot, so they never separate two same-named controls.
    if (node.role === 'window' || node.role === 'application') continue;
    const name = (names.get(node) ?? '').trim().slice(0, 256);
    const identifier = (node.identifier ?? '').trim().slice(0, 512);
    if (!name && !identifier) continue;
    context.push({
      role: node.role,
      ...(name ? { name } : {}),
      ...(identifier ? { identifier } : {}),
    });
  }
  return context.slice(-12);
}

/**
 * How much of the recorded ancestor context a candidate still carries. An
 * identifier match is stronger than a name match, but neither is required:
 * context is a tie-breaker, never a condition for a unique role+name match.
 */
function contextScore(
  tree: Node,
  candidate: Located,
  recorded: LocatorContext[] | undefined,
  names: Map<Node, string>,
): { score: number; matched: LocatorContext[] } {
  if (!recorded?.length) return { score: 0, matched: [] };
  const chain = ancestry(tree, candidate.node) ?? [];
  let score = 0;
  const matched: LocatorContext[] = [];
  for (const expected of recorded) {
    const hit = chain.find(node => {
      if (expected.identifier && node.identifier === expected.identifier) return true;
      if (!expected.name) return false;
      return family(node.role) === family(expected.role) &&
        (names.get(node) ?? '') === expected.name;
    });
    if (!hit) continue;
    score += expected.identifier && hit.identifier === expected.identifier ? 2 : 1;
    matched.push(expected);
  }
  return { score, matched };
}

/** The candidates with the strongest context evidence, when any matched. */
function narrowByContext(
  tree: Node,
  candidates: Located[],
  recorded: LocatorContext[] | undefined,
  names: Map<Node, string>,
): { candidates: Located[]; matched: LocatorContext[] } {
  if (!recorded?.length || candidates.length < 2) return { candidates, matched: [] };
  const scored = candidates.map(candidate => ({
    candidate,
    ...contextScore(tree, candidate, recorded, names),
  }));
  const best = Math.max(...scored.map(entry => entry.score));
  if (best <= 0) return { candidates, matched: [] };
  const winners = scored.filter(entry => entry.score === best);
  return {
    candidates: winners.map(entry => entry.candidate),
    matched: winners[0]?.matched ?? [],
  };
}

/**
 * The element a recorded click should name. Finder nests a file under a cell or
 * row and labels it with a static text beside the icon, while the innermost
 * element under the pointer is often an unnamed text field. A click keeps its
 * deepest named element and climbs only through item roles, so a wrapper such
 * as a toolbar or a group never becomes the target. `undefined` means the click
 * has no proven identity and must stay a point.
 */
export function clickIdentity(tree: Node, hit: Located): Located | undefined {
  const names = elementNames(tree);
  if (names.get(hit.node)) return hit;
  const chain = ancestry(tree, hit.node);
  if (!chain) return undefined;
  for (let index = chain.length - 1; index >= 0; index -= 1) {
    const node = chain[index];
    if (!itemRoles.has(node.role) || !names.get(node)) continue;
    return { node, path: [...chain.slice(0, index + 1).map(parent => parent.role), node.role] };
  }
  return undefined;
}

// Finder reports a file row as AXRow to the capture helper but as a
// `treeitem` in a window snapshot, and other AX versions use `row` or
// `outlinerow` for the same item. The row family is one addressable role;
// the name still has to match exactly.
const family = (role: string) => rowRoles.has(role) ? 'row' : role;

function identifiedMatches(tree: Node, locator: ElementLocator): Located[] {
  if (locator.identifier === undefined) return [];
  return flatten(tree).filter(entry =>
    family(entry.node.role) === family(locator.role) &&
    entry.node.identifier === locator.identifier);
}

/**
 * Semantically interchangeable roles. A missing role tries its group only
 * after the exact role matched nothing; candidates from every alias are
 * combined and must still be unique.
 */
function fallbackRoles(role: string): string[] {
  switch (family(role)) {
    // A Finder sidebar row is exposed as a cell in one read and as a
    // statictext label in another; both name the same item. A cell's label is
    // also the safest press point when the cell itself has no identity.
    case 'cell': return ['row', 'statictext'];
    case 'row': return ['cell', 'statictext'];
    case 'statictext': return ['text', 'cell', 'row'];
    case 'text': return ['statictext'];
    case 'button': return ['toolbar button', 'menu button', 'pop up button', 'popupbutton'];
    case 'toolbar button':
    case 'menu button':
    case 'pop up button':
    case 'popupbutton': return ['button'];
    default: return [];
  }
}

function matches(
  tree: Node,
  locator: ElementLocator,
  names = elementNames(tree),
  options: { path?: boolean } = {},
): Located[] {
  let candidates = flatten(tree).filter(entry => family(entry.node.role) === family(locator.role));
  // A platform identifier can survive renamed labels. When the page no longer
  // carries it, the recorded name and path can still resolve the control.
  if (locator.identifier !== undefined) {
    const identified = candidates.filter(entry => entry.node.identifier === locator.identifier);
    if (identified.length) return identified;
    // A control that is recorded by its identifier alone has no name to fall
    // back on: matching "any unnamed element of this role" would address a
    // different control, so a missing identifier is NOT_FOUND instead.
    if (!locator.name?.trim()) return [];
  }
  return candidates.filter(entry => {
    const nameMatches = locator.name === undefined || (names.get(entry.node) ?? '') === locator.name;
    // A recorded `sheet` segment constrains every match, not just the path
    // tie-breaker: a locator recorded inside a sheet never matches a control
    // of the host window, and a host locator never matches a sheet control.
    const inSheet = sheetEligible(tree, entry, locator.path);
    if (!nameMatches || !inSheet) return false;
    if (options.path === false) return true;
    const pathMatches = locator.path === undefined ||
      (locator.path.length === entry.path.length &&
        locator.path.every((role, index) => family(role) === family(entry.path[index])));
    return pathMatches;
  });
}

/**
 * Whether a recorded role path starts at the window root, the way a snapshot's
 * tree does. A path that does not (one the capture helper cut off from the
 * bottom, e.g. 14 groups, heading, statictext) is not an address inside the
 * window tree: it cannot be matched against it or used to scope a read. Such a
 * locator can still be resolved by its role and name, which must be unique.
 */
export function isWindowRootedPath(path: readonly string[] | undefined): boolean {
  return Array.isArray(path) && path.length > 0 && path[0] === 'window';
}

/**
 * Resolves a locator and says which ordered matcher made the answer unique.
 * `resolve` keeps the old shape for callers that only need the node; replay
 * reports use this form so a fallback is evidence, not just a message.
 */
export function resolveWithEvidence(snapshot: Snapshot, locator: ElementLocator): Resolution {
  // A unique accessibility identifier is the strongest identity: it survives a
  // renamed label. Duplicate identifiers are indistinguishable, and an index
  // must not pretend otherwise.
  const identified = identifiedMatches(snapshot.tree, locator);
  if (identified.length === 1) return { located: identified[0], strategy: 'identifier' };
  if (identified.length > 1) {
    throw new Fault('AMBIGUOUS', `Locator matched ${identified.length} identifiers`);
  }
  const pathUsable = locator.path === undefined || isWindowRootedPath(locator.path);
  const names = elementNames(snapshot.tree);
  // The name is the identity; the path only separates look-alikes. This keeps
  // a reflowed page runnable when the control is still unique.
  const base = matches(snapshot.tree, locator, names, { path: false });
  if (base.length === 0) {
    // Finder's sidebar exposes the same item as a cell in one window/tree and
    // as a row in another. Other native controls use equivalent role names as
    // well (static text/text, button variants). When the exact role is gone,
    // combine the semantic aliases and only accept a unique match. The path is
    // intentionally ignored: it still names the old role.
    if (locator.index === undefined && (locator.name ?? '').trim()) {
      const combined = new Map<Node, Located>();
      for (const role of fallbackRoles(locator.role)) {
        for (const candidate of matches(snapshot.tree, { ...locator, role }, names, { path: false })) {
          combined.set(candidate.node, candidate);
        }
      }
      const fallback = [...combined.values()];
      if (fallback.length === 1) return { located: fallback[0], strategy: 'role-group' };
      if (fallback.length > 1) {
        const contextual = narrowByContext(snapshot.tree, fallback, locator.context, names);
        if (contextual.candidates.length === 1) {
          return {
            located: contextual.candidates[0],
            strategy: 'context',
            context: contextual.matched,
          };
        }
        throw new Fault('AMBIGUOUS', `Locator matched ${fallback.length} fallback elements with the same name`);
      }
    }
    throw new Fault('NOT_FOUND', 'Locator did not match in the target window');
  }
  // An explicit index is positional, not a hint: if the recorded range shrank,
  // typing or pasting into a different control is worse than failing.
  if (locator.index !== undefined) {
    const exact = matches(snapshot.tree, locator, names);
    const candidate = exact[locator.index];
    if (candidate) return { located: candidate, strategy: 'index' };
    throw new Fault('NOT_FOUND', 'Locator did not match in the target window');
  }
  if (base.length === 1) return { located: base[0], strategy: 'exact' };
  // More than one candidate: named ancestors are stronger than a role-only
  // path because they survive a container being wrapped or reordered.
  const contextual = narrowByContext(snapshot.tree, base, locator.context, names);
  if (contextual.candidates.length === 1) {
    return { located: contextual.candidates[0], strategy: 'context', context: contextual.matched };
  }
  // The path is the last tie-breaker before refusing to guess.
  const exact = matches(snapshot.tree, locator, names);
  if (exact.length === 1) return { located: exact[0], strategy: 'path' };
  // The path named a control that is no longer there, but the name is still
  // shared: report the ambiguity instead of guessing by role alone.
  if (!pathUsable) {
    throw new Fault('AMBIGUOUS',
      `Locator matched ${base.length} elements and its recorded path is not rooted at the window ` +
      '(truncated), so it cannot separate them; no input was delivered');
  }
  throw new Fault('AMBIGUOUS', `Locator matched ${base.length} elements`);
}

export function resolve(snapshot: Snapshot, locator: ElementLocator): Located {
  return resolveWithEvidence(snapshot, locator).located;
}

/**
 * Whether a recorded locator names something a later replay can still find:
 * a visible name or a stable accessibility identifier. An anonymous container
 * (or empty static text) can only be matched by path and index, which a reflow
 * or a rebuilt page moves to another control, so its identity is not real.
 */
export function isReAddressable(locator: { name?: string; identifier?: string }): boolean {
  return Boolean((locator.name ?? '').trim() || locator.identifier);
}

export function toLocator(snapshot: Snapshot, entry: Located): ElementLocator {
  const names = elementNames(snapshot.tree);
  const locator: ElementLocator = { kind: 'element', role: entry.node.role, name: names.get(entry.node) ?? '' };
  // Keep the role path even when the name is unique today: a later page can
  // add a same-named sibling, and replay uses this path as a tie-breaker. The
  // schema caps the path, so a deeper tree falls back to name/index.
  if (entry.path.length <= 51) locator.path = entry.path;
  const candidates = matches(snapshot.tree, locator, names);
  if (candidates.length > 1) {
    const index = candidates.findIndex(candidate => candidate.node === entry.node);
    if (index >= 0) locator.index = index;
  }
  // Named ancestors separate same-named siblings even when the role path
  // changes. They are only worth recording when the snapshot already contains
  // another element with this name; a unique control keeps a small locator.
  const duplicateName = Boolean((locator.name ?? '').trim()) &&
    flatten(snapshot.tree).filter(candidate => names.get(candidate.node) === locator.name).length > 1;
  if (duplicateName) {
    const context = locatorContextOf(snapshot.tree, entry.node, names);
    if (context.length) locator.context = context;
  }
  // The name/path above is the fallback identity; the identifier is the
  // preferred one and may be the only one a control has.
  if (entry.node.identifier) locator.identifier = entry.node.identifier;
  return locator;
}

export function contains(bounds: Bounds | undefined, [x, y]: Point): boolean {
  return !!bounds && x >= bounds.x && x < bounds.x + bounds.width &&
    y >= bounds.y && y < bounds.y + bounds.height;
}

export interface HitOptions {
  /**
   * Consider only nodes that carry an action reference. The older single-window
   * recorder ties a click to a control this way; the v2 recorder needs every
   * node, because in an Electron page most controls are plain containers and a
   * reference is only needed later, to press one.
   */
  referencedOnly?: boolean;
}

export function hitTest(snapshot: Snapshot, point: Point, options: HitOptions = {}): Located | undefined {
  const candidates = flatten(snapshot.tree)
    .filter(({ node }) => node.bounds && (!options.referencedOnly || node.ref !== undefined)
      && !node.states.includes('hidden') && contains(node.bounds, point))
    .map(entry => ({ entry, area: entry.node.bounds!.width * entry.node.bounds!.height }));
  candidates.sort((a, b) => b.entry.path.length - a.entry.path.length || a.area - b.area);
  const [first, second] = candidates;
  if (first && second && first.entry.path.length === second.entry.path.length && first.area === second.area) {
    throw new Fault('AMBIGUOUS_HIT', 'Click overlapped indistinguishable controls');
  }
  return first?.entry;
}
