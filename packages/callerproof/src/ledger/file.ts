/** Plain JSON files: nothing to set up, easy to upload as a CI artifact. */

import { randomBytes } from 'node:crypto';
import { mkdir, open, readdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseContract } from '../domain/schema.js';
import type { Contract, Run } from '../domain/types.js';
import { CallerProofError, errorMessage } from '../util/errors.js';
import { log } from '../util/log.js';
import { slug } from '../util/sanitize.js';
import { type Ledger, RUN_ID, type RunSummary, summarize } from './ledger.js';

const MAX_FILE_BYTES = 32 * 1024 * 1024;

/** A directory that does not exist yet is empty; one that cannot be read is an error. */
async function entries(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch (error) {
    // ENOTDIR: a stray file such as .DS_Store beside the folders.
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT' || code === 'ENOTDIR') return [];
    throw new CallerProofError(`Cannot read the ledger in ${dir}: ${errorMessage(error)}`);
  }
}

/** Readers never see a half-written file. */
async function writeAtomic(file: string, data: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomBytes(4).toString('hex')}.tmp`;
  // "wx" refuses a path that already exists, links included. Runs quote consumer code.
  await writeFile(temporary, `${JSON.stringify(data, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  await rename(temporary, file);
}

async function readJson(file: string): Promise<unknown> {
  try {
    // Size and content come from the same open file.
    const handle = await open(file);
    try {
      if ((await handle.stat()).size > MAX_FILE_BYTES) return undefined;
      return JSON.parse(await handle.readFile('utf8'));
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      log.warn('readJson', 'Skipping an unreadable file', { file, error: errorMessage(error) });
    }
    return undefined;
  }
}

const jsonFiles = async (dir: string) =>
  (await entries(dir)).filter((name) => name.endsWith('.json'));

/** Enough of the shape that a truncated or hand-edited file cannot crash a reader. */
function isRun(value: unknown): value is Run {
  const run = value as Run | undefined;
  return (
    run?.schema === 'callerproof.run/v1' &&
    typeof run.createdAt === 'string' &&
    typeof run.library?.name === 'string' &&
    Array.isArray(run.consumers) &&
    run.consumers.every((consumer) => Array.isArray(consumer?.divergences)) &&
    Array.isArray(run.warnings)
  );
}

export class FileLedger implements Ledger {
  constructor(private readonly dir: string) {}

  /** A ledger quotes consumer code, so a directory made for it stays out of git. */
  private async prepare(): Promise<void> {
    if (await mkdir(this.dir, { recursive: true })) {
      await writeFile(path.join(this.dir, '.gitignore'), '*\n', { flag: 'wx' }).catch(() => {});
    }
  }

  async saveRun(run: Run): Promise<void> {
    if (!RUN_ID.test(run.id)) throw new Error('invalid run id');
    await this.prepare();
    await writeAtomic(path.join(this.dir, 'runs', `${run.id}.json`), run);
  }

  async getRun(id: string): Promise<Run | undefined> {
    // The id becomes a file name, so it must be exactly a UUID.
    if (!RUN_ID.test(id)) return undefined;
    const value = await readJson(path.join(this.dir, 'runs', `${id}.json`));
    return isRun(value) ? value : undefined;
  }

  async listRuns(limit = 50): Promise<RunSummary[]> {
    const dir = path.join(this.dir, 'runs');
    const runs: RunSummary[] = [];
    for (const name of await jsonFiles(dir)) {
      const value = await readJson(path.join(dir, name));
      if (isRun(value)) runs.push(summarize(value));
    }
    return runs.sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, limit);
  }

  async saveContract(contract: Contract): Promise<void> {
    const file = path.join(
      this.dir,
      'contracts',
      slug(contract.library),
      `${slug(contract.consumer)}.json`,
    );
    await this.prepare();
    await writeAtomic(file, contract);
  }

  async listContracts(library?: string, unreadable: string[] = []): Promise<Contract[]> {
    const root = path.join(this.dir, 'contracts');
    const folders = library ? [slug(library)] : await entries(root);
    const contracts: Contract[] = [];
    for (const folder of folders.sort()) {
      for (const name of (await jsonFiles(path.join(root, folder))).sort()) {
        const contract = await readContract(path.join(root, folder, name));
        if (!contract) unreadable.push(name.replace(/\.json$/, ''));
        if (contract && (!library || contract.library === library)) contracts.push(contract);
      }
    }
    return contracts;
  }

  async close(): Promise<void> {}
}

export async function readContract(file: string): Promise<Contract | undefined> {
  const value = await readJson(file);
  if (value === undefined) return undefined;
  try {
    return parseContract(value);
  } catch (error) {
    log.warn('readContract', 'Ignoring an invalid contract', { file, error: errorMessage(error) });
    return undefined;
  }
}
