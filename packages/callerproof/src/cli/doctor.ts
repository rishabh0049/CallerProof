/** Say what will and will not work on this machine, before a run finds out. */

import { openLedger, openMemory } from '../app.js';
import type { Loaded } from '../context.js';
import { createModelClient } from '../investigator/model.js';
import { memoryTarget } from '../memory/mcp.js';
import { bwrapAvailable, dockerAvailable } from '../sandbox/select.js';
import { errorMessage } from '../util/errors.js';
import { exec } from '../util/exec.js';
import { oneLine } from '../util/sanitize.js';

export interface Check {
  name: string;
  ok: boolean;
  /** A failed optional check does not fail the command. */
  required: boolean;
  detail: string;
}

async function version(command: string): Promise<string | undefined> {
  try {
    const result = await exec(command, ['--version'], { timeoutMs: 8000 });
    return result.code === 0 ? oneLine(result.stdout, 80) : undefined;
  } catch {
    return undefined;
  }
}

export async function doctor(loaded: Loaded, options: { llm: boolean }): Promise<Check[]> {
  const { config, baseDir } = loaded;
  const checks: Check[] = [];
  const add = (name: string, ok: boolean, detail: string, required = true) =>
    checks.push({ name, ok, detail, required });

  const [major = 0, minor = 0] = process.versions.node.split('.').map(Number);
  add(
    'node',
    major > 22 || (major === 22 && minor >= 12),
    `v${process.versions.node}, needs 22.12+`,
  );
  const npm = await version('npm');
  add('npm', Boolean(npm), npm ?? 'not found');
  const git = await version('git');
  add('git', Boolean(git), git ?? 'not found (needed for consumers given as git URLs)', false);

  const docker = await dockerAvailable();
  const bwrap = process.platform === 'linux' && (await bwrapAvailable());
  add(
    'sandbox',
    docker || bwrap,
    docker
      ? 'Docker'
      : bwrap
        ? 'bubblewrap (no memory or process limits; start Docker for both)'
        : 'neither Docker nor bubblewrap works, so third-party tests cannot be run safely',
  );

  try {
    const ledger = openLedger(config, baseDir);
    try {
      const runs = await ledger.listRuns(1);
      add('ledger', true, `${config.ledger.kind}, ${runs.length ? 'has runs' : 'empty'}`);
    } finally {
      await ledger.close();
    }
  } catch (error) {
    add('ledger', false, oneLine(errorMessage(error), 200));
  }

  if (config.memory.provider === 'none') {
    add('memory', true, 'off (set memory.provider to "meko" to share contracts)', false);
  } else {
    try {
      const memory = await openMemory(config);
      await memory?.listContracts('callerproof-doctor-probe');
      await memory?.close();
      add(
        'memory',
        true,
        `Meko at ${new URL(memoryTarget(config.memory.url, process.env).url).host}`,
      );
    } catch (error) {
      add('memory', false, oneLine(errorMessage(error), 200));
    }
  }

  const { provider } = config.investigator;
  if (provider === 'none') {
    add('model', true, 'off (explanations are optional)', false);
  } else {
    try {
      const model = await createModelClient(config.investigator);
      if (!options.llm) {
        add('model', true, `${provider} ${model?.model}; use --llm to send a test request`, false);
      } else {
        const reply = await model?.complete({
          system: 'You are a connectivity check.',
          prompt: 'Answer with {"ok": true}.',
          schema: {
            type: 'object',
            properties: { ok: { type: 'boolean' } },
            required: ['ok'],
            additionalProperties: false,
          },
        });
        add('model', Boolean(reply?.includes('ok')), `${provider} ${model?.model} answered`, false);
      }
    } catch (error) {
      add('model', false, oneLine(errorMessage(error), 200), false);
    }
  }
  return checks;
}
