#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import { detectLimitText, findChromeExecutable } from './browser/detect.js';
import { BrowserManager, launchChrome } from './browser/manager.js';
import { ProviderQueue } from './browser/queue.js';
import { loadConfig, loadDotEnv } from './config.js';
import { compactMessages } from './core/compact.js';
import { markModelLimited, resolveModelChain } from './core/fallback.js';
import { SessionTracker } from './core/session.js';
import { StateStore } from './core/state.js';
import {
  buildToolSystemPrompt,
  createSentinelStreamFilter,
  formatToolResultMessage,
  parseToolCalls,
  TOOL_RETRY_INSTRUCTION,
} from './core/tools.js';
import {
  estimateTokens,
  extractTextContent,
  type ChatCompletionRequest,
  type ChatMessage,
} from './openai/schema.js';
import { CustomWebProvider } from './providers/custom.js';
import {
  BridgeHttpError,
  createServer,
  type CompletionExecutionResult,
  type ExecutionHooks,
} from './server.js';

function getCdpPort(cdpUrl: string): number {
  const u = new URL(cdpUrl);
  return Number(u.port || 9222);
}

function buildProvider(opts: {
  providerName: string;
  selectorsPath?: string;
  urlOverride?: string;
}) {
  return new CustomWebProvider({
    name: opts.providerName,
    selectorsPath: opts.selectorsPath || undefined,
    urlOverride: opts.urlOverride || undefined,
  });
}

function formatSingleMessage(msg: ChatMessage): string {
  if (msg.role === 'tool') return formatToolResultMessage(msg);
  return extractTextContent(msg.content);
}

function formatReplayTranscript(messages: ChatMessage[], toolSystemPrompt?: string): string {
  const parts: string[] = [];
  if (toolSystemPrompt) parts.push(toolSystemPrompt);

  if (messages.length === 1 && !toolSystemPrompt) {
    return formatSingleMessage(messages[0]!);
  }

  for (const m of messages) {
    if (m.role === 'tool') {
      parts.push(formatToolResultMessage(m));
    } else {
      const txt = extractTextContent(m.content);
      const tc = m.tool_calls?.length ? `\n[TOOL_CALLS] ${JSON.stringify(m.tool_calls)}` : '';
      parts.push(`${m.role.toUpperCase()}: ${txt}${tc}`);
    }
  }
  return parts.join('\n\n');
}

function hashRequestForCache(req: ChatCompletionRequest): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({ m: req.model, msgs: req.messages, t: req.tools ?? null }))
    .digest('hex');
}

async function runLaunchChrome(headful: boolean) {
  const cdpUrl = process.env.CDP_URL || 'http://127.0.0.1:9222';
  const port = getCdpPort(cdpUrl);
  const userDataDir = process.env.CHROME_USER_DATA_DIR || './profiles';
  const profileDir = process.env.CHROME_PROFILE_DIR || undefined;
  const provider = buildProvider({
    providerName: process.env.DEFAULT_PROVIDER || 'custom',
    selectorsPath: process.env.SELECTORS_PATH,
    urlOverride: process.env.CUSTOM_PROVIDER_URL,
  });
  const url = headful ? provider.getConfig().url : undefined;

  console.log(
    `[${headful ? 'login' : 'launch-chrome'}] Starting Chrome (${headful ? 'headful' : 'headless'}) on 127.0.0.1:${port}`,
  );
  console.log(`[profile] userDataDir=${userDataDir}${profileDir ? ` profileDir=${profileDir}` : ''}`);
  if (headful) {
    console.log(`[login] Silakan login manual di jendela Chrome (${url}), lalu tutup Chrome atau tekan Ctrl+C.`);
  }

  const child = launchChrome({
    headful,
    port,
    userDataDir,
    profileDir,
    url,
    chromePath: process.env.CHROME_PATH || undefined,
  });

  const cleanup = () => {
    if (!child.killed) child.kill();
    process.exit(0);
  };
  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);

  child.on('exit', (code) => {
    console.log(`[chrome] exited with code ${code ?? 0}`);
    process.exit(0);
  });
}

async function runDoctor() {
  const cdpUrl = process.env.CDP_URL || 'http://127.0.0.1:9222';
  const provider = buildProvider({
    providerName: process.env.DEFAULT_PROVIDER || 'custom',
    selectorsPath: process.env.SELECTORS_PATH,
    urlOverride: process.env.CUSTOM_PROVIDER_URL,
  });
  let ok = true;

  const check = (name: string, passed: boolean, detail: string) => {
    if (!passed) ok = false;
    console.log(`${passed ? '[OK]' : '[FAIL]'} ${name}: ${detail}`);
  };

  // 1. Chrome binary
  const chromeExe = findChromeExecutable(process.env.CHROME_PATH);
  check('Chrome executable', Boolean(chromeExe), chromeExe ?? 'Not found (set CHROME_PATH)');

  // 2. Dry-run limit detector
  const dryLimit = detectLimitText("You've reached your message limit. Try again in 30 minutes.");
  check(
    'Limit detector (dry-run)',
    dryLimit.limited && dryLimit.retryAfterSec === 1800,
    dryLimit.limited ? `detected (retryAfterSec=${dryLimit.retryAfterSec})` : 'not detected',
  );

  // 3. CDP + login + selector + "balas OK"
  const browser = new BrowserManager({ cdpUrl, blockResources: false, maxTabsPerProvider: 1 });
  try {
    await browser.connect();
    check('CDP connection', true, cdpUrl);

    const slot = await browser.acquireTab(provider.name);
    try {
      await provider.open(slot.page);
      const health = await provider.checkHealth(slot.page);
      check('Login & challenge state', health === 'ok', `${health} (${slot.page.url()})`);

      if (health === 'ok') {
        const res = await provider.sendPrompt(slot.page, 'balas OK');
        const replied = res.text.trim().length > 0;
        check('Send "balas OK"', replied, replied ? `reply="${res.text.slice(0, 60)}"` : 'empty reply');
      }
    } finally {
      browser.releaseTab(slot);
    }
  } catch (err) {
    check('CDP / Live check', false, err instanceof Error ? err.message : String(err));
  } finally {
    await browser.close();
  }

  process.exit(ok ? 0 : 1);
}

async function runServe(withChrome = false) {
  const config = loadConfig();
  const provider = buildProvider({
    providerName: config.DEFAULT_PROVIDER,
    selectorsPath: config.SELECTORS_PATH,
    urlOverride: config.CUSTOM_PROVIDER_URL,
  });

  let chromeChild: ReturnType<typeof launchChrome> | null = null;
  if (withChrome) {
    const port = getCdpPort(config.CDP_URL);
    chromeChild = launchChrome({
      headful: true,
      port,
      userDataDir: config.CHROME_USER_DATA_DIR,
      profileDir: config.CHROME_PROFILE_DIR || undefined,
      url: provider.getConfig().url,
      chromePath: config.CHROME_PATH || undefined,
    });
  }

  const browser = new BrowserManager({
    cdpUrl: config.CDP_URL,
    blockResources: true,
    idleMinutes: config.TAB_IDLE_MINUTES,
    maxTabsPerProvider: config.TAB_POOL_SIZE,
  });
  const queue = new ProviderQueue(config.TAB_POOL_SIZE);
  const sessions = new SessionTracker();
  const stateStore = new StateStore(config.STATE_FILE);
  const responseCache = new Map<string, { expiresAt: number; result: CompletionExecutionResult }>();

  const app = createServer({
    config,
    listModels: () => ['auto', ...provider.getConfig().models.map((m) => m.id)],
    getMetrics: () => ({
      browserConnected: browser.isConnected(),
      provider: provider.name,
      queue: queue.getStats(),
      cooldowns: stateStore.getAllCooldowns(),
      models: stateStore.getMetrics(),
    }),
    executeCompletion: async (req, hooks?: ExecutionHooks) => {
      // Optional short-TTL identical-request cache (disabled by default)
      const cacheKey = config.RESPONSE_CACHE_TTL_SEC > 0 ? hashRequestForCache(req) : '';
      if (cacheKey) {
        const hit = responseCache.get(cacheKey);
        if (hit && hit.expiresAt > Date.now()) {
          hooks?.onMeta?.({
            modelUsed: hit.result.modelUsed,
            compacted: hit.result.compacted,
            session: hit.result.session,
          });
          if (hit.result.content && hooks?.onDelta) hooks.onDelta(hit.result.content);
          return hit.result;
        }
      }

      const cfg = provider.getConfig();
      const chain = resolveModelChain(cfg, req.model, stateStore);
      const hasTools = Boolean(req.tools && req.tools.length > 0 && req.tool_choice !== 'none');
      const allowedToolNames = req.tools?.map((t) => t.function.name);

      const result = await queue.enqueue(
        provider.name,
        async () => {
          const slot = await browser.acquireTab(provider.name);
          try {
            await provider.open(slot.page);

            let lastRetryAfterSec = cfg.defaultCooldownMin * 60;

            for (let idx = 0; idx < chain.candidates.length; idx++) {
              const targetModel = chain.candidates[idx]!;
              const reused = sessions.canReuse(slot.id, req.messages, targetModel.id, req.tools);
              let compacted = false;
              let promptText: string;

              if (reused) {
                const lastMsg = req.messages[req.messages.length - 1]!;
                promptText = formatSingleMessage(lastMsg);
              } else {
                // Start fresh chat on mismatch, fallback switch, or first turn
                if (sessions.get(slot.id) || idx > 0) {
                  await provider.newChat(slot.page);
                }
                if (targetModel.uiLabel) {
                  const selected = await provider.selectModel(slot.page, targetModel);
                  if (!selected) {
                    lastRetryAfterSec = markModelLimited(
                      cfg,
                      targetModel.id,
                      stateStore,
                      undefined,
                      'model_unavailable_in_picker',
                    );
                    sessions.reset(slot.id);
                    if (chain.isAuto && idx + 1 < chain.candidates.length) continue;
                    throw new BridgeHttpError(
                      429,
                      'rate_limit_error',
                      'model_unavailable',
                      `Model "${targetModel.id}" unavailable in UI picker`,
                      lastRetryAfterSec,
                    );
                  }
                }

                const compactRes = await compactMessages(req.messages, {
                  contextTokens: targetModel.contextTokens,
                  keepLastTurns: config.COMPACT_KEEP_TURNS,
                  toolOutputMaxChars: config.TOOL_OUTPUT_MAX_CHARS,
                  stateStore,
                });
                compacted = compactRes.compacted;
                const toolPrompt = hasTools ? buildToolSystemPrompt(req.tools!) : undefined;
                promptText = formatReplayTranscript(compactRes.messages, toolPrompt);
              }

              hooks?.onMeta?.({
                modelUsed: targetModel.id,
                compacted,
                session: reused ? 'reused' : 'new',
              });

              const streamFilter =
                hasTools && hooks?.onDelta
                  ? createSentinelStreamFilter(hooks.onDelta)
                  : null;

              const res = await provider.sendPrompt(slot.page, promptText, {
                onDelta: streamFilter
                  ? (d) => streamFilter.push(d)
                  : hooks?.onDelta,
                signal: hooks?.signal,
              });

              if (res.limitDetected?.limited) {
                lastRetryAfterSec = markModelLimited(
                  cfg,
                  targetModel.id,
                  stateStore,
                  res.limitDetected.retryAfterSec,
                  res.limitDetected.reason,
                );
                sessions.reset(slot.id);
                if (chain.isAuto && idx + 1 < chain.candidates.length) {
                  app.log.warn(
                    { from: targetModel.id, to: chain.candidates[idx + 1]?.id, reason: res.limitDetected.reason },
                    'limit detected, falling back to next model',
                  );
                  continue;
                }
                throw new BridgeHttpError(
                  429,
                  'rate_limit_error',
                  'provider_limit_reached',
                  res.limitDetected.reason ?? 'Provider limit reached',
                  lastRetryAfterSec,
                );
              }

              let finalText = res.text;
              let toolCalls = undefined;

              if (hasTools) {
                let parsed = parseToolCalls(finalText, allowedToolNames);
                if (parsed.toolCalls.length === 0 && parsed.hasMalformedAttempt) {
                  app.log.warn({ model: targetModel.id }, 'malformed tool call detected, retrying once');
                  const retryRes = await provider.sendPrompt(slot.page, TOOL_RETRY_INSTRUCTION, {
                    signal: hooks?.signal,
                  });
                  finalText = retryRes.text;
                  parsed = parseToolCalls(finalText, allowedToolNames);
                }
                if (parsed.toolCalls.length > 0) {
                  toolCalls = parsed.toolCalls;
                } else {
                  streamFilter?.flush();
                }
              }

              const assistantMsg: ChatMessage = {
                role: 'assistant',
                content: toolCalls ? null : finalText,
                ...(toolCalls ? { tool_calls: toolCalls } : {}),
              };
              sessions.recordTurn(slot.id, req.messages, assistantMsg, targetModel.id, req.tools);

              const promptTokens = estimateTokens(promptText);
              const completionTokens = estimateTokens(finalText);
              const updatedMetrics = stateStore.recordUsage(targetModel.id, {
                messages: 1,
                promptTokens,
                completionTokens,
                replays: reused ? 0 : 1,
                compactions: compacted ? 1 : 0,
              });

              if (
                config.QUOTA_WARN_MESSAGES > 0 &&
                updatedMetrics.messages >= Math.floor(config.QUOTA_WARN_MESSAGES * 0.8)
              ) {
                app.log.warn(
                  { model: targetModel.id, messages: updatedMetrics.messages, threshold: config.QUOTA_WARN_MESSAGES },
                  'approaching configured message quota threshold',
                );
              }

              return {
                modelUsed: targetModel.id,
                content: toolCalls ? null : finalText,
                toolCalls,
                finishReason: toolCalls ? ('tool_calls' as const) : ('stop' as const),
                compacted,
                session: reused ? ('reused' as const) : ('new' as const),
                promptTokens,
                completionTokens,
              };
            }

            throw new BridgeHttpError(
              429,
              'rate_limit_error',
              'all_models_exhausted',
              'All fallback models exhausted',
              lastRetryAfterSec,
            );
          } catch (err) {
            if (slot.page.isClosed()) {
              sessions.reset(slot.id);
              await browser.recreateTab(slot).catch(() => {});
            }
            throw err;
          } finally {
            browser.releaseTab(slot);
          }
        },
        hooks?.signal,
      );

      if (cacheKey) {
        responseCache.set(cacheKey, {
          expiresAt: Date.now() + config.RESPONSE_CACHE_TTL_SEC * 1000,
          result,
        });
      }

      return result;
    },
  });

  let shuttingDown = false;
  const killChromeTree = () => {
    if (!chromeChild || chromeChild.killed || !chromeChild.pid) return;
    if (process.platform === 'win32') {
      try {
        execFileSync('taskkill', ['/PID', String(chromeChild.pid), '/T', '/F'], { stdio: 'ignore' });
      } catch {
        chromeChild.kill();
      }
    } else {
      chromeChild.kill();
    }
  };

  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info({ signal }, 'shutting down');
    await app.close().catch(() => {});
    await browser.close().catch(() => {});
    killChromeTree();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGHUP', () => void shutdown('SIGHUP'));

  if (chromeChild) {
    chromeChild.on('exit', () => {
      void shutdown('CHROME_CLOSED');
    });
  }

  await app.listen({ host: config.HOST, port: config.PORT });
}

async function main() {
  loadDotEnv();
  const cmd = process.argv[2] ?? 'serve';
  const withChrome = process.argv.includes('--with-chrome');

  switch (cmd) {
    case 'serve':
      await runServe(withChrome);
      break;
    case 'launch-chrome':
      await runLaunchChrome(false);
      break;
    case 'login':
      await runLaunchChrome(true);
      break;
    case 'doctor':
      await runDoctor();
      break;
    default:
      console.error('Usage: browser-agent-bridge <serve|launch-chrome|login|doctor>');
      process.exit(1);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
