import type {
  CaptureSummary,
  ConsumerResult,
  ConsumerVerdict,
  Divergence,
  TestSummary,
} from './types.js';

/** Worst first. */
export const VERDICT_RANK: readonly ConsumerVerdict[] = [
  'broken',
  'changed',
  'inconclusive',
  'unexercised',
  'compatible',
];

export function worstVerdict(verdicts: readonly ConsumerVerdict[]): ConsumerVerdict {
  return VERDICT_RANK.find((verdict) => verdicts.includes(verdict)) ?? 'inconclusive';
}

/** A consumer that never uses the library does not leave the whole run unverified. */
export function runVerdict(verdicts: readonly ConsumerVerdict[]): ConsumerVerdict {
  const relevant = verdicts.filter((verdict) => verdict !== 'unexercised');
  return worstVerdict(relevant.length ? relevant : verdicts);
}

export function judge(input: {
  tests?: TestSummary | undefined;
  capture: CaptureSummary;
  divergences: readonly Divergence[];
  /** Set when the consumer could not be tested at all. */
  failure?: string | undefined;
}): Pick<ConsumerResult, 'verdict' | 'reasons'> {
  const { tests, capture, failure } = input;
  const open = input.divergences.filter((divergence) => !divergence.accepted);
  const breaking = open.filter((divergence) => divergence.severity === 'breaking');
  const reasons: string[] = [];

  if (tests?.newlyFailing.length) {
    const n = tests.newlyFailing.length;
    reasons.push(`${count(n, 'test')} ${n === 1 ? 'fails' : 'fail'} only with the new version`);
  }
  if (open.length) {
    const verb = open.length === 1 ? 'behaves' : 'behave';
    reasons.push(`${count(open.length, 'recorded call')} ${verb} differently`);
  }
  const accepted = input.divergences.length - open.length;
  if (accepted) reasons.push(`${count(accepted, 'change')} previously accepted`);

  if (tests?.newlyFailing.length) return { verdict: 'broken', reasons };
  if (breaking.length || open.some((divergence) => divergence.severity === 'changed')) {
    return { verdict: 'changed', reasons };
  }
  if (failure) return { verdict: 'inconclusive', reasons: [failure, ...reasons] };
  if (open.length) return { verdict: 'changed', reasons };
  if (capture.unchecked) {
    const what = count(capture.unchecked, 'recorded call');
    return {
      verdict: 'inconclusive',
      reasons: [`${what} could not be compared on the new version`, ...reasons],
    };
  }
  if (capture.status === 'not_exercised') {
    return {
      verdict: 'unexercised',
      reasons: ['its tests never use the library, so nothing was verified', ...reasons],
    };
  }
  // Passing tests alone are what this tool exists not to trust.
  if (capture.status === 'disabled') {
    const why = `behaviour was not compared: ${capture.reason ?? 'recording unavailable'}`;
    return { verdict: 'inconclusive', reasons: [why, ...reasons] };
  }
  const skipped = Object.keys(capture.skipped)
    .filter((reason) => reason !== 'capped')
    .map((reason) => reason.replaceAll('_', ' '));
  const left = skipped.length ? `some calls could not be recorded (${skipped.join(', ')})` : '';
  if (capture.replayed === 0 && (capture.recorded > 0 || skipped.length || !tests?.ran)) {
    const why = `no recorded call could be replayed${left ? `: ${left}` : ''}`;
    return { verdict: 'inconclusive', reasons: [why, ...reasons] };
  }
  // "Compatible" has to mean that something the consumer calls was compared.
  if (capture.replayed === 0) {
    return {
      verdict: 'unexercised',
      reasons: ['no call into the library was seen, only its tests were compared', ...reasons],
    };
  } else if (left) reasons.push(left);
  if (capture.skipped.capped) reasons.push('calls past the recording limit were not compared');
  if (capture.unreproducible) {
    const what = count(capture.unreproducible, 'call');
    reasons.push(`${what} did not reproduce and were not compared`);
  }
  return { verdict: 'compatible', reasons };
}

function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? '' : 's'}`;
}

export type FailOn = 'broken' | 'changed' | 'never';

/**
 * 0 passes, 1 means consumers are affected, 2 means CallerProof could not tell.
 * "Could not tell" fails by default: a gate that passes when it did not run is
 * worse than no gate.
 */
export function exitCode(
  verdicts: readonly ConsumerVerdict[],
  failOn: FailOn,
  allowInconclusive = false,
): 0 | 1 | 2 {
  if (failOn === 'never') return 0;
  if (verdicts.includes('broken')) return 1;
  if (failOn === 'changed' && verdicts.includes('changed')) return 1;
  // One consumer that never touches the library is fine; a run in which nothing
  // at all was verified is not.
  const nothingVerified = verdicts.every(
    (verdict) => verdict === 'inconclusive' || verdict === 'unexercised',
  );
  if (nothingVerified || verdicts.includes('inconclusive')) return allowInconclusive ? 0 : 2;
  return 0;
}
