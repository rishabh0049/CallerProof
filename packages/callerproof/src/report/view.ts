/** Facts both renderers need, computed once. */

import { CHANGE_LABELS } from '../domain/compare.js';
import type { ConsumerVerdict, Divergence, Explanation, Run } from '../domain/types.js';

export const VERDICT_LABELS: Record<ConsumerVerdict, string> = {
  broken: 'Broken',
  changed: 'Changed',
  inconclusive: 'Inconclusive',
  unexercised: 'Not exercised',
  compatible: 'Compatible',
};

export interface ChangeGroup {
  entry: string;
  export: string;
  label: string;
  severity: Divergence['severity'];
  consumers: string[];
  calls: Divergence[];
  explanation?: Explanation | undefined;
}

const SEVERITY_RANK = { breaking: 0, changed: 1, minor: 2 };

/** One entry per export and kind of change, so 40 calls read as one finding. */
export function groupChanges(run: Run): ChangeGroup[] {
  const groups = new Map<string, ChangeGroup>();
  for (const consumer of run.consumers) {
    for (const divergence of consumer.divergences) {
      if (divergence.accepted) continue;
      // Two different new errors are two findings, even from the same function.
      const error = divergence.after.value as { $?: string; message?: unknown } | undefined;
      const message = error?.$ === 'error' ? String(error.message) : '';
      const key = [divergence.entry, divergence.export, divergence.kind, message].join('\0');
      let group = groups.get(key);
      if (!group) {
        group = {
          entry: divergence.entry,
          export: divergence.export,
          label: CHANGE_LABELS[divergence.kind],
          severity: divergence.severity,
          consumers: [],
          calls: [],
        };
        groups.set(key, group);
      }
      if (!group.consumers.includes(consumer.name)) group.consumers.push(consumer.name);
      group.calls.push(divergence);
    }
  }
  for (const group of groups.values()) {
    const ids = new Set(group.calls.map((call) => call.id));
    group.explanation = run.explanations.find((item) => item.divergences.some((id) => ids.has(id)));
  }
  return [...groups.values()].sort(
    (a, b) =>
      SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
      `${a.entry} ${a.export}`.localeCompare(`${b.entry} ${b.export}`),
  );
}

export function headline(run: Run): string {
  const total = run.consumers.length;
  const count = (verdict: ConsumerVerdict) =>
    run.consumers.filter((consumer) => consumer.verdict === verdict).length;
  const affected = count('broken') + count('changed');
  const unknown = count('inconclusive') + count('unexercised');
  const noun = total === 1 ? 'consumer' : 'consumers';
  if (affected) return `${affected} of ${total} ${noun} affected`;
  if (unknown === total) return `None of the ${total} ${noun} could be verified`;
  if (unknown)
    return `No change found for ${total - unknown} of ${total} ${noun}; ${unknown} not verified`;
  return `No change found for ${total} ${noun}`;
}

/** An explanation is an opinion about a proven change; say whose. */
export function explanationSource(explanation: Explanation): string {
  return explanation.source === 'memory' ? 'from shared memory' : 'suggested by the model';
}

export function plural(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? '' : 's'}`;
}

export function candidateLabel(run: Run): string {
  return run.library.workingCopy ? 'your change' : run.library.candidate;
}

export function seconds(ms: number): string {
  return ms < 60_000
    ? `${(ms / 1000).toFixed(1)}s`
    : `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
}
