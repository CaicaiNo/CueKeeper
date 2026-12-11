#!/usr/bin/env node
// Mechanises the ten-round TextEdit acceptance from docs/textedit.md.
//
// The script only *writes* and *plans* here; its owner runs it inside an
// approved window on a dedicated macOS account. It performs real clicks and
// pastes through the product CLI, so it is never part of `npm test` or CI.
//
//   npm run e2e:textedit -- --app release/CueKeeper.app      # release build
//   npm run e2e:textedit -- --rounds 3                       # source checkout
//   npm run e2e:textedit -- --dry-run-plan                   # print the plan
import { spawn } from 'node:child_process';
import {
  existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync,
} from 'node:fs';
import { userInfo } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { strToU8, zipSync } from 'fflate';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const accessibilitySettings =
  'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility';
const texteditBundle = 'com.apple.TextEdit';
const defaultWindowTitle = 'Cuekeeper-M1.txt';

const help = `Usage: node scripts/e2e-textedit.mjs [options]

Runs the TextEdit click → paste acceptance from docs/textedit.md. It drives the
real desktop: use an approved time window, a dedicated test account and a
dedicated plain-text file. It never grants permissions itself.

Options
  --rounds <n>             Rounds to run (default 10; the acceptance needs 10)
  --out <dir>              Evidence root (default out/e2e/<timestamp>)
  --file <path>            Dedicated test file (default out/e2e/work/<window>)
  --window <title>         Exact TextEdit window title (default ${defaultWindowTitle})
  --text <text>            Text pasted in every round (default "Cuekeeper M1")
  --app <path>             CueKeeper.app or a release directory; uses its bundled CLI
  --bin <path>             Explicit cuekeeper launcher or cli.js
  --round-timeout-ms <ms>  Per-round replay timeout (default 120000)
  --save-timeout-ms <ms>   Wait for TextEdit to write the file (default 10000)
  --test-account <user>    Abort unless the current macOS user is <user>
  --allow-nonempty-file    Clear an existing non-empty dedicated file
  --record                 Record the flow unattended with a synthetic point
                           click from the desktop driver; fails when the
                           recorder produces no click or paste placeholder
  --keep-open              Leave the test document open at the end
  --dry-run-plan           Print every command without touching the desktop
  --help                   Show this help

The manual checklist in docs/textedit.md remains the final acceptance. This
script only removes the repetition from the ten-round replay.
`;

function fail(message, code = 2) {
  console.error(`e2e-textedit: ${message}`);
  process.exitCode = code;
}

function parse(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      rounds: { type: 'string', default: '10' },
      out: { type: 'string' },
      file: { type: 'string' },
      window: { type: 'string', default: defaultWindowTitle },
      text: { type: 'string', default: 'Cuekeeper M1' },
      app: { type: 'string' },
      bin: { type: 'string' },
      'round-timeout-ms': { type: 'string', default: '120000' },
      'save-timeout-ms': { type: 'string', default: '10000' },
      'test-account': { type: 'string' },
      'allow-nonempty-file': { type: 'boolean', default: false },
      record: { type: 'boolean', default: false },
      'keep-open': { type: 'boolean', default: false },
      'dry-run-plan': { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
    allowPositionals: false,
  });
  const rounds = Number(values.rounds);
  if (!Number.isInteger(rounds) || rounds < 1 || rounds > 100) {
    throw new Error('--rounds must be an integer from 1 to 100');
  }
  const roundTimeoutMs = Number(values['round-timeout-ms']);
  if (!Number.isInteger(roundTimeoutMs) || roundTimeoutMs < 1000 || roundTimeoutMs > 1_800_000) {
    throw new Error('--round-timeout-ms must be an integer from 1000 to 1800000');
  }
  const saveTimeoutMs = Number(values['save-timeout-ms']);
  if (!Number.isInteger(saveTimeoutMs) || saveTimeoutMs < 1000 || saveTimeoutMs > 120_000) {
    throw new Error('--save-timeout-ms must be an integer from 1000 to 120000');
  }
  if (values.window.includes('/') || values.window.includes('\\')) {
    throw new Error('--window is a title, not a path');
  }
  return {
    rounds,
    outRoot: values.out ? resolve(values.out) : join(repoRoot, 'out', 'e2e', timestamp()),
    file: values.file ? resolve(values.file) : undefined,
    window: values.window,
    text: values.text,
    app: values.app ? resolve(values.app) : undefined,
    bin: values.bin ? resolve(values.bin) : undefined,
    roundTimeoutMs,
    saveTimeoutMs,
    testAccount: values['test-account'],
    allowNonemptyFile: values['allow-nonempty-file'],
    record: values.record,
    keepOpen: values['keep-open'],
    plan: values['dry-run-plan'],
  };
}

function timestamp() {
  return new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').replace('Z', '');
}

/** Which CLI the acceptance drives: a release artifact or this checkout. */
function resolveCli(options) {
  if (options.bin) return cliFromBin(options.bin);
  if (options.app) return cliFromApp(options.app);
  const shippedApp = join(repoRoot, 'release', 'CueKeeper.app');
  if (existsSync(shippedApp)) return cliFromApp(shippedApp);
  const releaseBin = newestReleaseBinary();
  if (releaseBin) return { kind: 'release', command: releaseBin, args: [], label: releaseBin };
  const source = join(repoRoot, 'client', 'dist', 'cli.js');
  if (!existsSync(source)) {
    throw new Error('No release artifact found and client/dist/cli.js is missing; run npm run build or pass --app');
  }
  return { kind: 'source', command: process.execPath, args: [source], label: `${process.execPath} ${source}` };
}

function cliFromBin(path) {
  if (!existsSync(path)) throw new Error(`--bin does not exist: ${path}`);
  if (path.endsWith('.js')) return { kind: 'source', command: process.execPath, args: [path], label: path };
  return { kind: 'release', command: path, args: [], label: path };
}

function cliFromApp(appPath) {
  const candidates = [
    join(appPath, 'Contents', 'Resources', 'cuekeeper', 'bin', 'cuekeeper'),
    join(appPath, 'bin', 'cuekeeper'),
    appPath,
  ];
  const found = candidates.find(candidate => existsSync(candidate));
  if (!found) {
    throw new Error(`--app has no bundled cuekeeper launcher: ${appPath}`);
  }
  return { kind: 'release', command: found, args: [], label: found };
}

function newestReleaseBinary() {
  const release = join(repoRoot, 'release');
  if (!existsSync(release)) return undefined;
  let entries;
  try {
    entries = readdirSync(release);
  } catch {
    return undefined;
  }
  const candidates = entries
    .filter(name => name.startsWith('cuekeeper-') && !name.endsWith('.tar.gz') && !name.endsWith('.sha256'))
    .map(name => join(release, name, 'bin', 'cuekeeper'))
    .filter(path => existsSync(path))
    .sort();
  return candidates.at(-1);
}

/** One process invocation with a deadline, captured output and abort support. */
function exec(command, args, { timeoutMs = 30_000, cwd = repoRoot, env = {}, signal, input } = {}) {
  return new Promise(resolve => {
    let child;
    try {
      child = spawn(command, args, {
        cwd,
        env: { ...process.env, ...env },
        stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({ code: 127, stdout: '', stderr: String(error?.message ?? error), timedOut: false });
      return;
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let closed = false;
    const finish = (code, extra = {}) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve({ code, stdout, stderr, timedOut, ...extra });
    };
    const kill = () => {
      if (closed) return;
      child.kill('SIGTERM');
      setTimeout(() => {
        if (!closed) child.kill('SIGKILL');
      }, 2000).unref();
    };
    const onAbort = () => kill();
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
    child.stdout?.on('data', chunk => { stdout += String(chunk); });
    child.stderr?.on('data', chunk => { stderr += String(chunk); });
    child.once('error', error => {
      closed = true;
      finish(127, { stderr: `${stderr}${error.message}` });
    });
    child.once('close', code => {
      closed = true;
      finish(code ?? 1);
    });
    if (input !== undefined) child.stdin?.end(input);
  });
}

function lastJson(stdout) {
  const lines = String(stdout ?? '').trim().split('\n').filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index--) {
    try {
      return JSON.parse(lines[index]);
    } catch {
      // Keep looking for the final --json envelope.
    }
  }
  return undefined;
}

class RunLog {
  constructor(path) {
    this.path = path;
    this.lines = [];
  }

  add(line) {
    this.lines.push(line);
    process.stdout.write(`${line}\n`);
  }

  command(command, args) {
    this.add(`$ ${[command, ...args].map(part => (/\s/.test(part) ? JSON.stringify(part) : part)).join(' ')}`);
  }

  save() {
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileSync(this.path, `${this.lines.join('\n')}\n`);
  }
}

function appleScript(lines) {
  return lines.flatMap(line => ['-e', line]);
}

function appleString(value) {
  return JSON.stringify(String(value));
}

/** The document script that resets and saves the dedicated test file. */
function clearDocumentScript(windowTitle) {
  return [
    'tell application "TextEdit"',
    `  set matches to (every document whose name is ${appleString(windowTitle)})`,
    `  if (count of matches) is not 1 then error "Expected exactly one TextEdit document named ` +
      `${windowTitle.replace(/"/g, '\\"')}, found " & (count of matches)`,
    '  set d to item 1 of matches',
    '  set text of d to ""',
    '  save d',
    'end tell',
  ];
}

function saveDocumentScript(windowTitle) {
  return [
    'tell application "TextEdit"',
    `  set matches to (every document whose name is ${appleString(windowTitle)})`,
    '  if (count of matches) is 1 then save (item 1 of matches)',
    'end tell',
  ];
}

function closeDocumentScript(windowTitle) {
  return [
    'tell application "TextEdit"',
    `  set matches to (every document whose name is ${appleString(windowTitle)})`,
    '  if (count of matches) is 1 then close (item 1 of matches) saving no',
    'end tell',
  ];
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * The bundle that owned the foreground before the run. It is read with a
 * read-only LaunchServices query, so returning focus at the end needs no
 * Automation permission.
 */
async function frontmostBundle() {
  const front = await exec('/usr/bin/lsappinfo', ['front'], { timeoutMs: 3000 });
  const asn = front.stdout.trim().split('\n')[0];
  if (front.code !== 0 || !asn) return undefined;
  const info = await exec('/usr/bin/lsappinfo', ['info', '-only', 'bundleid', asn], { timeoutMs: 3000 });
  const match = /bundleID="([^"]+)"/.exec(info.stdout);
  return match?.[1];
}

async function returnFocus(bundle, log) {
  if (!bundle) {
    log.add('could not record the previous foreground app; switch back manually');
    return;
  }
  const opened = await exec('/usr/bin/open', ['-b', bundle], { timeoutMs: 5000 });
  log.add(opened.code === 0
    ? `returned focus to ${bundle}`
    : `could not return focus to ${bundle}; switch back manually`);
}

async function waitForFile(path, expected, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let bytes;
    try {
      bytes = readFileSync(path);
    } catch {
      bytes = undefined;
    }
    if (bytes && bytes.equals(Buffer.from(expected, 'utf8'))) return bytes;
    if (Date.now() >= deadline) return bytes;
    await sleep(100);
  }
}

function goldenFlow({ windowTitle, locator }) {
  const scope = {
    kind: 'window', app: texteditBundle, windowKey: 'textedit', windowTitle,
  };
  return {
    version: 2,
    id: 'textedit-e2e',
    name: 'TextEdit E2E · click and paste',
    inputs: ['text_1'],
    steps: [
      { id: 'click-body', kind: 'click', scope, target: locator },
      {
        id: 'paste-text', kind: 'paste', scope, target: locator,
        source: { kind: 'input', input: 'text_1' },
      },
    ],
  };
}

/** A readable, stable summary of one doctor report. */
function doctorSummary(report) {
  return {
    ok: report.ok,
    version: report.version,
    platform: report.platform,
    checks: report.checks.map(check => ({ id: check.id, status: check.status, detail: check.detail })),
    ...(report.permissions ? { permissions: report.permissions } : {}),
    nextSteps: report.nextSteps,
  };
}

function blockedPreflight(report) {
  const required = new Set(['platform', 'runtime', 'files', 'recorder', 'driver', 'accessibility']);
  const failing = report.checks.filter(check => required.has(check.id) && check.status !== 'pass');
  if (!failing.length && report.ok) return undefined;
  const lines = failing.length
    ? failing.map(check => `  ${check.id}: ${check.status} — ${check.detail}`)
    : report.checks.filter(check => check.status === 'fail')
      .map(check => `  ${check.id}: ${check.status} — ${check.detail}`);
  return [
    'The environment is not ready for the TextEdit acceptance:',
    ...lines,
    ...(report.nextSteps.length ? ['Next steps:', ...report.nextSteps.map(step => `  ${step}`)] : []),
    `Accessibility: open "${accessibilitySettings}"`,
    'This script never grants a permission or opens System Settings itself.',
  ].join('\n');
}

async function main() {
  const options = parse(process.argv.slice(2));
  if (process.argv.includes('--help')) {
    process.stdout.write(help);
    return;
  }
  if (process.platform !== 'darwin' && !options.plan) {
    fail('The TextEdit acceptance drives a real macOS desktop; run it on macOS.');
    return;
  }
  if (options.testAccount && userInfo().username !== options.testAccount) {
    fail(`This acceptance expects the dedicated test account ${JSON.stringify(options.testAccount)}, ` +
      `but the current user is ${JSON.stringify(userInfo().username)}.`);
    return;
  }

  let cli;
  try {
    cli = resolveCli(options);
  } catch (error) {
    fail(error.message);
    return;
  }

  const windowTitle = options.window;
  const file = options.file ?? resolve(options.outRoot, '..', 'work', windowTitle);
  const valuesPath = join(options.outRoot, 'values.json');
  let flowPath = join(options.outRoot, 'golden.flow.json');
  const summaryPath = join(options.outRoot, 'summary.json');
  const log = new RunLog(join(options.outRoot, 'e2e.log'));

  if (options.plan) {
    printPlan({ options, cli, file, valuesPath, flowPath, windowTitle });
    return;
  }

  mkdirSync(options.outRoot, { recursive: true, mode: 0o700 });
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  log.add(`Cuekeeper TextEdit acceptance · ${new Date().toISOString()}`);
  log.add(`user ${userInfo().username} · ${process.platform} ${process.arch}`);
  log.add(`cli ${cli.kind} · ${cli.label}`);
  log.add(`evidence ${options.outRoot}`);
  log.add(`test file ${file}`);
  if (userInfo().username === 'root') {
    log.add('warning: running as root is not the dedicated test account this acceptance expects');
  }

  const abortController = new AbortController();
  let aborted = false;
  let abortReason;
  const abort = reason => {
    if (aborted) return;
    aborted = true;
    abortReason = reason;
    log.add(`abort requested (${reason}); stopping after the current command`);
    abortController.abort();
  };
  process.once('SIGINT', () => abort('Ctrl+C'));
  process.once('SIGTERM', () => abort('SIGTERM'));
  const restoreStdin = installEscapeStop(abort);

  const summary = {
    version: 1,
    startedAt: new Date().toISOString(),
    status: 'running',
    cli: { kind: cli.kind, path: cli.label },
    window: { app: texteditBundle, title: windowTitle },
    file,
    text: options.text,
    rounds: [],
    limitations: [
      'The recording path (record --global) is not part of this loop: it needs one manual recording ' +
        'or a separate verification before the golden flow is trusted.',
      'Finder → TextEdit cross-app replay is phase 2 and is not implemented here.',
      'TCC, Gatekeeper and sudo prompts are operator decisions; this script never grants or bypasses them.',
      'report pack currently rejects flow version 2 reports; when it does, this script archives the ' +
        'same report, flow and log as report.zip and records packMode=evidence-zip.',
    ],
  };
  const writeSummary = () => {
    summary.finishedAt = new Date().toISOString();
    writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`, { mode: 0o600 });
  };

  // Read the foreground owner before the acceptance moves anything. Returning
  // to it at the end is best effort and never needs Automation permission.
  const returnBundle = await frontmostBundle();
  if (returnBundle) summary.returnFocus = returnBundle;

  const runCli = async (args, { timeoutMs = 30_000, env = {} } = {}) => {
    log.command(cli.command, [...cli.args, ...args]);
    const result = await exec(cli.command, [...cli.args, ...args], {
      timeoutMs, env, signal: abortController.signal,
    });
    if (result.stdout.trim()) log.add(result.stdout.trimEnd());
    if (result.stderr.trim()) log.add(result.stderr.trimEnd());
    return { ...result, json: lastJson(result.stdout) };
  };

  try {
    // One version read proves the selected binary actually runs.
    const version = await runCli(['--version', '--json'], { timeoutMs: 20_000 });
    if (version.code !== 0) {
      throw new Error(`The selected CLI did not answer --version (exit ${version.code}). ${version.stderr.trim()}`);
    }
    summary.cli.version = version.json?.data?.version;

    // 1. Doctor proves Accessibility, the recorder and the built-in driver.
    const doctor = await runCli(['doctor', '--json'], { timeoutMs: 30_000 });
    const report = doctor.json?.data;
    if (!report) throw new Error('doctor --json returned no report');
    summary.doctor = doctorSummary(report);
    const blocker = blockedPreflight(report);
    if (blocker) throw new Error(blocker);

    // 2. Exactly one TextEdit window with the dedicated title, containing the body.
    const pickArgs = ['pick', '--app', texteditBundle, '--window', windowTitle, '--json'];
    const pick = await runCli(pickArgs, { timeoutMs: 20_000 });
    if (pick.code !== 0) {
      throw new Error(`pick found no unique TextEdit window ${JSON.stringify(windowTitle)} ` +
        `(exit ${pick.code}, ${pick.json?.error?.code ?? 'unknown'}). ` +
        'Open exactly one dedicated blank file with that name and rerun.');
    }
    const candidates = pick.json?.data?.candidates ?? [];
    // TextEdit exposes its body as `textfield` on some macOS versions and
    // `textarea` on others (macOS 27 does); both name the same editable body.
    const bodies = candidates.filter(candidate =>
      candidate.role === 'textfield' || candidate.role === 'textarea');
    if (!bodies.length) {
      throw new Error(`pick succeeded but ${JSON.stringify(windowTitle)} exposes no editable body ` +
        '(textfield or textarea); make the TextEdit body the front document and rerun.');
    }
    const selected = await runCli([...pickArgs, '--select', bodies[0].ref], { timeoutMs: 20_000 });
    if (selected.code !== 0 || !selected.json?.data?.locator) {
      throw new Error(`pick --select ${bodies[0].ref} returned no element locator: ` +
        `${selected.json?.error?.message ?? selected.stderr.trim()}`);
    }
    const locator = selected.json.data.locator;
    if (locator.kind !== 'element' ||
        (locator.role !== 'textfield' && locator.role !== 'textarea')) {
      throw new Error('The picked locator is not the TextEdit editable body; aborting before any input.');
    }
    summary.window.ref = selected.json.data.ref;
    summary.window.locator = locator;
    log.add(`window ${windowTitle} · ${bodies.length} editable body candidate(s) · ref ${selected.json.data.ref}`);

    // 3. The dedicated file must be ours to clear. The default path lives
    //    under out/e2e/work; an explicit --file that already holds text is
    //    treated as the operator's data unless they opt in.
    if (basename(file) !== windowTitle) {
      throw new Error(`The dedicated file name ${JSON.stringify(basename(file))} must match the window ` +
        `title ${JSON.stringify(windowTitle)} so the round can verify the right document.`);
    }
    const managedFile = options.file === undefined;
    if (existsSync(file)) {
      const info = statSync(file);
      if (!info.isFile()) throw new Error(`The dedicated test file is not a regular file: ${file}`);
      if (info.size > 0 && !managedFile && !options.allowNonemptyFile) {
        throw new Error(`Refusing to clear a non-empty file passed with --file: ${file}. ` +
          'Choose a fresh file or pass --allow-nonempty-file after confirming it is the dedicated test file.');
      }
    } else {
      writeFileSync(file, '', { mode: 0o600 });
    }

    // 4. Either record the flow unattended, or generate the golden flow once.
    if (options.record) {
      flowPath = join(options.outRoot, 'recorded.flow.json');
      const body = bodies[0];
      const point = body?.point ?? (body?.bounds
        ? [body.bounds.x + body.bounds.width / 2, body.bounds.y + body.bounds.height / 2]
        : undefined);
      if (!point) throw new Error('The picked TextEdit body has no point to click for recording.');
      await recordAutomatically({
        cli, options, windowTitle, flowPath, point, log, signal: abortController.signal,
      });
      const recorded = JSON.parse(readFileSync(flowPath, 'utf8'));
      const kinds = (recorded.steps ?? []).map(step => step.kind);
      if (!kinds.includes('click')) {
        throw new Error('The recorder captured no click on the TextEdit body.');
      }
      if (!kinds.includes('paste')) {
        throw new Error('The recorder produced no paste placeholder for the TextEdit body: ' +
          'its AXTextArea exposes no AXEditable on this macOS, so the click was recorded ' +
          'without an input value.');
      }
      summary.recording = { mode: 'synthetic-point', steps: kinds };
    } else {
      const flow = goldenFlow({ windowTitle, locator });
      writeFileSync(flowPath, `${JSON.stringify(flow, null, 2)}\n`, { mode: 0o600 });
    }
    writeFileSync(valuesPath, `${JSON.stringify({ text_1: options.text }, null, 2)}\n`, { mode: 0o600 });
    const validate = await runCli(['flow', 'validate', flowPath, '--json'], { timeoutMs: 20_000 });
    if (validate.code !== 0) throw new Error(`flow did not validate: ${validate.json?.error?.message ?? validate.stderr.trim()}`);
    const dry = await runCli(['run', flowPath, '--dry-run', '--json'], { timeoutMs: 30_000 });
    if (dry.code !== 0 || dry.json?.data?.status !== 'passed') {
      throw new Error(`flow dry run did not pass: ${dry.json?.error?.message ?? dry.json?.data?.status ?? dry.stderr.trim()}`);
    }
    summary.flow = flowPath;
    summary.goldenActions = validate.json?.data?.actions;

    // 5. Ten independent rounds. Each round is reset to an empty saved file,
    //    replays once, verifies the bytes and archives its own evidence.
    for (let round = 1; round <= options.rounds; round++) {
      if (aborted) break;
      const result = await runRound({
        round, options, cli, runCli, file, windowTitle, flowPath, valuesPath, log,
        signal: abortController.signal,
      });
      summary.rounds.push(result);
      writeSummary();
      if (result.status !== 'passed') break;
    }

    summary.status = aborted ? 'aborted'
      : summary.rounds.length === options.rounds && summary.rounds.every(round => round.status === 'passed')
        ? 'passed' : 'failed';
    if (aborted) summary.abortReason = abortReason;
    if (summary.status === 'passed' && !options.keepOpen) {
      await closeDocument(windowTitle, log);
      log.add('closed the dedicated test document');
      await returnFocus(returnBundle, log);
    } else if (summary.status === 'passed' && options.keepOpen) {
      log.add('kept the dedicated test document open (--keep-open)');
      await returnFocus(returnBundle, log);
    } else {
      log.add('left the test document open so the failure evidence stays on screen');
    }
  } catch (error) {
    summary.status = aborted ? 'aborted' : 'failed';
    summary.error = error instanceof Error ? error.message : String(error);
    log.add(`STOP: ${summary.error}`);
    await bestEffortScreenshot(join(options.outRoot, 'failure.png'), log);
  } finally {
    restoreStdin();
    writeSummary();
    log.add(`summary ${summaryPath}`);
    log.save();
    if (summary.status !== 'passed') {
      process.exitCode = summary.status === 'aborted' ? 130 : 1;
    }
  }
}

/**
 * Record one click without a person at the machine. The recorder listens to
 * real CGEvents, so an element-target replay (an AX press) never reaches it;
 * a point click posted by the desktop driver does. The recorder is stopped
 * with Escape, which keeps the actions it already saw even when none arrived.
 */
async function recordAutomatically({ cli, options, windowTitle, flowPath, point, log, signal }) {
  const clickFlowPath = join(options.outRoot, 'auto-record-click.flow.json');
  const clickFlow = {
    version: 2,
    id: 'auto-record-click',
    name: 'Synthetic click for the recorder',
    steps: [{
      id: 's1',
      kind: 'click',
      scope: { kind: 'window', app: texteditBundle, windowKey: 'textedit', windowTitle },
      target: { kind: 'point', point: [Math.round(point[0]), Math.round(point[1])] },
    }],
  };
  writeFileSync(clickFlowPath, `${JSON.stringify(clickFlow, null, 2)}\n`, { mode: 0o600 });
  log.add(`recording: synthetic point click at ${Math.round(point[0])},${Math.round(point[1])}`);
  const recording = exec(cli.command, [...cli.args, 'record', '--global',
    '--max-seconds', '30', '--countdown', '2', '--out', flowPath, '--json'],
  { timeoutMs: 60_000, signal });
  // Two-second countdown, then the tap is listening.
  await sleep(3500);
  const stop = async () => {
    await exec('/usr/bin/osascript', ['-e', 'tell application "System Events" to key code 53'],
      { timeoutMs: 10_000 });
  };
  try {
    log.command(cli.command, [...cli.args, 'run', clickFlowPath, '--headed', '--foreground', '--json']);
    const click = await exec(cli.command,
      [...cli.args, 'run', clickFlowPath, '--headed', '--foreground', '--json'],
      { timeoutMs: 30_000, signal });
    if (click.code !== 0) {
      throw new Error(`the synthetic click failed (exit ${click.code}): ` +
        `${lastJson(click.stdout)?.error?.message ?? click.stderr.trim()}`);
    }
    await sleep(800);
    await stop();
  } catch (error) {
    await stop();
    await recording;
    throw error instanceof Error ? error : new Error(String(error));
  }
  const stopped = await recording;
  if (stopped.code !== 0) {
    throw new Error(`the recorder failed (exit ${stopped.code}): ` +
      `${lastJson(stopped.stdout)?.error?.message ?? stopped.stderr.trim()}`);
  }
  if (!existsSync(flowPath)) throw new Error('the recorder wrote no flow');
}

async function runRound({
  round, options, cli, runCli, file, windowTitle, flowPath, valuesPath, log, signal,
}) {
  const label = `round ${String(round).padStart(2, '0')}`;
  const roundStart = log.lines.length;
  const directory = join(options.outRoot, `round-${String(round).padStart(2, '0')}`);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const reportPath = join(directory, 'report.json');
  const zipPath = join(directory, 'report.zip');
  const roundLogPath = join(directory, 'round.log');
  const startedAt = new Date().toISOString();
  const result = { round, status: 'running', startedAt, directory, __roundStart: roundStart };
  log.add(`— ${label} —`);

  // Reset the document and prove the file on disk is empty before input.
  const cleared = await exec('/usr/bin/osascript',
    appleScript(clearDocumentScript(windowTitle)), { timeoutMs: 20_000, signal });
  if (cleared.code !== 0) {
    result.status = 'failed';
    result.error = `could not clear and save the test document: ${cleared.stderr.trim() || `exit ${cleared.code}`}`;
    return finishRound({ result, options, log, directory, reportPath, roundLogPath });
  }
  const empty = await waitForFile(file, '', 5000);
  if (!empty || empty.length !== 0) {
    result.status = 'failed';
    result.error = `the test file was not empty after clearing (${empty?.length ?? 'missing'} bytes)`;
    await bestEffortScreenshot(join(directory, 'failure.png'), log);
    return finishRound({ result, options, log, directory, reportPath, roundLogPath });
  }

  // One replay. The report path and inputs are absolute, so no state leaks
  // between rounds.
  log.command(cli.command, [...cli.args, 'run', flowPath, '--headed', '--foreground',
    '--inputs', valuesPath, '--report', reportPath, '--json']);
  const replay = await exec(cli.command, [...cli.args, 'run', flowPath, '--headed', '--foreground',
    '--inputs', valuesPath, '--report', reportPath, '--json'], {
    timeoutMs: options.roundTimeoutMs, signal,
  });
  if (replay.stdout.trim()) log.add(replay.stdout.trimEnd());
  if (replay.stderr.trim()) log.add(replay.stderr.trimEnd());

  if (replay.timedOut) {
    result.status = 'failed';
    result.error = `replay exceeded ${options.roundTimeoutMs} ms`;
    await bestEffortScreenshot(join(directory, 'failure.png'), log);
    return finishRound({ result, options, log, directory, reportPath, roundLogPath });
  }
  if (replay.code !== 0) {
    result.status = signal.aborted ? 'aborted' : 'failed';
    result.error = `replay exited ${replay.code}: ${lastJson(replay.stdout)?.error?.message ?? replay.stderr.trim()}`;
    await bestEffortScreenshot(join(directory, 'failure.png'), log);
    return finishRound({ result, options, log, directory, reportPath, roundLogPath });
  }

  let report;
  try {
    report = JSON.parse(readFileSync(reportPath, 'utf8'));
  } catch (error) {
    result.status = 'failed';
    result.error = `replay wrote no readable report: ${error.message}`;
    return finishRound({ result, options, log, directory, reportPath, roundLogPath });
  }
  const entries = report.entries ?? [];
  const clickIndex = entries.findIndex(entry => entry.kind === 'click');
  const pasteIndex = entries.findIndex(entry => entry.kind === 'paste');
  if (report.status !== 'passed' || clickIndex < 0 || pasteIndex !== clickIndex + 1 ||
      entries[clickIndex].status !== 'passed' || entries[pasteIndex].status !== 'passed') {
    result.status = 'failed';
    result.error = `report did not show a passing click followed by paste: ${JSON.stringify(
      entries.map(entry => [entry.id, entry.kind, entry.status]))}`;
    await bestEffortScreenshot(join(directory, 'failure.png'), log);
    return finishRound({ result, options, log, directory, reportPath, roundLogPath });
  }
  // The typed text is a runtime input; neither argv nor the report may carry it.
  if (JSON.stringify(report).includes(options.text)) {
    result.status = 'failed';
    result.error = 'the replay report contains the input text';
    return finishRound({ result, options, log, directory, reportPath, roundLogPath });
  }

  // TextEdit's autosave usually lands first; one explicit save covers the rest.
  let bytes = await waitForFile(file, options.text, options.saveTimeoutMs);
  if (!bytes || !bytes.equals(Buffer.from(options.text, 'utf8'))) {
    await exec('/usr/bin/osascript', appleScript(saveDocumentScript(windowTitle)),
      { timeoutMs: 10_000, signal });
    bytes = await waitForFile(file, options.text, Math.max(1000, Math.floor(options.saveTimeoutMs / 2)));
  }
  if (!bytes || !bytes.equals(Buffer.from(options.text, 'utf8'))) {
    result.status = 'failed';
    result.error = `the file did not match the expected bytes (${bytes?.length ?? 'missing'} bytes)`;
    await bestEffortScreenshot(join(directory, 'failure.png'), log);
    return finishRound({ result, options, log, directory, reportPath, roundLogPath });
  }
  result.bytes = bytes.length;

  // Archive the evidence. report pack supports v1 only; on a v2 refusal the
  // same report, flow and log are archived locally and labelled as such.
  const pack = await runCli(['report', 'pack', reportPath, '--flow', flowPath,
    '--out', zipPath, '--no-upload', '--json'], { timeoutMs: 20_000 });
  if (pack.code === 0) {
    result.packMode = 'report-pack';
  } else if (/version 2|UNSUPPORTED_FLOW_VERSION/i.test(`${pack.stderr} ${pack.stdout}`)) {
    writeFileSync(zipPath, Buffer.from(zipSync({
      'report.json': strToU8(`${JSON.stringify(report, null, 2)}\n`),
      'flow.json': strToU8(readFileSync(flowPath, 'utf8')),
      'round.log': strToU8(log.lines.slice(roundStart).join('\n')),
    }, { mtime: new Date(1980, 0, 1) })), { mode: 0o600 });
    result.packMode = 'evidence-zip';
    result.packNote = 'report pack does not support flow version 2 yet';
  } else {
    result.status = 'failed';
    result.error = `report pack failed: ${pack.json?.error?.message ?? pack.stderr.trim()}`;
    return finishRound({ result, options, log, directory, reportPath, roundLogPath });
  }
  const archive = await exec('/usr/bin/unzip', ['-t', zipPath], { timeoutMs: 20_000, signal });
  if (archive.code !== 0) {
    result.status = 'failed';
    result.error = `unzip -t rejected ${zipPath}: ${archive.stdout.trim() || archive.stderr.trim()}`;
    return finishRound({ result, options, log, directory, reportPath, roundLogPath });
  }
  result.zip = zipPath;

  result.status = 'passed';
  result.finishedAt = new Date().toISOString();
  log.add(`${label} passed · ${result.bytes} bytes · pack ${result.packMode}`);
  return finishRound({ result, options, log, directory, reportPath, roundLogPath });
}

async function finishRound({ result, log, reportPath, roundLogPath }) {
  if (result.status !== 'passed') log.add(`round ${result.round} ${result.status}: ${result.error}`);
  const roundLines = log.lines.slice(result.__roundStart ?? 0);
  delete result.__roundStart;
  log.save();
  writeFileSync(roundLogPath, `${roundLines.join('\n')}\n`);
  result.report = reportPath;
  result.finishedAt ??= new Date().toISOString();
  return result;
}

async function closeDocument(windowTitle, log) {
  const closed = await exec('/usr/bin/osascript',
    appleScript(closeDocumentScript(windowTitle)), { timeoutMs: 15_000 });
  if (closed.code !== 0) {
    log.add(`could not close the test document: ${closed.stderr.trim() || `exit ${closed.code}`}`);
  }
}

async function bestEffortScreenshot(path, log) {
  const shot = await exec('/usr/sbin/screencapture', ['-x', path], { timeoutMs: 15_000 });
  if (shot.code === 0 && existsSync(path)) log.add(`screenshot ${path}`);
  else log.add('screenshot unavailable (Screen Recording may not be granted)');
}

/** Esc or Ctrl+C while the terminal is interactive; without a TTY, SIGINT. */
function installEscapeStop(abort) {
  if (!process.stdin.isTTY) return () => {};
  try {
    process.stdin.setRawMode(true);
    process.stdin.resume();
  } catch {
    return () => {};
  }
  const onData = chunk => {
    const text = chunk.toString('utf8');
    if (text.includes('\u001b')) abort('Esc');
    if (text.includes('\u0003')) abort('Ctrl+C');
  };
  process.stdin.on('data', onData);
  return () => {
    process.stdin.off('data', onData);
    try {
      process.stdin.setRawMode(false);
    } catch {
      // The terminal may already be gone.
    }
    process.stdin.pause();
  };
}

function printPlan({ options, cli, file, valuesPath, flowPath, windowTitle }) {
  const lines = [
    'TextEdit acceptance plan (no desktop action is taken)',
    `  cli: ${cli.kind} · ${cli.label}`,
    `  rounds: ${options.rounds}`,
    `  evidence: ${options.outRoot}`,
    `  test file: ${file}`,
    `  window: ${texteditBundle} · ${windowTitle}`,
    '',
    'Preflight',
    `  ${display(cli, ['--version', '--json'])}`,
    `  ${display(cli, ['doctor', '--json'])}`,
    `  ${display(cli, ['pick', '--app', texteditBundle, '--window', windowTitle, '--json'])}`,
    `  ${display(cli, ['pick', '--app', texteditBundle, '--window', windowTitle, '--select', '<textfield ref>', '--json'])}`,
    '',
    'Golden flow (generated once, outside the loop)',
    `  write ${flowPath}`,
    `  ${display(cli, ['flow', 'validate', flowPath, '--json'])}`,
    `  ${display(cli, ['run', flowPath, '--dry-run', '--json'])}`,
    '',
    'Per round (NN = 01..' + String(options.rounds).padStart(2, '0') + ')',
    `  osascript: clear and save the ${windowTitle} document`,
    `  wait until ${file} is empty`,
    `  ${display(cli, ['run', flowPath, '--headed', '--foreground', '--inputs', valuesPath,
      '--report', `${options.outRoot}/round-NN/report.json`, '--json'])}`,
    '  assert the report shows click then paste, both passed',
    `  assert ${file} equals the expected text byte for byte`,
    `  ${display(cli, ['report', 'pack', `${options.outRoot}/round-NN/report.json`, '--flow', flowPath,
      '--out', `${options.outRoot}/round-NN/report.zip`, '--no-upload', '--json'])}`,
    '  (if report pack refuses flow version 2, archive report/flow/log as report.zip and mark it)',
    `  unzip -t ${options.outRoot}/round-NN/report.zip`,
    '',
    'If a round fails the script stops, keeps the report/flow/log and a screenshot when possible.',
    'The manual checklist in docs/textedit.md is still the final acceptance.',
  ];
  process.stdout.write(`${lines.join('\n')}\n`);
}

function display(cli, args) {
  return [cli.command, ...cli.args, ...args]
    .map(part => (/\s/.test(part) ? JSON.stringify(part) : part))
    .join(' ');
}

main().catch(error => {
  fail(error instanceof Error ? error.message : String(error));
});
