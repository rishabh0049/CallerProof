import type { Sandbox } from '../sandbox/sandbox.js';
import { redact } from '../util/redact.js';
import { readUntrusted, removeUntrusted } from '../util/safefs.js';
import { clean } from '../util/sanitize.js';
import { parseJestJson, parseTap, type TestStatus } from './report.js';

export type ReportFormat = 'auto' | 'tap' | 'jest-json' | 'exit-code';
export type Runner = 'node' | 'jest' | 'vitest' | 'mocha' | 'unknown';

const REPORT_FILE = '.callerproof-report.json';

export interface TestRun {
  exitCode: number | null;
  timedOut: boolean;
  format: 'tap' | 'jest-json' | 'exit-code';
  results: Map<string, TestStatus>;
  output: string;
}

/** What the command runs, looking through `npm test` and `npm run`. */
export function scriptText(command: readonly string[], scripts: Record<string, string>): string {
  if (command[0] === 'npm') {
    const script = command[1] === 'test' ? 'test' : command[1] === 'run' ? command[2] : undefined;
    if (script) return scripts[script] ?? '';
  }
  return command.join(' ');
}

export function detectRunner(command: readonly string[], scripts: Record<string, string>): Runner {
  const text = scriptText(command, scripts);
  if (/(?:^|[\s/])vitest(?:\s|$)/.test(text)) return 'vitest';
  if (/(?:^|[\s/])jest(?:\s|$)/.test(text)) return 'jest';
  if (/(?:^|[\s/])mocha(?:\s|$)/.test(text)) return 'mocha';
  // Word by word: the equivalent single pattern backtracks on long scripts.
  const words = text.split(/\s+/);
  const node = words.indexOf('node');
  if (node >= 0 && words.slice(node + 1).some((word) => /^--test(?:=|$)/.test(word))) return 'node';
  return 'unknown';
}

/** Add the flags that make a known runner report each test. */
export function withReporter(
  command: readonly string[],
  runner: Runner,
  format: ReportFormat,
  script = command.join(' '),
): { command: string[]; env: Record<string, string>; format: TestRun['format'] } {
  const unchanged = [...command];
  if (format === 'exit-code') return { command: unchanged, env: {}, format };
  // A second reporter flag stops Node from starting at all.
  if (runner === 'node' && script.includes('--test-reporter')) {
    return { command: unchanged, env: {}, format: 'tap' };
  }
  // Appended flags go to the last command of a chain, which in "jest && eslint"
  // is not the test runner.
  const chain = script.split(/&&|\|\||;|\|/);
  const lastRuns = new RegExp(`\\b${runner}\\b`).test(chain.at(-1) as string);
  if (runner !== 'node' && runner !== 'unknown' && chain.length > 1 && !lastRuns) {
    return { command: unchanged, env: {}, format: 'exit-code' };
  }
  // npm needs "--" before arguments meant for the script.
  const extend = (...args: string[]) =>
    command[0] === 'npm' && !command.includes('--')
      ? [...command, '--', ...args]
      : [...command, ...args];
  switch (runner) {
    case 'node':
      return { command: unchanged, env: { NODE_OPTIONS: '--test-reporter=tap' }, format: 'tap' };
    case 'jest':
      return {
        command: extend('--json', `--outputFile=${REPORT_FILE}`),
        env: {},
        format: 'jest-json',
      };
    case 'vitest':
      return {
        command: extend('--reporter=default', '--reporter=json', `--outputFile=${REPORT_FILE}`),
        env: {},
        format: 'jest-json',
      };
    case 'mocha':
      return { command: extend('--reporter', 'tap'), env: {}, format: 'tap' };
    default:
      // The user told us what the command prints.
      return {
        command: unchanged,
        env: {},
        format: format === 'auto' ? 'exit-code' : format,
      };
  }
}

/** The reporter flag is added to the consumer's options, not put in their place. */
function joinNodeOptions(
  own: Record<string, string>,
  added: Record<string, string>,
): Record<string, string> {
  const options = [own.NODE_OPTIONS, added.NODE_OPTIONS].filter(Boolean).join(' ');
  return { ...own, ...added, ...(options ? { NODE_OPTIONS: options } : {}) };
}

export async function runTests(input: {
  sandbox: Sandbox;
  root: string;
  command: readonly string[];
  scripts: Record<string, string>;
  format: ReportFormat;
  env: Record<string, string>;
  timeoutMs: number;
}): Promise<TestRun> {
  const { sandbox, root, scripts, format, env, timeoutMs } = input;
  const plan = withReporter(
    input.command,
    detectRunner(input.command, scripts),
    format,
    scriptText(input.command, scripts),
  );
  await removeUntrusted(root, REPORT_FILE);
  const result = await sandbox.run({
    workspace: root,
    command: plan.command,
    network: false,
    env: joinNodeOptions(env, plan.env),
    timeoutMs,
  });
  const output = clean(`${result.stdout}\n${result.stderr}`);
  let results = new Map<string, TestStatus>();
  let used = plan.format;
  if (plan.format === 'tap') results = parseTap(clean(result.stdout));
  if (plan.format === 'jest-json') {
    const text = await readUntrusted(root, REPORT_FILE, { maxBytes: 32 * 1024 * 1024 });
    results = (text && parseJestJson(text, sandbox.mountPoint(root))) || new Map();
  }
  // A reporter that printed nothing we understand leaves the exit status.
  if (results.size === 0) used = 'exit-code';
  return {
    exitCode: result.code,
    timedOut: result.timedOut,
    format: used,
    results,
    // Redacted first: cutting first could leave the tail of a secret unrecognised.
    output: redact(output.slice(-64_000)).slice(-6000),
  };
}
