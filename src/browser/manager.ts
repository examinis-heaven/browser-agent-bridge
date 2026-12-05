import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { findChromeExecutable } from './detect.js';

const LOCK_FILES = ['SingletonLock', 'SingletonCookie', 'SingletonSocket'];
const BLOCKED_RESOURCE_TYPES = new Set(['image', 'font', 'media']);
const BLOCKED_URL_RE =
  /(google-analytics|googletagmanager|doubleclick|segment\.io|mixpanel|sentry\.io|hotjar|clarity\.ms|facebook\.net|amplitude\.com)/i;

export interface LaunchChromeOptions {
  headful: boolean;
  port: number;
  userDataDir: string;
  profileDir?: string;
  url?: string;
  chromePath?: string;
}

export function cleanStaleChromeLocks(userDataDir: string): void {
  for (const file of LOCK_FILES) {
    try {
      fs.rmSync(path.join(userDataDir, file), { force: true });
    } catch {
      // Ignore active locks
    }
  }
}

export function launchChrome(opts: LaunchChromeOptions): ChildProcess {
  const exe = findChromeExecutable(opts.chromePath);
  if (!exe) {
    throw new Error('Chrome executable not found. Set CHROME_PATH in .env.');
  }

  const absUserData = path.resolve(opts.userDataDir);
  fs.mkdirSync(absUserData, { recursive: true });
  cleanStaleChromeLocks(absUserData);

  const args = [
    `--remote-debugging-port=${opts.port}`,
    '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${absUserData}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-blink-features=AutomationControlled',
  ];

  if (opts.profileDir) {
    args.push(`--profile-directory=${opts.profileDir}`);
  }
  if (!opts.headful) {
    args.push('--headless=new', '--disable-gpu');
  }
  if (opts.url) {
    args.push(opts.url);
  }

  const child = spawn(exe, args, {
    stdio: 'ignore',
    detached: false,
  });

  return child;
}

export interface TabSlot {
  id: string;
  provider: string;
  page: Page;
  busy: boolean;
  lastUsedAt: number;
  reused?: boolean;
}

export interface BrowserManagerOptions {
  cdpUrl: string;
  blockResources?: boolean;
  idleMinutes?: number;
  maxTabsPerProvider?: number;
}

export class BrowserManager {
  private browser: Browser | null = null;
  private context: BrowserContext | null = null;
  private readonly slots = new Map<string, TabSlot[]>();
  private idleTimer: NodeJS.Timeout | null = null;
  private readonly blockResources: boolean;
  private readonly idleMs: number;
  private readonly maxTabsPerProvider: number;

  constructor(private readonly opts: BrowserManagerOptions) {
    this.blockResources = opts.blockResources ?? true;
    this.idleMs = (opts.idleMinutes ?? 10) * 60_000;
    this.maxTabsPerProvider = opts.maxTabsPerProvider ?? 1;
  }

  async connect(): Promise<void> {
    if (this.browser?.isConnected()) return;
    this.browser = await chromium.connectOverCDP(this.opts.cdpUrl);
    const contexts = this.browser.contexts();
    this.context = contexts[0] ?? (await this.browser.newContext());

    if (!this.idleTimer) {
      this.idleTimer = setInterval(() => {
        void this.reapIdleTabs();
      }, 60_000);
      this.idleTimer.unref();
    }
  }

  isConnected(): boolean {
    return Boolean(this.browser?.isConnected());
  }

  private isPageOwned(page: Page): boolean {
    for (const list of this.slots.values()) {
      if (list.some((s) => s.page === page)) return true;
    }
    return false;
  }

  private async createPage(): Promise<{ page: Page; reused: boolean }> {
    await this.connect();
    if (!this.context) throw new Error('Browser context unavailable');

    const existing = this.context.pages().find((p) => !p.isClosed() && !this.isPageOwned(p));
    const page = existing ?? (await this.context.newPage());

    if (this.blockResources) {
      await page.route('**/*', (route) => {
        const req = route.request();
        if (BLOCKED_RESOURCE_TYPES.has(req.resourceType()) || BLOCKED_URL_RE.test(req.url())) {
          return route.abort();
        }
        return route.continue();
      });
    }
    return { page, reused: Boolean(existing) };
  }

  async acquireTab(provider: string): Promise<TabSlot> {
    await this.connect();
    let list = this.slots.get(provider);
    if (!list) {
      list = [];
      this.slots.set(provider, list);
    }

    // Reuse an existing non-busy, healthy tab (auto-recreate if crashed/closed)
    for (const slot of list) {
      if (!slot.busy) {
        if (slot.page.isClosed()) {
          const created = await this.createPage();
          slot.page = created.page;
          slot.reused = created.reused;
        }
        slot.busy = true;
        slot.lastUsedAt = Date.now();
        return slot;
      }
    }

    // Lazy creation up to pool limit
    if (list.length < this.maxTabsPerProvider) {
      const created = await this.createPage();
      const slot: TabSlot = {
        id: `${provider}-${list.length + 1}`,
        provider,
        page: created.page,
        busy: true,
        lastUsedAt: Date.now(),
        reused: created.reused,
      };
      list.push(slot);
      return slot;
    }

    throw new Error(`No free tab available for provider "${provider}"`);
  }

  releaseTab(slot: TabSlot): void {
    slot.busy = false;
    slot.lastUsedAt = Date.now();
  }

  async recreateTab(slot: TabSlot): Promise<void> {
    try {
      if (!slot.page.isClosed()) await slot.page.close();
    } catch {
      // Ignore close error
    }
    const created = await this.createPage();
    slot.page = created.page;
    slot.reused = created.reused;
    slot.lastUsedAt = Date.now();
  }

  private async reapIdleTabs(): Promise<void> {
    const now = Date.now();
    for (const [provider, list] of this.slots.entries()) {
      const kept: TabSlot[] = [];
      for (const slot of list) {
        if (!slot.busy && !slot.reused && now - slot.lastUsedAt > this.idleMs) {
          await slot.page.close().catch(() => {});
        } else {
          kept.push(slot);
        }
      }
      this.slots.set(provider, kept);
    }
  }

  async close(): Promise<void> {
    if (this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = null;
    }
    for (const list of this.slots.values()) {
      for (const slot of list) {
        if (!slot.reused) {
          await slot.page.close().catch(() => {});
        }
      }
    }
    this.slots.clear();
    if (this.browser) {
      await this.browser.close().catch(() => {});
      this.browser = null;
      this.context = null;
    }
  }
}
