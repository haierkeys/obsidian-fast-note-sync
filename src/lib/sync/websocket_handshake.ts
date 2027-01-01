import { moment, Platform } from "obsidian";

import { dump, addRandomParam, showSyncNotice } from "../utils/helpers";
import { startupSync, startupFullSync } from "./operator";
import * as WSAction from "./websocket_action";
import type { WebSocketClient } from "./websocket_client";
import { CLIENT_TYPE } from "../utils/types";
import type FastSync from "../../main";
import { $ } from "../../i18n/lang";
import type { StructuredMessageData } from "./websocket_types";
import { formatAuthorizationError } from "./websocket_error_handler";

/**
 * Coordinates WebSocket URL construction, auth/pv2 negotiation, client info exchange, and startup sync trigger.
 * 协调 WebSocket URL 构造、鉴权与 pv2 协商、客户端信息上报以及启动同步流程。
 */
export class WebSocketHandshakeCoordinator {
  private currentStartHandleId = 0;
  // startupDelay is documented as delaying only the "first" update check, to avoid contending
  // with other plugins loading at Obsidian startup — it should not be re-applied on every reconnect.
  // startupDelay 按设置文案（setting.sync.startup_delay_desc）本意是只延迟"首次"检查更新，
  // 用于错开 Obsidian 启动时其他插件并发加载造成的卡顿；不应在每次断线重连时都重复套用。
  private hasAppliedStartupDelay = false;

  /**
   * Builds the WebSocket connection URL including protocol and pv2 negotiation query parameters.
   * 构造包含协议与 pv2 协商查询参数的 WebSocket 连接地址。
   * @param plugin FastSync plugin instance / FastSync 插件实例
   * @param count Connection attempt counter / 连接尝试次数
   * @returns Full WebSocket URL with query parameters / 包含查询参数的完整 WebSocket URL
   */
  public buildWsUrl(plugin: FastSync, count: number): string {
    const client = CLIENT_TYPE;
    const clientName = encodeURIComponent(plugin.getClientName());
    const clientVersion = plugin.manifest.version || "";
    // Always include protocol=protobuf regardless of settings
    // 无论设置如何，始终包含 protocol=protobuf 参数
    const useProtoParam = "&protocol=protobuf";
    // pv=2: advertise v2 handshake negotiation support; pb=1/0: reflect local protobufEnabled setting.
    // pv=2：声明客户端支持 v2 握手协商（auth 响应携带协商块、窗口流水线、pb 提前升级）。
    // pb=1/0：客户端本地 protobufEnabled 设置，供服务端判定是否提前升级 pb（设计稿 §2.2）。
    const isProtobufEnabled = plugin.settings.protobufEnabled !== false;
    const negotiationParams = "&pv=2&pb=" + (isProtobufEnabled ? "1" : "0");
    return addRandomParam(
      plugin.runWsApi +
      "/api/user/sync?lang=" +
      moment.locale() +
      "&count=" +
      count +
      "&client=" +
      client +
      "&clientName=" +
      clientName +
      "&clientVersion=" +
      clientVersion +
      useProtoParam +
      negotiationParams
    );
  }

  /**
   * Handles the ClientReceiveAuth response, applies pv2 negotiation fields, and invokes onAfterAuth.
   * 处理 ClientReceiveAuth 响应，写入 pv2 协商参数并在鉴权成功后触发 onAfterAuth。
   * @param data Structured auth response envelope / 结构化鉴权响应信封
   * @param plugin FastSync plugin instance / FastSync 插件实例
   * @param client WebSocket client instance / WebSocket 客户端实例
   * @param onAfterAuth Callback invoked after successful authentication / 鉴权成功后执行的回调
   */
  public handleAuthResponse(
    data: StructuredMessageData,
    plugin: FastSync,
    client: WebSocketClient,
    onAfterAuth: () => void
  ): void {
    if (data.code <= 0 || data.code >= 300) {
      showSyncNotice(formatAuthorizationError(data), 6000, { tone: "error" });
      return;
    }

    client.isAuth = true;
    const paths = (data.data?.["paths"] as string[]) || [];
    plugin.shareIndicatorManager?.updateSharedPaths(paths);
    if (data.data) {
      const serverVersion = (data.data["version"] as string) ?? plugin.localStorageManager.getMetadata("serverVersion");
      const serverChangelog = (data.data["changelog"] as string) ?? plugin.localStorageManager.getMetadata("serverChangelog");
      plugin.localStorageManager.setMetadata("serverVersion", serverVersion);
      plugin.localStorageManager.setMetadata("serverChangelog", serverChangelog);
    }

    // Handshake merge (design §5.2): a pv>=2 server appends a negotiation block to the auth
    // response. This MUST be written to syncState before StartHandle() is invoked below, since
    // sendSyncInBatches reads window size/chunkNum defaults from syncState at call time.
    // Old server (no negotiation block): all fields stay at sync_state.ts defaults
    // (negotiated=false, window=0) — current stop-and-wait behavior, unchanged.
    // 握手合并（设计稿 §5.2）：pv>=2 的服务端在 auth 响应追加协商块，此处必须在 StartHandle() 之前
    // 写入 syncState，因为 sendSyncInBatches 的窗口大小/chunkNum 默认取 syncState 当前值。
    // 旧服务端（无协商块）：所有协商字段保持 sync_state.ts 的默认值（negotiated=false, window=0），
    // 即现状 stop-and-wait，行为零变化。
    if (data.data) {
      const nego = data.data;
      let negotiated = false;
      if (typeof nego.syncUpChunkNum === "number") {
        plugin.syncState.syncUpChunkNum = nego.syncUpChunkNum;
        negotiated = true;
      }
      if (typeof nego.syncDownChunkNum === "number") {
        plugin.syncState.syncDownChunkNum = nego.syncDownChunkNum;
        negotiated = true;
      }
      if (typeof nego.pipelineWindowUp === "number") {
        plugin.syncState.pipelineWindowUp = nego.pipelineWindowUp;
        negotiated = true;
      }
      if (typeof nego.pipelineWindowDown === "number") {
        plugin.syncState.pipelineWindowDown = nego.pipelineWindowDown;
        negotiated = true;
      }
      plugin.syncState.negotiated = negotiated;
      // protobufAck===true: server already switched to pb after auth response; upgrade client immediately.
      // protobufAck===true：服务端已在 auth 响应后提前 setUseProtobuf，本连接后续下行帧即为 pb，
      // 客户端同步跟进，无需再等 ClientInfo 响应触发升级（websocket_client.ts:259 该触发仍保留作旧服务端路径）。
      if (nego.protobufAck === true && plugin.settings.protobufEnabled !== false) {
        client.useProtobuf = true;
        dump("WS Client upgraded to Protobuf via auth negotiation (pv2)");
      }
    }

    dump("Service authorization success");
    client.notifyStatusChange(true);
    onAfterAuth();
  }

  /**
   * Handles the ClientReceiveInfo response and updates server version metadata.
   * 处理 ClientReceiveInfo 响应并更新版本管理器信息。
   * @param data Structured client info response envelope / 结构化客户端信息响应信封
   * @param plugin FastSync plugin instance / FastSync 插件实例
   */
  public handleClientInfoResponse(data: StructuredMessageData, plugin: FastSync): void {
    if (data.code <= 0 || data.code >= 300) {
      return;
    }
    if (data.data) {
      plugin.versionManager.updateFromClientInfo(data.data);
    }
  }

  /**
   * Sends client environment and protobuf preference metadata to the server after authentication.
   * 鉴权成功后向服务端发送客户端环境信息与 Protobuf 开关配置。
   * @param plugin FastSync plugin instance / FastSync 插件实例
   * @param client WebSocket client instance / WebSocket 客户端实例
   * @param send Outbound message sender callback / 出站消息发送回调
   */
  public sendClientInfo(
    plugin: FastSync,
    client: WebSocketClient,
    send: (action: WSAction.WSSendAction, data: unknown) => void
  ): void {
    if (!client.isAuth) {
      return;
    }

    const clientName = plugin.getClientName();
    const isProtobufEnabled = plugin.settings.protobufEnabled !== false;

    if (!isProtobufEnabled) {
      // Reset client's Protobuf flag immediately to fallback to JSON format
      // 立即将客户端的 Protobuf 标志重置为 false 以退回到 JSON 格式
      client.useProtobuf = false;
    }

    send(WSAction.ClientReceiveInfo, {
      name: clientName,
      version: plugin.manifest.version,
      type: CLIENT_TYPE,
      isDesktop: Platform.isDesktop,
      isMobile: Platform.isMobile,
      isPhone: Platform.isPhone,
      isTablet: Platform.isTablet,
      isMacOS: Platform.isMacOS,
      isWin: Platform.isWin,
      isLinux: Platform.isLinux,
      offlineSyncStrategy: plugin.settings.offlineSyncStrategy,
      protobuf: isProtobufEnabled,
    });
  }

  /**
   * Runs the post-auth startup sync sequence (optional initial delay, hash manager readiness wait, sync dispatch).
   * 执行鉴权后的启动同步序列（首次启动延迟、等待哈希管理器就绪、分发增量或全量同步）。
   * @param plugin FastSync plugin instance / FastSync 插件实例
   */
  public async startHandle(plugin: FastSync): Promise<void> {
    const handleId = ++this.currentStartHandleId;
    dump(`Service start handle, id: ${handleId}`);

    // Acceptance assertion (design §5.2 point 2): negotiation write-back must complete before
    // StartHandle is invoked — either this connection completed pv2 negotiation, or the server is a
    // pre-negotiation v1 (fields stay at defaults, falls back to stop-and-wait). Non-blocking warn
    // only; do not move the negotiation write in handleAuthResponse to after this call.
    // 验收断言（设计稿 §5.2 第 2 点）：协商写入必须先于 StartHandle 调用完成——
    // 要么本连接已完成 pv2 协商（negotiated=true），要么服务端是不支持协商的 v1（协商字段维持默认值，
    // 后续走 stop-and-wait）。这里只做非阻断式告警，禁止把 handleStructuredMessage 里的协商写入移到
    // StartHandle() 调用之后。
    if (!plugin.syncState.negotiated) {
      dump(`[Negotiation] StartHandle entered without pv2 negotiation — treating server as v1 (stop-and-wait fallback)`);
    }

    if (plugin.settings.startupDelay > 0 && !this.hasAppliedStartupDelay) {
      this.hasAppliedStartupDelay = true;
      dump(`Startup delay: ${plugin.settings.startupDelay}ms`);
      await new Promise((resolve) => window.setTimeout(resolve, plugin.settings.startupDelay));
    }

    if (handleId !== this.currentStartHandleId) {
      dump(`Service start handle cancelled, id: ${handleId}`);
      return;
    }

    // Wait for fileHashManager to become ready.
    // 等待 fileHashManager 初始化完成。
    if (!plugin.fileHashManager || !plugin.fileHashManager.isReady()) {
      dump(`Waiting for fileHashManager to be ready...`);

      // Wait up to 30 seconds.
      // 最多等待 30 秒。
      const maxWaitTime = 30000;
      const startTime = Date.now();

      while (!plugin.fileHashManager || !plugin.fileHashManager.isReady()) {
        if (Date.now() - startTime > maxWaitTime) {
          dump(`FileHashManager initialization timeout after ${maxWaitTime}ms`);
          showSyncNotice($("ui.notice.file_hash_manager_timeout"), 2500, { tone: "warning" });
          break;
        }
        await new Promise((resolve) => window.setTimeout(resolve, 100));
      }

      if (plugin.fileHashManager && plugin.fileHashManager.isReady()) {
        dump("FileHashManager is ready, proceeding with sync");
      }
    }

    plugin.isFirstSync = true;

    // Check if user manually triggered a pending sync.
    // 检查是否有用户手动触发的待执行同步。
    const pendingType = plugin.syncState.pendingSyncType;
    plugin.syncState.pendingSyncType = null;

    if (plugin.settings.manualSyncEnabled) {
      // If user manually triggered sync, execute once even with manualSyncEnabled.
      // 如果用户手动触发了同步，即使 manualSyncEnabled 也执行一次。
      if (pendingType) {
        if (pendingType === "full") {
          void startupFullSync(plugin);
        } else {
          void startupSync(plugin);
        }
      } else {
        dump("Full Manual Sync Mode enabled, skipping startup sync");
      }
      return;
    }

    // If pending sync requested, use its type; otherwise default incremental.
    // 有 pending 同步请求时，使用 pending 的类型；否则走默认增量同步。
    if (pendingType === "full") {
      void startupFullSync(plugin);
    } else {
      void startupSync(plugin);
    }
  }
}
