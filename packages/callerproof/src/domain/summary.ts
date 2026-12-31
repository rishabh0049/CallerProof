/** Facts about a run that every consumer of it needs, computed once. */

import { CHANGE_LABELS } from './compare.js';
import type { ConsumerVerdict, Divergence, Explanation, Run } from './types.js';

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
          // A package that is itself a function is best called by its own name.
          export: divergence.export === '(default)' ? run.library.name : divergence.export,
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

export interface AcceptedGroup {
  export: string;
  label: string;
  reason: string;
  consumers: string[];
  calls: number;
}

/** What differs on purpose. It no longer fails the check, but stays in sight. */
export function acceptedChanges(run: Run): AcceptedGroup[] {
  const groups = new Map<string, AcceptedGroup>();
  for (const consumer of run.consumers) {
    for (const divergence of consumer.divergences) {
      if (!divergence.accepted) continue;
      const { reason } = divergence.accepted;
      const key = [divergence.entry, divergence.export, divergence.kind, reason].join('\0');
      let group = groups.get(key);
      if (!group) {
        group = {
          export: divergence.export === '(default)' ? run.library.name : divergence.export,
          label: CHANGE_LABELS[divergence.kind],
          reason,
          consumers: [],
          calls: 0,
        };
        groups.set(key, group);
      }
      if (!group.consumers.includes(consumer.name)) group.consumers.push(consumer.name);
      group.calls++;
    }
  }
  return [...groups.values()];
}

/** One sentence on what shared memory did, or nothing when it is off. */
export function memorySummary(run: Run): string | undefined {
  const used = run.memory;
  if (!used) return undefined;
  const explained = run.explanations.filter((item) => item.source === 'memory').length;
  const got = [
    used.contractsRead ? plural(used.contractsRead, 'contract') : '',
    explained ? plural(explained, 'explanation') : '',
  ].filter(Boolean);
  const gave = [
    used.contractsShared ? plural(used.contractsShared, 'contract') : '',
    used.factsShared ? plural(used.factsShared, 'proven fact') : '',
    used.decisionTraced ? 'the decision trace' : '',
  ].filter(Boolean);
  const parts = [
    got.length ? `reused ${got.join(' and ')}` : '',
    gave.length ? `shared ${gave.join(', ')}` : '',
  ].filter(Boolean);
  return parts.length ? `${used.name}: ${parts.join('; ')}.` : undefined;
}

export function headline(run: Run): string {
  const total = run.consumers.length;
  const count = (verdict: ConsumerVerdict) =>
    run.consumers.filter((consumer) => consumer.verdict === verdict).length;
  const affected = count('broken') + count('changed');
  const unknown = count('inconclusive') + count('unexercised');
  const noun = total === 1 ? 'consumer' : 'consumers';
  if (affected) return `${affected} of ${total} ${noun} affected`;
  if (unknown === total) {
    return total === 1
      ? 'The consumer could not be verified'
      : `None of the ${total} consumers could be verified`;
  }
  const found = acceptedChanges(run).length ? 'No unaccepted change' : 'No change found';
  if (unknown)
    return `${found} for ${total - unknown} of ${total} ${noun}; ${unknown} not verified`;
  return `${found} for ${total} ${noun}`;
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
