import { createHash } from 'node:crypto';
import type {
  AgentEvent, AgentHello, AgentHttpResponse, AgentSyncRequest, AgentSyncResponse, EnrollRequest, EnrollResponse,
  TaskResult, UpdateManifest,
} from '@cuekeeper/shared/protocol';
import { paths } from '@cuekeeper/shared/protocol';

export class AgentApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryable = false,
  ) {
    super(message);
    this.name = 'AgentApiError';
  }
}

export interface SseMessage {
  event: string;
  data: unknown;
}

type FetchLike = typeof fetch;

export interface AgentHttpOptions {
  server: string;
  token?: string;
  fetch?: FetchLike;
  timeoutMs?: number;
}

function joinUrl(server: string, path: string): string {
  return `${server.replace(/\/$/, '')}${path.startsWith('/') ? path : `/${path}`}`;
}

/** Parse one SSE response body. Comments and blank keep-alives are ignored. */
export async function* parseSse(
  body: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array | string>,
): AsyncGenerator<SseMessage> {
  const decoder = new TextDecoder();
  let buffer = '';
  let event = 'message';
  let data: string[] = [];
  const dispatch = (): SseMessage | undefined => {
    if (!data.length) {
      event = 'message';
      return undefined;
    }
    const raw = data.join('\n');
    const message = { event, data: JSON.parse(raw) as unknown };
    event = 'message';
    data = [];
    return message;
  };
  const feed = async function* (): AsyncGenerator<SseMessage> {
    for (;;) {
      // Split only complete lines. CRLF is accepted because proxies may rewrite.
      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        let line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.endsWith('\r')) line = line.slice(0, -1);
        if (line === '') {
          const message = dispatch();
          if (message) yield message;
        } else if (line.startsWith(':')) {
          // Heartbeat/comment.
        } else {
          const colon = line.indexOf(':');
          const field = colon < 0 ? line : line.slice(0, colon);
          let value = colon < 0 ? '' : line.slice(colon + 1);
          if (value.startsWith(' ')) value = value.slice(1);
          if (field === 'event') event = value;
          else if (field === 'data') data.push(value);
        }
        newline = buffer.indexOf('\n');
      }
      // A line at end-of-stream still counts if the stream ended cleanly.
      const next = await feedNext();
      if (next === undefined) break;
      buffer += typeof next === 'string' ? next : decoder.decode(next, { stream: true });
    }
  };
  const iterator = (body as AsyncIterable<Uint8Array | string>)[Symbol.asyncIterator]
    ? (body as AsyncIterable<Uint8Array | string>)[Symbol.asyncIterator]()
    : undefined;
  const reader = iterator ? undefined : (body as ReadableStream<Uint8Array>).getReader();
  const feedNext = async (): Promise<Uint8Array | string | undefined> => {
    if (iterator) {
      const result = await iterator.next();
      return result.done ? undefined : result.value;
    }
    const result = await reader!.read();
    return result.done ? undefined : result.value;
  };
  yield* feed();
  // Flush a final event even when the server omitted the trailing blank line.
  const final = dispatch();
  if (final) yield final;
}

export class AgentHttp {
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  readonly server: string;
  token: string;

  constructor(options: AgentHttpOptions) {
    this.server = options.server.replace(/\/$/, '');
    this.token = options.token ?? '';
    this.fetchImpl = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  private async request(path: string, init: RequestInit = {}, timeoutMs = this.timeoutMs): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.token) headers.set('Authorization', `Bearer ${this.token}`);
    if (init.body !== undefined && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
    const timeout = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
    const signal = init.signal === undefined || init.signal === null
      ? timeout : timeout === undefined ? init.signal : AbortSignal.any([init.signal, timeout]);
    let response: Response;
    try {
      const target = path.startsWith('http://') || path.startsWith('https://')
        ? path : joinUrl(this.server, path);
      response = await this.fetchImpl(target, { ...init, headers, signal });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new AgentApiError(0, 'NETWORK', message, true);
    }
    if (!response.ok) {
      let code = `HTTP_${response.status}`;
      let message = `The server returned HTTP ${response.status}`;
      let retryable = response.status >= 500;
      try {
        const body = await response.json() as { error?: { code?: unknown; message?: unknown; retryable?: unknown } };
        if (typeof body.error?.code === 'string') code = body.error.code;
        if (typeof body.error?.message === 'string') message = body.error.message;
        if (typeof body.error?.retryable === 'boolean') retryable = body.error.retryable;
      } catch {
        // Keep the HTTP status wording.
      }
      throw new AgentApiError(response.status, code, message, retryable);
    }
    return response;
  }

  async enroll(enrollmentToken: string, request: EnrollRequest): Promise<EnrollResponse> {
    const previous = this.token;
    this.token = enrollmentToken;
    try {
      const response = await this.request(paths.enroll, { method: 'POST', body: JSON.stringify(request) });
      return await response.json() as EnrollResponse;
    } finally {
      this.token = previous;
    }
  }

  async sync(request: AgentSyncRequest): Promise<AgentSyncResponse> {
    const response = await this.request(paths.agentSync, { method: 'POST', body: JSON.stringify(request) });
    return await response.json() as AgentSyncResponse;
  }

  async events(events: AgentEvent[]): Promise<{ accepted: number; lastSeq: number }> {
    const response = await this.request(paths.agentEvents, {
      method: 'POST', body: JSON.stringify({ events }),
    });
    return await response.json() as { accepted: number; lastSeq: number };
  }

  async uploadFlow(sha256: string, bytes: Uint8Array): Promise<void> {
    await this.request(paths.agentFlow(sha256), {
      method: 'PUT', body: Buffer.from(bytes),
      headers: { 'Content-Type': 'application/json' },
    });
  }

  /** Upload the final workflow report (v1/v2 JSON) for a finished task. */
  async uploadReport(taskId: string, body: string): Promise<TaskResult> {
    const sha256 = createHash('sha256').update(body).digest('hex');
    const response = await this.request(paths.agentTaskReport(taskId), {
      method: 'PUT', body,
      headers: { 'Content-Type': 'application/json', 'X-Report-Sha256': sha256 },
    });
    return await response.json() as TaskResult;
  }

  /** Upload the plain-text execution log for one task. */
  async uploadLog(taskId: string, body: string): Promise<void> {
    await this.request(paths.agentTaskLog(taskId), {
      method: 'PUT', body,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }

  /** Answer one `http.request` from the server's workbench mirror. */
  async proxyResponse(payload: AgentHttpResponse): Promise<void> {
    await this.request(paths.agentProxy, { method: 'POST', body: JSON.stringify(payload) });
  }

  async downloadFlow(sha256: string): Promise<Uint8Array> {
    const response = await this.request(paths.agentFlow(sha256));
    return new Uint8Array(await response.arrayBuffer());
  }

  async update(query: { version?: string; platform?: string; arch?: string; channel?: string } = {}):
  Promise<UpdateManifest> {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) if (value) params.set(key, value);
    const suffix = params.size ? `?${params.toString()}` : '';
    const response = await this.request(`${paths.agentUpdate}${suffix}`);
    return await response.json() as UpdateManifest;
  }

  /** Download a release artifact referenced by the update manifest. */
  async downloadArtifact(url: string, signal?: AbortSignal): Promise<Uint8Array> {
    const target = url.startsWith('http://') || url.startsWith('https://')
      ? url : joinUrl(this.server, url);
    const response = await this.request(target, { signal }, 10 * 60_000);
    return new Uint8Array(await response.arrayBuffer());
  }

  /** Open the authenticated SSE stream. The caller reconnects after it closes. */
  async *stream(signal: AbortSignal): AsyncGenerator<SseMessage> {
    const response = await this.request(paths.agentStream, {
      headers: { Accept: 'text/event-stream' }, signal,
    }, 0);
    if (!response.body) throw new AgentApiError(0, 'SSE_NO_BODY', 'The agent stream had no body', true);
    yield* parseSse(response.body);
  }
}

export { joinUrl };
