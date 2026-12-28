const test = require('node:test');
const assert = require('node:assert/strict');
const { assignmentCookie } = require('../src/experiments.js');

test('stores the assigned variant', () => {
  assert.match(assignmentCookie('new-checkout', 'b'), /^new-checkout=b;/);
});

test('accepts the experiment names marketing uses', () => {
  assert.match(assignmentCookie('spring sale banner', 'a'), /=a;/);
});
