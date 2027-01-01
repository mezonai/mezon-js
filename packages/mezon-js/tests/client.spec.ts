import fs from "node:fs";
import path from "node:path";
import * as tsproto from "../../mezon-js-protobuf/api/api";
import * as rtapi from "../../mezon-js-protobuf/rtapi/realtime";
import { Client } from "../client";
import { MezonTransport } from "../transport";
import { MeetJoinStatus } from "../types";
import type {
  ApiClanBadgeRef,
  ApiClanBadgeSet,
  ApiClanBadgeSetList,
  ApiClanDesc,
  ApiCreateEventRequest,
  ApiEventManagement,
  ApiQuickReactionSetting,
  ApiSession,
  ApiUpdateAccountRequest,
  ApiUserDecoration,
  ApiUserDecorationList,
  ClanBadgesUpdatedEvent,
  MezonUpdateClanDescBody,
  MezonUpdateEventBody,
  UserDecorationUpdatedEvent,
  VoiceJoinedEvent,
  VoiceLeavedEvent,
} from "../types";

const dummySession: ApiSession = {
  token: "token",
  refresh_token: "refresh",
  created: false,
};

function createClientWithMockSend() {
  const client = new Client("defaultkey", "127.0.0.1", "7350", false, 5000, false);
  const transport = (client as unknown as { transport: MezonTransport }).transport;
  const sent: Array<{ urlPath: string; body: Uint8Array; headers: Record<string, string> }> = [];
  let nextReply: { code: number; message: Uint8Array } = {
    code: 0,
    message: new Uint8Array(),
  };

  jest.spyOn(transport, "send").mockImplementation(async (req: unknown) => {
    const r = req as {
      urlPath: string;
      fetchOptions: { body: Uint8Array; headers?: Record<string, string> };
    };
    sent.push({
      urlPath: r.urlPath,
      body: r.fetchOptions.body,
      headers: r.fetchOptions.headers ?? {},
    });
    return nextReply;
  });

  return {
    client,
    transport,
    sent,
    setReply(message: Uint8Array, code = 0) {
      nextReply = { code, message };
    },
  };
}

describe("mezon-js Client verbose handlers in Node (F-52)", () => {
  afterEach(() => jest.restoreAllMocks());

  it("never references bare window in client.ts", () => {
    const src = fs.readFileSync(path.resolve(__dirname, "../client.ts"), "utf8");
    expect(src.match(/\bwindow\s*&&/g)).toBeNull();
  });

  it("logs onstreamingviewercount and onsfubreakoutroomevent in Node without window", () => {
    expect(typeof (globalThis as Record<string, unknown>).window).toBe("undefined");
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
    const client = new Client("defaultkey", "127.0.0.1", "7350", false, 5000, false);
    client.verbose = true;

    const viewerEvt = { clan_id: "1", channel_id: "2", viewer_count: 7 };
    const breakoutEvt = {
      channel_id: "2",
      token: "breakout-jwt",
      self_select_ids: ["10", "11"],
    };

    expect(() => client.onstreamingviewercount(viewerEvt)).not.toThrow();
    expect(() => client.onsfubreakoutroomevent(breakoutEvt)).not.toThrow();
    expect(logSpy).toHaveBeenCalledWith(viewerEvt);
    expect(logSpy).toHaveBeenCalledWith(breakoutEvt);

    logSpy.mockClear();
    client.verbose = false;
    client.onstreamingviewercount(viewerEvt);
    client.onsfubreakoutroomevent(breakoutEvt);
    expect(logSpy).not.toHaveBeenCalled();
  });
});

describe("mezon-js listFriends parity (banner, pro_plan, sort_by_last_sent)", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it("preserves banner and pro_plan and encodes sort_by_last_sent", async () => {
    const { client, sent, setReply } = createClientWithMockSend();
    const encodedReply = tsproto.FriendList.encode(
      tsproto.FriendList.fromPartial({
        cursor: "next-cur",
        friends: [
          {
            state: 0,
            source_id: "99",
            user: {
              id: "42",
              username: "alice",
              display_name: "Alice",
              avatar_url: "https://cdn.test/a.png",
              banner: "https://cdn.test/banner.png",
              pro_plan: true,
              edge_count: 2,
              online: true,
            },
          },
          {
            state: 1,
            source_id: "100",
            user: {
              id: "43",
              username: "bob",
              edge_count: 0,
            },
          },
        ],
      }),
    ).finish();
    setReply(encodedReply);

    const res = await client.listFriends(dummySession, 0, 50, "cur-1", true);

    expect(sent).toHaveLength(1);
    expect(sent[0].urlPath).toBe("/mezon.api.Mezon/ListFriends");
    expect(tsproto.ListFriendsRequest.decode(sent[0].body)).toEqual({
      limit: 50,
      state: 0,
      cursor: "cur-1",
      sort_by_last_sent: true,
    });
    expect(res.cursor).toBe("next-cur");
    expect(res.friends).toHaveLength(2);
    expect(res.friends![0].user).toMatchObject({
      id: "42",
      username: "alice",
      banner: "https://cdn.test/banner.png",
      pro_plan: true,
      edge_count: 2,
    });
    expect(res.friends![1].user!.edge_count).toBe(0);
  });

  it("encodes sort_by_last_sent false/undefined and keeps 4th arg options backwards compatible", async () => {
    const { transport, sent, setReply } = createClientWithMockSend();
    setReply(tsproto.FriendList.encode(tsproto.FriendList.fromPartial({})).finish());

    await transport.listFriends(10, 0, "c1");
    await transport.listFriends(25, 1, "c2", { headers: { "X-Custom": "yes" } });
    await transport.listFriends(25, 1, "c2", { headers: { "X-Custom": "two" } }, true);

    expect(sent).toHaveLength(3);
    expect(tsproto.ListFriendsRequest.decode(sent[0].body).sort_by_last_sent).toBe(false);
    expect(sent[1].headers["X-Custom"]).toBe("yes");
    expect(tsproto.ListFriendsRequest.decode(sent[1].body).sort_by_last_sent).toBe(false);
    expect(sent[2].headers["X-Custom"]).toBe("two");
    expect(tsproto.ListFriendsRequest.decode(sent[2].body).sort_by_last_sent).toBe(true);
  });

  it("handles empty, nullish, fallback-session, error, and timeout listFriends cases", async () => {
    const { client, transport, setReply } = createClientWithMockSend();
    setReply(tsproto.FriendList.encode(tsproto.FriendList.fromPartial({ cursor: "" })).finish());
    expect(await client.listFriends(dummySession)).toEqual({ friends: [], cursor: "" });

    jest.spyOn(transport, "listFriends").mockResolvedValueOnce({ cursor: "c0" });
    expect(await client.listFriends(dummySession)).toEqual({ friends: [], cursor: "c0" });

    const fallbackClient = new Client("defaultkey", "127.0.0.1", "7350", false, 5000, true);
    const fbTransport = (fallbackClient as unknown as { transport: MezonTransport }).transport;
    const setFallbackSpy = jest
      .spyOn(fbTransport, "setFallbackSession")
      .mockImplementation(() => undefined);
    jest.spyOn(fbTransport, "listFriends").mockResolvedValue({ friends: [], cursor: "fb" });
    expect(await fallbackClient.listFriends(dummySession)).toEqual({ friends: [], cursor: "fb" });
    expect(setFallbackSpy).toHaveBeenCalledWith(dummySession);

    setReply(new Uint8Array(), 403);
    await expect(transport.listFriends(10, 0, "c3")).rejects.toMatchObject({ code: 403 });

    jest.spyOn(transport, "send").mockImplementation(() => new Promise(() => undefined));
    const timedOut = transport.listFriends(10, 0, "c4");
    jest.advanceTimersByTime(5000);
    await expect(timedOut).rejects.toThrow("Request timed out.");
  });
});

describe("mezon-js v2.16.4 protocol fields", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it("encodes and decodes co_host and is_external on createEvent and updateEvent", async () => {
    const { client, sent, setReply } = createClientWithMockSend();
    const createReq: ApiCreateEventRequest = {
      clan_id: "10",
      title: "Standup",
      is_external: true,
      co_host: "777",
    };
    setReply(
      tsproto.EventManagement.encode(
        tsproto.EventManagement.fromPartial({
          id: "55",
          clan_id: "10",
          title: "Standup",
          is_external: true,
          co_host: "777",
        }),
      ).finish(),
    );

    const created: ApiEventManagement = await client.createEvent(dummySession, createReq);
    expect(tsproto.CreateEventRequest.decode(sent[0].body)).toMatchObject({
      is_external: true,
      co_host: "777",
    });
    expect(created.co_host).toBe("777");
    expect(created.is_external).toBe(true);

    const updateReq: MezonUpdateEventBody = {
      event_id: "55",
      clan_id: "10",
      co_host: "888",
    };
    setReply(new Uint8Array());
    await client.updateEvent(dummySession, "55", updateReq);
    expect(tsproto.UpdateEventRequest.decode(sent[1].body)).toMatchObject({
      event_id: "55",
      co_host: "888",
    });
  });

  it("encodes and decodes pro_plan and total_members on account and clan APIs", async () => {
    const { client, sent, setReply } = createClientWithMockSend();
    const accountReq: ApiUpdateAccountRequest = {
      banner: "https://cdn.test/b.png",
      pro_plan: true,
    };
    await client.updateAccount(dummySession, accountReq);
    expect(tsproto.UpdateAccountRequest.decode(sent[0].body)).toMatchObject({
      banner: "https://cdn.test/b.png",
      pro_plan: true,
    });

    const clanUpdateReq: MezonUpdateClanDescBody = {
      clan_name: "Mezon",
      pro_plan: true,
    };
    await client.updateClanDesc(dummySession, "10", clanUpdateReq);
    expect(tsproto.UpdateClanDescRequest.decode(sent[1].body)).toMatchObject({
      clan_id: "10",
      pro_plan: true,
    });

    setReply(
      tsproto.ClanDescList.encode(
        tsproto.ClanDescList.fromPartial({
          clandesc: [
            {
              clan_id: "10",
              clan_name: "Mezon",
              pro_plan: true,
              total_members: 128,
            },
          ],
        }),
      ).finish(),
    );
    const list = await client.listClanDescs(dummySession);
    const clan: ApiClanDesc = list.clandesc![0];
    expect(clan.pro_plan).toBe(true);
    expect(clan.total_members).toBe(128);
  });

  it("encodes the clan frame (0 clears it) and join_mode on updateClanDesc and decodes both from listClanDescs", async () => {
    const { client, sent, setReply } = createClientWithMockSend();
    await client.updateClanDesc(dummySession, "10", { clan_name: "Mezon", frame: 5 });
    expect(tsproto.UpdateClanDescRequest.decode(sent[0].body).frame).toBe(5);

    await client.updateClanDesc(dummySession, "10", { clan_name: "Mezon", frame: 0 });
    expect(tsproto.UpdateClanDescRequest.decode(sent[1].body).frame).toBe(0);

    await client.updateClanDesc(dummySession, "10", { clan_name: "Mezon" });
    expect(tsproto.UpdateClanDescRequest.decode(sent[2].body).frame).toBeUndefined();

    await client.updateClanDesc(dummySession, "10", { clan_name: "Mezon", join_mode: 1 });
    expect(tsproto.UpdateClanDescRequest.decode(sent[3].body).join_mode).toBe(1);

    await client.updateClanDesc(dummySession, "10", { clan_name: "Mezon", join_mode: 0 });
    expect(tsproto.UpdateClanDescRequest.decode(sent[4].body).join_mode).toBe(0);
    expect(tsproto.UpdateClanDescRequest.decode(sent[2].body).join_mode).toBeUndefined();

    setReply(
      tsproto.ClanDescList.encode(
        tsproto.ClanDescList.fromPartial({
          clandesc: [{ clan_id: "10", clan_name: "Mezon", pro_plan: true, frame: 7, join_mode: 1 }],
        }),
      ).finish(),
    );
    const list = await client.listClanDescs(dummySession);
    const clan: ApiClanDesc = list.clandesc![0];
    expect(clan.frame).toBe(7);
    expect(clan.join_mode).toBe(1);
  });

  it("decodes pro_plan, join_mode and frame from a clan_updated_event envelope", () => {
    const bytes = rtapi.Envelope.encode(
      rtapi.Envelope.fromPartial({
        clan_updated_event: { clan_id: "10", clan_name: "Mezon", pro_plan: true, join_mode: 1, frame: 5 },
      }),
    ).finish();
    const event = rtapi.Envelope.decode(bytes).clan_updated_event!;
    expect(event.pro_plan).toBe(true);
    expect(event.join_mode).toBe(1);
    expect(event.frame).toBe(5);
  });
});

describe("mezon-js v2.16.6 join mode, frame & pending requests", () => {
  afterEach(() => jest.restoreAllMocks());

  it("encodes and decodes join_mode and frame on updateClanDesc and listClanDescs", async () => {
    const { client, sent, setReply } = createClientWithMockSend();
    await client.updateClanDesc(dummySession, "10", {
      clan_name: "Mezon",
      join_mode: 1,
      frame: 3,
    });
    expect(tsproto.UpdateClanDescRequest.decode(sent[0].body)).toMatchObject({
      clan_id: "10",
      join_mode: 1,
      frame: 3,
    });

    await client.updateClanDesc(dummySession, "10", {
      clan_name: "Mezon",
      join_mode: 0,
    });
    expect(tsproto.UpdateClanDescRequest.decode(sent[1].body)).toMatchObject({
      clan_id: "10",
      join_mode: 0,
    });

    setReply(
      tsproto.ClanDescList.encode(
        tsproto.ClanDescList.fromPartial({
          clandesc: [
            {
              clan_id: "10",
              clan_name: "Mezon",
              join_mode: 1,
              frame: 3,
            },
          ],
        }),
      ).finish(),
    );
    const list = await client.listClanDescs(dummySession);
    expect(list.clandesc![0].join_mode).toBe(1);
    expect(list.clandesc![0].frame).toBe(3);
  });

  it("decodes join_pending on inviteUser and calls listJoinPending / reviewJoinPending", async () => {
    const { client, sent, setReply } = createClientWithMockSend();

    setReply(
      tsproto.InviteUserRes.encode(
        tsproto.InviteUserRes.fromPartial({
          clan_id: "10",
          channel_id: "20",
          clan_name: "Mezon",
          join_pending: true,
        }),
      ).finish(),
    );
    const inviteRes = await client.inviteUser(dummySession, "99");
    expect(inviteRes.join_pending).toBe(true);

    setReply(
      tsproto.ListJoinPendingResponse.encode(
        tsproto.ListJoinPendingResponse.fromPartial({
          items: [
            {
              id: "1001",
              clan_id: "10",
              user_id: "2002",
              username: "alice",
              display_name: "Alice",
              avatar_url: "https://cdn.test/a.png",
              channel_id: "20",
              invite_id: "99",
              create_time_seconds: 1700000000,
            },
          ],
          cursor: "next-cursor",
        }),
      ).finish(),
    );
    const pending = await client.listJoinPending(dummySession, {
      clan_id: "10",
      limit: 25,
      cursor: "",
    });
    expect(sent[1].urlPath).toBe("/mezon.api.Mezon/ListJoinPending");
    expect(tsproto.ListJoinPendingRequest.decode(sent[1].body)).toMatchObject({
      clan_id: "10",
      limit: 25,
    });
    expect(pending.cursor).toBe("next-cursor");
    expect(pending.items).toHaveLength(1);
    expect(pending.items![0].user_id).toBe("2002");

    setReply(
      tsproto.ReviewJoinPendingResponse.encode(
        tsproto.ReviewJoinPendingResponse.fromPartial({
          clan_id: "10",
          user_id: "2002",
          approved: true,
        }),
      ).finish(),
    );
    const reviewed = await client.reviewJoinPending(dummySession, {
      clan_id: "10",
      user_id: "2002",
      approve: true,
    });
    expect(sent[2].urlPath).toBe("/mezon.api.Mezon/ReviewJoinPending");
    expect(tsproto.ReviewJoinPendingRequest.decode(sent[2].body)).toMatchObject({
      clan_id: "10",
      user_id: "2002",
      approve: true,
    });
    expect(reviewed).toMatchObject({
      clan_id: "10",
      user_id: "2002",
      approved: true,
    });
  });

  it("supports direct_voice_access and voice waiting-room RPCs and events", async () => {
    const { client, sent, setReply } = createClientWithMockSend();

    const updateReq: MezonUpdateClanDescBody = {
      clan_name: "Voice Clan",
      direct_voice_access: false,
    };
    await client.updateClanDesc(dummySession, "10", updateReq);
    expect(tsproto.UpdateClanDescRequest.decode(sent[0].body)).toMatchObject({
      clan_id: "10",
      clan_name: "Voice Clan",
      direct_voice_access: false,
    });

    const decodedClan: ApiClanDesc = tsproto.ClanDesc.decode(
      tsproto.ClanDesc.encode(
        tsproto.ClanDesc.fromPartial({
          clan_id: "10",
          clan_name: "Voice Clan",
          direct_voice_access: false,
        }),
      ).finish(),
    );
    expect(decodedClan.direct_voice_access).toBe(false);

    const decodedDefaultClan: ApiClanDesc = tsproto.ClanDesc.decode(
      tsproto.ClanDesc.encode(
        tsproto.ClanDesc.fromPartial({
          clan_id: "11",
          clan_name: "Default Clan",
        }),
      ).finish(),
    );
    expect(decodedDefaultClan.direct_voice_access).toBeUndefined();

    setReply(
      tsproto.GenerateMeetTokenResponse.encode(
        tsproto.GenerateMeetTokenResponse.fromPartial({
          token: "",
          url: "wss://sfu.test/ws",
        }),
      ).finish(),
    );
    const meetRes = await client.generateMeetToken(dummySession, {
      channel_id: "200",
      room_name: "",
      metadata: "Bob;bob.png",
    });
    expect(meetRes.token).toBe("");
    expect(meetRes.url).toBe("wss://sfu.test/ws");

    setReply(
      tsproto.ReviewVoiceJoinResponse.encode(
        tsproto.ReviewVoiceJoinResponse.fromPartial({
          channel_id: "200",
          user_id: "1002",
          approved: true,
        }),
      ).finish(),
    );
    const reviewRes = await client.reviewVoiceJoin(dummySession, {
      channel_id: "200",
      user_id: "1002",
      approve: true,
    });
    expect(sent[2].urlPath).toBe("/mezon.api.Mezon/ReviewVoiceJoin");
    expect(reviewRes).toMatchObject({
      channel_id: "200",
      user_id: "1002",
      approved: true,
    });

    const decodedEnv = rtapi.Envelope.decode(
      rtapi.Envelope.encode(
        rtapi.Envelope.fromPartial({
          voice_join_reviewed_event: {
            clan_id: "10",
            channel_id: "200",
            user_id: "1002",
            reviewer_id: "1001",
            approved: true,
            token: "jwt-token",
            url: "wss://sfu.test/ws",
          },
        }),
      ).finish(),
    );
    expect(decodedEnv.voice_join_reviewed_event).toMatchObject({
      channel_id: "200",
      user_id: "1002",
      approved: true,
      token: "jwt-token",
    });
  });
});

describe("mezon-js Pro avatar frame (user)", () => {
  it("encodes frame on updateAccount, including 0 and -1, and omits it when unset", async () => {
    const { client, sent } = createClientWithMockSend();
    await client.updateAccount(dummySession, { frame: 5 });
    await client.updateAccount(dummySession, { frame: 0 });
    await client.updateAccount(dummySession, { frame: -1 });
    await client.updateAccount(dummySession, { banner: "https://cdn.test/b.png" });
    expect(tsproto.UpdateAccountRequest.decode(sent[0].body).frame).toBe(5);
    expect(tsproto.UpdateAccountRequest.decode(sent[1].body).frame).toBe(0);
    expect(tsproto.UpdateAccountRequest.decode(sent[2].body).frame).toBe(-1);
    expect(tsproto.UpdateAccountRequest.decode(sent[3].body).frame).toBeUndefined();
  });

  it("keeps the user frame in listClanUsers and getAccount", async () => {
    const { client, setReply } = createClientWithMockSend();
    setReply(
      tsproto.ClanUserList.encode(
        tsproto.ClanUserList.fromPartial({
          clan_users: [
            { user: { id: "1", username: "a", pro_plan: true, frame: 7 } },
            { user: { id: "2", username: "b", pro_plan: true, frame: -1 } },
            { user: { id: "3", username: "c" } },
          ],
        }),
      ).finish(),
    );
    const list = await client.listClanUsers(dummySession, "10");
    expect(list.clan_users!.map((u) => u.user!.frame)).toEqual([7, -1, 0]);

    setReply(
      tsproto.Account.encode(
        tsproto.Account.fromPartial({ user: { id: "1", pro_plan: true, frame: 3 }, pro_plan: true }),
      ).finish(),
    );
    const account = await client.getAccount(dummySession);
    expect(account.user!.frame).toBe(3);
  });

  it("decodes the frame on user_profile_updated_event only when it is sent", () => {
    const decode = (frame?: number) =>
      rtapi.Envelope.decode(
        rtapi.Envelope.encode(
          rtapi.Envelope.fromPartial({
            user_profile_updated_event: { user_id: "1", clan_id: "10", frame },
          }),
        ).finish(),
      ).user_profile_updated_event!.frame;
    expect(decode(4)).toBe(4);
    expect(decode(0)).toBe(0);
    expect(decode(-1)).toBe(-1);
    expect(decode(undefined)).toBeUndefined();
  });
});

describe("mezon-js user decoration API", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it("maps ListUserDecorations to 226 and UpdateUserDecoration to 227", () => {
    const transport = new MezonTransport("defaultkey", 5000, "http://127.0.0.1:7350");
    expect(transport.getApiFromPath("ListUserDecorations")).toBe(226);
    expect(transport.getApiFromPath("UpdateUserDecoration")).toBe(227);
  });

  it("encodes and decodes listUserDecorations including frames 5, 0, -1, show_pro_badge and empty list", async () => {
    const { client, sent, setReply } = createClientWithMockSend();
    const expected: ApiUserDecorationList = {
      decorations: [
        {
          user_id: "101",
          frame: 5,
          pro_plan: true,
          show_pro_badge: false,
          clan_badge: undefined,
          profile_clan_badges: [],
        },
        {
          user_id: "102",
          frame: 0,
          pro_plan: false,
          show_pro_badge: true,
          clan_badge: undefined,
          profile_clan_badges: [],
        },
        {
          user_id: "103",
          frame: -1,
          pro_plan: true,
          show_pro_badge: undefined,
          clan_badge: undefined,
          profile_clan_badges: [],
        },
      ],
    };
    setReply(
      tsproto.UserDecorationList.encode(
        tsproto.UserDecorationList.fromPartial(expected),
      ).finish(),
    );

    const res = await client.listUserDecorations(dummySession, ["101", "102", "103"]);
    expect(sent[0].urlPath).toBe("/mezon.api.Mezon/ListUserDecorations");
    expect(tsproto.ListUserDecorationsRequest.decode(sent[0].body)).toEqual({
      user_ids: ["101", "102", "103"],
      clan_id: "0",
    });
    expect(res).toEqual(expected);

    setReply(
      tsproto.UserDecorationList.encode(
        tsproto.UserDecorationList.fromPartial({ decorations: [] }),
      ).finish(),
    );
    const emptyRes = await client.listUserDecorations(dummySession, []);
    expect(tsproto.ListUserDecorationsRequest.decode(sent[1].body)).toEqual({
      user_ids: [],
      clan_id: "0",
    });
    expect(emptyRes).toEqual({ decorations: [] });

    setReply(
      tsproto.UserDecorationList.encode(
        tsproto.UserDecorationList.fromPartial({
          decorations: [
            {
              user_id: "101",
              frame: 5,
              pro_plan: true,
              show_pro_badge: false,
              clan_badge: undefined,
              profile_clan_badges: [],
            },
          ],
        }),
      ).finish(),
    );
    const clanRes = await client.listUserDecorations(dummySession, [], "2114000554567929856");
    expect(tsproto.ListUserDecorationsRequest.decode(sent[2].body)).toEqual({
      user_ids: [],
      clan_id: "2114000554567929856",
    });
    expect(clanRes).toEqual({
      decorations: [
        {
          user_id: "101",
          frame: 5,
          pro_plan: true,
          show_pro_badge: false,
          clan_badge: undefined,
          profile_clan_badges: [],
        },
      ],
    });
  });

  it("encodes and decodes updateUserDecoration for frames 5, 0, -1 and optional show_pro_badge", async () => {
    const { client, sent, setReply } = createClientWithMockSend();
    const cases: Array<{ frame: number; showProBadge?: boolean }> = [
      { frame: 5 },
      { frame: 0, showProBadge: false },
      { frame: -1, showProBadge: true },
    ];
    for (let i = 0; i < cases.length; i++) {
      const { frame, showProBadge } = cases[i];
      const expected: ApiUserDecoration = {
        user_id: "101",
        frame,
        pro_plan: true,
        show_pro_badge: showProBadge,
        clan_badge: undefined,
        profile_clan_badges: [],
      };
      setReply(
        tsproto.UserDecoration.encode(
          tsproto.UserDecoration.fromPartial(expected),
        ).finish(),
      );
      const res = await client.updateUserDecoration(dummySession, frame, showProBadge);
      expect(sent[i].urlPath).toBe("/mezon.api.Mezon/UpdateUserDecoration");
      expect(tsproto.UpdateUserDecorationRequest.decode(sent[i].body)).toEqual({
        frame,
        show_pro_badge: showProBadge,
        clan_badge: undefined,
        profile_clan_badges: undefined,
      });
      expect(res).toEqual(expected);
    }
  });

  it("encodes/decodes user_decoration_updated_event and dispatches to onuserdecorationupdated", async () => {
    for (const [frame, show_pro_badge] of [
      [5, true],
      [0, undefined],
      [-1, false],
    ] as const) {
      const decoded = rtapi.Envelope.decode(
        rtapi.Envelope.encode(
          rtapi.Envelope.fromPartial({
            user_decoration_updated_event: {
              user_id: "101",
              frame,
              pro_plan: frame !== 0,
              show_pro_badge,
            },
          }),
        ).finish(),
      );
      expect(decoded.user_decoration_updated_event).toEqual({
        user_id: "101",
        frame,
        pro_plan: frame !== 0,
        show_pro_badge,
        clan_badge: undefined,
        profile_clan_badges: [],
      });
    }

    const client = new Client("defaultkey", "127.0.0.1", "7350", false, 5000, false);
    const transport = (client as unknown as { transport: MezonTransport }).transport;
    let capturedHandlers: Parameters<MezonTransport["connect"]>[4] | undefined;
    jest
      .spyOn(transport, "connect")
      .mockImplementation((_sid, _url, _cs, _v, handlers) => {
        capturedHandlers = handlers;
        handlers.onOpen({} as Event);
      });

    const connectPromise = client.connect("sid", "127.0.0.1:7350", false, false);
    await connectPromise;

    const received: UserDecorationUpdatedEvent[] = [];
    client.onuserdecorationupdated = (e) => received.push(e);

    const decodedEnv = rtapi.Envelope.decode(
      rtapi.Envelope.encode(
        rtapi.Envelope.fromPartial({
          user_decoration_updated_event: {
            user_id: "101",
            frame: -1,
            pro_plan: true,
            show_pro_badge: false,
            clan_badge: {
              clan_id: "2114000554567929857",
              badge_id: "2114000554567929861",
            },
            profile_clan_badges: [
              { clan_id: "2114000554567929858", badge_id: "2114000554567929862" },
              { clan_id: "2114000554567929859", badge_id: "2114000554567929863" },
            ],
          },
        }),
      ).finish(),
    );
    await capturedHandlers!.onMessage(0, 0, decodedEnv);
    expect(received).toEqual([
      {
        user_id: "101",
        frame: -1,
        pro_plan: true,
        show_pro_badge: false,
        clan_badge: {
          clan_id: "2114000554567929857",
          badge_id: "2114000554567929861",
        },
        profile_clan_badges: [
          { clan_id: "2114000554567929858", badge_id: "2114000554567929862" },
          { clan_id: "2114000554567929859", badge_id: "2114000554567929863" },
        ],
      },
    ]);
    client.disconnect(false);
  });

  it("logs onuserdecorationupdated only when verbose is true", () => {
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
    const client = new Client("defaultkey", "127.0.0.1", "7350", false, 5000, false);
    const evt: UserDecorationUpdatedEvent = {
      user_id: "101",
      frame: 5,
      pro_plan: true,
      clan_badge: undefined,
      profile_clan_badges: [],
    };

    client.verbose = true;
    expect(() => client.onuserdecorationupdated(evt)).not.toThrow();
    expect(logSpy).toHaveBeenCalledWith(evt);

    logSpy.mockClear();
    client.verbose = false;
    client.onuserdecorationupdated(evt);
    expect(logSpy).not.toHaveBeenCalled();
  });
});

describe("mezon-js clan badge API", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it("maps UpdateThreadPrivate to 228, quick reaction to 229-230, and clan badges to 231-232", () => {
    const transport = new MezonTransport("defaultkey", 5000, "http://127.0.0.1:7350");
    expect(transport.getApiFromPath("UpdateThreadPrivate")).toBe(228);
    expect(transport.getApiFromPath("GetQuickReactionSetting")).toBe(229);
    expect(transport.getApiFromPath("UpdateQuickReactionSetting")).toBe(230);
    expect(transport.getApiFromPath("ListClanBadges")).toBe(231);
    expect(transport.getApiFromPath("UpdateClanBadges")).toBe(232);
    expect(transport.getApiFromPath("UpdateMyClanBadges")).toBeUndefined();
  });

  it("encodes request body and decodes response for listClanBadges", async () => {
    const { client, sent, setReply } = createClientWithMockSend();
    const clanIdA = "2114000554567929857";
    const clanIdB = "2114000554567929858";
    const badgeIdA = "2114000554567929861";
    const badgeIdB = "2114000554567929862";
    const badgeIdC = "2114000554567929863";
    expect(BigInt(clanIdA) > BigInt(Number.MAX_SAFE_INTEGER)).toBe(true);
    expect(BigInt(clanIdB) > BigInt(Number.MAX_SAFE_INTEGER)).toBe(true);
    expect(BigInt(badgeIdA) > BigInt(Number.MAX_SAFE_INTEGER)).toBe(true);
    expect(BigInt(badgeIdB) > BigInt(Number.MAX_SAFE_INTEGER)).toBe(true);
    expect(BigInt(badgeIdC) > BigInt(Number.MAX_SAFE_INTEGER)).toBe(true);

    const expected: ApiClanBadgeSetList = {
      sets: [
        {
          clan_id: clanIdA,
          badges: [
            { id: badgeIdA, name: "Founders", icon: 3, color: 1 },
            { id: badgeIdB, name: "Raiders-1", icon: 0, color: 0 },
          ],
        },
        {
          clan_id: clanIdB,
          badges: [{ id: badgeIdC, name: "PRO 9", icon: 7, color: 5 }],
        },
      ],
    };
    setReply(
      tsproto.ClanBadgeSetList.encode(
        tsproto.ClanBadgeSetList.fromPartial(expected),
      ).finish(),
    );

    const res = await client.listClanBadges(dummySession, [clanIdA, clanIdB]);
    expect(sent[0].urlPath).toBe("/mezon.api.Mezon/ListClanBadges");
    expect(tsproto.ListClanBadgesRequest.decode(sent[0].body)).toEqual({
      clan_ids: [clanIdA, clanIdB],
    });
    expect(res).toEqual(expected);
    expect(res.sets[0].clan_id).toBe(clanIdA);
    expect(res.sets[0].badges[0].id).toBe(badgeIdA);

    setReply(
      tsproto.ClanBadgeSetList.encode(
        tsproto.ClanBadgeSetList.fromPartial({ sets: [] }),
      ).finish(),
    );
    const emptyRes = await client.listClanBadges(dummySession, []);
    expect(tsproto.ListClanBadgesRequest.decode(sent[1].body)).toEqual({
      clan_ids: [],
    });
    expect(emptyRes).toEqual({ sets: [] });
  });

  it("encodes request body and decodes stored ClanBadgeSet for updateClanBadges", async () => {
    const { client, sent, setReply } = createClientWithMockSend();
    const clanId = "2114000554567929857";
    const existingBadgeId = "2114000554567929861";
    const assignedBadgeId = "2114000554567929862";
    expect(BigInt(clanId) > BigInt(Number.MAX_SAFE_INTEGER)).toBe(true);
    expect(BigInt(existingBadgeId) > BigInt(Number.MAX_SAFE_INTEGER)).toBe(true);
    expect(BigInt(assignedBadgeId) > BigInt(Number.MAX_SAFE_INTEGER)).toBe(true);

    const reqBadges = [
      { id: existingBadgeId, name: "Core Team", icon: 4, color: 2 },
      { id: "0", name: "Newcomer", icon: 0, color: 0 },
    ];
    const storedSet: ApiClanBadgeSet = {
      clan_id: clanId,
      badges: [
        { id: existingBadgeId, name: "Core Team", icon: 4, color: 2 },
        { id: assignedBadgeId, name: "Newcomer", icon: 0, color: 0 },
      ],
    };

    const cases: Array<{
      req: { clan_id: string; badges: typeof reqBadges };
      reply: ApiClanBadgeSet;
    }> = [
      { req: { clan_id: clanId, badges: reqBadges }, reply: storedSet },
      { req: { clan_id: clanId, badges: [] }, reply: { clan_id: clanId, badges: [] } },
    ];

    for (let i = 0; i < cases.length; i++) {
      setReply(
        tsproto.ClanBadgeSet.encode(
          tsproto.ClanBadgeSet.fromPartial(cases[i].reply),
        ).finish(),
      );
      const res = await client.updateClanBadges(dummySession, cases[i].req);
      expect(sent[i].urlPath).toBe("/mezon.api.Mezon/UpdateClanBadges");
      expect(tsproto.UpdateClanBadgesRequest.decode(sent[i].body)).toEqual(cases[i].req);
      expect(res).toEqual(cases[i].reply);
      if (i === 0) {
        expect(res.badges[1].id).toBe(assignedBadgeId);
      }
    }
  });

  it("saves the frame and the badges with one call; what is left out stays out of the request", async () => {
    const { client, sent, setReply } = createClientWithMockSend();
    const badge = { clan_id: "2114000554567929857", badge_id: "2114000554567929861" };
    const other = { clan_id: "2114000554567929858", badge_id: "2114000554567929863" };
    const none = { clan_id: "0", badge_id: "0" };
    const cases = [
      { args: [], request: {} },
      { args: [true], request: { show_pro_badge: true } },
      { args: [undefined, badge, [other, badge]], request: { clan_badge: badge, profile_clan_badges: { refs: [other, badge] } } },
      { args: [false, null], request: { show_pro_badge: false, clan_badge: none } },
      { args: [undefined, none], request: { clan_badge: none } },
      { args: [undefined, undefined, []], request: { profile_clan_badges: { refs: [] } } },
    ] as const;
    for (let i = 0; i < cases.length; i++) {
      const expected: ApiUserDecoration = {
        user_id: "2114000554567929860",
        frame: 2,
        pro_plan: true,
        show_pro_badge: false,
        clan_badge: badge,
        profile_clan_badges: [other, badge],
      };
      setReply(tsproto.UserDecoration.encode(tsproto.UserDecoration.fromPartial(expected)).finish());
      const [showProBadge, clanBadge, profileClanBadges] = cases[i].args as unknown as [
        boolean | undefined,
        ApiClanBadgeRef | null | undefined,
        ApiClanBadgeRef[] | undefined,
      ];
      const res = await client.updateUserDecoration(dummySession, 2, showProBadge, clanBadge, profileClanBadges);
      expect(sent[i].urlPath).toBe("/mezon.api.Mezon/UpdateUserDecoration");
      expect(tsproto.UpdateUserDecorationRequest.decode(sent[i].body)).toEqual({
        frame: 2,
        show_pro_badge: undefined,
        clan_badge: undefined,
        profile_clan_badges: undefined,
        ...cases[i].request,
      });
      expect(res).toEqual(expected);
    }
  });

  it("encodes/decodes clan_badges_updated_event (111) and dispatches to onclanbadgesupdated with ids above 2^53 unchanged", async () => {
    const clanId = "2114000554567929857";
    const badgeIdA = "2114000554567929861";
    const badgeIdB = "2114000554567929862";
    expect(BigInt(clanId) > BigInt(Number.MAX_SAFE_INTEGER)).toBe(true);
    expect(BigInt(badgeIdA) > BigInt(Number.MAX_SAFE_INTEGER)).toBe(true);
    expect(BigInt(badgeIdB) > BigInt(Number.MAX_SAFE_INTEGER)).toBe(true);

    const client = new Client("defaultkey", "127.0.0.1", "7350", false, 5000, false);
    const transport = (client as unknown as { transport: MezonTransport }).transport;
    let capturedHandlers: Parameters<MezonTransport["connect"]>[4] | undefined;
    jest
      .spyOn(transport, "connect")
      .mockImplementation((_sid, _url, _cs, _v, handlers) => {
        capturedHandlers = handlers;
        handlers.onOpen({} as Event);
      });

    await client.connect("sid", "127.0.0.1:7350", false, false);

    const received: ClanBadgesUpdatedEvent[] = [];
    client.onclanbadgesupdated = (set) => received.push(set);

    const expectedSet: ClanBadgesUpdatedEvent = {
      clan_id: clanId,
      badges: [
        { id: badgeIdA, name: "Founders", icon: 5, color: 3 },
        { id: badgeIdB, name: "VIP", icon: 2, color: 8 },
      ],
    };

    const decodedEnv = rtapi.Envelope.decode(
      rtapi.Envelope.encode(
        rtapi.Envelope.fromPartial({
          clan_badges_updated_event: expectedSet,
        }),
      ).finish(),
    );
    await capturedHandlers!.onMessage(0, 0, decodedEnv);
    expect(received).toEqual([expectedSet]);
    expect(received[0].clan_id).toBe(clanId);
    expect(received[0].badges[0].id).toBe(badgeIdA);
    expect(received[0].badges[1].id).toBe(badgeIdB);
    client.disconnect(false);
  });

  it("logs onclanbadgesupdated only when verbose is true", () => {
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
    const client = new Client("defaultkey", "127.0.0.1", "7350", false, 5000, false);
    const set: ClanBadgesUpdatedEvent = {
      clan_id: "2114000554567929857",
      badges: [{ id: "2114000554567929861", name: "Founders", icon: 5, color: 3 }],
    };

    client.verbose = true;
    expect(() => client.onclanbadgesupdated(set)).not.toThrow();
    expect(logSpy).toHaveBeenCalledWith(set);

    logSpy.mockClear();
    client.verbose = false;
    client.onclanbadgesupdated(set);
    expect(logSpy).not.toHaveBeenCalled();
  });
});

describe("mezon-js quick reaction setting API", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  const emojiId = "2114000554567929857";

  it("maps GetQuickReactionSetting to 229 and UpdateQuickReactionSetting to 230", () => {
    const transport = new MezonTransport("defaultkey", 5000, "http://127.0.0.1:7350");
    expect(transport.getApiFromPath("GetQuickReactionSetting")).toBe(229);
    expect(transport.getApiFromPath("UpdateQuickReactionSetting")).toBe(230);
  });

  it("tells a preference that was never saved from one that is turned off", async () => {
    const { client, sent, setReply } = createClientWithMockSend();

    setReply(new Uint8Array());
    expect(await client.getQuickReactionSetting(dummySession)).toEqual({
      enabled: undefined,
      emoji_id: "0",
      emoji_shortname: "",
    });
    expect(sent[0].urlPath).toBe("/mezon.api.Mezon/GetQuickReactionSetting");

    const off: ApiQuickReactionSetting = {
      enabled: false,
      emoji_id: emojiId,
      emoji_shortname: ":wave:",
    };
    setReply(tsproto.QuickReactionSetting.encode(off as tsproto.QuickReactionSetting).finish());
    expect(await client.getQuickReactionSetting(dummySession)).toEqual(off);
  });

  it("sends the whole preference and defaults to the heart without an emoji", async () => {
    const { client, sent, setReply } = createClientWithMockSend();
    const cases = [
      {
        request: { enabled: false, emoji_id: emojiId, emoji_shortname: ":wave:" },
        body: { enabled: false, emoji_id: emojiId, emoji_shortname: ":wave:" },
      },
      { request: { enabled: true }, body: { enabled: true, emoji_id: "0", emoji_shortname: "" } },
    ];
    for (let i = 0; i < cases.length; i++) {
      setReply(tsproto.QuickReactionSetting.encode(cases[i].body).finish());
      const res = await client.updateQuickReactionSetting(dummySession, cases[i].request);
      expect(sent[i].urlPath).toBe("/mezon.api.Mezon/UpdateQuickReactionSetting");
      expect(tsproto.QuickReactionSetting.decode(sent[i].body)).toEqual(cases[i].body);
      expect(res).toEqual(cases[i].body);
    }
  });

  it("rejects when the server refuses the update", async () => {
    const { client, setReply } = createClientWithMockSend();
    setReply(new Uint8Array(), 3);
    await expect(
      client.updateQuickReactionSetting(dummySession, { enabled: true }),
    ).rejects.toMatchObject({ code: 3 });
  });

  it("dispatches quick_reaction_setting_event to onquickreactionsettingupdated", async () => {
    const client = new Client("defaultkey", "127.0.0.1", "7350", false, 5000, false);
    const transport = (client as unknown as { transport: MezonTransport }).transport;
    let capturedHandlers: Parameters<MezonTransport["connect"]>[4] | undefined;
    jest
      .spyOn(transport, "connect")
      .mockImplementation((_sid, _url, _cs, _v, handlers) => {
        capturedHandlers = handlers;
        handlers.onOpen({} as Event);
      });
    await client.connect("sid", "127.0.0.1:7350", false, false);

    const received: ApiQuickReactionSetting[] = [];
    client.onquickreactionsettingupdated = (setting) => received.push(setting);

    const setting = { enabled: false, emoji_id: emojiId, emoji_shortname: ":wave:" };
    const envelope = rtapi.Envelope.decode(
      rtapi.Envelope.encode(
        rtapi.Envelope.fromPartial({ quick_reaction_setting_event: setting }),
      ).finish(),
    );
    await capturedHandlers!.onMessage(0, 0, envelope);
    expect(received).toEqual([setting]);
    client.disconnect(false);
  });
});


describe("share URLs", () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it("decodes the protocol tags on account, meeting and invite responses", async () => {
    const { client, setReply } = createClientWithMockSend();
    const url = "https://s.mezon.ai/abc";
    const bytes = Buffer.from(url);
    const reply = (tag: number, prefix: number[] = []) =>
      setReply(new Uint8Array([...prefix, tag, bytes.length, ...bytes]));

    reply(98);
    expect((await client.getAccount(dummySession)).short_url).toBe(url);
    reply(50);
    expect((await client.createExternalMezonMeet(dummySession)).short_url).toBe(url);
    reply(106);
    expect((await client.inviteUser(dummySession, "42")).short_url).toBe(url);
    reply(66, [48, 123]);
    const link = await client.createLinkInviteUser(dummySession, { clan_id: "10", channel_id: "20" });
    expect(link.short_url).toBe(url);
    expect(link.expiry_time_seconds).toBe(123);
  });

  it("keeps legacy IDs without a short URL", () => {
    const bytes = new Uint8Array([8, 42]);
    expect(tsproto.InviteUserRes.decode(bytes)).toMatchObject({ clan_id: "42", short_url: "" });
    expect(tsproto.LinkInviteUser.decode(bytes)).toMatchObject({ clan_id: "42", short_url: "" });
    expect(tsproto.GenerateMezonMeetResponse.decode(bytes)).toMatchObject({ meet_id: "42", short_url: "" });
    expect(tsproto.Account.decode(new Uint8Array()).short_url).toBe("");
  });
});

describe("mezon-js external meet waiting room", () => {
  const originalFetch = globalThis.fetch;
  const fetchMock = jest.fn();

  beforeEach(() => {
    jest.useFakeTimers();
    fetchMock.mockReset();
    globalThis.fetch = fetchMock as unknown as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  const replyWith = (bytes: Uint8Array) =>
    fetchMock.mockResolvedValue({ ok: true, arrayBuffer: async () => Uint8Array.from(bytes).buffer });

  it("sends the session so hosts can join directly, and nothing for guests", async () => {
    const { client } = createClientWithMockSend();
    replyWith(
      tsproto.GenerateMeetTokenExternalResponse.encode(
        tsproto.GenerateMeetTokenExternalResponse.fromPartial({ guest_user_id: "9007199254740993", url: "wss://sfu.test/ws" }),
      ).finish(),
    );

    const waiting = await client.generateMeetTokenExternal("code", "bob", "Bob;", true);
    expect(waiting).toMatchObject({ token: "", guest_user_id: "9007199254740993" });
    await client.generateMeetTokenExternal("code", "bob", "Bob;", false, { token: "jwt", session_id: "sid" });
    await client.generateMeetTokenExternal("code", "bob", "Bob;", false, { token: "jwt" });

    const bearers = fetchMock.mock.calls.map(([, init]) => init.headers["Authorization"]);
    expect(bearers).toEqual([undefined, "Bearer sid", "Bearer jwt"]);
  });

  it("reads the join status of a waiting guest", async () => {
    const { client } = createClientWithMockSend();
    replyWith(
      tsproto.GetMeetJoinStatusResponse.encode(
        tsproto.GetMeetJoinStatusResponse.fromPartial({ status: 1, token: "sfu", url: "wss://sfu.test/ws" }),
      ).finish(),
    );

    const res = await client.getMeetJoinStatus("a:b", "9007199254740993");
    expect(res).toEqual({ status: MeetJoinStatus.APPROVED, token: "sfu", url: "wss://sfu.test/ws" });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toContain("/v2/meet/external/a%3Ab/status");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body)).toEqual({ guest_user_id: "9007199254740993" });

    replyWith(new Uint8Array());
    expect((await client.getMeetJoinStatus("a:b", "1")).status).toBe(MeetJoinStatus.WAITING);
  });

  it("lists the guests waiting for a host", async () => {
    const { client, transport, sent, setReply } = createClientWithMockSend();
    expect(transport.getApiFromPath("ListVoiceJoinWaiting")).toBe(233);
    const user = { user_id: "77", username: "bob", display_name: "Bob", avatar: "", create_time_seconds: "1700000000" };
    setReply(
      tsproto.ListVoiceJoinWaitingResponse.encode(
        tsproto.ListVoiceJoinWaitingResponse.fromPartial({ channel_id: "200", users: [user] }),
      ).finish(),
    );

    const res = await client.listVoiceJoinWaiting(dummySession, { channel_id: "200" });
    expect(res).toEqual({ channel_id: "200", users: [user] });
    expect(sent[0].urlPath).toBe("/mezon.api.Mezon/ListVoiceJoinWaiting");
    expect(tsproto.ListVoiceJoinWaitingRequest.decode(sent[0].body)).toEqual({ channel_id: "200" });
  });
});

describe("mezon-js listRoleUsers paging", () => {
  afterEach(() => jest.restoreAllMocks());

  it("sends the page number and limit as field 2 and 3 of ListRoleUsersRequest", async () => {
    const { client, sent, setReply } = createClientWithMockSend();
    const user = { id: "77", username: "bob", display_name: "Bob", avatar_url: "", online: false };
    setReply(tsproto.RoleUserList.encode(tsproto.RoleUserList.fromPartial({ role_users: [user] })).finish());

    const res = await client.listRoleUsers(dummySession, "500", 100, 2);
    expect(res.role_users).toEqual([expect.objectContaining(user)]);
    expect(sent[0].urlPath).toBe("/mezon.api.Mezon/ListRoleUsers");
    expect(tsproto.ListRoleUsersRequest.decode(sent[0].body)).toEqual({ role_id: "500", limit: 100, page: 2 });

    await client.listRoleUsers(dummySession, "500");
    expect(tsproto.ListRoleUsersRequest.decode(sent[1].body)).toEqual({ role_id: "500", limit: 0, page: 0 });
  });
});

describe("mezon-js listClanUsers paging", () => {
  afterEach(() => jest.restoreAllMocks());

  it("sends page as field 2 and limit as field 3 and maps total_count/has_more", async () => {
    const { client, sent, setReply } = createClientWithMockSend();
    setReply(
      tsproto.ClanUserList.encode(
        tsproto.ClanUserList.fromPartial({
          clan_users: [{ user: { id: "1001", username: "late" } }],
          clan_id: "10",
          total_count: 5048,
          has_more: true,
        }),
      ).finish(),
    );

    const res = await client.listClanUsers(dummySession, "10", 100, 11);
    expect(res.clan_users!.map((u) => u.user!.id)).toEqual(["1001"]);
    expect(res.total_count).toBe(5048);
    expect(res.has_more).toBe(true);
    expect(sent[0].urlPath).toBe("/mezon.api.Mezon/ListClanUsers");
    expect(tsproto.ListClanUsersRequest.decode(sent[0].body)).toEqual({ clan_id: "10", page: 11, limit: 100 });

    await client.listClanUsers(dummySession, "10");
    expect(sent[1].body).toEqual(tsproto.ListClanUsersRequest.encode({ clan_id: "10", page: 0, limit: 0 }).finish());
    expect(tsproto.ListClanUsersRequest.decode(sent[1].body)).toEqual({ clan_id: "10", page: 0, limit: 0 });
  });

  it("keeps slot 45 reserved after removing ListUserOnline", () => {
    const { transport } = createClientWithMockSend();
    expect(transport.getApiFromPath("ListUserOnline")).toBeUndefined();
    expect(transport.getApiFromPath("ListChannelVoiceUsers")).toBe(44);
    expect(transport.getApiFromPath("ListNotifications")).toBe(46);
    expect(transport.getApiFromPath("ListVoiceJoinWaiting")).toBe(233);
    expect(transport.getApiFromPath("GetClanUserById")).toBe(234);
    expect((Client.prototype as unknown as Record<string, unknown>).listUserOnline).toBeUndefined();
  });

  it("sends GetClanUserById (API 234) and maps single clan member", async () => {
    const { client, transport, sent, setReply } = createClientWithMockSend();
    expect(transport.getApiFromPath("GetClanUserById")).toBe(234);
    setReply(
      tsproto.ClanUserList.encode(
        tsproto.ClanUserList.fromPartial({
          clan_users: [
            {
              user: {
                id: "1004",
                username: "target",
                display_name: "Target User",
                avatar_url: "u.png",
                edge_count: 3,
                pro_plan: true,
                frame: 7,
              },
              clan_nick: "TargetNick",
              clan_avatar: "c.png",
              role_id: ["501"],
            },
          ],
          clan_id: "10",
          total_count: 1,
          has_more: false,
        }),
      ).finish(),
    );

    const res = await client.getClanUserById(dummySession, "10", "1004");
    expect(sent[0].urlPath).toBe("/mezon.api.Mezon/GetClanUserById");
    expect(tsproto.GetClanUserByIdRequest.decode(sent[0].body)).toEqual({ clan_id: "10", user_id: "1004" });
    expect(res.clan_id).toBe("10");
    expect(res.total_count).toBe(1);
    expect(res.has_more).toBe(false);
    expect(res.clan_users).toHaveLength(1);
    expect(res.clan_users![0]).toMatchObject({
      clan_nick: "TargetNick",
      clan_avatar: "c.png",
      role_id: ["501"],
      user: {
        id: "1004",
        username: "target",
        display_name: "Target User",
        edge_count: 3,
        pro_plan: true,
        frame: 7,
      },
    });
  });

  it("keeps slot 15 reserved after removing EmojiRecentList", () => {
    const { transport } = createClientWithMockSend();
    expect(transport.getApiFromPath("EmojiRecentList")).toBeUndefined();
    expect(transport.getApiFromPath("GetListEmojisByUserId")).toBe(16);
    expect((Client.prototype as unknown as Record<string, unknown>).emojiRecentList).toBeUndefined();
  });

  it("preserves voice participant names, avatars, peer_ids, and device_types in listChannelVoiceUsers", async () => {
    const { client, sent, setReply } = createClientWithMockSend();
    setReply(
      tsproto.VoiceChannelUserList.encode(
        tsproto.VoiceChannelUserList.fromPartial({
          voice_channel_users: [
            {
              channel_id: "500",
              room_name: "voice-room",
              user_ids: ["1001", "1001", "1002"],
              share_screen_ids: ["1002"],
              peer_ids: [11, 12, 13],
              names: ["Alice Clan", "Alice Clan", "Bob Display"],
              avatars: ["https://cdn/alice.png", "https://cdn/alice.png", "https://cdn/bob.png"],
              device_types: ["desktop", "mobile", "desktop"],
            },
          ],
        }),
      ).finish(),
    );

    const res = await client.listChannelVoiceUsers(dummySession, "10", 50);
    expect(sent[0].urlPath).toBe("/mezon.api.Mezon/ListChannelVoiceUsers");
    expect(res.voice_channel_users).toHaveLength(1);
    expect(res.voice_channel_users![0]).toEqual({
      id: undefined,
      channel_id: "500",
      room_name: "voice-room",
      user_ids: ["1001", "1001", "1002"],
      share_screen_ids: ["1002"],
      peer_ids: [11, 12, 13],
      names: ["Alice Clan", "Alice Clan", "Bob Display"],
      avatars: ["https://cdn/alice.png", "https://cdn/alice.png", "https://cdn/bob.png"],
      device_types: ["desktop", "mobile", "desktop"],
    });
  });

  it("preserves peer_id and device_type in VoiceJoinedEvent and VoiceLeavedEvent dispatch", async () => {
    const client = new Client("defaultkey", "127.0.0.1", "7350", false, 5000, false);
    const transport = (client as unknown as { transport: MezonTransport }).transport;
    let capturedHandlers: Parameters<MezonTransport["connect"]>[4] | undefined;
    jest
      .spyOn(transport, "connect")
      .mockImplementation((_sid, _url, _cs, _v, handlers) => {
        capturedHandlers = handlers;
        handlers.onOpen({} as Event);
      });

    await client.connect("sid", "127.0.0.1:7350", false, false);

    const joinedEvents: VoiceJoinedEvent[] = [];
    const leavedEvents: VoiceLeavedEvent[] = [];
    client.onvoicejoined = (ev) => joinedEvents.push(ev);
    client.onvoiceleaved = (ev) => leavedEvents.push(ev);

    const joinedEnv = rtapi.Envelope.decode(
      rtapi.Envelope.encode(
        rtapi.Envelope.fromPartial({
          voice_joined_event: {
            clan_id: "10",
            clan_name: "Clan",
            id: "j1",
            participant: "Alice",
            user_id: "1001",
            voice_channel_label: "Voice",
            voice_channel_id: "500",
            last_screenshot: "https://cdn/alice.png",
            peer_id: 12,
            device_type: "mobile",
          },
        }),
      ).finish(),
    );
    const leavedEnv = rtapi.Envelope.decode(
      rtapi.Envelope.encode(
        rtapi.Envelope.fromPartial({
          voice_leaved_event: {
            id: "l1",
            clan_id: "10",
            voice_channel_id: "500",
            voice_user_id: "1001",
            peer_id: 12,
            device_type: "mobile",
          },
        }),
      ).finish(),
    );

    await capturedHandlers!.onMessage(0, 0, joinedEnv);
    await capturedHandlers!.onMessage(0, 0, leavedEnv);

    expect(joinedEvents).toEqual([
      {
        clan_id: "10",
        clan_name: "Clan",
        id: "j1",
        participant: "Alice",
        user_id: "1001",
        voice_channel_label: "Voice",
        voice_channel_id: "500",
        last_screenshot: "https://cdn/alice.png",
        peer_id: 12,
        device_type: "mobile",
      },
    ]);
    expect(leavedEvents).toEqual([
      {
        id: "l1",
        clan_id: "10",
        voice_channel_id: "500",
        voice_user_id: "1001",
        peer_id: 12,
        device_type: "mobile",
      },
    ]);
    client.disconnect(false);
  });

  it("preserves participant and avatar in listStreamingChannelUsers", async () => {
    const { client, sent, setReply } = createClientWithMockSend();
    setReply(
      tsproto.StreamingChannelUserList.encode(
        tsproto.StreamingChannelUserList.fromPartial({
          streaming_channel_users: [
            {
              id: "1",
              channel_id: "600",
              user_id: "1003",
              participant: "Streamer Carol",
              avatar: "https://cdn/carol.png",
              is_publisher: true,
            },
          ],
        }),
      ).finish(),
    );

    const res = await client.listStreamingChannelUsers(dummySession, "10", "600", 10);
    expect(sent[0].urlPath).toBe("/mezon.api.Mezon/ListStreamingChannelUsers");
    expect(res.streaming_channel_users).toEqual([
      {
        id: "1",
        channel_id: "600",
        user_id: "1003",
        participant: "Streamer Carol",
        avatar: "https://cdn/carol.png",
        is_publisher: true,
      },
    ]);
  });

  it("encodes sha256 in uploadAttachmentFile, multipartUploadAttachmentFile, and uploadBatchAttachmentFile", async () => {
    const { client, sent, setReply } = createClientWithMockSend();
    const sha256 = "a".repeat(64);
    const sha256Second = "b".repeat(64);

    setReply(
      tsproto.UploadAttachment.encode(
        tsproto.UploadAttachment.fromPartial({ filename: "f1.bin", url: "", type_cdn: 1 }),
      ).finish(),
    );
    await client.uploadAttachmentFile(dummySession, {
      channel_id: "500",
      filename: "f1.bin",
      size: 12,
      sha256,
    });
    expect(sent[0].urlPath).toBe("/mezon.api.Mezon/UploadAttachmentFile");
    expect(tsproto.UploadAttachmentRequest.decode(sent[0].body).sha256).toBe(sha256);

    setReply(
      tsproto.MultipartUploadAttachment.encode(
        tsproto.MultipartUploadAttachment.fromPartial({ filename: "mp.bin", upload_id: "", urls: [], type_cdn: 1 }),
      ).finish(),
    );
    await client.multipartUploadAttachmentFile(dummySession, {
      channel_id: "500",
      filename: "mp.bin",
      size: 100,
      part_count: 2,
      sha256,
    });
    expect(sent[1].urlPath).toBe("/mezon.api.Mezon/MultipartUploadAttachmentFileStart");
    expect(tsproto.UploadAttachmentRequest.decode(sent[1].body).sha256).toBe(sha256);

    setReply(
      tsproto.UploadAttachmentBatch.encode(
        tsproto.UploadAttachmentBatch.fromPartial({
          uploaded_files: [
            { filename: "b1.bin", url: "", type_cdn: 1 },
            { filename: "b2.bin", url: "https://cdn/b2", type_cdn: 1 },
          ],
        }),
      ).finish(),
    );
    await client.uploadBatchAttachmentFile(dummySession, {
      upload_files: [
        { channel_id: "500", filename: "b1.bin", size: 12, sha256 },
        { channel_id: "500", filename: "b2.bin", size: 24, sha256: sha256Second },
      ],
    });
    expect(sent[2].urlPath).toBe("/mezon.api.Mezon/UploadBatchAttachmentFile");
    const decodedBatch = tsproto.UploadBatchAttachmentRequest.decode(sent[2].body);
    expect(decodedBatch.upload_files.map((f) => f.sha256)).toEqual([sha256, sha256Second]);
  });
});
