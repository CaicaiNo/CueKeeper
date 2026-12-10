// Shared fixtures for the offline product end-to-end suite. Every test gets a
// private home, state and desktop-driver directory, so nothing reads or writes
// the operator's real ~/.cuekeeper, and no test touches the real desktop.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startWorkbench } from '../../dist/workbench.js';

export const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
export const cliPath = join(repoRoot, 'client', 'dist', 'cli.js');

/** A temp root with the private directories every product path expects. */
export function tempRoot(t, label) {
  const root = mkdtempSync(join(tmpdir(), `cuekeeper-product-${label}-`));
  mkdirSync(join(root, 'home'), { recursive: true });
  mkdirSync(join(root, 'state'), { recursive: true });
  mkdirSync(join(root, 'workdir'), { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

/**
 * A hermetic environment for a spawned CLI. HOME, the run lock directory and
 * the desktop work root all live under the test root; inherited CueKeeper
 * configuration is dropped so a developer's machine cannot change the result.
 */
export function productEnv(root, extra = {}) {
  const env = { ...process.env };
  for (const key of [
    'CUEKEEPER_TEST_DRIVER', 'CUEKEEPER_APP_IDENTITY', 'CUEKEEPER_RECORDER',
    'CUEKEEPER_MCP_CONFIG', 'CUEKEEPER_IME', 'CUEKEEPER_IME_TARGET',
    'CUEKEEPER_SECRET_TOKEN', 'CUEKEEPER_APP_PATH',
  ]) delete env[key];
  return {
    ...env,
    HOME: join(root, 'home'),
    CUEKEEPER_STATE_DIR: join(root, 'state'),
    CUEKEEPER_WORKDIR: join(root, 'workdir'),
    CUEKEEPER_NO_INDICATOR: '1',
    ...extra,
  };
}

/** Run the built CLI and parse its last stdout line as the --json envelope. */
export function runCli(args, { env, timeout = 30_000, input } = {}) {
  const result = spawnSync(process.execPath, [cliPath, ...args], {
    cwd: repoRoot, encoding: 'utf8', timeout, env,
    ...(input === undefined ? {} : { input }),
  });
  if (result.error) throw result.error;
  const lines = String(result.stdout ?? '').trim().split('\n').filter(Boolean);
  let json;
  try {
    json = lines.length ? JSON.parse(lines.at(-1)) : undefined;
  } catch {
    json = undefined;
  }
  return { code: result.status, stdout: String(result.stdout ?? ''), stderr: String(result.stderr ?? ''), json };
}

/** A file whose positive fixture assertions can observe it was never rewritten. */
export function digest(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/**
 * A fake unified desktop driver for TextEdit. It speaks the JSON driver
 * protocol the fixture adapter wraps, keeps the typed value in a file and
 * returns it for an assertion read. It never opens a window or asks macOS for
 * anything.
 */
export function fakeTextEditDriver(root, { windowTitle = 'Cuekeeper-M1.txt', initialText = '' } = {}) {
  const directory = join(root, 'driver');
  mkdirSync(directory, { recursive: true });
  const log = join(directory, 'calls.jsonl');
  const state = join(directory, 'text.txt');
  const path = join(directory, 'fake-textedit');
  writeFileSync(state, initialText);
  writeFileSync(path, `#!/usr/bin/env node
const fs = require('node:fs');
const [command, ...args] = process.argv.slice(2);
let input = '';
try { input = fs.readFileSync(0, 'utf8'); } catch {}
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ command, args, input }) + '\\n');
const statePath = ${JSON.stringify(state)};
let text = fs.existsSync(statePath) ? fs.readFileSync(statePath, 'utf8') : '';
const window = {
  id: 'w-textedit', title: ${JSON.stringify(windowTitle)}, pid: 501, process_instance: 501,
  bounds: { x: 100, y: 100, width: 640, height: 420 }, is_focused: true, minimized: false,
};
const snapshot = {
  complete: true,
  window: { id: window.id, title: window.title },
  tree: {
    role: 'window', name: window.title, bounds: window.bounds, states: [], children: [{
      role: 'scrollarea', states: [], children: [{
        role: 'textfield', name: '', ref_id: '@te:e1', value: text, states: ['focused'],
        bounds: { x: 112, y: 130, width: 615, height: 378 }, children: [],
      }],
    }],
  },
};
let data;
if (command === 'version') data = { version: '1.3.1' };
else if (command === 'list-windows') data = [window];
else if (command === 'list-apps') {
  data = { apps: [{ pid: 501, bundle_id: 'com.apple.TextEdit', name: 'TextEdit' }], complete: true };
} else if (command === 'snapshot') data = snapshot;
else if (command === 'get') data = { value: text };
else if (command === 'is') data = { applicable: true, result: true };
else if (command === 'type') {
  fs.writeFileSync(statePath, input);
  data = { disposition: { delivery: 'delivered_verified' } };
} else if (command === 'shutdown') data = { shutdown: true };
else data = { disposition: { delivery: 'delivered_verified' }, focused: window };
console.log(JSON.stringify({ version: '2.6', command, ok: true, data }));
if (command === 'shutdown') process.exit(0);
`, { mode: 0o700 });

  return {
    path, log, state,
    calls() {
      if (!existsSync(log)) return [];
      return readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    },
    text() {
      return existsSync(state) ? readFileSync(state, 'utf8') : '';
    },
  };
}

/** Start a workbench on a random loopback port with its own state roots. */
export async function startServer(t, { root, directory, allowLive = true } = {}) {
  const previousHome = process.env.HOME;
  const previousWorkdir = process.env.CUEKEEPER_WORKDIR;
  const previousState = process.env.CUEKEEPER_STATE_DIR;
  process.env.HOME = join(root, 'home');
  process.env.CUEKEEPER_WORKDIR = join(root, 'workdir');
  process.env.CUEKEEPER_STATE_DIR = join(root, 'state');
  const cancellation = new AbortController();
  const started = await startWorkbench({
    ...(directory === undefined ? {} : { directory }),
    port: 0,
    allowLive,
    allowShell: false,
    allowSudo: false,
    library: join(root, 'library'),
    applied: join(root, 'applied'),
    templates: join(root, 'templates'),
    exportsRoot: join(root, 'exports'),
    agentConfigPath: join(root, 'agent.json'),
    // The guide's health probe is a fixed blocked state: no recorder binary is
    // looked for and no TCC state is read.
    recordHealth: async () => ({
      ok: false,
      blocking: [{
        id: 'accessibility', label: 'accessibility', status: 'fail',
        detail: 'not granted for the recorder',
      }],
      nextSteps: ['Open System Settings → Privacy & Security and enable CueKeeper.'],
    }),
    openSettings() {},
    revealRecorder() {},
    copyRecorderPath() {},
    requestRecorderPermissions() {},
    signal: cancellation.signal,
  });
  t.after(async () => {
    cancellation.abort();
    await started.closed;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousWorkdir === undefined) delete process.env.CUEKEEPER_WORKDIR;
    else process.env.CUEKEEPER_WORKDIR = previousWorkdir;
    if (previousState === undefined) delete process.env.CUEKEEPER_STATE_DIR;
    else process.env.CUEKEEPER_STATE_DIR = previousState;
  });

  const url = started.url;
  const headers = { origin: url, 'content-type': 'application/json', 'x-cuekeeper-workbench': '1' };
  async function post(route, payload = {}, expected = 200) {
    const response = await fetch(`${url}/api/${route}`, {
      method: 'POST', headers, body: JSON.stringify(payload),
    });
    const body = await response.json();
    if (response.status !== expected) {
      throw new Error(`POST /api/${route} answered ${response.status}: ${JSON.stringify(body)}`);
    }
    return body;
  }
  async function get(route) {
    const response = await fetch(`${url}/api/${route}`, {
      headers: { 'x-cuekeeper-workbench': '1' },
    });
    const body = await response.json();
    if (response.status !== 200) {
      throw new Error(`GET /api/${route} answered ${response.status}: ${JSON.stringify(body)}`);
    }
    return body;
  }
  return { url, post, get };
}

/** Turn a fixture into an executable script. */
export function writeExecutable(path, source) {
  writeFileSync(path, source, { mode: 0o700 });
  chmodSync(path, 0o700);
}
