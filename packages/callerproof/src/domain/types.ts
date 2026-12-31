/** A value encoded by runtime/codec.cjs: plain JSON with `$` tags for non-JSON types. */
export type Encoded =
  null | boolean | number | string | Encoded[] | { $: string; [key: string]: unknown };

export type ModuleFormat = 'cjs' | 'esm';
export type CallKind = 'call' | 'construct' | 'method' | 'read';

export interface Outcome {
  type: 'return' | 'throw' | 'resolve' | 'reject' | 'missing' | 'timeout' | 'crash' | 'load_error';
  value?: Encoded;
}

/** One use of the library, observed while a consumer's tests ran. */
export interface CallRecord {
  id: string;
  entry: string;
  format: ModuleFormat;
  /** Set when an ES module consumer loaded a CommonJS entry. */
  via?: 'import' | undefined;
  kind: CallKind;
  path: string[];
  args: Encoded[];
  self: 'parent' | 'none' | 'instance';
  /** For methods: the record that produced the instance. */
  ref?: string | undefined;
  /** Where the consumer made the call, as file:line. */
  at?: string | undefined;
  outcome: Outcome;
  argsAfter?: Encoded[] | undefined;
}

/** Everything one consumer was seen to rely on, for one library. */
export interface Contract {
  schema: 'callerproof.contract/v1';
  library: string;
  libraryVersion: string;
  consumer: string;
  /** The consumer's package name, when its configured name may differ. */
  package?: string | undefined;
  revision?: string | undefined;
  recordedAt: string;
  calls: CallRecord[];
}

export type ChangeKind =
  | 'removed'
  | 'now_throws'
  | 'no_longer_throws'
  | 'error_changed'
  | 'type_changed'
  | 'value_changed'
  | 'mutation_changed'
  | 'crashed'
  | 'timeout';

export type Severity = 'breaking' | 'changed' | 'minor';

export interface Divergence {
  /** Stable hash of the call and both outcomes. Used to accept a change. */
  id: string;
  kind: ChangeKind;
  severity: Severity;
  consumer: string;
  entry: string;
  export: string;
  at?: string | undefined;
  call: CallRecord;
  before: Outcome;
  after: Outcome;
  /** How the arguments were left on each side, when that is what differs. */
  argsAfter?: { before?: Encoded[] | undefined; after?: Encoded[] | undefined } | undefined;
  /** Standalone script that passes on the old version and fails on the new one. */
  repro?: { script: string; proven: boolean } | undefined;
  accepted?: { reason: string } | undefined;
}

export type TestStatus = 'pass' | 'fail' | 'skip';

/** One run of a consumer's test command. */
export interface TestRun {
  exitCode: number | null;
  timedOut: boolean;
  format: 'tap' | 'jest-json' | 'exit-code';
  results: Map<string, TestStatus>;
  output: string;
}

export interface TestSummary {
  ran: boolean;
  format: 'tap' | 'jest-json' | 'exit-code';
  total: number;
  newlyFailing: string[];
  flaky: string[];
  alreadyFailing: string[];
  /** Tail of the failing candidate output, redacted. */
  output?: string | undefined;
}

export interface CaptureSummary {
  status: 'ok' | 'disabled' | 'not_exercised';
  reason?: string | undefined;
  recorded: number;
  replayed: number;
  /** Excluded because replay did not reproduce what the tests observed. */
  unreproducible: number;
  /** Reproduced on the old version, but could not be compared on the new one. */
  unchecked?: number | undefined;
  skipped: Record<string, number>;
  exports: Record<string, number>;
}

export type ConsumerVerdict = 'broken' | 'changed' | 'inconclusive' | 'unexercised' | 'compatible';

export interface ConsumerResult {
  name: string;
  verdict: ConsumerVerdict;
  reasons: string[];
  tests?: TestSummary | undefined;
  capture: CaptureSummary;
  divergences: Divergence[];
  durationMs: number;
}

export interface Explanation {
  /** Divergence ids this text is about. */
  divergences: string[];
  summary: string;
  reliedUpon: string;
  likelyIntent: 'bugfix' | 'accidental' | 'intentional-change' | 'unknown';
  consumerFix: string;
  maintainerAction: string;
  source: 'model' | 'memory';
  model?: string | undefined;
  /** Inputs the investigator suggested, confirmed by running both versions. */
  probes?: Array<{ call: string; before: string; after: string }> | undefined;
}

export interface SurfaceChange {
  entry: string;
  export: string;
  change: 'removed' | 'added' | 'type_changed';
  usedBy: string[];
}

export interface Run {
  schema: 'callerproof.run/v1';
  id: string;
  createdAt: string;
  durationMs: number;
  tool: { name: 'callerproof'; version: string };
  library: {
    name: string;
    baseline: string;
    candidate: string;
    /** True when the candidate is the working copy rather than a release. */
    workingCopy: boolean;
  };
  mode: 'check' | 'verify';
  verdict: ConsumerVerdict;
  consumers: ConsumerResult[];
  surface: SurfaceChange[];
  explanations: Explanation[];
  warnings: string[];
  /** What shared memory contributed to this run, and what it was given. */
  memory?: MemoryUse | undefined;
}

export interface MemoryUse {
  name: string;
  contractsRead: number;
  contractsShared: number;
  factsShared: number;
  decisionTraced: boolean;
}
