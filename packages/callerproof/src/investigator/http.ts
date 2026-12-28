/** POST JSON to a model API: bounded in time and size, retried when it is worth it. */

import { setTimeout as sleep } from 'node:timers/promises';
import { CallerProofError, errorMessage } from '../util/errors.js';
import { redact } from '../util/redact.js';
import { oneLine } from '../util/sanitize.js';

const TIMEOUT_MS = 90_000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const RETRYABLE = new Set([408, 429, 500, 502, 503, 504, 529]);

export interface PostOptions {
  attempts?: number;
  baseDelayMs?: number;
}

export async function postJson(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  { attempts = 3, baseDelayMs = 1000 }: PostOptions = {},
): Promise<unknown> {
  const host = new URL(url).host;
  for (let attempt = 1; ; attempt++) {
    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
        // A redirect could carry the API key to another host.
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      if (attempt >= attempts) {
        throw new CallerProofError(`Cannot reach ${host}: ${errorMessage(error)}`);
      }
      await sleep(baseDelayMs * attempt);
      continue;
    }
    const text = await readLimited(response);
    if (response.ok) {
      try {
        return JSON.parse(text);
      } catch {
        throw new CallerProofError(`${host} returned a response that is not JSON`);
      }
    }
    if (!RETRYABLE.has(response.status) || attempt >= attempts) {
      throw new CallerProofError(
        `${host} answered ${response.status}: ${oneLine(redact(text), 300)}`,
      );
    }
    const after = Number(response.headers.get('retry-after'));
    await sleep(after > 0 ? Math.min(after, 30) * 1000 : baseDelayMs * 2 ** (attempt - 1));
  }
}

async function readLimited(response: Response): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += (chunk as Uint8Array).length;
    if (size > MAX_RESPONSE_BYTES) throw new CallerProofError('The model response is too large');
    chunks.push(chunk as Uint8Array);
  }
  return Buffer.concat(chunks).toString('utf8');
}
