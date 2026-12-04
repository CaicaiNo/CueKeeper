import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  defaultAgentConfigPath, normalizeServer, publicAgentConfig, readAgentConfig, writeAgentConfig,
} from '../dist/agent/config.js';
import { enrollAgent } from '../dist/agent/runtime.js';

test('enrollment stores a 0600 config and status never exposes the agent token', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cuekeeper-agent-config-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'agent.json');
  const http = {
    async enroll(token, request) {
      assert.equal(token, 'enrollment-token');
      assert.equal(request.name, 'Mac mini');
      return { protocol: 1, clientId: 'cli_test', token: 'agent-secret', serverTime: new Date().toISOString() };
    },
  };
  const config = await enrollAgent({
    server: 'http://127.0.0.1:18080/', enrollmentToken: 'enrollment-token', name: 'Mac mini',
    configPath: path, http,
  });
  assert.equal(config.token, 'agent-secret');
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).token, 'agent-secret');
  assert.equal(publicAgentConfig(config).token, undefined);
  assert.equal((await readAgentConfig(path)).server, 'http://127.0.0.1:18080');
  assert.match(defaultAgentConfigPath(), /\.cuekeeper\/agent\.json$/);
});

test('the config rejects unsafe server URLs and incomplete files', async t => {
  assert.throws(() => normalizeServer('file:///tmp/server'), /http or https/);
  assert.throws(() => normalizeServer('http://user:pass@example.test'), /must not contain credentials/);
  assert.throws(() => normalizeServer('http://example.test/?x=1'), /query or fragment/);
  const root = mkdtempSync(join(tmpdir(), 'cuekeeper-agent-config-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'agent.json');
  await import('node:fs/promises').then(fs => fs.writeFile(path, '{"version":1}\n'));
  await assert.rejects(readAgentConfig(path), /incomplete/);
  await assert.rejects(writeAgentConfig({
    version: 1, server: 'http://example.test', clientId: 'x', token: '', name: 'x',
    enrolledAt: new Date().toISOString(),
  }, path), /token is empty/);
});
