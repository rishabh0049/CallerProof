import { readFile } from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import path from 'node:path';
import { z } from 'zod';
import { PACKAGE_NAME } from '../domain/schema.js';
import { CallerProofError, errorMessage } from '../util/errors.js';

export const CONFIG_FILE = 'callerproof.config.json';

/** An argument vector. There is no shell, so there is no quoting to get wrong. */
const command = z.array(z.string().min(1)).min(1);

const relativeDir = z
  .string()
  .refine((value) => !path.isAbsolute(value) && !value.split(/[\\/]/).includes('..'), {
    message: 'must be a relative path without ".."',
  });

const gitSource = z.strictObject({
  git: z.string().refine(isSafeGitUrl, 'must be an https:// URL without embedded credentials'),
  ref: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/, 'must be a branch, tag or commit id')
    .optional(),
  dir: relativeDir.optional(),
});

const pathSource = z.strictObject({ path: z.string().min(1) });

/** A version of the library: a published release or a directory. */
export const versionSpec = z
  .string()
  .regex(
    /^(npm:[A-Za-z0-9][A-Za-z0-9.+_-]*|path:.+)$/,
    'use "npm:<version or tag>" or "path:<directory>"',
  );

const consumer = z.strictObject({
  name: z
    .string()
    .regex(
      /^@?[A-Za-z0-9][A-Za-z0-9._@/-]{0,99}$/,
      'use letters, digits, ".", "_", "-", "/" and "@"',
    ),
  source: z.union([pathSource, gitSource], {
    error: 'use { "path": "<directory>" } or { "git": "https://..." } without credentials',
  }),
  build: command.optional(),
  test: command.default(['npm', 'test']),
  report: z.enum(['auto', 'tap', 'jest-json', 'exit-code']).default('auto'),
  env: z.record(z.string().regex(/^[A-Z_][A-Z0-9_]*$/), z.string()).default({}),
});

export const configSchema = z.strictObject({
  $schema: z.string().optional(),
  library: z
    .strictObject({
      /** The working copy under test. */
      path: z.string().default('.'),
      /** Only needed when there is no working copy to read the name from. */
      name: z.string().regex(PACKAGE_NAME, 'is not an npm package name').max(214).optional(),
      build: command.optional(),
      baseline: versionSpec.default('npm:latest'),
      /** Compare a release instead of the working copy, e.g. to vet an upgrade. */
      candidate: versionSpec.optional(),
    })
    .prefault({}),
  consumers: z.array(consumer).default([]),
  runs: z
    .strictObject({
      baseline: z.int().min(1).max(5).default(2),
      concurrency: z.int().min(1).max(8).default(2),
    })
    .prefault({}),
  sandbox: z
    .strictObject({
      // "host" (no isolation) is deliberately not selectable from a file.
      kind: z.enum(['auto', 'docker', 'bwrap']).default('auto'),
      image: z
        .string()
        .regex(/^[A-Za-z0-9][A-Za-z0-9._/:@-]*$/)
        .default('node:24-bookworm-slim'),
      memoryMb: z.int().min(256).max(32_768).default(2048),
      cpus: z.number().min(0.5).max(32).default(2),
      timeoutSeconds: z.int().min(10).max(3600).default(600),
      installScripts: z.boolean().default(false),
      registry: z.url({ protocol: /^https$/ }).optional(),
    })
    .prefault({}),
  memory: z
    .strictObject({
      provider: z.enum(['none', 'meko']).default('none'),
      url: z.url({ protocol: /^https?$/ }).default('http://127.0.0.1:7777/mcp'),
      datapack: z.string().max(100).optional(),
    })
    .prefault({}),
  investigator: z
    .strictObject({
      provider: z.enum(['none', 'gemini', 'anthropic', 'openai-compatible']).default('none'),
      model: z.string().max(100).optional(),
      baseUrl: z.url({ protocol: /^https?$/ }).optional(),
      maxCalls: z.int().min(1).max(100).default(10),
      /** Off by default: consumer source never leaves the machine unless asked. */
      sendSource: z.boolean().default(false),
    })
    .prefault({}),
  ledger: z
    .strictObject({
      kind: z.enum(['file', 'postgres']).default('file'),
      dir: z.string().default('.callerproof'),
    })
    .prefault({}),
});

export type Config = z.output<typeof configSchema>;
export type ConsumerConfig = Config['consumers'][number];

export function isSafeGitUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && url.hostname !== '';
  } catch {
    return false;
  }
}

export function parseConfig(input: unknown, origin = CONFIG_FILE): Config {
  const result = configSchema.safeParse(input);
  if (!result.success) {
    throw new CallerProofError(`Invalid ${origin}:\n${z.prettifyError(result.error)}`);
  }
  const names = new Set<string>();
  for (const { name } of result.data.consumers) {
    if (names.has(name))
      throw new CallerProofError(`Invalid ${origin}: consumer "${name}" appears twice`);
    names.add(name);
  }
  return result.data;
}

export async function loadConfig(file: string): Promise<{ config: Config; baseDir: string }> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    throw new CallerProofError(`Cannot read ${file}: ${errorMessage(error)}`, {
      hint: 'Run "callerproof init" to create one.',
    });
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new CallerProofError(`${file} is not valid JSON: ${errorMessage(error)}`);
  }
  return {
    config: parseConfig(json, path.basename(file)),
    baseDir: path.dirname(path.resolve(file)),
  };
}

export function assertPackageName(name: string): string {
  if (name.length > 214 || !PACKAGE_NAME.test(name)) {
    throw new CallerProofError(`"${name}" is not a valid npm package name`);
  }
  if (isBuiltin(name)) {
    throw new CallerProofError(
      `"${name}" is also a Node.js built-in module, which require() would load instead`,
    );
  }
  return name;
}

export function jsonSchema(): object {
  return z.toJSONSchema(configSchema, { io: 'input' });
}
