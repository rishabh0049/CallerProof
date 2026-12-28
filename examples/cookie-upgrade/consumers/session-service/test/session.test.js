const test = require('node:test');
const assert = require('node:assert/strict');
const { sessionCookie } = require('../src/session.js');

test('issues an http-only session cookie', () => {
  const header = sessionCookie('abc123');
  assert.match(header, /^session=abc123;/);
  assert.match(header, /HttpOnly/);
});

test('expires after a week', () => {
  assert.match(sessionCookie('abc123'), /Max-Age=604800/);
});
