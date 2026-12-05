import type { Locator, Page, Response } from 'playwright-core';
import {
  anySelectorVisible,
  checkPageHealth,
  detectLimitOnPage,
} from '../browser/detect.js';
import {
  loadProviderConfig,
  type ChatProvider,
  type LimitDetection,
  type PageHealthStatus,
  type ProviderConfig,
  type ProviderModelConfig,
  type SendPromptOptions,
  type SendPromptResult,
} from './base.js';

export class ProviderAuthError extends Error {
  constructor(
    public readonly code: 'needs_login' | 'challenge_detected',
    message: string,
  ) {
    super(message);
    this.name = 'ProviderAuthError';
  }
}

async function findFirstVisible(
  page: Page,
  selectors: string[],
  timeoutMs = 3000,
): Promise<Locator | null> {
  const perSelector = Math.max(250, Math.floor(timeoutMs / Math.max(1, selectors.length)));
  for (const sel of selectors) {
    try {
      const loc = page.locator(sel).first();
      await loc.waitFor({ state: 'visible', timeout: perSelector });
      return loc;
    } catch {
      // Try next layered selector
    }
  }
  return null;
}

async function readLatestAssistantText(page: Page, selectors: string[]): Promise<{
  count: number;
  text: string;
}> {
  for (const sel of selectors) {
    try {
      const loc = page.locator(sel);
      const count = await loc.count();
      if (count > 0) {
        const text = (await loc.nth(count - 1).innerText()).trim();
        return { count, text };
      }
    } catch {
      // Try next selector
    }
  }
  return { count: 0, text: '' };
}

export class CustomWebProvider implements ChatProvider {
  readonly name: string;
  private readonly selectorsPath?: string;
  private readonly urlOverride?: string;

  constructor(opts: { name?: string; selectorsPath?: string; urlOverride?: string } = {}) {
    this.name = opts.name ?? 'custom';
    this.selectorsPath = opts.selectorsPath;
    this.urlOverride = opts.urlOverride;
  }

  getConfig(): ProviderConfig {
    return loadProviderConfig(this.name, {
      selectorsPath: this.selectorsPath,
      urlOverride: this.urlOverride,
    });
  }

  async open(page: Page): Promise<void> {
    const cfg = this.getConfig();
    if (!page.url() || page.url() === 'about:blank' || !page.url().startsWith(cfg.url)) {
      await page.goto(cfg.url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    }
  }

  async dismissPopups(page: Page): Promise<void> {
    const cfg = this.getConfig();
    const selectors = cfg.selectors.dismissPopup ?? [];
    for (const sel of selectors) {
      try {
        const loc = page.locator(sel).first();
        if (await loc.isVisible({ timeout: 200 })) {
          await loc.click({ timeout: 1000 }).catch(() => {});
          await page.waitForTimeout(200);
        }
      } catch {
        // Ignore if popup not present
      }
    }
  }

  async checkHealth(page: Page): Promise<PageHealthStatus> {
    await this.dismissPopups(page);
    const cfg = this.getConfig();
    return checkPageHealth(page, cfg.selectors);
  }

  async newChat(page: Page): Promise<void> {
    const cfg = this.getConfig();
    const btn = await findFirstVisible(page, cfg.selectors.newChatButton, 2000);
    if (btn) {
      await btn.click();
      await page.waitForTimeout(400);
      return;
    }
    await page.goto(cfg.url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  }

  async selectModel(page: Page, model: ProviderModelConfig): Promise<boolean> {
    if (!model.uiLabel) return true;
    const cfg = this.getConfig();
    const picker = await findFirstVisible(page, cfg.selectors.modelPickerButton, 2000);
    if (!picker) return false;
    await picker.click();
    await page.waitForTimeout(300);

    const optionSelectors = cfg.selectors.modelOptionTemplate.map((tpl) =>
      tpl.replace('{{label}}', model.uiLabel),
    );
    const option = await findFirstVisible(page, optionSelectors, 2500);
    if (!option) {
      await page.keyboard.press('Escape').catch(() => {});
      return false;
    }
    await option.click();
    await page.waitForTimeout(300);
    return true;
  }

  async sendPrompt(
    page: Page,
    text: string,
    opts: SendPromptOptions = {},
  ): Promise<SendPromptResult> {
    const cfg = this.getConfig();
    const health = await this.checkHealth(page);
    if (health !== 'ok') {
      throw new ProviderAuthError(
        health,
        health === 'needs_login'
          ? 'Browser session requires manual login (run: cli login)'
          : 'Captcha or Cloudflare challenge detected',
      );
    }

    const input = await findFirstVisible(page, cfg.selectors.input, 5000);
    if (!input) {
      throw new Error(`Input selector not found for provider "${this.name}"`);
    }

    // Track HTTP 429 responses during this request
    let httpLimit: LimitDetection | undefined;
    const onResponse = (res: Response) => {
      if (res.status() === 429) {
        const retryHeader = res.headers()['retry-after'];
        const retryAfterSec = retryHeader ? Number(retryHeader) || undefined : undefined;
        httpLimit = {
          limited: true,
          reason: `http_429:${res.url()}`,
          retryAfterSec,
        };
      }
    };
    page.on('response', onResponse);

    try {
      const before = await readLatestAssistantText(page, cfg.selectors.assistantMessage);

      // Paste/insertText (never type char by char)
      await this.dismissPopups(page);
      await input.click({ timeout: 3000 }).catch(() => input.click({ force: true }));
      await page.keyboard.insertText(text);

      // Submit via button or Enter
      const submitBtn = await findFirstVisible(page, cfg.selectors.submitButton, 1500);
      if (submitBtn && !(await submitBtn.isDisabled().catch(() => true))) {
        await submitBtn.click();
      } else {
        await page.keyboard.press('Enter');
      }

      // Stream & wait for completion using MutationObserver + polling fallback
      const resultText = await this.waitForResponse(page, cfg, before, opts);

      const pageLimit = httpLimit ?? (await detectLimitOnPage(page, cfg.selectors));
      if (pageLimit.limited) {
        return { text: resultText, limitDetected: pageLimit };
      }

      return { text: resultText };
    } finally {
      page.off('response', onResponse);
    }
  }

  private async waitForResponse(
    page: Page,
    cfg: ProviderConfig,
    before: { count: number; text: string },
    opts: SendPromptOptions,
  ): Promise<string> {
    const startedAt = Date.now();
    let emittedLen = 0;
    let latestText = '';
    let lastChangedAt = Date.now();
    let sawNewContent = false;

    const emitDelta = (fullText: string) => {
      if (!fullText) return;
      if (fullText !== latestText) {
        latestText = fullText;
        lastChangedAt = Date.now();
        sawNewContent = true;
      }
      if (opts.onDelta && fullText.length > emittedLen) {
        const delta = fullText.slice(emittedLen);
        emittedLen = fullText.length;
        opts.onDelta(delta);
      }
    };

    // Expose MutationObserver callback (best-effort; fallback polling always runs)
    const hookName = `__bridgeOnMut_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    let observerInstalled = false;
    try {
      await page.exposeFunction(hookName, (snapshot: string) => {
        if (typeof snapshot === 'string' && snapshot.trim()) {
          emitDelta(snapshot.trim());
        }
      });
      await page.evaluate(
        ({ selectors, beforeCount, beforeText, fnName }) => {
          const readLast = (): string => {
            for (const sel of selectors) {
              const nodes = document.querySelectorAll(sel);
              if (nodes.length > 0) {
                const last = nodes[nodes.length - 1] as HTMLElement | undefined;
                const txt = (last?.innerText ?? '').trim();
                if (nodes.length > beforeCount || (txt && txt !== beforeText)) {
                  return txt;
                }
              }
            }
            return '';
          };

          const win = window as unknown as Record<string, unknown>;
          const notify = win[fnName] as ((s: string) => void) | undefined;
          let lastSent = '';
          const obs = new MutationObserver(() => {
            const current = readLast();
            if (current && current !== lastSent && notify) {
              lastSent = current;
              notify(current);
            }
          });
          obs.observe(document.body, { childList: true, subtree: true, characterData: true });
          win.__bridgeActiveObserver = obs;
        },
        {
          selectors: cfg.selectors.assistantMessage,
          beforeCount: before.count,
          beforeText: before.text,
          fnName: hookName,
        },
      );
      observerInstalled = true;
    } catch {
      // Fallback to pure polling if exposeFunction or CSP blocks observer
    }

    try {
      while (Date.now() - startedAt < cfg.responseTimeoutMs) {
        if (opts.signal?.aborted) {
          throw new Error('Request aborted by client');
        }

        const current = await readLatestAssistantText(page, cfg.selectors.assistantMessage);
        const isNewMessage =
          current.count > before.count || (current.text.length > 0 && current.text !== before.text);

        if (isNewMessage && current.text) {
          emitDelta(current.text);
        }

        const stopVisible = await anySelectorVisible(page, cfg.selectors.stopButton, 100);
        const stableFor = Date.now() - lastChangedAt;

        if (sawNewContent && !stopVisible && stableFor >= cfg.settleMs) {
          return latestText;
        }

        // Fast fail if a limit banner appeared and no content started after 3s
        if (!sawNewContent && Date.now() - startedAt > 3000) {
          const lim = await detectLimitOnPage(page, cfg.selectors);
          if (lim.limited) return '';
        }

        await page.waitForTimeout(cfg.pollIntervalMs);
      }

      if (latestText) return latestText;
      throw new Error(`Response timed out after ${cfg.responseTimeoutMs}ms`);
    } finally {
      if (observerInstalled) {
        await page
          .evaluate(() => {
            const win = window as unknown as Record<string, unknown>;
            const obs = win.__bridgeActiveObserver as MutationObserver | undefined;
            obs?.disconnect();
            delete win.__bridgeActiveObserver;
          })
          .catch(() => {});
      }
    }
  }
}
