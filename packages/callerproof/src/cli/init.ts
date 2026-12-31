/** Write what a library needs to be checked: who uses it, and when to ask. */

import { lstat, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { CONFIG_FILE, isSafeGitUrl, parseConfig } from '../config/config.js';
import { CallerProofError } from '../util/errors.js';
import { readPackageJson } from '../workspace/entries.js';

export const WORKFLOW_FILE = '.github/workflows/callerproof.yml';

/** A URL, since the package may be installed globally or not at all. */
const SCHEMA_URL =
  'https://raw.githubusercontent.com/rishabh0049/CallerProof/main/packages/callerproof/schema.json';

type Source = { path: string } | { git: string };

export interface InitOptions {
  /** Directories, https git URLs or "owner/repository" on GitHub. */
  consumers?: readonly string[] | undefined;
  workflow?: boolean | undefined;
}

export interface InitResult {
  config: string;
  /** What was listed, so that it can be read back before anything is run. */
  consumers: Array<{ name: string; source: string }>;
  workflow?: string | undefined;
  /** Things the user should know before the first run. */
  notes: string[];
}

export async function init(dir: string, options: InitOptions = {}): Promise<InitResult> {
  const file = path.join(dir, CONFIG_FILE);
  const pkg = await readPackageJson(dir);
  if (!pkg?.name) {
    throw new CallerProofError(`No package.json with a "name" in ${dir}`, {
      hint: 'Run "callerproof init" in the directory of the library you publish.',
    });
  }
  const given = options.consumers ?? [];
  const consumers = await Promise.all(given.map((value) => consumerFrom(dir, value)));
  const config = {
    $schema: SCHEMA_URL,
    library: {
      baseline: 'npm:latest',
      ...(pkg.scripts?.build ? { build: ['npm', 'run', 'build'] } : {}),
    },
    consumers: consumers.length
      ? consumers
      : [
          {
            name: 'example-consumer',
            source: { git: 'https://github.com/your-org/your-consumer.git', ref: 'main' },
          },
        ],
  };
  // Never write a file that the next command would refuse to read.
  parseConfig(config);
  if (!(await create(file, `${JSON.stringify(config, null, 2)}\n`))) {
    throw new CallerProofError(`${file} already exists`);
  }
  await ignoreLedger(dir);

  const listed = consumers.map(({ name, source }) => ({
    name,
    source: 'git' in source ? source.git : source.path,
  }));
  const notes: string[] = [];
  if (consumers.some((consumer) => 'path' in consumer.source)) {
    notes.push('A local path does not exist in CI. Give those consumers as git URLs there.');
  }
  if (options.workflow === false) return { config: file, consumers: listed, notes };
  const root = await gitRoot(dir);
  if (!root) {
    notes.push('This is not a git repository, so no GitHub Actions workflow was written.');
    return { config: file, consumers: listed, notes };
  }
  const workflow = path.join(root, WORKFLOW_FILE);
  await mkdir(path.dirname(workflow), { recursive: true });
  if (await create(workflow, workflowFor(path.relative(root, dir)))) {
    return { config: file, consumers: listed, workflow, notes };
  }
  notes.push(`${WORKFLOW_FILE} already exists and was left alone.`);
  return { config: file, consumers: listed, notes };
}

async function consumerFrom(dir: string, value: string): Promise<{ name: string; source: Source }> {
  const fromGit = (git: string) => ({
    name: consumerName(git.replace(/\/+$/, '').replace(/\.git$/, '')),
    source: { git },
  });
  if (value.includes('://')) {
    if (!isSafeGitUrl(value)) {
      throw new CallerProofError('A git consumer needs an https:// URL without credentials in it');
    }
    return fromGit(value);
  }
  const local = path.resolve(dir, value);
  if (
    await stat(local).then(
      (found) => found.isDirectory(),
      () => false,
    )
  ) {
    if (!(await readPackageJson(local))) {
      throw new CallerProofError(`"${value}" has no readable package.json`);
    }
    const relative = path.relative(dir, local).split(path.sep).join('/');
    return { name: consumerName(local), source: { path: relative } };
  }
  if (/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+$/.test(value)) {
    // A mistyped directory must not turn into somebody's repository of that name.
    const [first = ''] = value.split('/');
    const root = (await gitRoot(dir)) ?? dir;
    for (const near of [
      path.resolve(root, value),
      path.resolve(dir, first),
      path.resolve(root, first),
    ]) {
      if (await stat(near).catch(() => undefined)) {
        throw new CallerProofError(`"${value}" is not a directory here, though "${near}" exists`, {
          hint: `Give the path from ${dir}, or the full https URL of the repository you mean.`,
        });
      }
    }
    return fromGit(`https://github.com/${value.replace(/\.git$/, '')}.git`);
  }
  throw new CallerProofError(`"${value}" is not a directory, an https URL or owner/repository`);
}

function consumerName(location: string): string {
  const last = path.basename(location);
  return last.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[^A-Za-z0-9]+/, '') || 'consumer';
}

function workflowFor(library: string): string {
  const directory = library.split(path.sep).join('/');
  const inputs = directory
    ? [
        '        with:',
        `          library: ${JSON.stringify(directory)}`,
        `          config: ${JSON.stringify(`${directory}/${CONFIG_FILE}`)}`,
      ]
    : [];
  return [
    'name: CallerProof',
    'on: pull_request',
    '',
    'permissions:',
    '  contents: read',
    '  pull-requests: write',
    '',
    'jobs:',
    '  consumers:',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - uses: actions/checkout@v7',
    '      - uses: rishabh0049/CallerProof@main',
    ...inputs,
    '',
  ].join('\n');
}

/** False when the file is already there; nothing is ever overwritten. */
async function create(file: string, content: string): Promise<boolean> {
  try {
    await writeFile(file, content, { flag: 'wx' });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
}

/** The nearest directory holding ".git", which is a file in a worktree. */
async function gitRoot(dir: string): Promise<string | undefined> {
  for (let current = path.resolve(dir); ; current = path.dirname(current)) {
    if (await stat(path.join(current, '.git')).catch(() => undefined)) return current;
    if (path.dirname(current) === current) return undefined;
  }
}

async function ignoreLedger(dir: string): Promise<void> {
  const file = path.join(dir, '.gitignore');
  // A link would have us write wherever it points.
  if ((await lstat(file).catch(() => undefined))?.isSymbolicLink()) return;
  const current = await readFile(file, 'utf8').catch(() => '');
  if (current.split('\n').some((line) => line.trim().replace(/\/$/, '') === '.callerproof')) return;
  const separator = current && !current.endsWith('\n') ? '\n' : '';
  await writeFile(file, `${current}${separator}.callerproof/\n`);
}
