/** The small part of an MCP client that the memory adapter needs. */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallerProofError, errorMessage } from '../util/errors.js';
import { redact } from '../util/redact.js';
import { oneLine } from '../util/sanitize.js';
import { VERSION } from '../version.js';

const TIMEOUT_MS = 30_000;
const MAX_REPLY_BYTES = 16 * 1024 * 1024;
const LOOPBACK = ['127.0.0.1', 'localhost', '[::1]'];
const MEKO_CLOUD = 'mcp.mekodata.ai';

/**
 * The address comes from a file in the repository being checked, and a Meko Cloud
 * key opens the whole account. So the key goes only to this machine, to Meko
 * Cloud, or to a server the user's own environment names.
 */
export function memoryTarget(
  configured: string,
  env: NodeJS.ProcessEnv,
): { url: string; token: string | undefined } {
  const chosen = env.MEKO_URL?.trim();
  const url = chosen || configured;
  const token = env.MEKO_API_KEY?.trim() || undefined;
  const target = URL.parse(url);
  if (!target || !/^https?:$/.test(target.protocol)) {
    throw new CallerProofError('MEKO_URL is not an http or https address');
  }
  const trusted = LOOPBACK.includes(target.hostname) || target.hostname === MEKO_CLOUD;
  if (token && !chosen && !trusted) {
    throw new CallerProofError(
      `Not sending MEKO_API_KEY to ${target.host}, which only the configuration file names`,
      { hint: 'If you trust that server, set MEKO_URL to the same address.' },
    );
  }
  return { url, token };
}

export interface ToolCaller {
  call(name: string, args: Record<string, unknown>): Promise<unknown>;
  close(): Promise<void>;
}

/** Tool results are JSON text; failures arrive as `{ error, detail }`. */
export function parseReply(name: string, result: unknown): unknown {
  const reply = result as { isError?: boolean; content?: Array<{ type?: string; text?: string }> };
  const text = reply?.content?.find((part) => part.type === 'text')?.text ?? '';
  if (text.length > MAX_REPLY_BYTES) throw new CallerProofError(`${name}: reply is too large`);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new CallerProofError(`${name}: ${oneLine(redact(text), 300) || 'empty reply'}`);
  }
  const failure = body as { error?: unknown; detail?: unknown } | null;
  if (
    reply.isError ||
    (failure && typeof failure === 'object' && typeof failure.error === 'string')
  ) {
    throw new CallerProofError(
      `${name}: ${oneLine(redact(`${String(failure?.error)} ${String(failure?.detail ?? '')}`), 300)}`,
    );
  }
  return body;
}

export async function connectMcp(url: string, token: string | undefined): Promise<ToolCaller> {
  const target = new URL(url);
  const local = LOOPBACK.includes(target.hostname);
  if (target.protocol !== 'https:' && !local && token) {
    throw new CallerProofError(
      `Refusing to send the memory token over plain HTTP to ${target.host}`,
      {
        hint: 'Use an https:// URL.',
      },
    );
  }
  const client = new Client({ name: 'callerproof', version: VERSION });
  const transport = new StreamableHTTPClientTransport(target, {
    requestInit: {
      redirect: 'error',
      headers: {
        // Meko Cloud refuses requests that do not say who is calling.
        'user-agent': `callerproof/${VERSION}`,
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
    },
  });
  try {
    await client.connect(transport, { timeout: TIMEOUT_MS });
  } catch (error) {
    throw new CallerProofError(
      `Cannot reach the memory server at ${target.host}: ${errorMessage(error)}`,
      {
        hint: 'Check that it is running and that MEKO_API_KEY is set.',
      },
    );
  }
  return {
    async call(name, args) {
      const result = await client.callTool({ name, arguments: args }, undefined, {
        timeout: TIMEOUT_MS,
      });
      return parseReply(name, result);
    },
    async close() {
      await client.close();
    },
  };
}
