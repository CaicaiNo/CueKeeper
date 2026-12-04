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
  selectedClient: null,
  events: [],
  stream: null,
  reconnectTimer: null,
  refreshTimer: null,
  activeTab: 'clients',
};

const labels = {
  online: '在线', offline: '离线', busy: '忙碌', disabled: '已禁用',
  queued: '排队中', assigned: '已分配', running: '运行中', paused: '已暂停',
  passed: '通过', failed: '失败', blocked: '阻塞', cancelled: '已取消', interrupted: '已中断',
  pending: '待执行', skipped: '跳过', draft: '草稿', ready: '可下载',
  'task.started': '任务开始', 'task.progress': '进度', 'step.started': '步骤开始',
  'step.output': '输出', 'flow.step': '流程步骤', 'step.finished': '步骤完成',
  'task.finished': '任务结束', 'task.created': '任务创建', 'task.assigned': '任务下发',
  'task.updated': '任务更新', 'task.paused': '任务暂停', 'task.resumed': '任务继续',
  'task.cancelled': '任务取消', 'task.result': '结果回传',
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
  return `<span class="status ${escape(value)}">${escape(labels[value] ?? value)}</span>`;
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

function renderTasks() {
  const body = $('#tasks-body');
  if (!state.tasks.length) {
    body.innerHTML = '<tr><td colspan="7" class="empty">还没有任务。从「工作流」页下发一条工作流。</td></tr>';
    return;
  }
  body.innerHTML = state.tasks.map(task => `
    <tr>
      <td>${statusHtml(task.state)}</td>
      <td>${escape(task.name)}<div class="mono">${escape(task.flowName || task.flowId || task.id)}</div></td>
      <td>${escape(clientLabel(state.clients.find(client => client.id === task.clientId) ?? { id: task.clientId }))}</td>
      <td>${progressHtml(task)}</td>
      <td>${resultHtml(task)}</td>
      <td>${formatTime(task.createdAt)}</td>
      <td><button class="btn btn-sm" data-open-task="${escape(task.id)}" type="button">详情</button></td>
    </tr>`).join('');
}

async function loadFlows() {
  const data = await api('/api/v1/admin/flows');
  state.flows = data.flows;
  renderFlows();
}

function flowMeta(flow) {
  const parts = [`${flow.stepCount ?? '?'} 步`];
  if (flow.shellCount) parts.push(`${flow.shellCount} 个 Shell`);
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
      <td>${escape(flowMeta(flow))}${flow.shellCount ? ' <span class="badge badge-soft badge-warning badge-xs">Shell</span>' : ''}</td>
      <td>${formatBytes(flow.bytes)}</td>
      <td>${escape(flow.sourceClientId || '–')}</td>
      <td>${formatTime(flow.updatedAt)}</td>
      <td>
        <div class="button-group">
          <button class="btn btn-ghost btn-xs" data-flow-open="${escape(flow.sha256)}" type="button">查看</button>
          <button class="btn btn-primary btn-xs" data-flow-dispatch="${escape(flow.sha256)}" type="button">下发</button>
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

async function openTask(taskId) {
  try {
    const [detail, events] = await Promise.all([
      api(`/api/v1/admin/tasks/${encodeURIComponent(taskId)}`),
      api(`/api/v1/admin/tasks/${encodeURIComponent(taskId)}/events?limit=300`),
    ]);
    state.selectedTask = detail.task;
    state.selectedClient = detail.client;
    state.events = events.events;
    renderTaskDetail();
    const dialog = $('#task-dialog');
    if (!dialog.open) dialog.showModal();
  } catch (error) { toast(error.message, true); }
}

function renderTaskDetail() {
  const task = state.selectedTask;
  if (!task) return;
  $('#task-dialog-title').textContent = task.name;
  const done = task.counts.passed + task.counts.failed + task.counts.blocked + task.counts.skipped;
  const percent = task.counts.total ? Math.round(done / task.counts.total * 100) : 0;
  const steps = task.stepStates.map((step, index) => {
    const spec = task.steps[index] || {};
    const flowSteps = (step.flowSteps || []).map(entry => `
      <div class="mono">${escape(entry.id)} · ${escape(entry.kind)} · ${escape(labels[entry.status] || entry.status)}${entry.code ? ` · ${escape(entry.code)}` : ''}${entry.message ? ` — ${escape(entry.message)}` : ''}</div>`).join('');
    const output = [step.stdout, step.stderr].filter(Boolean).join('\n');
    return `
      <div class="step-line">
        <span class="index">${index + 1}</span>
        <span class="kind">${escape(step.kind)}</span>
        <div>
          <strong>${escape(spec.name || step.stepId)}</strong>
          ${spec.kind === 'shell' ? `<div class="mono">${escape(spec.command || (spec.argv || []).join(' '))}</div>` : ''}
          ${spec.kind === 'flow' ? `<div class="mono">${escape(spec.flowId)} · ${shortSha(spec.flowSha256)}</div>` : ''}
          ${step.code || step.message ? `<div class="message">${escape(step.code || '')}${step.message ? ` — ${escape(step.message)}` : ''}</div>` : ''}
          ${flowSteps ? `<div class="message">${flowSteps}</div>` : ''}
          ${output ? `<pre>${escape(output.slice(0, 4000))}</pre>` : ''}
        </div>
        <div>${statusHtml(step.state)}</div>
      </div>`;
  }).join('');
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
      </div>
    </div>` : '';
  $('#task-detail').innerHTML = `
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
  $('#client-remote').hidden = !workbench;
}

async function route() {
  const next = currentRoute();
  if (next.view === 'client') {
    showClientRoute(true);
    setClientView(next.workbench === true);
    await loadClientPage(next.id);
    if (next.workbench === true) await openWorkbench(next.id);
    return;
  }
  showClientRoute(false);
  if (location.hash === '#/clients' || location.hash === '') state.activeTab = 'clients';
  switchTab(state.activeTab);
}

async function openWorkbench(clientId, force = false) {
  const frame = $('#client-frame');
  if (!force && frame.dataset.clientId === clientId && frame.getAttribute('src')) return;
  try {
    const { url } = await api(`/api/v1/admin/clients/${encodeURIComponent(clientId)}/remote`, {
      method: 'POST', body: {},
    });
    frame.dataset.clientId = clientId;
    frame.src = url;
  } catch (error) {
    toast(error.message, true);
    location.hash = `#/clients/${encodeURIComponent(clientId)}`;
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

function renderClientPage(data) {
  $('#client-page-title').textContent = clientLabel(data.client);
  $('#client-disable').textContent = data.client.status === 'disabled' ? '启用客户端' : '禁用客户端';
  const base = `#/clients/${encodeURIComponent(data.client.id)}`;
  $('#client-tab-overview').setAttribute('href', base);
  $('#client-tab-workbench').setAttribute('href', `${base}/workbench`);
  const tasks = data.tasks.map(task => `
    <div class="step-line">
      <span class="index">${statusHtml(task.state)}</span>
      <span class="kind">${escape(task.flowName || task.flowId || task.name)}</span>
      <div class="mono">${escape(task.id)} · ${task.counts.passed}/${task.counts.total}${task.result ? ' · 有结果包' : ''}</div>
      <button class="btn btn-ghost btn-xs" data-open-task="${escape(task.id)}" type="button">详情</button>
    </div>`).join('');
  const flows = data.flows.map(flow => `
    <div class="step-line">
      <span class="index">${flow.server ? '✓' : '…'}</span>
      <span class="kind">${escape(flow.name)}</span>
      <div class="mono">${shortSha(flow.sha256)} · ${formatBytes(flow.bytes)}${flow.shellCount ? ` · ${flow.shellCount} Shell` : ''}</div>
      ${flow.server ? `<button class="btn btn-ghost btn-xs" data-flow-open="${escape(flow.sha256)}" type="button">查看</button>` : '<span class="hint">未同步</span>'}
    </div>`).join('');
  $('#client-detail').innerHTML = `
    <div class="detail-grid">
      <div class="box"><span>状态</span><strong>${statusHtml(data.client.status)}</strong></div>
      <div class="box"><span>客户端 ID</span><strong class="mono">${escape(data.client.id)}</strong></div>
      <div class="box"><span>名称</span><strong>${escape(data.client.name)}</strong></div>
      <div class="box"><span>平台</span><strong>${escape(data.client.os)} / ${escape(data.client.arch)}</strong></div>
      <div class="box"><span>版本</span><strong>${escape(data.client.version)}</strong></div>
      <div class="box"><span>主机</span><strong>${escape(data.client.hostname)}</strong></div>
      <div class="box"><span>最后在线</span><strong>${formatTime(data.client.lastSeenAt)}</strong></div>
      <div class="box"><span>工作流</span><strong>${data.flows.length}</strong></div>
    </div>
    <h3><span class="sec">01</span>任务</h3>
    <div class="steps">${tasks || '<p class="hint">没有任务</p>'}</div>
    <h3><span class="sec">02</span>本地工作流</h3>
    <div class="steps">${flows || '<p class="hint">客户端还没有上报工作流</p>'}</div>`;
}

function selectedWorkflow() {
  const sha = $('#workflow-select').value;
  return state.flows.find(flow => flow.sha256 === sha);
}

function renderClientChoices(prefillClient) {
  const choices = state.clients.map(client => `
    <label class="choice-card">
      <input class="checkbox checkbox-sm" type="checkbox" name="client" value="${escape(client.id)}" ${client.id === prefillClient ? 'checked' : ''}>
      <span>${escape(clientLabel(client))}<small>${escape(client.id)} · ${statusHtml(client.status)}</small></span>
    </label>`).join('');
  $('#client-choices').innerHTML = choices || '<p class="hint">还没有客户端。先启动 agent 并完成 enrollment。</p>';
}

function renderWorkflowMeta() {
  const flow = selectedWorkflow();
  if (!flow) {
    $('#workflow-meta').innerHTML = '<span class="badge badge-soft badge-warning">没有可用工作流</span>';
    return;
  }
  $('#workflow-meta').innerHTML = `
    <span class="badge badge-soft">${escape(flow.id)}</span>
    <span class="badge badge-soft">${flow.stepCount ?? '?'} 步</span>
    ${flow.shellCount ? `<span class="badge badge-soft badge-warning">${flow.shellCount} 个 Shell</span>` : ''}
    <span class="badge badge-soft">${formatBytes(flow.bytes)}</span>
    <span class="mono">${shortSha(flow.sha256)}</span>`;
}

function openCreateDialog(prefillFlow, prefillClient) {
  $('#create-form').reset();
  $('#create-error').textContent = '';
  const flows = state.flows;
  $('#workflow-select').innerHTML = flows.length
    ? flows.map(flow => `<option value="${escape(flow.sha256)}" ${flow.sha256 === prefillFlow ? 'selected' : ''}>${escape(flow.name)} · ${escape(flow.id)}${flow.shellCount ? ' · Shell' : ''}</option>`).join('')
    : '<option value="">没有可用工作流</option>';
  if (!prefillFlow && flows[0]) $('#workflow-select').value = flows[0].sha256;
  renderClientChoices(prefillClient);
  renderWorkflowMeta();
  const empty = [];
  if (!flows.length) empty.push('还没有工作流，先从客户端同步。');
  if (!state.clients.length) empty.push('还没有客户端，先启动 agent。');
  $('#create-empty').hidden = empty.length === 0;
  $('#create-empty').textContent = empty.join(' ');
  const dialog = $('#create-dialog');
  if (!dialog.open) dialog.showModal();
}

async function createTask() {
  const flow = selectedWorkflow();
  if (!flow) throw new Error('请选择工作流');
  const clientIds = [...document.querySelectorAll('#client-choices input[name="client"]:checked')].map(input => input.value);
  if (!clientIds.length) throw new Error('至少选择一个客户端');
  let inputs;
  const raw = $('#create-inputs').value.trim();
  if (raw) {
    try {
      inputs = JSON.parse(raw);
    } catch {
      throw new Error('输入参数不是合法 JSON');
    }
    if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs)) throw new Error('输入参数必须是 JSON 对象');
    for (const [key, value] of Object.entries(inputs)) {
      if (typeof value !== 'string') throw new Error(`输入参数 ${key} 必须是字符串`);
    }
  }
  const name = ($('#create-form [name="name"]').value || '').trim() || `${flow.name} · ${new Date().toLocaleString('zh-CN', { hour12: false })}`;
  const result = await api('/api/v1/admin/tasks', {
    method: 'POST',
    body: { name, clientIds, flowSha256: flow.sha256, ...(inputs ? { inputs } : {}) },
  });
  $('#create-dialog').close();
  toast(`已下发 ${result.tasks.length} 个任务`);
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
      if (payload.event) state.events.push({ at: payload.at, type: payload.event.type, data: payload.event });
      renderTaskDetail();
    }
  }
  if (type === 'client.online' || type === 'client.offline' || type === 'client.updated' ||
      type === 'task.created' || type === 'task.updated' || type === 'task.finished' ||
      type === 'flow.updated' || type === 'release.updated' || type === 'task.event') {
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
  $('#new-task-from-flow').addEventListener('click', () => openCreateDialog(state.flows[0]?.sha256));
  $('#task-close').addEventListener('click', () => $('#task-dialog').close());
  $('#create-close').addEventListener('click', () => $('#create-dialog').close());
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
  $('#workflow-select').addEventListener('change', renderWorkflowMeta);
  $('#create-form').addEventListener('submit', event => {
    event.preventDefault();
    createTask().catch(error => { $('#create-error').textContent = error.message; });
  });
  $('#release-form').addEventListener('submit', uploadRelease);

  document.addEventListener('click', event => {
    const task = event.target.closest('[data-open-task]');
    if (task) { event.preventDefault(); void openTask(task.dataset.openTask); return; }
    const flowOpen = event.target.closest('[data-flow-open]');
    if (flowOpen) {
      event.preventDefault();
      downloadWithAuth(`/api/v1/admin/flows/${encodeURIComponent(flowOpen.dataset.flowOpen)}?download=1`, 'flow.json')
        .catch(error => toast(error.message, true));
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
  $('#client-sync').addEventListener('click', async () => {
    if (!state.selectedClient) return;
    try {
      await api(`/api/v1/admin/clients/${encodeURIComponent(state.selectedClient.id)}/sync`, { method: 'POST', body: {} });
      toast('已请求客户端同步工作流');
    } catch (error) { toast(error.message, true); }
  });
  $('#client-new-task').addEventListener('click', () => {
    openCreateDialog(undefined, state.selectedClient?.id);
  });
  $('#client-frame-reload').addEventListener('click', () => {
    if (state.selectedClient) void openWorkbench(state.selectedClient.id, true);
  });
  $('#client-frame-open').addEventListener('click', () => {
    const frame = $('#client-frame');
    if (frame.getAttribute('src')) window.open(frame.src, '_blank', 'noopener');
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
