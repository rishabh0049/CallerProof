/** Find and replace copies of the library inside an installed consumer tree. */

import { cp, lstat, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import { CallerProofError } from '../util/errors.js';
import {
  ensureDirectory,
  listUntrusted,
  readUntrusted,
  removeUntrusted,
  resolvesInside,
} from '../util/safefs.js';
import { readPackageJson } from './entries.js';

const MAX_PACKAGES = 20_000;

async function isRealDirectory(dir: string): Promise<boolean> {
  try {
    return (await lstat(dir)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Every installed copy of `name`, relative to `root`, the one the project itself
 * loads first. Symlinked packages are ignored: following one could leave the
 * workspace.
 */
export async function findPackageCopies(root: string, name: string): Promise<string[]> {
  const copies: string[] = [];
  let visited = 0;

  const visitPackage = async (relative: string, packageName: string) => {
    if (++visited > MAX_PACKAGES) return;
    const full = path.join(root, relative);
    if (!(await isRealDirectory(full))) return;
    if (packageName === name && (await readPackageJson(full))?.name === name) copies.push(relative);
    await visitModules(path.join(relative, 'node_modules'));
  };

  const visitModules = async (modules: string) => {
    for (const entry of await listUntrusted(root, modules)) {
      if (entry.startsWith('.')) continue;
      if (!entry.startsWith('@')) {
        await visitPackage(path.join(modules, entry), entry);
        continue;
      }
      for (const scoped of await listUntrusted(root, path.join(modules, entry))) {
        await visitPackage(path.join(modules, entry, scoped), `${entry}/${scoped}`);
      }
    }
  };

  // Workspaces keep their own node_modules further down.
  const visitProject = async (relative: string, depth: number) => {
    for (const entry of await listUntrusted(root, relative || '.')) {
      const child = path.join(relative, entry);
      if (entry === 'node_modules') await visitModules(child);
      else if (
        depth < 4 &&
        !entry.startsWith('.') &&
        (await isRealDirectory(path.join(root, child)))
      ) {
        await visitProject(child, depth + 1);
      }
    }
  };

  await visitProject('', 0);
  const nesting = (copy: string) => copy.split('node_modules').length;
  const depth = (copy: string) => copy.split(path.sep).length;
  return copies.sort(
    (a, b) => nesting(a) - nesting(b) || depth(a) - depth(b) || a.localeCompare(b),
  );
}

/** The part of a version that must match for one release to replace another. */
function releaseLine(version: string | undefined): string {
  const [major, minor] = (version ?? '').split('.');
  return major === '0' ? `0.${minor}` : (major ?? '');
}

/**
 * The copies an upgrade would reach: those on the same release line as the first.
 * A build tool's own, older major of the library would not change.
 */
export async function copiesToSwap(root: string, copies: readonly string[]): Promise<string[]> {
  const lines = await Promise.all(
    copies.map(async (copy) =>
      releaseLine((await readPackageJson(path.join(root, copy)))?.version),
    ),
  );
  return copies.filter((_, i) => lines[i] === lines[0]);
}

/** The text of the consumer's own source files. */
async function sources(root: string): Promise<string[]> {
  const found: string[] = [];
  let files = 0;
  const walk = async (relative: string, depth: number) => {
    if (depth > 8) return;
    for (const entry of await listUntrusted(root, relative || '.')) {
      if (entry === 'node_modules' || entry.startsWith('.')) continue;
      const child = path.join(relative, entry);
      const stats = await lstat(path.join(root, child)).catch(() => undefined);
      if (stats?.isDirectory()) await walk(child, depth + 1);
      else if (stats?.isFile() && /\.(?:[cm]?[jt]sx?)$/.test(entry) && ++files <= 2000) {
        const text = await readUntrusted(root, child, { maxBytes: 512 * 1024 });
        if (text !== undefined) found.push(text);
      }
    }
  };
  await walk('', 0);
  return found;
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * What the consumer's source asks of `name`: the subpaths it imports, such as
 * "lib/parse", and the names it imports from the package or those subpaths.
 */
export async function findImports(
  root: string,
  name: string,
): Promise<{ specifiers: string[]; names: string[] }> {
  const specifier = `${escapeRegExp(name)}(?:/[A-Za-z0-9._/-]+)?`;
  const subpaths = new RegExp(`['"](${escapeRegExp(name)}/[A-Za-z0-9._/-]+)['"]`, 'g');
  const lists = [
    new RegExp(`import[^;'"{}]{0,200}\\{([^{}]{0,2000})\\}\\s*from\\s*['"]${specifier}['"]`, 'g'),
    new RegExp(`\\{([^{}]{0,2000})\\}\\s*=\\s*await\\s+import\\(\\s*['"]${specifier}['"]`, 'g'),
  ];
  const specifiers = new Set<string>();
  const names = new Set<string>();
  for (const text of await sources(root)) {
    for (const match of text.matchAll(subpaths)) specifiers.add(match[1] as string);
    for (const pattern of lists) {
      for (const match of text.matchAll(pattern)) {
        for (const item of (match[1] as string).split(',')) {
          // "a as b" and "a: b" both import `a`.
          const imported = item.trim().split(/\s+as\s+|\s*:\s*/)[0];
          if (imported) names.add(imported);
        }
      }
    }
  }
  return { specifiers: [...specifiers].sort(), names: [...names].sort().slice(0, 200) };
}

export function dependenciesDiffer(
  a: Record<string, unknown> | undefined,
  b: Record<string, unknown> | undefined,
): boolean {
  const view = (pkg: Record<string, unknown> | undefined) =>
    JSON.stringify(
      ['dependencies', 'peerDependencies', 'optionalDependencies'].map((key) =>
        Object.entries((pkg?.[key] as Record<string, string> | undefined) ?? {}).sort(),
      ),
    );
  return view(a) !== view(b);
}

/**
 * Put the files of another version in place of each installed copy. Only the
 * library changes, so a difference in behaviour can only come from it.
 *
 * `harness` is a directory where that version was installed with its dependencies.
 */
export async function swapLibrary(input: {
  root: string;
  copies: readonly string[];
  harness: string;
  name: string;
  withDependencies: boolean;
}): Promise<void> {
  const { root, copies, harness, name, withDependencies } = input;
  const source = path.join(harness, 'node_modules', name);
  for (const copy of copies) {
    const target = path.join(root, copy);
    if (!(await resolvesInside(root, target))) {
      throw new CallerProofError(`Installed copy of ${name} points outside the workspace: ${copy}`);
    }
    for (const entry of await listUntrusted(root, copy)) {
      if (entry !== 'node_modules')
        await rm(path.join(target, entry), { recursive: true, force: true });
    }
    await cp(source, target, {
      recursive: true,
      verbatimSymlinks: true,
      force: true,
      filter: (file) => path.relative(source, file).split(path.sep)[0] !== 'node_modules',
    });
    if (!withDependencies) continue;
    // Nest the new version's dependencies under the library so they win resolution
    // without disturbing what the rest of the consumer uses.
    // The consumer's code has run here and may have left links at any level, so
    // every directory on the way down is made real before anything is touched.
    const base = await realpath(target);
    const nested = await ensureDirectory(base, 'node_modules');
    for (const entry of await listUntrusted(harness, 'node_modules')) {
      if (entry.startsWith('.')) continue;
      // A scope is shared: leave out the library itself, not its neighbours.
      const packages = entry.startsWith('@')
        ? (await listUntrusted(harness, path.join('node_modules', entry))).map(
            (child) => `${entry}/${child}`,
          )
        : [entry];
      for (const dependency of packages) {
        if (dependency === name) continue;
        await ensureDirectory(nested, path.dirname(dependency));
        await removeUntrusted(nested, dependency);
        await cp(path.join(harness, 'node_modules', dependency), path.join(nested, dependency), {
          recursive: true,
          verbatimSymlinks: true,
        });
      }
    }
  }
}
