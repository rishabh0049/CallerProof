import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { installConsumer } from '../../src/pipeline/consumer.js';
import type { Session } from '../../src/pipeline/session.js';

interface Answer {
  code: number;
  stderr?: string;
  timedOut?: boolean;
}

/** A session whose npm gives the listed answers, one per attempt. */
function npmAnswering(...answers: Answer[]) {
  const ran: string[] = [];
  const session = {
    installScripts: false,
    timeoutMs: 1000,
    sandbox: {
      cacheMount: () => '/cache',
      async run({ command }: { command: string[] }) {
        ran.push(command.join(' ').replace(' --ignore-scripts', ''));
        const answer = answers[ran.length - 1] ?? { code: 1 };
        return { stdout: '', stderr: '', timedOut: false, ...answer };
      },
    },
  } as unknown as Session;
  return { session, ran };
}

function consumer(...files: string[]): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'callerproof-test-'));
  for (const file of ['package.json', ...files]) writeFileSync(path.join(dir, file), '{}');
  return dir;
}

const ok = { code: 0 };
const failed = { code: 1 };
const conflict = { code: 1, stderr: 'npm error code ERESOLVE' };

describe('installing a consumer', () => {
  it('stops at the first attempt that works', async () => {
    const { session, ran } = npmAnswering(ok);
    await installConsumer(session, consumer('package-lock.json'));
    expect(ran).toEqual(['npm ci']);
  });

  it('falls back step by step when the lockfile cannot be installed', async () => {
    const { session, ran } = npmAnswering(failed, failed, conflict, ok);
    await installConsumer(session, consumer('package-lock.json'));
    expect(ran).toEqual([
      'npm ci',
      'npm ci --legacy-peer-deps',
      'npm install',
      'npm install --legacy-peer-deps',
    ]);
  });

  it('relaxes peer dependencies only when they are what conflicts', async () => {
    const resolved = npmAnswering(conflict, ok);
    await installConsumer(resolved.session, consumer());
    expect(resolved.ran).toEqual(['npm install', 'npm install --legacy-peer-deps']);

    const other = npmAnswering(failed);
    await expect(installConsumer(other.session, consumer())).rejects.toThrow(
      'Installing the consumer failed',
    );
    expect(other.ran).toEqual(['npm install']);
  });

  it('forces past a demand for a newer npm', async () => {
    const { session, ran } = npmAnswering({ code: 1, stderr: 'EBADDEVENGINES' }, ok);
    await installConsumer(session, consumer());
    expect(ran).toEqual(['npm install', 'npm install --force']);
  });

  it('does not retry an install that ran out of time', async () => {
    const { session, ran } = npmAnswering({ code: 1, timedOut: true });
    await expect(installConsumer(session, consumer('package-lock.json'))).rejects.toThrow(
      'timed out',
    );
    expect(ran).toEqual(['npm ci']);
  });

  it('refuses what npm cannot install, before running anything', async () => {
    const { session, ran } = npmAnswering(ok);
    const dir = consumer();
    writeFileSync(path.join(dir, 'package.json'), '{"dependencies":{"lib":"workspace:*"}}');
    await expect(installConsumer(session, dir)).rejects.toThrow('pnpm workspaces');
    expect(ran).toEqual([]);
  });

  it('does not take a script name for a workspace dependency', async () => {
    const { session, ran } = npmAnswering(ok);
    const dir = consumer();
    writeFileSync(path.join(dir, 'package.json'), '{"scripts":{"catalog:sync":"node sync.js"}}');
    await installConsumer(session, dir);
    expect(ran).toEqual(['npm install']);
  });
});
