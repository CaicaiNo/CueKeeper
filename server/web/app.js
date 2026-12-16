const $ = selector => document.querySelector(selector);
const $$ = selector => [...document.querySelectorAll(selector)];

const state = {
  token: sessionStorage.getItem('cuekeeper-admin-token') || '',
  clients: [],
  tasks: [],
  flows: [],
  releases: [],
  overview: null,
  selectedTask: null,
  selectedTaskHasLog: false,
  selectedClient: null,
  events: [],
  stream: null,
  reconnectTimer: null,
  refreshTimer: null,
  activeTab: 'clients',
  workbench: null,
  workbenchClientId: null,
  workbenchSelected: null,
  workbenchReport: null,
  workbenchPoll: null,
  workbenchBusy: false,
  clientTaskFilter: 'all',
  clientPageData: null,
  clientFlowClient: null,
  clientFlowSelection: new Set(),
  clientFlowSyncing: false,
  flowPreview: null,
  flowPreviewSha: null,
  flowPreviewSelected: 0,
  taskDeleteConfirmSeen: false,
};

const labels = {
  online: '在线', offline: '离线', busy: '忙碌', disabled: '已禁用',
  queued: '排队中', assigned: '已分配', running: '运行中', paused: '已暂停',
  passed: '通过', failed: '失败', blocked: '阻塞', cancelled: '已取消', interrupted: '已中断',
  pending: '待执行', skipped: '跳过', partial: '部分通过', resolved: '已解析', draft: '草稿', ready: '可下载',
  'task.started': '任务开始', 'task.progress': '进度', 'step.started': '步骤开始',
  'step.output': '输出', 'flow.step': '流程步骤', 'step.finished': '步骤完成',
  'task.finished': '任务结束', 'task.created': '任务创建', 'task.assigned': '任务下发',
  'task.updated': '任务更新', 'task.paused': '任务暂停', 'task.resumed': '任务继续',
  'task.cancelled': '任务取消', 'task.deleted': '任务删除', 'task.result': '结果回传',
};

function text(value) { return value === undefined || value === null || value === '' ? '–' : String(value); }
function escape(value) {
  return text(value).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}
function shortSha(sha) { return sha ? `${sha.slice(0, 10)}…` : '–'; }
function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return '–';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GiB`;
}
function formatTime(iso) {
  if (!iso) return '–';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString('zh-CN', { hour12: false });
}
function statusHtml(value) {
  return `<span class="state-badge ${escape(value)}">${escape(labels[value] ?? value)}</span>`;
}
function clientLabel(client) {
  return client?.alias || client?.name || client?.id || '–';
}
/** Prefer the RFC 5987 UTF-8 name so Chinese flow names keep their characters. */
function dispositionName(disposition) {
  const utf8 = /filename\*=UTF-8''([^;]+)/i.exec(disposition);
  if (utf8) {
    try { return decodeURIComponent(utf8[1]); } catch { /* use the ASCII fallback */ }
  }
  return /filename="([^"]+)"/.exec(disposition)?.[1];
}
function toast(message, bad = false) {
  const element = $('#toast');
  element.textContent = message;
  element.className = `toast${bad ? ' bad' : ''}`;
  element.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { element.hidden = true; }, 3500);
}

async function api(path, options = {}) {
  if (!state.token) { openToken(); throw new Error('missing token'); }
  const headers = { Authorization: `Bearer ${state.token}`, ...(options.headers || {}) };
  if (options.body !== undefined && !(options.body instanceof Uint8Array)) {
    headers['Content-Type'] = 'application/json';
    options = { ...options, body: JSON.stringify(options.body) };
  }
  const response = await fetch(path, { ...options, headers });
  if (response.status === 401) { openToken(); throw new Error('unauthorized'); }
  const value = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(value?.error?.message || `HTTP ${response.status}`);
  return value;
}

function openToken() {
  const dialog = $('#token-dialog');
  $('#token-input').value = state.token;
  if (!dialog.open) dialog.showModal();
}

function setStreamStatus(online) {
  const element = $('#stream-status');
  element.className = `badge badge-sm ${online ? 'badge-success' : 'badge-error'}`;
  element.textContent = online ? '实时已连接' : '未连接';
}

async function downloadWithAuth(path, fallbackName = 'download') {
  if (!state.token) { openToken(); throw new Error('missing token'); }
  const response = await fetch(path, { headers: { Authorization: `Bearer ${state.token}` } });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const disposition = response.headers.get('content-disposition') || '';
  const name = dispositionName(disposition);
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name || fallbackName;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function openWithAuth(path) {
  if (!state.token) { openToken(); throw new Error('missing token'); }
  const response = await fetch(path, { headers: { Authorization: `Bearer ${state.token}` } });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const html = await response.text();
  const url = URL.createObjectURL(new Blob([html], { type: 'text/html' }));
  window.open(url, '_blank', 'noopener');
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

const FLOW_KIND_LABELS = {
  click: '点击', type: '输入', key: '快捷键', wait: '等待', assert: '断言', shell: 'Shell',
  launch_app: '启动应用', activate_app: '激活应用', focus_window: '聚焦窗口',
  open_system_surface: '打开系统界面', surface_press: '系统界面操作',
  manual_checkpoint: '人工检查点', gap: '缺口', paste: '粘贴', scroll: '滚轮',
  drag: '拖拽', move_window: '移动窗口', hover: '悬停', menu_select: '菜单选择',
};

function flowStepKind(step) {
  if (step.kind === 'click') {
    if (step.button === 'right') return '右键';
    if (step.count === 3) return '三击';
    if (step.count === 2) return '双击';
  }
  return FLOW_KIND_LABELS[step.kind] ?? step.kind ?? '步骤';
}

function previewScope(scope) {
  if (!scope) return '';
  switch (scope.kind) {
    case 'window': return [scope.app, scope.windowTitle].filter(Boolean).join(' · ');
    case 'surface': return [scope.app, scope.surface].filter(Boolean).join(' · ');
    case 'app': return scope.app ?? '';
    case 'file': return scope.path ?? scope.directory ?? scope.name ?? '';
    case 'process': return scope.name ?? scope.path ?? '';
    case 'screen': return '屏幕';
    default: return scope.kind ?? '';
  }
}

function previewTarget(target) {
  if (!target) return '';
  if (target.kind === 'point') {
    return target.point ? `坐标 ${target.point.x}, ${target.point.y}` : '坐标';
  }
  return [target.role, target.name, target.identifier].filter(Boolean).join(' · ') ||
    (target.kind === 'element' ? '元素' : target.kind ?? '');
}

function previewCheck(check) {
  if (!check) return '';
  const parts = [check.kind ?? ''];
  if (check.equals !== undefined) parts.push(`= ${check.equals}`);
  if (check.expect) parts.push(`${check.expect.property ?? ''} ${check.expect.equals ?? ''}`);
  if (check.target) parts.push(previewTarget(check.target));
  return parts.filter(Boolean).join(' · ');
}

function previewStepSummary(step) {
  const parts = [flowStepKind(step)];
  if (step.kind === 'type') parts.push(step.text ?? step.input ?? '');
  else if (step.kind === 'key') parts.push([...(step.modifiers ?? []), step.key].filter(Boolean).join('+'));
  else if (step.kind === 'shell') parts.push(step.command ?? (step.argv ?? []).join(' '));
  else if (step.kind === 'menu_select') parts.push((step.menuPath ?? []).join(' › '));
  else if (step.kind === 'wait') parts.push(step.check?.kind ?? '');
  else if (step.kind === 'assert') parts.push(previewCheck(step.check));
  const scope = previewScope(step.scope);
  if (scope) parts.push(scope);
  return parts.filter(Boolean).join(' · ');
}

function previewFieldRows(step) {
  const rows = [
    ['类型', flowStepKind(step)],
    ['步骤 ID', step.id],
  ];
  const scope = previewScope(step.scope);
  if (scope) rows.push(['作用域', scope]);
  if (step.target) rows.push(['目标', previewTarget(step.target)]);
  if (step.focusAfter) rows.push(['之后聚焦', previewScope(step.focusAfter)]);
  if (step.input !== undefined) rows.push(['输入参数', step.input]);
  if (step.text !== undefined) rows.push(['输入文本', step.text]);
  if (step.key !== undefined) rows.push(['按键', [...(step.modifiers ?? []), step.key].filter(Boolean).join('+')]);
  if (step.check) rows.push(['检查', previewCheck(step.check)]);
  if (step.shell !== undefined || step.command || step.argv) {
    rows.push(['Shell', step.command ?? (step.argv ?? []).join(' ')]);
    if (step.expectedExitCode !== undefined) rows.push(['期望退出码', String(step.expectedExitCode)]);
  }
  if (step.timeoutMs !== undefined) rows.push(['超时', `${step.timeoutMs} ms`]);
  if (step.durationMs !== undefined) rows.push(['时长', `${step.durationMs} ms`]);
  if (step.amount !== undefined) rows.push(['幅度', String(step.amount)]);
  if (step.direction !== undefined) rows.push(['方向', String(step.direction)]);
  if (step.reason !== undefined) rows.push(['原因', String(step.reason)]);
  return rows.filter(([, value]) => value !== undefined && value !== '');
}

function renderFlowPreview(flow, sha256) {
  state.flowPreview = flow;
  state.flowPreviewSha = sha256;
  const steps = Array.isArray(flow.steps) ? flow.steps : [];
  if (state.flowPreviewSelected >= steps.length) state.flowPreviewSelected = 0;
  const inputs = Array.isArray(flow.inputs) ? flow.inputs : [];
  const apps = flow.appPaths && typeof flow.appPaths === 'object' ? Object.keys(flow.appPaths) : [];
  const selected = steps[state.flowPreviewSelected];

  $('#fp-summary').innerHTML = `
    <div><dt>名称</dt><dd>${escape(flow.name || flow.id || '–')}</dd></div>
    <div><dt>Flow ID</dt><dd class="mono">${escape(flow.id ?? '–')}</dd></div>
    <div><dt>版本</dt><dd>v${escape(flow.version ?? '?')} · ${steps.length} 步</dd></div>
    ${inputs.length ? `<div><dt>输入参数</dt><dd>${inputs.map(escape).join('、')}</dd></div>` : ''}
    ${apps.length ? `<div><dt>应用</dt><dd>${apps.map(escape).join('<br>')}</dd></div>` : ''}
    ${sha256 ? `<div><dt>摘要</dt><dd class="mono">${escape(shortSha(sha256))}</dd></div>` : ''}`;

  $('#fp-steps').innerHTML = steps.length ? steps.map((step, index) => `
    <li><button class="fp-step${index === state.flowPreviewSelected ? ' active' : ''}" type="button" data-fp-step="${index}">
      <span class="fp-idx">${String(index + 1).padStart(2, '0')}</span>
      <span class="fp-kind">${escape(flowStepKind(step))}</span>
      <span class="fp-summary" title="${escape(previewStepSummary(step))}">${escape(previewStepSummary(step))}</span>
    </button></li>`).join('') : '<li class="fp-empty">没有步骤</li>';

  $('#fp-fields').innerHTML = selected
    ? `${previewFieldRows(selected).map(([label, value]) =>
      `<div><dt>${escape(label)}</dt><dd>${escape(value)}</dd></div>`).join('')}
      <details class="advanced"><summary>步骤 JSON</summary><pre>${escape(JSON.stringify(selected, null, 2))}</pre></details>`
    : '<p class="fp-empty">点一条步骤查看字段</p>';
}

async function previewFlow(sha256) {
  if (!state.token) { openToken(); return; }
  try {
    const response = await fetch(`/api/v1/admin/flows/${encodeURIComponent(sha256)}`, {
      headers: { Authorization: `Bearer ${state.token}` },
    });
    if (response.status === 401) { openToken(); throw new Error('unauthorized'); }
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const text = await response.text();
    let flow;
    try { flow = JSON.parse(text); } catch { /* fall back to raw JSON below */ }
    $('#flow-preview-title').textContent = flow?.name || flow?.id || '工作流详情';
    $('#flow-preview-json').textContent = flow ? JSON.stringify(flow, null, 2) : text;
    if (flow) {
      state.flowPreviewSelected = 0;
      renderFlowPreview(flow, sha256);
    }
    const dialog = $('#flow-preview');
    dialog.dataset.sha256 = sha256;
    if (!dialog.open) dialog.showModal();
  } catch (error) { toast(error.message, true); }
}

async function loadOverview() {
  const data = await api('/api/v1/admin/overview');
  state.overview = data;
  $('#stat-clients').textContent = data.clients.total;
  $('#stat-clients-detail').textContent = `${data.clients.online} 在线 · ${data.clients.offline} 离线`;
  $('#stat-online').textContent = data.clients.online;
  $('#stat-running').textContent = data.tasks.running;
  $('#stat-queued').textContent = `${data.tasks.queued} 个排队`;
  $('#stat-failed').textContent = data.tasks.failed;
  $('#stat-flows').textContent = data.flows;
  $('#stat-releases').textContent = data.releases;
}

async function loadClients() {
  const data = await api('/api/v1/admin/clients');
  state.clients = data.clients;
  renderClients();
  renderClientChoices();
}

function renderClients() {
  const body = $('#clients-body');
  if (!state.clients.length) {
    body.innerHTML = '<tr><td colspan="8" class="empty">还没有客户端连接。启动客户端 agent 后会出现在这里。</td></tr>';
    return;
  }
  body.innerHTML = state.clients.map(client => `
    <tr>
      <td>${statusHtml(client.status)}</td>
      <td>${escape(clientLabel(client))}<div class="mono">${escape(client.id)}</div></td>
      <td>${escape(client.version)}</td>
      <td>${escape(client.os)} / ${escape(client.arch)}</td>
      <td>${client.activeTaskId ? `<button class="btn btn-ghost btn-xs" data-open-task="${escape(client.activeTaskId)}" type="button">${escape(shortSha(client.activeTaskId))}</button>` : '–'}</td>
      <td>${client.queuedTaskCount}</td>
      <td>${formatTime(client.lastSeenAt)}</td>
      <td><a class="btn btn-sm" href="#/clients/${encodeURIComponent(client.id)}">详情</a></td>
    </tr>`).join('');
}

async function loadTasks() {
  const data = await api('/api/v1/admin/tasks?limit=200');
  state.tasks = data.tasks;
  renderTasks();
}

function progressHtml(task) {
  const done = task.counts.passed + task.counts.failed + task.counts.blocked + task.counts.skipped;
  const percent = task.counts.total ? Math.round(done / task.counts.total * 100) : 0;
  return `<div class="progress"><span class="progress-bar"><i style="width:${percent}%"></i></span><span>${done}/${task.counts.total}</span></div>`;
}

function resultHtml(task) {
  if (!task.result) return '–';
  return `<button class="btn btn-ghost btn-xs" data-report-task="${escape(task.id)}" type="button">${escape(labels[task.result.status] ?? task.result.status)} · ${formatBytes(task.result.bytes)}</button>`;
}

function aggregateTaskState(cases) {
  const states = cases.map(task => task.state);
  if (states.some(value => ['queued', 'assigned', 'running', 'paused'].includes(value))) {
    return states.includes('running') || states.includes('assigned') ? 'running' : 'queued';
  }
  if (states.every(value => value === 'passed')) return 'passed';
  if (states.every(value => value === 'skipped')) return 'skipped';
  if (states.some(value => ['passed', 'skipped'].includes(value))) return 'partial';
  return 'failed';
}

function aggregateTaskCounts(cases) {
  return cases.reduce((total, task) => ({
    total: total.total + task.counts.total, passed: total.passed + task.counts.passed,
    failed: total.failed + task.counts.failed, blocked: total.blocked + task.counts.blocked,
    skipped: total.skipped + task.counts.skipped,
  }), { total: 0, passed: 0, failed: 0, blocked: 0, skipped: 0 });
}

function publicationGroups(tasks) {
  const groups = new Map();
  for (const task of tasks) {
    // A publication is one execution per device. Show each device as its own
    // row; its cases stay together under that row.
    const key = task.publication ? `${task.publication.id}:${task.clientId}` : task.id;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(task);
  }
  return [...groups.values()].map(cases => {
    cases.sort((left, right) => (left.publication?.index ?? 0) - (right.publication?.index ?? 0));
    return { id: cases[0].publication?.id ?? cases[0].id, name: cases[0].name,
      clientId: cases[0].clientId, cases, counts: aggregateTaskCounts(cases),
      state: aggregateTaskState(cases) };
  }).sort((left, right) => right.cases[0].createdAt.localeCompare(left.cases[0].createdAt));
}


function renderTasks() {
  const body = $('#tasks-body');
  if (!state.tasks.length) {
    body.innerHTML = '<tr><td colspan="7" class="empty">还没有任务。点「发布测试任务」选一批工作流下发。</td></tr>';
    return;
  }
  const groups = publicationGroups(state.tasks);
  body.innerHTML = groups.map(group => {
    const published = Boolean(group.cases[0].publication);
    const counts = group.counts;
    const percent = counts.total ? Math.round((counts.passed + counts.failed + counts.blocked + counts.skipped) / counts.total * 100) : 0;
    const cases = published ? `<div class="case-lines">${group.cases.map(task => `
      <button class="case-line" type="button" data-open-task="${escape(task.id)}">
        <span class="case-index">${String((task.publication?.index ?? 0) + 1).padStart(2, '0')}</span>
        <span class="case-title">${escape(task.flowName || task.name)}</span>
        ${statusHtml(task.state)}
        <span class="case-score">${task.counts.passed}/${task.counts.total}</span>
        <span class="case-state">${task.result ? '有报告' : ''}</span>
      </button>`).join('')}</div>` : '';
    return `<tr class="task-group-row">
      <td>${published ? `<span class="state-badge ${group.state}">${group.state === 'partial' ? '部分通过' : (labels[group.state] ?? group.state)}</span>` : statusHtml(group.state)}</td>
      <td><strong>${escape(group.name)}</strong><div class="mono">${published ? `${group.cases.length} 条用例` : escape(group.cases[0].flowName || group.cases[0].id)}</div>${cases}</td>
      <td>${escape(clientLabel(state.clients.find(client => client.id === group.clientId) ?? { id: group.clientId }))}</td>
      <td><div class="progress"><span class="progress-bar"><i style="width:${percent}%"></i></span><span>${counts.passed + counts.failed + counts.blocked + counts.skipped}/${counts.total}</span></div></td>
      <td>${counts.failed ? `<span class="state-badge failed">${counts.failed}</span>` : counts.passed ? `<span class="state-badge passed">${counts.passed}</span>` : '–'}</td>
      <td>${formatTime(group.cases[0].createdAt)}</td>
      <td><button class="btn btn-sm" data-open-task="${escape(group.cases[0].id)}" type="button">详情</button></td>
    </tr>`;
  }).join('');
}

async function loadFlows() {
  const data = await api('/api/v1/admin/flows');
  state.flows = data.flows;
  renderFlows();
}

function flowMeta(flow) {
  const parts = [`${flow.stepCount ?? '?'} 步`];
  if (flow.shellCount) parts.push(`${flow.shellCount} 个 Shell`);
  if (flow.gapCount) parts.push(`${flow.gapCount} 个缺口`);
  return parts.join(' · ');
}

function renderFlows() {
  const body = $('#flows-body');
  if (!state.flows.length) {
    body.innerHTML = '<tr><td colspan="7" class="empty">还没有工作流。客户端 agent 同步本地录制后会出现。</td></tr>';
    return;
  }
  body.innerHTML = state.flows.map(flow => `
    <tr>
      <td>${escape(flow.name)}<div class="mono">${escape(flow.id)}</div></td>
      <td class="mono">${shortSha(flow.sha256)}</td>
      <td>${escape(flowMeta(flow))}${flow.shellCount ? ' <span class="badge badge-soft badge-warning badge-xs">Shell</span>' : ''}${flow.gapCount ? ` <span class="badge badge-soft badge-error badge-xs" title="${escape((flow.gapSteps ?? []).join(', '))}">缺口</span>` : ''}</td>
      <td>${formatBytes(flow.bytes)}</td>
      <td>${escape(flow.sourceClientId || '–')}</td>
      <td>${formatTime(flow.updatedAt)}</td>
      <td>
        <div class="button-group">
          <button class="btn btn-ghost btn-xs" data-flow-open="${escape(flow.sha256)}" type="button">查看</button>
          <button class="btn btn-primary btn-xs" data-flow-dispatch="${escape(flow.sha256)}" type="button"${flow.gapCount ? ' disabled title="有未解决的捕获缺口，不能下发"' : ''}>下发</button>
        </div>
      </td>
    </tr>`).join('');
}

async function loadReleases() {
  const data = await api('/api/v1/admin/releases');
  state.releases = data.releases;
  renderReleases();
}

function renderReleases() {
  const body = $('#releases-body');
  if (!state.releases.length) {
    body.innerHTML = '<tr><td colspan="7" class="empty">还没有发布包</td></tr>';
    return;
  }
  body.innerHTML = state.releases.map(release => `
    <tr>
      <td>${escape(release.version)}<div class="mono">${escape(release.id)}</div></td>
      <td>${escape(release.platform)} / ${escape(release.arch)}</td>
      <td>${escape(release.channel)}</td>
      <td>${formatBytes(release.bytes)}</td>
      <td>${statusHtml(release.state)}</td>
      <td>${formatTime(release.publishedAt || release.createdAt)}</td>
      <td>${release.state === 'ready' ? `<button class="btn btn-ghost btn-xs" data-download="${escape(release.id)}" type="button">下载</button>` : '–'}</td>
    </tr>`).join('');
}

async function refreshAll() {
  try {
    await Promise.all([loadOverview(), loadClients(), loadTasks(), loadFlows(), loadReleases()]);
    const next = currentRoute();
    if (next.view === 'client') await loadClientPage(next.id, true);
  } catch (error) {
    if (!/missing token|unauthorized/.test(error.message)) toast(error.message, true);
  }
}

function scheduleRefresh() {
  clearTimeout(state.refreshTimer);
  state.refreshTimer = setTimeout(() => { void refreshAll(); }, 350);
}

function publicationFor(task) {
  if (!task.publication) return [task];
  return state.tasks.filter(item => item.publication?.id === task.publication.id &&
    item.clientId === task.clientId)
    .sort((left, right) => left.publication.index - right.publication.index);
}

function publicationDevices(task) {
  if (!task.publication) return [];
  const byClient = new Map();
  for (const item of state.tasks) {
    if (item.publication?.id !== task.publication.id) continue;
    if (!byClient.has(item.clientId)) byClient.set(item.clientId, []);
    byClient.get(item.clientId).push(item);
  }
  return [...byClient.entries()].map(([clientId, cases]) => {
    cases.sort((left, right) => left.publication.index - right.publication.index);
    const sameIndex = cases.find(item => item.publication?.index === task.publication.index);
    return { clientId, cases, taskId: (sameIndex ?? cases[0]).id, state: aggregateTaskState(cases) };
  });
}


async function openTask(taskId) {
  try {
    const [detail, events] = await Promise.all([
      api(`/api/v1/admin/tasks/${encodeURIComponent(taskId)}`),
      api(`/api/v1/admin/tasks/${encodeURIComponent(taskId)}/events?limit=300`),
    ]);
    state.selectedTask = detail.task;
    state.selectedClient = detail.client;
    state.selectedTaskHasLog = detail.hasLog === true;
    state.events = events.events;
    renderTaskDetail();
    const dialog = $('#task-dialog');
    if (!dialog.open) dialog.showModal();
  } catch (error) { toast(error.message, true); }
}

function publicationSwitcher(task) {
  const cases = publicationFor(task);
  if (!task.publication || cases.length < 2) return '';
  return `<div class="case-switcher">${cases.map(item => `
    <button class="case-switch${item.id === task.id ? ' active' : ''}" type="button" data-open-task="${escape(item.id)}">
      <span class="case-index">${String((item.publication?.index ?? 0) + 1).padStart(2, '0')}</span>
      <span class="case-switch-name">${escape(item.flowName || item.name)}</span>
      ${statusHtml(item.state)}
    </button>`).join('')}</div>`;
}


function timelineTone(status) {
  if (['passed', 'resolved', 'verified'].includes(status)) return 'ok';
  if (['failed', 'cancelled', 'interrupted'].includes(status)) return 'bad';
  if (status === 'blocked') return 'warn';
  if (status === 'skipped') return 'muted';
  return 'info';
}

function stepDuration(step) {
  if (!step.startedAt) return '';
  const start = new Date(step.startedAt).getTime();
  const end = step.finishedAt ? new Date(step.finishedAt).getTime() : Date.now();
  if (!Number.isFinite(start) || !Number.isFinite(end)) return '';
  const ms = Math.max(0, end - start);
  return ms >= 1_000 ? `${(ms / 1_000).toFixed(2)}s` : `${ms} ms`;
}

function flowEntryRow(entry, index) {
  const status = String(entry.status ?? '');
  return `<li class="tl-entry ${timelineTone(status)}">
    <span class="tl-rail"><i class="tl-dot"></i></span>
    <div class="tl-card">
      <div class="tl-head">
        <span class="tl-idx">${String(index + 1).padStart(2, '0')}</span>
        <span class="tl-kind">${escape(entry.kind ?? 'step')}</span>
        ${statusHtml(status)}
        <span class="tl-time">${entry.durationMs === undefined ? '' : `${entry.durationMs} ms`}</span>
      </div>
      <div class="tl-title mono">${escape(entry.id ?? '')}</div>
      ${entry.code || entry.message ? `<div class="tl-msg">${escape([entry.code, entry.message].filter(Boolean).join(' — '))}</div>` : ''}
    </div>
  </li>`;
}

function taskStepRow(step, spec, index) {
  const status = String(step.state ?? '');
  const meta = spec.kind === 'flow'
    ? `${spec.flowId ?? ''}${spec.flowSha256 ? ` · ${shortSha(spec.flowSha256)}` : ''}`
    : spec.kind === 'shell' ? (spec.command || (spec.argv ?? []).join(' ')) : '';
  const output = [step.stdout, step.stderr].filter(Boolean).join('\n');
  const flowSteps = Array.isArray(step.flowSteps) ? step.flowSteps : [];
  return `<li class="tl-entry ${timelineTone(status)}">
    <span class="tl-rail"><i class="tl-dot"></i></span>
    <div class="tl-card">
      <div class="tl-head">
        <span class="tl-idx">${String(index + 1).padStart(2, '0')}</span>
        <span class="tl-kind">${escape(step.kind)}</span>
        ${statusHtml(status)}
        <span class="tl-time">${stepDuration(step)}</span>
      </div>
      <div class="tl-title">${escape(spec.name || step.stepId)}</div>
      ${meta ? `<div class="tl-meta">${escape(meta)}</div>` : ''}
      ${step.code || step.message ? `<div class="tl-msg">${escape([step.code, step.message].filter(Boolean).join(' — '))}</div>` : ''}
      ${flowSteps.length ? `<ol class="tl tl-nested">${flowSteps.map(flowEntryRow).join('')}</ol>` : ''}
      ${output ? `<details><summary>输出（${output.length} 字符）</summary><pre>${escape(output.slice(0, 4000))}</pre></details>` : ''}
    </div>
  </li>`;
}

function renderTaskDetail() {
  const task = state.selectedTask;
  if (!task) return;
  $('#task-dialog-title').textContent = task.name;
  const done = task.counts.passed + task.counts.failed + task.counts.blocked + task.counts.skipped;
  const percent = task.counts.total ? Math.round(done / task.counts.total * 100) : 0;
  const steps = task.stepStates.length
    ? `<ol class="tl">${task.stepStates.map((step, index) =>
      taskStepRow(step, task.steps[index] || {}, index)).join('')}</ol>`
    : '<p class="hint">没有步骤</p>';
  const events = state.events.slice(-120).reverse().map(record => `
    <div class="event">
      <span>${formatTime(record.at)}</span>
      <span class="type">${escape(labels[record.type] || record.type)}</span>
      <span>${escape(record.data?.stepId || record.data?.message || record.data?.entry?.id || '')}</span>
    </div>`).join('');
  const result = task.result ? `
    <div class="result-box">
      <div>
        <strong>结果包 · ${statusHtml(task.result.status)}</strong>
        <div class="mono">${escape(task.result.flowId)} · ${formatBytes(task.result.bytes)} · ${escape(task.result.mode)} · ${shortSha(task.result.sha256)}</div>
      </div>
      <div class="button-group">
        <button class="btn btn-sm" data-viewer-task="${escape(task.id)}" type="button">查看报告</button>
        <button class="btn btn-primary btn-sm" data-report-task="${escape(task.id)}" type="button">下载结果</button>
        ${state.selectedTaskHasLog ? `<button class="btn btn-sm" data-task-log="${escape(task.id)}" type="button">下载日志</button>` : ''}
      </div>
    </div>` : '';
  const logBox = state.selectedTaskHasLog ? `
    <div class="result-box">
      <div>
        <strong>执行日志</strong>
        <div class="mono">${escape(task.id)}.log</div>
      </div>
      <div class="button-group">
        <button class="btn btn-sm" data-task-log="${escape(task.id)}" type="button">下载日志</button>
      </div>
    </div>` : '';
  const switcher = publicationSwitcher(task);
  const devices = publicationDevices(task);
  const deviceBar = devices.length > 1 ? `<div class="device-switcher">${devices.map(device => `<button class="device-switch${device.clientId === task.clientId ? ' active' : ''}" type="button" data-open-task="${escape(device.taskId)}">${escape(clientLabel(state.clients.find(client => client.id === device.clientId) ?? { id: device.clientId }))} ${statusHtml(device.state)}</button>`).join('')}</div>` : '';
  const caseLabel = task.publication ? `设备 ${clientLabel(state.selectedClient ?? { id: task.clientId })} · 用例 ${task.publication.index + 1}/${task.publication.total}` : '';
  $('#task-detail').innerHTML = `
    ${switcher ? `<div class="case-context"><span class="sec">${escape(task.name)}</span><span class="case-label">${escape(caseLabel)}</span></div>${deviceBar}${switcher}` : ''}
    <div class="detail-grid">
      <div class="box"><span>状态</span><strong>${statusHtml(task.state)}</strong></div>
      <div class="box"><span>客户端</span><strong>${escape(clientLabel(state.selectedClient ?? { id: task.clientId }))}</strong></div>
      <div class="box"><span>进度</span><strong>${done}/${task.counts.total} · ${percent}%</strong></div>
      <div class="box"><span>工作流</span><strong>${escape(task.flowName || task.flowId || '–')}</strong></div>
      <div class="box"><span>开始</span><strong>${formatTime(task.startedAt)}</strong></div>
      <div class="box"><span>结束</span><strong>${formatTime(task.finishedAt)}</strong></div>
    </div>
    ${task.error ? `<p class="error">${escape(task.error.code)} — ${escape(task.error.message)}</p>` : ''}
    ${result}
    ${logBox}
    <h3><span class="sec">01</span>步骤</h3>
    <div class="steps">${steps || '<p class="hint">没有步骤</p>'}</div>
    <h3><span class="sec">02</span>实时事件</h3>
    <div class="events">${events || '<p class="hint">还没有事件</p>'}</div>`;
  const terminal = ['passed', 'failed', 'blocked', 'cancelled', 'interrupted'].includes(task.state);
  $('#task-append-wait').disabled = terminal;
  $('#task-append-shell').disabled = terminal;
  $('#task-pause').disabled = terminal || task.state === 'paused';
  $('#task-resume').disabled = terminal || task.state !== 'paused';
  $('#task-cancel').disabled = terminal;
}

function currentRoute() {
  const match = /^#\/clients\/([^/?#]+)(\/workbench)?$/.exec(location.hash);
  if (!match) return { view: 'tabs' };
  try {
    return { view: 'client', id: decodeURIComponent(match[1]), workbench: match[2] === '/workbench' };
  } catch {
    return { view: 'tabs' };
  }
}

function showClientRoute(active) {
  document.body.classList.toggle('client-route', active);
  $('#client-page').classList.toggle('active', active);
  if (active) {
    $$('.panel').forEach(panel => {
      if (panel.id !== 'client-page') panel.classList.remove('active');
    });
  }
}

function setClientView(workbench) {
  $('#client-tab-overview').classList.toggle('tab-active', !workbench);
  $('#client-tab-overview').setAttribute('aria-selected', String(!workbench));
  $('#client-tab-workbench').classList.toggle('tab-active', workbench);
  $('#client-tab-workbench').setAttribute('aria-selected', String(workbench));
  $('#client-detail').hidden = workbench;
  $('#client-workbench').hidden = !workbench;
}

function isWorkbenchRoute(clientId) {
  const next = currentRoute();
  return next.view === 'client' && next.id === clientId && next.workbench === true;
}

function stopWorkbenchPoll() {
  if (state.workbenchPoll) clearTimeout(state.workbenchPoll);
  state.workbenchPoll = null;
}

async function route() {
  const next = currentRoute();
  if (next.view === 'client') {
    showClientRoute(true);
    setClientView(next.workbench === true);
    await loadClientPage(next.id);
    if (next.workbench === true) await loadWorkbench(next.id, true);
    else stopWorkbenchPoll();
    return;
  }
  stopWorkbenchPoll();
  showClientRoute(false);
  if (location.hash === '#/clients' || location.hash === '') state.activeTab = 'clients';
  switchTab(state.activeTab);
}

function workbenchSession() {
  return state.workbench?.state?.session;
}

function workbenchSteps() {
  const session = workbenchSession();
  if (!session) return [];
  if (Array.isArray(session.v2?.flow?.steps)) return session.v2.flow.steps;
  return (Array.isArray(session.timeline) ? session.timeline : [])
    .map(row => row.action)
    .filter(action => action && typeof action === 'object');
}

function stepSummary(step) {
  const parts = [step.kind];
  if (step.kind === 'type') parts.push(step.text ?? step.input ?? '');
  else if (step.kind === 'key') parts.push(step.key ?? '');
  else if (step.kind === 'click' || step.kind === 'hover') {
    parts.push(step.target?.role ?? step.target?.kind ?? '');
  } else if (step.kind === 'wait') parts.push(step.condition?.kind ?? '');
  else if (step.kind === 'activate_app') parts.push(step.scope?.app ?? '');
  else if (step.kind === 'manual_checkpoint') parts.push(step.reason ?? '');
  else if (step.kind === 'gap') parts.push(step.code ?? '');
  else if (step.kind === 'assert') parts.push(step.check?.kind ?? '');
  const app = step.scope?.app;
  if (app) parts.push(app);
  return parts.filter(Boolean).join(' · ');
}

function workbenchEntries() {
  const entries = new Map();
  for (const entry of Array.isArray(state.workbenchReport?.entries) ? state.workbenchReport.entries : []) {
    if (entry && typeof entry.id === 'string') entries.set(entry.id, entry);
  }
  // Live entries are newer than the last report the page kept.
  for (const entry of Array.isArray(state.workbench?.run?.entries) ? state.workbench.run.entries : []) {
    if (entry && typeof entry.id === 'string') entries.set(entry.id, entry);
  }
  return entries;
}

function renderWorkbench() {
  if (!state.workbench) return;
  const session = workbenchSession();
  const run = state.workbench.run ?? {};
  const steps = workbenchSteps();
  if (state.workbenchSelected && !steps.some(step => step.id === state.workbenchSelected)) {
    state.workbenchSelected = undefined;
  }
  const busy = state.workbenchBusy;
  const validation = session?.v2?.validation;
  $('#wb-state').className = `badge badge-soft badge-sm${run.running ? ' badge-success' : ''}`;
  $('#wb-state').textContent = run.running ? '运行中'
    : session ? (session.v2?.dirty ? '有未保存修改' : '就绪') : '无会话';
  $('#wb-message').textContent = run.checkpoint
    ? `等待人工确认 · ${run.checkpoint.stepId ?? ''}`
    : validation && validation.ok === false
      ? (validation.errors?.[0]?.message ?? '校验未通过')
      : '';

  const apps = session ? Object.keys(session.appPaths ?? {}) : [];
  $('#wb-session').innerHTML = session ? `
    <div class="wb-session-name">${escape(session.name || session.v2?.flow?.id || '未命名')}</div>
    <div class="mono wb-path">${escape(session.flowPath || session.directory || '')}</div>
    <div class="wb-facts">
      <span>v${escape(session.version)}</span>
      <span>${steps.length} 步</span>
      <span>${session.durationMs === undefined ? '—' : `${(session.durationMs / 1000).toFixed(1)}s`}</span>
    </div>
    ${apps.length ? `<div class="hint">${escape(apps.join(' · '))}</div>` : ''}
    <span class="badge badge-soft badge-sm">${session.v2?.dirty ? '未保存' : '已保存'}</span>`
    : '<p class="hint">客户端工作台没有打开的工作流。从下面的本地工作流里选一条。</p>';

  const items = Array.isArray(state.workbench.batch?.items) ? state.workbench.batch.items : [];
  $('#wb-library').innerHTML = items.length ? items.map(item => `
    <div class="wb-lib${item.path === session?.flowPath ? ' active' : ''}">
      <div class="wb-lib-text">
        <strong>${escape(item.name || item.flowName || item.file)}</strong>
        <span class="mono">${escape(item.file || item.path)}</span>
      </div>
      <button class="btn btn-ghost btn-xs" type="button" data-wb-open="${escape(item.path)}">打开</button>
    </div>`).join('') : '<p class="hint">客户端队列里没有 test-* 工作流；当前会话仍可直接查看和编辑。</p>';

  const entries = workbenchEntries();
  $('#wb-count').textContent = steps.length ? `${steps.length} 步` : '';
  $('#wb-timeline').innerHTML = steps.length ? steps.map((step, index) => {
    const entry = entries.get(step.id);
    return `<button type="button" class="wb-row${state.workbenchSelected === step.id ? ' active' : ''}" data-wb-step="${escape(step.id)}">
      <span class="wb-idx">${String(index + 1).padStart(2, '0')}</span>
      <span class="wb-kind">${escape(step.kind)}</span>
      <span class="wb-summary">${escape(stepSummary(step))}</span>
      <span class="wb-status">${entry?.status ? statusHtml(entry.status) : ''}</span>
      <span class="wb-time">${entry?.durationMs === undefined ? '' : `${entry.durationMs} ms`}</span>
    </button>`;
  }).join('') : '<p class="hint">没有步骤。</p>';

  const step = steps.find(item => item.id === state.workbenchSelected);
  $('#wb-step-kind').textContent = step ? step.kind : '';
  const editor = $('#wb-step-editor');
  const typing = editor.contains(document.activeElement) && editor.dataset.stepId === step?.id;
  if (!typing) {
    if (!step) {
      editor.dataset.stepId = '';
      editor.innerHTML = '<p class="hint">点一条步骤查看和修改。</p>';
    } else {
      renderStepEditor(step, steps.indexOf(step), steps.length);
    }
  }

  $('#wb-undo').disabled = busy || !session?.v2?.canUndo;
  $('#wb-redo').disabled = busy || !session?.v2?.canRedo;
  $('#wb-save').disabled = busy || !session?.v2?.dirty;
  $('#wb-dry').disabled = busy || !session;
  $('#wb-run').disabled = busy || !session || run.running === true;
  $('#wb-stop').disabled = busy || run.running !== true;
}


function stepFields(step) {
  const fields = [];
  const scope = step.scope;
  if (scope && (scope.kind === 'window' || scope.kind === 'surface')) {
    fields.push({ key: 'scope.app', label: '应用', value: scope.app ?? '' });
    fields.push({ key: 'scope.windowKey', label: '窗口标识', value: scope.windowKey ?? '' });
    fields.push({ key: 'scope.windowTitle', label: '窗口标题', value: scope.windowTitle ?? '' });
  } else if (scope?.kind === 'app') {
    fields.push({ key: 'scope.app', label: '应用', value: scope.app ?? '' });
  } else if (scope?.kind === 'file') {
    fields.push({ key: 'scope.path', label: '文件路径', value: scope.path ?? '' });
  } else if (scope?.kind === 'process') {
    fields.push({ key: 'scope.name', label: '进程名', value: scope.name ?? '' });
    fields.push({ key: 'scope.path', label: '进程路径', value: scope.path ?? '' });
  }
  if (step.target?.kind === 'element') {
    fields.push({ key: 'target.role', label: '控件角色', value: step.target.role ?? '' });
    fields.push({ key: 'target.name', label: '控件名称', value: step.target.name ?? '' });
    fields.push({ key: 'target.identifier', label: '控件标识', value: step.target.identifier ?? '' });
  }
  if (step.kind === 'type') {
    if (step.input !== undefined) fields.push({ key: 'input', label: '输入参数名', value: step.input });
    else fields.push({ key: 'text', label: '输入文本', value: step.text ?? '' });
  }
  if (step.kind === 'key') fields.push({ key: 'key', label: '按键', value: step.key ?? '' });
  if (step.kind === 'click') {
    fields.push({ key: 'count', label: '点击次数', value: String(step.count ?? 1), type: 'number' });
    fields.push({ key: 'button', label: '鼠标键', value: step.button ?? 'left', options: [['left', '左键'], ['right', '右键']] });
  }
  if (step.kind === 'wait' && step.timeoutMs !== undefined) {
    fields.push({ key: 'timeoutMs', label: '超时（毫秒）', value: String(step.timeoutMs), type: 'number' });
  }
  if (step.kind === 'scroll') {
    if (step.direction !== undefined) {
      fields.push({ key: 'direction', label: '方向', value: step.direction, options: [['up', '上'], ['down', '下'], ['left', '左'], ['right', '右']] });
    }
    if (step.amount !== undefined) fields.push({ key: 'amount', label: '幅度', value: String(step.amount), type: 'number' });
  }
  return fields;
}

function renderStepEditor(step, index, total) {
  const editor = $('#wb-step-editor');
  editor.dataset.stepId = step.id;
  const fields = stepFields(step);
  editor.innerHTML = `
    <div class="wb-step-meta mono">${escape(step.id)}${step.scope?.app ? ` · ${escape(step.scope.app)}` : ''}</div>
    ${fields.length ? `<div class="wb-form">${fields.map(field => `
      <label class="field"><span>${escape(field.label)}</span>
        ${field.options
          ? `<select class="select select-sm" data-wb-field="${field.key}">${field.options.map(([value, label]) =>
            `<option value="${escape(value)}"${value === field.value ? ' selected' : ''}>${escape(label)}</option>`).join('')}</select>`
          : `<input class="input input-sm" data-wb-field="${field.key}"${field.type === 'number' ? ' type="number"' : ''} value="${escape(field.value)}">`}
      </label>`).join('')}</div>`
      : '<p class="hint">这种步骤没有可在这里直接修改的字段；完整内容见下方 JSON，捕获缺口需要回到客户端重新拾取。</p>'}
    <div class="button-group">
      ${fields.length ? '<button class="btn btn-primary btn-sm" type="button" id="wb-step-apply">应用修改</button>' : ''}
      <button class="btn btn-sm" type="button" id="wb-step-up"${index <= 0 ? ' disabled' : ''}>上移</button>
      <button class="btn btn-sm" type="button" id="wb-step-down"${index >= total - 1 ? ' disabled' : ''}>下移</button>
      <button class="btn btn-sm btn-soft btn-error" type="button" id="wb-step-del">删除</button>
    </div>
    <details class="advanced">
      <summary>完整步骤 JSON</summary>
      <pre class="wb-step-json">${escape(JSON.stringify(step, null, 2))}</pre>
    </details>`;
}

function collectStepPatch(step) {
  const patch = {};
  const scope = () => {
    if (!patch.scope) {
      patch.scope = { kind: step.scope.kind };
      if (step.scope.surface !== undefined) patch.scope.surface = step.scope.surface;
    }
    return patch.scope;
  };
  const target = () => {
    if (!patch.target) patch.target = { kind: 'element' };
    return patch.target;
  };
  for (const node of document.querySelectorAll('#wb-step-editor [data-wb-field]')) {
    const key = node.dataset.wbField;
    const value = node.value;
    if (key.startsWith('scope.')) {
      const field = key.slice('scope.'.length);
      if (value === (step.scope?.[field] ?? '')) continue;
      scope()[field] = value;
    } else if (key.startsWith('target.')) {
      const field = key.slice('target.'.length);
      if (value === (step.target?.[field] ?? '')) continue;
      target()[field] = value === '' && (field === 'name' || field === 'identifier') ? null : value;
    } else if (key === 'count' || key === 'timeoutMs' || key === 'amount') {
      const number = Number(value);
      if (!Number.isFinite(number)) throw new Error(`${key} 必须是数字`);
      if (number === step[key]) continue;
      patch[key] = number;
    } else if (value !== (step[key] ?? '')) {
      patch[key] = value;
    }
  }
  return patch;
}

function blurWorkbenchEditor() {
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
}

async function applyStepPatch() {
  const step = workbenchSteps().find(item => item.id === state.workbenchSelected);
  if (!step || !step.scope) { toast('这条步骤没有可编辑字段', true); return; }
  let patch;
  try {
    patch = collectStepPatch(step);
  } catch (error) {
    toast(error.message, true);
    return;
  }
  if (!Object.keys(patch).length) { toast('没有修改'); return; }
  blurWorkbenchEditor();
  await workbenchAction('edit', { op: { kind: 'update', id: step.id, patch } });
}

async function editStepOp(op) {
  blurWorkbenchEditor();
  await workbenchAction('edit', { op });
}

async function loadWorkbench(clientId, quiet = false) {
  try {
    const data = await api(`/api/v1/admin/clients/${encodeURIComponent(clientId)}/workbench`);
    if (!isWorkbenchRoute(clientId)) return;
    if (state.workbenchClientId !== clientId) {
      state.workbenchClientId = clientId;
      state.workbenchSelected = undefined;
      state.workbenchReport = undefined;
    }
    state.workbench = data;
    renderWorkbench();
    startWorkbenchPoll(clientId);
  } catch (error) {
    if (!isWorkbenchRoute(clientId)) return;
    stopWorkbenchPoll();
    if (!quiet) toast(error.message, true);
    $('#wb-state').textContent = '不可用';
    $('#wb-message').textContent = error.message;
  }
}

function startWorkbenchPoll(clientId) {
  stopWorkbenchPoll();
  state.workbenchPoll = setTimeout(async () => {
    state.workbenchPoll = null;
    if (!isWorkbenchRoute(clientId)) return;
    try {
      const data = await api(`/api/v1/admin/clients/${encodeURIComponent(clientId)}/workbench`);
      if (!isWorkbenchRoute(clientId)) return;
      state.workbench = data;
      renderWorkbench();
    } catch {
      // A transient tunnel error must not stop the view from recovering.
    }
    if (isWorkbenchRoute(clientId)) startWorkbenchPoll(clientId);
  }, 1500);
}

async function workbenchAction(action, payload = {}) {
  const client = state.selectedClient;
  if (!client || state.workbenchBusy) return;
  state.workbenchBusy = true;
  $('#wb-message').textContent = action === 'run' ? '等待客户端执行…' : '处理中…';
  try {
    const result = await api(`/api/v1/admin/clients/${encodeURIComponent(client.id)}/workbench`, {
      method: 'POST', body: { action, ...payload },
    });
    if (action === 'run') {
      if (result.report) state.workbenchReport = result.report;
      toast(`运行${labels[result.report?.status] ?? ''}`);
    } else {
      if (action === 'save') toast('已保存修订');
      if (action === 'open') toast('已打开工作流');
      await loadWorkbench(client.id, true);
    }
  } catch (error) {
    toast(error.message, true);
  } finally {
    state.workbenchBusy = false;
    $('#wb-message').textContent = '';
    renderWorkbench();
  }
}



async function loadClientPage(clientId, quiet = false) {
  try {
    const data = await api(`/api/v1/admin/clients/${encodeURIComponent(clientId)}`);
    const next = currentRoute();
    if (next.view !== 'client' || next.id !== clientId) return;
    state.selectedClient = data.client;
    renderClientPage(data);
  } catch (error) {
    if (!quiet) toast(error.message, true);
    const next = currentRoute();
    if (next.view === 'client' && next.id === clientId &&
        !/missing token|unauthorized/.test(error.message)) {
      location.hash = '#/clients';
    }
  }
}

function taskGroup(task) {
  if (['queued', 'assigned', 'running', 'paused'].includes(task.state)) return 'active';
  return task.state === 'passed' ? 'passed' : 'failed';
}

function taskTerminal(task) {
  return !['queued', 'assigned', 'running', 'paused'].includes(task.state);
}

function taskRow(task) {
  const progress = `${task.counts?.passed ?? 0}/${task.counts?.total ?? 0}`;
  return `<div class="list-row">
    <span class="list-state">${statusHtml(task.state)}</span>
    <div class="list-main">
      <span class="list-title" title="${escape(task.name)}">${escape(task.name)}</span>
      <span class="list-meta">${escape(task.id)} · ${progress}${task.result ? ' · 有结果包' : ''}</span>
    </div>
    <div class="list-actions">
      <button class="btn btn-ghost btn-xs" data-open-task="${escape(task.id)}" type="button">详情</button>
      ${taskTerminal(task) ? `<button class="btn btn-ghost btn-xs btn-soft btn-error" data-delete-task="${escape(task.id)}" type="button">删除</button>` : ''}
    </div>
  </div>`;
}

function clientFlowRow(flow, selected) {
  return `<div class="list-row">
    <span class="list-state">${flow.server
      ? '✓'
      : `<input class="checkbox checkbox-sm" type="checkbox" data-flow-select="${escape(flow.sha256)}"${selected ? ' checked' : ''}>`}</span>
    <div class="list-main">
      <span class="list-title" title="${escape(flow.name)}">${escape(flow.name)}</span>
      <span class="list-meta">${shortSha(flow.sha256)} · ${formatBytes(flow.bytes)}${flow.shellCount ? ` · ${flow.shellCount} Shell` : ''}</span>
    </div>
    <div class="list-actions">
      ${flow.server ? `<button class="btn btn-ghost btn-xs" data-flow-open="${escape(flow.sha256)}" type="button">查看</button>` : '<span class="hint">未同步</span>'}
    </div>
  </div>`;
}

function renderClientPage(data) {
  state.clientPageData = data;
  $('#client-page-title').textContent = clientLabel(data.client);
  $('#client-identity-status').innerHTML = statusHtml(data.client.status);
  $('#client-identity-meta').innerHTML = [
    `<span class="mono">${escape(data.client.id)}</span>`,
    data.client.alias ? `<span>原始名称 ${escape(data.client.name)}</span>` : '',
    `<span>${escape(data.client.hostname ?? '')}</span>`,
  ].filter(Boolean).join('');
  $('#client-disable').textContent = data.client.status === 'disabled' ? '启用客户端' : '禁用客户端';
  const base = `#/clients/${encodeURIComponent(data.client.id)}`;
  $('#client-tab-overview').setAttribute('href', base);
  $('#client-tab-workbench').setAttribute('href', `${base}/workbench`);

  const counts = { all: data.tasks.length, active: 0, passed: 0, failed: 0 };
  for (const task of data.tasks) counts[taskGroup(task)] += 1;
  const filter = ['all', 'active', 'passed', 'failed'].includes(state.clientTaskFilter)
    ? state.clientTaskFilter : 'all';
  const order = { active: 0, failed: 1, passed: 2 };
  const sorted = [...data.tasks].sort((left, right) =>
    order[taskGroup(left)] - order[taskGroup(right)] ||
    right.createdAt.localeCompare(left.createdAt) ||
    left.id.localeCompare(right.id));
  const visible = filter === 'all' ? sorted : sorted.filter(task => taskGroup(task) === filter);
  const filters = [['all', '全部'], ['active', '进行中'], ['passed', '成功'], ['failed', '失败']]
    .map(([key, label]) => `<button class="btn btn-xs ${filter === key ? 'btn-primary' : 'btn-ghost'}" type="button" data-client-task-filter="${key}">${label} ${counts[key]}</button>`)
    .join('');
  const finished = counts.passed + counts.failed;
  const tasks = visible.map(taskRow).join('');
  if (state.clientFlowClient !== data.client.id) {
    state.clientFlowClient = data.client.id;
    state.clientFlowSelection = new Set();
  }
  const unsynced = data.flows.filter(flow => !flow.server);
  state.clientFlowSelection = new Set(
    [...state.clientFlowSelection].filter(sha => unsynced.some(flow => flow.sha256 === sha)),
  );
  const selectedFlows = state.clientFlowSelection;
  const flows = data.flows.map(flow => clientFlowRow(flow, selectedFlows.has(flow.sha256))).join('');
  const allSelected = unsynced.length > 0 && unsynced.every(flow => selectedFlows.has(flow.sha256));
  const syncDisabled = state.clientFlowSyncing || selectedFlows.size === 0;
  const flowControls = unsynced.length ? `
    <div class="button-group">
      <label class="check-row"><input id="client-flows-select-all" class="checkbox checkbox-sm" type="checkbox"${allSelected ? ' checked' : ''}>全选未同步 ${unsynced.length}</label>
      <button class="btn btn-xs btn-primary" type="button" data-sync-flows${syncDisabled ? ' disabled' : ''}>${state.clientFlowSyncing ? '同步中…' : `同步所选 ${selectedFlows.size}`}</button>
    </div>` : '';

  $('#client-detail').innerHTML = `
    <div class="detail-grid">
      <div class="box"><span>客户端 ID</span><strong class="mono">${escape(data.client.id)}</strong></div>
      <div class="box"><span>平台</span><strong>${escape(data.client.os)} / ${escape(data.client.arch)}</strong></div>
      <div class="box"><span>版本</span><strong>${escape(data.client.version)}</strong></div>
      <div class="box"><span>主机</span><strong>${escape(data.client.hostname)}</strong></div>
      <div class="box"><span>最后在线</span><strong>${formatTime(data.client.lastSeenAt)}</strong></div>
      <div class="box"><span>工作流</span><strong>${data.flows.length}</strong></div>
    </div>
    <div class="section-head">
      <h3><span class="sec">01</span>任务</h3>
      ${finished ? `<button class="btn btn-ghost btn-xs" type="button" data-cleanup-tasks="${escape(data.client.id)}">清理已结束 ${finished}</button>` : ''}
    </div>
    <div class="task-filters">${filters}</div>
    <div class="list-stack">${tasks || `<p class="hint">${data.tasks.length ? '这个分类下没有任务' : '没有任务'}</p>`}</div>
    <div class="section-head">
      <h3><span class="sec">02</span>本地工作流</h3>
      ${flowControls}
    </div>
    <div class="list-stack">${flows || '<p class="hint">客户端还没有上报工作流</p>'}</div>`;
}

function confirmInPage({ title, message, confirmLabel = '确认', danger = true }) {
  const dialog = $('#confirm-dialog');
  $('#confirm-title').textContent = title;
  $('#confirm-message').textContent = message;
  const ok = $('#confirm-ok');
  ok.textContent = confirmLabel;
  ok.className = `btn btn-sm ${danger ? 'btn-error' : 'btn-primary'}`;
  if (dialog.open) dialog.close();
  dialog.showModal();
  return new Promise(resolve => {
    let settled = false;
    const done = value => {
      if (settled) return;
      settled = true;
      if (dialog.open) dialog.close();
      resolve(value);
    };
    ok.addEventListener('click', () => done(true), { once: true });
    dialog.addEventListener('close', () => done(false), { once: true });
  });
}

async function deleteTask(taskId) {
  if (!state.taskDeleteConfirmSeen) {
    const ok = await confirmInPage({
      title: '删除任务',
      message: `删除任务 ${taskId}？事件日志、结果包和执行日志会一起删除。确认后本次会话内不再提示。`,
      confirmLabel: '删除',
    });
    if (!ok) return;
    state.taskDeleteConfirmSeen = true;
  }
  try {
    await api(`/api/v1/admin/tasks/${encodeURIComponent(taskId)}`, { method: 'DELETE' });
    if (state.selectedTask?.id === taskId) {
      state.selectedTask = null;
      $('#task-dialog').close();
    }
    toast('任务已删除');
    await refreshAll();
  } catch (error) {
    toast(error.message, true);
  }
}

async function cleanupClientTasks(clientId) {
  const data = state.clientPageData;
  const count = data ? data.tasks.filter(taskTerminal).length : 0;
  if (!count) return;
  if (!state.taskDeleteConfirmSeen) {
    const ok = await confirmInPage({
      title: '清理已结束任务',
      message: `清理 ${count} 个已结束任务？事件日志、结果包和执行日志会一起删除。确认后本次会话内不再提示。`,
      confirmLabel: '清理',
    });
    if (!ok) return;
    state.taskDeleteConfirmSeen = true;
  }
  try {
    const result = await api(
      `/api/v1/admin/clients/${encodeURIComponent(clientId)}/tasks?finished=1`,
      { method: 'DELETE' },
    );
    state.selectedTask = null;
    $('#task-dialog').close();
    toast(`已清理 ${result.deleted} 个任务`);
    await refreshAll();
  } catch (error) {
    toast(error.message, true);
  }
}

async function syncSelectedFlows() {
  const client = state.selectedClient;
  const data = state.clientPageData;
  if (!client || !data || state.clientFlowSyncing) return;
  const unsynced = new Set(data.flows.filter(flow => !flow.server).map(flow => flow.sha256));
  const sha256s = [...state.clientFlowSelection].filter(sha => unsynced.has(sha));
  if (!sha256s.length) return;
  state.clientFlowSyncing = true;
  renderClientPage(data);
  try {
    const result = await api(`/api/v1/admin/clients/${encodeURIComponent(client.id)}/flows/upload`, {
      method: 'POST', body: { sha256s },
    });
    toast(`已请求同步 ${result.requested} 个工作流`);
    setTimeout(() => {
      if (state.selectedClient?.id === client.id) void loadClientPage(client.id, true);
    }, 600);
  } catch (error) {
    toast(error.message, true);
  } finally {
    state.clientFlowSyncing = false;
    if (state.clientPageData) renderClientPage(state.clientPageData);
  }
}

function caseSelection() {
  return state.cases.map(sha => state.flows.find(flow => flow.sha256 === sha)).filter(Boolean);
}

function renderCasePicker() {
  state.cases = state.cases.filter(sha => state.flows.some(flow => flow.sha256 === sha));
  const rows = state.flows.map(flow => {
    const selected = state.cases.includes(flow.sha256);
    const order = state.cases.indexOf(flow.sha256);
    return `<div class="case-choice${selected ? ' selected' : ''}">
      <label class="check-row"><input class="checkbox checkbox-sm" type="checkbox" data-case-toggle="${escape(flow.sha256)}"${selected ? ' checked' : ''}${flow.gapCount ? ' disabled' : ''}>
        <span>${escape(flow.name)}<small class="mono">${escape(flow.id)} · ${flow.stepCount ?? '?'} 步${flow.gapCount ? ` · ${flow.gapCount} 缺口` : ''}</small></span></label>
      ${selected ? `<div class="case-order"><span class="mono">${order + 1}</span><button class="btn btn-ghost btn-xs" type="button" data-case-move="${escape(flow.sha256)}" data-case-delta="-1"${order === 0 ? ' disabled' : ''} title="上移">↑</button><button class="btn btn-ghost btn-xs" type="button" data-case-move="${escape(flow.sha256)}" data-case-delta="1"${order === state.cases.length - 1 ? ' disabled' : ''} title="下移">↓</button></div>` : ''}
    </div>`;
  }).join('');
  $('#case-picker').innerHTML = state.flows.length ? rows : '<p class="hint">还没有工作流。先在客户端同步本地工作流。</p>';
  const chosen = caseSelection();
  $('#case-summary').textContent = chosen.length ? `已选 ${chosen.length} 条，按序号顺序执行` : '至少选择一条工作流';
  const blocked = chosen.filter(flow => flow.gapCount);
  $('#workflow-warning').hidden = blocked.length === 0;
  $('#workflow-warning').textContent = blocked.length ? `${blocked.map(flow => flow.name).join('、')} 有未解决缺口` : '';
  $('#create-submit').disabled = chosen.length === 0 || chosen.some(flow => flow.gapCount);
  const inputsBox = $('#create-inputs')?.closest('details');
  if (inputsBox) {
    inputsBox.hidden = chosen.length !== 1;
    if (chosen.length !== 1) $('#create-inputs').value = '';
  }
}

function renderClientChoices(prefillClient) {
  const choices = state.clients.map(client => `
    <label class="choice-card">
      <input class="checkbox checkbox-sm" type="checkbox" name="client" value="${escape(client.id)}" ${client.id === prefillClient ? 'checked' : ''}>
      <span>${escape(clientLabel(client))}<small>${escape(client.id)} · ${statusHtml(client.status)}</small></span>
    </label>`).join('');
  $('#client-choices').innerHTML = choices || '<p class="hint">还没有客户端。先启动 agent 并完成 enrollment。</p>';
}

function openCreateDialog(prefillFlow, prefillClient) {
  $('#create-form').reset();
  $('#create-error').textContent = '';
  state.cases = prefillFlow ? [prefillFlow] : [];
  if (!state.cases.length) {
    const fallback = state.flows.find(flow => !flow.gapCount);
    if (fallback) state.cases = [fallback.sha256];
  }
  renderCasePicker();
  renderClientChoices(prefillClient);
  const empty = [];
  if (!state.flows.length) empty.push('还没有工作流，先从客户端同步。');
  if (!state.clients.length) empty.push('还没有客户端，先启动 agent。');
  $('#create-empty').hidden = empty.length === 0;
  $('#create-empty').textContent = empty.join(' ');
  const dialog = $('#create-dialog');
  if (!dialog.open) dialog.showModal();
}

function toggleCase(sha256, checked) {
  if (checked) {
    if (!state.cases.includes(sha256)) state.cases.push(sha256);
  } else {
    state.cases = state.cases.filter(item => item !== sha256);
  }
  renderCasePicker();
}

function moveCase(sha256, delta) {
  const index = state.cases.indexOf(sha256);
  const next = index + delta;
  if (index < 0 || next < 0 || next >= state.cases.length) return;
  [state.cases[index], state.cases[next]] = [state.cases[next], state.cases[index]];
  renderCasePicker();
}

async function createTask() {
  const flows = caseSelection();
  if (!flows.length) throw new Error('至少选择一条工作流');
  if (flows.some(flow => flow.gapCount)) throw new Error('所选工作流里有未解决的捕获缺口');
  const clientIds = [...document.querySelectorAll('#client-choices input[name="client"]:checked')].map(input => input.value);
  if (!clientIds.length) throw new Error('至少选择一个客户端');
  let inputs;
  const raw = flows.length === 1 ? $('#create-inputs').value.trim() : '';
  if (raw) {
    try { inputs = JSON.parse(raw); } catch { throw new Error('输入参数不是合法 JSON'); }
    if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs)) throw new Error('输入参数必须是 JSON 对象');
    for (const [key, value] of Object.entries(inputs)) {
      if (typeof value !== 'string') throw new Error(`输入参数 ${key} 必须是字符串`);
    }
  }
  const name = ($('#create-form [name="name"]').value || '').trim() || `回归 · ${new Date().toLocaleString('zh-CN', { hour12: false })}`;
  const result = await api('/api/v1/admin/tasks', {
    method: 'POST',
    body: {
      name, clientIds, failurePolicy: $('#failure-policy').value,
      cases: flows.map(flow => ({ flowSha256: flow.sha256, ...(inputs ? { inputs } : {}) })),
    },
  });
  $('#create-dialog').close();
  toast(`已发布 ${result.tasks.length} 个执行任务`);
  await refreshAll();
}

async function taskAction(action) {
  const task = state.selectedTask;
  if (!task) return;
  try {
    if (action === 'cancel' && !confirm(`取消任务「${task.name}」？`)) return;
    const result = await api(`/api/v1/admin/tasks/${encodeURIComponent(task.id)}/${action}`, { method: 'POST', body: {} });
    state.selectedTask = result.task;
    renderTaskDetail();
    scheduleRefresh();
  } catch (error) { toast(error.message, true); }
}

async function appendTaskStep(step) {
  const task = state.selectedTask;
  if (!task) return;
  try {
    const result = await api(`/api/v1/admin/tasks/${encodeURIComponent(task.id)}`, {
      method: 'PATCH',
      body: { revision: task.revision, appendSteps: [{ ...step, id: `a${Date.now().toString(36)}` }] },
    });
    state.selectedTask = result.task;
    renderTaskDetail();
    toast('已追加步骤，客户端会在下一步前应用');
    scheduleRefresh();
  } catch (error) { toast(error.message, true); }
}

async function uploadRelease(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const data = new FormData(form);
  const error = $('#release-error');
  error.textContent = '';
  const file = data.get('artifact');
  if (!(file instanceof File) || !file.size) { error.textContent = '请选择发布包文件'; return; }
  const button = form.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    const sha256 = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
    const metadata = {
      version: data.get('version').trim(),
      platform: data.get('platform'),
      arch: data.get('arch'),
      channel: data.get('channel'),
      filename: file.name,
      bytes: file.size,
      sha256,
      notes: (data.get('notes') || '').trim() || undefined,
      mandatory: data.get('mandatory') === 'on',
    };
    const created = await api('/api/v1/admin/releases', { method: 'POST', body: metadata });
    await api(`/api/v1/admin/releases/${encodeURIComponent(created.release.id)}/artifact`, {
      method: 'PUT', body: bytes, headers: { 'Content-Type': 'application/octet-stream' },
    });
    form.reset();
    toast('发布包已上传');
    await loadReleases();
  } catch (uploadError) {
    error.textContent = uploadError.message;
  } finally {
    button.disabled = false;
  }
}

async function connectStream() {
  if (!state.token) { setStreamStatus(false); return; }
  state.stream?.abort();
  const controller = new AbortController();
  state.stream = controller;
  try {
    const response = await fetch('/api/v1/admin/stream', {
      headers: { Authorization: `Bearer ${state.token}` }, signal: controller.signal,
    });
    if (!response.ok || !response.body) throw new Error(`stream ${response.status}`);
    setStreamStatus(true);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary;
      while ((boundary = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        handleStreamFrame(frame);
      }
    }
  } catch {
    if (!controller.signal.aborted) {
      setStreamStatus(false);
      scheduleReconnect();
    }
  }
}

function handleStreamFrame(frame) {
  let type = 'message';
  const data = [];
  for (const line of frame.split('\n')) {
    if (line.startsWith(':')) continue;
    if (line.startsWith('event:')) type = line.slice(6).trim();
    else if (line.startsWith('data:')) data.push(line.slice(5).trim());
  }
  if (!data.length) return;
  let payload;
  try { payload = JSON.parse(data.join('\n')); } catch { return; }
  if (type === 'task.event' || type === 'task.finished' || type === 'task.updated') {
    if (state.selectedTask && payload.taskId === state.selectedTask.id) {
      if (payload.task) state.selectedTask = payload.task;
      if (payload.hasLog === true) state.selectedTaskHasLog = true;
      if (payload.event) state.events.push({ at: payload.at, type: payload.event.type, data: payload.event });
      renderTaskDetail();
    }
  }
  if (type === 'task.deleted' && state.selectedTask?.id === payload.taskId) {
    state.selectedTask = null;
    $('#task-dialog').close();
  }
  if (type === 'client.online' || type === 'client.offline' || type === 'client.updated' ||
      type === 'task.created' || type === 'task.updated' || type === 'task.finished' ||
      type === 'task.deleted' || type === 'flow.updated' || type === 'release.updated' ||
      type === 'task.event') {
    scheduleRefresh();
  }
}

function scheduleReconnect() {
  clearTimeout(state.reconnectTimer);
  state.reconnectTimer = setTimeout(() => { void connectStream(); }, 3000);
}

function switchTab(tab) {
  state.activeTab = tab;
  $$('.main-tabs .tab').forEach(button => {
    const active = button.dataset.tab === tab;
    button.classList.toggle('tab-active', active);
    button.setAttribute('aria-selected', String(active));
  });
  $$('.panel').forEach(panel => panel.classList.toggle('active', panel.id === `panel-${tab}`));
}

function bind() {
  $('#token-form').addEventListener('submit', event => {
    event.preventDefault();
    const token = $('#token-input').value.trim();
    if (!token) return;
    state.token = token;
    sessionStorage.setItem('cuekeeper-admin-token', token);
    $('#token-dialog').close();
    void refreshAll().then(() => route()).then(connectStream);
  });
  $('#token-cancel').addEventListener('click', () => $('#token-dialog').close());
  $('#token-button').addEventListener('click', openToken);
  $('.main-tabs').addEventListener('click', event => {
    const button = event.target.closest('button[data-tab]');
    if (button) switchTab(button.dataset.tab);
  });
  $('#refresh-clients').addEventListener('click', () => void loadClients());
  $('#refresh-tasks').addEventListener('click', () => void loadTasks());
  $('#refresh-flows').addEventListener('click', () => void loadFlows());
  $('#refresh-releases').addEventListener('click', () => void loadReleases());
  $('#new-task').addEventListener('click', () => openCreateDialog());
  $('#new-task-from-flow').addEventListener('click', () => openCreateDialog());
  $('#task-close').addEventListener('click', () => $('#task-dialog').close());
  $('#create-close').addEventListener('click', () => $('#create-dialog').close());
  $('#confirm-cancel').addEventListener('click', () => $('#confirm-dialog').close());
  $('#flow-preview-download').addEventListener('click', () => {
    const sha256 = $('#flow-preview').dataset.sha256;
    if (!sha256) return;
    downloadWithAuth(`/api/v1/admin/flows/${encodeURIComponent(sha256)}?download=1`, 'flow.json')
      .catch(error => toast(error.message, true));
  });
  $('#create-cancel').addEventListener('click', () => $('#create-dialog').close());
  $('#task-pause').addEventListener('click', () => void taskAction('pause'));
  $('#task-resume').addEventListener('click', () => void taskAction('resume'));
  $('#task-cancel').addEventListener('click', () => void taskAction('cancel'));
  $('#task-append-wait').addEventListener('click', () => {
    void appendTaskStep({ kind: 'wait', name: '等待', durationMs: 1000 });
  });
  $('#task-append-shell').addEventListener('click', () => {
    const command = prompt('要追加的 Shell 命令（在客户端本机执行）');
    if (command?.trim()) {
      void appendTaskStep({ kind: 'shell', name: '追加命令', command: command.trim(), timeoutMs: 30000 });
    }
  });
  $('#create-form').addEventListener('submit', event => {
    event.preventDefault();
    createTask().catch(error => { $('#create-error').textContent = error.message; });
  });
  $('#release-form').addEventListener('submit', uploadRelease);

  document.addEventListener('click', event => {
    const move = event.target.closest('[data-case-move]');
    if (move) { moveCase(move.dataset.caseMove, Number(move.dataset.caseDelta)); return; }
    const fpStep = event.target.closest('[data-fp-step]');
    if (fpStep) {
      event.preventDefault();
      state.flowPreviewSelected = Number(fpStep.dataset.fpStep);
      if (state.flowPreview) renderFlowPreview(state.flowPreview, state.flowPreviewSha);
      return;
    }
    const syncFlows = event.target.closest('[data-sync-flows]');
    if (syncFlows) {
      event.preventDefault();
      void syncSelectedFlows();
      return;
    }
    const taskFilter = event.target.closest('[data-client-task-filter]');
    if (taskFilter) {
      event.preventDefault();
      state.clientTaskFilter = taskFilter.dataset.clientTaskFilter;
      if (state.clientPageData) renderClientPage(state.clientPageData);
      return;
    }
    const deleteTaskButton = event.target.closest('[data-delete-task]');
    if (deleteTaskButton) {
      event.preventDefault();
      void deleteTask(deleteTaskButton.dataset.deleteTask);
      return;
    }
    const cleanupTasks = event.target.closest('[data-cleanup-tasks]');
    if (cleanupTasks) {
      event.preventDefault();
      void cleanupClientTasks(cleanupTasks.dataset.cleanupTasks);
      return;
    }
    const wbOpen = event.target.closest('[data-wb-open]');
    if (wbOpen) {
      event.preventDefault();
      void workbenchAction('open', { path: wbOpen.dataset.wbOpen });
      return;
    }
    const wbStep = event.target.closest('[data-wb-step]');
    if (wbStep) {
      event.preventDefault();
      state.workbenchSelected = wbStep.dataset.wbStep;
      renderWorkbench();
      return;
    }
    if (event.target.closest('#wb-step-apply')) {
      event.preventDefault();
      void applyStepPatch();
      return;
    }
    if (event.target.closest('#wb-step-del')) {
      event.preventDefault();
      const step = workbenchSteps().find(item => item.id === state.workbenchSelected);
      if (step && confirm(`删除步骤 ${step.id}？`)) void editStepOp({ kind: 'delete', id: step.id });
      return;
    }
    if (event.target.closest('#wb-step-up') || event.target.closest('#wb-step-down')) {
      event.preventDefault();
      const steps = workbenchSteps();
      const index = steps.findIndex(item => item.id === state.workbenchSelected);
      if (index >= 0) {
        const toIndex = index + (event.target.closest('#wb-step-up') ? -1 : 1);
        if (toIndex >= 0 && toIndex < steps.length) {
          void editStepOp({ kind: 'move', id: steps[index].id, toIndex });
        }
      }
      return;
    }
    const taskLog = event.target.closest('[data-task-log]');
    if (taskLog) {
      event.preventDefault();
      downloadWithAuth(
        `/api/v1/admin/tasks/${encodeURIComponent(taskLog.dataset.taskLog)}/log`,
        `${taskLog.dataset.taskLog}.log`,
      ).catch(error => toast(error.message, true));
      return;
    }
    const task = event.target.closest('[data-open-task]');
    if (task) { event.preventDefault(); void openTask(task.dataset.openTask); return; }
    const flowOpen = event.target.closest('[data-flow-open]');
    if (flowOpen) {
      event.preventDefault();
      void previewFlow(flowOpen.dataset.flowOpen);
      return;
    }
    const flowDispatch = event.target.closest('[data-flow-dispatch]');
    if (flowDispatch) { event.preventDefault(); openCreateDialog(flowDispatch.dataset.flowDispatch); return; }
    const report = event.target.closest('[data-report-task]');
    if (report) {
      event.preventDefault();
      downloadWithAuth(`/api/v1/admin/tasks/${encodeURIComponent(report.dataset.reportTask)}/report`, 'task-report')
        .catch(error => toast(error.message, true));
      return;
    }
    const viewer = event.target.closest('[data-viewer-task]');
    if (viewer) {
      event.preventDefault();
      openWithAuth(`/api/v1/admin/tasks/${encodeURIComponent(viewer.dataset.viewerTask)}/viewer`)
        .catch(error => toast(error.message, true));
      return;
    }
    const download = event.target.closest('[data-download]');
    if (download) {
      event.preventDefault();
      downloadWithAuth(`/api/v1/admin/releases/${encodeURIComponent(download.dataset.download)}/artifact`)
        .catch(error => toast(error.message, true));
    }
  });

  $('#client-alias').addEventListener('click', async () => {
    const client = state.selectedClient;
    if (!client) return;
    const value = prompt('客户端别名（留空恢复 enrollment 名称）', client.alias ?? '');
    if (value === null) return;
    try {
      const result = await api(`/api/v1/admin/clients/${encodeURIComponent(client.id)}`, {
        method: 'PATCH', body: { alias: value.trim() },
      });
      state.selectedClient = result.client;
      toast('别名已更新');
      await refreshAll();
    } catch (error) { toast(error.message, true); }
  });
  $('#client-disable').addEventListener('click', async () => {
    if (!state.selectedClient) return;
    const disabled = state.selectedClient.status !== 'disabled';
    try {
      const result = await api(`/api/v1/admin/clients/${encodeURIComponent(state.selectedClient.id)}`, {
        method: 'PATCH', body: { disabled },
      });
      state.selectedClient = result.client;
      $('#client-disable').textContent = result.client.status === 'disabled' ? '启用客户端' : '禁用客户端';
      toast(disabled ? '客户端已禁用' : '客户端已启用');
      await refreshAll();
    } catch (error) { toast(error.message, true); }
  });
  $('#client-new-task').addEventListener('click', () => {
    openCreateDialog(undefined, state.selectedClient?.id);
  });
  $('#wb-undo').addEventListener('click', () => void workbenchAction('undo'));
  $('#wb-redo').addEventListener('click', () => void workbenchAction('redo'));
  $('#wb-save').addEventListener('click', () => void workbenchAction('save'));
  $('#wb-dry').addEventListener('click', () => void workbenchAction('run', { mode: 'dry-run' }));
  $('#wb-run').addEventListener('click', () => {
    const session = workbenchSession();
    if (!session) return;
    if (session.v2?.dirty) {
      toast('有未保存的修改，先保存再实时回放', true);
      return;
    }
    if (!confirm(`将在客户端实时回放「${session.name || session.v2?.flow?.id || ''}」。确认开始？`)) return;
    void workbenchAction('run', {
      mode: 'live', confirm: true,
      ...(session.v2?.live ? { target: session.v2.live } : {}),
    });
  });
  $('#wb-stop').addEventListener('click', () => void workbenchAction('stop'));
  document.addEventListener('change', event => {
    const caseToggle = event.target.closest('[data-case-toggle]');
    if (caseToggle) { toggleCase(caseToggle.dataset.caseToggle, caseToggle.checked); return; }
    const select = event.target.closest('[data-flow-select]');
    if (select) {
      if (select.checked) state.clientFlowSelection.add(select.dataset.flowSelect);
      else state.clientFlowSelection.delete(select.dataset.flowSelect);
      if (state.clientPageData) renderClientPage(state.clientPageData);
      return;
    }
    if (event.target.id === 'client-flows-select-all' && state.clientPageData) {
      const unsynced = state.clientPageData.flows.filter(flow => !flow.server);
      state.clientFlowSelection = event.target.checked
        ? new Set(unsynced.map(flow => flow.sha256))
        : new Set();
      renderClientPage(state.clientPageData);
    }
  });
  window.addEventListener('hashchange', () => { void route(); });
}

async function start() {
  bind();
  if (!state.token) { openToken(); return; }
  await refreshAll();
  await route();
  await connectStream();
}

start();
