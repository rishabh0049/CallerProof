/**
 * Intentional changes are acknowledged in a file that is committed and reviewed
 * like any other change, so "we meant to break that" leaves a trail.
 */

import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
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
  await writeFile(
    path.join(baseDir, ACCEPTED_FILE),
    `${JSON.stringify({ accepted: sorted }, null, 2)}\n`,
  );
}

export function applyAccepted(divergences: Divergence[], accepted: readonly Accepted[]): void {
  const reasons = new Map(accepted.map((item) => [item.id, item.reason]));
  for (const divergence of divergences) {
    const reason = reasons.get(divergence.id);
    if (reason !== undefined) divergence.accepted = { reason };
  }
}
