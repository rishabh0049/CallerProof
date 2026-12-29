/** Compare what two versions export, and note who uses what changed. */

import type { CallRecord, SurfaceChange } from './types.js';

type Surface = ReadonlyMap<string, ReadonlyMap<string, string>>;

export function diffSurface(
  library: string,
  before: Surface,
  after: Surface,
  usage: ReadonlyArray<{ consumer: string; records: readonly CallRecord[] }>,
): SurfaceChange[] {
  const changes = new Map<string, SurfaceChange>();
  for (const [format, old] of before) {
    const next = after.get(format);
    if (!next) continue;
    for (const name of new Set([...old.keys(), ...next.keys()])) {
      // Added by Node itself to every CommonJS namespace.
      if (name === 'module.exports') continue;
      const change = !next.has(name)
        ? 'removed'
        : !old.has(name)
          ? 'added'
          : old.get(name) !== next.get(name)
            ? 'type_changed'
            : undefined;
      if (!change || changes.has(name)) continue;
      const usedBy = usage
        .filter(({ records }) =>
          records.some((record) => record.entry === library && record.path[0] === name),
        )
        .map(({ consumer }) => consumer);
      changes.set(name, { entry: library, export: name, change, usedBy: [...new Set(usedBy)] });
    }
  }
  return [...changes.values()].sort((a, b) => a.export.localeCompare(b.export));
}
