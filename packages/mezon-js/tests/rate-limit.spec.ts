import type { TransportAdapter } from "mezon-js-protobuf";
import * as tsproto from "../../mezon-js-protobuf/rtapi/realtime";
import { MezonTransport } from "../transport";
import type { ApiSession } from "../types";

const session: ApiSession = {
  token: "bot-token",
  refresh_token: "refresh-token",
  api_url: "https://api.example.test",
  created: false,
};

function makeResponse(
  status: number,
  body: Uint8Array = new Uint8Array(),
  headers: Record<string, string> = {},
): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: String(status),
    headers: {
      get: (name: string) => {
        const target = name.toLowerCase();
        for (const key of Object.keys(headers)) {
          if (key.toLowerCase() === target) {
            return headers[key];
          }
        }
        return null;
      },
    },
    arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
    body: null,
  } as unknown as Response;
}

function makeAckBytes(messageId: string): Uint8Array {
  return tsproto.ChannelMessageAck.encode(
    tsproto.ChannelMessageAck.fromPartial({
      channel_id: "20",
      message_id: messageId,
    }),
  ).finish();
}

function attachFakeAdapter(transport: MezonTransport, replyDelayMs = 0) {
  const sent: Array<{ cid: number; api_name?: string; at: number }> = [];
  let onMessage: TransportAdapter["onMessage"] = null;
  const adapter: TransportAdapter = {
    isOpen: () => true,
    close: () => undefined,
    connect: () => undefined,
    send: (raw: unknown) => {
      const msg = raw as { cid: number; api_request_event?: { api_name: string } };
      sent.push({ cid: msg.cid, api_name: msg.api_request_event?.api_name, at: Date.now() });
      const respond = () => onMessage?.(msg.cid, 0, new Uint8Array());
      if (replyDelayMs > 0) {
        setTimeout(respond, replyDelayMs);
      } else {
        Promise.resolve().then(respond);
      }
    },
    get onMessage() {
      return onMessage;
    },
    set onMessage(handler) {
      onMessage = handler;
    },
    onClose: null,
    onError: null,
    onOpen: null,
  };
  transport.setTransportAdapter(adapter);
  transport.connect("sid", "127.0.0.1:7350", false, false, {
    onOpen: () => undefined,
    onClose: () => undefined,
    onError: () => undefined,
    onMessage: () => undefined,
  });
  return { sent };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i++) {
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

describe("MezonTransport HTTP pacing and 429 retry", () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(1_700_000_000_000);
    jest.spyOn(Math, "random").mockReturnValue(0);
  });

  afterEach(() => {
    global.fetch = originalFetch;
    jest.clearAllTimers();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it("retries HTTP 429 honoring Retry-After and exponential backoff up to 3 times", async () => {
    const timestamps: number[] = [];
    let attempt = 0;
    global.fetch = jest.fn(async () => {
      timestamps.push(Date.now());
      attempt++;
      if (attempt === 1) {
        return makeResponse(429, new Uint8Array(), { "Retry-After": "2" });
      }
      if (attempt === 2) {
        return makeResponse(429);
      }
      return makeResponse(200, makeAckBytes("12345"));
    }) as unknown as typeof fetch;

    const transport = new MezonTransport("key", 5000, "https://gw.example.test");
    const promise = transport.sendChannelMessageApi(session, "1", "20", 2, true, { t: "hi" });
    await flushMicrotasks();
    expect(timestamps).toHaveLength(1);

    await advanceTimersAsync(1999);
    expect(timestamps).toHaveLength(1);
    await advanceTimersAsync(1);
    expect(timestamps).toHaveLength(2);

    await advanceTimersAsync(2199);
    expect(timestamps).toHaveLength(2);
    await advanceTimersAsync(1);
    expect(timestamps).toHaveLength(3);

    const ack = await promise;
    expect(ack.message_id).toBe("12345");
  });

  it("stops after 3 retries (4 total attempts) and never retries 400, 401, 403, or 500", async () => {
    const fetchMock = jest.fn(async () => makeResponse(429));
    global.fetch = fetchMock as unknown as typeof fetch;

    const transport = new MezonTransport("key", 5000, "https://gw.example.test");
    const exhausted = transport.sendChannelMessageApi(session, "1", "20", 2, true, "x");
    const caught = exhausted.catch((err) => err);
    await advanceTimersAsync(20_000);
    const err429 = (await caught) as Response;
    expect(err429.status).toBe(429);
    expect(fetchMock).toHaveBeenCalledTimes(4);

    for (const status of [400, 401, 403, 500]) {
      const t = new MezonTransport("key", 5000, "https://gw.example.test");
      const mock = jest.fn(async () => makeResponse(status));
      global.fetch = mock as unknown as typeof fetch;
      await expect(t.sendChannelMessageApi(session, "1", "20", 2, true, "x")).rejects.toMatchObject({
        status,
      });
      expect(mock).toHaveBeenCalledTimes(1);
    }
  });

  it("paces HTTP after cold-path socket calls without delaying socket-to-socket or hot-path calls", async () => {
    const transport = new MezonTransport("key", 5000, "https://gw.example.test");
    const { sent } = attachFakeAdapter(transport, 0);
    const fetchTimes: number[] = [];
    global.fetch = jest.fn(async () => {
      fetchTimes.push(Date.now());
      return makeResponse(200, makeAckBytes("1"));
    }) as unknown as typeof fetch;

    const s1 = transport.send({ urlPath: "/mezon.api.Mezon/SendChannelMessage", fetchOptions: { body: new Uint8Array() } });
    const s2 = transport.send({ urlPath: "/mezon.api.Mezon/GenerateMeetToken", fetchOptions: { body: new Uint8Array() } });
    await Promise.all([s1, s2]);
    expect(sent[1].at - sent[0].at).toBe(0);

    await transport.sendChannelMessageApi(session, "1", "20", 2, true, "after-hot");
    expect(fetchTimes).toEqual([1_700_000_000_000]);

    await advanceTimersAsync(2000);

    const c1 = transport.send({ urlPath: "/mezon.api.Mezon/CreateChannelDesc", fetchOptions: { body: new Uint8Array() } });
    const c2 = transport.send({ urlPath: "/mezon.api.Mezon/ListChannelVoiceUsers", fetchOptions: { body: new Uint8Array() } });
    await Promise.all([c1, c2]);
    expect(sent[3].at - sent[2].at).toBe(0);

    const afterColdAt = Date.now();
    const httpPromise = transport.sendChannelMessageApi(session, "1", "20", 2, true, "after-cold");
    await flushMicrotasks();
    expect(fetchTimes).toHaveLength(1);

    await advanceTimersAsync(1099);
    expect(fetchTimes).toHaveLength(1);
    await advanceTimersAsync(1);
    await httpPromise;
    expect(fetchTimes[1] - afterColdAt).toBe(1100);
  });

  it("isolates HTTP limiters across transport instances and honors AbortSignal", async () => {
    const fetchTimes: number[] = [];
    global.fetch = jest.fn(async () => {
      fetchTimes.push(Date.now());
      return makeResponse(200, makeAckBytes("1"));
    }) as unknown as typeof fetch;

    const t1 = new MezonTransport("key", 5000, "https://gw.example.test");
    const t2 = new MezonTransport("key", 5000, "https://gw.example.test");

    await Promise.all([
      t1.sendChannelMessageApi(session, "1", "20", 2, true, "a"),
      t2.sendChannelMessageApi(session, "1", "20", 2, true, "b"),
    ]);
    expect(fetchTimes).toEqual([1_700_000_000_000, 1_700_000_000_000]);

    const abortController = new AbortController();
    const queued = t1.sendChannelMessageApi(
      session,
      "1",
      "20",
      2,
      true,
      "c",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { signal: abortController.signal },
    );
    await flushMicrotasks();
    abortController.abort();
    await expect(queued).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchTimes).toHaveLength(2);
  });
});
