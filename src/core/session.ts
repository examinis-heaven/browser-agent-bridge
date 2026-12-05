import crypto from 'node:crypto';
import { extractTextContent, type ChatMessage, type ToolDefinition } from '../openai/schema.js';

export interface TabSessionState {
  lastFullHash: string;
  modelId: string;
  toolsHash: string;
  turnCount: number;
}

function normalizeMessage(msg: ChatMessage): string {
  const text = extractTextContent(msg.content).trim();
  const tc = msg.tool_calls ? JSON.stringify(msg.tool_calls) : '';
  return `${msg.role}|${msg.tool_call_id ?? ''}|${text}|${tc}`;
}

export function hashMessages(messages: ChatMessage[]): string {
  const h = crypto.createHash('sha256');
  for (const m of messages) {
    h.update(normalizeMessage(m));
    h.update('\n---\n');
  }
  return h.digest('hex');
}

export function hashTools(tools?: ToolDefinition[]): string {
  if (!tools || tools.length === 0) return '';
  return crypto.createHash('sha256').update(JSON.stringify(tools)).digest('hex');
}

/**
 * Fingerprint = hash of all messages EXCEPT the last one.
 * If it matches the active tab's lastFullHash (and same model/tools), we can reuse the tab
 * and send ONLY the last message (delta).
 */
export function fingerprintPrefix(messages: ChatMessage[]): string {
  if (messages.length <= 1) return '';
  return hashMessages(messages.slice(0, -1));
}

export class SessionTracker {
  private readonly sessions = new Map<string, TabSessionState>();

  canReuse(
    tabId: string,
    messages: ChatMessage[],
    modelId: string,
    tools?: ToolDefinition[],
  ): boolean {
    if (messages.length <= 1) return false;
    const state = this.sessions.get(tabId);
    if (!state) return false;
    if (state.modelId !== modelId) return false;
    if (state.toolsHash !== hashTools(tools)) return false;
    const prefixHash = fingerprintPrefix(messages);
    return prefixHash === state.lastFullHash;
  }

  recordTurn(
    tabId: string,
    requestMessages: ChatMessage[],
    assistantReply: ChatMessage,
    modelId: string,
    tools?: ToolDefinition[],
  ): void {
    const prev = this.sessions.get(tabId);
    const fullHash = hashMessages([...requestMessages, assistantReply]);
    this.sessions.set(tabId, {
      lastFullHash: fullHash,
      modelId,
      toolsHash: hashTools(tools),
      turnCount: (prev?.turnCount ?? 0) + 1,
    });
  }

  reset(tabId: string): void {
    this.sessions.delete(tabId);
  }

  get(tabId: string): TabSessionState | undefined {
    return this.sessions.get(tabId);
  }
}
