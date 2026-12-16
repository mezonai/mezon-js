import { EventEmitter } from "events";
import { CacheManager } from "../utils/CacheManager";
import { Clan } from "../structures/Clan";
import { TextChannel } from "../structures/TextChannel";
import { Message, MessageInitData } from "../structures/Message";
import { MezonApi } from "../../api";
import {
  DeepPartial,
  GenerateMeetTokenRequest,
  GenerateMeetTokenResponse,
  GetStreamPlaybackRequest,
  GetStreamPlaybackResponse,
  GenerateCDNSignatureRequest,
  GenerateCDNSignatureResponse,
} from "../../api/api";
import { SocketManager } from "../manager/socket_manager";
import { SessionManager } from "../manager/session_manager";
import { EventManager } from "../manager/event_manager";
import { EventSourceManager } from "../manager/sse_manager";
import {
  AIAgentSessionStartedEvent,
  AIAgentSessionEndedEvent,
  AIAgentSessionSummaryDoneEvent,
  ApiGetZkProofRequest,
  ApiChannelDescription,
  ApiClosePollRequest,
  ApiCreatePollRequest,
  ApiCreatePollResponse,
  ApiGetPollRequest,
  ApiGetPollResponse,
  ApiQuickMenuAccessPayload,
  ApiQuickMenuAccessRequest,
  APISentTokenRequest,
  ChannelMessage,
  ClientConfigDto,
  MMNExtraInfo,
  RoomMetadataEvent,
  SSEMessage,
} from "../../interfaces";
import { assertNoApiUrlDowngrade, generateSnowflakeId, parseUrlToHostAndSSL, formatErrorMessage, waitFor2nTimeout } from "../../utils/helper";
import { ChannelManager } from "../manager/channel_manager";
import { User, UserInitData } from "../structures/User";
import { AsyncThrottleQueue } from "../utils/AsyncThrottleQueue";
import { Session } from "../../session";
import { MessageDatabase } from "../../sqlite/MessageDatabase";
import { ETransferType, IEphemeralKeyPair, IZkProof, MmnClient, ZkClient } from "mmn-client-js";
import { InternalAgentEvents, SSEEvents } from "../../constants";

const MAX_TIME_RETRY = 10;
const DEFAULT_HOST = "gw.mezon.ai";
const DEFAULT_PORT = "443";
const DEFAULT_API_KEY = "";
const DEFAULT_SSL = true;
const DEFAULT_TIMEOUT_MS = 7000;
const DEFAULT_MMN_API = "https://dong.mezon.ai/mmn-api/";
const DEFAULT_ZK_API = "https://dong.mezon.ai/zk-api/";
const DEFAULT_AGENT_URL = "https://agent-dashboard.nccsoft.vn/";
const HEALTHY_ENDPOINT_MIN_INTERVAL_MS = 15000;

export class MezonClientCore extends EventEmitter {
  public token: string;
  public clientId: string;
  public host: string;
  public useSSL: boolean;
  public port: string;
  protected readonly timeout: number;
  public loginBasePath: string | undefined;
  public mmnApiUrl: string | undefined;
  public zkApiUrl: string | undefined;
  public agentEventUrl: string | undefined;
  public keyGen!: IEphemeralKeyPair;
  public addressMMN!: string;
  public zkProofs!: IZkProof;
  private _mmnInitPromise?: Promise<void>;
  private loginInFlight?: Promise<string>;
  private reAuthPromise?: Promise<Session> | null;
  private lastHealthyEndpointAskAt = 0;
  private _agentSseConnected = false;

  protected apiClient!: MezonApi;
  protected _mmnClient!: MmnClient;
  protected _zkClient!: ZkClient;
  protected _agentManager!: EventSourceManager;
  protected socketManager!: SocketManager;
  protected channelManager!: ChannelManager;
  protected sessionManager!: SessionManager;
  protected eventManager!: EventManager;
  protected messageQueue = new AsyncThrottleQueue();

  public clans!: CacheManager<string, Clan>;
  public channels!: CacheManager<string, TextChannel>;
  public users!: CacheManager<string, User>;
  protected messageDB: MessageDatabase;

  constructor(config: ClientConfigDto) {
    super();
    const {
      botId,
      token = DEFAULT_API_KEY,
      host = DEFAULT_HOST,
      port = DEFAULT_PORT,
      useSSL = DEFAULT_SSL,
      timeout = DEFAULT_TIMEOUT_MS,
      mmnApiUrl = DEFAULT_MMN_API,
      zkApiUrl = DEFAULT_ZK_API,
      agentEventUrl = DEFAULT_AGENT_URL,
    } = config;

    if (!botId) throw new Error("botId is required");
    if (!token) throw new Error("token is required");

    const scheme = useSSL ? "https://" : "http://";
    this.token = token;
    this.clientId = botId;
    this.host = host;
    this.port = port;
    this.useSSL = useSSL;
    this.timeout = timeout;
    this.loginBasePath = `${scheme}${host}:${port}`;
    this.mmnApiUrl = mmnApiUrl;
    this.zkApiUrl = zkApiUrl;
    this.agentEventUrl = agentEventUrl;
    this.messageDB = new MessageDatabase();
  }

  public get mmnClient(): MmnClient {
    if (!this._mmnClient) {
      throw new Error("MmnClient not initialized");
    }
    return this._mmnClient;
  }

  public get zkClient(): ZkClient {
    if (!this._zkClient) {
      throw new Error("ZkClient not initialized");
    }
    return this._zkClient;
  }

  public get agentManager(): EventSourceManager {
    if (!this._agentManager) {
      throw new Error("MezonAgentManager not initialized. Ensure agentEventUrl is configured.");
    }
    return this._agentManager;
  }

  public initManager(basePath: string, sessionApi?: Session) {
    this.eventManager = new EventManager();
    this.clans = new CacheManager(this._fetchClanFromAPI.bind(this));
    this.channels = new CacheManager(this._fetchChannelFromAPI.bind(this));
    this.users = new CacheManager(this._fetchUserFromAPI.bind(this));

    this.apiClient = new MezonApi(this.token, basePath, this.timeout);
    this.sessionManager = new SessionManager(this.apiClient, sessionApi);
    this.socketManager = new SocketManager(
      this.apiClient,
      this.messageQueue,
      this,
      this.messageDB,
      sessionApi?.tcp_url ?? sessionApi?.ws_url ?? "",
    );
    this.channelManager = new ChannelManager(
      this.apiClient,
      this.socketManager,
      this.sessionManager,
      () => this.ensureValidSession(),
    );
    if (this.mmnApiUrl) {
      this._mmnClient = new MmnClient({
        baseUrl: this.mmnApiUrl,
        timeout: this.timeout,
      });
    }
    if (this.zkApiUrl) {
      this._zkClient = new ZkClient({
        endpoint: this.zkApiUrl,
        timeout: this.timeout,
      });
    }
    if (this.agentEventUrl) {
      this._agentManager?.close();
      this._agentManager = new EventSourceManager({
        url: this.agentEventUrl,
        appId: this.clientId,
        token: this.token,
        autoReconnect: true,
        reconnectDelay: 3000,
        maxReconnectAttempts: 0,
      });
      this._setupSSEListeners();
      if (this._agentSseConnected) {
        this.connectMezonAgentSSE();
      }
    }
  }

  private _setupSSEListeners() {
    this.agentManager.on(SSEEvents.Message, this._emitAIAgentEvent.bind(this));
  }

  private _emitAIAgentEvent(message: SSEMessage): void {
    let data:
      | RoomMetadataEvent
      | AIAgentSessionStartedEvent
      | AIAgentSessionEndedEvent
      | AIAgentSessionSummaryDoneEvent
      | null = null;
    if (typeof message.data === "string") {
      try {
        data = JSON.parse(message.data);
      } catch (error) {
        console.error("Failed to parse SSE message data as JSON:", error, "Raw data:", message.data);
      }
    }

    if (!data || !data.event_type) return;
    const eventType = data.event_type;
    switch (eventType) {
      case "room_started":
        this.emit(InternalAgentEvents.SessionStarted, data);
        break;
      case "room_ended":
        this.emit(InternalAgentEvents.SessionEnded, data);
        break;
      case "room_summary_done":
        this.emit(InternalAgentEvents.RoomSummaryDone, data);
        break;
    }
  }

  async handleClientLogin() {
    if (this.loginInFlight) return this.loginInFlight;

    this.loginInFlight = (async () => {
      try {
        const tempApiClient = new MezonApi(this.token, this.loginBasePath!, this.timeout);
        const tempSessionManager = new SessionManager(tempApiClient);
        const sessionApi = await tempSessionManager.authenticate(this.clientId, this.token);
        if (!sessionApi) {
          throw new Error("Authenticate returned empty session.");
        }
        if (sessionApi?.api_url) {
          const { host, port, useSSL } = parseUrlToHostAndSSL(sessionApi.api_url);
          this.host = host;
          this.port = port || (useSSL ? "443" : "80");
          this.useSSL = useSSL;

          const scheme = this.useSSL ? "https://" : "http://";
          const basePath = `${scheme}${this.host}:${this.port}`;
          this.initManager(basePath, sessionApi);
        }
        if (!this.socketManager || !this.channelManager || !this.sessionManager) {
          this.initManager(this.loginBasePath!, sessionApi);
        }

        if (sessionApi?.id_token) {
          try {
            await this.mmnInitialized(sessionApi.id_token);
          } catch (error) {
            console.error("Failed to init MMN:", error);
          }
        }
        const sessionConnected = await this.socketManager.connect(sessionApi);
        if (sessionConnected?.token) {
          await this.socketManager.connectSocket(sessionConnected.token);
          await this.channelManager.initAllDmChannels(sessionConnected.token);
          this._initDmChannelCache();
          await this.socketManager.joinDmClanChat();
        }
        this.emit("ready");
        return JSON.stringify(sessionApi ?? {});
      } finally {
        this.loginInFlight = undefined;
      }
    })();

    return this.loginInFlight;
  }

  async login(): Promise<string> {
    try {
      return await waitFor2nTimeout(() => this.handleClientLogin(), MAX_TIME_RETRY);
    } catch (error) {
      this.socketManager?.closeSocket();
      this._disconnectMezonAgentSSE();
      throw new Error(formatErrorMessage(error));
    }
  }

  public isSessionExpired(bufferSec: number = 0): boolean {
    const session = this.sessionManager?.getSession();
    if (!session) return true;
    return session.isexpired(Math.floor(Date.now() / 1000) + bufferSec);
  }

  public async ensureValidSession(
    bufferSec: number = 30,
    force: boolean = false,
  ): Promise<Session> {
    const session = this.sessionManager?.getSession();
    if (
      !force &&
      session &&
      !session.isexpired(Math.floor(Date.now() / 1000) + bufferSec)
    ) {
      return session;
    }

    if (this.reAuthPromise) {
      return this.reAuthPromise;
    }

    this.reAuthPromise = (async () => {
      try {
        const loginApiClient = new MezonApi(this.token, this.loginBasePath!, this.timeout);
        const loginSessionManager = new SessionManager(loginApiClient, this.sessionManager?.getSession());
        const freshSession = await loginSessionManager.reAuthenticate(this.clientId, this.token);
        if (!this.sessionManager) {
          this.sessionManager = new SessionManager(this.apiClient, freshSession);
        } else {
          this.sessionManager.setSession(freshSession);
        }
        if (this.clans) {
          for (const clan of this.clans.values()) {
            clan.sessionToken = freshSession.token;
          }
        }
        return freshSession;
      } finally {
        this.reAuthPromise = null;
      }
    })();

    return this.reAuthPromise;
  }

  private async _getValidSession(): Promise<Session | undefined> {
    const session = this.sessionManager?.getSession();
    if (!session) return undefined;
    return this.ensureValidSession();
  }

  private _applySessionEndpoints(session: Session): boolean {
    let changed = false;

    if (session.api_url) {
      const { host, port, useSSL } = parseUrlToHostAndSSL(session.api_url);
      const resolvedPort = port || (useSSL ? "443" : "80");
      const scheme = useSSL ? "https://" : "http://";
      const nextBasePath = `${scheme}${host}:${resolvedPort}`;
      if (this.apiClient && this.apiClient.basePath !== nextBasePath) {
        this.host = host;
        this.port = resolvedPort;
        this.useSSL = useSSL;
        this.apiClient.setBasePath(nextBasePath);
        changed = true;
      }
    }

    const nextTcpUrl = session.tcp_url?.trim() || session.ws_url?.trim();
    if (nextTcpUrl && this.socketManager?.updateEndpoint(nextTcpUrl)) {
      changed = true;
    }

    return changed;
  }

  private async _resolveHealthyEndpoint(
    session: Session,
  ): Promise<{ session: Session; endpointChanged: boolean; renewed: boolean }> {
    const now = Date.now();
    if (now - this.lastHealthyEndpointAskAt < HEALTHY_ENDPOINT_MIN_INTERVAL_MS) {
      return { session, endpointChanged: false, renewed: false };
    }
    this.lastHealthyEndpointAskAt = now;

    const credential = session.session_id?.trim() || session.token?.trim();
    if (!credential || !this.loginBasePath) {
      return { session, endpointChanged: false, renewed: false };
    }

    const gatewayApi = new MezonApi(this.token, this.loginBasePath, this.timeout);
    const { status, payload } = await gatewayApi.getHealthyEndpoint(credential);

    if (payload) {
      const apiUrl = payload.api_url?.trim();
      const wsUrl = payload.ws_url?.trim();
      const tcpUrl = payload.tcp_url?.trim();
      const sessionId = payload.session_id?.trim();
      assertNoApiUrlDowngrade(this.loginBasePath, apiUrl);
      if (apiUrl) session.api_url = apiUrl;
      if (wsUrl) session.ws_url = wsUrl;
      if (tcpUrl) session.tcp_url = tcpUrl;
      if (sessionId) session.session_id = sessionId;
      const endpointChanged = this._applySessionEndpoints(session);
      return { session, endpointChanged, renewed: false };
    }

    if (status === 401 || status === 403) {
      const freshSession = await this.ensureValidSession(30, true);
      const endpointChanged = this._applySessionEndpoints(freshSession);
      return { session: freshSession, endpointChanged, renewed: true };
    }

    return { session, endpointChanged: false, renewed: false };
  }

  async handleReconnectSocket() {
    const session = this.sessionManager?.getSession();
    if (!this.sessionManager || !this.channelManager) {
      this.initManager(this.loginBasePath!, session ?? undefined);
    } else if (!this.socketManager) {
      this.initManager(this.loginBasePath!, session ?? undefined);
    }

    let activeSession = this.sessionManager.getSession();
    if (!activeSession) {
      return this.login();
    }

    if (this.isSessionExpired(30)) {
      try {
        activeSession = await this.ensureValidSession(30);
        this._applySessionEndpoints(activeSession);
      } catch (error) {
        console.error(
          "[mezon-sdk] Re-authenticate failed during reconnect:",
          error,
        );
        throw error;
      }
    }

    let sessionConnected: Session;
    try {
      sessionConnected = await this.socketManager.connect(activeSession);
    } catch (connectError) {
      const resolved = await this._resolveHealthyEndpoint(activeSession);
      if (!resolved.endpointChanged && !resolved.renewed) {
        throw connectError;
      }
      activeSession = resolved.session;
      sessionConnected = await this.socketManager.connect(activeSession);
    }

    const token = sessionConnected?.token;
    if (!token) {
      throw new Error("Missing session token after connect.");
    }
    await this.socketManager.connectSocket(token);
    await this.channelManager.initAllDmChannels(token);
    this._initDmChannelCache();
    await this.socketManager.joinDmClanChat();
    return JSON.stringify(activeSession ?? {});
  }

  async getEphemeralKeyPair() {
    if (!this._mmnClient) {
      throw new Error("MmnClient not initialized");
    }
    return this._mmnClient.generateEphemeralKeyPair();
  }

  async getAddress(user_id: string) {
    if (!this._mmnClient) {
      throw new Error("MmnClient not initialized");
    }
    return this._mmnClient.getAddressFromUserId(user_id);
  }

  async getZkProofs(data: ApiGetZkProofRequest) {
    if (!this._zkClient) {
      throw new Error("ZkClient not initialized");
    }
    const req = {
      userId: data.user_id,
      jwt: data.jwt,
      address: data.address,
      ephemeralPublicKey: data.ephemeral_public_key,
    };

    return this._zkClient.getZkProofs(req);
  }

  async getCurrentNonce(user_id: string, tag?: "latest" | "pending") {
    if (!this._mmnClient) {
      throw new Error("MmnClient not initialized");
    }
    return this._mmnClient.getCurrentNonce(user_id, tag || "pending");
  }

  private async mmnInitialized(id_token: string) {
    if (!this._mmnClient) {
      throw new Error("MmnClient not initialized");
    }

    if (this.keyGen && this.addressMMN && this.zkProofs) return;

    if (this._mmnInitPromise) {
      return this._mmnInitPromise;
    }

    this._mmnInitPromise = (async () => {
      if (!this.keyGen) {
        this.keyGen = await this.getEphemeralKeyPair();
      }

      if (!this.addressMMN) {
        this.addressMMN = await this.getAddress(this.clientId);
      }

      if (!this.zkProofs) {
        this.zkProofs = await this.getZkProofs({
          user_id: this.clientId,
          jwt: id_token,
          address: this.addressMMN,
          ephemeral_public_key: this.keyGen.publicKey,
        });
      }
    })();

    try {
      await this._mmnInitPromise;
    } catch (error) {
      throw error;
    } finally {
      if (!this.keyGen || !this.addressMMN || !this.zkProofs) {
        this._mmnInitPromise = undefined;
      }
    }
  }

  async sendToken(tokenEvent: APISentTokenRequest) {
    const sender_id = tokenEvent?.sender_id ?? this.clientId;
    const receiver_id = tokenEvent.receiver_id;
    const mmn_extra_info: MMNExtraInfo = {
      ExtraAttribute: tokenEvent?.extra_attribute ?? "",
      UserSenderUsername: tokenEvent?.sender_name ?? "",
      type: ETransferType.TransferToken,
      ...(tokenEvent?.mmn_extra_info ?? {}),
      UserSenderId: sender_id,
      UserReceiverId: receiver_id,
    };

    const nonce = await this.getCurrentNonce(this.clientId!, "pending");

    const result = await this._mmnClient.sendTransaction({
      sender: sender_id,
      recipient: receiver_id,
      amount: this._mmnClient.scaleAmountToDecimals(tokenEvent.amount),
      nonce: nonce.nonce + 1,
      textData: tokenEvent?.note || "Transfer funds",
      extraInfo: mmn_extra_info,
      publicKey: this.keyGen.publicKey,
      privateKey: this.keyGen.privateKey,
      zkProof: this.zkProofs.proof,
      zkPub: this.zkProofs.public_input,
    });

    if (!result.ok) {
      let errorMsg = result.error;
      try {
        const parsed = JSON.parse(result.error);
        errorMsg = parsed.message || result.error;
      } catch (_) { }

      throw new Error(`Transaction failed: ${errorMsg}`);
    }

    return result;
  }

  async addQuickMenuAccess(body: ApiQuickMenuAccessPayload) {
    const id = generateSnowflakeId();
    const sessionToken = await this._getValidSession();
    if (!sessionToken) return;
    const bot_id = this.clientId;
    const payload: ApiQuickMenuAccessRequest = {
      channel_id: "0",
      clan_id: body?.clan_id ?? "0",
      menu_type: body?.menu_type ?? 1,
      action_msg: body.action_msg,
      background: body?.background ?? "",
      menu_name: body.menu_name,
      id,
      bot_id,
    };
    try {
      return await this.apiClient.addQuickMenuAccess(sessionToken.token, payload);
    } catch (error) {
      throw error;
    }
  }

  async deleteQuickMenuAccess(botId?: string) {
    const sessionToken = await this._getValidSession();
    if (!sessionToken) return;
    const botIdPayload = botId ?? this.clientId;
    try {
      return await this.apiClient.deleteQuickMenuAccess(sessionToken.token, botIdPayload);
    } catch (error) {
      throw error;
    }
  }

  async createPoll(body: ApiCreatePollRequest): Promise<ApiCreatePollResponse | undefined> {
    const sessionToken = await this._getValidSession();
    if (!sessionToken) return;
    return this.apiClient.createPoll(sessionToken.token, body);
  }

  async generateMeetToken(
    body: DeepPartial<GenerateMeetTokenRequest>,
  ): Promise<GenerateMeetTokenResponse | undefined> {
    const sessionToken = await this._getValidSession();
    if (!sessionToken) return;
    return this.apiClient.generateMeetToken(sessionToken.token, body);
  }

  async getStreamPlayback(
    body: GetStreamPlaybackRequest,
  ): Promise<GetStreamPlaybackResponse | undefined> {
    const sessionToken = await this._getValidSession();
    if (!sessionToken) return;
    return this.apiClient.getStreamPlayback(sessionToken.token, body);
  }

  async generateCDNSignature(
    body: GenerateCDNSignatureRequest,
  ): Promise<GenerateCDNSignatureResponse | undefined> {
    const sessionToken = await this._getValidSession();
    if (!sessionToken) return;
    return this.apiClient.generateCDNSignature(sessionToken.token, body);
  }

  async closePoll(body: ApiClosePollRequest): Promise<void | undefined> {
    const sessionToken = await this._getValidSession();
    if (!sessionToken) return;
    return this.apiClient.closePoll(sessionToken.token, body);
  }

  async getPoll(body: ApiGetPollRequest): Promise<ApiGetPollResponse | undefined> {
    const sessionToken = await this._getValidSession();
    if (!sessionToken) return;
    return this.apiClient.getPoll(sessionToken.token, body);
  }

  public closeSocket() {
    this.socketManager.closeSocket();
    this.eventManager = new EventManager();
  }

  public async listTransactionDetail(transactionId: string): Promise<any> {
    console.log("listTransactionDetail transactionId", transactionId);
  }

  protected async _fetchClanFromAPI(id: string): Promise<Clan> {
    throw Error(`Can not find clan ${id}!`);
  }

  protected async _fetchChannelFromAPI(id: string): Promise<TextChannel> {
    try {
      const session = (await this._getValidSession())!;
      const channelDetail = await this.apiClient.listChannelDetail(session.token, id);
      if (!channelDetail?.channel_id || channelDetail.channel_id === "0") {
        throw Error(`Invalid channel detail response for ${id}`);
      }
      const clanId = channelDetail?.clan_id ?? "0";

      const clan = this.clans.get(clanId)!;
      const channel = new TextChannel(channelDetail, clan, this.socketManager, this.messageQueue, this.messageDB);
      this.channels.set(channel.id!, channel);
      clan?.channels.set(channel.id!, channel);
      return channel;
    } catch (error) {
      throw Error(`Can not find channel ${id}! ${error}`);
    }
  }

  protected async _fetchUserFromAPI(id: string): Promise<User> {
    const session = await this._getValidSession();
    if (!session) {
      throw new Error("Session not initialized when fetching user");
    }
    const dmChannel = await this.channelManager.createDMchannel(id);
    if (!dmChannel || !dmChannel.channel_id) {
      throw Error(`User ${id} not found or can not create DM channel!`);
    }
    this._cacheDmChannel(dmChannel);

    const userRaw: UserInitData = {
      id,
      dmChannelId: dmChannel.channel_id,
    };

    const user = new User(userRaw, this._getUserDeps());

    this.users.set(id, user);
    return user;
  }

  protected _initDmChannelCache() {
    const dmChannels = this.channelManager.getAllDmChannelDescs();
    for (const channel of dmChannels) {
      this._cacheDmChannel(channel);
    }
  }

  protected _cacheDmChannel(channel: ApiChannelDescription) {
    if (!channel?.channel_id) return;
    const dmClan = this.clans.get("0");
    if (!dmClan) return;

    const existing = this.channels.get(channel.channel_id);
    if (existing) {
      existing.updateFromDesc({ ...channel, type: channel?.type });
      dmClan.channels.set(channel.channel_id, existing);
      return existing;
    }

    const channelObj = new TextChannel(
      { ...channel, type: channel?.type },
      dmClan,
      this.socketManager,
      this.messageQueue,
      this.messageDB,
    );
    this.channels.set(channel.channel_id, channelObj);
    dmClan.channels.set(channel.channel_id, channelObj);
    return channelObj;
  }

  protected _getUserDeps() {
    return {
      socketManager: this.socketManager,
      messageQueue: this.messageQueue,
      channelManager: this.channelManager,
      cacheDmChannel: this._cacheDmChannel.bind(this),
      getChannel: (channelId: string) => this.channels.fetch(channelId),
    };
  }

  protected async _initChannelMessageCache(e: ChannelMessage) {
    const {
      clan_id,
      channel_id,
      sender_id,
      message_id,
      content,
      reactions,
      mentions,
      attachments,
      references,
      create_time_seconds,
      topic_id,
    } = e;
    try {
      try {
        this.messageDB.saveMessage(e);
      } catch (err) {
        console.warn("Failed to save message", err);
      }

      if (clan_id && clan_id !== "0") {
        const clan = this.clans.get(clan_id);
        if (clan) {
          try {
            await clan.loadChannels();
          } catch (err) {
            console.warn("Failed to load channels", err);
          }
        }
      }

      const channel = await this.channels.fetch(channel_id).catch((err) => {
        console.warn("Fetch channel failed", err);
        return null;
      });

      if (!message_id || !channel) return;
      const messageRaw: MessageInitData = {
        id: message_id!,
        clan_id: clan_id!,
        channel_id: channel_id!,
        sender_id: sender_id!,
        content,
        reactions,
        mentions,
        attachments,
        references,
        create_time_seconds,
        topic_id,
      };
      const message = new Message(messageRaw, channel, this.socketManager, this.messageQueue);
      channel.messages.set(message_id, message);
    } catch (error) {
      console.log("Error initChannelMessageCache");
    }
  }

  protected async _initUserClanCache(e: ChannelMessage) {
    const { sender_id, username, clan_nick, clan_avatar, avatar, display_name } = e;
    const allDmChannels = this.channelManager.getAllDmChannels();
    const userCache = this.users.get(sender_id!);
    if (!userCache && allDmChannels) {
      const userIds = Object.keys(allDmChannels ?? {}) || [];

      userIds.forEach((id) => {
        if (!id) return;
        if (this.users.get(id)) return;

        const user = new User(
          { id, dmChannelId: allDmChannels?.[id] ?? "" },
          this._getUserDeps(),
        );

        this.users.set(id, user);
      });
    }

    const userRaw: UserInitData = {
      id: sender_id,
      username,
      clan_nick,
      clan_avatar,
      avartar: avatar,
      display_name,
      dmChannelId: allDmChannels?.[sender_id] ?? "",
    };

    let user = this.users.get(sender_id!);

    if (!user) {
      user = new User(userRaw, this._getUserDeps());
      this.users.set(sender_id!, user);
    } else {
      user.username = userRaw.username ?? user.username;
      user.clan_nick = userRaw.clan_nick ?? user.clan_nick;
      user.clan_avatar = userRaw.clan_avatar ?? user.clan_avatar;
      user.display_name = userRaw.display_name ?? user.display_name;
      user.avartar = userRaw.avartar ?? user.avartar;
      if (userRaw.dmChannelId) {
        user.dmChannelId = userRaw.dmChannelId;
      }
    }
  }

  protected _updateCacheChannel(e: any) {
    const clan = this.clans.get(e.clan_id);
    if (!clan) return;
    const channelObj = new TextChannel(
      {
        ...e,
        type: e.channel_type,
        channel_private: e.channel_private ? 1 : 0,
      },
      clan,
      this.socketManager,
      this.messageQueue,
      this.messageDB,
    );
    this.channels.set(e.channel_id!, channelObj);
    clan.channels.set(e.channel_id!, channelObj);
  }

  connectMezonAgentSSE(): void {
    this._agentSseConnected = true;
    if (!this._agentManager) {
      return;
    }
    try {
      this._agentManager.connect("api/sse/metadata");
    } catch (error) {
      console.error("Failed to connect MezonAgent:", error);
    }
  }

  protected _disconnectMezonAgentSSE(): void {
    this._agentSseConnected = false;
    this._agentManager?.close();
  }
}
