/** Decide whether two replays of the same call behaved differently, and how. */

import { createHash } from 'node:crypto';
import { canonical } from './codec.js';
import { exportName } from './format.js';
import type { CallRecord, ChangeKind, Divergence, Encoded, Outcome, Severity } from './types.js';

export interface Replayed {
  outcome: Outcome;
  argsAfter?: Encoded[] | undefined;
}

const fails = (outcome: Outcome) =>
  outcome.type === 'throw' ||
  outcome.type === 'reject' ||
  outcome.type === 'load_error' ||
  outcome.type === 'crash';

export function fingerprint(replayed: Replayed): string {
  return canonical([
    replayed.outcome.type,
    replayed.outcome.value ?? null,
    replayed.argsAfter ?? null,
  ]);
}

function shape(value: Encoded | undefined): string {
  if (value === undefined || value === null) return String(value);
  if (Array.isArray(value)) return 'array';
  if (typeof value !== 'object') return typeof value;
  const { $ } = value as { $: string };
  if ($ === 'number') return 'number';
  if ($ === 'digest') return 'string';
  return $;
}

type Entry = [string, unknown];
type Tagged = { $?: unknown; e?: Entry[]; p?: string[] } | null;

const DATA_TAGS = ['undefined', 'number', 'bigint', 'date', 'bytes', 'digest', 'large'];

/**
 * Values and containers of values: what code reads off a library object. Other
 * objects and functions it holds are its own business.
 */
function isData(value: unknown): boolean {
  if (Array.isArray(value)) return value.every(isData);
  if (value === null || typeof value !== 'object') return true;
  const { $, e, v } = value as { $?: unknown; e?: Entry[]; v?: unknown };
  if ($ === 'object') return (e ?? []).every(([, item]) => isData(item));
  if ($ === 'map' || $ === 'set') return isData(v);
  return DATA_TAGS.includes(String($));
}

const isPublic = ([key, value]: Entry) => !/^[_$~]/.test(key) && isData(value);

/**
 * A library object differs between releases in ways no caller sees: private state,
 * methods, options and registries it holds, and what the new release added. What
 * is held against the new release is the public data the old one had. The rest
 * shows in what the object's methods return.
 */
function comparable(before: unknown, after: unknown, lenient = false): [unknown, unknown] {
  if (Array.isArray(before) && Array.isArray(after) && before.length === after.length) {
    const pairs = before.map((item, i) => comparable(item, after[i], lenient));
    return [pairs.map(([a]) => a), pairs.map(([, b]) => b)];
  }
  const a = before as Tagged;
  const b = after as Tagged;
  // A getter is never run, so nothing is known about what it returns.
  if (a?.$ === 'accessor' || b?.$ === 'accessor') return [null, null];
  // Nor is a returned function, and how many parameters it declares is no behaviour.
  if (a?.$ === 'function' && b?.$ === 'function') return [null, null];
  if (!a || !b || a.$ !== b.$) return [before, after];
  if (a.$ !== 'object' && a.$ !== 'instance' && a.$ !== 'error') return [before, after];
  const instance = a.$ === 'instance';
  const error = a.$ === 'error';
  const old = new Map(instance ? (a.e ?? []).filter(isPublic) : (a.e ?? []));
  // What the new release adds to a library object or an error, however deep, breaks nobody.
  const additionsIgnored = instance || error || lenient;
  const next = new Map(additionsIgnored ? (b.e ?? []).filter(([key]) => old.has(key)) : b.e);
  for (const [key, value] of old) {
    if (!next.has(key)) {
      // A field that became a getter is still there.
      if (instance && b.p?.includes(key)) old.delete(key);
      continue;
    }
    const [x, y] = comparable(value, next.get(key), additionsIgnored);
    old.set(key, x);
    next.set(key, y);
  }
  const { p: _a, ...left } = a;
  const { p: _b, ...right } = b;
  return [
    { ...left, ...(a.e || b.e ? { e: [...old] } : {}) },
    { ...right, ...(a.e || b.e ? { e: [...next] } : {}) },
  ];
}

export function classify(before: Replayed, after: Replayed): ChangeKind | undefined {
  if (fingerprint(before) === fingerprint(after)) return undefined;
  if (before.outcome.type === after.outcome.type) {
    const [a, b] = comparable(before.outcome.value ?? null, after.outcome.value ?? null);
    const same = fingerprint({ ...before, outcome: { ...before.outcome, value: a as Encoded } });
    const now = fingerprint({ ...after, outcome: { ...after.outcome, value: b as Encoded } });
    if (same === now) return undefined;
  }
  const { outcome: old } = before;
  const { outcome: next } = after;
  if (next.type === 'missing') return 'removed';
  if (next.type === 'timeout') return 'timeout';
  if (next.type === 'crash') return 'crashed';
  if (!fails(old) && fails(next)) return 'now_throws';
  if (fails(old) && !fails(next)) return 'no_longer_throws';
  if (fails(old) && fails(next)) return 'error_changed';
  if (old.type !== next.type) return 'type_changed';
  if (canonical(old.value ?? null) === canonical(next.value ?? null)) return 'mutation_changed';
  if (shape(old.value) !== shape(next.value)) return 'type_changed';
  return 'value_changed';
}

export function severityOf(kind: ChangeKind, before: Outcome, after: Outcome): Severity {
  switch (kind) {
    case 'removed':
    case 'now_throws':
    case 'type_changed':
    case 'crashed':
    case 'timeout':
      return 'breaking';
    case 'error_changed': {
      // A different error class breaks `instanceof` and name checks.
      const name = (o: Outcome) => (o.value as { name?: unknown } | undefined)?.name;
      return name(before) === name(after) ? 'minor' : 'changed';
    }
    case 'value_changed':
    case 'no_longer_throws':
    case 'mutation_changed':
      return 'changed';
  }
}

/**
 * The change two runs of the new version agree on, when their results differ (an
 * error message with a timestamp in it, say). Undefined when they agree on
 * nothing that can be reported.
 */
export function commonChange(
  before: Replayed,
  after: Replayed,
  again: Replayed,
): Replayed | undefined {
  const kind = classify(before, after);
  const { type, value } = after.outcome;
  if (!kind || kind !== classify(before, again) || type !== again.outcome.type) return undefined;
  if (kind === 'value_changed' || kind === 'mutation_changed') return undefined;
  if (shape(value) !== shape(again.outcome.value)) return undefined;
  if (value === undefined) return { outcome: { type } };
  const name = (item: Encoded | undefined) => (item as { name?: string } | undefined)?.name;
  if (shape(value) !== 'error') return { outcome: { type, value: { $: 'unstable' } } };
  if (name(value) !== name(again.outcome.value)) return undefined;
  const message = '(differs from run to run)';
  return { outcome: { type, value: { $: 'error', name: name(value), message } } };
}

/** Record ids differ on every run, so they are no part of a change's identity. */
function withoutRefIds(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutRefIds);
  if (value === null || typeof value !== 'object') return value;
  if ((value as { $?: unknown }).$ === 'ref') return { $: 'ref' };
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, withoutRefIds(item)]));
}

export function divergenceId(library: string, call: CallRecord, after: Replayed): string {
  const identity = canonical([
    library,
    call.entry,
    call.kind,
    call.path,
    withoutRefIds(call.args),
    fingerprint({ outcome: call.outcome, argsAfter: call.argsAfter }),
    fingerprint(after),
  ]);
  return createHash('sha256').update(identity).digest('hex').slice(0, 16);
}

export function makeDivergence(input: {
  library: string;
  consumer: string;
  call: CallRecord;
  before: Replayed;
  after: Replayed;
  kind: ChangeKind;
}): Divergence {
  const { library, consumer, call, before, after, kind } = input;
  return {
    id: divergenceId(library, call, after),
    kind,
    severity: severityOf(kind, before.outcome, after.outcome),
    consumer,
    entry: call.entry,
    export: exportName(call.path),
    at: call.at,
    call,
    before: before.outcome,
    after: after.outcome,
    ...(kind === 'mutation_changed' && {
      argsAfter: { before: before.argsAfter, after: after.argsAfter },
    }),
  };
}

export const CHANGE_LABELS: Record<ChangeKind, string> = {
  removed: 'export removed',
  now_throws: 'now throws',
  no_longer_throws: 'no longer throws',
  error_changed: 'throws a different error',
  type_changed: 'result type changed',
  value_changed: 'result changed',
  mutation_changed: 'argument mutation changed',
  crashed: 'crashes the process',
  timeout: 'never settles',
};
