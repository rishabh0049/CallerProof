const cookie = require('cookie');

function summarize(checks) {
  return checks.every((check) => check.ok) ? 'operational' : 'degraded';
}

/** Remembers a dismissed incident banner. Not covered by the tests. */
function dismissedCookie(incidentId) {
  return cookie.serialize('dismissed', String(incidentId), { path: '/' });
}

module.exports = { summarize, dismissedCookie };
