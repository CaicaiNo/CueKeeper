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

function jsonViewer(report: unknown, task: TaskRecord) {
  const entries = (report && typeof report === 'object' && Array.isArray((report as { entries?: unknown }).entries))
    ? (report as { entries: Array<Record<string, unknown>> }).entries
    : [];
  const rows = entries.map(entry => `<tr>
    <td>${escapeHtml(String(entry.id ?? ''))}</td>
    <td>${escapeHtml(String(entry.kind ?? ''))}</td>
    <td>${escapeHtml(String(entry.status ?? ''))}</td>
    <td>${escapeHtml(String(entry.durationMs ?? ''))}</td>
    <td>${escapeHtml([entry.code, entry.message].filter(Boolean).join(' — '))}</td>
  </tr>`).join('');
  const status = (report && typeof report === 'object') ? String((report as { status?: unknown }).status ?? '') : '';
  return `<!doctype html><html lang="zh"><meta charset="utf-8"><title>${escapeHtml(task.name)}</title>
<style>
body{margin:0;background:#111;color:#e6e9ef;font:13px/1.55 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;padding:24px}
h1{font-size:16px;margin:0 0 6px}p{color:#8d96a8;margin:0 0 18px}
table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:8px 10px;border-bottom:1px solid #2a2f3a;font-size:12px}
th{color:#8d96a8;font-weight:500}code{color:#7aa2ff}
</style>
<h1>${escapeHtml(task.name)}</h1>
<p>${escapeHtml(task.flowId ?? '')} · ${escapeHtml(status)} · ${escapeHtml(task.clientId)}</p>
<table><thead><tr><th>步骤</th><th>类型</th><th>结果</th><th>耗时</th><th>详情</th></tr></thead><tbody>${rows}</tbody></table></html>`;
}

export class ResultService {
  constructor(
    private readonly store: ServerStore,
    private readonly tasks: TaskService,
  ) {}

  async upload(task: TaskRecord, request: IncomingMessage) {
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
    let html: Uint8Array | string;
    try {
      html = await readFile(this.store.taskViewerPath(task.id));
    } catch {
      try {
        const raw = await readFile(this.store.taskResultPath(task.id, result.format), 'utf8');
        html = jsonViewer(JSON.parse(raw) as unknown, task);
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
