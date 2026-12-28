/**
 * The proof gate. A recorded call counts only if the current version reproduces
 * it, the same way twice. It is reported only if the new version differs, the
 * same way twice. Recorded data chooses what to check and never what the answer
 * is, so a wrong or malicious record cannot manufacture a failure.
 */

import { type Accepted, applyAccepted } from '../domain/accept.js';
import { classify, commonChange, fingerprint, makeDivergence } from '../domain/compare.js';
import { reproScript } from '../domain/format.js';
import { historyOf } from '../domain/records.js';
import type { CallRecord, Divergence } from '../domain/types.js';
import { writeUntrusted } from '../util/safefs.js';
import type { Harness } from './library.js';
import { replay } from './replay.js';
import type { Session } from './session.js';

const MAX_PROOFS = 20;
const MAX_DIVERGENCES = 200;

/** Consumers sharing a harness may prove the same change at once. */
let proofs = 0;

export interface BehaviourDiff {
  divergences: Divergence[];
  /** Calls the baseline reproduced, with whatever they need to be rebuilt. */
  reproducible: CallRecord[];
  replayed: number;
  unreproducible: number;
  unchecked: number;
}

export async function diffBehaviour(input: {
  session: Session;
  consumer: string;
  records: readonly CallRecord[];
  baseline: Harness;
  candidate: Harness;
  /**
   * Require the baseline replay to match what was recorded. Off when the record
   * was made against a different release than the baseline.
   */
  strict: boolean;
  /** Changes already acknowledged. They are marked, and do not use up the report's room. */
  accepted?: readonly Accepted[] | undefined;
}): Promise<BehaviourDiff> {
  const { session, consumer, records, baseline, candidate, strict, accepted = [] } = input;
  const acknowledged = new Set(accepted.map((item) => item.id));
  let open = 0;
  const first = await replay(session, baseline, records);
  const second = await replay(session, baseline, records);

  const faithful = records.filter((record) => {
    const a = first.results.get(record.id);
    const b = second.results.get(record.id);
    if (!a || !b || a.outcome.type === 'missing' || a.outcome.type === 'load_error') return false;
    if (fingerprint(a) !== fingerprint(b)) return false;
    return !strict || fingerprint(a) === fingerprint(record);
  });

  const next = await replay(session, candidate, records);
  const differing = faithful.filter((record) => {
    const before = first.results.get(record.id);
    const after = next.results.get(record.id);
    return before && after && classify(before, after) !== undefined;
  });
  const confirm = differing.length ? await replay(session, candidate, records) : undefined;

  // No answer is not the same answer.
  let unchecked = faithful.filter((record) => !next.results.has(record.id)).length;
  const divergences = new Map<string, Divergence>();
  for (const record of differing) {
    const before = first.results.get(record.id);
    const after = next.results.get(record.id);
    const again = confirm?.results.get(record.id);
    if (!before || !after) continue;
    const agreed =
      again && fingerprint(after) === fingerprint(again)
        ? after
        : again && commonChange(before, after, again);
    const kind = agreed && classify(before, agreed);
    if (!agreed || !kind) {
      unchecked++;
      continue;
    }
    const call = { ...record, outcome: before.outcome };
    const divergence = makeDivergence({
      library: baseline.name,
      consumer,
      call,
      before,
      after: agreed,
      kind,
    });
    if (divergences.has(divergence.id)) continue;
    // The cap is on open changes, so accepted ones can never crowd out a new one.
    if (!acknowledged.has(divergence.id)) {
      if (open >= MAX_DIVERGENCES) continue;
      open++;
    }
    divergences.set(divergence.id, divergence);
  }

  const found = [...divergences.values()];
  applyAccepted(found, accepted);
  // Open changes first: only so many reproductions are verified.
  found.sort((a, b) => Number(Boolean(a.accepted)) - Number(Boolean(b.accepted)));
  await prove(session, baseline, candidate, records, found);
  const needed = new Set(
    faithful.flatMap((record) => [record.id, ...historyOf(record, records).map((r) => r.id)]),
  );
  return {
    divergences: found,
    reproducible: records.filter((record) => needed.has(record.id)),
    replayed: faithful.length,
    unreproducible: records.length - faithful.length,
    unchecked,
  };
}

/** Attach a standalone script to each distinct change and check it on both versions. */
async function prove(
  session: Session,
  baseline: Harness,
  candidate: Harness,
  records: readonly CallRecord[],
  divergences: Divergence[],
): Promise<void> {
  const groups = new Set<string>();
  for (const divergence of divergences) {
    const script = reproScript(divergence.call, historyOf(divergence.call, records));
    if (!script) continue;
    divergence.repro = { script, proven: false };
    const group = `${divergence.entry}\0${divergence.export}\0${divergence.kind}`;
    if (groups.has(group) || groups.size >= MAX_PROOFS) continue;
    groups.add(group);
    const passes = async (harness: Harness) => {
      const file = `.callerproof-repro/${divergence.id}-${++proofs}.cjs`;
      await writeUntrusted(harness.dir, file, script);
      const run = await session.sandbox.run({
        workspace: harness.dir,
        command: ['node', file],
        network: false,
        readOnly: true,
        timeoutMs: 30_000,
      });
      return run.code === 0;
    };
    divergence.repro.proven = (await passes(baseline)) && !(await passes(candidate));
  }
}
