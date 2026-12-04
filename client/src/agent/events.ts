import type { AgentEvent, AgentEventType, TaskRecord } from '@cuekeeper/shared/protocol';
import type { AgentHttp } from './client.js';

type EventFields = Record<string, unknown>;
type Sleep = (ms: number, signal?: AbortSignal) => Promise<void>;

const defaultSleep: Sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(signal.reason);
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => {
    clearTimeout(timer);
    reject(signal.reason);
  }, { once: true });
});

/** Per-task monotonic event log with retry-safe batches. */
export class TaskEventLog {
  private seq: number;
  private pending: AgentEvent[] = [];
  private flushing?: Promise<void>;
  private revision: number;

  constructor(
    private readonly http: AgentHttp,
    private readonly taskId: string,
    revision: number,
    startSeq = 1,
    private readonly sleep: Sleep = defaultSleep,
  ) {
    this.revision = revision;
    this.seq = startSeq;
  }

  get nextSeq(): number { return this.seq; }

  setRevision(revision: number) {
    this.revision = revision;
  }

  emit(type: AgentEventType, fields: EventFields = {}): AgentEvent {
    const event = {
      seq: this.seq++,
      type,
      taskId: this.taskId,
      revision: this.revision,
      at: new Date().toISOString(),
      ...fields,
    } as AgentEvent;
    this.pending.push(event);
    return event;
  }

  /** Send queued events now, retrying transient failures. */
  async flush(signal?: AbortSignal): Promise<void> {
    if (this.flushing) return this.flushing;
    this.flushing = this.flushOnce(signal).finally(() => { this.flushing = undefined; });
    return this.flushing;
  }

  private async flushOnce(signal?: AbortSignal): Promise<void> {
    let attempt = 0;
    while (this.pending.length) {
      signal?.throwIfAborted();
      const batch = this.pending.slice(0, 500);
      try {
        await this.http.events(batch);
        this.pending.splice(0, batch.length);
        attempt = 0;
      } catch (error) {
        attempt += 1;
        if (attempt >= 5) throw error;
        await this.sleep(Math.min(5_000, 150 * 2 ** (attempt - 1)), signal);
      }
    }
  }
}

/** A heartbeat is an empty batch; the server uses it for lastSeenAt. */
export async function sendHeartbeat(http: AgentHttp): Promise<void> {
  await http.events([]);
}

export function taskCounts(task: TaskRecord) {
  const total = task.steps.length;
  const states = task.stepStates.map(state => state.state);
  const passed = states.filter(state => state === 'passed').length;
  const failed = states.filter(state => state === 'failed').length;
  const blocked = states.filter(state => state === 'blocked').length;
  const skipped = states.filter(state => state === 'skipped').length;
  const notCompleted = states.filter(state =>
    !['passed', 'failed', 'blocked', 'skipped', 'cancelled', 'interrupted'].includes(state)).length;
  return { total, passed, failed, blocked, skipped, notCompleted };
}
