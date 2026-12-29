/** Run recorded calls against a harness, surviving calls that hang or crash it. */

import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { Replayed } from '../domain/compare.js';
import { isEncoded } from '../domain/schema.js';
import type { CallRecord, Encoded } from '../domain/types.js';
import { CallerProofError } from '../util/errors.js';
import { redact } from '../util/redact.js';
import { ensureDirectory, readUntrusted } from '../util/safefs.js';
import type { Harness } from './library.js';
import type { Session } from './session.js';

const MAX_RESTARTS = 5;
const IO_DIR = '.callerproof-io';

/**
 * A new directory for one sandbox run, and the only thing that run may write to.
 * Runs happen side by side on the same harness: with a shared writable directory,
 * one could swap a path for a link while the host was working on another's files,
 * and have the host delete or overwrite whatever the link points at.
 */
export async function privateDirectory(harness: Harness): Promise<string> {
  await ensureDirectory(harness.dir, IO_DIR);
  const dir = `${IO_DIR}/${randomUUID()}`;
  await mkdir(path.join(harness.dir, dir));
  return dir;
}

const encoded = z.custom<Encoded>((value) => isEncoded(value));
const lineSchema = z.object({
  id: z.string().optional(),
  started: z.boolean().optional(),
  done: z.boolean().optional(),
  unavailable: z.string().optional(),
  hung: z.boolean().optional(),
  outcome: z
    .object({
      type: z.enum(['return', 'throw', 'resolve', 'reject', 'missing', 'timeout', 'load_error']),
      value: encoded.optional(),
    })
    .optional(),
  argsAfter: z.array(encoded).optional(),
});

export interface ReplayOutput {
  /** Calls without an entry here could not be replayed, or were never reached. */
  results: Map<string, Replayed>;
  /** Calls the replayer refused or could not rebuild. */
  unavailable: Set<string>;
}

export async function replay(
  session: Session,
  harness: Harness,
  records: readonly CallRecord[],
  env: Record<string, string> = {},
): Promise<ReplayOutput> {
  const results = new Map<string, Replayed>();
  const unavailable = new Set<string>();
  if (records.length === 0) return { results, unavailable };
  const skip: string[] = [];
  const known = new Set(records.map((record) => record.id));

  for (let attempt = 0; attempt <= MAX_RESTARTS; attempt++) {
    const dir = await privateDirectory(harness);
    const input = `${dir}/input.json`;
    const output = `${dir}/output.jsonl`;
    await writeFile(
      path.join(harness.dir, input),
      JSON.stringify({ library: harness.name, records, skip }),
      { flag: 'wx' },
    );
    const run = await session.sandbox.run({
      workspace: harness.dir,
      command: ['node', 'replay.cjs', input, output],
      network: false,
      env,
      readOnly: true,
      writable: [dir],
      timeoutMs: session.timeoutMs,
    });
    const text = (await readUntrusted(harness.dir, output, { maxBytes: 64 * 1024 * 1024 })) ?? '';
    let started: string | undefined;
    let hung: string | undefined;
    let done = false;
    for (const line of text.split('\n')) {
      if (!line) continue;
      let parsed: z.infer<typeof lineSchema>;
      try {
        parsed = lineSchema.parse(JSON.parse(line));
      } catch {
        continue;
      }
      if (parsed.done) done = true;
      if (!parsed.id || !known.has(parsed.id)) continue;
      if (parsed.started) {
        started = parsed.id;
        continue;
      }
      if (parsed.hung) {
        hung = parsed.id;
        continue;
      }
      started = undefined;
      if (parsed.unavailable) unavailable.add(parsed.id);
      else if (parsed.outcome) {
        results.set(parsed.id, {
          outcome: parsed.outcome,
          ...(parsed.argsAfter ? { argsAfter: parsed.argsAfter } : {}),
        });
      }
    }
    if (done) return { results, unavailable };
    const stopped = hung ?? started;
    if (!stopped) {
      throw new CallerProofError(
        `Replaying against ${harness.name}@${harness.version} failed:\n${redact(run.stderr).trim().slice(-1000)}`,
      );
    }
    // The whole run ran out of time. That is no one call's fault, so nothing is
    // said about the calls not reached.
    if (!hung && run.timedOut) break;
    // This call took the process down. Note it and carry on.
    results.set(stopped, { outcome: { type: hung ? 'timeout' : 'crash' } });
    skip.push(stopped);
  }
  return { results, unavailable };
}
