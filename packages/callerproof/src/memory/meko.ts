/**
 * Meko as the shared memory. Each kind of knowledge goes to the part of Meko
 * built for it:
 *
 *   contracts     artifacts, indexed by a conversation per library
 *   explanations  messages in a conversation per library
 *   proven facts  memories, promoted to the datapack's shared knowledge
 *   decisions     a turn per run, with plan and reasoning, in one conversation
 *                 per library
 *
 * Each library uses a fixed handful of conversations, so finding them stays
 * cheap however many runs there have been.
 */

import { createHash } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { z } from 'zod';
import { contentKey } from '../domain/records.js';
import { parseContract } from '../domain/schema.js';
import { candidateLabel, headline } from '../domain/summary.js';
import type { Contract, Explanation, Run } from '../domain/types.js';
import { CallerProofError, errorMessage } from '../util/errors.js';
import { log } from '../util/log.js';
import { redact } from '../util/redact.js';
import { clean, truncate } from '../util/sanitize.js';
import type { ToolCaller } from './mcp.js';
import type { Memory, TraceStep } from './memory.js';

const AGENT = 'callerproof';
const MAX_ARTIFACT_BYTES = 5 * 1024 * 1024;
/** Meko Cloud returns a file of 1 MiB or more by path, so larger contracts are compressed. */
const COMPRESS_ABOVE = 900 * 1024;
const MAX_CONTRACT_BYTES = 16 * 1024 * 1024;
const PAGE = 100;
/** How far back to look for a readable record. */
const MAX_FALLBACKS = 5;
/** Stops a runaway server; reaching it is reported, never silent. */
const MAX_PAGES = 200;

const conversationSchema = z.object({ id: z.string().min(1) });
const listSchema = z.object({
  has_more: z.boolean().optional(),
  datapack_id: z.string().nullish(),
  conversations: z.array(z.object({ id: z.string(), title: z.string().nullish() })),
});
// Meko Cloud hands JSON text back already parsed; a local server returns the text.
const messageText = z
  .unknown()
  .transform((value) => (typeof value === 'string' ? value : (JSON.stringify(value) ?? '')));
const messagesSchema = z.object({
  messages: z.array(z.object({ output: messageText })).default([]),
});
const artifactPutSchema = z.object({ content_hash: z.string().regex(/^[0-9a-f]{64}$/) });
const artifactSchema = z.object({ content_base64: z.string() });
const memoryAddSchema = z.object({ results: z.array(z.object({ id: z.string() })).default([]) });
const hits = z.array(z.object({ chunk_text: z.string() })).default([]);
const knowledgeSchema = z.object({ results: hits });
const searchSchema = z.object({ results: z.object({ knowledge_base: hits }) });

const contractRef = z.object({
  type: z.literal('callerproof.contract'),
  v: z.literal(1),
  library: z.string(),
  consumer: z.string(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  /** Digest of what the contract says, to avoid storing the same one again. */
  content: z.string().regex(/^[0-9a-f]{64}$/),
  recordedAt: z.iso.datetime({ offset: true }),
});

/** A clock this far ahead is not believed. */
const CLOCK_SKEW_MS = 10 * 60_000;

type ContractRef = z.infer<typeof contractRef>;

const explanationRef = z.object({
  type: z.literal('callerproof.explanation'),
  v: z.literal(1),
  key: z.string().max(64),
  explanation: z.object({
    summary: z.string().max(2000),
    reliedUpon: z.string().max(2000),
    likelyIntent: z.enum(['bugfix', 'accidental', 'intentional-change', 'unknown']),
    consumerFix: z.string().max(2000),
    maintainerAction: z.string().max(2000),
    model: z.string().max(100).optional(),
  }),
});

const factRef = z.object({
  type: z.literal('callerproof.fact'),
  v: z.literal(1),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});

const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

const titles = {
  facts: (library: string) => `callerproof facts ${library}`,
  contracts: (library: string) => `callerproof contracts ${library}`,
  explanations: (library: string) => `callerproof explanations ${library}`,
};

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** JSON cannot begin with the gzip signature, so it says which form this is. */
function decode(body: Buffer): Buffer {
  return body[0] === 0x1f && body[1] === 0x8b
    ? gunzipSync(body, { maxOutputLength: MAX_CONTRACT_BYTES })
    : body;
}

export class MekoMemory implements Memory {
  readonly name = 'Meko';

  constructor(
    private readonly tools: ToolCaller,
    private readonly datapack?: string,
  ) {}

  private call(name: string, args: Record<string, unknown>): Promise<unknown> {
    return this.tools.call(name, {
      agent_id: AGENT,
      ...(this.datapack ? { datapack_id: this.datapack } : {}),
      ...args,
    });
  }

  /** The same session id always yields the same conversation. */
  private async conversation(session: string, title: string): Promise<string> {
    const reply = await this.call('conversation_create', { session_id: session, title });
    return conversationSchema.parse(reply).id;
  }

  private async addMessage(
    conversation: string,
    message: { input: string; output: string; seed: string; plan?: string[]; reasoning?: string },
  ): Promise<void> {
    await this.call('conversation_add_message', { conversation_id: conversation, ...message });
  }

  /** Every conversation with this title: teammates each have their own. */
  private async messagesTitled(title: string): Promise<Array<{ id: string; outputs: string[] }>> {
    const ids: string[] = [];
    for (let page = 0; ; page++) {
      const reply = listSchema.parse(
        await this.call('conversation_list', { limit: 200, offset: page * 200 }),
      );
      ids.push(...reply.conversations.filter((c) => c.title === title).map((c) => c.id));
      if (!reply.has_more) break;
      if (page + 1 === MAX_PAGES) {
        throw new CallerProofError(`Too many conversations to search for "${title}"`);
      }
    }
    const found: Array<{ id: string; outputs: string[] }> = [];
    for (const id of ids) {
      const outputs: string[] = [];
      try {
        for (let page = 0; page < MAX_PAGES; page++) {
          const reply = messagesSchema.parse(
            await this.call('conversation_get', {
              conversation_id: id,
              include_messages: true,
              limit: PAGE,
              offset: page * PAGE,
            }),
          );
          outputs.push(...reply.messages.map((message) => message.output));
          if (reply.messages.length < PAGE) break;
          if (page + 1 === MAX_PAGES) {
            log.warn('messagesTitled', 'Only part of a conversation was read', { title });
          }
        }
      } catch (error) {
        log.warn('messagesTitled', 'Skipping a conversation', { error: errorMessage(error) });
      }
      found.push({ id, outputs });
    }
    return found;
  }

  /** Every reference to each consumer's contract and where it lives, newest first. */
  private async contractRefs(
    library: string,
  ): Promise<Map<string, Array<{ ref: ContractRef; conversation: string }>>> {
    const found = new Map<string, Array<{ ref: ContractRef; conversation: string }>>();
    const latest = Date.now() + CLOCK_SKEW_MS;
    for (const { id, outputs } of await this.messagesTitled(titles.contracts(library))) {
      for (const output of outputs) {
        const ref = contractRef.safeParse(parseJson(output));
        if (!ref.success || ref.data.library !== library) continue;
        // One dated in the future would otherwise stay the newest for good.
        if (Date.parse(ref.data.recordedAt) > latest) continue;
        const list = found.get(ref.data.consumer) ?? [];
        list.push({ ref: ref.data, conversation: id });
        found.set(ref.data.consumer, list);
      }
    }
    for (const list of found.values()) {
      list.sort((a, b) => Date.parse(b.ref.recordedAt) - Date.parse(a.ref.recordedAt));
    }
    return found;
  }

  /** False when what is there already says the same. */
  async publishContract(contract: Contract): Promise<boolean> {
    const content = contentKey(contract);
    const latest = (await this.contractRefs(contract.library)).get(contract.consumer)?.[0];
    if (latest?.ref.content === content) return false;
    const json = Buffer.from(JSON.stringify(contract));
    const compressed = json.length > COMPRESS_ABOVE;
    const body = compressed ? gzipSync(json) : json;
    if (json.length > MAX_CONTRACT_BYTES || body.length > MAX_ARTIFACT_BYTES) {
      throw new CallerProofError(`The contract for ${contract.consumer} is larger than 5 MiB`);
    }
    const title = titles.contracts(contract.library);
    const conversation = await this.conversation(
      `callerproof:contracts:${contract.library}`,
      title,
    );
    const stored = artifactPutSchema.parse(
      await this.call('artifact_put', {
        conversation_id: conversation,
        filename: compressed ? 'contract.json.gz' : 'contract.json',
        content_base64: body.toString('base64'),
        content_type: compressed ? 'application/gzip' : 'application/json',
      }),
    );
    const ref: z.input<typeof contractRef> = {
      type: 'callerproof.contract',
      v: 1,
      library: contract.library,
      consumer: contract.consumer,
      sha256: stored.content_hash,
      content,
      recordedAt: contract.recordedAt,
    };
    await this.addMessage(conversation, {
      input: `${contract.consumer} uses ${contract.library}@${contract.libraryVersion} (${contract.calls.length} ${contract.calls.length === 1 ? 'call' : 'calls'})`,
      output: JSON.stringify(ref),
      seed: stored.content_hash,
    });
    return true;
  }

  async listContracts(library: string, unreadable: string[] = []): Promise<Contract[]> {
    const contracts: Contract[] = [];
    for (const [consumer, references] of await this.contractRefs(library)) {
      // A record that cannot be read must not hide the older one behind it.
      let read: Contract | undefined;
      for (const reference of references.slice(0, MAX_FALLBACKS)) {
        try {
          read = await this.readContractAt(library, reference);
          break;
        } catch (error) {
          log.warn('listContracts', 'Ignoring a contract', {
            consumer,
            error: errorMessage(error),
          });
        }
      }
      // Leaving a consumer out quietly would read as that consumer being safe.
      if (read) contracts.push(read);
      else unreadable.push(consumer);
    }
    return contracts.sort((a, b) => a.consumer.localeCompare(b.consumer));
  }

  private async readContractAt(
    library: string,
    { ref, conversation }: { ref: ContractRef; conversation: string },
  ): Promise<Contract> {
    const reply = artifactSchema.parse(
      await this.call('artifact_get', { conversation_id: conversation, content_hash: ref.sha256 }),
    );
    const body = Buffer.from(reply.content_base64, 'base64');
    if (sha256(body) !== ref.sha256) {
      throw new CallerProofError('its content does not match its hash');
    }
    const contract = parseContract(JSON.parse(decode(body).toString('utf8')));
    if (contract.library !== library || contract.consumer !== ref.consumer) {
      throw new CallerProofError('it is filed under another name');
    }
    return contract;
  }

  async findExplanations(library: string): Promise<Map<string, Explanation>> {
    const found = new Map<string, Explanation>();
    for (const { outputs } of await this.messagesTitled(titles.explanations(library))) {
      for (const output of outputs) {
        const ref = explanationRef.safeParse(parseJson(output));
        if (!ref.success) continue;
        found.set(ref.data.key, { ...ref.data.explanation, divergences: [], source: 'memory' });
      }
    }
    return found;
  }

  async saveExplanation(library: string, key: string, explanation: Explanation): Promise<void> {
    const conversation = await this.conversation(
      `callerproof:explanations:${library}`,
      titles.explanations(library),
    );
    const { summary, reliedUpon, likelyIntent, consumerFix, maintainerAction, model } = explanation;
    const ref: z.input<typeof explanationRef> = {
      type: 'callerproof.explanation',
      v: 1,
      key,
      explanation: { summary, reliedUpon, likelyIntent, consumerFix, maintainerAction, model },
    };
    await this.addMessage(conversation, {
      input: `Why did ${library} change behaviour (${key})?`,
      output: JSON.stringify(ref),
      seed: `explanation:${key}`,
    });
  }

  /** How many were new. */
  async publishFacts(library: string, facts: readonly string[], runId: string): Promise<number> {
    if (facts.length === 0) return 0;
    // Shared knowledge cannot be withdrawn, so each fact is published once.
    const published = new Set<string>();
    for (const { outputs } of await this.messagesTitled(titles.facts(library))) {
      for (const output of outputs) {
        const ref = factRef.safeParse(parseJson(output));
        if (ref.success) published.add(ref.data.sha256);
      }
    }
    const fresh = facts
      .map((fact) => redact(truncate(clean(fact), 1500)))
      .filter((fact) => !published.has(sha256(fact)))
      .slice(0, 20);
    if (fresh.length === 0) return 0;
    const conversation = await this.conversation(
      `callerproof:facts:${library}`,
      titles.facts(library),
    );
    for (const fact of fresh) {
      const reply = memoryAddSchema.parse(
        await this.call('memory_add', {
          conversation_id: conversation,
          text: fact,
          metadata: JSON.stringify({
            source: 'callerproof',
            library,
            run: runId,
            verified: 'execution',
          }),
        }),
      );
      const ids = reply.results.map((result) => result.id);
      if (ids.length) {
        await this.call('memory_promote', { conversation_id: conversation, memory_ids: ids });
      }
      const hash = sha256(fact);
      await this.addMessage(conversation, {
        input: 'Published a fact proven by execution',
        output: JSON.stringify({ type: 'callerproof.fact', v: 1, sha256: hash }),
        seed: `fact:${hash}`,
      });
    }
    return fresh.length;
  }

  async recall(library: string, query: string): Promise<string[]> {
    const conversation = await this.conversation(
      `callerproof:recall:${library}`,
      `callerproof recall ${library}`,
    );
    const search = {
      conversation_id: conversation,
      query: truncate(`${library} ${query}`, 500),
      limit: 5,
    };
    // Meko Cloud returns shared facts only from the knowledge base search, which
    // has to be told which datapack to look in.
    const datapack =
      this.datapack ??
      listSchema.parse(await this.call('conversation_list', { limit: 1 })).datapack_id;
    const found = datapack
      ? knowledgeSchema.parse(
          await this.call('knowledgebase_search', { ...search, datapack_id: datapack }),
        ).results
      : searchSchema.parse(await this.call('context_search', search)).results.knowledge_base;
    return found
      .map((hit) => truncate(clean(hit.chunk_text), 500))
      .filter((text) => text.includes(library));
  }

  async recordTrace(run: Run, steps: readonly TraceStep[]): Promise<void> {
    const conversation = await this.conversation(
      `callerproof:decisions:${run.library.name}`,
      `callerproof decisions ${run.library.name}`,
    );
    await this.addMessage(conversation, {
      input: `Check ${run.library.name} ${run.library.baseline} → ${candidateLabel(run)} (${run.mode})`,
      output: `${headline(run)}. Verdict: ${run.verdict}. ${run.consumers.map((c) => `${c.name}: ${c.verdict}`).join('; ')}`,
      plan: steps.map((step) => redact(truncate(`${step.step}: ${step.detail}`, 500))),
      reasoning: redact(
        truncate(
          run.consumers.map((c) => `${c.name}: ${c.reasons.join(', ') || 'no change'}`).join('\n'),
          4000,
        ),
      ),
      seed: run.id,
    });
  }

  async close(): Promise<void> {
    await this.tools.close();
  }
}
