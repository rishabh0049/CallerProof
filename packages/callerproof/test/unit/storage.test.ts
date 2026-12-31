import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { gatherContracts, provenFacts, traceSteps } from '../../src/app.js';
import { init } from '../../src/cli/init.js';
import { jsonSchema, loadConfig } from '../../src/config/config.js';
import {
  type Accepted,
  applyAccepted,
  loadAccepted,
  saveAccepted,
  updateAccepted,
} from '../../src/domain/accept.js';
import { makeDivergence } from '../../src/domain/compare.js';
import { describeChange } from '../../src/domain/format.js';
import { groupChanges, headline, memorySummary } from '../../src/domain/summary.js';
import type { ConsumerResult } from '../../src/domain/types.js';
import { runVerdict } from '../../src/domain/verdict.js';
import { FileLedger } from '../../src/ledger/file.js';
import { missingTests } from '../../src/pipeline/check.js';
import { renderMarkdown } from '../../src/report/markdown.js';
import { renderTerminal } from '../../src/report/terminal.js';
import { CallerProofError } from '../../src/util/errors.js';
import { call, contract, divergence, run } from './helpers.js';

const scratch = () => mkdtempSync(path.join(tmpdir(), 'callerproof-test-'));

describe('file ledger', () => {
  it('saves and lists runs, newest first', async () => {
    const ledger = new FileLedger(scratch());
    await ledger.saveRun(run());
    const newer = run({
      id: '00000000-0000-4000-8000-000000000002',
      createdAt: '2026-02-01T00:00:00.000Z',
    });
    await ledger.saveRun(newer);
    expect((await ledger.listRuns()).map((item) => item.id)).toEqual([newer.id, run().id]);
    expect(await ledger.getRun(newer.id)).toEqual(newer);
    expect((await ledger.listRuns())[0]?.changes).toBe(1);
  });

  it('never treats an id as a path', async () => {
    const ledger = new FileLedger(scratch());
    for (const id of ['../../etc/passwd', 'x', '']) {
      expect(await ledger.getRun(id)).toBeUndefined();
    }
    await expect(ledger.saveRun(run({ id: '../escape' }))).rejects.toThrow();
  });

  it('keeps one contract per consumer and skips damaged files', async () => {
    const dir = scratch();
    const ledger = new FileLedger(dir);
    await ledger.saveContract(contract({ consumer: '@acme/web' }));
    await ledger.saveContract(contract({ consumer: '@acme/web', libraryVersion: '2.0.0' }));
    writeFileSync(path.join(dir, 'contracts', 'lib', 'broken.json'), '{');
    writeFileSync(path.join(dir, 'contracts', 'lib', 'other.json'), '{"schema":"nope"}');
    const contracts = await ledger.listContracts('lib');
    expect(contracts.map((item) => item.libraryVersion)).toEqual(['2.0.0']);
    expect(await ledger.listContracts()).toHaveLength(1);
    expect(await ledger.listContracts('absent')).toEqual([]);
    // Atomic writes leave nothing behind.
    expect(readdirSync(path.join(dir, 'contracts', 'lib')).some((f) => f.endsWith('.tmp'))).toBe(
      false,
    );
  });

  it('prefers the newest contract across sources', async () => {
    const ledger = new FileLedger(scratch());
    await ledger.saveContract(contract({ libraryVersion: '1.0.0' }));
    const newer = contract({ libraryVersion: '1.5.0', recordedAt: '2026-05-01T00:00:00.000Z' });
    const other = contract({ consumer: 'api' });
    const gathered = await gatherContracts({ ledger, memory: undefined }, 'lib', [newer, other]);
    expect(gathered.map((item) => [item.consumer, item.libraryVersion])).toEqual([
      ['api', '1.0.0'],
      ['web', '1.5.0'],
    ]);
  });
});

describe('accepted changes', () => {
  it('round trips and applies to matching ids only', async () => {
    const dir = scratch();
    expect(await loadAccepted(dir)).toEqual([]);
    await saveAccepted(dir, [{ id: '0123456789abcdef', reason: 'intended' }]);
    const changes = [divergence(), divergence({ id: 'ffffffffffffffff' })];
    applyAccepted(changes, await loadAccepted(dir));
    expect(changes.map((change) => change.accepted?.reason)).toEqual(['intended', undefined]);
  });

  it('fails loudly on a damaged file rather than ignoring it', async () => {
    const dir = scratch();
    writeFileSync(path.join(dir, 'callerproof.accepted.json'), '{"accepted":[{"id":"x"}]}');
    await expect(loadAccepted(dir)).rejects.toThrow('Invalid callerproof.accepted.json');
  });
});

describe('accepting at the same time', () => {
  const add = (id: string) => (current: Accepted[]) => [...current, { id, reason: 'intended' }];

  it('loses nothing', async () => {
    const dir = scratch();
    const ids = Array.from({ length: 8 }, (_, i) => String(i).padStart(16, '0'));
    await Promise.all(ids.map((id) => updateAccepted(dir, add(id))));
    expect((await loadAccepted(dir)).map((item) => item.id).sort()).toEqual(ids);
  });

  it('never takes a lock another command holds', { timeout: 30_000 }, async () => {
    const dir = scratch();
    const lock = path.join(dir, 'callerproof.accepted.json.lock');
    writeFileSync(lock, '');
    await expect(updateAccepted(dir, add('0'.repeat(16)))).rejects.toThrow('held by another');
    expect(existsSync(lock)).toBe(true);
  });
});

describe('reports', () => {
  const hostile = run({
    consumers: [
      {
        ...(run().consumers[0] as ConsumerResult),
        name: 'web',
        divergences: [
          divergence({
            export: 'format',
            before: { type: 'return', value: '</details> @everyone ```' },
            call: call({ args: ['| [click](http://evil.example) |'] }),
          }),
        ],
        tests: {
          ran: true,
          format: 'tap',
          total: 1,
          newlyFailing: ['@admin see http://evil.example \u001b[2J'],
          flaky: [],
          alreadyFailing: [],
        },
      },
    ],
  });

  it('escapes third-party text in the pull request comment', () => {
    const markdown = renderMarkdown(hostile);
    expect(markdown).not.toContain('\u001b');
    // Outside code spans and blocks nothing may mention or link.
    const prose = markdown.replace(/(`+)[\s\S]*?\1/g, '');
    expect(prose).not.toContain('@admin');
    expect(prose).not.toContain('@everyone');
    expect(prose).not.toContain('http://evil');
  });

  it('keeps the comment under the size limit', () => {
    const many = Array.from({ length: 300 }, (_, i) =>
      divergence({
        id: String(i),
        export: `fn${i}`,
        repro: { script: 'x'.repeat(900), proven: true },
      }),
    );
    const big = run({
      consumers: [{ ...(run().consumers[0] as ConsumerResult), divergences: many }],
    });
    const markdown = renderMarkdown(big);
    expect(markdown.length).toBeLessThan(65_536);
    expect(markdown).toContain('more changes are in the full report');
  });

  it('stays under the limit with hundreds of consumers, keeping the affected ones', () => {
    const base = run().consumers[0] as ConsumerResult;
    const crowd = Array.from({ length: 500 }, (_, i) => ({
      ...base,
      name: `consumer-${i}`,
      verdict: 'compatible' as const,
      divergences: [],
    }));
    const hit = { ...base, name: 'the-broken-one', verdict: 'broken' as const, divergences: [] };
    const markdown = renderMarkdown(run({ consumers: [...crowd, hit] }));
    expect(markdown.length).toBeLessThan(65_536);
    expect(markdown).toContain('the-broken-one');
    expect(markdown).toContain('401 more consumers');
  });

  it('drops an oversized reproduction rather than the change it proves', () => {
    const huge = divergence({ repro: { script: 'x'.repeat(70_000), proven: true } });
    const markdown = renderMarkdown(
      run({ consumers: [{ ...(run().consumers[0] as ConsumerResult), divergences: [huge] }] }),
    );
    expect(markdown.length).toBeLessThan(65_536);
    expect(markdown).toContain('| Before |');
    expect(markdown).not.toContain('xxxx');
  });

  it('strips terminal escapes and can print without colour', () => {
    const plain = renderTerminal(hostile, { color: false });
    expect(plain).not.toContain('\u001b');
    expect(renderTerminal(hostile, { color: true })).toContain('\u001b[');
  });

  it('counts affected and unverified consumers honestly', () => {
    const consumer = run().consumers[0] as ConsumerResult;
    const of = (...verdicts: string[]) =>
      run({ consumers: verdicts.map((verdict) => ({ ...consumer, verdict }) as ConsumerResult) });
    expect(headline(of('broken', 'compatible'))).toBe('1 of 2 consumers affected');
    expect(headline(of('compatible'))).toBe('No change found for 1 consumer');
    expect(headline(of('compatible', 'unexercised'))).toContain('1 not verified');
    expect(headline(of('inconclusive'))).toBe('The consumer could not be verified');
  });

  it('shows what differs when only the argument mutation changed', () => {
    const same = { type: 'return' as const, value: 1 };
    const mutated = makeDivergence({
      library: 'lib',
      consumer: 'web',
      call: call({}),
      before: { outcome: same, argsAfter: [[1, 2]] },
      after: { outcome: same },
      kind: 'mutation_changed',
    });
    const change = describeChange(mutated);
    expect(change.before).toBe('returns 1 and leaves the arguments as ([1, 2])');
    expect(change.after).toBe('returns 1 and leaves the arguments as they were');
  });

  it('groups by cause, leaving accepted changes out', () => {
    const changes = [
      divergence({ id: 'a' }),
      divergence({ id: 'b' }),
      divergence({
        id: 'c',
        after: { type: 'throw', value: { $: 'error', name: 'TypeError', message: 'other' } },
      }),
      divergence({ id: 'd', export: 'gone', accepted: { reason: 'ok' } }),
    ];
    const grouped = groupChanges(
      run({ consumers: [{ ...(run().consumers[0] as ConsumerResult), divergences: changes }] }),
    );
    expect(grouped.map((group) => group.calls.length)).toEqual([2, 1]);
  });

  it('remembers only what a reproduction confirmed', () => {
    expect(provenFacts(run())).toHaveLength(1);
    expect(provenFacts(run())[0]).toContain('Confirmed by running both versions');
    const unproven = divergence({ repro: { script: '', proven: false } });
    expect(
      provenFacts(
        run({
          consumers: [{ ...(run().consumers[0] as ConsumerResult), divergences: [unproven] }],
        }),
      ),
    ).toEqual([]);
    expect(traceSteps(run()).map((step) => step.step)).toEqual([
      'test web',
      'replay web',
      'change web',
      'verdict web',
    ]);
  });
});

describe('what a reader must not miss', () => {
  it('shows where two long values differ instead of two identical beginnings', () => {
    const value = (end: string) => ({ type: 'return' as const, value: `${'a'.repeat(900)}${end}` });
    const change = describeChange(divergence({ before: value('old'), after: value('new') }));
    expect(change.before).not.toBe(change.after);
    expect(change.before.slice(0, 160)).toContain('old');
    expect(change.after.slice(0, 160)).toContain('new');
    expect(change.before.startsWith('returns "')).toBe(true);
  });

  it('keeps accepted changes in sight, with the reason', () => {
    const accepted = run({
      verdict: 'compatible',
      consumers: [
        {
          ...(run().consumers[0] as ConsumerResult),
          verdict: 'compatible',
          divergences: [divergence({ accepted: { reason: 'Meant it, @team' } })],
        },
      ],
    });
    expect(headline(accepted)).toBe('No unaccepted change for 1 consumer');
    expect(renderTerminal(accepted, { color: false })).toContain('reason  Meant it, @team');
    const markdown = renderMarkdown(accepted);
    expect(markdown).toContain('**Accepted as intended**');
    expect(markdown).not.toContain('@team');
  });

  it('does not call a run unverified because one consumer never uses the library', () => {
    expect(runVerdict(['compatible', 'unexercised'])).toBe('compatible');
    expect(runVerdict(['unexercised'])).toBe('unexercised');
    expect(runVerdict(['inconclusive', 'compatible'])).toBe('inconclusive');
  });

  it('counts one project once, whether check or record wrote it down', async () => {
    const ledger = new FileLedger(scratch());
    await ledger.saveContract(contract({ consumer: 'web', package: '@acme/web' }));
    await ledger.saveContract(contract({ consumer: '@acme/web', package: '@acme/web' }));
    const found = await gatherContracts({ ledger, memory: undefined }, 'lib');
    expect(found.map((item) => item.consumer)).toEqual(['web', 'web']);
  });

  it('says what shared memory did', () => {
    const used = {
      name: 'Meko',
      contractsRead: 2,
      contractsShared: 0,
      factsShared: 1,
      decisionTraced: true,
    };
    expect(memorySummary(run({ memory: used }))).toBe(
      'Meko: reused 2 contracts; shared 1 proven fact, the decision trace.',
    );
    expect(memorySummary(run())).toBeUndefined();
  });
});

describe('a consumer with nothing to run', () => {
  it('is told apart from one whose tests fail', () => {
    const placeholder = { test: 'echo "Error: no test specified" && exit 1' };
    expect(missingTests(['npm', 'test'], {})).toContain('no "test" script');
    expect(missingTests(['npm', 'test'], placeholder)).toContain('placeholder');
    expect(missingTests(['npm', 'run', 'unit'], {})).toContain('"unit"');
    expect(missingTests(['npm', 'test'], { test: 'vitest run' })).toBeUndefined();
    expect(missingTests(['npm', 'test', '--', '--bail'], { test: 'jest' })).toBeUndefined();
    for (const other of [
      ['npm', 'run', '-s', 'x'],
      ['npm', 'test', '-w', 'a'],
      ['node', '--test'],
    ]) {
      expect(missingTests(other, {})).toBeUndefined();
    }
  });
});

describe('failing test output in the comment', () => {
  const broken = (output: string): ConsumerResult => ({
    ...(run().consumers[0] as ConsumerResult),
    verdict: 'broken',
    tests: {
      ran: true,
      format: 'tap',
      total: 1,
      newlyFailing: ['adds up'],
      flaky: [],
      alreadyFailing: [],
      output,
    },
  });

  it('shows why the tests failed, in a block the output cannot close', () => {
    const hostile = `${'x\n'.repeat(5000)}\`\`\`\n</details> @someone\n3 !== 2`;
    const markdown = renderMarkdown(run({ consumers: [broken(hostile)] }));
    const block = markdown.slice(markdown.indexOf('<summary>Test output</summary>'));
    expect(block).toContain('````\n');
    expect(block).toContain('3 !== 2');
    expect(block.length).toBeLessThan(4000);
  });
});

describe('init', () => {
  it('writes a configuration that loads, once, and ignores the ledger', async () => {
    const dir = scratch();
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'package.json'), '{"name":"lib","scripts":{"build":"tsc"}}');
    writeFileSync(path.join(dir, '.gitignore'), 'dist');
    const { config: file, workflow } = await init(dir);
    expect(workflow).toBeUndefined(); // not a git repository
    const { config } = await loadConfig(file);
    expect(config.library.build).toEqual(['npm', 'run', 'build']);
    expect(readFileSync(path.join(dir, '.gitignore'), 'utf8')).toBe('dist\n.callerproof/\n');
    await expect(init(dir)).rejects.toThrow('already exists');
  });

  it('lists the consumers it is given and checks every pull request', async () => {
    const root = scratch();
    const dir = path.join(root, 'packages', 'lib');
    for (const made of [path.join(root, '.git'), dir, path.join(root, 'apps', 'web app')]) {
      mkdirSync(made, { recursive: true });
    }
    writeFileSync(path.join(dir, 'package.json'), '{"name":"lib"}');
    writeFileSync(path.join(root, 'apps', 'web app', 'package.json'), '{"name":"web"}');
    const result = await init(dir, {
      consumers: ['../../apps/web app', 'acme/billing', 'https://git.example.com/a/cli.git'],
    });
    const { config } = await loadConfig(result.config);
    expect(config.consumers.map((c) => [c.name, c.source])).toEqual([
      ['web-app', { path: '../../apps/web app' }],
      ['billing', { git: 'https://github.com/acme/billing.git' }],
      ['cli', { git: 'https://git.example.com/a/cli.git' }],
    ]);
    expect(result.notes).toEqual([expect.stringContaining('local path')]);
    expect(readFileSync(result.workflow as string, 'utf8')).toContain(
      'library: "packages/lib"\n          config: "packages/lib/callerproof.config.json"',
    );
  });

  it('refuses a consumer it cannot use, and writes nothing', async () => {
    const dir = scratch();
    mkdirSync(path.join(dir, '.git'), { recursive: true });
    writeFileSync(path.join(dir, 'package.json'), '{"name":"lib"}');
    for (const bad of ['git@github.com:a/b.git', 'http://x.test/a.git', '../nowhere']) {
      await expect(init(dir, { consumers: [bad] })).rejects.toThrow(CallerProofError);
    }
    await expect(init(dir, { consumers: ['a/same', 'b/same'] })).rejects.toThrow('appears twice');
    expect(existsSync(path.join(dir, 'callerproof.config.json'))).toBe(false);
    expect(existsSync(path.join(dir, '.github'))).toBe(false);
  });

  it('explains what is wrong with a missing or malformed file', async () => {
    await expect(loadConfig(path.join(scratch(), 'none.json'))).rejects.toThrow('Cannot read');
    const dir = scratch();
    writeFileSync(path.join(dir, 'bad.json'), '{');
    await expect(loadConfig(path.join(dir, 'bad.json'))).rejects.toThrow('not valid JSON');
  });
});

describe('what must not happen quietly', () => {
  it('does not turn a mistyped directory into a repository on GitHub', async () => {
    const root = scratch();
    mkdirSync(path.join(root, '.git'));
    mkdirSync(path.join(root, 'apps', 'web'), { recursive: true });
    const dir = path.join(root, 'packages', 'lib');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'package.json'), '{"name":"lib"}');
    await expect(init(dir, { consumers: ['apps/web'] })).rejects.toThrow('though');
    const result = await init(dir, { consumers: ['acme/shop'], workflow: false });
    expect(result.consumers).toEqual([
      { name: 'shop', source: 'https://github.com/acme/shop.git' },
    ]);
  });

  it('ignores a stray file among the contracts', async () => {
    const dir = scratch();
    mkdirSync(path.join(dir, 'contracts'), { recursive: true });
    writeFileSync(path.join(dir, 'contracts', '.DS_Store'), '');
    expect(await new FileLedger(dir).listContracts()).toEqual([]);
  });

  it('lets no shared record rename a consumer', async () => {
    const ledger = new FileLedger(scratch());
    await ledger.saveContract(contract({ consumer: '@acme/web', package: '@acme/web' }));
    const planted = contract({ consumer: 'planted', package: '@acme/web' });
    const memory = { listContracts: async () => [planted] };
    const found = await gatherContracts({ ledger, memory: memory as never }, planted.library);
    expect(found.map((item) => item.consumer).sort()).toEqual(['@acme/web', 'planted']);
  });
});

describe('published JSON schema', () => {
  it('matches the configuration the code accepts', () => {
    const published = readFileSync(new URL('../../schema.json', import.meta.url), 'utf8');
    // Regenerate with: node packages/callerproof/dist/cli/main.js schema > packages/callerproof/schema.json
    expect(JSON.parse(published)).toEqual(jsonSchema());
  });
});
