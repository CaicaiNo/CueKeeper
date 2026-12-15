import assert from 'node:assert/strict';
import test from 'node:test';

test('deliberate failure to verify the required check blocks merging', () => {
  assert.equal(1, 2, 'deliberate failure: this PR must not be mergeable');
});
