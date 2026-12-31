/**
 * `callerproof verify`: replay what consumers published against a change. No consumer
 * source, install or test run is needed, so it takes seconds.
 */

import { randomUUID } from 'node:crypto';
import type { Config } from '../config/config.js';
import type { Accepted } from '../domain/accept.js';
import { plural } from '../domain/summary.js';
import { diffSurface } from '../domain/surface.js';
import type { ConsumerResult, Contract, Divergence, Run } from '../domain/types.js';
import { judge, runVerdict } from '../domain/verdict.js';
import { CallerProofError } from '../util/errors.js';
import { VERSION } from '../version.js';
import { type FindingTools, prepareVersions } from './check.js';
import { diffBehaviour } from './diff.js';
import { readSurface } from './library.js';
import { createProbe } from './probe.js';
import { openSession } from './session.js';

export interface VerifyOptions {
  config: Config;
  baseDir: string;
  libraryDir?: string | undefined;
  baseline?: string | undefined;
  candidate?: string | undefined;
  contracts: readonly Contract[];
  accepted?: readonly Accepted[];
  unsafeHost?: boolean;
  keepWorkspace?: boolean;
  onProgress?: (message: string) => void;
  onFindings?: (run: Run, tools: FindingTools) => Promise<void>;
}

export async function runVerify(options: VerifyOptions): Promise<Run> {
  const { config } = options;
  const started = Date.now();
  const progress = options.onProgress ?? (() => {});
  const session = await openSession({
    sandbox: config.sandbox,
    unsafeHost: options.unsafeHost ?? false,
    keepWorkspace: options.keepWorkspace ?? false,
  });
  try {
    const versions = await prepareVersions(session, options);
    const contracts = options.contracts.filter((contract) => contract.library === versions.name);
    if (contracts.length === 0) {
      throw new CallerProofError(`No recorded usage of ${versions.name} to verify against.`, {
        hint: 'Consumers record it with "callerproof record" and share it through memory.provider "meko" or with a file you pass as --contract. "callerproof check" saves it too.',
      });
    }
    const results: ConsumerResult[] = [];
    // A consumer may have both a local and a shared record; each is replayed.
    const byConsumer = new Map<string, Contract[]>();
    for (const contract of contracts) {
      byConsumer.set(contract.consumer, [...(byConsumer.get(contract.consumer) ?? []), contract]);
    }
    for (const [consumer, records] of byConsumer) {
      const startedOne = Date.now();
      const divergences = new Map<string, Divergence>();
      const exports: Record<string, number> = {};
      const totals = { recorded: 0, replayed: 0, unreproducible: 0, unchecked: 0 };
      for (const contract of records) {
        progress(`${consumer}: replaying ${plural(contract.calls.length, 'call')}`);
        const diff = await diffBehaviour({
          session,
          consumer,
          records: contract.calls,
          baseline: versions.baseline,
          candidate: versions.candidate,
          strict: contract.libraryVersion === versions.baseline.version,
          accepted: options.accepted,
        });
        for (const divergence of diff.divergences) divergences.set(divergence.id, divergence);
        totals.recorded += contract.calls.length;
        totals.replayed += diff.replayed;
        totals.unreproducible += diff.unreproducible;
        totals.unchecked += diff.unchecked;
        for (const call of contract.calls) {
          const name = call.path.join('.') || '(default)';
          exports[name] = (exports[name] ?? 0) + 1;
        }
      }
      const capture = { status: 'ok' as const, ...totals, skipped: {}, exports };
      const found = [...divergences.values()];
      results.push({
        name: consumer,
        ...judge({ capture, divergences: found }),
        capture,
        divergences: found,
        durationMs: Date.now() - startedOne,
      });
    }
    const run: Run = {
      schema: 'callerproof.run/v1',
      id: randomUUID(),
      createdAt: new Date().toISOString(),
      durationMs: Date.now() - started,
      tool: { name: 'callerproof', version: VERSION },
      library: {
        name: versions.name,
        baseline: versions.baseline.version,
        candidate: versions.candidate.version,
        workingCopy: versions.workingCopy,
      },
      mode: 'verify',
      verdict: runVerdict(results.map((result) => result.verdict)),
      consumers: results,
      surface: diffSurface(
        versions.name,
        await readSurface(session, versions.baseline),
        await readSurface(session, versions.candidate),
        contracts.map((contract) => ({ consumer: contract.consumer, records: contract.calls })),
      ),
      explanations: [],
      warnings: [],
    };
    await options.onFindings?.(run, {
      probe: createProbe(session, versions.baseline, versions.candidate),
      sources: new Map(),
    });
    return run;
  } finally {
    await session.close();
  }
}
