import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import test from 'node:test';
import { assertCheck, compileDraft } from '../../workbench/model.js';
import {
  digest, fakeTextEditDriver, productEnv, repoRoot, runCli, startServer, tempRoot,
} from './support.mjs';

// The product main line, offline: import the shipped TextEdit recording, edit
// its input and add an assertion in the workbench, save a copy, validate and
// dry-run it, replay it through a fake desktop, then pack and read the report.
// The real desktop is never read, clicked or typed into.

const expectedText = 'Cuekeeper M1 E2E';
const windowTitle = 'Cuekeeper-M1.txt';

function fixture(t) {
  const root = tempRoot(t, 'workflow');
  const runDirectory = join(root, 'run');
  mkdirSync(runDirectory, { recursive: true });
  copyFileSync(join(repoRoot, 'examples', 'textedit.flow.json'), join(runDirectory, 'flow.json'));
  copyFileSync(join(repoRoot, 'examples', 'textedit.snapshot.json'), join(runDirectory, 'snapshot.json'));
  return { root, runDirectory };
}

/** The edited draft the page would POST to /api/save. */
function editedDraft(session) {
  const entries = session.timeline.map(({ id, action }) => ({ id, action: structuredClone(action) }));
  const typeIndex = entries.findIndex(entry => entry.action.kind === 'type');
  assert.ok(typeIndex >= 0, 'the shipped recording has a type step');
  entries[typeIndex].action = { ...entries[typeIndex].action, text: expectedText };
  entries.splice(typeIndex + 1, 0, {
    id: 'assert-text',
    action: {
      kind: 'assert',
      check: assertCheck({
        target: { kind: 'element', role: 'textfield', name: '' },
        property: 'value',
        equals: expectedText,
      }),
    },
  });
  return compileDraft(session, 'TextEdit E2E', entries);
}

test('import, edit, save, validate, dry run, replay and report pack', async t => {
  const { root, runDirectory } = fixture(t);
  const original = join(runDirectory, 'flow.json');
  const originalDigest = digest(original);
  const server = await startServer(t, { root });

  // 1. Import the shipped v1 recording. It is editable through the v1 draft
  //    save path, which writes a sibling copy instead of rewriting the record.
  const session = await server.post('import', { directory: runDirectory });
  assert.equal(session.version, 1);
  assert.equal(session.target.window, windowTitle);
  assert.deepEqual(session.timeline.map(row => row.action.kind), ['click', 'type', 'key']);

  const test = editedDraft(session);
  assert.deepEqual(test.steps.map(step => step.kind), ['click', 'type', 'assert', 'key']);
  const saved = await server.post('save', { session: session.id, test }, 201);
  assert.match(basename(saved.output), /^test-.*\.flow\.json$/);
  assert.equal(existsSync(saved.output), true);
  // The recording itself is byte-for-byte untouched.
  assert.equal(digest(original), originalDigest);

  const savedFlow = JSON.parse(readFileSync(saved.output, 'utf8'));
  assert.equal(savedFlow.version, 1);
  assert.deepEqual(savedFlow.steps.map(step => step.id),
    ['click-body', 'type-text', 'assert-text', 'save']);
  assert.equal(savedFlow.steps[1].text, expectedText);
  assert.deepEqual(savedFlow.steps[2].check.expect, { property: 'value', equals: expectedText });

  const env = productEnv(root);

  // 2. Validate, then dry-run against the shipped snapshot fixture.
  const validate = runCli(['flow', 'validate', saved.output, '--json'], { env });
  assert.equal(validate.code, 0, validate.stderr);
  assert.equal(validate.json.ok, true);
  assert.equal(validate.json.data.actions, 4);

  const dry = runCli(['run', saved.output, '--dry-run',
    '--snapshot', join(runDirectory, 'snapshot.json'), '--json'], { env });
  assert.equal(dry.code, 0, dry.stderr || dry.stdout);
  assert.equal(dry.json.ok, true);
  assert.equal(dry.json.data.mode, 'dry-run');
  assert.equal(dry.json.data.status, 'passed');
  assert.deepEqual(dry.json.data.entries.map(entry => [entry.kind, entry.status]), [
    ['click', 'resolved'], ['type', 'resolved'], ['assert', 'resolved'], ['key', 'resolved'],
  ]);

  // 3. Replay through the fake desktop. The driver keeps the typed value, so
  //    the inserted assertion reads exactly what the edited step typed.
  const driver = fakeTextEditDriver(root, { windowTitle });
  const reportPath = join(root, 'report.json');
  const replay = runCli(['run', saved.output, '--headed', '--report', reportPath, '--json'], {
    env: productEnv(root, { CUEKEEPER_TEST_DRIVER: driver.path }),
  });
  assert.equal(replay.code, 0, replay.stderr || replay.stdout);
  assert.equal(replay.json.ok, true);
  assert.equal(replay.json.data.mode, 'replay');
  assert.equal(replay.json.data.status, 'passed');
  assert.deepEqual(replay.json.data.entries.map(entry => [entry.id, entry.kind, entry.status]), [
    ['click-body', 'click', 'passed'],
    ['type-text', 'type', 'passed'],
    ['assert-text', 'assert', 'passed'],
    ['save', 'key', 'passed'],
  ]);
  assert.equal(driver.text(), expectedText);
  const commands = driver.calls().map(call => call.command);
  assert.ok(commands.includes('click'));
  assert.ok(commands.includes('type'));
  assert.ok(commands.includes('press'));
  const typed = driver.calls().find(call => call.command === 'type');
  assert.equal(typed.input, expectedText);

  // 4. Pack the report and confirm the archive and its viewer are readable.
  const zip = join(root, 'report.zip');
  const pack = runCli(['report', 'pack', reportPath, '--flow', saved.output,
    '--out', zip, '--no-upload', '--json'], { env });
  assert.equal(pack.code, 0, pack.stderr || pack.stdout);
  assert.equal(pack.json.ok, true);
  assert.equal(pack.json.data.output, zip);
  assert.ok(pack.json.data.bytes > 0);

  const unzip = spawnSync('unzip', ['-t', zip], { encoding: 'utf8' });
  assert.equal(unzip.status, 0, unzip.stdout || unzip.stderr);
  assert.match(unzip.stdout, /No errors detected/);

  const viewer = spawnSync('unzip', ['-p', zip, 'index.html'], { encoding: 'utf8' });
  assert.equal(viewer.status, 0, viewer.stderr);
  assert.match(viewer.stdout, /<title>TextEdit E2E · Cuekeeper<\/title>/);
  assert.match(viewer.stdout, /通过/);
  assert.match(viewer.stdout, /assert-text/);

  const manifest = spawnSync('unzip', ['-p', zip, 'manifest.json'], { encoding: 'utf8' });
  assert.equal(manifest.status, 0, manifest.stderr);
  assert.equal(JSON.parse(manifest.stdout).flowId, savedFlow.id);
});

test('the live replay can be repeated without changing the recording', async t => {
  const { root, runDirectory } = fixture(t);
  const originalDigest = digest(join(runDirectory, 'flow.json'));
  const server = await startServer(t, { root });
  const session = await server.post('import', { directory: runDirectory });
  const saved = await server.post('save', { session: session.id, test: editedDraft(session) }, 201);
  const driver = fakeTextEditDriver(root, { windowTitle });

  for (const round of [1, 2]) {
    const reportPath = join(root, `report-${round}.json`);
    const replay = runCli(['run', saved.output, '--headed', '--report', reportPath, '--json'], {
      env: productEnv(root, { CUEKEEPER_TEST_DRIVER: driver.path }),
    });
    assert.equal(replay.code, 0, `round ${round}: ${replay.stderr || replay.stdout}`);
    const report = JSON.parse(readFileSync(reportPath, 'utf8'));
    assert.equal(report.status, 'passed');
    assert.deepEqual(report.entries.map(entry => entry.status),
      ['passed', 'passed', 'passed', 'passed']);
  }
  // A second save still writes a new copy and leaves the recording alone.
  assert.equal(digest(join(runDirectory, 'flow.json')), originalDigest);
});

test('an edited draft with a mismatched target is refused and writes nothing', async t => {
  const { root, runDirectory } = fixture(t);
  const server = await startServer(t, { root });
  const session = await server.post('import', { directory: runDirectory });
  const test = editedDraft(session);
  test.target = { app: 'com.apple.Safari', window: 'Other' };
  const refused = await server.post('save', { session: session.id, test }, 400);
  assert.match(refused.error, /target/i);
  assert.equal(digest(join(runDirectory, 'flow.json')),
    digest(join(repoRoot, 'examples', 'textedit.flow.json')));
});
