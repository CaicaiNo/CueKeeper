import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';

test('the stdio bridge speaks MCP and forwards tools to the app endpoint', async t => {
  const calls = [];
  const server = createServer((request, response) => {
    assert.equal(request.headers['x-cuekeeper-mcp'], 'bridge-token');
    let body = '';
    request.setEncoding('utf8');
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      const parsed = JSON.parse(body);
      calls.push(parsed);
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({
        ok: true,
        result: { tool: parsed.tool, args: parsed.args, fromApp: true },
      }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const address = server.address();
  assert.ok(address && typeof address === 'object');

  const root = await mkdtemp(join(tmpdir(), 'cuekeeper-mcp-bridge-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const configPath = join(root, 'mcp.json');
  await writeFile(configPath, JSON.stringify({
    version: 1, url: `http://127.0.0.1:${address.port}/mcp`, token: 'bridge-token',
  }), { mode: 0o600 });

  const child = spawn(process.execPath, ['dist/cli.js', 'mcp'], {
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, CUEKEEPER_MCP_CONFIG: configPath },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => child.kill());
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const answers = [];
  lines.on('line', line => answers.push(JSON.parse(line)));
  const waitFor = async count => {
    const deadline = Date.now() + 5000;
    while (answers.length < count && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.ok(answers.length >= count, `expected ${count} answers, got ${answers.length}`);
  };

  const send = message => child.stdin.write(`${JSON.stringify(message)}\n`);
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  await waitFor(1);
  assert.equal(answers[0].result.serverInfo.name, 'cuekeeper');

  send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  await waitFor(2);
  assert.ok(answers[1].result.tools.some(tool => tool.name === 'cuekeeper_create_flow'));
  assert.equal(calls.length, 0, 'initialize and tools/list stay local to the bridge');

  send({
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'cuekeeper_guide', arguments: { topic: 'click' } },
  });
  await waitFor(3);
  const forwarded = JSON.parse(answers[2].result.content[0].text);
  assert.deepEqual(forwarded, { tool: 'cuekeeper_guide', args: { topic: 'click' }, fromApp: true });
  assert.deepEqual(calls, [{ tool: 'cuekeeper_guide', args: { topic: 'click' } }]);

  child.stdin.end();
  const exit = await new Promise(resolve => child.on('exit', code => resolve(code)));
  assert.equal(exit, 0);
});
