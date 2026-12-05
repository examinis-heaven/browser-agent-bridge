import crypto from 'node:crypto';
import { estimateTokens, extractTextContent, type ChatMessage } from '../openai/schema.js';
import type { StateStore } from './state.js';

export interface CompactionOptions {
  contextTokens: number;
  thresholdRatio?: number;
  keepLastTurns?: number;
  toolOutputMaxChars?: number;
  stateStore?: StateStore;
  summarizer?: (transcript: string) => Promise<string>;
}

export interface CompactionResult {
  messages: ChatMessage[];
  compacted: boolean;
  estimatedTokens: number;
  summaryCacheHit: boolean;
}

export function cleanWhitespace(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function precleanMessages(
  messages: ChatMessage[],
  toolOutputMaxChars = 4000,
): ChatMessage[] {
  const cleaned: ChatMessage[] = [];
  let prevKey = '';

  for (const msg of messages) {
    let text = cleanWhitespace(extractTextContent(msg.content));
    if (msg.role === 'tool' && text.length > toolOutputMaxChars) {
      const head = text.slice(0, Math.floor(toolOutputMaxChars * 0.75));
      const tail = text.slice(-Math.floor(toolOutputMaxChars * 0.2));
      text = `${head}\n...[truncated ${text.length - toolOutputMaxChars} chars]...\n${tail}`;
    }

    const dedupeKey = `${msg.role}:${msg.tool_call_id ?? ''}:${text}`;
    if (dedupeKey === prevKey && !msg.tool_calls?.length) {
      continue;
    }
    prevKey = dedupeKey;

    cleaned.push({
      ...msg,
      content: text,
    });
  }

  return cleaned;
}

export function estimateMessagesTokens(messages: ChatMessage[]): number {
  let chars = 0;
  for (const m of messages) {
    chars += m.role.length + 4;
    chars += extractTextContent(m.content).length;
    if (m.tool_calls) chars += JSON.stringify(m.tool_calls).length;
  }
  return estimateTokens('x'.repeat(chars));
}

function deterministicSummary(messages: ChatMessage[], maxChars = 1500): string {
  const lines = messages.map((m) => {
    const txt = extractTextContent(m.content).replace(/\n+/g, ' ').slice(0, 180);
    return `- ${m.role}: ${txt}`;
  });
  const joined = lines.join('\n');
  return joined.length > maxChars ? `${joined.slice(0, maxChars)}...` : joined;
}

export async function compactMessages(
  rawMessages: ChatMessage[],
  opts: CompactionOptions,
): Promise<CompactionResult> {
  const thresholdRatio = opts.thresholdRatio ?? 0.7;
  const keepLastTurns = opts.keepLastTurns ?? 6;
  const toolOutputMaxChars = opts.toolOutputMaxChars ?? 4000;

  const cleaned = precleanMessages(rawMessages, toolOutputMaxChars);
  const initialTokens = estimateMessagesTokens(cleaned);
  const limitTokens = Math.floor(opts.contextTokens * thresholdRatio);

  if (initialTokens <= limitTokens) {
    return {
      messages: cleaned,
      compacted: false,
      estimatedTokens: initialTokens,
      summaryCacheHit: false,
    };
  }

  const systemMsgs = cleaned.filter((m) => m.role === 'system' || m.role === 'developer');
  const nonSystem = cleaned.filter((m) => m.role !== 'system' && m.role !== 'developer');

  if (nonSystem.length <= keepLastTurns) {
    // Still over threshold even with few turns: hard-trim oldest non-system text
    const trimmed = nonSystem.map((m, idx) => {
      if (idx === nonSystem.length - 1) return m;
      const t = extractTextContent(m.content);
      return t.length > 1000 ? { ...m, content: `${t.slice(0, 1000)}...[trimmed]` } : m;
    });
    const out = [...systemMsgs, ...trimmed];
    return {
      messages: out,
      compacted: true,
      estimatedTokens: estimateMessagesTokens(out),
      summaryCacheHit: false,
    };
  }

  const middle = nonSystem.slice(0, nonSystem.length - keepLastTurns);
  const recent = nonSystem.slice(nonSystem.length - keepLastTurns);

  const middleTranscript = middle
    .map((m) => `${m.role.toUpperCase()}: ${extractTextContent(m.content)}`)
    .join('\n\n');

  const middleHash = crypto.createHash('sha256').update(middleTranscript).digest('hex');

  let summary = opts.stateStore?.getCachedSummary(middleHash);
  let summaryCacheHit = Boolean(summary);

  if (!summary) {
    if (opts.summarizer) {
      try {
        summary = cleanWhitespace(await opts.summarizer(middleTranscript));
      } catch {
        summary = deterministicSummary(middle);
      }
    } else {
      summary = deterministicSummary(middle);
    }
    opts.stateStore?.setCachedSummary(middleHash, summary);
  }

  const summaryMessage: ChatMessage = {
    role: 'system',
    content: `[Ringkasan percakapan sebelumnya]\n${summary}`,
  };

  const out = [...systemMsgs, summaryMessage, ...recent];
  return {
    messages: out,
    compacted: true,
    estimatedTokens: estimateMessagesTokens(out),
    summaryCacheHit,
  };
}
