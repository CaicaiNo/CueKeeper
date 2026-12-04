import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const cliPath = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

function runCli(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cliPath, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += String(chunk); });
    child.stderr.on('data', chunk => { stderr += String(chunk); });
    child.once('close', code => resolve({ status: code, stdout, stderr }));
  });
}

test('agent enroll/status keep the agent token private', async t => {
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({
      protocol: 1, clientId: 'cli_enrolled', token: 'agent-secret-token',
      serverTime: new Date().toISOString(),
    }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const root = mkdtempSync(join(tmpdir(), 'cuekeeper-agent-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = join(root, 'agent.json');
  const address = server.address();
  const enrolled = await runCli(['agent', 'enroll',
    '--server', `http://127.0.0.1:${address.port}`, '--token', 'enrollment-token',
    '--name', 'Mac mini', '--config', config,
  ]);
  assert.equal(enrolled.status, 0, enrolled.stderr);
  assert.doesNotMatch(enrolled.stdout, /agent-secret-token/);
  assert.equal(statSync(config).mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(config, 'utf8')).clientId, 'cli_enrolled');
  const status = await runCli(['agent', 'status', '--config', config]);
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /cli_enrolled/);
  assert.doesNotMatch(status.stdout, /agent-secret-token/);
  assert.doesNotMatch(status.stdout, /enrollment-token/);
});
