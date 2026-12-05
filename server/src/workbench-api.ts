import type { IncomingMessage } from 'node:http';
import { errors, isRecord, readJson } from './http.js';
import type { RemoteService } from './remote-service.js';
import type { ServerStore } from './server-store.js';

/**
 * The server-side workbench view. It reads and edits the client's current
 * workflow through a small allowlist of workbench APIs; permissions, imports,
 * sudo credentials and the agent connection are never exposed.
 */
export class WorkbenchApi {
  constructor(
    private readonly remote: RemoteService,
    private readonly store: ServerStore,
  ) {}

  private ensure(clientId: string) {
    const client = this.store.clientFor(clientId);
    if (!client) throw errors.notFound(`Unknown client: ${clientId}`);
    if (!this.remote.isConnected(client.id)) {
      throw errors.conflict('CLIENT_OFFLINE', 'The client is not connected');
    }
    return client;
  }

  async state(clientId: string) {
    this.ensure(clientId);
    const state = await this.remote.json(clientId, '/api/state', {});
    const session = isRecord(state) && isRecord(state.session) ? state.session : undefined;
    const sessionId = session && typeof session.id === 'string' ? session.id : undefined;
    const [batch, run] = await Promise.all([
      // The queue lives next to the open session; a workbench without one has
      // no directory to list. A batch failure must not hide the session view.
      sessionId
        ? this.remote.json(clientId, '/api/batch/state', {}).catch(() => ({ items: [] }))
        : Promise.resolve({ items: [] }),
      sessionId
        ? this.remote.json(clientId, '/api/run/status', { session: sessionId })
          .catch(() => ({ running: false, entries: [] }))
        : Promise.resolve({ running: false, entries: [] }),
    ]);
    return { state, batch, run };
  }

  private async sessionId(clientId: string): Promise<string> {
    const state = await this.remote.json(clientId, '/api/state', {});
    const session = isRecord(state) && isRecord(state.session) ? state.session.id : undefined;
    if (typeof session !== 'string' || !session) {
      throw errors.conflict('NO_SESSION', 'The client workbench has no open workflow');
    }
    return session;
  }

  async action(clientId: string, request: IncomingMessage) {
    this.ensure(clientId);
    const value = await readJson(request, 2 * 1024 * 1024);
    if (!isRecord(value) || typeof value.action !== 'string') {
      throw errors.badRequest('A workbench action is required');
    }
    switch (value.action) {
      case 'open': {
        const path = value.path;
        if (typeof path !== 'string' || !path || path.length > 4096) {
          throw errors.badRequest('path must name a local workflow');
        }
        return { result: await this.remote.json(clientId, '/api/batch/open', { path }) };
      }
      case 'save': {
        const session = await this.sessionId(clientId);
        return { result: await this.remote.json(clientId, '/api/save', { session }) };
      }
      case 'undo':
      case 'redo': {
        const session = await this.sessionId(clientId);
        return { result: await this.remote.json(clientId, `/api/v2/${value.action}`, { session }) };
      }
      case 'edit': {
        if (!isRecord(value.op) || typeof value.op.kind !== 'string') {
          throw errors.badRequest('edit needs one operation');
        }
        const session = await this.sessionId(clientId);
        return { result: await this.remote.json(clientId, '/api/v2/edit', { session, op: value.op }) };
      }
      case 'stop': {
        const result = await this.remote.json(clientId, '/api/stop', {});
        return { result };
      }
      case 'status': {
        const session = await this.sessionId(clientId);
        return { run: await this.remote.json(clientId, '/api/run/status', { session }) };
      }
      case 'run': {
        if (value.mode !== 'live' && value.mode !== 'dry-run') {
          throw errors.badRequest('mode must be live or dry-run');
        }
        const session = await this.sessionId(clientId);
        const report = await this.remote.json(clientId, '/api/run', {
          session,
          mode: value.mode,
          ...(value.mode === 'live' ? { confirm: value.confirm === true } : {}),
          ...(isRecord(value.target) ? { target: value.target } : {}),
          ...(isRecord(value.inputs) ? { inputs: value.inputs } : {}),
        });
        return { report };
      }
      default:
        throw errors.badRequest(`Unknown workbench action: ${value.action}`);
    }
  }
}
