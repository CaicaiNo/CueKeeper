import { createHash } from 'node:crypto';
import { readdir, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { ClientFlowSummary } from '@cuekeeper/shared/protocol';
import type { AgentHttp } from './client.js';
import { writeFileAtomic } from '../files.js';

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export interface FlowInventory {
  summaries: ClientFlowSummary[];
  bytes: Map<string, Uint8Array>;
  warnings: string[];
}

/**
 * Scan a directory for `*.flow.json`. Only the filename is used in warnings;
 * absolute paths never enter a log or the server request.
 */
export async function scanFlowInventory(directory: string): Promise<FlowInventory> {
  const summaries: ClientFlowSummary[] = [];
  const bytes = new Map<string, Uint8Array>();
  const warnings: string[] = [];
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    return { summaries, bytes, warnings: [`workflow directory unavailable: ${(error as NodeJS.ErrnoException).code ?? 'ERROR'}`] };
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.flow.json')) continue;
    const path = join(directory, entry.name);
    let raw: Buffer;
    let info;
    try {
      raw = await import('node:fs/promises').then(fs => fs.readFile(path));
      info = await stat(path);
    } catch {
      warnings.push(`${entry.name}: unreadable`);
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString('utf8'));
    } catch {
      warnings.push(`${entry.name}: invalid JSON`);
      continue;
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      warnings.push(`${entry.name}: not a flow object`);
      continue;
    }
    const flow = parsed as { id?: unknown; name?: unknown };
    const fallbackId = entry.name.replace(/\.flow\.json$/, '').slice(0, 64);
    const id = typeof flow.id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(flow.id)
      ? flow.id : fallbackId;
    const name = typeof flow.name === 'string' && flow.name.trim() ? flow.name.slice(0, 256) : id;
    const digest = sha256Hex(raw);
    summaries.push({ id, name, sha256: digest, bytes: raw.length, updatedAt: info.mtime.toISOString() });
    bytes.set(digest, new Uint8Array(raw));
  }
  summaries.sort((left, right) => left.id.localeCompare(right.id) || left.sha256.localeCompare(right.sha256));
  return { summaries, bytes, warnings };
}

/** Upload every digest the server does not have yet. */
export async function uploadMissingFlows(
  http: AgentHttp, inventory: FlowInventory, missing: readonly string[],
): Promise<string[]> {
  const warnings: string[] = [];
  for (const sha of missing) {
    const raw = inventory.bytes.get(sha);
    if (!raw) {
      warnings.push(`missing local workflow ${sha.slice(0, 12)}`);
      continue;
    }
    if (sha256Hex(raw) !== sha) {
      warnings.push(`workflow digest changed before upload ${sha.slice(0, 12)}`);
      continue;
    }
    try {
      await http.uploadFlow(sha, raw);
    } catch (error) {
      warnings.push(`workflow upload ${sha.slice(0, 12)} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return warnings;
}

/** Download a workflow into a private temporary directory and verify its bytes. */
export async function ensureFlowFile(
  http: AgentHttp, sha256: string, directory: string,
): Promise<string> {
  const bytes = await http.downloadFlow(sha256);
  if (sha256Hex(bytes) !== sha256) throw new Error(`Workflow ${sha256.slice(0, 12)} failed its SHA-256 check`);
  const path = join(directory, `${sha256.slice(0, 16)}.flow.json`);
  await writeFileAtomic(path, bytes);
  return path;
}

export function flowBasename(path: string): string {
  return basename(path);
}
