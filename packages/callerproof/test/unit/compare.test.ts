/** Differences between releases that no caller can see must not be reported. */

import { describe, expect, it } from 'vitest';
import { canonical, codec } from '../../src/domain/codec.js';
import { classify } from '../../src/domain/compare.js';
import { historyOf } from '../../src/domain/records.js';
import { diffSurface } from '../../src/domain/surface.js';
import type { CallRecord, Encoded } from '../../src/domain/types.js';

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
