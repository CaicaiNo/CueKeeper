import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { SwiftDriverClient } from '../dist/driver-client.js';

// The Swift driver is a macOS sidecar. It is built by `npm run build:driver`;
// a source checkout that has not built it skips these protocol checks rather
// than failing the whole suite or silently spawning a different binary.
const standalone = fileURLToPath(new URL('../dist/cuekeeper-driver', import.meta.url));
const unified = fileURLToPath(new URL('../dist/cuekeeper-capture', import.meta.url));
const binary = existsSync(unified) ? unified : standalone;
const args = binary === unified ? ['--driver'] : [];
const available = process.platform === 'darwin' && existsSync(binary);

test('the Swift driver speaks the inventory protocol', { skip: !available && 'dist/cuekeeper-driver is not built' }, async t => {
  const client = new SwiftDriverClient(binary, undefined, args);
  t.after(() => client.close());
  await client.start();
  const version = await client.version();
  assert.equal(version.protocol, 1);
  assert.equal(typeof version.version, 'string');

  const displays = await client.listDisplays();
  assert.ok(displays.length >= 1);
  assert.ok(displays[0].bounds.width > 0);

  const apps = await client.listApps();
  assert.ok(Array.isArray(apps));
  for (const app of apps) assert.ok(Number.isSafeInteger(app.pid) && app.pid > 0);

  const windows = await client.listAllWindows();
  assert.ok(Array.isArray(windows));
  for (const window of windows) {
    assert.match(window.id, /^w-[a-zA-Z0-9_.:-]+$/);
    assert.equal(typeof window.title, 'string');
  }
});

test('a driver command timeout is a bounded fault', { skip: !available && 'dist/cuekeeper-driver is not built' }, async t => {
  const client = new SwiftDriverClient(binary, undefined, args);
  t.after(() => client.close());
  await client.start();
  await assert.rejects(client.request('snapshot', { windowId: 'w-1' }, 1), error =>
    error.code === 'COMMAND_TIMEOUT');
});
