const test = require('node:test');
const assert = require('node:assert/strict');

test('reports degraded when any check fails', () => {
  const summarize = (checks) => (checks.every((check) => check.ok) ? 'operational' : 'degraded');
  assert.equal(summarize([{ ok: true }, { ok: false }]), 'degraded');
});
