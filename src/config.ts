import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

const envSchema = z.object({
  BRIDGE_API_KEY: z.string().min(8, 'BRIDGE_API_KEY must be at least 8 characters'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3099),
  CDP_URL: z.string().url().default('http://127.0.0.1:9222'),
  CHROME_PATH: z.string().default(''),
  CHROME_USER_DATA_DIR: z.string().default('./profiles'),
  CHROME_PROFILE_DIR: z.string().default(''),
  DEFAULT_PROVIDER: z.string().min(1).default('custom'),
  SELECTORS_PATH: z.string().default(''),
  CUSTOM_PROVIDER_URL: z.string().default(''),
  TAB_POOL_SIZE: z.coerce.number().int().min(1).max(4).default(1),
  TAB_IDLE_MINUTES: z.coerce.number().int().min(1).max(120).default(10),
  STATE_FILE: z.string().default('./state.json'),
  COMPACT_KEEP_TURNS: z.coerce.number().int().min(2).max(50).default(6),
  TOOL_OUTPUT_MAX_CHARS: z.coerce.number().int().min(200).max(50000).default(4000),
  RESPONSE_CACHE_TTL_SEC: z.coerce.number().int().min(0).max(3600).default(0),
  QUOTA_WARN_MESSAGES: z.coerce.number().int().min(0).default(0),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  LOG_PROMPTS: z.enum(['0', '1']).default('0').transform((v) => v === '1'),
  BODY_LIMIT_BYTES: z.coerce.number().int().positive().default(1_048_576),
  REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),
  RATE_LIMIT_PER_MIN: z.coerce.number().int().positive().default(60),
});

export type AppConfig = z.infer<typeof envSchema> & {
  readonly HOST: '127.0.0.1';
};

export function loadDotEnv(envPath = path.resolve(process.cwd(), '.env')): void {
  if (!fs.existsSync(envPath)) return;
  const raw = fs.readFileSync(envPath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.parse(env);
  return {
    ...parsed,
    HOST: '127.0.0.1',
  };
}
