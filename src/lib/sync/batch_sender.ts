import { dump } from "../utils/helpers";
import { SyncMode, NoteSyncData, FileSyncData, ConfigSyncData, FolderSyncData } from "../utils/types";
import type FastSync from "../../main";
import type { SyncLifecycleParticipant } from "./sync_runtime";

/**
 * 单个上行批发送会话的滑动窗口状态机（设计稿 §3.2）。
 * Sliding-window state machine for a single upload batch-send session (design §3.2).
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

  /** SyncEnd 到达：视为本类型全部批隐式 ack，清空 timer 并成功结束会话 */
  public settleFromSyncEnd(): void {
    if (this.settled) return;
    this.cleanup();
    this.resolveFn();
  }

  /** 连接断开：清空全部 timer，会话直接终止（不再重传，交由重连后新 context 整轮重启） */
  public settleFromClose(): void {
    if (this.settled) return;
    this.cleanup();
    this.rejectFn(new Error(`[BatchSync] ${this.action} session aborted: connection closed`));
  }

  /** 手动取消同步：清空全部 timer 并中止会话 / Manual cancel: clear all timers and abort session */
  public settleFromCancel(): void {
    if (this.settled) return;
    this.cleanup();
    this.rejectFn(new Error(`[BatchSync] ${this.action} session aborted: sync cancelled`));
  }
}

/**
 * 批发送会话注册表：按 batchAckEvent 索引当前存活的滑动窗口会话，
 * 并在断线时通过 SyncLifecycleParticipant.onDisconnect 统一终止全部在途会话。
 *
 * Registry of active sliding-window batch-send sessions keyed by batchAckEvent,
 * aborting all active sessions on WebSocket disconnect via SyncLifecycleParticipant.
 */
export class BatchSessionRegistry implements SyncLifecycleParticipant {
  private readonly activeSessions = new Map<string, BatchSendSession>();

  onDisconnect(): void {
    this.settleAllOnClose();
  }

  /** 手动取消同步时中止全部在途批发送会话 / Abort all active batch-send sessions on manual cancelSync */
  onCancel(): void {
    for (const session of Array.from(this.activeSessions.values())) {
      session.settleFromCancel();
    }
  }

  register(batchAckEvent: string, session: BatchSendSession): void {
    this.activeSessions.set(batchAckEvent, session);
  }

  unregisterIfSame(batchAckEvent: string, session: BatchSendSession): void {
    if (this.activeSessions.get(batchAckEvent) === session) {
      this.activeSessions.delete(batchAckEvent);
    }
  }

  /** SyncEnd 到达时隐式结束对应类型的在途批发送会话 / Settle session implicitly on SyncEnd */
  settleOnSyncEnd(batchAckEvent: string): void {
    this.activeSessions.get(batchAckEvent)?.settleFromSyncEnd();
  }

  /** 连接断开时清空所有在途批发送会话的 timer / Abort all active sessions on socket close */
  settleAllOnClose(): void {
    for (const session of Array.from(this.activeSessions.values())) {
      session.settleFromClose();
    }
  }
}

/**
 * [保留] 原 stop-and-wait 逐批发送实现。
 * W==0（旧服务端未协商 / 回滚开关）或 totalBatches<=1 快速路径时使用。
 *
 * [Preserved] Original stop-and-wait per-batch send implementation, used when W<=0
 * or totalBatches<=1.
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
 * 串行/滑动窗口分批发送 WebSocket 同步消息
 * Dispatch batch-send messages via sliding window (W>0) or stop-and-wait fallback (W<=0 / single batch).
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
 * 并发分批发送 FolderSync / NoteSync / FileSync / SettingSync 同步请求
 * Concurrently batch-send FolderSync, NoteSync, FileSync, and SettingSync requests.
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
