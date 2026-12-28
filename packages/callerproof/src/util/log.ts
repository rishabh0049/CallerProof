import { redactDeep } from './redact.js';
import { clean } from './sanitize.js';

const LEVELS = { silent: 0, error: 1, warn: 2, info: 3, debug: 4 } as const;
export type LogLevel = keyof typeof LEVELS;

let threshold: number = LEVELS[(process.env.CALLERPROOF_LOG as LogLevel) ?? 'info'] ?? LEVELS.info;

export function setLogLevel(level: LogLevel): void {
  threshold = LEVELS[level];
}

function write(
  level: Exclude<LogLevel, 'silent'>,
  scope: string,
  message: string,
  context?: object,
) {
  if (LEVELS[level] > threshold) return;
  const extra = context ? ` ${JSON.stringify(redactDeep(context))}` : '';
  // stderr keeps stdout clean for reports and for the MCP stdio transport.
  process.stderr.write(`${clean(`[${scope}] ${redactDeep(message)}${extra}`)}\n`);
}

export const log = {
  error: (scope: string, message: string, context?: object) =>
    write('error', scope, message, context),
  warn: (scope: string, message: string, context?: object) =>
    write('warn', scope, message, context),
  info: (scope: string, message: string, context?: object) =>
    write('info', scope, message, context),
  debug: (scope: string, message: string, context?: object) =>
    write('debug', scope, message, context),
};
