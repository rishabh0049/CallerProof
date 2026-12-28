/** Cases that once produced a wrong verdict, leaked, or stalled. */

import { mkdtempSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { gatherContracts } from '../../src/app.js';
import { parseContract } from '../../src/domain/schema.js';
import type { Ledger } from '../../src/ledger/ledger.js';
import type { Memory } from '../../src/memory/memory.js';
import { parseTap } from '../../src/runner/report.js';
import { withReporter } from '../../src/runner/run-tests.js';
import { passwdFile } from '../../src/sandbox/passwd.js';
import { redact } from '../../src/util/redact.js';
import { readUntrusted } from '../../src/util/safefs.js';
import { mdText } from '../../src/util/sanitize.js';
import { resolveExports } from '../../src/workspace/entries.js';
import { call, contract } from './helpers.js';

const scratch = () => mkdtempSync(path.join(tmpdir(), 'callerproof-test-'));

describe('which recorded usage counts', () => {
  const sources = (local: ReturnType<typeof contract>[], shared: typeof local) => ({
    ledger: { listContracts: async () => local } as unknown as Ledger,
    memory: { listContracts: async () => shared } as unknown as Memory,
  });
  const two = [call(), call({ id: 'a:2', args: [2] })];
  const local = contract({ calls: two, recordedAt: '2026-01-01T00:00:00Z' });
  const newer = contract({ recordedAt: '2026-02-01T00:00:00Z' });

  it('keeps the local calls a newer shared record leaves out', async () => {
    const warnings: string[] = [];
    const chosen = await gatherContracts(sources([local], [newer]), 'lib', [], warnings);
    expect(chosen).toEqual([local, newer]);
    expect(warnings[0]).toContain('shared record of web');
  });

  it('keeps them when the shared record swaps them for harmless ones', async () => {
    const swapped = contract({
      calls: [call({ args: [7] }), call({ id: 'a:2', args: [8] })],
      recordedAt: '2026-02-01T00:00:00Z',
    });
    expect(await gatherContracts(sources([local], [swapped]), 'lib')).toContain(local);
  });

  it('takes a newer record that covers every local call', async () => {
    const fuller = contract({
      calls: [...two, call({ id: 'a:3', args: [3] })],
      recordedAt: '2026-02-01T00:00:00Z',
    });
    expect(await gatherContracts(sources([local], [fuller]), 'lib')).toEqual([fuller]);
  });

  it('refuses entries that import() would read as leaving the library', () => {
    for (const entry of ['lib/%2e%2e/other', 'lib/..\\other', 'lib/.\t./other', 'lib/a?b']) {
      expect(() => parseContract(contract({ calls: [call({ entry })] })), entry).toThrow();
    }
  });

  it('ignores a shared record that is empty or dated in the future', async () => {
    for (const bad of [
      contract({ calls: [], recordedAt: '2026-02-01T00:00:00Z' }),
      contract({ recordedAt: '9999-01-01T00:00:00Z' }),
    ]) {
      const [chosen] = await gatherContracts(sources([local], [bad]), 'lib');
      expect(chosen?.calls).toHaveLength(2);
    }
  });

  it('always takes a contract that was handed over', async () => {
    const given = contract({ recordedAt: '2020-01-01T00:00:00Z' });
    const [chosen] = await gatherContracts(sources([local], [newer]), 'lib', [given]);
    expect(chosen).toBe(given);
  });

  it('refuses a record dated with something other than a time', () => {
    expect(() => parseContract(contract({ recordedAt: 'zzzz' }))).toThrow();
  });
});

describe('text from third parties', () => {
  it('cannot mention people through an HTML entity', () => {
    expect(mdText('&commat;octocat')).toBe('&amp;commat;octocat');
  });

  it('does not stall on crafted input', () => {
    const started = Date.now();
    redact('a.'.repeat(200_000));
    redact('-eyJaaaaaaaa'.repeat(20_000));
    parseTap(`ok 1 ${' '.repeat(200_000)}x`);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('reads the start of an oversized file when asked to', async () => {
    const dir = scratch();
    writeFileSync(path.join(dir, 'log'), 'abcdef');
    expect(await readUntrusted(dir, 'log', { maxBytes: 3 })).toBeUndefined();
    expect(await readUntrusted(dir, 'log', { maxBytes: 3, truncate: true })).toBe('abc');
  });
});

describe('test commands', () => {
  const plan = (runner: 'jest' | 'node', script: string) =>
    withReporter(['npm', 'test'], runner, 'auto', script);

  it('does not hand reporter flags to whatever follows the runner', () => {
    expect(plan('jest', 'jest && eslint .')).toMatchObject({
      command: ['npm', 'test'],
      format: 'exit-code',
    });
    expect(plan('jest', 'tsc && jest').command).toContain('--json');
  });

  it('leaves a script that chose its own Node reporter alone', () => {
    expect(plan('node', 'node --test --test-reporter=spec').env).toEqual({});
  });
});

describe('the sandbox user file', () => {
  it('is not replaced once written, which Docker Desktop cannot mount', () => {
    const file = passwdFile(4242, 4242);
    const past = new Date('2020-01-01T00:00:00Z');
    utimesSync(file, past, past);
    const before = statSync(file);
    expect(passwdFile(4242, 4242)).toBe(file);
    expect(statSync(file)).toMatchObject({ ino: before.ino, mtimeMs: before.mtimeMs });
  });
});

describe('export conditions', () => {
  it('follows "module-sync" as Node does', () => {
    const exportsField = { 'module-sync': './index.mjs', require: './index.cjs' };
    const conditions = new Set(['require', 'node', 'module-sync']);
    expect(resolveExports(exportsField, '.', conditions)).toBe('./index.mjs');
  });
});
