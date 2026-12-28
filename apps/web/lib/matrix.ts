/** Which consumers rely on which exports, from their published contracts. */

import { type CallRecord, type Contract, exportName } from 'callerproof/ledger';

/** Shades in the heat scale. */
export const HEAT_STEPS = 5;

export interface Cell {
  consumer: string;
  calls: CallRecord[];
  /** 0 when unused, otherwise 1 to HEAT_STEPS relative to the busiest cell. */
  step: number;
}

export interface Row {
  key: string;
  entry: string;
  export: string;
  total: number;
  cells: Cell[];
}

export interface Matrix {
  consumers: string[];
  rows: Row[];
  max: number;
}

export function dependencyMatrix(contracts: readonly Contract[]): Matrix {
  const consumers = [...new Set(contracts.map((contract) => contract.consumer))].sort();
  const uses = new Map<string, { entry: string; export: string; by: Map<string, CallRecord[]> }>();
  for (const contract of contracts) {
    for (const call of contract.calls) {
      const name = exportName(call.path);
      const key = `${call.entry}#${name}`;
      let use = uses.get(key);
      if (!use) {
        use = { entry: call.entry, export: name, by: new Map() };
        uses.set(key, use);
      }
      const calls = use.by.get(contract.consumer);
      if (calls) calls.push(call);
      else use.by.set(contract.consumer, [call]);
    }
  }
  const max = Math.max(
    0,
    ...[...uses.values()].flatMap((use) => [...use.by.values()].map((calls) => calls.length)),
  );
  const rows = [...uses].map(([key, use]) => {
    const cells = consumers.map((consumer) => {
      const calls = use.by.get(consumer) ?? [];
      const step = calls.length ? Math.ceil((calls.length / max) * HEAT_STEPS) : 0;
      return { consumer, calls, step };
    });
    const total = cells.reduce((sum, cell) => sum + cell.calls.length, 0);
    return { key, entry: use.entry, export: use.export, total, cells };
  });
  rows.sort((a, b) => b.total - a.total || a.key.localeCompare(b.key));
  return { consumers, rows, max };
}
