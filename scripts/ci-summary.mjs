#!/usr/bin/env node
// Turns CI test output into a feature -> test failure summary.
//
// Inputs (all optional; missing files are reported, not fatal):
//   --summary-dir <dir>   directory with junit.xml, driver-junit.xml, ci-test.log,
//                         driver-test.log and swift-<name>.log files (default: out)
//   --map <file>          feature map JSON (default: .github/ci-feature-map.json)
//   --out <file>          plain-text summary (default: <dir>/ci-summary.txt)
//   --step-summary <file> append Markdown to this file (default: $GITHUB_STEP_SUMMARY)
//   --exit-code <n>       exit code of the node test step, shown in the summary
//
// Classification (CI-FUNCTION-COVERAGE.md §5):
//   testCodeFailure / subtestsFailed / testTimeoutFailure -> real feature regression
//   cancelledByParent / "Promise resolution is still pending..." -> test infra flake
//
// The script exits 0 unless it cannot read its own inputs; a failing summary must
// never hide the test failure that triggered it.

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const args = { dir: 'out', map: join(repoRoot, '.github/ci-feature-map.json'), out: null, stepSummary: process.env.GITHUB_STEP_SUMMARY ?? '', exitCode: null };
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    const value = argv[index + 1];
    if (key === '--summary-dir') { args.dir = value; index += 1; }
    else if (key === '--map') { args.map = value; index += 1; }
    else if (key === '--out') { args.out = value; index += 1; }
    else if (key === '--step-summary') { args.stepSummary = value; index += 1; }
    else if (key === '--exit-code') { args.exitCode = value; index += 1; }
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
const outDir = resolve(process.cwd(), args.dir);
const outFile = args.out ? resolve(process.cwd(), args.out) : join(outDir, 'ci-summary.txt');
const featureMap = JSON.parse(readFileSync(resolve(process.cwd(), args.map), 'utf8'));

const fileDomains = new Map();
for (const domain of featureMap.domains) {
  for (const file of domain.files) fileDomains.set(file, domain);
}

function featureFor(file, name) {
  const base = basename(file || '');
  const domain = fileDomains.get(base);
  const lower = String(name || '');
  for (const keyword of featureMap.keywords ?? []) {
    if (lower.includes(keyword.match)) {
      if (domain && (domain.id === 'record-v2' || domain.id === 'run-v2')) {
        if (!domain.label.includes(keyword.label)) return `${domain.label} · ${keyword.label}`;
      }
      return domain ? `${domain.label} · ${keyword.label}` : keyword.label;
    }
  }
  return domain ? domain.label : '未映射（新文件？请补 .github/ci-feature-map.json）';
}

const unescapeXml = text => text
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
  .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
  .replace(/&amp;/g, '&');

function attr(tag, name) {
  const match = tag.match(new RegExp(`\\b${name}="([^"]*)"`));
  return match ? unescapeXml(match[1]) : undefined;
}

function firstLine(text) {
  const line = String(text || '').split(/\r?\n/).map(part => part.trim()).find(Boolean) ?? '';
  return line.length > 200 ? `${line.slice(0, 197)}...` : line;
}

/**
 * Parses Node's JUnit reporter output. Each leaf <testcase> is one test; nested
 * suites from subtests carry their parent chain in `suite`.
 */
function parseJunit(path) {
  if (!existsSync(path)) return null;
  const xml = readFileSync(path, 'utf8');
  const root = xml.match(/<testsuites\b([^>]*)>/);
  const totals = {
    tests: Number(attr(`<x ${root?.[1] ?? ''}>`, 'tests') ?? 0),
    failures: Number(attr(`<x ${root?.[1] ?? ''}>`, 'failures') ?? 0),
    cancelled: Number(attr(`<x ${root?.[1] ?? ''}>`, 'cancelled') ?? 0),
    skipped: Number(attr(`<x ${root?.[1] ?? ''}>`, 'skipped') ?? 0),
    durationMs: Number(attr(`<x ${root?.[1] ?? ''}>`, 'time') ?? 0) * 1000,
  };
  const cases = [];
  const suiteStack = [];
  // Walk testsuite/testcase tags in document order, keeping a stack of suite names.
  const token = /<(\/?)testsuite\b([^>]*)>|<testcase\b([^>]*?)(\/?)>|<\/testcase>/g;
  let openCase = null;
  let match;
  while ((match = token.exec(xml)) !== null) {
    if (match[1] === '' && match[2] !== undefined) {
      suiteStack.push(attr(`<x ${match[2]}>`, 'name') ?? '');
    } else if (match[1] === '/') {
      suiteStack.pop();
    } else if (match[3] !== undefined) {
      const tag = `<x ${match[3]}>`;
      const item = {
        name: attr(tag, 'name') ?? '',
        file: attr(tag, 'file') ?? '',
        timeMs: Number(attr(tag, 'time') ?? 0) * 1000,
        suite: suiteStack.filter(Boolean),
        failureType: undefined,
        message: '',
        body: '',
        skipped: false,
      };
      cases.push(item);
      if (!match[4]) openCase = item;
    } else {
      openCase = null;
    }
    if (openCase) {
      const rest = xml.slice(token.lastIndex);
      const fail = rest.match(/^\s*<failure\b([^>]*)>/);
      const skipped = rest.match(/^\s*<skipped\b([^>]*)\/?>/);
      if (fail) {
        openCase.failureType = attr(`<x ${fail[1]}>`, 'type') ?? 'unknown';
        openCase.message = attr(`<x ${fail[1]}>`, 'message') ?? '';
      } else if (skipped) {
        openCase.skipped = true;
        openCase.message = attr(`<x ${skipped[1]}>`, 'message') ?? '';
      }
    }
  }
  return { totals, cases };
}

/**
 * Parses TAP output as a fallback when the JUnit file is missing (e.g. the
 * runner crashed before writing it). Only top-level and 4-space nested results
 * with a YAML block are extracted.
 */
function parseTap(path) {
  if (!existsSync(path)) return null;
  const lines = readFileSync(path, 'utf8').split(/\r?\n/);
  const cases = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const ok = line.match(/^(\s*)(not ok|ok) (\d+) - (.*)$/);
    if (!ok) continue;
    const indent = ok[1].length;
    const name = ok[4].replace(/ # (SKIP|TODO).*$/, '');
    const item = {
      name, file: '', timeMs: 0, suite: [],
      failureType: undefined, message: '', body: '', skipped: /# SKIP/.test(ok[4]),
    };
    let cursor = index + 1;
    if ((lines[cursor] ?? '').trim() === '---') {
      const block = [];
      cursor += 1;
      while (cursor < lines.length && lines[cursor].trim() !== '...') {
        block.push(lines[cursor].replace(new RegExp(`^\\s{0,${indent + 2}}`), ''));
        cursor += 1;
      }
      const body = block.join('\n');
      const type = body.match(/^\s*failureType: '?([^'\n]+)'?/m);
      const location = body.match(/^\s*location: '([^']+)'/m);
      const error = body.match(/^\s*error: (.*)$/m);
      const errorBlock = body.match(/^\s*error: \|-\n((?:[ \t]+.*\n?)+)/m);
      const duration = body.match(/^\s*duration_ms: ([\d.]+)/m);
      item.failureType = type?.[1];
      // TAP locations carry `:line:column`; the feature map keys on the file name.
      item.file = (location?.[1] ?? '').replace(/:\d+(?::\d+)?$/, '');
      item.timeMs = Number(duration?.[1] ?? 0);
      item.message = errorBlock ? (errorBlock[1].split('\n').find(part => part.trim()) ?? '').trim() : (error?.[1] ?? '').replace(/^['"]|['"]$/g, '');
      item.body = body;
      index = cursor;
    } else if (ok[2] === 'not ok') {
      item.failureType = 'unknown';
    }
    cases.push(item);
  }
  return { totals: null, cases };
}

function classify(item) {
  if (item.skipped) return 'skipped';
  const type = item.failureType ?? '';
  const text = `${item.message} ${item.body}`;
  if (/cancelledByParent/.test(type) || /Promise resolution is still pending/.test(text) || /test did not finish before its parent/.test(text)) return 'flake';
  if (/testCodeFailure|subtestsFailed/.test(type)) return 'regression';
  if (/testTimeoutFailure/.test(type)) return 'regression';
  if (item.failureType) return 'regression';
  return 'pass';
}

function summarizeSuite(label, dir, fileStem) {
  const junitPath = join(dir, `${fileStem}junit.xml`);
  const tapCandidates = fileStem === '' ? ['ci-test.log', 'test.log'] : [`${fileStem}test.log`];
  const tapPath = tapCandidates.map(name => join(dir, name)).find(existsSync) ?? join(dir, tapCandidates[0]);
  const tap = parseTap(tapPath);
  let parsed = parseJunit(junitPath);
  let source = junitPath;
  if (parsed && tap) {
    // Node's JUnit reporter omits the source file attribute; TAP carries a
    // `location` per test. Fill the file from TAP so the feature map can match
    // the test file instead of falling back to the summary log name.
    const tapFiles = new Map(tap.cases.filter(item => item.file).map(item => [item.name, item.file]));
    for (const item of parsed.cases) {
      if (!item.file && tapFiles.has(item.name)) item.file = tapFiles.get(item.name);
    }
  }
  if (!parsed) {
    parsed = tap;
    source = tapPath;
  }
  if (!parsed) return { label, present: false };
  const rows = { regression: [], flake: [], skipped: [] };
  let passed = 0;
  for (const item of parsed.cases) {
    if (!item.file) item.file = basename(tapPath);
    const kind = classify(item);
    if (kind === 'pass') passed += 1;
    else if (kind === 'skipped') rows.skipped.push(item);
    else rows[kind].push(item);
  }
  const total = parsed.cases.length;
  const pass = passed;
  return { label, present: true, source, pass, total, rows, totals: parsed.totals };
}

function swiftRuns(dir) {
  if (!existsSync(dir)) return [];
  const runs = [];
  for (const name of readdirSync(dir).filter(entry => /^swift-.*\.log$/.test(entry)).sort()) {
    const key = `test:${name.replace(/^swift-/, '').replace(/\.log$/, '')}`;
    const meta = featureMap.swift?.[key] ?? { script: name, feature: key };
    const text = readFileSync(join(dir, name), 'utf8');
    const lines = text.split(/\r?\n/).filter(line => line.trim());
    const passedLine = [...lines].reverse().find(line => /\d+\/\d+ passed/.test(line));
    const failureLines = lines.filter(line => /precondition failed|Fatal error|fatalError|error:|must take hover coordinates|^not ok/i.test(line));
    const exit = text.match(/__EXIT_CODE=(\d+)/);
    const failed = (exit && exit[1] !== '0') || failureLines.length > 0 || !passedLine;
    runs.push({ key, script: meta.script, feature: meta.feature, passedLine, failureLines, failed, tail: lines.slice(-12) });
  }
  return runs;
}

const suites = [
  summarizeSuite('node --test (client/test)', outDir, ''),
  summarizeSuite('driver-client.test.mjs', outDir, 'driver-'),
];
const swift = swiftRuns(outDir);

const md = [];
const plain = [];
const add = line => { md.push(line); plain.push(line.replace(/^#+\s*/, '').replace(/\*\*/g, '').replace(/`/g, '')); };

add(`## CI 失败摘要（功能 → 用例）`);
add('');
if (args.exitCode !== null) add(`- node 测试步骤退出码: ${args.exitCode}`);

let regressions = 0;
let flakes = 0;
let skipped = 0;
let passed = 0;
let missing = [];

for (const suite of suites) {
  if (!suite.present) { missing.push(suite.label); continue; }
  passed += suite.pass;
  regressions += suite.rows.regression.length;
  flakes += suite.rows.flake.length;
  skipped += suite.rows.skipped.length;
}

if (regressions > 0) {
  add('');
  add('### 真实功能回归（testCodeFailure / subtestsFailed）');
  add('');
  add('| 功能域 | 用例 | 文件 | 失败类型 | 症状（error 首行） |');
  add('|---|---|---|---|---|');
  for (const suite of suites) {
    for (const item of suite.rows?.regression ?? []) {
      const where = `${basename(item.file)}${item.line ? `:${item.line}` : ''}`;
      const fullName = [...item.suite, item.name].join(' › ');
      add(`| ${featureFor(item.file, fullName)} | ${fullName.replace(/\|/g, '\\|')} | \`${where}\` | ${item.failureType ?? 'unknown'} | ${firstLine(item.message).replace(/\|/g, '\\|')} |`);
    }
  }
}

if (flakes > 0) {
  add('');
  add('### 测试基建 flake（cancelledByParent / pending promise，非功能失败；请 rerun 并记录原因）');
  add('');
  add('| 功能域 | 用例 | 文件 | 失败类型 | 症状（error 首行） |');
  add('|---|---|---|---|---|');
  for (const suite of suites) {
    for (const item of suite.rows?.flake ?? []) {
      const fullName = [...item.suite, item.name].join(' › ');
      add(`| ${featureFor(item.file, fullName)} | ${fullName.replace(/\|/g, '\\|')} | \`${basename(item.file)}\` | ${item.failureType ?? 'unknown'} | ${firstLine(item.message || 'pending promise').replace(/\|/g, '\\|')} |`);
    }
  }
}

const failedSwift = swift.filter(run => run.failed);
if (failedSwift.length > 0) {
  add('');
  add('### Swift 离线测试失败');
  add('');
  add('| 功能域 | 脚本 | 症状 |');
  add('|---|---|---|');
  for (const run of failedSwift) {
    const symptom = run.failureLines.length > 0 ? run.failureLines.slice(0, 6).join('<br>') : run.tail.slice(-3).join('<br>');
    add(`| ${run.feature} | \`${run.script}\` | ${symptom.replace(/\|/g, '\\|')} |`);
  }
}

const swiftPassed = swift.filter(run => !run.failed);
if (swiftPassed.length > 0) {
  add('');
  add(`- Swift 离线测试通过: ${swiftPassed.map(run => `${run.feature}（${run.key}: ${run.passedLine?.trim() ?? 'ok'}）`).join('；')}`);
}

add('');
add(`**汇总**：真实功能失败 ${regressions} · 测试基建 flake ${flakes} · Swift 失败 ${failedSwift.length} · 跳过 ${skipped} · 通过 ${passed}`);
if (missing.length > 0) add(`- 未找到结果的测试步骤: ${missing.join('、')}（对应 job 可能未运行或提前失败）`);
if (args.exitCode !== null && args.exitCode !== '0' && regressions === 0 && flakes === 0 && failedSwift.length === 0) {
  add('- node 测试步骤失败但未解析到失败用例：请查看 artifact 中的 ci-test.log（可能是进程崩溃或构建失败）');
}
add('');
add('分类口径: `testCodeFailure`/`subtestsFailed`/`testTimeoutFailure` → 真实功能回归（修代码或改断言）；`cancelledByParent`/`Promise resolution is still pending`/`# fail 0 && cancelled > 0` → 测试基建 flake（非功能失败，rerun 一次并记录原因）。');
add('');

const markdown = md.join('\n');
mkdirSync(dirname(outFile), { recursive: true });
writeFileSync(outFile, plain.join('\n') + '\n');
if (args.stepSummary) {
  writeFileSync(args.stepSummary, markdown + '\n', { flag: 'a' });
}
process.stdout.write(markdown + '\n');
process.exit(0);
