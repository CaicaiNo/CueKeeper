import { readFile, rm } from 'node:fs/promises';
import { parseFlowDocument } from '../../shared/src/flow-v2.js';
import type { ClientFlowSummary, FlowRecord } from '../../shared/src/protocol.js';
import { idPattern, limits, sha256Pattern } from '../../shared/src/protocol.js';
import type { ServerStore, StoredClientRecord } from './server-store.js';
import { errors, HttpError, isRecord } from './http.js';
import { sha256Text } from './crypto.js';
import { writeFileAtomic } from './server-store.js';

function summary(value: unknown, index: number): ClientFlowSummary {
  if (!isRecord(value)) throw errors.badRequest(`flows[${index}] must be an object`);
  const id = value.id;
  const name = value.name;
  const sha256 = value.sha256;
  const bytes = value.bytes;
  const updatedAt = value.updatedAt;
  if (typeof id !== 'string' || !idPattern.test(id)) throw errors.badRequest(`flows[${index}].id is invalid`);
  if (typeof name !== 'string' || !name || name.length > limits.maxNameLength) {
    throw errors.badRequest(`flows[${index}].name is invalid`);
  }
  if (typeof sha256 !== 'string' || !sha256Pattern.test(sha256)) {
    throw errors.badRequest(`flows[${index}].sha256 is invalid`);
  }
  if (!Number.isInteger(bytes) || (bytes as number) < 1 || (bytes as number) > limits.maxFlowBytes) {
    throw errors.badRequest(`flows[${index}].bytes is invalid`);
  }
  if (typeof updatedAt !== 'string' || Number.isNaN(Date.parse(updatedAt))) {
    throw errors.badRequest(`flows[${index}].updatedAt is invalid`);
  }
  return { id, name, sha256, bytes: bytes as number, updatedAt };
}

export class FlowService {
  constructor(private readonly store: ServerStore) {}

  /** Replace the client's local inventory and return digests the server lacks. */
  async sync(client: StoredClientRecord, inventory: unknown) {
    if (!Array.isArray(inventory) || inventory.length > limits.maxFlowsPerClient) {
      throw errors.badRequest(`flows must be an array of at most ${limits.maxFlowsPerClient} entries`);
    }
    const flows = inventory.map(summary);
    client.flows = flows;
    return flows.filter(flow => !this.store.flowFor(flow.sha256)).map(flow => flow.sha256);
  }

  /**
   * Accept one immutable flow document. The URL digest is over the exact bytes
   * the agent uploaded, so re-encoding the JSON cannot silently change its id.
   */
  async upload(client: StoredClientRecord, sha256: string, raw: Uint8Array) {
    if (!sha256Pattern.test(sha256)) throw errors.badRequest('The flow digest is invalid');
    if (raw.length > limits.maxFlowBytes) throw errors.tooLarge('The flow document exceeds the size limit');
    const actual = sha256Text(Buffer.from(raw).toString('utf8'));
    if (actual !== sha256) throw errors.conflict('FLOW_DIGEST_MISMATCH', 'The flow digest does not match the body');
    let document: unknown;
    try {
      document = JSON.parse(Buffer.from(raw).toString('utf8')) as unknown;
    } catch {
      throw errors.badRequest('The flow document is not valid JSON');
    }
    let flowId: string;
    let version: number | undefined;
    try {
      const parsed = parseFlowDocument(document, { allowGaps: true });
      flowId = parsed.flow.id;
      version = parsed.version;
    } catch (error) {
      throw new HttpError(422, 'FLOW_INVALID',
        error instanceof Error ? error.message : 'The flow document is invalid');
    }
    if (!idPattern.test(flowId)) throw errors.badRequest('The flow id is invalid');
    const existing = this.store.flowFor(sha256);
    if (existing) {
      if (!existing.sourceClientId) existing.sourceClientId = client.id;
      return existing;
    }
    const summary = client.flows.find(flow => flow.sha256 === sha256);
    const now = new Date().toISOString();
    const record: FlowRecord = {
      id: flowId,
      name: summary?.name ?? flowId,
      sha256,
      bytes: raw.length,
      ...(version === undefined ? {} : { version }),
      sourceClientId: client.id,
      createdAt: now,
      updatedAt: now,
    };
    await writeFileAtomic(this.store.flowPath(sha256), Buffer.from(raw));
    this.store.addFlow(record);
    await this.store.persist();
    return record;
  }

  async read(sha256: string) {
    if (!sha256Pattern.test(sha256)) throw errors.badRequest('The flow digest is invalid');
    const flow = this.store.flowFor(sha256);
    if (!flow) throw errors.notFound('Unknown flow');
    const raw = await readFile(this.store.flowPath(sha256), 'utf8');
    return { flow, raw };
  }

  async remove(sha256: string) {
    const flow = this.store.flowFor(sha256);
    if (!flow) throw errors.notFound('Unknown flow');
    await rm(this.store.flowPath(sha256), { force: true });
    this.store.state.flows = this.store.state.flows.filter(item => item.sha256 !== sha256);
    this.store.flowsBySha.delete(sha256);
    await this.store.persist();
  }
}
