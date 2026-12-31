/**
 * Filesystem access for directories that third-party code has written to.
 *
 * Code running in the sandbox can leave symlinks, named pipes or huge files in
 * its workspace. Reading them naively on the host would follow a link to, say,
 * ~/.ssh and carry the content into a report or a model prompt. Writing is worse:
 * a link planted where the host writes next redirects the write to any file the
 * user owns. Everything here refuses to leave the workspace.
 */

import { chmodSync, constants, cpSync, lstatSync, readdirSync, rmSync } from 'node:fs';
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readlink,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { CallerProofError } from './errors.js';

const TEMP_PREFIX = 'callerproof-';

/** Directories and files never copied into a sandbox. */
const EXCLUDED = new Set([
  'node_modules',
  '.git',
  '.callerproof',
  '.npmrc',
  '.yarnrc.yml',
  '.netrc',
  '_netrc',
  '.yarnrc',
  '.pypirc',
  '.git-credentials',
  '.envrc',
  '.aws',
  '.ssh',
  'env.json',
]);

/** Temporary roots made by this process; nothing else may be deleted recursively. */
const created = new Set<string>();

export function isExcluded(file: string): boolean {
  // Some file systems ignore case, so ".ENV" is the same file as ".env".
  const name = file.toLowerCase();
  if (EXCLUDED.has(name) || name.startsWith('.npmrc.')) return true;
  return name === '.env' || (name.startsWith('.env.') && name !== '.env.example');
}

export function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return (
    relative === '' ||
    (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

/** True when `target` exists and resolves, through every symlink, to inside `root`. */
export async function resolvesInside(root: string, target: string): Promise<boolean> {
  try {
    const [realRoot, realTarget] = await Promise.all([realpath(root), realpath(target)]);
    return isInside(realRoot, realTarget);
  } catch {
    return false;
  }
}

export interface ReadOptions {
  maxBytes?: number;
  /** Return the first `maxBytes` of a larger file instead of nothing. */
  truncate?: boolean;
}

/**
 * Read a regular file inside `root`. Returns undefined for anything else:
 * missing, symlink, pipe, device, outside the root or over the size limit.
 */
export async function readUntrusted(
  root: string,
  relativePath: string,
  { maxBytes = 2 * 1024 * 1024, truncate = false }: ReadOptions = {},
): Promise<string | undefined> {
  const full = path.resolve(root, relativePath);
  if (!isInside(path.resolve(root), full)) return undefined;
  if (!(await resolvesInside(root, path.dirname(full)))) return undefined;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    // O_NOFOLLOW rejects a symlink; O_NONBLOCK stops a named pipe from hanging us.
    handle = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stats = await handle.stat();
    if (!stats.isFile() || (stats.size > maxBytes && !truncate)) return undefined;
    const length = Math.min(stats.size, maxBytes);
    const buffer = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
      const { bytesRead } = await handle.read(buffer, offset, length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return buffer.subarray(0, offset).toString('utf8');
  } catch {
    return undefined;
  } finally {
    await handle?.close();
  }
}

/** Names of the entries in a directory inside `root`, or [] if it is not a real directory there. */
export async function listUntrusted(root: string, relativePath: string): Promise<string[]> {
  const full = path.resolve(root, relativePath);
  try {
    if (!(await lstat(full)).isDirectory()) return [];
    if (!(await resolvesInside(root, full))) return [];
    return (await readdir(full)).sort();
  } catch {
    return [];
  }
}

/** Make `relativePath` a real directory inside `root`, replacing anything else found there. */
export async function ensureDirectory(root: string, relativePath: string): Promise<string> {
  const base = path.resolve(root);
  const target = path.resolve(base, relativePath);
  if (!isInside(base, target)) {
    throw new CallerProofError(`Refusing to write outside the workspace: ${relativePath}`);
  }
  let current = base;
  for (const segment of path.relative(base, target).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    const stats = await lstat(current).catch(() => undefined);
    if (stats?.isDirectory()) continue;
    if (stats) await rm(current, { force: true });
    await mkdir(current).catch(async (error: NodeJS.ErrnoException) => {
      // Consumers are checked in parallel and share a harness: another may have made it.
      if (error.code !== 'EEXIST' || !(await lstat(current)).isDirectory()) throw error;
    });
  }
  return current;
}

/** Remove whatever is at `relativePath` inside `root`. A link is removed, not followed. */
export async function removeUntrusted(root: string, relativePath: string): Promise<void> {
  if (path.resolve(root, relativePath) === path.resolve(root)) {
    throw new CallerProofError('Refusing to delete a workspace from inside');
  }
  const parent = await ensureDirectory(root, path.dirname(relativePath));
  await rm(path.join(parent, path.basename(relativePath)), { recursive: true, force: true });
}

/** Write a new file inside `root`, never through anything that was there before. */
export async function writeUntrusted(
  root: string,
  relativePath: string,
  content: string | Uint8Array,
): Promise<void> {
  await removeUntrusted(root, relativePath);
  // "wx" fails on an existing path, links included, rather than follow it.
  await writeFile(path.resolve(root, relativePath), content, { flag: 'wx' });
}

/**
 * Copy a source tree into a workspace, leaving out dependencies, VCS data and
 * secrets, and dropping symlinks that point outside the tree.
 */
export async function copySource(from: string, to: string): Promise<void> {
  const root = await realpath(from);
  await cp(root, to, {
    recursive: true,
    verbatimSymlinks: true,
    filter: async (source) => {
      if (source === root) return true;
      if (isExcluded(path.basename(source))) return false;
      const stats = await lstat(source);
      if (stats.isSymbolicLink()) {
        const link = await readlink(source);
        if (path.isAbsolute(link) || !isInside(root, path.resolve(path.dirname(source), link))) {
          return false;
        }
        // A chain of links can climb out where each one alone does not.
        const real = await realpath(source).catch(() => undefined);
        return real === undefined || isInside(root, real);
      }
      return stats.isFile() || stats.isDirectory();
    },
  });
}

/** Full copy of an installed tree, preserving relative symlinks such as node_modules/.bin. */
export async function cloneTree(from: string, to: string): Promise<void> {
  // The asynchronous copy is many times slower over a tree of small files.
  cpSync(from, to, {
    recursive: true,
    verbatimSymlinks: true,
    preserveTimestamps: true,
    filter: (source) => {
      const stats = lstatSync(source);
      return stats.isFile() || stats.isDirectory() || stats.isSymbolicLink();
    },
  });
}

export async function createTempRoot(): Promise<string> {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), TEMP_PREFIX)));
  created.add(directory);
  return directory;
}

/** Sandboxed code may have dropped write permission on a subdirectory. */
function makeWritable(directory: string): void {
  try {
    chmodSync(directory, 0o700);
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) makeWritable(path.join(directory, entry.name));
    }
  } catch {}
}

function removeRecursively(directory: string): void {
  try {
    rmSync(directory, { recursive: true, force: true });
  } catch {
    makeWritable(directory);
    rmSync(directory, { recursive: true, force: true });
  }
}

/** Delete a subdirectory of a workspace, and nothing outside it. */
export async function removeTree(root: string, target: string): Promise<void> {
  const resolved = path.resolve(target);
  if (resolved === path.resolve(root) || !isInside(path.resolve(root), resolved)) {
    throw new CallerProofError(`Refusing to delete a directory outside the workspace: ${target}`);
  }
  removeRecursively(resolved);
}

/** Delete a directory created by createTempRoot, and nothing else. */
export function removeTempRoot(directory: string): void {
  if (!created.has(directory)) {
    throw new CallerProofError(
      `Refusing to delete a directory CallerProof did not create: ${directory}`,
    );
  }
  removeRecursively(directory);
  created.delete(directory);
}

/** Where CallerProof keeps what may be reused between runs. */
export function cacheRoot(): string {
  return path.join(process.env.XDG_CACHE_HOME || path.join(homedir(), '.cache'), 'callerproof');
}
