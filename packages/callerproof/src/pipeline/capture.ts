/** Run a consumer's tests against an instrumented tree and collect what it called. */

import path from 'node:path';
import type { ConsumerConfig } from '../config/config.js';
import { mergeRecords } from '../domain/records.js';
import { captureLineSchema, entryBelongsTo } from '../domain/schema.js';
import { failed } from '../domain/test-compare.js';
import type { CallRecord, CaptureSummary, TestRun } from '../domain/types.js';
import { runTests } from '../runner/run-tests.js';
import { containsSecret } from '../util/redact.js';
import { cloneTree, listUntrusted, readUntrusted, removeTree } from '../util/safefs.js';
import { instrumentTree, OUTPUT_DIR } from '../workspace/instrument.js';
import { findImports, findPackageCopies } from '../workspace/tree.js';
import type { Session } from './session.js';

export interface Captured {
  records: CallRecord[];
  summary: CaptureSummary;
}

const emptySummary = (status: CaptureSummary['status'], reason?: string): CaptureSummary => ({
  status,
  reason,
  recorded: 0,
  replayed: 0,
  unreproducible: 0,
  skipped: {},
  exports: {},
});

/** The recorder must be invisible: the same tests have to pass with it in place. */
function disturbed(baseline: readonly TestRun[], instrumented: TestRun): boolean {
  if (baseline.every((run) => !failed(run)) && failed(instrumented)) return true;
  const reference = baseline[0];
  if (!reference) return false;
  return [...reference.results].some(
    ([name, status]) =>
      status === 'pass' &&
      baseline.every((run) => run.results.get(name) === 'pass') &&
      instrumented.results.get(name) !== 'pass',
  );
}

export async function readCapture(tree: string, library: string) {
  const records: CallRecord[] = [];
  const skipped: Record<string, number> = {};
  let loaded = false;
  const files = (await listUntrusted(tree, OUTPUT_DIR))
    .filter((file) => /^calls-[A-Za-z0-9-]+\.jsonl$/.test(file))
    .slice(0, 500);
  for (const file of files) {
    // A very long log is read as far as it goes: dropping it would report a
    // library that is used heavily as one that is never loaded.
    const text = await readUntrusted(tree, path.join(OUTPUT_DIR, file), {
      maxBytes: 16 * 1024 * 1024,
      truncate: true,
    });
    for (const line of text?.split('\n') ?? []) {
      if (!line || records.length >= 20_000) continue;
      let parsed: ReturnType<typeof captureLineSchema.safeParse>;
      try {
        parsed = captureLineSchema.safeParse(JSON.parse(line));
      } catch {
        continue;
      }
      if (!parsed.success || !entryBelongsTo(parsed.data.entry, library)) continue;
      const data = parsed.data;
      if (data.kind === 'load') loaded = true;
      else if ('reason' in data) skipped[data.reason] = (skipped[data.reason] ?? 0) + 1;
      else records.push(data as CallRecord);
    }
  }
  return { records, skipped, loaded };
}

export async function captureUsage(input: {
  session: Session;
  /** Installed tree with the version to record against already in place. */
  pristine: string;
  workdir: string;
  library: string;
  consumer: Pick<ConsumerConfig, 'test' | 'report' | 'env'>;
  scripts: Record<string, string>;
  baselineRuns: readonly TestRun[];
}): Promise<Captured> {
  const { session, pristine, workdir, library, consumer, scripts, baselineRuns } = input;
  const tree = path.join(workdir, 'record');
  await cloneTree(pristine, tree);
  try {
    const imports = await findImports(pristine, library);
    const count = await instrumentTree({
      sandbox: session.sandbox,
      root: tree,
      copies: await findPackageCopies(tree, library),
      name: library,
      specifiers: imports.specifiers,
      reads: imports.names,
    });
    if (count === 0) {
      return {
        records: [],
        summary: emptySummary('disabled', 'no JavaScript entry file to record'),
      };
    }
    const run = await runTests({
      sandbox: session.sandbox,
      root: tree,
      command: consumer.test,
      scripts,
      format: consumer.report,
      env: consumer.env,
      timeoutMs: session.timeoutMs,
    });
    if (disturbed(baselineRuns, run)) {
      return {
        records: [],
        summary: emptySummary('disabled', 'the tests behave differently while recording'),
      };
    }
    const { records, skipped, loaded } = await readCapture(tree, library);
    if (!loaded) return { records: [], summary: emptySummary('not_exercised') };
    const all = mergeRecords(records);
    const merged = redactSafely(all);
    if (merged.length < all.length) skipped.holds_a_credential = all.length - merged.length;
    const exports: Record<string, number> = {};
    for (const record of merged) {
      const name = record.path.join('.') || '(default)';
      exports[name] = (exports[name] ?? 0) + 1;
    }
    return {
      records: merged,
      summary: { ...emptySummary('ok'), recorded: merged.length, skipped, exports },
    };
  } finally {
    await removeTree(workdir, tree);
  }
}

/**
 * A secret passed to the library (a session key, a token) must not be stored or
 * shared, so calls whose data looks like one are dropped rather than altered.
 */
export function redactSafely(records: CallRecord[]): CallRecord[] {
  return records.filter(
    (record) =>
      !containsSecret([record.args, record.outcome.value ?? null, record.argsAfter ?? []]),
  );
}
