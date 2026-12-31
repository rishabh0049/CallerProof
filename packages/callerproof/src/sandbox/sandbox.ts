/**
 * Every line of third-party code (dependency installs, builds, tests, replays)
 * runs through this port. The only thing it can write to is its workspace.
 */

import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { CallerProofError } from '../util/errors.js';
import type { ExecResult } from '../util/exec.js';

export type SandboxKind = 'docker' | 'bwrap' | 'host';

export interface SandboxRun {
  /** Host directory exposed at `mountPoint`, read-write unless `readOnly`. */
  workspace: string;
  readOnly?: boolean;
  /** Directories inside a read-only workspace that stay writable. */
  writable?: string[];
  command: string[];
  /** Only dependency installation needs it. Tests and replays get none. */
  network: boolean;
  env?: Record<string, string>;
  /** Directory relative to the workspace. */
  cwd?: string;
  /** Host package cache, mounted at `cacheMount`. */
  cache?: string;
  timeoutMs?: number;
}

export interface Sandbox {
  readonly kind: SandboxKind;
  /** Path at which `workspace` is visible to code inside. */
  mountPoint(workspace: string): string;
  cacheMount(cache: string): string;
  run(spec: SandboxRun): Promise<ExecResult>;
}

export interface SandboxLimits {
  memoryMb: number;
  cpus: number;
  timeoutMs: number;
}

/** Variables every sandboxed process gets. Nothing from the host is inherited. */
export const BASE_ENV: Readonly<Record<string, string>> = {
  HOME: '/tmp',
  CI: '1',
  // Consumers whose tests commit to a scratch repository need an identity.
  GIT_AUTHOR_NAME: 'callerproof',
  GIT_AUTHOR_EMAIL: 'callerproof@localhost',
  GIT_COMMITTER_NAME: 'callerproof',
  GIT_COMMITTER_EMAIL: 'callerproof@localhost',
  NO_COLOR: '1',
  FORCE_COLOR: '0',
  TERM: 'dumb',
  LANG: 'C.UTF-8',
  TZ: 'UTC',
  npm_config_audit: 'false',
  npm_config_fund: 'false',
  npm_config_update_notifier: 'false',
};

/** A planted link must not turn a writable mount into a window on the host. */
export function assertMountable({ workspace, writable = [] }: SandboxRun): void {
  for (const dir of writable) {
    const full = path.join(workspace, dir);
    const real =
      lstatSync(full, { throwIfNoEntry: false })?.isDirectory() &&
      realpathSync(full) === path.join(realpathSync(workspace), dir);
    if (!real) {
      throw new CallerProofError(
        `Refusing to mount "${dir}": it is not a directory of the workspace`,
      );
    }
  }
}
