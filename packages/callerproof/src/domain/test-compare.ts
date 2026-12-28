/** Which tests fail because of the new version, and which were never reliable. */

import type { TestStatus } from '../runner/report.js';
import type { TestRun } from '../runner/run-tests.js';
import type { TestSummary } from './types.js';

const SUITE_FAILED = '(test command exits with an error)';
const SUITE_TIMEOUT = '(test command timed out)';

export const failed = (run: TestRun) => run.timedOut || run.exitCode !== 0;

/**
 * A test that is no longer reported by a failing run, for example because its
 * file stopped loading. A timeout is reported as a whole instead.
 */
const vanished = (name: string, run: TestRun) =>
  !run.results.has(name) && failed(run) && !run.timedOut;

/** True when a second candidate run is needed to separate a break from flakiness. */
export function needsConfirmation(baseline: readonly TestRun[], candidate: TestRun): boolean {
  if (failed(candidate) && baseline.some((run) => !failed(run))) return true;
  const passedBefore = (name: string) => baseline.every((run) => run.results.get(name) === 'pass');
  return (
    [...candidate.results].some(([name, status]) => status === 'fail' && passedBefore(name)) ||
    [...(baseline[0]?.results.keys() ?? [])].some(
      (name) => passedBefore(name) && vanished(name, candidate),
    )
  );
}

export function compareRuns(
  baseline: readonly TestRun[],
  candidate: readonly TestRun[],
): { summary: TestSummary; failure?: string } {
  const first = baseline[0] as TestRun;
  const newlyFailing: string[] = [];
  const flaky: string[] = [];
  const alreadyFailing: string[] = [];
  const names = new Set(baseline.flatMap((run) => [...run.results.keys()]));

  for (const name of names) {
    const before = new Set<TestStatus | undefined>(baseline.map((run) => run.results.get(name)));
    if (before.size > 1) {
      flaky.push(name);
    } else if (before.has('fail')) {
      alreadyFailing.push(name);
    } else if (before.has('pass')) {
      const after = candidate.map(
        (run) => run.results.get(name) ?? (vanished(name, run) ? 'fail' : undefined),
      );
      if (after.every((status) => status === 'fail')) newlyFailing.push(name);
      else if (after.includes('fail')) flaky.push(name);
    }
  }

  const baselineGreen = baseline.every((run) => !failed(run));
  const candidateRed = candidate.every(failed);
  const hung = candidate.every((run) => run.timedOut);
  if ((baselineGreen || hung) && candidateRed && newlyFailing.length === 0) {
    newlyFailing.push(hung ? SUITE_TIMEOUT : SUITE_FAILED);
  } else if (baselineGreen && !candidateRed && candidate.some(failed) && flaky.length === 0) {
    flaky.push(SUITE_FAILED);
  }

  const summary: TestSummary = {
    ran: true,
    format: first.format,
    total: names.size,
    newlyFailing: newlyFailing.sort(),
    flaky: flaky.sort(),
    alreadyFailing: alreadyFailing.sort(),
    ...(newlyFailing.length ? { output: candidate.at(-1)?.output } : {}),
  };

  const anyPass = [...first.results.values()].includes('pass');
  if (baseline.some((run) => run.timedOut)) {
    return { summary: { ...summary, ran: false }, failure: 'its tests time out before the change' };
  }
  if (baseline.every(failed) && !anyPass) {
    return {
      summary: { ...summary, ran: false, output: first.output },
      failure: 'its tests already fail with the current version',
    };
  }
  // With only an exit status to go by, a suite that sometimes failed before and
  // fails now proves nothing either way.
  if (names.size === 0 && !baselineGreen && candidateRed && newlyFailing.length === 0) {
    return { summary, failure: 'its tests are flaky, and fail with the new version' };
  }
  return { summary };
}
