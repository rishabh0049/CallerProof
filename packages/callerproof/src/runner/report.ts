/** Turn test runner output into a status per test. */

import type { TestStatus } from '../domain/types.js';

const SEPARATOR = ' › ';
const MAX_TESTS = 20_000;
/** Test output is third-party text, and the patterns below slow down badly on huge lines. */
const MAX_LINE = 2000;
/** Bounds on names, so that crafted output cannot use up the host's memory. */
const MAX_NAME = 500;
const MAX_DEPTH = 20;

/** A name that occurs twice gets a counter, so results pair up across runs. */
function adder(results: Map<string, TestStatus>) {
  // Where the count for a name had got to: counting up from 2 each time is quadratic.
  const next = new Map<string, number>();
  return (full: string, status: TestStatus): void => {
    if (results.size >= MAX_TESTS) return;
    const name = full.length > MAX_NAME ? full.slice(0, MAX_NAME) : full;
    let key = name;
    let i = next.get(name) ?? 2;
    while (results.has(key)) key = `${name} (${i++})`;
    next.set(name, i);
    results.set(key, status);
  };
}

/** TAP 13/14 as printed by node:test, mocha and tap. */
export function parseTap(output: string): Map<string, TestStatus> {
  const found: Array<{ name: string; status: TestStatus; parent: boolean }> = [];
  const stack: Array<{ indent: number; name: string; hasChildren: boolean }> = [];
  let yaml = false;
  for (const raw of output.split(/\r?\n/)) {
    const line = raw.length > MAX_LINE ? raw.slice(0, MAX_LINE) : raw;
    if (yaml) {
      if (/^\s*\.\.\.\s*$/.test(line)) yaml = false;
      continue;
    }
    if (/^\s+---\s*$/.test(line)) {
      yaml = true;
      continue;
    }
    const subtest = line.match(/^(\s*)# Subtest: (.*)$/);
    if (subtest) {
      const indent = (subtest[1] as string).length;
      while (stack.length && (stack.at(-1) as { indent: number }).indent >= indent) stack.pop();
      const parent = stack.at(-1);
      if (parent) parent.hasChildren = true;
      if (stack.length < MAX_DEPTH) {
        stack.push({ indent, name: (subtest[2] as string).slice(0, MAX_NAME), hasChildren: false });
      }
      continue;
    }
    const result = line.match(
      /^(\s*)(not )?ok\b(?:\s+\d+)?(?:\s+-)?\s*(.*?)(?:\s+#\s*(SKIP|TODO)\b.*)?$/i,
    );
    if (!result) continue;
    const indent = (result[1] as string).length;
    const own = stack.find((frame) => frame.indent === indent);
    const parents = stack.filter((frame) => frame.indent < indent).map((frame) => frame.name);
    if (found.length >= MAX_TESTS * 2) break;
    found.push({
      name: [...parents, result[3] || '(unnamed)'].join(SEPARATOR).slice(0, MAX_NAME),
      status: result[4] ? 'skip' : result[2] ? 'fail' : 'pass',
      parent: Boolean(own?.hasChildren),
    });
  }
  const results = new Map<string, TestStatus>();
  const add = adder(results);
  // A suite fails because a test in it failed; counting both would double up.
  for (const test of found) if (!test.parent) add(test.name, test.status);
  return results;
}

interface JestReport {
  testResults?: Array<{
    name?: string;
    status?: string;
    assertionResults?: Array<{ fullName?: string; title?: string; status?: string }>;
  }>;
}

/** The --json report of Jest, which Vitest's json reporter also produces. */
export function parseJestJson(text: string, root: string): Map<string, TestStatus> | undefined {
  let report: JestReport;
  try {
    report = JSON.parse(text) as JestReport;
  } catch {
    return undefined;
  }
  if (!Array.isArray(report?.testResults)) return undefined;
  const results = new Map<string, TestStatus>();
  const add = adder(results);
  for (const file of report.testResults) {
    const name = String(file.name ?? '').replace(`${root}/`, '');
    const assertions = file.assertionResults ?? [];
    for (const test of assertions) {
      const status = test.status === 'passed' ? 'pass' : test.status === 'failed' ? 'fail' : 'skip';
      add([name, test.fullName ?? test.title ?? '(unnamed)'].join(SEPARATOR), status);
    }
    if (assertions.length === 0 && file.status === 'failed') {
      add(`${name}${SEPARATOR}(file failed to run)`, 'fail');
    }
  }
  return results;
}
