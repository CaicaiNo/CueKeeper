import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { hashFlow, parseFlow } from '../dist/shared/src/flow.js';
import { startServer } from '../dist/server/src/server.js';
import { hashToken, parseServerConfig } from '../dist/server/src/server-config.js';

const root = fileURLToPath(new URL('../..', import.meta.url));
const example = name => JSON.parse(readFileSync(join(root, 'examples', `${name}.json`), 'utf8'));
const flow = example('textedit.flow');
const report = example('textedit.report');
const flowBytes = strToU8(`${JSON.stringify(flow, null, 2)}\n`);
const reportBytes = strToU8(`${JSON.stringify(report, null, 2)}\n`);
const indexBytes = strToU8('<!doctype html><meta charset="utf-8"><title>report</title><p>ok</p>');
const flowSha256 = hashFlow(parseFlow(flow));

function bundle() {
  const files = {
    'index.html': indexBytes,
    'report.json': reportBytes,
    'flow.json': flowBytes,
  };
  const manifest = {
    version: 1,
    flowId: flow.id,
    flowSha256,
    reportStartedAt: report.startedAt,
    files: Object.fromEntries(Object.entries(files).map(([name, bytes]) => [name, {
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    }])),
    assets: [],
  };
  return Buffer.from(zipSync({ ...files, 'manifest.json': strToU8(`${JSON.stringify(manifest)}\n`) }));
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function config() {
  return parseServerConfig({
    version: 2,
    host: '127.0.0.1',
    projects: [{ id: 'p1', maxBundleBytes: 64 * 1024 }],
    tokens: [
      { id: 'admin', tokenSha256: hashToken('admin-token'), scopes: ['admin', 'runs:read', 'runs:write'] },
      { id: 'writer', tokenSha256: hashToken('writer-token'), scopes: ['runs:write'], projectId: 'p1' },
      { id: 'reader', tokenSha256: hashToken('reader-token'), scopes: ['runs:read'], projectId: 'p1' },
    ],
  });
}

test('report upload create, chunk, complete, list, bundle and viewer', async t => {
  const data = mkdtempSync(join(tmpdir(), 'cuekeeper-upload-test-'));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const server = await startServer({ config: config(), dataDir: data, port: 0 });
  t.after(() => server.close());
  const bytes = bundle();
  const digest = sha256(bytes);

  const create = await fetch(`${server.url}/api/v1/projects/p1/runs`, {
    method: 'POST',
    headers: { Authorization: 'Bearer writer-token', 'Content-Type': 'application/json', 'Idempotency-Key': digest },
    body: JSON.stringify({ bundleBytes: bytes.length }),
  });
  assert.equal(create.status, 201);
  const ticket = await create.json();
  assert.equal(ticket.state, 'pending');

  const chunkPath = `/api/v1/projects/p1/runs/${ticket.runId}/uploads/${ticket.upload.uploadId}/chunks/0`;
  const chunk = await fetch(`${server.url}${chunkPath}`, {
    method: 'PUT',
    headers: {
      Authorization: 'Bearer writer-token', 'Content-Type': 'application/octet-stream', 'X-Chunk-Sha256': digest,
    },
    body: bytes,
  });
  assert.equal(chunk.status, 204);

  const complete = await fetch(
    `${server.url}/api/v1/projects/p1/runs/${ticket.runId}/uploads/${ticket.upload.uploadId}/complete`,
    { method: 'POST', headers: { Authorization: 'Bearer writer-token' } },
  );
  assert.equal(complete.status, 200);
  const summary = await complete.json();
  assert.equal(summary.status, 'passed');
  assert.equal(summary.flowId, flow.id);

  const list = await fetch(`${server.url}/api/v1/projects/p1/runs`, {
    headers: { Authorization: 'Bearer reader-token' },
  });
  assert.equal(list.status, 200);
  const listed = await list.json();
  assert.equal(listed.items.length, 1);
  assert.equal(listed.items[0].runId, ticket.runId);

  const bundleResponse = await fetch(`${server.url}/api/v1/projects/p1/runs/${ticket.runId}/bundle`, {
    headers: { Authorization: 'Bearer reader-token' },
  });
  assert.equal(bundleResponse.status, 200);
  assert.deepEqual(Buffer.from(await bundleResponse.arrayBuffer()), bytes);

  const viewer = await fetch(`${server.url}/api/v1/projects/p1/runs/${ticket.runId}/viewer`, {
    headers: { Authorization: 'Bearer reader-token' },
  });
  assert.equal(viewer.status, 200);
  assert.match(await viewer.text(), /report/);

  const wrongProject = await fetch(`${server.url}/api/v1/projects/p2/runs`, {
    method: 'POST',
    headers: { Authorization: 'Bearer writer-token', 'Content-Type': 'application/json',
      'Idempotency-Key': digest },
    body: JSON.stringify({ bundleBytes: bytes.length }),
  });
  assert.equal(wrongProject.status, 403);

  const idempotent = await fetch(`${server.url}/api/v1/projects/p1/runs`, {
    method: 'POST',
    headers: { Authorization: 'Bearer writer-token', 'Content-Type': 'application/json', 'Idempotency-Key': digest },
    body: JSON.stringify({ bundleBytes: bytes.length }),
  });
  assert.equal(idempotent.status, 200);
  assert.equal((await idempotent.json()).state, 'ready');
});
