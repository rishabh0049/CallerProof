/** `callerproof check`: test every configured consumer against the change. */

import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { assertPackageName, type Config, type ConsumerConfig } from '../config/config.js';
import type { Accepted } from '../domain/accept.js';
import { plural } from '../domain/summary.js';
import { diffSurface } from '../domain/surface.js';
import { compareRuns, needsConfirmation } from '../domain/test-compare.js';
import type {
  CallRecord,
  ConsumerResult,
  Contract,
  Divergence,
  Run,
  TestRun,
} from '../domain/types.js';
import { judge, runVerdict } from '../domain/verdict.js';
import { runTests } from '../runner/run-tests.js';
import { CallerProofError, errorMessage } from '../util/errors.js';
import { log } from '../util/log.js';
import { redact } from '../util/redact.js';
import { cloneTree, readUntrusted, removeTree } from '../util/safefs.js';
import { clean, slug } from '../util/sanitize.js';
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

  // Packing never runs lifecycle scripts, so a build that lives in one is run here.
  const buildFor = async (dir: string): Promise<string[] | undefined> => {
    if (config.library.build) return config.library.build;
    const scripts = (await readPackageJson(dir))?.scripts ?? {};
    const script = ['prepare', 'prepack'].find((item) =>
      /\b(tsc|tsup|rollup|esbuild|babel|unbuild|vite|swc|webpack|build)\b/.test(
        scripts[item] ?? '',
      ),
    );
    return script ? ['npm', 'run', script] : undefined;
  };

  const pack = async (spec: string | undefined, label: string): Promise<string> => {
    if (spec === undefined) {
      return packDirectory(session, { dir: libraryDir, build: await buildFor(libraryDir), label });
    }
    if (spec.startsWith('npm:')) {
      return packFromRegistry(session, { name, spec: spec.slice(4), label });
    }
    if (spec.startsWith('path:')) {
      const dir = path.resolve(baseDir, spec.slice(5));
      return packDirectory(session, { dir, build: await buildFor(dir), label });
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
  /** From its package.json, which is what `callerproof record` calls it. */
  packageName?: string | undefined;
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

/** An npm script that is not there, or npm's placeholder, means there is nothing to run. */
export function missingTests(
  command: readonly string[],
  scripts: Record<string, string>,
): string | undefined {
  const own = command.includes('--') ? command.slice(0, command.indexOf('--')) : command;
  // A flag may point npm at another package's scripts, so make no claim then.
  if (own.some((part) => part.startsWith('-'))) return undefined;
  const [tool, verb, name] = own;
  const script = verb === 'test' || verb === 't' ? 'test' : verb === 'run' ? name : undefined;
  if (tool !== 'npm' || !script) return undefined;
  const body = scripts[script];
  if (body === undefined) return `it has no "${script}" script; set "test" for this consumer`;
  if (body.includes('no test specified')) {
    return `its "${script}" script is npm's placeholder, so there are no tests to run`;
  }
  return undefined;
}

/**
 * Run the consumer's build, if it has one, on both trees. Returns nothing when
 * both succeed; the output when only the change breaks it; otherwise why nothing
 * can be said.
 */
async function buildConsumer(
  session: Session,
  consumer: ConsumerConfig,
  trees: { current: string; changed: string; version: string },
): Promise<{ reason: string } | { output: string } | undefined> {
  const command = consumer.build;
  if (!command) return undefined;
  const build = (workspace: string) =>
    session.sandbox.run({
      workspace,
      command,
      network: false,
      env: consumer.env,
      timeoutMs: session.timeoutMs,
    });

  if ((await build(trees.current)).code !== 0) {
    return { reason: `its build fails with ${trees.version}` };
  }
  const first = await build(trees.changed);
  if (first.code === 0) return undefined;
  if (first.timedOut) return { reason: 'its build fails with the new version' };
  // Once is not proof: it must fail a second time.
  const again = await build(trees.changed);
  if (again.code === 0 || again.timedOut) {
    return { reason: 'its build fails only some of the time with the new version' };
  }
  return { output: clean(`${first.stdout}\n${first.stderr}`) };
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

  /** It built with the current release and does not with the change. */
  const buildBroken = (output: string): ConsumerOutcome => {
    const outcome = inconclusive('');
    outcome.result.verdict = 'broken';
    outcome.result.reasons = ['its build fails only with the new version'];
    outcome.result.capture.reason = 'the build fails';
    outcome.result.tests = {
      ran: true,
      format: 'exit-code',
      total: 0,
      newlyFailing: ['(build)'],
      flaky: [],
      alreadyFailing: [],
      output: redact(output).slice(-4000),
    };
    return outcome;
  };

  try {
    step('installing');
    const source = path.join(workdir, 'source');
    await mkdir(source, { recursive: true });
    await fetchSource(session, consumer, options.baseDir, source);
    await installConsumer(session, source);
    const manifest = await readPackageJson(source);
    const scripts = manifest?.scripts ?? {};
    const untestable = missingTests(consumer.test, scripts);
    if (untestable) return inconclusive(untestable);
    const copies = await findPackageCopies(source, name);
    if (copies.length === 0) {
      return inconclusive(
        `it does not install ${name} (a dependency on a directory outside it is not supported: use a version or a tarball)`,
      );
    }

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
        withDependencies: dependenciesDiffer(installed, harness.pkg),
      });
    }
    // Built after the swap: a bundling or type-checking build reads the library.
    const failed = await buildConsumer(session, consumer, {
      current: source,
      changed: next,
      version: baseline.version,
    });
    if (failed) {
      return 'output' in failed ? buildBroken(failed.output) : inconclusive(failed.reason);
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
    const compared = compareRuns(before, after);
    const tests = compared.summary;
    const had = String(installed?.version ?? '');
    const failure =
      compared.failure === 'its tests already fail with the current version' &&
      had !== baseline.version
        ? `its tests fail before your change, with ${name}@${baseline.version} (it has ${had} installed). That may be the version, or something the sandbox leaves out, such as .env files and the network`
        : compared.failure;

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
      env: consumer.env,
    });
    const capture = {
      ...captured.summary,
      replayed: diff.replayed,
      unreproducible: diff.unreproducible,
      unchecked: diff.unchecked,
    };
    return {
      packageName: typeof manifest?.name === 'string' ? manifest.name.slice(0, 214) : undefined,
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
      verdict: runVerdict(results.map((result) => result.verdict)),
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
      .map(({ result, reproducible, packageName }) => ({
        schema: 'callerproof.contract/v1',
        library: versions.name,
        libraryVersion: versions.baseline.version,
        consumer: result.name,
        ...(packageName ? { package: packageName } : {}),
        recordedAt: createdAt,
        calls: reproducible,
      }));
    return { run, contracts };
  } finally {
    await session.close();
  }
}
