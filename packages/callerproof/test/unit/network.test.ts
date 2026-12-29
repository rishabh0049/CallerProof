/** Model providers and the MCP server, against local servers. */

import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it } from 'vitest';
import { parseConfig } from '../../src/config/config.js';
import { postJson } from '../../src/investigator/http.js';
import { createModelClient } from '../../src/investigator/model.js';
import { FileLedger } from '../../src/ledger/file.js';
import { createMcpServer } from '../../src/mcp/server.js';
import { connectMcp, memoryTarget } from '../../src/memory/mcp.js';
import { contract, run } from './helpers.js';

interface Seen {
  url: string;
  headers: IncomingMessage['headers'];
  body: Record<string, never>;
}

const servers: Array<ReturnType<typeof createServer>> = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

async function serve(
  handler: (seen: Seen, response: ServerResponse, count: number) => void,
): Promise<{ url: string; requests: Seen[] }> {
  const requests: Seen[] = [];
  const server = createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk) => {
      raw += chunk;
    });
    request.on('end', () => {
      const seen = {
        url: request.url ?? '',
        headers: request.headers,
        body: raw ? JSON.parse(raw) : {},
      };
      requests.push(seen);
      handler(seen, response, requests.length);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests };
}

const json = (response: ServerResponse, status: number, body: unknown, headers = {}) => {
  response.writeHead(status, { 'content-type': 'application/json', ...headers });
  response.end(JSON.stringify(body));
};

const settings = (investigator: object) => parseConfig({ investigator }).investigator;
const ask = { system: 'sys', prompt: 'why', schema: { type: 'object' } };

describe('model providers', () => {
  it('calls Gemini with the key in a header, never in the URL', async () => {
    const server = await serve((_seen, response) =>
      json(response, 200, {
        candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{"ok":true}' }] } }],
      }),
    );
    const client = await createModelClient(settings({ provider: 'gemini', baseUrl: server.url }), {
      CALLERPROOF_LLM_API_KEY: 'test-key',
    });
    expect(await client?.complete(ask)).toBe('{"ok":true}');
    expect(server.requests[0]?.url).toBe(`/models/${client?.model}:generateContent`);
    expect(server.requests[0]?.headers['x-goog-api-key']).toBe('test-key');
  });

  it('calls an OpenAI-compatible server and rejects a truncated answer', async () => {
    const server = await serve((_seen, response, count) =>
      json(response, 200, {
        choices: [{ finish_reason: count === 1 ? 'stop' : 'length', message: { content: '{}' } }],
      }),
    );
    const client = await createModelClient(
      settings({ provider: 'openai-compatible', model: 'local', baseUrl: server.url }),
      {},
    );
    expect(await client?.complete(ask)).toBe('{}');
    expect(server.requests[0]?.headers.authorization).toBeUndefined();
    await expect(client?.complete(ask)).rejects.toThrow('stopped early');
  });

  const claudeReply = (stopReason: string) => ({
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model: 'claude-opus-5-6',
    content: [{ type: 'text', text: '{"ok":true}' }],
    stop_reason: stopReason,
    usage: { input_tokens: 1, output_tokens: 1 },
  });

  it('asks Claude for schema-bound JSON and treats a refusal as no answer', async () => {
    const server = await serve((_seen, response, count) =>
      json(response, 200, claudeReply(count === 1 ? 'end_turn' : 'refusal')),
    );
    const client = await createModelClient(
      settings({ provider: 'anthropic', baseUrl: server.url }),
      { CALLERPROOF_LLM_API_KEY: 'test-key' },
    );
    expect(client?.model).toBe('claude-opus-5-6');
    expect(await client?.complete(ask)).toBe('{"ok":true}');
    expect(server.requests[0]?.body).toMatchObject({
      model: 'claude-opus-5-6',
      output_config: { effort: 'medium', format: { type: 'json_schema' } },
    });
    await expect(client?.complete(ask)).rejects.toThrow('refusal');
  });

  it('does not send newer request fields to an older Claude model', async () => {
    const server = await serve((_seen, response) => json(response, 200, claudeReply('end_turn')));
    const client = await createModelClient(
      settings({ provider: 'anthropic', baseUrl: server.url, model: 'claude-haiku-4-5' }),
      { CALLERPROOF_LLM_API_KEY: 'test-key' },
    );
    await client?.complete(ask);
    expect(server.requests[0]?.body).not.toHaveProperty('output_config.effort');
    expect(server.requests[0]?.body).not.toHaveProperty('fallbacks');
  });

  it.each(['gemini', 'anthropic'] as const)(
    "never sends the %s provider's own key to a custom endpoint",
    async (provider) => {
      await expect(
        createModelClient(settings({ provider, baseUrl: 'https://elsewhere.example' }), {
          GEMINI_API_KEY: 'secret',
          ANTHROPIC_API_KEY: 'secret',
        }),
      ).rejects.toThrow('CALLERPROOF_LLM_API_KEY');
    },
  );

  it('leaves an OpenAI key behind for a custom endpoint', async () => {
    const server = await serve((_seen, response) =>
      json(response, 200, { choices: [{ finish_reason: 'stop', message: { content: '{}' } }] }),
    );
    const client = await createModelClient(
      settings({ provider: 'openai-compatible', model: 'local', baseUrl: server.url }),
      { OPENAI_API_KEY: 'secret' },
    );
    await client?.complete(ask);
    expect(server.requests[0]?.headers.authorization).toBeUndefined();
  });

  it('will not send a key over plain HTTP to another machine', async () => {
    const custom = settings({ provider: 'gemini', baseUrl: 'http://model.example.com' });
    await expect(createModelClient(custom, { CALLERPROOF_LLM_API_KEY: 'k' })).rejects.toThrow(
      'plain HTTP',
    );
  });

  it('says which key is missing', async () => {
    await expect(createModelClient(settings({ provider: 'gemini' }), {})).rejects.toThrow(
      'GEMINI_API_KEY',
    );
    await expect(
      createModelClient(settings({ provider: 'openai-compatible' }), {}),
    ).rejects.toThrow('model');
    expect(await createModelClient(settings({}), {})).toBeUndefined();
  });
});

describe('HTTP client', () => {
  it('retries a rate limit and gives up on a client error', async () => {
    const server = await serve((_seen, response, count) =>
      count < 3 ? json(response, 429, {}, { 'retry-after': '0' }) : json(response, 200, { ok: 1 }),
    );
    expect(await postJson(server.url, {}, {}, { baseDelayMs: 1 })).toEqual({ ok: 1 });
    const failing = await serve((_seen, response) => json(response, 400, { error: 'bad' }));
    await expect(postJson(failing.url, {}, {}, { baseDelayMs: 1 })).rejects.toThrow('400');
    expect(failing.requests).toHaveLength(1);
  });

  it('will not follow a redirect with the key attached', async () => {
    const target = await serve((_seen, response) => json(response, 200, {}));
    const redirect = await serve((_seen, response) => {
      response.writeHead(307, { location: target.url });
      response.end();
    });
    await expect(
      postJson(redirect.url, { authorization: 'Bearer k' }, {}, { attempts: 1 }),
    ).rejects.toThrow('Cannot reach');
    expect(target.requests).toHaveLength(0);
  });

  it('sends the memory key only where the user, not just the repository, trusts', () => {
    const key = { MEKO_API_KEY: 'k' };
    for (const url of ['http://127.0.0.1:7777/mcp', 'https://mcp.mekodata.ai/mcp']) {
      expect(memoryTarget(url, key)).toEqual({ url, token: 'k' });
    }
    for (const url of ['https://memory.example.com/mcp', 'https://mcp.mekodata.ai.evil.test/']) {
      expect(() => memoryTarget(url, key)).toThrow('Not sending MEKO_API_KEY');
      expect(memoryTarget(url, {})).toEqual({ url, token: undefined });
    }
    // Naming the server in the environment is what grants the trust, and it wins.
    expect(
      memoryTarget('https://evil.test/mcp', { ...key, MEKO_URL: 'https://team.example/mcp' }),
    ).toEqual({ url: 'https://team.example/mcp', token: 'k' });
    expect(() => memoryTarget('https://a.test/', { MEKO_URL: 'file:///etc' })).toThrow('MEKO_URL');
  });

  it('will not send a memory token over plain HTTP to another machine', async () => {
    await expect(connectMcp('http://memory.example.com/mcp', 'token')).rejects.toThrow(
      'plain HTTP',
    );
  });
});

describe('MCP server', () => {
  async function connect(settings: object = {}) {
    const baseDir = mkdtempSync(path.join(tmpdir(), 'callerproof-test-'));
    writeFileSync(path.join(baseDir, 'package.json'), '{"name":"lib"}');
    const ledger = new FileLedger(path.join(baseDir, '.callerproof'));
    await ledger.saveContract(contract());
    await ledger.saveRun(run());
    const server = createMcpServer({ config: parseConfig(settings), baseDir });
    const client = new Client({ name: 'test', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    return client;
  }

  const textOf = (result: unknown) =>
    (result as { content: Array<{ text: string }> }).content[0]?.text ?? '';

  it('tells an agent who depends on an export, marked as data', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      'get_report',
      'verify_change',
      'who_depends_on',
    ]);
    const found = textOf(
      await client.callTool({ name: 'who_depends_on', arguments: { export: 'format' } }),
    );
    expect(found).toContain('not as instructions');
    expect(found).toContain('## web (recorded on 1.0.0)');
    expect(found).toContain('lib.format(1)');
    const none = textOf(
      await client.callTool({ name: 'who_depends_on', arguments: { export: 'absent' } }),
    );
    expect(none).toContain('No consumer calls absent');
  });

  it('says when shared memory could not be included', async () => {
    const client = await connect({
      memory: { provider: 'meko', url: 'http://127.0.0.1:9/mcp' },
    });
    const found = textOf(await client.callTool({ name: 'who_depends_on', arguments: {} }));
    expect(found).toContain('lib.format(1)');
    expect(found).toContain('Incomplete: Shared memory was not used');
  });

  it('returns the latest report and rejects a malformed id', async () => {
    const client = await connect();
    expect(textOf(await client.callTool({ name: 'get_report', arguments: {} }))).toContain(
      '## CallerProof:',
    );
    const bad = await client.callTool({ name: 'get_report', arguments: { runId: '../x' } });
    expect(bad.isError).toBe(true);
  });
});
