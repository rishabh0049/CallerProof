import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { classify, commonChange, divergenceId, severityOf } from '../../src/domain/compare.js';
import { describeCall, describeOutcome, reproScript, toSource } from '../../src/domain/format.js';
import { historyOf, mergeRecords } from '../../src/domain/records.js';
import { parseContract } from '../../src/domain/schema.js';
import { diffSurface } from '../../src/domain/surface.js';
import { compareRuns, needsConfirmation } from '../../src/domain/test-compare.js';
import type { Encoded, Outcome, TestRun, TestStatus } from '../../src/domain/types.js';
import { exitCode, judge, worstVerdict } from '../../src/domain/verdict.js';
import { call, capture, contract, divergence, tests } from './helpers.js';

const returns = (value: Encoded): Outcome => ({ type: 'return', value });
const throws = (name: string, message: string): Outcome => ({
  type: 'throw',
  value: { $: 'error', name, message },
});

describe('classify', () => {
  const kind = (before: Outcome, after: Outcome) =>
    classify({ outcome: before }, { outcome: after });

  it('names each way behaviour can change', () => {
    expect(kind(returns('a'), returns('a'))).toBeUndefined();
    expect(kind(returns('a'), returns('b'))).toBe('value_changed');
    expect(kind(returns('1'), returns(1))).toBe('type_changed');
    expect(kind(returns('a'), throws('Error', 'x'))).toBe('now_throws');
    expect(kind(throws('Error', 'x'), returns('a'))).toBe('no_longer_throws');
    expect(kind(throws('Error', 'x'), throws('Error', 'y'))).toBe('error_changed');
    expect(kind(returns('a'), { type: 'missing' })).toBe('removed');
    expect(kind(returns('a'), { type: 'resolve', value: 'a' })).toBe('type_changed');
    expect(kind(returns('a'), { type: 'timeout' })).toBe('timeout');
    expect(kind(returns('a'), { type: 'crash' })).toBe('crashed');
  });

  it('notices a change in how an argument is mutated', () => {
    const outcome = returns(1);
    expect(classify({ outcome }, { outcome, argsAfter: [[1]] })).toBe('mutation_changed');
  });

  it('treats a new error class as more serious than a new message', () => {
    expect(severityOf('error_changed', throws('Error', 'a'), throws('Error', 'b'))).toBe('minor');
    expect(severityOf('error_changed', throws('Error', 'a'), throws('TypeError', 'a'))).toBe(
      'changed',
    );
  });

  it('gives the same change the same id and a different change a different one', () => {
    const after = { outcome: throws('Error', 'x') };
    expect(divergenceId('lib', call(), after)).toBe(
      divergenceId('lib', call({ id: 'z:9' }), after),
    );
    expect(divergenceId('lib', call(), after)).not.toBe(
      divergenceId('lib', call({ args: [2] }), after),
    );
    expect(divergenceId('lib', call(), after)).toMatch(/^[0-9a-f]{16}$/);
  });

  it('keeps an id when only the record ids of its arguments differ', () => {
    const after = { outcome: throws('Error', 'x') };
    const holding = (id: string) => call({ args: [{ $: 'ref', id }] });
    expect(divergenceId('lib', holding('123-a:1'), after)).toBe(
      divergenceId('lib', holding('999-b:7'), after),
    );
  });

  it('reports what two differing runs of the new version agree on', () => {
    const before = { outcome: returns('a') };
    const error = (message: string) => ({ outcome: throws('TypeError', message) });
    expect(commonChange(before, error('at 10:00'), error('at 10:01'))?.outcome).toMatchObject({
      type: 'throw',
      value: { name: 'TypeError', message: '(differs from run to run)' },
    });
    // Two random strings in place of a fixed one say nothing reportable.
    expect(
      commonChange(before, { outcome: returns('b') }, { outcome: returns('c') }),
    ).toBeUndefined();
    expect(
      commonChange(before, { outcome: returns(1) }, { outcome: returns(2) })?.outcome.type,
    ).toBe('return');
  });
});

describe('judge', () => {
  it('reports broken tests first', () => {
    const result = judge({
      tests: tests({ newlyFailing: ['a'] }),
      capture: capture(),
      divergences: [divergence()],
    });
    expect(result.verdict).toBe('broken');
    expect(result.reasons[0]).toBe('1 test fails only with the new version');
  });

  it('reports a change that the tests did not notice', () => {
    expect(judge({ tests: tests(), capture: capture(), divergences: [divergence()] }).verdict).toBe(
      'changed',
    );
  });

  it('passes a change that was accepted', () => {
    const accepted = divergence({ accepted: { reason: 'intended' } });
    expect(judge({ tests: tests(), capture: capture(), divergences: [accepted] })).toMatchObject({
      verdict: 'compatible',
      reasons: ['1 change previously accepted'],
    });
  });

  it('never calls a consumer compatible when nothing was verified', () => {
    const unused = judge({
      tests: tests(),
      capture: capture({ status: 'not_exercised', replayed: 0 }),
      divergences: [],
    });
    expect(unused.verdict).toBe('unexercised');
    const nothing = judge({ capture: capture({ status: 'disabled' }), divergences: [] });
    expect(nothing.verdict).toBe('inconclusive');
    const failure = judge({
      capture: capture(),
      divergences: [],
      failure: 'its tests already fail',
    });
    expect(failure.verdict).toBe('inconclusive');
  });

  it('ranks verdicts and maps them to exit codes', () => {
    expect(worstVerdict(['compatible', 'inconclusive', 'broken'])).toBe('broken');
    expect(worstVerdict(['compatible', 'unexercised'])).toBe('unexercised');
    expect(worstVerdict([])).toBe('inconclusive');
    expect(exitCode(['broken'], 'broken')).toBe(1);
    expect(exitCode(['changed'], 'broken')).toBe(0);
    expect(exitCode(['changed'], 'changed')).toBe(1);
    expect(exitCode(['inconclusive'], 'changed')).toBe(2);
    expect(exitCode(['inconclusive'], 'changed', true)).toBe(0);
    expect(exitCode(['broken'], 'never')).toBe(0);
    expect(exitCode(['compatible'], 'changed')).toBe(0);
    // A changed consumer must not hide one that could not be checked.
    expect(exitCode(['changed', 'inconclusive'], 'broken')).toBe(2);
    // One consumer that never touches the library is fine; verifying nothing is not.
    expect(exitCode(['compatible', 'unexercised'], 'changed')).toBe(0);
    expect(exitCode(['unexercised'], 'changed')).toBe(2);
  });
});

describe('compareRuns', () => {
  const testRun = (
    results: Record<string, TestStatus>,
    exitCode = 0,
    timedOut = false,
  ): TestRun => ({
    exitCode,
    timedOut,
    format: 'tap',
    results: new Map(Object.entries(results)),
    output: 'log',
  });

  it('blames only tests that pass before and fail after', () => {
    const before = [
      testRun({ a: 'pass', b: 'fail', c: 'pass' }, 1),
      testRun({ a: 'pass', b: 'fail', c: 'fail' }, 1),
    ];
    const after = [
      testRun({ a: 'fail', b: 'fail', c: 'fail' }, 1),
      testRun({ a: 'fail', b: 'fail', c: 'fail' }, 1),
    ];
    const { summary } = compareRuns(before, after);
    expect(summary.newlyFailing).toEqual(['a']);
    expect(summary.alreadyFailing).toEqual(['b']);
    expect(summary.flaky).toEqual(['c']);
  });

  it('treats a failure that does not repeat as flaky', () => {
    const before = [testRun({ a: 'pass' }), testRun({ a: 'pass' })];
    const after = [testRun({ a: 'fail' }, 1), testRun({ a: 'pass' })];
    expect(needsConfirmation(before, after[0] as TestRun)).toBe(true);
    expect(compareRuns(before, after).summary).toMatchObject({ newlyFailing: [], flaky: ['a'] });
  });

  it('catches a test command that fails without naming a test', () => {
    const before = [testRun({})];
    const after = [testRun({}, 1), testRun({}, 1)];
    expect(compareRuns(before, after).summary.newlyFailing).toHaveLength(1);
    const hung = [testRun({}, 1, true), testRun({}, 1, true)];
    expect(compareRuns(before, hung).summary.newlyFailing[0]).toContain('timed out');
  });

  it('counts a passing test that a failing run no longer reports', () => {
    const before = [testRun({ a: 'pass', old: 'fail' }, 1), testRun({ a: 'pass', old: 'fail' }, 1)];
    const after = testRun({ old: 'fail' }, 1);
    expect(needsConfirmation(before, after)).toBe(true);
    expect(compareRuns(before, [after, after]).summary.newlyFailing).toEqual(['a']);
  });

  it('will not call a flaky exit status a pass', () => {
    const before = [testRun({}), testRun({}, 1)];
    const after = [testRun({}, 1), testRun({}, 1)];
    expect(compareRuns(before, after).failure).toContain('flaky');
  });

  it('takes a passing test with a new title for the one that stands in its place', () => {
    const before = [testRun({ 'reads v1.0.0': 'pass' })];
    expect(compareRuns(before, [testRun({ 'reads v2.0.0': 'pass' })]).failure).toBeUndefined();
    expect(compareRuns(before, [testRun({})]).failure).toContain('did not run');
  });

  it('cannot judge a consumer whose tests are broken to begin with', () => {
    expect(compareRuns([testRun({}, 1)], [testRun({}, 1)]).failure).toContain('already fail');
    expect(compareRuns([testRun({}, 1, true)], [testRun({})]).failure).toContain('time out');
  });
});

describe('records', () => {
  const instance = (id: string, start: number) =>
    call({ id, kind: 'construct', path: ['Counter'], args: [start], self: 'none' });
  const method = (id: string, ref: string) =>
    call({ id, kind: 'method', path: ['Counter', 'next'], args: [], self: 'instance', ref });

  it('keeps identical calls once and identical object histories once', () => {
    const merged = mergeRecords([
      call({ id: 'a:1' }),
      call({ id: 'b:1' }),
      instance('a:2', 0),
      method('a:3', 'a:2'),
      instance('b:2', 0),
      method('b:3', 'b:2'),
      instance('a:4', 0),
    ]);
    expect(merged.map((record) => record.id)).toEqual(['a:1', 'a:2', 'a:3', 'a:4']);
  });

  it('rebuilds everything a call depends on, in order', () => {
    const records = [
      instance('a:1', 0),
      instance('a:2', 5),
      method('a:3', 'a:1'),
      method('a:4', 'a:1'),
    ];
    const history = historyOf(records[3] as never, records);
    expect(history.map((record) => record.id)).toEqual(['a:1', 'a:3']);
  });

  it('keeps calls on the objects that methods return', () => {
    const records = [
      instance('a:1', 0),
      method('a:2', 'a:1'),
      method('a:3', 'a:2'),
      method('a:4', 'a:3'),
    ];
    expect(mergeRecords(records).map((record) => record.id)).toEqual(['a:1', 'a:2', 'a:3', 'a:4']);
    expect(historyOf(records[3] as never, records).map((r) => r.id)).toEqual(['a:1', 'a:2', 'a:3']);
  });
});

describe('source rendering', () => {
  it('cannot be broken out of by the data it prints', () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the point is that it stays literal
    const hostile = '"); process.exit(1); //\n*/ `${x}` \u2028';
    const printed = toSource({ $: 'object', e: [[hostile, hostile]] });
    expect(new Function(`return (${printed});`)()).toEqual({ [hostile]: hostile });
    const annotated = toSource({ $: 'instance', class: '*/process.exit(1)/*', e: [] });
    expect(annotated.match(/\*\//g)).toHaveLength(1);
    expect(toSource({ $: 'bigint', v: '1); evil(' })).toBe('undefined');
    expect(toSource({ $: 'global', name: 'eval' })).toBe('undefined');
  });

  it('describes a call the way the consumer wrote it', () => {
    expect(describeCall(call({ args: ['a', { $: 'undefined' }] }), 'lib')).toBe(
      'lib.format("a", undefined)',
    );
    expect(describeCall(call({ kind: 'construct', path: [] }), 'lib')).toBe('new lib(1)');
    expect(describeOutcome(throws('TypeError', 'nope'))).toBe('throws TypeError: nope');
    expect(describeOutcome({ type: 'missing' })).toBe('no longer exists');
  });

  it('produces a script that passes on the recorded behaviour and fails otherwise', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'callerproof-test-'));
    mkdirSync(path.join(dir, 'node_modules', 'lib'), { recursive: true });
    const library = path.join(dir, 'node_modules', 'lib', 'index.js');
    const write = (suffix: string) =>
      writeFileSync(library, `exports.format = (n) => n + '${suffix}';`);
    const script = reproScript(call({ outcome: { type: 'return', value: '1!' } }), []) as string;
    writeFileSync(path.join(dir, 'repro.cjs'), script);
    const exec = () => execFileSync(process.execPath, ['repro.cjs'], { cwd: dir, stdio: 'pipe' });
    write('!');
    expect(exec).not.toThrow();
    write('?');
    expect(exec).toThrow();
  });
});

describe('contracts from outside', () => {
  it('accepts a well formed contract', () => {
    expect(parseContract(contract()).consumer).toBe('web');
  });

  it.each([
    ['another module', { entry: 'child_process' }],
    ['a sibling path', { entry: 'lib/../other' }],
    ['a nested dependency', { entry: 'lib/node_modules/other' }],
    ['a look-alike name', { entry: 'library' }],
    ['the prototype chain', { path: ['constructor', 'constructor'] }],
    ['a crash outcome', { outcome: { type: 'crash' as const } }],
  ])('rejects a call that reaches %s', (_name, overrides) => {
    expect(() => parseContract(contract({ calls: [call(overrides)] }))).toThrow();
  });

  it('rejects a library named like a Node built-in', () => {
    const hostile = contract({ library: 'fs', calls: [call({ entry: 'fs' })] });
    expect(() => parseContract(hostile)).toThrow('built-in');
  });
});

describe('unchecked calls', () => {
  it('never pass as compatible', () => {
    const result = judge({ tests: tests(), capture: capture({ unchecked: 2 }), divergences: [] });
    expect(result.verdict).toBe('inconclusive');
    expect(result.reasons[0]).toContain('2 recorded calls could not be compared');
  });
});

describe('diffSurface', () => {
  it('lists removed and retyped exports with who uses them', () => {
    const before = new Map([
      [
        'cjs',
        new Map([
          ['format', 'function'],
          ['old', 'function'],
        ]),
      ],
    ]);
    const after = new Map([
      [
        'cjs',
        new Map([
          ['format', 'object'],
          ['fresh', 'function'],
        ]),
      ],
    ]);
    const changes = diffSurface('lib', before, after, [{ consumer: 'web', records: [call()] }]);
    expect(changes).toEqual([
      { entry: 'lib', export: 'format', change: 'type_changed', usedBy: ['web'] },
      { entry: 'lib', export: 'fresh', change: 'added', usedBy: [] },
      { entry: 'lib', export: 'old', change: 'removed', usedBy: [] },
    ]);
  });
});

describe('nothing compared is not a pass', () => {
  const summary = (over: object) => ({
    status: 'ok' as const,
    recorded: 0,
    replayed: 0,
    unreproducible: 0,
    unchecked: 0,
    skipped: {},
    exports: {},
    ...over,
  });
  const tests = {
    ran: true,
    format: 'tap' as const,
    total: 1,
    newlyFailing: [],
    flaky: [],
    alreadyFailing: [],
  };
  const verdict = (over: object) =>
    judge({ tests, capture: summary(over), divergences: [] }).verdict;

  it('is inconclusive when calls were seen and none could be replayed', () => {
    expect(verdict({ skipped: { callback: 2 } })).toBe('inconclusive');
    expect(verdict({ status: 'disabled' })).toBe('inconclusive');
  });

  it('is unexercised when no call was seen at all', () => {
    expect(verdict({})).toBe('unexercised');
  });

  it('says which calls were left out of a pass', () => {
    const result = judge({
      tests,
      capture: summary({ recorded: 1, replayed: 1, skipped: { class_instance: 1 } }),
      divergences: [],
    });
    expect(result).toMatchObject({ verdict: 'compatible' });
    expect(result.reasons.join()).toContain('class instance');
  });
});
