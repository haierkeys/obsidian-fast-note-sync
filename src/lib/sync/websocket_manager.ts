import { moment, Platform, normalizePath } from "obsidian";

import { handleFileChunkDownload, BINARY_PREFIX_FILE_SYNC, clearUploadQueue, receiveFileUploadSessionNotFound, resetFileDownloadSessions } from "./operator_file";
import { dump, addRandomParam, showSyncNotice, safeStringify, getPluginDir, hashContent } from "../utils/helpers";
import { enSendDTOToProtobuf, deReceivePacket } from "../../pb/protobuf_mapper";
import { handleSync, receiveOperators, startupSync, startupFullSync, startupInventorySync, settleAllBatchSendSessionsOnClose } from "./operator";
import { SyncLogManager } from "./sync_log_manager";
import * as WSAction from "./websocket_action";
import { WebSocketClient } from "./websocket_client";
import { CLIENT_TYPE } from "../utils/types";
import type FastSync from "../../main";
import { $ } from "../../i18n/lang";


// 冲突相关错误码
const ERROR_SYNC_CONFLICT = 530;

const AUTH_ERROR_REIMPORT_CODES = new Set([307, 308, 309, 310]);

// 用户自发编辑类消息：默认不自动注入 activeSyncContext，仅在显式传入 context（同步轮次 NeedPush 推送）时携带
// Live-edit actions: never auto-inject activeSyncContext unless caller explicitly passes a sync context
const LIVE_EDIT_ACTIONS = new Set<WSAction.WSSendAction>([
  WSAction.NoteReceiveModify,
  WSAction.NoteReceiveDelete,
  WSAction.NoteReceiveRename,
  WSAction.FileReceiveUploadCheck,
  WSAction.FileReceiveDelete,
  WSAction.FileReceiveRename,
  WSAction.FolderReceiveModify,
  WSAction.FolderReceiveDelete,
  WSAction.FolderReceiveRename,
  WSAction.SettingReceiveModify,
  WSAction.SettingReceiveDelete,
]);

export function skipDirectionalAction(direction: "pull" | "push", action: string): boolean {
  if (/^(Note|File|Folder|Setting)Sync(Delete|Rename|Clear)$/.test(action)) return true;
  if (direction === "pull") return ["NoteSyncNeedPush", "FileUpload", "SettingSyncNeedUpload"].includes(action);
  return /^(Note|File|Folder|Setting)Sync(Modify|Update|Mtime|ChunkDownload)$/.test(action);
}

const AUTH_ERROR_FALLBACK_MESSAGES: Record<number, string> = {
  307: "Authorization token is missing",
  308: "Session expired or token has been revoked",
  309: "Authorization token is invalid or incomplete",
  310: "Authorization token has expired",
  312: "Authorization token is restricted by IP",
  313: "Authorization token is restricted by user agent",
  314: "Authorization token is restricted by client",
  315: "Authorization token scope is restricted",
};

export interface StructuredMessageData {
  code: number;
  status?: boolean;
  message?: string;
  details?: string;
  data?: Record<string, unknown> | null;
  vault?: string;
  context?: string; // 当前同步上下文 / Current sync context
  // WSResponse 信封 pageIndex，线上值 1-based：0/undefined=非分页消息，n>0=下载第 n-1 页（设计稿 §4.3，
  // 用户澄清覆盖设计稿 §2.4 的旧假设）。JSON 模式下该字段随服务端顶层 JSON 天然携带；pb 模式由
  // protobuf_mapper.ts 的 deReceivePacket 透传。1-based->0-based 转换统一在 handleStructuredMessage 做。
  // WSResponse envelope pageIndex, wire value is 1-based: 0/undefined=non-paginated message,
  // n>0=download page n-1 (design §4.3; this supersedes design §2.4's original assumption per
  // user clarification). JSON mode carries it naturally as a top-level key; pb mode passes it
  // through via protobuf_mapper.ts's deReceivePacket. The 1-based->0-based conversion happens in
  // exactly one place: handleStructuredMessage below.
  pageIndex?: number;
}

function normalizeNoticeValue(value: unknown): string {
  if (value == null) return "";
  if (Array.isArray(value)) {
    return value
      .map(item => normalizeNoticeValue(item))
      .filter(Boolean)
      .join(", ");
  }

  const text = safeStringify(value).trim();
  return text === "undefined" ? "" : text;
}

export function formatAuthorizationError(data: StructuredMessageData): string {
  const message = normalizeNoticeValue(data.message) || AUTH_ERROR_FALLBACK_MESSAGES[data.code] || "Authorization failed";
  const details = normalizeNoticeValue(data.details);
  const detailsText = details ? " Details=" + details : "";
  const authFailureText = (message + " " + details).toLowerCase();
  const needsReimportHint = AUTH_ERROR_REIMPORT_CODES.has(data.code) ||
    authFailureText.includes("rotated") ||
    authFailureText.includes("revoked") ||
    authFailureText.includes("no longer exists") ||
    authFailureText.includes("missing");
  const hint = needsReimportHint ? " Hint=Please re-import the API configuration from the management console." : "";

  return "Service Authorization Error: Code=" + data.code + " Msg=" + message + detailsText + hint;
}

export class WebSocketManager {
  public client: WebSocketClient;
  private plugin: FastSync;
  private currentStartHandleId = 0;
  private temporary?: { incremental: boolean; direction: "pull" | "push"; timer: number };
  get oneWayPending() { return !!this.temporary; }

  // A paused client must never enter the normal startup or reconnect path.
  async runOneWay(direction: "pull" | "push", incremental = false) {
    const p = this.plugin;
    if (p.unloaded || this.temporary || p.isSyncing || p.syncState.activeSyncContext ||
        !p.settings.syncEnabled || (direction === "push" && p.settings.readonlySyncEnabled) ||
        !p.settings.api || !p.settings.apiToken || !p.settings.vault) {
      showSyncNotice($("ui.tools.unavailable"));
      return;
    }
    if (this.isRegister) {
      if (!this.isAuth) return showSyncNotice($("ui.tools.waitConnection"));
      return handleSync(p, incremental, "note", direction);
    }
    p.syncState.pendingSyncType = null;
    const request = { direction, incremental, timer: window.setTimeout(() => {
      if (this.temporary === request) {
        this.unRegister(true);
        showSyncNotice($("ui.status.failed"));
      }
    }, 30000) };
    this.temporary = request;
    showSyncNotice($("ui.menu.reconnecting"));
    try {
      await this.client.register();
    } catch {
      if (this.temporary === request) {
        this.unRegister(true);
        showSyncNotice($("ui.status.failed"));
      }
    }
  }

  private endTemporary() {
    if (!this.temporary) return;
    window.clearTimeout(this.temporary.timer);
    this.temporary = undefined;
    this.plugin.syncState.onRoundEnd = undefined;
    this.plugin.syncState.pendingSyncType = null;
    this.client.unRegister(true);
  }
  // startupDelay 按设置文案（setting.sync.startup_delay_desc）本意是只延迟"首次"检查更新，
  // 用于错开 Obsidian 启动时其他插件并发加载造成的卡顿；不应在每次断线重连时都重复套用。
  // startupDelay is documented as delaying only the "first" update check, to avoid contending
  // with other plugins loading at Obsidian startup — it should not be re-applied on every reconnect.
  private hasAppliedStartupDelay = false;

  // --- 轻量事件总线，用于分批发送时等待服务端 BatchAck ---
  // Lightweight event bus for awaiting server BatchAck during batch send
  private _listeners: Map<string, Set<(...args: unknown[]) => void>> = new Map();

  /**
   * 订阅事件 / Subscribe to an event
   */
  public on(event: string, cb: (...args: unknown[]) => void): void {
    if (!this._listeners.has(event)) {
      this._listeners.set(event, new Set());
    }
    this._listeners.get(event)!.add(cb);
  }

  /**
   * 取消订阅事件 / Unsubscribe from an event
   */
  public off(event: string, cb: (...args: unknown[]) => void): void {
    const cbs = this._listeners.get(event);
    if (cbs) {
      cbs.delete(cb);
      if (cbs.size === 0) {
        this._listeners.delete(event);
      }
    }
  }

  /**
   * 触发事件 / Emit an event
   */
  public emit(event: string, ...args: unknown[]): void {
    const cbs = this._listeners.get(event);
    if (cbs) {
      cbs.forEach(cb => cb(...args));
    }
  }

  constructor(plugin: FastSync) {
    this.plugin = plugin;
    this.client = new WebSocketClient(this.plugin, {
      getWsUrl: (count) => {
        const client = CLIENT_TYPE;
        const clientName = encodeURIComponent(this.plugin.getClientName());
        const clientVersion = this.plugin.manifest.version || "";
        // Always include protocol=protobuf regardless of settings
        // 无论设置如何，始终包含 protocol=protobuf 参数
        const useProtoParam = "&protocol=protobuf";
        // pv=2：声明客户端支持 v2 握手协商（auth 响应携带协商块、窗口流水线、pb 提前升级）
        // pb=1/0：客户端本地 protobufEnabled 设置，供服务端判定是否提前升级 pb（设计稿 §2.2）
        const isProtobufEnabled = this.plugin.settings.protobufEnabled !== false;
        const negotiationParams = "&pv=2&pb=" + (isProtobufEnabled ? "1" : "0");
        return addRandomParam(
          this.plugin.runWsApi +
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
      },
      preConnectProbe: async () => {
        const needProbe = this.plugin.settings.autoRedirectEnabled || this.plugin.settings.wsPreProbeEnabled;
        if (needProbe) {
          return await this.plugin.api.probeApiRedirect(this.plugin.runApi);
        }
        return true;
      },
      onOpen: (client) => {
        client.Send(WSAction.ClientReceiveAuth, this.plugin.settings.apiToken);
        dump("Service authorization");
      },
      onClose: (_client, _code, _reason) => {
        this.endTemporary();
        this.resetConnectionRuntimeState();
      },
      onMessage: (_client, action, data) => {
        this.handleStructuredMessage(action, data);
      },
      serializeMessage: (action, payload) => {
        return enSendDTOToProtobuf(action, payload);
      },
      deserializeMessage: (data) => {
        return deReceivePacket(data) as unknown as { action: string; [key: string]: unknown };
      },
    });

    // 绑定大流量下载 binary handler
    this.client.registerBinaryHandler(BINARY_PREFIX_FILE_SYNC, (data) => {
      if ((!this.temporary || this.plugin.syncState.activeSyncContext) && this.plugin.syncState.direction !== "push") void handleFileChunkDownload(data, this.plugin);
    });
  }

  /**
   * 统一清理连接级运行时状态（在 onClose 和 unRegister 时均调用），
   * 防止残留的同步上下文、下载会话、并发槽位、批发送会话或旧 pv2 协商参数污染下次连接。
   */
  private resetConnectionRuntimeState(): void {
    this.currentStartHandleId++;
    this.plugin.isSyncing = false;
    this.plugin.isSyncRequesting = false;
    this.plugin.syncState.activeSyncContext = null;
    this.plugin.syncState.pendingSyncEndTimestamps = {};
    this.plugin.syncState.pendingNotePushPaths.clear();
    this.plugin.syncState.pendingFilePushPaths.clear();
    this.plugin.syncState.pendingConfigPushPaths.clear();
    this.plugin.syncState.pendingNotePushPageIndex.clear();
    this.plugin.syncState.pendingFilePushPageIndex.clear();
    this.plugin.syncState.pendingConfigPushPageIndex.clear();
    this.plugin.syncState.pendingNoteSendSnapshots.clear();
    this.plugin.syncPageStateMap.clear();
    if (this.plugin.syncState.progressCheckIntervalId !== null) {
      window.clearInterval(this.plugin.syncState.progressCheckIntervalId);
      this.plugin.syncState.progressCheckIntervalId = null;
    }

    // 重置 pv2 协商字段为默认值，避免重连到旧版本服务端时沿用上一次协商参数
    this.plugin.syncState.pipelineWindowUp = 0;
    this.plugin.syncState.pipelineWindowDown = 0;
    this.plugin.syncState.syncUpChunkNum = 100;
    this.plugin.syncState.syncDownChunkNum = 50;
    this.plugin.syncState.negotiated = false;

    resetFileDownloadSessions(this.plugin);
    clearUploadQueue();
    this.plugin.concurrencyLimiter.clear();
    settleAllBatchSendSessionsOnClose();
    this.plugin.progressTracker.forceComplete();
  }

  // 代理一些 WebSocketClient 的方法和属性以保持向后兼容性
  public get ws(): WebSocket | null {
    return this.client.ws;
  }
  public get isOpen(): boolean {
    return this.client.isOpen;
  }
  public get isAuth(): boolean {
    return this.client.isAuth;
  }
  public set isAuth(val: boolean) {
    this.client.isAuth = val;
  }
  public get useProtobuf(): boolean {
    return this.client.useProtobuf;
  }
  public get isRegister(): boolean {
    return this.client.isRegister;
  }
  public set isRegister(val: boolean) {
    this.client.isRegister = val;
  }
  public get count(): number {
    return this.client.count;
  }

  public addStatusListener(listener: (status: boolean) => void) {
    this.client.addStatusListener(listener);
  }
  public removeStatusListener(listener: (status: boolean) => void) {
    this.client.removeStatusListener(listener);
  }
  public addActivityListener(listener: () => void) {
    this.client.addActivityListener(listener);
  }
  public pause() {
    this.connectOnly = false;
    window.sessionStorage.setItem("fast-note-sync:paused:" + this.plugin.app.vault.getName(), "1");
    this.unRegister(true);
  }
  private connectOnly = false;
  public resume(connectOnly = false) {
    if (this.temporary) return;
    this.connectOnly = connectOnly;
    window.sessionStorage.removeItem("fast-note-sync:paused:" + this.plugin.app.vault.getName());
    return this.register();
  }
  public register() {
    return this.client.register();
  }
  public unRegister(setUnregistered = false) {
    if (this.temporary) this.endTemporary();
    else this.client.unRegister(setUnregistered);
    this.resetConnectionRuntimeState();
  }
  public isConnected(): boolean {
    return this.client.isConnected();
  }
  public triggerReconnect() {
    if (this.isRegister && !this.temporary) this.client.triggerReconnect();
  }
  public SendMessage(action: WSAction.WSSendAction, data: unknown, before?: () => boolean, after?: () => void, context?: string): Promise<boolean> {
    if (LIVE_EDIT_ACTIONS.has(action) && (this.plugin.syncState.direction === "pull" || (this.temporary && !context))) return Promise.resolve(false);
    const injectedData = this.injectContext(action, data, context);
    return this.client.SendMessage(action, injectedData, before, () => {
      // Record the send event in sync logs
      // 在同步日志中记录发送事件
      SyncLogManager.getInstance().logSentMessage(action, injectedData as object | string, this.plugin.currentSyncType);
      after?.();
    });
  }
  public Send(action: WSAction.WSSendAction, data: unknown, after?: () => void, context?: string): boolean {
    if (LIVE_EDIT_ACTIONS.has(action) && (this.plugin.syncState.direction === "pull" || (this.temporary && !context))) return false;
    const injectedData = this.injectContext(action, data, context);
    return this.client.Send(action, injectedData, () => {
      // Record the send event in sync logs
      // 在同步日志中记录发送事件
      SyncLogManager.getInstance().logSentMessage(action, injectedData as object | string, this.plugin.currentSyncType);
      after?.();
    });
  }

  /**
   * Injects the current sync context into outgoing payload if appropriate.
   * 用户自发 live-edit 动作不自动注入 activeSyncContext，防止实时编辑 ACK 误归账到同步轮次进度。
   */
  private injectContext(action: WSAction.WSSendAction, data: unknown, context?: string): unknown {
    const ctx = LIVE_EDIT_ACTIONS.has(action)
      ? context
      : (context || this.plugin.syncState.activeSyncContext);
    if (
      ctx &&
      data !== null &&
      typeof data === 'object' &&
      !('context' in (data as Record<string, unknown>))
    ) {
      return { ...(data as Record<string, unknown>), context: ctx };
    }
    return data;
  }
  public SendBinary(data: ArrayBuffer | Uint8Array, prefix: string, before?: () => boolean, after?: () => void) {
    if (this.plugin.syncState.direction === "pull") return Promise.resolve("cancelled" as const);
    return this.client.SendBinary(data, prefix, before, after);
  }

  private isStructuredMessageData(obj: unknown): obj is StructuredMessageData {
    if (typeof obj !== "object" || obj === null) {
      return false;
    }
    const record = obj as Record<string, unknown>;
    return typeof record.code === "number";
  }

  private handleStructuredMessage(msgAction: string, data: unknown) {
    if (!this.isStructuredMessageData(data)) {
      return;
    }

    // 记录接收到的消息
    if (msgAction) {
      SyncLogManager.getInstance().logReceivedMessage(msgAction, data, this.plugin.currentSyncType);
    }

    if (msgAction === WSAction.ClientReceiveAuth) {
      if (data.code <= 0 || data.code >= 300) {
        if (this.temporary) this.unRegister(true);
        showSyncNotice(formatAuthorizationError(data), 6000);
        return;
      } else {
        this.client.isAuth = true;
        const paths = (data.data?.["paths"] as string[]) || [];
        this.plugin.shareIndicatorManager?.updateSharedPaths(paths);
        if (data.data) {
          const serverVersion = (data.data["version"] as string) ?? this.plugin.localStorageManager.getMetadata("serverVersion");
          const serverChangelog = (data.data["changelog"] as string) ?? this.plugin.localStorageManager.getMetadata("serverChangelog");
          this.plugin.localStorageManager.setMetadata("serverVersion", serverVersion);
          this.plugin.localStorageManager.setMetadata("serverChangelog", serverChangelog);
        }

        // 握手合并（设计稿 §5.2）：pv>=2 的服务端在 auth 响应追加协商块，此处必须在 StartHandle() 之前
        // 写入 syncState，因为 sendSyncInBatches 的窗口大小/chunkNum 默认取 syncState 当前值。
        // 旧服务端（无协商块）：所有协商字段保持 sync_state.ts 的默认值（negotiated=false, window=0），
        // 即现状 stop-and-wait，行为零变化。
        if (data.data) {
          const nego = data.data;
          let negotiated = false;
          if (typeof nego.syncUpChunkNum === "number") {
            this.plugin.syncState.syncUpChunkNum = nego.syncUpChunkNum;
            negotiated = true;
          }
          if (typeof nego.syncDownChunkNum === "number") {
            this.plugin.syncState.syncDownChunkNum = nego.syncDownChunkNum;
            negotiated = true;
          }
          if (typeof nego.pipelineWindowUp === "number") {
            this.plugin.syncState.pipelineWindowUp = nego.pipelineWindowUp;
            negotiated = true;
          }
          if (typeof nego.pipelineWindowDown === "number") {
            this.plugin.syncState.pipelineWindowDown = nego.pipelineWindowDown;
            negotiated = true;
          }
          this.plugin.syncState.negotiated = negotiated;
          // protobufAck===true：服务端已在 auth 响应后提前 setUseProtobuf，本连接后续下行帧即为 pb，
          // 客户端同步跟进，无需再等 ClientInfo 响应触发升级（websocket_client.ts 该触发仍保留作旧服务端路径）
          if (nego.protobufAck === true && this.plugin.settings.protobufEnabled !== false) {
            this.client.useProtobuf = true;
            dump("WS Client upgraded to Protobuf via auth negotiation (pv2)");
          }
        }

        dump("Service authorization success");
        this.client.notifyStatusChange(true);

        this.sendClientInfo();
        void this.StartHandle();
      }
      return;
    }

    if (msgAction === WSAction.ClientReceiveInfo) {
      if (data.code <= 0 || data.code >= 300) {
        return;
      } else {
        if (data.data) {
          this.plugin.versionManager.updateFromClientInfo(data.data);
        }
      }
      return;
    }

    if (this.temporary && !this.plugin.syncState.activeSyncContext) return;
    // A live broadcast must not overwrite the authoritative source or race the snapshot.
    if (this.plugin.syncState.direction && !data.context && /^(Note|File|Folder|Setting)Sync(Modify|Delete|Rename|Update|Mtime|Clear)$/.test(msgAction)) return;

    // 校验 Vault 归属（错误与成功分支均需先校验，防止跨库消息污染本库计数与状态）
    if (typeof data === "object" && "vault" in data && data.vault != null && data.vault !== "" && data.vault !== this.plugin.settings.vault) {
      dump("Service vault " + data.vault + " not match " + this.plugin.settings.vault);
      return;
    }

    // 基于 Context 进行过滤（Issue #279 / PR #280 / P1-12）：
    // 只要消息显式携带非空 context 且与当前 activeSyncContext（包括 null，即已取消/超时）不一致即丢弃；
    // 放行无 context 的实时广播与实时编辑 ACK/NoteSyncMtime 回复
    const incomingContext = typeof data.context === "string" ? data.context : "";
    if (incomingContext !== "" && incomingContext !== this.plugin.syncState.activeSyncContext) {
      dump(`[SyncContext] Discard message ${msgAction} due to mismatched context. Expected: ${this.plugin.syncState.activeSyncContext}, Got: ${incomingContext}`);
      return;
    }

    if (data.code <= 0 || data.code >= 300) {
      this.handleErrorMessage(msgAction, data);
      return;
    }

    const handler = receiveOperators.get(msgAction);
    if (handler) {
      // WSResponse 信封 pageIndex 转换（设计稿 §4.3，唯一转换点）：线上 1-based，
      // 0/undefined = 非分页消息（不并入 payload，下游按 undefined 走旧路径）；
      // n>0 = 下载第 n-1 页，转换为内部 0-based 值并入 payload.pageIndex
      const rawPageIndex = typeof data.pageIndex === 'number' ? data.pageIndex : 0;
      const pageIndex = rawPageIndex > 0 ? rawPageIndex - 1 : undefined;

      const direction = this.plugin.syncState.direction;
      const path = (data.data as {path?:string} | undefined)?.path;
      const outsideMirror = direction && path && (!this.plugin.syncState.mirror?.allowed.has(path)) &&
        /^(NoteSyncModify|NoteSyncMtime|FileSyncUpdate|FileSyncMtime|FolderSyncModify|NoteSyncNeedPush|FileUpload)$/.test(msgAction) &&
        this.plugin.syncState.activeSyncContext?.startsWith("mirror-v1-");
      if (direction && (outsideMirror || skipDirectionalAction(direction, msgAction))) {
        // Skipped page entries still count towards the ACK watermark. Live broadcasts do not.
        if (incomingContext || pageIndex !== undefined) {
          const kind = msgAction.startsWith("Note") ? "note" : msgAction.startsWith("File") ? "file" :
            msgAction.startsWith("Folder") ? "folder" : "setting";
          this.plugin.recordSyncCompleted(kind, pageIndex);
        }
        return;
      }

      let payload: unknown = data.data;
      if (typeof data.data === 'object' && data.data !== null) {
        const merged = { ...data.data };
        if (data.context) merged.context = data.context;
        if (pageIndex !== undefined) merged.pageIndex = pageIndex;
        payload = merged;
      }
      void handler(payload, this.plugin);
      this.client.notifyActivity();
    }
  }

  private handleErrorMessage(msgAction: string, data: StructuredMessageData): void {
    const payloadData = data.data;
    const rawSessionId = payloadData && typeof payloadData === "object"
      ? (payloadData.sessionID ?? payloadData.sessionId)
      : undefined;
    const sessionId = typeof rawSessionId === "string" && rawSessionId !== "" ? rawSessionId : null;

    const rawPath = payloadData && typeof payloadData === "object"
      ? (payloadData.path ?? payloadData.Path)
      : undefined;
    const rawPathStr = typeof rawPath === "string" && rawPath !== "" ? rawPath : null;
    const normalizedPath = rawPathStr ? normalizePath(rawPathStr) : null;

    // 处理冲突相关错误码
    if (data.code === ERROR_SYNC_CONFLICT) {
      void this.handleConflictError(data);
      if (normalizedPath) {
        this.plugin.concurrencyLimiter.releaseSlot(normalizedPath);
        if (rawPathStr && rawPathStr !== normalizedPath) {
          this.plugin.concurrencyLimiter.releaseSlot(rawPathStr);
        }
        const wasSyncPush =
          this.plugin.syncState.pendingNotePushPaths.delete(normalizedPath) ||
          (rawPathStr !== null && this.plugin.syncState.pendingNotePushPaths.delete(rawPathStr)) ||
          this.plugin.syncState.pendingNotePushPageIndex.has(normalizedPath);
        const pageIndex = this.plugin.syncState.pendingNotePushPageIndex.get(normalizedPath)
          ?? (rawPathStr ? this.plugin.syncState.pendingNotePushPageIndex.get(rawPathStr) : undefined);
        this.plugin.syncState.pendingNotePushPageIndex.delete(normalizedPath);
        if (rawPathStr) this.plugin.syncState.pendingNotePushPageIndex.delete(rawPathStr);
        this.plugin.syncState.pendingNoteSendSnapshots.delete(normalizedPath);
        if (wasSyncPush) {
          this.plugin.recordSyncCompleted('note', pageIndex);
        }
      }
      return;
    }

    if (data.code === 463 && sessionId) {
      receiveFileUploadSessionNotFound(sessionId, this.plugin);
      return;
    }

    const errorMsg = normalizeNoticeValue(data.message);
    const errorDetails = data.details ? " Details=" + normalizeNoticeValue(data.details) : "";
    showSyncNotice("Service Error: Code=" + data.code + " Message=" + errorMsg + errorDetails);

    // 含有 sessionID 时先按上传会话清理
    if (sessionId) {
      receiveFileUploadSessionNotFound(sessionId, this.plugin);
      return;
    }

    if (!normalizedPath) {
      return;
    }

    // 按 msgAction 精准分发错误清理与完成计数，不再盲目自增 fileSyncTasks.completed
    if (
      msgAction === WSAction.FileReceiveChunkDownload ||
      msgAction === WSAction.FileSyncChunkDownload ||
      msgAction === WSAction.FileSyncUpdate
    ) {
      const tempKeyNorm = `temp_${normalizedPath}`;
      const tempKeyRaw = rawPathStr ? `temp_${rawPathStr}` : tempKeyNorm;
      const tempSession = this.plugin.fileDownloadSessions.get(tempKeyNorm) ?? this.plugin.fileDownloadSessions.get(tempKeyRaw);
      this.plugin.fileDownloadSessions.delete(tempKeyNorm);
      this.plugin.fileDownloadSessions.delete(tempKeyRaw);
      const slotKey = tempSession?.initialSlotKey || `download_${normalizedPath}`;
      this.plugin.concurrencyLimiter.releaseSlot(slotKey);
      if (rawPathStr && rawPathStr !== normalizedPath) {
        this.plugin.concurrencyLimiter.releaseSlot(`download_${rawPathStr}`);
      }
      if (tempSession || this.plugin.syncState.activeSyncContext) {
        this.plugin.fileSyncTasks.failed++;
        this.plugin.recordSyncCompleted('file', tempSession?.pageIndex);
      }
      return;
    }

    if (msgAction.startsWith("Note")) {
      this.plugin.concurrencyLimiter.releaseSlot(normalizedPath);
      if (rawPathStr && rawPathStr !== normalizedPath) {
        this.plugin.concurrencyLimiter.releaseSlot(rawPathStr);
      }
      this.plugin.syncState.pendingNoteSendSnapshots.delete(normalizedPath);
      const wasSyncPush =
        this.plugin.syncState.pendingNotePushPaths.delete(normalizedPath) ||
        (rawPathStr !== null && this.plugin.syncState.pendingNotePushPaths.delete(rawPathStr)) ||
        this.plugin.syncState.pendingNotePushPageIndex.has(normalizedPath);
      const pageIndex = this.plugin.syncState.pendingNotePushPageIndex.get(normalizedPath)
        ?? (rawPathStr ? this.plugin.syncState.pendingNotePushPageIndex.get(rawPathStr) : undefined);
      this.plugin.syncState.pendingNotePushPageIndex.delete(normalizedPath);
      if (rawPathStr) this.plugin.syncState.pendingNotePushPageIndex.delete(rawPathStr);
      if (wasSyncPush) {
        this.plugin.noteSyncTasks.failed++;
        this.plugin.recordSyncCompleted('note', pageIndex);
      }
      return;
    }

    if (msgAction.startsWith("Setting") || msgAction.startsWith("Config")) {
      this.plugin.concurrencyLimiter.releaseSlot(normalizedPath);
      if (rawPathStr && rawPathStr !== normalizedPath) {
        this.plugin.concurrencyLimiter.releaseSlot(rawPathStr);
      }
      const wasSyncPush =
        this.plugin.syncState.pendingConfigPushPaths.delete(normalizedPath) ||
        (rawPathStr !== null && this.plugin.syncState.pendingConfigPushPaths.delete(rawPathStr)) ||
        this.plugin.syncState.pendingConfigPushPageIndex.has(normalizedPath);
      const pageIndex = this.plugin.syncState.pendingConfigPushPageIndex.get(normalizedPath)
        ?? (rawPathStr ? this.plugin.syncState.pendingConfigPushPageIndex.get(rawPathStr) : undefined);
      this.plugin.syncState.pendingConfigPushPageIndex.delete(normalizedPath);
      if (rawPathStr) this.plugin.syncState.pendingConfigPushPageIndex.delete(rawPathStr);
      if (wasSyncPush) {
        this.plugin.configSyncTasks.failed++;
        this.plugin.recordSyncCompleted('setting', pageIndex);
      }
      return;
    }

    if (msgAction.startsWith("Folder")) {
      this.plugin.concurrencyLimiter.releaseSlot(normalizedPath);
      if (this.plugin.syncState.activeSyncContext) {
        this.plugin.folderSyncTasks.failed++;
        this.plugin.recordSyncCompleted('folder');
      }
      return;
    }

    if (msgAction.startsWith("File")) {
      this.plugin.concurrencyLimiter.releaseSlot(normalizedPath);
      this.plugin.concurrencyLimiter.releaseSlot(`download_${normalizedPath}`);
      if (rawPathStr && rawPathStr !== normalizedPath) {
        this.plugin.concurrencyLimiter.releaseSlot(rawPathStr);
        this.plugin.concurrencyLimiter.releaseSlot(`download_${rawPathStr}`);
      }
      const wasSyncPush =
        this.plugin.syncState.pendingFilePushPaths.delete(normalizedPath) ||
        (rawPathStr !== null && this.plugin.syncState.pendingFilePushPaths.delete(rawPathStr)) ||
        this.plugin.syncState.pendingFilePushPageIndex.has(normalizedPath);
      const pageIndex = this.plugin.syncState.pendingFilePushPageIndex.get(normalizedPath)
        ?? (rawPathStr ? this.plugin.syncState.pendingFilePushPageIndex.get(rawPathStr) : undefined);
      this.plugin.syncState.pendingFilePushPageIndex.delete(normalizedPath);
      if (rawPathStr) this.plugin.syncState.pendingFilePushPageIndex.delete(rawPathStr);
      if (wasSyncPush) {
        this.plugin.fileSyncTasks.failed++;
        this.plugin.recordSyncCompleted('file', pageIndex);
      }
      return;
    }

    // 未知动作兜底仅释放可能占用的并发槽位，不污染特定类型任务计数
    this.plugin.concurrencyLimiter.releaseSlot(normalizedPath);
  }

  public sendClientInfo() {
    if (!this.client.isAuth) {
      return;
    }

    const clientName = this.plugin.getClientName();
    const isProtobufEnabled = this.plugin.settings.protobufEnabled !== false;

    if (!isProtobufEnabled) {
      // Reset client's Protobuf flag immediately to fallback to JSON format
      // 立即将客户端的 Protobuf 标志重置为 false 以退回到 JSON 格式
      this.client.useProtobuf = false;
    }

    this.Send(WSAction.ClientReceiveInfo, {
      name: clientName,
      version: this.plugin.manifest.version,
      type: CLIENT_TYPE,
      isDesktop: Platform.isDesktop,
      isMobile: Platform.isMobile,
      isPhone: Platform.isPhone,
      isTablet: Platform.isTablet,
      isMacOS: Platform.isMacOS,
      isWin: Platform.isWin,
      isLinux: Platform.isLinux,
      offlineSyncStrategy: this.plugin.settings.offlineSyncStrategy,
      protobuf: isProtobufEnabled,
    });
  }

  public async StartHandle() {
    const handleId = ++this.currentStartHandleId;
    const isStillValid = () =>
      handleId === this.currentStartHandleId && this.client.isAuth && this.isConnected();

    dump(`Service start handle, id: ${handleId}`);

    // 验收断言（设计稿 §5.2 第 2 点）：协商写入必须先于 StartHandle 调用完成——
    // 要么本连接已完成 pv2 协商（negotiated=true），要么服务端是不支持协商的 v1（协商字段维持默认值，
    // 后续走 stop-and-wait）。这里只做非阻断式告警，禁止把 handleStructuredMessage 里的协商写入移到
    // StartHandle() 调用之后。
    if (!this.plugin.syncState.negotiated) {
      dump(`[Negotiation] StartHandle entered without pv2 negotiation — treating server as v1 (stop-and-wait fallback)`);
    }

    if (!this.temporary && this.plugin.settings.startupDelay > 0 && !this.hasAppliedStartupDelay) {
      this.hasAppliedStartupDelay = true;
      dump(`Startup delay: ${this.plugin.settings.startupDelay}ms`);
      await new Promise((resolve) => window.setTimeout(resolve, this.plugin.settings.startupDelay));
    }

    if (!isStillValid()) {
      dump(`Service start handle cancelled, id: ${handleId}`);
      return;
    }

    // 等待 fileHashManager 初始化完成
    if (!this.plugin.fileHashManager || !this.plugin.fileHashManager.isReady()) {
      dump(`Waiting for fileHashManager to be ready...`);

      // 最多等待 30 秒
      const maxWaitTime = 30000;
      const startTime = Date.now();

      while (!this.plugin.fileHashManager || !this.plugin.fileHashManager.isReady()) {
        if (!isStillValid()) {
          dump(`Service start handle cancelled while waiting for fileHashManager, id: ${handleId}`);
          return;
        }
        if (Date.now() - startTime > maxWaitTime) {
          dump(`FileHashManager initialization timeout after ${maxWaitTime}ms`);
          showSyncNotice("文件哈希管理器初始化超时,同步可能不稳定");
          break;
        }
        await new Promise((resolve) => window.setTimeout(resolve, 100));
      }

      if (!isStillValid()) {
        dump(`Service start handle cancelled after fileHashManager wait, id: ${handleId}`);
        return;
      }

      if (this.plugin.fileHashManager && this.plugin.fileHashManager.isReady()) {
        dump("FileHashManager is ready, proceeding with sync");
      }
    }

    if (!isStillValid()) {
      dump(`Service start handle aborted (connection/auth lost), id: ${handleId}`);
      return;
    }

    const request = this.temporary;
    if (request) {
      window.clearTimeout(request.timer);
      const state = this.plugin.syncState;
      if (state.onRoundEnd) return;
      state.onRoundEnd = () => this.endTemporary();
      try {
        await handleSync(this.plugin, request.incremental, "note", request.direction);
      } finally {
        if (this.temporary === request && !state.activeSyncContext) this.endTemporary();
      }
      return;
    }

    if (this.connectOnly) {
      this.connectOnly = false;
      return;
    }
    this.plugin.isFirstSync = true;

    // 检查是否有用户手动触发的待执行同步 / Check if user manually triggered a pending sync
    const pendingType = this.plugin.syncState.pendingSyncType;
    this.plugin.syncState.pendingSyncType = null;

    if (pendingType === "inventory") void startupInventorySync(this.plugin);
    else if (pendingType === "full") void startupFullSync(this.plugin);
    else if (pendingType === "quick" || !this.plugin.settings.manualSyncEnabled)
      void startupSync(this.plugin);
  }

  private async handleConflictError(data: StructuredMessageData) {
    const payloadData = data.data;
    let path = "";
    let serverContent = "";
    let hasServerContent = false;
    let baseContent = "";
    let serverHash = "";

    if (payloadData && typeof payloadData === "object") {
      const rawPath = payloadData.path ?? payloadData.Path;
      if (typeof rawPath === "string") {
        path = normalizePath(rawPath);
      }
      const rawServerContent = payloadData.serverContent ?? payloadData.ServerContent;
      if (typeof rawServerContent === "string") {
        serverContent = rawServerContent;
        hasServerContent = true;
      }
      const rawBaseContent = payloadData.baseContent ?? payloadData.BaseContent;
      if (typeof rawBaseContent === "string") {
        baseContent = rawBaseContent;
      }
      const rawServerHash = payloadData.serverHash ?? payloadData.ServerHash;
      if (typeof rawServerHash === "string") {
        serverHash = rawServerHash;
      } else if (typeof rawServerHash === "number") {
        serverHash = String(rawServerHash);
      }
    }

    dump("[ConflictDebug] handleConflictError triggered. Path:", path,
         "serverContent length:", hasServerContent ? serverContent.length : "undefined/null",
         "serverHash:", serverHash,
         "strategy:", this.plugin.settings.offlineSyncStrategy);

    if (this.plugin.settings.offlineSyncStrategy === "manualMerge" &&
        path !== "" && hasServerContent && serverHash !== "") {

      const conflictData = {
        serverContent,
        baseContent: baseContent || "",
        serverHash,
        message: $("ui.log.error_code.530") || "检测到同步冲突，需要手动处理"
      };

      SyncLogManager.getInstance().addLog(
        'error',
        'NoteManualMergeConflict',
        JSON.stringify(conflictData),
        'error',
        path,
        this.plugin.settings.vault
      );

      // 写入 Base、Remote 和 Meta 物理冲突文件到 conflict-notes (位于插件目录下，文件名附加路径哈希以防碰撞)
      try {
        const adapter = this.plugin.app.vault.adapter;
        const conflictDir = `${getPluginDir(this.plugin)}/conflict-notes`;
        if (!(await adapter.exists(conflictDir))) {
          await adapter.mkdir(conflictDir);
        }

        const safeName = path.replace(/\.md$/, "").replace(/[/\\]/g, "_");
        const pathHash = hashContent(path);
        const baseBackupPath = `${conflictDir}/${safeName}_${pathHash}.base.md`;
        const remoteBackupPath = `${conflictDir}/${safeName}_${pathHash}.remote.md`;
        const metaBackupPath = `${conflictDir}/${safeName}_${pathHash}.meta.json`;

        await adapter.write(baseBackupPath, baseContent);
        await adapter.write(remoteBackupPath, serverContent);
        await adapter.write(metaBackupPath, JSON.stringify({
          path,
          serverHash,
          updatedAt: Date.now(),
        }));
      } catch (e) {
        dump("Failed to create conflict-notes backup files:", e);
      }

      this.plugin.syncState.conflictedPaths.add(path);
      this.plugin.syncState.newConflictedPathsThisRound.add(path);
      this.plugin.localStorageManager.setConflictedPaths(this.plugin.syncState.conflictedPaths);
      this.plugin.statusBarManager.updateConflictBadge();
    } else {
      if (path !== "") {
        dump("Conflict detected:", { code: data.code, Path: path, message: data.message });
        showSyncNotice($("ui.status.conflict", { path: path }), 10000);
      }
    }
  }
}
