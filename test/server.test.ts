import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { createServer } from '../src/server.js';

function makeApp(overrides: Partial<NodeJS.ProcessEnv> = {}) {
  const config = loadConfig({
    BRIDGE_API_KEY: 'test-secret-key-1234',
    LOG_LEVEL: 'silent',
    RATE_LIMIT_PER_MIN: '5',
    ...overrides,
  });
  return createServer({ config });
}

describe('Stage 1: Server, Auth & OpenAI Schema', () => {
  it('GET /health returns ok without auth', async () => {
    const app = makeApp();
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe('ok');
    await app.close();
  });

  it('rejects missing or invalid Bearer token on /v1/models', async () => {
    const app = makeApp();
    const r1 = await app.inject({ method: 'GET', url: '/v1/models' });
    expect(r1.statusCode).toBe(401);

    const r2 = await app.inject({
      method: 'GET',
      url: '/v1/models',
      headers: { authorization: 'Bearer wrong-key' },
    });
    expect(r2.statusCode).toBe(401);
    await app.close();
  });

  it('rejects foreign Host and Origin headers', async () => {
    const app = makeApp();
    const rHost = await app.inject({
      method: 'GET',
      url: '/health',
      headers: { host: 'evil.example.com' },
    });
    expect(rHost.statusCode).toBe(403);

    const rOrigin = await app.inject({
      method: 'GET',
      url: '/health',
      headers: { origin: 'https://evil.example.com' },
    });
    expect(rOrigin.statusCode).toBe(403);
    await app.close();
  });

  it('GET /v1/models returns OpenAI list with valid auth', async () => {
    const app = makeApp();
    const res = await app.inject({
      method: 'GET',
      url: '/v1/models',
      headers: { authorization: 'Bearer test-secret-key-1234' },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.object).toBe('list');
    expect(body.data.map((m: { id: string }) => m.id)).toContain('auto');
    await app.close();
  });

  it('POST /v1/chat/completions validates body with zod', async () => {
    const app = makeApp();
    const res = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: 'Bearer test-secret-key-1234' },
      payload: { model: 'auto', messages: [] },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('invalid_payload');
    await app.close();
  });

  it('POST /v1/chat/completions returns mock non-stream OpenAI response + headers', async () => {
    const app = makeApp();
    const res = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: 'Bearer test-secret-key-1234' },
      payload: {
        model: 'auto',
        messages: [{ role: 'user', content: 'halo' }],
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['x-bridge-model-used']).toBe('mock-default');
    expect(res.headers['x-bridge-compacted']).toBe('false');
    expect(res.headers['x-bridge-session']).toBe('new');
    const body = res.json();
    expect(body.object).toBe('chat.completion');
    expect(body.model).toBe('mock-default');
    expect(body.choices[0].message.content).toBe('[mock] halo');
    await app.close();
  });

  it('POST /v1/chat/completions supports mock SSE stream', async () => {
    const app = makeApp();
    const res = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: 'Bearer test-secret-key-1234' },
      payload: {
        model: 'auto',
        stream: true,
        messages: [{ role: 'user', content: 'ping' }],
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/event-stream');
    expect(res.body).toContain('"object":"chat.completion.chunk"');
    expect(res.body).toContain('data: [DONE]');
    await app.close();
  });

  it('enforces rate limit with 429 and Retry-After', async () => {
    const app = makeApp({ RATE_LIMIT_PER_MIN: '2' });
    const headers = { authorization: 'Bearer test-secret-key-1234' };
    expect((await app.inject({ method: 'GET', url: '/v1/models', headers })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/v1/models', headers })).statusCode).toBe(200);
    const r3 = await app.inject({ method: 'GET', url: '/v1/models', headers });
    expect(r3.statusCode).toBe(429);
    expect(r3.headers['retry-after']).toBeDefined();
    await app.close();
  });
});
