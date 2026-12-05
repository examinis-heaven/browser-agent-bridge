import crypto from 'node:crypto';
import {
  extractTextContent,
  type ChatMessage,
  type ToolCall,
  type ToolDefinition,
} from '../openai/schema.js';

export const CALL_START = '<<CALL>>';
export const CALL_END = '<<END>>';

export const TOOL_RETRY_INSTRUCTION =
  'Format tool call tidak valid. Balas HANYA dengan format persis: <<CALL>>{"name":"nama_tool","arguments":{...}}<<END>> tanpa teks lain, atau balas teks biasa jika tidak perlu tool.';

export function buildToolSystemPrompt(tools: ToolDefinition[]): string {
  const lines = tools.map((t) => {
    const desc = (t.function.description ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
    const props = (t.function.parameters as { properties?: Record<string, unknown>; required?: string[] } | undefined);
    const keys = props?.properties ? Object.keys(props.properties) : [];
    const reqSet = new Set(props?.required ?? []);
    const paramSummary = keys
      .map((k) => (reqSet.has(k) ? `${k}*` : k))
      .slice(0, 12)
      .join(', ');
    return `- ${t.function.name}(${paramSummary}): ${desc || 'no description'}`;
  });

  return [
    '[TOOLS]',
    ...lines,
    `Aturan: Jika perlu memanggil tool, balas HANYA ${CALL_START}{"name":"...","arguments":{...}}${CALL_END} (boleh lebih dari satu). Jangan tambah teks lain saat memanggil tool. Jika tidak perlu tool, balas teks biasa.`,
  ].join('\n');
}

export function formatToolResultMessage(msg: ChatMessage): string {
  const content = extractTextContent(msg.content).trim();
  const label = msg.name || msg.tool_call_id || 'tool';
  return `[TOOL_RESULT ${label}]\n${content}`;
}

function repairLightJson(raw: string): string {
  let s = raw.trim();
  // Replace smart quotes with standard quotes
  s = s.replace(/[\u201C\u201D]/g, '"').replace(/[\u2018\u2019]/g, "'");
  // Strip single-line // comments outside strings (best effort)
  s = s.replace(/^\s*\/\/.*$/gm, '');
  // Convert single-quoted keys/strings to double quotes when no double quotes present or around keys
  s = s.replace(/([{,]\s*)'([^']+?)'\s*:/g, '$1"$2":');
  s = s.replace(/:\s*'([^']*?)'(\s*[,}\]])/g, ': "$1"$2');
  // Quote unquoted keys: { name: "x" } -> { "name": "x" }
  s = s.replace(/([{,]\s*)([A-Za-z_][A-Za-z0-9_-]*)\s*:/g, '$1"$2":');
  // Remove trailing commas before } or ]
  s = s.replace(/,\s*([}\]])/g, '$1');
  // Balance missing closing brace(s)
  const opens = (s.match(/\{/g) ?? []).length;
  const closes = (s.match(/\}/g) ?? []).length;
  if (opens > closes && opens - closes <= 2) {
    s += '}'.repeat(opens - closes);
  }
  return s;
}

function tryParseJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Fall through to light repair
  }

  try {
    const repaired = repairLightJson(trimmed);
    const parsed = JSON.parse(repaired) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    return null;
  }
  return null;
}

function toToolCall(
  obj: Record<string, unknown>,
  allowedNames?: Set<string>,
): ToolCall | null {
  const fnObj =
    obj.function && typeof obj.function === 'object' && !Array.isArray(obj.function)
      ? (obj.function as Record<string, unknown>)
      : obj;

  const name =
    typeof fnObj.name === 'string'
      ? fnObj.name.trim()
      : typeof obj.tool === 'string'
        ? obj.tool.trim()
        : '';

  if (!name) return null;
  if (allowedNames && allowedNames.size > 0 && !allowedNames.has(name)) {
    return null;
  }

  const rawArgs = fnObj.arguments ?? fnObj.args ?? fnObj.parameters ?? {};
  let argsString: string;
  if (typeof rawArgs === 'string') {
    const nested = tryParseJsonObject(rawArgs);
    argsString = nested ? JSON.stringify(nested) : rawArgs;
  } else {
    argsString = JSON.stringify(rawArgs ?? {});
  }

  return {
    id: `call_${crypto.randomBytes(10).toString('hex')}`,
    type: 'function',
    function: {
      name,
      arguments: argsString,
    },
  };
}

function extractBalancedJsonObjects(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let quoteChar = '';
  let escaped = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === quoteChar) {
        inString = false;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      inString = true;
      quoteChar = ch;
      continue;
    }

    if (ch === '{') {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0 && start >= 0) {
        out.push(text.slice(start, i + 1));
        start = -1;
      }
    }
  }

  // Handle truncated trailing object
  if (depth > 0 && start >= 0) {
    out.push(text.slice(start));
  }

  return out;
}

export interface ParsedToolResult {
  toolCalls: ToolCall[];
  hasMalformedAttempt: boolean;
  cleanText: string;
}

export function parseToolCalls(
  rawText: string,
  allowedToolNames?: string[],
): ParsedToolResult {
  const allowedSet = allowedToolNames ? new Set(allowedToolNames) : undefined;
  const toolCalls: ToolCall[] = [];
  let sawSentinel = false;

  // 1. Sentinel priority: <<CALL>>...<<END>> (also tolerates missing <<END>> at EOF)
  const sentinelRe = /<<CALL>>([\s\S]*?)(?:<<END>>|(?=<<CALL>>)|$)/gi;
  let match: RegExpExecArray | null;
  while ((match = sentinelRe.exec(rawText)) !== null) {
    sawSentinel = true;
    const body = (match[1] ?? '').trim();
    const obj = tryParseJsonObject(body);
    if (obj) {
      const tc = toToolCall(obj, allowedSet);
      if (tc) toolCalls.push(tc);
    }
  }

  if (toolCalls.length > 0) {
    return { toolCalls, hasMalformedAttempt: false, cleanText: '' };
  }

  // 2. Fallback: fenced code blocks (```json ... ``` or ``` ... ```)
  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
  while ((match = fenceRe.exec(rawText)) !== null) {
    const inner = (match[1] ?? '').trim();
    const candidates = inner.startsWith('[') ? [] : extractBalancedJsonObjects(inner);
    if (inner.startsWith('[')) {
      try {
        const arr = JSON.parse(repairLightJson(inner)) as unknown;
        if (Array.isArray(arr)) {
          for (const item of arr) {
            if (item && typeof item === 'object') {
              const tc = toToolCall(item as Record<string, unknown>, allowedSet);
              if (tc) toolCalls.push(tc);
            }
          }
        }
      } catch {
        // ignore
      }
    }
    for (const c of candidates) {
      const obj = tryParseJsonObject(c);
      if (obj) {
        const tc = toToolCall(obj, allowedSet);
        if (tc) toolCalls.push(tc);
      }
    }
  }

  if (toolCalls.length > 0) {
    return { toolCalls, hasMalformedAttempt: false, cleanText: '' };
  }

  // 3. Fallback: raw JSON objects in text
  for (const candidate of extractBalancedJsonObjects(rawText)) {
    const obj = tryParseJsonObject(candidate);
    if (obj && ('name' in obj || 'tool' in obj || 'function' in obj)) {
      const tc = toToolCall(obj, allowedSet);
      if (tc) toolCalls.push(tc);
    }
  }

  if (toolCalls.length > 0) {
    return { toolCalls, hasMalformedAttempt: false, cleanText: '' };
  }

  const looksLikeBrokenTool =
    sawSentinel || /<<CALL|"(?:name|tool)"\s*:|\barguments\s*:/i.test(rawText);

  return {
    toolCalls: [],
    hasMalformedAttempt: looksLikeBrokenTool,
    cleanText: rawText,
  };
}

/**
 * Streaming filter that suppresses text deltas once `<<CALL>>` sentinel starts appearing.
 */
export function createSentinelStreamFilter(onSafeDelta: (delta: string) => void) {
  let suppressed = false;
  let pending = '';

  const longestPrefixMatch = (buf: string): number => {
    const maxLen = Math.min(buf.length, CALL_START.length - 1);
    for (let len = maxLen; len > 0; len--) {
      if (buf.endsWith(CALL_START.slice(0, len))) return len;
    }
    return 0;
  };

  return {
    push(delta: string): void {
      if (suppressed || !delta) return;
      const combined = pending + delta;
      const idx = combined.indexOf(CALL_START);
      if (idx >= 0) {
        const before = combined.slice(0, idx);
        if (before) onSafeDelta(before);
        pending = '';
        suppressed = true;
        return;
      }

      const holdLen = longestPrefixMatch(combined);
      const safe = combined.slice(0, combined.length - holdLen);
      pending = combined.slice(combined.length - holdLen);
      if (safe) onSafeDelta(safe);
    },
    flush(): void {
      if (!suppressed && pending) {
        onSafeDelta(pending);
        pending = '';
      }
    },
    isSuppressed(): boolean {
      return suppressed;
    },
  };
}
