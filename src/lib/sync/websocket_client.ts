import { moment } from "obsidian";
import { dump, dumpError, isWsUrl, showSyncNotice } from "../utils/helpers";

const safeMoment = moment as unknown as (inp?: unknown) => { format(format: string): string };

// WebSocket 连接常量
const RECONNECT_BASE_DELAY = 1000; // 重连基础延迟 (毫秒)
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

export class WebSocketClient {
  public ws: WebSocket | null = null;
  private plugin: AppStoragePlugin;
  private options: WebSocketClientOptions;

  public isOpen = false;
  public isAuth = false;
  public useProtobuf = false;
  public checkConnection = 0;
  public checkReConnectTimeout = 0;
  public timeConnect = 0;
  // 是否已经在本轮重连失败序列中提示过用户（首次达到原上限第 16 次时提示一次，重连成功后重置）
  private hasNotifiedReconnectFailure = false;
  public count = 0;
  private registerPromise: Promise<void> | null = null;
  private registerGeneration = 0;
  private incomingBinaryChain: Promise<void> = Promise.resolve();
  public isRegister = true;

  private statusListeners: Set<(status: boolean) => void> = new Set();
  private activityListeners: Set<() => void> = new Set();
  private binaryHandlers = new Map<string, (data: ArrayBuffer | Blob) => void>();

  constructor(plugin: AppStoragePlugin, options: WebSocketClientOptions) {
    this.plugin = plugin;
    this.options = options;

    const storageKey = getWsCountStorageKey(this.plugin);
    let storedCount = this.plugin.app.loadLocalStorage(storageKey) as string | null;

    // 迁移逻辑：如果新键无值，尝试按顺序读取旧键
    if (storedCount === null) {
      const vaultName = this.plugin.app.vault.getName();
      // 1. 尝试上一个格式: fast-note-sync-[Vault]-wsCount
      const prevKey1 = `fast-note-sync-${vaultName}-wsCount`;
      let oldValue = this.plugin.app.loadLocalStorage(prevKey1) as string | null;

      // 2. 尝试更早的格式: fast-note-sync-[Vault]-ws-count
      if (oldValue === null) {
        const prevKey2 = `fast-note-sync-${vaultName}-ws-count`;
        oldValue = this.plugin.app.loadLocalStorage(prevKey2) as string | null;
      }

      // 3. 尝试最初始格式: fast-note-sync-ws-count
      if (oldValue === null) {
        const oldKey = "fast-note-sync-ws-count";
        oldValue = this.plugin.app.loadLocalStorage(oldKey) as string | null;
      }

      if (oldValue !== null) {
        storedCount = oldValue;
        this.plugin.app.saveLocalStorage(storageKey, storedCount);
      }
    }

    const parsedCount = storedCount ? parseInt(storedCount, 10) : 0;
    this.count = Number.isFinite(parsedCount) && parsedCount >= 0 ? parsedCount : 0;
  }

  public registerBinaryHandler(prefix: string, handler: (data: ArrayBuffer | Blob) => void) {
    if (prefix.length !== 2) {
      dumpError("Binary handler prefix must be exactly 2 characters");
      return;
    }
    this.binaryHandlers.set(prefix, handler);
  }

  public addStatusListener(listener: (status: boolean) => void) {
    this.statusListeners.add(listener);
    if (this.isRegister) {
      listener(this.isOpen);
    }
  }

  public removeStatusListener(listener: (status: boolean) => void) {
    this.statusListeners.delete(listener);
  }

  public notifyStatusChange(status: boolean) {
    this.statusListeners.forEach(listener => listener(status));
  }

  public addActivityListener(listener: () => void) {
    this.activityListeners.add(listener);
  }

  public notifyActivity() {
    this.activityListeners.forEach(fn => fn());
    this.options.onActivity?.();
  }

  public isConnected(): boolean {
    return this.isOpen;
  }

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

  private async _doRegister() {
    const gen = ++this.registerGeneration;

    if (this.ws) {
      this.cleanupWebSocket(this.ws);
    }

    this.isRegister = true;

    if (this.options.preConnectProbe) {
      const isHealthy = await this.options.preConnectProbe();
      if (gen !== this.registerGeneration || !this.isRegister) {
        dump("WebSocket register aborted after preConnectProbe (superseded or unregistered)");
        return;
      }
      if (!isHealthy) {
        dump("Health check failed before ws connect, scheduling reconnect...");
        this.isOpen = false;
        this.notifyStatusChange(false);
        this.checkReconnect();
        return;
      }
    }

    if (gen !== this.registerGeneration || !this.isRegister) {
      return;
    }

    const wsUrl = this.options.getWsUrl(this.count);
    if (isWsUrl(wsUrl)) {
      const ws = new WebSocket(wsUrl);
      this.ws = ws;
      this.incomingBinaryChain = Promise.resolve();
      ws.binaryType = "arraybuffer";
      if (!Number.isFinite(this.count) || this.count < 0) {
        this.count = 0;
      }
      this.count++;
      this.plugin.app.saveLocalStorage(getWsCountStorageKey(this.plugin), this.count.toString());

      ws.onerror = (error: Event) => {
        dump("WebSocket error:", {
          timestamp: safeMoment().format("YYYY-MM-DD HH:mm:ss.SSS"),
          url: wsUrl,
          readyState: ws.readyState,
          error: error
        });
        if (this.ws === ws) {
          this.notifyStatusChange(false);
        }
      };

      ws.onopen = (_e: Event): void => {
        if (this.ws !== ws) return;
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

      ws.onclose = (e: CloseEvent) => {
        if (this.ws !== ws) return;
        this.ws = null;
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

        if (NON_RECONNECT_REASONS.has(e.reason)) {
          this.isRegister = false;
        }

        this.options.onClose?.(this, e.code, e.reason);

        if (this.isRegister && !NON_RECONNECT_REASONS.has(e.reason)) {
          this.checkReconnect();
        }
        dump("Service close");
      };

      ws.onmessage = (event: MessageEvent) => {
        if (this.ws !== ws) return;
        if (event.data instanceof ArrayBuffer || event.data instanceof Blob) {
          const rawData = event.data;
          // 通过 FIFO 队列串行化 Blob 异步转换，确保二进制帧绝不乱序
          // Serialize binary/Blob conversion via FIFO chain so binary frames can never reorder
          this.incomingBinaryChain = this.incomingBinaryChain.then(async () => {
            if (this.ws !== ws) return;
            await this.handleBinaryFrame(rawData);
          }).catch((err) => {
            dumpError("Failed to process incoming binary WebSocket message:", err);
          });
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

  private async handleBinaryFrame(rawData: ArrayBuffer | Blob): Promise<void> {
    const buf = rawData instanceof Blob ? await rawData.arrayBuffer() : rawData;
    if (buf.byteLength < 2) return;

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
  }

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

    if (ws === this.ws) {
      this.ws = null;
    }
    this.incomingBinaryChain = Promise.resolve();
  }

  public unRegister(setUnregistered = false) {
    this.registerGeneration++;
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
    }

    this.notifyStatusChange(false);
    dump("Service unregister");
  }

  public checkReconnect() {
    window.clearTimeout(this.checkReConnectTimeout);
    // 不再设硬上限：超过原上限（15 次）后仍持续重试，退避延迟封顶 30 分钟；
    // 首次达到原上限时提示用户一次，之后静默在后台继续重试
    if (!this.ws || this.ws.readyState === WebSocket.CLOSED) {
      this.timeConnect++;

      if (this.timeConnect === 16 && !this.hasNotifiedReconnectFailure) {
        this.hasNotifiedReconnectFailure = true;
        showSyncNotice("同步连接持续失败，将继续在后台重试");
      }

      // Delay backoff: first 3 times 1s, then exponential growth up to 30 min
      const delay = this.timeConnect <= 3
        ? RECONNECT_BASE_DELAY
        : Math.min(RECONNECT_BASE_DELAY * Math.pow(2, this.timeConnect - 3), 1800000);

      dump(`Service waiting reconnect: ${this.timeConnect}, delay: ${delay}ms`);

      this.checkReConnectTimeout = window.setTimeout(() => {
        void this.register();
      }, delay);
    }
  }

  public triggerReconnect() {
    dump("Triggering manual reconnect due to network change");
    this.timeConnect = 0;
    this.hasNotifiedReconnectFailure = false;
    window.clearTimeout(this.checkReConnectTimeout);
    void this.register();
  }

  private async waitForBufferDrain(ws: WebSocket, maxBufferSize = 5 * 1024 * 1024): Promise<void> {
    while (this.ws === ws && ws.readyState === WebSocket.OPEN && ws.bufferedAmount > maxBufferSize) {
      await new Promise(resolve => window.setTimeout(resolve, 50));
    }
  }

  public async SendMessage(action: string, data: unknown, before?: () => boolean, after?: () => void): Promise<boolean> {
    if (before && before()) {
      return false; // Cancelled
    }

    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      dump(`Service not connected, message dropped (will rely on next sync cycle): ${action}`);
      return false;
    }

    await this.waitForBufferDrain(ws);

    if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) {
      dump(`Service disconnected during buffer drain, message dropped: ${action}`);
      return false;
    }

    if (before && before()) {
      return false; // Cancelled during buffer drain
    }

    return this.Send(action, data, () => {
      after?.();
      this.notifyActivity();
    });
  }

  public Send(action: string, data: unknown, after?: () => void): boolean {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      dump(`Service not connected, message dropped (will rely on next sync cycle): ${action}`);
      return false;
    }

    let protoPayload: Uint8Array | null = null;
    if (this.useProtobuf && this.options.serializeMessage) {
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
        protoPayload = bytesWithPrefix;
      } catch (err) {
        dumpError(`Failed to serialize Protobuf message for action: ${action}`, err);
        protoPayload = null;
      }
    }

    // ws.send() 独立于 serializeMessage 的 try/catch，避免发送异常时走文本降级造成重复发送
    // Keep ws.send() outside serializeMessage's try/catch to avoid double-sending via text fallback
    try {
      if (protoPayload !== null) {
        ws.send(protoPayload);
      } else {
        this.sendTextFallback(ws, action, data);
      }
    } catch (err) {
      dumpError(`Failed to send WebSocket message for action: ${action}`, err);
      return false;
    }

    after?.();
    return true;
  }

  private sendTextFallback(ws: WebSocket, action: string, data: unknown) {
    if (typeof data === "string") {
      ws.send(action + "|" + data);
    } else {
      ws.send(action + "|" + JSON.stringify(data));
    }
  }

  /**
   * 发送二进制分片。返回值细化为三态，避免"连接已断开未发送"和"发送成功"
   * 都返回 false 而无法区分（分片假成功问题）：
   * - 'sent': 已实际写入 WebSocket
   * - 'cancelled': 被调用方 before() 钩子主动取消
   * - 'closed': 连接不可用，未发送
   */
  public async SendBinary(data: ArrayBuffer | Uint8Array, prefix: string, before?: () => boolean, after?: () => void): Promise<'sent' | 'cancelled' | 'closed'> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return 'closed';
    }

    if (!prefix || prefix.length !== 2) {
      return 'closed';
    }

    if (before && before()) {
      return 'cancelled';
    }

    await this.waitForBufferDrain(ws);

    // 等待缓冲区排空期间连接可能已断开或被取消，发送前再次确认
    // Re-check socket state and cancellation after awaiting buffer drain
    if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) {
      return 'closed';
    }

    if (before && before()) {
      return 'cancelled';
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

    try {
      ws.send(dataToSend);
    } catch (err) {
      dumpError("Failed to send binary WebSocket frame:", err);
      return 'closed';
    }

    after?.();
    this.notifyActivity();
    return 'sent';
  }
}
