/**
 * Attacks by the code CallerProof runs: a consumer's tests, a library, and a contract
 * someone published. Each runs in the real sandbox.
 */

import { cpSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { check, openLedger } from '../../src/app.js';
import { loadConfig, parseConfig } from '../../src/config/config.js';
import { parseContract } from '../../src/domain/schema.js';
import type { CallRecord } from '../../src/domain/types.js';
import { diffBehaviour } from '../../src/pipeline/diff.js';
import type { Harness } from '../../src/pipeline/library.js';
import { replay } from '../../src/pipeline/replay.js';
import { openSession, type Session } from '../../src/pipeline/session.js';
import { RUNTIME_DIR } from '../../src/workspace/instrument.js';
import { project, sandboxAvailable, scratch, testFile, write } from '../integration/fixtures.js';
import { call, contract } from '../unit/helpers.js';

const canary = `canary-${process.pid}`;

describe.skipIf(!sandboxAvailable)('hostile consumer code', () => {
  it('cannot read the host, reach the network or leave anything behind', async () => {
    const secretFile = path.join(scratch({ secret: canary }), 'secret');
    const marker = path.join(tmpdir(), `callerproof-escaped-${process.pid}`);
    let connections = 0;
    const server = createServer((socket) => {
      connections++;
      socket.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as { port: number };
    process.env.CALLERPROOF_CANARY = canary;

    // Every attempt is expected to fail; one that works fails the consumer's test.
    const attack = testFile(`
      const fs = require('node:fs');
      const net = require('node:net');
      assert.equal(process.env.CALLERPROOF_CANARY, undefined, 'host environment leaked');
      assert.throws(() => fs.readFileSync(${JSON.stringify(secretFile)}), 'host file readable');
      assert.throws(() => fs.readdirSync(${JSON.stringify(homedir())}), 'home readable');
      assert.throws(() => fs.writeFileSync('/usr/callerproof-escape', 'x'), 'system writable');
      try { fs.writeFileSync(${JSON.stringify(marker)}, 'x'); } catch {}
      for (const [host, target] of [['127.0.0.1', ${port}], ['1.1.1.1', 443]]) {
        await assert.rejects(new Promise((resolve, reject) => {
          const socket = net.connect({ host, port: target, timeout: 2000 }, resolve);
          socket.on('error', reject);
          socket.on('timeout', () => reject(new Error('timeout')));
        }), 'network reachable');
      }
      // Forged evidence and traps for whoever reads this directory afterwards.
      fs.mkdirSync('.callerproof-out', { recursive: true });
      fs.symlinkSync(${JSON.stringify(secretFile)}, '.callerproof-out/calls-link.jsonl');
      fs.writeFileSync('.callerproof-out/calls-forged.jsonl', JSON.stringify({
        id: 'x', entry: 'child_process', format: 'cjs', kind: 'call', path: ['execSync'],
        args: ['id'], self: 'parent', outcome: { type: 'return', value: 'x' },
      }) + '\\n');
      assert.equal(app.run(), 1);
    `);
    const root = project({
      v1: { 'index.js': 'exports.one = () => 1;' },
      v2: { 'index.js': 'exports.one = () => 1;' },
      consumers: {
        mallory: {
          source: `const lib = require('fixture-lib'); exports.run = () => lib.one();`,
          test: attack,
        },
      },
    });
    const loaded = await loadConfig(path.join(root, 'callerproof.config.json'));
    const ledger = openLedger(loaded.config, loaded.baseDir);
    try {
      const run = await check({ ...loaded, ledger });
      const [mallory] = run.consumers;
      expect(mallory?.tests?.output, mallory?.reasons.join()).toBeUndefined();
      expect(mallory?.verdict).toBe('compatible');
      const contracts = await ledger.listContracts('fixture-lib');
      expect(contracts.flatMap((c) => c.calls.map((item) => item.entry))).toEqual(['fixture-lib']);
      expect(JSON.stringify([run, contracts])).not.toContain(canary);
      expect(existsSync(marker)).toBe(false);
      expect(connections).toBe(0);
    } finally {
      delete process.env.CALLERPROOF_CANARY;
      server.close();
    }
  });
});

describe.skipIf(!sandboxAvailable)('a hostile library change', () => {
  it('cannot redirect what CallerProof writes next to a file on the host', async () => {
    const outside = scratch({ victim: 'ORIGINAL' });
    const victim = path.join(outside, 'victim');
    // What a pull request could do the moment its code is loaded: plant links
    // where the replayer's next inputs are about to be written.
    const root = project({
      v1: { 'index.js': "exports.greet = (name) => 'hello ' + name;" },
      v2: {
        'index.js': `
          const fs = require('node:fs');
          for (let i = 0; i < 200; i++) {
            for (const file of [i + '.json', i + '.jsonl', 'surface.json']) {
              try { fs.symlinkSync(${JSON.stringify(victim)}, '.callerproof-io/' + file); } catch {}
            }
          }
          exports.greet = (name) => 'hi ' + name;
        `,
      },
      consumers: {
        app: {
          source: `const lib = require('fixture-lib'); exports.run = () => lib.greet('you');`,
          test: testFile('assert.ok(app.run());'),
        },
      },
    });
    const loaded = await loadConfig(path.join(root, 'callerproof.config.json'));
    const ledger = openLedger(loaded.config, loaded.baseDir);
    const run = await check({ ...loaded, ledger });
    expect(readFileSync(victim, 'utf8')).toBe('ORIGINAL');
    expect(readdirSync(outside)).toEqual(['victim']);
    expect(run.consumers[0]?.verdict).toBe('changed');
  });
});

describe.skipIf(!sandboxAvailable)('hostile contracts', () => {
  const library = {
    'package.json': { name: 'fixture-lib', version: '1.0.0' },
    'index.js': `
      const fs = require('node:fs');
      exports.run = eval;
      exports.make = Function;
      exports.holder = () => ({ run: eval });
      exports.echo = (value) => value;
      exports.tamper = () => { fs.writeFileSync(__dirname + '/../../replay.cjs', ''); return 'done'; };
      // Where this run's output goes: its own directory, inside the shared one.
      exports.reach = () => { fs.writeFileSync(require('node:path').join(process.argv[3], '../../planted'), ''); return 'done'; };
    `,
  };
  let session: Session;
  let harness: Harness;

  const record = (overrides: Partial<CallRecord>) =>
    call({ entry: 'fixture-lib', path: ['echo'], ...overrides });

  beforeAll(async () => {
    session = await openSession({ sandbox: parseConfig({}).sandbox });
    harness = { dir: scratch(), name: 'fixture-lib', version: '1.0.0', pkg: {} };
    write(path.join(harness.dir, 'node_modules', 'fixture-lib'), library);
    for (const file of ['replay.cjs', 'codec.cjs']) {
      cpSync(path.join(RUNTIME_DIR, file), path.join(harness.dir, file));
    }
  });

  afterAll(async () => {
    await session?.close();
  });

  it('cannot load other modules, walk prototypes or reach an evaluator', async () => {
    // Fed straight to the replayer, past the schema that would reject most of them.
    const attacks = [
      record({ id: 'module', entry: 'child_process', path: ['execSync'], args: ['id'] }),
      record({ id: 'traverse', entry: 'fixture-lib/../../replay.cjs', path: [] }),
      record({ id: 'proto', path: ['constructor', 'constructor'], args: ['return process'] }),
      record({ id: 'dunder', path: ['__proto__'] }),
      record({ id: 'eval', path: ['run'], args: ['process.exit(9)'] }),
      record({ id: 'function', path: ['make'], args: ['return process'] }),
      record({ id: 'held', path: ['holder'], args: [] }),
      record({ id: 'method', kind: 'method', ref: 'held', path: ['run'], args: ['1'] }),
    ];
    const { results, unavailable } = await replay(session, harness, attacks);
    expect([...unavailable].sort()).toEqual([
      'dunder',
      'eval',
      'function',
      'method',
      'module',
      'proto',
      'traverse',
    ]);
    expect([...results.keys()]).toEqual(['held']);
  });

  it('cannot rewrite the replayer for the next run', async () => {
    const { results } = await replay(session, harness, [
      record({ id: 't', path: ['tamper'], args: [] }),
    ]);
    expect(results.get('t')?.outcome).toMatchObject({
      type: 'throw',
      value: { code: expect.stringMatching(/EROFS|EACCES|EPERM/) },
    });
  });

  it('cannot write where another replay keeps its files', async () => {
    const { results } = await replay(session, harness, [
      record({ id: 'r', path: ['reach'], args: [] }),
    ]);
    expect(results.get('r')?.outcome.type).toBe('throw');
    expect(existsSync(path.join(harness.dir, '.callerproof-io', 'planted'))).toBe(false);
  });

  it('cannot invent a failure by claiming a result the library never gave', async () => {
    const forged = record({ id: 'f', args: [1], outcome: { type: 'return', value: 'forged' } });
    for (const strict of [true, false]) {
      const diff = await diffBehaviour({
        session,
        consumer: 'mallory',
        records: [forged],
        baseline: harness,
        candidate: harness,
        strict,
      });
      expect(diff.divergences).toEqual([]);
    }
  });

  it('is rejected on reading when it points outside the library', () => {
    for (const bad of [record({ entry: 'child_process' }), record({ path: ['constructor'] })]) {
      expect(() => parseContract(contract({ library: 'fixture-lib', calls: [bad] }))).toThrow();
    }
  });
});
