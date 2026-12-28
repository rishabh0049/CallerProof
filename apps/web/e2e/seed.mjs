/**
 * Writes test data for the end-to-end tests. Much of it is hostile on purpose:
 * names, messages and arguments come from third-party code in real use.
 */

import { FileLedger } from 'callerproof/ledger';
import { LEDGER_DIR, RUN_ID, SCRIPT } from './fixtures.mjs';

const injection = '<img src=x onerror="window.__pwned=1">';

const call = {
  id: 'call-1',
  entry: 'fixture-lib',
  format: 'cjs',
  kind: 'call',
  path: ['format'],
  args: [SCRIPT, 'right\u202eto-left'],
  self: 'parent',
  at: 'src/money.js:4',
  outcome: { type: 'return', value: '$-5.00' },
};

const divergence = {
  id: '0123456789abcdef',
  kind: 'value_changed',
  severity: 'changed',
  consumer: injection,
  entry: 'fixture-lib',
  export: 'format',
  at: 'src/money.js:4',
  call,
  before: { type: 'return', value: '$-5.00' },
  after: { type: 'return', value: '-$5.00' },
  repro: { script: `// ${SCRIPT}\nconst lib = require('fixture-lib');`, proven: true },
};

const run = {
  schema: 'callerproof.run/v1',
  id: RUN_ID,
  createdAt: '2026-03-01T10:00:00.000Z',
  durationMs: 4200,
  tool: { name: 'callerproof', version: '0.1.0' },
  library: { name: 'fixture-lib', baseline: '1.0.0', candidate: '1.0.0', workingCopy: true },
  mode: 'check',
  verdict: 'changed',
  consumers: [
    {
      name: injection,
      verdict: 'changed',
      reasons: ['1 recorded call behaves differently'],
      tests: {
        ran: true,
        format: 'tap',
        total: 2,
        newlyFailing: [`formats ${SCRIPT}`],
        flaky: [],
        alreadyFailing: [],
        output: SCRIPT,
      },
      capture: {
        status: 'ok',
        recorded: 1,
        replayed: 1,
        unreproducible: 0,
        skipped: {},
        exports: { format: 1 },
      },
      divergences: [divergence],
      durationMs: 1000,
    },
  ],
  surface: [{ entry: 'fixture-lib', export: 'legacy', change: 'removed', usedBy: [injection] }],
  explanations: [
    {
      divergences: [divergence.id],
      summary: `The sign moved. [click](javascript:alert(1)) ${SCRIPT}`,
      reliedUpon: 'the position of the minus sign',
      likelyIntent: 'bugfix',
      consumerFix: 'Format the sign separately.',
      maintainerAction: 'Note it in the changelog.',
      source: 'model',
      model: 'test-model',
    },
  ],
  warnings: [`Shared memory is unreachable ${injection}`],
};

const ledger = new FileLedger(LEDGER_DIR);
await ledger.saveRun(run);
await ledger.saveContract({
  schema: 'callerproof.contract/v1',
  library: 'fixture-lib',
  libraryVersion: '1.0.0',
  consumer: injection,
  recordedAt: '2026-03-01T10:00:00.000Z',
  calls: [call],
});
