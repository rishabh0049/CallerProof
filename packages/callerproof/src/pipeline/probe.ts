/** Try new inputs against both versions, to find the edge of a change. */

import { codec } from '../domain/codec.js';
import { classify, fingerprint } from '../domain/compare.js';
import { describeCall, describeOutcome } from '../domain/format.js';
import type { CallRecord } from '../domain/types.js';
import type { Harness } from './library.js';
import { replay } from './replay.js';
import type { Session } from './session.js';

export interface ProbeResult {
  call: string;
  before: string;
  after: string;
  changed: boolean;
}

/** Calls the same function as `template` with other arguments. */
export type Probe = (template: CallRecord, inputs: unknown[][]) => Promise<ProbeResult[]>;

export function createProbe(session: Session, baseline: Harness, candidate: Harness): Probe {
  return async (template, inputs) => {
    // Methods need an instance with a history; only plain calls can be varied.
    if (template.kind !== 'call' || template.self === 'instance') return [];
    const records: CallRecord[] = inputs.map((args, i) => ({
      ...template,
      id: `probe-${i}`,
      args: args.map((arg) => codec.encode(arg, { mode: 'args' })),
      argsAfter: undefined,
      at: undefined,
    }));
    const before = await replay(session, baseline, records);
    const after = await replay(session, candidate, records);
    const again = await replay(session, candidate, records);
    return records.flatMap((record) => {
      const old = before.results.get(record.id);
      const next = after.results.get(record.id);
      const confirm = again.results.get(record.id);
      if (!old || !next || !confirm || fingerprint(next) !== fingerprint(confirm)) return [];
      return [
        {
          call: describeCall(record, baseline.name),
          before: describeOutcome(old.outcome),
          after: describeOutcome(next.outcome),
          changed: classify(old, next) !== undefined,
        },
      ];
    });
  };
}
