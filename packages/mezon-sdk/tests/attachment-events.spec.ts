import { once } from "events";
import { MessageAttachmentList } from "../src/api/api";
import { InternalEventsSocket } from "../src/constants";
import { MezonTransport } from "../src/socket";
import { TextChannel } from "../src/mezon-client/structures/TextChannel";
import { resolveMessageAttachments } from "../src/utils/attachment";
import type {
  ApiChannelDescription,
  ApiMessageAttachment,
  ChannelMessage,
} from "../src/interfaces/client";

const VIDEO = "https://cdn.mezon.ai/folder/123_clip.mp4";
const MASTER = "https://cdn.mezon.ai/hls/folder/123_clip.mp4/master.m3u8";
const video = {
  url: VIDEO,
  filetype: "video/mp4",
} satisfies ApiMessageAttachment;

function dispatch(
  transport: MezonTransport,
  id: string,
  attachments?: Uint8Array,
  channelId = "channel-1",
  content = {},
) {
  (transport as any).dispatchInboundEvents({
    channel_message: {
      message_id: id,
      channel_id: channelId,
      content: JSON.stringify(content),
      attachments,
    },
  });
}

describe("HLS attachments in SDK messages", () => {
  let transport: MezonTransport;
  let fetchMock: jest.SpyInstance;

  beforeEach(() => {
    transport = new MezonTransport("localhost", "0");
    fetchMock = jest
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => new Response("#EXTM3U\n"));
  });

  afterEach(() => jest.restoreAllMocks());

  it.each(["protobuf", "json", "json-array"])(
    "delivers a %s attachment event without probing the CDN",
    async (format) => {
      const bytes =
        format === "protobuf"
          ? MessageAttachmentList.encode(
              MessageAttachmentList.fromPartial({ attachments: [video] }),
            ).finish()
          : new TextEncoder().encode(
              JSON.stringify(
                format === "json-array" ? [video] : { attachments: [video] },
              ),
            );
      const received = once(
        transport.socketEvents,
        InternalEventsSocket.ChannelMessage,
      );
      dispatch(transport, "message-1", bytes);
      const [message] = await received;
      expect(message.attachments[0]).toMatchObject(video);
      expect(message.attachments[0].hls_url).toBeUndefined();
      expect(fetchMock).not.toHaveBeenCalled();
      const resolved = await resolveMessageAttachments(message);
      expect(resolved.attachments?.[0].hls_url).toBe(MASTER);
      expect(message.attachments[0].hls_url).toBeUndefined();
    },
  );

  it("preserves ordinary files received as a JSON attachment array", async () => {
    const file = {
      url: "https://cdn.mezon.ai/folder/notes.pdf",
      filename: "notes.pdf",
      filetype: "application/pdf",
      size: 123,
    };
    const received = once(
      transport.socketEvents,
      InternalEventsSocket.ChannelMessage,
    );
    dispatch(
      transport,
      "document",
      new TextEncoder().encode(JSON.stringify([file])),
    );
    const [message] = await received;
    expect(message.attachments).toEqual([file]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("uses the ingest marker parsed from the incoming message content", async () => {
    const bytes = MessageAttachmentList.encode(
      MessageAttachmentList.fromPartial({ attachments: [video] }),
    ).finish();
    const received = once(
      transport.socketEvents,
      InternalEventsSocket.ChannelMessage,
    );
    dispatch(transport, "message-1", bytes, "channel-1", {
      presign_ingest: ["123_clip"],
    });
    const [message] = await received;
    expect(fetchMock).not.toHaveBeenCalled();
    const resolved = await resolveMessageAttachments(message);
    expect(resolved.attachments?.[0].hls_url).toBe(
      "https://cdn.mezon.ai/hls/folder/123_clip.mp4/index.m3u8",
    );
  });

  it("delivers every channel's messages immediately while a bot's HLS check is pending", async () => {
    let finishProbe!: (response: Response) => void;
    fetchMock.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          finishProbe = resolve;
        }),
    );
    const received: string[] = [];
    let videoMessage!: ChannelMessage;
    transport.socketEvents.on(
      InternalEventsSocket.ChannelMessage,
      (message: ChannelMessage) => {
        received.push(message.message_id!);
        if (message.message_id === "slow-video") videoMessage = message;
      },
    );
    const bytes = MessageAttachmentList.encode(
      MessageAttachmentList.fromPartial({ attachments: [video] }),
    ).finish();
    dispatch(transport, "slow-video", bytes);
    expect(received).toEqual(["slow-video"]);
    expect(fetchMock).not.toHaveBeenCalled();
    const pending = resolveMessageAttachments(videoMessage);
    dispatch(transport, "next-video", bytes);
    dispatch(transport, "next-text");
    dispatch(transport, "other-channel", undefined, "channel-2");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(received).toEqual([
      "slow-video",
      "next-video",
      "next-text",
      "other-channel",
    ]);
    finishProbe(new Response("#EXTM3U\n"));
    expect((await pending).attachments?.[0].hls_url).toBe(MASTER);
  });

  it("still delivers a video and the following message when the CDN fails", async () => {
    fetchMock.mockRejectedValue(new TypeError("offline"));
    const messages: ChannelMessage[] = [];
    transport.socketEvents.on(
      InternalEventsSocket.ChannelMessage,
      (message: ChannelMessage) => {
        messages.push(message);
      },
    );
    const bytes = MessageAttachmentList.encode(
      MessageAttachmentList.fromPartial({ attachments: [video] }),
    ).finish();
    dispatch(transport, "video", bytes);
    dispatch(transport, "text");
    expect(messages.map((message) => message.message_id)).toEqual([
      "video",
      "text",
    ]);
    expect(messages[0].attachments?.[0]).toMatchObject(video);
    expect(messages[0].attachments?.[0].hls_url).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(
      (await resolveMessageAttachments(messages[0])).attachments?.[0].hls_url,
    ).toBeUndefined();
  });

  it("fetches an old database attachment without probing until the bot requests HLS", async () => {
    const stored = {
      id: "message-1",
      content: { t: "video" },
      attachments: [video],
    };
    const database = { getMessageById: jest.fn().mockReturnValue(stored) };
    const channel = new TextChannel(
      { channel_id: "channel-1" } as ApiChannelDescription,
      { id: "clan-1" } as any,
      {} as any,
      {} as any,
      database as any,
    );
    const message = await channel.messages.fetch("message-1");
    expect(message.attachments?.[0]).toEqual(video);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(channel.messages.get("message-1")).toBe(message);
    expect(stored.attachments[0]).not.toHaveProperty("hls_url");
    expect(database.getMessageById).toHaveBeenCalledWith(
      "message-1",
      "channel-1",
      "clan-1",
    );
    const resolved = await resolveMessageAttachments(message);
    expect(resolved.attachments?.[0].hls_url).toBe(MASTER);
    expect(resolved.reply).toBe(message.reply);
    expect(channel.messages.get("message-1")?.attachments?.[0]).toEqual(video);
  });

  it("delivers an upload completion even when the local database is unavailable", () => {
    transport = new MezonTransport(
      "localhost",
      "0",
      false,
      undefined,
      undefined,
      {
        getMessageById: jest.fn(() => {
          throw new Error("database unavailable");
        }),
      },
    );
    const messages: ChannelMessage[] = [];
    transport.socketEvents.on(
      InternalEventsSocket.ChannelMessage,
      (message) => {
        messages.push(message);
      },
    );
    (transport as any).dispatchInboundEvents({
      channel_message: {
        message_id: "message-1",
        channel_id: "channel-1",
        sender_id: "sender-1",
        code: 1,
        content: JSON.stringify({ presign_finish: ["123_clip"] }),
      },
    });
    expect(messages).toHaveLength(1);
    expect(messages[0].message_id).toBe("message-1");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
