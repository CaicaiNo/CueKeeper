import type { Desktop } from './desktop.js';
import { Fault, flatten } from './locator.js';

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
  const trusted = /security|authoriz|coreservices|installer|安装|授权|认证/i;
  for (const window of ordered) {
    const owner = byPid.get(window.pid ?? window.processInstance ?? -1);
    const label = `${owner?.bundleId ?? ''} ${owner?.name ?? ''} ${window.title}`;
    if (!trusted.test(label)) continue;
    let snapshot;
    try {
      snapshot = await desktop.snapshotWindow(window.id);
    } catch {
      continue;
    }
    const secure = flatten(snapshot.tree).find(entry => entry.node.ref &&
      (entry.node.secure || /secure|password/i.test(entry.node.role)));
    if (secure?.node.ref) return { window: { id: window.id, title: window.title }, snapshot, ref: secure.node.ref };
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
  const trusted = /security|authoriz|coreservices|installer|安装|授权|认证/i;
  const labels = /^(使用密码|输入密码|使用密码…|use password|enter password|password)(…|\.\.\.)?$/i;
  for (const window of windows) {
    const owner = byPid.get(window.pid ?? window.processInstance ?? -1);
    const label = `${owner?.bundleId ?? ''} ${owner?.name ?? ''} ${window.title}`;
    if (!trusted.test(label)) continue;
    let snapshot;
    try {
      snapshot = await desktop.snapshotWindow(window.id);
    } catch {
      continue;
    }
    const button = flatten(snapshot.tree).find(entry => entry.node.ref &&
      entry.node.role.toLowerCase() === 'button' &&
      labels.test((entry.node.name ?? '').trim()));
    if (!button?.node.ref) continue;
    await desktop.click(button.node.ref);
    return true;
  }
  return false;
}

/**
 * Press the authorization sheet's own confirm button. Return submits the
 * default button on most sheets, but Installer's sheet does not always make
 * 同意 the default; after the password is set, an explicit click is the
 * recorded operator action. The password itself never enters this path.
 */
export async function confirmSecureDialog(desktop: Desktop): Promise<boolean> {
  const dialog = await findSecureDialog(desktop);
  if (!dialog) return false;
  const button = flatten(dialog.snapshot.tree).find(entry => entry.node.ref &&
    entry.node.role.toLowerCase() === 'button' &&
    /^(同意|好|继续|安装|ok|authorize|allow|允许)$/i.test((entry.node.name ?? '').trim()));
  if (!button?.node.ref) return false;
  await desktop.click(button.node.ref);
  return true;
}

export async function submitSecurePassword(desktop: Desktop, password: string): Promise<void> {
  const dialog = await findSecureDialog(desktop);
  if (!dialog) {
    throw new Fault('SECURE_INPUT_FAILED',
      'No supported authorization dialog exposed a secure field; the password was not typed', true);
  }
  await desktop.setValue(dialog.ref, password);
  await desktop.press('return', dialog.snapshot);
}
