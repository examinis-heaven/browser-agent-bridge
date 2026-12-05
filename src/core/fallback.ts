import type { ProviderConfig, ProviderModelConfig } from '../providers/base.js';
import { BridgeHttpError } from '../server.js';
import type { StateStore } from './state.js';

export interface ResolvedModelChain {
  isAuto: boolean;
  candidates: ProviderModelConfig[];
}

/**
 * Resolves ordered model candidates (largest -> smallest) respecting persisted cooldowns.
 * - `auto`: returns all non-cooled-down models in order; if all are in cooldown -> 429 + Retry-After.
 * - explicit model: returns [model]; if in cooldown -> 429 + Retry-After; if unknown -> 404.
 */
export function resolveModelChain(
  cfg: ProviderConfig,
  requestedModel: string,
  state: StateStore,
  now = Date.now(),
): ResolvedModelChain {
  if (requestedModel === 'auto') {
    const available: ProviderModelConfig[] = [];
    let minRetrySec = Number.POSITIVE_INFINITY;

    for (const m of cfg.models) {
      const rem = state.getCooldownRemainingSec(cfg.name, m.id, now);
      if (rem <= 0) {
        available.push(m);
      } else if (rem < minRetrySec) {
        minRetrySec = rem;
      }
    }

    if (available.length === 0) {
      const retryAfter = Number.isFinite(minRetrySec)
        ? minRetrySec
        : cfg.defaultCooldownMin * 60;
      throw new BridgeHttpError(
        429,
        'rate_limit_error',
        'all_models_exhausted',
        `All models for provider "${cfg.name}" are currently in cooldown`,
        retryAfter,
      );
    }

    return { isAuto: true, candidates: available };
  }

  const found = cfg.models.find((m) => m.id === requestedModel);
  if (!found) {
    throw new BridgeHttpError(
      404,
      'invalid_request_error',
      'model_not_found',
      `Model "${requestedModel}" is not configured for provider "${cfg.name}"`,
    );
  }

  const rem = state.getCooldownRemainingSec(cfg.name, found.id, now);
  if (rem > 0) {
    throw new BridgeHttpError(
      429,
      'rate_limit_error',
      'model_in_cooldown',
      `Model "${found.id}" is in cooldown for ${rem}s`,
      rem,
    );
  }

  return { isAuto: false, candidates: [found] };
}

export function markModelLimited(
  cfg: ProviderConfig,
  modelId: string,
  state: StateStore,
  retryAfterSec?: number,
  reason?: string,
): number {
  const duration = retryAfterSec && retryAfterSec > 0 ? retryAfterSec : cfg.defaultCooldownMin * 60;
  state.recordUsage(modelId, { limitHits: 1 });
  state.setCooldown(cfg.name, modelId, duration, reason);
  return duration;
}
