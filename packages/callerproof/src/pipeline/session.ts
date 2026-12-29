/** Everything one run shares: the sandbox, a scratch directory and a package cache. */

import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import type { Config } from '../config/config.js';
import type { Sandbox } from '../sandbox/sandbox.js';
import { createSandbox } from '../sandbox/select.js';
import { deferCleanup } from '../util/cleanup.js';
import { CallerProofError } from '../util/errors.js';
import { log } from '../util/log.js';
import { redact } from '../util/redact.js';
import { cacheRoot, createTempRoot, removeTempRoot } from '../util/safefs.js';

export interface Session {
  sandbox: Sandbox;
  root: string;
  cache: string | undefined;
  registry: string | undefined;
  installScripts: boolean;
  timeoutMs: number;
  close(): Promise<void>;
}

export interface SessionOptions {
  sandbox: Config['sandbox'];
  unsafeHost?: boolean;
  keepWorkspace?: boolean;
}

export async function openSession(options: SessionOptions): Promise<Session> {
  const { sandbox: settings, unsafeHost = false, keepWorkspace = false } = options;
  const timeoutMs = settings.timeoutSeconds * 1000;
  const sandbox = await createSandbox({
    kind: settings.kind,
    image: settings.image,
    memoryMb: settings.memoryMb,
    cpus: settings.cpus,
    timeoutMs,
    unsafeHost,
  });
  const root = await createTempRoot();
  const settled = keepWorkspace ? () => {} : deferCleanup(() => removeTempRoot(root));
  // With install scripts on, untrusted code runs while the cache is mounted and
  // could poison it for later runs, so it is not shared.
  let cache: string | undefined;
  if (!settings.installScripts) {
    cache = path.join(cacheRoot(), 'npm');
    await mkdir(cache, { recursive: true });
  }
  return {
    sandbox,
    root,
    cache,
    registry: settings.registry,
    installScripts: settings.installScripts,
    timeoutMs,
    async close() {
      if (keepWorkspace) log.info('openSession', `Workspace kept at ${root}`);
      else removeTempRoot(root);
      settled();
    },
  };
}

/** Run npm inside the sandbox. Only calls that fetch packages get the network. */
export async function npm(
  session: Session,
  workspace: string,
  args: string[],
  options: { network: boolean; cwd?: string; installs?: boolean } = { network: false },
) {
  const cache = options.network ? session.cache : undefined;
  const flags =
    options.installs && !session.installScripts ? ['--ignore-scripts'] : ([] as string[]);
  return session.sandbox.run({
    workspace,
    command: ['npm', ...args, ...flags],
    network: options.network,
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(cache ? { cache } : {}),
    env: {
      npm_config_cache: cache ? session.sandbox.cacheMount(cache) : '/tmp/npm-cache',
      ...(session.registry ? { npm_config_registry: session.registry } : {}),
    },
    timeoutMs: session.timeoutMs,
  });
}

export function commandFailed(
  what: string,
  result: { stderr: string; stdout: string; timedOut: boolean },
): CallerProofError {
  // npm points at a log inside the sandbox, which nobody can open.
  const output = (result.stderr || result.stdout)
    .split('\n')
    .filter((line) => !/complete log of this run|_logs\//.test(line))
    .join('\n');
  const detail = redact(output.trim().slice(-2000));
  return new CallerProofError(`${what} ${result.timedOut ? 'timed out' : 'failed'}:\n${detail}`);
}
