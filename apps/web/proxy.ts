import { type NextRequest, NextResponse } from 'next/server';
import { allowedHosts, contentSecurityPolicy, isAllowedHost, isAuthorized } from './lib/security';

const refuse = (status: number, message: string, headers: Record<string, string> = {}) =>
  new NextResponse(`${message}\n`, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8', ...headers },
  });

export function proxy(request: NextRequest) {
  // Answers "ok" and nothing else, so container health checks need no access.
  if (request.nextUrl.pathname === '/healthz') return NextResponse.next();

  const hosts = allowedHosts(process.env.CALLERPROOF_DASHBOARD_HOSTS);
  if (!isAllowedHost(request.headers.get('host'), hosts)) {
    return refuse(421, 'This host name is not allowed. Add it to CALLERPROOF_DASHBOARD_HOSTS.');
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return refuse(405, 'The dashboard is read-only.', { allow: 'GET, HEAD' });
  }
  const token = process.env.CALLERPROOF_DASHBOARD_TOKEN;
  // Set by the container image, which listens on every interface.
  if (process.env.CALLERPROOF_REQUIRE_TOKEN && !token) {
    return refuse(503, 'Set CALLERPROOF_DASHBOARD_TOKEN to use this dashboard.');
  }
  if (!isAuthorized(request.headers.get('authorization'), token)) {
    return refuse(401, 'Authentication required.', {
      'www-authenticate': 'Basic realm="CallerProof", charset="UTF-8"',
    });
  }

  const nonce = Buffer.from(crypto.randomUUID()).toString('base64');
  const policy = contentSecurityPolicy(nonce, process.env.NODE_ENV === 'development');
  const headers = new Headers(request.headers);
  // Next.js reads the nonce from this request header and applies it to its scripts.
  headers.set('content-security-policy', policy);
  const response = NextResponse.next({ request: { headers } });
  response.headers.set('content-security-policy', policy);
  response.headers.set('cache-control', 'no-store');
  return response;
}

export const config = {
  // Prefetches are deliberately included: they carry page data too.
  matcher: '/((?!_next/static|favicon.ico).*)',
};
