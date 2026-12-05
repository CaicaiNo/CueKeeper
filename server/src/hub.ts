import type { ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import type { AdminEvent, ServerEvent } from '../../shared/src/protocol.js';

interface PendingFrame {
  event: string;
  data: unknown;
  id?: number;
}

class SseConnection {
  readonly id = randomBytes(8).toString('hex');
  closed = false;
  private pending: PendingFrame[] = [];
  private draining = false;

  constructor(
    readonly response: ServerResponse,
    readonly clientId: string | undefined,
    private readonly onClose: () => void,
    private readonly maxPending = 1_000,
  ) {
    response.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff',
    });
    response.write(': connected\n\n');
    response.on('close', () => this.close());
    response.on('error', () => this.close());
  }

  write(event: string, data: unknown, id?: number) {
    if (this.closed) return;
    this.pending.push({ event, data, id });
    if (this.pending.length > this.maxPending) {
      // A consumer that cannot keep up must reconnect and take a snapshot
      // rather than pinning an unbounded queue in the server.
      this.close();
      return;
    }
    this.flush();
  }

  comment(text: string) {
    if (this.closed) return;
    if (this.draining) return;
    this.draining = !this.response.write(`: ${text}\n\n`);
    if (this.draining) this.response.once('drain', () => {
      this.draining = false;
      this.flush();
    });
  }

  private flush() {
    if (this.closed || this.draining) return;
    while (this.pending.length) {
      const frame = this.pending.shift()!;
      const id = frame.id === undefined ? '' : `id: ${frame.id}\n`;
      const payload = JSON.stringify(frame.data);
      const wrote = this.response.write(`${id}event: ${frame.event}\ndata: ${payload}\n\n`);
      if (!wrote) {
        this.draining = true;
        this.response.once('drain', () => {
          this.draining = false;
          this.flush();
        });
        return;
      }
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.pending = [];
    this.onClose();
    try {
      this.response.end();
    } catch {
      // The socket may already be gone.
    }
  }
}

/**
 * SSE fan-out. Agent events are addressed to one client; admin events are
 * broadcast to every console. There is no replay buffer: clients reconnect and
 * fetch a snapshot, which keeps memory bounded and makes reconnects idempotent.
 */
export class Hub {
  private readonly agents = new Map<string, Set<SseConnection>>();
  private readonly admins = new Set<SseConnection>();
  private readonly heartbeat: NodeJS.Timeout;

  constructor(
    heartbeatMs: number,
    private readonly onAgentDisconnect: (clientId: string) => void,
    private readonly onAgentConnect: (clientId: string) => void,
  ) {
    this.heartbeat = setInterval(() => {
      for (const connections of this.agents.values()) {
        for (const connection of connections) connection.comment('heartbeat');
      }
      for (const connection of this.admins) connection.comment('heartbeat');
    }, Math.max(heartbeatMs, 1_000));
    this.heartbeat.unref();
  }

  openAgent(clientId: string, response: ServerResponse) {
    let connection: SseConnection;
    connection = new SseConnection(response, clientId, () => {
      const set = this.agents.get(clientId);
      if (!set) return;
      set.delete(connection);
      if (set.size === 0) {
        this.agents.delete(clientId);
        this.onAgentDisconnect(clientId);
      }
    });
    // One agent per client: a restarted agent replaces the old stream instead
    // of both receiving and executing the same task twice. The new connection
    // is added before closing the old one, so the set never empties and the
    // client is not marked offline during the handover.
    const previous = this.agents.get(clientId);
    const set = previous ?? new Set<SseConnection>();
    set.add(connection);
    this.agents.set(clientId, set);
    this.onAgentConnect(clientId);
    if (previous) {
      for (const old of [...previous]) {
        if (old !== connection) old.close();
      }
    }
    return connection;
  }

  openAdmin(response: ServerResponse) {
    let connection: SseConnection;
    connection = new SseConnection(response, undefined, () => {
      this.admins.delete(connection);
    });
    this.admins.add(connection);
    return connection;
  }

  isAgentConnected(clientId: string) {
    return (this.agents.get(clientId)?.size ?? 0) > 0;
  }

  disconnectAgent(clientId: string) {
    const set = this.agents.get(clientId);
    if (!set) return;
    for (const connection of [...set]) connection.close();
  }

  agentConnectionCount(clientId: string) {
    return this.agents.get(clientId)?.size ?? 0;
  }

  sendAgent(clientId: string, event: ServerEvent) {
    const set = this.agents.get(clientId);
    if (!set?.size) return false;
    for (const connection of set) connection.write(event.type, event, event.seq);
    return true;
  }

  broadcastAdmin(event: AdminEvent) {
    for (const connection of this.admins) connection.write(event.type, event);
  }

  close() {
    clearInterval(this.heartbeat);
    for (const set of this.agents.values()) for (const connection of set) connection.close();
    for (const connection of this.admins) connection.close();
    this.agents.clear();
    this.admins.clear();
  }
}
