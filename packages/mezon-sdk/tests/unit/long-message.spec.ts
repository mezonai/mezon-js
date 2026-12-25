import { EventEmitter } from "events";
import tls from "node:tls";
import { MezonApi } from "../../src/api";
import { SocketManager } from "../../src/mezon-client/manager/socket_manager";
import { Message } from "../../src/mezon-client/structures/Message";
import { TextChannel } from "../../src/mezon-client/structures/TextChannel";
import * as rtproto from "../../src/rtapi/realtime";
import { MezonTransport } from "../../src/socket";

const CLAN = "2128526612663111680";
const CHANNEL = "2128526615645261824";
const OTHER_CHANNEL = "2128526615645261825";
const PERSON = "2080990410947170304";
const VIETNAMESE =
  "Tiếng Việt có dấu ở nhiều chữ, đặt lịch họp ngày mười hai. ";
const vietnamese = (length: number) =>
  VIETNAMESE.repeat(Math.ceil(length / VIETNAMESE.length)).slice(0, length);
const tick = () => new Promise((resolve) => setImmediate(resolve));

type Sent = {
  via: "socket" | "http";
  bytes: number;
  channel_id: string;
  text: string;
  message: any;
};

class FakeServer extends EventEmitter {
  destroyed = false;
  sent: Sent[] = [];
  joins: any[] = [];
  joinDelayMs = 0;
  log: string[] = [];
  delayMs = 0;
  statuses: number[] = [];
  refuse: (sent: Sent) => string | undefined = () => undefined;
  headers: Array<Record<string, string>> = [];
  private nextId = 1000;

  write(data: Buffer, callback?: (error?: Error | null) => void) {
    callback?.(null);
    if (data[0] === 0xef) return true;
    if (data[0] === 0x00) {
      setImmediate(() => this.emit("data", Buffer.from(data)));
      return true;
    }

    const payload = data.subarray(data[0] < 0x7f ? 1 : 4);
    let end = payload.length;
    while (end > 0 && payload[end - 1] === 0) end--;
    const envelope = rtproto.Envelope.decode(payload.subarray(0, end));
    if (envelope.channel_join) {
      this.joins.push(envelope.channel_join);
      const channel = { id: envelope.channel_join.channel_id };
      const frame = this.realtimeFrame({ cid: envelope.cid, channel });
      setTimeout(() => this.emit("data", frame), this.joinDelayMs);
      return true;
    }
    const api = envelope.api_request_event;
    const reaction = envelope.message_reaction_event;
    const message =
      reaction ??
      envelope.channel_message_send ??
      envelope.ephemeral_message_send?.message ??
      (api?.api_name === "UpdateChannelMessage"
        ? rtproto.ChannelMessageUpdate.decode(api.body)
        : undefined);
    const sent = this.record("socket", data.length, message);
    void this.answer(sent).then((error) => {
      if (api) {
        this.emit("data", this.apiFrame(envelope.cid));
        return;
      }
      this.emit(
        "data",
        this.realtimeFrame(
          error
            ? { cid: envelope.cid, error: { code: 7, message: error } }
            : reaction
            ? { cid: envelope.cid, message_reaction_event: reaction }
            : {
                cid: envelope.cid,
                channel_message_ack: {
                  message_id: String(this.nextId++),
                  channel_id: sent.channel_id,
                },
              }
        )
      );
    });
    return true;
  }

  fetch = async (url: string, init: any) => {
    this.headers.push(init.headers);
    const status = this.statuses.shift() ?? 200;
    this.log.push(`http ${status}`);
    if (status !== 200) return this.response(status, new Uint8Array());
    const update = url.endsWith("/UpdateChannelMessage");
    const message = update
      ? rtproto.ChannelMessageUpdate.decode(init.body)
      : rtproto.ChannelMessageSend.decode(init.body);
    const sent = this.record("http", init.body.length, message);
    await this.answer(sent);
    return this.response(
      200,
      update
        ? new Uint8Array()
        : rtproto.ChannelMessageAck.encode(
            rtproto.ChannelMessageAck.fromPartial({
              message_id: String(this.nextId++),
              channel_id: sent.channel_id,
            })
          ).finish()
    );
  };

  destroy() {
    this.destroyed = true;
    setImmediate(() => this.emit("close", false));
    return this;
  }

  private record(via: Sent["via"], bytes: number, message: any): Sent {
    const text =
      message?.emoji ?? (message ? JSON.parse(message.content).t : "");
    const sent = { via, bytes, channel_id: message?.channel_id, text, message };
    this.sent.push(sent);
    this.log.push(`${via} ${String(text).slice(0, 12)}`);
    return sent;
  }

  private async answer(sent: Sent) {
    if (this.delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    }
    this.log.push(`ack ${String(sent.text).slice(0, 12)}`);
    return this.refuse(sent);
  }

  private response(status: number, bytes: Uint8Array) {
    return {
      ok: status === 200,
      status,
      statusText: "",
      headers: { get: () => null },
      body: null,
      arrayBuffer: async () =>
        bytes.buffer.slice(
          bytes.byteOffset,
          bytes.byteOffset + bytes.byteLength
        ),
    };
  }

  private realtimeFrame(input: any) {
    const encoded = rtproto.Envelope.encode(
      rtproto.Envelope.fromPartial(input)
    ).finish();
    const words = Math.ceil(encoded.length / 4);
    const frame = Buffer.alloc(1 + words * 4);
    frame[0] = words;
    frame.set(encoded, 1);
    return frame;
  }

  private apiFrame(cid: number) {
    const frame = Buffer.alloc(11);
    frame[0] = 0xff;
    frame.writeUInt16BE(cid, 1);
    frame.writeUInt32BE(0xff, 3);
    return frame;
  }
}

describe("messages that do not fit in one socket frame", () => {
  const originalFetch = global.fetch;
  const timeouts = MezonTransport as unknown as {
    DefaultSendTimeoutMs: number;
  };
  const originalTimeout = timeouts.DefaultSendTimeoutMs;
  let server: FakeServer;
  let sockets: SocketManager;
  let api: MezonApi;
  let channel: TextChannel;
  let otherChannel: TextChannel;

  const personSays = (content: any, where = channel) =>
    new Message(
      {
        id: "77",
        clan_id: CLAN,
        channel_id: where.id!,
        sender_id: PERSON,
        content,
      },
      where,
      sockets,
      { enqueue: (task: any) => task() } as any
    );

  beforeAll(() => {
    timeouts.DefaultSendTimeoutMs = 500;
  });

  afterAll(() => {
    timeouts.DefaultSendTimeoutMs = originalTimeout;
  });

  beforeEach(async () => {
    server = new FakeServer();
    jest.spyOn(tls, "connect").mockReturnValue(server as any);
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    global.fetch = server.fetch as any;

    const queue = { enqueue: (task: any) => task() } as any;
    const person = {
      id: PERSON,
      username: "nguyen.van.anh",
      avartar: "https://cdn.mezon.vn/0/0/1840651252770279424/avatar.webp",
    };
    const client = {
      clientId: "1",
      ensureValidSession: async () => ({ token: "session-token" }),
      users: { fetch: async () => person, get: () => person },
    } as any;
    api = new MezonApi("key", "https://api.example.test:443", 5000);
    api.setQueueDelay(5);
    sockets = new SocketManager(
      api,
      queue,
      client,
      {} as any,
      "mezon.test:443"
    );
    const connecting = sockets.connect({ token: "session-token" } as any);
    server.emit("secureConnect");
    await connecting;

    const clan = { id: CLAN, getClient: () => client } as any;
    [channel, otherChannel] = [CHANNEL, OTHER_CHANNEL].map(
      (channel_id) =>
        new TextChannel(
          { channel_id, type: 1 } as any,
          clan,
          sockets,
          queue,
          {} as any
        )
    );
  });

  afterEach(() => {
    for (const sent of server.sent) {
      if (sent.via === "socket") expect(sent.bytes).toBeLessThanOrEqual(4096);
    }
    sockets.closeSocket();
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it("keeps the creation time of the event when the answer to a send has none", async () => {
    const createdAt = 1766650000;
    const file = [{ url: "https://cdn.mezon.vn/a.png", filename: "a.png" }];
    const eventFor = (id: string) =>
      new Message(
        {
          id,
          clan_id: CLAN,
          channel_id: CHANNEL,
          sender_id: "1",
          content: { t: "hi" },
          create_time_seconds: createdAt,
        },
        channel,
        sockets,
        { enqueue: (task: any) => task() } as any
      );

    channel.messages.set("1000", eventFor("1000"));
    const eventFirst = await channel.send({ t: "hi" });
    await eventFirst.update({ t: "one" }, [], file);
    await eventFirst.update({ t: "two" }, [], file);
    const answerFirst = await channel.send({ t: "hi" });
    const unknown = answerFirst.create_time_seconds;
    channel.messages.set("1001", eventFor("1001"));
    await answerFirst.update({ t: "three" }, [], file);

    expect(eventFirst.create_time_seconds).toBe(createdAt);
    expect(unknown).toBeUndefined();
    expect(
      server.sent
        .filter((sent) => /one|two|three/.test(sent.text))
        .map((sent) => sent.message.create_time_seconds)
    ).toEqual([createdAt, createdAt, createdAt]);
  });

  it("sends a message that fits as one frame, up to the last byte", async () => {
    const message = await channel.send({ t: "a".repeat(3990) });

    expect(server.sent.map((sent) => sent.via)).toEqual(["socket"]);
    expect(message.id).toBe("1000");
    expect(message.parts).toBeUndefined();

    let length = 3990;
    while (server.sent[server.sent.length - 1].via === "socket") {
      const before = server.sent.length;
      await channel.send({ t: "a".repeat(++length) });
      if (server.sent.length - before > 1) break;
    }
    const whole = server.sent.filter((sent) => sent.text.length === length - 1);
    expect(whole).toHaveLength(1);
    expect(whole[0].bytes).toBe(4096);
  });

  it("splits a long Vietnamese text, one part after the other, and returns the first part", async () => {
    const text = vietnamese(6000).trim();

    const message = await channel.send(
      { t: text },
      [],
      [{ url: "https://example.com/a.png" }]
    );

    expect(server.sent.map((sent) => sent.via)).toEqual([
      "socket",
      "socket",
      "socket",
    ]);
    expect(server.sent.map((sent) => sent.text).join(" ")).toBe(text);
    expect(server.log.map((line) => line.split(" ")[0])).toEqual([
      "socket",
      "ack",
      "socket",
      "ack",
      "socket",
      "ack",
    ]);
    expect(server.sent.map((sent) => sent.message.attachments.length)).toEqual([
      0, 0, 1,
    ]);
    expect(message.id).toBe("1000");
    expect(message.content.t).toBe(server.sent[0].text);
    expect(message.parts?.map((part) => part.id)).toEqual([
      "1000",
      "1001",
      "1002",
    ]);
    expect(message.parts?.[0]).toBe(message);
    expect(channel.messages.get("1002")?.content.t).toBe(server.sent[2].text);
  });

  it.each([
    ["ok", vietnamese(2900)],
    [vietnamese(1500), vietnamese(2000)],
  ])(
    "answers a long message over HTTP in one piece, with the whole quote",
    async (answer, original) => {
      const message = await personSays({ t: original }).reply({ t: answer });

      expect(server.sent).toHaveLength(1);
      const [sent] = server.sent;
      expect(sent.via).toBe("http");
      expect(sent.text).toBe(answer);
      expect(JSON.parse(sent.message.references[0].content).t).toBe(original);
      expect(server.headers[0].Authorization).toBe("Bearer session-token");
      expect(message.id).toBe("1000");
      expect(message.parts).toBeUndefined();
    }
  );

  it("sends a big embed over HTTP and keeps a short text next to it whole", async () => {
    const embed = [{ title: "Report", description: vietnamese(3200) }];

    await channel.send({ t: vietnamese(600), embed } as any);

    expect(server.sent.map((sent) => sent.via)).toEqual(["http"]);
    expect(JSON.parse(server.sent[0].message.content)).toEqual({
      t: vietnamese(600),
      embed,
    });
  });

  it("sends only the part with the long quote over HTTP and keeps the order", async () => {
    const text = vietnamese(5000).trim();

    await personSays({ t: vietnamese(2000) }).reply({ t: text });

    expect(server.sent.map((sent) => sent.via)).toEqual([
      "http",
      "socket",
      "socket",
    ]);
    expect(server.sent.map((sent) => sent.text).join(" ")).toBe(text);
    expect(server.sent.map((sent) => sent.message.references.length)).toEqual([
      1, 0, 0,
    ]);
  });

  it("edits over HTTP only when the edit does not fit", async () => {
    const message = await channel.send({ t: "short" });

    await message.update({ t: "still short" });
    await message.update({ t: vietnamese(3200) });

    expect(server.sent.map((sent) => sent.via)).toEqual([
      "socket",
      "socket",
      "http",
    ]);
    const edit = server.sent[2].message;
    expect(edit.message_id).toBe(message.id);
    expect(JSON.parse(edit.content).t).toBe(vietnamese(3200));
    expect(message.content.t).toBe(vietnamese(3200));
  });

  it("stops at the first part that fails, names it and hands over the parts that were sent", async () => {
    server.refuse = (sent) =>
      server.sent.indexOf(sent) === 1 ? "no permission" : undefined;

    const failure = await channel
      .send({ t: vietnamese(6000) })
      .catch((error) => error);

    expect(failure.message).toBe(
      "Message part 2 of 3 was not sent: no permission"
    );
    expect(failure.parts.map((part: any) => part.ack.message_id)).toEqual([
      "1000",
    ]);
    expect(server.sent).toHaveLength(2);
  });

  it("passes on the server's own error when nothing was sent", async () => {
    server.refuse = () => "no permission";

    await expect(channel.send({ t: vietnamese(6000) })).rejects.toMatchObject({
      error: { code: 7, message: "no permission" },
    });
    expect(server.sent).toHaveLength(1);
  });

  describe("in a thread the bot has not joined", () => {
    const mustJoin = "Must join channel before sending messages";

    beforeEach(() => {
      otherChannel.channel_type = 7;
      server.refuse = () => (server.joins.length > 0 ? undefined : mustJoin);
    });

    afterEach(() => {
      expect(server.joins).toEqual([
        expect.objectContaining({
          clan_id: CLAN,
          channel_id: OTHER_CHANNEL,
          channel_type: 7,
          is_public: true,
        }),
      ]);
    });

    it("joins and sends the message again", async () => {
      const ack = await otherChannel.send({ t: "hi" });

      expect(ack.id).toBe("1000");
      expect(server.sent.map((sent) => sent.text)).toEqual(["hi", "hi"]);
    });

    it("joins once for a long message and keeps the order of its parts", async () => {
      const text = vietnamese(6000);
      await otherChannel.send({ t: text });

      const [refused, ...parts] = server.sent.map((sent) => sent.text);
      expect(parts).toHaveLength(3);
      expect(refused).toBe(parts[0]);
      expect(parts.join("").replace(/\s/g, "")).toBe(text.replace(/\s/g, ""));
    });

    it("joins once for messages sent at the same moment and keeps their order", async () => {
      server.joinDelayMs = 20;
      const first = ["a", "b"].map((t) => otherChannel.send({ t }));
      while (server.joins.length === 0) await tick();
      const last = otherChannel.send({ t: "c" });
      await Promise.all([...first, last]);

      expect(server.sent.map((sent) => sent.text).join("")).toBe("ababc");
    });

    it("joins and sends an ephemeral message again", async () => {
      await otherChannel.sendEphemeral(PERSON, { t: "hi" });

      expect(server.sent.map((sent) => sent.text)).toEqual(["hi", "hi"]);
    });

    it("joins and sends a reaction again", async () => {
      server.refuse = () =>
        server.joins.length > 0
          ? undefined
          : "Must join channel before reaction messages";
      const reaction = await personSays({ t: "hi" }, otherChannel).react({
        emoji_id: "0",
        emoji: ":thumbsup:",
        count: 1,
      });

      expect(reaction.emoji).toBe(":thumbsup:");
      expect(server.sent.map((sent) => sent.text)).toEqual([
        ":thumbsup:",
        ":thumbsup:",
      ]);
    });

    it("tries once more only, then passes on the server's error", async () => {
      server.refuse = () => mustJoin;

      await expect(otherChannel.send({ t: "hi" })).rejects.toMatchObject({
        error: { message: mustJoin },
      });
      expect(server.sent).toHaveLength(2);
    });
  });

  it("keeps later messages of the channel behind a long one and does not hold up other channels", async () => {
    server.delayMs = 5;

    const done = Promise.all([
      channel.send({ t: vietnamese(4000).trim() }),
      channel.send({ t: "after" }),
      channel.send({ t: vietnamese(4000).trim() }),
      channel.send({ t: "last" }),
      otherChannel.send({ t: "elsewhere" }),
    ]);
    await tick();
    expect(server.sent.map((sent) => sent.channel_id)).toEqual([
      OTHER_CHANNEL,
      CHANNEL,
    ]);
    await done;

    const order = server.sent
      .filter((sent) => sent.channel_id === CHANNEL)
      .map((sent) => (sent.text.length > 10 ? "part" : sent.text));
    expect(order).toEqual(["part", "part", "after", "part", "part", "last"]);
    expect((sockets as any).longWrites.size).toBe(0);
  });

  it("does not let an old edit overtake a newer one", async () => {
    const message = await channel.send({ t: "short" });
    server.sent.length = 0;

    await Promise.all([
      message.update({ t: vietnamese(3200) }),
      message.update({ t: "final" }),
    ]);

    expect(server.sent.map((sent) => sent.text)).toEqual([
      vietnamese(3200),
      "final",
    ]);
  });

  it("still sends after a long message failed", async () => {
    server.refuse = (sent) => (sent.text === "after" ? undefined : "refused");

    const [failed, after] = await Promise.all([
      channel.send({ t: vietnamese(4000) }).catch((error) => error),
      channel.send({ t: "after" }),
    ]);

    expect(failed.error.message).toBe("refused");
    expect(after.content.t).toBe("after");
  });

  it("delivers three long answers sent at the same moment, also when the server says 429", async () => {
    server.statuses = [200, 429, 200, 200];
    const question = personSays({ t: vietnamese(2900) });

    const answers = await Promise.all(
      ["one", "two", "three"].map((t) => question.reply({ t }))
    );

    expect(server.sent.map((sent) => sent.text)).toEqual([
      "one",
      "two",
      "three",
    ]);
    expect(answers.map((answer) => answer.content.t)).toEqual([
      "one",
      "two",
      "three",
    ]);
    expect(server.log.filter((line) => line.startsWith("http 4"))).toHaveLength(
      1
    );
  });

  it("refuses a text above 12,288 characters before anything is sent", async () => {
    const message = await channel.send({ t: "short" });
    const text = "a".repeat(12289);
    server.sent.length = 0;

    await expect(channel.send({ t: text })).rejects.toThrow("12289 characters");
    await expect(message.update({ t: text })).rejects.toThrow(
      "12289 characters"
    );
    await expect(channel.sendEphemeral(PERSON, { t: text })).rejects.toThrow(
      "12289 characters"
    );
    expect(server.sent).toHaveLength(0);
    expect(message.content.t).toBe("short");
  });

  it("refuses any other frame that is too large and keeps the connection", async () => {
    const socket = sockets.getSocket();

    await expect(
      socket.send({
        api_request_event: {
          api_index: 1,
          api_name: "Anything",
          body: new Uint8Array(5000),
        },
      })
    ).rejects.toThrow("too large for one socket frame");

    expect(server.sent).toHaveLength(0);
    expect(server.destroyed).toBe(false);
    expect(await channel.send({ t: "fine" })).toMatchObject({ id: "1000" });
  });

  describe("ephemeral messages", () => {
    beforeEach(() => {
      const quoted = personSays({ t: vietnamese(3800) });
      channel.messages.set(quoted.id, quoted);
    });

    it("shortens a long quote", async () => {
      await channel.sendEphemeral(PERSON, { t: "ok" }, "77");

      expect(server.sent).toHaveLength(1);
      const [reference] = server.sent[0].message.references;
      expect(reference.message_ref_id).toBe("77");
      expect(JSON.parse(reference.content)).toEqual({
        t: `${vietnamese(100)}…`,
      });
    });

    it("leaves a quote that fits as it is", async () => {
      const quoted = personSays({ t: vietnamese(900), mk: [] });
      channel.messages.set(quoted.id, quoted);

      await channel.sendEphemeral(PERSON, { t: "ok" }, "77");

      const [reference] = server.sent[0].message.references;
      expect(JSON.parse(reference.content)).toEqual({
        t: vietnamese(900),
        mk: [],
      });
    });

    it("splits a long text and answers with the first part", async () => {
      const text = vietnamese(6000).trim();

      const ack = await channel.sendEphemeral([PERSON, "5"], { t: text }, "77");

      expect(server.sent.map((sent) => sent.via)).toEqual(
        server.sent.map(() => "socket")
      );
      expect(server.sent.map((sent) => sent.text).join(" ")).toBe(text);
      expect(ack.message_id).toBe("1000");
      expect(ack.parts).toHaveLength(server.sent.length);
      expect(server.sent.length).toBeLessThanOrEqual(4);
    });

    it("refuses an edit or an embed that cannot fit, before anything is sent", async () => {
      const embed = [{ description: vietnamese(4000) }];

      await expect(
        channel.updateEphemeral(PERSON, { t: vietnamese(4000) }, "88")
      ).rejects.toThrow("too large for one socket frame");
      await expect(
        channel.sendEphemeral(PERSON, { t: vietnamese(4000), embed })
      ).rejects.toThrow("too large for one socket frame");
      await expect(
        channel.sendEphemeral(PERSON, { t: "hi", embed })
      ).rejects.toThrow("too large for one socket frame");

      expect(server.sent).toHaveLength(0);
    });
  });

  it("never writes a frame above the limit, whatever a bot sends", async () => {
    let seed = 11;
    const random = (max: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % max;
    };
    const makeText = (length: number) =>
      random(2) ? vietnamese(length) : "a ".repeat(length / 2);

    for (let round = 0; round < 120; round++) {
      const t = makeText(random(9000));
      const content: any = { t };
      if (random(4) === 0)
        content.embed = [{ description: makeText(random(3500)) }];
      const mentions = Array.from({ length: random(3) * random(30) }, () => {
        const s = random(Math.max(1, t.length - 6));
        return { user_id: PERSON, username: "anh", s, e: s + 5 };
      });
      const attachments = Array.from({ length: random(4) * random(6) }, () => ({
        url: `https://cdn.example.test/${"x".repeat(80)}.png`,
        filename: "report.png",
      }));
      const target = random(2)
        ? personSays({ t: makeText(random(4000)) })
        : channel;
      if (target instanceof Message) {
        await target.reply(content, mentions, attachments);
      } else {
        await target.send(content, mentions, attachments);
      }
    }

    const sizes = server.sent
      .filter((sent) => sent.via === "socket")
      .map((sent) => sent.bytes);
    expect(sizes.length).toBeGreaterThan(100);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(4096);
    expect(server.destroyed).toBe(false);
  });
});
