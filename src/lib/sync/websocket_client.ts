import { moment } from "obsidian";
import { dump, dumpError, isWsUrl, showSyncNotice } from "../utils/helpers";
import { $ } from "../../i18n/lang";

const safeMoment = moment as unknown as (inp?: unknown) => { format(format: string): string };

// WebSocket connection constants.
// WebSocket 连接常量。
// Base reconnect delay in milliseconds.
// 重连基础延迟（毫秒）。
const RECONNECT_BASE_DELAY = 1000;
const NON_RECONNECT_REASONS = new Set([
  "AuthorizationFaild",
  "ClientClose",
  "kicked by admin",
  "TokenRotatedOrRevoked",
  "broadcast failed"
]);

export interface AppStoragePlugin {
  app: {
    vault: {
      getName: () => string;
    };
    loadLocalStorage: (key: string) => unknown;
    saveLocalStorage: (key: string, value: string | null) => void;
  };
  settings?: {
    protobufEnabled?: boolean;
  };
}

/**
 * Builds the localStorage key used to persist the per-vault WebSocket connection counter.
 * 生成用于持久化当前 Vault WebSocket 连接计数的 localStorage 键名。
 * @param plugin Host plugin exposing vault name / 提供库名的宿主插件对象
 * @returns Storage key string / 存储键名字符串
 */
function getWsCountStorageKey(plugin: AppStoragePlugin): string {
  const vaultName = plugin.app.vault.getName();
  return `fns-${vaultName}-wsCount`;
}

export interface WebSocketClientOptions {
  getWsUrl: (count: number) => string;
  preConnectProbe?: () => Promise<boolean>;
  
  onOpen?: (client: WebSocketClient) => void;
  onClose?: (client: WebSocketClient, code: number, reason: string) => void;
  onMessage?: (client: WebSocketClient, action: string, data: unknown) => void;
  onActivity?: () => void;

  serializeMessage?: (action: string, payload: unknown) => Uint8Array;
  deserializeMessage?: (data: Uint8Array) => { action: string; [key: string]: unknown };
}

/**
 * Low-level WebSocket client managing connection lifecycle, reconnection backoff,
 * binary prefix routing, Protobuf encoding/decoding, and buffered message sending.
 * 底层 WebSocket 客户端，负责连接生命周期、重连退避、二进制前缀路由、Protobuf 编解码及带缓冲发送。
 */
export class WebSocketClient {
  public ws: WebSocket;
  private plugin: AppStoragePlugin;
  private options: WebSocketClientOptions;

  public isOpen = false;
  public isAuth = false;
  public useProtobuf = false;
  public checkConnection: number;
  public checkReConnectTimeout: number;
  public timeConnect = 0;
  // Whether the user has already been notified during the current reconnect failure sequence
  // (notified once upon hitting the legacy 16th-attempt threshold, reset on reconnect).
  // 是否已经在本轮重连失败序列中提示过用户（首次达到原上限第 16 次时提示一次，重连成功后重置）。
  private hasNotifiedReconnectFailure = false;
  public count = 0;
  private registerPromise: Promise<void> | null = null;
  public isRegister = true;
  
  private statusListeners: Set<(status: boolean) => void> = new Set();
  private activityListeners: Set<() => void> = new Set();
  private binaryHandlers = new Map<string, (data: ArrayBuffer | Blob) => void>();

  /**
   * Initializes the WebSocket client and migrates any legacy stored connection counter.
   * 初始化 WebSocket 客户端并迁移历史存储键中的连接计数。
   * @param plugin Host plugin providing vault storage and settings / 提供存储与设置的宿主插件对象
   * @param options Callbacks and codecs configuring the client / 客户端回调与编解码配置
   */
  constructor(plugin: AppStoragePlugin, options: WebSocketClientOptions) {
    this.plugin = plugin;
    this.options = options;

    const storageKey = getWsCountStorageKey(this.plugin);
    let storedCount = this.plugin.app.loadLocalStorage(storageKey) as string | null;

    // Migration logic: if the new key is empty, try legacy keys in order.
    // 迁移逻辑：如果新键无值，尝试按顺序读取旧键。
    if (storedCount === null) {
      const vaultName = this.plugin.app.vault.getName();
      // 1. Try the previous format: fast-note-sync-[Vault]-wsCount.
      // 1. 尝试上一个格式：fast-note-sync-[Vault]-wsCount。
      const prevKey1 = `fast-note-sync-${vaultName}-wsCount`;
      let oldValue = this.plugin.app.loadLocalStorage(prevKey1) as string | null;

      // 2. Try the earlier format: fast-note-sync-[Vault]-ws-count.
      // 2. 尝试更早的格式：fast-note-sync-[Vault]-ws-count。
      if (oldValue === null) {
        const prevKey2 = `fast-note-sync-${vaultName}-ws-count`;
        oldValue = this.plugin.app.loadLocalStorage(prevKey2) as string | null;
      }

      // 3. Try the original format: fast-note-sync-ws-count.
      // 3. 尝试最初始格式：fast-note-sync-ws-count。
      if (oldValue === null) {
        const oldKey = "fast-note-sync-ws-count";
        oldValue = this.plugin.app.loadLocalStorage(oldKey) as string | null;
      }

      if (oldValue !== null) {
        storedCount = oldValue;
        this.plugin.app.saveLocalStorage(storageKey, storedCount);
      }
    }

    this.count = storedCount ? parseInt(storedCount) : 0;
  }

  /**
   * Registers a handler for incoming binary frames matching a 2-character prefix.
   * 注册匹配指定 2 字符前缀的入站二进制帧处理器。
   * @param prefix Exactly 2-character frame prefix / 长度必须为 2 的帧前缀
   * @param handler Callback receiving frame bytes after the prefix / 接收剥离前缀后载荷的回调
   */
  public registerBinaryHandler(prefix: string, handler: (data: ArrayBuffer | Blob) => void) {
    if (prefix.length !== 2) {
      dumpError("Binary handler prefix must be exactly 2 characters");
      return;
    }
    this.binaryHandlers.set(prefix, handler);
  }

  /**
   * Subscribes to connection open/close status changes and immediately notifies if registered.
   * 订阅连接状态变更，若当前已注册则立即推送一次当前状态。
   * @param listener Callback invoked with connection status / 接收连接状态的回调函数
   */
  public addStatusListener(listener: (status: boolean) => void) {
    this.statusListeners.add(listener);
    if (this.isRegister) {
      listener(this.isOpen);
    }
  }

  /**
   * Unsubscribes a previously registered connection status listener.
   * 取消订阅连接状态监听器。
   * @param listener Listener to remove / 待移除的监听器
   */
  public removeStatusListener(listener: (status: boolean) => void) {
    this.statusListeners.delete(listener);
  }

  /**
   * Notifies all registered status listeners of a connection state change.
   * 向所有已注册的状态监听器广播连接状态变更。
   * @param status New connection status / 新的连接状态
   */
  public notifyStatusChange(status: boolean) {
    this.statusListeners.forEach(listener => listener(status));
  }

  /**
   * Subscribes to socket send/receive activity notifications.
   * 订阅连接收发活跃事件通知。
   * @param listener Callback invoked on socket activity / 收发活跃时触发的回调
   */
  public addActivityListener(listener: () => void) {
    this.activityListeners.add(listener);
  }

  /**
   * Triggers all registered activity listeners and the optional onActivity callback.
   * 触发所有活跃监听器及可选的 onActivity 回调。
   */
  public notifyActivity() {
    this.activityListeners.forEach(fn => fn());
    this.options.onActivity?.();
  }

  /**
   * Reports whether the WebSocket connection is currently open.
   * 返回当前 WebSocket 连接是否处于打开状态。
   * @returns True if connected / 已连接时返回 true
   */
  public isConnected(): boolean {
    return this.isOpen;
  }

  /**
   * Opens a WebSocket connection if not already connecting or open (deduplicated).
   * 在未处于连接中或已连接状态时发起 WebSocket 连接（并发去重）。
   */
  public async register() {
    if (this.ws && (this.ws.readyState === WebSocket.CONNECTING || this.ws.readyState === WebSocket.OPEN)) {
      dump("WebSocket already connecting or open, skipping register");
      return;
    }

    if (this.registerPromise) {
      await this.registerPromise;
      return;
    }

    this.registerPromise = this._doRegister();
    try {
      await this.registerPromise;
    } finally {
      this.registerPromise = null;
    }
  }

  /**
   * Performs the actual WebSocket pre-probe, instantiation, and event handler wiring.
   * 执行实际的连接前探活、WebSocket 实例化及事件监听绑定。
   */
  private async _doRegister() {
    if (this.ws) {
      this.cleanupWebSocket(this.ws);
    }

    this.isRegister = true;

    if (this.options.preConnectProbe) {
      const isHealthy = await this.options.preConnectProbe();
      if (!isHealthy) {
        dump("Health check failed before ws connect, scheduling reconnect...");
        this.isOpen = false;
        this.notifyStatusChange(false);
        this.checkReconnect();
        return;
      }
    }

    const wsUrl = this.options.getWsUrl(this.count);
    if (isWsUrl(wsUrl)) {
      this.ws = new WebSocket(wsUrl);
      this.ws.binaryType = "arraybuffer";
      this.count++;
      this.plugin.app.saveLocalStorage(getWsCountStorageKey(this.plugin), this.count.toString());

      this.ws.onerror = (error: Event) => {
        dump("WebSocket error:", {
          timestamp: safeMoment().format("YYYY-MM-DD HH:mm:ss.SSS"),
          url: wsUrl,
          readyState: this.ws.readyState,
          error: error
        });
        this.notifyStatusChange(false);
      };

      this.ws.onopen = (e: Event): void => {
        this.timeConnect = 0;
        this.hasNotifiedReconnectFailure = false;
        this.isAuth = false;
        this.useProtobuf = false;
        this.isOpen = true;
        dump("Service connected", {
          timestamp: safeMoment().format("YYYY-MM-DD HH:mm:ss.SSS"),
          url: wsUrl
        });
        this.options.onOpen?.(this);
      };

      this.ws.onclose = (e: CloseEvent) => {
        this.isAuth = false;
        this.useProtobuf = false;
        this.isOpen = false;
        this.notifyStatusChange(false);

        dump("Service close details:", {
          timestamp: safeMoment().format("YYYY-MM-DD HH:mm:ss.SSS"),
          code: e.code,
          reason: e.reason,
          wasClean: e.wasClean,
          timeConnect: this.timeConnect,
          isRegister: this.isRegister
        });

        if (e.code === 4426 || e.reason === "ClientVersionTooOld" || NON_RECONNECT_REASONS.has(e.reason)) {
          this.isRegister = false;
        }

        this.options.onClose?.(this, e.code, e.reason);

        if (this.isRegister && !NON_RECONNECT_REASONS.has(e.reason)) {
          this.checkReconnect();
        }
        dump("Service close");
      };

      this.ws.onmessage = (event: MessageEvent) => {
        const socket = this.ws;
        if (event.data instanceof ArrayBuffer || event.data instanceof Blob) {
          void (async () => {
            let buf: ArrayBuffer;
            if (event.data instanceof Blob) {
              buf = await event.data.arrayBuffer();
            } else {
              buf = event.data as ArrayBuffer;
            }
            if (socket !== this.ws || buf.byteLength < 2) return;

            const prefixBytes = new Uint8Array(buf.slice(0, 2));
            const prefixStr = new TextDecoder().decode(prefixBytes);

            const handler = this.binaryHandlers.get(prefixStr);
            if (handler) {
              const rest = buf.slice(2);
              handler(rest);
              this.notifyActivity();
            } else if (prefixStr === "pb") {
              try {
                const rest = buf.slice(2);
                const view = new Uint8Array(rest);
                if (this.options.deserializeMessage) {
                  const result = this.options.deserializeMessage(view);
                  
                  // Only upgrade to Protobuf if the setting is enabled locally
                  // 仅在本地设置启用时才升级为 Protobuf
                  if (result.action === "ClientInfo" && this.plugin.settings?.protobufEnabled !== false) {
                    this.useProtobuf = true;
                    dump("WS Client upgraded to Protobuf successfully");
                  }
                  
                  this.options.onMessage?.(this, result.action, result);
                }
              } catch (err) {
                dumpError("Failed to decode incoming Protobuf message:", err);
              }
            } else {
              dump("No handler for binary prefix:", prefixStr);
            }
          })();

          return;
        }

        const fullMsg = event.data as string;
        let msgData: string = fullMsg;
        let msgAction: string = "";
        const index = fullMsg.indexOf("|");
        if (index !== -1) {
          msgData = fullMsg.slice(index + 1);
          msgAction = fullMsg.slice(0, index);
        }
        try {
          const data: unknown = JSON.parse(msgData);
          this.options.onMessage?.(this, msgAction, data);
        } catch (err) {
          dumpError("Failed to parse incoming JSON message:", err);
        }
      };
    }
  }

  /**
   * Detaches event handlers and closes an existing WebSocket instance cleanly.
   * 解绑事件处理器并安全关闭指定 WebSocket 实例。
   * @param ws WebSocket instance to clean up / 待清理的 WebSocket 实例
   */
  private cleanupWebSocket(ws: WebSocket) {
    if (!ws) return;

    ws.onopen = null;
    ws.onmessage = null;
    ws.onerror = null;
    ws.onclose = null;

    try {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close(1000, "Cleanup");
      }
    } catch (e) {
      dumpError("Error closing WebSocket:", e);
    }
  }

  /**
   * Cancels pending reconnect timers, resets flags, and closes the active socket.
   * 取消待执行的重连定时器、重置状态标志并关闭当前连接。
   * @param setUnregistered Whether to disable automatic reconnection / 是否同时将 isRegister 置为 false
   */
  public unRegister(setUnregistered = false) {
    window.clearTimeout(this.checkReConnectTimeout);
    this.timeConnect = 0;
    this.hasNotifiedReconnectFailure = false;
    this.isOpen = false;
    this.isAuth = false;
    this.useProtobuf = false;
    if (setUnregistered) {
      this.isRegister = false;
    }

    if (this.ws) {
      this.cleanupWebSocket(this.ws);
      this.ws = null as unknown as WebSocket;
    }

    this.notifyStatusChange(false);
    dump("Service unregister");
  }

  /**
   * Schedules an automatic reconnection attempt using exponential backoff capped at 30 minutes.
   * 使用上限为 30 分钟的指数退避策略调度自动重连。
   */
  public checkReconnect() {
    window.clearTimeout(this.checkReConnectTimeout);
    // No hard retry cap: keep retrying past the legacy limit (15) with backoff capped at 30 minutes;
    // notify the user once when first crossing the legacy cap, then continue silently in the background.
    // 不再设硬上限：超过原上限（15 次）后仍持续重试，退避延迟封顶 30 分钟；
    // 首次达到原上限时提示用户一次，之后静默在后台继续重试。
    if (!this.ws || this.ws.readyState === WebSocket.CLOSED) {
      this.timeConnect++;

      if (this.timeConnect === 16 && !this.hasNotifiedReconnectFailure) {
        this.hasNotifiedReconnectFailure = true;
        showSyncNotice($("ui.notice.connection_retrying"));
      }

      // Delay backoff: first 3 times 1s, then exponential growth up to 30 min.
      // 退避延迟：前 3 次固定 1 秒，随后指数增长并封顶 30 分钟。
      const delay = this.timeConnect <= 3
        ? RECONNECT_BASE_DELAY
        : Math.min(RECONNECT_BASE_DELAY * Math.pow(2, this.timeConnect - 3), 1800000);

      dump(`Service waiting reconnect: ${this.timeConnect}, delay: ${delay}ms`);

      this.checkReConnectTimeout = window.setTimeout(() => {
        void this.register();
      }, delay);
    }
  }

  /**
   * Resets reconnect backoff counters and immediately attempts to reconnect.
   * 重置重连退避计数并立即触发一次重连。
   */
  public triggerReconnect() {
    dump("Triggering manual reconnect due to network change");
    this.timeConnect = 0;
    this.hasNotifiedReconnectFailure = false;
    window.clearTimeout(this.checkReConnectTimeout);
    void this.register();
  }

  /**
   * Waits until the WebSocket bufferedAmount drops below the specified threshold.
   * 等待 WebSocket 发送缓冲区积压字节数降至指定阈值以下。
   * @param maxBufferSize Maximum allowed buffered bytes before resuming / 允许继续发送的最大缓冲字节数
   */
  private async waitForBufferDrain(maxBufferSize = 5 * 1024 * 1024): Promise<void> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return;
    }

    while (this.ws.bufferedAmount > maxBufferSize) {
      await new Promise(resolve => window.setTimeout(resolve, 50));
    }
  }

  /**
   * Sends a message after waiting for buffer drain, unless cancelled by the before hook.
   * 在等待发送缓冲区排空后发送消息，若 before 钩子返回 true 则取消发送。
   * @param action Outbound action name / 出站动作名称
   * @param data Message payload / 消息载荷
   * @param before Optional pre-send cancellation predicate / 可选的发送前取消判定回调
   * @param after Optional callback invoked after send / 可选的发送后回调
   * @returns True if cancelled before sending, otherwise undefined / 若在发送前取消则返回 true，否则返回 undefined
   */
  public async SendMessage(action: string, data: unknown, before?: () => boolean, after?: () => void) {
    if (before && before()) {
      // Cancelled.
      // 已取消。
      return true;
    }

    const socket = this.ws;
    await this.waitForBufferDrain();
    if (!socket || this.ws !== socket || socket.readyState !== WebSocket.OPEN || before?.()) return true;

    this.Send(action, data, () => {
      after?.();
      this.notifyActivity();
    });
  }

  /**
   * Encodes (Protobuf when active, otherwise JSON text) and sends a message immediately.
   * 将消息编码（启用 Protobuf 时编码为二进制，否则为文本 JSON）并立即发送。
   * @param action Outbound action name / 出站动作名称
   * @param data Message payload / 消息载荷
   * @param after Optional callback invoked after sending / 可选的发送后回调
   */
  public Send(action: string, data: unknown, after?: () => void) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      dump(`Service not connected, message dropped (will rely on next sync cycle): ${action}`);
      return;
    }

    if (this.useProtobuf && this.options.serializeMessage && !["SyncWatch", "SyncApplied", "SyncChunk"].includes(action)) {
      try {
        let payloadObj: unknown = data;
        if (typeof data === "string") {
          try {
            payloadObj = JSON.parse(data) as unknown;
          } catch {
            payloadObj = data;
          }
        }
        const bytes = this.options.serializeMessage(action, payloadObj);
        const prefixBytes = new TextEncoder().encode("pb");
        const bytesWithPrefix = new Uint8Array(prefixBytes.length + bytes.length);
        bytesWithPrefix.set(prefixBytes);
        bytesWithPrefix.set(bytes, prefixBytes.length);
        this.ws.send(bytesWithPrefix);
      } catch (err) {
        dumpError(`Failed to serialize Protobuf message for action: ${action}`, err);
        // Fallback to text JSON.
        // 回退为文本 JSON 发送。
        this.sendTextFallback(action, data);
      }
    } else {
      this.sendTextFallback(action, data);
    }
    after?.();
  }

  /**
   * Sends an action and payload using the plain `action|json` text frame format.
   * 使用纯文本 `action|json` 帧格式发送动作与载荷。
   * @param action Outbound action name / 出站动作名称
   * @param data String or JSON-serializable payload / 字符串或可 JSON 序列化的载荷
   */
  private sendTextFallback(action: string, data: unknown) {
    if (typeof data === "string") {
      this.ws.send(action + "|" + data);
    } else {
      this.ws.send(action + "|" + JSON.stringify(data));
    }
  }

  /**
   * Sends a prefixed binary chunk with a three-state outcome to distinguish disconnection
   * from cancellation or successful transmission (avoiding false-positive chunk acks):
   * - 'sent': written to the WebSocket
   * - 'cancelled': aborted by the caller's before() hook
   * - 'closed': connection unavailable, nothing sent
   * 发送二进制分片。返回值细化为三态，避免"连接已断开未发送"和"发送成功"
   * 都返回 false 而无法区分（分片假成功问题）：
   * - 'sent': 已实际写入 WebSocket
   * - 'cancelled': 被调用方 before() 钩子主动取消
   * - 'closed': 连接不可用，未发送
   * @param data Binary payload bytes / 二进制分片数据
   * @param prefix Exactly 2-character frame prefix / 长度必须为 2 的帧前缀
   * @param before Optional pre-send cancellation predicate / 可选的发送前取消判定回调
   * @param after Optional callback invoked after send / 可选的发送后回调
   * @returns Delivery status ('sent' | 'cancelled' | 'closed') / 发送结果三态值
   */
  public async SendBinary(data: ArrayBuffer | Uint8Array, prefix: string, before?: () => boolean, after?: () => void): Promise<'sent' | 'cancelled' | 'closed'> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return 'closed';
    }

    if (!prefix || prefix.length !== 2) {
      return 'closed';
    }

    if (before && before()) {
      return 'cancelled';
    }

    await this.waitForBufferDrain();

    // Connection may have dropped while waiting for the buffer to drain; re-check before sending.
    // 等待缓冲区排空期间连接可能已断开，发送前再次确认，避免对已关闭的 socket 调用 send()。
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return 'closed';
    }

    const prefixBytes = new TextEncoder().encode(prefix);
    let dataToSend: Uint8Array;

    if (data instanceof Uint8Array) {
      dataToSend = new Uint8Array(prefixBytes.length + data.length);
      dataToSend.set(prefixBytes);
      dataToSend.set(data, prefixBytes.length);
    } else {
      const dataView = new Uint8Array(data);
      dataToSend = new Uint8Array(prefixBytes.length + dataView.length);
      dataToSend.set(prefixBytes);
      dataToSend.set(dataView, prefixBytes.length);
    }

    this.ws.send(dataToSend);
    after?.();
    this.notifyActivity();
    return 'sent';
  }
}
