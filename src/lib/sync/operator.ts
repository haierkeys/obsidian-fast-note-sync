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

export function isSyncStalled(plugin: FastSync, ownerContext: string | undefined, now = Date.now()): boolean {
  return getSyncRuntime(plugin).watchdog.isStalled(plugin, ownerContext, now);
}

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

export function settleAllBatchSendSessionsOnClose(plugin?: FastSync): void {
  const runtime = plugin ? getSyncRuntime(plugin) : getLatestSyncRuntime();
  runtime?.batchSessions.settleAllOnClose();
}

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

// ─── Sync entry commands / 同步入口命令 ─────────────────────────────────────────────────────

export const startupSync = (plugin: FastSync): void => {
  void handleSync(plugin, plugin.localStorageManager.getMetadata("isInitSync") as boolean);
};

export const startupFullSync = async (plugin: FastSync) => {
  void handleSync(plugin, false);
};

export const resetSettingSyncTime = async (plugin: FastSync, silent = false) => {
  plugin.localStorageManager.clearSyncTime();
  // 保留中断标记以防残缺文件上传，但立即清零重试计数以便重新触发恢复下载
  // Keep pending markers to prevent uploading truncated files, but reset attempt counts for immediate recovery
  resetDownloadCommitAttempts(plugin);
  if (!silent) {
    showSyncNotice($("setting.debug.clear_time_success"));
  }
};

export const rebuildAllHashes = async (plugin: FastSync) => {
  await plugin.fileHashManager.rebuildHashMap();
  await plugin.configHashManager.rebuildHashMap();
};

export const clearAllHashes = async (plugin: FastSync) => {
  plugin.fileHashManager.clearAll();
  plugin.configHashManager.clearAll();
};

// ─── Message dispatch table / 消息接收路由表 ────────────────────────────────────────────────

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
 * 统一处理分页控制消息
 * Handle paged-sync control messages uniformly across sync types.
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
 * 收到分享状态变更通知，全量刷新分享路径
 * Refresh shared paths on ShareSyncRefresh notification.
 */
function receiveShareSyncRefresh(_data: unknown, plugin: FastSync): void {
  dump("Receive ShareSyncRefresh, triggering share indicator sync");
  void plugin.shareIndicatorManager?.syncWithServer();
}

/**
 * 统一处理 SyncEnd 消息的装饰器
 * Decorator wrapping type-specific SyncEnd handlers with stats, guards, and hash commits.
 */
async function receiveSyncEndWrapper(
  data: unknown,
  plugin: FastSync,
  type: "note" | "file" | "config" | "folder",
): Promise<void> {
  const syncData = data as SyncEndData;
  dump(`Receive ${type} sync end (wrapper):`, syncData.context, syncData);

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
  const trackerType: SyncType = type === "config" ? "setting" : type;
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
    await receiveNoteSyncEnd(data, plugin);
    plugin.noteSyncEnd = true;
  } else if (type === "file") {
    await receiveFileSyncEnd(data, plugin);
    plugin.fileSyncEnd = true;
  } else if (type === "config") {
    await receiveConfigSyncEnd(data, plugin);
    plugin.configSyncEnd = true;
  } else if (type === "folder") {
    await receiveFolderSyncEnd(data, plugin);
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

// ─── Main sync orchestrator / 全量与增量同步主编排 ──────────────────────────────────────────

export const handleSync = async function (
  plugin: FastSync,
  isLoadLastTime: boolean = true,
  syncMode: SyncMode = "auto",
) {
  if (plugin.isSyncing) {
    dump("Sync already in progress, skipping");
    return;
  }
  plugin.isSyncing = true;

  await pruneStaleConflictBackups(plugin);
  plugin.syncState.newConflictedPathsThisRound.clear();

  let context = "";
  try {
    context = generateUUID();
    plugin.syncState.activeSyncContext = context;
    dump(`Sync context generated: ${context}`);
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

    const scanResult = await scanVaultForSync(plugin, {
      context,
      isLoadLastTime,
      shouldSyncNotes,
      shouldSyncConfigs,
      hashingLogId,
    });
    if (scanResult.aborted) return;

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
