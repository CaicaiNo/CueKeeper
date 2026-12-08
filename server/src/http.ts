import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

const retryableCodes = new Set([
  'CHUNK_OUT_OF_ORDER', 'UPLOAD_INCOMPLETE', 'UPLOAD_EXPIRED', 'UPLOAD_FINALIZED',
  'UPLOAD_VERIFYING', 'RATE_LIMITED', 'SERVER_ERROR', 'AGENT_BACKPRESSURE',
]);

export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryable: boolean;
  readonly retryAfterSeconds?: number;

  constructor(status: number, code: string, message: string, retryAfterSeconds?: number) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.retryable = retryableCodes.has(code) || status >= 500;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export const errors = {
  badRequest: (message: string) => new HttpError(400, 'BAD_REQUEST', message),
  unauthenticated: (message = 'A bearer token is required') => new HttpError(401, 'UNAUTHENTICATED', message),
  forbidden: (message: string) => new HttpError(403, 'FORBIDDEN', message),
  notFound: (message = 'Not found') => new HttpError(404, 'NOT_FOUND', message),
  conflict: (code: string, message: string, retryAfterSeconds?: number) =>
    new HttpError(409, code, message, retryAfterSeconds),
  artifactExpired: (message = 'The bundle and viewer have expired; the run summary is still available') =>
    new HttpError(410, 'ARTIFACT_EXPIRED', message),
  tooLarge: (message: string) => new HttpError(413, 'PAYLOAD_TOO_LARGE', message),
  unsupported: (message: string) => new HttpError(415, 'UNSUPPORTED_MEDIA_TYPE', message),
  chunkDigest: (message: string) => new HttpError(422, 'CHUNK_DIGEST_MISMATCH', message),
  bundleDigest: (message: string) => new HttpError(422, 'BUNDLE_DIGEST_MISMATCH', message),
  bundleInvalid: (message: string) => new HttpError(422, 'BUNDLE_INVALID', message),
  server: (message = 'Internal server error') => new HttpError(500, 'SERVER_ERROR', message),
};

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function newId(prefix: string) {
  return `${prefix}${randomBytes(10).toString('hex')}`;
}

export function mediaType(request: IncomingMessage) {
  return String(request.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
}

/**
 * Attachment header with both an ASCII fallback and the RFC 5987 UTF-8 name.
 * Browsers prefer `filename*`, so Chinese workflow names survive a download
 * instead of turning into underscores.
 */
export function attachmentDisposition(filename: string): string {
  const fallback = filename.replace(/[^\x20-\x7E]|["\\/]/g, '_') || 'download';
  const encoded = encodeURIComponent(filename)
    .replace(/[*'()]/g, ch => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

export function bearerToken(request: IncomingMessage): string {
  const header = request.headers.authorization;
  const match = typeof header === 'string' ? /^Bearer (\S+)$/.exec(header) : null;
  if (!match) throw errors.unauthenticated();
  return match[1];
}

export async function readBody(request: IncomingMessage, limit: number): Promise<Uint8Array> {
  const declared = request.headers['content-length'];
  if (declared !== undefined) {
    if (typeof declared !== 'string' || !/^\d+$/.test(declared)) {
      throw errors.badRequest('Content-Length must be a decimal integer');
    }
    if (Number(declared) > limit) throw errors.tooLarge('Request body exceeds the limit');
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > limit) throw errors.tooLarge('Request body exceeds the limit');
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

export async function readJson(request: IncomingMessage, limit: number): Promise<unknown> {
  const body = await readBody(request, limit);
  try {
    return JSON.parse(Buffer.from(body).toString('utf8')) as unknown;
  } catch {
    throw errors.badRequest('Request body is not valid JSON');
  }
}

export function sendJson(response: ServerResponse, status: number, value: unknown, headers: Record<string, string> = {}) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  });
  response.end(JSON.stringify(value));
}

export function sendError(response: ServerResponse, requestId: string, error: HttpError) {
  const headers: Record<string, string> = { Connection: 'close' };
  if (error.status === 401) headers['WWW-Authenticate'] = 'Bearer';
  if (error.retryAfterSeconds !== undefined) headers['Retry-After'] = String(error.retryAfterSeconds);
  // ErrorResponse.message is capped at 512 characters and must stay readable.
  const message = error.message.length > 512 ? `${error.message.slice(0, 511)}…` : error.message;
  sendJson(response, error.status, {
    requestId,
    error: {
      status: error.status,
      code: error.code,
      retryable: error.retryable,
      message,
    },
  }, headers);
}

export function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]!);
}
