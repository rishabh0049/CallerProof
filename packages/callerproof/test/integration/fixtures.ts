/** Libraries and consumers generated on disk, so these tests need no registry. */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { bwrapAvailable, dockerAvailable } from '../../src/sandbox/select.js';

export const sandboxAvailable = (await dockerAvailable()) || (await bwrapAvailable());

export function write(root: string, files: Record<string, string | object>): string {
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(
      path.join(root, file),
      typeof content === 'string' ? content : JSON.stringify(content, null, 2),
    );
  }
  return root;
}

export const scratch = (files: Record<string, string | object> = {}) =>
  write(mkdtempSync(path.join(tmpdir(), 'callerproof-test-')), files);

export interface ConsumerSpec {
  /** Source of index.js. */
  source: string;
  /** Source of test.js, run with node:test. */
  test: string;
}

/**
 * A project with two versions of a library called "fixture-lib" and some
 * consumers, each depending on a tarball of the first version.
 */
export function project(input: {
  v1: Record<string, string | object>;
  v2: Record<string, string | object>;
  consumers: Record<string, ConsumerSpec>;
  config?: object;
}): string {
  const manifest = (version: string) => ({ name: 'fixture-lib', version });
  const root = scratch();
  write(path.join(root, 'v1'), { 'package.json': manifest('1.0.0'), ...input.v1 });
  write(path.join(root, 'v2'), { 'package.json': manifest('2.0.0'), ...input.v2 });
  for (const [name, consumer] of Object.entries(input.consumers)) {
    const dir = path.join(root, 'consumers', name);
    write(dir, {
      'package.json': {
        name,
        version: '1.0.0',
        scripts: { test: 'node --test' },
        dependencies: { 'fixture-lib': 'file:./fixture-lib-1.0.0.tgz' },
      },
      'index.js': consumer.source,
      'index.test.js': consumer.test,
    });
    execFileSync('npm', ['pack', path.join(root, 'v1'), '--pack-destination', dir], {
      stdio: 'pipe',
    });
  }
  write(root, {
    'callerproof.config.json': {
      library: { path: 'v2', baseline: 'path:v1' },
      consumers: Object.keys(input.consumers).map((name) => ({
        name,
        source: { path: `consumers/${name}` },
      })),
      ...input.config,
    },
  });
  return root;
}

export const testFile = (body: string) => `
const test = require('node:test');
const assert = require('node:assert/strict');
const app = require('./index.js');
test('behaves', async () => {
${body}
});
`;
