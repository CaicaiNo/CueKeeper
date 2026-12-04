import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { acquireAgentLock, agentLockPath, stopAgentFromLock } from '../dist/agent/lock.js';

test('one agent lock per config refuses a second live owner', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cuekeeper-agent-lock-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = join(root, 'agent.json');
  const lock = await acquireAgentLock(config);
  assert.equal(statSync(lock.path).mode & 0o777, 0o600);
  await assert.rejects(acquireAgentLock(config), error => error.code === 'AGENT_ALREADY_RUNNING');
  await lock.release();
  const again = await acquireAgentLock(config);
  await again.release();
});

test('a stale lock is replaced, and a foreign live process is never signalled', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cuekeeper-agent-lock-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = join(root, 'agent.json');
  writeFileSync(agentLockPath(config), JSON.stringify({ pid: 999_999, config }));
  const lock = await acquireAgentLock(config);
  await lock.release();

  writeFileSync(agentLockPath(config), JSON.stringify({ pid: process.pid, config }));
  await assert.rejects(stopAgentFromLock(config, 100), error => error.code === 'LOCK_FOREIGN_PROCESS');
  rmSync(agentLockPath(config), { force: true });
});
