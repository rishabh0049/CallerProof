const cookie = require('cookie');

const THEMES = new Set(['light', 'dark', 'system']);

function readPreferences(header) {
  const { theme, locale } = cookie.parse(header ?? '');
  return {
    theme: THEMES.has(theme) ? theme : 'system',
    locale: locale ?? 'en',
  };
}

module.exports = { readPreferences };
