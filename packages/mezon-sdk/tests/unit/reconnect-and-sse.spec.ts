import http from "node:http";
import * as tsproto from "../../src/api/api";
import { setApiQueueDelay } from "../../src/api";
import { SSEEvents } from "../../src/constants";
import { MezonClientCore } from "../../src/mezon-client/client/MezonClientCore";
import { EventSourceManager } from "../../src/mezon-client/manager/sse_manager";
import { Session } from "../../src/session";

jest.mock("../../src/sqlite/MessageDatabase", () => ({
  MessageDatabase: class {
    saveMessage() {}
  },
}));

jest.mock("../../src/mezon-client/utils/AsyncThrottleQueue", () => ({
  AsyncThrottleQueue: class {
    enqueue<T>(task: () => Promise<T>): Promise<T> {
      return task();
    }
  },
}));

async function advanceTimers(totalMs: number, stepMs = 5000): Promise<void> {
  let remaining = totalMs;
  while (remaining > 0) {
    const chunk = Math.min(stepMs, remaining);
    jest.advanceTimersByTime(chunk);
    for (let i = 0; i < 10; i++) {
      await Promise.resolve();
    }
    remaining -= chunk;
  }
}

function makeJwt(expSec: number): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ tid: "t1", uid: 1, usn: "bot", exp: expSec })).toString("base64url");
  return `${header}.${payload}.sig`;
}

function makeProtoSessionResponse(expSec: number): Response {
  const encoded = tsproto.Session.encode(
    tsproto.Session.fromPartial({
      token: makeJwt(expSec),
      refresh_token: makeJwt(expSec + 7200),
      user_id: "123456",
      api_url: "https://dev-mezon.nccsoft.vn:7350",
      ws_url: "dev-mezon-sock.nccsoft.vn:4433",
      tcp_url: "dev-mezon-sock.nccsoft.vn:4433",
    }),
  ).finish();
  return {
    ok: true,
    status: 200,
    statusText: "OK",
    headers: new Headers({ "content-type": "application/x-protobuf" }),
    arrayBuffer: () =>
      Promise.resolve(
        encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength),
      ),
  } as Response;
}

function createClientWithExpiredSession(agentEventUrl = "http://127.0.0.1:1"): MezonClientCore {
  const client = new MezonClientCore({
    botId: "123456",
    token: "secret_bot_token_1234",
    host: "dev-mezon.nccsoft.vn",
    port: "8088",
    useSSL: true,
    timeout: 500,
    agentEventUrl,
  });
  const expiredAt = Math.floor(Date.now() / 1000) - 60;
  const session = new Session({
    token: makeJwt(expiredAt),
    refresh_token: makeJwt(expiredAt + 7200),
    user_id: "123456",
    api_url: "https://dev-mezon.nccsoft.vn:7350",
    ws_url: "dev-mezon-sock.nccsoft.vn:4433",
    tcp_url: "dev-mezon-sock.nccsoft.vn:4433",
  });
  client.initManager("https://dev-mezon.nccsoft.vn:7350", session);
  return client;
}

describe("MezonClientCore and SocketManager reconnect lifecycle", () => {
  const originalFetch = global.fetch;

  beforeAll(() => {
    setApiQueueDelay(1);
  });

  beforeEach(() => {
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    global.fetch = originalFetch;
    jest.clearAllTimers();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it("keeps retrying reconnect across a long gateway outage with an expired JWT and recovers without killing SSE", async () => {
    jest.useFakeTimers();
    const client = createClientWithExpiredSession();
    const internals = client as unknown as {
      socketManager: {
        ondisconnect: (e: { reason: string }) => void;
        connect: (session: Session) => Promise<Session>;
        connectSocket: (token: string) => Promise<void>;
        joinDmClanChat: () => Promise<void>;
        isOpen: () => boolean;
        isHardDisconnect?: boolean;
        ensureClanObjects: (clans: Array<{ clan_id: string; clan_name: string }>, token: string) => void;
      };
      channelManager: { initAllDmChannels: (token: string) => Promise<void> };
    };
    internals.socketManager.ensureClanObjects(
      [{ clan_id: "2060322646574239744", clan_name: "TestClan" }],
      "expired",
    );

    let socketOpen = false;
    jest.spyOn(internals.socketManager, "isOpen").mockImplementation(() => socketOpen);
    const connectSpy = jest.spyOn(internals.socketManager, "connect").mockImplementation((s) => {
      socketOpen = true;
      return Promise.resolve(s);
    });
    jest.spyOn(internals.socketManager, "connectSocket").mockResolvedValue(undefined);
    jest.spyOn(internals.socketManager, "joinDmClanChat").mockResolvedValue(undefined);
    jest.spyOn(internals.channelManager, "initAllDmChannels").mockResolvedValue(undefined);
    const sseCloseSpy = jest.spyOn(client.agentManager, "close");

    let gatewayUp = false;
    global.fetch = jest.fn(() => {
      if (!gatewayUp) {
        return Promise.reject(new Error("ECONNREFUSED"));
      }
      return Promise.resolve(makeProtoSessionResponse(Math.floor(Date.now() / 1000) + 3600));
    }) as unknown as typeof fetch;

    internals.socketManager.ondisconnect({ reason: "outage" });
    await advanceTimers(15 * 60 * 1000);

    expect(internals.socketManager.isHardDisconnect).not.toBe(true);
    expect(sseCloseSpy).not.toHaveBeenCalled();
    expect(client.clans.get("2060322646574239744")).toBeDefined();

    gatewayUp = true;
    await advanceTimers(65 * 1000);

    expect(connectSpy).toHaveBeenCalledTimes(1);
    expect(internals.socketManager.isOpen()).toBe(true);
    client.closeSocket();
  });

  it("runs only a single reconnect loop when onerror fires during retries and cancels timer on closeSocket", async () => {
    jest.useFakeTimers();
    const client = createClientWithExpiredSession();
    const internals = client as unknown as {
      socketManager: {
        ondisconnect: (e: { reason: string }) => void;
        onerror: (e: { message: string }) => Promise<void>;
      };
    };

    let attempts = 0;
    jest.spyOn(client, "handleReconnectSocket").mockImplementation(async () => {
      attempts++;
      await internals.socketManager.onerror({ message: "ECONNREFUSED" });
      throw new Error("ECONNREFUSED");
    });

    internals.socketManager.ondisconnect({ reason: "drop" });
    await internals.socketManager.onerror({ message: "ECONNREFUSED" });
    await advanceTimers(100 * 1000);

    expect(attempts).toBeLessThanOrEqual(5);

    const attemptsBeforeClose = attempts;
    client.closeSocket();
    await advanceTimers(180 * 1000);

    expect(attempts).toBe(attemptsBeforeClose);
  });

  it("closes the old agentManager and reconnects SSE when initManager runs after connectMezonAgentSSE", () => {
    const client = createClientWithExpiredSession();
    const firstManager = client.agentManager;
    jest.spyOn(firstManager, "connect").mockImplementation(() => undefined);
    const firstCloseSpy = jest.spyOn(firstManager, "close");

    client.connectMezonAgentSSE();

    const connectProtoSpy = jest
      .spyOn(EventSourceManager.prototype, "connect")
      .mockImplementation(() => undefined);

    const freshSession = new Session({
      token: makeJwt(Math.floor(Date.now() / 1000) + 3600),
      refresh_token: makeJwt(Math.floor(Date.now() / 1000) + 7200),
      user_id: "123456",
      api_url: "https://dev-mezon.nccsoft.vn:7350",
      ws_url: "dev-mezon-sock.nccsoft.vn:4433",
      tcp_url: "dev-mezon-sock.nccsoft.vn:4433",
    });
    client.initManager("https://dev-mezon.nccsoft.vn:7350", freshSession);

    expect(firstCloseSpy).toHaveBeenCalledTimes(1);
    expect(client.agentManager).not.toBe(firstManager);
    expect(connectProtoSpy).toHaveBeenCalledWith("api/sse/metadata");
    client.closeSocket();
  });

  it("configures unlimited SSE reconnects in MezonClientCore", () => {
    const client = createClientWithExpiredSession();
    const config = (client.agentManager as unknown as { config: { maxReconnectAttempts: number } }).config;
    expect(config.maxReconnectAttempts).toBe(0);
  });
});

describe("EventSourceManager error reporting and reconnect handling", () => {
  it("reports HTTP status, redacts token, avoids duplicate 503 error storms, and recovers after >5 failures", async () => {
    let requests = 0;
    const openResponses: http.ServerResponse[] = [];
    const server = http.createServer((_req, res) => {
      requests++;
      if (requests <= 6) {
        res.writeHead(503, "Service Unavailable");
        res.end("down");
        return;
      }
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      res.write(": ok\n\n");
      openResponses.push(res);
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected TCP server address");
    }

    const manager = new EventSourceManager({
      url: `http://127.0.0.1:${address.port}`,
      appId: "123456",
      token: "super_secret_sse_token",
      autoReconnect: true,
      reconnectDelay: 20,
      maxReconnectAttempts: 0,
    });
    jest.spyOn(manager as unknown as { calculateReconnectDelay: () => number }, "calculateReconnectDelay").mockReturnValue(20);

    const errors: Array<{ message: string }> = [];
    manager.on(SSEEvents.Error, (payload: { message: string }) => {
      errors.push(payload);
    });

    try {
      const opened = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timed out waiting for SSE recovery (requests=${requests}, errors=${errors.length})`)), 5000);
        manager.once(SSEEvents.Open, () => {
          clearTimeout(timer);
          resolve();
        });
      });

      manager.connect("api/sse/metadata");
      await opened;

      expect(requests).toBe(7);
      expect(manager.isConnected).toBe(true);
      expect(errors).toHaveLength(6);
      expect(errors[0].message).toBe("status=503 Service Unavailable");
      expect(errors.every((e) => !e.message.includes("super_secret_sse_token"))).toBe(true);
    } finally {
      manager.close();
      openResponses.forEach((res) => res.end());
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("cancels pending reconnect timer when connect is called during backoff to prevent duplicate connection storms", async () => {
    let requests = 0;
    let duplicateKicks = 0;
    const active: { res: http.ServerResponse | null } = { res: null };
    const server = http.createServer((_req, res) => {
      requests++;
      if (active.res && !active.res.writableEnded) {
        duplicateKicks++;
        active.res.write('event: disconnect\ndata: {"message":"Duplicate connection from same appid"}\n\n');
        active.res.end();
      }
      active.res = res;
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      res.write(`event: connected\ndata: {"connection_id":"c${requests}"}\n\n`);
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected TCP server address");
    }

    const manager = new EventSourceManager({
      url: `http://127.0.0.1:${address.port}`,
      appId: "2061341035941859328",
      token: "super_secret_sse_token",
      autoReconnect: true,
      reconnectDelay: 120,
      maxReconnectAttempts: 0,
    });
    jest.spyOn(manager as unknown as { calculateReconnectDelay: () => number }, "calculateReconnectDelay").mockReturnValue(120);

    const waitOnce = (event: SSEEvents) =>
      new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${event}`)), 3000);
        manager.once(event, () => {
          clearTimeout(timer);
          resolve();
        });
      });

    try {
      expect(manager.isReconnecting).toBe(false);

      const firstOpen = waitOnce(SSEEvents.Open);
      manager.connect("api/sse/metadata");
      expect(manager.isReconnecting).toBe(true);
      await firstOpen;
      expect(manager.isReconnecting).toBe(false);

      const dropSeen = waitOnce(SSEEvents.Reconnecting);
      active.res?.end();
      await dropSeen;

      expect(manager.isConnected).toBe(false);
      expect(manager.isReconnecting).toBe(true);

      const secondOpen = waitOnce(SSEEvents.Open);
      manager.connect("api/sse/metadata");
      await secondOpen;

      await new Promise((resolve) => setTimeout(resolve, 1400));

      expect(duplicateKicks).toBe(0);
      expect(requests).toBe(2);
      expect(manager.isConnected).toBe(true);
      expect(manager.isReconnecting).toBe(false);
    } finally {
      manager.close();
      expect(manager.isReconnecting).toBe(false);
      if (active.res && !active.res.writableEnded) {
        active.res.end();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("reports server disconnect event message when stream closes after a disconnect notice", async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      res.write('event: disconnect\ndata: {"message":"Duplicate connection from same appid"}\n\n');
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected TCP server address");
    }

    const manager = new EventSourceManager({
      url: `http://127.0.0.1:${address.port}`,
      appId: "2061341035941859328",
      token: "super_secret_sse_token",
      autoReconnect: false,
    });

    try {
      const errorPayload = await new Promise<{ message: string }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Timed out waiting for SSE error")), 3000);
        manager.once(SSEEvents.Error, (payload: { message: string }) => {
          clearTimeout(timer);
          resolve(payload);
        });
        manager.connect("api/sse/metadata");
      });

      expect(errorPayload.message).toBe("Duplicate connection from same appid");
    } finally {
      manager.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
