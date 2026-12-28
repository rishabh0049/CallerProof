/**
 * No isolation. Third-party code runs as you, with your files and network.
 * Only for environments that are already disposable, and only reachable through
 * an explicit command line flag.
 */

import path from 'node:path';
import { type ExecResult, exec } from '../util/exec.js';
import { BASE_ENV, type Sandbox, type SandboxLimits, type SandboxRun } from './sandbox.js';

export class HostSandbox implements Sandbox {
  readonly kind = 'host';

  constructor(private readonly limits: SandboxLimits) {}

  mountPoint(workspace: string): string {
    return workspace;
  }

  cacheMount(cache: string): string {
    return cache;
  }

  run(spec: SandboxRun): Promise<ExecResult> {
    const [command, ...args] = spec.command as [string, ...string[]];
    return exec(command, args, {
      cwd: spec.cwd ? path.join(spec.workspace, spec.cwd) : spec.workspace,
      // Even here, host secrets in environment variables are not passed on.
      env: { ...BASE_ENV, PATH: process.env.PATH ?? '', HOME: spec.workspace, ...spec.env },
      timeoutMs: spec.timeoutMs ?? this.limits.timeoutMs,
    });
  }
}
