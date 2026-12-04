import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { ReadableStream } from 'node:stream/web';
import test from 'node:test';
import { AgentHttp, parseSse } from '../dist/agent/client.js';

test('SSE parsing handles comments, CRLF and multi-line data', async () => {
  const body = new ReadableStream({
    start(controller) {
      const encoder = new TextEncoder();
      controller.enqueue(encoder.encode(': heartbeat\r\n'));
      controller.enqueue(encoder.encode('event: hello\r\n'));
      controller.enqueue(encoder.encode('data: {"a":1,\r\n'));
      controller.enqueue(encoder.encode('data: "b":2}\r\n\r\n'));
      controller.enqueue(encoder.encode('event: task.updated\ndata: {"taskId":"t1"}\n\n'));
      controller.close();
    },
  });
  const messages = [];
  for await (const message of parseSse(body)) messages.push(message);
  assert.deepEqual(messages, [
    { event: 'hello', data: { a: 1, b: 2 } },
    { event: 'task.updated', data: { taskId: 't1' } },
  ]);
});

test('the agent HTTP client enrolls, syncs, posts events, transfers flows and streams', async t => {
  const seen = [];
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://localhost');
    const auth = request.headers.authorization;
    seen.push([request.method, url.pathname, auth]);
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString('utf8');
    if (url.pathname === '/api/v1/agent/enroll') {
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ protocol: 1, clientId: 'cli_test', token: 'agent-token', serverTime: new Date().toISOString() }));
      return;
    }
    if (url.pathname === '/api/v1/agent/sync') {
      response.end(JSON.stringify({
        protocol: 1, serverTime: new Date().toISOString(),
        client: { id: 'cli_test', status: 'online', connected: false, flows: [] },
        tasks: [], missingFlows: [], settings: {
          heartbeatIntervalMs: 15000, allowShell: true, requireLocalShellApproval: true, updateCheckIntervalMs: 300000,
        }, update: { available: false },
      }));
      return;
    }
    if (url.pathname === '/api/v1/agent/events') {
      const events = JSON.parse(body).events;
      response.end(JSON.stringify({ protocol: 1, accepted: events.length, lastSeq: events.at(-1)?.seq ?? 0 }));
      return;
    }
    if (url.pathname.startsWith('/api/v1/agent/flows/')) {
      if (request.method === 'PUT') {
        assert.equal(body, '{"flow":true}');
        response.end(JSON.stringify({ id: 'f', name: 'f', sha256: url.pathname.split('/').at(-1), bytes: body.length }));
      } else {
        response.end('{"flow":true}');
      }
      return;
    }
    if (url.pathname === '/api/v1/agent/tasks/tsk_1/report') {
      assert.equal(request.method, 'PUT');
      assert.equal(request.headers['content-type'], 'application/json');
      assert.equal(request.headers['x-report-sha256'], createHash('sha256').update(body).digest('hex'));
      assert.equal(body, '{"flowId":"f","flowSha256":"abc","status":"passed","mode":"replay"}');
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({
        format: 'json', sha256: request.headers['x-report-sha256'], bytes: body.length,
        flowId: 'f', status: 'passed', mode: 'replay', uploadedAt: new Date().toISOString(), viewer: true,
      }));
      return;
    }
    if (url.pathname === '/api/v1/agent/update') {
      response.end(JSON.stringify({
        available: true, currentVersion: '0.1.0',
        latest: {
          id: 'rel_1', version: '0.2.0', platform: 'macos', arch: 'arm64', channel: 'stable',
          filename: 'update.tar.gz', bytes: 4, sha256: 'a'.repeat(64), mandatory: false,
          url: '/artifact', publishedAt: new Date().toISOString(),
        },
      }));
      return;
    }
    if (url.pathname === '/artifact') {
      response.end('test');
      return;
    }
    if (url.pathname === '/api/v1/agent/stream') {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.write('event: hello\ndata: {"protocol":1}\n\n');
      response.end();
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'no', retryable: false } }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const address = server.address();
  const base = `http://127.0.0.1:${address.port}`;
  const client = new AgentHttp({ server: base });
  const enrolled = await client.enroll('enrollment-token', { name: 'test' });
  assert.equal(enrolled.token, 'agent-token');
  client.token = enrolled.token;
  const sync = await client.sync({ version: '0.1.0', flows: [] });
  assert.equal(sync.protocol, 1);
  const events = await client.events([{
    seq: 1, type: 'task.started', taskId: 'tsk_1', revision: 1, at: new Date().toISOString(),
  }]);
  assert.equal(events.accepted, 1);
  await client.uploadFlow('a'.repeat(64), Buffer.from('{"flow":true}'));
  const report = await client.uploadReport('tsk_1', '{"flowId":"f","flowSha256":"abc","status":"passed","mode":"replay"}');
  assert.equal(report.format, 'json');
  assert.equal(Buffer.from(await client.downloadFlow('a'.repeat(64))).toString('utf8'), '{"flow":true}');
  const manifest = await client.update({ version: '0.1.0' });
  assert.equal(manifest.available, true);
  assert.equal(Buffer.from(await client.downloadArtifact(manifest.latest.url)).toString('utf8'), 'test');
  const streamed = [];
  for await (const message of client.stream(new AbortController().signal)) streamed.push(message);
  assert.deepEqual(streamed, [{ event: 'hello', data: { protocol: 1 } }]);
  assert.ok(seen.some(([method, path, auth]) => method === 'POST' && path === '/api/v1/agent/enroll' &&
    auth === 'Bearer enrollment-token'));
  assert.ok(seen.some(([method, path, auth]) => method === 'GET' && path === '/api/v1/agent/stream' &&
    auth === 'Bearer agent-token'));
});
