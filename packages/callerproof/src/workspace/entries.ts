/** Work out which files of a library a consumer actually loads. */

import { stat } from 'node:fs/promises';
import path from 'node:path';
import type { ModuleFormat } from '../domain/types.js';
import { isInside, readUntrusted, resolvesInside } from '../util/safefs.js';

export interface PackageJson {
  name?: string;
  version?: string;
  type?: string;
  main?: string;
  exports?: unknown;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}

export interface EntryFile {
  specifier: string;
  format: ModuleFormat;
  /** Relative to the library directory. */
  file: string;
}

export async function readPackageJson(dir: string): Promise<PackageJson | undefined> {
  const text = await readUntrusted(dir, 'package.json', { maxBytes: 1024 * 1024 });
  if (text === undefined) return undefined;
  try {
    const json: unknown = JSON.parse(text);
    return json && typeof json === 'object' && !Array.isArray(json)
      ? (json as PackageJson)
      : undefined;
  } catch {
    return undefined;
  }
}

function resolveTarget(
  target: unknown,
  conditions: ReadonlySet<string>,
): string | null | undefined {
  if (typeof target === 'string') {
    const parts = target.split('/');
    if (!target.startsWith('./') || parts.includes('..') || parts.includes('node_modules')) {
      return undefined;
    }
    return target;
  }
  if (Array.isArray(target)) {
    for (const item of target) {
      const found = resolveTarget(item, conditions);
      if (found) return found;
    }
    return undefined;
  }
  if (target === null) return null;
  if (typeof target === 'object') {
    for (const [key, value] of Object.entries(target as object)) {
      if (key !== 'default' && !conditions.has(key)) continue;
      const found = resolveTarget(value, conditions);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

/** The "exports" resolution subset that Node applies to a bare specifier. */
export function resolveExports(
  exportsField: unknown,
  subpath: string,
  conditions: ReadonlySet<string>,
): string | null | undefined {
  const isSubpathMap =
    exportsField !== null &&
    typeof exportsField === 'object' &&
    !Array.isArray(exportsField) &&
    Object.keys(exportsField).some((key) => key.startsWith('.'));
  if (!isSubpathMap) return subpath === '.' ? resolveTarget(exportsField, conditions) : undefined;

  const map = exportsField as Record<string, unknown>;
  if (Object.hasOwn(map, subpath) && !subpath.includes('*')) {
    return resolveTarget(map[subpath], conditions);
  }
  let best: { key: string; star: number; match: string } | undefined;
  for (const key of Object.keys(map)) {
    const star = key.indexOf('*');
    if (star === -1) continue;
    const prefix = key.slice(0, star);
    const suffix = key.slice(star + 1);
    if (!subpath.startsWith(prefix) || !subpath.endsWith(suffix) || subpath.length < key.length) {
      continue;
    }
    // As Node orders them: the longer prefix wins, then the longer pattern.
    if (!best || star > best.star || (star === best.star && key.length > best.key.length)) {
      best = { key, star, match: subpath.slice(star, subpath.length - suffix.length) };
    }
  }
  if (!best) return undefined;
  const found = resolveTarget(map[best.key], conditions);
  return typeof found === 'string' ? found.replaceAll('*', best.match) : found;
}

async function isFile(file: string): Promise<boolean> {
  try {
    return (await stat(file)).isFile();
  } catch {
    return false;
  }
}

/** Node's extension and directory probing, used when there is no "exports" field. */
async function resolveFile(libDir: string, request: string): Promise<string | undefined> {
  const base = path.resolve(libDir, request);
  for (const candidate of [base, `${base}.js`, `${base}.json`, path.join(base, 'index.js')]) {
    if (isInside(libDir, candidate) && (await isFile(candidate))) return candidate;
  }
  return undefined;
}

async function formatOf(libDir: string, file: string): Promise<ModuleFormat | undefined> {
  if (file.endsWith('.mjs')) return 'esm';
  if (file.endsWith('.cjs')) return 'cjs';
  if (!file.endsWith('.js')) return undefined;
  let dir = path.dirname(file);
  while (isInside(libDir, dir)) {
    const pkg = await readPackageJson(dir);
    if (pkg) return pkg.type === 'module' ? 'esm' : 'cjs';
    if (dir === libDir) break;
    dir = path.dirname(dir);
  }
  return 'cjs';
}

/**
 * Entry files for the package root and for each subpath the consumer imports.
 * The same file is listed once, under the first specifier that reaches it.
 */
export async function findEntries(
  libDir: string,
  name: string,
  specifiers: readonly string[],
): Promise<EntryFile[]> {
  const pkg = await readPackageJson(libDir);
  if (!pkg) return [];
  const found = new Map<string, EntryFile>();
  for (const specifier of [name, ...specifiers.filter((s) => s.startsWith(`${name}/`)).sort()]) {
    const subpath = specifier === name ? '.' : `.${specifier.slice(name.length)}`;
    // A test environment that imitates a browser loads the browser build.
    for (const [condition, platform] of [
      ['require', 'node'],
      ['import', 'node'],
      ['require', 'browser'],
      ['import', 'browser'],
    ] as const) {
      let file: string | undefined;
      if (pkg.exports !== undefined && pkg.exports !== null) {
        // Node also honours "module-sync", for require and import alike.
        const conditions = new Set([condition, platform, 'module-sync']);
        const target = resolveExports(pkg.exports, subpath, conditions);
        if (typeof target === 'string') file = path.resolve(libDir, target);
      } else {
        const request = subpath === '.' ? (pkg.main ?? 'index.js') : subpath;
        file = await resolveFile(libDir, request);
        if (!file && subpath === '.') file = await resolveFile(libDir, 'index.js');
      }
      if (!file || !(await isFile(file)) || !(await resolvesInside(libDir, file))) continue;
      const format = await formatOf(libDir, file);
      const relative = path.relative(libDir, file);
      if (format && !found.has(relative))
        found.set(relative, { specifier, format, file: relative });
    }
  }
  return [...found.values()];
}
