import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseJestJson, parseTap } from '../../src/runner/report.js';
import { detectRunner, withReporter } from '../../src/runner/run-tests.js';
import { findEntries, resolveExports } from '../../src/workspace/entries.js';
import {
  copiesToSwap,
  dependenciesDiffer,
  findImports,
  findPackageCopies,
  swapLibrary,
} from '../../src/workspace/tree.js';

function tree(files: Record<string, string | object>): string {
  const root = mkdtempSync(path.join(tmpdir(), 'callerproof-test-'));
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(
      path.join(root, file),
      typeof content === 'string' ? content : JSON.stringify(content),
    );
  }
  return root;
}

describe('resolveExports', () => {
  const require = new Set(['require', 'node']);
  const resolve = (field: unknown, subpath = '.') => resolveExports(field, subpath, require);

  it('handles the shapes packages use', () => {
    expect(resolve('./main.js')).toBe('./main.js');
    expect(resolve({ import: './a.mjs', require: './a.cjs' })).toBe('./a.cjs');
    expect(resolve({ '.': { node: { require: './n.cjs' }, default: './d.js' } })).toBe('./n.cjs');
    expect(resolve({ '.': ['not-relative', './b.js'] })).toBe('./b.js');
    expect(resolve({ './*': './lib/*.js', './x/*': './x/*.cjs' }, './x/y')).toBe('./x/y.cjs');
    expect(resolve({ './*': './lib/*.js' }, './parse')).toBe('./lib/parse.js');
  });

  it('prefers the more specific of two patterns with the same prefix, as Node does', () => {
    const field = { './*': './dist/*.js', './*.js': './dist/*.js' };
    expect(resolve(field, './a.js')).toBe('./dist/a.js');
    expect(resolve(field, './a')).toBe('./dist/a.js');
  });

  it('refuses blocked subpaths and targets that leave the package', () => {
    expect(resolve({ './*': './lib/*.js', './internal/*': null }, './internal/x')).toBeNull();
    expect(resolve('../outside.js')).toBeUndefined();
    expect(resolve('./node_modules/x/index.js')).toBeUndefined();
    expect(resolve({ './a': './a.js' }, './b')).toBeUndefined();
  });
});

describe('findEntries', () => {
  it('finds both builds of a dual package and imported subpaths', async () => {
    const root = tree({
      'package.json': {
        name: 'lib',
        exports: {
          '.': { import: './esm/index.mjs', require: './index.js' },
          './util': './util.js',
        },
      },
      'index.js': '',
      'esm/index.mjs': '',
      'util.js': '',
    });
    expect(await findEntries(root, 'lib', ['lib/util', 'other'])).toEqual([
      { specifier: 'lib', format: 'cjs', file: 'index.js' },
      { specifier: 'lib', format: 'esm', file: path.join('esm', 'index.mjs') },
      { specifier: 'lib/util', format: 'cjs', file: 'util.js' },
    ]);
  });

  it('probes files the way require does and respects "type"', async () => {
    const root = tree({
      'package.json': { name: 'lib', type: 'module', main: 'dist/main' },
      'dist/main.js': '',
    });
    expect(await findEntries(root, 'lib', [])).toEqual([
      { specifier: 'lib', format: 'esm', file: path.join('dist', 'main.js') },
    ]);
  });

  it('ignores an entry that is a symlink out of the package', async () => {
    const root = tree({ 'package.json': { name: 'lib' } });
    const outside = tree({ 'secret.js': '' });
    symlinkSync(path.join(outside, 'secret.js'), path.join(root, 'index.js'));
    expect(await findEntries(root, 'lib', [])).toEqual([]);
  });
});

describe('installed trees', () => {
  const layout = () =>
    tree({
      'package.json': { name: 'app' },
      'src/a.js': "require('lib/deep/parse'); import x from \"lib/other\"; require('library/x')",
      'node_modules/lib/package.json': { name: 'lib', version: '1.0.0' },
      'node_modules/lib/index.js': 'old',
      'node_modules/lib/stale.js': 'old',
      'node_modules/dep/package.json': { name: 'dep' },
      'node_modules/dep/node_modules/lib/package.json': { name: 'lib', version: '0.9.0' },
      'node_modules/@scope/pkg/package.json': { name: '@scope/pkg' },
    });

  it('finds every copy and never follows a symlink', async () => {
    const root = layout();
    const outside = tree({ 'package.json': { name: 'lib' } });
    mkdirSync(path.join(root, 'node_modules', 'aliased'), { recursive: true });
    symlinkSync(outside, path.join(root, 'node_modules', 'linked'));
    // The copy the project itself loads comes first.
    expect(await findPackageCopies(root, 'lib')).toEqual([
      path.join('node_modules', 'lib'),
      path.join('node_modules', 'dep', 'node_modules', 'lib'),
    ]);
    expect(await findPackageCopies(root, '@scope/pkg')).toHaveLength(1);
  });

  it('finds the subpaths the consumer imports', async () => {
    const { specifiers } = await findImports(layout(), 'lib');
    expect(specifiers).toEqual(['lib/deep/parse', 'lib/other']);
  });

  it('finds the names the consumer imports', async () => {
    const root = tree({
      'src/a.mjs': "import def, { TIMEOUT, parse as read } from 'lib';\nimport { x } from 'other';",
      'src/b.ts': "const { LIMIT: max } = await import('lib/extra');",
    });
    expect((await findImports(root, 'lib')).names).toEqual(['LIMIT', 'TIMEOUT', 'parse']);
  });

  it('never follows a link planted where dependencies are nested', async () => {
    const outside = tree({ 'dep/keep.txt': 'untouched' });
    const root = tree({ 'node_modules/lib/package.json': { name: 'lib' } });
    mkdirSync(path.join(root, 'node_modules/lib/node_modules'));
    symlinkSync(outside, path.join(root, 'node_modules/lib/node_modules/@evil'));
    const harness = tree({
      'node_modules/lib/package.json': { name: 'lib', version: '2.0.0' },
      'node_modules/@evil/dep/package.json': { name: '@evil/dep' },
    });
    await swapLibrary({
      root,
      copies: ['node_modules/lib'],
      harness,
      name: 'lib',
      withDependencies: true,
    });
    expect(readFileSync(path.join(outside, 'dep/keep.txt'), 'utf8')).toBe('untouched');
    expect(readdirSync(path.join(outside, 'dep'))).toEqual(['keep.txt']);
    const nested = path.join(root, 'node_modules/lib/node_modules/@evil');
    expect(readdirSync(nested)).toEqual(['dep']);
  });

  it('finds copies installed by a workspace package', async () => {
    const root = tree({ 'packages/app/node_modules/lib/package.json': { name: 'lib' } });
    expect(await findPackageCopies(root, 'lib')).toEqual([
      path.join('packages', 'app', 'node_modules', 'lib'),
    ]);
  });

  it('leaves another major version of the library alone', async () => {
    const root = tree({
      'node_modules/lib/package.json': { name: 'lib', version: '2.1.0' },
      'node_modules/a/node_modules/lib/package.json': { name: 'lib', version: '2.0.0' },
      'node_modules/b/node_modules/lib/package.json': { name: 'lib', version: '1.9.0' },
    });
    const copies = await findPackageCopies(root, 'lib');
    expect(await copiesToSwap(root, copies)).toEqual([
      path.join('node_modules', 'lib'),
      path.join('node_modules', 'a', 'node_modules', 'lib'),
    ]);
  });

  it('nests the neighbours of a scoped library, but not the library', async () => {
    const root = tree({ 'node_modules/@s/lib/package.json': { name: '@s/lib' } });
    const harness = tree({
      'node_modules/@s/lib/package.json': { name: '@s/lib', version: '2.0.0' },
      'node_modules/@s/util/package.json': { name: '@s/util' },
    });
    await swapLibrary({
      root,
      copies: ['node_modules/@s/lib'],
      harness,
      name: '@s/lib',
      withDependencies: true,
    });
    const nested = path.join(root, 'node_modules/@s/lib/node_modules/@s');
    expect(readdirSync(nested)).toEqual(['util']);
  });

  it('replaces the library files and adds its new dependencies beneath it', async () => {
    const root = layout();
    const harness = tree({
      'node_modules/lib/package.json': { name: 'lib', version: '2.0.0' },
      'node_modules/lib/index.js': 'new',
      'node_modules/helper/package.json': { name: 'helper' },
    });
    await swapLibrary({
      root,
      copies: ['node_modules/lib'],
      harness,
      name: 'lib',
      withDependencies: true,
    });
    const read = (file: string) => readFileSync(path.join(root, 'node_modules/lib', file), 'utf8');
    expect(read('index.js')).toBe('new');
    expect(read('node_modules/helper/package.json')).toContain('helper');
    expect(() => read('stale.js')).toThrow();
  });

  it('compares only the dependencies that are installed with a package', () => {
    expect(dependenciesDiffer({ dependencies: { a: '1' } }, { dependencies: { a: '1' } })).toBe(
      false,
    );
    expect(dependenciesDiffer({ devDependencies: { a: '1' } }, {})).toBe(false);
    expect(dependenciesDiffer({ dependencies: { a: '1' } }, { dependencies: { a: '2' } })).toBe(
      true,
    );
    expect(dependenciesDiffer({}, { peerDependencies: { a: '1' } })).toBe(true);
  });
});

describe('test reports', () => {
  it('reads what node:test really prints', () => {
    const root = tree({
      'a.test.js': `
        const test = require('node:test');
        const assert = require('node:assert');
        test.describe('suite', () => {
          test('passes', () => {});
          test('fails', () => { assert.strictEqual('ok 9 - fake', 'not ok 10 - fake'); });
        });
        test('skipped', { skip: true }, () => {});
        test('has # hash', () => {});
      `,
    });
    let output = '';
    try {
      execFileSync(process.execPath, ['--test', '--test-reporter=tap', 'a.test.js'], {
        cwd: root,
        env: { PATH: process.env.PATH },
      });
    } catch (error) {
      output = String((error as { stdout: Buffer }).stdout);
    }
    const results = parseTap(output);
    expect([...results].map(([name, status]) => [name.replace(/\\/g, ''), status])).toEqual([
      ['suite › passes', 'pass'],
      ['suite › fails', 'fail'],
      ['skipped', 'skip'],
      ['has # hash', 'pass'],
    ]);
  });

  it('keeps tests with the same name apart', () => {
    expect([...parseTap('ok 1 - a\nnot ok 2 - a\n').keys()]).toEqual(['a', 'a (2)']);
  });

  it('reads a jest report, including a file that fails to load', () => {
    const report = {
      testResults: [
        { name: '/work/a.test.js', assertionResults: [{ fullName: 'adds', status: 'passed' }] },
        { name: '/work/b.test.js', status: 'failed', assertionResults: [] },
      ],
    };
    expect([...(parseJestJson(JSON.stringify(report), '/work') ?? [])]).toEqual([
      ['a.test.js › adds', 'pass'],
      ['b.test.js › (file failed to run)', 'fail'],
    ]);
    expect(parseJestJson('{', '/work')).toBeUndefined();
    expect(parseJestJson('{}', '/work')).toBeUndefined();
  });

  it('recognises the runner behind an npm script and adds its reporter', () => {
    expect(detectRunner(['npm', 'test'], { test: 'jest --ci' })).toBe('jest');
    expect(detectRunner(['npm', 'run', 'unit'], { unit: 'vitest run' })).toBe('vitest');
    expect(detectRunner(['npm', 'test'], { test: 'mocha --bail test/' })).toBe('mocha');
    expect(detectRunner(['npm', 'test'], { test: 'node --test' })).toBe('node');
    expect(detectRunner(['npm', 'test'], { test: 'tsc && ./run.sh' })).toBe('unknown');
    expect(withReporter(['npm', 'test'], 'jest', 'auto').command).toContain('--');
    expect(withReporter(['npx', 'jest'], 'jest', 'auto').command).not.toContain('--');
    expect(withReporter(['npm', 'test'], 'node', 'auto').env.NODE_OPTIONS).toContain('tap');
    expect(withReporter(['npm', 'test'], 'jest', 'exit-code').command).toEqual(['npm', 'test']);
  });
});
