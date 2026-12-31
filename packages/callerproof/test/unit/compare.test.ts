/** Differences between releases that no caller can see must not be reported. */

import { describe, expect, it } from 'vitest';
import { canonical, codec } from '../../src/domain/codec.js';
import { classify } from '../../src/domain/compare.js';
import { historyOf } from '../../src/domain/records.js';
import { parseContract } from '../../src/domain/schema.js';
import { diffSurface } from '../../src/domain/surface.js';
import type { CallRecord, Encoded } from '../../src/domain/types.js';
import { parseTap } from '../../src/runner/report.js';
import { containsSecret } from '../../src/util/redact.js';
import { isExcluded } from '../../src/util/safefs.js';
import { call, contract } from './helpers.js';

const returns = (value: unknown) => ({
  outcome: { type: 'return' as const, value: codec.encode(value, { mode: 'result' }) },
});
const differs = (before: unknown, after: unknown) => classify(returns(before), returns(after));

describe('library objects', () => {
  class d {
    _state = 1;
    $cache = 2;
    year = 2024;
    parse = () => 1;
  }
  class M {
    _state = 'other';
    year = 2024;
    added = true;
    parse = (_a: number) => 1;
  }

  it('ignores class names, private state, methods and new properties', () => {
    expect(differs(new d(), new M())).toBeUndefined();
    expect(differs({ ok: true, at: [new d()] }, { ok: true, at: [new M()] })).toBeUndefined();
  });

  it('still reports a public property that changed', () => {
    const changed = Object.assign(new M(), { year: 2025 });
    expect(differs(new d(), changed)).toBe('value_changed');
  });

  it('still reports keys added to or removed from plain data', () => {
    expect(differs({ a: 1 }, { a: 1, b: 2 })).toBe('value_changed');
    expect(differs({ a: 1, b: 2 }, { a: 1 })).toBe('value_changed');
  });

  it('knows nothing about a getter or a returned function', () => {
    const lazy = {
      ok: false,
      get error() {
        return 'x';
      },
    };
    expect(differs(lazy, { ok: false, error: 'x' })).toBeUndefined();
    expect(
      differs(
        () => 1,
        (_a: number) => 1,
      ),
    ).toBeUndefined();
  });
});

const { encodeError: failure } = codec as unknown as { encodeError: (error: Error) => Encoded };

describe('values too large to keep', () => {
  it('are still compared in full', () => {
    const rows = Array.from({ length: 6000 }, (_, i) => i);
    const other = rows.with(5999, -1);
    expect(canonical(codec.encode(rows, { mode: 'result' }))).not.toBe(
      canonical(codec.encode(other, { mode: 'result' })),
    );
    expect(differs(rows, [...rows])).toBeUndefined();
  });

  it('keeps the status an HTTP error carries', () => {
    const error = (statusCode: number) => ({
      outcome: {
        type: 'throw' as const,
        value: failure(Object.assign(new Error('no'), { statusCode })) as Encoded,
      },
    });
    expect(classify(error(400), error(422))).toBe('error_changed');
  });
});

describe('hostile input', () => {
  it('parses thousands of tests of one name, and very deep suites, quickly', () => {
    const started = Date.now();
    const same = Array.from({ length: 30_000 }, (_, i) => `ok ${i} - same`).join('\n');
    expect(parseTap(same).size).toBe(20_000);
    const deep = Array.from(
      { length: 3000 },
      (_, i) => `${' '.repeat(i)}# Subtest: ${'n'.repeat(900)}\n${' '.repeat(i)}ok - x`,
    ).join('\n');
    expect([...parseTap(deep).keys()].every((name) => name.length <= 520)).toBe(true);
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it('refuses a contract in which two calls share an id', () => {
    const record = call({ id: 'a' });
    expect(() => parseContract(contract({ calls: [record, record] }))).toThrow('same id');
  });

  it('keeps credential files out of the sandbox whatever their case', () => {
    for (const name of ['.ENV', '.git-credentials', '.pypirc', '.npmrc.bak', '.ssh']) {
      expect(isExcluded(name)).toBe(true);
    }
    expect(isExcluded('.env.example')).toBe(false);
  });

  it('drops a call that carries a token under a longer name', () => {
    expect(containsSecret(['refreshToken', 'abcdefgh12345'])).toBe(true);
    expect(containsSecret('redis://:hunter2hunter2@cache:6379')).toBe(true);
  });
});

describe('noise', () => {
  it('leaves out the export Node adds to every CommonJS namespace', () => {
    const before = new Map([['esm', new Map([['module.exports', 'function']])]]);
    const after = new Map([['esm', new Map<string, string>()]]);
    expect(diffSurface('lib', before, after, [])).toEqual([]);
  });

  it('finds the history of many calls on one instance quickly', () => {
    const base = { entry: 'l', format: 'cjs' as const, self: 'instance' as const, args: [] };
    const outcome = { type: 'return' as const, value: 1 };
    const records: CallRecord[] = [
      { ...base, id: 'root', kind: 'construct', path: ['C'], self: 'none', outcome },
      ...Array.from({ length: 2000 }, (_, i) => ({
        ...base,
        id: `m${i}`,
        kind: 'method' as const,
        path: ['C', 'next'],
        ref: 'root',
        outcome,
      })),
    ];
    const started = Date.now();
    for (const record of records) historyOf(record, records);
    expect(historyOf(records.at(-1) as CallRecord, records)).toHaveLength(2000);
    expect(Date.now() - started).toBeLessThan(10_000);
  });
});

describe('errors, getters and returned functions', () => {
  const failing = (details: object) =>
    ({
      outcome: {
        type: 'reject' as const,
        value: codec.encode(Object.assign(new Error('name is required'), { details }), {
          mode: 'result',
        }),
      },
    }) satisfies Parameters<typeof classify>[0];

  it('ignores details added deep inside an error', () => {
    const after = failing({ path: 'name', spec: { strict: false, added: true } });
    expect(classify(failing({ path: 'name', spec: { strict: false } }), after)).toBeUndefined();
  });

  it('reports a detail an error no longer carries', () => {
    expect(classify(failing({ path: 'name' }), failing({}))).toBeDefined();
  });

  it('does not count a field that became a getter as removed', () => {
    class Before {
      range = '>=1.0.0';
    }
    class After {
      get range() {
        return '>=1.0.0';
      }
    }
    expect(differs(new Before(), new After())).toBeUndefined();
    expect(differs(new Before(), new (class Gone {})())).toBe('value_changed');
  });
});

describe('data held by a library object', () => {
  const order = (total: number, items: unknown[], tags = new Map([['a', 1]])) => {
    class Order {
      data = { total };
      items = items;
      tags = tags;
    }
    return new Order();
  };

  it('is compared however it is nested', () => {
    const base = order(100, [{ id: 1 }]);
    expect(differs(base, order(100, [{ id: 1 }]))).toBeUndefined();
    expect(differs(base, order(-1, [{ id: 1 }]))).toBe('value_changed');
    expect(differs(base, order(100, []))).toBe('value_changed');
    expect(differs(base, order(100, [{ id: 1 }], new Map([['a', 2]])))).toBe('value_changed');
  });

  it('may gain properties at any depth', () => {
    class More {
      data = { total: 100, currency: 'EUR' };
      items = [{ id: 1, note: '' }];
      tags = new Map([['a', 1]]);
    }
    expect(differs(order(100, [{ id: 1 }]), new More())).toBeUndefined();
  });
});

describe('what counts as a credential', () => {
  const carries = (key: string) =>
    containsSecret(codec.encode({ [key]: 'identifier' }, { mode: 'result' }));

  it('covers token names that grant access, not positions in a list or a parser', () => {
    for (const key of ['token', 'accessToken', 'refresh_token', 'apiKey', 'password']) {
      expect(carries(key), key).toBe(true);
    }
    for (const key of ['nextToken', 'pageToken', 'continuationToken']) {
      expect(carries(key), key).toBe(false);
    }
  });
});
