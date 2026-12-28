import { CallerProofError } from '../util/errors.js';
import { exec } from '../util/exec.js';
import { log } from '../util/log.js';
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

export async function bwrapAvailable(): Promise<boolean> {
  try {
    const result = await exec('bwrap', ['--unshare-all', '--ro-bind', '/', '/', 'true'], {
      timeoutMs: 8_000,
    });
    return result.code === 0;
  } catch {
    return false;
  }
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
  if (await bwrapAvailable()) {
    if (choice.kind === 'auto') {
      log.warn(
        'createSandbox',
        'Docker is not responding; using bubblewrap (no memory or process caps).',
      );
    }
    return new BwrapSandbox(choice);
  }
  throw new CallerProofError('No sandbox is available.', {
    hint: 'Start Docker, or install bubblewrap on Linux.',
  });
}
