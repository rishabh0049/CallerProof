/**
 * Validation for data that crosses a trust boundary: records written by
 * sandboxed code, and contracts read from disk or shared memory.
 */

import { isBuiltin } from 'node:module';
import { z } from 'zod';
import type { CallRecord, Contract, Encoded } from './types.js';

// A leading "-" is legal on the registry but would be read as a flag by npm.
export const PACKAGE_NAME = /^(?:@[a-z0-9~][a-z0-9-._~]*\/)?[a-z0-9~][a-z0-9-._~]*$/;

const MAX_ENCODED_DEPTH = 16;
const FORBIDDEN_SEGMENTS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'caller',
  'arguments',
]);

export function isEncoded(value: unknown, depth = 0): value is Encoded {
  if (depth > MAX_ENCODED_DEPTH * 3) return false;
  if (value === null) return true;
  switch (typeof value) {
    case 'boolean':
    case 'string':
    case 'number':
      return true;
    case 'object':
      return Object.values(value as object).every((item) => isEncoded(item, depth + 1));
    default:
      return false;
  }
}

const encoded = z.custom<Encoded>((value) => isEncoded(value), 'invalid encoded value');

const exportPath = z
  .array(
    z
      .string()
      .max(200)
      .refine((segment) => !FORBIDDEN_SEGMENTS.has(segment), 'forbidden export path'),
  )
  .max(4);

const outcome = z.object({
  type: z.enum(['return', 'throw', 'resolve', 'reject']),
  value: encoded.optional(),
});

export const callRecordSchema = z.object({
  id: z.string().max(100),
  entry: z.string().max(300),
  format: z.enum(['cjs', 'esm']),
  /** Set when an ES module consumer loaded a CommonJS entry. */
  via: z.literal('import').optional(),
  kind: z.enum(['call', 'construct', 'method', 'read']),
  path: exportPath,
  args: z.array(encoded).max(32),
  self: z.enum(['parent', 'none', 'instance']),
  ref: z.string().max(100).optional(),
  at: z.string().max(300).optional(),
  outcome,
  argsAfter: z.array(encoded).max(32).optional(),
});

export const captureLineSchema = z.union([
  z.object({
    kind: z.literal('load'),
    entry: z.string().max(300),
    format: z.enum(['cjs', 'esm']),
    exports: z.array(z.string().max(300)).max(500),
  }),
  z.object({
    kind: z.literal('skip'),
    entry: z.string().max(300),
    path: z.string().max(300),
    reason: z.string().max(50),
  }),
  callRecordSchema,
]);

export const contractSchema = z.object({
  schema: z.literal('callerproof.contract/v1'),
  library: z.string().max(214).regex(PACKAGE_NAME),
  libraryVersion: z.string().max(100),
  consumer: z.string().min(1).max(100),
  package: z.string().max(214).optional(),
  revision: z.string().max(100).optional(),
  // Compared to pick the newest, so only real timestamps may take part.
  recordedAt: z.iso.datetime({ offset: true }),
  calls: z.array(callRecordSchema).max(2000),
});

export function entryBelongsTo(entry: string, library: string): boolean {
  if (entry !== library && !entry.startsWith(`${library}/`)) return false;
  // Plain names only: "%2e%2e" and the like mean ".." to import().
  return entry
    .split('/')
    .every((part) => /^[\w.@~+$-]+$/.test(part) && !['.', '..', 'node_modules'].includes(part));
}

/** Parse a contract and reject calls that point outside the library it claims to describe. */
export function parseContract(input: unknown): Contract {
  const contract = contractSchema.parse(input);
  if (isBuiltin(contract.library)) throw new Error(`"${contract.library}" is a Node.js built-in`);
  // Results are filed by id, so a repeated one could overwrite another call's result.
  if (new Set(contract.calls.map((call) => call.id)).size !== contract.calls.length) {
    throw new Error('two calls have the same id');
  }
  for (const call of contract.calls) {
    if (!entryBelongsTo(call.entry, contract.library)) {
      throw new Error(`call "${call.id}" targets "${call.entry}", outside "${contract.library}"`);
    }
  }
  return contract as Contract;
}

export type ParsedCall = CallRecord;
