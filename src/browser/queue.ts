interface QueueTask<T> {
  run: () => Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
  signal?: AbortSignal;
}

export class ProviderQueue {
  private readonly queues = new Map<string, QueueTask<unknown>[]>();
  private readonly active = new Map<string, number>();

  constructor(private readonly concurrencyPerProvider = 1) {}

  enqueue<T>(provider: string, run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) {
      return Promise.reject(new Error('Request aborted before execution'));
    }

    return new Promise<T>((resolve, reject) => {
      const task: QueueTask<T> = { run, resolve, reject, signal };
      let q = this.queues.get(provider);
      if (!q) {
        q = [];
        this.queues.set(provider, q);
      }
      q.push(task as QueueTask<unknown>);

      if (signal) {
        const onAbort = () => {
          const idx = q!.indexOf(task as QueueTask<unknown>);
          if (idx >= 0) {
            q!.splice(idx, 1);
            reject(new Error('Request aborted while queued'));
          }
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }

      this.pump(provider);
    });
  }

  getStats(): Record<string, { active: number; queued: number }> {
    const out: Record<string, { active: number; queued: number }> = {};
    const keys = new Set([...this.queues.keys(), ...this.active.keys()]);
    for (const k of keys) {
      out[k] = {
        active: this.active.get(k) ?? 0,
        queued: this.queues.get(k)?.length ?? 0,
      };
    }
    return out;
  }

  private pump(provider: string): void {
    const running = this.active.get(provider) ?? 0;
    if (running >= this.concurrencyPerProvider) return;

    const q = this.queues.get(provider);
    const next = q?.shift();
    if (!next) return;

    if (next.signal?.aborted) {
      next.reject(new Error('Request aborted'));
      this.pump(provider);
      return;
    }

    this.active.set(provider, running + 1);
    next
      .run()
      .then((val) => next.resolve(val))
      .catch((err) => next.reject(err))
      .finally(() => {
        this.active.set(provider, Math.max(0, (this.active.get(provider) ?? 1) - 1));
        this.pump(provider);
      });
  }
}
