/**
 * One method, three providers. A model only ever writes prose and suggests
 * inputs to try; it never decides a verdict.
 */

import { z } from 'zod';
import type { Config } from '../config/config.js';
import { CallerProofError, errorMessage } from '../util/errors.js';
import { redact } from '../util/redact.js';
import { oneLine } from '../util/sanitize.js';
import { postJson } from './http.js';

export interface ModelClient {
  readonly model: string;
  /** Returns the raw text of a JSON answer matching `schema`. */
  complete(input: { system: string; prompt: string; schema: object }): Promise<string>;
}

const DEFAULT_MODELS = {
  anthropic: 'claude-opus-5-6',
  gemini: 'gemini-3.8-flash',
} as const;

const geminiReply = z.object({
  candidates: z
    .array(
      z.object({
        finishReason: z.string().optional(),
        content: z
          .object({ parts: z.array(z.object({ text: z.string().optional() })).default([]) })
          .optional(),
      }),
    )
    .min(1),
});

const chatReply = z.object({
  choices: z
    .array(
      z.object({
        finish_reason: z.string().nullish(),
        message: z.object({ content: z.string().nullish() }),
      }),
    )
    .min(1),
});

/**
 * A provider's own key goes only to that provider. A custom endpoint comes from a
 * configuration file, so it gets CALLERPROOF_LLM_API_KEY or nothing.
 */
function apiKey(
  settings: Config['investigator'],
  env: NodeJS.ProcessEnv,
  fallback: string,
): string | undefined {
  const key =
    env.CALLERPROOF_LLM_API_KEY?.trim() ||
    (settings.baseUrl ? undefined : env[fallback]?.trim() || undefined);
  if (key && settings.baseUrl) {
    const { protocol, hostname, host } = new URL(settings.baseUrl);
    const local = ['127.0.0.1', 'localhost', '[::1]'].includes(hostname);
    if (protocol !== 'https:' && !local) {
      throw new CallerProofError(`Refusing to send an API key over plain HTTP to ${host}`, {
        hint: 'Use an https:// URL.',
      });
    }
    // A pull request can edit the file, so a remote server must be named twice.
    if (!local && env.CALLERPROOF_LLM_BASE_URL?.trim() !== settings.baseUrl) {
      throw new CallerProofError(
        `Not sending an API key to ${host}, which only the configuration file names`,
        { hint: `If you trust it, set CALLERPROOF_LLM_BASE_URL to ${settings.baseUrl}` },
      );
    }
  }
  return key;
}

function need(value: string | undefined, variable: string): string {
  if (!value) {
    throw new CallerProofError(
      `No API key for the model. Set ${variable} or CALLERPROOF_LLM_API_KEY.`,
    );
  }
  return value;
}

function gemini(settings: Config['investigator'], env: NodeJS.ProcessEnv): ModelClient {
  const model = settings.model ?? DEFAULT_MODELS.gemini;
  const base = settings.baseUrl ?? 'https://generativelanguage.googleapis.com/v1beta';
  const key = need(
    apiKey(settings, env, 'GEMINI_API_KEY'),
    settings.baseUrl ? 'CALLERPROOF_LLM_API_KEY' : 'GEMINI_API_KEY',
  );
  return {
    model,
    async complete({ system, prompt, schema }) {
      const reply = geminiReply.parse(
        await postJson(
          `${base.replace(/\/$/, '')}/models/${encodeURIComponent(model)}:generateContent`,
          { 'x-goog-api-key': key },
          {
            systemInstruction: {
              parts: [
                { text: `${system}\n\nAnswer with JSON matching:\n${JSON.stringify(schema)}` },
              ],
            },
            contents: [{ role: 'user', parts: [{ text: prompt }] }],
            // Enforced by the API: asked for in words alone, the JSON is sometimes malformed.
            generationConfig: { responseMimeType: 'application/json', responseJsonSchema: schema },
          },
        ),
      );
      const [candidate] = reply.candidates;
      if (candidate?.finishReason && candidate.finishReason !== 'STOP') {
        throw new CallerProofError(
          `The model stopped early (${oneLine(candidate.finishReason, 40)})`,
        );
      }
      return candidate?.content?.parts.map((part) => part.text ?? '').join('') ?? '';
    },
  };
}

function openAiCompatible(settings: Config['investigator'], env: NodeJS.ProcessEnv): ModelClient {
  const { model } = settings;
  if (!model)
    throw new CallerProofError('Set "investigator.model" for an OpenAI-compatible provider');
  const base = settings.baseUrl ?? 'https://api.openai.com/v1';
  const key = apiKey(settings, env, 'OPENAI_API_KEY');
  // Local servers such as Ollama need no key.
  if (!settings.baseUrl) need(key, 'OPENAI_API_KEY');
  return {
    model,
    async complete({ system, prompt, schema }) {
      const reply = chatReply.parse(
        await postJson(
          `${base.replace(/\/$/, '')}/chat/completions`,
          key ? { authorization: `Bearer ${key}` } : {},
          {
            model,
            messages: [
              {
                role: 'system',
                content: `${system}\n\nAnswer with JSON matching:\n${JSON.stringify(schema)}`,
              },
              { role: 'user', content: prompt },
            ],
            response_format: { type: 'json_object' },
          },
        ),
      );
      const [choice] = reply.choices;
      if (choice?.finish_reason && choice.finish_reason !== 'stop') {
        throw new CallerProofError(
          `The model stopped early (${oneLine(choice.finish_reason, 40)})`,
        );
      }
      return choice?.message.content ?? '';
    },
  };
}

/** Models that take an effort level and support server-side refusal fallbacks. */
const CURRENT_CLAUDE = /^claude-(fable-5|opus-5|sonnet-5-[56])/;

async function anthropic(
  settings: Config['investigator'],
  env: NodeJS.ProcessEnv,
): Promise<ModelClient> {
  const model = settings.model ?? DEFAULT_MODELS.anthropic;
  const { default: Anthropic } = await import('@anthropic-ai/sdk');
  const key = apiKey(settings, env, 'ANTHROPIC_API_KEY');
  // Without an explicit key the SDK resolves its own credentials, which must not
  // happen for a custom endpoint.
  const client = new Anthropic({
    ...(settings.baseUrl
      ? { baseURL: settings.baseUrl, apiKey: need(key, 'CALLERPROOF_LLM_API_KEY'), authToken: null }
      : key
        ? { apiKey: key }
        : {}),
    maxRetries: 2,
    timeout: 90_000,
  });
  const current = CURRENT_CLAUDE.test(model);
  return {
    model,
    async complete({ system, prompt, schema }) {
      let response: Awaited<ReturnType<typeof client.beta.messages.create>>;
      try {
        response = await client.beta.messages.create({
          model,
          max_tokens: 16_000,
          system,
          messages: [{ role: 'user', content: prompt }],
          output_config: {
            format: { type: 'json_schema', schema: schema as Record<string, unknown> },
            ...(current ? { effort: 'medium' as const } : {}),
          },
          // A declined request is retried on another model by the API itself.
          ...(current && !settings.baseUrl
            ? { betas: ['server-side-fallback-2026-07-01' as const], fallbacks: 'default' as const }
            : {}),
        });
      } catch (error) {
        if (error instanceof Anthropic.AuthenticationError) {
          throw new CallerProofError('The Claude API rejected the credentials.', {
            hint: 'Run "ant auth login", or set ANTHROPIC_API_KEY.',
          });
        }
        throw new CallerProofError(`The Claude API request failed: ${redact(errorMessage(error))}`);
      }
      if (response.stop_reason !== 'end_turn') {
        throw new CallerProofError(
          `The model gave no usable answer (${String(response.stop_reason)})`,
        );
      }
      return response.content.map((block) => (block.type === 'text' ? block.text : '')).join('');
    },
  };
}

export async function createModelClient(
  settings: Config['investigator'],
  env: NodeJS.ProcessEnv = process.env,
): Promise<ModelClient | undefined> {
  switch (settings.provider) {
    case 'none':
      return undefined;
    case 'gemini':
      return gemini(settings, env);
    case 'anthropic':
      return anthropic(settings, env);
    case 'openai-compatible':
      return openAiCompatible(settings, env);
  }
}
