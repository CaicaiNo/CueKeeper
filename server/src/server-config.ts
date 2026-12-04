import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

/** Protocol hard limit for a bundle (1 GiB). */
export const protocolMaxBundleBytes = 1_073_741_824;
export const defaultArtifactTtlDays = 30;
export const defaultMaxBundleBytes = 256 * 1024 * 1024;

const idPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const sha256Pattern = /^[0-9a-f]{64}$/;
const releaseChannels = ['stable', 'beta', 'canary'] as const;

export type TokenScope = 'runs:write' | 'runs:read' | 'admin';
export type ReleaseChannel = typeof releaseChannels[number];

export interface ServerProject {
  id: string;
  name: string;
  /** Days the bundle and viewer stay downloadable after completion. */
  artifactTtlDays: number;
  maxBundleBytes: number;
}

export interface ServerToken {
  /** Admin-facing label; never sent in responses or logs with the token value. */
  id: string;
  /** SHA-256 of the bearer token, lowercase hex. The token itself is not stored. */
  sha256: string;
  scopes: TokenScope[];
  /** Absent for a workspace token; set for a project token. */
  projectId?: string;
}

/** A machine that is allowed to connect as an agent. */
export interface ServerAgent {
  id: string;
  name?: string;
  tokenSha256: string;
  labels?: string[];
}

/** A short-lived token used once to enroll a new agent and receive its own token. */
export interface EnrollmentToken {
  id: string;
  tokenSha256: string;
}

export interface ServerSettings {
  allowShell: boolean;
  requireLocalShellApproval: boolean;
  heartbeatIntervalMs: number;
  updateCheckIntervalMs: number;
  releaseChannel: ReleaseChannel;
}

export interface ServerConfig {
  version: 2;
  host: string;
  port: number;
  projects: ServerProject[];
  tokens: ServerToken[];
  agents: ServerAgent[];
  enrollment: EnrollmentToken[];
  settings: ServerSettings;
}

export class ServerConfigError extends Error {
  readonly code = 'SERVER_CONFIG';

  constructor(message: string) {
    super(message);
    this.name = 'ServerConfigError';
  }
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function rejectUnknown(value: Record<string, unknown>, allowed: readonly string[], where: string) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new ServerConfigError(`Unknown ${where} field: ${key}`);
  }
}

function stringField(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value) throw new ServerConfigError(`Server config ${field} is required`);
  return value;
}

function shortStringList(value: unknown, field: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 32) {
    throw new ServerConfigError(`Server config ${field} must be an array of up to 32 strings`);
  }
  return value.map((item, index) => {
    const text = stringField(item, `${field}[${index}]`);
    if (text.length > 256) throw new ServerConfigError(`Server config ${field}[${index}] is too long`);
    return text;
  });
}

function parseHost(value: unknown): string {
  if (value === undefined) return '127.0.0.1';
  if (typeof value !== 'string' || !value.trim()) throw new ServerConfigError('Server config host is invalid');
  const host = value.trim();
  // A host only: no scheme, path, credentials or port. IPv6 literals keep their brackets.
  if (/[\s/@?#]/.test(host) || host.includes('://')) {
    throw new ServerConfigError('Server config host must be a bare host name or IP address');
  }
  if (host.includes(':') && !/^\[[0-9a-fA-F:.]+\]$/.test(host)) {
    throw new ServerConfigError('Server config host must not include a port');
  }
  return host;
}

export function parseServerHost(value: string): string {
  return parseHost(value);
}

function integerInRange(value: unknown, field: string, minimum: number, maximum: number, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || (value as number) < minimum || (value as number) > maximum) {
    throw new ServerConfigError(`Server config ${field} must be an integer from ${minimum} to ${maximum}`);
  }
  return value as number;
}

function booleanField(value: unknown, field: string, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') throw new ServerConfigError(`Server config ${field} must be a boolean`);
  return value;
}

function parseProject(value: unknown, index: number): ServerProject {
  if (!isRecord(value)) throw new ServerConfigError(`Server config projects[${index}] must be an object`);
  rejectUnknown(value, ['id', 'name', 'artifactTtlDays', 'maxBundleBytes'], `projects[${index}]`);
  const id = stringField(value.id, `projects[${index}].id`);
  if (!idPattern.test(id)) {
    throw new ServerConfigError(`Server config projects[${index}].id must match ^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$`);
  }
  const name = value.name === undefined ? id : stringField(value.name, `projects[${index}].name`);
  return {
    id,
    name,
    artifactTtlDays: integerInRange(value.artifactTtlDays, 'projects[].artifactTtlDays', 0, 3650, defaultArtifactTtlDays),
    maxBundleBytes: integerInRange(value.maxBundleBytes, 'projects[].maxBundleBytes', 1, protocolMaxBundleBytes,
      defaultMaxBundleBytes),
  };
}

function parseToken(value: unknown, index: number, projects: Set<string>): ServerToken {
  if (!isRecord(value)) throw new ServerConfigError(`Server config tokens[${index}] must be an object`);
  rejectUnknown(value, ['id', 'tokenSha256', 'scopes', 'projectId'], `tokens[${index}]`);
  const id = stringField(value.id, `tokens[${index}].id`);
  if (!idPattern.test(id)) {
    throw new ServerConfigError(`Server config tokens[${index}].id must match ^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$`);
  }
  const sha256 = stringField(value.tokenSha256, `tokens[${index}].tokenSha256`);
  if (!sha256Pattern.test(sha256)) {
    throw new ServerConfigError(`Server config tokens[${index}].tokenSha256 must be a lowercase SHA-256`);
  }
  if (!Array.isArray(value.scopes) || value.scopes.length === 0) {
    throw new ServerConfigError(`Server config tokens[${index}].scopes must list runs:read, runs:write and/or admin`);
  }
  const scopes = [...new Set(value.scopes)];
  for (const scope of scopes) {
    if (scope !== 'runs:read' && scope !== 'runs:write' && scope !== 'admin') {
      throw new ServerConfigError(`Server config tokens[${index}].scopes has unknown scope: ${String(scope)}`);
    }
  }
  const token: ServerToken = { id, sha256, scopes: scopes as TokenScope[] };
  if (value.projectId !== undefined) {
    const projectId = stringField(value.projectId, `tokens[${index}].projectId`);
    if (!projects.has(projectId)) {
      throw new ServerConfigError(`Server config tokens[${index}].projectId does not name a configured project`);
    }
    token.projectId = projectId;
  }
  return token;
}

function parseAgent(value: unknown, index: number): ServerAgent {
  if (!isRecord(value)) throw new ServerConfigError(`Server config agents[${index}] must be an object`);
  rejectUnknown(value, ['id', 'name', 'tokenSha256', 'labels'], `agents[${index}]`);
  const id = stringField(value.id, `agents[${index}].id`);
  if (!idPattern.test(id)) {
    throw new ServerConfigError(`Server config agents[${index}].id must match ^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$`);
  }
  const sha256 = stringField(value.tokenSha256, `agents[${index}].tokenSha256`);
  if (!sha256Pattern.test(sha256)) {
    throw new ServerConfigError(`Server config agents[${index}].tokenSha256 must be a lowercase SHA-256`);
  }
  return {
    id,
    ...(value.name === undefined ? {} : { name: stringField(value.name, `agents[${index}].name`) }),
    tokenSha256: sha256,
    labels: shortStringList(value.labels, `agents[${index}].labels`),
  };
}

function parseEnrollment(value: unknown, index: number): EnrollmentToken {
  if (!isRecord(value)) throw new ServerConfigError(`Server config enrollment[${index}] must be an object`);
  rejectUnknown(value, ['id', 'tokenSha256'], `enrollment[${index}]`);
  const id = stringField(value.id, `enrollment[${index}].id`);
  if (!idPattern.test(id)) {
    throw new ServerConfigError(`Server config enrollment[${index}].id must match ^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$`);
  }
  const sha256 = stringField(value.tokenSha256, `enrollment[${index}].tokenSha256`);
  if (!sha256Pattern.test(sha256)) {
    throw new ServerConfigError(`Server config enrollment[${index}].tokenSha256 must be a lowercase SHA-256`);
  }
  return { id, tokenSha256: sha256 };
}

function parseSettings(value: unknown): ServerSettings {
  if (value === undefined) {
    return {
      allowShell: true,
      requireLocalShellApproval: false,
      heartbeatIntervalMs: 15_000,
      updateCheckIntervalMs: 5 * 60_000,
      releaseChannel: 'stable',
    };
  }
  if (!isRecord(value)) throw new ServerConfigError('Server config settings must be an object');
  rejectUnknown(value, [
    'allowShell', 'requireLocalShellApproval', 'heartbeatIntervalMs', 'updateCheckIntervalMs', 'releaseChannel',
  ], 'settings');
  const channel = value.releaseChannel ?? 'stable';
  if (typeof channel !== 'string' || !releaseChannels.includes(channel as ReleaseChannel)) {
    throw new ServerConfigError('Server config settings.releaseChannel must be stable, beta or canary');
  }
  return {
    allowShell: booleanField(value.allowShell, 'settings.allowShell', true),
    requireLocalShellApproval: booleanField(value.requireLocalShellApproval, 'settings.requireLocalShellApproval', false),
    heartbeatIntervalMs: integerInRange(value.heartbeatIntervalMs, 'settings.heartbeatIntervalMs', 1_000, 120_000, 15_000),
    updateCheckIntervalMs: integerInRange(value.updateCheckIntervalMs, 'settings.updateCheckIntervalMs',
      10_000, 24 * 60 * 60_000, 5 * 60_000),
    releaseChannel: channel as ReleaseChannel,
  };
}

function uniqueIds<T extends { id: string }>(items: T[], kind: string) {
  const seen = new Set<string>();
  for (const item of items) {
    if (seen.has(item.id)) throw new ServerConfigError(`Duplicate server ${kind} id: ${item.id}`);
    seen.add(item.id);
  }
}

/**
 * Validate the admin-provided server config. Tokens are configured only by
 * digest, so a plaintext `token` field is rejected instead of being silently
 * ignored. Version 1 is the report-upload-only config; it is upgraded in
 * memory with empty agent/enrollment sections and default settings.
 */
export function parseServerConfig(value: unknown): ServerConfig {
  if (!isRecord(value)) throw new ServerConfigError('Server config must be a JSON object');
  rejectUnknown(value, [
    'version', 'host', 'port', 'projects', 'tokens', 'agents', 'enrollment', 'settings',
  ], 'server config');
  if (value.version !== 1 && value.version !== 2) {
    throw new ServerConfigError('Unsupported server config version');
  }
  if (!Array.isArray(value.projects) || value.projects.length === 0) {
    throw new ServerConfigError('Server config projects must be a non-empty array');
  }
  const projects = value.projects.map(parseProject);
  const projectIds = new Set<string>();
  for (const project of projects) {
    if (projectIds.has(project.id)) throw new ServerConfigError(`Duplicate server project id: ${project.id}`);
    projectIds.add(project.id);
  }
  if (!Array.isArray(value.tokens) || value.tokens.length === 0) {
    throw new ServerConfigError('Server config tokens must be a non-empty array');
  }
  const tokens = value.tokens.map((token, index) => parseToken(token, index, projectIds));
  uniqueIds(tokens, 'token');
  const agents = value.agents === undefined ? [] : (() => {
    if (!Array.isArray(value.agents)) throw new ServerConfigError('Server config agents must be an array');
    const parsed = value.agents.map(parseAgent);
    uniqueIds(parsed, 'agent');
    return parsed;
  })();
  const enrollment = value.enrollment === undefined ? [] : (() => {
    if (!Array.isArray(value.enrollment)) throw new ServerConfigError('Server config enrollment must be an array');
    const parsed = value.enrollment.map(parseEnrollment);
    uniqueIds(parsed, 'enrollment token');
    return parsed;
  })();
  return {
    version: 2,
    host: parseHost(value.host),
    port: integerInRange(value.port, 'port', 1, 65535, 8787),
    projects,
    tokens,
    agents,
    enrollment,
    settings: parseSettings(value.settings),
  };
}

export async function loadServerConfig(path: string): Promise<ServerConfig> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new ServerConfigError(`Cannot read server config ${path}: ${reason}`);
  }
  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch {
    throw new ServerConfigError(`Server config ${path} is not valid JSON`);
  }
  return parseServerConfig(value);
}
