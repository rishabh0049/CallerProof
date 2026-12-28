import { describe, expect, it } from 'vitest';
import { ago, first, formatDate, safe } from '../../lib/format';
import { dependencyMatrix, HEAT_STEPS } from '../../lib/matrix';
import {
  allowedHosts,
  contentSecurityPolicy,
  DEFAULT_HOSTS,
  isAllowedHost,
  isAuthorized,
} from '../../lib/security';

describe('host allow list', () => {
  it('accepts local names with or without a port', () => {
    for (const host of ['localhost', 'localhost:3000', '127.0.0.1:80', '[::1]:3000', 'LocalHost']) {
      expect(isAllowedHost(host, DEFAULT_HOSTS), host).toBe(true);
    }
  });

  it('refuses rebinding and malformed values', () => {
    for (const host of [
      'evil.example',
      'localhost.evil.example',
      '127.0.0.1.evil.example',
      'localhost:3000@evil.example',
      'evil.example/localhost',
      'localhost:99999999',
      '',
      null,
    ]) {
      expect(isAllowedHost(host, DEFAULT_HOSTS), String(host)).toBe(false);
    }
  });

  it('reads a configured list and falls back when it is empty', () => {
    expect(allowedHosts(' Dash.Internal , localhost')).toEqual(['dash.internal', 'localhost']);
    expect(allowedHosts(' , ')).toEqual(DEFAULT_HOSTS);
    expect(allowedHosts(undefined)).toEqual(DEFAULT_HOSTS);
  });
});

describe('token', () => {
  const basic = (value: string) => `Basic ${Buffer.from(value).toString('base64')}`;

  it('is optional', () => {
    expect(isAuthorized(null, undefined)).toBe(true);
  });

  it('accepts a bearer token or the basic auth password', () => {
    expect(isAuthorized('Bearer s3cret', 's3cret')).toBe(true);
    expect(isAuthorized(basic('anyone:s3cret'), 's3cret')).toBe(true);
    expect(isAuthorized(basic(':pa:ss'), 'pa:ss')).toBe(true);
  });

  it('refuses everything else', () => {
    for (const header of [
      null,
      '',
      'Bearer ',
      'Bearer s3cret2',
      'Token s3cret',
      basic('s3cret'),
      basic('s3cret:'),
      'Basic ###',
    ]) {
      expect(isAuthorized(header, 's3cret'), String(header)).toBe(false);
    }
  });
});

describe('content security policy', () => {
  it('allows only nonced scripts outside development', () => {
    const policy = contentSecurityPolicy('abc', false);
    expect(policy).toContain("script-src 'self' 'nonce-abc' 'strict-dynamic';");
    expect(policy).not.toContain('unsafe');
    expect(policy).toContain("frame-ancestors 'none'");
  });
});

describe('formatting', () => {
  it('removes characters that could disguise text, and clips', () => {
    expect(safe('a\u202eb\u001b[31mc')).toBe('abc');
    expect(safe('abcdef', 4)).toBe('abc…');
  });

  it('formats times and repeated parameters', () => {
    const now = Date.parse('2026-05-02T12:00:00Z');
    expect(ago('2026-05-01T12:00:00Z', now)).toBe('yesterday');
    expect(ago('2026-05-02T11:59:30Z', now)).toBe('just now');
    expect(ago('nonsense', now)).toBe('unknown');
    expect(formatDate('nonsense')).toBe('unknown');
    expect(first(['a', 'b'])).toBe('a');
  });
});

describe('dependency matrix', () => {
  const call = (id: string, path: string[]) => ({
    id,
    entry: 'lib',
    format: 'cjs' as const,
    kind: 'call' as const,
    path,
    args: [],
    self: 'parent' as const,
    outcome: { type: 'return' as const, value: 1 },
  });
  const contract = (consumer: string, calls: ReturnType<typeof call>[]) => ({
    schema: 'callerproof.contract/v1' as const,
    library: 'lib',
    libraryVersion: '1.0.0',
    consumer,
    recordedAt: '2026-01-01T00:00:00.000Z',
    calls,
  });

  it('counts calls per export and consumer, busiest first', () => {
    const matrix = dependencyMatrix([
      contract('web', [call('1', ['b']), call('2', ['a']), call('3', ['a']), call('4', ['a'])]),
      contract('api', [call('5', ['a'])]),
    ]);
    expect(matrix.consumers).toEqual(['api', 'web']);
    expect(matrix.rows.map((row) => [row.export, row.total])).toEqual([
      ['a', 4],
      ['b', 1],
    ]);
    expect(matrix.max).toBe(3);
    expect(matrix.rows[0]?.cells.map((cell) => cell.step)).toEqual([2, HEAT_STEPS]);
    expect(matrix.rows[1]?.cells.map((cell) => cell.step)).toEqual([0, 2]);
  });

  it('is empty without contracts', () => {
    expect(dependencyMatrix([])).toEqual({ consumers: [], rows: [], max: 0 });
  });
});
