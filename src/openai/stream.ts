import type { ToolCall } from './schema.js';

export interface StreamChunkOptions {
  id: string;
  created: number;
  model: string;
  delta: {
    role?: 'assistant';
    content?: string;
    tool_calls?: Array<{
      index: number;
      id?: string;
      type?: 'function';
      function?: {
        name?: string;
        arguments?: string;
      };
    }>;
  };
  finishReason?: 'stop' | 'length' | 'tool_calls' | null;
}

export function formatSSEChunk(opts: StreamChunkOptions): string {
  const payload = {
    id: opts.id,
    object: 'chat.completion.chunk',
    created: opts.created,
    model: opts.model,
    choices: [
      {
        index: 0,
        delta: opts.delta,
        finish_reason: opts.finishReason ?? null,
      },
    ],
  };
  return `data: ${JSON.stringify(payload)}\n\n`;
}

export function formatToolCallChunks(
  id: string,
  created: number,
  model: string,
  toolCalls: ToolCall[],
): string[] {
  return toolCalls.map((tc, index) =>
    formatSSEChunk({
      id,
      created,
      model,
      delta: {
        tool_calls: [
          {
            index,
            id: tc.id,
            type: 'function',
            function: {
              name: tc.function.name,
              arguments: tc.function.arguments,
            },
          },
        ],
      },
    }),
  );
}

export function formatSSEDone(): string {
  return 'data: [DONE]\n\n';
}
