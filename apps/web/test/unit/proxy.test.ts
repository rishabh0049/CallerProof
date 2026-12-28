import { NextRequest } from 'next/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { proxy } from '../../proxy';

const get = (path = '/', headers: Record<string, string> = {}) =>
  proxy(new NextRequest(`http://localhost${path}`, { headers: { host: 'localhost', ...headers } }));

describe('a dashboard that must have a token', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('serves nothing but the health check until one is set', () => {
    vi.stubEnv('CALLERPROOF_REQUIRE_TOKEN', '1');
    vi.stubEnv('CALLERPROOF_DASHBOARD_TOKEN', '');
    expect(get().status).toBe(503);
    expect(get('/healthz').status).toBe(200);
  });

  it('asks for the token once it is set', () => {
    vi.stubEnv('CALLERPROOF_REQUIRE_TOKEN', '1');
    vi.stubEnv('CALLERPROOF_DASHBOARD_TOKEN', 'long-random-value');
    expect(get().status).toBe(401);
    expect(get('/', { authorization: 'Bearer long-random-value' }).status).toBe(200);
  });
});
