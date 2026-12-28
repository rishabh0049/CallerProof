/** Load configuration and open what a command needs, closing it afterwards. */

import { access } from 'node:fs/promises';
import path from 'node:path';
import { type AppContext, openLedger, openMemory } from '../app.js';
import { CONFIG_FILE, type Config, loadConfig, parseConfig } from '../config/config.js';
import type { Memory } from '../memory/memory.js';
import { CallerProofError, errorMessage } from '../util/errors.js';
import { log } from '../util/log.js';
import { readPackageJson } from '../workspace/entries.js';

export interface Loaded {
  config: Config;
  baseDir: string;
}

/** A missing config file means defaults, unless the user named one. */
export async function load(file: string | undefined, required: boolean): Promise<Loaded> {
  const target = path.resolve(file ?? CONFIG_FILE);
  const exists = await access(target).then(
    () => true,
    () => false,
  );
  if (!exists && !file && !required) {
    return { config: parseConfig({}), baseDir: process.cwd() };
  }
  return loadConfig(target);
}

export interface ContextOptions {
  quiet?: boolean | undefined;
  /**
   * "required" when the answer would be wrong without shared memory, "optional"
   * when it would only be less complete, "off" when the command never uses it.
   */
  memory: 'required' | 'optional' | 'off';
}

export async function withContext<T>(
  loaded: Loaded,
  options: ContextOptions,
  work: (context: AppContext) => Promise<T>,
): Promise<T> {
  const ledger = openLedger(loaded.config, loaded.baseDir);
  let memory: Memory | undefined;
  let memoryWarning: string | undefined;
  try {
    if (options.memory !== 'off') memory = await openMemory(loaded.config);
  } catch (error) {
    if (options.memory === 'required') {
      await ledger.close();
      throw error;
    }
    memoryWarning = `Shared memory was not used: ${errorMessage(error)}`;
    log.warn('withContext', memoryWarning);
  }
  try {
    return await work({
      ...loaded,
      ledger,
      memory,
      memoryWarning,
      onProgress: options.quiet ? undefined : (message) => process.stderr.write(`  ${message}\n`),
    });
  } finally {
    await memory?.close().catch((error) => log.debug('withContext', 'Close failed', { error }));
    await ledger.close();
  }
}

export async function libraryName(loaded: Loaded, libraryDir?: string): Promise<string> {
  const { library } = loaded.config;
  const dir = path.resolve(loaded.baseDir, libraryDir ?? library.path);
  const name = library.name ?? (await readPackageJson(dir))?.name;
  if (!name) {
    throw new CallerProofError(`Cannot tell which library this is: no package name in ${dir}`, {
      hint: 'Run from the library directory, or set "library.name" in the config.',
    });
  }
  return name;
}
