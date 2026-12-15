import * as tsproto from "./proto/api";

export function buildFetchOptions(method: string, options: any, bodyJson: string) {
  const fetchOptions = { ...{ method: method }, ...options };
  fetchOptions.headers = { ...options.headers };

  if (typeof XMLHttpRequest !== "undefined") {
    const descriptor = Object.getOwnPropertyDescriptor(XMLHttpRequest.prototype, "withCredentials");

    // in Cocos Creator, XMLHttpRequest.withCredentials is not writable, so make the fetch
    // polyfill avoid writing to it.
    if (!descriptor?.set) {
      fetchOptions.credentials = "cocos-ignore"; // string value is arbitrary, cannot be 'omit' or 'include
    }
  }

  //fetchOptions.headers["connect-protocol-version"] = "1";

  if (!Object.keys(fetchOptions.headers).includes("Accept")) {
    fetchOptions.headers["Accept"] = "application/proto";
  }

  if (!Object.keys(fetchOptions.headers).includes("Content-Type")) {
    fetchOptions.headers["Content-Type"] = "application/proto";
  }

  Object.keys(fetchOptions.headers).forEach((key: string) => {
    if (!fetchOptions.headers[key]) {
      delete fetchOptions.headers[key];
    }
  });

  if (bodyJson) {
    fetchOptions.body = bodyJson;
  }

  return fetchOptions;
}

export function safeJSONParse(raw: any): any {
  if (raw === null || raw === undefined) return { t: raw };

  let jsonStr: string;

  if (raw instanceof Uint8Array) {
    jsonStr = new TextDecoder().decode(raw);
  } else if (typeof raw === "string") {
    jsonStr = raw;
  } else {
    return typeof raw === "object" ? raw : { t: raw };
  }

  if (!jsonStr || jsonStr === "" || jsonStr === "[]") {
    return { t: jsonStr };
  }

  try {
    return JSON.parse(jsonStr);
  } catch (error) {
    try {
      const fixedJsonStr = jsonStr.replace(/\n/g, "\\n").replace(/\r/g, "\\r");
      return JSON.parse(fixedJsonStr);
    } catch (e) {
      console.error("JSON Parse failed completely:", { original: jsonStr, error: e });
      return { t: jsonStr };
    }
  }
}

const isEmpty = (data: any) => {
  return !data || data === null || data === undefined || data === "" || data === "[]";
};

export function decodeAttachments(data: any) {
  if (isEmpty(data)) return;
  // 91 is '[' (JSON Array) | 123 is '{' (JSON Object)
  const firstByte = data[0];
  const isJson = firstByte === 91 || firstByte === 123;

  if (isJson) {
    return safeJSONParse(data);
  }

  try {
    const buffer: ArrayBuffer = data;
    const uintBuffer: Uint8Array = new Uint8Array(buffer);
    const attachments = tsproto.MessageAttachmentList.decode(uintBuffer);
    return attachments;
  } catch (error) {
    return safeJSONParse(data);
  }
}

export const DEFAULT_HTTP_RATE_LIMIT_MS = 1100;
export const DEFAULT_MAX_RATE_LIMIT_RETRIES = 3;
export const DEFAULT_RETRY_JITTER_MS = 150;

const MAX_TIMER_DELAY_MS = 2147483647;

function createAbortError(signal?: AbortSignal): Error {
  const reason = (signal as { reason?: unknown } | undefined)?.reason;
  if (reason instanceof Error) {
    return reason;
  }
  const error = new Error("The request was aborted.");
  error.name = "AbortError";
  return error;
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
  const baseMs = Math.max(DEFAULT_HTTP_RATE_LIMIT_MS, minIntervalMs);
  const retryAfterMs = parseRetryAfterMs(retryAfterHeader, nowMs);
  if (retryAfterMs !== null) {
    return Math.min(MAX_TIMER_DELAY_MS, Math.max(baseMs, retryAfterMs));
  }
  const backoffMs = baseMs * Math.pow(2, Math.max(0, attempt));
  const jitter = jitterMs > 0 ? Math.floor(random() * (jitterMs + 1)) : 0;
  return Math.min(MAX_TIMER_DELAY_MS, backoffMs + jitter);
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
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

interface HttpQueuedJob {
  fn: () => Promise<any>;
  resolve: (value: any) => void;
  reject: (error: any) => void;
  signal?: AbortSignal;
  cleanupQueueAbort?: () => void;
}

export class HttpRateLimiter {
  private readonly minTimeMs: number;
  private readonly queue: HttpQueuedJob[] = [];
  private running = false;
  private lastHttpCompletedAt: number | null = null;

  constructor(minTimeMs = DEFAULT_HTTP_RATE_LIMIT_MS) {
    this.minTimeMs = minTimeMs >= 0 ? minTimeMs : DEFAULT_HTTP_RATE_LIMIT_MS;
  }

  getMinTime(): number {
    return this.minTimeMs;
  }

  recordHttpActivity(timestampMs = Date.now()): void {
    if (this.lastHttpCompletedAt === null || timestampMs > this.lastHttpCompletedAt) {
      this.lastHttpCompletedAt = timestampMs;
    }
  }

  schedule<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) {
      return Promise.reject(createAbortError(signal));
    }
    return new Promise<T>((resolve, reject) => {
      const job: HttpQueuedJob = { fn, resolve, reject, signal };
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

  private async waitForSlot(signal?: AbortSignal): Promise<void> {
    while (true) {
      if (signal?.aborted) {
        throw createAbortError(signal);
      }
      if (this.minTimeMs <= 0 || this.lastHttpCompletedAt === null) {
        return;
      }
      const wait = this.minTimeMs - (Date.now() - this.lastHttpCompletedAt);
      if (wait <= 0) {
        return;
      }
      await sleepWithSignal(wait, signal);
    }
  }

  private async run(): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;
    try {
      while (this.queue.length > 0) {
        const job = this.queue.shift()!;
        job.cleanupQueueAbort?.();
        try {
          await this.waitForSlot(job.signal);
        } catch (e) {
          job.reject(e);
          continue;
        }
        try {
          job.resolve(await job.fn());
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

export function fetchWithRateLimit(
  limiter: HttpRateLimiter,
  fullUrl: string,
  fetchOptions: RequestInit,
  timeoutMs: number,
  maxRetries = DEFAULT_MAX_RATE_LIMIT_RETRIES,
): Promise<Response> {
  const callerSignal = fetchOptions.signal ?? undefined;
  return limiter.schedule(async () => {
    for (let attempt = 0; ; attempt++) {
      if (callerSignal?.aborted) {
        throw createAbortError(callerSignal);
      }
      const controller = new AbortController();
      let timedOut = false;
      const onCallerAbort = () => controller.abort();
      callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
      const timer =
        timeoutMs > 0 && Number.isFinite(timeoutMs)
          ? setTimeout(() => {
              timedOut = true;
              controller.abort();
            }, timeoutMs)
          : undefined;

      let response: Response;
      try {
        response = await fetch(fullUrl, {
          ...fetchOptions,
          signal: controller.signal,
        });
      } catch (e) {
        if (timedOut) {
          throw new Error("Request timed out.");
        }
        if (callerSignal?.aborted) {
          throw createAbortError(callerSignal);
        }
        throw e;
      } finally {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
        callerSignal?.removeEventListener("abort", onCallerAbort);
      }

      if (response.status === 429 && attempt < maxRetries) {
        const retryAfter = response.headers?.get?.("retry-after");
        await Promise.resolve()
          .then(() => response.body?.cancel?.())
          .catch(() => undefined);
        limiter.recordHttpActivity();
        const delayMs = computeRateLimitDelayMs(
          attempt,
          limiter.getMinTime(),
          retryAfter,
        );
        await sleepWithSignal(delayMs, callerSignal);
        continue;
      }

      return response;
    }
  }, callerSignal);
}
