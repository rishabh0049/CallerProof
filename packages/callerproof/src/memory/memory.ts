/**
 * Shared memory between the people and coding agents working on both sides of a
 * dependency. It holds what consumers rely on, what was found and why.
 *
 * Nothing read from memory is trusted as an answer. Contracts are replayed and
 * verified locally, and recalled text is shown as a note, never acted on.
 */

import type { Contract, Explanation, Run } from '../domain/types.js';

export interface TraceStep {
  step: string;
  detail: string;
}

export interface Memory {
  readonly name: string;
  publishContract(contract: Contract): Promise<boolean>;
  /** The newest contract of each consumer. */
  /** `unreadable` collects consumers whose shared record could not be read at all. */
  listContracts(library: string, unreadable?: string[]): Promise<Contract[]>;
  /** Explanations already worked out, keyed by the signature of the change. */
  findExplanations(library: string): Promise<Map<string, Explanation>>;
  saveExplanation(library: string, key: string, explanation: Explanation): Promise<void>;
  /** Short facts that were proven by execution, shared with everyone. */
  publishFacts(library: string, facts: readonly string[], runId: string): Promise<number>;
  /** Related facts from earlier runs. Untrusted text. */
  recall(library: string, query: string): Promise<string[]>;
  recordTrace(run: Run, steps: readonly TraceStep[]): Promise<void>;
  close(): Promise<void>;
}
