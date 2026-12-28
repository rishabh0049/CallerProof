'use strict';

/*
 * Lists what a module exports, from inside the sandbox.
 * Usage: node introspect.cjs <output.json> <cjs|esm>:<specifier or absolute path> ...
 */

const fs = require('node:fs');
const { pathToFileURL } = require('node:url');

const INTERNAL = new Set(['length', 'name', 'prototype', 'caller', 'arguments']);

async function describe(target) {
  const colon = target.indexOf(':');
  const format = target.slice(0, colon);
  const specifier = target.slice(colon + 1);
  try {
    const module =
      format === 'esm'
        ? await import(specifier.startsWith('/') ? pathToFileURL(specifier).href : specifier)
        : require(specifier);
    const hasMembers = module && (typeof module === 'object' || typeof module === 'function');
    const keys = hasMembers
      ? Object.keys(module).filter((key) => typeof module !== 'function' || !INTERNAL.has(key))
      : [];
    return {
      target,
      type: typeof module,
      exports: keys.slice(0, 500).map((key) => [key, typeof module[key]]),
    };
  } catch (error) {
    return { target, error: String(error?.message).slice(0, 500) };
  }
}

async function main() {
  const [output, ...targets] = process.argv.slice(2);
  const results = [];
  for (const target of targets) results.push(await describe(target));
  fs.writeFileSync(output, JSON.stringify(results));
  process.exit(0);
}

main().catch((error) => {
  process.stderr.write(`[introspect] ${error?.message}\n`);
  process.exit(70);
});
