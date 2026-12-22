import { randomUUID } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import type { UserConfig } from '@agentix-e/novadb-specs';
import { NovaError } from './errors.ts';
import {
  formatOpenAiChatChunk,
  formatOpenAiChatCompletion,
  formatOpenAiEmbeddings,
  formatOpenAiError,
  formatOpenAiModels,
  formatOpenAiUsageChunk,
  isOpenAiPath,
  normalizeOpenAiError,
  parseOpenAiChat,
  parseOpenAiEmbeddings,
  type OpenAiProblem,
} from './openai.ts';
import { AI_CAPABILITIES } from './register.ts';
import { createAiPlane, type AiPlane, type AiPlaneOptions } from './service.ts';

/** Request context handed to AI route handlers by the host gateway. */
export interface AiHttpContext {
  readonly method: string;
  readonly pathname: string;
  readonly url: URL;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly tenant: string;
  readonly principal: string;
  readonly body: unknown;
  readonly idempotencyKey: string | undefined;
}

/** Raw (non-envelope) reply emitted by an AI route. */
export interface AiRawReply {
  readonly status: number;
  readonly contentType: string;
  readonly body: string;
}

/** Reply shape understood by the host gateway envelope writer. */
export interface AiHttpReply {
  readonly status: number;
  readonly results?: unknown;
  readonly applied: number;
  readonly raw?: AiRawReply;
  readonly stream?: (res: ServerResponse) => Promise<void>;
}

/** Host services the AI extension needs from the composition root. */
export interface AiGatewayHost {
  add(
    method: string,
    pattern: string,
    handler: (params: Record<string, string>, ctx: AiHttpContext) => AiHttpReply | Promise<AiHttpReply>,
  ): void;
  lsn(): number;
}

export interface AiGatewayOptions {
  readonly config: UserConfig;
  readonly options?: AiPlaneOptions;
}

export interface AiGateway {
  readonly capability: 'ai';
  readonly capabilities: readonly string[];
  readonly plane: AiPlane;
  register(host: AiGatewayHost): void;
  normalizePath(pathname: string): string;
  dataPlaneOperation(method: string, pathname: string): string | null;
  isOpenAiPath(pathname: string): boolean;
  formatError(error: OpenAiProblem): { readonly status: number; readonly body: Record<string, unknown> };
}

const NO_QUERY_KEYS: ReadonlySet<string> = new Set();

function checkQueryKeys(url: URL, allowed: ReadonlySet<string>): void {
  for (const name of url.searchParams.keys()) {
    if (!allowed.has(name)) {
      throw new NovaError('E_VALIDATION_FAILED', `query parameter ${name} is not supported here`);
    }
  }
}

/**
 * Create the unified AI extension gateway over the host gateway. The
 * composition root decides whether the `ai` capability is enabled.
 */
export function createAiGateway(options: AiGatewayOptions): AiGateway {
  const ai = createAiPlane(options.config, options.options);
  return {
    capability: 'ai',
    capabilities: AI_CAPABILITIES,
    plane: ai,
    register(host: AiGatewayHost): void {
      const lsn = (): number => host.lsn();
      host.add('POST', '/llm/chat', async (_params, ctx) => {
        checkQueryKeys(ctx.url, NO_QUERY_KEYS);
        return { status: 200, results: await ai.chat(ctx.tenant, ctx.body), applied: lsn() };
      });

      host.add('POST', '/llm/chat/stream', async (_params, ctx) => {
        checkQueryKeys(ctx.url, NO_QUERY_KEYS);
        const session = await ai.chatStream(ctx.tenant, ctx.body);
        return {
          status: 200,
          applied: lsn(),
          results: null,
          stream: async (res) => {
            res.writeHead(200, {
              'content-type': 'text/event-stream; charset=utf-8',
              'cache-control': 'no-store',
              'x-accel-buffering': 'no',
            });
            try {
              for (;;) {
                const delta = await session.next();
                if (delta === null) break;
                res.write(`data: ${JSON.stringify(delta)}\n\n`);
              }
              res.write('data: [DONE]\n\n');
            } catch (error) {
              const failure = error as NovaError;
              res.write(
                `data: ${JSON.stringify({
                  error: {
                    code: failure.code,
                    ...(failure.detail === undefined ? {} : { detail: failure.detail }),
                    retryable: failure.retryable,
                  },
                })}\n\n`,
              );
              res.write('data: [DONE]\n\n');
            } finally {
              await session.close().catch(() => undefined);
              res.end();
            }
          },
        };
      });

      host.add('POST', '/embedding/embed', async (_params, ctx) => {
        checkQueryKeys(ctx.url, NO_QUERY_KEYS);
        return { status: 200, results: await ai.embed(ctx.tenant, ctx.body), applied: lsn() };
      });

      host.add('GET', '/ai/usage', (_params, ctx) => {
        checkQueryKeys(ctx.url, NO_QUERY_KEYS);
        return { status: 200, results: ai.usage(ctx.tenant), applied: lsn() };
      });

      host.add('GET', '/admin/llm/capabilities', (_params, ctx) => {
        checkQueryKeys(ctx.url, NO_QUERY_KEYS);
        return { status: 200, results: ai.llmCapabilities(), applied: lsn() };
      });

      host.add('POST', '/admin/llm/resolve', (_params, ctx) => {
        checkQueryKeys(ctx.url, NO_QUERY_KEYS);
        return { status: 200, results: ai.resolveLlm(ctx.body), applied: lsn() };
      });

      host.add('POST', '/admin/llm/providers', (_params, ctx) => {
        checkQueryKeys(ctx.url, NO_QUERY_KEYS);
        return { status: 200, results: ai.registerLlmProvider(ctx.body), applied: lsn() };
      });

      host.add('GET', '/admin/embedding/capabilities', (_params, ctx) => {
        checkQueryKeys(ctx.url, NO_QUERY_KEYS);
        return {
          status: 200,
          results: ai.embeddingCapabilities(ctx.tenant),
          applied: lsn(),
        };
      });

      host.add('POST', '/admin/embedding/resolve', (_params, ctx) => {
        checkQueryKeys(ctx.url, NO_QUERY_KEYS);
        return { status: 200, results: ai.resolveEmbedding(ctx.body), applied: lsn() };
      });

      host.add('POST', '/admin/embedding/providers', (_params, ctx) => {
        checkQueryKeys(ctx.url, NO_QUERY_KEYS);
        return { status: 200, results: ai.registerEmbeddingProvider(ctx.body), applied: lsn() };
      });

      host.add('POST', '/v1/chat/completions', async (_params, ctx) => {
        checkQueryKeys(ctx.url, NO_QUERY_KEYS);
        const parsed = parseOpenAiChat(ctx.body);
        if (!parsed.stream) {
          const completion = await ai.chat(ctx.tenant, parsed.body);
          return {
            status: 200,
            applied: lsn(),
            results: null,
            raw: {
              status: 200,
              contentType: 'application/json; charset=utf-8',
              body: JSON.stringify(
                formatOpenAiChatCompletion(
                  `chatcmpl-${randomUUID().replace(/-/g, '')}`,
                  Math.floor(Date.now() / 1000),
                  completion,
                ),
              ),
            },
          };
        }
        const session = await ai.chatStream(ctx.tenant, parsed.body);
        const id = `chatcmpl-${randomUUID().replace(/-/g, '')}`;
        const created = Math.floor(Date.now() / 1000);
        return {
          status: 200,
          applied: lsn(),
          results: null,
          stream: async (res) => {
            res.writeHead(200, {
              'content-type': 'text/event-stream; charset=utf-8',
              'cache-control': 'no-store',
              'x-accel-buffering': 'no',
            });
            const frame = (payload: Record<string, unknown>): void => {
              res.write(`data: ${JSON.stringify(payload)}\n\n`);
            };
            frame(formatOpenAiChatChunk(id, created, parsed.model, { role: 'assistant' }, null));
            try {
              for (;;) {
                const delta = await session.next();
                if (delta === null) break;
                const body: Record<string, unknown> = {};
                if (delta.content !== undefined) body.content = delta.content;
                if (delta.reasoningContent !== undefined) {
                  body.reasoning_content = delta.reasoningContent;
                }
                if (delta.toolCalls !== undefined) body.tool_calls = delta.toolCalls;
                frame(
                  formatOpenAiChatChunk(id, created, parsed.model, body, delta.finishReason ?? null),
                );
              }
              if (parsed.includeUsage) {
                frame(formatOpenAiUsageChunk(id, created, parsed.model, session.usage()));
              }
              res.write('data: [DONE]\n\n');
            } catch (error) {
              frame(formatOpenAiError(normalizeOpenAiError(error)).body);
              res.write('data: [DONE]\n\n');
            } finally {
              await session.close().catch(() => undefined);
              res.end();
            }
          },
        };
      });

      host.add('POST', '/v1/embeddings', async (_params, ctx) => {
        checkQueryKeys(ctx.url, NO_QUERY_KEYS);
        const parsed = parseOpenAiEmbeddings(ctx.body);
        const result = await ai.embed(ctx.tenant, { model: parsed.model, input: [...parsed.input] });
        return {
          status: 200,
          applied: lsn(),
          results: null,
          raw: {
            status: 200,
            contentType: 'application/json; charset=utf-8',
            body: JSON.stringify(formatOpenAiEmbeddings(result, parsed.encodingFormat)),
          },
        };
      });

      host.add('GET', '/v1/models', (_params, ctx) => {
        checkQueryKeys(ctx.url, NO_QUERY_KEYS);
        return {
          status: 200,
          applied: lsn(),
          results: null,
          raw: {
            status: 200,
            contentType: 'application/json; charset=utf-8',
            body: JSON.stringify(
              formatOpenAiModels(ai.openAiModels(), Math.floor(Date.now() / 1000)),
            ),
          },
        };
      });
    },
    normalizePath(pathname: string): string {
      if (pathname.startsWith('/v1/llm/') || pathname.startsWith('/v1/embedding/')) {
        return pathname.slice(3);
      }
      return pathname;
    },
    dataPlaneOperation(_method: string, pathname: string): string | null {
      if (pathname === '/v1/chat/completions' || pathname === '/v1/models') {
        return 'novadb.extension.llm:invoke';
      }
      if (pathname === '/v1/embeddings') return 'novadb.extension.embedding:query';
      if (
        pathname === '/llm/chat' ||
        pathname.startsWith('/llm/') ||
        pathname === '/ai/usage' ||
        pathname.startsWith('/admin/llm/')
      ) {
        return 'novadb.extension.llm:invoke';
      }
      if (pathname.startsWith('/embedding/') || pathname.startsWith('/admin/embedding/')) {
        return 'novadb.extension.embedding:query';
      }
      return null;
    },
    isOpenAiPath(pathname: string): boolean {
      return isOpenAiPath(pathname);
    },
    formatError(error: OpenAiProblem): { readonly status: number; readonly body: Record<string, unknown> } {
      return formatOpenAiError(error);
    },
  };
}
