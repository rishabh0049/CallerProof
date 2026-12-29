/** Shapes of real consumers and libraries that once gave a wrong verdict. */

import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { type AppContext, check, openLedger } from '../../src/app.js';
import { loadConfig } from '../../src/config/config.js';
import type { ConsumerResult, Run } from '../../src/domain/types.js';
import { project, sandboxAvailable, testFile, write } from './fixtures.js';

async function run(root: string): Promise<Run> {
  const loaded = await loadConfig(path.join(root, 'callerproof.config.json'));
  const context: AppContext = {
    ...loaded,
    ledger: openLedger(loaded.config, loaded.baseDir),
    memory: undefined,
  };
  try {
    return await check(context);
  } finally {
    await context.ledger.close();
  }
}

const consumer = (result: Run, name: string) =>
  result.consumers.find((item) => item.name === name) as ConsumerResult;
const changes = (result: Run, name: string) =>
  consumer(result, name)
    .divergences.map((item) => `${item.export} ${item.kind}`)
    .sort();

const library = (greeting: string) => ({
  // Built in "prepare" only, and the checked-in output is stale.
  'package.json': {
    name: 'fixture-lib',
    version: '1.0.0',
    scripts: { prepare: 'node build.js' },
  },
  'build.js': `require('node:fs').copyFileSync('src.js', 'index.js');`,
  'index.js': '',
  'src.js': `
    class Types { lookup(name) { return ${JSON.stringify(greeting)} + name; } }
    exports.types = new Types();
    exports.stamp = (n) => (Math.random() < 0.5 ? n + 'a' : n + 'b');
    exports.greet = (name) => ${JSON.stringify(greeting)} + name;
  `,
});

describe.skipIf(!sandboxAvailable)('consumers as they are written', () => {
  let result: Run;

  beforeAll(async () => {
    const through = (file: string) =>
      `exports.run = async () => (await import('./${file}')).run();`;
    const root = project({
      v1: library('hi '),
      v2: library('yo '),
      consumers: {
        star: {
          source: through('star.mjs'),
          test: testFile(`assert.equal(typeof (await app.run()), 'string');`),
        },
        singleton: {
          source: `const lib = require('fixture-lib'); exports.run = () => lib.types.lookup('a');`,
          test: testFile(`assert.equal(typeof app.run(), 'string');`),
        },
        random: {
          source: `
            const lib = require('fixture-lib');
            exports.run = () => Array.from({ length: 40 }, (_, i) => lib.stamp(i));`,
          test: testFile(`assert.equal(app.run().length, 40);`),
        },
        preload: {
          source: `const lib = require('fixture-lib'); exports.run = () => lib.greet(process.env.WHO);`,
          test: testFile(`assert.equal(globalThis.ready, true); app.run();`),
        },
        typed: {
          source: 'exports.run = () => 1;',
          test: testFile('app.run();'),
        },
      },
    });
    write(path.join(root, 'consumers/star'), {
      'star.mjs': `import * as lib from 'fixture-lib';\nexport const run = () => lib.greet('star');`,
    });
    write(path.join(root, 'consumers/preload'), { 'setup.js': 'globalThis.ready = true;' });
    write(path.join(root, 'consumers/typed'), {
      'typecheck.js': `if (!require('fixture-lib').greet('').startsWith('hi')) {
        console.error('type error: greet');
        process.exit(1);
      }`,
    });
    const plain = (name: string) => ({ name, source: { path: `consumers/${name}` } });
    write(root, {
      'callerproof.config.json': {
        library: { path: 'v2', baseline: 'path:v1' },
        consumers: [
          plain('star'),
          plain('singleton'),
          plain('random'),
          {
            ...plain('preload'),
            env: { NODE_OPTIONS: '--require ./setup.js', WHO: 'env' },
          },
          { ...plain('typed'), build: ['node', 'typecheck.js'] },
        ],
        runs: { concurrency: 4 },
      },
    });
    result = await run(root);
  });

  it('records calls made through "import * as"', () => {
    expect(changes(result, 'star')).toEqual(['greet value_changed']);
  });

  it('records methods of a ready-made instance', () => {
    expect(changes(result, 'singleton')).toEqual(['types.lookup value_changed']);
  });

  it('reports nothing for results picked at random', () => {
    expect(changes(result, 'random')).toEqual([]);
  });

  it('keeps the consumer environment for tests and replay', () => {
    expect(consumer(result, 'preload').tests?.alreadyFailing).toEqual([]);
    expect(changes(result, 'preload')).toEqual(['greet value_changed']);
    expect(consumer(result, 'preload').divergences[0]?.before.value).toBe('hi env');
  });

  it('calls a build that only the new version breaks a break', () => {
    expect(consumer(result, 'typed').verdict).toBe('broken');
    expect(consumer(result, 'typed').tests?.output).toContain('type error: greet');
  });
});

describe.skipIf(!sandboxAvailable)('a CommonJS library that becomes ESM only', () => {
  it('compares what the consumer import gives it before and after', async () => {
    const root = project({
      v1: { 'index.js': `module.exports = (text) => text.replace(/x/g, '');` },
      v2: {
        'package.json': {
          name: 'fixture-lib',
          version: '2.0.0',
          type: 'module',
          exports: './index.js',
        },
        'index.js': `export default (text) => text.replace(/x/g, '-');`,
      },
      consumers: {
        esm: {
          source: `exports.run = async () => (await import('./use.mjs')).run();`,
          test: testFile(`assert.equal(typeof (await app.run()), 'object');`),
        },
      },
    });
    write(path.join(root, 'consumers/esm'), {
      'use.mjs': `import strip from 'fixture-lib';\nexport const run = () => [strip('plain'), strip('axb')];`,
    });
    const result = await run(root);
    const found = consumer(result, 'esm').divergences;
    expect(found.map((item) => item.kind)).toEqual(['value_changed']);
    expect(found[0]?.repro?.proven).toBe(true);
  });
});
