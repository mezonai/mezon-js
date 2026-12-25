import { ErrorEvent, CloseEvent } from "ws";
import {
  DEFAULT_API_QUEUE_DELAY_MS,
  MezonApi,
} from "../../api";
import {
  ApiNameEnum,
  ChannelStreamMode,
  ChannelType,
  Events,
} from "../../constants";
import { ChannelMessageUpdate } from "../../rtapi/realtime";
import { MezonTransport } from "../../socket";
import {
  MAX_SEND_FRAME_LENGTH,
  MezonNetworkAdapter,
  assertFrameFits,
  sendFrameLength,
} from "../../transport/abridged_tcp_adapter";
import { Session } from "../../session";
import { Clan } from "../structures/Clan";
import {
  ApiClanDesc,
  ChannelMessageAck,
  EphemeralMessageData,
  ReactMessageData,
  RemoveMessageData,
  ReplyMessageData,
  SentMessagePart,
  UpdateMessageData,
} from "../../interfaces";
import { AsyncThrottleQueue } from "../utils/AsyncThrottleQueue";
import { MessageDatabase } from "../../sqlite/MessageDatabase";
import { MezonClientCore } from "../client/MezonClientCore";
import {
  formatErrorMessage,
  parseTcpUrl,
  sleep,
} from "../../utils/helper";
import {
  MAX_PART_BYTES,
  MIN_PART_BYTES,
  assertTextLength,
  shortenQuote,
  splitMessage,
} from "../../utils/split_message";

const LARGEST_CID = 0xffff;

type JoinData = {
  clan_id: string;
  channel_id: string;
  channel_type?: number;
  mode: number;
  is_public: boolean;
};

function chatFrameLength(message: ReplyMessageData): number {
  return sendFrameLength({
    cid: LARGEST_CID,
    channel_message_send: {
      ...message,
      content: JSON.stringify(message.content),
    },
  });
}

function ephemeralFrameLength(message: EphemeralMessageData): number {
  return sendFrameLength({
    cid: LARGEST_CID,
    ephemeral_message_send: {
      receiver_ids: ([] as string[]).concat(message.receiver_id),
      message: {
        ...message,
        id: message.message_id,
        content: JSON.stringify(message.content),
      },
    },
  });
}

function updateFrameLength(message: UpdateMessageData): number {
  return sendFrameLength({
    cid: LARGEST_CID,
    api_request_event: {
      api_index: ApiNameEnum.UpdateChannelMessage,
      api_name: "UpdateChannelMessage",
      body: ChannelMessageUpdate.encode(
        ChannelMessageUpdate.fromPartial({
          ...message,
          content: JSON.stringify(message.content),
          hide_editted: message.hideEditted,
        } as any),
      ).finish(),
    },
  });
}

export class SocketManager {
  [key: string]: any;
  private socket: MezonTransport;
  private isHardDisconnect: boolean | undefined;
  private isRetrying = false;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private eventsBound = false;
  private readonly longWrites = new Map<string, Promise<void>>();
  private readonly joins = new Map<string, Promise<unknown>>();
  constructor(
    private apiClient: MezonApi,
    private messageQueue: AsyncThrottleQueue,
    private client: MezonClientCore,
    private messageDB: MessageDatabase,
    private tcp_url: string = "",
  ) {
    this.socket = this.createTransport();
    this.apiClient.setTransport(this.socket);
  }

  private createTransport() {
    const { host, port } = parseTcpUrl(this.tcp_url);
    if (!host) {
      throw new Error(
        `Invalid tcp_url "${this.tcp_url}": missing host. Expected "host:port" or hostname.`,
      );
    }
    return new MezonTransport(
      host,
      port,
      false,
      new MezonNetworkAdapter(),
      MezonTransport.DefaultSendTimeoutMs,
      this.messageDB,
    );
  }

  createSocket() {
    this.socket = this.createTransport();
    this.apiClient.setTransport(this.socket);
    this.eventsBound = false;
  }

  updateEndpoint(tcpUrl: string): boolean {
    if (!tcpUrl || tcpUrl === this.tcp_url) {
      return false;
    }
    try {
      if (this.socket?.isOpen()) {
        this.socket.close();
      }
    } catch { }
    this.tcp_url = tcpUrl;
    this.createSocket();
    return true;
  }

  getSocket() {
    return this.socket;
  }

  async connect(sockSession: Session) {
    this.isHardDisconnect = false;
    if (this.socket.isOpen()) return sockSession;
    const session = await this.socket.connect(sockSession, true);
    return session;
  }

  closeSocket() {
    this.isHardDisconnect = true;
    this.clearRetryTimer();
    this.socket.close();
  }

  private clearRetryTimer() {
    if (this.retryTimer !== undefined) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
  }

  isOpen(): boolean {
    return this.socket.isOpen();
  }

  async onerror(evt: ErrorEvent) {
    console.log("onerror", evt);
    if (this.isHardDisconnect) return;
    await this.retriesConnect();
  }

  onheartbeattimeout() {
    console.log("[mezon-sdk] Heartbeat timeout.");
  }

  ondisconnect(e: CloseEvent) {
    console.log("[mezon-sdk] Disconnected!", e?.reason);
    if (this.isHardDisconnect) return;
    this.retriesConnect();
  }

  async connectSocket(sessionToken: string) {
    if (!this.eventsBound) {
      ["ondisconnect", "onerror", "onheartbeattimeout"].forEach((event) => {
        this.socket[event] = (this[event as keyof this] as Function).bind(
          this,
        );
      });

      for (const event in Events) {
        const key = Events[event as keyof typeof Events].toString();
        this.socket.socketEvents.on(key, (...args: any[]) => {
          this.client.emit(key, ...args);
        });
      }

      this.eventsBound = true;
    }

    await this.runClanInitPipeline(sessionToken);
  }

  private async runClanInitPipeline(sessionToken: string) {
    let clanList: ApiClanDesc[] = [];

    try {
      clanList = await this.fetchClanList(sessionToken);
    } catch (error) {
      throw new Error(
        `[mezon-sdk] listClanDescs failed: ${formatErrorMessage(error)}`,
      );
    }
    await sleep(1000);
    this.ensureClanObjects(clanList, sessionToken);
    console.log("[mezon-sdk] Waiting for initing data channel clans...");
    const failedClanInits: ApiClanDesc[] = [];
    for (const clan of clanList) {
      const success = await this.initClanChannelsAndJoin(clan);
      if (!success) failedClanInits.push(clan);
    }

    let pendingRetries = failedClanInits;
    for (let attempt = 1; attempt <= 5 && pendingRetries.length > 0; attempt++) {
      this.apiClient.setQueueDelay(DEFAULT_API_QUEUE_DELAY_MS + 500 * attempt);
      const stillFailed: ApiClanDesc[] = [];
      for (const clan of pendingRetries) {
        const success = await this.initClanChannelsAndJoin(clan);
        if (!success) stillFailed.push(clan);
      }
      pendingRetries = stillFailed;
    }
  }

  private async fetchClanList(sessionToken: string): Promise<ApiClanDesc[]> {
    const clans = await this.apiClient.listClanDescs(sessionToken);
    const clanList = [...(clans?.clandesc ?? [])];
    clanList.unshift({ clan_id: "0", clan_name: "" });
    return clanList;
  }

  private ensureClanObjects(
    clanList: ApiClanDesc[],
    sessionToken: string,
  ): void {
    for (const clan of clanList) {
      if (!clan.clan_id) continue;

      const existingClan = this.client.clans.get(clan.clan_id);
      if (existingClan) {
        existingClan.updateFromDesc(clan, sessionToken);
        continue;
      }

      const clanObj = new Clan(
        {
          id: clan.clan_id,
          name: clan?.clan_name ?? "unknown",
          welcome_channel_id: clan?.welcome_channel_id ?? "",
          clan_name: clan.clan_name ?? "",
        },
        this.client,
        this.apiClient,
        this,
        sessionToken,
        this.messageQueue,
        this.messageDB,
      );
      this.client.clans.set(clan.clan_id, clanObj);
    }
  }

  /** Join the DM clan ("0") after DM channels have been fetched and cached. */
  async joinDmClanChat(): Promise<void> {
    await this.socket.joinClanChat("0", true);
  }

  private async initClanChannelsAndJoin(clan: ApiClanDesc): Promise<boolean> {
    if (!clan.clan_id) return true;

    try {
      if (clan.clan_id === "0") {
        return true;
      }

      const clanObj = this.client.clans.get(clan.clan_id);
      if (!clanObj) return false;

      await clanObj.reloadChannels();
      await sleep(50);
      try {
        await this.socket.joinClanChat(clan.clan_id);
      } catch (error) {
        console.log("[mezon-sdk] joinClanChat failed!", error);
        return false;
      }
      return true;
    } catch (error) {
      return false;
    }
  }

  async retriesConnect(): Promise<void> {
    if (this.isHardDisconnect || this.isRetrying || this.retryTimer !== undefined) {
      return;
    }

    let retryInterval = 5000;
    const maxRetryInterval = 60000;

    console.log("[mezon-sdk] Reconnecting...");

    const retry = async () => {
      this.retryTimer = undefined;
      if (this.isRetrying || this.isHardDisconnect) return;
      this.isRetrying = true;

      try {
        await this.client.handleReconnectSocket();

        this.isRetrying = false;
        retryInterval = 5000;
        console.log("[mezon-sdk] Connected successfully!");
      } catch (e) {
        console.log("[mezon-sdk] Connection failed!", e);
        this.isRetrying = false;
        if (this.isHardDisconnect) return;
        retryInterval = Math.min(retryInterval * 2, maxRetryInterval);
        console.log(`[mezon-sdk] Retrying in ${retryInterval / 1000} seconds...`);

        this.retryTimer = setTimeout(retry, retryInterval);
      }
    };

    this.retryTimer = setTimeout(retry, retryInterval);
  }

  private isMustJoinChannelError(error: any): boolean {
    return (
      error?.code === 3 ||
      `${error?.error?.message ?? error?.message ?? error ?? ""}`.includes(
        "Must join channel before sending messages",
      )
    );
  }

  private getChannelTypeFromMode(mode: number): number {
    switch (mode) {
      case ChannelStreamMode.STREAM_MODE_DM:
        return ChannelType.CHANNEL_TYPE_DM;
      case ChannelStreamMode.STREAM_MODE_GROUP:
        return ChannelType.CHANNEL_TYPE_GROUP;
      case ChannelStreamMode.STREAM_MODE_THREAD:
        return ChannelType.CHANNEL_TYPE_THREAD;
      case ChannelStreamMode.STREAM_MODE_CHANNEL:
      default:
        return ChannelType.CHANNEL_TYPE_CHANNEL;
    }
  }

  private joinChannelBeforeRetry(data: JoinData): Promise<unknown> {
    const pending = this.joins.get(data.channel_id);
    if (pending) return pending;

    const join = this.socket.joinChat(
      data.clan_id,
      data.channel_id,
      data.channel_type ?? this.getChannelTypeFromMode(data.mode),
      data.is_public,
    );
    const clear = () => this.joins.delete(data.channel_id);
    this.joins.set(data.channel_id, join);
    void join.then(clear, clear);
    return join;
  }

  private async sendOrJoin(
    data: JoinData,
    send: () => Promise<ChannelMessageAck>,
  ): Promise<ChannelMessageAck> {
    const joining = this.joins.get(data.channel_id);
    if (joining) await joining.catch(() => undefined);

    try {
      return await send();
    } catch (error) {
      if (!this.isMustJoinChannelError(error)) throw error;
      await this.joinChannelBeforeRetry(data);
      return send();
    }
  }

  private writeInOrder<T>(
    channelId: string,
    isLong: boolean,
    write: () => Promise<T>,
  ): Promise<T> {
    const previous = this.longWrites.get(channelId);
    if (!previous && !isLong) return write();

    const result = (previous ?? Promise.resolve()).then(write);
    const settled = result.then(
      () => undefined,
      () => undefined,
    );
    this.longWrites.set(channelId, settled);
    void settled.then(() => {
      if (this.longWrites.get(channelId) === settled) {
        this.longWrites.delete(channelId);
      }
    });
    return result;
  }

  private async writeParts<T extends SentMessagePart["data"]>(
    parts: T[],
    write: (part: T) => Promise<ChannelMessageAck>,
  ): Promise<ChannelMessageAck> {
    const sent: SentMessagePart[] = [];
    for (const part of parts) {
      try {
        sent.push({ ack: await write(part), data: part });
      } catch (error: any) {
        if (sent.length === 0) throw error;
        const reason = formatErrorMessage(error?.error ?? error);
        throw Object.assign(
          new Error(
            `Message part ${sent.length + 1} of ${parts.length} was not sent: ${reason}`,
          ),
          { cause: error, parts: sent },
        );
      }
    }
    return sent.length > 1 ? { ...sent[0].ack, parts: sent } : sent[0].ack;
  }

  async writeChatMessage(
    dataWriteMessage: ReplyMessageData,
  ): Promise<ChannelMessageAck> {
    const fits = (message: ReplyMessageData) =>
      chatFrameLength(message) <= MAX_SEND_FRAME_LENGTH;
    if (fits(dataWriteMessage)) {
      return this.writeInOrder(dataWriteMessage.channel_id, false, () =>
        this.sendChatMessage(dataWriteMessage),
      );
    }

    const parts = splitMessage(dataWriteMessage);
    return this.writeInOrder(dataWriteMessage.channel_id, true, () =>
      this.writeParts(parts, (part) =>
        fits(part) ? this.sendChatMessage(part) : this.postChatMessage(part),
      ),
    );
  }

  private async postChatMessage(
    message: ReplyMessageData,
  ): Promise<ChannelMessageAck> {
    const session = await this.client.ensureValidSession();
    return this.apiClient.sendChannelMessage(
      session.token,
      message.clan_id,
      message.channel_id,
      message.mode,
      message.is_public,
      JSON.stringify(message.content),
      message.mentions,
      message.attachments,
      message.references,
      message.anonymous_message,
      message.mention_everyone,
      message.avatar,
      message.code,
      message.topic_id,
    );
  }

  private async sendChatMessage(
    dataWriteMessage: ReplyMessageData,
  ): Promise<ChannelMessageAck> {
    return this.sendOrJoin(dataWriteMessage, () =>
      this.socket.writeChatMessage(
        dataWriteMessage.clan_id,
        dataWriteMessage.channel_id,
        dataWriteMessage.mode,
        dataWriteMessage.is_public,
        dataWriteMessage.content,
        dataWriteMessage?.mentions ?? [],
        dataWriteMessage?.attachments ?? [],
        dataWriteMessage?.references ?? [],
        dataWriteMessage?.anonymous_message,
        dataWriteMessage?.mention_everyone,
        dataWriteMessage?.avatar,
        dataWriteMessage?.code,
        dataWriteMessage?.topic_id,
      ),
    );
  }

  async writeEphemeralMessage(
    dataWriteMessage: EphemeralMessageData,
  ): Promise<ChannelMessageAck> {
    const parts = this.splitEphemeralMessage(dataWriteMessage);
    return this.writeInOrder(
      dataWriteMessage.channel_id,
      parts.length > 1,
      () => this.writeParts(parts, (part) => this.sendEphemeralMessage(part)),
    );
  }

  private splitEphemeralMessage(
    message: EphemeralMessageData,
  ): EphemeralMessageData[] {
    if (ephemeralFrameLength(message) <= MAX_SEND_FRAME_LENGTH) {
      return [message];
    }

    const short = {
      ...message,
      references: message.references?.map(shortenQuote),
    };
    const frameLength = ephemeralFrameLength(short);
    if (frameLength <= MAX_SEND_FRAME_LENGTH) return [short];

    const room =
      MAX_SEND_FRAME_LENGTH -
      ephemeralFrameLength({ ...short, content: { ...short.content, t: "" } });
    if (short.message_id || room < MIN_PART_BYTES) assertFrameFits(frameLength);

    const parts = splitMessage(short, Math.min(MAX_PART_BYTES, room));
    for (const part of parts) assertFrameFits(ephemeralFrameLength(part));
    return parts;
  }

  private async sendEphemeralMessage(
    dataWriteMessage: EphemeralMessageData,
  ): Promise<ChannelMessageAck> {
    return this.sendOrJoin(dataWriteMessage, () =>
      this.socket.writeEphemeralMessage(
        dataWriteMessage.receiver_id,
        dataWriteMessage.clan_id,
        dataWriteMessage.channel_id,
        dataWriteMessage.mode,
        dataWriteMessage.is_public,
        dataWriteMessage.content,
        dataWriteMessage?.mentions ?? [],
        dataWriteMessage?.attachments ?? [],
        dataWriteMessage?.references ?? [],
        dataWriteMessage?.anonymous_message,
        dataWriteMessage?.mention_everyone,
        dataWriteMessage?.avatar,
        dataWriteMessage?.code,
        dataWriteMessage?.topic_id,
        dataWriteMessage?.message_id,
      ),
    );
  }

  async updateChatMessage(
    dataUpdateMessage: UpdateMessageData,
  ): Promise<ChannelMessageAck> {
    const isLong = updateFrameLength(dataUpdateMessage) > MAX_SEND_FRAME_LENGTH;
    if (isLong) assertTextLength(dataUpdateMessage.content);
    return this.writeInOrder(dataUpdateMessage.channel_id, isLong, () =>
      isLong
        ? this.postMessageUpdate(dataUpdateMessage)
        : this.sendMessageUpdate(dataUpdateMessage),
    );
  }

  private async postMessageUpdate(
    message: UpdateMessageData,
  ): Promise<ChannelMessageAck> {
    const session = await this.client.ensureValidSession();
    return this.apiClient.updateChannelMessage(
      session.token,
      message.clan_id,
      message.channel_id,
      message.mode,
      message.is_public,
      message.message_id,
      message.content,
      message.mentions,
      message.attachments,
      message.create_time_seconds,
      message.hideEditted ?? false,
      message.topic_id,
      message.is_update_msg_topic,
    );
  }

  private sendMessageUpdate(
    dataUpdateMessage: UpdateMessageData,
  ): Promise<ChannelMessageAck> {
    return this.socket.updateChannelMessage(
      dataUpdateMessage.clan_id,
      dataUpdateMessage.channel_id,
      dataUpdateMessage.mode,
      dataUpdateMessage.is_public,
      dataUpdateMessage.message_id,
      dataUpdateMessage.content,
      dataUpdateMessage?.mentions ?? [],
      dataUpdateMessage?.attachments ?? [],
      dataUpdateMessage?.create_time_seconds,
      dataUpdateMessage?.hideEditted ?? false,
      dataUpdateMessage.topic_id,
      dataUpdateMessage?.is_update_msg_topic,
    );
  }

  async writeMessageReaction(dataReactionMessage: ReactMessageData) {
    try {
      const msgACK = await this.socket.writeMessageReaction(
        dataReactionMessage.id ?? "",
        dataReactionMessage.clan_id,
        dataReactionMessage.channel_id,
        dataReactionMessage.mode,
        dataReactionMessage.is_public,
        dataReactionMessage.message_id,
        dataReactionMessage.emoji_id,
        dataReactionMessage.emoji,
        dataReactionMessage.count,
        dataReactionMessage.message_sender_id,
        dataReactionMessage?.action_delete ?? false,
      );
      return msgACK;
    } catch (error) {
      throw error;
    }
  }

  async removeChatMessage(dataRemoveMessage: RemoveMessageData) {
    return this.socket.deleteChannelMessage(
      dataRemoveMessage.clan_id,
      dataRemoveMessage.channel_id,
      dataRemoveMessage.mode,
      dataRemoveMessage.is_public,
      dataRemoveMessage.message_id,
      undefined,
      dataRemoveMessage.topic_id,
    );
  }
}
