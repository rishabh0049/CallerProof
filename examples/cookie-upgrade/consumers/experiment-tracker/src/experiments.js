const cookie = require('cookie');

/** Experiment names come from the dashboard, where people type them freely. */
function assignmentCookie(experiment, variant) {
  return cookie.serialize(experiment, variant, { path: '/', maxAge: 30 * 24 * 60 * 60 });
}

module.exports = { assignmentCookie };
