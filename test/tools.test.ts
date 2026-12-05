import { describe, expect, it } from 'vitest';
import {
  buildToolSystemPrompt,
  createSentinelStreamFilter,
  parseToolCalls,
} from '../src/core/tools.js';

const ALLOWED = ['read_file', 'run_cmd', 'search_web'];

describe('Stage 7: Tolerant Tool Call Parser (>=10 messy outputs) & Stream Guard', () => {
  it('1. parses clean sentinel tool call', () => {
    const res = parseToolCalls('<<CALL>>{"name":"read_file","arguments":{"path":"a.ts"}}<<END>>', ALLOWED);
    expect(res.toolCalls).toHaveLength(1);
    expect(res.toolCalls[0]?.function.name).toBe('read_file');
    expect(JSON.parse(res.toolCalls[0]!.function.arguments)).toEqual({ path: 'a.ts' });
  });

  it('2. parses multiple sentinel calls in one response', () => {
    const raw = `<<CALL>>{"name":"read_file","arguments":{"path":"a.ts"}}<<END>>
<<CALL>>{"name":"run_cmd","arguments":{"cmd":"npm test"}}<<END>>`;
    const res = parseToolCalls(raw, ALLOWED);
    expect(res.toolCalls).toHaveLength(2);
    expect(res.toolCalls.map((t) => t.function.name)).toEqual(['read_file', 'run_cmd']);
  });

  it('3. tolerates missing <<END>> at EOF', () => {
    const res = parseToolCalls('<<CALL>>{"name":"read_file","arguments":{"path":"x.js"}}', ALLOWED);
    expect(res.toolCalls).toHaveLength(1);
    expect(res.toolCalls[0]?.function.name).toBe('read_file');
  });

  it('4. repairs trailing commas in JSON', () => {
    const res = parseToolCalls('<<CALL>>{"name":"read_file","arguments":{"path":"a.ts",},}<<END>>', ALLOWED);
    expect(res.toolCalls).toHaveLength(1);
    expect(JSON.parse(res.toolCalls[0]!.function.arguments)).toEqual({ path: 'a.ts' });
  });

  it('5. repairs single-quoted JSON keys and values', () => {
    const res = parseToolCalls("<<CALL>>{'name':'search_web','arguments':{'query':'fastify'}}<<END>>", ALLOWED);
    expect(res.toolCalls).toHaveLength(1);
    expect(JSON.parse(res.toolCalls[0]!.function.arguments)).toEqual({ query: 'fastify' });
  });

  it('6. repairs smart/curly quotes', () => {
    const res = parseToolCalls('<<CALL>>{“name”:“read_file”,“arguments”:{“path”:“b.ts”}}<<END>>', ALLOWED);
    expect(res.toolCalls).toHaveLength(1);
    expect(JSON.parse(res.toolCalls[0]!.function.arguments)).toEqual({ path: 'b.ts' });
  });

  it('7. repairs unquoted object keys', () => {
    const res = parseToolCalls('<<CALL>>{name:"run_cmd", arguments:{cmd:"ls"}}<<END>>', ALLOWED);
    expect(res.toolCalls).toHaveLength(1);
    expect(JSON.parse(res.toolCalls[0]!.function.arguments)).toEqual({ cmd: 'ls' });
  });

  it('8. repairs missing closing brace', () => {
    const res = parseToolCalls('<<CALL>>{"name":"read_file","arguments":{"path":"c.ts"}<<END>>', ALLOWED);
    expect(res.toolCalls).toHaveLength(1);
    expect(JSON.parse(res.toolCalls[0]!.function.arguments)).toEqual({ path: 'c.ts' });
  });

  it('9. parses fallback fenced ```json block with preamble text', () => {
    const raw = 'Baik, saya akan membaca file tersebut:\n```json\n{"name":"read_file","arguments":{"path":"README.md"}}\n```';
    const res = parseToolCalls(raw, ALLOWED);
    expect(res.toolCalls).toHaveLength(1);
    expect(res.toolCalls[0]?.function.name).toBe('read_file');
  });

  it('10. parses fallback raw JSON with `args` alias instead of `arguments`', () => {
    const raw = 'Sure! {"name": "search_web", "args": {"q": "vitest"}}';
    const res = parseToolCalls(raw, ALLOWED);
    expect(res.toolCalls).toHaveLength(1);
    expect(JSON.parse(res.toolCalls[0]!.function.arguments)).toEqual({ q: 'vitest' });
  });

  it('11. parses nested OpenAI-style `{function: {name, arguments}}` wrapper', () => {
    const raw = '```json\n{"function":{"name":"run_cmd","arguments":"{\\"cmd\\":\\"pwd\\"}"}}\n```';
    const res = parseToolCalls(raw, ALLOWED);
    expect(res.toolCalls).toHaveLength(1);
    expect(JSON.parse(res.toolCalls[0]!.function.arguments)).toEqual({ cmd: 'pwd' });
  });

  it('12. flags malformed attempt when sentinel is unparseable garbage', () => {
    const res = parseToolCalls('<<CALL>>not valid json at all<<END>>', ALLOWED);
    expect(res.toolCalls).toHaveLength(0);
    expect(res.hasMalformedAttempt).toBe(true);
  });

  it('returns plain text without malformed flag for normal answers', () => {
    const res = parseToolCalls('Halo, semuanya sudah selesai!', ALLOWED);
    expect(res.toolCalls).toHaveLength(0);
    expect(res.hasMalformedAttempt).toBe(false);
    expect(res.cleanText).toBe('Halo, semuanya sudah selesai!');
  });

  it('stream sentinel filter stops emitting deltas once <<CALL>> begins across chunks', () => {
    const emitted: string[] = [];
    const filter = createSentinelStreamFilter((d) => emitted.push(d));
    filter.push('Sebentar ');
    filter.push('<<CA');
    filter.push('LL>>{"name":"read_file","arguments":{}}<<END>>');
    filter.flush();
    expect(emitted.join('')).toBe('Sebentar ');
    expect(filter.isSuppressed()).toBe(true);
  });

  it('buildToolSystemPrompt produces compact single-block tool instruction', () => {
    const prompt = buildToolSystemPrompt([
      {
        type: 'function',
        function: {
          name: 'read_file',
          description: 'Read a file from disk',
          parameters: {
            type: 'object',
            properties: { path: { type: 'string' } },
            required: ['path'],
          },
        },
      },
    ]);
    expect(prompt).toContain('read_file(path*)');
    expect(prompt).toContain('<<CALL>>');
  });
});
