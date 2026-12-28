/**
 * Access rules for the dashboard, kept free of framework types so they can be
 * tested directly.
 */

import { createHash, timingSafeEqual } from 'node:crypto';

export const DEFAULT_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

export function allowedHosts(setting: string | undefined): string[] {
  const hosts = setting
    ?.split(',')
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean);
  return hosts?.length ? hosts : DEFAULT_HOSTS;
}

/**
 * Checking the Host header stops DNS rebinding, where a web page points its own
 * domain at 127.0.0.1 and reads a local dashboard through the visitor's browser.
 */
export function isAllowedHost(
  header: string | null | undefined,
  allowed: readonly string[],
): boolean {
  const match = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::\d{1,5})?$/.exec(header?.toLowerCase() ?? '');
  return match?.[1] !== undefined && allowed.includes(match[1]);
}

const digest = (value: string) => createHash('sha256').update(value).digest();

/** Accepts `Bearer <token>`, or Basic auth with the token as the password. */
export function isAuthorized(
  header: string | null | undefined,
  token: string | undefined,
): boolean {
  if (!token) return true;
  const [scheme = '', credential = ''] = (header ?? '').split(' ');
  let supplied = '';
  if (scheme.toLowerCase() === 'bearer') {
    supplied = credential;
  } else if (scheme.toLowerCase() === 'basic') {
    const decoded = Buffer.from(credential, 'base64').toString('utf8');
    const colon = decoded.indexOf(':');
    supplied = colon === -1 ? '' : decoded.slice(colon + 1);
  }
  // Comparing digests keeps the time independent of length and content.
  return timingSafeEqual(digest(supplied), digest(token));
}

export function contentSecurityPolicy(nonce: string, development: boolean): string {
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${development ? " 'unsafe-eval'" : ''}`,
    `style-src 'self' ${development ? "'unsafe-inline'" : `'nonce-${nonce}'`}`,
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}
