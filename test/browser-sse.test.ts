import { describe, expect, it } from 'vitest';
import { detectLimitText } from '../src/browser/detect.js';
import { ProviderQueue } from '../src/browser/queue.js';
import { loadConfig } from '../src/config.js';
import { ProviderAuthError } from '../src/providers/custom.js';
import { createServer } from '../src/server.js';

describe('Stages 2-4: Queue, Limit Detect, SSE & 503 Errors', () => {
  it('ProviderQueue executes tasks strictly FIFO with concurrency 1', async () => {
    const q = new ProviderQueue(1);
    const order: number[] = [];

    const p1 = q.enqueue('custom', async () => {
      await new Promise((r) => setTimeout(r, 25));
      order.push(1);
      return 'a';
    });
    const p2 = q.enqueue('custom', async () => {
      order.push(2);
      return 'b';
    });
    const p3 = q.enqueue('custom', async () => {
      order.push(3);
      return 'c';
    });

    expect(await Promise.all([p1, p2, p3])).toEqual(['a', 'b', 'c']);
    expect(order).toEqual([1, 2, 3]);
  });

  it('ProviderQueue rejects aborted queued task', async () => {
    const q = new ProviderQueue(1);
    const ac = new AbortController();

    const p1 = q.enqueue('custom', async () => {
      await new Promise((r) => setTimeout(r, 40));
      return 'ok';
    });
    const p2 = q.enqueue('custom', async () => 'should-not-run', ac.signal);
    ac.abort();

    await expect(p2).rejects.toThrow(/aborted/i);
    expect(await p1).toBe('ok');
  });

  it('detectLimitText matches EN & ID banners and parses reset time', () => {
    const en = detectLimitText("You've reached your message limit. Try again in 2 hours.");
    expect(en.limited).toBe(true);
    expect(en.retryAfterSec).toBe(7200);

    const id = detectLimitText('Batas pesan tercapai. Coba lagi dalam 15 menit.');
    expect(id.limited).toBe(true);
    expect(id.retryAfterSec).toBe(900);

    const ok = detectLimitText('Halo, ada yang bisa saya bantu hari ini?');
    expect(ok.limited).toBe(false);
  });

  it('server maps ProviderAuthError to HTTP 503 with clear code', async () => {
    const config = loadConfig({
      BRIDGE_API_KEY: 'test-secret-key-1234',
      LOG_LEVEL: 'silent',
    });
    const app = createServer({
      config,
      executeCompletion: async () => {
        throw new ProviderAuthError('needs_login', 'Manual login required');
      },
    });

    const res = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: 'Bearer test-secret-key-1234' },
      payload: { model: 'auto', messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe('needs_login');
    await app.close();
  });

  it('SSE stream emits role, live deltas, stop finish_reason, and [DONE]', async () => {
    const config = loadConfig({
      BRIDGE_API_KEY: 'test-secret-key-1234',
      LOG_LEVEL: 'silent',
    });
    const app = createServer({
      config,
      executeCompletion: async (_req, hooks) => {
        hooks?.onMeta?.({ modelUsed: 'default-large', compacted: false, session: 'new' });
        hooks?.onDelta?.('Hello ');
        hooks?.onDelta?.('world');
        return {
          modelUsed: 'default-large',
          content: 'Hello world',
          compacted: false,
          session: 'new',
        };
      },
    });

    const res = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: 'Bearer test-secret-key-1234' },
      payload: { model: 'auto', stream: true, messages: [{ role: 'user', content: 'hi' }] },
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers['x-bridge-model-used']).toBe('default-large');
    const lines = res.body.split('\n\n').filter(Boolean);
    expect(lines[0]).toContain('"role":"assistant"');
    expect(lines[1]).toContain('"content":"Hello "');
    expect(lines[2]).toContain('"content":"world"');
    expect(lines[3]).toContain('"finish_reason":"stop"');
    expect(lines[4]).toBe('data: [DONE]');
    await app.close();
  });
});
