import type { AgentHttpResponse } from '../../shared/src/protocol.js';
import { limits } from '../../shared/src/protocol.js';
import { errors, HttpError, newId } from './http.js';
import type { Hub } from './hub.js';

const normalTimeoutMs = 60_000;
const runTimeoutMs = 15 * 60_000;

/** The only workbench endpoints the server exposes to its own UI. */
const allowedPaths = new Set([
  '/api/state',
  '/api/batch/state',
  '/api/batch/open',
  '/api/save',
  '/api/run',
  '/api/run/status',
  '/api/stop',
  '/api/v2/edit',
  '/api/v2/undo',
  '/api/v2/redo',
]);

interface PendingRequest {
  clientId: string;
  resolve: (response: AgentHttpResponse) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export interface RemoteAnswer {
  status: number;
  body: Buffer;
}

/**
 * Calls a fixed set of workbench APIs on one client through the agent tunnel.
 * The admin UI never sees the raw workbench page or arbitrary workbench paths:
 * local configuration (permissions, imports, sudo, the agent itself) has no
 * route here.
 */
export class RemoteService {
  private readonly pending = new Map<string, PendingRequest>();

  constructor(private readonly hub: Hub) {}

  isConnected(clientId: string) {
    return this.hub.isAgentConnected(clientId);
  }

  private async call(
    clientId: string, path: string, body: unknown, timeoutMs?: number,
  ): Promise<RemoteAnswer> {
    if (!allowedPaths.has(path)) throw new Error(`Workbench path is not allowed: ${path}`);
    if (!this.isConnected(clientId)) throw errors.conflict('CLIENT_OFFLINE', 'The client is not connected');
    const encoded = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    if (encoded !== undefined && encoded.length > limits.maxProxyBodyBytes) {
      throw errors.tooLarge('The workbench request is too large');
    }
    const requestId = newId('wbx_');
    const timerMs = timeoutMs ?? (path === '/api/run' ? runTimeoutMs : normalTimeoutMs);
    const answer = await new Promise<AgentHttpResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new HttpError(504, 'WORKBENCH_TIMEOUT', 'The client workbench did not answer'));
      }, timerMs);
      timer.unref?.();
      this.pending.set(requestId, { clientId, resolve, reject, timer });
      const sent = this.hub.sendAgent(clientId, {
        seq: Date.now(),
        type: 'http.request',
        at: new Date().toISOString(),
        request: {
          requestId,
          method: 'POST',
          path,
          headers: {
            'content-type': 'application/json',
            'x-cuekeeper-workbench': '1',
          },
          ...(encoded === undefined ? {} : { bodyBase64: encoded.toString('base64') }),
        },
      });
      if (!sent) {
        clearTimeout(timer);
        this.pending.delete(requestId);
        reject(errors.conflict('CLIENT_OFFLINE', 'The client is not connected'));
      }
    });
    const bytes = Buffer.from(answer.bodyBase64, 'base64');
    if (bytes.length > limits.maxProxyBodyBytes * 2) {
      throw new HttpError(502, 'WORKBENCH_RESPONSE_TOO_LARGE', 'The workbench response is too large');
    }
    return { status: answer.status, body: bytes };
  }

  /** Call one workbench API and parse its JSON answer. */
  async json(clientId: string, path: string, body: unknown, timeoutMs?: number): Promise<unknown> {
    const answer = await this.call(clientId, path, body, timeoutMs);
    let value: unknown;
    try {
      value = JSON.parse(answer.body.toString('utf8'));
    } catch {
      throw new HttpError(502, 'WORKBENCH_BAD_JSON', 'The workbench returned invalid JSON');
    }
    if (answer.status >= 400) {
      const record = value !== null && typeof value === 'object' ? value as Record<string, unknown> : {};
      const code = typeof record.error === 'string' && /^[A-Z0-9_]+$/.test(record.error)
        ? record.error : 'WORKBENCH_ERROR';
      const message = typeof record.message === 'string' ? record.message
        : typeof record.error === 'string' ? record.error
          : `The workbench returned HTTP ${answer.status}`;
      throw new HttpError(answer.status, code, message);
    }
    return value;
  }

  /** Resolve one tunneled request with the agent's answer. */
  complete(clientId: string, payload: AgentHttpResponse) {
    const pending = this.pending.get(payload.requestId);
    if (!pending) throw errors.notFound('Unknown workbench request');
    if (pending.clientId !== clientId) throw errors.forbidden('The request belongs to another client');
    clearTimeout(pending.timer);
    this.pending.delete(payload.requestId);
    pending.resolve(payload);
  }
}
