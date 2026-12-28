/** Programmatic API. */

export { type AppContext, check, openLedger, openMemory, verify } from './app.js';
export { type Config, configSchema, loadConfig, parseConfig } from './config/config.js';
export { parseContract } from './domain/schema.js';
export type * from './domain/types.js';
export { exitCode, type FailOn } from './domain/verdict.js';
export { renderMarkdown } from './report/markdown.js';
export { renderTerminal } from './report/terminal.js';
export { VERSION } from './version.js';
