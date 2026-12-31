/**
 * The layering drawn in docs/architecture.md, enforced. A new dependency between
 * folders has to be added here on purpose.
 */

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SOURCE = fileURLToPath(new URL('../../src/', import.meta.url));

/** What each part of src/ may import from, besides itself and the shared leaves. */
const ALLOWED: Record<string, string[]> = {
  util: [],
  domain: [],
  config: ['domain'],
  sandbox: [],
  runner: ['domain', 'sandbox'],
  workspace: ['domain', 'sandbox'],
  pipeline: ['config', 'domain', 'runner', 'sandbox', 'workspace'],
  report: ['domain'],
  ledger: ['domain'],
  memory: ['domain'],
  investigator: ['config', 'domain', 'memory', 'pipeline'],
};

/** Parts that join the layers together, and may import any of them. */
const ENTRY_POINTS = ['app.ts', 'context.ts', 'index.ts', 'cli', 'mcp'];

const SHARED = ['util', 'version.js', 'version.ts'];

const partOf = (file: string) => path.relative(SOURCE, file).split(path.sep)[0] as string;

function importsOf(file: string): string[] {
  return [...readFileSync(file, 'utf8').matchAll(/(?:from|import\()\s*'(\.[^']+)'/g)].map((match) =>
    path.resolve(path.dirname(file), match[1] as string),
  );
}

const files = readdirSync(SOURCE, { recursive: true, encoding: 'utf8' })
  .filter((file) => file.endsWith('.ts'))
  .map((file) => path.join(SOURCE, file));

describe('layering', () => {
  it('places every file in a known part', () => {
    const known = [...Object.keys(ALLOWED), ...ENTRY_POINTS, ...SHARED];
    expect([...new Set(files.map(partOf))].filter((part) => !known.includes(part))).toEqual([]);
  });

  it('only depends downwards', () => {
    const broken = files.flatMap((file) => {
      const allowed = ALLOWED[partOf(file)];
      if (!allowed) return [];
      return importsOf(file)
        .filter((target) => target.startsWith(SOURCE))
        .map(partOf)
        .filter((part) => ![partOf(file), ...SHARED, ...allowed].includes(part))
        .map((part) => `${path.relative(SOURCE, file)} imports ${part}`);
    });
    expect(broken).toEqual([]);
  });
});
