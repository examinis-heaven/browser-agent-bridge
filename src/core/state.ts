import fs from 'node:fs';
import path from 'node:path';

export interface CooldownEntry {
  until: number;
  reason?: string;
}

export interface ModelMetrics {
  messages: number;
  promptTokens: number;
  completionTokens: number;
  replays: number;
  compactions: number;
  limitHits: number;
}

export interface SummaryCacheEntry {
  summary: string;
  updatedAt: number;
}

export interface BridgeStateData {
  cooldowns: Record<string, CooldownEntry>;
  summaryCache: Record<string, SummaryCacheEntry>;
  metrics: Record<string, ModelMetrics>;
}

const MAX_SUMMARY_CACHE_ENTRIES = 200;

function emptyState(): BridgeStateData {
  return {
    cooldowns: {},
    summaryCache: {},
    metrics: {},
  };
}

export class StateStore {
  private data: BridgeStateData;

  constructor(private readonly filePath = path.resolve(process.cwd(), 'state.json')) {
    this.data = this.loadFromDisk();
  }

  private loadFromDisk(): BridgeStateData {
    try {
      if (!fs.existsSync(this.filePath)) return emptyState();
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Partial<BridgeStateData>;
      return {
        cooldowns: raw.cooldowns ?? {},
        summaryCache: raw.summaryCache ?? {},
        metrics: raw.metrics ?? {},
      };
    } catch {
      return emptyState();
    }
  }

  save(): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
    fs.renameSync(tmp, this.filePath);
  }

  private cooldownKey(provider: string, modelId: string): string {
    return `${provider}:${modelId}`;
  }

  setCooldown(provider: string, modelId: string, durationSec: number, reason?: string): number {
    const until = Date.now() + Math.max(1, durationSec) * 1000;
    this.data.cooldowns[this.cooldownKey(provider, modelId)] = { until, reason };
    this.save();
    return until;
  }

  getCooldownRemainingSec(provider: string, modelId: string, now = Date.now()): number {
    const key = this.cooldownKey(provider, modelId);
    const entry = this.data.cooldowns[key];
    if (!entry) return 0;
    if (entry.until <= now) {
      delete this.data.cooldowns[key];
      this.save();
      return 0;
    }
    return Math.ceil((entry.until - now) / 1000);
  }

  getAllCooldowns(now = Date.now()): Record<string, { remainingSec: number; reason?: string }> {
    const out: Record<string, { remainingSec: number; reason?: string }> = {};
    for (const [key, entry] of Object.entries(this.data.cooldowns)) {
      if (entry.until > now) {
        out[key] = {
          remainingSec: Math.ceil((entry.until - now) / 1000),
          reason: entry.reason,
        };
      }
    }
    return out;
  }

  getCachedSummary(hash: string): string | undefined {
    return this.data.summaryCache[hash]?.summary;
  }

  setCachedSummary(hash: string, summary: string): void {
    this.data.summaryCache[hash] = { summary, updatedAt: Date.now() };
    const entries = Object.entries(this.data.summaryCache);
    if (entries.length > MAX_SUMMARY_CACHE_ENTRIES) {
      entries.sort((a, b) => a[1].updatedAt - b[1].updatedAt);
      for (const [k] of entries.slice(0, entries.length - MAX_SUMMARY_CACHE_ENTRIES)) {
        delete this.data.summaryCache[k];
      }
    }
    this.save();
  }

  recordUsage(
    modelId: string,
    delta: Partial<ModelMetrics>,
  ): ModelMetrics {
    const cur: ModelMetrics = this.data.metrics[modelId] ?? {
      messages: 0,
      promptTokens: 0,
      completionTokens: 0,
      replays: 0,
      compactions: 0,
      limitHits: 0,
    };
    cur.messages += delta.messages ?? 0;
    cur.promptTokens += delta.promptTokens ?? 0;
    cur.completionTokens += delta.completionTokens ?? 0;
    cur.replays += delta.replays ?? 0;
    cur.compactions += delta.compactions ?? 0;
    cur.limitHits += delta.limitHits ?? 0;
    this.data.metrics[modelId] = cur;
    this.save();
    return cur;
  }

  getMetrics(): Record<string, ModelMetrics> {
    return structuredClone(this.data.metrics);
  }
}
