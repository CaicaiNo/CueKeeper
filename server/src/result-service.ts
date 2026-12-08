import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { reportCheck } from '../../shared/src/contracts.js';
import { reportV2Check } from '../../shared/src/contracts-v2.js';
import type { TaskRecord, TaskResult } from '../../shared/src/protocol.js';
import { limits } from '../../shared/src/protocol.js';
import type { ServerStore } from './server-store.js';
import { writeFileAtomic } from './server-store.js';
import { validateBundle } from './server-bundle.js';
import type { TaskService } from './task-service.js';
import { errors, escapeHtml, HttpError, readBody } from './http.js';

const viewerCsp = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; " +
  "base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

function digest(bytes: Uint8Array) {
  return createHash('sha256').update(bytes).digest('hex');
}

function reportSummary(value: unknown) {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.flowId !== 'string' || typeof record.flowSha256 !== 'string' ||
      typeof record.status !== 'string' || typeof record.mode !== 'string') return undefined;
  if (record.status !== 'passed' && record.status !== 'failed' && record.status !== 'blocked') return undefined;
  if (record.mode !== 'replay' && record.mode !== 'dry-run') return undefined;
  return {
    flowId: record.flowId,
    flowSha256: record.flowSha256,
    status: record.status as TaskResult['status'],
    mode: record.mode as TaskResult['mode'],
  };
}

const reportTone: Record<string, 'ok' | 'bad' | 'warn' | 'muted' | 'info'> = {
  passed: 'ok', resolved: 'ok', verified: 'ok',
  failed: 'bad', cancelled: 'bad', interrupted: 'bad',
  blocked: 'warn', unverified: 'warn',
  skipped: 'muted',
};
const reportStatusText: Record<string, string> = {
  passed: '通过', resolved: '已解析', verified: '已验证',
  failed: '失败', blocked: '阻塞', skipped: '跳过', unverified: '未验证',
  cancelled: '已取消', interrupted: '已中断', pending: '待执行', running: '运行中',
};
function reportToneOf(status: unknown) {
  return reportTone[String(status ?? '')] ?? 'info';
}
function reportMs(value: unknown) {
  const number = Number(value);
  return Number.isFinite(number) ? `${number} ms` : '';
}
function reportOffset(value: unknown) {
  const number = Number(value);
  if (!Number.isFinite(number)) return '';
  return number >= 1_000 ? `+${(number / 1_000).toFixed(2)}s` : `+${number} ms`;
}
function reportScope(scope: unknown) {
  if (!scope || typeof scope !== 'object') return '';
  const value = scope as Record<string, unknown>;
  const parts: string[] = [];
  if (typeof value.app === 'string') parts.push(value.app);
  if (typeof value.windowTitle === 'string') parts.push(value.windowTitle);
  if (typeof value.surface === 'string') parts.push(value.surface);
  if (typeof value.path === 'string') parts.push(value.path);
  if (typeof value.name === 'string' && value.app === undefined) parts.push(value.name);
  return parts.join(' · ');
}

function jsonViewer(report: unknown, task: TaskRecord, log?: string) {
  const record = report && typeof report === 'object' ? report as Record<string, unknown> : {};
  const entries = Array.isArray(record.entries) ? record.entries as Array<Record<string, unknown>> : [];
  const status = String(record.status ?? '');
  const mode = String(record.mode ?? '');
  const flowId = String(record.flowId ?? task.flowId ?? '');
  const startedAt = String(record.startedAt ?? '');
  const maxDuration = Math.max(1, ...entries.map(entry => Number(entry.durationMs) || 0));
  const totalMs = Math.max(0, ...entries.map(entry => (Number(entry.atMs) || 0) + (Number(entry.durationMs) || 0)));
  const counts = { ok: 0, bad: 0, warn: 0, other: 0 };
  for (const entry of entries) {
    const tone = reportToneOf(entry.status);
    if (tone === 'ok') counts.ok += 1;
    else if (tone === 'bad') counts.bad += 1;
    else if (tone === 'warn') counts.warn += 1;
    else counts.other += 1;
  }
  const strip = entries.map(entry => {
    const width = Math.max(1, Number(entry.durationMs) || 0);
    return `<span class="seg ${reportToneOf(entry.status)}" style="flex:${width}" title="${escapeHtml(String(entry.id ?? ''))}"></span>`;
  }).join('');
  const items = entries.map((entry, index) => {
    const tone = reportToneOf(entry.status);
    const statusText = reportStatusText[String(entry.status ?? '')] ?? String(entry.status ?? '');
    const scope = reportScope(entry.scope);
    const message = [entry.code, entry.message].filter(value => typeof value === 'string' && value)
      .map(value => escapeHtml(String(value))).join(' — ');
    const duration = Number(entry.durationMs) || 0;
    const barWidth = Math.max(2, Math.round(duration / maxDuration * 100));
    return `<li class="entry ${tone}">
      <div class="rail"><i class="dot"></i></div>
      <div class="card">
        <div class="row">
          <span class="idx">${String(index + 1).padStart(2, '0')}</span>
          <span class="kind">${escapeHtml(String(entry.kind ?? 'step'))}</span>
          <span class="chip ${tone}">${escapeHtml(statusText)}</span>
          <span class="time">${escapeHtml(reportOffset(entry.atMs))}${entry.atMs === undefined ? '' : ' · '}${escapeHtml(reportMs(entry.durationMs))}</span>
        </div>
        <div class="idline">
          <span class="mono">${escapeHtml(String(entry.id ?? ''))}</span>
          ${scope ? `<span class="scope">${escapeHtml(scope)}</span>` : ''}
        </div>
        ${message ? `<div class="msg">${message}</div>` : ''}
        ${duration > 0 ? `<div class="bar"><i class="${tone}" style="width:${barWidth}%"></i></div>` : ''}
        <details><summary>字段</summary><pre>${escapeHtml(JSON.stringify(entry, null, 2))}</pre></details>
      </div>
    </li>`;
  }).join('');
  return `<!doctype html><html lang="zh"><meta charset="utf-8"><title>${escapeHtml(task.name)}</title>
<style>
:root{color-scheme:dark}
body{margin:0;background:#0f1216;color:#e6e9ef;font:13px/1.55 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;padding:28px 24px 48px}
.wrap{max-width:980px;margin:0 auto}
.kicker{color:#8d96a8;font:10.5px ui-monospace,Menlo,monospace;letter-spacing:.08em;text-transform:uppercase}
h1{font-size:20px;margin:6px 0 4px;letter-spacing:-.01em}
.sub{color:#8d96a8;font-size:11.5px;margin-bottom:16px;word-break:break-all}
.meta{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-bottom:10px}
.pill{border:1px solid #2a2f3a;border-radius:999px;padding:2px 9px;font-size:10.5px;color:#aab3c2}
.mono{font-family:ui-monospace,Menlo,monospace;font-size:10.5px;color:#8d96a8}
.chip{display:inline-flex;align-items:center;gap:6px;border-radius:999px;padding:1px 9px;font-size:10.5px;border:1px solid transparent}
.chip::before{content:"";width:6px;height:6px;border-radius:50%;background:currentColor;flex:none}
.chip.ok{color:#5fd38b;background:#12261a;border-color:#1f4a31}
.chip.bad{color:#ff7a7a;background:#2a1416;border-color:#57262b}
.chip.warn{color:#f2b84b;background:#2a2110;border-color:#54401a}
.chip.muted{color:#8d96a8;background:#171b21;border-color:#2a2f3a}
.chip.info{color:#7aa2ff;background:#141b2c;border-color:#26375c}
.strip{display:flex;gap:2px;height:8px;margin:14px 0 26px;border-radius:999px;overflow:hidden;background:#171b21}
.seg{min-width:3px;border-radius:2px;background:#3a4150}
.seg.ok{background:#3fa86b}.seg.bad{background:#d05252}.seg.warn{background:#c79a3a}.seg.muted{background:#4a5160}.seg.info{background:#4c6fbd}
.timeline{list-style:none;margin:0;padding:0;position:relative}
.timeline::before{content:"";position:absolute;left:10px;top:4px;bottom:4px;width:2px;background:linear-gradient(#2a2f3a,#2a2f3a 92%,transparent)}
.entry{display:grid;grid-template-columns:22px minmax(0,1fr);gap:12px;padding-bottom:14px;position:relative}
.rail{position:relative}
.dot{position:absolute;left:3px;top:15px;width:12px;height:12px;border-radius:50%;background:#3a4150;border:2px solid #0f1216;box-shadow:0 0 0 1px #2a2f3a}
.entry.ok .dot{background:#3fa86b}.entry.bad .dot{background:#d05252}.entry.warn .dot{background:#c79a3a}.entry.muted .dot{background:#4a5160}.entry.info .dot{background:#4c6fbd}
.card{background:#151a20;border:1px solid #232a34;border-radius:12px;padding:11px 13px}
.entry.ok .card{border-color:#1f3a2b}
.entry.bad .card{border-color:#4a2429}
.entry.warn .card{border-color:#4a3a1d}
.row{display:flex;align-items:center;gap:9px;flex-wrap:wrap}
.idx{color:#5f6b7c;font:10px ui-monospace,Menlo,monospace}
.kind{color:#7aa2ff;font:10.5px ui-monospace,Menlo,monospace}
.time{margin-left:auto;color:#8d96a8;font:10px ui-monospace,Menlo,monospace}
.idline{display:flex;flex-wrap:wrap;gap:8px;align-items:baseline;margin-top:5px}
.scope{color:#aab3c2;font-size:10.5px}
.msg{margin-top:6px;color:#c9d1de;font-size:11.5px;white-space:pre-wrap;word-break:break-word}
.bar{height:4px;border-radius:999px;background:#1e242c;margin-top:8px;overflow:hidden}
.bar i{display:block;height:100%;border-radius:999px;background:#3fa86b}
.bar i.bad{background:#d05252}.bar i.warn{background:#c79a3a}.bar i.muted{background:#4a5160}.bar i.info{background:#4c6fbd}
details{margin-top:7px}
summary{color:#8d96a8;font-size:10.5px;cursor:pointer}
pre{margin:6px 0 0;background:#0f1216;border:1px solid #232a34;border-radius:9px;padding:9px;overflow:auto;font:10px/1.45 ui-monospace,Menlo,monospace;color:#aab3c2}
.empty{color:#8d96a8;border:1px dashed #2a2f3a;border-radius:12px;padding:24px;text-align:center}
.log{margin-top:26px;border-top:1px solid #232a34;padding-top:18px}
.log-head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:8px}
.log-head h2{font-size:14px;margin:0;color:#e6e9ef}
.log-head a{color:#7aa2ff;font-size:11px;text-decoration:none}
.log-body{margin:0;background:#0f1216;border:1px solid #232a34;border-radius:9px;padding:10px;font:10px/1.45 ui-monospace,Menlo,monospace;color:#aab3c2;max-height:520px;overflow:auto;white-space:pre-wrap}
</style>
<div class="wrap">
  <div class="kicker">工作流报告 · ${escapeHtml(mode || 'report')}</div>
  <h1>${escapeHtml(task.name)}</h1>
  <div class="sub">${escapeHtml(task.clientId)} · ${escapeHtml(flowId)} · ${escapeHtml(startedAt)}</div>
  <div class="meta">
    <span class="chip ${reportToneOf(status)}">${escapeHtml(reportStatusText[status] ?? (status || '未知'))}</span>
    <span class="pill">${entries.length} 步</span>
    <span class="pill">总耗时 ${escapeHtml(reportMs(totalMs))}</span>
    ${counts.ok ? `<span class="pill">通过 ${counts.ok}</span>` : ''}
    ${counts.bad ? `<span class="pill">失败 ${counts.bad}</span>` : ''}
    ${counts.warn ? `<span class="pill">阻塞 ${counts.warn}</span>` : ''}
    ${counts.other ? `<span class="pill">其他 ${counts.other}</span>` : ''}
    ${typeof record.flowSha256 === 'string' ? `<span class="mono">${escapeHtml(record.flowSha256.slice(0, 16))}…</span>` : ''}
  </div>
  ${entries.length ? `<div class="strip">${strip}</div>` : ''}
  ${entries.length ? `<ol class="timeline">${items}</ol>` : '<div class="empty">报告里没有步骤明细</div>'}
  ${log ? `<section class="log">
    <div class="log-head"><h2>脚本执行日志</h2><a download="${escapeHtml(task.id)}.log" href="data:text/plain;charset=utf-8;base64,${Buffer.from(log, 'utf8').toString('base64')}">下载日志</a></div>
    <pre class="log-body">${escapeHtml(log)}</pre>
  </section>` : ''}
</div></html>`;
}

function appendLogSection(html: string, log: string, taskId: string) {
  const section = `<section style="max-width:980px;margin:24px auto;padding:0 24px;color:#e6e9ef;font:13px/1.55 -apple-system,BlinkMacSystemFont,'PingFang SC',sans-serif">
  <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:8px">
    <h2 style="font-size:15px;margin:0">脚本执行日志</h2>
    <a download="${escapeHtml(taskId)}.log" href="data:text/plain;charset=utf-8;base64,${Buffer.from(log, 'utf8').toString('base64')}" style="color:#7aa2ff;font-size:11px">下载日志</a>
  </div>
  <pre style="margin:0;background:#0f1216;border:1px solid #232a34;border-radius:9px;padding:10px;white-space:pre-wrap;font:10px/1.45 ui-monospace,Menlo,monospace;color:#aab3c2;max-height:520px;overflow:auto">${escapeHtml(log)}</pre>
</section>`;
  if (/<\/body>/i.test(html)) return html.replace(/<\/body>/i, `${section}</body>`);
  if (/<\/html>/i.test(html)) return html.replace(/<\/html>/i, `${section}</html>`);
  return html + section;
}

export class ResultService {
  private uploadChain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly store: ServerStore,
    private readonly tasks: TaskService,
  ) {}

  /** Serialize uploads so two concurrent retries cannot both attach a result. */
  async upload(task: TaskRecord, request: IncomingMessage): Promise<TaskResult> {
    const run = this.uploadChain.then(
      () => this.uploadOnce(task, request),
      () => this.uploadOnce(task, request),
    );
    this.uploadChain = run.then(() => undefined, () => undefined);
    return run;
  }

  private async uploadOnce(task: TaskRecord, request: IncomingMessage): Promise<TaskResult> {
    const type = String(request.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
    const zip = type === 'application/zip' || type === 'application/x-zip-compressed';
    const json = type === 'application/json' || type === 'text/json';
    if (!zip && !json) throw errors.unsupported('Report uploads need application/json or application/zip');
    const limit = zip ? limits.maxReportBundleBytes : limits.maxReportJsonBytes;
    const body = await readBody(request, limit);
    if (!body.length) throw errors.badRequest('The report body is empty');
    const sha256 = digest(body);
    const header = request.headers['x-report-sha256'];
    if (header !== undefined && (typeof header !== 'string' || header !== sha256)) {
      throw errors.conflict('REPORT_DIGEST_MISMATCH', 'X-Report-Sha256 does not match the uploaded report');
    }
    if (task.result?.sha256 === sha256 && task.result.format === (zip ? 'zip' : 'json')) {
      return task.result;
    }

    let result: TaskResult;
    if (zip) {
      let summary;
      try {
        summary = validateBundle(body);
      } catch (error) {
        const code = (error as { code?: string }).code ?? 'BUNDLE_INVALID';
        const status = (error as { status?: number }).status ?? 422;
        throw new HttpError(status, code,
          error instanceof Error ? error.message : 'The report bundle is invalid');
      }
      if (task.flowHash && summary.flowSha256 !== task.flowHash) {
        throw errors.conflict('TASK_REPORT_FLOW_MISMATCH', 'The report belongs to a different workflow');
      }
      await writeFileAtomic(this.store.taskResultPath(task.id, 'zip'), body);
      await writeFileAtomic(this.store.taskViewerPath(task.id), summary.viewerHtml);
      result = {
        format: 'zip', sha256, bytes: body.length, flowId: summary.flowId, status: summary.status,
        mode: summary.mode, uploadedAt: new Date().toISOString(), viewer: true,
      };
    } else {
      let parsed: unknown;
      try {
        parsed = JSON.parse(Buffer.from(body).toString('utf8')) as unknown;
      } catch {
        throw errors.badRequest('The report is not valid JSON');
      }
      if (!reportCheck.Check(parsed) && !reportV2Check.Check(parsed)) {
        throw errors.badRequest('The report does not match the v1 or v2 report schema');
      }
      const summary = reportSummary(parsed);
      if (!summary) throw errors.badRequest('The report is missing flowId, flowSha256, status or mode');
      if (task.flowHash && summary.flowSha256 !== task.flowHash) {
        throw errors.conflict('TASK_REPORT_FLOW_MISMATCH', 'The report belongs to a different workflow');
      }
      await writeFileAtomic(this.store.taskResultPath(task.id, 'json'), body);
      result = {
        format: 'json', sha256, bytes: body.length, flowId: summary.flowId, status: summary.status,
        mode: summary.mode, uploadedAt: new Date().toISOString(), viewer: true,
      };
    }
    await this.tasks.attachResult(task, result);
    return result;
  }

  async download(task: TaskRecord, response: ServerResponse) {
    const result = task.result;
    if (!result) throw errors.notFound('No report has been uploaded for this task');
    const path = this.store.taskResultPath(task.id, result.format);
    let body: Uint8Array;
    try {
      body = await readFile(path);
    } catch {
      throw errors.notFound('The task report is missing');
    }
    response.writeHead(200, {
      'Content-Type': result.format === 'zip' ? 'application/zip' : 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename="${task.id}-report.${result.format === 'zip' ? 'zip' : 'json'}"`,
      'Content-Length': String(body.length),
      'X-Report-Sha256': result.sha256,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    response.end(body);
  }

  async viewer(task: TaskRecord, response: ServerResponse) {
    const result = task.result;
    if (!result) throw errors.notFound('No report has been uploaded for this task');
    const log = await readFile(this.store.taskLogPath(task.id), 'utf8').catch(() => undefined);
    let html: Uint8Array | string;
    try {
      html = await readFile(this.store.taskViewerPath(task.id), 'utf8');
      if (log) html = appendLogSection(html, log, task.id);
    } catch {
      try {
        const raw = await readFile(this.store.taskResultPath(task.id, result.format), 'utf8');
        html = jsonViewer(JSON.parse(raw) as unknown, task, log);
      } catch {
        throw errors.notFound('The task viewer is missing');
      }
    }
    response.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': viewerCsp,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
    });
    response.end(html);
  }
}
