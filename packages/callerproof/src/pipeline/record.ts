/**
 * `callerproof record`: run in a consumer's repository to write down how it uses a
 * dependency. Only calls and results are stored, never source code, so the file
 * can be handed to the library's maintainers.
 */

import { lstat, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { assertPackageName, type Config } from '../config/config.js';
import { fingerprint } from '../domain/compare.js';
import { historyOf } from '../domain/records.js';
import type { CaptureSummary, Contract } from '../domain/types.js';
import { runTests } from '../runner/run-tests.js';
import { CallerProofError } from '../util/errors.js';
import { cloneTree, copySource } from '../util/safefs.js';
import { slug } from '../util/sanitize.js';
import { readPackageJson } from '../workspace/entries.js';
import { findPackageCopies } from '../workspace/tree.js';
import { captureUsage } from './capture.js';
import { installConsumer } from './consumer.js';
import { createHarness, packDirectory } from './library.js';
import { replay } from './replay.js';
import { openSession } from './session.js';

export interface RecordOptions {
  consumerDir: string;
  library: string;
  consumerName?: string | undefined;
  test: string[];
  sandbox: Config['sandbox'];
  revision?: string | undefined;
  unsafeHost?: boolean;
  keepWorkspace?: boolean;
  onProgress?: (message: string) => void;
}

export async function runRecord(
  options: RecordOptions,
): Promise<{ contract: Contract; summary: CaptureSummary }> {
  const library = assertPackageName(options.library);
  const progress = options.onProgress ?? (() => {});
  const session = await openSession({
    sandbox: options.sandbox,
    unsafeHost: options.unsafeHost ?? false,
    keepWorkspace: options.keepWorkspace ?? false,
  });
  try {
    const workdir = path.join(session.root, 'record-consumer');
    const source = path.join(workdir, 'source');
    await mkdir(source, { recursive: true });
    await copySource(options.consumerDir, source);
    const pkg = await readPackageJson(source);
    progress('Installing');
    await installConsumer(session, source);
    const copies = await findPackageCopies(source, library);
    const first = copies[0];
    if (!first) throw new CallerProofError(`This project does not install ${library}`);

    // Replay against exactly the files the tests are about to use.
    const installed = path.join(source, first);
    if (!(await lstat(installed)).isDirectory()) {
      throw new CallerProofError(
        `${library} is linked, not installed; record needs an installed copy`,
      );
    }
    const tarball = await packDirectory(session, { dir: installed, label: 'installed' });
    const harness = await createHarness(session, { tarball, name: library, label: 'installed' });

    progress(`Testing with ${library}@${harness.version}`);
    const tree = path.join(workdir, 'baseline');
    await cloneTree(source, tree);
    const consumer = { test: options.test, report: 'auto' as const, env: {} };
    const scripts = pkg?.scripts ?? {};
    const baseline = await runTests({
      sandbox: session.sandbox,
      root: tree,
      command: consumer.test,
      scripts,
      format: consumer.report,
      env: consumer.env,
      timeoutMs: session.timeoutMs,
    });
    progress('Recording');
    const captured = await captureUsage({
      session,
      pristine: source,
      workdir,
      library,
      consumer,
      scripts,
      baselineRuns: [baseline],
    });
    if (captured.summary.status !== 'ok') {
      const why =
        captured.summary.status === 'not_exercised'
          ? `the tests never load ${library}`
          : captured.summary.reason;
      throw new CallerProofError(`Nothing was recorded: ${why}`);
    }
    const first_ = await replay(session, harness, captured.records);
    const second = await replay(session, harness, captured.records);
    const faithful = captured.records.filter((record) => {
      const a = first_.results.get(record.id);
      const b = second.results.get(record.id);
      return (
        a && b && fingerprint(a) === fingerprint(record) && fingerprint(b) === fingerprint(record)
      );
    });
    // A call is no use without what it was made on, reproducible or not.
    const needed = new Set(
      faithful.flatMap((record) => [
        record.id,
        ...historyOf(record, captured.records).map((item) => item.id),
      ]),
    );
    const calls = captured.records.filter((record) => needed.has(record.id));
    const name = options.consumerName ?? pkg?.name ?? slug(path.basename(options.consumerDir));
    return {
      contract: {
        schema: 'callerproof.contract/v1',
        library,
        libraryVersion: harness.version,
        consumer: name.slice(0, 100),
        ...(typeof pkg?.name === 'string' ? { package: pkg.name.slice(0, 214) } : {}),
        ...(options.revision ? { revision: options.revision.slice(0, 100) } : {}),
        recordedAt: new Date().toISOString(),
        calls,
      },
      summary: {
        ...captured.summary,
        replayed: faithful.length,
        unreproducible: captured.records.length - faithful.length,
      },
    };
  } finally {
    await session.close();
  }
}
