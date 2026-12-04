import { setTimeout as sleep } from 'node:timers/promises';
import type { Desktop } from './desktop.js';
import { Fault, flatten } from '@cuekeeper/shared/locator';

/**
 * Fill a system authorization dialog from a credential already stored in the
 * login keychain. Only a SecurityAgent/Installer/authorization window is
 * eligible; an unrelated focused password field is never written to.
 *
 * AX set-value is used because macOS blocks physical keyboard injection into
 * secure fields. The value travels over the driver's stdin, never argv.
 */
interface SecureDialog {
  window: { id: string; title: string };
  snapshot: Awaited<ReturnType<Desktop['snapshotWindow']>>;
  ref: string;
}

/**
 * The trusted authorization dialog with a secure field, if one is visible.
 * Installer's in-window sheet may not turn on the global secure-input flag, so
 * automatic checkpoints must be able to see it directly.
 */
export async function findSecureDialog(desktop: Desktop): Promise<SecureDialog | undefined> {
  const [apps, windows] = await Promise.all([desktop.listApps(), desktop.listAllWindows()]);
  const byPid = new Map(apps.filter(app => app.bundleId).map(app => [app.pid, app]));
  const ordered = [
    ...windows.filter(window => window.isFocused === true),
    ...windows.filter(window => window.isFocused !== true),
  ];
  // SecurityAgent owns the authorization sheet; System Settings' privacy pane
  // also says "security" but is not a dialog and is expensive to read.
  const trusted = /securityagent|authoriz|coreservices|installer|安装|授权|认证/i;
  const context = /安装|授权|认证|installer|authoriz/i;
  for (const window of ordered) {
    const owner = byPid.get(window.pid ?? window.processInstance ?? -1);
    const ownerLabel = `${owner?.bundleId ?? ''} ${owner?.name ?? ''} ${window.appName ?? ''}`;
    const label = `${ownerLabel} ${window.title}`;
    const trustedLabel = trusted.test(ownerLabel);
    // Only a focused window is worth reading when its bundle-id label is not
    // trusted. Reading every background window here made one poll walk dozens
    // of trees and stretched the checkpoint to tens of seconds.
    if (!trustedLabel && window.isFocused !== true) continue;
    let snapshot;
    try {
      snapshot = await desktop.snapshotWindow(window.id);
    } catch {
      continue;
    }
    // The app inventory can miss a launchd-owned SecurityAgent process. A
    // focused window whose own text says it is installing/authorizing is the
    // same dialog; do not require the bundle-id mapping in that case.
    const contextual = window.isFocused === true &&
      flatten(snapshot.tree).some(entry => context.test(entry.node.name ?? ''));
    if (!trustedLabel && !contextual) continue;
    const secure = flatten(snapshot.tree).find(entry => entry.node.ref &&
      (entry.node.secure || /secure|password/i.test(entry.node.role)));
    if (secure?.node.ref) return { window: { id: window.id, title: window.title }, snapshot, ref: secure.node.ref };
  }
  return undefined;
}

/**
 * A trusted authorization surface even when it has no secure text field yet.
 * macOS shows the Touch ID / "使用密码…" stage before the password field; a
 * recorded cancel button lives on this stage and must still be clickable.
 */
export async function findAuthorizationWindow(
  desktop: Desktop,
): Promise<{ window: { id: string; title: string }; snapshot: Awaited<ReturnType<Desktop['snapshotWindow']>> } | undefined> {
  const [apps, windows] = await Promise.all([desktop.listApps(), desktop.listAllWindows()]);
  const byPid = new Map(apps.filter(app => app.bundleId).map(app => [app.pid, app]));
  const ordered = [
    ...windows.filter(window => window.isFocused === true),
    ...windows.filter(window => window.isFocused !== true),
  ];
  // This path is for the Touch ID / "使用密码…" surface, which belongs to
  // SecurityAgent, not to the Installer window that asked for authorization.
  const trusted = /securityagent|authoriz|coreservices/i;
  const context = /授权|认证|authoriz/i;
  for (const window of ordered) {
    const owner = byPid.get(window.pid ?? window.processInstance ?? -1);
    const ownerLabel = `${owner?.bundleId ?? ''} ${owner?.name ?? ''} ${window.appName ?? ''}`;
    const trustedLabel = trusted.test(ownerLabel);
    if (!trustedLabel && window.isFocused !== true) continue;
    let snapshot;
    try {
      snapshot = await desktop.snapshotWindow(window.id);
    } catch {
      continue;
    }
    const contextual = window.isFocused === true &&
      flatten(snapshot.tree).some(entry => context.test(entry.node.name ?? ''));
    if (!trustedLabel && !contextual) continue;
    return { window: { id: window.id, title: window.title }, snapshot };
  }
  return undefined;
}

export async function secureDialogVisible(desktop: Desktop): Promise<boolean> {
  return (await findSecureDialog(desktop)) !== undefined;
}

/**
 * macOS shows Touch ID first and hides the password field behind a
 * "使用密码" button. Clicking it is not secret input; it only reveals the
 * secure field the automatic checkpoint then fills. Only trusted
 * authorization windows are eligible.
 */
export async function revealPasswordPrompt(desktop: Desktop): Promise<boolean> {
  const windows = await desktop.listAllWindows();
  const apps = await desktop.listApps();
  const byPid = new Map(apps.filter(app => app.bundleId).map(app => [app.pid, app]));
  const trusted = /securityagent|authoriz|coreservices|installer|安装|授权|认证/i;
  const context = /安装|授权|认证|installer|authoriz/i;
  const labels = /^(使用密码|输入密码|使用密码…|use password|enter password|password)(…|\.\.\.)?$/i;
  const ordered = [
    ...windows.filter(window => window.isFocused === true),
    ...windows.filter(window => window.isFocused !== true),
  ];
  for (const window of ordered) {
    const owner = byPid.get(window.pid ?? window.processInstance ?? -1);
    const ownerLabel = `${owner?.bundleId ?? ''} ${owner?.name ?? ''} ${window.appName ?? ''}`;
    const label = `${ownerLabel} ${window.title}`;
    const trustedLabel = trusted.test(ownerLabel);
    if (!trustedLabel && window.isFocused !== true) continue;
    let snapshot;
    try {
      snapshot = await desktop.snapshotWindow(window.id);
    } catch {
      continue;
    }
    const contextual = window.isFocused === true &&
      flatten(snapshot.tree).some(entry => context.test(entry.node.name ?? ''));
    if (!trustedLabel && !contextual) continue;
    const button = flatten(snapshot.tree).find(entry =>
      entry.node.role.toLowerCase() === 'button' &&
      labels.test((entry.node.name ?? '').trim()));
    if (!button) continue;
    if (button.node.ref) {
      try {
        await desktop.click(button.node.ref);
        return true;
      } catch {
        // Fall through to the button's own visible centre.
      }
    }
    if (button.node.bounds) {
      const point: [number, number] = [
        Math.round(button.node.bounds.x + button.node.bounds.width / 2),
        Math.round(button.node.bounds.y + button.node.bounds.height / 2),
      ];
      await desktop.clickScreen(point).catch(() => undefined);
      return true;
    }
  }
  return false;
}

/**
 * Press the authorization sheet's own confirm button. Return submits the
 * default button on most sheets, but Installer's sheet does not always make
 * 同意 the default; after the password is set, an explicit click is the
 * recorded operator action. The password itself never enters this path.
 */
const confirmLabels = /^(同意|好|继续|安装|安装软件|ok|authorize|allow|允许)$/i;

function confirmButton(tree: Awaited<ReturnType<Desktop['snapshotWindow']>>['tree']) {
  return flatten(tree).find(entry =>
    entry.node.role.toLowerCase() === 'button' &&
    confirmLabels.test((entry.node.name ?? '').trim()));
}

async function clickConfirm(desktop: Desktop, button: NonNullable<ReturnType<typeof confirmButton>>): Promise<boolean> {
  if (button.node.ref) {
    try {
      await desktop.click(button.node.ref);
      return true;
    } catch {
      // Fall through to the visible centre.
    }
  }
  if (!button.node.bounds) return false;
  const point: [number, number] = [
    Math.round(button.node.bounds.x + button.node.bounds.width / 2),
    Math.round(button.node.bounds.y + button.node.bounds.height / 2),
  ];
  await desktop.clickScreen(point).catch(() => undefined);
  return true;
}

export async function confirmSecureDialog(desktop: Desktop): Promise<boolean> {
  const dialog = await findSecureDialog(desktop);
  if (dialog) {
    const button = confirmButton(dialog.snapshot.tree);
    return button ? clickConfirm(desktop, button) : false;
  }
  // After the password field disappears, the secure-field scan no longer
  // names a dialog. The confirmation button itself is still a trusted/focused
  // window control; click it directly rather than relying on Return.
  const [apps, windows] = await Promise.all([desktop.listApps(), desktop.listAllWindows()]);
  const byPid = new Map(apps.filter(app => app.bundleId).map(app => [app.pid, app]));
  const trusted = /security|authoriz|coreservices|installer|安装|授权|认证/i;
  const context = /安装|授权|认证|installer|authoriz/i;
  const ordered = [
    ...windows.filter(window => window.isFocused === true),
    ...windows.filter(window => window.isFocused !== true),
  ];
  for (const window of ordered) {
    const owner = byPid.get(window.pid ?? window.processInstance ?? -1);
    const ownerLabel = `${owner?.bundleId ?? ''} ${owner?.name ?? ''} ${window.appName ?? ''}`;
    const label = `${ownerLabel} ${window.title}`;
    const trustedLabel = trusted.test(ownerLabel);
    if (!trustedLabel && window.isFocused !== true) continue;
    let snapshot;
    try {
      snapshot = await desktop.snapshotWindow(window.id);
    } catch {
      continue;
    }
    const contextual = window.isFocused === true &&
      flatten(snapshot.tree).some(entry => context.test(entry.node.name ?? ''));
    if (!trustedLabel && !contextual) continue;
    const button = confirmButton(snapshot.tree);
    if (button) return clickConfirm(desktop, button);
  }
  return false;
}

export async function submitSecurePassword(desktop: Desktop, password: string): Promise<void> {
  let dialog = await findSecureDialog(desktop);
  if (!dialog) {
    throw new Fault('SECURE_INPUT_FAILED',
      'No supported authorization dialog exposed a secure field; the password was not typed', true);
  }
  await desktop.focus(dialog.ref).catch(() => undefined);
  await desktop.setValue(dialog.ref, password);
  await desktop.press('return', dialog.snapshot);
  // Return may not be the sheet's default, and manual keys can race the AX
  // value. Re-read, overwrite the field once more, then click the explicit
  // confirm button (好/同意/继续). The password itself never goes to argv.
  await sleep(150);
  dialog = await findSecureDialog(desktop);
  if (!dialog) return;
  await desktop.focus(dialog.ref).catch(() => undefined);
  await desktop.setValue(dialog.ref, password);
  // The secure field commits asynchronously; pressing the submit button in the
  // same instant can leave it disabled, so give the field a beat first.
  await sleep(250);
  const button = confirmButton(dialog.snapshot.tree);
  if (button) await clickConfirm(desktop, button);
  // SecurityAgent can report a successful AXPress on 安装软件 without invoking
  // it. If the sheet is still visible, press the button's physical centre once.
  await sleep(400);
  const remaining = await findSecureDialog(desktop);
  if (!remaining) return;
  const again = confirmButton(remaining.snapshot.tree);
  if (again?.node.bounds) {
    const point: [number, number] = [
      Math.round(again.node.bounds.x + again.node.bounds.width / 2),
      Math.round(again.node.bounds.y + again.node.bounds.height / 2),
    ];
    await desktop.clickScreen(point).catch(() => undefined);
  }
}
