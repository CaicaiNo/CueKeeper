import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { readFile } from 'node:fs/promises';
import { writeFileAtomic } from '../files.js';

/** Local agent configuration. The token is never printed or logged. */
export interface AgentConfig {
  version: 1;
  server: string;
  clientId: string;
  token: string;
  name: string;
  enrolledAt: string;
  /** Default directory scanned for local workflows. */
  flowsDir?: string;
  lastSyncAt?: string;
  lastVersion?: string;
  /** Last downloaded update, for status only. */
  lastUpdate?: { version: string; sha256: string; path: string; at: string };
}

export function defaultAgentConfigPath(home = homedir()): string {
  return join(home, '.cuekeeper', 'agent.json');
}

export function normalizeServer(value: string): string {
  const text = value.trim();
  if (!text) throw new Error('The server URL is empty');
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error('The server URL is not valid');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('The server URL must use http or https');
  }
  if (url.username || url.password) throw new Error('The server URL must not contain credentials');
  if (url.search || url.hash) throw new Error('The server URL must not contain a query or fragment');
  url.pathname = url.pathname.replace(/\/+$/, '');
  return url.toString().replace(/\/$/, '');
}

export function publicAgentConfig(config: AgentConfig) {
  const { token: _token, ...visible } = config;
  return visible;
}

export async function readAgentConfig(path = defaultAgentConfigPath()): Promise<AgentConfig | undefined> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error('The local agent configuration is not valid JSON');
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('The local agent configuration is not an object');
  }
  const record = value as Record<string, unknown>;
  if (record.version !== 1 || typeof record.server !== 'string' || typeof record.clientId !== 'string' ||
      typeof record.token !== 'string' || !record.token || typeof record.name !== 'string' ||
      typeof record.enrolledAt !== 'string') {
    throw new Error('The local agent configuration is incomplete');
  }
  return {
    version: 1,
    server: normalizeServer(record.server),
    clientId: record.clientId,
    token: record.token,
    name: record.name,
    enrolledAt: record.enrolledAt,
    ...(typeof record.flowsDir === 'string' ? { flowsDir: record.flowsDir } : {}),
    ...(typeof record.lastSyncAt === 'string' ? { lastSyncAt: record.lastSyncAt } : {}),
    ...(typeof record.lastVersion === 'string' ? { lastVersion: record.lastVersion } : {}),
    ...(record.lastUpdate && typeof record.lastUpdate === 'object' && !Array.isArray(record.lastUpdate)
      ? { lastUpdate: record.lastUpdate as AgentConfig['lastUpdate'] } : {}),
  };
}

export async function writeAgentConfig(config: AgentConfig, path = defaultAgentConfigPath()): Promise<void> {
  const normalized: AgentConfig = { ...config, version: 1, server: normalizeServer(config.server) };
  if (!normalized.token) throw new Error('The agent token is empty');
  await writeFileAtomic(resolve(path), `${JSON.stringify(normalized, null, 2)}\n`);
}

export function defaultFlowsDir(home = homedir()): string {
  return join(home, '.cuekeeper', 'recordings');
}

export function agentConfigDirectory(path = defaultAgentConfigPath()): string {
  return dirname(resolve(path));
}
