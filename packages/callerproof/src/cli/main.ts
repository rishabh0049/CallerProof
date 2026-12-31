#!/usr/bin/env node
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Command, CommanderError } from 'commander';
import { check, gatherContracts, verify } from '../app.js';
import { jsonSchema } from '../config/config.js';
import { libraryName, load, withContext } from '../context.js';
import { ACCEPTED_FILE, updateAccepted } from '../domain/accept.js';
import { exportName } from '../domain/format.js';
import { plural } from '../domain/summary.js';
import type { Contract } from '../domain/types.js';
import type { FailOn } from '../domain/verdict.js';
import { readContract } from '../ledger/file.js';
import { runMcpServer } from '../mcp/server.js';
import { runRecord } from '../pipeline/record.js';
import { runCleanups } from '../util/cleanup.js';
import { CallerProofError, errorMessage } from '../util/errors.js';
import { log } from '../util/log.js';
import { redact } from '../util/redact.js';
import { clean, oneLine } from '../util/sanitize.js';
import { VERSION } from '../version.js';
import { doctor } from './doctor.js';
import { init } from './init.js';
import { emit, FORMATS, type Format, finish, parseChoice, render, useColor } from './output.js';

const FAIL_ON = ['broken', 'changed', 'never'] as const;
/** How far back `accept` looks for the id it is given. */
const ACCEPT_SEARCH = 30;

interface RunFlags {
  config?: string;
  library?: string;
  baseline?: string;
  candidate?: string;
  format: Format;
  output?: string;
  markdown?: string;
  json?: string;
  failOn: FailOn;
  allowInconclusive?: boolean;
  unsafeHost?: boolean;
  keepWorkspace?: boolean;
  quiet?: boolean;
}

const program = new Command()
  .name('callerproof')
  .description('Find out which consumers your library change breaks, before you merge it.')
  .version(VERSION)
  .exitOverride()
  .showHelpAfterError('(add --help for usage)');

function runCommand(name: string, description: string): Command {
  return program
    .command(name)
    .description(description)
    .option('-c, --config <file>', 'configuration file (default: callerproof.config.json)')
    .option('--library <dir>', 'library working copy')
    .option('--baseline <spec>', 'version to compare against, "npm:<version>" or "path:<dir>"')
    .option('--candidate <spec>', 'compare a release instead of the working copy')
    .option(
      '-f, --format <format>',
      'terminal, json or markdown',
      parseChoice(FORMATS, '--format'),
      'terminal',
    )
    .option('-o, --output <file>', 'write the report to a file instead of printing it')
    .option('--markdown <file>', 'also write a pull request comment')
    .option('--json <file>', 'also write the full result')
    .option(
      '--fail-on <level>',
      'exit 1 on "broken" tests, any "changed" behaviour, or "never"',
      parseChoice(FAIL_ON, '--fail-on'),
      'changed',
    )
    .option('--allow-inconclusive', 'do not fail when a consumer could not be verified')
    .option('--unsafe-host', 'run third-party code with no sandbox (trusted code only)')
    .option('--keep-workspace', 'keep the temporary directory for debugging')
    .option('-q, --quiet', 'no progress messages');
}

const runOptions = (flags: RunFlags) => ({
  libraryDir: flags.library ? path.resolve(flags.library) : undefined,
  baseline: flags.baseline,
  candidate: flags.candidate,
  unsafeHost: flags.unsafeHost ?? false,
  keepWorkspace: flags.keepWorkspace ?? false,
});

runCommand('check', 'run every consumer against your change')
  .option('--consumer <name...>', 'only these consumers')
  .action(async (flags: RunFlags & { consumer?: string[] }) => {
    const loaded = await load(flags.config, true);
    await withContext(loaded, { ...flags, memory: 'optional' }, async (context) => {
      const run = await check(context, { ...runOptions(flags), only: flags.consumer });
      await emit(run, flags);
      finish(run, flags.failOn, flags.allowInconclusive ?? false);
    });
  });

runCommand('verify', 'replay recorded consumer usage against your change, in seconds')
  .option('--contract <file...>', 'contract files made by "callerproof record"')
  .action(async (flags: RunFlags & { contract?: string[] }) => {
    const loaded = await load(flags.config, false);
    const contracts: Contract[] = [];
    for (const file of flags.contract ?? []) {
      const contract = await readContract(path.resolve(file));
      if (!contract) throw new CallerProofError(`Not a valid contract file: ${file}`);
      contracts.push(contract);
    }
    const library = await libraryName(loaded, flags.library);
    await withContext(loaded, { ...flags, memory: 'required' }, async (context) => {
      const run = await verify(context, { ...runOptions(flags), library, contracts });
      await emit(run, flags);
      finish(run, flags.failOn, flags.allowInconclusive ?? false);
    });
  });

program
  .command('record')
  .description('in a consumer project, record how it uses a dependency')
  .argument('[command...]', 'test command, after "--" (default: npm test)')
  .requiredOption('-l, --library <package>', 'the dependency to record')
  .option('--dir <dir>', 'consumer project', '.')
  .option('--name <name>', 'consumer name (default: package name)')
  .option('--revision <id>', 'commit or build identifier to store with the contract')
  .option('-c, --config <file>', 'configuration file')
  .option('-o, --output <file>', 'write the contract to a file')
  .option('--unsafe-host', 'run the tests with no sandbox (your own code only)')
  .option('-q, --quiet', 'no progress messages')
  .action(async (command: string[], flags) => {
    const loaded = await load(flags.config, false);
    await withContext(loaded, { ...flags, memory: 'required' }, async (context) => {
      const { contract, summary } = await runRecord({
        consumerDir: path.resolve(flags.dir),
        library: flags.library,
        consumerName: flags.name,
        revision: flags.revision,
        test: command.length ? command : ['npm', 'test'],
        sandbox: context.config.sandbox,
        unsafeHost: flags.unsafeHost ?? false,
        onProgress: context.onProgress,
      });
      if (contract.calls.length === 0) {
        throw new CallerProofError(
          'No call could be replayed reliably, so there is nothing to record.',
        );
      }
      if (flags.output) await writeFile(flags.output, `${JSON.stringify(contract, null, 2)}\n`);
      await context.ledger.saveContract(contract);
      await context.memory?.publishContract(contract);
      let shared = ` Shared through ${context.memory?.name}.`;
      if (!context.memory) {
        shared = flags.output
          ? ` Written to ${flags.output}; maintainers check it with "verify --contract".`
          : ' Saved on this machine only. To share it, set memory.provider to "meko" or use --output.';
      }
      process.stdout.write(
        `Recorded ${plural(contract.calls.length, 'call')} to ${contract.library}@${contract.libraryVersion} by ${oneLine(contract.consumer)}.${shared}\n`,
      );
      if (summary.unreproducible) {
        process.stdout.write(
          `Left out ${plural(summary.unreproducible, 'call')} whose result changes from run to run.\n`,
        );
      }
    });
  });

program
  .command('surface')
  .description('show which exports each consumer depends on')
  .option('-c, --config <file>', 'configuration file')
  .option('--library <dir>', 'library working copy')
  .option('--json', 'print JSON')
  .action(async (flags) => {
    const loaded = await load(flags.config, false);
    const library = await libraryName(loaded, flags.library);
    await withContext(loaded, { quiet: true, memory: 'optional' }, async (context) => {
      const usage = new Map<string, Map<string, number>>();
      for (const contract of await gatherContracts(context, library)) {
        for (const call of contract.calls) {
          const row = usage.get(exportName(call.path)) ?? new Map<string, number>();
          row.set(contract.consumer, (row.get(contract.consumer) ?? 0) + 1);
          usage.set(exportName(call.path), row);
        }
      }
      if (flags.json) {
        const data = Object.fromEntries(
          [...usage].map(([name, row]) => [name, Object.fromEntries(row)]),
        );
        process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
      } else if (usage.size === 0) {
        process.stdout.write(`No recorded usage of ${library} yet.\n`);
      } else {
        for (const [name, row] of [...usage].sort(([a], [b]) => a.localeCompare(b))) {
          const users = [...row].map(([who, calls]) => `${oneLine(who, 60)} (${calls})`).join(', ');
          process.stdout.write(`${oneLine(name, 60).padEnd(32)}  ${users}\n`);
        }
      }
    });
  });

program
  .command('runs')
  .description('list past runs')
  .option('-c, --config <file>', 'configuration file')
  .action(async (flags) => {
    const loaded = await load(flags.config, false);
    await withContext(loaded, { quiet: true, memory: 'off' }, async ({ ledger }) => {
      const runs = await ledger.listRuns(30);
      if (runs.length === 0) process.stdout.write('No runs yet.\n');
      for (const run of runs) {
        process.stdout.write(
          `${run.id}  ${run.createdAt.slice(0, 19).replace('T', ' ')}  ${run.verdict.padEnd(12)}  ${oneLine(run.library.name, 60)}  ${plural(run.changes, 'change')}\n`,
        );
      }
    });
  });

program
  .command('report')
  .description('show a stored run (default: the latest)')
  .argument('[run-id]')
  .option('-c, --config <file>', 'configuration file')
  .option(
    '-f, --format <format>',
    'terminal, json or markdown',
    parseChoice(FORMATS, '--format'),
    'terminal',
  )
  .action(async (id: string | undefined, flags) => {
    const loaded = await load(flags.config, false);
    await withContext(loaded, { quiet: true, memory: 'off' }, async ({ ledger }) => {
      const target = id ?? (await ledger.listRuns(1))[0]?.id;
      const run = target ? await ledger.getRun(target) : undefined;
      if (!run) throw new CallerProofError(id ? `No run ${id}` : 'No runs yet.');
      process.stdout.write(`${render(run, flags.format, useColor())}\n`);
    });
  });

program
  .command('accept')
  .description(`mark changes as intended, in ${ACCEPTED_FILE}`)
  .argument('<id...>', 'change ids from a report')
  .requiredOption('-r, --reason <text>', 'why the change is intended')
  .option('-c, --config <file>', 'configuration file')
  .option('--force', 'record an id that no run on this machine has reported')
  .action(async (ids: string[], flags) => {
    const loaded = await load(flags.config, false);
    const reason = String(flags.reason).trim();
    if (!reason || reason.length > 500) {
      throw new CallerProofError('--reason must be between 1 and 500 characters');
    }
    const invalid = ids.find((id) => !/^[0-9a-f]{16}$/.test(id));
    if (invalid) throw new CallerProofError(`"${oneLine(invalid, 40)}" is not a change id`);
    await withContext(loaded, { quiet: true, memory: 'off' }, async ({ ledger, baseDir }) => {
      const summaries = await ledger.listRuns(ACCEPT_SEARCH);
      const known = new Map<string, string>();
      for (const { id } of summaries) {
        if (ids.every((wanted) => known.has(wanted))) break;
        for (const consumer of (await ledger.getRun(id))?.consumers ?? []) {
          for (const change of consumer.divergences) known.set(change.id, change.export);
        }
      }
      // An id copied from CI cannot be checked on a machine that never ran it.
      const unknown = summaries.length ? ids.find((id) => !known.has(id)) : undefined;
      if (unknown && !flags.force) {
        throw new CallerProofError(`No recent run reported a change with the id ${unknown}`, {
          hint: 'Copy the id from a report. If it came from another machine, add --force.',
        });
      }
      await updateAccepted(baseDir, (current) => {
        const accepted = new Map(current.map((item) => [item.id, item]));
        for (const id of ids) {
          const name = known.get(id);
          if (!name) log.warn('accept', 'Recording an id this machine has not seen', { id });
          accepted.set(id, {
            id,
            reason,
            ...(name ? { export: name.slice(0, 300) } : {}),
            at: new Date().toISOString().slice(0, 10),
          });
        }
        return [...accepted.values()];
      });
      process.stdout.write(
        `Accepted ${plural(ids.length, 'change')} in ${ACCEPTED_FILE}. Commit it so reviewers see why.\n`,
      );
    });
  });

program
  .command('init')
  .description('set up this library: list its consumers and check every pull request')
  .argument('[consumers...]', 'directories, https git URLs or owner/repository on GitHub')
  .option('--no-workflow', 'do not add the GitHub Actions workflow')
  .action(async (consumers: string[], flags) => {
    const result = await init(process.cwd(), { consumers, workflow: flags.workflow });
    const written = [result.config, result.workflow]
      .filter((file) => file !== undefined)
      .map((file) => path.relative(process.cwd(), file));
    const next = consumers.length
      ? 'Run "callerproof check", then commit what was created to your default branch.'
      : `List your consumers in ${path.basename(result.config)}, then run "callerproof check".`;
    const listed = result.consumers.map((item) => `  ${item.name}  ${item.source}\n`).join('');
    process.stdout.write(`Created ${written.join(' and ')}.\n`);
    if (listed) process.stdout.write(`Consumers:\n${listed}`);
    process.stdout.write(result.notes.join('\n'));
    process.stdout.write(`${result.notes.length ? '\n' : ''}${next}\n`);
  });

program
  .command('doctor')
  .description('check that this machine can run CallerProof')
  .option('-c, --config <file>', 'configuration file')
  .option('--llm', 'also send one test request to the configured model')
  .action(async (flags) => {
    const loaded = await load(flags.config, false);
    const checks = await doctor(loaded, { llm: flags.llm ?? false });
    for (const item of checks) {
      const mark = item.ok ? 'ok  ' : item.required ? 'FAIL' : 'warn';
      process.stdout.write(`${mark}  ${item.name.padEnd(8)}  ${item.detail}\n`);
    }
    if (checks.some((item) => !item.ok && item.required)) process.exitCode = 2;
  });

program
  .command('mcp')
  .description('serve CallerProof to coding agents over the Model Context Protocol (stdio)')
  .option('-c, --config <file>', 'configuration file')
  .action(async (flags) => {
    await runMcpServer(await load(flags.config, false));
  });

program
  .command('schema', { hidden: true })
  .description('print the JSON schema of the configuration file')
  .action(() => {
    process.stdout.write(`${JSON.stringify(jsonSchema(), null, 2)}\n`);
  });

// A Ctrl-C reaches only this process, so stop the sandboxes and remove the workspaces.
for (const [signal, number] of [
  ['SIGHUP', 1],
  ['SIGINT', 2],
  ['SIGQUIT', 3],
  ['SIGTERM', 15],
] as const) {
  process.once(signal, () => {
    runCleanups();
    process.exit(128 + number);
  });
}

try {
  await program.parseAsync();
} catch (error) {
  if (error instanceof CommanderError) {
    // Usage mistakes must not look like "consumers are affected" (1).
    process.exitCode = error.exitCode === 0 ? 0 : 2;
  } else {
    const message = redact(clean(errorMessage(error)));
    process.stderr.write(`${useColor() ? '\u001b[31merror\u001b[0m' : 'error'}: ${message}\n`);
    if (error instanceof CallerProofError && error.hint)
      process.stderr.write(`hint: ${error.hint}\n`);
    log.debug('main', 'Stack', { stack: (error as Error).stack });
    process.exitCode = 2;
  }
}
