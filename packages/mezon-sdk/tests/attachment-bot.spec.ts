import {
  MezonClient,
  resolveMessageAttachments,
  type ApiChannelDescription,
  type ApiMessageAttachment,
  type ChannelMessage,
} from "../src";
import { MessageAttachmentList } from "../src/api/api";
import { Envelope } from "../src/rtapi/realtime";
import { MezonTransport } from "../src/socket";
import type { Session } from "../src/session";
import type { TransportAdapter } from "../src/transport/transport_adapter";
import { SocketManager } from "../src/mezon-client/manager/socket_manager";
import { TextChannel } from "../src/mezon-client/structures/TextChannel";
import type { Clan } from "../src/mezon-client/structures/Clan";
import type { AsyncThrottleQueue } from "../src/mezon-client/utils/AsyncThrottleQueue";
import type { MessageDatabase } from "../src/sqlite/MessageDatabase";

jest.mock("../src/sqlite/MessageDatabase", () => ({
  MessageDatabase: class {
    saveMessage = jest.fn();
    getMessageById = jest.fn();
  },
}));

jest.mock("../src/mezon-client/utils/AsyncThrottleQueue", () => ({
  AsyncThrottleQueue: class {
    enqueue<T>(task: () => Promise<T>): Promise<T> {
      return task();
    }
  },
}));

const VIDEO = "https://cdn.mezon.ai/folder/123_clip.mp4";
const MASTER = "https://cdn.mezon.ai/hls/folder/123_clip.mp4/master.m3u8";
const INDEX = "https://cdn.mezon.ai/hls/folder/123_clip.mp4/index.m3u8";
const SIGNATURE = "?1791900000-signature";
const PLAYLIST =
  "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nstream_0/playlist.m3u8\n";

class FakeAdapter implements TransportAdapter {
  onClose: TransportAdapter["onClose"] = null;
  onError: TransportAdapter["onError"] = null;
  onMessage: TransportAdapter["onMessage"] = null;
  onOpen: TransportAdapter["onOpen"] = null;
  private open = false;
  isOpen() {
    return this.open;
  }
  close() {
    this.open = false;
  }
  connect() {
    this.open = true;
    this.onOpen?.({} as Event);
  }
  send() {}
}

describe("bot-facing HLS attachment contract", () => {
  let client: MezonClient;
  let adapter: FakeAdapter;
  let transport: MezonTransport;
  let channel: TextChannel;
  let database: MessageDatabase;
  let fetchMock: jest.SpyInstance;

  beforeEach(async () => {
    fetchMock = jest.spyOn(globalThis, "fetch");
    client = new MezonClient({
      botId: "1",
      token: "test-token",
      mmnApiUrl: "",
      zkApiUrl: "",
      agentEventUrl: "",
    });
    const session = {
      token: "test-session",
      tcp_url: "gateway.example:443",
    } as Session;
    client.initManager("https://gateway.example", session);
    const internals = client as unknown as {
      socketManager: SocketManager;
      messageDB: MessageDatabase;
      messageQueue: AsyncThrottleQueue;
    };
    database = internals.messageDB;
    adapter = new FakeAdapter();
    transport = internals.socketManager.getSocket();
    Object.defineProperty(transport, "adapter", { value: adapter });
    jest
      .spyOn(transport as any, "startHeartbeatLoop")
      .mockImplementation(() => undefined);
    jest
      .spyOn(internals.socketManager as any, "runClanInitPipeline")
      .mockResolvedValue(undefined);
    channel = new TextChannel(
      { channel_id: "2" } as ApiChannelDescription,
      { id: "0" } as Clan,
      internals.socketManager,
      internals.messageQueue,
      database,
    );
    client.channels.set("2", channel);
    await transport.connect(session);
    await internals.socketManager.connectSocket(session.token);
  });

  afterEach(() => {
    transport.disconnect(false);
    jest.restoreAllMocks();
  });

  async function receive(
    attachments:
      | Pick<ApiMessageAttachment, "url" | "filename" | "filetype" | "size">[]
      | undefined,
    content = {},
    code = 0,
  ): Promise<ChannelMessage> {
    const received = new Promise<ChannelMessage>((resolve) =>
      client.onChannelMessage(resolve),
    );
    const payload = Envelope.encode(
      Envelope.fromPartial({
        channel_message: {
          clan_id: "0",
          channel_id: "2",
          message_id: "3",
          sender_id: "4",
          code,
          content: JSON.stringify(content),
          attachments:
            attachments &&
            MessageAttachmentList.encode(
              MessageAttachmentList.fromPartial({ attachments }),
            ).finish(),
        },
      }),
    ).finish();
    adapter.onMessage?.(0, 0, payload);
    const message = await received;
    await new Promise((resolve) => setImmediate(resolve));
    return message;
  }

  it("lets a bot request the signed HLS playlist after receiving a video without a CDN check", async () => {
    fetchMock.mockImplementation(async (url) => {
      const source = String(url);
      return source.startsWith(MASTER)
        ? new Response(PLAYLIST)
        : new Response("missing", { status: 404 });
    });
    const message = await receive([
      { url: `${VIDEO}${SIGNATURE}`, filetype: "video/mp4" },
    ]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(message.attachments?.[0].hls_url).toBeUndefined();
    const resolved = await resolveMessageAttachments(message);
    const attachment = resolved.attachments![0];
    expect(attachment.url).toBe(`${VIDEO}${SIGNATURE}`);
    expect(attachment.hls_url).toBe(`${MASTER}${SIGNATURE}`);
    const response = await fetch(attachment.hls_url ?? attachment.url!);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(PLAYLIST);
    expect(
      fetchMock.mock.calls.some(([url]) => String(url).startsWith(VIDEO)),
    ).toBe(false);
    expect(database.saveMessage).toHaveBeenCalledWith(message);
    expect(channel.messages.get("3")?.attachments?.[0]).toEqual(
      message.attachments![0],
    );
    expect(message.attachments?.[0].hls_url).toBeUndefined();
  });

  it("resolves the ingest index on demand without mutating the database or cache", async () => {
    fetchMock.mockImplementation(async (url) =>
      String(url).startsWith(INDEX)
        ? new Response(PLAYLIST)
        : new Response("missing", { status: 404 }),
    );
    const message = await receive(
      [{ url: `${VIDEO}${SIGNATURE}`, filetype: "video/mp4" }],
      { presign_ingest: ["123_clip"] },
    );
    expect(fetchMock).not.toHaveBeenCalled();
    const resolved = await resolveMessageAttachments(message);
    expect(resolved.attachments?.[0].hls_url).toBe(INDEX);
    expect(database.saveMessage).toHaveBeenCalledWith(message);
    expect(message.attachments?.[0].hls_url).toBeUndefined();
    expect(channel.messages.get("3")?.attachments?.[0].hls_url).toBeUndefined();
  });

  it("keeps a normal file's original link and metadata without probing the CDN", async () => {
    const file = {
      url: "https://cdn.mezon.ai/folder/notes.pdf",
      filename: "notes.pdf",
      filetype: "application/pdf",
      size: 123,
    };
    const message = await receive([file]);
    expect(message.attachments?.[0]).toMatchObject(file);
    expect(message.attachments?.[0]).not.toHaveProperty("hls_url");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("allows the bot to recheck through the public SDK API once conversion completes", async () => {
    fetchMock.mockResolvedValueOnce(new Response("missing", { status: 404 }));
    const message = await receive([{ url: VIDEO, filetype: "video/mp4" }]);
    expect(fetchMock).not.toHaveBeenCalled();
    const initial = await resolveMessageAttachments(message);
    expect(initial.attachments?.[0].hls_url).toBeUndefined();
    fetchMock.mockResolvedValue(new Response(PLAYLIST));
    const resolved = await resolveMessageAttachments(initial);
    expect(resolved.attachments?.[0].hls_url).toBe(MASTER);
    expect(resolved.attachments?.[0].url).toBe(VIDEO);
    expect(message.attachments?.[0].hls_url).toBeUndefined();
  });

  it.each([
    { ingest: true, expected: INDEX },
    { ingest: false, expected: MASTER },
  ])(
    "restores a pending video on upload completion for on-demand resolution (ingest=$ingest)",
    async ({ ingest, expected }) => {
      const video = { url: VIDEO, filename: "clip.mp4", filetype: "video" };
      const markers = ingest ? { presign_ingest: ["123_clip"] } : {};
      fetchMock.mockResolvedValueOnce(new Response("missing", { status: 404 }));
      const pending = await receive([video], {
        t: "*register clip",
        presign_finish: [],
        ...markers,
      });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(
        (await resolveMessageAttachments(pending)).attachments?.[0].hls_url,
      ).toBeUndefined();
      expect(pending.attachments?.[0].hls_url).toBeUndefined();
      jest.mocked(database.getMessageById).mockReturnValue(pending);
      fetchMock.mockImplementation(async (url) =>
        String(url).startsWith(expected)
          ? new Response(PLAYLIST)
          : new Response("missing", { status: 404 }),
      );
      const finished = await receive(
        undefined,
        {
          t: "*register clip",
          presign_finish: ["123_clip"],
        },
        1,
      );
      expect(database.getMessageById).toHaveBeenCalledWith("3", "2", "0");
      expect(finished.attachments?.[0]).toMatchObject(video);
      expect(finished.attachments?.[0].hls_url).toBeUndefined();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(finished.content).toMatchObject({
        presign_finish: ["123_clip"],
        ...markers,
      });
      const resolved = await resolveMessageAttachments(finished);
      expect(resolved.attachments?.[0].hls_url).toBe(expected);
      expect(
        channel.messages.get("3")?.attachments?.[0].hls_url,
      ).toBeUndefined();
      expect(database.saveMessage).toHaveBeenLastCalledWith(finished);
    },
  );

  it.each([
    { sender_id: "someone-else", presign_finish: [] },
    { sender_id: "4", presign_finish: ["123_clip"] },
  ])(
    "does not restore unrelated or already finished attachments on an edit ($sender_id)",
    async ({ sender_id, presign_finish }) => {
      jest.mocked(database.getMessageById).mockReturnValue({
        sender_id,
        content: { presign_finish },
        attachments: [{ url: VIDEO }],
      });
      const message = await receive(
        undefined,
        { presign_finish: ["123_clip"] },
        1,
      );
      expect(message.attachments?.length ?? 0).toBe(0);
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it("preserves the cached Message API when the bot rechecks an attachment", async () => {
    fetchMock.mockResolvedValueOnce(new Response("missing", { status: 404 }));
    const message = await receive([{ url: VIDEO, filetype: "video" }]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(
      (await resolveMessageAttachments(message)).attachments?.[0].hls_url,
    ).toBeUndefined();
    const cached = await channel.messages.fetch("3");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fetchMock.mockResolvedValueOnce(new Response(PLAYLIST));
    const refreshed = await resolveMessageAttachments(cached);
    expect(refreshed.message_id).toBe("3");
    expect(refreshed.reply).toBe(cached.reply);
    expect(refreshed.attachments?.[0].hls_url).toBe(MASTER);
    expect(cached.attachments?.[0].hls_url).toBeUndefined();
  });
});
