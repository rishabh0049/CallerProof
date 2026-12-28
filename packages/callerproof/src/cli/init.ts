import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { CONFIG_FILE } from '../config/config.js';
import { CallerProofError } from '../util/errors.js';
import { readPackageJson } from '../workspace/entries.js';

export async function init(dir: string): Promise<string> {
  const file = path.join(dir, CONFIG_FILE);
  const pkg = await readPackageJson(dir);
  if (!pkg?.name) {
    throw new CallerProofError(`No package.json with a "name" in ${dir}`, {
      hint: 'Run "callerproof init" in the directory of the library you publish.',
    });
  }
  const config = {
    $schema: './node_modules/callerproof/schema.json',
    library: {
      baseline: 'npm:latest',
      ...(pkg.scripts?.build ? { build: ['npm', 'run', 'build'] } : {}),
    },
    consumers: [
      {
        name: 'example-consumer',
        source: { git: 'https://github.com/your-org/your-consumer.git', ref: 'main' },
      },
    ],
  };
  try {
    await writeFile(file, `${JSON.stringify(config, null, 2)}\n`, { flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new CallerProofError(`${file} already exists`);
    }
    throw error;
  }
  await ignoreLedger(dir);
  return file;
}

async function ignoreLedger(dir: string): Promise<void> {
  const file = path.join(dir, '.gitignore');
  const current = await readFile(file, 'utf8').catch(() => '');
  if (current.split('\n').some((line) => line.trim().replace(/\/$/, '') === '.callerproof')) return;
  const separator = current && !current.endsWith('\n') ? '\n' : '';
  await writeFile(file, `${current}${separator}.callerproof/\n`);
}
