import { normalizePath } from "obsidian";

import {
  receiveFileUpload,
  receiveFileSyncUpdate,
  receiveFileSyncDelete,
  receiveFileSyncMtime,
  receiveFileSyncChunkDownload,
  receiveFileSyncEnd,
  receiveFileSyncRename,
  receiveFileRenameAck,
  receiveFileUploadAck,
  receiveFileDeleteAck,
  resetDownloadCommitAttempts,
} from "./operator_file";
import { dump, generateUUID, showSyncNotice, sleep } from "../utils/helpers";
import {
  receiveConfigSyncModify,
  receiveConfigUpload,
  receiveConfigSyncMtime,
  receiveConfigSyncDelete,
  receiveConfigSyncEnd,
  receiveConfigSyncClear,
  receiveConfigModifyAck,
  receiveConfigDeleteAck,
} from "./operator_config";
import {
  receiveNoteSyncModify,
  receiveNoteUpload,
  receiveNoteSyncMtime,
  receiveNoteSyncDelete,
  receiveNoteSyncEnd,
  receiveNoteSyncRename,
  receiveNoteModifyAck,
  receiveNoteRenameAck,
  receiveNoteDeleteAck,
} from "./operator_note";
import { pruneStaleConflictBackups } from "./conflict_manager";
import {
  SyncMode,
  SyncEndData,
  NoteSyncData,
  FileSyncData,
  ConfigSyncData,
  FolderSyncData,
} from "../utils/types";
import {
  receiveFolderSyncModify,
  receiveFolderSyncDelete,
  receiveFolderSyncRename,
  receiveFolderSyncEnd,
} from "./operator_folder";
import { SyncLogManager } from "./sync_log_manager";
import * as WSAction from "./websocket_action";
import type FastSync from "../../main";
import { $ } from "../../i18n/lang";
import { SyncType } from "./sync_progress_tracker";
import { getSyncRuntime, getLatestSyncRuntime } from "./sync_runtime";
import { SYNC_STALL_RESTART_MS } from "./sync_watchdog";
import {
  isOfflineTombstoneGuardDue,
  confirmOfflineTombstoneUpload,
} from "./offline_tombstone_guard";
import { dispatchSyncRequests } from "./batch_sender";
import { commitScannedHashes, scanVaultForSync } from "./vault_scanner";
import {
  checkSyncCompletion as runCheckSyncCompletion,
  cancelSync,
} from "./sync_completion";

// ─── Re-exported constants & facade helpers (keep public API 100% compatible) ───────────
// ─── 对外转发常量与兼容门面函数（保持公共 API 100% 向后兼容） ─────────────────────────────
export { SYNC_STALL_RESTART_MS, cancelSync };

/**
 * Checks whether the current sync round has stalled without progress.
 * 检查当前同步轮次是否已长时间无进展停滞。
 * @param plugin FastSync plugin instance / FastSync 插件实例
 * @param ownerContext Active sync context owning the check / 所属同步上下文
 * @param now Current timestamp in milliseconds / 当前时间戳（毫秒）
 * @returns True if stalled / 停滞时返回 true
 */
export function isSyncStalled(plugin: FastSync, ownerContext: string | undefined, now = Date.now()): boolean {
  return getSyncRuntime(plugin).watchdog.isStalled(plugin, ownerContext, now);
}

/**
 * Checks whether all sync categories have completed and handles stall recovery or finalization.
 * 检查各类型同步是否完成，并处理停滞恢复或收尾。
 * @param plugin FastSync plugin instance / FastSync 插件实例
 * @param intervalId Polling interval ID / 进度轮询定时器 ID
 * @param syncStartTime Timestamp when the sync round started / 本轮同步开始时间戳
 * @param ownerContext Active sync context owning the check / 所属同步上下文
 */
export function checkSyncCompletion(
  plugin: FastSync,
  intervalId?: number,
  syncStartTime?: number,
  ownerContext?: string,
): void {
  runCheckSyncCompletion(plugin, intervalId, syncStartTime, ownerContext, () => {
    void handleSync(plugin, plugin.localStorageManager.getMetadata("isInitSync") as boolean);
  });
}

/**
 * Settles all active batch-send sessions when the WebSocket closes.
 * 在 WebSocket 关闭时结算所有在途的分批发送会话。
 * @param plugin Optional FastSync plugin instance / 可选的 FastSync 插件实例
 */
export function settleAllBatchSendSessionsOnClose(plugin?: FastSync): void {
  const runtime = plugin ? getSyncRuntime(plugin) : getLatestSyncRuntime();
  runtime?.batchSessions.settleAllOnClose();
}

/**
 * Dispatches outbound sync request batches for notes, files, configs, and folders.
 * 分发笔记、附件、配置和文件夹的出站同步请求批次。
 * @param plugin FastSync plugin instance / FastSync 插件实例
 * @param syncMode Sync mode ("auto" | "note" | "config") / 同步模式
 * @param noteData Note sync manifest / 笔记同步清单
 * @param fileData File sync manifest / 附件同步清单
 * @param configData Config sync manifest / 配置同步清单
 * @param folderData Folder sync manifest / 文件夹同步清单
 */
export const handleRequestSend = async function (
  plugin: FastSync,
  syncMode: SyncMode,
  noteData: NoteSyncData,
  fileData: FileSyncData,
  configData: ConfigSyncData,
  folderData: FolderSyncData,
): Promise<void> {
  return dispatchSyncRequests(
    plugin,
    getSyncRuntime(plugin).batchSessions,
    syncMode,
    noteData,
    fileData,
    configData,
    folderData,
  );
};

// ─── Sync entry commands ───────────────────────────────────────────────────────────────
// ─── 同步入口命令 ───────────────────────────────────────────────────────────────────────

/**
 * Triggers an incremental or initial startup sync based on stored initialization state.
 * 根据持久化初始化状态触发启动同步（增量或首次全量）。
 * @param plugin FastSync plugin instance / FastSync 插件实例
 */
export const startupSync = (plugin: FastSync): void => {
  void handleSync(plugin, plugin.localStorageManager.getMetadata("isInitSync") as boolean);
};

/**
 * Triggers a full sync round ignoring last sync timestamps.
 * 触发一次忽略上次同步时间戳的全量同步。
 * @param plugin FastSync plugin instance / FastSync 插件实例
 */
export const startupFullSync = async (plugin: FastSync) => {
  void handleSync(plugin, false);
};

// Force fresh reads for this round only. Clearing the hash managers would
// also discard the acknowledged baselines used to detect concurrent edits.
export const startupDeepSync = (plugin: FastSync) => handleSync(plugin, false, "auto", true);

/**
 * Clears stored sync timestamps and resets interrupted download attempt counters.
 * 清空已记录的同步时间戳并重置中断下载重试计数。
 * @param plugin FastSync plugin instance / FastSync 插件实例
 * @param silent Whether to suppress the completion notice / 是否静默跳过提示弹窗
 */
export const resetSettingSyncTime = async (plugin: FastSync, silent = false) => {
  plugin.localStorageManager.clearSyncTime();
  // Keep pending markers to prevent uploading truncated files, but reset attempt counts for immediate recovery.
  // 保留中断标记以防残缺文件上传，但立即清零重试计数以便重新触发恢复下载。
  resetDownloadCommitAttempts(plugin);
  if (!silent) {
    showSyncNotice($("setting.debug.clear_time_success"));
  }
};

/**
 * Rebuilds both file and config hash maps from disk.
 * 重新扫描并构建文件与配置哈希表。
 * @param plugin FastSync plugin instance / FastSync 插件实例
 */
export const rebuildAllHashes = async (plugin: FastSync) => {
  await plugin.fileHashManager.rebuildHashMap();
  await plugin.configHashManager.rebuildHashMap();
};

/**
 * Clears both file and config hash caches.
 * 清空文件与配置哈希缓存。
 * @param plugin FastSync plugin instance / FastSync 插件实例
 */
export const clearAllHashes = async (plugin: FastSync) => {
  plugin.fileHashManager.clearAll();
  plugin.configHashManager.clearAll();
};

// ─── Message dispatch table ────────────────────────────────────────────────────────────
// ─── 消息接收路由表 ────────────────────────────────────────────────────────────────────

export type OperatorHandler = (data: unknown, plugin: FastSync) => Promise<void> | void;
export const receiveOperators: Map<WSAction.WSReceiveAction, OperatorHandler> = new Map([
  [WSAction.NoteSyncModify, receiveNoteSyncModify],
  [WSAction.NoteSyncNeedPush, receiveNoteUpload],
  [WSAction.NoteSyncMtime, receiveNoteSyncMtime],
  [WSAction.NoteSyncDelete, receiveNoteSyncDelete],
  [WSAction.NoteSyncRename, receiveNoteSyncRename],
  [WSAction.NoteModifyAck, (data, plugin) => receiveNoteModifyAck(data as { lastTime?: number; path?: string }, plugin)],
  [WSAction.NoteRenameAck, (data, plugin) => receiveNoteRenameAck(data as { lastTime?: number; path?: string }, plugin)],
  [WSAction.NoteDeleteAck, (data, plugin) => receiveNoteDeleteAck(data as { lastTime?: number; path?: string }, plugin)],
  [WSAction.NoteSyncEnd, (data, plugin) => receiveSyncEndWrapper(data, plugin, "note")],
  [WSAction.FileUpload, receiveFileUpload],
  [WSAction.FileSyncUpdate, receiveFileSyncUpdate],
  [WSAction.FileSyncChunkDownload, receiveFileSyncChunkDownload],
  [WSAction.FileSyncDelete, receiveFileSyncDelete],
  [WSAction.FileSyncRename, receiveFileSyncRename],
  [WSAction.FileSyncMtime, receiveFileSyncMtime],
  [WSAction.FileSyncEnd, (data, plugin) => receiveSyncEndWrapper(data, plugin, "file")],
  [WSAction.FileRenameAck, receiveFileRenameAck],
  [WSAction.FileUploadAck, receiveFileUploadAck],
  [WSAction.FileDeleteAck, (data, plugin) => receiveFileDeleteAck(data as { lastTime?: number; path?: string }, plugin)],
  [WSAction.SettingSyncModify, receiveConfigSyncModify],
  [WSAction.SettingSyncNeedUpload, receiveConfigUpload],
  [WSAction.SettingSyncMtime, receiveConfigSyncMtime],
  [WSAction.SettingSyncDelete, receiveConfigSyncDelete],
  [WSAction.SettingSyncEnd, (data, plugin) => receiveSyncEndWrapper(data, plugin, "config")],
  [WSAction.SettingSyncClear, receiveConfigSyncClear],
  [WSAction.SettingModifyAck, receiveConfigModifyAck],
  [WSAction.SettingDeleteAck, receiveConfigDeleteAck],
  [WSAction.FolderSyncModify, receiveFolderSyncModify],
  [WSAction.FolderSyncDelete, receiveFolderSyncDelete],
  [WSAction.FolderSyncRename, receiveFolderSyncRename],
  [WSAction.FolderSyncEnd, (data, plugin) => receiveSyncEndWrapper(data, plugin, "folder")],
  [WSAction.NoteSyncBatchAck, (data, plugin) => { plugin.websocket.emit("NoteSyncBatchAck", data); }],
  [WSAction.FileSyncBatchAck, (data, plugin) => { plugin.websocket.emit("FileSyncBatchAck", data); }],
  [WSAction.SettingSyncBatchAck, (data, plugin) => { plugin.websocket.emit("SettingSyncBatchAck", data); }],
  [WSAction.FolderSyncBatchAck, (data, plugin) => { plugin.websocket.emit("FolderSyncBatchAck", data); }],
  [WSAction.ShareSyncRefresh, receiveShareSyncRefresh],
  [WSAction.FolderSyncPage, (data, plugin) => handleSyncPage(data, plugin, "folder")],
  [WSAction.NoteSyncPage, (data, plugin) => handleSyncPage(data, plugin, "note")],
  [WSAction.FileSyncPage, (data, plugin) => handleSyncPage(data, plugin, "file")],
  [WSAction.SettingSyncPage, (data, plugin) => handleSyncPage(data, plugin, "setting")],
] as [WSAction.WSReceiveAction, OperatorHandler][]);

/**
 * Handle paged-sync control messages uniformly across sync types.
 * 统一处理分页控制消息。
 * @param data Page metadata payload from server / 服务端下发的分页元数据载荷
 * @param plugin FastSync plugin instance / FastSync 插件实例
 * @param type Sync category ("note" | "file" | "setting" | "folder") / 同步类别
 */
async function handleSyncPage(
  data: unknown,
  plugin: FastSync,
  type: "note" | "file" | "setting" | "folder",
): Promise<void> {
  const pageMsg = data as {
    pageIndex: number;
    pageSize: number;
    totalCount: number;
    isLast: boolean;
    context: string;
  };

  dump(`[PageSync] Received page info for ${type}, pageIndex: ${pageMsg.pageIndex}, totalCount: ${pageMsg.totalCount}, isLast: ${pageMsg.isLast}, context: ${pageMsg.context}`);
  plugin.progressTracker.recordPageProgress(type, pageMsg.pageIndex, pageMsg.totalCount, pageMsg.isLast, plugin.syncState.negotiated);

  plugin.syncPageStateMap.set(type, {
    pageIndex: pageMsg.pageIndex,
    pageSize: pageMsg.pageSize,
    totalCount: pageMsg.totalCount,
    isLast: pageMsg.isLast,
    completedCount: 0,
    context: pageMsg.context,
  });

  if (pageMsg.totalCount === 0) {
    dump(`[PageSync] Page ${pageMsg.pageIndex} for ${type} is empty. Sending ACK immediately.`);
    if (pageMsg.isLast) {
      dump(`[PageSync] Page ${pageMsg.pageIndex} for ${type} is the last page and empty. Skipping ACK.`);
    } else if (plugin.syncState.pipelineWindowDown > 0) {
      plugin.progressTracker.tryAckEmptyPage(type, pageMsg.pageIndex);
    } else {
      plugin.progressTracker.onPageComplete?.(type, pageMsg.pageIndex);
    }
  }
}

/**
 * Refresh shared paths on ShareSyncRefresh notification.
 * 收到分享状态变更通知，全量刷新分享路径。
 * @param _data Unused notification payload / 未使用的通知载荷
 * @param plugin FastSync plugin instance / FastSync 插件实例
 */
function receiveShareSyncRefresh(_data: unknown, plugin: FastSync): void {
  dump("Receive ShareSyncRefresh, triggering share indicator sync");
  void plugin.shareIndicatorManager?.syncWithServer();
}

/**
 * Decorator wrapping type-specific SyncEnd handlers with stats, guards, and hash commits.
 * 统一处理 SyncEnd 消息的装饰器。
 * @param data SyncEnd payload from server / 服务端下发的 SyncEnd 载荷
 * @param plugin FastSync plugin instance / FastSync 插件实例
 * @param type Sync category ("note" | "file" | "config" | "folder") / 同步类别
 */
async function receiveSyncEndWrapper(
  data: unknown,
  plugin: FastSync,
  type: "note" | "file" | "config" | "folder",
): Promise<void> {
  const syncData = (data && typeof data === "object" ? data : {}) as SyncEndData;
  const trackerType: SyncType = type === "config" ? "setting" : type;
  dump(`Receive ${type} sync end (wrapper):`, syncData.context, syncData);

  // Guard against duplicate all-zero fallback SyncEnd replies emitted by the server when a
  // download cache entry is missing (after isLast deleted it under multi-page windowing, or
  // after cache eviction/restart). Never let it clobber uploadTasksBase, lastSyncTime, or pending maps.
  // 防护服务端在下载缓存缺失时回发的重复全 0 兜底 SyncEnd（可能因多页窗口下末页发完已销毁条目，
  // 或因服务端缓存过期/重启）。避免覆盖 uploadTasksBase、lastSyncTime 或清空在途 pending 映射。
  const alreadyEnded =
    type === "note"
      ? Boolean(plugin.noteSyncEnd)
      : type === "file"
        ? Boolean(plugin.fileSyncEnd)
        : type === "config"
          ? Boolean(plugin.configSyncEnd)
          : Boolean(plugin.folderSyncEnd);
  const isEmptyFallback =
    !(syncData.lastTime || 0) &&
    !(syncData.needUploadCount || 0) &&
    !(syncData.needModifyCount || 0) &&
    !(syncData.needSyncMtimeCount || 0) &&
    !(syncData.needDeleteCount || 0);
  if (alreadyEnded && isEmptyFallback) {
    plugin.progressTracker?.clearStagnationTimer?.(trackerType);
    const allPagesReceived =
      typeof plugin.progressTracker?.hasReceivedAllPages === "function"
        ? plugin.progressTracker.hasReceivedAllPages(trackerType)
        : true;
    if (allPagesReceived) {
      dump(`[Sync] Ignoring late empty fallback SyncEnd for ${type}; all pages already received.`);
      return;
    }
    dump(`[Sync] Received empty fallback SyncEnd for ${type} before final page; restarting sync round.`);
    if (plugin.isSyncing && plugin.syncState?.activeSyncContext) {
      getSyncRuntime(plugin).watchdog.restartStalledSync(
        plugin,
        plugin.syncState.progressCheckIntervalId ?? undefined,
        () => {
          void handleSync(plugin, Boolean(plugin.localStorageManager?.getMetadata("isInitSync")));
        },
        $("ui.status.stalled_restarting"),
      );
    }
    return;
  }

  const batchAckEventByType: Record<"note" | "file" | "config" | "folder", string> = {
    note: "NoteSyncBatchAck",
    file: "FileSyncBatchAck",
    config: "SettingSyncBatchAck",
    folder: "FolderSyncBatchAck",
  };
  getSyncRuntime(plugin).batchSessions.settleOnSyncEnd(batchAckEventByType[type]);

  const tasks =
    type === "note"
      ? plugin.noteSyncTasks
      : type === "file"
        ? plugin.fileSyncTasks
        : type === "config"
          ? plugin.configSyncTasks
          : plugin.folderSyncTasks;
  tasks.needUpload = syncData.needUploadCount || 0;
  tasks.needModify = syncData.needModifyCount || 0;
  tasks.needSyncMtime = syncData.needSyncMtimeCount || 0;
  tasks.needDelete = syncData.needDeleteCount || 0;

  let offlineGuardSkipped = false;
  if ((type === "note" || type === "file") && tasks.needUpload > 0 && isOfflineTombstoneGuardDue(plugin)) {
    const proceed = await confirmOfflineTombstoneUpload(plugin, tasks.needUpload);
    if (!proceed) {
      offlineGuardSkipped = true;
      plugin.syncState.offlineGuardSkippedThisRound = true;
      tasks.needUpload = 0;
      tasks.needModify = 0;
      tasks.needSyncMtime = 0;
      tasks.needDelete = 0;
    }
  }

  const trueTotal = tasks.needUpload + tasks.needModify + tasks.needSyncMtime + tasks.needDelete;
  plugin.progressTracker.setDownloadTotal(trackerType, trueTotal, plugin.syncState.syncDownChunkNum);
  plugin.progressTracker.recordUploadComplete(trackerType, tasks.completed);

  if (type === "note") {
    plugin.fileHashManager.removeFileHashes(plugin.pendingDeleteNotePaths);
    plugin.pendingDeleteNotePaths.clear();
    plugin.fileHashManager.setFileHashes(plugin.pendingNoteModifies, (path) => plugin.app.vault.getFileByPath(path)?.stat);
    plugin.pendingNoteModifies.clear();
    plugin.localStorageManager.clearPending("pendingNoteModifies");
    commitScannedHashes(plugin.scannedNoteHashes, (m) => plugin.fileHashManager.bulkSetFromScanned(m));
    plugin.fileHashManager.flush();
  } else if (type === "file") {
    plugin.fileHashManager.removeFileHashes(plugin.pendingDeleteFilePaths);
    plugin.pendingDeleteFilePaths.clear();
    plugin.fileHashManager.setFileHashes(plugin.pendingUploadHashes, (path) => plugin.app.vault.getFileByPath(path)?.stat);
    plugin.pendingUploadHashes.clear();
    plugin.localStorageManager.clearPending("pendingUploadHashes");
    commitScannedHashes(plugin.scannedFileHashes, (m) => plugin.fileHashManager.bulkSetFromScanned(m));
    plugin.fileHashManager.flush();
  } else if (type === "folder") {
    plugin.folderSnapshotManager.removeFolders(plugin.pendingDeleteFolderPaths);
    plugin.pendingDeleteFolderPaths.clear();
    plugin.folderSnapshotManager.flush();
  } else if (type === "config") {
    if (plugin.configHashManager && plugin.configHashManager.isReady()) {
      plugin.configHashManager.removeFileHashes(plugin.pendingDeleteConfigPaths);
      await plugin.configHashManager.setFileHashes(plugin.pendingConfigModifies, async (path) => {
        const isVirtual = path.startsWith(plugin.localStorageManager.syncPathPrefix);
        if (isVirtual) {
          return {
            mtime: Date.now(),
            size: plugin.localStorageManager.getItemValue(plugin.localStorageManager.pathToKey(path) || "")?.length || 0,
          };
        }
        try {
          return await plugin.app.vault.adapter.stat(normalizePath(path));
        } catch {
          return null;
        }
      });
    }
    plugin.pendingDeleteConfigPaths.clear();
    plugin.pendingConfigModifies.clear();
    plugin.localStorageManager.clearPending("pendingConfigModifies");
    commitScannedHashes(plugin.scannedConfigHashes, (m) => plugin.configHashManager.bulkSetFromScanned(m));
    plugin.configHashManager.flush();
  }

  if (type === "note") {
    await receiveNoteSyncEnd(syncData, plugin);
    plugin.noteSyncEnd = true;
  } else if (type === "file") {
    await receiveFileSyncEnd(syncData, plugin);
    plugin.fileSyncEnd = true;
  } else if (type === "config") {
    await receiveConfigSyncEnd(syncData, plugin);
    plugin.configSyncEnd = true;
  } else if (type === "folder") {
    await receiveFolderSyncEnd(syncData, plugin);
    plugin.folderSyncEnd = true;
  }

  if (offlineGuardSkipped) {
    tasks.needUpload = 0;
    tasks.needModify = 0;
    tasks.needSyncMtime = 0;
    tasks.needDelete = 0;
  }

  const taskTotal = plugin.progressTracker.getTypeTaskTotal(trackerType);
  if (taskTotal > 0 && !plugin.progressTracker.isInitialAckSent(trackerType)) {
    dump(`[Sync] Triggering initial ACK for type: ${trackerType}, total tasks: ${taskTotal}`);
    plugin.progressTracker.setInitialAckSent(trackerType, true);
    plugin.sendSyncPageAck(trackerType, -1);
  } else {
    dump(`[Sync] Skipping initial ACK for type: ${trackerType} because total tasks is 0 or initial ACK already sent`);
  }
}

// ─── Main sync orchestrator ────────────────────────────────────────────────────────────
// ─── 全量与增量同步主编排 ────────────────────────────────────────────────────────────────

/**
 * Orchestrates a full or incremental sync round: initializes context, scans vault/configs,
 * dispatches sync requests, and starts the completion polling loop.
 * 编排一次全量或增量同步轮次：初始化上下文、扫描 Vault 与配置、发送同步请求并启动完成轮询。
 * @param plugin FastSync plugin instance / FastSync 插件实例
 * @param isLoadLastTime True for incremental sync, false for full sync / 为 true 时执行增量同步，否则执行全量同步
 * @param syncMode Sync scope ("auto" | "note" | "config") / 同步范围模式
 * @param deepScan Recompute local hashes for this full scan / 本轮全量同步重新计算本地哈希
 */
export const handleSync = async function (
  plugin: FastSync,
  isLoadLastTime: boolean = true,
  syncMode: SyncMode = "auto",
  deepScan = false,
) {
  if (plugin.isSyncing) {
    dump("Sync already in progress, skipping");
    return;
  }
  plugin.isSyncing = true;

  await pruneStaleConflictBackups(plugin);
  plugin.syncState.newConflictedPathsThisRound.clear();

  let context = "";
  let pendingScan: string | undefined;
  try {
    context = generateUUID();
    plugin.syncState.activeSyncContext = context;
    dump(`Sync context generated: ${context}`);
    // The reconnect queue only represents normal incremental/full rounds.
    if (deepScan && (!plugin.menuManager.ribbonIconStatus || !plugin.websocket.isAuth || !plugin.websocket.isConnected())) {
      plugin.syncState.activeSyncContext = null;
      showSyncNotice($("ui.status.no_connection"));
      return;
    }
    if (!plugin.menuManager.ribbonIconStatus) {
      plugin.syncState.pendingSyncType = isLoadLastTime ? "incremental" : "full";
      plugin.websocket.triggerReconnect();
      showSyncNotice($("ui.menu.reconnecting"));
      plugin.syncState.activeSyncContext = null;
      return;
    }

    if (plugin.settings.readonlySyncEnabled) {
      dump("Read-only mode: Proceeding with state gathering for remote-to-local sync.");
    }

    plugin.currentSyncType = isLoadLastTime ? "incremental" : "full";
    plugin.syncTypeCompleteCount = 0;
    plugin.resetSyncTasks();

    const shouldSyncNotes = syncMode === "auto" || syncMode === "note";
    const shouldSyncConfigs = syncMode === "auto" || syncMode === "config";

    const activeTypes: SyncType[] = [];
    if (plugin.settings.syncEnabled && shouldSyncNotes) {
      activeTypes.push("note", "folder");
      if (!plugin.settings.cloudPreviewEnabled || plugin.settings.cloudPreviewTypeRestricted) {
        activeTypes.push("file");
      }
    }
    if (plugin.settings.configSyncEnabled && shouldSyncConfigs) {
      activeTypes.push("setting");
    }
    plugin.progressTracker.reset(activeTypes);
    plugin.syncPageStateMap.clear();
    plugin.totalFilesToDownload = 0;
    plugin.downloadedFilesCount = 0;
    plugin.totalChunksToDownload = 0;
    plugin.downloadedChunksCount = 0;
    plugin.totalChunksToUpload = 0;
    plugin.uploadedChunksCount = 0;
    plugin.pendingFileRenames = [];
    plugin.pendingNoteRenames = new Map();
    plugin.pendingDeleteNotePaths.clear();
    plugin.pendingDeleteFilePaths.clear();
    plugin.pendingDeleteFolderPaths.clear();
    plugin.pendingDeleteConfigPaths.clear();
    plugin.pendingNoteDeleteAcks.clear();
    plugin.pendingFileDeleteAcks.clear();
    plugin.pendingConfigDeleteAcks.clear();
    plugin.syncState.pendingNotePushPageIndex.clear();
    plugin.syncState.pendingFilePushPageIndex.clear();
    plugin.syncState.pendingConfigPushPageIndex.clear();

    let expectedCount = 0;
    if (plugin.settings.syncEnabled && shouldSyncNotes) {
      expectedCount += 2;
      if (!plugin.settings.cloudPreviewEnabled || plugin.settings.cloudPreviewTypeRestricted) {
        expectedCount += 1;
      }
    }
    if (plugin.settings.configSyncEnabled && shouldSyncConfigs) expectedCount += 1;
    plugin.expectedSyncCount = expectedCount;
    if (expectedCount === 0) {
      plugin.updateStatusBar("");
      plugin.syncState.activeSyncContext = null;
      return;
    }

    if (plugin.settings.isShowNotice && (plugin.settings.syncEnabled || plugin.settings.configSyncEnabled)) {
      showSyncNotice($("ui.status.starting"));
    }
    plugin.updateStatusBar($("ui.status.syncing"), 0, 1);

    const hashingLogId = `hashing-${context}`;
    if (plugin.settings.syncEnabled || plugin.settings.configSyncEnabled) {
      SyncLogManager.getInstance().addOrUpdateLog({
        id: hashingLogId,
        type: "info",
        action: `VaultScanning_${plugin.currentSyncType}`,
        status: "pending",
        progress: 0,
        message: plugin.currentSyncType === "full" ? "正在进行全量哈希计算..." : "正在进行增量哈希计算...",
      });
    }

    if (!(plugin.settings.syncEnabled && shouldSyncNotes)) {
      plugin.noteSyncEnd = true;
      plugin.fileSyncEnd = true;
      plugin.folderSyncEnd = true;
    } else if (plugin.settings.cloudPreviewEnabled && !plugin.settings.cloudPreviewTypeRestricted) {
      plugin.fileSyncEnd = true;
    }
    if (!(plugin.settings.configSyncEnabled && shouldSyncConfigs)) {
      plugin.configSyncEnd = true;
    }

    pendingScan = hashingLogId;
    const scanResult = await scanVaultForSync(plugin, {
      context,
      isLoadLastTime,
      deepScan,
      shouldSyncNotes,
      shouldSyncConfigs,
      hashingLogId,
    });
    if (scanResult.aborted || plugin.syncState.activeSyncContext !== context) return;
    pendingScan = undefined;

    const { noteData, fileData, configData, folderData } = scanResult;

    if (plugin.settings.syncEnabled || plugin.settings.configSyncEnabled) {
      SyncLogManager.getInstance().addOrUpdateLog({
        id: hashingLogId,
        type: "info",
        action: `VaultScanning_${plugin.currentSyncType}`,
        status: "success",
        progress: 100,
        message: `✅ ${plugin.currentSyncType === "full" ? "全量" : "增量"}扫描完成 | 笔记: ${noteData.notes.length} | 附件: ${fileData.files.length} | 配置: ${configData.configs.length} | 文件夹: ${folderData.folders.length}`,
      });
    }

    plugin.progressTracker.recordHashProgress(100);
    await sleep(0);

    plugin.isSyncRequesting = true;
    try {
      await handleRequestSend(plugin, syncMode, noteData, fileData, configData, folderData);
    } finally {
      plugin.isSyncRequesting = false;
    }

    const syncStartTime = Date.now();
    const progressCheckInterval = window.setInterval(() => {
      checkSyncCompletion(plugin, progressCheckInterval, syncStartTime, context);
    }, 100);
    plugin.syncState.progressCheckIntervalId = progressCheckInterval;
  } catch (error) {
    dump("Sync failed with error: " + (error instanceof Error ? error.message : String(error)));
    if (plugin.syncState.activeSyncContext === context) {
      plugin.syncState.activeSyncContext = null;
      const message = error instanceof Error && error.message === "DEEP_SCAN_LIMIT"
        ? $("ui.status.failed") + " · " + $("setting.sync.hash_limit") : $("ui.status.failed");
      // Replace an unfinished progress row. Never copy raw request errors into the log.
      SyncLogManager.getInstance().addOrUpdateLog({
        id: pendingScan ?? "failed-" + context, type: "info", action: "SyncFailed", status: "error", message,
      });
      plugin.updateStatusBar($("ui.status.failed") || "Sync Failed");
      window.setTimeout(() => plugin.updateStatusBar(""), 10000);
    } else {
      dump(`[SyncContext] Stale sync session (context=${context}) failed after being superseded; skip clobbering active state.`);
    }
  } finally {
    if (plugin.syncState.activeSyncContext === null) {
      plugin.isSyncing = false;
    }
  }
};
