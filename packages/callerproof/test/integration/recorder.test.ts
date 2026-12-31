/**
 * The recorder and replayer against real modules. The fixtures are our own
 * code, so this runs on the host without a sandbox.
 */

import { execFileSync } from 'node:child_process';
import { cpSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseConfig } from '../../src/config/config.js';
import { fingerprint } from '../../src/domain/compare.js';
import { reproScript } from '../../src/domain/format.js';
import { historyOf, mergeRecords } from '../../src/domain/records.js';
import type { CallRecord } from '../../src/domain/types.js';
import { readCapture, redactSafely } from '../../src/pipeline/capture.js';
import { diffBehaviour } from '../../src/pipeline/diff.js';
import type { Harness } from '../../src/pipeline/library.js';
import { createProbe } from '../../src/pipeline/probe.js';
import { replay } from '../../src/pipeline/replay.js';
import { openSession, type Session } from '../../src/pipeline/session.js';
import { instrumentTree, RUNTIME_DIR } from '../../src/workspace/instrument.js';
import { findImports, findPackageCopies } from '../../src/workspace/tree.js';
import { scratch, write } from './fixtures.js';

const library = {
  'package.json': {
    name: 'fixture-lib',
    version: '1.0.0',
    exports: { '.': { import: './index.mjs', require: './index.js' }, './extra': './extra.js' },
  },
  'index.js': `
    exports.add = (a, b) => a + b;
    exports.push = (list, item) => { list.push(item); return list.length; };
    exports.fail = (why) => { throw new RangeError('no: ' + why); };
    exports.later = async (n) => n * 2;
    exports.reject = async () => { throw new Error('later no'); };
    exports.encode = (value, fn) => fn(value);
    exports.nested = { deep: { shout: (s) => s.toUpperCase() } };
    exports.VERSION = '1';
    class Counter {
      constructor(start) { this.value = start; }
      next() { return ++this.value; }
    }
    exports.Counter = Counter;
    exports.makeCounter = (start) => new Counter(start);
    exports.map = (list, fn) => list.map(fn);
    exports.hang = () => { for (;;) {} };
    exports.quit = () => process.exit(3);
  `,
  'index.mjs': `
    export default function greet(name) { return 'hi ' + name; }
    export const twice = (n) => n * 2;
  `,
  'extra.js': `module.exports = function extra(x) { return [x]; };`,
};

const consumer = `
const assert = require('node:assert/strict');
const lib = require('fixture-lib');
const extra = require('fixture-lib/extra');

(async () => {
  assert.equal(lib.add(1, 2), 3);
  assert.equal(lib.add(1, 2), 3);
  const list = [1];
  assert.equal(lib.push(list, 2), 2);
  assert.deepEqual(list, [1, 2]);
  assert.throws(() => lib.fail('x'), RangeError);
  assert.equal(await lib.later(4), 8);
  await assert.rejects(lib.reject(), /later no/);
  assert.equal(lib.encode('a b', encodeURIComponent), 'a%20b');
  assert.equal(lib.nested.deep.shout('hey'), 'HEY');
  assert.equal(lib.VERSION, '1');
  const counter = new lib.Counter(5);
  assert.ok(counter instanceof lib.Counter);
  assert.equal(counter.next(), 6);
  assert.equal(counter.next(), 7);
  assert.equal(lib.makeCounter(10).next(), 11);
  assert.deepEqual(lib.map([1, 2], (n) => n * 3), [3, 6]);
  assert.deepEqual(extra('z'), ['z']);
  const esm = await import('fixture-lib');
  assert.equal(esm.default('sam'), 'hi sam');
  assert.equal(esm.twice(21), 42);
  console.log('consumer ok');
})().catch((error) => { console.error(error); process.exit(1); });
`;

let session: Session;
let harness: Harness;
let records: Awaited<ReturnType<typeof readCapture>>['records'];
let skipped: Record<string, number>;

beforeAll(async () => {
  session = await openSession({ sandbox: parseConfig({}).sandbox, unsafeHost: true });
  const app = scratch({ 'app.js': consumer });
  write(path.join(app, 'node_modules', 'fixture-lib'), library);

  const pristine = scratch(library);
  harness = {
    dir: scratch(),
    name: 'fixture-lib',
    version: '1.0.0',
    pkg: library['package.json'],
  };
  cpSync(pristine, path.join(harness.dir, 'node_modules', 'fixture-lib'), { recursive: true });
  for (const file of ['replay.cjs', 'codec.cjs']) {
    cpSync(path.join(RUNTIME_DIR, file), path.join(harness.dir, file));
  }

  const count = await instrumentTree({
    sandbox: session.sandbox,
    root: app,
    copies: await findPackageCopies(app, 'fixture-lib'),
    name: 'fixture-lib',
    specifiers: ['fixture-lib/extra'],
  });
  expect(count).toBe(3);
  // The consumer's own assertions must still hold while being recorded.
  const output = execFileSync(process.execPath, ['app.js'], { cwd: app, encoding: 'utf8' });
  expect(output).toContain('consumer ok');
  const captured = await readCapture(app, 'fixture-lib');
  records = mergeRecords(captured.records);
  skipped = captured.skipped;
});

afterAll(async () => {
  await session?.close();
});

const calls = (name: string) => records.filter((record) => record.path.join('.') === name);

describe('recorder', () => {
  it('records each distinct call once, with its outcome', () => {
    expect(calls('add')).toHaveLength(1);
    expect(calls('add')[0]).toMatchObject({ args: [1, 2], outcome: { type: 'return', value: 3 } });
    expect(calls('fail')[0]?.outcome).toMatchObject({
      type: 'throw',
      value: { name: 'RangeError', message: 'no: x' },
    });
    expect(calls('later')[0]?.outcome).toEqual({ type: 'resolve', value: 8 });
    expect(calls('reject')[0]?.outcome.type).toBe('reject');
    expect(calls('nested.deep.shout')).toHaveLength(1);
    expect(calls('VERSION')[0]?.kind).toBe('read');
  });

  it('notes where the consumer called and how arguments were mutated', () => {
    expect(calls('push')[0]?.at).toMatch(/app\.js:\d+$/);
    expect(calls('push')[0]?.argsAfter?.[0]).toEqual([1, 2]);
    expect(calls('add')[0]?.argsAfter).toBeUndefined();
  });

  it('records objects with their method calls, in order', () => {
    const construct = calls('Counter').find((record) => record.kind === 'construct');
    const methods = records.filter((record) => record.ref === construct?.id);
    expect(methods.map((record) => record.outcome.value)).toEqual([6, 7]);
    const factory = calls('makeCounter')[0];
    expect(records.filter((record) => record.ref === factory?.id)).toHaveLength(1);
  });

  it('covers ES modules and subpaths', () => {
    expect(calls('default')[0]).toMatchObject({ format: 'esm', args: ['sam'] });
    expect(calls('twice')).toHaveLength(1);
    expect(records.find((record) => record.entry === 'fixture-lib/extra')?.args).toEqual(['z']);
  });

  it('places calls made from a directory with brackets in its name', async () => {
    const app = scratch({ 'test/(group)/a.js': "require('fixture-lib').add(2, 3);\n" });
    write(path.join(app, 'node_modules', 'fixture-lib'), library);
    await instrumentTree({
      sandbox: session.sandbox,
      root: app,
      copies: await findPackageCopies(app, 'fixture-lib'),
      name: 'fixture-lib',
      specifiers: [],
    });
    execFileSync(process.execPath, ['test/(group)/a.js'], { cwd: app });
    const added = (await readCapture(app, 'fixture-lib')).records.find((r) => r.path[0] === 'add');
    expect(added?.at).toBe('test/(group)/a.js:1');
  });

  it('skips, and counts, calls it could not replay', () => {
    expect(calls('map')).toHaveLength(0);
    expect(skipped.function).toBe(1);
  });

  it('replays every record to the same outcome, twice', async () => {
    for (let round = 0; round < 2; round++) {
      const { results, unavailable } = await replay(session, harness, records);
      expect([...unavailable]).toEqual([]);
      for (const record of records) {
        const result = results.get(record.id);
        expect(result && fingerprint(result), record.path.join('.')).toBe(fingerprint(record));
      }
    }
  });

  it('tries other inputs against both versions', async () => {
    const changed = { ...harness, dir: scratch(), version: '2.0.0' };
    cpSync(harness.dir, changed.dir, { recursive: true });
    write(path.join(changed.dir, 'node_modules', 'fixture-lib'), {
      'index.js': 'exports.add = (a, b) => (a > 10 ? a : a + b);',
    });
    const probe = createProbe(session, harness, changed);
    const add = records.find((record) => record.path[0] === 'add') as CallRecord;
    expect(
      await probe(add, [
        [1, 2],
        [20, 1],
      ]),
    ).toEqual([
      { call: 'fixture-lib.add(1, 2)', before: 'returns 3', after: 'returns 3', changed: false },
      { call: 'fixture-lib.add(20, 1)', before: 'returns 21', after: 'returns 20', changed: true },
    ]);
    const method = records.find((record) => record.kind === 'method') as CallRecord;
    expect(await probe(method, [[1]])).toEqual([]);
  });

  it('writes reproductions that pass against the recorded version', () => {
    for (const record of records) {
      const script = reproScript(record, historyOf(record, records));
      expect(script, record.path.join('.')).toBeDefined();
      write(harness.dir, { 'repro.cjs': script as string });
      expect(
        () => execFileSync(process.execPath, ['repro.cjs'], { cwd: harness.dir, stdio: 'pipe' }),
        script,
      ).not.toThrow();
    }
  });

  it('survives a call that hangs or takes the process down', async () => {
    const base = records.find((record) => record.path[0] === 'add');
    if (!base) throw new Error('no record');
    const list = [
      { ...base, id: 'quit', path: ['quit'], args: [] },
      { ...base, id: 'after', args: [2, 2] },
    ];
    const { results } = await replay(session, harness, list);
    expect(results.get('quit')?.outcome.type).toBe('crash');
    expect(results.get('after')?.outcome).toEqual({ type: 'return', value: 4 });
  });

  it('drops calls whose data carries a credential', () => {
    const token = ['ghp', '_', 'a'.repeat(36)].join('');
    const [first] = records;
    if (!first) throw new Error('no record');
    expect(redactSafely([{ ...first, args: [token] }])).toEqual([]);
    expect(redactSafely([first])).toEqual([first]);
  });
});

describe('library shapes that hide what was called', () => {
  const shapes = {
    'package.json': {
      name: 'shapes',
      version: '1.0.0',
      exports: { '.': { import: './index.mjs', require: './index.js' }, './cjs': './cjs.js' },
    },
    'index.js': `
      class Hidden { say() { return 'class'; } }
      exports.create = () => new Hidden();
      exports.client = () => ({ get: (key) => 'value of ' + key });
      const parse = (text) => text.trim();
      parse.strict = parse;
      exports.parse = parse;
    `,
    'index.mjs': `export const TIMEOUT = 30;\nexport const LIMITS = [1, 2];\nexport const UNUSED = 9;`,
    'core.js': `exports.named = () => 'from core';`,
    'cjs.js': `module.exports = require('./core');`,
  };
  const app = `
    const assert = require('node:assert/strict');
    const lib = require('shapes');
    (async () => {
      assert.equal(lib.create().say(), 'class');
      assert.equal(lib.create().say(), 'class');
      assert.equal(lib.client().get('a'), 'value of a');
      assert.equal(lib.parse(' x '), 'x');
      assert.equal(lib.parse.strict(' y '), 'y');
      const { TIMEOUT, LIMITS } = await import('shapes');
      assert.equal(TIMEOUT, 30);
      assert.deepEqual(LIMITS, [1, 2]);
      const { named } = await import('shapes/cjs');
      assert.equal(named(), 'from core');
      console.log('consumer ok');
    })().catch((error) => { console.error(error); process.exit(1); });
  `;
  let seen: string[];

  beforeAll(async () => {
    const tree = scratch({ 'app.js': app });
    write(path.join(tree, 'node_modules', 'shapes'), shapes);
    const imports = await findImports(tree, 'shapes');
    await instrumentTree({
      sandbox: session.sandbox,
      root: tree,
      copies: await findPackageCopies(tree, 'shapes'),
      name: 'shapes',
      specifiers: imports.specifiers,
      reads: imports.names,
    });
    const output = execFileSync(process.execPath, ['app.js'], { cwd: tree, encoding: 'utf8' });
    expect(output).toContain('consumer ok');
    const captured = await readCapture(tree, 'shapes');
    seen = mergeRecords(captured.records).map((record) => record.path.join('.'));
  });

  it('follows instances of a class that is never exported', () => {
    expect(seen).toContain('create.say');
  });

  it('follows methods on a plain object a factory returns', () => {
    expect(seen).toContain('client.get');
  });

  it('records an alias under the name the consumer used', () => {
    expect(seen).toEqual(expect.arrayContaining(['parse', 'parse.strict']));
  });

  it('notes the constants the consumer imports, and only those', () => {
    expect(seen).toEqual(expect.arrayContaining(['TIMEOUT', 'LIMITS']));
    expect(seen).not.toContain('UNUSED');
  });

  it('keeps named imports of a re-exporting CommonJS file working', () => {
    expect(seen).toContain('named');
  });
});

describe('what the replayer cannot take at face value', () => {
  const replayed = async (patch: Partial<CallRecord>) => {
    const base = records.find((record) => record.path[0] === 'add') as CallRecord;
    const list = [
      { ...base, id: 'x', ...patch },
      { ...base, id: 'after', args: [2, 2] },
    ];
    return (await replay(session, harness, list)).results;
  };

  it('blames a blocked event loop on the call that blocked it', async () => {
    const results = await replayed({ path: ['hang'], args: [] });
    expect(results.get('x')?.outcome.type).toBe('timeout');
    expect(results.get('after')?.outcome).toEqual({ type: 'return', value: 4 });
  });

  it('reports new changes however many accepted ones came before', async () => {
    const changed = { ...harness, dir: scratch() };
    for (const file of ['replay.cjs', 'codec.cjs']) {
      cpSync(path.join(RUNTIME_DIR, file), path.join(changed.dir, file));
    }
    write(path.join(changed.dir, 'node_modules', 'fixture-lib'), {
      ...library,
      'index.js': 'exports.add = (a, b) => a + b + 1;',
    });
    const base = records.find((record) => record.path[0] === 'add') as CallRecord;
    const many = Array.from({ length: 205 }, (_, i) => ({ ...base, id: `n:${i}`, args: [i, i] }));
    const compare = (accepted: { id: string; reason: string }[]) =>
      diffBehaviour({
        session,
        consumer: 'web',
        records: many,
        baseline: harness,
        candidate: changed,
        strict: false,
        accepted,
      });
    const first = await compare([]);
    expect(first.divergences).toHaveLength(200);
    const accepted = first.divergences.map(({ id }) => ({ id, reason: 'intended' }));
    const second = await compare(accepted);
    expect(second.divergences.filter((divergence) => !divergence.accepted)).toHaveLength(5);
  });

  it('counts an export that now throws when read as throwing', async () => {
    write(path.join(harness.dir, 'node_modules', 'fixture-lib'), {
      'index.js': `
        Object.defineProperty(exports, 'gone', { get() { throw new Error('removed'); } });
        exports.add = (a, b) => a + b;
      `,
    });
    const results = await replayed({ path: ['gone'], args: [] });
    expect(results.get('x')?.outcome).toMatchObject({
      type: 'throw',
      value: { message: 'removed' },
    });
  });
});

describe('recording must not change what the library does', () => {
  const tricky = {
    'package.json': { name: 'tricky', version: '1.0.0' },
    'index.js': `
      let kept;
      exports.register = (hooks) => { kept = hooks.onDone; };
      exports.registered = () => kept;
      const twice = (n) => n * 2;
      exports.matcher = (id) => twice;
      exports.run = (options) => Boolean(options.strict);
      exports.check = (value) => {
        const error = new TypeError('bad ' + value);
        error.original = error;
        error.timestamp = Date.now();
        error.field = 'name';
        throw error;
      };
    `,
  };
  const app = `
    const assert = require('node:assert/strict');
    const lib = require('tricky');
    const mine = () => 'done';
    lib.register({ onDone: mine });
    assert.equal(lib.registered(), mine);
    const first = lib.matcher(0);
    assert.equal(first(4), 8);
    assert.equal(String(first), '(n) => n * 2');
    for (let i = 1; i < 130; i++) assert.equal(lib.matcher(i), first);
    for (let i = 0; i < 130; i++) lib.run({ id: i });
    lib.run({ strict: true });
    assert.throws(() => lib.check('x'), TypeError);
  `;
  let captured: CallRecord[];

  beforeAll(async () => {
    const tree = scratch({ 'app.js': app });
    write(path.join(tree, 'node_modules', 'tricky'), tricky);
    await instrumentTree({
      sandbox: session.sandbox,
      root: tree,
      copies: await findPackageCopies(tree, 'tricky'),
      name: 'tricky',
      specifiers: [],
    });
    // The consumer's assertions throw here if recording changed anything.
    execFileSync(process.execPath, ['app.js'], { cwd: tree, stdio: 'pipe' });
    captured = (await readCapture(tree, 'tricky')).records;
  });

  it('keeps a call with a new option name past the limit', () => {
    expect(captured.map((record) => record.args)).toContainEqual([
      { $: 'object', e: [['strict', true]] },
    ]);
  });

  it('records an error that refers to itself, without what differs on every run', () => {
    const thrown = captured.find((record) => record.path[0] === 'check');
    expect(thrown?.outcome.value).toMatchObject({
      name: 'TypeError',
      e: [
        ['field', 'name'],
        ['original', { $: 'cycle' }],
      ],
    });
  });
});
