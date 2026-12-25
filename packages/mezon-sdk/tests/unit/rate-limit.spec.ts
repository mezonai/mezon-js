import { DEFAULT_API_QUEUE_DELAY_MS, MezonApi, setApiQueueDelay } from "../../src/api";
import * as tsproto from "../../src/api/api";
import {
  RateLimiter,
  computeRateLimitDelayMs,
  isAlwaysHotPathApi,
  isMezonApiHttpUrl,
  parseRetryAfterMs,
} from "../../src/mezon-client/manager/rate-limit_manager";

interface MezonApiInternals {
  rateLimitFetch(fullUrl: string, fetchOptions: RequestInit): Promise<Response>;
  invokeMezonApi<T>(urlPath: string, encodedBody: Uint8Array): Promise<T>;
  handleResponse<T>(response: Response): Promise<T>;
}

function makeResponse(
  status: number,
  options?: {
    headers?: Record<string, string>;
    json?: unknown;
    bytes?: Uint8Array;
    statusText?: string;
    onCancel?: () => void;
  },
): Response {
  const headers = options?.headers ?? {};
  const bytes = options?.bytes ?? new Uint8Array();
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: options?.statusText ?? String(status),
    headers: {
      get: (name: string) => {
        const lower = name.toLowerCase();
        for (const key of Object.keys(headers)) {
          if (key.toLowerCase() === lower) {
            return headers[key];
          }
        }
        return null;
      },
    },
    body: options?.onCancel
      ? {
          cancel: async () => {
            options.onCancel?.();
          },
        }
      : null,
    json: async () => options?.json ?? {},
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  } as unknown as Response;
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i++) {
    await Promise.resolve();
  }
}

async function advanceTimersAsync(ms: number): Promise<void> {
  await flushMicrotasks();
  let remaining = ms;
  while (remaining > 0) {
    const step = Math.min(remaining, 100);
    jest.advanceTimersByTime(step);
    await flushMicrotasks();
    remaining -= step;
  }
}

describe("mezon-sdk rate-limit helpers and MezonApi HTTP pacing/retry", () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(1_700_000_000_000);
    jest.spyOn(Math, "random").mockReturnValue(0);
    setApiQueueDelay(DEFAULT_API_QUEUE_DELAY_MS);
  });

  afterEach(() => {
    global.fetch = originalFetch;
    setApiQueueDelay(DEFAULT_API_QUEUE_DELAY_MS);
    jest.clearAllTimers();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it("uses 1100 ms default delay and parses Retry-After and backoff accurately", () => {
    const now = 1_700_000_000_000;
    expect(DEFAULT_API_QUEUE_DELAY_MS).toBe(1100);
    expect(isMezonApiHttpUrl("https://api.example.test/mezon.api.Mezon/SendSystemMessage")).toBe(true);
    expect(isMezonApiHttpUrl("https://gw.example.test/v2/apps/authenticate/token")).toBe(false);

    expect(isAlwaysHotPathApi("/mezon.api.Mezon/SendChannelMessage")).toBe(true);
    expect(isAlwaysHotPathApi("/mezon.api.Mezon/GenerateMeetToken?x=1")).toBe(true);
    expect(isAlwaysHotPathApi("/mezon.api.Mezon/GetStreamPlayback")).toBe(true);
    expect(isAlwaysHotPathApi("/mezon.api.Mezon/GenerateCDNSignature")).toBe(true);
    expect(isAlwaysHotPathApi("/mezon.api.Mezon/ListChannelVoiceUsers")).toBe(false);
    expect(isAlwaysHotPathApi("/mezon.api.Mezon/CreateChannelDesc")).toBe(false);
    expect(isAlwaysHotPathApi("/v2/apps/authenticate/token")).toBe(false);

    expect(parseRetryAfterMs(null, now)).toBeNull();
    expect(parseRetryAfterMs("", now)).toBeNull();
    expect(parseRetryAfterMs("invalid", now)).toBeNull();
    expect(parseRetryAfterMs("-2", now)).toBeNull();
    expect(parseRetryAfterMs("2", now)).toBe(2000);
    expect(parseRetryAfterMs("1.25", now)).toBe(1250);
    expect(parseRetryAfterMs(new Date(now + 3500).toUTCString(), now)).toBe(3000);
    expect(parseRetryAfterMs(new Date(now - 5000).toUTCString(), now)).toBe(0);

    expect(computeRateLimitDelayMs(0, 1100, "0", 150, () => 0.9, now)).toBe(1100);
    expect(computeRateLimitDelayMs(0, 1100, "1", 150, () => 0.9, now)).toBe(1100);
    expect(computeRateLimitDelayMs(0, 1100, "3", 150, () => 0.9, now)).toBe(3000);
    expect(computeRateLimitDelayMs(0, 1600, "1", 150, () => 0.9, now)).toBe(1600);
    expect(computeRateLimitDelayMs(0, 0, null, 150, () => 0, now)).toBe(1100);
    expect(computeRateLimitDelayMs(0, 1100, null, 150, () => 0.9999, now)).toBe(1250);
    expect(computeRateLimitDelayMs(1, 1100, null, 150, () => 0, now)).toBe(2200);
    expect(computeRateLimitDelayMs(2, 1100, null, 150, () => 0, now)).toBe(4400);
  });

  it("isolates rate limiters per MezonApi instance and per setQueueDelay", async () => {
    const startTimes: Array<{ id: string; at: number }> = [];
    global.fetch = jest.fn(async (url: string | URL) => {
      startTimes.push({ id: String(url), at: Date.now() });
      return makeResponse(200, { json: {} });
    }) as unknown as typeof fetch;

    const apiA = new MezonApi("k1", "https://api.example.test", 5000);
    const apiB = new MezonApi("k2", "https://api.example.test", 5000);
    apiA.setQueueDelay(2500);

    const a = apiA as unknown as MezonApiInternals;
    const b = apiB as unknown as MezonApiInternals;

    await Promise.all([
      a.rateLimitFetch("https://api.example.test/mezon.api.Mezon/A1", { method: "POST" }),
      b.rateLimitFetch("https://api.example.test/mezon.api.Mezon/B1", { method: "POST" }),
    ]);
    expect(startTimes).toEqual([
      { id: "https://api.example.test/mezon.api.Mezon/A1", at: 1_700_000_000_000 },
      { id: "https://api.example.test/mezon.api.Mezon/B1", at: 1_700_000_000_000 },
    ]);

    const pA2 = a.rateLimitFetch("https://api.example.test/mezon.api.Mezon/A2", { method: "POST" });
    const pB2 = b.rateLimitFetch("https://api.example.test/mezon.api.Mezon/B2", { method: "POST" });
    await advanceTimersAsync(1100);
    await pB2;
    expect(startTimes.map((s) => s.at)).toEqual([
      1_700_000_000_000,
      1_700_000_000_000,
      1_700_000_001_100,
    ]);

    await advanceTimersAsync(1400);
    await pA2;
    expect(startTimes[3].at).toBe(1_700_000_002_500);

    setApiQueueDelay(50);
    const apiC = new MezonApi("k3", "https://api.example.test", 5000);
    const c = apiC as unknown as MezonApiInternals;
    await c.rateLimitFetch("https://api.example.test/mezon.api.Mezon/C1", { method: "POST" });
    const c1At = Date.now();
    const pC2 = c.rateLimitFetch("https://api.example.test/mezon.api.Mezon/C2", { method: "POST" });
    await advanceTimersAsync(50);
    await pC2;
    expect(startTimes[startTimes.length - 1].at - c1At).toBe(50);
  });

  it("stamps HTTP completion timestamp after fetch finishes rather than at start", async () => {
    const starts: number[] = [];
    let call = 0;
    global.fetch = jest.fn(() => {
      starts.push(Date.now());
      call++;
      if (call !== 1) {
        return Promise.resolve(makeResponse(200));
      }
      return new Promise<Response>((resolve) => {
        setTimeout(() => resolve(makeResponse(200)), 400);
      });
    }) as unknown as typeof fetch;

    const api = new MezonApi("k", "https://api.example.test", 5000);
    const internals = api as unknown as MezonApiInternals;

    const p1 = internals.rateLimitFetch("https://api.example.test/mezon.api.Mezon/One", { method: "POST" });
    const p2 = internals.rateLimitFetch("https://api.example.test/mezon.api.Mezon/Two", { method: "POST" });

    await advanceTimersAsync(400);
    await p1;
    expect(starts).toEqual([1_700_000_000_000]);

    await advanceTimersAsync(1099);
    expect(starts).toHaveLength(1);
    await advanceTimersAsync(1);
    await p2;
    expect(starts).toEqual([1_700_000_000_000, 1_700_000_001_500]);
  });

  it("paces mezon-api HTTP after cold-path socket calls without delaying hot-path, socket-to-socket, or non-mezon-api HTTP", async () => {
    const socketStarts: Array<{ urlPath: string; at: number }> = [];
    const fetchStarts: Array<{ url: string; at: number }> = [];
    const pendingSocketReplies: Array<() => void> = [];

    const api = new MezonApi("k", "https://gw.example.test", 5000);
    api.setTransport({
      isOpen: () => true,
      send: (data: { urlPath: string }) => {
        socketStarts.push({ urlPath: data.urlPath, at: Date.now() });
        if (data.urlPath === "/mezon.api.Mezon/SlowCold") {
          return new Promise((resolve) => {
            pendingSocketReplies.push(() => resolve({ code: 0, message: new Uint8Array() }));
          });
        }
        return Promise.resolve({ code: 0, message: new Uint8Array() });
      },
    });
    const internals = api as unknown as MezonApiInternals;

    global.fetch = jest.fn(async (url: string | URL) => {
      fetchStarts.push({ url: String(url), at: Date.now() });
      return makeResponse(200, {
        bytes: tsproto.Session.encode(tsproto.Session.fromPartial({ token: "t" })).finish(),
        json: { ok: true },
      });
    }) as unknown as typeof fetch;

    await internals.invokeMezonApi("/mezon.api.Mezon/SendChannelMessage", new Uint8Array());
    await internals.invokeMezonApi("/mezon.api.Mezon/GenerateMeetToken", new Uint8Array());
    await internals.invokeMezonApi("/mezon.api.Mezon/GetStreamPlayback", new Uint8Array());
    await internals.invokeMezonApi("/mezon.api.Mezon/GenerateCDNSignature", new Uint8Array());
    await internals.rateLimitFetch("https://api.example.test/mezon.api.Mezon/AfterHot", { method: "POST" });
    expect(fetchStarts[0].at).toBe(1_700_000_000_000);

    await advanceTimersAsync(2000);

    await Promise.all([
      api.createChannelDesc("tok", { clan_id: "1" }),
      internals.invokeMezonApi("/mezon.api.Mezon/ListChannelVoiceUsers", new Uint8Array()),
    ]);
    const coldPair = socketStarts.slice(-2);
    expect(coldPair[1].at - coldPair[0].at).toBe(0);

    const coldDoneAt = Date.now();
    const httpAfterCold = internals.rateLimitFetch("https://api.example.test/mezon.api.Mezon/AfterCold", {
      method: "POST",
    });
    await flushMicrotasks();
    expect(fetchStarts).toHaveLength(1);

    await advanceTimersAsync(1099);
    expect(fetchStarts).toHaveLength(1);
    await advanceTimersAsync(1);
    await httpAfterCold;
    expect(fetchStarts[1].at - coldDoneAt).toBe(1100);

    await advanceTimersAsync(2000);
    await internals.invokeMezonApi("/mezon.api.Mezon/ListChannelVoiceUsers", new Uint8Array());
    const authAt = Date.now();
    await api.mezonAuthenticate("user", "pass", { appid: "1" } as any);
    expect(fetchStarts[2].at).toBe(authAt);

    await advanceTimersAsync(2000);
    const slowColdPromise = internals.invokeMezonApi("/mezon.api.Mezon/SlowCold", new Uint8Array());
    await flushMicrotasks();
    const waitStart = Date.now();
    const httpDuringSlowCold = internals.rateLimitFetch(
      "https://api.example.test/mezon.api.Mezon/AfterSlowCold",
      { method: "POST" },
    );
    await advanceTimersAsync(300);
    pendingSocketReplies.shift()?.();
    await slowColdPromise;
    await advanceTimersAsync(1099);
    expect(fetchStarts).toHaveLength(3);
    await advanceTimersAsync(1);
    await httpDuringSlowCold;
    expect(fetchStarts[3].at - waitStart).toBe(1400);
  });

  it("retries HTTP 429 inside the FIFO gate with Retry-After, backoff, body cancel, and socket gap extension", async () => {
    const callTimes: Array<{ url: string; at: number }> = [];
    let cancelledCount = 0;
    let attempt = 0;
    const api = new MezonApi("k", "https://api.example.test", 5000);
    api.setTransport({
      isOpen: () => true,
      send: async () => ({ code: 0, message: new Uint8Array() }),
    });
    const internals = api as unknown as MezonApiInternals;

    global.fetch = jest.fn(async (url: string | URL) => {
      const urlStr = String(url);
      callTimes.push({ url: urlStr, at: Date.now() });
      if (urlStr.endsWith("/First")) {
        attempt++;
        if (attempt === 1) {
          return makeResponse(429, {
            headers: { "Retry-After": "2" },
            onCancel: () => cancelledCount++,
          });
        }
        if (attempt === 2) {
          return makeResponse(429, {
            headers: { "Retry-After": new Date(Date.now() + 2000).toUTCString() },
            onCancel: () => cancelledCount++,
          });
        }
        if (attempt === 3) {
          return makeResponse(429, { onCancel: () => cancelledCount++ });
        }
      }
      return makeResponse(200, { json: { ok: true } });
    }) as unknown as typeof fetch;

    const p1 = internals.rateLimitFetch("https://api.example.test/mezon.api.Mezon/First", { method: "POST" });
    const p2 = internals.rateLimitFetch("https://api.example.test/mezon.api.Mezon/Second", { method: "POST" });
    await flushMicrotasks();
    expect(callTimes).toEqual([{ url: "https://api.example.test/mezon.api.Mezon/First", at: 1_700_000_000_000 }]);

    await advanceTimersAsync(2000);
    expect(callTimes).toHaveLength(2);
    expect(callTimes[1].url).toContain("/First");

    await advanceTimersAsync(1500);
    await api.createChannelDesc("tok", { clan_id: "1" });
    await advanceTimersAsync(500);
    expect(callTimes).toHaveLength(2);
    await advanceTimersAsync(600);
    expect(callTimes).toHaveLength(3);
    expect(callTimes[2].at).toBe(1_700_000_004_600);

    await advanceTimersAsync(4399);
    expect(callTimes).toHaveLength(3);
    await advanceTimersAsync(1);
    const res1 = await p1;
    expect(res1.status).toBe(200);
    expect(cancelledCount).toBe(3);
    expect(callTimes).toHaveLength(4);
    expect(callTimes[3].at).toBe(1_700_000_009_000);

    await advanceTimersAsync(1099);
    expect(callTimes).toHaveLength(4);
    await advanceTimersAsync(1);
    await p2;
    expect(callTimes[4]).toEqual({
      url: "https://api.example.test/mezon.api.Mezon/Second",
      at: 1_700_000_010_100,
    });
  });

  it("waits at most three gaps for a quiet socket, before the first try and before a retry", async () => {
    const start = Date.now();
    const calledAfter: number[] = [];
    global.fetch = jest.fn(async () => {
      calledAfter.push(Date.now() - start);
      return makeResponse(calledAfter.length === 1 ? 429 : 200, { json: {} });
    }) as unknown as typeof fetch;
    const api = new MezonApi("k", "https://api.example.test", 5000);
    api.setTransport({
      isOpen: () => true,
      send: async () => ({ code: 0, message: new Uint8Array() }),
    });
    const internals = api as unknown as MezonApiInternals;
    const calls = setInterval(() => {
      void api.createChannelDesc("tok", { clan_id: "1" });
    }, 500);
    await advanceTimersAsync(500);

    const answer = internals.rateLimitFetch(
      "https://api.example.test/mezon.api.Mezon/SendChannelMessage",
      { method: "POST" },
    );
    await advanceTimersAsync(12000);
    clearInterval(calls);

    expect(calledAfter).toHaveLength(2);
    expect(calledAfter[0]).toBeGreaterThanOrEqual(500 + 3300);
    expect(calledAfter[0]).toBeLessThanOrEqual(500 + 3300 + 1100);
    expect(calledAfter[1] - calledAfter[0]).toBeLessThanOrEqual(
      1100 + 3300 + 1100,
    );
    expect((await answer).status).toBe(200);
  });

  it("exhausts 429 after 3 retries, attaches status on handleResponse, skips non-429, and never retries getHealthyEndpoint", async () => {
    const api = new MezonApi("k", "https://api.example.test", 1000);
    const internals = api as unknown as MezonApiInternals;

    const mock429 = jest.fn(async () => makeResponse(429, { statusText: "Too Many Requests" }));
    global.fetch = mock429 as unknown as typeof fetch;
    const p429 = internals.rateLimitFetch("https://api.example.test/mezon.api.Mezon/X", { method: "POST" });
    await advanceTimersAsync(20_000);
    const res429 = await p429;
    expect(res429.status).toBe(429);
    expect(mock429).toHaveBeenCalledTimes(4);
    await expect(internals.handleResponse(res429)).rejects.toMatchObject({
      message: "Request failed with status 429 Too Many Requests",
      status: 429,
    });

    for (const status of [400, 401, 403, 500]) {
      const fresh = new MezonApi("k", "https://api.example.test", 1000);
      const mock = jest.fn(async () => makeResponse(status));
      global.fetch = mock as unknown as typeof fetch;
      const res = await (fresh as unknown as MezonApiInternals).rateLimitFetch(
        "https://api.example.test/mezon.api.Mezon/X",
        { method: "POST" },
      );
      expect(res.status).toBe(status);
      expect(mock).toHaveBeenCalledTimes(1);
    }

    const healthyMock = jest.fn(async () => makeResponse(429));
    global.fetch = healthyMock as unknown as typeof fetch;
    const healthy = await api.getHealthyEndpoint("cred");
    expect(healthy).toEqual({ status: 429, payload: null });
    expect(healthyMock).toHaveBeenCalledTimes(1);

    const timeoutApi = new MezonApi("k", "https://api.example.test", 250);
    const timeoutMock = jest.fn((_url: string, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const err = new Error("aborted");
          err.name = "AbortError";
          reject(err);
        });
      });
    });
    global.fetch = timeoutMock as unknown as typeof fetch;
    const timeoutPromise = (timeoutApi as unknown as MezonApiInternals).rateLimitFetch(
      "https://api.example.test/mezon.api.Mezon/Timeout",
      { method: "POST" },
    );
    const caughtTimeout = timeoutPromise.catch((e) => e);
    await advanceTimersAsync(250);
    expect(((await caughtTimeout) as Error).message).toBe("Request timed out.");
    expect(timeoutMock).toHaveBeenCalledTimes(1);
  });

  it("aborts queued and sleeping backoff jobs cleanly without blocking subsequent jobs", async () => {
    const api = new MezonApi("k", "https://api.example.test", 5000);
    const internals = api as unknown as MezonApiInternals;
    const calls: string[] = [];
    global.fetch = jest.fn(async (url: string | URL) => {
      const s = String(url);
      calls.push(s);
      if (s.endsWith("/Backoff")) {
        return makeResponse(429, { headers: { "Retry-After": "5" } });
      }
      return makeResponse(200);
    }) as unknown as typeof fetch;

    const ac1 = new AbortController();
    const acQueued = new AbortController();
    const p1 = internals.rateLimitFetch("https://api.example.test/mezon.api.Mezon/Backoff", {
      method: "POST",
      signal: ac1.signal,
    });
    const pQueued = internals.rateLimitFetch("https://api.example.test/mezon.api.Mezon/Queued", {
      method: "POST",
      signal: acQueued.signal,
    });
    const pAfter = internals.rateLimitFetch("https://api.example.test/mezon.api.Mezon/After", {
      method: "POST",
    });

    await flushMicrotasks();
    acQueued.abort();
    await expect(pQueued).rejects.toMatchObject({ name: "AbortError" });

    ac1.abort();
    await expect(p1).rejects.toMatchObject({ name: "AbortError" });

    await advanceTimersAsync(1100);
    await pAfter;
    expect(calls).toEqual([
      "https://api.example.test/mezon.api.Mezon/Backoff",
      "https://api.example.test/mezon.api.Mezon/After",
    ]);

    const limiter = new RateLimiter(100);
    const acSleep = new AbortController();
    await limiter.schedule(async () => "first");
    const sleeping = limiter.schedule(async () => "never", { signal: acSleep.signal });
    acSleep.abort();
    await expect(sleeping).rejects.toMatchObject({ name: "AbortError" });
  });
});
