import fs from 'node:fs';
import type { Page } from 'playwright-core';
import type { LimitDetection, PageHealthStatus, ProviderSelectors } from '../providers/base.js';

const LIMIT_PATTERNS: RegExp[] = [
  /you['’]?ve reached (your|the) .*(limit|cap)/i,
  /rate limit|too many requests|quota exceeded|message limit/i,
  /limit (reached|exceeded)|try again (in|after|later)/i,
  /batas (pesan|penggunaan|kuota|harian) (tercapai|habis)/i,
  /terlalu banyak permintaan|coba lagi (nanti|dalam|setelah)/i,
  /upgrade.*(continue|more messages)|out of free messages/i,
];

const RESET_TIME_PATTERNS: Array<{ re: RegExp; toSeconds: (m: RegExpMatchArray) => number }> = [
  {
    re: /(?:in|dalam)\s+(\d+)\s*(?:hour|hr|jam)s?/i,
    toSeconds: (m) => Number(m[1]) * 3600,
  },
  {
    re: /(?:in|dalam)\s+(\d+)\s*(?:minute|min|menit)s?/i,
    toSeconds: (m) => Number(m[1]) * 60,
  },
  {
    re: /(?:in|dalam)\s+(\d+)\s*(?:second|sec|detik)s?/i,
    toSeconds: (m) => Number(m[1]),
  },
];

const CHALLENGE_TEXT_RE =
  /verify you are human|checking your browser|just a moment|cloudflare|captcha|hcaptcha|turnstile/i;

const LOGIN_URL_RE = /\/(login|signin|sign-in|auth|accounts\.google\.com)/i;

export function detectLimitText(text: string): LimitDetection {
  if (!text) return { limited: false };
  for (const re of LIMIT_PATTERNS) {
    if (re.test(text)) {
      let retryAfterSec: number | undefined;
      for (const tp of RESET_TIME_PATTERNS) {
        const match = text.match(tp.re);
        if (match) {
          retryAfterSec = tp.toSeconds(match);
          break;
        }
      }
      return {
        limited: true,
        reason: text.slice(0, 200).trim(),
        retryAfterSec,
      };
    }
  }
  return { limited: false };
}

export async function anySelectorVisible(
  page: Page,
  selectors: string[],
  timeoutMs = 500,
): Promise<boolean> {
  for (const sel of selectors) {
    try {
      const loc = page.locator(sel).first();
      if (await loc.isVisible({ timeout: timeoutMs })) return true;
    } catch {
      // Try next selector
    }
  }
  return false;
}

export async function checkPageHealth(
  page: Page,
  selectors: ProviderSelectors,
): Promise<PageHealthStatus> {
  if (await anySelectorVisible(page, selectors.captchaIndicator, 300)) {
    return 'challenge_detected';
  }

  const title = await page.title().catch(() => '');
  if (CHALLENGE_TEXT_RE.test(title)) {
    return 'challenge_detected';
  }

  const url = page.url();
  if (/__cf_chl_|challenges\.cloudflare\.com/i.test(url)) {
    return 'challenge_detected';
  }
  if (LOGIN_URL_RE.test(url)) {
    return 'needs_login';
  }

  // If chat input/ready indicator is visible, allow usage (including guest/no-login mode)
  if (await anySelectorVisible(page, selectors.loggedInIndicator, 1500)) {
    return 'ok';
  }

  if (await anySelectorVisible(page, selectors.loginFormIndicator, 300)) {
    return 'needs_login';
  }

  const bodyText = await page
    .evaluate(() => (document.body?.innerText ?? '').slice(0, 1000))
    .catch(() => '');
  if (CHALLENGE_TEXT_RE.test(bodyText)) {
    return 'challenge_detected';
  }

  return 'needs_login';
}

export async function detectLimitOnPage(
  page: Page,
  selectors: ProviderSelectors,
): Promise<LimitDetection> {
  for (const sel of selectors.limitBanner) {
    try {
      const texts = await page.locator(sel).allInnerTexts();
      for (const t of texts) {
        const check = detectLimitText(t);
        if (check.limited) return check;
      }
    } catch {
      // Ignore selector errors
    }
  }

  // Check if input is explicitly disabled
  for (const sel of selectors.input) {
    try {
      const loc = page.locator(sel).first();
      if (await loc.isVisible({ timeout: 200 })) {
        const disabled = await loc.isDisabled().catch(() => false);
        if (disabled) {
          return { limited: true, reason: 'input_disabled' };
        }
        break;
      }
    } catch {
      // Ignore
    }
  }

  return { limited: false };
}

export function findChromeExecutable(envPath?: string): string | null {
  if (envPath && fs.existsSync(envPath)) return envPath;

  const candidates: string[] =
    process.platform === 'win32'
      ? [
          'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
          `${process.env.LOCALAPPDATA ?? ''}\\Google\\Chrome\\Application\\chrome.exe`,
        ]
      : process.platform === 'darwin'
        ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
        : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium'];

  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}
