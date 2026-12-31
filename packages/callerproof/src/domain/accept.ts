/**
 * Intentional changes are acknowledged in a file that is committed and reviewed
 * like any other change, so "we meant to break that" leaves a trail.
 */

import { readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { z } from 'zod';
import { CallerProofError, errorMessage } from '../util/errors.js';
import type { Divergence } from './types.js';

export const ACCEPTED_FILE = 'callerproof.accepted.json';

const acceptedSchema = z.strictObject({
  accepted: z.array(
    z.strictObject({
      id: z.string().regex(/^[0-9a-f]{16}$/),
      reason: z.string().min(1).max(500),
      export: z.string().max(300).optional(),
      at: z.string().max(40).optional(),
    }),
  ),
});

export type Accepted = z.infer<typeof acceptedSchema>['accepted'][number];

export async function loadAccepted(baseDir: string): Promise<Accepted[]> {
  const file = path.join(baseDir, ACCEPTED_FILE);
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new CallerProofError(`Cannot read ${file}: ${errorMessage(error)}`);
  }
  try {
    return acceptedSchema.parse(JSON.parse(text)).accepted;
  } catch (error) {
    throw new CallerProofError(`Invalid ${ACCEPTED_FILE}: ${errorMessage(error)}`);
  }
}

export async function saveAccepted(baseDir: string, accepted: readonly Accepted[]): Promise<void> {
  const sorted = [...accepted].sort((a, b) => a.id.localeCompare(b.id));
  const file = path.join(baseDir, ACCEPTED_FILE);
  // Renamed into place, so that a reader never sees half a file.
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify({ accepted: sorted }, null, 2)}\n`);
  await rename(temporary, file);
}

const LOCK_ATTEMPTS = 200;
/** A lock this old was left by a command that died. */
const STALE_MS = 10_000;

/** Read, change and write as one step, so two commands at once lose nothing. */
export async function updateAccepted(
  baseDir: string,
  change: (current: Accepted[]) => Accepted[],
): Promise<void> {
  const lock = path.join(baseDir, `${ACCEPTED_FILE}.lock`);
  for (let attempt = 0; ; attempt++) {
    try {
      await writeFile(lock, '', { flag: 'wx' });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const age = Date.now() - ((await stat(lock).catch(() => undefined))?.mtimeMs ?? Date.now());
      if (age > STALE_MS) await rm(lock, { force: true });
      else if (attempt >= LOCK_ATTEMPTS) {
        throw new CallerProofError(`${lock} is held by another command`);
      } else await setTimeout(50);
    }
  }
  try {
    await saveAccepted(baseDir, change(await loadAccepted(baseDir)));
  } finally {
    await rm(lock, { force: true });
  }
}

export function applyAccepted(divergences: Divergence[], accepted: readonly Accepted[]): void {
  const reasons = new Map(accepted.map((item) => [item.id, item.reason]));
  for (const divergence of divergences) {
    const reason = reasons.get(divergence.id);
    if (reason !== undefined) divergence.accepted = { reason };
  }
}
