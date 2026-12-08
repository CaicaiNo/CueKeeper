import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { openSwiftDesktop } from '../dist/desktop-swift.js';

const fixture = fileURLToPath(new URL('./fixtures/fake-swift-driver.mjs', import.meta.url));

async function boot(t) {
  const controller = new AbortController();
  const opened = await openSwiftDesktop({
    binary: process.execPath,
    args: [fixture],
    headed: true,
    signal: controller.signal,
  });
  t.after(() => {
    opened.close();
    controller.abort();
  });
  return opened.desktop;
}

test('the Swift adapter maps windows, snapshots and element actions', async t => {
  const desktop = await boot(t);
  const windows = await desktop.listWindows('com.test');
  assert.deepEqual(windows.map(window => window.id), ['w-1']);
  assert.equal(windows[0].isFocused, true);

  const snapshot = await desktop.snapshot({ app: 'com.test', window: 'Test' });
  assert.equal(snapshot.windowId, 'w-1');
  assert.equal(snapshot.tree.children[0].name, 'OK');
  assert.equal(await desktop.click('@w1:e1'), 'delivered_verified');
  assert.equal(await desktop.press('return', snapshot), 'delivered_verified');
  assert.equal(await desktop.property(snapshot.tree.children[0], 'value'), 'hello');
  assert.equal(await desktop.property(snapshot.tree.children[0], 'visible'), true);
});

test('the Swift adapter proves a coordinate inside its window before clicking', async t => {
  const desktop = await boot(t);
  const snapshot = await desktop.snapshot({ app: 'com.test', window: 'Test' });
  const delivery = await desktop.clickPoint(snapshot, { app: 'com.test', window: 'Test' }, [200, 200]);
  assert.equal(delivery, 'delivered_unverified');
  await assert.rejects(
    desktop.clickPoint(snapshot, { app: 'com.test', window: 'Test' }, [500, 500]),
    error => error.code === 'UNSAFE_POINT',
  );
  await assert.rejects(
    desktop.clickPoint(snapshot, { app: 'com.test', window: 'Test' }, [250, 250]),
    error => error.code === 'TARGET_OBSCURED' && /button OK/.test(error.message),
  );
  // A window whose AX surface cannot answer the obstruction read (a secure
  // system sheet) still accepts the coordinate-proven click.
  assert.equal(
    await desktop.clickPoint(snapshot, { app: 'com.test', window: 'Test' }, [260, 260]),
    'delivered_unverified',
  );
});

test('the Swift adapter reads a window screenshot from the driver temp file', async t => {
  const desktop = await boot(t);
  const args = JSON.parse(Buffer.from(await desktop.screenshotWindow('w-1')).toString());
  assert.equal(args.windowId, 'w-1');
  assert.equal(args.app, undefined);
  assert.match(args.path, /cuekeeper-shot-.*[\\/]window\.png$/);

  const scoped = JSON.parse(Buffer.from(await desktop.screenshot('com.test', 'w-1')).toString());
  assert.equal(scoped.app, 'com.test');
  // Each call owns its directory, and the adapter removes it afterwards.
  assert.notEqual(scoped.path, args.path);
});
