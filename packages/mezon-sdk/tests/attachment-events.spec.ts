import { EventEmitter, once } from "events";
import { MessageAttachmentList } from "../src/api/api";
import { InternalEventsSocket } from "../src/constants";
import { MezonTransport } from "../src/socket";
import { TextChannel } from "../src/mezon-client/structures/TextChannel";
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
    "exposes HLS metadata before delivering a %s attachment event",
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
      expect(message.attachments[0]).toMatchObject({
        ...video,
        hls_url: MASTER,
      });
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
    expect(message.attachments[0].hls_url).toBe(
      "https://cdn.mezon.ai/hls/folder/123_clip.mp4/index.m3u8",
    );
  });

  it("delivers channel messages in order while other channels remain responsive", async () => {
    let finishProbe!: (response: Response) => void;
    fetchMock.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          finishProbe = resolve;
        }),
    );
    const received: string[] = [];
    const completed = new EventEmitter();
    transport.socketEvents.on(
      InternalEventsSocket.ChannelMessage,
      (message: ChannelMessage) => {
        received.push(message.message_id!);
        if (received.length === 4) completed.emit("done");
      },
    );
    const done = once(completed, "done");
    const bytes = MessageAttachmentList.encode(
      MessageAttachmentList.fromPartial({ attachments: [video] }),
    ).finish();
    dispatch(transport, "slow-video", bytes);
    dispatch(transport, "next-video", bytes);
    dispatch(transport, "next-text");
    dispatch(transport, "other-channel", undefined, "channel-2");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(received).toEqual(["other-channel"]);
    finishProbe(new Response("#EXTM3U\n"));
    await done;
    expect(received).toEqual([
      "other-channel",
      "slow-video",
      "next-video",
      "next-text",
    ]);
  });

  it("still delivers a video and the following message when the CDN fails", async () => {
    fetchMock.mockRejectedValue(new TypeError("offline"));
    const messages: ChannelMessage[] = [];
    const completed = new EventEmitter();
    const done = once(completed, "done");
    transport.socketEvents.on(
      InternalEventsSocket.ChannelMessage,
      (message: ChannelMessage) => {
        messages.push(message);
        if (messages.length === 2) completed.emit("done");
      },
    );
    const bytes = MessageAttachmentList.encode(
      MessageAttachmentList.fromPartial({ attachments: [video] }),
    ).finish();
    dispatch(transport, "video", bytes);
    dispatch(transport, "text");
    await done;
    expect(messages.map((message) => message.message_id)).toEqual([
      "video",
      "text",
    ]);
    expect(messages[0].attachments?.[0]).toMatchObject(video);
    expect(messages[0].attachments?.[0].hls_url).toBeUndefined();
  });

  it("resolves an old database attachment when fetching a message into the channel cache", async () => {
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
    expect(message.attachments?.[0]).toEqual({ ...video, hls_url: MASTER });
    expect(channel.messages.get("message-1")).toBe(message);
    expect(stored.attachments[0]).not.toHaveProperty("hls_url");
    expect(database.getMessageById).toHaveBeenCalledWith(
      "message-1",
      "channel-1",
      "clan-1",
    );
  });
});
