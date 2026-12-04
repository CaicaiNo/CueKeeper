import { spawnSync } from 'node:child_process';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export class AgentLockError extends Error {
  constructor(readonly code: 'AGENT_ALREADY_RUNNING' | 'LOCK_FOREIGN_PROCESS', message: string) {
    super(message);
    this.name = 'AgentLockError';
  }
}

export interface AgentLock {
  path: string;
  release: () => Promise<void>;
}

type LockRecord = { pid?: unknown; config?: unknown; startedAt?: unknown };

export function agentLockPath(configPath: string): string {
  return join(dirname(configPath), 'agent.lock');
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function readLock(path: string): Promise<{ pid: number; config?: string } | undefined> {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as LockRecord;
    return typeof parsed.pid === 'number' && Number.isSafeInteger(parsed.pid) && parsed.pid > 0
      ? { pid: parsed.pid, ...(typeof parsed.config === 'string' ? { config: parsed.config } : {}) }
      : undefined;
  } catch {
    return undefined;
  }
}

function isAgentProcess(pid: number, configPath: string): boolean {
  const probe = spawnSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' });
  if (probe.error || probe.status !== 0) return false;
  const command = probe.stdout;
  return command.includes('agent start') && command.includes(configPath);
}

/** Take the per-config agent lock. A live owner is refused, a stale file is replaced. */
export async function acquireAgentLock(configPath: string): Promise<AgentLock> {
  const path = agentLockPath(configPath);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await writeFile(path, `${JSON.stringify({
        pid: process.pid, config: configPath, startedAt: new Date().toISOString(),
      })}\n`, { flag: 'wx', mode: 0o600 });
      return {
        path,
        release: async () => {
          const current = await readLock(path);
          if (current?.pid === process.pid) await unlink(path).catch(() => undefined);
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const owner = await readLock(path);
      if (owner && isAlive(owner.pid)) {
        throw new AgentLockError('AGENT_ALREADY_RUNNING',
          `An agent is already running for this config (pid ${owner.pid})`);
      }
      await unlink(path).catch(() => undefined);
    }
  }
  throw new AgentLockError('AGENT_ALREADY_RUNNING', 'Could not acquire the agent lock');
}

/**
 * Stop the agent named by the lock before a workbench starts a replacement.
 * The command line must still be an agent for this config, so a reused PID is
 * never signalled. Returns true when a live agent was stopped.
 */
export async function stopAgentFromLock(configPath: string, waitMs = 3_000): Promise<boolean> {
  const path = agentLockPath(configPath);
  const owner = await readLock(path);
  if (!owner) return false;
  if (!isAlive(owner.pid)) {
    await unlink(path).catch(() => undefined);
    return false;
  }
  if (!isAgentProcess(owner.pid, configPath)) {
    throw new AgentLockError('LOCK_FOREIGN_PROCESS',
      `The agent lock belongs to a different process (pid ${owner.pid}); refusing to stop it`);
  }
  try { process.kill(owner.pid, 'SIGTERM'); } catch { /* already gone */ }
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    if (!isAlive(owner.pid)) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  if (isAlive(owner.pid)) {
    try { process.kill(owner.pid, 'SIGKILL'); } catch { /* already gone */ }
  }
  await unlink(path).catch(() => undefined);
  return true;
}
