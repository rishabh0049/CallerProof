/** `callerproof check`: test every configured consumer against the change. */

import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { assertPackageName, type Config, type ConsumerConfig } from '../config/config.js';
import type { Accepted } from '../domain/accept.js';
import { diffSurface } from '../domain/surface.js';
import { compareRuns, needsConfirmation } from '../domain/test-compare.js';
import type { CallRecord, ConsumerResult, Contract, Divergence, Run } from '../domain/types.js';
import { judge, worstVerdict } from '../domain/verdict.js';
import { plural } from '../report/view.js';
import { runTests, type TestRun } from '../runner/run-tests.js';
import { CallerProofError, errorMessage } from '../util/errors.js';
import { log } from '../util/log.js';
import { cloneTree, readUntrusted, removeTree } from '../util/safefs.js';
import { slug } from '../util/sanitize.js';
import { VERSION } from '../version.js';
import { readPackageJson } from '../workspace/entries.js';
import {
  copiesToSwap,
  dependenciesDiffer,
  findPackageCopies,
  swapLibrary,
} from '../workspace/tree.js';
import { captureUsage } from './capture.js';
import { fetchSource, installConsumer } from './consumer.js';
import { diffBehaviour } from './diff.js';
import {
  createHarness,
  type Harness,
  packDirectory,
  packFromRegistry,
  readSurface,
} from './library.js';
import { createProbe, type Probe } from './probe.js';
import { openSession, type Session } from './session.js';

export interface CheckOptions {
  config: Config;
  /** Directory the config file's relative paths are resolved from. */
  baseDir: string;
  libraryDir?: string | undefined;
  baseline?: string | undefined;
  candidate?: string | undefined;
  only?: string[] | undefined;
  accepted?: readonly Accepted[];
  unsafeHost?: boolean;
  keepWorkspace?: boolean;
  onProgress?: (message: string) => void;
  /** Runs while both versions are still installed, so inputs can be probed. */
  onFindings?: (run: Run, tools: FindingTools) => Promise<void>;
}

export interface FindingTools {
  probe: Probe;
  /** Consumer code around each call site, keyed by divergence id. */
  sources: ReadonlyMap<string, string>;
}

export interface CheckResult {
  run: Run;
  contracts: Contract[];
}

export interface Versions {
  name: string;
  baseline: Harness;
  candidate: Harness;
  workingCopy: boolean;
}

type VersionOptions = Pick<
  CheckOptions,
  'config' | 'baseDir' | 'libraryDir' | 'baseline' | 'candidate' | 'onProgress'
>;

/** Pack and install both versions of the library. */
export async function prepareVersions(
  session: Session,
  options: VersionOptions,
): Promise<Versions> {
  const { config, baseDir } = options;
  const progress = options.onProgress ?? (() => {});
  const libraryDir = path.resolve(baseDir, options.libraryDir ?? config.library.path);
  const baselineSpec = options.baseline ?? config.library.baseline;
  const candidateSpec = options.candidate ?? config.library.candidate;
  const found = config.library.name ?? (await readPackageJson(libraryDir))?.name;
  if (!found) {
    throw new CallerProofError(`No package.json with a "name" in ${libraryDir}`, {
      hint: 'Run from the library directory, or set "library.name" in the config.',
    });
  }
  const name = assertPackageName(found);

  const pack = (spec: string | undefined, label: string): Promise<string> => {
    if (spec === undefined) {
      return packDirectory(session, { dir: libraryDir, build: config.library.build, label });
    }
    if (spec.startsWith('npm:')) {
      return packFromRegistry(session, { name, spec: spec.slice(4), label });
    }
    if (spec.startsWith('path:')) {
      const dir = path.resolve(baseDir, spec.slice(5));
      return packDirectory(session, { dir, build: config.library.build, label });
    }
    throw new CallerProofError(
      `Unknown version "${spec}". Use "npm:<version>" or "path:<directory>".`,
    );
  };

  progress(candidateSpec ? `Fetching ${name} (${candidateSpec})` : `Packing ${name} (your change)`);
  const candidateTarball = await pack(candidateSpec, 'candidate');
  progress(`Fetching the baseline (${baselineSpec})`);
  const baselineTarball = await pack(baselineSpec, 'baseline');
  const baseline = await createHarness(session, {
    tarball: baselineTarball,
    name,
    label: 'baseline',
  });
  const candidate = await createHarness(session, {
    tarball: candidateTarball,
    name,
    label: 'candidate',
  });
  return { name, baseline, candidate, workingCopy: candidateSpec === undefined };
}

async function inParallel<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

interface ConsumerOutcome {
  result: ConsumerResult;
  /** Every call seen, which shows what the consumer depends on. */
  records: CallRecord[];
  /** The subset that replays reliably, which is worth publishing. */
  reproducible: CallRecord[];
  sources: Map<string, string>;
}

/** A few lines around each place a changed call was made from. */
async function callSites(
  root: string,
  divergences: readonly Divergence[],
): Promise<Map<string, string>> {
  const sources = new Map<string, string>();
  for (const divergence of divergences.slice(0, 20)) {
    const at = divergence.at?.match(/^(.+):(\d+)$/);
    if (!at) continue;
    const text = await readUntrusted(root, at[1] as string, { maxBytes: 512 * 1024 });
    const line = Number(at[2]);
    if (text)
      sources.set(
        divergence.id,
        text
          .split('\n')
          .slice(Math.max(0, line - 6), line + 3)
          .join('\n'),
      );
  }
  return sources;
}

async function checkConsumer(
  session: Session,
  consumer: ConsumerConfig,
  versions: Versions,
  options: CheckOptions,
  workdir: string,
): Promise<ConsumerOutcome> {
  const started = Date.now();
  const { name, baseline, candidate } = versions;
  const progress = options.onProgress ?? (() => {});
  const step = (message: string) => progress(`${consumer.name}: ${message}`);
  const inconclusive = (reason: string): ConsumerOutcome => ({
    records: [],
    reproducible: [],
    sources: new Map(),
    result: {
      name: consumer.name,
      verdict: 'inconclusive',
      reasons: [reason],
      capture: {
        status: 'disabled',
        reason,
        recorded: 0,
        replayed: 0,
        unreproducible: 0,
        skipped: {},
        exports: {},
      },
      divergences: [],
      durationMs: Date.now() - started,
    },
  });

  try {
    step('installing');
    const source = path.join(workdir, 'source');
    await mkdir(source, { recursive: true });
    await fetchSource(session, consumer, options.baseDir, source);
    await installConsumer(session, source);
    const scripts = (await readPackageJson(source))?.scripts ?? {};
    const copies = await findPackageCopies(source, name);
    if (copies.length === 0) return inconclusive(`it does not install ${name}`);

    // Two trees that differ only in the library's files.
    const installed = await readPackageJson(path.join(source, copies[0] as string));
    const next = path.join(workdir, 'candidate');
    await cloneTree(source, next);
    const reached = await copiesToSwap(source, copies);
    for (const [root, harness] of [
      [source, baseline],
      [next, candidate],
    ] as const) {
      await swapLibrary({
        root,
        copies: reached,
        harness: harness.dir,
        name,
        withDependencies: dependenciesDiffer(installed as never, harness.pkg as never),
      });
    }
    // Built after the swap: a bundling or type-checking build reads the library.
    if (consumer.build) {
      for (const [root, version] of [
        [source, baseline.version],
        [next, 'the new version'],
      ] as const) {
        const build = await session.sandbox.run({
          workspace: root,
          command: consumer.build,
          network: false,
          env: consumer.env,
          timeoutMs: session.timeoutMs,
        });
        if (build.code !== 0) return inconclusive(`its build fails with ${version}`);
      }
    }

    const test = async (pristine: string, label: string): Promise<TestRun> => {
      const tree = path.join(workdir, label);
      await cloneTree(pristine, tree);
      try {
        return await runTests({
          sandbox: session.sandbox,
          root: tree,
          command: consumer.test,
          scripts,
          format: consumer.report,
          env: consumer.env,
          timeoutMs: session.timeoutMs,
        });
      } finally {
        await removeTree(workdir, tree);
      }
    };

    step(`testing against ${baseline.version}`);
    const before: TestRun[] = [];
    for (let i = 0; i < options.config.runs.baseline; i++) {
      before.push(await test(source, `baseline-${i}`));
    }
    step('testing against your change');
    const after = [await test(next, 'run-candidate')];
    if (needsConfirmation(before, after[0] as TestRun)) {
      step('confirming the failure');
      after.push(await test(next, 'run-confirm'));
    }
    const { summary: tests, failure } = compareRuns(before, after);

    step('recording how it uses the library');
    const captured = await captureUsage({
      session,
      pristine: source,
      workdir,
      library: name,
      consumer,
      scripts,
      baselineRuns: before,
    });

    if (captured.records.length) {
      step(`replaying ${plural(captured.records.length, 'recorded call')}`);
    }
    const diff = await diffBehaviour({
      session,
      consumer: consumer.name,
      records: captured.records,
      baseline,
      candidate,
      strict: true,
      accepted: options.accepted,
    });
    const capture = {
      ...captured.summary,
      replayed: diff.replayed,
      unreproducible: diff.unreproducible,
      unchecked: diff.unchecked,
    };
    return {
      records: captured.records,
      reproducible: diff.reproducible,
      sources: options.config.investigator.sendSource
        ? await callSites(source, diff.divergences)
        : new Map(),
      result: {
        name: consumer.name,
        ...judge({ tests, capture, divergences: diff.divergences, failure }),
        tests,
        capture,
        divergences: diff.divergences,
        durationMs: Date.now() - started,
      },
    };
  } catch (error) {
    log.debug('checkConsumer', 'Consumer could not be checked', {
      consumer: consumer.name,
      error: errorMessage(error),
    });
    return inconclusive(errorMessage(error));
  }
}

export async function runCheck(options: CheckOptions): Promise<CheckResult> {
  const { config } = options;
  const started = Date.now();
  const consumers = options.only?.length
    ? config.consumers.filter((consumer) => options.only?.includes(consumer.name))
    : config.consumers;
  const unknown = options.only?.filter((name) => !config.consumers.some((c) => c.name === name));
  if (unknown?.length) throw new CallerProofError(`Unknown consumer: ${unknown.join(', ')}`);
  if (consumers.length === 0) {
    throw new CallerProofError('No consumers to check.', {
      hint: 'List the projects that depend on your library under "consumers".',
    });
  }

  const session = await openSession({
    sandbox: config.sandbox,
    unsafeHost: options.unsafeHost ?? false,
    keepWorkspace: options.keepWorkspace ?? false,
  });
  try {
    const versions = await prepareVersions(session, options);
    const outcomes = await inParallel(consumers, config.runs.concurrency, async (consumer) =>
      checkConsumer(
        session,
        consumer,
        versions,
        options,
        path.join(session.root, `consumer-${consumers.indexOf(consumer)}-${slug(consumer.name)}`),
      ),
    );
    const surface = diffSurface(
      versions.name,
      await readSurface(session, versions.baseline),
      await readSurface(session, versions.candidate),
      outcomes.map(({ result, records }) => ({ consumer: result.name, records })),
    );
    const results = outcomes.map(({ result }) => result);
    const createdAt = new Date().toISOString();
    const run: Run = {
      schema: 'callerproof.run/v1',
      id: randomUUID(),
      createdAt,
      durationMs: Date.now() - started,
      tool: { name: 'callerproof', version: VERSION },
      library: {
        name: versions.name,
        baseline: versions.baseline.version,
        candidate: versions.candidate.version,
        workingCopy: versions.workingCopy,
      },
      mode: 'check',
      verdict: worstVerdict(results.map((result) => result.verdict)),
      consumers: results,
      surface,
      explanations: [],
      warnings: session.sandbox.kind === 'host' ? ['Run without a sandbox (--unsafe-host).'] : [],
    };
    await options.onFindings?.(run, {
      probe: createProbe(session, versions.baseline, versions.candidate),
      sources: new Map(outcomes.flatMap((outcome) => [...outcome.sources])),
    });
    const contracts: Contract[] = outcomes
      .filter(({ reproducible }) => reproducible.length > 0)
      .map(({ result, reproducible }) => ({
        schema: 'callerproof.contract/v1',
        library: versions.name,
        libraryVersion: versions.baseline.version,
        consumer: result.name,
        recordedAt: createdAt,
        calls: reproducible,
      }));
    return { run, contracts };
  } finally {
    await session.close();
  }
}
