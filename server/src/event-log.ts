import { appendFile, mkdir, readFile, rm } from 'node:fs/promises';
import { limits } from '../../shared/src/protocol.js';
import { writeFileAtomic } from './server-store.js';

export interface TaskEventRecord {
  /** Server-assigned monotonic sequence within the task. */
  seq: number;
  at: string;
  source: 'server' | 'agent';
  type: string;
  agentSeq?: number;
  data: unknown;
}

/**
 * Append-only per-task event log. The task summary in the state snapshot is
 * the fast projection; this file is the auditable detail stream the admin
 * console can scroll through after a reload. Events are capped so one noisy
 * agent cannot grow the data directory without bound.
 */
export class EventLog {
  constructor(private readonly directory: string, private readonly maxEvents = limits.maxEventsPerTask) {}

  private path(taskId: string) {
    return `${this.directory}/${taskId}.ndjson`;
  }

  async ensure() {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
  }

  async append(taskId: string, record: TaskEventRecord) {
    await this.ensure();
    await appendFile(this.path(taskId), `${JSON.stringify(record)}\n`, { mode: 0o600 });
    if (record.seq > this.maxEvents && record.seq % 500 === 0) {
      await this.compact(taskId);
    }
  }

  /** Keep the newest maxEvents records when a task crosses the cap. */
  private async compact(taskId: string) {
    const all = await this.readAll(taskId);
    if (all.length <= this.maxEvents) return;
    const kept = all.slice(-this.maxEvents);
    await writeFileAtomic(this.path(taskId), kept.map(record => `${JSON.stringify(record)}\n`).join(''));
  }

  private async readAll(taskId: string): Promise<TaskEventRecord[]> {
    let raw: string;
    try {
      raw = await readFile(this.path(taskId), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const records: TaskEventRecord[] = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as TaskEventRecord;
        if (typeof parsed?.seq === 'number' && typeof parsed?.type === 'string') records.push(parsed);
      } catch {
        // A torn final line from a crash is ignored; the task projection is
        // still authoritative and the log is best-effort detail.
      }
    }
    return records;
  }

  async events(taskId: string, options: { afterSeq?: number; limit?: number } = {}) {
    const all = await this.readAll(taskId);
    const after = options.afterSeq ?? 0;
    const limit = Math.min(Math.max(options.limit ?? 500, 1), 5_000);
    const filtered = all.filter(record => record.seq > after);
    return {
      events: filtered.slice(0, limit),
      lastSeq: all.at(-1)?.seq ?? 0,
      hasMore: filtered.length > limit,
    };
  }

  async remove(taskId: string) {
    await rm(this.path(taskId), { force: true });
  }
}
