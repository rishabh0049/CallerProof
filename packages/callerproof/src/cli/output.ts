import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Run } from '../domain/types.js';
import { exitCode, type FailOn } from '../domain/verdict.js';
import { renderMarkdown } from '../report/markdown.js';
import { renderTerminal } from '../report/terminal.js';
import { CallerProofError } from '../util/errors.js';

export const FORMATS = ['terminal', 'json', 'markdown'] as const;
export type Format = (typeof FORMATS)[number];

export function render(run: Run, format: Format, color: boolean): string {
  if (format === 'json') return `${JSON.stringify(run, null, 2)}\n`;
  if (format === 'markdown') return renderMarkdown(run);
  return renderTerminal(run, { color });
}

export function useColor(): boolean {
  if (process.env.NO_COLOR) return false;
  return Boolean(process.env.FORCE_COLOR) || process.stdout.isTTY === true;
}

export interface OutputOptions {
  format: Format;
  output?: string | undefined;
  markdown?: string | undefined;
  json?: string | undefined;
}

async function save(file: string, content: string): Promise<void> {
  await mkdir(path.dirname(path.resolve(file)), { recursive: true });
  await writeFile(file, content);
}

/** Print one format; optionally write others, so CI needs a single run. */
export async function emit(run: Run, options: OutputOptions): Promise<void> {
  if (options.json) await save(options.json, render(run, 'json', false));
  if (options.markdown) await save(options.markdown, renderMarkdown(run));
  if (options.output) await save(options.output, render(run, options.format, false));
  else process.stdout.write(`${render(run, options.format, useColor())}\n`);
}

export function parseChoice<T extends string>(choices: readonly T[], what: string) {
  return (value: string): T => {
    if (!choices.includes(value as T)) {
      throw new CallerProofError(`${what} must be one of: ${choices.join(', ')}`);
    }
    return value as T;
  };
}

export function finish(run: Run, failOn: FailOn, allowInconclusive: boolean): void {
  const verdicts = run.consumers.map((consumer) => consumer.verdict);
  process.exitCode = exitCode(verdicts, failOn, allowInconclusive);
}
