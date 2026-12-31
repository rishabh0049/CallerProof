/** Commands that need no sandbox, run as a user would run the built binary. */

import { execFile, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { FileLedger } from '../../src/ledger/file.js';
import { divergence, run } from '../unit/helpers.js';
import { scratch } from './fixtures.js';

const cli = fileURLToPath(new URL('../../dist/cli/main.js', import.meta.url));
const env = { ...process.env, DATABASE_URL: '', NO_COLOR: '1' };

const callerproof = (cwd: string, ...args: string[]) =>
  spawnSync(process.execPath, [cli, ...args], { cwd, env, encoding: 'utf8' });

const accepted = (dir: string) =>
  JSON.parse(readFileSync(path.join(dir, 'callerproof.accepted.json'), 'utf8')).accepted as Array<{
    id: string;
    export?: string;
  }>;

const library = () =>
  scratch({
    'package.json': { name: 'my-lib', version: '1.0.0', scripts: { build: 'tsc' } },
    'app/package.json': { name: 'app' },
    '.git/HEAD': 'ref: refs/heads/main\n',
  });

describe('exit codes', () => {
  it('keeps 1 for "consumers are affected": a usage mistake is 2', () => {
    const dir = scratch();
    expect(callerproof(dir, '--help').status).toBe(0);
    expect(callerproof(dir, '--version').status).toBe(0);
    expect(callerproof(dir, 'frobnicate').status).toBe(2);
    expect(callerproof(dir, 'check', '--fail-on', 'sometimes').status).toBe(2);
    expect(callerproof(dir, 'report').status).toBe(2);
    expect(callerproof(dir, 'runs').stdout).toBe('No runs yet.\n');
  });
});

describe('init', () => {
  it('writes a configuration and a workflow, and never overwrites them', () => {
    const dir = library();
    const first = callerproof(dir, 'init', 'app');
    expect(first.status, first.stderr).toBe(0);
    expect(first.stdout).toContain('.github/workflows/callerproof.yml');
    const config = JSON.parse(readFileSync(path.join(dir, 'callerproof.config.json'), 'utf8'));
    expect(config.consumers).toEqual([{ name: 'app', source: { path: 'app' } }]);
    expect(config.library.build).toEqual(['npm', 'run', 'build']);
    expect(readFileSync(path.join(dir, '.gitignore'), 'utf8')).toContain('.callerproof/');

    const second = callerproof(dir, 'init', 'app');
    expect(second.status).toBe(2);
    expect(second.stderr).toContain('already exists');
  });
});

describe('accept', () => {
  it('takes ids a run reported, and others only with --force', async () => {
    const dir = scratch();
    await new FileLedger(path.join(dir, '.callerproof')).saveRun(run());
    const known = divergence().id;
    const reported = run().consumers[0]?.divergences[0]?.id ?? known;

    const ok = callerproof(dir, 'accept', reported, '-r', 'intended');
    expect(ok.status, ok.stderr).toBe(0);
    expect(accepted(dir)).toMatchObject([{ id: reported, export: 'format' }]);

    const unknown = callerproof(dir, 'accept', 'f'.repeat(16), '-r', 'intended');
    expect(unknown.status).toBe(2);
    expect(unknown.stderr).toContain('No recent run reported');
    expect(callerproof(dir, 'accept', 'f'.repeat(16), '-r', 'x', '--force').status).toBe(0);
    expect(callerproof(dir, 'accept', 'not-an-id', '-r', 'x').status).toBe(2);
    expect(callerproof(dir, 'accept', reported, '-r', '  ').status).toBe(2);
  });

  it('loses nothing when several run at once', async () => {
    const dir = scratch();
    const ids = Array.from({ length: 6 }, (_, i) => String(i).repeat(16));
    await Promise.all(
      ids.map((id) =>
        promisify(execFile)(process.execPath, [cli, 'accept', id, '-r', 'intended'], {
          cwd: dir,
          env,
        }),
      ),
    );
    expect(accepted(dir).map((item) => item.id)).toEqual(ids);
  });
});

describe('doctor', () => {
  it('reports each requirement, and fails only for one that is required', () => {
    const result = callerproof(scratch(), 'doctor');
    for (const name of ['node', 'npm', 'git', 'sandbox', 'ledger', 'memory', 'model']) {
      expect(result.stdout).toMatch(new RegExp(`^(ok|warn|FAIL) +${name} `, 'm'));
    }
    expect(result.status).toBe(result.stdout.includes('FAIL') ? 2 : 0);
  }, 60_000);
});
