import { setApiQueueDelay } from "../../src/api";
import { Session as ProtoSession } from "../../src/api/api";
import { MezonClientCore } from "../../src/mezon-client/client/MezonClientCore";
import { ChannelManager } from "../../src/mezon-client/manager/channel_manager";
import { SocketManager } from "../../src/mezon-client/manager/socket_manager";
import { Session } from "../../src/session";

jest.mock("../../src/sqlite/MessageDatabase", () => ({ MessageDatabase: class {} }));
jest.mock("../../src/mezon-client/utils/AsyncThrottleQueue");

function sessionData(api_url: string, expired = false) {
  const exp = Math.floor(Date.now() / 1000) + (expired ? -60 : 3600);
  const payload = Buffer.from(JSON.stringify({ exp })).toString("base64url");
  return { api_url, token: `test.${payload}.test`, tcp_url: "socket.test:443" };
}

function setup(apiUrl: string, useSSL = true) {
  const client = new MezonClientCore({ botId: "123", token: "test", host: "gateway.test", useSSL });
  const requests: string[] = [];
  jest.spyOn(global, "fetch").mockImplementation(async (input) => {
    const url = new URL(String(input));
    requests.push(url.origin + url.pathname);
    if (url.pathname === "/v2/healthy/endpoint") {
      return Response.json({ api_url: apiUrl });
    }
    const encoded = ProtoSession.encode(ProtoSession.fromPartial(sessionData(apiUrl))).finish();
    return new Response(Buffer.from(encoded));
  });
  const connect = jest.spyOn(SocketManager.prototype, "connect").mockImplementation(async (session) => session);
  jest.spyOn(SocketManager.prototype, "connectSocket").mockResolvedValue(undefined);
  jest.spyOn(SocketManager.prototype, "joinDmClanChat").mockResolvedValue(undefined);
  jest.spyOn(ChannelManager.prototype, "initAllDmChannels").mockResolvedValue(undefined);
  return { client, requests, connect };
}

describe("gateway api_url", () => {
  const refusal = new Error("Refusing non-HTTPS api_url after HTTPS login.");

  beforeAll(() => setApiQueueDelay(1));
  afterEach(() => jest.restoreAllMocks());

  it("rejects HTTP at HTTPS login before initializing the API client", async () => {
    const { client, requests } = setup("http://api.test:7350");
    await expect(client.handleClientLogin().then(() => undefined)).rejects.toThrow(new Error(`Authenticate failed: ${refusal}`));
    expect(client["apiClient"]).toBeUndefined();
    expect(requests).toEqual(["https://gateway.test/v2/apps/authenticate/token"]);
  });

  it.each([
    ["re-authentication", true, "/v2/apps/authenticate/token"],
    ["healthy endpoint refresh", false, "/v2/healthy/endpoint"],
  ] as const)("keeps the previous endpoint on HTTP downgrade during %s", async (_, expired, path) => {
    const { client, requests, connect } = setup("http://api.test:7350");
    const previous = "https://current.test:8443";
    const session = new Session(sessionData(previous, expired));
    client.initManager(previous, session);
    if (!expired) connect.mockRejectedValueOnce(new Error("Disconnected"));
    jest.spyOn(console, "error").mockImplementation(() => undefined);

    const failure = expired ? new Error(`Re-authenticate failed: ${refusal}`) : refusal;
    await expect(client.handleReconnectSocket().then(() => undefined)).rejects.toThrow(failure);
    expect(client["apiClient"].basePath).toBe(previous);
    expect(client.useSSL).toBe(true);
    expect(session.api_url).toBe(previous);
    expect(client.isSessionExpired()).toBe(expired);
    expect(client["sessionManager"].getSession()?.api_url).toBe(previous);
    expect(requests).toEqual([`https://gateway.test${path}`]);
  });

  it.each([true, false])("accepts another API host with matching useSSL=%s", async (useSSL) => {
    const apiUrl = `${useSSL ? "https" : "http"}://api.test:7350`;
    const { client } = setup(apiUrl, useSSL);
    await client.handleClientLogin();
    expect(client["apiClient"].basePath).toBe(apiUrl);
    expect(client.useSSL).toBe(useSSL);
    const session = client["sessionManager"].getSession()!;
    session.expires_at = 0;
    await client.handleReconnectSocket();
    expect(session.isexpired(Math.floor(Date.now() / 1000))).toBe(false);
    expect(client["apiClient"].basePath).toBe(apiUrl);
  });
});
