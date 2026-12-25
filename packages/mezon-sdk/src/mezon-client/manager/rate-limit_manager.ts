type AsyncFn<T> = () => Promise<T>;

export const DEFAULT_API_QUEUE_DELAY_MS = 1100;
export const DEFAULT_MAX_RATE_LIMIT_RETRIES = 3;
export const DEFAULT_RETRY_JITTER_MS = 150;

const MEZON_API_PREFIX = "/mezon.api.Mezon/";
const MAX_TIMER_DELAY_MS = 2147483647;
const MAX_SOCKET_GAP_WAITS = 3;
const ALWAYS_HOT_PATH_APIS = new Set([
  "SendChannelMessage",
  "GenerateMeetToken",
  "GetStreamPlayback",
  "GenerateCDNSignature",
]);

export interface ScheduleOptions {
  signal?: AbortSignal;
  syncWithSocket?: boolean;
}

export function createAbortError(signal?: AbortSignal): Error {
  const reason = (signal as { reason?: unknown } | undefined)?.reason;
  if (reason instanceof Error) {
    return reason;
  }
  const error = new Error("The operation was aborted.");
  error.name = "AbortError";
  return error;
}

export function isMezonApiHttpUrl(url: string): boolean {
  return url.includes(MEZON_API_PREFIX);
}

export function isAlwaysHotPathApi(urlPath: string): boolean {
  const idx = urlPath.indexOf(MEZON_API_PREFIX);
  if (idx === -1) {
    return false;
  }
  const rest = urlPath.slice(idx + MEZON_API_PREFIX.length);
  const queryIdx = rest.indexOf("?");
  const apiName = queryIdx === -1 ? rest : rest.slice(0, queryIdx);
  return ALWAYS_HOT_PATH_APIS.has(apiName);
}

export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  nowMs = Date.now(),
): number | null {
  if (!headerValue) {
    return null;
  }
  const trimmed = headerValue.trim();
  if (!trimmed) {
    return null;
  }
  if (/^[+-]?\d+(\.\d+)?$/.test(trimmed)) {
    if (trimmed[0] === "+" || trimmed[0] === "-") {
      return null;
    }
    const seconds = Number(trimmed);
    return Number.isFinite(seconds)
      ? Math.min(MAX_TIMER_DELAY_MS, Math.ceil(seconds * 1000))
      : null;
  }
  const parsedDate = Date.parse(trimmed);
  if (!Number.isNaN(parsedDate)) {
    return Math.min(MAX_TIMER_DELAY_MS, Math.max(0, parsedDate - nowMs));
  }
  return null;
}

export function computeRateLimitDelayMs(
  attempt: number,
  minIntervalMs: number,
  retryAfterHeader: string | null | undefined,
  jitterMs = DEFAULT_RETRY_JITTER_MS,
  random: () => number = Math.random,
  nowMs = Date.now(),
): number {
  const baseMs = Math.max(DEFAULT_API_QUEUE_DELAY_MS, minIntervalMs);
  const retryAfterMs = parseRetryAfterMs(retryAfterHeader, nowMs);
  if (retryAfterMs !== null) {
    return Math.min(MAX_TIMER_DELAY_MS, Math.max(baseMs, retryAfterMs));
  }
  const backoffMs = baseMs * Math.pow(2, Math.max(0, attempt));
  const jitter = jitterMs > 0 ? Math.floor(random() * (jitterMs + 1)) : 0;
  return Math.min(MAX_TIMER_DELAY_MS, backoffMs + jitter);
}

export function sleepWithSignal(
  ms: number,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError(signal));
  }
  if (!Number.isFinite(ms) || ms <= 0) {
    return Promise.resolve();
  }
  const delayMs = Math.min(MAX_TIMER_DELAY_MS, Math.ceil(ms));
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

interface QueuedJob {
  fn: AsyncFn<any>;
  resolve: (value: any) => void;
  reject: (error: any) => void;
  signal?: AbortSignal;
  syncWithSocket: boolean;
  cleanupQueueAbort?: () => void;
}

export class RateLimiter {
  private minTimeMs: number;
  private queue: QueuedJob[] = [];
  private running = false;
  private lastHttpCompletedAt: number | null = null;
  private lastSocketBackendAt: number | null = null;

  constructor(minTimeMs = DEFAULT_API_QUEUE_DELAY_MS) {
    this.minTimeMs = minTimeMs >= 0 ? minTimeMs : DEFAULT_API_QUEUE_DELAY_MS;
  }

  getMinTime(): number {
    return this.minTimeMs;
  }

  setMinTime(minTimeMs: number): void {
    if (Number.isFinite(minTimeMs) && minTimeMs >= 0) {
      this.minTimeMs = minTimeMs;
    }
  }

  recordHttpActivity(timestampMs = Date.now()): void {
    if (
      this.lastHttpCompletedAt === null ||
      timestampMs > this.lastHttpCompletedAt
    ) {
      this.lastHttpCompletedAt = timestampMs;
    }
  }

  recordSocketActivity(timestampMs = Date.now()): void {
    if (
      this.lastSocketBackendAt === null ||
      timestampMs > this.lastSocketBackendAt
    ) {
      this.lastSocketBackendAt = timestampMs;
    }
  }

  private socketGapDeadline(): number {
    return Date.now() + MAX_SOCKET_GAP_WAITS * this.minTimeMs;
  }

  async waitForSocketGap(signal?: AbortSignal): Promise<void> {
    const deadline = this.socketGapDeadline();
    while (true) {
      if (signal?.aborted) {
        throw createAbortError(signal);
      }
      if (
        this.minTimeMs <= 0 ||
        this.lastSocketBackendAt === null ||
        Date.now() >= deadline
      ) {
        return;
      }
      const wait = this.minTimeMs - (Date.now() - this.lastSocketBackendAt);
      if (wait <= 0) {
        return;
      }
      await sleepWithSignal(wait, signal);
    }
  }

  schedule<T>(fn: AsyncFn<T>, options?: ScheduleOptions): Promise<T> {
    const signal = options?.signal;
    if (signal?.aborted) {
      return Promise.reject(createAbortError(signal));
    }
    return new Promise<T>((resolve, reject) => {
      const job: QueuedJob = {
        fn,
        resolve,
        reject,
        signal,
        syncWithSocket: options?.syncWithSocket === true,
      };
      if (signal) {
        const onAbort = () => {
          const idx = this.queue.indexOf(job);
          if (idx !== -1) {
            this.queue.splice(idx, 1);
            reject(createAbortError(signal));
          }
        };
        signal.addEventListener("abort", onAbort, { once: true });
        job.cleanupQueueAbort = () => {
          signal.removeEventListener("abort", onAbort);
        };
      }
      this.queue.push(job);
      void this.run();
    });
  }

  private getAnchor(syncWithSocket: boolean): number | null {
    if (!syncWithSocket || this.lastSocketBackendAt === null) {
      return this.lastHttpCompletedAt;
    }
    if (this.lastHttpCompletedAt === null) {
      return this.lastSocketBackendAt;
    }
    return Math.max(this.lastHttpCompletedAt, this.lastSocketBackendAt);
  }

  private async waitForSlot(
    syncWithSocket: boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    const deadline = this.socketGapDeadline();
    while (true) {
      if (signal?.aborted) {
        throw createAbortError(signal);
      }
      const anchor = this.getAnchor(syncWithSocket && Date.now() < deadline);
      if (this.minTimeMs <= 0 || anchor === null) {
        return;
      }
      const wait = this.minTimeMs - (Date.now() - anchor);
      if (wait <= 0) {
        return;
      }
      await sleepWithSignal(wait, signal);
    }
  }

  private async run(): Promise<void> {
    if (this.running) return;
    this.running = true;

    try {
      while (this.queue.length > 0) {
        const job = this.queue.shift()!;
        job.cleanupQueueAbort?.();
        try {
          await this.waitForSlot(job.syncWithSocket, job.signal);
        } catch (e) {
          job.reject(e);
          continue;
        }
        try {
          const res = await job.fn();
          job.resolve(res);
        } catch (e) {
          job.reject(e);
        } finally {
          this.recordHttpActivity();
        }
      }
    } finally {
      this.running = false;
    }
  }
}
