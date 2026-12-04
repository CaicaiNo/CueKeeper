import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { scanFlowInventory, uploadMissingFlows } from '../dist/agent/flows.js';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');

test('the workflow inventory hashes raw bytes and uploads only missing digests', async t => {
  const root = mkdtempSync(join(tmpdir(), 'cuekeeper-agent-flows-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const first = JSON.stringify({ version: 2, id: 'login', name: '登录回归', steps: [] });
  const second = JSON.stringify({ version: 2, id: 'logout', name: '退出回归', steps: [] });
  writeFileSync(join(root, 'login.flow.json'), first);
  writeFileSync(join(root, 'logout.flow.json'), second);
  writeFileSync(join(root, 'not-a-flow.json'), '{}');
  writeFileSync(join(root, 'broken.flow.json'), '{');
  const inventory = await scanFlowInventory(root);
  assert.equal(inventory.summaries.length, 2);
  assert.deepEqual(inventory.summaries.map(flow => flow.id), ['login', 'logout']);
  assert.equal(inventory.summaries[0].sha256, sha(Buffer.from(first)));
  assert.equal(inventory.summaries[0].bytes, Buffer.byteLength(first));
  assert.ok(inventory.warnings.some(warning => /broken\.flow\.json/.test(warning)));
  const uploaded = [];
  const http = { async uploadFlow(digest, bytes) { uploaded.push([digest, Buffer.from(bytes).toString('utf8')]); } };
  const missing = [inventory.summaries[0].sha256, 'b'.repeat(64)];
  const warnings = await uploadMissingFlows(http, inventory, missing);
  assert.deepEqual(uploaded.map(([digest]) => digest), [inventory.summaries[0].sha256]);
  assert.equal(uploaded[0][1], first);
  assert.ok(warnings.some(warning => /missing local workflow/.test(warning)));
});
