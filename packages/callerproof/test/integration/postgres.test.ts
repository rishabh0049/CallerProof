/**
 * Runs when CALLERPROOF_TEST_DATABASE_URL points at a throwaway database, which CI
 * provides as a service container.
 */

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgresLedger } from '../../src/ledger/postgres.js';
import { contract, divergence, run } from '../unit/helpers.js';

const url = process.env.CALLERPROOF_TEST_DATABASE_URL;

describe.skipIf(!url)('PostgreSQL ledger', () => {
  let ledger: PostgresLedger;
  let admin: pg.Client;

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query(
      'DROP TABLE IF EXISTS callerproof_dependencies, callerproof_contracts, callerproof_runs',
    );
    ledger = new PostgresLedger(url as string);
  });

  afterAll(async () => {
    await ledger?.close();
    await admin?.end();
  });

  it('creates its schema once even when two processes start together', async () => {
    const other = new PostgresLedger(url as string);
    await Promise.all([ledger.listRuns(), other.listRuns()]);
    await other.close();
  });

  it('round trips a run, including text jsonb itself cannot hold', async () => {
    const stored = run({
      consumers: [
        {
          ...(run().consumers[0] as object),
          divergences: [
            divergence({ before: { type: 'return', value: 'nul\u0000 byte \\u0000' } }),
          ],
        } as never,
      ],
    });
    await ledger.saveRun(stored);
    await ledger.saveRun(stored);
    expect(await ledger.getRun(stored.id)).toEqual(stored);
    expect(await ledger.listRuns()).toHaveLength(1);
    expect(await ledger.getRun("x'; DROP TABLE callerproof_runs; --")).toBeUndefined();
  });

  it('replaces a consumer contract and keeps its dependency rows in step', async () => {
    await ledger.saveContract(contract({ consumer: "o'brien" }));
    await ledger.saveContract(contract({ consumer: "o'brien", libraryVersion: '2.0.0' }));
    const contracts = await ledger.listContracts('lib');
    expect(contracts.map((c) => [c.consumer, c.libraryVersion])).toEqual([["o'brien", '2.0.0']]);
    const { rows } = await admin.query(
      'SELECT consumer, calls FROM callerproof_dependencies WHERE library = $1 AND export = $2',
      ['lib', 'format'],
    );
    expect(rows).toEqual([{ consumer: "o'brien", calls: 1 }]);
    expect(await ledger.listContracts("lib' OR '1'='1")).toEqual([]);
  });
});
