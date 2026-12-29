/** Merge the records written by many test processes into one ordered, de-duplicated list. */

import { createHash } from 'node:crypto';
import { canonical } from './codec.js';
import type { CallRecord, Contract } from './types.js';

export const MAX_RECORDS = 2000;

const signature = (record: CallRecord) =>
  canonical([
    record.entry,
    record.format,
    record.kind,
    record.path,
    record.args,
    record.self,
    record.outcome,
  ]);

/** The record that produced the instance or value `record` depends on, transitively. */
export function dependencies(record: CallRecord, byId: ReadonlyMap<string, CallRecord>): string[] {
  const out: string[] = [];
  const visit = (value: unknown) => {
    if (value === null || typeof value !== 'object') return;
    const tagged = value as { $?: unknown; id?: unknown };
    if (tagged.$ === 'ref' && typeof tagged.id === 'string') out.push(tagged.id);
    for (const item of Object.values(value)) visit(item);
  };
  if (record.ref !== undefined) out.push(record.ref);
  visit(record.args);
  return out.filter((id) => byId.has(id) && id !== record.id);
}

/**
 * Stateless calls are kept once. An object the library created is kept together
 * with every method call made on it, in order; identical histories collapse.
 */
export function mergeRecords(records: readonly CallRecord[]): CallRecord[] {
  const byId = new Map(records.map((record) => [record.id, record]));
  const methods = new Map<string, CallRecord[]>();
  for (const record of records) {
    if (record.kind !== 'method' || record.ref === undefined) continue;
    const list = methods.get(record.ref) ?? [];
    list.push(record);
    methods.set(record.ref, list);
  }

  const order = new Map(records.map((record, index) => [record.id, index]));
  /** Every call on what `root` produced, and on whatever those calls produced. */
  const chain = (root: string): CallRecord[] => {
    const found: CallRecord[] = [];
    const queue = [root];
    for (let next = 0; next < queue.length && found.length <= MAX_RECORDS; next++) {
      for (const method of methods.get(queue[next] as string) ?? []) {
        found.push(method);
        queue.push(method.id);
      }
    }
    return found.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
  };

  const kept = new Set<string>();
  const seen = new Set<string>();
  const keep = (record: CallRecord) => {
    if (kept.has(record.id)) return;
    for (const id of dependencies(record, byId)) keep(byId.get(id) as CallRecord);
    kept.add(record.id);
  };

  for (const record of records) {
    if (record.kind === 'method') continue;
    const history = chain(record.id);
    // Which object each call was made on is part of what makes histories equal.
    const owners = [record.id, ...history.map((method) => method.id)];
    const key = canonical([
      signature(record),
      history.map((method) => [signature(method), owners.indexOf(method.ref as string)]),
    ]);
    if (seen.has(key)) continue;
    seen.add(key);
    if (kept.size + history.length + 1 > MAX_RECORDS) continue;
    keep(record);
    for (const method of history) keep(method);
  }
  return records.filter((record) => kept.has(record.id));
}

const indexes = new WeakMap<
  readonly CallRecord[],
  {
    byId: Map<string, CallRecord>;
    onInstance: Map<string, CallRecord[]>;
    /** Where each method call stands among the calls on its instance. */
    position: Map<string, number>;
  }
>();

/** Built once per list: asking for every record's history must stay quick. */
function indexOf(records: readonly CallRecord[]) {
  let index = indexes.get(records);
  if (!index) {
    index = {
      byId: new Map(records.map((r) => [r.id, r])),
      onInstance: new Map(),
      position: new Map(),
    };
    for (const record of records) {
      if (record.kind !== 'method' || record.ref === undefined) continue;
      const list = index.onInstance.get(record.ref) ?? [];
      index.position.set(record.id, list.length);
      list.push(record);
      index.onInstance.set(record.ref, list);
    }
    indexes.set(records, index);
  }
  return index;
}

/** Records needed, in order, to rebuild the state `target` was called in. */
export function historyOf(target: CallRecord, records: readonly CallRecord[]): CallRecord[] {
  const { byId, onInstance, position } = indexOf(records);
  const needed = new Set<string>();
  /** How far into each instance's calls have been taken, so none is walked twice. */
  const taken = new Map<string, number>();
  const visit = (record: CallRecord) => {
    for (const id of dependencies(record, byId)) need(byId.get(id) as CallRecord);
    if (record.ref === undefined) return;
    // Earlier calls on the same instance may have changed its state.
    const calls = onInstance.get(record.ref) ?? [];
    const end = position.get(record.id) ?? calls.length;
    for (let next = taken.get(record.ref) ?? 0; next < end; next = taken.get(record.ref) ?? end) {
      taken.set(record.ref, next + 1);
      need(calls[next] as CallRecord);
    }
  };
  const need = (record: CallRecord) => {
    if (needed.has(record.id)) return;
    needed.add(record.id);
    visit(record);
  };
  visit(target);
  return records.filter((record) => needed.has(record.id) && record.id !== target.id);
}

/**
 * A digest of what a contract says. Record ids differ on every run, so
 * references are replaced by a digest of the record they point at.
 */
export function contentKey(contract: Pick<Contract, 'libraryVersion' | 'calls'>): string {
  const sha256 = (value: unknown) =>
    createHash('sha256')
      .update(canonical(JSON.parse(JSON.stringify(value))))
      .digest('hex');
  const byId = new Map(contract.calls.map((call) => [call.id, call]));
  const done = new Map<string, string>();

  const digestOf = (id: string): string => {
    const known = done.get(id);
    if (known !== undefined) return known;
    done.set(id, 'cycle');
    const call = byId.get(id);
    let digest = 'unknown';
    if (call) {
      const { id: _, ref, ...rest } = call;
      digest = sha256([stable(rest), ref === undefined ? null : digestOf(ref)]);
    }
    done.set(id, digest);
    return digest;
  };

  const stable = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(stable);
    if (value === null || typeof value !== 'object') return value;
    const tagged = value as { $?: unknown; id?: unknown };
    if (tagged.$ === 'ref' && typeof tagged.id === 'string') {
      return { $: 'ref', id: digestOf(tagged.id) };
    }
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, stable(item)]));
  };

  return sha256([contract.libraryVersion, contract.calls.map((call) => digestOf(call.id)).sort()]);
}
