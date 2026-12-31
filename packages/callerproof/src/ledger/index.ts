/** Read access to stored runs and contracts, used by the dashboard. */

export { CHANGE_LABELS } from '../domain/compare.js';
export { describeCall, describeChange, describeOutcome, exportName } from '../domain/format.js';
export { PACKAGE_NAME } from '../domain/schema.js';
export {
  type AcceptedGroup,
  acceptedChanges,
  type ChangeGroup,
  candidateLabel,
  groupChanges,
  headline,
  memorySummary,
  plural,
  seconds,
  VERDICT_LABELS,
} from '../domain/summary.js';
export type * from '../domain/types.js';
export { clean } from '../util/sanitize.js';
export { FileLedger } from './file.js';
export { type Ledger, RUN_ID, type RunSummary } from './ledger.js';
export { PostgresLedger } from './postgres.js';
