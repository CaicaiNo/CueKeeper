import { execFile, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { SwiftDriverClient } from './driver-client.js';
import { Fault, contains, flatten, object, parseSurface } from '@cuekeeper/shared/locator';
import type { Node, Point, Snapshot } from '@cuekeeper/shared/locator';
import type { Delivery, Ensure, Target } from '@cuekeeper/shared/contracts';
import {
  hoverPath, snapshotProperty,
  type ClickOptions, type ClipboardRead, type Desktop, type DisplayInfo, type DragEndpoint,
  type DragOptions, type HitTestPoint, type HoverBounds, type HoverOptions, type RunningApp, type ScrollOptions,
  type SnapshotScope, type WheelOptions, type WindowInfo,
} from './desktop.js';

const hoverStepMs = 40;
const execFileAsync = promisify(execFile);

export interface SwiftDesktopOptions {
  binary: string;
  args?: string[];
  signal: AbortSignal;
  headed: boolean;
}

/** A Desktop backed by the persistent Swift driver. */
export async function openSwiftDesktop(options: SwiftDesktopOptions): Promise<{
  desktop: Desktop;
  close: () => void;
}> {
  const client = new SwiftDriverClient(options.binary, options.signal, options.args ?? ['--driver']);
  await client.start();
  return { desktop: new SwiftDesktop(client), close: () => client.close() };
}

function deliveryOf(data: unknown): Delivery | undefined {
  try {
    const value = object(data).delivery;
    return typeof value === 'string' ? value as Delivery : undefined;
  } catch {
    return undefined;
  }
}

function unsupported(command: string): never {
  throw new Fault('UNSUPPORTED_DRIVER', `The Swift driver does not implement ${command} yet`, true);
}

class SwiftDesktop implements Desktop {
  constructor(private readonly client: SwiftDriverClient) {}

  async snapshot(target: Target, timeoutMs = 3000, windowId?: string): Promise<Snapshot> {
    let id = windowId;
    if (!id) {
      const matches = (await this.client.listWindows(target.app, timeoutMs))
        .filter(window => window.title === target.window);
      if (!matches.length) throw new Fault('WINDOW_NOT_FOUND', 'The requested window title was not found');
      if (matches.length > 1) throw new Fault('AMBIGUOUS_TARGET', 'More than one window matches the flow title');
      id = matches[0].id;
    }
    return this.client.snapshotWindow(id, target.window, timeoutMs);
  }

  async property(node: Node, property: 'text' | 'value' | 'visible' | 'selected', timeoutMs = 3000): Promise<string | boolean | undefined> {
    if (!node.ref) return snapshotProperty(node, property);
    const data = object(await this.client.request('get', { ref: node.ref, property }, timeoutMs));
    if (property === 'visible' || property === 'selected') {
      return data.applicable === true && typeof data.result === 'boolean' ? data.result : undefined;
    }
    return typeof data.value === 'string' ? data.value : undefined;
  }

  async ensure(action: Ensure, timeoutMs: number, _windowId?: string): Promise<string | undefined> {
    const deadline = performance.now() + timeoutMs;
    if (action.kind === 'app_running') {
      const apps = await this.client.listApps();
      if (apps.some(app => app.bundleId === action.app)) return;
      await this.client.request('launch', { app: action.app, activate: false }, timeoutMs);
      return;
    }
    await this.client.request('launch', { app: action.app, activate: true }, timeoutMs).catch(() => undefined);
    while (performance.now() < deadline) {
      const matches = (await this.client.listWindows(action.app))
        .filter(window => window.title === action.window);
      if (matches.length === 1) {
        await this.client.request('focus-window', { windowId: matches[0].id });
        return matches[0].id;
      }
      if (matches.length > 1) {
        throw new Fault('AMBIGUOUS_TARGET', 'More than one window matches the repair target');
      }
      await sleep(100);
    }
    throw new Fault('WINDOW_NOT_FOUND', 'The requested window could not be confirmed before the repair deadline');
  }

  async click(ref: string, options: ClickOptions = {}): Promise<Delivery | undefined> {
    return deliveryOf(await this.client.request('click', {
      ref,
      count: options.count ?? 1,
      button: options.button ?? 'left',
    }));
  }

  async hitTestPoint(snapshot: Snapshot, point: Point): Promise<HitTestPoint | undefined> {
    const value = object(await this.client.request('hit-test', {
      windowId: snapshot.windowId, x: point[0], y: point[1],
    }));
    const hitWindow = value.hitWindow === undefined ? undefined : object(value.hitWindow);
    return {
      inside: value.inside === true,
      ...(typeof value.role === 'string' && value.role ? { role: value.role } : {}),
      ...(typeof value.name === 'string' && value.name ? { name: value.name } : {}),
      ...(typeof hitWindow?.title === 'string' && hitWindow.title
        ? { windowTitle: hitWindow.title } : {}),
    };
  }

  async windowTitle(windowId: string): Promise<string | undefined> {
    const value = object(await this.client.request('window-title', { windowId }));
    return typeof value.title === 'string' && value.title ? value.title : undefined;
  }

  async clickPoint(snapshot: Snapshot, target: Target, point: Point, options: ClickOptions = {}): Promise<Delivery | undefined> {
    await this.requirePoint(snapshot, target, point);
    // A key window can still be covered by another window, a tooltip or a
    // panel: the physical click would go to whatever is on top while the step
    // claimed the bound control. Ask the system which control is under the
    // point and refuse the click before it is sent.
    // A secure system sheet can refuse an AX read of its own window. The
    // coordinate proof above is still the gate there; only a readable window
    // can answer the obstruction question, so an unreadable one is skipped
    // instead of turning every secure click into a block.
    let hit: HitTestPoint | undefined;
    try {
      hit = await this.hitTestPoint(snapshot, point);
    } catch {
      hit = undefined;
    }
    if (hit !== undefined && !hit.inside) {
      const control = [hit.role, hit.name].filter(Boolean).join(' ');
      const where = hit.windowTitle ? ` in window "${hit.windowTitle}"` : ' in another window';
      throw new Fault('TARGET_OBSCURED',
        `The topmost control at ${point[0]},${point[1]} is ${control || 'not in the bound window'}${where}; ` +
        `the bound window "${snapshot.tree.name ?? snapshot.windowId}" is covered, so the click was not sent`);
    }
    return deliveryOf(await this.client.request('point-click', {
      x: point[0], y: point[1],
      count: options.count ?? 1,
      button: options.button ?? 'left',
    }));
  }

  async scroll(ref: string, options: ScrollOptions): Promise<Delivery | undefined> {
    return deliveryOf(await this.client.request('scroll', {
      ref, direction: options.direction, amount: options.amount,
    }));
  }

  async scrollPoint(snapshot: Snapshot, target: Target, point: Point, options: WheelOptions): Promise<Delivery | undefined> {
    await this.requirePoint(snapshot, target, point);
    return deliveryOf(await this.client.request('point-wheel', {
      x: point[0], y: point[1], deltaX: options.deltaX, deltaY: options.deltaY,
    }));
  }

  async hoverAt(snapshot: Snapshot, target: Target, point: Point, options: HoverOptions = {}): Promise<Delivery | undefined> {
    if (!options.readOnly) {
      await this.requirePoint(snapshot, target, point);
      return deliveryOf(await this.client.request('point-move', { x: point[0], y: point[1] }));
    }
    const bounds = options.verifiedBounds ?? await this.hoverWindowBounds(snapshot, target);
    const path = options.travel ? hoverPath(point, bounds) : [point];
    for (const step of path) {
      if (!contains(bounds, step)) {
        throw new Fault('UNSAFE_POINT', `The hover move to ${step.join(',')} leaves the bound window`);
      }
    }
    let delivery: Delivery | undefined;
    for (const [index, step] of path.entries()) {
      delivery = deliveryOf(await this.client.request('point-move', { x: step[0], y: step[1] }));
      if (index < path.length - 1) await sleep(hoverStepMs);
    }
    return delivery;
  }

  async hoverWindowBounds(snapshot: Snapshot, _target: Target): Promise<HoverBounds> {
    const observed = await this.client.snapshotWindow(snapshot.windowId);
    if (observed.windowId !== snapshot.windowId) {
      throw new Fault('WINDOW_CHANGED', 'The hover read answered a different window');
    }
    const focused = await this.client.focusedWindow();
    if (focused?.id !== snapshot.windowId) {
      throw new Fault('HOVER_NOT_FOREGROUND', focused === undefined
        ? 'The driver did not report which window is in front'
        : `The hover window is not in front (${focused.id} is)`);
    }
    const bounds = observed.tree.bounds;
    if (!bounds) throw new Fault('UNSAFE_POINT', 'The hover window has no bounds');
    return bounds;
  }

  async hoverScreen(point: Point, options: { travel?: boolean } = {}): Promise<Delivery | undefined> {
    const displays = await this.client.listDisplays();
    const display = displays.find(candidate => contains(candidate.bounds, point));
    if (!display) throw new Fault('UNSAFE_POINT', `The recorded screen point ${point.join(',')} is not inside one display`);
    const path = options.travel ? hoverPath(point, display.bounds) : [point];
    let delivery: Delivery | undefined;
    for (const [index, step] of path.entries()) {
      if (!contains(display.bounds, step)) throw new Fault('UNSAFE_POINT', 'The hover leaves its display');
      delivery = deliveryOf(await this.client.request('point-move', { x: step[0], y: step[1] }));
      if (index < path.length - 1) await sleep(hoverStepMs);
    }
    return delivery;
  }

  async drag(snapshot: Snapshot, target: Target, from: DragEndpoint, to: DragEndpoint, options: DragOptions): Promise<Delivery | undefined> {
    const start = this.endpointPoint(snapshot, from, 'start');
    const end = this.endpointPoint(snapshot, to, 'destination');
    if (from.point) await this.requirePoint(snapshot, target, start);
    return deliveryOf(await this.client.request('drag', {
      from: { x: start[0], y: start[1] },
      to: { x: end[0], y: end[1] },
      durationMs: options.durationMs,
      button: options.button ?? 'left',
    }));
  }

  async type(ref: string, text: string): Promise<Delivery | undefined> {
    return deliveryOf(await this.client.request('type', { ref, text }));
  }

  async press(combo: string, snapshot: Snapshot): Promise<Delivery | undefined> {
    return deliveryOf(await this.client.request('press', { combo, windowId: snapshot.windowId }));
  }

  async focus(ref: string): Promise<void> {
    await this.client.request('focus', { ref });
  }

  async readClipboard(): Promise<ClipboardRead> {
    try {
      const { stdout } = await execFileAsync('/usr/bin/pbpaste', [], { encoding: 'utf8' });
      return stdout ? { type: 'text', text: stdout } : { type: 'empty' };
    } catch {
      return { type: 'empty' };
    }
  }

  async writeClipboard(text: string): Promise<Delivery | undefined> {
    await new Promise<void>((resolve, reject) => {
      const child = spawn('/usr/bin/pbcopy', [], { stdio: ['pipe', 'ignore', 'pipe'] });
      child.once('error', reject);
      child.once('close', code => code === 0 ? resolve() : reject(new Error(`pbcopy exited ${code}`)));
      child.stdin.end(text);
    });
    return 'delivered_verified';
  }

  listWindows(app: string, timeoutMs = 3000): Promise<WindowInfo[]> {
    return this.client.listWindows(app, timeoutMs);
  }

  listAllWindows(timeoutMs = 3000): Promise<WindowInfo[]> {
    return this.client.listAllWindows(timeoutMs);
  }

  focusedWindow(timeoutMs = 3000): Promise<WindowInfo | undefined> {
    return this.client.focusedWindow(timeoutMs);
  }

  listApps(timeoutMs = 3000): Promise<RunningApp[]> {
    return this.client.listApps(timeoutMs);
  }

  async snapshotWindow(
    windowId: string, title?: string, timeoutMs = 3000,
    options: { scope?: SnapshotScope } = {},
  ): Promise<Snapshot> {
    return this.client.snapshotWindow(windowId, title, timeoutMs, options.scope);
  }

  async snapshotSurface(
    surface: 'menu' | 'menubar',
    options: { app?: string; point?: Point; timeoutMs?: number } = {},
  ): Promise<Snapshot> {
    const timeoutMs = options.timeoutMs ?? 3000;
    const data = object(await this.client.request('snapshot-surface', {
      surface,
      ...(options.app ? { app: options.app } : {}),
      ...(options.point ? { x: options.point[0], y: options.point[1] } : {}),
    }, timeoutMs + 3000));
    return parseSurface(data);
  }

  async clickScreen(point: Point, options: { button?: 'left' | 'right' } = {}): Promise<Delivery | undefined> {
    return deliveryOf(await this.client.request('point-click', {
      x: point[0], y: point[1], button: options.button ?? 'left', count: 1,
    }));
  }

  async typeFocused(text: string, app?: string, options: { selectAll?: boolean } = {}): Promise<void> {
    if (app) await this.client.request('launch', { app, activate: true });
    if (options.selectAll) await this.client.request('press', { combo: 'meta+a' });
    await this.client.request('type-focused', { text });
  }

  async typeSecureFocused(_text: string): Promise<void> {
    return unsupported('typeSecureFocused');
  }

  async setValue(ref: string, text: string): Promise<void> {
    await this.client.request('set-value', { ref, value: text });
  }

  async clickSemantic(ref: string): Promise<Delivery | undefined> {
    return deliveryOf(await this.client.request('semantic-click', { ref }));
  }

  async focusWindow(windowId: string, _timeoutMs?: number): Promise<void> {
    await this.client.request('focus-window', { windowId });
  }

  async moveWindow(windowId: string, x: number, y: number, _timeoutMs?: number): Promise<void> {
    await this.client.request('move-window', { windowId, x: Math.round(x), y: Math.round(y) });
  }

  async screenshotWindow(windowId: string, timeoutMs = 10_000): Promise<Uint8Array> {
    return this.capture(windowId, undefined, timeoutMs);
  }

  async screenshot(app: string, windowId: string, timeoutMs = 10_000): Promise<Uint8Array> {
    return this.capture(windowId, app, timeoutMs);
  }

  /**
   * The driver writes the PNG to a path rather than inlining it. A screenshot
   * can be several megabytes, and the response line stays a small JSON object.
   */
  private async capture(windowId: string, app: string | undefined, timeoutMs: number): Promise<Uint8Array> {
    const directory = await mkdtemp(join(tmpdir(), 'cuekeeper-shot-'));
    const path = join(directory, 'window.png');
    try {
      await this.client.request('screenshot', {
        windowId,
        ...(app ? { app } : {}),
        path,
      }, timeoutMs + 5000);
      try {
        return new Uint8Array(await readFile(path));
      } catch {
        throw new Fault('ASSERTION_CAPTURE_FAILED', 'The window screenshot wrote no readable PNG');
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  async listDisplays(timeoutMs = 5000): Promise<DisplayInfo[]> {
    return this.client.listDisplays(timeoutMs);
  }

  private endpointPoint(snapshot: Snapshot, endpoint: DragEndpoint, label: string): Point {
    if (endpoint.point) return endpoint.point;
    if (!endpoint.ref) throw new Fault('UNSUPPORTED_DRAG', `A drag needs a ${label} element or point`);
    const found = flatten(snapshot.tree).find(entry => entry.node.ref === endpoint.ref);
    const bounds = found?.node.bounds;
    if (!bounds) throw new Fault('UNSAFE_TARGET', `The ${label} control has no bounds`);
    return [Math.round(bounds.x + bounds.width / 2), Math.round(bounds.y + bounds.height / 2)];
  }

  private async requirePoint(snapshot: Snapshot, target: Target, point: Point): Promise<void> {
    await this.client.request('focus-window', { windowId: snapshot.windowId });
    // The window's own bounds are enough to prove the coordinate. A full tree
    // read costs most of a second, and this gate runs before every physical
    // click; the inventory answers the same question in a few milliseconds.
    let current: WindowInfo | undefined;
    try {
      current = (await this.client.listWindows(target.app))
        .find(window => window.id === snapshot.windowId);
    } catch {
      current = undefined;
    }
    if (current === undefined) {
      try {
        current = (await this.client.listAllWindows())
          .find(window => window.id === snapshot.windowId);
      } catch {
        current = undefined;
      }
    }
    if (current === undefined) {
      throw new Fault('WINDOW_NOT_FOUND', 'The bound window is no longer open; nothing was clicked');
    }
    // Older drivers may not report window bounds in the inventory. The step's
    // own snapshot still proves the coordinate then; the driver clips input to
    // a real window either way.
    const bounds = current.bounds ?? snapshot.tree.bounds;
    if (!bounds || !contains(bounds, point)) {
      throw new Fault('UNSAFE_POINT', 'The coordinate is outside the selected window');
    }
  }
}
