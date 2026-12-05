import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { compactMessages, precleanMessages } from '../src/core/compact.js';
import { fingerprintPrefix, SessionTracker } from '../src/core/session.js';
import { StateStore } from '../src/core/state.js';
import type { ChatMessage } from '../src/openai/schema.js';

describe('Stage 5: Session Fingerprint & Compaction', () => {
  it('reuses session when message prefix matches previous turn and resets on divergence', () => {
    const tracker = new SessionTracker();
    const turn1: ChatMessage[] = [{ role: 'user', content: 'halo' }];
    const reply1: ChatMessage = { role: 'assistant', content: 'hai!' };

    expect(tracker.canReuse('tab-1', turn1, 'default-large')).toBe(false);
    tracker.recordTurn('tab-1', turn1, reply1, 'default-large');

    // Next turn appends a new user message -> prefix matches!
    const turn2: ChatMessage[] = [...turn1, reply1, { role: 'user', content: 'apa kabar?' }];
    expect(fingerprintPrefix(turn2)).toBe(tracker.get('tab-1')?.lastFullHash);
    expect(tracker.canReuse('tab-1', turn2, 'default-large')).toBe(true);

    // Different model -> cannot reuse
    expect(tracker.canReuse('tab-1', turn2, 'default-small')).toBe(false);

    // Edited history -> cannot reuse
    const edited: ChatMessage[] = [
      { role: 'user', content: 'berubah' },
      reply1,
      { role: 'user', content: 'apa kabar?' },
    ];
    expect(tracker.canReuse('tab-1', edited, 'default-large')).toBe(false);
  });

  it('precleanMessages truncates long tool outputs, dedupes consecutive messages, and cleans whitespace', () => {
    const longTool = 'A'.repeat(1000);
    const msgs: ChatMessage[] = [
      { role: 'user', content: 'hello    world\n\n\n\nline2' },
      { role: 'user', content: 'hello world\n\nline2' }, // consecutive duplicate after clean
      { role: 'tool', tool_call_id: 'call_1', content: longTool },
    ];
    const cleaned = precleanMessages(msgs, 200);
    expect(cleaned).toHaveLength(2);
    expect(cleaned[0]?.content).toBe('hello world\n\nline2');
    expect(String(cleaned[1]?.content)).toContain('truncated');
    expect(String(cleaned[1]?.content).length).toBeLessThan(300);
  });

  it('compacts messages when crossing 70% threshold and caches rolling summary', async () => {
    const tmpFile = path.join(os.tmpdir(), `bridge-state-compact-${Date.now()}.json`);
    const store = new StateStore(tmpFile);
    let summarizerCalls = 0;

    const messages: ChatMessage[] = [
      { role: 'system', content: 'You are a helpful assistant.' },
      ...Array.from({ length: 12 }, (_, i) => ({
        role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
        content: `Turn ${i}: ${'lorem ipsum dolor sit amet '.repeat(12)}`,
      })),
    ];

    const opts = {
      contextTokens: 500, // 70% = 350 tokens; messages are well above this
      keepLastTurns: 4,
      stateStore: store,
      summarizer: async () => {
        summarizerCalls += 1;
        return 'Ringkasan padat percakapan awal.';
      },
    };

    const res1 = await compactMessages(messages, opts);
    expect(res1.compacted).toBe(true);
    expect(res1.summaryCacheHit).toBe(false);
    expect(summarizerCalls).toBe(1);
    // Keeps system + summary + last 4 turns = 6 messages
    expect(res1.messages).toHaveLength(6);
    expect(res1.messages[0]?.role).toBe('system');
    expect(String(res1.messages[1]?.content)).toContain('Ringkasan padat');

    // Second run with same middle transcript hits cache
    const res2 = await compactMessages(messages, opts);
    expect(res2.compacted).toBe(true);
    expect(res2.summaryCacheHit).toBe(true);
    expect(summarizerCalls).toBe(1);

    fs.rmSync(tmpFile, { force: true });
  });
});
