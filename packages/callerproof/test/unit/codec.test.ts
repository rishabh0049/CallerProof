import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { canonical, codec } from '../../src/domain/codec.js';

const roundTrip = (value: unknown) =>
  codec.decode(JSON.parse(JSON.stringify(codec.encode(value, { mode: 'args' }))));

describe('codec', () => {
  it('rebuilds any JSON value exactly', () => {
    fc.assert(
      fc.property(fc.jsonValue(), (value) => {
        // Stricter than a JSON round trip, which would turn -0 into 0.
        expect(roundTrip(value)).toStrictEqual(value);
      }),
    );
  });

  it('rebuilds any structured value fast-check can produce', () => {
    const value = fc.anything({
      withBigInt: true,
      withDate: true,
      withMap: true,
      withSet: true,
      withTypedArray: true,
      withNullPrototype: true,
    });
    fc.assert(
      fc.property(value, (input) => {
        expect(roundTrip(input)).toStrictEqual(input);
      }),
    );
  });

  it.each([
    ['undefined', undefined],
    ['NaN', Number.NaN],
    ['negative zero', -0],
    ['infinity', Number.POSITIVE_INFINITY],
    ['invalid date', new Date('nope')],
    ['regexp', /a+b/gi],
    ['buffer', Buffer.from('hello')],
    ['url', new URL('https://example.com/a?b=1')],
    ['search params', new URLSearchParams('a=1&a=2')],
    ['global function', encodeURIComponent],
    ['registered symbol', Symbol.for('k')],
  ])('rebuilds %s', (_name, value) => {
    expect(roundTrip(value)).toStrictEqual(value);
  });

  it('keeps a "__proto__" key an ordinary property', () => {
    const input = JSON.parse('{"__proto__": {"polluted": true}}');
    const output = roundTrip(input) as Record<string, unknown>;
    expect(Object.getPrototypeOf(output)).toBe(Object.prototype);
    expect(Object.hasOwn(output, '__proto__')).toBe(true);
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
  });

  it('refuses arguments that cannot be rebuilt', () => {
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    class Point {
      x = 1;
    }
    for (const value of [cycle, new Point(), () => 1, Promise.resolve(), Symbol('local')]) {
      expect(() => codec.encode(value, { mode: 'args' })).toThrow(codec.Unsupported);
    }
  });

  it('never calls a getter', () => {
    let reads = 0;
    const value = {
      get secret() {
        reads++;
        return 1;
      },
    };
    expect(() => codec.encode(value, { mode: 'args' })).toThrow('accessor');
    codec.encode(value, { mode: 'result' });
    expect(reads).toBe(0);
  });

  it('describes unrebuildable results so they can still be compared', () => {
    class Point {
      x = 1;
    }
    expect(codec.encode(new Point(), { mode: 'result' })).toMatchObject({
      $: 'instance',
      class: 'Point',
    });
    const long = codec.encode('a'.repeat(codec.LIMITS.string + 1), { mode: 'result' });
    expect(long).toMatchObject({ $: 'digest', length: codec.LIMITS.string + 1 });
  });

  it('compares objects without regard to key order, and arrays with it', () => {
    const encode = (value: unknown) => canonical(codec.encode(value, { mode: 'result' }));
    expect(encode({ a: 1, b: 2 })).toBe(encode({ b: 2, a: 1 }));
    expect(encode([1, 2])).not.toBe(encode([2, 1]));
    expect(encode(undefined)).not.toBe(encode(null));
    expect(encode(-0)).not.toBe(encode(0));
    expect(encode(1)).not.toBe(encode('1'));
  });

  it('only resolves functions from its allow-list when decoding', () => {
    for (const name of ['eval', 'Function', 'require', 'process', 'constructor', '__proto__']) {
      expect(() => codec.decode({ $: 'global', name })).toThrow();
    }
    expect(() => codec.decode({ $: 'mystery' })).toThrow();
  });
});
