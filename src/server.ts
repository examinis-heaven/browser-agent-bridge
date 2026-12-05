import crypto from 'node:crypto';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import type { AppConfig } from './config.js';
import {
  buildChatCompletion,
  buildModelsList,
  buildOpenAIError,
  chatCompletionRequestSchema,
  createCompletionId,
  estimateTokens,
  extractTextContent,
  type ChatCompletionRequest,
  type ToolCall,
} from './openai/schema.js';
import { formatSSEChunk, formatSSEDone, formatToolCallChunks } from './openai/stream.js';
import { ProviderAuthError } from './providers/custom.js';

export class BridgeHttpError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly type: string,
    public readonly code: string,
    message: string,
    public readonly retryAfterSec?: number,
  ) {
    super(message);
    this.name = 'BridgeHttpError';
  }
}

export interface ExecutionHooks {
  onDelta?: (text: string) => void;
  onMeta?: (meta: { modelUsed: string; compacted: boolean; session: 'reused' | 'new' }) => void;
  signal?: AbortSignal;
}

export interface CompletionExecutionResult {
  modelUsed: string;
  content: string | null;
  toolCalls?: ToolCall[];
  finishReason?: 'stop' | 'length' | 'tool_calls';
  compacted: boolean;
  session: 'reused' | 'new';
  promptTokens?: number;
  completionTokens?: number;
}

export interface ServerDeps {
  config: AppConfig;
  listModels?: () => string[];
  executeCompletion?: (
    req: ChatCompletionRequest,
    hooks?: ExecutionHooks,
  ) => Promise<CompletionExecutionResult>;
  getMetrics?: () => Record<string, unknown>;
}

const ALLOWED_HOST_RE = /^(127\.0\.0\.1|localhost)(:\d+)?$/i;
const ALLOWED_ORIGIN_RE = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i;

function timingSafeBearerMatch(authHeader: string | undefined, expectedKey: string): boolean {
  if (!authHeader || !authHeader.startsWith('Bearer ')) return false;
  const provided = Buffer.from(authHeader.slice(7), 'utf8');
  const expected = Buffer.from(expectedKey, 'utf8');
  if (provided.length !== expected.length) return false;
  return crypto.timingSafeEqual(provided, expected);
}

function createRateLimiter(limitPerMin: number) {
  const buckets = new Map<string, { count: number; resetAt: number }>();
  return function check(key: string): { allowed: boolean; retryAfterSec: number } {
    const now = Date.now();
    const existing = buckets.get(key);
    if (!existing || now >= existing.resetAt) {
      buckets.set(key, { count: 1, resetAt: now + 60_000 });
      return { allowed: true, retryAfterSec: 0 };
    }
    if (existing.count >= limitPerMin) {
      return {
        allowed: false,
        retryAfterSec: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)),
      };
    }
    existing.count += 1;
    return { allowed: true, retryAfterSec: 0 };
  };
}

function defaultMockExecute(
  req: ChatCompletionRequest,
  hooks?: ExecutionHooks,
): Promise<CompletionExecutionResult> {
  const lastMsg = req.messages[req.messages.length - 1];
  const lastText = lastMsg ? extractTextContent(lastMsg.content) : '';
  const reply = `[mock] ${lastText || 'OK'}`;
  const modelUsed = req.model === 'auto' ? 'mock-default' : req.model;
  hooks?.onMeta?.({ modelUsed, compacted: false, session: 'new' });
  if (hooks?.onDelta) {
    const mid = Math.ceil(reply.length / 2);
    hooks.onDelta(reply.slice(0, mid));
    if (mid < reply.length) hooks.onDelta(reply.slice(mid));
  }
  return Promise.resolve({
    modelUsed,
    content: reply,
    compacted: false,
    session: 'new',
    promptTokens: estimateTokens(lastText),
    completionTokens: estimateTokens(reply),
  });
}

export function createServer(deps: ServerDeps) {
  const { config } = deps;
  const startedAt = Date.now();
  const checkRate = createRateLimiter(config.RATE_LIMIT_PER_MIN);

  const app = Fastify({
    logger: {
      level: config.LOG_LEVEL,
      redact: {
        paths: [
          'req.headers.authorization',
          'req.headers.cookie',
          'req.headers["x-api-key"]',
          'res.headers["set-cookie"]',
        ],
        remove: true,
      },
    },
    bodyLimit: config.BODY_LIMIT_BYTES,
    requestTimeout: config.REQUEST_TIMEOUT_MS,
  });

  // Security: reject foreign Host or Origin headers
  app.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
    const host = request.headers.host;
    if (host && !ALLOWED_HOST_RE.test(host)) {
      return reply
        .code(403)
        .send(buildOpenAIError('Forbidden Host header', 'invalid_request_error', 'forbidden_host'));
    }
    const origin = request.headers.origin;
    if (origin && !ALLOWED_ORIGIN_RE.test(origin)) {
      return reply
        .code(403)
        .send(
          buildOpenAIError('Forbidden Origin header', 'invalid_request_error', 'forbidden_origin'),
        );
    }
  });

  // Auth + rate limit for /v1/* and /metrics
  const requireAuthAndRateLimit = async (request: FastifyRequest, reply: FastifyReply) => {
    if (!timingSafeBearerMatch(request.headers.authorization, config.BRIDGE_API_KEY)) {
      return reply
        .code(401)
        .send(buildOpenAIError('Invalid or missing API key', 'authentication_error', 'invalid_api_key'));
    }
    const rate = checkRate(request.ip || '127.0.0.1');
    if (!rate.allowed) {
      reply.header('Retry-After', String(rate.retryAfterSec));
      return reply
        .code(429)
        .send(buildOpenAIError('Rate limit exceeded', 'rate_limit_error', 'rate_limit_exceeded'));
    }
  };

  app.get('/health', async () => ({
    status: 'ok',
    uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
  }));

  app.get('/metrics', { preHandler: requireAuthAndRateLimit }, async () => {
    if (deps.getMetrics) return deps.getMetrics();
    return {
      uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
      models: {},
    };
  });

  app.get('/v1/models', { preHandler: requireAuthAndRateLimit }, async () => {
    const models = deps.listModels ? deps.listModels() : ['auto', 'mock-default'];
    return buildModelsList(models);
  });

  app.post('/v1/chat/completions', { preHandler: requireAuthAndRateLimit }, async (request, reply) => {
    const parsed = chatCompletionRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send(
          buildOpenAIError(
            parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
            'invalid_request_error',
            'invalid_payload',
          ),
        );
    }

    const reqBody = parsed.data;
    const executor = deps.executeCompletion ?? defaultMockExecute;

    if (config.LOG_PROMPTS) {
      request.log.debug({ model: reqBody.model, messages: reqBody.messages }, 'incoming chat request');
    } else {
      request.log.info(
        { model: reqBody.model, messageCount: reqBody.messages.length, stream: reqBody.stream },
        'incoming chat request',
      );
    }

    const abortController = new AbortController();
    reply.raw.on('close', () => {
      if (!reply.raw.writableFinished) abortController.abort();
    });

    const handleExecutionError = (err: unknown) => {
      if (err instanceof ProviderAuthError) {
        return reply
          .code(503)
          .send(buildOpenAIError(err.message, 'service_unavailable', err.code));
      }
      if (err instanceof BridgeHttpError) {
        if (err.retryAfterSec) reply.header('Retry-After', String(err.retryAfterSec));
        return reply
          .code(err.statusCode)
          .send(buildOpenAIError(err.message, err.type, err.code));
      }
      const msg = err instanceof Error ? err.message : 'Internal bridge error';
      if (/ECONNREFUSED|connectOverCDP/i.test(msg)) {
        return reply
          .code(503)
          .send(buildOpenAIError('Chrome CDP unreachable. Run launch-chrome first.', 'service_unavailable', 'browser_unavailable'));
      }
      request.log.error({ err }, 'completion execution failed');
      return reply
        .code(500)
        .send(buildOpenAIError(msg, 'server_error', 'bridge_error'));
    };

    if (!reqBody.stream) {
      try {
        const result = await executor(reqBody, { signal: abortController.signal });
        reply.header('x-bridge-model-used', result.modelUsed);
        reply.header('x-bridge-compacted', String(result.compacted));
        reply.header('x-bridge-session', result.session);
        return buildChatCompletion({
          model: result.modelUsed,
          content: result.content,
          toolCalls: result.toolCalls,
          finishReason: result.finishReason,
          promptTokens: result.promptTokens,
          completionTokens: result.completionTokens,
        });
      } catch (err) {
        return handleExecutionError(err);
      }
    }

    // Real-time Streaming SSE response
    const id = createCompletionId();
    const created = Math.floor(Date.now() / 1000);
    let headersSent = false;
    let roleSent = false;
    let streamedAnyDelta = false;
    let currentMeta = {
      modelUsed: reqBody.model === 'auto' ? 'auto' : reqBody.model,
      compacted: false,
      session: 'new' as 'reused' | 'new',
    };

    const ensureStreamHeaders = () => {
      if (headersSent) return;
      headersSent = true;
      reply.hijack();
      reply.raw.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'x-bridge-model-used': currentMeta.modelUsed,
        'x-bridge-compacted': String(currentMeta.compacted),
        'x-bridge-session': currentMeta.session,
      });
    };

    const ensureRoleChunk = () => {
      if (roleSent) return;
      roleSent = true;
      reply.raw.write(
        formatSSEChunk({
          id,
          created,
          model: currentMeta.modelUsed,
          delta: { role: 'assistant' },
        }),
      );
    };

    try {
      const result = await executor(reqBody, {
        signal: abortController.signal,
        onMeta: (meta) => {
          currentMeta = meta;
        },
        onDelta: (deltaText) => {
          if (!deltaText || abortController.signal.aborted) return;
          ensureStreamHeaders();
          ensureRoleChunk();
          streamedAnyDelta = true;
          reply.raw.write(
            formatSSEChunk({
              id,
              created,
              model: currentMeta.modelUsed,
              delta: { content: deltaText },
            }),
          );
        },
      });

      currentMeta = {
        modelUsed: result.modelUsed,
        compacted: result.compacted,
        session: result.session,
      };
      ensureStreamHeaders();
      ensureRoleChunk();

      if (result.toolCalls && result.toolCalls.length > 0) {
        for (const chunk of formatToolCallChunks(id, created, result.modelUsed, result.toolCalls)) {
          reply.raw.write(chunk);
        }
        reply.raw.write(
          formatSSEChunk({
            id,
            created,
            model: result.modelUsed,
            delta: {},
            finishReason: 'tool_calls',
          }),
        );
      } else {
        if (!streamedAnyDelta && result.content) {
          reply.raw.write(
            formatSSEChunk({
              id,
              created,
              model: result.modelUsed,
              delta: { content: result.content },
            }),
          );
        }
        reply.raw.write(
          formatSSEChunk({
            id,
            created,
            model: result.modelUsed,
            delta: {},
            finishReason: result.finishReason ?? 'stop',
          }),
        );
      }

      reply.raw.write(formatSSEDone());
      reply.raw.end();
      return reply;
    } catch (err) {
      if (!headersSent) {
        return handleExecutionError(err);
      }
      const msg = err instanceof Error ? err.message : 'Stream interrupted';
      reply.raw.write(`data: ${JSON.stringify(buildOpenAIError(msg, 'server_error', 'stream_error'))}\n\n`);
      reply.raw.write(formatSSEDone());
      reply.raw.end();
      return reply;
    }
  });

  return app;
}
