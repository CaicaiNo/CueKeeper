import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { formatDoctor } from '../../dist/doctor.js';
import { swiftDriverProtocol, swiftDriverVersion } from '../../dist/driver-client.js';
import { productEnv, runCli, startServer, tempRoot, writeExecutable } from './support.mjs';

// The first launch of a source checkout: an empty library, a first-run guide
// served by the workbench, and doctor --json describing a ready fake machine.
// No permission prompt is opened and no recorder process is started.

test('doctor --json reports a ready fake environment with the documented fields', t => {
  const root = tempRoot(t, 'doctor');
  const recorder = join(root, 'cuekeeper-capture');
  writeExecutable(recorder, `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--permissions')) {
  console.log(JSON.stringify({ accessibility: true, inputMonitoring: false, screenRecording: true }));
  process.exit(0);
}
if (args.includes('--driver-version')) {
  console.log(JSON.stringify({ version: ${JSON.stringify(swiftDriverVersion)}, protocol: ${swiftDriverProtocol} }));
  process.exit(0);
}
process.exit(1);
`);

  const result = runCli(['doctor', '--json'], {
    env: productEnv(root, { CUEKEEPER_RECORDER: recorder }),
  });
  assert.equal(result.code, 0, result.stderr || result.stdout);
  assert.equal(result.json.ok, true);
  const report = result.json.data;

  // The stable machine contract: a caller can branch on these fields without
  // reading the human form.
  for (const key of ['ok', 'version', 'platform', 'arch', 'node', 'host', 'root', 'checks', 'nextSteps']) {
    assert.ok(Object.hasOwn(report, key), `doctor report has ${key}`);
  }
  assert.equal(report.ok, true);
  assert.equal(report.platform, 'darwin');
  assert.equal(report.arch, process.arch);
  assert.match(report.node, /^\d+\.\d+\.\d+/);
  assert.ok(Array.isArray(report.checks) && report.checks.length > 0);
  for (const check of report.checks) {
    assert.equal(typeof check.id, 'string');
    assert.equal(typeof check.label, 'string');
    assert.ok(['pass', 'fail', 'warn', 'skip'].includes(check.status));
    assert.equal(typeof check.detail, 'string');
  }
  const byId = new Map(report.checks.map(check => [check.id, check]));
  for (const id of ['platform', 'runtime', 'install', 'recorder', 'driver', 'accessibility']) {
    assert.equal(byId.get(id)?.status, 'pass', `${id} passes`);
  }
  // Input Monitoring is not part of this product and must not be requested.
  assert.equal(byId.has('input-monitoring'), false);
  assert.deepEqual(report.permissions, {
    accessibility: true, inputMonitoring: false, screenRecording: true,
  });
  assert.deepEqual(report.nextSteps, []);
  assert.match(formatDoctor(report), /Result: ready/);
});

test('a fresh workbench starts empty and serves the first-run guide', async t => {
  const root = tempRoot(t, 'first-run');
  const server = await startServer(t, { root });

  const page = await fetch(server.url);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /id="guide-button"/);
  assert.match(html, /id="guide-dialog"/);
  // The guide content is a module the page imports; it is served locally and
  // needs no network.
  const guide = await fetch(`${server.url}/guide.js`);
  assert.equal(guide.status, 200);
  assert.match(await guide.text(), /export function createGuide/);

  const state = await server.post('state');
  assert.equal(state.session, undefined, 'a fresh workbench has no open session');
  assert.deepEqual(state.library.custom, [], 'the custom library is empty');
  assert.ok(state.library.builtin.length > 0, 'built-in behaviors still ship with the product');
  assert.equal(state.allowLive, true);

  // The guide's health row is a fixed blocked state here, not a real TCC read.
  const health = await server.get('record/health');
  assert.equal(health.ok, false);
  assert.equal(health.blocking[0].id, 'accessibility');
  assert.match(health.nextSteps.join(' '), /System Settings/);

  // The static workbench assets all resolve next to the built server.
  for (const path of ['/app.js', '/model.js', '/guide.js', '/record.js']) {
    const asset = await fetch(`${server.url}${path}`);
    assert.equal(asset.status, 200, path);
  }
});

test('doctor exits non-zero and names the settings pane when accessibility is missing', t => {
  const root = tempRoot(t, 'doctor-blocked');
  const recorder = join(root, 'cuekeeper-capture');
  writeExecutable(recorder, `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--permissions')) {
  console.log(JSON.stringify({ accessibility: false, screenRecording: false }));
  process.exit(0);
}
if (args.includes('--driver-version')) {
  console.log(JSON.stringify({ version: ${JSON.stringify(swiftDriverVersion)}, protocol: ${swiftDriverProtocol} }));
  process.exit(0);
}
process.exit(1);
`);

  const result = runCli(['doctor', '--json'], {
    env: productEnv(root, { CUEKEEPER_RECORDER: recorder }),
  });
  assert.equal(result.code, 1);
  assert.equal(result.json.ok, false);
  const accessibility = result.json.data.checks.find(check => check.id === 'accessibility');
  assert.equal(accessibility.status, 'fail');
  assert.match(result.json.data.nextSteps.join('\n'), /x-apple\.systempreferences:.*Privacy_Accessibility/);
  assert.match(formatDoctor(result.json.data), /Result: 1 check failed/);
});

test('--version and flow validate work through the built CLI entry point', t => {
  const root = tempRoot(t, 'smoke');
  const env = productEnv(root);
  const version = runCli(['--version', '--json'], { env });
  assert.equal(version.code, 0, version.stderr);
  assert.equal(version.json.ok, true);
  // A source checkout reads a fallback version; the shape and the human line
  // are what a packaged release must also satisfy.
  assert.match(version.json.data.version, /^\d+\.\d+\.\d+/);
  assert.match(version.stdout.trim().split('\n').at(-1), /"version":"\d+\.\d+\.\d+"/);

  const validate = runCli(['flow', 'validate', 'examples/textedit.flow.json', '--json'], { env });
  assert.equal(validate.code, 0, validate.stderr);
  assert.deepEqual(validate.json, {
    ok: true,
    data: { flowId: 'textedit-save', actions: 3 },
  });
});
