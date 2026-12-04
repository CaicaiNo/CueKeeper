import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AgentHttpResponse } from '../../shared/src/protocol.js';
import { limits } from '../../shared/src/protocol.js';
import { errors, HttpError, newId, readBody } from './http.js';
import type { Hub } from './hub.js';

const sessionTtlMs = 15 * 60 * 1000;
const normalTimeoutMs = 60_000;
const runTimeoutMs = 15 * 60 * 1000;
const cookieName = 'ck_remote';

interface RemoteSession {
  clientId: string;
  expiresAt: number;
}

interface PendingRequest {
  clientId: string;
  resolve: (response: AgentHttpResponse) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

function cookieValue(request: IncomingMessage): string | undefined {
  const header = request.headers.cookie;
  if (typeof header !== 'string') return undefined;
  for (const part of header.split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === cookieName) return rest.join('=');
  }
  return undefined;
}

/**
 * Workbench builds that predate the mirror use root-absolute asset and API
 * URLs. Rewrite them for the `/admin/remote/<id>/` prefix and install a small
 * fetch wrapper so the page keeps working without a client update. Newer
 * builds already ship `remote.js`, so the shim is skipped for them.
 */
function rewriteMirrorBody(body: Buffer, contentType: string, prefix: string): Buffer {
  if (contentType.includes('text/html')) {
    let html = body.toString('utf8');
    if (html.includes('__CUEKEEPER_API_BASE__')) return body;
    html = html.replace(/\b(src|href)="\/(?!\/)/g, '$1="./');
    const shim = `(()=>{var base=${JSON.stringify(prefix)};var original=window.fetch;` +
      `if(typeof original!=='function')return;window.fetch=function(input,init){var next=input;` +
      `if(typeof input==='string'){if(input.charAt(0)==='/'&&input.slice(0,2)!=='//'&&` +
      `input!==base&&input.indexOf(base+'/')!==0){next=base+input;}}` +
      `else if(input instanceof Request){var url=new URL(input.url);` +
      `if(url.origin===location.origin&&url.pathname!==base&&url.pathname.indexOf(base+'/')!==0){` +
      `next=new Request(base+url.pathname+url.search,input);}}` +
      `return original.call(this,next,init);};})();`;
    html = /<head[^>]*>/i.test(html)
      ? html.replace(/<head[^>]*>/i, match => `${match}<script>${shim}</script>`)
      : `<script>${shim}</script>${html}`;
    return Buffer.from(html);
  }
  if (contentType.includes('text/css')) {
    return Buffer.from(body.toString('utf8').replace(/url\('?\//g, "url('./"));
  }
  return body;
}

/**
 * Mirrors one client's loopback workbench at /admin/remote/<clientId>/.
 * The browser never talks to the client directly: each request becomes one
 * `http.request` SSE frame and the agent posts the answer back.
 */
export class RemoteService {
  private readonly sessions = new Map<string, RemoteSession>();
  private readonly pending = new Map<string, PendingRequest>();

  constructor(private readonly hub: Hub) {}

  /** Create a short-lived browser session for one client. */
  open(clientId: string): { url: string } {
    if (!this.hub.isAgentConnected(clientId)) {
      throw errors.conflict('CLIENT_OFFLINE', 'The client is not connected');
    }
    const key = randomBytes(32).toString('hex');
    this.sessions.set(key, { clientId, expiresAt: Date.now() + sessionTtlMs });
    for (const [candidate, session] of this.sessions) {
      if (session.expiresAt <= Date.now()) this.sessions.delete(candidate);
    }
    return { url: `/admin/remote/${clientId}/?key=${key}` };
  }

  private authorize(clientId: string, request: IncomingMessage, url: URL): boolean {
    const key = url.searchParams.get('key') ?? cookieValue(request);
    if (!key) return false;
    const session = this.sessions.get(key);
    if (!session || session.clientId !== clientId || session.expiresAt <= Date.now()) {
      this.sessions.delete(key);
      return false;
    }
    session.expiresAt = Date.now() + sessionTtlMs;
    return true;
  }

  private targetPath(clientId: string, url: URL): string {
    const prefix = `/admin/remote/${clientId}`;
    const rest = url.pathname === prefix ? '/' : url.pathname.slice(prefix.length) || '/';
    const search = new URLSearchParams(url.searchParams);
    search.delete('key');
    const query = search.toString();
    return query ? `${rest}?${query}` : rest;
  }

  async serve(request: IncomingMessage, response: ServerResponse, clientId: string, url: URL) {
    const prefix = `/admin/remote/${clientId}`;
    if (url.pathname === prefix) {
      response.writeHead(302, { Location: `${prefix}/${url.search}`, 'Cache-Control': 'no-store' });
      response.end();
      return;
    }
    if (!this.authorize(clientId, request, url)) {
      response.writeHead(401, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      response.end(JSON.stringify({ error: 'REMOTE_UNAUTHORIZED', message: 'Open this view from the client detail page' }));
      return;
    }
    const key = url.searchParams.get('key');
    if (key) {
      const clean = new URL(url.toString());
      clean.searchParams.delete('key');
      response.writeHead(302, {
        Location: `${clean.pathname}${clean.search}`,
        'Set-Cookie': `${cookieName}=${key}; Path=/admin/remote/${clientId}/; HttpOnly; SameSite=Lax; Max-Age=${sessionTtlMs / 1000}`,
        'Cache-Control': 'no-store',
      });
      response.end();
      return;
    }
    const body = await readBody(request, limits.maxProxyBodyBytes);
    const path = this.targetPath(clientId, url);
    const payload = {
      requestId: newId('pxy_'),
      method: request.method ?? 'GET',
      path,
      headers: {
        ...(typeof request.headers['content-type'] === 'string'
          ? { 'content-type': request.headers['content-type'] } : {}),
        ...(typeof request.headers.accept === 'string' ? { accept: request.headers.accept } : {}),
        ...(typeof request.headers['x-cuekeeper-workbench'] === 'string'
          ? { 'x-cuekeeper-workbench': request.headers['x-cuekeeper-workbench'] } : {}),
      },
      ...(body.length ? { bodyBase64: Buffer.from(body).toString('base64') } : {}),
    };
    const timeoutMs = path.startsWith('/api/run') ? runTimeoutMs : normalTimeoutMs;
    const answer = await new Promise<AgentHttpResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(payload.requestId);
        reject(new HttpError(504, 'REMOTE_TIMEOUT', 'The client workbench did not answer'));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(payload.requestId, { clientId, resolve, reject, timer });
      const sent = this.hub.sendAgent(clientId, {
        seq: Date.now(),
        type: 'http.request',
        at: new Date().toISOString(),
        request: payload,
      });
      if (!sent) {
        clearTimeout(timer);
        this.pending.delete(payload.requestId);
        reject(errors.conflict('CLIENT_OFFLINE', 'The client is not connected'));
      }
    });
    const contentType = answer.headers['content-type'] ?? 'application/octet-stream';
    const bytes = rewriteMirrorBody(
      Buffer.from(answer.bodyBase64, 'base64'), contentType, `/admin/remote/${clientId}`,
    );
    response.writeHead(answer.status, {
      'Content-Type': contentType,
      'Content-Length': String(bytes.length),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      // The workbench runs with frame-ancestors 'none'; this mirror is meant
      // to be embedded by the admin page on the same origin.
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; " +
        "img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'self'; " +
        "base-uri 'none'; form-action 'none'",
    });
    response.end(bytes);
  }

  /** Resolve one tunneled request with the agent's answer. */
  complete(clientId: string, payload: AgentHttpResponse) {
    const pending = this.pending.get(payload.requestId);
    if (!pending) throw errors.notFound('Unknown mirrored request');
    if (pending.clientId !== clientId) throw errors.forbidden('The request belongs to another client');
    clearTimeout(pending.timer);
    this.pending.delete(payload.requestId);
    pending.resolve(payload);
  }
}
