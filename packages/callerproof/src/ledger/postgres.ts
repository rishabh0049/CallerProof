/**
 * PostgreSQL (or YugabyteDB) ledger for teams: history across machines, and
 * the question "who depends on this export?" answered with one indexed query.
 */

import pg from 'pg';
import { parseContract } from '../domain/schema.js';
import type { Contract, Run } from '../domain/types.js';
import { CallerProofError, errorMessage } from '../util/errors.js';
import { log } from '../util/log.js';
import { type Ledger, RUN_ID, type RunSummary, summarize } from './ledger.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS callerproof_runs (
  id          uuid PRIMARY KEY,
  library     text        NOT NULL,
  created_at  timestamptz NOT NULL,
  summary     jsonb       NOT NULL,
  -- Kept as text: jsonb rejects the NUL escape that library output can contain.
  document    text        NOT NULL
);
CREATE INDEX IF NOT EXISTS callerproof_runs_newest ON callerproof_runs (created_at DESC);

CREATE TABLE IF NOT EXISTS callerproof_contracts (
  library     text        NOT NULL,
  consumer    text        NOT NULL,
  recorded_at timestamptz NOT NULL,
  document    text        NOT NULL,
  PRIMARY KEY (library, consumer)
);

CREATE TABLE IF NOT EXISTS callerproof_dependencies (
  library   text    NOT NULL,
  export    text    NOT NULL,
  consumer  text    NOT NULL,
  calls     integer NOT NULL,
  PRIMARY KEY (library, export, consumer),
  FOREIGN KEY (library, consumer) REFERENCES callerproof_contracts (library, consumer) ON DELETE CASCADE
);`;

export class PostgresLedger implements Ledger {
  private readonly pool: pg.Pool;
  private ready: Promise<void> | undefined;

  constructor(connectionString: string) {
    this.pool = new pg.Pool({
      connectionString,
      max: 5,
      connectionTimeoutMillis: 10_000,
      statement_timeout: 30_000,
    });
    this.pool.on('error', (error) => {
      log.error('PostgresLedger', 'Idle connection failed', { error: errorMessage(error) });
    });
  }

  private migrate(): Promise<void> {
    this.ready ??= this.transaction(async (client) => {
      // Two processes starting at once must not race to create the tables.
      await client.query('SELECT pg_advisory_xact_lock($1)', [0x68797275]);
      await client.query(SCHEMA);
    }).catch((error) => {
      this.ready = undefined;
      throw new CallerProofError(`Cannot prepare the database: ${errorMessage(error)}`);
    });
    return this.ready;
  }

  private async transaction(work: (client: pg.PoolClient) => Promise<void>): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await work(client);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async saveRun(run: Run): Promise<void> {
    await this.migrate();
    await this.pool.query(
      `INSERT INTO callerproof_runs (id, library, created_at, summary, document)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (id) DO UPDATE SET summary = EXCLUDED.summary, document = EXCLUDED.document`,
      [
        run.id,
        run.library.name,
        run.createdAt,
        JSON.stringify(summarize(run)),
        JSON.stringify(run),
      ],
    );
  }

  async getRun(id: string): Promise<Run | undefined> {
    if (!RUN_ID.test(id)) return undefined;
    await this.migrate();
    const { rows } = await this.pool.query<{ document: string }>(
      'SELECT document FROM callerproof_runs WHERE id = $1',
      [id],
    );
    return rows[0] ? (JSON.parse(rows[0].document) as Run) : undefined;
  }

  async listRuns(limit = 50): Promise<RunSummary[]> {
    await this.migrate();
    const { rows } = await this.pool.query<{ summary: RunSummary }>(
      'SELECT summary FROM callerproof_runs ORDER BY created_at DESC LIMIT $1',
      [Math.min(Math.max(1, limit), 500)],
    );
    return rows.map((row) => row.summary);
  }

  async saveContract(contract: Contract): Promise<void> {
    await this.migrate();
    const usage = new Map<string, number>();
    for (const call of contract.calls) {
      const name = call.path.join('.') || '(default)';
      usage.set(name, (usage.get(name) ?? 0) + 1);
    }
    await this.transaction(async (client) => {
      await client.query(
        `INSERT INTO callerproof_contracts (library, consumer, recorded_at, document)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (library, consumer)
         DO UPDATE SET recorded_at = EXCLUDED.recorded_at, document = EXCLUDED.document`,
        [contract.library, contract.consumer, contract.recordedAt, JSON.stringify(contract)],
      );
      await client.query(
        'DELETE FROM callerproof_dependencies WHERE library = $1 AND consumer = $2',
        [contract.library, contract.consumer],
      );
      await client.query(
        `INSERT INTO callerproof_dependencies (library, export, consumer, calls)
         SELECT $1, export, $2, calls FROM unnest($3::text[], $4::int[]) AS t(export, calls)`,
        [contract.library, contract.consumer, [...usage.keys()], [...usage.values()]],
      );
    });
  }

  async listContracts(library?: string, unreadable: string[] = []): Promise<Contract[]> {
    await this.migrate();
    const { rows } = await this.pool.query<{ consumer: string; document: string }>(
      `SELECT consumer, document FROM callerproof_contracts
       WHERE $1::text IS NULL OR library = $1
       ORDER BY library, consumer`,
      [library ?? null],
    );
    return rows.flatMap((row) => {
      try {
        return [parseContract(JSON.parse(row.document))];
      } catch (error) {
        log.warn('listContracts', 'Ignoring an invalid contract', { error: errorMessage(error) });
        unreadable.push(row.consumer);
        return [];
      }
    });
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
