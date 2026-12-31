/** Get a consumer's source into the workspace and install it. */

import { lstat, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { ConsumerConfig } from '../config/config.js';
import { CallerProofError } from '../util/errors.js';
import { exec } from '../util/exec.js';
import { redact } from '../util/redact.js';
import { copySource, resolvesInside } from '../util/safefs.js';
import { slug } from '../util/sanitize.js';
import { commandFailed, npm, type Session } from './session.js';

/** git, restricted to https and with repository hooks disabled. */
export async function git(args: string[], cwd: string): Promise<void> {
  const env = Object.fromEntries(
    ['PATH', 'HOME', 'https_proxy', 'HTTPS_PROXY', 'no_proxy', 'NO_PROXY'].flatMap((key) =>
      process.env[key] ? [[key, process.env[key] as string]] : [],
    ),
  );
  const result = await exec(
    'git',
    [
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'protocol.allow=never',
      '-c',
      'protocol.https.allow=always',
      ...args,
    ],
    {
      cwd,
      env: { ...env, GIT_TERMINAL_PROMPT: '0', GIT_LFS_SKIP_SMUDGE: '1' },
      timeoutMs: 5 * 60_000,
    },
  );
  if (result.code !== 0) {
    throw new CallerProofError(`git failed: ${redact(result.stderr.trim().slice(-500))}`);
  }
}

export async function fetchSource(
  session: Session,
  consumer: ConsumerConfig,
  baseDir: string,
  destination: string,
): Promise<void> {
  const { source } = consumer;
  if ('path' in source) {
    const from = path.resolve(baseDir, source.path);
    if (!(await lstat(from).catch(() => undefined))) {
      throw new CallerProofError(`Consumer path does not exist: ${from}`);
    }
    await copySource(from, destination);
    return;
  }
  const clone = path.join(session.root, `git-${slug(consumer.name)}`);
  await mkdir(clone, { recursive: true });
  if (source.ref) {
    await git(['init', '--quiet'], clone);
    await git(
      ['fetch', '--quiet', '--depth', '1', '--no-tags', '--', source.git, source.ref],
      clone,
    );
    await git(['checkout', '--quiet', 'FETCH_HEAD'], clone);
  } else {
    await git(['clone', '--quiet', '--depth', '1', '--no-tags', '--', source.git, '.'], clone);
  }
  const from = path.join(clone, source.dir ?? '.');
  if (!(await resolvesInside(clone, from))) {
    throw new CallerProofError(`"${source.dir}" is not a directory inside ${source.git}`);
  }
  await copySource(from, destination);
}

/** Install exactly what the lockfile says when there is one. */
export async function installConsumer(session: Session, tree: string): Promise<void> {
  const has = async (file: string) =>
    Boolean(await lstat(path.join(tree, file)).catch(() => undefined));
  if (!(await has('package.json'))) throw new CallerProofError('The consumer has no package.json');
  const manifest = await readFile(path.join(tree, 'package.json'), 'utf8').catch(() => '');
  if (/"(workspace|catalog):/.test(manifest)) {
    throw new CallerProofError('pnpm workspaces and catalogs are not supported yet');
  }
  const attempts: string[][] = (await has('package-lock.json'))
    ? [['ci'], ['ci', '--legacy-peer-deps'], ['install']]
    : [['install']];
  let result = await npm(session, tree, attempts[0] as string[], { network: true, installs: true });
  for (let next = 1; result.code !== 0 && !result.timedOut; next++) {
    const retry =
      attempts[next] ??
      (/ERESOLVE/.test(result.stderr) ? ['install', '--legacy-peer-deps'] : undefined);
    if (!retry) break;
    result = await npm(session, tree, retry, { network: true, installs: true });
    if (next >= attempts.length) break;
  }
  // A project may insist on a newer npm than the one here.
  if (result.code !== 0 && /EBADDEVENGINES/.test(result.stderr)) {
    result = await npm(session, tree, [...(attempts[0] as string[]), '--force'], {
      network: true,
      installs: true,
    });
  }
  if (result.code !== 0) throw commandFailed('Installing the consumer', result);
}
