/**
 * The use cases, shared by the CLI and the MCP server: run a check or a
 * verification, then explain, remember and record the outcome.
 *
 * Verdicts come from execution only. Memory and the model are optional and
 * their failures are reported as warnings, never turned into a different result.
 */

import path from 'node:path';
import type { Config } from './config/config.js';
import { loadAccepted } from './domain/accept.js';
import { describeCall, describeChange } from './domain/format.js';
import { contentKey, historyOf } from './domain/records.js';
import type { Contract, Run } from './domain/types.js';
import { investigate } from './investigator/investigate.js';
import { createModelClient } from './investigator/model.js';
import { FileLedger } from './ledger/file.js';
import type { Ledger } from './ledger/ledger.js';
import { PostgresLedger } from './ledger/postgres.js';
import { connectMcp } from './memory/mcp.js';
import { MekoMemory } from './memory/meko.js';
import type { Memory, TraceStep } from './memory/memory.js';
import { type FindingTools, runCheck } from './pipeline/check.js';
import { runVerify } from './pipeline/verify.js';
import { groupChanges, plural } from './report/view.js';
import { CallerProofError, errorMessage } from './util/errors.js';
import { log } from './util/log.js';
import { redactDeep } from './util/redact.js';
import { oneLine } from './util/sanitize.js';

export function openLedger(
  config: Config,
  baseDir: string,
  env: NodeJS.ProcessEnv = process.env,
): Ledger {
  if (config.ledger.kind === 'file') {
    return new FileLedger(path.resolve(baseDir, config.ledger.dir));
  }
  const url = env.DATABASE_URL?.trim();
  if (!url) throw new CallerProofError('The postgres ledger needs DATABASE_URL to be set.');
  return new PostgresLedger(url);
}

export async function openMemory(
  config: Config,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Memory | undefined> {
  if (config.memory.provider === 'none') return undefined;
  const tools = await connectMcp(config.memory.url, env.MEKO_API_KEY?.trim() || undefined);
  return new MekoMemory(tools, config.memory.datapack);
}

export interface AppContext {
  config: Config;
  baseDir: string;
  ledger: Ledger;
  memory?: Memory | undefined;
  /** Why shared memory is unavailable, to be shown with the result. */
  memoryWarning?: string | undefined;
  env?: NodeJS.ProcessEnv;
  onProgress?: (message: string) => void;
}

export interface RunOptions {
  libraryDir?: string | undefined;
  baseline?: string | undefined;
  candidate?: string | undefined;
  unsafeHost?: boolean;
  keepWorkspace?: boolean;
}

function insights(context: AppContext) {
  return async (run: Run, { probe, sources }: FindingTools) => {
    const { config, memory, env } = context;
    try {
      const model = await createModelClient(config.investigator, env);
      if (!model && !memory) return;
      if (groupChanges(run).length === 0) return;
      context.onProgress?.('Explaining the changes');
      const found = await investigate({
        run,
        model,
        memory,
        probe,
        sources,
        maxCalls: config.investigator.maxCalls,
      });
      run.explanations = found.explanations;
      run.warnings.push(...found.warnings);
    } catch (error) {
      run.warnings.push(`Changes were not explained: ${errorMessage(error)}`);
    }
  };
}

/** Sentences worth remembering: only changes a reproduction has confirmed. */
export function provenFacts(run: Run): string[] {
  const { name, baseline, candidate } = run.library;
  return groupChanges(run).flatMap((group) => {
    const proven = group.calls.find((call) => call.repro?.proven);
    if (!proven) return [];
    const change = describeChange(proven);
    return [
      `${name} ${baseline} → ${run.library.workingCopy ? `an unreleased change after ${candidate}` : candidate}: ` +
        `${group.export} ${group.label}. ${describeCall(proven.call, group.entry)} ` +
        `${change.before} before and ${change.after} after. ` +
        `Observed in ${group.consumers.join(', ')}. Confirmed by running both versions.`,
    ];
  });
}

export function traceSteps(run: Run): TraceStep[] {
  return run.consumers.flatMap((consumer) => {
    const steps: TraceStep[] = [];
    if (consumer.tests) {
      steps.push({
        step: `test ${consumer.name}`,
        detail: `${consumer.tests.newlyFailing.length} of ${consumer.tests.total} newly failing`,
      });
    }
    steps.push({
      step: `replay ${consumer.name}`,
      detail: `${plural(consumer.capture.replayed, 'call')} reproduced, ${plural(consumer.divergences.length, 'difference')}`,
    });
    steps.push({ step: `verdict ${consumer.name}`, detail: consumer.verdict });
    return steps;
  });
}

async function remember(context: AppContext, run: Run, contracts: readonly Contract[]) {
  const { memory, ledger } = context;
  // The result is already computed. Failing to store it must not lose it.
  const keep = async (what: string, work: () => Promise<void>) => {
    try {
      await work();
    } catch (error) {
      log.debug('remember', 'Ledger write failed', { what, error: errorMessage(error) });
      run.warnings.push(`Could not save ${what}: ${errorMessage(error)}`);
    }
  };
  for (const contract of contracts) {
    await keep(`the contract of ${contract.consumer}`, () => ledger.saveContract(contract));
  }
  if (memory) {
    context.onProgress?.(`Saving to ${memory.name}`);
    const attempt = async (what: string, work: () => Promise<void>) => {
      try {
        await work();
      } catch (error) {
        log.debug('remember', 'Memory write failed', { what, error: errorMessage(error) });
        run.warnings.push(`${memory.name}: could not save ${what}: ${errorMessage(error)}`);
      }
    };
    for (const contract of contracts) {
      await attempt(`the contract of ${contract.consumer}`, () => memory.publishContract(contract));
    }
    await attempt('the findings', () =>
      memory.publishFacts(run.library.name, provenFacts(run), run.id),
    );
    await attempt('the decision trace', () => memory.recordTrace(run, traceSteps(run)));
  }
  await keep('this run', () => ledger.saveRun(run));
}

export async function check(
  context: AppContext,
  options: RunOptions & { only?: string[] | undefined } = {},
): Promise<Run> {
  const { run, contracts } = await runCheck({
    ...options,
    config: context.config,
    baseDir: context.baseDir,
    accepted: await loadAccepted(context.baseDir),
    onProgress: context.onProgress,
    onFindings: insights(context),
  });
  if (context.memoryWarning) run.warnings.push(context.memoryWarning);
  // Test names, errors and results are third-party text that will be published.
  const report = redactDeep(run);
  await remember(context, report, contracts);
  return report;
}

/** A clock this far ahead is not believed. */
const CLOCK_SKEW_MS = 10 * 60_000;

/**
 * The contracts to check, grouped by consumer. One handed over explicitly stands
 * alone. A newer shared one replaces the local one only if it covers all its calls.
 */
export async function gatherContracts(
  context: Pick<AppContext, 'ledger' | 'memory'>,
  library: string,
  extra: readonly Contract[] = [],
  warnings: string[] = [],
): Promise<Contract[]> {
  const latest = Date.now() + CLOCK_SKEW_MS;
  const usable = (contract: Contract) =>
    contract.library === library &&
    contract.calls.length > 0 &&
    Date.parse(contract.recordedAt) <= latest;
  const newer = (a: Contract, b: Contract) => Date.parse(a.recordedAt) >= Date.parse(b.recordedAt);

  // Each call with what it depends on, so that it can be compared across records.
  const keys = ({ libraryVersion, calls }: Contract) =>
    calls.map((call) => contentKey({ libraryVersion, calls: [...historyOf(call, calls), call] }));

  const chosen = new Map<string, Contract[]>();
  for (const contract of (await context.ledger.listContracts(library)).filter(usable)) {
    chosen.set(contract.consumer, [contract]);
  }
  const shared = context.memory ? await context.memory.listContracts(library) : [];
  for (const contract of shared.filter(usable)) {
    const local = chosen.get(contract.consumer)?.[0];
    if (!local) {
      chosen.set(contract.consumer, [contract]);
      continue;
    }
    if (!newer(contract, local)) continue;
    const offered = new Set(keys(contract));
    if (keys(local).every((key) => offered.has(key))) {
      chosen.set(contract.consumer, [contract]);
      continue;
    }
    // Shared memory is writable by others: it may add calls, never take any away.
    warnings.push(
      `The shared record of ${oneLine(contract.consumer, 80)} lacks calls in the local one; both are used.`,
    );
    chosen.set(contract.consumer, [local, contract]);
  }
  for (const contract of extra.filter((item) => item.library === library)) {
    chosen.set(contract.consumer, [contract]);
  }
  return [...chosen.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .flatMap(([, contracts]) => contracts);
}

export async function verify(
  context: AppContext,
  options: RunOptions & { library: string; contracts?: readonly Contract[] },
): Promise<Run> {
  const warnings: string[] = [];
  const run = await runVerify({
    ...options,
    config: context.config,
    baseDir: context.baseDir,
    // Failing to read shared contracts must fail the run, not quietly check fewer.
    contracts: await gatherContracts(context, options.library, options.contracts, warnings),
    accepted: await loadAccepted(context.baseDir),
    onProgress: context.onProgress,
    onFindings: insights(context),
  });
  run.warnings.push(...warnings);
  const report = redactDeep(run);
  await remember(context, report, []);
  return report;
}
