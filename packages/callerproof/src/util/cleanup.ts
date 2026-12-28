/**
 * What must still happen if the process is interrupted. Children run in their own
 * process groups, so a Ctrl-C at the terminal does not reach them by itself.
 * Tasks are synchronous: nothing else can start while they run.
 */

const pending = new Set<() => void>();

/** Returns a function that withdraws the task once it is no longer needed. */
export function deferCleanup(task: () => void): () => void {
  pending.add(task);
  return () => {
    pending.delete(task);
  };
}

/** Newest first, so that processes stop before their workspace is removed. */
export function runCleanups(): void {
  const tasks = [...pending].reverse();
  pending.clear();
  for (const task of tasks) {
    try {
      task();
    } catch {}
  }
}
