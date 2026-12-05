import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { markModelLimited, resolveModelChain } from '../src/core/fallback.js';
import { StateStore } from '../src/core/state.js';
import type { ProviderConfig } from '../src/providers/base.js';

const MOCK_PROVIDER: ProviderConfig = {
  name: 'custom',
  url: 'https://chatgpt.com',
  defaultCooldownMin: 30,
  settleMs: 900,
  pollIntervalMs: 150,
  responseTimeoutMs: 60_000,
  models: [
    { id: 'model-large', uiLabel: 'Large', contextTokens: 128_000 },
    { id: 'model-medium', uiLabel: 'Medium', contextTokens: 64_000 },
    { id: 'model-small', uiLabel: 'Small', contextTokens: 16_000 },
  ],
  selectors: {
    input: [],
    submitButton: [],
    stopButton: [],
    assistantMessage: [],
    newChatButton: [],
    modelPickerButton: [],
    modelOptionTemplate: [],
    loggedInIndicator: [],
    loginFormIndicator: [],
    captchaIndicator: [],
    limitBanner: [],
  },
};

describe('Stage 6: Model Fallback & Persisted Cooldown State', () => {
  it('switches to next smaller model mid-conversation when top model hits limit', () => {
    const tmpFile = path.join(os.tmpdir(), `bridge-state-fb-${Date.now()}.json`);
    const store = new StateStore(tmpFile);

    // Initially all 3 models available, largest first
    const chain1 = resolveModelChain(MOCK_PROVIDER, 'auto', store);
    expect(chain1.candidates.map((m) => m.id)).toEqual(['model-large', 'model-medium', 'model-small']);

    // Top model hits limit -> cooldown set
    markModelLimited(MOCK_PROVIDER, 'model-large', store, 600, 'rate limit');

    // Next resolution skips model-large and starts with model-medium
    const chain2 = resolveModelChain(MOCK_PROVIDER, 'auto', store);
    expect(chain2.candidates.map((m) => m.id)).toEqual(['model-medium', 'model-small']);

    fs.rmSync(tmpFile, { force: true });
  });

  it('persists cooldown across restart (new StateStore instance) and recovers after expiry', () => {
    const tmpFile = path.join(os.tmpdir(), `bridge-state-restart-${Date.now()}.json`);
    const store1 = new StateStore(tmpFile);
    markModelLimited(MOCK_PROVIDER, 'model-large', store1, 120, 'quota');

    // Simulate process restart by instantiating fresh StateStore from same state.json
    const store2 = new StateStore(tmpFile);
    const chainWhileCooling = resolveModelChain(MOCK_PROVIDER, 'auto', store2);
    expect(chainWhileCooling.candidates[0]?.id).toBe('model-medium');

    // Explicit request for cooled-down model fails with 429 + Retry-After
    expect(() => resolveModelChain(MOCK_PROVIDER, 'model-large', store2)).toThrow(/cooldown/i);

    // After cooldown expires, model-large is automatically eligible again
    const futureNow = Date.now() + 180_000;
    const chainRecovered = resolveModelChain(MOCK_PROVIDER, 'auto', store2, futureNow);
    expect(chainRecovered.candidates[0]?.id).toBe('model-large');

    fs.rmSync(tmpFile, { force: true });
  });

  it('throws 429 with min Retry-After when all models are exhausted', () => {
    const tmpFile = path.join(os.tmpdir(), `bridge-state-all-${Date.now()}.json`);
    const store = new StateStore(tmpFile);
    markModelLimited(MOCK_PROVIDER, 'model-large', store, 600);
    markModelLimited(MOCK_PROVIDER, 'model-medium', store, 300);
    markModelLimited(MOCK_PROVIDER, 'model-small', store, 120);

    try {
      resolveModelChain(MOCK_PROVIDER, 'auto', store);
      expect.unreachable('should have thrown 429');
    } catch (err: unknown) {
      const e = err as { statusCode: number; code: string; retryAfterSec?: number };
      expect(e.statusCode).toBe(429);
      expect(e.code).toBe('all_models_exhausted');
      expect(e.retryAfterSec).toBeGreaterThan(0);
      expect(e.retryAfterSec).toBeLessThanOrEqual(120);
    }

    fs.rmSync(tmpFile, { force: true });
  });
});
