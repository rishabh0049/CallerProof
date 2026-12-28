import type {
  CallRecord,
  CaptureSummary,
  Contract,
  Divergence,
  Run,
  TestSummary,
} from '../../src/domain/types.js';

export function call(overrides: Partial<CallRecord> = {}): CallRecord {
  return {
    id: 'a:1',
    entry: 'lib',
    format: 'cjs',
    kind: 'call',
    path: ['format'],
    args: [1],
    self: 'parent',
    outcome: { type: 'return', value: '1' },
    ...overrides,
  };
}

export function capture(overrides: Partial<CaptureSummary> = {}): CaptureSummary {
  return {
    status: 'ok',
    recorded: 1,
    replayed: 1,
    unreproducible: 0,
    skipped: {},
    exports: {},
    ...overrides,
  };
}

export function tests(overrides: Partial<TestSummary> = {}): TestSummary {
  return {
    ran: true,
    format: 'tap',
    total: 2,
    newlyFailing: [],
    flaky: [],
    alreadyFailing: [],
    ...overrides,
  };
}

export function divergence(overrides: Partial<Divergence> = {}): Divergence {
  return {
    id: '0123456789abcdef',
    kind: 'now_throws',
    severity: 'breaking',
    consumer: 'web',
    entry: 'lib',
    export: 'format',
    at: 'src/a.js:3',
    call: call(),
    before: { type: 'return', value: '1' },
    after: { type: 'throw', value: { $: 'error', name: 'TypeError', message: 'bad' } },
    repro: { script: 'process.exit(0)', proven: true },
    ...overrides,
  };
}

export function run(overrides: Partial<Run> = {}): Run {
  return {
    schema: 'callerproof.run/v1',
    id: '00000000-0000-4000-8000-000000000001',
    createdAt: '2026-01-01T00:00:00.000Z',
    durationMs: 1200,
    tool: { name: 'callerproof', version: '0.1.0' },
    library: { name: 'lib', baseline: '1.0.0', candidate: '1.1.0', workingCopy: true },
    mode: 'check',
    verdict: 'changed',
    consumers: [
      {
        name: 'web',
        verdict: 'changed',
        reasons: ['1 recorded call behaves differently'],
        tests: tests(),
        capture: capture(),
        divergences: [divergence()],
        durationMs: 10,
      },
    ],
    surface: [],
    explanations: [],
    warnings: [],
    ...overrides,
  };
}

export function contract(overrides: Partial<Contract> = {}): Contract {
  return {
    schema: 'callerproof.contract/v1',
    library: 'lib',
    libraryVersion: '1.0.0',
    consumer: 'web',
    recordedAt: '2026-01-01T00:00:00.000Z',
    calls: [call()],
    ...overrides,
  };
}
