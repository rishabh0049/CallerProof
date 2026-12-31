/**
 * Linux namespace isolation through bubblewrap, for machines without a Docker
 * daemon. The filesystem is read-only apart from the workspace, the home
 * directory is absent, and there is no network unless a step needs it. Unlike
 * the Docker driver it cannot cap memory or process counts.
 */

import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import path from 'node:path';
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
const NODE = '/opt/node';
const UNPRIVILEGED = 1000;

function systemMounts(): string[] {
  const args = ['--ro-bind', '/usr', '/usr'];
  for (const dir of ['/bin', '/sbin', '/lib', '/lib64']) {
    try {
      if (lstatSync(dir).isSymbolicLink()) args.push('--symlink', readlinkSync(dir), dir);
      else args.push('--ro-bind', dir, dir);
    } catch {}
  }
  // Certificates only: /etc/ssl and /etc/pki also hold private keys.
  for (const file of [
    '/etc/ssl/certs',
    '/etc/ssl/cert.pem',
    '/etc/ssl/openssl.cnf',
    '/etc/pki/tls/certs',
    '/etc/pki/tls/cert.pem',
    '/etc/pki/tls/openssl.cnf',
    '/etc/pki/ca-trust',
    '/etc/ca-certificates',
    '/etc/alternatives',
  ]) {
    args.push('--ro-bind-try', file, file);
  }
  return args;
}

export interface NodeInstall {
  binary: string;
  /** The npm package that ships with it, if found beside the binary. */
  npm?: string | undefined;
}

/**
 * The running Node and its npm, and nothing around them. Mounting the install
 * prefix would expose a home directory when Node lives in ~/bin, and the global
 * npmrc, which can hold registry tokens.
 */
export function findNode(execPath = process.execPath): NodeInstall {
  const binary = realpathSync(execPath);
  let npm: string | undefined;
  try {
    const cli = realpathSync(path.join(path.dirname(binary), 'npm'));
    if (path.basename(cli) === 'npm-cli.js') npm = path.dirname(path.dirname(cli));
  } catch {}
  return { binary, npm };
}

function nodeMounts({ binary, npm }: NodeInstall): string[] {
  const args = ['--ro-bind', binary, `${NODE}/bin/node`];
  if (npm) {
    args.push('--ro-bind', npm, `${NODE}/lib/node_modules/npm`);
    for (const name of ['npm', 'npx']) {
      args.push('--symlink', `../lib/node_modules/npm/bin/${name}-cli.js`, `${NODE}/bin/${name}`);
    }
  }
  return args;
}

export function bwrapArgs(
  spec: SandboxRun,
  node: NodeInstall,
  passwd: string,
  asRoot = false,
): string[] {
  const env: Record<string, string> = {
    ...BASE_ENV,
    PATH: `${NODE}/bin:/usr/bin:/bin`,
    ...spec.env,
  };
  return [
    '--unshare-all',
    ...(spec.network ? ['--share-net'] : []),
    '--die-with-parent',
    // Blocks terminal input injection into the caller's shell.
    '--new-session',
    '--cap-drop',
    'ALL',
    // Never root inside the sandbox, even when CallerProof itself is.
    ...(asRoot
      ? ['--unshare-user', '--uid', String(UNPRIVILEGED), '--gid', String(UNPRIVILEGED)]
      : []),
    '--clearenv',
    ...systemMounts(),
    ...(spec.network
      ? [
          '--ro-bind-try',
          '/etc/resolv.conf',
          '/etc/resolv.conf',
          '--ro-bind-try',
          '/etc/hosts',
          '/etc/hosts',
        ]
      : ['--ro-bind', path.join(path.dirname(passwd), 'hosts'), '/etc/hosts']),
    '--ro-bind',
    passwd,
    '/etc/passwd',
    ...nodeMounts(node),
    '--proc',
    '/proc',
    '--dev',
    '/dev',
    '--tmpfs',
    '/tmp',
    spec.readOnly ? '--ro-bind' : '--bind',
    spec.workspace,
    WORK,
    ...(spec.writable ?? []).flatMap((dir) => [
      '--bind',
      `${spec.workspace}/${dir}`,
      `${WORK}/${dir}`,
    ]),
    ...(spec.cache ? ['--bind', spec.cache, CACHE] : []),
    // Nothing outside the mounts above can be written to.
    '--remount-ro',
    '/',
    '--chdir',
    spec.cwd ? `${WORK}/${spec.cwd}` : WORK,
    ...Object.entries(env).flatMap(([key, value]) => ['--setenv', key, value]),
    '--',
    ...spec.command,
  ];
}

export class BwrapSandbox implements Sandbox {
  readonly kind = 'bwrap';

  constructor(private readonly limits: SandboxLimits) {}

  mountPoint(): string {
    return WORK;
  }

  cacheMount(): string {
    return CACHE;
  }

  async run(spec: SandboxRun): Promise<ExecResult> {
    assertMountable(spec);
    const env = {
      ...spec.env,
      NODE_OPTIONS: [spec.env?.NODE_OPTIONS, `--max-old-space-size=${this.limits.memoryMb}`]
        .filter(Boolean)
        .join(' '),
    };
    const asRoot = process.getuid?.() === 0;
    const uid = asRoot ? UNPRIVILEGED : (process.getuid?.() ?? UNPRIVILEGED);
    const gid = asRoot ? UNPRIVILEGED : (process.getgid?.() ?? UNPRIVILEGED);
    return exec('bwrap', bwrapArgs({ ...spec, env }, findNode(), passwdFile(uid, gid), asRoot), {
      env: { PATH: process.env.PATH ?? '' },
      timeoutMs: spec.timeoutMs ?? this.limits.timeoutMs,
    });
  }
}
