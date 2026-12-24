import { handleFileChunkDownload, BINARY_PREFIX_FILE_SYNC } from "./operator_file";
import { dump } from "../utils/helpers";
import { enSendDTOToProtobuf, deReceivePacket } from "../../pb/protobuf_mapper";
import { receiveOperators } from "./operator";
import { getSyncRuntime } from "./sync_runtime";
import { SyncLogManager } from "./sync_log_manager";
import * as WSAction from "./websocket_action";
import { WebSocketClient } from "./websocket_client";
import type FastSync from "../../main";
import { isStructuredMessageData } from "./websocket_types";
import { handleWebSocketErrorResponse } from "./websocket_error_handler";
import { WebSocketMessageFilter } from "./websocket_message_filter";
import { WebSocketHandshakeCoordinator } from "./websocket_handshake";

export type { StructuredMessageData } from "./websocket_types";
export { formatAuthorizationError } from "./websocket_error_handler";

export class WebSocketManager {
  public client: WebSocketClient;
  private plugin: FastSync;
  // 懒初始化以兼容无构造调用（如 Object.create(WebSocketManager.prototype)）
  // Lazily initialized to stay compatible with prototype-based test doubles
  private messageFilter?: WebSocketMessageFilter;
  private handshake?: WebSocketHandshakeCoordinator;

  // --- 轻量事件总线，用于分批发送时等待服务端 BatchAck ---
  // Lightweight event bus for awaiting server BatchAck during batch send
  private _listeners: Map<string, Set<(...args: unknown[]) => void>> = new Map();

  private getMessageFilter(): WebSocketMessageFilter {
    this.messageFilter ??= new WebSocketMessageFilter();
    return this.messageFilter;
  }

  private getHandshakeCoordinator(): WebSocketHandshakeCoordinator {
    this.handshake ??= new WebSocketHandshakeCoordinator();
    return this.handshake;
  }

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
        SyncLogManager.getInstance().addLog("error", "ConnectionClosed",
          `WebSocket closed: ${code} ${reason}`, "error");
        if (this.plugin.isSyncing) {
          this.plugin.isSyncing = false;
          this.plugin.isSyncRequesting = false;
          // 连接断开后本轮同步已不可能继续：一并作废其 context，让仍在跑的扫描循环
          // 在下一个让出点自行退出，否则它会一直扫到底并用作废的 context 发一轮数据
          // The round can't continue once the socket is gone: invalidate its context so an
          // in-flight scan bails out at its next yield point instead of scanning to completion
          // and sending a full round under a dead context.
          this.plugin.syncState.activeSyncContext = null;
        }
        this.messageFilter?.onDisconnect();
        // #205：断线后统一通过 SyncRuntime 触发各子模块清理（下载守卫、上传队列、空白笔记探测、批发送会话等）
        // #205: trigger unified disconnect cleanup via SyncRuntime (guards, uploads, probes, batch sessions)
        getSyncRuntime(this.plugin).onDisconnect();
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

    // 绑定大流量下载 binary handler / Bind binary handler for high-throughput file downloads
    this.client.registerBinaryHandler(BINARY_PREFIX_FILE_SYNC, (data) => {
      void handleFileChunkDownload(data, this.plugin);
    });
  }

  // 代理一些 WebSocketClient 的方法和属性以保持向后兼容性
  // Proxy selected WebSocketClient members for backward compatibility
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
  public register() {
    return this.client.register();
  }
  public unRegister(setUnregistered = false) {
    this.client.unRegister(setUnregistered);
  }
  public isConnected(): boolean {
    return this.client.isConnected();
  }
  public triggerReconnect() {
    this.client.triggerReconnect();
  }
  public SendMessage(action: WSAction.WSSendAction, data: unknown, before?: () => boolean, after?: () => void, context?: string) {
    const injectedData = this.injectContext(data, context);
    return this.client.SendMessage(action, injectedData, before, () => {
      // Record the send event in sync logs / 在同步日志中记录发送事件
      SyncLogManager.getInstance().logSentMessage(action, injectedData as object | string, this.plugin.currentSyncType);
      after?.();
    });
  }
  public Send(action: WSAction.WSSendAction, data: unknown, after?: () => void, context?: string) {
    const injectedData = this.injectContext(data, context);
    this.client.Send(action, injectedData, () => {
      // Record the send event in sync logs / 在同步日志中记录发送事件
      SyncLogManager.getInstance().logSentMessage(action, injectedData as object | string, this.plugin.currentSyncType);
      after?.();
    });
  }

  /**
   * Injects the current sync context into outgoing payload if in an active sync session.
   * 如果处于活跃同步状态，向消息载荷注入当前同步 context。
   * 仅对不已携带 context 字段的对象类型载荷进行注入，避免重复注入。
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

  public SendBinary(data: ArrayBuffer | Uint8Array, prefix: string, before?: () => boolean, after?: () => void) {
    return this.client.SendBinary(data, prefix, before, after);
  }

  private handleStructuredMessage(msgAction: string, data: unknown) {
    if (!isStructuredMessageData(data)) {
      return;
    }

    // 记录接收到的消息 / Log received message
    if (msgAction) {
      SyncLogManager.getInstance().logReceivedMessage(msgAction, data, this.plugin.currentSyncType);
    }

    if (msgAction === WSAction.ClientReceiveAuth) {
      this.getHandshakeCoordinator().handleAuthResponse(data, this.plugin, this.client, () => {
        this.sendClientInfo();
        void this.StartHandle();
      });
      return;
    }

    if (msgAction === WSAction.ClientReceiveInfo) {
      this.getHandshakeCoordinator().handleClientInfoResponse(data, this.plugin);
      return;
    }

    if (data.code <= 0 || data.code >= 300) {
      handleWebSocketErrorResponse(data, this.plugin, msgAction);
      return;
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

    void Promise.resolve(handler(prepared.payload, this.plugin)).catch(error => {
      filter.releaseDetailKey(prepared.detailKey);
      dump("Sync handler failed", msgAction, error);
    });
    this.client.notifyActivity();
  }

  public sendClientInfo() {
    this.getHandshakeCoordinator().sendClientInfo(this.plugin, this.client, (action, data) => {
      this.Send(action, data);
    });
  }

  public async StartHandle() {
    await this.getHandshakeCoordinator().startHandle(this.plugin);
  }
}
