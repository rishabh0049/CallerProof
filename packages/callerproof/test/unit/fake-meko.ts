/**
 * An in-memory stand-in for the Meko tools CallerProof calls, with the same reply
 * shapes: content-addressed artifacts, seeded messages, one-way promotion.
 */

import { createHash } from 'node:crypto';
import type { ToolCaller } from '../../src/memory/mcp.js';

interface Conversation {
  id: string;
  session: string;
  title: string;
  messages: Array<{ input: string; output: string; seed?: string }>;
}

export class FakeMeko implements ToolCaller {
  conversations: Conversation[] = [];
  artifacts = new Map<string, string>();
  memories: Array<{ id: string; text: string; promoted: boolean }> = [];
  calls: string[] = [];
  /** Meko Cloud returns a stored JSON message as an object. */
  parsesJson = false;

  async call(name: string, args: Record<string, unknown>): Promise<unknown> {
    this.calls.push(name);
    const conversation = () => {
      const found = this.conversations.find((c) => c.id === args.conversation_id);
      if (!found) throw new Error(`no conversation for ${name}`);
      return found;
    };
    switch (name) {
      case 'conversation_create': {
        let found = this.conversations.find((c) => c.session === args.session_id);
        if (!found) {
          found = {
            id: `c${this.conversations.length + 1}`,
            session: String(args.session_id),
            title: String(args.title ?? ''),
            messages: [],
          };
          this.conversations.push(found);
        }
        return { id: found.id };
      }
      case 'conversation_list': {
        const offset = Number(args.offset ?? 0);
        const limit = Number(args.limit ?? 200);
        return {
          datapack_id: 'pack',
          has_more: offset + limit < this.conversations.length,
          conversations: this.conversations
            .slice(offset, offset + limit)
            .map((c) => ({ id: c.id, title: c.title })),
        };
      }
      case 'conversation_add_message': {
        const target = conversation();
        if (!target.messages.some((m) => args.seed && m.seed === args.seed)) {
          target.messages.push(args as never);
        }
        return { status: 'accepted' };
      }
      case 'conversation_get':
        return {
          messages: conversation()
            .messages.slice(Number(args.offset), Number(args.offset) + Number(args.limit))
            .map((message) => {
              const { output } = message as unknown as { output: string };
              return this.parsesJson && output.startsWith('{')
                ? { ...message, output: JSON.parse(output) }
                : message;
            }),
        };
      case 'artifact_put': {
        const body = Buffer.from(String(args.content_base64), 'base64');
        const hash = createHash('sha256').update(body).digest('hex');
        this.artifacts.set(hash, String(args.content_base64));
        return { content_hash: hash };
      }
      case 'artifact_get':
        return { content_base64: this.artifacts.get(String(args.content_hash)) };
      case 'memory_add': {
        // Both Meko servers declare it as text, and Meko Cloud enforces that.
        if (args.metadata !== undefined && typeof args.metadata !== 'string') {
          return { error: 'metadata Input should be a valid string' };
        }
        const id = `m${this.memories.length + 1}`;
        this.memories.push({ id, text: String(args.text), promoted: false });
        return { results: [{ id }] };
      }
      case 'memory_promote':
        for (const memory of this.memories) {
          if ((args.memory_ids as string[]).includes(memory.id)) memory.promoted = true;
        }
        return { inserted_ids: args.memory_ids };
      case 'knowledgebase_search':
        if (!args.datapack_id) return { error: 'datapack_id Missing required argument' };
        return {
          results: this.memories.filter((m) => m.promoted).map((m) => ({ chunk_text: m.text })),
        };
      case 'context_search':
        return {
          results: {
            knowledge_base: this.memories
              .filter((m) => m.promoted)
              .map((m) => ({ chunk_text: m.text })),
          },
        };
      default:
        throw new Error(`unexpected tool ${name}`);
    }
  }

  async close(): Promise<void> {}
}
