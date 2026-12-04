import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  installService, serviceDefinition, serviceStatus, uninstallService,
} from '../dist/server/src/service.js';

function options(home, overrides = {}) {
  return {
    platform: 'darwin', home, uid: 501,
    nodePath: '/opt/homebrew/bin/node',
    cliPath: '/opt/cuekeeper/server/dist/server/src/cli.js',
    configPath: join(home, 'server', 'config.json'),
    dataDir: join(home, 'server', 'data'),
    ...overrides,
  };
}

function recorder() {
  const calls = [];
  const run = async (command, args) => {
    calls.push([command, ...args].join(' '));
    return { code: 0, stdout: '', stderr: '' };
  };
  return { calls, run };
}

test('a launchd definition runs at login and restarts only on a crash', t => {
  const home = mkdtempSync(join(tmpdir(), 'cuekeeper-service-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const def = serviceDefinition(options(home, { configPath: join(home, 'a&b', 'config.json') }));
  assert.equal(def.platform, 'launchd');
  assert.equal(def.path, join(home, 'Library', 'LaunchAgents', 'com.cuekeeper.server.plist'));
  assert.match(def.content, /<key>Label<\/key>\s*<string>com\.cuekeeper\.server<\/string>/);
  assert.match(def.content, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.match(def.content, /<key>SuccessfulExit<\/key>\s*<false\/>/);
  assert.match(def.content, /a&amp;b/);
  assert.match(def.content, /<string>serve<\/string>/);
  assert.match(def.content, /<string>--config<\/string>/);
  assert.match(def.content, /server\.err\.log/);
  assert.deepEqual(def.preInstall.map(spec => spec.argv.slice(0, 2).join(' ')), ['launchctl bootout']);
  assert.equal(def.preInstall[0].optional, true);
  assert.deepEqual(def.install[0].argv, [
    'launchctl', 'bootstrap', 'gui/501', def.path,
  ]);
  assert.deepEqual(def.status[0].argv, ['launchctl', 'print', 'gui/501/com.cuekeeper.server']);
});

test('a systemd definition escapes unit specifiers and quotes each argument', t => {
  const home = mkdtempSync(join(tmpdir(), 'cuekeeper-service-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const def = serviceDefinition(options(home, {
    platform: 'linux', uid: undefined,
    dataDir: join(home, 'data%20'),
  }));
  assert.equal(def.platform, 'systemd');
  assert.equal(def.path, join(home, '.config', 'systemd', 'user', 'cuekeeper-server.service'));
  assert.match(def.content, /ExecStart="\/opt\/homebrew\/bin\/node" /);
  assert.match(def.content, /"--config" "\/.*config\.json"/);
  assert.match(def.content, /data%%20/);
  assert.match(def.content, /Restart=on-failure/);
  assert.deepEqual(def.install.map(spec => spec.argv.join(' ')), [
    'systemctl --user daemon-reload',
    'systemctl --user enable --now cuekeeper-server.service',
    'systemctl --user restart cuekeeper-server.service',
  ]);
});

test('installing writes the definition after booting out the old one', async t => {
  const home = mkdtempSync(join(tmpdir(), 'cuekeeper-service-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { calls, run } = recorder();
  const def = await installService(options(home), { run });
  assert.match(calls[0], /^launchctl bootout /);
  assert.equal(calls[1], `launchctl bootstrap gui/501 ${def.path}`);
  assert.equal(existsSync(def.path), true);
  assert.equal(readFileSync(def.path, 'utf8'), def.content);
  assert.equal(existsSync(join(home, 'server', 'data', 'logs')), true);
});

test('uninstalling stops the service and removes the definition', async t => {
  const home = mkdtempSync(join(tmpdir(), 'cuekeeper-service-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { run } = recorder();
  const def = await installService(options(home), { run });
  const uninstallCalls = [];
  await uninstallService(options(home), {
    run: async (command, args) => { uninstallCalls.push([command, ...args].join(' ')); return { code: 0, stdout: '', stderr: '' }; },
  });
  assert.deepEqual(uninstallCalls, ['launchctl bootout gui/501/com.cuekeeper.server']);
  assert.equal(existsSync(def.path), false);
});

test('status reports installed and active from the platform command', async t => {
  const home = mkdtempSync(join(tmpdir(), 'cuekeeper-service-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  await installService(options(home), { run: recorder().run });
  const running = await serviceStatus(options(home), {
    run: async () => ({ code: 0, stdout: 'state = running\n', stderr: '' }),
  });
  assert.deepEqual(
    { installed: running.installed, active: running.active, detail: running.detail },
    { installed: true, active: true, detail: 'state = running' },
  );
  const stopped = await serviceStatus(options(home), {
    run: async () => ({ code: 113, stdout: '', stderr: 'Could not find service' }),
  });
  assert.equal(stopped.active, false);
});

test('installing fails when the bootstrap command fails', async t => {
  const home = mkdtempSync(join(tmpdir(), 'cuekeeper-service-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  await assert.rejects(
    installService(options(home), {
      sleep: async () => undefined,
      run: async (command, args) => args[0] === 'bootstrap'
        ? { code: 5, stdout: '', stderr: 'Bootstrap failed: 5: Input/output error' }
        : { code: 0, stdout: '', stderr: '' },
    }),
    /Bootstrap failed: 5/,
  );
});

test('installing retries bootstrap while launchd finishes unloading', async t => {
  const home = mkdtempSync(join(tmpdir(), 'cuekeeper-service-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  let bootstraps = 0;
  const def = await installService(options(home), {
    sleep: async () => undefined,
    run: async (command, args) => {
      if (args[0] === 'bootstrap') {
        bootstraps += 1;
        return bootstraps < 3
          ? { code: 5, stdout: '', stderr: 'Bootstrap failed: 5: Input/output error' }
          : { code: 0, stdout: '', stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    },
  });
  assert.equal(bootstraps, 3);
  assert.equal(existsSync(def.path), true);
});

test('only launchd and systemd with a safe label are accepted', () => {
  const home = mkdtempSync(join(tmpdir(), 'cuekeeper-service-'));
  try {
    assert.throws(() => serviceDefinition(options(home, { platform: 'win32' })), /not supported/);
    assert.throws(() => serviceDefinition(options(home, { label: '../evil' })), /label is invalid/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
