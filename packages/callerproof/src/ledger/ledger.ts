/** The system of record for runs and for the usage each consumer published. */

import { groupChanges } from '../domain/summary.js';
import type { Contract, Run } from '../domain/types.js';

export interface RunSummary {
  id: string;
  createdAt: string;
  library: Run['library'];
  mode: Run['mode'];
  verdict: Run['verdict'];
  consumers: number;
  /** Consumers broken or changed. Absent in runs stored by an older version. */
  affected?: number;
  changes: number;
}

export interface Ledger {
  saveRun(run: Run): Promise<void>;
  getRun(id: string): Promise<Run | undefined>;
  /** Newest first. */
  listRuns(limit?: number): Promise<RunSummary[]>;
  /** Replaces the previous contract for the same library and consumer. */
  saveContract(contract: Contract): Promise<void>;
  /** `unreadable` collects the names of records that are there and cannot be read. */
  listContracts(library?: string, unreadable?: string[]): Promise<Contract[]>;
  close(): Promise<void>;
}

export const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function summarize(run: Run): RunSummary {
  return {
    id: run.id,
    createdAt: run.createdAt,
    library: run.library,
    mode: run.mode,
    verdict: run.verdict,
    consumers: run.consumers.length,
    affected: run.consumers.filter((c) => c.verdict === 'broken' || c.verdict === 'changed').length,
    changes: groupChanges(run).length,
  };
}
