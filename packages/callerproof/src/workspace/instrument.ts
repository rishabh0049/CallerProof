/** Make the installed copies of a library record how they are called. */

import { copyFile, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Sandbox } from '../sandbox/sandbox.js';
import { CallerProofError } from '../util/errors.js';
import { readUntrusted, resolvesInside } from '../util/safefs.js';
import { type EntryFile, findEntries } from './entries.js';

export const RUNTIME_DIR = fileURLToPath(new URL('../../runtime/', import.meta.url));
export const OUTPUT_DIR = '.callerproof-out';
const HELPER_DIR = '__callerproof__';

const posix = (file: string) => file.split(path.sep).join('/');
const relativeRequire = (from: string, to: string) => {
  const relative = posix(path.relative(path.dirname(from), to));
  return relative.startsWith('.') ? relative : `./${relative}`;
};

interface Target {
  entry: EntryFile;
  /** Path relative to the tree root. */
  file: string;
  libDir: string;
}

/**
 * Returns the number of files instrumented. CommonJS files get a wrapper
 * appended, so `require` cycles and static export detection keep working. ES
 * module exports cannot be reassigned, so those files are moved aside and
 * replaced by a module that re-exports them wrapped.
 */
export async function instrumentTree(input: {
  sandbox: Sandbox;
  root: string;
  copies: readonly string[];
  name: string;
  specifiers: readonly string[];
  /** Names the consumer imports from the library. */
  reads?: readonly string[];
}): Promise<number> {
  const { sandbox, root, copies, name, specifiers, reads = [] } = input;
  const mount = sandbox.mountPoint(root);
  const targets: Target[] = [];
  for (const libDir of copies) {
    const full = path.join(root, libDir);
    if (!(await resolvesInside(root, full))) {
      throw new CallerProofError(
        `Installed copy of ${name} points outside the workspace: ${libDir}`,
      );
    }
    const helpers = path.join(full, HELPER_DIR);
    // The package may ship something with this name; never write through it.
    await rm(helpers, { recursive: true, force: true });
    await mkdir(helpers);
    for (const file of ['capture.cjs', 'codec.cjs']) {
      await copyFile(path.join(RUNTIME_DIR, file), path.join(helpers, file));
    }
    for (const entry of await findEntries(full, name, specifiers)) {
      targets.push({ entry, file: path.join(libDir, entry.file), libDir });
    }
  }

  const esm = targets.filter((target) => target.entry.format === 'esm');
  const exportNames = await listExports(sandbox, root, esm);

  let instrumented = 0;
  for (const target of targets) {
    const { entry, file, libDir } = target;
    const source = await readUntrusted(root, file, { maxBytes: 16 * 1024 * 1024 });
    if (source === undefined) continue;
    const config = JSON.stringify({
      entry: entry.specifier,
      format: entry.format,
      outDir: path.posix.join(mount, OUTPUT_DIR),
      libDir: path.posix.join(mount, posix(libDir)),
      root: mount,
      ...(entry.format === 'esm' && reads.length ? { reads } : {}),
    });
    const recorder = relativeRequire(file, path.join(libDir, HELPER_DIR, 'capture.cjs'));
    const full = path.join(root, file);
    if (entry.format === 'cjs') {
      await rm(full, { force: true });
      await writeFile(
        full,
        `${source}\n;require(${JSON.stringify(recorder)}).install(module, ${config});\n`,
      );
    } else {
      const names = exportNames.get(file);
      if (!names) continue;
      const { dir, name: stem, ext } = path.parse(full);
      const original = path.join(dir, `${stem}.__callerproof_orig${ext}`);
      await rename(full, original);
      const bindings = names.map((_, i) => `const _${i} = wrapped[${JSON.stringify(names[i])}];`);
      const list = names.map(
        (n, i) => `_${i} as ${n === 'default' ? 'default' : JSON.stringify(n)}`,
      );
      await writeFile(
        full,
        [
          `import * as original from ${JSON.stringify(`./${path.basename(original)}`)};`,
          `import recorder from ${JSON.stringify(recorder)};`,
          `const wrapped = recorder.instrument(original, ${config});`,
          ...bindings,
          `export { ${list.join(', ')} };`,
          '',
        ].join('\n'),
      );
    }
    instrumented++;
  }
  return instrumented;
}

/** Import each ES module in the sandbox to learn its export names. */
async function listExports(
  sandbox: Sandbox,
  root: string,
  targets: readonly Target[],
): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (targets.length === 0) return out;
  const script = '.callerproof-introspect.cjs';
  const report = '.callerproof-introspect.json';
  for (const file of [script, report]) await rm(path.join(root, file), { force: true });
  await copyFile(path.join(RUNTIME_DIR, 'introspect.cjs'), path.join(root, script));
  const mount = sandbox.mountPoint(root);
  const argument = (target: Target) => `esm:${path.posix.join(mount, posix(target.file))}`;
  await sandbox.run({
    workspace: root,
    command: ['node', script, report, ...targets.map(argument)],
    network: false,
    timeoutMs: 60_000,
  });
  const text = await readUntrusted(root, report);
  for (const file of [script, report]) await rm(path.join(root, file), { force: true });
  if (text === undefined) return out;
  const results = JSON.parse(text) as Array<{ target?: string; exports?: Array<[string, string]> }>;
  for (const target of targets) {
    const result = results.find((item) => item.target === argument(target));
    if (result?.exports)
      out.set(
        target.file,
        result.exports.map(([exported]) => String(exported)),
      );
  }
  return out;
}
