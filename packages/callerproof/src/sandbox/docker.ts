import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { deferCleanup } from '../util/cleanup.js';
import { CallerProofError } from '../util/errors.js';
import { type ExecResult, exec } from '../util/exec.js';
import { passwdFile } from './passwd.js';
import {
  assertMountable,
  BASE_ENV,
  type Sandbox,
  type SandboxLimits,
  type SandboxRun,
} from './sandbox.js';

const WORK = '/work';
const CACHE = '/cache';

export interface DockerOptions extends SandboxLimits {
  image: string;
  uid?: number;
  gid?: number;
  /** Mounted as /etc/passwd so the sandbox user has a name. */
  passwd?: string;
}

/** Never root inside the container, even when CallerProof itself is. */
function containerUser(options: DockerOptions): { uid: number; gid: number } {
  const uid = options.uid ?? process.getuid?.() ?? 1000;
  const gid = options.gid ?? process.getgid?.() ?? 1000;
  return uid === 0 ? { uid: 1000, gid: 1000 } : { uid, gid };
}

/** Build the `docker run` argument vector. Pure, so the hardening is testable. */
export function dockerArgs(spec: SandboxRun, options: DockerOptions, name: string): string[] {
  for (const value of [spec.workspace, spec.cache ?? '', options.passwd ?? '']) {
    if (value.includes(','))
      throw new CallerProofError(`Docker cannot mount a path with a comma: ${value}`);
  }
  const { uid, gid } = containerUser(options);
  const env = { ...BASE_ENV, ...spec.env };
  return [
    'run',
    '--rm',
    '--init',
    '--name',
    name,
    '--network',
    spec.network ? 'bridge' : 'none',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--read-only',
    '--tmpfs',
    '/tmp:rw,exec,nosuid,nodev,size=1g,mode=1777',
    '--pids-limit',
    '512',
    '--memory',
    `${options.memoryMb}m`,
    '--memory-swap',
    `${options.memoryMb}m`,
    '--cpus',
    String(options.cpus),
    '--user',
    `${uid}:${gid}`,
    ...(options.passwd
      ? ['--mount', `type=bind,source=${options.passwd},target=/etc/passwd,readonly`]
      : []),
    '--mount',
    `type=bind,source=${spec.workspace},target=${WORK}${spec.readOnly ? ',readonly' : ''}`,
    ...(spec.writable ?? []).flatMap((dir) => [
      '--mount',
      `type=bind,source=${spec.workspace}/${dir},target=${WORK}/${dir}`,
    ]),
    ...(spec.cache ? ['--mount', `type=bind,source=${spec.cache},target=${CACHE}`] : []),
    '--workdir',
    spec.cwd ? `${WORK}/${spec.cwd}` : WORK,
    ...Object.entries(env).flatMap(([key, value]) => ['--env', `${key}=${value}`]),
    '--entrypoint',
    spec.command[0] as string,
    options.image,
    ...spec.command.slice(1),
  ];
}

export class DockerSandbox implements Sandbox {
  readonly kind = 'docker';
  private ready: Promise<void> | undefined;

  constructor(private readonly options: DockerOptions) {}

  mountPoint(): string {
    return WORK;
  }

  cacheMount(): string {
    return CACHE;
  }

  /** Pulling can take minutes and must not count against a test timeout. */
  private ensureImage(): Promise<void> {
    this.ready ??= (async () => {
      const env = dockerEnv();
      const found = await exec('docker', ['image', 'inspect', this.options.image], {
        env,
        timeoutMs: 30_000,
      });
      if (found.code === 0) return;
      const pulled = await exec('docker', ['pull', this.options.image], {
        env,
        timeoutMs: 10 * 60_000,
      });
      if (pulled.code !== 0) {
        throw new CallerProofError(
          `Cannot pull ${this.options.image}: ${pulled.stderr.trim().slice(0, 500)}`,
        );
      }
    })();
    return this.ready;
  }

  async run(spec: SandboxRun): Promise<ExecResult> {
    assertMountable(spec);
    await this.ensureImage();
    const name = `callerproof-${randomBytes(8).toString('hex')}`;
    const env = dockerEnv();
    const timeoutMs = spec.timeoutMs ?? this.options.timeoutMs;
    const { uid, gid } = containerUser(this.options);
    const options = { ...this.options, passwd: passwdFile(uid, gid) };
    const settled = deferCleanup(() => {
      spawnSync('docker', ['kill', name], { env, timeout: 10_000, stdio: 'ignore' });
    });
    const result = await exec('docker', dockerArgs(spec, options, name), { env, timeoutMs });
    settled();
    if (result.timedOut) {
      // Killing the client does not stop the container.
      await exec('docker', ['kill', name], { env, timeoutMs: 30_000 }).catch(() => {});
    }
    return result;
  }
}

/** The docker CLI needs to know where its daemon is, and nothing else. */
export function dockerEnv(): Record<string, string> {
  const keys = [
    'PATH',
    'HOME',
    'DOCKER_HOST',
    'DOCKER_CONTEXT',
    'DOCKER_CONFIG',
    'XDG_RUNTIME_DIR',
  ];
  return Object.fromEntries(
    keys.flatMap((key) => (process.env[key] ? [[key, process.env[key] as string]] : [])),
  );
}
