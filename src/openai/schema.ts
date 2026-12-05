import crypto from 'node:crypto';
import { z } from 'zod';

const contentPartSchema = z.union([
  z.object({ type: z.literal('text'), text: z.string() }),
  z.object({ type: z.string() }).passthrough(),
]);

export const messageContentSchema = z.union([
  z.string(),
  z.array(contentPartSchema),
  z.null(),
]);

export const toolCallSchema = z.object({
  id: z.string(),
  type: z.literal('function'),
  function: z.object({
    name: z.string(),
    arguments: z.string(),
  }),
});

export const chatMessageSchema = z.object({
  role: z.enum(['system', 'developer', 'user', 'assistant', 'tool']),
  content: messageContentSchema.optional().default(''),
  name: z.string().optional(),
  tool_call_id: z.string().optional(),
  tool_calls: z.array(toolCallSchema).optional(),
});

export const toolDefinitionSchema = z.object({
  type: z.literal('function'),
  function: z.object({
    name: z.string().min(1),
    description: z.string().optional(),
    parameters: z.record(z.unknown()).optional(),
  }),
});

export const chatCompletionRequestSchema = z.object({
  model: z.string().min(1).default('auto'),
  messages: z.array(chatMessageSchema).min(1),
  stream: z.boolean().optional().default(false),
  temperature: z.number().min(0).max(2).optional(),
  max_tokens: z.number().int().positive().optional(),
  tools: z.array(toolDefinitionSchema).optional(),
  tool_choice: z.union([
    z.enum(['none', 'auto', 'required']),
    z.object({
      type: z.literal('function'),
      function: z.object({ name: z.string() }),
    }),
  ]).optional(),
  user: z.string().optional(),
});

export type ChatMessage = z.infer<typeof chatMessageSchema>;
export type ToolDefinition = z.infer<typeof toolDefinitionSchema>;
export type ToolCall = z.infer<typeof toolCallSchema>;
export type ChatCompletionRequest = z.infer<typeof chatCompletionRequestSchema>;

export interface ChatCompletionResponse {
  id: string;
  object: 'chat.completion';
  created: number;
  model: string;
  choices: Array<{
    index: number;
    message: {
      role: 'assistant';
      content: string | null;
      tool_calls?: ToolCall[];
    };
    finish_reason: 'stop' | 'length' | 'tool_calls';
  }>;
  usage: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
}

export function extractTextContent(content: ChatMessage['content']): string {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  return content
    .map((part) => (part.type === 'text' && typeof part.text === 'string' ? part.text : ''))
    .filter(Boolean)
    .join('\n');
}

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export function createCompletionId(): string {
  return `chatcmpl-${crypto.randomBytes(12).toString('hex')}`;
}

export function buildChatCompletion(params: {
  id?: string;
  model: string;
  content: string | null;
  toolCalls?: ToolCall[];
  finishReason?: 'stop' | 'length' | 'tool_calls';
  promptTokens?: number;
  completionTokens?: number;
}): ChatCompletionResponse {
  const promptTokens = params.promptTokens ?? 0;
  const completionTokens =
    params.completionTokens ?? (params.content ? estimateTokens(params.content) : 0);
  const finishReason =
    params.finishReason ?? (params.toolCalls && params.toolCalls.length > 0 ? 'tool_calls' : 'stop');

  return {
    id: params.id ?? createCompletionId(),
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: params.model,
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: params.toolCalls && params.toolCalls.length > 0 ? null : params.content,
          ...(params.toolCalls && params.toolCalls.length > 0 ? { tool_calls: params.toolCalls } : {}),
        },
        finish_reason: finishReason,
      },
    ],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    },
  };
}

export function buildModelsList(modelIds: string[]) {
  const created = Math.floor(Date.now() / 1000);
  return {
    object: 'list' as const,
    data: modelIds.map((id) => ({
      id,
      object: 'model' as const,
      created,
      owned_by: 'browser-agent-bridge',
    })),
  };
}

export function buildOpenAIError(message: string, type: string, code: string | null = null) {
  return {
    error: {
      message,
      type,
      param: null,
      code,
    },
  };
}
