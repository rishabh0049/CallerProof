import { CallerProofError } from '../util/errors.js';
import { exec } from '../util/exec.js';
import { log } from '../util/log.js';
import { oneLine } from '../util/sanitize.js';
import { BwrapSandbox } from './bwrap.js';
import { DockerSandbox, dockerEnv } from './docker.js';
import { HostSandbox } from './host.js';
import type { Sandbox, SandboxLimits } from './sandbox.js';

export interface SandboxChoice extends SandboxLimits {
  kind: 'auto' | 'docker' | 'bwrap';
  image: string;
  /** Set only by the --unsafe-host flag. */
  unsafeHost?: boolean;
}

export async function dockerAvailable(): Promise<boolean> {
  try {
    const result = await exec('docker', ['version', '--format', '{{.Server.Version}}'], {
      env: dockerEnv(),
      // A wedged daemon hangs instead of failing.
      timeoutMs: 8_000,
    });
    return result.code === 0 && result.stdout.trim() !== '';
  } catch {
    return false;
  }
}

/** Why bubblewrap cannot be used: empty when it is not installed. */
async function bwrapFailure(): Promise<string | undefined> {
  try {
    const result = await exec('bwrap', ['--unshare-all', '--ro-bind', '/', '/', 'true'], {
      timeoutMs: 8_000,
    });
    return result.code === 0 ? undefined : oneLine(result.stderr, 200) || 'it exits with an error';
  } catch {
    return '';
  }
}

export async function bwrapAvailable(): Promise<boolean> {
  return (await bwrapFailure()) === undefined;
}

export async function createSandbox(choice: SandboxChoice): Promise<Sandbox> {
  if (choice.unsafeHost) {
    log.warn(
      'createSandbox',
      'No isolation: consumer code runs with your user account and network.',
    );
    return new HostSandbox(choice);
  }
  if (choice.kind !== 'bwrap' && (await dockerAvailable())) return new DockerSandbox(choice);
  if (choice.kind === 'docker') {
    throw new CallerProofError('The Docker daemon is not responding.', {
      hint: 'Start Docker, or set sandbox.kind to "bwrap" on Linux.',
    });
  }
  const failure = await bwrapFailure();
  if (failure === undefined) {
    if (choice.kind === 'auto') {
      log.warn(
        'createSandbox',
        'Docker is not responding; using bubblewrap (no memory or process caps).',
      );
    }
    return new BwrapSandbox(choice);
  }
  if (failure) {
    throw new CallerProofError(`No sandbox is available: bubblewrap fails with "${failure}"`, {
      hint: 'Start Docker, or allow unprivileged user namespaces (Ubuntu 24.04+ restricts them through AppArmor).',
    });
  }
  throw new CallerProofError('No sandbox is available.', {
    hint: 'Start Docker, or install bubblewrap on Linux.',
  });
}
