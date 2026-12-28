import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { gatherContracts, provenFacts, traceSteps } from '../../src/app.js';
import { init } from '../../src/cli/init.js';
import { jsonSchema, loadConfig } from '../../src/config/config.js';
import { applyAccepted, loadAccepted, saveAccepted } from '../../src/domain/accept.js';
import { makeDivergence } from '../../src/domain/compare.js';
import { describeChange } from '../../src/domain/format.js';
import type { ConsumerResult } from '../../src/domain/types.js';
import { FileLedger } from '../../src/ledger/file.js';
import { renderMarkdown } from '../../src/report/markdown.js';
import { renderTerminal } from '../../src/report/terminal.js';
import { groupChanges, headline } from '../../src/report/view.js';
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
    expect(headline(of('inconclusive'))).toContain('could be verified');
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
      'verdict web',
    ]);
  });
});

describe('init', () => {
  it('writes a configuration that loads, once, and ignores the ledger', async () => {
    const dir = scratch();
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'package.json'), '{"name":"lib","scripts":{"build":"tsc"}}');
    writeFileSync(path.join(dir, '.gitignore'), 'dist');
    const file = await init(dir);
    const { config } = await loadConfig(file);
    expect(config.library.build).toEqual(['npm', 'run', 'build']);
    expect(readFileSync(path.join(dir, '.gitignore'), 'utf8')).toBe('dist\n.callerproof/\n');
    await expect(init(dir)).rejects.toThrow('already exists');
  });

  it('explains what is wrong with a missing or malformed file', async () => {
    await expect(loadConfig(path.join(scratch(), 'none.json'))).rejects.toThrow('Cannot read');
    const dir = scratch();
    writeFileSync(path.join(dir, 'bad.json'), '{');
    await expect(loadConfig(path.join(dir, 'bad.json'))).rejects.toThrow('not valid JSON');
  });
});

describe('published JSON schema', () => {
  it('matches the configuration the code accepts', () => {
    const published = readFileSync(new URL('../../schema.json', import.meta.url), 'utf8');
    // Regenerate with: node packages/callerproof/dist/cli/main.js schema > packages/callerproof/schema.json
    expect(JSON.parse(published)).toEqual(jsonSchema());
  });
});
