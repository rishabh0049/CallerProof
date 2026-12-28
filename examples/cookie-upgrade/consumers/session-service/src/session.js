const cookie = require('cookie');

const WEEK = 7 * 24 * 60 * 60;

/** The leading dot shares the session across every subdomain. */
function sessionCookie(token, domain = '.example.com') {
  const options = { httpOnly: true, secure: true, sameSite: 'lax', path: '/', maxAge: WEEK };
  try {
    return cookie.serialize('session', token, { ...options, domain });
  } catch {
    // Better a cookie for this host only than a failed login.
    return cookie.serialize('session', token, options);
  }
}

module.exports = { sessionCookie };
