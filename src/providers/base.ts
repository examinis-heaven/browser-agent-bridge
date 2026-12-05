import fs from 'node:fs';
import path from 'node:path';
import type { Page } from 'playwright-core';

export interface ProviderModelConfig {
  id: string;
  uiLabel: string;
  contextTokens: number;
}

export interface ProviderSelectors {
  input: string[];
  submitButton: string[];
  stopButton: string[];
  assistantMessage: string[];
  newChatButton: string[];
  modelPickerButton: string[];
  modelOptionTemplate: string[];
  loggedInIndicator: string[];
  loginFormIndicator: string[];
  captchaIndicator: string[];
  limitBanner: string[];
  dismissPopup?: string[];
}

export interface ProviderConfig {
  name: string;
  url: string;
  defaultCooldownMin: number;
  settleMs: number;
  pollIntervalMs: number;
  responseTimeoutMs: number;
  models: ProviderModelConfig[];
  selectors: ProviderSelectors;
}

export interface LimitDetection {
  limited: boolean;
  reason?: string;
  retryAfterSec?: number;
}

export interface SendPromptOptions {
  onDelta?: (delta: string) => void;
  signal?: AbortSignal;
}

export interface SendPromptResult {
  text: string;
  limitDetected?: LimitDetection;
}

export type PageHealthStatus = 'ok' | 'needs_login' | 'challenge_detected';

export interface ChatProvider {
  readonly name: string;
  getConfig(): ProviderConfig;
  open(page: Page): Promise<void>;
  checkHealth(page: Page): Promise<PageHealthStatus>;
  newChat(page: Page): Promise<void>;
  selectModel(page: Page, model: ProviderModelConfig): Promise<boolean>;
  sendPrompt(page: Page, text: string, opts?: SendPromptOptions): Promise<SendPromptResult>;
}

interface SelectorsFileSchema {
  [providerName: string]: Omit<ProviderConfig, 'name'>;
}

let cachedPath = '';
let cachedMtime = 0;
let cachedData: SelectorsFileSchema = {};

export function resolveSelectorsPath(customPath?: string): string {
  if (customPath) return path.resolve(customPath);
  const rootOverride = path.resolve(process.cwd(), 'selectors.json');
  if (fs.existsSync(rootOverride)) return rootOverride;
  return path.resolve(process.cwd(), 'src/providers/selectors.json');
}

export function loadProviderConfig(
  providerName: string,
  opts?: { selectorsPath?: string; urlOverride?: string },
): ProviderConfig {
  const filePath = resolveSelectorsPath(opts?.selectorsPath);
  const stat = fs.statSync(filePath);
  if (filePath !== cachedPath || stat.mtimeMs !== cachedMtime) {
    cachedData = JSON.parse(fs.readFileSync(filePath, 'utf8')) as SelectorsFileSchema;
    cachedPath = filePath;
    cachedMtime = stat.mtimeMs;
  }

  const entry = cachedData[providerName];
  if (!entry) {
    throw new Error(`Provider "${providerName}" not found in ${filePath}`);
  }

  return {
    name: providerName,
    ...entry,
    url: opts?.urlOverride || entry.url,
  };
}
