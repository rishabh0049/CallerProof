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
import { connectMcp, memoryTarget } from './memory/mcp.js';
import { MekoMemory } from './memory/meko.js';
import type { Memory, TraceStep } from './memory/memory.js';
import { type FindingTools, runCheck } from './pipeline/check.js';
import { runVerify } from './pipeline/verify.js';
import { groupChanges, plural } from './report/view.js';
import { CallerProofError, errorMessage } from './util/errors.js';
import { log } from './util/log.js';
import { redactDeep } from './util/redact.js';
import { oneLine, slug } from './util/sanitize.js';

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
  const { url, token } = memoryTarget(config.memory.url, env);
  const tools = await connectMcp(url, token);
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

const MAX_TRACED_CHANGES = 5;

export function traceSteps(run: Run): TraceStep[] {
  // A reason written in an unmerged change has not been reviewed by anyone yet.
  const reasonIs = run.library.workingCopy ? 'Reason proposed, not yet merged' : 'Reason';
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
    // What differed, so the decision can be followed without opening a report.
    for (const change of consumer.divergences.slice(0, MAX_TRACED_CHANGES)) {
      const { before, after } = describeChange(change);
      const what = `${describeCall(change.call, change.entry)}: ${before} before, ${after} after`;
      steps.push(
        change.accepted
          ? {
              step: `accepted ${consumer.name}`,
              detail: oneLine(`${what}. ${reasonIs}: ${change.accepted.reason}`, 400),
            }
          : { step: `change ${consumer.name}`, detail: oneLine(what, 400) },
      );
    }
    steps.push({ step: `verdict ${consumer.name}`, detail: consumer.verdict });
    return steps;
  });
}

async function remember(
  context: AppContext,
  run: Run,
  contracts: readonly Contract[],
  contractsRead = 0,
) {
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
        return true;
      } catch (error) {
        log.debug('remember', 'Memory write failed', { what, error: errorMessage(error) });
        run.warnings.push(`${memory.name}: could not save ${what}: ${errorMessage(error)}`);
        return false;
      }
    };
    let contractsShared = 0;
    for (const contract of contracts) {
      const what = `the contract of ${contract.consumer}`;
      await attempt(what, async () => {
        if (await memory.publishContract(contract)) contractsShared++;
      });
    }
    let factsShared = 0;
    await attempt('the findings', async () => {
      factsShared = await memory.publishFacts(run.library.name, provenFacts(run), run.id);
    });
    run.memory = {
      name: memory.name,
      contractsRead,
      contractsShared,
      factsShared,
      decisionTraced: await attempt('the decision trace', () =>
        memory.recordTrace(run, traceSteps(run)),
      ),
    };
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
  stats?: { shared: number; unreadable?: string[] },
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
  const unreadable: string[] = [];
  const stored = await context.ledger.listContracts(library, unreadable);
  for (const contract of stored.filter(usable)) {
    chosen.set(contract.consumer, [contract]);
  }
  const shared = context.memory ? await context.memory.listContracts(library, unreadable) : [];
  for (const consumer of unreadable) {
    warnings.push(`The record of ${oneLine(consumer, 80)} could not be read.`);
  }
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
  const local = await context.ledger.listContracts(library);
  if (stats) {
    const readable = new Set([...chosen.keys()].map(slug));
    stats.unreadable = unreadable.filter((consumer) => !readable.has(slug(consumer)));
    const from = new Set(shared);
    stats.shared = [...chosen.values()].flat().filter((contract) => from.has(contract)).length;
  }
  return mergeNames(
    [...chosen.entries()].sort(([a], [b]) => a.localeCompare(b)).flatMap(([, found]) => found),
    local,
  );
}

/**
 * `check` files a consumer under its configured name, `record` under its package
 * name. Both records are kept and replayed, under one name.
 */
function mergeNames(contracts: Contract[], local: readonly Contract[]): Contract[] {
  // Only this machine's records may rename: shared memory is writable by others.
  const configured = new Map<string, string | undefined>();
  for (const { package: name, consumer } of local) {
    if (!name || consumer === name) continue;
    // Two consumers that share a package name cannot be told apart, so neither wins.
    const taken = configured.has(name) && configured.get(name) !== consumer;
    configured.set(name, taken ? undefined : consumer);
  }
  return contracts.map((contract) => {
    const name = contract.consumer === contract.package && configured.get(contract.consumer);
    return name ? { ...contract, consumer: name } : contract;
  });
}

export async function verify(
  context: AppContext,
  options: RunOptions & { library: string; contracts?: readonly Contract[] },
): Promise<Run> {
  const warnings: string[] = [];
  const stats: { shared: number; unreadable?: string[] } = { shared: 0 };
  // Failing to read shared contracts must fail the run, not quietly check fewer.
  const contracts = await gatherContracts(
    context,
    options.library,
    options.contracts,
    warnings,
    stats,
  );
  if (stats.unreadable?.length) {
    throw new CallerProofError(
      `Cannot verify: nothing readable for ${oneLine(stats.unreadable.join(', '), 200)}.`,
      { hint: 'Record that consumer again, or remove its entry from the datapack.' },
    );
  }
  const run = await runVerify({
    ...options,
    config: context.config,
    baseDir: context.baseDir,
    contracts,
    accepted: await loadAccepted(context.baseDir),
    onProgress: context.onProgress,
    onFindings: insights(context),
  });
  run.warnings.push(...warnings);
  const report = redactDeep(run);
  await remember(context, report, [], stats.shared);
  return report;
}
