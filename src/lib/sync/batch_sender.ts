import { dump } from "../utils/helpers";
import { SyncMode, NoteSyncData, FileSyncData, ConfigSyncData, FolderSyncData } from "../utils/types";
import type FastSync from "../../main";
import type { SyncLifecycleParticipant } from "./sync_runtime";

/**
 * Sliding-window state machine for a single upload batch-send session (design §3.2).
 * 单个上行批发送会话的滑动窗口状态机（设计稿 §3.2）。
 */
export class BatchSendSession {
  private nextToSend = 0;
  private readonly inFlight = new Map<number, { payload: Record<string, unknown>; retries: number; timer: number | null }>();
  private readonly acked = new Set<number>();
  private settled = false;
  private resolveFn!: () => void;
  private rejectFn!: (e: Error) => void;
  public readonly promise: Promise<void>;
  private readonly ackHandler: (...args: unknown[]) => void;

  /**
   * Create the session, subscribe to batch acks, register it and start pumping batches.
   * 创建会话，订阅批次 ack，注册到注册表并开始发送批次。
   * @param plugin Plugin instance / 插件实例
   * @param action WebSocket action name / WebSocket 消息动作名
   * @param batchAckEvent Batch ack event name / 批次 ack 事件名
   * @param context Sync context ID / 同步上下文 ID
   * @param totalBatches Total number of batches / 批次总数
   * @param window Max in-flight batches / 最大在途批次数
   * @param buildPayloadForIndex Payload builder by batch index / 按批次索引构建载荷的函数
   * @param registry Session registry / 会话注册表
   * @param onLastBatchSent Callback after the last batch is sent / 最后一批发送后的回调
   */
  constructor(
    private readonly plugin: FastSync,
    private readonly action: string,
    private readonly batchAckEvent: string,
    private readonly context: string | undefined,
    private readonly totalBatches: number,
    private readonly window: number,
    private readonly buildPayloadForIndex: (batchIndex: number) => Record<string, unknown>,
    private readonly registry: BatchSessionRegistry,
    private readonly onLastBatchSent?: () => void,
  ) {
    this.promise = new Promise<void>((resolve, reject) => {
      this.resolveFn = resolve;
      this.rejectFn = reject;
    });
    this.ackHandler = (data: unknown) => this.onAck(data);
    this.plugin.websocket.on(this.batchAckEvent, this.ackHandler);
    this.registry.register(this.batchAckEvent, this);
    void this.pump();
  }

  /**
   * Mark the session settled, unsubscribe acks, clear timers and unregister.
   * 标记会话结束，取消 ack 订阅，清空定时器并注销会话。
   */
  private cleanup(): void {
    if (this.settled) return;
    this.settled = true;
    this.plugin.websocket.off(this.batchAckEvent, this.ackHandler);
    for (const entry of this.inFlight.values()) {
      if (entry.timer !== null) window.clearTimeout(entry.timer);
    }
    this.inFlight.clear();
    this.registry.unregisterIfSame(this.batchAckEvent, this);
  }

  /**
   * Send pending batches while the in-flight window has free slots.
   * 在在途窗口有空位时持续发送待发批次。
   */
  private async pump(): Promise<void> {
    while (!this.settled && this.nextToSend < this.totalBatches && this.inFlight.size < this.window) {
      const idx = this.nextToSend++;
      await this.sendBatch(idx);
      if (this.settled) return;
      if (idx === this.totalBatches - 1) {
        this.onLastBatchSent?.();
      }
    }
  }

  /**
   * Send (or resend) one batch and arm its 10s ack timeout.
   * 发送（或重发）单个批次并设置 10 秒 ack 超时。
   * @param idx Batch index / 批次索引
   * @param isRetry Whether this is a retry using the cached payload / 是否为使用缓存载荷的重试
   */
  private async sendBatch(idx: number, isRetry = false): Promise<void> {
    const payload = isRetry ? this.inFlight.get(idx)?.payload : this.buildPayloadForIndex(idx);
    if (!payload) return;
    await this.plugin.websocket.SendMessage(this.action, payload);
    if (this.settled) return;
    const timer = window.setTimeout(() => this.onTimeout(idx), 10000);
    const entry = this.inFlight.get(idx);
    if (entry) {
      entry.timer = timer;
    } else {
      this.inFlight.set(idx, { payload, retries: 0, timer });
    }
  }

  /**
   * Handle a batch ack: release the slot, resolve when all acked, otherwise keep pumping.
   * 处理批次 ack：释放窗口位，全部确认后完成，否则继续发送。
   * @param data Ack payload from the server / 服务端返回的 ack 数据
   */
  private onAck(data: unknown): void {
    if (this.settled) return;
    const d = data as { context?: string; batchIndex?: number };
    if (d.context !== this.context || typeof d.batchIndex !== "number") return;
    const entry = this.inFlight.get(d.batchIndex);
    if (!entry) return;
    if (entry.timer !== null) window.clearTimeout(entry.timer);
    this.inFlight.delete(d.batchIndex);
    this.acked.add(d.batchIndex);

    if (this.acked.size >= this.totalBatches) {
      this.cleanup();
      this.resolveFn();
      return;
    }
    void this.pump();
  }

  /**
   * Handle ack timeout: retry up to 3 times, then reject the session.
   * 处理 ack 超时：最多重试 3 次，之后使会话失败。
   * @param idx Batch index / 批次索引
   */
  private onTimeout(idx: number): void {
    if (this.settled) return;
    const entry = this.inFlight.get(idx);
    if (!entry) return;
    if (entry.retries >= 3) {
      this.cleanup();
      this.rejectFn(new Error(`[BatchSync] ${this.action} batch ${idx}/${this.totalBatches} ack timeout after 3 retries (10s each)`));
      return;
    }
    entry.retries++;
    entry.timer = null;
    dump(`[BatchSync] ${this.action} batch ${idx} ack timeout, retry ${entry.retries}/3`);
    void this.sendBatch(idx, true);
  }

  /**
   * SyncEnd arrived: treat all batches of this type as implicitly acked,
   * clear timers and resolve the session.
   * SyncEnd 到达：视为本类型全部批隐式 ack，清空 timer 并成功结束会话。
   */
  public settleFromSyncEnd(): void {
    if (this.settled) return;
    this.cleanup();
    this.resolveFn();
  }

  /**
   * Connection closed: clear all timers and abort the session
   * (no resend; a new context restarts the whole round after reconnect).
   * 连接断开：清空全部 timer，会话直接终止（不再重传，交由重连后新 context 整轮重启）。
   */
  public settleFromClose(): void {
    if (this.settled) return;
    this.cleanup();
    this.rejectFn(new Error(`[BatchSync] ${this.action} session aborted: connection closed`));
  }

  /**
   * Manual cancel: clear all timers and abort the session.
   * 手动取消同步：清空全部 timer 并中止会话。
   */
  public settleFromCancel(): void {
    if (this.settled) return;
    this.cleanup();
    this.rejectFn(new Error(`[BatchSync] ${this.action} session aborted: sync cancelled`));
  }
}

/**
 * Registry of active sliding-window batch-send sessions keyed by batchAckEvent,
 * aborting all active sessions on WebSocket disconnect via SyncLifecycleParticipant.
 * 批发送会话注册表：按 batchAckEvent 索引当前存活的滑动窗口会话，
 * 并在断线时通过 SyncLifecycleParticipant.onDisconnect 统一终止全部在途会话。
 */
export class BatchSessionRegistry implements SyncLifecycleParticipant {
  private readonly activeSessions = new Map<string, BatchSendSession>();

  /**
   * Abort all active sessions when the WebSocket disconnects.
   * WebSocket 断开时终止全部在途会话。
   */
  onDisconnect(): void {
    this.settleAllOnClose();
  }

  /**
   * Abort all active batch-send sessions on manual cancelSync.
   * 手动取消同步时中止全部在途批发送会话。
   */
  onCancel(): void {
    for (const session of Array.from(this.activeSessions.values())) {
      session.settleFromCancel();
    }
  }

  /**
   * Register a session under its batch ack event.
   * 按批次 ack 事件名注册会话。
   * @param batchAckEvent Batch ack event name / 批次 ack 事件名
   * @param session Session to register / 待注册的会话
   */
  register(batchAckEvent: string, session: BatchSendSession): void {
    this.activeSessions.set(batchAckEvent, session);
  }

  /**
   * Unregister the session only if it is still the active one for the event.
   * 仅当该会话仍是该事件的当前会话时才注销。
   * @param batchAckEvent Batch ack event name / 批次 ack 事件名
   * @param session Session to unregister / 待注销的会话
   */
  unregisterIfSame(batchAckEvent: string, session: BatchSendSession): void {
    if (this.activeSessions.get(batchAckEvent) === session) {
      this.activeSessions.delete(batchAckEvent);
    }
  }

  /**
   * Settle the in-flight session of this type implicitly on SyncEnd.
   * SyncEnd 到达时隐式结束对应类型的在途批发送会话。
   * @param batchAckEvent Batch ack event name / 批次 ack 事件名
   */
  settleOnSyncEnd(batchAckEvent: string): void {
    this.activeSessions.get(batchAckEvent)?.settleFromSyncEnd();
  }

  /**
   * Abort all active sessions and clear their timers on socket close.
   * 连接断开时清空所有在途批发送会话的 timer。
   */
  settleAllOnClose(): void {
    for (const session of Array.from(this.activeSessions.values())) {
      session.settleFromClose();
    }
  }
}

/**
 * [Preserved] Original stop-and-wait per-batch send implementation, used when W<=0
 * or totalBatches<=1.
 * [保留] 原 stop-and-wait 逐批发送实现。
 * W==0（旧服务端未协商或回滚开关）或 totalBatches<=1 快速路径时使用。
 * @param plugin Plugin instance / 插件实例
 * @param action WebSocket action name / WebSocket 消息动作名
 * @param batchAckEvent Batch ack event name / 批次 ack 事件名
 * @param context Sync context ID / 同步上下文 ID
 * @param mainItems Main items to sync / 主同步条目
 * @param delItems Deleted items / 删除条目
 * @param missingItems Missing items / 缺失条目
 * @param buildPayload Payload builder per batch / 按批次构建载荷的函数
 * @param onLastBatchAcked Callback after the last batch is acked / 最后一批确认后的回调
 * @param syncUpChunkNum Items per batch / 每批条目数
 */
async function sendSyncInBatchesLegacy<T1, T2, T3>(
  plugin: FastSync,
  action: string,
  batchAckEvent: string,
  context: string | undefined,
  mainItems: T1[],
  delItems: T2[],
  missingItems: T3[],
  buildPayload: (
    mainChunk: T1[],
    delChunk: T2[],
    missingChunk: T3[],
    batchIndex: number,
    totalBatches: number,
  ) => Record<string, unknown>,
  onLastBatchAcked?: () => void,
  syncUpChunkNum = plugin.syncState.syncUpChunkNum,
): Promise<void> {
  const maxLen = Math.max(mainItems.length, delItems.length, missingItems.length);
  const totalBatches = Math.max(1, Math.ceil(maxLen / syncUpChunkNum));

  for (let batchIndex = 0; batchIndex < totalBatches; batchIndex++) {
    const start = batchIndex * syncUpChunkNum;
    const end = start + syncUpChunkNum;

    const mainChunk = mainItems.slice(start, end);
    const delChunk = delItems.slice(start, end);
    const missingChunk = missingItems.slice(start, end);

    const isLast = batchIndex === totalBatches - 1;
    const payload = buildPayload(mainChunk, delChunk, missingChunk, batchIndex, totalBatches);

    if (!isLast) {
      await new Promise<void>((resolve, reject) => {
        const ackHandler = (data: unknown) => {
          const d = data as { context?: string; batchIndex?: number };
          if (d.context === context && d.batchIndex === batchIndex) {
            plugin.websocket.off(batchAckEvent, ackHandler);
            resolve();
          }
        };
        plugin.websocket.on(batchAckEvent, ackHandler);
        void plugin.websocket.SendMessage(action, payload);

        window.setTimeout(() => {
          plugin.websocket.off(batchAckEvent, ackHandler);
          reject(new Error(`[BatchSync] ${action} batch ${batchIndex}/${totalBatches} ack timeout (15s)`));
        }, 15000);
      });
    } else {
      void plugin.websocket.SendMessage(action, payload, undefined, () => {
        onLastBatchAcked?.();
      });
    }
  }
}

/**
 * Dispatch batch-send messages via sliding window (W>0)
 * or stop-and-wait fallback (W<=0 or single batch).
 * 串行或滑动窗口分批发送 WebSocket 同步消息。
 * @param plugin Plugin instance / 插件实例
 * @param registry Session registry / 会话注册表
 * @param action WebSocket action name / WebSocket 消息动作名
 * @param batchAckEvent Batch ack event name / 批次 ack 事件名
 * @param context Sync context ID / 同步上下文 ID
 * @param mainItems Main items to sync / 主同步条目
 * @param delItems Deleted items / 删除条目
 * @param missingItems Missing items / 缺失条目
 * @param buildPayload Payload builder per batch / 按批次构建载荷的函数
 * @param onLastBatchAcked Callback after the last batch is acked / 最后一批确认后的回调
 * @param syncUpChunkNum Items per batch / 每批条目数
 */
async function sendSyncInBatches<T1, T2, T3>(
  plugin: FastSync,
  registry: BatchSessionRegistry,
  action: string,
  batchAckEvent: string,
  context: string | undefined,
  mainItems: T1[],
  delItems: T2[],
  missingItems: T3[],
  buildPayload: (
    mainChunk: T1[],
    delChunk: T2[],
    missingChunk: T3[],
    batchIndex: number,
    totalBatches: number,
  ) => Record<string, unknown>,
  onLastBatchAcked?: () => void,
  syncUpChunkNum = plugin.syncState.syncUpChunkNum,
): Promise<void> {
  const maxLen = Math.max(mainItems.length, delItems.length, missingItems.length);
  const totalBatches = Math.max(1, Math.ceil(maxLen / syncUpChunkNum));
  const W = Math.min(plugin.syncState.pipelineWindowUp, 32);

  if (W <= 0 || totalBatches <= 1) {
    return sendSyncInBatchesLegacy(
      plugin,
      action,
      batchAckEvent,
      context,
      mainItems,
      delItems,
      missingItems,
      buildPayload,
      onLastBatchAcked,
      syncUpChunkNum,
    );
  }

  const buildPayloadForIndex = (batchIndex: number): Record<string, unknown> => {
    const start = batchIndex * syncUpChunkNum;
    const end = start + syncUpChunkNum;
    return buildPayload(
      mainItems.slice(start, end),
      delItems.slice(start, end),
      missingItems.slice(start, end),
      batchIndex,
      totalBatches,
    );
  };

  const session = new BatchSendSession(
    plugin,
    action,
    batchAckEvent,
    context,
    totalBatches,
    W,
    buildPayloadForIndex,
    registry,
    onLastBatchAcked,
  );
  return session.promise;
}

/**
 * Concurrently batch-send FolderSync, NoteSync, FileSync, and SettingSync requests.
 * 并发分批发送 FolderSync、NoteSync、FileSync、SettingSync 同步请求。
 * @param plugin Plugin instance / 插件实例
 * @param registry Session registry / 会话注册表
 * @param syncMode Sync mode / 同步模式
 * @param noteData Note sync data / 笔记同步数据
 * @param fileData File sync data / 文件同步数据
 * @param configData Config sync data / 配置同步数据
 * @param folderData Folder sync data / 文件夹同步数据
 */
export async function dispatchSyncRequests(
  plugin: FastSync,
  registry: BatchSessionRegistry,
  syncMode: SyncMode,
  noteData: NoteSyncData,
  fileData: FileSyncData,
  configData: ConfigSyncData,
  folderData: FolderSyncData,
): Promise<void> {
  const shouldSyncNotes = syncMode === "auto" || syncMode === "note";
  const shouldSyncConfigs = syncMode === "auto" || syncMode === "config";

  const jobs: Promise<void>[] = [];

  if (plugin.settings.syncEnabled && shouldSyncNotes) {
    dump(`[Sync] Starting batch send: ${folderData.folders.length} folders, ${noteData.notes.length} notes, ${fileData.files.length} files`);
    jobs.push(
      sendSyncInBatches(
        plugin,
        registry,
        "FolderSync",
        "FolderSyncBatchAck",
        folderData.context,
        folderData.folders,
        plugin.settings.offlineDeleteSyncEnabled ? folderData.delFolders : [],
        folderData.missingFolders,
        (mainChunk, delChunk, missingChunk, batchIndex, totalBatches) => ({
          vault: plugin.settings.vault,
          lastTime: folderData.lastTime,
          folders: mainChunk,
          context: folderData.context,
          batchIndex,
          totalBatches,
          ...(plugin.settings.offlineDeleteSyncEnabled ? { delFolders: delChunk } : {}),
          ...(missingChunk.length > 0 ? { missingFolders: missingChunk } : {}),
        }),
        () => {
          const paths = folderData.folders.map((f) => f.path);
          plugin.folderSnapshotManager.setFolderMtimes(paths, Date.now());
          plugin.syncState.reportedFolderPaths = paths;
        },
      ),
    );

    jobs.push(
      sendSyncInBatches(
        plugin,
        registry,
        "NoteSync",
        "NoteSyncBatchAck",
        noteData.context,
        noteData.notes,
        plugin.settings.offlineDeleteSyncEnabled ? noteData.delNotes : [],
        noteData.missingNotes,
        (mainChunk, delChunk, missingChunk, batchIndex, totalBatches) => ({
          vault: plugin.settings.vault,
          lastTime: noteData.lastTime,
          notes: mainChunk,
          context: noteData.context,
          batchIndex,
          totalBatches,
          ...(plugin.settings.offlineDeleteSyncEnabled ? { delNotes: delChunk } : {}),
          ...(missingChunk.length > 0 ? { missingNotes: missingChunk } : {}),
        }),
        () => {
          for (const note of noteData.notes) {
            plugin.pendingNoteModifies.set(note.path, note.contentHash);
          }
          plugin.localStorageManager.savePending("pendingNoteModifies", plugin.pendingNoteModifies);
        },
      ),
    );

    if (!plugin.settings.cloudPreviewEnabled || plugin.settings.cloudPreviewTypeRestricted) {
      jobs.push(
        sendSyncInBatches(
          plugin,
          registry,
          "FileSync",
          "FileSyncBatchAck",
          fileData.context,
          fileData.files,
          plugin.settings.offlineDeleteSyncEnabled ? fileData.delFiles : [],
          fileData.missingFiles,
          (mainChunk, delChunk, missingChunk, batchIndex, totalBatches) => ({
            vault: plugin.settings.vault,
            lastTime: fileData.lastTime,
            files: mainChunk,
            context: fileData.context,
            batchIndex,
            totalBatches,
            ...(plugin.settings.offlineDeleteSyncEnabled ? { delFiles: delChunk } : {}),
            ...(missingChunk.length > 0 ? { missingFiles: missingChunk } : {}),
          }),
        ),
      );
    }
  }

  if (plugin.settings.configSyncEnabled && shouldSyncConfigs) {
    const isCover = Number(plugin.localStorageManager.getMetadata("lastConfigSyncTime")) === 0;
    jobs.push(
      sendSyncInBatches(
        plugin,
        registry,
        "SettingSync",
        "SettingSyncBatchAck",
        configData.context,
        configData.configs,
        plugin.settings.offlineDeleteSyncEnabled ? configData.delConfigs : [],
        configData.missingConfigs,
        (mainChunk, delChunk, missingChunk, batchIndex, totalBatches) => ({
          vault: plugin.settings.vault,
          lastTime: configData.lastTime,
          settings: mainChunk,
          cover: isCover,
          context: configData.context,
          batchIndex,
          totalBatches,
          ...(plugin.settings.offlineDeleteSyncEnabled ? { delSettings: delChunk } : {}),
          ...(missingChunk.length > 0 ? { missingSettings: missingChunk } : {}),
        }),
        () => {
          for (const config of configData.configs) {
            plugin.pendingConfigModifies.set(config.path, config.contentHash);
          }
          plugin.localStorageManager.savePending("pendingConfigModifies", plugin.pendingConfigModifies);
        },
      ),
    );
  }

  await Promise.allSettled(jobs);

  if (plugin.settings.syncEnabled && shouldSyncNotes && plugin.settings.offlineDeleteSyncEnabled) {
    plugin.pendingDeleteNotePaths = new Set(noteData.delNotes.map((i) => i.path));
    plugin.pendingDeleteFilePaths = new Set(fileData.delFiles.map((i) => i.path));
    plugin.pendingDeleteFolderPaths = new Set(folderData.delFolders.map((i) => i.path));
  }

  if (plugin.settings.configSyncEnabled && shouldSyncConfigs) {
    if (plugin.settings.offlineDeleteSyncEnabled && plugin.configHashManager && plugin.configHashManager.isReady()) {
      plugin.pendingDeleteConfigPaths = new Set(configData.delConfigs.map((i) => i.path));
    }
  }
}
