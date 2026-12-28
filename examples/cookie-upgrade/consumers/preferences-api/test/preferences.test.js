const test = require('node:test');
const assert = require('node:assert/strict');
const { readPreferences } = require('../src/preferences.js');

test('reads stored preferences', () => {
  assert.deepEqual(readPreferences('theme=dark; locale=fr'), { theme: 'dark', locale: 'fr' });
});

test('falls back when nothing is stored', () => {
  assert.deepEqual(readPreferences(undefined), { theme: 'system', locale: 'en' });
});

test('ignores a theme it does not know', () => {
  assert.equal(readPreferences('theme=neon').theme, 'system');
});
