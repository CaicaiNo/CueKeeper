import { mkdir, readFile, readdir, realpath, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { listApps } from './app-catalog.js';
import type { CatalogApp } from './app-catalog.js';
import type { FlowV2 } from '@cuekeeper/shared/contracts-v2';
import { withDesktop } from './desktop.js';
import type { Desktop } from './desktop.js';
import { writeNew } from './files.js';
import {
  confirmedPointSteps, dryRunFlowV2, hashFlowV2, menuSelectSteps, parseFlowV2, pointTargetSteps,
  screenHoverSteps, windowFallbackSteps,
} from '@cuekeeper/shared/flow-v2';
import { Fault, flatten } from '@cuekeeper/shared/locator';
import { pickCandidates } from './pick.js';
import { analyzeWebAx } from './web-ax.js';

// The MCP surface is deliberately about workflows, never raw input. An
// external model may inspect a live window and author a flow; it cannot click,
// type, move the pointer or run shell commands directly.

const MAX_FLOW_BYTES = 2 * 1024 * 1024;
const MAX_LISTED_FLOWS = 200;
const MAX_LISTED_WINDOWS = 300;
const MAX_INSPECTED_CANDIDATES = 500;

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpToolOptions {
  /** State root for recordings, generated flows and configuration. */
  stateRoot?: string;
  signal?: AbortSignal;
  /** Installed-application catalog; tests replace it with a fixture. */
  listInstalledApps?: () => Promise<CatalogApp[]>;
  /** Desktop discovery; tests replace it with a fake driver. */
  withDesktop?: <T>(work: (desktop: Desktop) => Promise<T>) => Promise<T>;
  /** The workbench's current run directory, so an imported flow can be read too. */
  extraRoots?: string[];
}

export interface McpWindowSummary {
  windowId: string;
  app?: string;
  appName?: string;
  title: string;
  focused?: boolean;
  minimized?: boolean;
  bounds?: { x: number; y: number; width: number; height: number };
}

export interface McpCandidate {
  role: string;
  name: string;
  identifier?: string;
  path: string[];
  bounds?: { x: number; y: number; width: number; height: number };
  point?: [number, number];
  interactive: boolean;
  locator: Record<string, unknown>;
}

const noArguments = {
  type: 'object', additionalProperties: false, properties: {},
} as const;

const readSelector = {
  type: 'object',
  additionalProperties: false,
  properties: {
    path: { type: 'string', description: 'Absolute flow path returned by cuekeeper_list_flows.' },
    id: { type: 'string', description: 'Flow id instead of a path.' },
  },
} as const;

const flowDocument = {
  type: 'object',
  description: 'A complete CueKeeper flow version 2 document.',
  additionalProperties: true,
} as const;

export const MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: 'cuekeeper_guide',
    description:
      'Read this first. Returns the flow-v2 authoring contract, scope rules, locator rules and copyable examples. ' +
      'Call cuekeeper_list_windows and cuekeeper_inspect_window before inventing an element target.',
    inputSchema: noArguments,
  },
  {
    name: 'cuekeeper_list_apps',
    description:
      'List installed macOS applications with bundle ids and paths. Use the bundle id in flow scopes and appPaths.',
    inputSchema: noArguments,
  },
  {
    name: 'cuekeeper_list_windows',
    description:
      'List visible windows with app bundle ids, exact titles, window ids and focus. Read-only; needs no flow to exist.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        app: { type: 'string', description: 'Optional bundle id filter, for example com.apple.finder.' },
      },
    },
  },
  {
    name: 'cuekeeper_inspect_window',
    description:
      'Read one live window accessibility tree and return locator-ready candidates plus ' +
      'Web AX coverage evidence. Prefer a windowId from cuekeeper_list_windows; app + exact ' +
      'title also works. Read-only.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        windowId: { type: 'string', description: 'Driver window id, for example w-123.' },
        app: { type: 'string', description: 'Bundle id when selecting by app + title.' },
        title: { type: 'string', description: 'Exact window title when selecting by app + title.' },
        limit: {
          type: 'integer', minimum: 1, maximum: MAX_INSPECTED_CANDIDATES, default: 250,
          description: 'Maximum candidates to return.',
        },
      },
    },
  },
  {
    name: 'cuekeeper_list_flows',
    description:
      'List recordings and generated flow-v2 documents under ~/.cuekeeper. Returns paths, ids, names and step counts.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: MAX_LISTED_FLOWS, default: 100 },
      },
    },
  },
  {
    name: 'cuekeeper_get_flow',
    description:
      'Read one flow-v2 document by path or id. Use this to clone a recording before creating a variant. ' +
      'The result never contains recorded input values or reports.',
    inputSchema: readSelector,
  },
  {
    name: 'cuekeeper_create_flow',
    description:
      'Validate a complete flow-v2 document and write it as a new run directory under ~/.cuekeeper/generated, ' +
      'with flow.json inside so the workbench can import the directory directly. Never overwrites; collisions get a suffix.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['flow'],
      properties: {
        flow: flowDocument,
        fileName: {
          type: 'string',
          description: 'Optional run-directory name. Defaults to the flow id. Paths are reduced to a basename.',
        },
      },
    },
  },
  {
    name: 'cuekeeper_validate_flow',
    description:
      'Validate flow-v2 schema and semantic rules without writing or running anything. ' +
      'Accepts a flow object or a path/id from cuekeeper_list_flows.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        flow: flowDocument,
        path: { type: 'string' },
        id: { type: 'string' },
      },
    },
  },
  {
    name: 'cuekeeper_dry_run_flow',
    description:
      'Plan a flow-v2 document without touching the desktop. Reports each step and point-coordinate or window-fallback risks. ' +
      'Accepts a flow object or a path/id.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        flow: flowDocument,
        path: { type: 'string' },
        id: { type: 'string' },
      },
    },
  },
];

const flowGuide = `CueKeeper flow v2 authoring guide

Top level:
{
  "version": 2,
  "id": "notes-smoke",                 // ^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$
  "name": "Notes smoke test",
  "appPaths": { "com.apple.TextEdit": "/System/Applications/TextEdit.app" }, // optional pin
  "inputs": ["query"],                 // optional runtime text parameters
  "steps": [ ... ]                     // 1..500, ids are unique
}

Window scope:
{ "kind": "window", "app": "bundle.id", "windowKey": "main", "windowTitle": "Exact title" }
- Use cuekeeper_list_windows for exact titles and cuekeeper_inspect_window for targets.
- windowKey is stable for the whole step group. Reuse it after navigation even when the title changes.
- windowTitle is the title used for the first binding. Prefer the title returned by cuekeeper_list_windows.
- To start from zero, use activate_app or launch_app first, then steps in one windowKey.
- appPaths is optional; add it when the same bundle is installed in more than one place.

Element locator:
{ "kind": "element", "role": "button", "name": "Save", "identifier": "save", "path": ["window","group","button"] }
- role is required. name is the accessibility name. identifier is preferred when the inspected candidate has one.
- Copy locator objects from cuekeeper_inspect_window. Do not invent path or index.
- A click target may be an element locator or { "kind": "point", "point": [x,y] }; prefer an element.
- Never put a transient "ref" (for example @w1:e2) into a flow.

Common steps:
- activate_app: { "id":"activate", "kind":"activate_app", "scope":{ "kind":"app", "app":"com.apple.TextEdit" }, "focusAfter": WindowScope }
- launch_app: same shape, for an app that is not running yet.
- click: { "id":"click", "kind":"click", "scope": WindowScope, "target": Locator, "count": 1, "button": "left" }
- type literal: { "id":"type", "kind":"type", "scope": WindowScope, "target": Locator, "text": "hello" }
- type parameter: { "id":"type", "kind":"type", "scope": WindowScope, "target": Locator, "input": "query" }
- key: { "id":"key", "kind":"key", "scope": WindowScope, "key":"c", "modifiers":["meta"] }
- scroll: { "id":"scroll", "kind":"scroll", "scope": WindowScope, "target": Locator, "deltaX":0, "deltaY":-5 }
- drag: { "id":"drag", "kind":"drag", "scope": WindowScope, "from": Locator, "to": Locator, "durationMs":400 }
- move_window: { "id":"move", "kind":"move_window", "scope": WindowScope, "delta":[60,0], "durationMs":320 }
- wait: { "id":"wait", "kind":"wait", "scope": WindowScope, "check":{ "kind":"window_exists", "equals":true }, "timeoutMs":15000 }
- assert window title: { "id":"assert", "kind":"assert", "scope": WindowScope,
    "check":{ "target":{ "kind":"window" }, "expect":{ "property":"title", "contains":"Notes" } } }
- assert element: { "id":"assert", "kind":"assert", "scope": WindowScope,
    "check":{ "target": Locator, "expect":{ "property":"exists", "equals":true } } }
- hover and screen-point steps need headed replay; avoid them in newly authored flows unless the user asks.

Minimal from-scratch example (replace the target with an inspected locator):
{
  "version": 2,
  "id": "notes-smoke",
  "name": "Notes smoke",
  "steps": [
    { "id":"activate", "kind":"activate_app", "scope":{ "kind":"app", "app":"com.apple.TextEdit" } },
    { "id":"type", "kind":"type",
      "scope":{ "kind":"window", "app":"com.apple.TextEdit", "windowKey":"notes", "windowTitle":"Untitled" },
      "target":{ "kind":"element", "role":"textarea", "name":"" }, "text":"hello" },
    { "id":"assert", "kind":"assert",
      "scope":{ "kind":"window", "app":"com.apple.TextEdit", "windowKey":"notes", "windowTitle":"Untitled" },
      "check":{ "target":{ "kind":"window" }, "expect":{ "property":"title", "contains":"Untitled" } } }
  ]
}

Workflow:
1. cuekeeper_list_apps and cuekeeper_list_windows to discover live state.
2. cuekeeper_inspect_window to obtain exact locators.
3. cuekeeper_create_flow with the complete document.
4. cuekeeper_validate_flow and cuekeeper_dry_run_flow on the created path (or the run directory in the workbench).
5. Report the created path and any blocked/risky steps to the user. Do not run a live replay without explicit user confirmation.
`;

function stateRoot(options: McpToolOptions) {
  const configured = process.env.CUEKEEPER_STATE_DIR?.trim();
  if (options.stateRoot) return resolve(options.stateRoot);
  if (configured) return resolve(configured);
  return join(homedir(), '.cuekeeper');
}

function recordingsRoot(options: McpToolOptions) {
  return join(stateRoot(options), 'recordings');
}

function generatedRoot(options: McpToolOptions) {
  return join(stateRoot(options), 'generated');
}

function flowRoots(options: McpToolOptions) {
  return [
    recordingsRoot(options), generatedRoot(options), join(stateRoot(options), 'applied'),
    ...(options.extraRoots ?? []).map(root => resolve(root)),
  ];
}

function asObject(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Fault('MCP_INVALID_ARGUMENT', 'Tool arguments must be a JSON object');
  }
  return value as Record<string, unknown>;
}

function optionalString(value: unknown, field: string) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim()) {
    throw new Fault('MCP_INVALID_ARGUMENT', `${field} must be a non-empty string`);
  }
  return value;
}

function optionalInteger(value: unknown, field: string, min: number, max: number, fallback: number) {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Fault('MCP_INVALID_ARGUMENT', `${field} must be an integer from ${min} to ${max}`);
  }
  return value;
}

async function installedApps(options: McpToolOptions) {
  const apps = await (options.listInstalledApps ?? listApps)();
  return apps.slice(0, MAX_LISTED_WINDOWS).map(app => ({
    bundleId: app.bundleId,
    name: app.name,
    label: app.label,
    paths: app.paths.slice(0, 4),
  }));
}

async function discoverWindows(options: McpToolOptions): Promise<McpWindowSummary[]> {
  const work = options.withDesktop ?? (<T>(callback: (desktop: Desktop) => Promise<T>) =>
    withDesktop(
      { headed: false, signal: options.signal ?? AbortSignal.timeout(60_000) },
      callback,
    ));
  return work(async desktop => {
    const [apps, windows] = await Promise.all([desktop.listApps(), desktop.listAllWindows()]);
    const byPid = new Map(apps.filter(app => app.bundleId).map(app => [app.pid, app]));
    return windows
      .filter(window => window.title.trim().length > 0)
      .slice(0, MAX_LISTED_WINDOWS)
      .map(window => {
        const app = byPid.get(window.pid ?? window.processInstance ?? -1);
        return {
          windowId: window.id,
          title: window.title,
          ...(app?.bundleId === undefined ? {} : { app: app.bundleId }),
          ...(app?.name === undefined ? {} : { appName: app.name }),
          ...(window.isFocused === undefined ? {} : { focused: window.isFocused }),
          ...(window.minimized === undefined ? {} : { minimized: window.minimized }),
        };
      });
  });
}

function windowMatches(window: McpWindowSummary, app: string | undefined, title: string | undefined) {
  if (title !== undefined && window.title !== title) return false;
  if (app !== undefined && window.app !== app) return false;
  return true;
}

async function inspectWindow(
  args: Record<string, unknown>,
  options: McpToolOptions,
): Promise<Record<string, unknown>> {
  const windowId = optionalString(args.windowId, 'windowId');
  const app = optionalString(args.app, 'app');
  const title = optionalString(args.title, 'title');
  const limit = optionalInteger(args.limit, 'limit', 1, MAX_INSPECTED_CANDIDATES, 250);
  const work = options.withDesktop ?? (<T>(callback: (desktop: Desktop) => Promise<T>) =>
    withDesktop(
      { headed: false, signal: options.signal ?? AbortSignal.timeout(60_000) },
      callback,
    ));
  return work(async desktop => {
    const [apps, windows] = await Promise.all([desktop.listApps(), desktop.listAllWindows()]);
    const byPid = new Map(apps.filter(item => item.bundleId).map(item => [item.pid, item]));
    const summaries: McpWindowSummary[] = windows
      .filter(window => window.title.trim().length > 0)
      .map(window => {
        const owner = byPid.get(window.pid ?? window.processInstance ?? -1);
        return {
          windowId: window.id,
          title: window.title,
          ...(owner?.bundleId === undefined ? {} : { app: owner.bundleId }),
          ...(owner?.name === undefined ? {} : { appName: owner.name }),
          ...(window.isFocused === undefined ? {} : { focused: window.isFocused }),
          ...(window.minimized === undefined ? {} : { minimized: window.minimized }),
        };
      });
    const matches = windowId !== undefined
      ? summaries.filter(window => window.windowId === windowId)
      : summaries.filter(window => windowMatches(window, app, title));
    if (windowId === undefined && title === undefined) {
      throw new Fault('MCP_INVALID_ARGUMENT', 'Provide windowId, or app together with title');
    }
    if (!matches.length) {
      throw new Fault('WINDOW_NOT_FOUND',
        `No window matched ${windowId ?? `${app ?? 'any app'} / "${title}"`}; ` +
        `open windows: ${summaries.slice(0, 8).map(window => `"${window.title}"`).join(', ') || 'none'}`);
    }
    if (matches.length > 1) {
      throw new Fault('AMBIGUOUS_TARGET',
        `More than one window matched; pass an exact windowId. Matches: ` +
        matches.slice(0, 8).map(window => `${window.windowId} "${window.title}" (${window.app ?? 'unknown'})`).join(', '));
    }
    const target = matches[0];
    const snapshot = await desktop.snapshotWindow(
      target.windowId, undefined, 10_000,
    );
    if (snapshot.windowId !== target.windowId) {
      throw new Fault('WINDOW_CHANGED', 'The driver read a different window than the requested one');
    }
    const all = pickCandidates(snapshot);
    /** Editable controls often omit AXValue from the tree dump but expose it on demand. */
    const editableRoles = new Set(['textfield', 'textarea', 'textbox', 'combobox', 'searchfield']);
    const nodesByRef = new Map(flatten(snapshot.tree)
      .filter(entry => entry.node.ref !== undefined)
      .map(entry => [entry.node.ref!, entry.node] as const));
    const candidates: McpCandidate[] = [];
    for (const candidate of all.slice(0, limit)) {
      let value = candidate.value;
      if (value === undefined && editableRoles.has(candidate.role.toLowerCase())) {
        const node = nodesByRef.get(candidate.ref);
        if (node) {
          try {
            const read = await desktop.property(node, 'value');
            if (typeof read === 'string') value = read;
          } catch {
            // A value read is evidence, not a requirement; the locator remains usable.
          }
        }
      }
      candidates.push({
        role: candidate.role,
        name: candidate.name,
        ...(value === undefined ? {} : { value }),
        ...(candidate.text === undefined ? {} : { text: candidate.text }),
        ...(candidate.locator.identifier === undefined ? {} : { identifier: candidate.locator.identifier }),
        path: candidate.path,
        ...(candidate.bounds === undefined ? {} : { bounds: candidate.bounds }),
        ...(candidate.point === undefined ? {} : { point: candidate.point }),
        interactive: candidate.interactive,
        locator: candidate.locator as unknown as Record<string, unknown>,
      });
    }
    return {
      window: {
        ...target,
        bounds: snapshot.tree.bounds,
      },
      // The same evidence the Web AX sampler reports: whether this window's
      // web content exposes names/identifiers, and which controls are pixels
      // or DOM-only. It never contains typed values or page text.
      coverage: analyzeWebAx(snapshot.tree),
      total: all.length,
      returned: candidates.length,
      truncated: all.length > candidates.length,
      candidates,
      ...(all.length ? {} : {
        hint: 'The window exposed no pickable elements. Grant Accessibility access to CueKeeper and open the target window before inspecting again.',
      }),
    };
  });
}

interface ListedFlow {
  path: string;
  directory?: string;
  id: string;
  name: string;
  steps: number;
  modifiedAt: string;
  source: 'recordings' | 'generated' | 'applied' | 'session';
}

async function listFlowFiles(options: McpToolOptions, limit: number): Promise<{ flows: ListedFlow[]; truncated: boolean }> {
  const roots = [
    ['recordings', recordingsRoot(options), false],
    ['generated', generatedRoot(options), true],
    ['applied', join(stateRoot(options), 'applied'), false],
    ...(options.extraRoots ?? []).map(root => ['session', resolve(root), false] as const),
  ] as const;
  const flows: ListedFlow[] = [];
  let total = 0;
  const add = async (source: ListedFlow['source'], path: string, directory?: string) => {
    let info;
    let raw;
    try {
      info = await stat(path);
      if (!info.isFile() || info.size > MAX_FLOW_BYTES) return;
      raw = JSON.parse(await readFile(path, 'utf8')) as unknown;
    } catch {
      return;
    }
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return;
    const flow = raw as Record<string, unknown>;
    if (flow.version !== 2 || typeof flow.id !== 'string' || typeof flow.name !== 'string' ||
        !Array.isArray(flow.steps)) return;
    total += 1;
    if (flows.length >= limit) return;
    flows.push({
      path,
      ...(directory === undefined ? {} : { directory }),
      id: flow.id,
      name: flow.name,
      steps: flow.steps.length,
      modifiedAt: info.mtime.toISOString(),
      source,
    });
  };
  for (const [source, root, nested] of roots) {
    let entries;
    try {
      entries = await readdir(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (nested && entry.isDirectory()) {
        await add(source, join(root, entry.name, 'flow.json'), join(root, entry.name));
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name.endsWith('.values.json') ||
          entry.name.endsWith('.report.json') || entry.name.endsWith('.snapshot.json')) continue;
      await add(source, join(root, entry.name));
    }
  }
  flows.sort((a, b) => Date.parse(b.modifiedAt) - Date.parse(a.modifiedAt));
  return { flows, truncated: total > flows.length };
}

function within(root: string, path: string) {
  const relativePath = relative(root, path);
  return relativePath === '' || (!relativePath.startsWith('..') && !relativePath.includes(`..${sep}`));
}

async function flowPathFor(
  args: Record<string, unknown>,
  options: McpToolOptions,
): Promise<string> {
  const path = optionalString(args.path, 'path');
  const id = optionalString(args.id, 'id');
  if (path !== undefined) {
    const requested = resolve(path);
    let real;
    try {
      real = await realpath(requested);
    } catch {
      throw new Fault('FLOW_NOT_FOUND', `Flow not found: ${requested}`);
    }
    let inside = false;
    for (const root of flowRoots(options)) {
      let realRoot = root;
      try {
        realRoot = await realpath(root);
      } catch {
        // A root that does not exist yet cannot contain this file.
      }
      if (within(realRoot, real)) {
        inside = true;
        break;
      }
    }
    if (!inside) {
      throw new Fault('FLOW_OUTSIDE_STATE',
        'Only flows under ~/.cuekeeper/recordings, ~/.cuekeeper/generated or ~/.cuekeeper/applied can be read');
    }
    if (!real.endsWith('.json') || real.endsWith('.values.json')) {
      throw new Fault('FLOW_INVALID_PATH', 'A flow path must end with .json and cannot be a values sidecar');
    }
    return real;
  }
  if (id === undefined) throw new Fault('MCP_INVALID_ARGUMENT', 'Provide a flow object, path or id');
  const { flows } = await listFlowFiles(options, MAX_LISTED_FLOWS);
  const matches = flows.filter(flow => flow.id === id);
  if (!matches.length) throw new Fault('FLOW_NOT_FOUND', `No flow with id "${id}"`);
  if (matches.length > 1) {
    throw new Fault('AMBIGUOUS_FLOW',
      `More than one flow has id "${id}"; pass a path instead: ${matches.map(flow => flow.path).join(', ')}`);
  }
  return matches[0].path;
}

async function readFlowDocument(
  args: Record<string, unknown>,
  options: McpToolOptions,
): Promise<{ flow: unknown; path?: string }> {
  if (args.flow !== undefined) return { flow: args.flow };
  const path = await flowPathFor(args, options);
  const info = await stat(path);
  if (info.size > MAX_FLOW_BYTES) {
    throw new Fault('FLOW_TOO_LARGE', `Flow is larger than ${MAX_FLOW_BYTES} bytes`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path, 'utf8'));
  } catch {
    throw new Fault('FLOW_INVALID_JSON', `Invalid JSON in ${path}`);
  }
  return { flow: raw, path };
}

function flowSummary(flow: FlowV2) {
  return {
    id: flow.id,
    name: flow.name,
    steps: flow.steps.length,
    hash: hashFlowV2(flow),
    inputs: flow.inputs ?? [],
    pointClicks: pointTargetSteps(flow).length,
    confirmedPointClicks: confirmedPointSteps(flow).length,
    menuSelections: menuSelectSteps(flow).length,
    screenHovers: screenHoverSteps(flow).length,
    windowFallbackSteps: windowFallbackSteps(flow).length,
  };
}

async function writeFlow(
  flow: FlowV2,
  requestedName: string | undefined,
  options: McpToolOptions,
): Promise<{ path: string; directory: string }> {
  const root = generatedRoot(options);
  const requested = requestedName === undefined ? flow.id : basename(requestedName);
  const base = requested.replace(/\.flow\.json$|\.json$/, '');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/.test(base)) {
    throw new Fault('FLOW_INVALID_FILENAME',
      'fileName must be a plain name using letters, digits, dot, underscore or hyphen');
  }
  await mkdir(root, { recursive: true, mode: 0o700 });
  const text = `${JSON.stringify(flow, null, 2)}\n`;
  for (let index = 1; index <= 100; index += 1) {
    const directory = join(root, index === 1 ? base : `${base}-${index}`);
    try {
      await mkdir(directory, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw error;
    }
    const path = join(directory, 'flow.json');
    try {
      await writeNew(path, text);
      return { path, directory };
    } catch (error) {
      await rm(directory, { recursive: true, force: true });
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw error;
    }
  }
  throw new Fault('FLOW_WRITE_FAILED', `Could not find a free flow directory under ${root}`);
}

function describeError(error: unknown) {
  if (error instanceof Fault) return { code: error.code, message: error.message };
  return {
    code: 'FLOW_INVALID',
    message: error instanceof Error ? error.message : String(error),
  };
}

/** Execute one allowlisted MCP tool. */
export async function callMcpTool(
  name: string,
  input: unknown,
  options: McpToolOptions = {},
): Promise<unknown> {
  const args = input === undefined ? {} : asObject(input);
  switch (name) {
    case 'cuekeeper_guide':
      return { guide: flowGuide, tools: MCP_TOOLS.map(tool => tool.name) };
    case 'cuekeeper_list_apps':
      return { apps: await installedApps(options) };
    case 'cuekeeper_list_windows': {
      const app = optionalString(args.app, 'app');
      const windows = await discoverWindows(options);
      const filtered = app === undefined ? windows : windows.filter(window => window.app === app);
      return { windows: filtered, truncated: windows.length >= MAX_LISTED_WINDOWS };
    }
    case 'cuekeeper_inspect_window':
      return inspectWindow(args, options);
    case 'cuekeeper_list_flows': {
      const limit = optionalInteger(args.limit, 'limit', 1, MAX_LISTED_FLOWS, 100);
      const listed = await listFlowFiles(options, limit);
      return { ...listed, stateRoot: stateRoot(options) };
    }
    case 'cuekeeper_get_flow': {
      const { flow, path } = await readFlowDocument(args, options);
      const parsed = parseFlowV2(flow);
      return { path, flow: parsed, ...flowSummary(parsed) };
    }
    case 'cuekeeper_create_flow': {
      if (args.flow === undefined) throw new Fault('MCP_INVALID_ARGUMENT', 'create_flow needs flow');
      const parsed = parseFlowV2(args.flow);
      const written = await writeFlow(parsed, optionalString(args.fileName, 'fileName'), options);
      return { ...written, ...flowSummary(parsed) };
    }
    case 'cuekeeper_validate_flow': {
      try {
        const { flow, path } = await readFlowDocument(args, options);
        const parsed = parseFlowV2(flow);
        return { valid: true, ...(path === undefined ? {} : { path }), ...flowSummary(parsed) };
      } catch (error) {
        return { valid: false, ...describeError(error) };
      }
    }
    case 'cuekeeper_dry_run_flow': {
      try {
        const { flow, path } = await readFlowDocument(args, options);
        const parsed = parseFlowV2(flow);
        const report = dryRunFlowV2(parsed);
        return {
          valid: true,
          ...(path === undefined ? {} : { path }),
          ...flowSummary(parsed),
          status: report.status,
          entries: report.entries.map(entry => ({
            id: entry.id,
            kind: entry.kind,
            status: entry.status,
            ...(entry.code === undefined ? {} : { code: entry.code }),
            ...(entry.message === undefined ? {} : { message: entry.message }),
          })),
        };
      } catch (error) {
        return { valid: false, ...describeError(error) };
      }
    }
    default:
      throw new Fault('MCP_UNKNOWN_TOOL', `Unknown CueKeeper tool: ${name}`);
  }
}
