import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { startWorkbench } from '../dist/workbench.js';
import { installWorkbenchPage } from './support/workbench-dom.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const buttonByText = (node, text) => node.querySelectorAll('button').find(candidate =>
  [candidate.textContent.trim(), candidate.getAttribute('aria-label'), candidate.getAttribute('title')]
    .includes(text));

async function bootPage(t, health) {
  const settingsCalls = [];
  const revealCalls = [];
  const requestCalls = [];
  const copyCalls = [];
  const root = await mkdtemp(join(tmpdir(), 'cuekeeper-guide-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'run');
  await mkdir(directory, { recursive: true });
  const flow = JSON.parse(await readFile(
    new URL('../../examples/global-two-apps.flow.json', import.meta.url), 'utf8'));
  flow.id = 'guide-fixture';
  flow.name = '引导夹具';
  await writeFile(join(directory, 'flow.json'), JSON.stringify(flow, null, 2));

  const cancellation = new AbortController();
  const started = await startWorkbench({
    directory, port: 0, library: join(root, 'library'), allowLive: false,
    allowShell: false, signal: cancellation.signal,
    openSettings: id => settingsCalls.push(id),
    revealRecorder: () => revealCalls.push(true),
    copyRecorderPath: () => copyCalls.push(true),
    requestRecorderPermissions: () => requestCalls.push(true),
  });
  t.after(async () => { cancellation.abort(); await started.closed; });

  let healthCalls = 0;
  let startCalls = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const target = typeof url === 'string' && url.startsWith('/') ? started.url + url : url;
    if (String(target).endsWith('/api/record/health')) {
      healthCalls += 1;
      return { ok: true, status: 200, json: async () => health };
    }
    if (String(target).endsWith('/api/record/start')) {
      startCalls += 1;
      // The guide test only needs to prove the request left the page. Refuse
      // the start so no recorder child or polling loop is created.
      return { ok: false, status: 400, json: async () => ({ error: 'guide test refusal' }) };
    }
    return realFetch(target, {
      ...init, headers: { ...(init.headers ?? {}), origin: started.url },
    });
  };
  t.after(() => { globalThis.fetch = realFetch; });
  // Suppress the first-visit auto-open so this test can exercise the header
  // button explicitly.
  globalThis.localStorage = { getItem: () => 'seen', setItem() {} };

  const document = installWorkbenchPage();
  await import(`../workbench/app.js?guide=${Date.now()}`);
  await sleep(30);
  return {
    document, flow, url: started.url, settingsCalls, revealCalls, requestCalls, copyCalls,
    healthCalls: () => healthCalls, startCalls: () => startCalls,
  };
}

test('the workbench serves the guide module and opens the requested settings pane', async t => {
  const recorderPath = '/Users/sheng/Documents/git/cuekeeper-qa/dist/cuekeeper-capture';
  const appPath = '/Users/sheng/Applications/CueKeeper.app';
  const blocked = {
    ok: false,
    blocking: [
      { id: 'accessibility', label: 'accessibility', status: 'fail', detail: 'not granted for the recorder' },
    ],
    nextSteps: ['Open System Settings and enable cuekeeper-capture.'],
    recorderPath,
    appPath,
  };
  const { document, url, settingsCalls, revealCalls, requestCalls, copyCalls, healthCalls } = await bootPage(t, blocked);
  const guideModule = await fetch(`${url}/guide.js`);
  assert.equal(guideModule.status, 200, 'the guide module is part of the served workbench assets');
  const guideButton = document.getElementById('guide-button');
  assert.ok(guideButton, 'the guide button is in the header');
  guideButton.click();
  await sleep(50);

  const dialog = document.getElementById('guide-dialog');
  assert.equal(dialog.open, true, 'the guide opens');
  assert.match(dialog.textContent, /使用引导/);
  assert.match(dialog.textContent, /4 步使用流程/);
  assert.match(dialog.textContent, /授权录制器/);
  assert.match(dialog.textContent, /录制操作/);
  assert.match(dialog.textContent, /检查流程/);
  assert.match(dialog.textContent, /回放报告/);
  assert.match(dialog.textContent, /需要授权/);
  assert.match(dialog.textContent, /辅助功能/);
  assert.match(dialog.textContent, /读取应用窗口和控件/);
  assert.doesNotMatch(dialog.textContent, /输入监控|键盘/);
  assert.doesNotMatch(dialog.textContent, /accessibility|input monitoring/i,
    'the guide uses product words, not raw TCC service names');
  assert.match(dialog.textContent, /CueKeeper\.app/);
  assert.equal(dialog.querySelector('.guide-recorder').querySelector('code').getAttribute('title'), appPath,
    'the recorder row points at the app that owns the grant');
  assert.match(dialog.textContent, /辅助功能；截图断言另需屏幕录制/);
  assert.equal(buttonByText(dialog, '开始录制').disabled, true,
    'the guide does not offer recording while health is blocked');

  buttonByText(dialog, '打开设置').click();
  await sleep(300);
  assert.deepEqual(revealCalls, [true], 'Finder locates CueKeeper before Settings opens');
  assert.deepEqual(settingsCalls, ['accessibility'], 'the guide opens the accessibility pane');

  buttonByText(dialog, '复制完整路径').click();
  await sleep(50);
  assert.deepEqual(copyCalls, [true], 'the guide copies the app path for the + picker');

  buttonByText(dialog, '在 Finder 中显示 CueKeeper').click();
  await sleep(50);
  assert.deepEqual(revealCalls, [true, true], 'the guide can reveal CueKeeper on demand');

  buttonByText(dialog, '请求权限').click();
  await sleep(50);
  assert.deepEqual(requestCalls, [true], 'the guide asks the embedded recorder for its permissions');

  const before = healthCalls();
  buttonByText(dialog, '重新检查环境').click();
  await sleep(50);
  assert.ok(healthCalls() > before, 'recheck probes the recorder again');
});

test('the guide names CueKeeper as the authorization target in app mode', async t => {
  const appPath = '/Users/sheng/Applications/CueKeeper.app';
  const blocked = {
    ok: false,
    blocking: [
      { id: 'accessibility', label: 'accessibility', status: 'fail', detail: 'not granted for the recorder' },
    ],
    nextSteps: ['Open System Settings and enable CueKeeper.'],
    appPath,
    recorderPath: '/Users/sheng/Documents/git/cuekeeper/dist/cuekeeper-capture',
  };
  const { document, revealCalls } = await bootPage(t, blocked);
  document.getElementById('guide-button').click();
  await sleep(50);
  const dialog = document.getElementById('guide-dialog');
  assert.match(dialog.textContent, /授权对象/);
  assert.match(dialog.textContent, /录制器/);
  assert.match(dialog.textContent, /CueKeeper\.app/,
    'the guide names the app that macOS authorizes');
  assert.doesNotMatch(dialog.textContent, /CueKeeper Capture/,
    'the guide does not send the operator to the unused helper bundle');
  assert.equal(dialog.querySelector('.guide-recorder').querySelector('code').getAttribute('title'), appPath,
    'the long app path stays in the tooltip');
  assert.doesNotMatch(dialog.textContent, new RegExp(appPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
    'the long app path is not repeated in the permission panel');

  buttonByText(dialog, '在 Finder 中显示 CueKeeper').click();
  await sleep(50);
  assert.deepEqual(revealCalls, [true], 'the guide can reveal CueKeeper');
});

test('a blocked record button opens the guide instead of starting a recording', async t => {
  const blocked = {
    ok: false,
    blocking: [{ id: 'accessibility', label: 'accessibility', status: 'fail', detail: 'not granted for the recorder' }],
    nextSteps: ['Enable cuekeeper-capture in System Settings.'],
  };
  const { document, startCalls } = await bootPage(t, blocked);
  await import(`../workbench/record.js?guide-blocked=${Date.now()}`);
  await sleep(80);
  const start = document.getElementById('record-start');
  assert.equal(start.textContent, '查看录制引导');
  start.click();
  await sleep(50);
  assert.equal(document.getElementById('guide-dialog').open, true);
  assert.equal(startCalls(), 0, 'a blocked record button never posts a start request');
});

test('the guide start sends a fresh recording request instead of clicking a stale button', async t => {
  const { document, startCalls, healthCalls } = await bootPage(t, {
    ok: true,
    recorderPath: '/Users/sheng/Documents/git/cuekeeper-qa/dist/cuekeeper-capture',
  });
  document.getElementById('guide-button').click();
  await sleep(50);
  const dialog = document.getElementById('guide-dialog');
  const start = buttonByText(dialog, '开始录制');
  assert.equal(start.disabled, false);
  const before = healthCalls();
  start.click();
  await sleep(80);
  assert.equal(dialog.open, false, 'the guide closes before the recorder starts');
  assert.ok(healthCalls() > before, 'the start path rechecks health first');
  assert.equal(startCalls(), 1, 'the guide start reaches /api/record/start');
});

test('the guide offers recording when health is ready and closes cleanly', async t => {
  const { document } = await bootPage(t, {
    ok: true,
    recorderPath: '/Users/sheng/Documents/git/cuekeeper-qa/dist/cuekeeper-capture',
  });
  document.getElementById('guide-button').click();
  await sleep(50);
  const dialog = document.getElementById('guide-dialog');
  assert.match(dialog.textContent, /环境就绪/);
  assert.equal(buttonByText(dialog, '开始录制').disabled, false);
  buttonByText(dialog, '关闭').click();
  assert.equal(dialog.open, false);
});

test('a ready environment still offers Screen Recording for screenshot assertions', async t => {
  const { document, settingsCalls, requestCalls, revealCalls } = await bootPage(t, {
    ok: true,
    permissions: { accessibility: true, screenRecording: false },
    recorderPath: '/Users/sheng/Documents/git/cuekeeper-qa/dist/cuekeeper-capture',
  });
  document.getElementById('guide-button').click();
  await sleep(50);
  const dialog = document.getElementById('guide-dialog');
  assert.match(dialog.textContent, /环境就绪/);
  assert.match(dialog.textContent, /截图断言/);
  assert.match(dialog.textContent, /屏幕录制未授权/);
  assert.equal(buttonByText(dialog, '开始录制').disabled, false,
    'a missing screenshot grant never blocks recording');
  assert.equal(buttonByText(dialog, '重新检查环境').hidden, false,
    'the operator can refresh the informational row');
  assert.equal(buttonByText(dialog, '请求权限').hidden, true);

  buttonByText(dialog, '请求授权').click();
  await sleep(80);
  assert.deepEqual(requestCalls, [true], 'the row asks the embedded helper for the grant');
  buttonByText(dialog, '打开设置').click();
  await sleep(300);
  assert.deepEqual(revealCalls, [true], 'Finder locates CueKeeper before the settings pane');
  assert.deepEqual(settingsCalls, ['screen-recording'], 'the row opens the Screen Recording pane');
});
