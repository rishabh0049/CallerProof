/** Turn a version of the library into a tarball and an installed "harness". */

import { copyFile, lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { assertPackageName } from '../config/config.js';
import { CallerProofError } from '../util/errors.js';
import {
  copySource,
  listUntrusted,
  readUntrusted,
  resolvesInside,
  writeUntrusted,
} from '../util/safefs.js';
import { slug } from '../util/sanitize.js';
import { type PackageJson, readPackageJson } from '../workspace/entries.js';
import { RUNTIME_DIR } from '../workspace/instrument.js';
import { privateDirectory } from './replay.js';
import { commandFailed, npm, type Session } from './session.js';

export interface Harness {
  dir: string;
  name: string;
  version: string;
  pkg: PackageJson;
}

async function takeTarball(workspace: string, destination: string): Promise<void> {
  const name = (await listUntrusted(workspace, 'out')).find((file) => file.endsWith('.tgz'));
  const file = name ? path.join(workspace, 'out', name) : undefined;
  if (!file || !(await lstat(file)).isFile())
    throw new CallerProofError('npm pack produced no tarball');
  await copyFile(file, destination);
}

/**
 * Packing happens inside the sandbox, so symlinks in an untrusted checkout
 * cannot pull host files into the tarball.
 */
export async function packDirectory(
  session: Session,
  input: { dir: string; build?: string[] | undefined; label: string },
): Promise<string> {
  const workspace = path.join(session.root, `pack-${slug(input.label)}`);
  await mkdir(path.join(workspace, 'out'), { recursive: true });
  await copySource(input.dir, path.join(workspace, 'src'));
  if (input.build) {
    const lock = await lstat(path.join(workspace, 'src', 'package-lock.json')).catch(
      () => undefined,
    );
    const install = await npm(session, workspace, [lock ? 'ci' : 'install'], {
      network: true,
      cwd: 'src',
      installs: true,
    });
    if (install.code !== 0) throw commandFailed('Installing the library dependencies', install);
    const build = await session.sandbox.run({
      workspace,
      command: input.build,
      cwd: 'src',
      network: false,
      timeoutMs: session.timeoutMs,
    });
    if (build.code !== 0) throw commandFailed('Building the library', build);
  }
  const out = path.posix.join(session.sandbox.mountPoint(workspace), 'out');
  const packed = await npm(
    session,
    workspace,
    ['pack', '--ignore-scripts', '--pack-destination', out],
    {
      network: false,
      cwd: 'src',
    },
  );
  if (packed.code !== 0) throw commandFailed('Packing the library', packed);
  const tarball = path.join(session.root, `${slug(input.label)}.tgz`);
  await takeTarball(workspace, tarball);
  return tarball;
}

export async function packFromRegistry(
  session: Session,
  input: { name: string; spec: string; label: string },
): Promise<string> {
  const workspace = path.join(session.root, `pack-${slug(input.label)}`);
  await mkdir(path.join(workspace, 'out'), { recursive: true });
  const out = path.posix.join(session.sandbox.mountPoint(workspace), 'out');
  const packed = await npm(
    session,
    workspace,
    [
      'pack',
      `${assertPackageName(input.name)}@${input.spec}`,
      '--ignore-scripts',
      '--pack-destination',
      out,
    ],
    { network: true },
  );
  if (packed.code !== 0) {
    const what = `${input.name}@${input.spec}`;
    if (/E404|ETARGET/.test(packed.stderr)) {
      throw new CallerProofError(`npm has no ${what} that this machine can read`, {
        hint: 'For a library that is not published, set library.baseline (or --baseline) to "path:<copy of the old version>".',
      });
    }
    throw commandFailed(`Fetching ${what} from the registry`, packed);
  }
  const tarball = path.join(session.root, `${slug(input.label)}.tgz`);
  await takeTarball(workspace, tarball);
  return tarball;
}

/** Install a tarball next to the replayer. */
export async function createHarness(
  session: Session,
  input: { tarball: string; name: string; label: string },
): Promise<Harness> {
  const { tarball, label } = input;
  const name = assertPackageName(input.name);
  const dir = path.join(session.root, `harness-${slug(label)}`);
  await mkdir(dir, { recursive: true });
  await copyFile(tarball, path.join(dir, 'library.tgz'));
  await writeFile(
    path.join(dir, 'package.json'),
    JSON.stringify({
      name: 'callerproof-harness',
      private: true,
      dependencies: { [name]: 'file:library.tgz' },
    }),
  );
  const install = await npm(session, dir, ['install', '--omit=dev'], {
    network: true,
    installs: true,
  });
  if (install.code !== 0) throw commandFailed(`Installing ${name} (${label})`, install);
  for (const file of ['replay.cjs', 'codec.cjs', 'introspect.cjs']) {
    await writeUntrusted(dir, file, await readFile(path.join(RUNTIME_DIR, file)));
  }
  const installed = path.join(dir, 'node_modules', name);
  const pkg = (await resolvesInside(dir, installed)) ? await readPackageJson(installed) : undefined;
  if (pkg?.name !== name)
    throw new CallerProofError(`The ${label} tarball does not contain ${name}`);
  return { dir, name, version: pkg.version ?? '0.0.0', pkg };
}

export type Surface = Map<string, Map<string, string>>;

/** Export names and types of the package root, as `require` and as `import`. */
export async function readSurface(session: Session, harness: Harness): Promise<Surface> {
  const surface: Surface = new Map();
  const dir = await privateDirectory(harness);
  const report = `${dir}/surface.json`;
  await session.sandbox.run({
    workspace: harness.dir,
    command: ['node', 'introspect.cjs', report, `cjs:${harness.name}`, `esm:${harness.name}`],
    network: false,
    readOnly: true,
    writable: [dir],
    timeoutMs: 60_000,
  });
  const text = await readUntrusted(harness.dir, report);
  if (!text) return surface;
  try {
    const results = JSON.parse(text) as Array<{
      target: string;
      exports?: Array<[string, string]>;
    }>;
    for (const { target, exports } of results) {
      if (exports) surface.set(target.slice(0, target.indexOf(':')), new Map(exports));
    }
  } catch {}
  return surface;
}
