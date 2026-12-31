import { CommitSession, negotiateCommits, failure } from "./commit_session";
import type { ConfigSyncData, FileSyncData, FolderSyncData, NoteSyncData } from "../utils/types";
import { fileModify, handleFileChunkDownload, receiveSyncChunkError, BINARY_PREFIX_FILE_SYNC } from "./operator_file";
import { dump, showSyncNotice } from "../utils/helpers";
import { enSendDTOToProtobuf, deReceivePacket } from "../../pb/protobuf_mapper";
import { normalizePath } from "obsidian";
import { isPluginUnloading } from "./file/file_runtime";
import { cancelSync, receiveOperators, startupSync } from "./operator";
import { getSyncRuntime } from "./sync_runtime";
import { cleanupNoteUploadGuards, clearNoteUploadPathGuard, noteModify } from "./operator_note";
import { cleanupConfigUploadSnapshots, takeSentConfigUpload } from "./operator_config";
import { SyncLogManager } from "./sync_log_manager";
import * as WSAction from "./websocket_action";
import { WebSocketClient } from "./websocket_client";
import type FastSync from "../../main";
import { isStructuredMessageData } from "./websocket_types";
import { handleWebSocketErrorResponse, formatAuthorizationError } from "./websocket_error_handler";
import { WebSocketMessageFilter } from "./websocket_message_filter";
import { WebSocketHandshakeCoordinator } from "./websocket_handshake";

export type { StructuredMessageData } from "./websocket_types";
export { formatAuthorizationError } from "./websocket_error_handler";

type ResourceClock = "lastNoteSyncTime" | "lastFileSyncTime" | "lastFolderSyncTime";
interface InventoryRound {
  context: string;
  scope: string;
  live: Map<string, number>;
  floors: Map<ResourceClock, number>;
  pending: Map<ResourceClock, number>;
}

interface ReplayHeadState {
  scope: string;
  epoch: string;
  seq: number;
  floors: Map<string, number>;
  domains: string;
}

interface ReplayRoundHead {
  source: ReplayHeadState;
  scope: string;
  epoch: string;
  seq: number;
  domains: string;
}

function parseDomainMask(mask: string): [number, number, number] | null {
  const parts = mask.split(":");
  if (parts.length !== 3) return null;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0)) return null;
  return [nums[0], nums[1], nums[2]];
}

function cursorCoversDomains(stored: string | undefined, current: string): boolean {
  if (stored === undefined) return true;
  const s = parseDomainMask(stored);
  const c = parseDomainMask(current);
  if (!s || !c) return false;
  return s[0] >= c[0] && s[1] >= c[1] && s[2] >= c[2];
}

/**
 * High-level WebSocket manager coordinating client lifecycle, sync context injection,
 * message filtering, handshake negotiation, error dispatch, and lightweight batch ACK events.
 * 高层 WebSocket 管理器，协调客户端生命周期、同步上下文注入、消息过滤、握手协商、错误分发及轻量批确认事件总线。
 */
export class WebSocketManager {
  public client: WebSocketClient;
  private commits?: CommitSession;
  public hasPendingRename(path: string) { return this.commits?.hasPendingRename(path) ?? false; }
  public async resourceHeads(kind: "note" | "file" | "folder" | "setting", paths: string[]) {
    if (!this.commits || !this.isAuth) throw Error("Resource heads unavailable");
    return this.commits.resourceHeads(kind, paths);
  }
  public useResourceCommit() { return this.commits?.capabilities.resource === true; }
  public useNoteCommit() { return this.commits?.capabilities.note === true; }
  public isConfigConflict(_path: string): boolean { return false; }
  public async prepareCommits(notes: NoteSyncData, files: FileSyncData, configs: ConfigSyncData, folders: FolderSyncData) {
    try {
      await this.commits?.prepare(notes, files, configs, folders);
    } catch (error) {
      const frame = failure("", error);
      if (frame.code === 441) handleWebSocketErrorResponse(frame, this.plugin, "NoteCommitAck");
      else showSyncNotice(frame.details || frame.message || "Sync failed", 10000);
      throw error;
    }
  }
  private head?: ReplayHeadState;
  private roundHead?: ReplayRoundHead;
  private headPending = false;
  private headWaiters?: Set<() => void>;

  public requestChunk(session: string, index: number) {
    if (!session || !this.isAuth || !this.isConnected()) return false;
    try {
      this.client.Send("SyncChunk", { vault: this.plugin.settings.vault, session, index, cancel: index < 0 });
      return true;
    } catch {
      return false;
    }
  }

  public confirmApplied(receipt: string) {
    if (this.isAuth && receipt) this.client.Send("SyncApplied", { vault: this.plugin.settings.vault, receipt });
  }

  private cursorKey() {
    return "fns-cursor:" + JSON.stringify([this.plugin.settings.api, this.plugin.settings.vault]);
  }

  private enabledDomainsMask(): string {
    const s = this.plugin?.settings;
    const syncEnabled = s?.syncEnabled !== false;
    const fileScope = !syncEnabled
      ? "0"
      : !s?.cloudPreviewEnabled
        ? "2"
        : s?.cloudPreviewTypeRestricted
          ? "1"
          : "0";
    const configScope = s?.configSyncEnabled ? "1" : "0";
    return `${syncEnabled ? "1" : "0"}:${fileScope}:${configScope}`;
  }

  private cursor(): { epoch: string; seq: number; domains?: string } | undefined {
    const value: unknown = this.plugin.app.loadLocalStorage(this.cursorKey());
    if (value && typeof value === "object" && "epoch" in value && "seq" in value &&
        typeof value.epoch === "string" && typeof value.seq === "number" && Number.isSafeInteger(value.seq)) {
      const domains = "domains" in value && typeof value.domains === "string" ? value.domains : undefined;
      if (!cursorCoversDomains(domains, this.enabledDomainsMask())) return undefined;
      return { epoch: value.epoch, seq: value.seq, domains };
    }
  }

  private resolveHeadWaiters() {
    this.headPending = false;
    if (!this.headWaiters || this.headWaiters.size === 0) return;
    const waiters = Array.from(this.headWaiters);
    this.headWaiters.clear();
    for (const resolve of waiters) resolve();
  }

  private watch(caps: Record<string, unknown>) {
    this.head = this.roundHead = undefined;
    this.resolveHeadWaiters();
    if (!caps.syncSequence && !caps.syncReceipts && !caps.syncWindow) return;
    const cursor = caps.syncReplay === true ? this.cursor() : undefined;
    const connected = typeof this.client?.isConnected === "function" ? this.client.isConnected() : true;
    this.headPending = connected && caps.syncSequence === true && caps.syncReplay === true;
    this.client.Send("SyncWatch", {
      vault: this.plugin.settings.vault,
      sequence: caps.syncSequence === true,
      window: caps.syncWindow === true,
      receipts: caps.syncReceipts === true,
      ...(cursor ? { replay: true, epoch: cursor.epoch, after: cursor.seq } : {}),
    });
  }

  /**
   * Wait briefly for an in-flight `SyncHead` response after `SyncWatch` so reconnect sync
   * rounds receive replay floors instead of racing past `SyncHead` with `head === undefined`.
   * Resolves immediately (0ms, no timer) when `syncReplay` was not negotiated, `SyncHead`
   * already arrived, or the WebSocket is closed.
   * 在 `SyncWatch` 后有界等待在途的 `SyncHead` 响应，避免重连同步抢跑跳过 replay；
   * 若未协商 `syncReplay`、`SyncHead` 已到达或连接已关闭则立即 0ms 返回且不挂定时器。
   * @param timeoutMs Maximum wait time in milliseconds / 最大等待时间（毫秒）
   */
  public waitForReplayHead(timeoutMs = 1500): Promise<void> {
    if (!this.headPending || this.head?.scope === this.cursorKey()) {
      return Promise.resolve();
    }
    if (typeof this.client?.isConnected === "function" && !this.client.isConnected()) {
      this.resolveHeadWaiters();
      return Promise.resolve();
    }
    if (timeoutMs <= 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.headWaiters ??= new Set();
      const timerHost = typeof window !== "undefined" && typeof window.setTimeout === "function"
        ? window
        : { setTimeout, clearTimeout };
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | number | undefined;
      const done = () => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) {
          timerHost.clearTimeout(timer as number);
          timer = undefined;
        }
        this.headWaiters?.delete(done);
        resolve();
      };
      this.headWaiters.add(done);
      timer = timerHost.setTimeout(() => {
        this.headPending = false;
        done();
      }, timeoutMs);
    });
  }

  private observeHead(data: Record<string, unknown>) {
    try {
      const { epoch, seq, changes } = data;
      if (typeof epoch !== "string" || !epoch || typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0) return;
      const domains = this.enabledDomainsMask();
      const cursor = this.cursor();
      const floors = new Map<string, number>();
      let next = cursor?.seq ?? 0;
      let inventory = data.inventory === true || cursor?.epoch !== epoch || seq < next;
      if (!inventory && seq !== next && Array.isArray(changes) && changes.length <= 256) {
        for (const item of changes as Record<string, unknown>[]) {
          if (!item || item.seq !== ++next || typeof item.kind !== "string" ||
              !["note", "file", "folder", "setting"].includes(item.kind) ||
              typeof item.stamp !== "number" || !Number.isSafeInteger(item.stamp) || item.stamp < 1) {
            inventory = true;
            break;
          }
          floors.set(item.kind, Math.min(floors.get(item.kind) ?? Infinity, item.stamp - 1));
        }
      }
      if (inventory || next !== seq) for (const kind of ["note", "file", "folder", "setting"]) floors.set(kind, 0);
      this.head = { scope: this.cursorKey(), epoch, seq, floors, domains };
    } finally {
      this.resolveHeadWaiters();
    }
  }

  private inventory?: InventoryRound;
  private catchUpTimer?: number;
  private pageFailures = 0;

  private inventoryScope() {
    return JSON.stringify([this.cursorKey(), this.enabledDomainsMask(), this.plugin.settings.apiToken]);
  }

  // Hold resource clocks until completion, including SyncEnd arriving before the final page.
  // 末页可能晚于 SyncEnd 到达，仅在整轮完成后提交各资源的时间戳。
  public deferCheckpoint(field: ResourceClock, value: unknown) {
    const round = this.inventory;
    if (!round || round.context !== this.plugin.syncState.activeSyncContext ||
        typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) return false;
    round.pending.set(field, Math.max(round.pending.get(field) ?? 0, value));
    return true;
  }

  // Legacy scans reset outstanding rename receipts. Let the ACK settle first.
  public deferForMove() {
    const p = this.plugin;
    if (!this.isAuth || !this.ws || p.settings.manualSyncEnabled || !p.settings.syncEnabled ||
        (!p.pendingNoteRenames?.size && !p.pendingFileRenames?.length)) return false;
    this.scheduleCatchUp();
    return true;
  }

  private scheduleCatchUp(delay = 750) {
    const p = this.plugin, socket = this.ws, scope = this.inventoryScope();
    if (!socket || p.settings.manualSyncEnabled || !p.settings.syncEnabled || this.catchUpTimer !== undefined) return;
    const check = () => {
      this.catchUpTimer = undefined;
      if (isPluginUnloading || this.ws !== socket || !this.isAuth || scope !== this.inventoryScope() ||
          p.settings.manualSyncEnabled || !p.settings.syncEnabled) return;
      if (p.isSyncing || p.pendingFileRenames?.length || p.pendingNoteRenames?.size ||
          p.fileDownloadSessions?.size || p.concurrencyLimiter?.busy) {
        this.catchUpTimer = window.setTimeout(check, 1000);
        return;
      }
      startupSync(p);
    };
    this.catchUpTimer = window.setTimeout(check, delay);
  }

  public beginInventory(eligibleForAdvance: boolean) {
    if (eligibleForAdvance && this.catchUpTimer !== undefined) {
      window.clearTimeout(this.catchUpTimer);
      this.catchUpTimer = undefined;
    }
    const context = this.plugin.syncState?.activeSyncContext;
    this.inventory = eligibleForAdvance && context && this.plugin.settings.syncEnabled
      ? { context, scope: this.inventoryScope(), live: new Map(), floors: new Map(), pending: new Map() }
      : undefined;
  }

  // Only rewind an existing watermark. Never advance it on a server hint.
  // 服务端提示只允许回退时间水位，不能替代已落盘的确认。
  public prepareReplay(eligibleForAdvance = true) {
    const scope = this.cursorKey();
    const head = this.head?.scope === scope ? this.head : undefined;
    if (!head) {
      this.roundHead = undefined;
      return undefined;
    }
    const domains = this.enabledDomainsMask();
    const floors = cursorCoversDomains(head.domains, domains)
      ? head.floors
      : new Map<string, number>([["note", 0], ["file", 0], ["folder", 0], ["setting", 0]]);
    this.roundHead = eligibleForAdvance
      ? { source: head, scope, epoch: head.epoch, seq: head.seq, domains }
      : undefined;
    return floors;
  }

  public finishReplay(success: boolean) {
    const round = this.inventory;
    this.inventory = undefined;
    if (round && success) {
      success = round.scope === this.inventoryScope() && round.context === this.plugin.syncState.activeSyncContext;
      if (success) {
        this.pageFailures = 0;
        for (const [field, end] of round.pending) {
          this.plugin.localStorageManager.setMetadata(field, Math.min(end, round.floors.get(field) ?? Infinity));
        }
        if (round.floors.size) {
          this.scheduleCatchUp();
          success = false; // retain the earlier replay cursor until catch-up succeeds
        }
      }
    }
    const head = this.roundHead;
    this.roundHead = undefined;
    if (!head || !success || head.scope !== this.cursorKey()) return;
    try {
      this.plugin.app.saveLocalStorage(head.scope, { epoch: head.epoch, seq: head.seq, domains: head.domains });
    } catch {
      return;
    }
    if (head.source === this.head) this.head = undefined;
  }
  private plugin: FastSync;
  // Lazily initialized to stay compatible with prototype-based test doubles.
  // 懒初始化以兼容无构造调用（如 Object.create(WebSocketManager.prototype)）。
  private messageFilter?: WebSocketMessageFilter;
  private handshake?: WebSocketHandshakeCoordinator;

  // Lightweight event bus for awaiting server BatchAck during batch send.
  // 轻量事件总线，用于分批发送时等待服务端 BatchAck。
  private _listeners: Map<string, Set<(...args: unknown[]) => void>> = new Map();

  /**
   * Returns the lazily initialized WebSocketMessageFilter instance.
   * 获取懒初始化的 WebSocketMessageFilter 实例。
   * @returns Message filter instance / 消息过滤器实例
   */
  private getMessageFilter(): WebSocketMessageFilter {
    this.messageFilter ??= new WebSocketMessageFilter();
    return this.messageFilter;
  }

  /**
   * Returns the lazily initialized WebSocketHandshakeCoordinator instance.
   * 获取懒初始化的 WebSocketHandshakeCoordinator 实例。
   * @returns Handshake coordinator instance / 握手协调器实例
   */
  private getHandshakeCoordinator(): WebSocketHandshakeCoordinator {
    this.handshake ??= new WebSocketHandshakeCoordinator();
    return this.handshake;
  }

  /**
   * Subscribe to an event.
   * 订阅事件。
   * @param event Event name / 事件名称
   * @param cb Listener callback / 监听回调
   */
  public on(event: string, cb: (...args: unknown[]) => void): void {
    if (!this._listeners.has(event)) {
      this._listeners.set(event, new Set());
    }
    this._listeners.get(event)!.add(cb);
  }

  /**
   * Unsubscribe from an event.
   * 取消订阅事件。
   * @param event Event name / 事件名称
   * @param cb Listener callback to remove / 待移除的监听回调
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
   * Emit an event to all subscribed listeners.
   * 触发事件并通知所有已订阅的监听器。
   * @param event Event name / 事件名称
   * @param args Event payload arguments / 事件参数列表
   */
  public emit(event: string, ...args: unknown[]): void {
    const cbs = this._listeners?.get(event);
    if (cbs) {
      cbs.forEach(cb => cb(...args));
    }
  }

  /**
   * Creates a WebSocketManager bound to the given plugin instance.
   * 创建绑定到指定插件实例的 WebSocketManager。
   * @param plugin FastSync plugin instance / FastSync 插件实例
   */
  constructor(plugin: FastSync) {
    this.plugin = plugin;
    this.client = new WebSocketClient(this.plugin, {
      getWsUrl: (count) => this.getHandshakeCoordinator().buildWsUrl(this.plugin, count),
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
      onClose: (_client, code, reason) => {
        this.commits?.close();
        this.commits = undefined;
        this.inventory = undefined;
        this.pageFailures = 0;
        if (this.catchUpTimer !== undefined) window.clearTimeout(this.catchUpTimer);
        this.catchUpTimer = undefined;
        this.head = this.roundHead = undefined;
        this.resolveHeadWaiters();
        if (this.plugin.fileDownloadSessions) {
          for (const session of this.plugin.fileDownloadSessions.values()) {
            session.credits?.stop();
          }
        }
        SyncLogManager.getInstance().addLog("error", "ConnectionClosed",
          `WebSocket closed: ${code} ${reason}`, "error");
        if (this.plugin.isSyncing) {
          this.plugin.isSyncing = false;
          this.plugin.isSyncRequesting = false;
          // The round can't continue once the socket is gone: invalidate its context so an
          // in-flight scan bails out at its next yield point instead of scanning to completion
          // and sending a full round under a dead context.
          // 连接断开后本轮同步已不可能继续：一并作废其 context，让仍在跑的扫描循环
          // 在下一个让出点自行退出，否则它会一直扫到底并用作废的 context 发一轮数据。
          this.plugin.syncState.activeSyncContext = null;
        }
        this.messageFilter?.onDisconnect();
        // #205: trigger unified disconnect cleanup via SyncRuntime (guards, uploads, probes, batch sessions).
        // #205：断线后统一通过 SyncRuntime 触发各子模块清理（下载守卫、上传队列、空白笔记探测、批发送会话等）。
        getSyncRuntime(this.plugin).onDisconnect();
        // #325: no Ack can arrive after the drop; drop note upload snapshots and re-upload timers.
        // #325：断线后在途上传不会再有 Ack，清掉笔记发送快照队列与补传 timer。
        cleanupNoteUploadGuards(this.plugin);
        this.plugin.pendingNoteRenames?.clear();
        this.plugin.pendingFileRenames = [];
        // #325: no Ack can arrive after the drop; drop in-flight config upload snapshots.
        // #325：断线后在途配置上传不会再有 Ack，清掉配置发送快照队列。
        cleanupConfigUploadSnapshots(this.plugin);
        this.plugin.concurrencyLimiter.clear();
      },
      onMessage: (_client, action, data) => {
        this.handleStructuredMessage(action, data);
      },
      serializeMessage: (action, payload) => {
        return enSendDTOToProtobuf(action, payload);
      },
      deserializeMessage: (data) => {
        return deReceivePacket(data) as unknown as { action: string;[key: string]: unknown };
      },
    });

    // Bind binary handler for high-throughput file downloads.
    // 绑定大流量下载 binary handler。
    this.client.registerBinaryHandler(BINARY_PREFIX_FILE_SYNC, (data) => {
      void handleFileChunkDownload(data, this.plugin);
    });
  }

  // Proxy selected WebSocketClient members for backward compatibility.
  // 代理部分 WebSocketClient 方法和属性以保持向后兼容性。
  /**
   * Gets the underlying WebSocket instance.
   * 获取底层 WebSocket 实例。
   * @returns Active WebSocket or null / 当前 WebSocket 实例或 null
   */
  public get ws(): WebSocket | null {
    return this.client.ws;
  }
  /**
   * Gets whether the WebSocket connection is open.
   * 获取 WebSocket 连接是否已打开。
   * @returns True when open / 连接已打开时返回 true
   */
  public get isOpen(): boolean {
    return this.client.isOpen;
  }
  /**
   * Gets whether the WebSocket session is authenticated.
   * 获取 WebSocket 会话是否已鉴权。
   * @returns True when authenticated / 已鉴权时返回 true
   */
  public get isAuth(): boolean {
    return this.client.isAuth;
  }
  /**
   * Sets the authentication state on the underlying client.
   * 设置底层客户端的鉴权状态。
   * @param val New authentication flag / 新的鉴权状态
   */
  public set isAuth(val: boolean) {
    this.client.isAuth = val;
  }
  /**
   * Gets whether Protobuf framing is active on this connection.
   * 获取当前连接是否已启用 Protobuf 协议。
   * @returns True when Protobuf is enabled / 已启用 Protobuf 时返回 true
   */
  public get useProtobuf(): boolean {
    return this.client.useProtobuf;
  }
  /**
   * Gets whether auto-registration/reconnection is active.
   * 获取自动注册与重连是否处于激活状态。
   * @returns True when registered / 已注册时返回 true
   */
  public get isRegister(): boolean {
    return this.client.isRegister;
  }
  /**
   * Sets the registration state on the underlying client.
   * 设置底层客户端的注册状态。
   * @param val New registration flag / 新的注册状态
   */
  public set isRegister(val: boolean) {
    this.client.isRegister = val;
  }
  /**
   * Gets the cumulative connection attempt counter.
   * 获取累计连接次数。
   * @returns Connection count / 连接计数
   */
  public get count(): number {
    return this.client.count;
  }

  /**
   * Subscribes a listener to connection status changes.
   * 订阅连接状态变更监听器。
   * @param listener Status callback / 状态回调
   */
  public addStatusListener(listener: (status: boolean) => void) {
    this.client.addStatusListener(listener);
  }
  /**
   * Removes a connection status change listener.
   * 移除连接状态变更监听器。
   * @param listener Status callback to remove / 待移除的状态回调
   */
  public removeStatusListener(listener: (status: boolean) => void) {
    this.client.removeStatusListener(listener);
  }
  /**
   * Subscribes a listener to WebSocket activity events.
   * 订阅 WebSocket 收发活跃事件监听器。
   * @param listener Activity callback / 活跃事件回调
   */
  public addActivityListener(listener: () => void) {
    this.client.addActivityListener(listener);
  }
  /**
   * Opens or ensures the underlying WebSocket connection.
   * 启动并建立底层 WebSocket 连接。
   * @returns Promise resolving when registration completes / 注册流程完成时解析的 Promise
   */
  public register() {
    return this.client.register();
  }
  /**
   * Closes the connection and optionally disables automatic reconnection.
   * 关闭连接并可选禁用自动重连。
   * @param setUnregistered Whether to disable auto-reconnect / 是否禁用自动重连
   */
  public unRegister(setUnregistered = false) {
    this.commits?.close();
    this.commits = undefined;
    this.client.unRegister(setUnregistered);
  }
  /**
   * Reports whether the underlying WebSocket is connected.
   * 返回底层 WebSocket 是否处于已连接状态。
   * @returns True if connected / 已连接时返回 true
   */
  public isConnected(): boolean {
    return this.client.isConnected();
  }
  /**
   * Triggers an immediate reconnection attempt.
   * 立即触发一次重连尝试。
   */
  public triggerReconnect() {
    this.client.triggerReconnect();
  }
  /**
   * Injects sync context, waits for buffer drain, sends an action message, and records it in sync logs.
   * 注入同步上下文，等待缓冲区排空后发送动作消息并写入同步日志。
   * @param action Outbound action name / 出站动作名称
   * @param data Message payload / 消息载荷
   * @param before Optional pre-send cancellation predicate / 可选的发送前取消判定回调
   * @param after Optional callback invoked after send / 可选的发送后回调
   * @param context Optional explicit sync context override / 可选的显式同步上下文覆盖值
   * @returns Promise from underlying client SendMessage / 底层客户端 SendMessage 返回的 Promise
   */
  public SendMessage(action: WSAction.WSSendAction, data: unknown, before?: () => boolean, after?: () => void, context?: string) {
    let injectedData = this.injectContext(data, context);
    if (this.commits && injectedData && typeof injectedData === "object") {
      if (this.commits.accepts(action)) {
        if (before?.()) return Promise.resolve(true);
        // A live move belongs to the socket, not an incidental scan that may finish before its ACK.
        const rename = action.endsWith("Rename");
        const intent = (rename && !context ? data : injectedData) as { vault: string; path: string; oldPath?: string; context?: string };
        const clearRename = () => {
          if (action === "NoteRename" && this.plugin.pendingNoteRenames.get(intent.path)?.oldPath === intent.oldPath) {
            this.plugin.pendingNoteRenames.delete(intent.path);
          }
          if (action === "FileRename") {
            const queue = this.plugin.pendingFileRenames;
            const index = queue.findIndex(entry => entry.newPath === intent.path && entry.oldPath === intent.oldPath);
            if (index >= 0) queue.splice(index, 1);
          }
        };
        return this.commits.send(action, intent, after, (ack, frame) => {
          if (frame.status === false || frame.code >= 300 || frame.code <= 0) {
            if (action === "SettingModify" && !("clientOpId" in intent)) takeSentConfigUpload(this.plugin, intent.path);
            if (rename) clearRename();
            if (action === "FileUploadCheck") {
              const tracker = getSyncRuntime(this.plugin).uploadTracker;
              tracker.clearTracking(intent.path);
              tracker.clearSentUploadsForPath(intent.path);
            }
            if (action.startsWith("Note")) clearNoteUploadPathGuard(this.plugin, intent.path);
            if (action.endsWith("Delete")) {
              this.plugin.pendingNoteDeleteAcks?.delete(intent.path);
              this.plugin.pendingFileDeleteAcks?.delete(intent.path);
            }
            this.plugin.syncOutbox?.wake();
            handleWebSocketErrorResponse(frame, this.plugin, ack);
          } else {
            // CommitSession already matched vault, path and operation ID. Route the local ACK
            // through the current scan filter even if the scan began after this move.
            this.handleStructuredMessage(ack, rename ? { ...frame, context: this.plugin.syncState.activeSyncContext ?? undefined } : frame);
          }
        }, before, async () => {
          const file = this.plugin.app.vault.getFileByPath(intent.path);
          if (!file || !intent.oldPath || this.plugin.settings.readonlySyncEnabled || !this.plugin.settings.syncEnabled) {
            throw Error("Move superseded before upload");
          }
          clearRename();
          this.plugin.concurrencyLimiter.releaseSlot(intent.path);
          this.plugin.fileHashManager.removeFileHash(intent.oldPath);
          if (action === "NoteRename") await noteModify(file, this.plugin);
          else await fileModify(file, this.plugin, false, true);
        });
      }
      if (!("direction" in injectedData) && ((action === "NoteSync" && this.useNoteCommit()) ||
        ((action === "FileSync" || action === "FolderSync") && this.useResourceCommit()))) {
        injectedData = { ...injectedData, direction: "pull" };
      }
    }
    return this.client.SendMessage(action, injectedData, before, () => {
      // Record the send event in sync logs.
      // 在同步日志中记录发送事件。
      SyncLogManager.getInstance().logSentMessage(action, injectedData as object | string, this.plugin.currentSyncType);
      after?.();
    });
  }
  /**
   * Injects sync context, sends an action message immediately, and records it in sync logs.
   * 注入同步上下文后立即发送动作消息并写入同步日志。
   * @param action Outbound action name / 出站动作名称
   * @param data Message payload / 消息载荷
   * @param after Optional callback invoked after send / 可选的发送后回调
   * @param context Optional explicit sync context override / 可选的显式同步上下文覆盖值
   */
  public Send(action: WSAction.WSSendAction, data: unknown, after?: () => void, context?: string) {
    const injectedData = this.injectContext(data, context);
    this.client.Send(action, injectedData, () => {
      // Record the send event in sync logs.
      // 在同步日志中记录发送事件。
      SyncLogManager.getInstance().logSentMessage(action, injectedData as object | string, this.plugin.currentSyncType);
      after?.();
    });
  }

  /**
   * Injects the current sync context into outgoing payload if in an active sync session.
   * Only injects into object payloads that do not already carry a `context` field.
   * 如果处于活跃同步状态，向消息载荷注入当前同步 context。
   * 仅对不已携带 context 字段的对象类型载荷进行注入，避免重复注入。
   * @param data Outgoing message payload / 出站消息载荷
   * @param context Optional explicit sync context override / 可选的显式同步上下文覆盖值
   * @returns Payload with context injected when applicable / 必要时注入 context 后的载荷
   */
  private injectContext(data: unknown, context?: string): unknown {
    const ctx = context || this.plugin.syncState.activeSyncContext;
    if (
      ctx &&
      data !== null &&
      typeof data === "object" &&
      !("context" in (data as Record<string, unknown>))
    ) {
      return { ...(data as Record<string, unknown>), context: ctx };
    }
    return data;
  }

  /**
   * Sends a prefixed binary chunk through the underlying WebSocket client.
   * 通过底层 WebSocket 客户端发送带前缀的二进制分片。
   * @param data Binary payload bytes / 二进制分片数据
   * @param prefix Exactly 2-character frame prefix / 长度必须为 2 的帧前缀
   * @param before Optional pre-send cancellation predicate / 可选的发送前取消判定回调
   * @param after Optional callback invoked after send / 可选的发送后回调
   * @returns Delivery status promise / 返回发送结果三态 Promise
   */
  public SendBinary(data: ArrayBuffer | Uint8Array, prefix: string, before?: () => boolean, after?: () => void) {
    return this.client.SendBinary(data, prefix, before, after);
  }

  /**
   * Validates, logs, filters, and dispatches an incoming structured WebSocket message.
   * 校验、记录日志、过滤并分发入站结构化 WebSocket 消息。
   * @param msgAction Incoming action name / 入站动作名称
   * @param data Raw decoded message payload / 解码后的原始消息载荷
   */
  private handleStructuredMessage(msgAction: string, data: unknown) {
    if (!isStructuredMessageData(data)) {
      return;
    }

    if (data.code === 316) {
      this.unRegister(true);
      showSyncNotice(formatAuthorizationError(data), 10000);
      return;
    }
    if (this.commits?.receive(msgAction, data)) return;
    // Log received message.
    // 记录接收到的消息。
    if (msgAction) {
      SyncLogManager.getInstance().logReceivedMessage(msgAction, data, this.plugin.currentSyncType);
    }

    if (msgAction === WSAction.ClientReceiveAuth) {
      this.commits?.close();
      this.commits = undefined;
      if (data.code > 0 && data.code < 300 && data.data?.commitProtocol) {
        const capabilities = negotiateCommits(data.data);
        if (capabilities.blocked) {
          this.unRegister(true);
          showSyncNotice("Incompatible sync protocol. Update the plugin or server.", 10000);
          return;
        }
        if (capabilities.note || capabilities.resource) {
          this.commits = new CommitSession(this.plugin, capabilities,
            (action, body, cancelled, sent) => this.client.SendMessage(action, body, cancelled, sent));
        }
        this.plugin.syncOutbox?.wake();
      }
      this.getHandshakeCoordinator().handleAuthResponse(data, this.plugin, this.client, () => {
        this.sendClientInfo();
        if (data.data) this.watch(data.data);
        void this.StartHandle();
      });
      return;
    }

    if (msgAction === WSAction.ClientReceiveInfo) {
      this.getHandshakeCoordinator().handleClientInfoResponse(data, this.plugin);
      return;
    }

    if (data.code <= 0 || data.code >= 300) {
      if (data.code === 439 && msgAction === "NoteSync" && data.context && this.isAuth &&
          data.context === this.plugin.syncState.activeSyncContext && data.context === this.inventory?.context &&
          this.inventory.scope === this.inventoryScope() && (!data.vault || data.vault === this.plugin.settings.vault)) {
        // Incomplete inventory: no SyncEnd will follow. Retry from the last committed cursor.
        if (this.pageFailures < 3 && !this.plugin.settings.manualSyncEnabled) {
          this.scheduleCatchUp(750 * 2 ** this.pageFailures++);
        }
        cancelSync(this.plugin, "incomplete");
        return;
      }
      handleWebSocketErrorResponse(data, this.plugin, msgAction);
      return;
    }

    if (msgAction === "SyncHead") {
      if (this.isAuth && data.vault === this.plugin.settings.vault && data.data) {
        this.observeHead(data.data);
      }
      return;
    }
    if (msgAction === "SyncChunkError") {
      if (this.isAuth && data.vault === this.plugin.settings.vault && data.data) {
        void receiveSyncChunkError(data.data, this.plugin);
      }
      return;
    }
    if (msgAction === "SyncApplied") {
      if (this.isAuth && data.vault === this.plugin.settings.vault && data.data) {
        dump("Peer applied sync update", data.data);
        this.emit("SyncApplied", data.data);
      }
      return;
    }
    if (msgAction === "SyncUploadPrefix") {
      if (this.isAuth && data.vault === this.plugin.settings.vault && data.data) {
        this.emit("SyncUploadPrefix", data.data);
      }
      return;
    }
    const round = this.inventory;
    const match = round && /^(Note|File|Folder)Sync(Modify|Delete|Rename|Update)$/.exec(msgAction);
    const kind = match?.[1]?.toLowerCase() as "note" | "file" | "folder" | undefined;
    const item = data.data;
    const stamp = item?.lastTime;
    const time = typeof stamp === "number" && Number.isSafeInteger(stamp) && stamp > 0 ? stamp : 0;
    const tracked = round && kind && this.isAuth && round.context === this.plugin.syncState.activeSyncContext &&
      (!data.vault || data.vault === this.plugin.settings.vault) && typeof item?.path === "string" &&
      round.scope === this.inventoryScope();
    // The existing context filter defers unsolicited changes. Fence both names before
    // it drops a live rename, so an older page cannot resurrect the source.
    if (tracked && !data.context && !data.pageIndex) {
      const field = `last${match![1]}SyncTime` as ResourceClock;
      round.floors.set(field, Math.min(round.floors.get(field) ?? Infinity, Math.max(0, time - 1)));
      for (const path of [item.path, item.oldPath]) {
        if (!time || typeof path !== "string" || !path) continue;
        const key = kind + ":" + normalizePath(path);
        if (round.live.size < 10000 || round.live.has(key)) round.live.set(key, Math.max(time, round.live.get(key) ?? 0));
      }
    }
    const filter = this.getMessageFilter();
    if (!filter.shouldAcceptMessage(msgAction, data, this.plugin)) {
      return;
    }

    const handler = receiveOperators.get(msgAction);
    if (!handler) {
      return;
    }

    const prepared = filter.prepareHandlerDispatch(msgAction, data, this.plugin);
    if (!prepared) {
      return;
    }

    if (tracked && data.context === round.context && time &&
        (round.live.get(kind + ":" + normalizePath(item.path as string)) ?? 0) > time) {
      this.plugin.recordSyncCompleted(kind, (prepared.payload as { pageIndex?: number }).pageIndex);
      this.client.notifyActivity();
      return;
    }
    void Promise.resolve(handler(prepared.payload, this.plugin)).catch(error => {
      filter.releaseDetailKey(prepared.detailKey);
      dump("Sync handler failed", msgAction, error);
    });
    this.client.notifyActivity();
  }

  /**
   * Sends client metadata and Protobuf preference after authentication.
   * 鉴权完成后发送客户端元信息与 Protobuf 开关配置。
   */
  public sendClientInfo() {
    this.getHandshakeCoordinator().sendClientInfo(this.plugin, this.client, (action, data) => {
      this.Send(action, data);
    });
  }

  /**
   * Triggers post-authentication startup sync orchestration.
   * 触发鉴权完成后的启动同步编排流程。
   */
  public async StartHandle() {
    await this.getHandshakeCoordinator().startHandle(this.plugin);
  }
}
