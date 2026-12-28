/** Typed access to the codec that also runs inside the sandbox. */

import { createRequire } from 'node:module';
import type { Encoded } from './types.js';

interface Codec {
  encode(value: unknown, options?: { mode?: 'args' | 'result' }): Encoded;
  decode(encoded: Encoded, context?: { ref?: (id: string) => unknown }): unknown;
  canonical(encoded: unknown): string;
  GLOBAL_FUNCTIONS: readonly string[];
  LIMITS: Readonly<{ depth: number; nodes: number; string: number; bytes: number }>;
  Unsupported: new (reason: string) => Error & { reason: string };
}

const require = createRequire(import.meta.url);

export const codec = require('../../runtime/codec.cjs') as Codec;
export const canonical = codec.canonical;
