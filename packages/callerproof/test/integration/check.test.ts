/** The whole product, end to end: real sandbox, real npm installs, no network. */

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type AppContext, check, openLedger, verify } from '../../src/app.js';
import { loadConfig } from '../../src/config/config.js';
import { saveAccepted } from '../../src/domain/accept.js';
import type { ConsumerResult, Run } from '../../src/domain/types.js';
import { MekoMemory } from '../../src/memory/meko.js';
import { runRecord } from '../../src/pipeline/record.js';
import { FakeMeko } from '../unit/fake-meko.js';
import { project, sandboxAvailable, testFile, write } from './fixtures.js';

const v1 = {
  'index.js': `
    exports.format = (n) => '$' + n.toFixed(2);
    exports.parse = (text) => Number(String(text).replace('$', ''));
    exports.legacy = () => 'old';
    exports.stamp = () => Math.random();
  `,
};
const v2 = {
  'index.js': `
    exports.format = (n) => (n < 0 ? '-$' + (-n).toFixed(2) : '$' + n.toFixed(2));
    exports.parse = (text) => {
      if (!String(text).startsWith('$')) throw new TypeError('expected a $ prefix');
      return Number(String(text).slice(1));
    };
    exports.stamp = () => Math.random();
  `,
};

const consumers = {
  // Its test pins the old output, so it fails.
  strict: {
    source: `const lib = require('fixture-lib'); exports.run = () => lib.format(-5);`,
    test: testFile(`assert.equal(app.run(), '$-5.00');`),
  },
  // Its test is loose: it passes, and the behaviour still changed.
  silent: {
    source: `
      const lib = require('fixture-lib');
      exports.run = () => {
        try { return lib.parse('42'); } catch { return 0; }
      };`,
    test: testFile(`assert.equal(typeof app.run(), 'number');`),
  },
  safe: {
    source: `const lib = require('fixture-lib'); exports.run = () => [lib.format(3), lib.stamp()];`,
    test: testFile(`assert.equal(app.run()[0], '$3.00');`),
  },
  idle: {
    source: `exports.run = () => 1;`,
    test: testFile(`assert.equal(app.run(), 1);`),
  },
  red: {
    source: `exports.run = () => 1;`,
    test: testFile(`assert.equal(app.run(), 2);`),
  },
};

const cli = fileURLToPath(new URL('../../dist/cli/main.js', import.meta.url));

describe.skipIf(!sandboxAvailable)('check, verify and record', () => {
  let root: string;
  let context: AppContext;
  let result: Run;
  const meko = new FakeMeko();

  const consumer = (run: Run, name: string) =>
    run.consumers.find((item) => item.name === name) as ConsumerResult;

  beforeAll(async () => {
    root = project({ v1, v2, consumers, config: { runs: { concurrency: 4 } } });
    const loaded = await loadConfig(path.join(root, 'callerproof.config.json'));
    context = {
      ...loaded,
      ledger: openLedger(loaded.config, loaded.baseDir),
      memory: new MekoMemory(meko),
    };
    result = await check(context);
  });

  afterAll(async () => {
    await context?.ledger.close();
  });

  it('gives each consumer the verdict it earned', () => {
    expect(Object.fromEntries(result.consumers.map((item) => [item.name, item.verdict]))).toEqual({
      strict: 'broken',
      silent: 'changed',
      safe: 'compatible',
      idle: 'unexercised',
      red: 'inconclusive',
    });
    expect(result.verdict).toBe('broken');
    expect(result.warnings).toEqual([]);
  });

  it('proves a change the consumer tests did not notice', () => {
    const silent = consumer(result, 'silent');
    expect(silent.tests?.newlyFailing).toEqual([]);
    expect(silent.divergences).toHaveLength(1);
    expect(silent.divergences[0]).toMatchObject({
      kind: 'now_throws',
      export: 'parse',
      repro: { proven: true },
    });
    expect(silent.divergences[0]?.at).toMatch(/^index\.js:\d+$/);
  });

  it('leaves out calls whose result changes from run to run', () => {
    const safe = consumer(result, 'safe');
    expect(safe.capture.unreproducible).toBe(1);
    expect(safe.divergences).toEqual([]);
  });

  it('lists the removed export', () => {
    expect(result.surface).toContainEqual(
      expect.objectContaining({ export: 'legacy', change: 'removed' }),
    );
  });

  it('records the run, the contracts and the proven facts', async () => {
    expect((await context.ledger.listRuns())[0]?.id).toBe(result.id);
    const contracts = await context.ledger.listContracts('fixture-lib');
    expect(contracts.map((c) => c.consumer)).toEqual(['safe', 'silent', 'strict']);
    expect(meko.memories.every((memory) => memory.promoted)).toBe(true);
    expect(meko.memories.length).toBeGreaterThan(0);
  });

  it('verifies from shared memory alone, with no consumer source', async () => {
    const fresh: AppContext = {
      ...context,
      ledger: openLedger(
        { ...context.config, ledger: { kind: 'file', dir: '.other' } },
        context.baseDir,
      ),
    };
    const run = await verify(fresh, { library: 'fixture-lib' });
    expect(run.mode).toBe('verify');
    expect(consumer(run, 'silent').divergences).toHaveLength(1);
    expect(consumer(run, 'strict').verdict).toBe('changed');
    expect(consumer(run, 'safe').verdict).toBe('compatible');

    await saveAccepted(
      root,
      run.consumers.flatMap((c) => c.divergences.map((d) => ({ id: d.id, reason: 'intended' }))),
    );
    expect((await verify(fresh, { library: 'fixture-lib' })).verdict).toBe('compatible');
    await saveAccepted(root, []);
  });

  it('records a contract from the consumer side', async () => {
    const { contract, summary } = await runRecord({
      consumerDir: path.join(root, 'consumers', 'silent'),
      library: 'fixture-lib',
      test: ['npm', 'test'],
      sandbox: context.config.sandbox,
    });
    expect(contract).toMatchObject({ consumer: 'silent', libraryVersion: '1.0.0' });
    expect(contract.calls.map((call) => call.path.join('.'))).toEqual(['parse']);
    expect(summary.unreproducible).toBe(0);
  });

  it('gates a pipeline through its exit code', () => {
    const callerproof = (...args: string[]) =>
      spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8' });
    const failed = callerproof('check', '-q', '--consumer', 'silent', '--json', 'out.json');
    expect(failed.status, failed.stderr).toBe(1);
    expect(failed.stdout).toContain('parse now throws');
    expect(JSON.parse(readFileSync(path.join(root, 'out.json'), 'utf8')).verdict).toBe('changed');
    expect(callerproof('check', '-q', '--consumer', 'silent', '--fail-on', 'broken').status).toBe(
      0,
    );
    expect(callerproof('check', '-q', '--consumer', 'red').status).toBe(2);
    expect(callerproof('check', '-q', '--consumer', 'safe').status).toBe(0);
    expect(callerproof('check', '-q', '--consumer', 'nobody').status).toBe(2);
    expect(callerproof('surface').stdout).toMatch(/parse\s+silent \(1\)/);
    expect(callerproof('report', '--format', 'markdown').stdout).toContain(
      '<!-- callerproof-report -->',
    );
    expect(callerproof('runs').stdout).toContain('fixture-lib');
    expect(callerproof('accept', 'nope', '-r', 'x').status).toBe(2);
  });

  it('keeps checking when shared memory is down, and says so', () => {
    const config = JSON.parse(readFileSync(path.join(root, 'callerproof.config.json'), 'utf8'));
    // Port 9 (discard) refuses connections.
    config.memory = { provider: 'meko', url: 'http://127.0.0.1:9/mcp' };
    write(root, { 'offline.json': config });
    const callerproof = (...args: string[]) =>
      spawnSync(process.execPath, [cli, ...args, '-c', 'offline.json'], {
        cwd: root,
        encoding: 'utf8',
      });

    const checked = callerproof('check', '-q', '--consumer', 'safe');
    expect(checked.status, checked.stderr).toBe(0);
    expect(checked.stdout).toContain('Shared memory was not used');
    // Verifying fewer contracts than were shared would be a wrong answer.
    const verified = callerproof('verify', '-q');
    expect(verified.status).toBe(2);
    expect(verified.stderr).toContain('Cannot reach the memory server');
    // Reading history never needs it.
    const listed = callerproof('runs');
    expect(listed.status).toBe(0);
    expect(listed.stderr).toBe('');
  });
});
