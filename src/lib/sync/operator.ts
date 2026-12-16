import { prepareMirror } from "./mirror";
import { TFolder, TFile, normalizePath } from "obsidian";

import { receiveFileUpload, receiveFileSyncUpdate, receiveFileSyncDelete, receiveFileSyncMtime, receiveFileSyncChunkDownload, receiveFileSyncEnd, checkAndUploadAttachments, receiveFileSyncRename, receiveFileRenameAck, receiveFileUploadAck, receiveFileDeleteAck, isPluginUnloading, resetFileDownloadSessions, failStalledFileDownloadSessions } from "./operator_file";
import { hashContent, hashContentAsync, dump, dumpError, isPathExcluded, isFolderSyncPathExcluded, configIsPathExcluded, getConfigSyncCustomDirs, generateUUID, showSyncNotice, isLargeBinarySyncRisk, describeBinarySyncLimit, hashFileAsync, formatFileSize, yieldToMain, getPluginDir, sleep } from "../utils/helpers";
import { receiveConfigSyncModify, receiveConfigUpload, receiveConfigSyncMtime, receiveConfigSyncDelete, receiveConfigSyncEnd, configAllPaths, configShouldSyncFile, receiveConfigSyncClear, receiveConfigModifyAck, receiveConfigDeleteAck } from "./operator_config";
import { receiveNoteSyncModify, receiveNoteUpload, receiveNoteSyncMtime, receiveNoteSyncDelete, receiveNoteSyncEnd, receiveNoteSyncRename, receiveNoteModifyAck, receiveNoteRenameAck, receiveNoteDeleteAck } from "./operator_note";
import { SyncMode, SnapFile, SnapFolder, SyncEndData, PathHashFile, NoteSyncData, FileSyncData, ConfigSyncData, FolderSyncData } from "../utils/types";
import { receiveFolderSyncModify, receiveFolderSyncDelete, receiveFolderSyncRename, receiveFolderSyncEnd, receiveFolderModifyAck, receiveFolderRenameAck, receiveFolderDeleteAck } from "./operator_folder";
import { FileCloudPreview } from "../storage/file_cloud_preview";
import { SyncLogManager } from "./sync_log_manager";
import * as WSAction from "./websocket_action";
import type FastSync from "../../main";
import { $ } from "../../i18n/lang";
import { SyncType } from "./sync_progress_tracker";
import { ConfirmModal } from "../../views/confirm-modal";

// C9: 离线超墓碑期保护 — 默认与服务端 soft-delete-retention-time 默认值对应（90 天）
const OFFLINE_TOMBSTONE_GUARD_MS = 90 * 24 * 60 * 60 * 1000;

// 串行化离线守护弹窗队列，避免 note 与 file 并发 SyncEnd 时弹窗重叠
let offlineGuardPromptQueue: Promise<void> = Promise.resolve();

// 上一次扫描停滞下载会话的时间戳，节流避免每 100ms 重复遍历
let lastStallScanTime = 0;

function isOfflineTombstoneGuardDue(plugin: FastSync): boolean {
  const lastSuccess = Number(plugin.localStorageManager.getMetadata("lastSyncSuccessTime"));
  // 从无成功同步记录（首次使用）不触发 / Never synced successfully before (first use): do not trigger
  if (!lastSuccess) return false;
  return Date.now() - lastSuccess > OFFLINE_TOMBSTONE_GUARD_MS;
}

function confirmOfflineTombstoneUpload(plugin: FastSync, uploadCount: number): Promise<boolean> {
  return new Promise((resolve) => {
    new ConfirmModal(
      plugin.app,
      $("ui.offline_guard.title"),
      $("ui.offline_guard.message", { count: String(uploadCount) }),
      () => resolve(true),
      $("ui.offline_guard.confirm"),
      $("ui.button.cancel"),
      true,
      () => resolve(false)
    ).open();
  });
}

function confirmOfflineTombstoneUploadSerialized(plugin: FastSync, uploadCount: number): Promise<boolean> {
  const prev = offlineGuardPromptQueue;
  let release!: () => void;
  offlineGuardPromptQueue = new Promise<void>((resolve) => {
    release = resolve;
  });
  return prev.then(async () => {
    try {
      return await confirmOfflineTombstoneUpload(plugin, uploadCount);
    } finally {
      release();
    }
  });
}


// Quick sync uses the same baseline as automatic sync. The first run builds it.
export const startupSync = (plugin: FastSync) =>
  handleSync(plugin, plugin.localStorageManager.getMetadata("isInitSync") === true);
export const startupInventorySync = (plugin: FastSync) => handleSync(plugin, false);
export const startupFullSync = (plugin: FastSync) => handleSync(plugin, false, "auto", undefined, true);

export const resetSettingSyncTime = async (plugin: FastSync, silent = false) => {
  plugin.localStorageManager.clearSyncTime();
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

type ScannedHashMap = Map<string, { hash: string; mtime: number; size: number }>;

/**
 * 提交扫描期算出的哈希，并只移除本次已提交的条目。
 * scannedXxxHashes 是挂在 syncState 上的全局表，整表 clear 会连带清掉另一轮
 * 并发扫描刚算出、还没落盘的哈希，导致这些文件的哈希白算、下次同步继续重算。
 *
 * Commit hashes computed during the scan, removing only the entries just committed.
 * The scanned maps live on syncState (global), so clearing the whole map would also
 * discard hashes a concurrent scan just computed but not yet persisted.
 */
function commitScannedHashes(scanned: ScannedHashMap, commit: (m: ScannedHashMap) => void): void {
  if (scanned.size === 0) return;
  const committed: ScannedHashMap = new Map(scanned);
  commit(committed);
  for (const path of committed.keys()) {
    scanned.delete(path);
  }
}



/**
 * 检查同步是否完成
 */
export async function checkSyncCompletion(plugin: FastSync, intervalId?: number, syncStartTime?: number, ownerContext?: string) {
  // 非会话 ACK 不得完成或重置同步。 / Live-edit ACKs must not finish an inactive round.
  if (!plugin.syncState.activeSyncContext) {
    if (intervalId) window.clearInterval(intervalId);
    return;
  }
  // 会话归属守卫：本轮检测所属的 context 已被新会话取代，说明是旧会话的迟到定时器
  // （例如断线重连后旧会话的 BatchAck 超时才姗姗来迟），此时只清理自己的 interval，
  // 不再触碰任何共享同步状态，避免把新会话的进度/上下文误清掉
  // Ownership guard: if this check's context has been superseded by a newer sync
  // session (e.g. a stale timer from an old session after reconnect), only clean up
  // its own interval and leave shared sync state untouched to avoid clobbering the new session.
  if (ownerContext && plugin.syncState.activeSyncContext !== ownerContext) {
    if (intervalId) {
      window.clearInterval(intervalId);
      if (plugin.syncState.progressCheckIntervalId === intervalId) {
        plugin.syncState.progressCheckIntervalId = null;
      }
    }
    return;
  }
  // 定期清理长时间无分片进展的停滞下载会话（每 5s 检查一次，120s 无活动视为停滞）
  const now = Date.now();
  if (now - lastStallScanTime >= 5000) {
    lastStallScanTime = now;
    failStalledFileDownloadSessions(plugin, 120000);
  }

  // 活跃度看门狗（P0-6 / PR #280 / #284 / #285）：仅当连续 300s 没有任何同步进度/分片收发活动时
  // 才判定停滞超时，不再用固定 300s 总时长截断正常推进中的超大型首次同步
  const SYNC_STALL_TIMEOUT_MS = 300000;
  const lastActivity = Math.max(syncStartTime || 0, plugin.progressTracker.getLastActivityTime());
  if (now - lastActivity > SYNC_STALL_TIMEOUT_MS) {
    if (intervalId) {
      window.clearInterval(intervalId);
      if (plugin.syncState.progressCheckIntervalId === intervalId) {
        plugin.syncState.progressCheckIntervalId = null;
      }
    }
    dump(`Sync inactivity timeout after ${SYNC_STALL_TIMEOUT_MS}ms. Tasks: note=${JSON.stringify(plugin.noteSyncTasks)}, file=${JSON.stringify(plugin.fileSyncTasks)}, folder=${JSON.stringify(plugin.folderSyncTasks)}, config=${JSON.stringify(plugin.configSyncTasks)}`);
    plugin.syncState.activeSyncContext = null;
    plugin.isSyncing = false;
    plugin.isSyncRequesting = false;
    plugin.syncTypeCompleteCount = 0;
    resetFileDownloadSessions(plugin);
    settleAllBatchSendSessionsOnClose();
    plugin.concurrencyLimiter.clear();
    plugin.resetSyncTasks();
    plugin.syncPageStateMap.clear();
    plugin.totalFilesToDownload = 0;
    plugin.downloadedFilesCount = 0;
    plugin.totalChunksToDownload = 0;
    plugin.downloadedChunksCount = 0;
    plugin.totalChunksToUpload = 0;
    plugin.uploadedChunksCount = 0;
    plugin.progressTracker.forceComplete();
    // 超时总是未完成，不能因没有附件下载就显示成功。 / Timeout is never success.
    plugin.updateStatusBar($("ui.status.timeout_partial"));
    return;
  }

  const ws = plugin.websocket.ws;
  const bufferedAmount = ws && ws.readyState === WebSocket.OPEN ? ws.bufferedAmount : 0;

  // 模块进度的完成判定：使用新版基于 SyncPage 的 isTypeFullyDone 进行精确判断
  const noteSyncDone = plugin.progressTracker.isTypeFullyDone('note');
  const fileSyncDone = plugin.progressTracker.isTypeFullyDone('file');
  const configSyncDone = plugin.progressTracker.isTypeFullyDone('setting');
  const folderSyncDone = plugin.progressTracker.isTypeFullyDone('folder');

  const allSyncDone = (!plugin.settings.syncEnabled || (noteSyncDone && folderSyncDone && fileSyncDone)) &&
    (!plugin.settings.configSyncEnabled || configSyncDone);

  const allDownloadsComplete = plugin.fileDownloadSessions.size === 0;
  const bufferCleared = bufferedAmount === 0;

  // 计算整体权重进度
  const overallPercentage = plugin.progressTracker.getOverallPct();

  if (allSyncDone && allDownloadsComplete && bufferCleared && !plugin.isSyncRequesting) {
    if (intervalId) {
      window.clearInterval(intervalId);
      if (plugin.syncState.progressCheckIntervalId === intervalId) {
        plugin.syncState.progressCheckIntervalId = null;
      }
    }

    // 收集本轮同步的统计数据并生成小结日志
    // Collect stats of the current sync round and generate summary log
    const direction = plugin.syncState.direction;
    const syncType = plugin.syncState.currentSyncType;
    const noteStats = {
      upload: plugin.noteSyncTasks.needUpload,
      modify: plugin.noteSyncTasks.needModify + plugin.noteSyncTasks.needSyncMtime,
      delete: plugin.noteSyncTasks.needDelete
    };
    const fileStats = {
      upload: plugin.fileSyncTasks.needUpload,
      modify: plugin.fileSyncTasks.needModify + plugin.fileSyncTasks.needSyncMtime,
      delete: plugin.fileSyncTasks.needDelete
    };
    const configStats = {
      upload: plugin.configSyncTasks.needUpload,
      modify: plugin.configSyncTasks.needModify + plugin.configSyncTasks.needSyncMtime,
      delete: plugin.configSyncTasks.needDelete
    };

    let foldersDeleted = 0;
    if (direction) {
      const ctx = plugin.syncState.activeSyncContext;
      try {
        if (!plugin.syncState.mirror || plugin.syncState.offlineGuardSkippedThisRound || plugin.noteSyncTasks.failed || plugin.fileSyncTasks.failed || plugin.folderSyncTasks.failed)
          throw Error("Incomplete mirror transfer");
        const removed = await plugin.syncState.mirror.finish();
        if (plugin.syncState.activeSyncContext !== ctx) return;
        foldersDeleted = removed.folder;
        noteStats.delete = removed.note;
        fileStats.delete = removed.file;
      } catch (e) {
        if (plugin.syncState.activeSyncContext !== ctx) return;
        cancelSync(plugin, true);
        const reason = e instanceof Error ? e.message : String(e);
        SyncLogManager.getInstance().addLog("info", "MirrorFailed", reason, "error");
        showSyncNotice($("ui.status.failed") + " · " + reason, 10000);
        return;
      }
      for (const stats of [noteStats, fileStats]) {
        if (direction === "push") stats.modify = 0;
        else stats.upload = 0;
      }
    }
    const hasChanges = (foldersDeleted > 0 ||
      Object.values(noteStats).some(v => v > 0) ||
      Object.values(fileStats).some(v => v > 0) ||
      Object.values(configStats).some(v => v > 0)
    );

    // 汇总本轮写盘失败数：completed 仍然是"已处理数量"（成功+失败），驱动完成判定不变；
    // failed 是单独计数的失败子集，仅用于向用户如实展示"完成但有 N 项失败"，避免误报全部成功
    // Total write failures this round: completed still means "processed count" (success+failure)
    // and keeps driving completion detection unchanged; failed is a separate failure subset used
    // only to honestly surface "completed with N failures" instead of falsely reporting full success
    const totalFailed = plugin.noteSyncTasks.failed + plugin.fileSyncTasks.failed
      + plugin.configSyncTasks.failed + plugin.folderSyncTasks.failed;

    const summaryMessage = JSON.stringify({
      syncType, direction,
      hasChanges,
      foldersDeleted,
      note: noteStats,
      file: fileStats,
      config: configStats,
      failed: totalFailed
    });

    SyncLogManager.getInstance().addOrUpdateLog({
      id: `summary-${Date.now()}`,
      type: 'info',
      action: 'SyncSummary',
      status: 'success',
      message: summaryMessage,
      timestamp: Date.now()
    });

    // C9: 在 resetSyncTasks（会连带重置 offlineGuardSkippedThisRound 与 pendingSyncEndTimestamps）之前
    // 先取走本轮状态并按类型在 failed === 0 时推进延迟的 last*SyncTime（P0-6）
    const offlineGuardSkippedThisRound = plugin.syncState.offlineGuardSkippedThisRound;
    const pendingTs = plugin.syncState.pendingSyncEndTimestamps;
    const folderCleanSuccess = plugin.settings.syncEnabled && plugin.folderSyncTasks.failed === 0;

    if (pendingTs.note && plugin.noteSyncTasks.failed === 0 && pendingTs.note > Number(plugin.localStorageManager.getMetadata("lastNoteSyncTime"))) {
      plugin.localStorageManager.setMetadata("lastNoteSyncTime", pendingTs.note);
    }
    if (pendingTs.file && plugin.fileSyncTasks.failed === 0 && pendingTs.file > Number(plugin.localStorageManager.getMetadata("lastFileSyncTime"))) {
      plugin.localStorageManager.setMetadata("lastFileSyncTime", pendingTs.file);
    }
    if (pendingTs.folder && plugin.folderSyncTasks.failed === 0 && pendingTs.folder > Number(plugin.localStorageManager.getMetadata("lastFolderSyncTime"))) {
      plugin.localStorageManager.setMetadata("lastFolderSyncTime", pendingTs.folder);
    }
    if (pendingTs.setting && plugin.configSyncTasks.failed === 0 && pendingTs.setting > Number(plugin.localStorageManager.getMetadata("lastConfigSyncTime"))) {
      plugin.localStorageManager.setMetadata("lastConfigSyncTime", pendingTs.setting);
    }

    plugin.fileHashManager?.flush();
    plugin.configHashManager?.flush();
    plugin.folderSnapshotManager?.flush();
    if (!direction && folderCleanSuccess && plugin.folderSnapshotManager?.isReady()) {
      plugin.folderSnapshotManager.reconcileWithVault();
    }

    plugin.syncState.activeSyncContext = null; // 同步完成，清空活跃的上下文 / Sync completed, reset the active context
    plugin.isSyncing = false;
    plugin.isSyncRequesting = false;
    plugin.syncTypeCompleteCount = 0;
    plugin.resetSyncTasks();
    plugin.syncPageStateMap.clear(); // 同步完成，清空残留的页状态 / Sync completed, clear page state map
    plugin.totalFilesToDownload = 0;
    plugin.downloadedFilesCount = 0;
    plugin.totalChunksToDownload = 0;
    plugin.downloadedChunksCount = 0;
    plugin.totalChunksToUpload = 0;
    plugin.uploadedChunksCount = 0;

    plugin.progressTracker.forceComplete(totalFailed === 0);

    const completionText = totalFailed > 0
      ? $("ui.status.completed_with_failures", { count: String(totalFailed) })
      : $("ui.status.completed");
    if (plugin.settings.isShowNotice) {
      showSyncNotice(completionText);
    }
    plugin.updateStatusBar(completionText);

    // 同步成功完成后，如果在此次同步中捕获到了需要手动合并解决的新冲突，则在此时一并弹出冲突文件列表视图
    if (plugin.syncState.newConflictedPathsThisRound.size > 0) {
      plugin.syncState.newConflictedPathsThisRound.clear();
      void (async () => {
        const { ConflictListModal } = await import("../../views/conflict-list-modal");
        new ConflictListModal(plugin.app, plugin).open();
      })();
    }

    // 每次同步结束，均核实并更新一次状态栏冲突角标
    plugin.statusBarManager.updateConflictBadge();

    if (!direction && plugin.expectedSyncCount > 0 && !plugin.localStorageManager.getMetadata("isInitSync")) {
      plugin.localStorageManager.setMetadata("isInitSync", true);
    }

    if (!direction && !offlineGuardSkippedThisRound && totalFailed === 0) {
      plugin.localStorageManager.setMetadata("lastSyncSuccessTime", Date.now());
    }

    // 如果开启了云预览，在首次同步后检查所有附件在服务端的状态
    if (!direction && plugin.settings.cloudPreviewEnabled) {
      void checkAndUploadAttachments(plugin);
    }

    // 同步完成后刷新分享指示器状态
    // Refresh share indicator state after sync completion
    void plugin.shareIndicatorManager?.syncWithServer();
    // 补发同步期间的本地配置变更。 / Replay local config edits deferred during the round.
    if (!direction) void plugin.configManager.flushPendingChanges().catch(error => dumpError("Deferred config sync failed", error));

  } else {
    // --- 强制完成逻辑与 90% 补偿 ---
    let statusText = $("ui.status.syncing");
    if (bufferedAmount > 0) {
      const bufferMB = (bufferedAmount / 1024 / 1024).toFixed(2);
      statusText = `${$("ui.status.syncing")} (缓冲区: ${bufferMB}MB)`;
    }

    const detailText = plugin.progressTracker.getDetailText();
    const finalStatusText = detailText ? `${statusText} · ${detailText}` : statusText;

    plugin.updateStatusBar(finalStatusText, overallPercentage, 100);
  }
}
/**
 * 消息接收调度
 */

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
  [WSAction.FolderModifyAck, (data, plugin) => receiveFolderModifyAck(data as { lastTime?: number; path?: string }, plugin)],
  [WSAction.FolderRenameAck, (data, plugin) => receiveFolderRenameAck(data as { lastTime?: number; path?: string }, plugin)],
  [WSAction.FolderDeleteAck, (data, plugin) => receiveFolderDeleteAck(data as { lastTime?: number; path?: string }, plugin)],
  [WSAction.FolderSyncEnd, (data, plugin) => receiveSyncEndWrapper(data, plugin, "folder")],
  // --- 分批同步确认 BatchAck handlers ---
  // Each handler emits the event on the websocket bus so sendInBatches can unblock the await.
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
 */
async function handleSyncPage(data: unknown, plugin: FastSync, type: "note" | "file" | "setting" | "folder"): Promise<void> {
  const pageMsg = data as {
    pageIndex: number;
    pageSize: number;
    totalCount: number;
    isLast: boolean;
    context: string;
  };

  dump(`[PageSync] Received page info for ${type}, pageIndex: ${pageMsg.pageIndex}, totalCount: ${pageMsg.totalCount}, isLast: ${pageMsg.isLast}, context: ${pageMsg.context}`);

  // 通知进度追踪器
  plugin.progressTracker.recordPageProgress(type, pageMsg.pageIndex, pageMsg.totalCount, pageMsg.isLast);

  // 登记当前下载分页状态（按 type:pageIndex 键控，避免 W_down > 0 多页在途时互相覆盖）
  // Register page metadata keyed by type:pageIndex so pipelined pages do not overwrite each other
  plugin.syncPageStateMap.set(`${type}:${pageMsg.pageIndex}`, {
    pageIndex: pageMsg.pageIndex,
    pageSize: pageMsg.pageSize,
    totalCount: pageMsg.totalCount,
    isLast: pageMsg.isLast,
    completedCount: 0,
    context: pageMsg.context
  });

  if (pageMsg.totalCount === 0) {
    dump(`[PageSync] Page ${pageMsg.pageIndex} for ${type} is empty. Sending ACK immediately.`);
    // 如果是最后一页，无需发送确认 ACK (已由服务端主动销毁缓存)
    // If it's the last page, no need to send confirmation ACK (cache cleared by server)
    if (pageMsg.isLast) {
      dump(`[PageSync] Page ${pageMsg.pageIndex} for ${type} is the last page and empty. Skipping ACK.`);
    } else if (plugin.syncState.pipelineWindowDown > 0) {
      // 新旧路径选路点：协商下行窗口 W_down>0 时可能有多页在途，空页也要遵守 ack 水位线顺序，
      // 不能无条件立即发（可能因为前面的页还没完成而应暂缓）——交给 pages Map 水位线机制判定
      // Route selection point: with a negotiated download window W_down>0, multiple pages may be
      // in flight, so even an empty page must respect ack-watermark ordering (may need to hold
      // back if an earlier page isn't done yet) — defer to the pages-Map watermark mechanism
      plugin.progressTracker.tryAckEmptyPage(type, pageMsg.pageIndex);
    } else {
      // W_down==0（旧服务端未协商 / 回滚开关）：同一时刻只有一页在途，立即触发与现状完全一致
      // W_down==0 (pre-negotiation server / rollback switch): only one page is ever in flight at a
      // time, so firing immediately is exactly equivalent to the current behavior
      plugin.progressTracker.onPageComplete?.(type, pageMsg.pageIndex);
    }
    return;
  }
}

/**
 * 收到分享状态变更通知，全量刷新分享路径
 * Received share state change notification, full refresh share paths
 */
function receiveShareSyncRefresh(_data: unknown, plugin: FastSync): void {
  dump("Receive ShareSyncRefresh, triggering share indicator sync");
  void plugin.shareIndicatorManager?.syncWithServer();
}

/**
 * 统一处理 SyncEnd 消息的装饰器
 */
async function receiveSyncEndWrapper(data: unknown, plugin: FastSync, type: "note" | "file" | "config" | "folder") {
  const syncData = data as SyncEndData;
  dump(`Receive ${type} sync end (wrapper):`, syncData.context, syncData);

  if (syncData.context && plugin.syncState.activeSyncContext !== syncData.context) {
    dump(`[SyncContext] Discard stale ${type} SyncEnd (context=${syncData.context})`);
    return;
  }

  // SyncEnd 隐式全 ack（设计稿 §3.2）：核对 context 后结算本类型的在途上行批发送会话
  const batchAckEventByType: Record<"note" | "file" | "config" | "folder", string> = {
    note: "NoteSyncBatchAck",
    file: "FileSyncBatchAck",
    config: "SettingSyncBatchAck",
    folder: "FolderSyncBatchAck",
  };
  settleBatchSendSessionOnSyncEnd(batchAckEventByType[type], syncData.context);

  const trackerType: SyncType = type === "config" ? "setting" : type;

  // 1. 基础任务计数解析
  const tasks = type === "note" ? plugin.noteSyncTasks : type === "file" ? plugin.fileSyncTasks : type === "config" ? plugin.configSyncTasks : plugin.folderSyncTasks;
  tasks.needUpload = syncData.needUploadCount || 0;
  tasks.needModify = syncData.needModifyCount || 0;
  tasks.needSyncMtime = syncData.needSyncMtimeCount || 0;
  tasks.needDelete = syncData.needDeleteCount || 0;

  // C9: 离线超墓碑期保护 — 串行化弹窗确认；确认后复检 context 归属，取消则直接早退（不删除 pendingDelete、不清空 pendingModifies、不提交 scannedHashes、不推进 last*SyncTime）
  let offlineGuardSkipped = false;
  if (plugin.syncState.direction !== "pull" && (type === "note" || type === "file") && tasks.needUpload > 0 && isOfflineTombstoneGuardDue(plugin)) {
    const proceed = await confirmOfflineTombstoneUploadSerialized(plugin, tasks.needUpload);
    if (syncData.context && plugin.syncState.activeSyncContext !== syncData.context) {
      dump(`[SyncContext] ${type} SyncEnd superseded while waiting for offline guard prompt (context=${syncData.context})`);
      return;
    }
    if (!proceed) {
      offlineGuardSkipped = true;
    }
  }

  if (offlineGuardSkipped) {
    plugin.syncState.offlineGuardSkippedThisRound = true;
    tasks.needUpload = 0;
    tasks.needModify = 0;
    tasks.needSyncMtime = 0;
    tasks.needDelete = 0;
    plugin.progressTracker.setDownloadTotal(trackerType, 0, plugin.syncState.syncDownChunkNum);
    plugin.progressTracker.recordUploadComplete(trackerType, tasks.completed);
    if (type === "note") {
      plugin.noteSyncEnd = true;
    } else if (type === "file") {
      plugin.fileSyncEnd = true;
    }
    plugin.syncTypeCompleteCount++;
    dump(`[OfflineGuard] Skipped ${type} sync round by user cancellation; preserving pending queues and lastSyncTime`);
    return;
  }

  const trueTotal = tasks.needUpload + tasks.needModify + tasks.needSyncMtime + tasks.needDelete;
  plugin.progressTracker.setDownloadTotal(trackerType, trueTotal, plugin.syncState.syncDownChunkNum);
  plugin.progressTracker.recordUploadComplete(trackerType, tasks.completed);

  // A filtered round cannot commit the bidirectional checkpoint or clear unsent changes.
  if (plugin.syncState.direction) {
    if (type === "note") plugin.noteSyncEnd = true;
    else if (type === "file") plugin.fileSyncEnd = true;
    else if (type === "folder") plugin.folderSyncEnd = true;
    else plugin.configSyncEnd = true;
    plugin.syncTypeCompleteCount++;
  } else {
    // 2. SyncEnd 到达说明服务端已处理本轮删除，将 pendingDelete 路径从 hashManager/snapshotManager 移除；
    // 仅当 trueTotal === 0 时清理 pending*Modifies；trueTotal > 0 时保留 pending*Modifies 等待各自 ACK 提交，
    // 并将 syncData.lastTime 暂存至 pendingSyncEndTimestamps，待该类型全部无失败完成后再推进 last*SyncTime（P0-6）
    if (type === "note") {
      plugin.fileHashManager.removeFileHashes(plugin.pendingDeleteNotePaths);
      plugin.pendingDeleteNotePaths.clear();
      if (trueTotal === 0) {
        plugin.fileHashManager.setFileHashes(plugin.pendingNoteModifies, (path) => plugin.app.vault.getFileByPath(path)?.stat);
        plugin.pendingNoteModifies.clear();
        plugin.localStorageManager.clearPending('pendingNoteModifies');
      } else if (syncData.lastTime) {
        plugin.syncState.pendingSyncEndTimestamps.note = syncData.lastTime;
      }
      commitScannedHashes(plugin.scannedNoteHashes, (m) => plugin.fileHashManager.bulkSetFromScanned(m));
      plugin.fileHashManager.flush();
    } else if (type === "file") {
      plugin.fileHashManager.removeFileHashes(plugin.pendingDeleteFilePaths);
      plugin.pendingDeleteFilePaths.clear();
      if (trueTotal === 0) {
        plugin.fileHashManager.setFileHashes(plugin.pendingUploadHashes, (path) => plugin.app.vault.getFileByPath(path)?.stat);
        plugin.pendingUploadHashes.clear();
        plugin.localStorageManager.clearPending('pendingUploadHashes');
      } else if (syncData.lastTime) {
        plugin.syncState.pendingSyncEndTimestamps.file = syncData.lastTime;
      }
      commitScannedHashes(plugin.scannedFileHashes, (m) => plugin.fileHashManager.bulkSetFromScanned(m));
      plugin.fileHashManager.flush();
    } else if (type === "folder") {
      plugin.folderSnapshotManager.removeFolders(plugin.pendingDeleteFolderPaths);
      plugin.pendingDeleteFolderPaths.clear();
      if (trueTotal > 0 && syncData.lastTime) {
        plugin.syncState.pendingSyncEndTimestamps.folder = syncData.lastTime;
      }
      plugin.folderSnapshotManager.flush();
    } else if (type === "config") {
      if (plugin.configHashManager && plugin.configHashManager.isReady()) {
        plugin.configHashManager.removeFileHashes(plugin.pendingDeleteConfigPaths);
        if (trueTotal === 0) {
          await plugin.configHashManager.setFileHashes(plugin.pendingConfigModifies, async (path) => {
            const isVirtual = path.startsWith(plugin.localStorageManager.syncPathPrefix);
            if (isVirtual) return { mtime: Date.now(), size: plugin.localStorageManager.getItemValue(plugin.localStorageManager.pathToKey(path) || "")?.length || 0 };
            try {
              return await plugin.app.vault.adapter.stat(normalizePath(path));
            } catch {
              return null;
            }
          });
        }
      }
      plugin.pendingDeleteConfigPaths.clear();
      if (trueTotal === 0) {
        plugin.pendingConfigModifies.clear();
        plugin.localStorageManager.clearPending('pendingConfigModifies');
      } else if (syncData.lastTime) {
        plugin.syncState.pendingSyncEndTimestamps.setting = syncData.lastTime;
      }
      commitScannedHashes(plugin.scannedConfigHashes, (m) => plugin.configHashManager.bulkSetFromScanned(m));
      plugin.configHashManager.flush();
    }

    // 3. 调用原始 End 处理函数 (当 trueTotal === 0 时立即推进 last*SyncTime)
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

  }

  // 4. 针对已就绪的本模块，如果存在服务端待下载任务，且尚未发送过首拉，则立即触发首拉 Ack 信号
  const taskTotal = plugin.progressTracker.getTypeTaskTotal(trackerType);
  if (taskTotal > 0 && !plugin.progressTracker.isInitialAckSent(trackerType)) {
    dump(`[Sync] Triggering initial ACK for type: ${trackerType}, total tasks: ${taskTotal}`);
    plugin.progressTracker.setInitialAckSent(trackerType, true);
    plugin.sendSyncPageAck(trackerType, -1);
  } else {
    dump(`[Sync] Skipping initial ACK for type: ${trackerType} because total tasks is 0 or initial ACK already sent`);
  }
}

/**
 * 统一分发子任务消息
 */



/**
 * 启动全量/增量同步
 */
export const handleSync = async function (plugin: FastSync, isLoadLastTime: boolean = true, syncMode: SyncMode = "auto", direction?: "pull" | "push", deepScan = false) {
  if ((!direction && plugin.websocket?.oneWayPending) || plugin.isSyncing) {
    dump("Sync already in progress, skipping");
    return;
  }
  plugin.isSyncing = true;

  // Directional deltas compare live inventories, never the two-way sync watermark.
  const incrementalMirror = !!direction && isLoadLastTime;
  if (direction) {
    isLoadLastTime = false;
    syncMode = "note";
  }

  // 同步开始前，仅清理已无对应未解决冲突的残留 conflict-notes 备份文件，保留仍在 conflictedPaths 中的 .base.md/.remote.md/.meta.json
  // Before sync: prune only orphaned conflict-notes backups while preserving active unresolved conflict backups
  const adapter = plugin.app.vault.adapter;
  const conflictDir = `${getPluginDir(plugin)}/conflict-notes`;
  const activeConflictPrefixes = new Set<string>();
  for (const conflictPath of plugin.syncState.conflictedPaths) {
    const normalizedConflict = normalizePath(conflictPath);
    const safeName = (normalizedConflict.split("/").pop() || "note").replace(/[\\/:*?"<>|]/g, "_");
    activeConflictPrefixes.add(`${safeName}_${hashContent(normalizedConflict)}.`);
  }
  try {
    if (!direction && await adapter.exists(conflictDir)) {
      const files = await adapter.list(conflictDir);
      const deletePromises: Promise<void>[] = [];
      if (files && files.files) {
        for (const f of files.files) {
          const fileName = f.split("/").pop() || "";
          const belongsToActiveConflict = Array.from(activeConflictPrefixes).some(prefix => fileName.startsWith(prefix));
          if (!belongsToActiveConflict) {
            deletePromises.push(adapter.remove(f));
          }
        }
      }
      await Promise.all(deletePromises);
    }
  } catch (e) {
    dump("Failed to clear orphaned conflict-notes files:", e);
  }

  // 仅清空本轮捕获的局部新冲突集合，防止上一轮残留的冲突引起本轮再次多余弹出冲突列表。
  // 我们不再清空全局和持久化的 conflictedPaths 集合，这样在未解决冲突前，角标和状态栏均会一直保留它。
  plugin.syncState.newConflictedPathsThisRound.clear();
  // 提到 try 外部，使 catch/finally 也能引用本次会话的 context 做归属判断
  // Hoisted outside try so catch/finally can reference this session's context for ownership checks
  let context = "";
  try {
    context = direction ? `mirror-v1-${direction}:${incrementalMirror ? "delta:" : ""}${generateUUID()}` : generateUUID();
    plugin.syncState.activeSyncContext = context; // 记录活跃的同步上下文 / Record the active sync context
    plugin.syncState.direction = direction;
    dump(`Sync context generated: ${context}`);
    if (direction && (!plugin.websocket.isAuth || !plugin.menuManager.ribbonIconStatus ||
        !plugin.settings.syncEnabled || (direction === "push" && plugin.settings.readonlySyncEnabled))) {
      plugin.syncState.activeSyncContext = null;
      showSyncNotice($("ui.tools.unavailable"));
      return;
    }
    if (!plugin.menuManager.ribbonIconStatus) {
      if (plugin.websocket.isRegister === false) {
        plugin.syncState.activeSyncContext = null;
        showSyncNotice($("ui.menu.disable_sync_desc"));
        return;
      }
      // WebSocket 处于断开/退避状态，立即触发重连，连接成功后自动执行同步
      // WebSocket is disconnected/in backoff, trigger immediate reconnect and auto-sync on connect
      plugin.syncState.pendingSyncType = isLoadLastTime ? 'quick' : deepScan ? 'full' : 'inventory';
      plugin.websocket.triggerReconnect();
      showSyncNotice($("ui.menu.reconnecting"));
      plugin.syncState.activeSyncContext = null; // 早期退出，清空上下文 / Early return, reset the context
      return;
    }

    if (plugin.settings.readonlySyncEnabled) {
      dump("Read-only mode: Proceeding with state gathering for remote-to-local sync.");
    }

    plugin.currentSyncType = isLoadLastTime || incrementalMirror ? 'incremental' : 'full';
    plugin.syncTypeCompleteCount = 0;
    plugin.resetSyncTasks();

    const shouldSyncNotes = syncMode === "auto" || syncMode === "note";
    const shouldSyncConfigs = syncMode === "auto" || syncMode === "config";

    const activeTypes: SyncType[] = [];
    if (plugin.settings.syncEnabled && shouldSyncNotes) {
      activeTypes.push('note', 'folder');
      if (!plugin.settings.cloudPreviewEnabled || plugin.settings.cloudPreviewTypeRestricted) {
        activeTypes.push('file');
      }
    }
    if (plugin.settings.configSyncEnabled && shouldSyncConfigs) {
      activeTypes.push('setting');
    }
    plugin.progressTracker.reset(activeTypes);
    plugin.syncPageStateMap.clear(); // 开始新一轮同步，清空上一轮的页状态残留，防 Context 错乱 / Start new sync, clear stale page states
    plugin.totalFilesToDownload = 0;
    plugin.downloadedFilesCount = 0;
    plugin.totalChunksToDownload = 0;
    plugin.downloadedChunksCount = 0;
    plugin.totalChunksToUpload = 0;
    plugin.uploadedChunksCount = 0;
    // 清空上一次连接的未完成 rename 队列，由 hashManager 旧路径进 delFiles 自然处理
    // Clear pending renames from previous connection; old paths in hashManager will naturally go into delFiles
    plugin.pendingFileRenames = []
    // 清空上一次连接的未完成笔记 rename 队列，由 hashManager 旧路径进 delNotes 自然处理
    // Clear pending note renames from previous connection; old paths in hashManager will naturally go into delNotes
    plugin.pendingNoteRenames = new Map()
    // 清空 pending 删除路径集合，避免旧 of pending 条目干扰本次同步
    // Clear pending delete path sets to avoid stale entries interfering with this sync
    plugin.pendingDeleteNotePaths.clear()
    plugin.pendingDeleteFilePaths.clear()
    plugin.pendingDeleteFolderPaths.clear()
    plugin.pendingDeleteConfigPaths.clear()
    // 重连时清空 pending Ack 集合；路径保留在 hashManager，将自然进入 delNotes
    // On reconnect clear pending Ack sets; paths remain in hashManager and flow into delNotes naturally
    plugin.pendingNoteDeleteAcks.clear()
    plugin.pendingFileDeleteAcks.clear()
    plugin.pendingConfigDeleteAcks.clear()
    // 清空上一轮 NeedPush→Ack 页归属查找表（C3，见 sync_state.ts 注释），避免残留条目误归账到新一轮的页
    // Clear the previous round's NeedPush->Ack page-attribution lookup maps (C3, see sync_state.ts
    // comment), preventing stale entries from misattributing completions in the new round
    plugin.syncState.pendingNotePushPageIndex.clear()
    plugin.syncState.pendingFilePushPageIndex.clear()
    plugin.syncState.pendingConfigPushPageIndex.clear()
    // 注意：不清空 pendingConfigModifies，与 pendingNoteModifies 对齐——
    // 该集合记录扫描期间用户本地新改动的配置路径，需保留到扫描阶段用于跳过判断，
    // 由 receiveSyncEndWrapper (config SyncEnd) 或 cancelSync 负责清空
    // Note: do NOT clear pendingConfigModifies here, mirroring pendingNoteModifies —
    // it tracks configs locally modified since last scan and must survive into the
    // scan filter below; cleared by receiveSyncEndWrapper (config SyncEnd) or cancelSync

    let expectedCount = 0;
    if (plugin.settings.syncEnabled && shouldSyncNotes) {
      expectedCount += 1; // NoteSync
      expectedCount += 1; // FolderSync
      if (!plugin.settings.cloudPreviewEnabled || plugin.settings.cloudPreviewTypeRestricted) {
        expectedCount += 1; // FileSync
      }
    }
    if (plugin.settings.configSyncEnabled && shouldSyncConfigs) expectedCount += 1;
    plugin.expectedSyncCount = expectedCount;
    if (expectedCount === 0) {
      plugin.updateStatusBar("");
      plugin.syncState.activeSyncContext = null; // 无同步任务，清空上下文 / No tasks, reset the context
      return;
    }

    if (plugin.settings.isShowNotice && (plugin.settings.syncEnabled || plugin.settings.configSyncEnabled)) {
      showSyncNotice($("ui.status.starting"));
    }
    plugin.updateStatusBar($("ui.status.syncing"), 0, 1);

    const syncNotesActive = plugin.settings.syncEnabled && shouldSyncNotes;
    const syncConfigsActive = plugin.settings.configSyncEnabled && shouldSyncConfigs;
    const vaultList = syncNotesActive ? plugin.app.vault.getAllLoadedFiles() : [];
    const configDirs = [plugin.app.vault.configDir, ...getConfigSyncCustomDirs(plugin)];
    let configPaths: string[] = [];
    let configScanFailed = false;
    if (syncConfigsActive) {
      try {
        configPaths = await configAllPaths(configDirs, plugin);
      } catch (e) {
        // P0-2: 配置目录扫描异常仅隔离失败配置同步（跳过 delConfigs/missingConfigs/SettingSync），不中断笔记/附件/文件夹同步
        configScanFailed = true;
        dumpError("[FastSync] Config scan failed, isolating failure to config sync only:", e);
        SyncLogManager.getInstance().addLog('info', 'ConfigScan', e instanceof Error ? e.message : String(e), 'error');
        plugin.configSyncTasks.failed++;
        plugin.configSyncEnd = true;
        plugin.progressTracker.setDownloadTotal('setting', 0, plugin.syncState.syncDownChunkNum);
        plugin.progressTracker.recordUploadComplete('setting', 0);
      }
    }

    const willTrackVaultFiles = syncNotesActive && ((!direction && plugin.settings.offlineDeleteSyncEnabled) || isLoadLastTime);
    const trackedPathsTotal = willTrackVaultFiles ? plugin.fileHashManager.getAllPaths().length : 0;
    const trackedFolderPathsTotal = willTrackVaultFiles && plugin.folderSnapshotManager?.isReady()
      ? plugin.folderSnapshotManager.getAllPaths().length : 0;
    const willTrackConfig = syncConfigsActive && !configScanFailed &&
      (plugin.settings.offlineDeleteSyncEnabled || isLoadLastTime) &&
      !!plugin.configHashManager?.isReady();
    const trackedConfigPathsTotal = willTrackConfig ? plugin.configHashManager.getAllPaths().length : 0;
    const searchTasks: Array<{ id: string; total: number }> = [];
    if (syncNotesActive) searchTasks.push({ id: 'vault', total: vaultList.length });
    if (trackedPathsTotal + trackedFolderPathsTotal > 0) searchTasks.push({ id: 'tracked', total: trackedPathsTotal + trackedFolderPathsTotal });
    if (syncConfigsActive && !configScanFailed) searchTasks.push({ id: 'config', total: configPaths.length });
    if (trackedConfigPathsTotal > 0) searchTasks.push({ id: 'configTracked', total: trackedConfigPathsTotal });
    plugin.progressTracker.beginSearch(searchTasks);

    // --- 新增：初始化哈希扫描日志 ---
    const hashingLogId = `hashing-${context}`;
    if (plugin.settings.syncEnabled || plugin.settings.configSyncEnabled) {
      SyncLogManager.getInstance().addOrUpdateLog({
        id: hashingLogId,
        type: 'info',
        action: `VaultScanning_${plugin.currentSyncType}`,
        status: 'pending',
        progress: 0,
        message: plugin.currentSyncType === 'full' ? '正在检查全部文件…' : '正在检查文件变化…'
      });
    }

    const notes: SnapFile[] = [], files: SnapFile[] = [], configs: SnapFile[] = [], folders: SnapFolder[] = [];
    const delNotes: PathHashFile[] = [], delFiles: PathHashFile[] = [], delConfigs: PathHashFile[] = [], delFolders: PathHashFile[] = [];
    const missingNotes: PathHashFile[] = [], missingFiles: PathHashFile[] = [], missingConfigs: PathHashFile[] = [], missingFolders: PathHashFile[] = [];

    // 预先标记未参与本次同步的模块为已结束，避免 checkSyncCompletion 永远等待它们
    // Pre-mark modules not participating in this sync as ended to prevent checkSyncCompletion from waiting forever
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

    if (syncNotesActive) {
      const list = vaultList;
      let processedCount = 0;
      const totalFiles = list.length;

      // --- PERF: Limit hash computations per sync cycle ---
      // Prevents V8 heap exhaustion on first full scan of large vaults.
      const MAX_HASH_PER_CYCLE = isLoadLastTime && !direction && plugin.settings.hashSyncLimitEnabled !== false ? (plugin.settings.hashSyncLimit ?? 20000) : Infinity;
      let hashComputeCount = 0;

      // --- PERF: bounded concurrency for cache-miss hash computation ---
      // 哈希缓存未命中的文件原先完全串行 read+hash，大库首次/全量扫描时很慢；
      // 改为有限并发（6 路）：结果 push 顺序对 notes/files 数组无影响（下游按 path 分批处理），
      // hashComputeCount 的自增仍在主循环同步完成，MAX_HASH_PER_CYCLE 预算不受并发影响。
      // Cache-miss read+hash used to run fully serially, which is slow on large vaults' first/full
      // scan; switched to bounded concurrency (6-way). Result push order doesn't matter (downstream
      // batches by path). hashComputeCount is still incremented synchronously in the main loop, so
      // the MAX_HASH_PER_CYCLE budget is unaffected by concurrency.
      const MAX_CONCURRENT_HASH = 6;
      const hashInFlight = new Set<Promise<void>>();
      const scheduleHashTask = async (task: () => Promise<void>) => {
        let p: Promise<void>;
        p = task().finally(() => hashInFlight.delete(p));
        hashInFlight.add(p);
        if (hashInFlight.size >= MAX_CONCURRENT_HASH) {
          await Promise.race(hashInFlight);
        }
      };

      for (const file of list) {
        if (++processedCount % 20 === 0) {
          await yieldToMain();
          if (isPluginUnloading) {
            plugin.syncState.activeSyncContext = null;
            return;
          }
          // 本轮扫描已被新一轮同步取代（如手机切后台重连），立即退出，避免两轮扫描并发重复哈希
          // This scan has been superseded by a newer sync (e.g. mobile background reconnect);
          // bail out immediately so two scans never run concurrently
          if (plugin.syncState.activeSyncContext !== context) {
            dump(`[SyncContext] Scan (context=${context}) superseded, aborting vault scan.`);
            return;
          }
          plugin.progressTracker.recordSearchProgress('vault', processedCount);
          if (processedCount % 100 === 0) {
            SyncLogManager.getInstance().addOrUpdateLog({
              id: hashingLogId,
              type: 'info',
              action: `VaultScanning_${plugin.currentSyncType}`,
              status: 'pending',
              progress: plugin.progressTracker.getSearchPct(),
              message: `${plugin.currentSyncType === 'full' ? '正在全量扫描' : '正在增量扫描'}... (${processedCount}/${totalFiles})`
            });
          }
        }

        try {
          if (file instanceof TFolder) {
            if (file.path === "/") continue;
            if (isFolderSyncPathExcluded(file.path, plugin)) continue;
            let mtime = plugin.folderSnapshotManager.getMtime(file.path) || Date.now();
            if (isLoadLastTime && mtime < Number(plugin.localStorageManager.getMetadata("lastFolderSyncTime")) && plugin.folderSnapshotManager.getMtime(file.path) !== undefined) continue;
            folders.push({
              path: file.path,
              pathHash: hashContent(file.path),
            });
            continue;
          }

          if (file instanceof TFile) {
            if (isPathExcluded(file.path, plugin)) continue;
            if (file.extension === "md") {
              // Issue #276: 处于未解决冲突状态的笔记不得在同步扫描期强制推送，防止覆盖其他设备
              if (!direction && plugin.syncState.conflictedPaths.has(file.path)) continue;

              const cachedNoteHash = deepScan || (direction && !incrementalMirror) ? null : plugin.fileHashManager.getValidHash(file.path, file.stat.mtime, file.stat.size);
              // P0-1: 增量跳过要求本地有效缓存哈希与云端同步基准表（syncHashMap）一致
              if (isLoadLastTime
                && file.stat.mtime < Number(plugin.localStorageManager.getMetadata("lastNoteSyncTime"))
                && cachedNoteHash !== null
                && cachedNoteHash === plugin.fileHashManager.getPathHash(file.path)
                && !plugin.pendingNoteModifies.has(file.path)) continue;

              // Skip excessively large .md files (>noteSyncLimit MB)
              const noteLimit = (plugin.settings.noteSyncLimit ?? 20) * 1024 * 1024;
              if (file.stat.size > noteLimit) continue;

              if (cachedNoteHash !== null) {
                const baseHash = plugin.fileHashManager.getPathHash(file.path);
                notes.push({
                  path: file.path,
                  pathHash: hashContent(file.path),
                  contentHash: cachedNoteHash,
                  mtime: file.stat.mtime,
                  ctime: file.stat.ctime,
                  size: file.stat.size,
                  ...(baseHash !== null ? { baseHash } : { baseHashMissing: true }),
                });
              } else {
                if (hashComputeCount >= MAX_HASH_PER_CYCLE) continue;
                hashComputeCount++;
                const notePath = file.path, noteMtime = file.stat.mtime, noteCtime = file.stat.ctime, noteSize = file.stat.size;
                await scheduleHashTask(async () => {
                  let timeoutId: number | null = null;
                  try {
                    // PR #281 / P2-8: 将 vault.read 与 hashContentAsync 一并纳入超时竞速，并在 finally 释放定时器
                    const contentHash = await Promise.race([
                      (async () => {
                        const content = await plugin.app.vault.read(file);
                        return await hashContentAsync(content);
                      })(),
                      new Promise<never>((_, reject) => {
                        timeoutId = window.setTimeout(() => reject(new Error("Hash timeout")), 15000);
                      })
                    ]);
                    plugin.scannedNoteHashes.set(notePath, { hash: contentHash, mtime: noteMtime, size: noteSize });
                    const baseHash = plugin.fileHashManager.getPathHash(notePath);
                    notes.push({
                      path: notePath,
                      pathHash: hashContent(notePath),
                      contentHash: contentHash,
                      mtime: noteMtime,
                      ctime: noteCtime,
                      size: noteSize,
                      ...(baseHash !== null ? { baseHash } : { baseHashMissing: true }),
                    });
                  } catch {
                    // 哈希失败或超时，跳过该文件，不计入本轮同步 / Skip file on hash failure or timeout
                  } finally {
                    if (timeoutId !== null) window.clearTimeout(timeoutId);
                  }
                });
              }
            } else {
              if (isLargeBinarySyncRisk(file.stat.size, plugin)) continue;
              const attachmentLimit = (plugin.settings.attachmentSyncLimit ?? 50) * 1024 * 1024;
              if (file.stat.size > attachmentLimit) continue;
              const skipSync = plugin.settings.cloudPreviewEnabled && (!plugin.settings.cloudPreviewTypeRestricted || FileCloudPreview.isRestrictedType("." + file.extension));
              if (skipSync) continue;

              const cachedFileHash = deepScan || (direction && !incrementalMirror) ? null : plugin.fileHashManager.getValidHash(file.path, file.stat.mtime, file.stat.size);
              // P0-1: 增量跳过要求本地有效缓存哈希与云端同步基准表（syncHashMap）一致
              if (isLoadLastTime
                && file.stat.mtime < Number(plugin.localStorageManager.getMetadata("lastFileSyncTime"))
                && cachedFileHash !== null
                && cachedFileHash === plugin.fileHashManager.getPathHash(file.path)
                && !plugin.pendingUploadHashes.has(file.path)) continue;

              if (cachedFileHash !== null) {
                const baseHash = plugin.fileHashManager.getPathHash(file.path);
                files.push({
                  path: file.path,
                  pathHash: hashContent(file.path),
                  contentHash: cachedFileHash,
                  mtime: file.stat.mtime,
                  ctime: file.stat.ctime,
                  size: file.stat.size,
                  ...(baseHash !== null ? { baseHash } : { baseHashMissing: true }),
                });
              } else {
                if (hashComputeCount >= MAX_HASH_PER_CYCLE) continue;
                hashComputeCount++;
                const attPath = file.path, attMtime = file.stat.mtime, attCtime = file.stat.ctime, attSize = file.stat.size;
                await scheduleHashTask(async () => {
                  let timeoutId: number | null = null;
                  try {
                    const contentHash = await Promise.race([
                      hashFileAsync(plugin.app, attPath),
                      new Promise<never>((_, reject) => {
                        timeoutId = window.setTimeout(() => reject(new Error("Hash timeout")), 15000);
                      })
                    ]);
                    plugin.scannedFileHashes.set(attPath, { hash: contentHash, mtime: attMtime, size: attSize });
                    const baseHash = plugin.fileHashManager.getPathHash(attPath);
                    files.push({
                      path: attPath,
                      pathHash: hashContent(attPath),
                      contentHash: contentHash,
                      mtime: attMtime,
                      ctime: attCtime,
                      size: attSize,
                      ...(baseHash !== null ? { baseHash } : { baseHashMissing: true }),
                    });
                  } catch {
                    // 哈希失败或超时，跳过该文件，不计入本轮同步 / Skip file on hash failure or timeout
                  } finally {
                    if (timeoutId !== null) window.clearTimeout(timeoutId);
                  }
                });
              }
            }
          }
        } catch {
          continue;
        }
      }

      // 等待所有并发哈希任务收尾，确保后续的落盘/统计基于完整结果
      // Drain remaining in-flight concurrent hash tasks before persisting/reporting stats
      if (hashInFlight.size > 0) {
        await Promise.all(Array.from(hashInFlight));
      }

      // Persist any newly computed hashes (breaks the Catch-22)
      commitScannedHashes(plugin.scannedNoteHashes, (m) => plugin.fileHashManager.bulkSetFromScanned(m));
      commitScannedHashes(plugin.scannedFileHashes, (m) => plugin.fileHashManager.bulkSetFromScanned(m));
      plugin.progressTracker.recordSearchProgress('vault', totalFiles);
      dump(`[ScanPerf] Scan done: ${hashComputeCount}/${MAX_HASH_PER_CYCLE} hashes computed, notes=${notes.length}, files=${files.length}, folders=${folders.length}`);

      // 检测被删除的文件 (对比哈希表和本地 Vault)
      let trackedProcessed = 0;
      if (!direction && plugin.settings.offlineDeleteSyncEnabled) {
        const trackedPaths = plugin.fileHashManager.getAllPaths();
        const localPathsSet = new Set(list.map(f => f.path)); // 优化：使用 Set 提高查找效率
        let delCount = 0;
        for (const path of trackedPaths) {
          delCount++;
          trackedProcessed++;
          if (delCount % 100 === 0) {
            await yieldToMain();
            plugin.progressTracker.recordSearchProgress('tracked', trackedProcessed);
          }
          if (isPathExcluded(path, plugin)) continue;
          if (!localPathsSet.has(path)) {
            const item = { path: path, pathHash: hashContent(path) };
            if (path.endsWith(".md")) {
              delNotes.push(item);
            } else {
              delFiles.push(item);
            }
          }
        }

        // 检测被删除的文件夹
        if (plugin.folderSnapshotManager && plugin.folderSnapshotManager.isReady()) {
          const trackedFolderPaths = plugin.folderSnapshotManager.getAllPaths();
          const localFolderPathsSet = new Set(list.filter(f => f instanceof TFolder).map(f => f.path));
          let folderCount = 0;
          for (const path of trackedFolderPaths) {
            folderCount++;
            trackedProcessed++;
            if (folderCount % 100 === 0) {
              await yieldToMain();
              plugin.progressTracker.recordSearchProgress('tracked', trackedProcessed);
            }
            if (isFolderSyncPathExcluded(path, plugin)) continue;
            if (!localFolderPathsSet.has(path)) {
              delFolders.push({ path: path, pathHash: hashContent(path) });
            }
          }
        }
      } else if (isLoadLastTime) {
        // 增量同步且未开启离线删除同步：检测缺失的文件（哈希表中有但本地不存在）
        const trackedPaths = plugin.fileHashManager.getAllPaths();
        const localPathsSet = new Set(list.map(f => f.path));
        let missingCount = 0;
        for (const path of trackedPaths) {
          missingCount++;
          trackedProcessed++;
          if (missingCount % 100 === 0) {
            await yieldToMain();
            plugin.progressTracker.recordSearchProgress('tracked', trackedProcessed);
          }
          if (isPathExcluded(path, plugin)) continue;
          if (!localPathsSet.has(path)) {
            const item = { path: path, pathHash: hashContent(path) };
            if (path.endsWith(".md")) {
              missingNotes.push(item);
            } else {
              missingFiles.push(item);
            }
          }
        }

        // 检测缺失的文件夹
        if (plugin.folderSnapshotManager && plugin.folderSnapshotManager.isReady()) {
          const trackedFolderPaths = plugin.folderSnapshotManager.getAllPaths();
          const localFolderPathsSet = new Set(list.filter(f => f instanceof TFolder).map(f => f.path));
          let folderCount = 0;
          for (const path of trackedFolderPaths) {
            folderCount++;
            trackedProcessed++;
            if (folderCount % 100 === 0) {
              await yieldToMain();
              plugin.progressTracker.recordSearchProgress('tracked', trackedProcessed);
            }
            if (isFolderSyncPathExcluded(path, plugin)) continue;
            if (!localFolderPathsSet.has(path)) {
              missingFolders.push({ path: path, pathHash: hashContent(path) });
            }
          }
        }
      }
      if (trackedProcessed > 0) plugin.progressTracker.recordSearchProgress('tracked', trackedProcessed);
    }

    let configCount = 0;
    const totalConfigs = configPaths.length;

    for (const path of configPaths) {
      if (++configCount % 20 === 0) {
        await sleep(0);
        if (isPluginUnloading) {
          plugin.syncState.activeSyncContext = null;
          return;
        }
        if (plugin.syncState.activeSyncContext !== context) {
          dump(`[SyncContext] Scan (context=${context}) superseded, aborting config scan.`);
          return;
        }
        plugin.progressTracker.recordSearchProgress('config', configCount);
        SyncLogManager.getInstance().addOrUpdateLog({
          id: hashingLogId,
          type: 'info',
          action: `VaultScanning_${plugin.currentSyncType}`,
          status: 'pending',
          progress: plugin.progressTracker.getSearchPct(),
          message: `${plugin.currentSyncType === 'full' ? '正在全量扫描配置' : '正在增量扫描配置'}... (${configCount}/${totalConfigs})`
        });
      }

      try {
        if (configIsPathExcluded(path, plugin)) continue;
        const fullPath = normalizePath(path);
        const stat = await plugin.app.vault.adapter.stat(fullPath);
        if (!stat) continue;
        if (isLargeBinarySyncRisk(stat.size, plugin)) {
          dump(`Skip scanning large config file (${describeBinarySyncLimit(plugin)} limit): ${path}`, stat.size);
          continue;
        }
        if (isLoadLastTime
          && stat.mtime < Number(plugin.localStorageManager.getMetadata("lastConfigSyncTime"))
          && plugin.configHashManager.getValidHash(path, stat.mtime, stat.size) !== null
          && !plugin.pendingConfigModifies.has(path)) continue;

        if (stat.size > 2 * 1024 * 1024) {
          SyncLogManager.getInstance().addOrUpdateLog({
            id: hashingLogId,
            type: 'info',
            action: `VaultScanning_${plugin.currentSyncType}`,
            message: `正在检查设置文件: ${path.split('/').pop()} (${formatFileSize(stat.size)})`
          });
        }

        let contentHash = deepScan ? null : plugin.configHashManager.getValidHash(path, stat.mtime, stat.size);
        if (contentHash === null) {
          try {
            contentHash = await hashFileAsync(plugin.app, path);
            plugin.scannedConfigHashes.set(path, { hash: contentHash, mtime: stat.mtime, size: stat.size });
          } catch (e) {
            console.warn(`[FastNoteSync] 哈希配置失败，跳过: ${path}`, e);
            continue;
          }
        } else {
          dump(`[HashConfig] [Cache] path=${path} size=${formatFileSize(stat.size)} hash=${contentHash}`);
        }

        configs.push({
          path: path,
          pathHash: hashContent(path),
          contentHash: contentHash,
          mtime: stat.mtime,
          ctime: stat.ctime,
          size: stat.size
        });
      } catch (e) {
        const errorMsg = e instanceof Error ? e.message : String(e);
        console.warn(`[FastNoteSync] 跳过异常配置文件 ${path}: ${errorMsg}`);
        dump(`Error processing config file ${path}:`, e);
      }
    }
    if (syncConfigsActive && !configScanFailed) plugin.progressTracker.recordSearchProgress('config', totalConfigs);

    // 加入 LocalStorage 同步项
    const storageConfigs = plugin.settings.configSyncEnabled && shouldSyncConfigs && !configScanFailed
      ? await plugin.localStorageManager.getStorageConfigs()
      : [];
    for (const sc of storageConfigs) {
      if (configIsPathExcluded(sc.path, plugin)) continue;
      configs.push(sc);
    }

    // 检测被删除/缺失的配置文件（P0-2: 过滤未启用的虚拟键及不符合 configShouldSyncFile 的路径）
    if (plugin.settings.configSyncEnabled && shouldSyncConfigs && !configScanFailed) {
      const enabledVirtualKeys = new Set(plugin.localStorageManager.getKeys());
      const shouldCheckTrackedConfig = (trackedPath: string): boolean => {
        if (configIsPathExcluded(trackedPath, plugin)) return false;
        const virtualKey = plugin.localStorageManager.pathToKey(trackedPath);
        if (virtualKey !== null) {
          return enabledVirtualKeys.has(virtualKey);
        }
        return configShouldSyncFile(trackedPath, plugin);
      };

      let trackedConfigProcessed = 0;
      if (plugin.settings.offlineDeleteSyncEnabled) {
        if (plugin.configHashManager && plugin.configHashManager.isReady()) {
          const trackedConfigPaths = plugin.configHashManager.getAllPaths();
          const localConfigPathsSet = new Set(configPaths);
          for (const sc of storageConfigs) {
            localConfigPathsSet.add(sc.path);
          }

          for (const path of trackedConfigPaths) {
            trackedConfigProcessed++;
            if (trackedConfigProcessed % 100 === 0) {
              await yieldToMain();
              plugin.progressTracker.recordSearchProgress('configTracked', trackedConfigProcessed);
            }
            if (!shouldCheckTrackedConfig(path)) continue;
            if (!localConfigPathsSet.has(path)) {
              delConfigs.push({ path: path, pathHash: hashContent(path) });
            }
          }
        }
      } else if (isLoadLastTime) {
        if (plugin.configHashManager && plugin.configHashManager.isReady()) {
          const trackedConfigPaths = plugin.configHashManager.getAllPaths();
          const localConfigPathsSet = new Set(configPaths);
          for (const sc of storageConfigs) {
            localConfigPathsSet.add(sc.path);
          }

          for (const path of trackedConfigPaths) {
            trackedConfigProcessed++;
            if (trackedConfigProcessed % 100 === 0) {
              await yieldToMain();
              plugin.progressTracker.recordSearchProgress('configTracked', trackedConfigProcessed);
            }
            if (!shouldCheckTrackedConfig(path)) continue;
            if (!localConfigPathsSet.has(path)) {
              missingConfigs.push({ path: path, pathHash: hashContent(path) });
            }
          }
        }
      }
      if (trackedConfigProcessed > 0) plugin.progressTracker.recordSearchProgress('configTracked', trackedConfigProcessed);
    }

    let fileTime = 0, noteTime = 0, configTime = 0, folderTime = 0;
    if (isLoadLastTime) {
      fileTime = Number(plugin.localStorageManager.getMetadata("lastFileSyncTime"));
      noteTime = Number(plugin.localStorageManager.getMetadata("lastNoteSyncTime"));
      configTime = Number(plugin.localStorageManager.getMetadata("lastConfigSyncTime"));
      folderTime = Number(plugin.localStorageManager.getMetadata("lastFolderSyncTime"));
    }

    // 分批发送方案替代原截断方案：不再对 sync 数组截断，所有数据通过 sendInBatches 分批发送
    // Replaced truncation with batch-send: arrays are no longer capped; sendInBatches handles chunking
    dump(`[Sync] Arrays ready: notes=${notes.length}, files=${files.length}, folders=${folders.length}, configs=${configs.length}`);

    if (direction) {
      const plan = await prepareMirror(plugin, context, direction, [...notes, ...files, ...folders]);
      if (plugin.syncState.activeSyncContext !== context) return;
      plugin.syncState.mirror = plan;
      if (incrementalMirror && direction === "pull") {
        // Request exactly the changed paths against each inventory's own revision.
        // Never advance or reuse the bidirectional watermark.
        noteTime = plan.revisions.note;
        fileTime = plan.revisions.file;
        folderTime = plan.revisions.folder;
        for (const [path, kind] of plan.changes) {
          const requests = kind === "folder" ? missingFolders : kind === "note" ? missingNotes : missingFiles;
          requests.push({path, pathHash:hashContent(path)});
        }
      }
    }
    const included = (item: {path:string}) => incrementalMirror
      ? direction === "push" && plugin.syncState.mirror?.changes.has(item.path)
      : plugin.syncState.mirror?.allowed.has(item.path);
    const noteData: NoteSyncData = { lastTime: noteTime, notes: direction ? notes.filter(included) : notes, delNotes, missingNotes };
    const fileData: FileSyncData = { lastTime: fileTime, files: direction ? files.filter(included) : files, delFiles, missingFiles };
    const configData: ConfigSyncData = { lastTime: configTime, configs, delConfigs, missingConfigs };
    // The server creates missing folders directly from this inventory.
    const folderData: FolderSyncData = { lastTime: folderTime, folders: direction === "pull" ? [] : direction ? folders.filter(included) : folders, delFolders, missingFolders };

    noteData.context = context;
    fileData.context = context;
    configData.context = context;
    folderData.context = context;

    // --- 结束哈希扫描日志 ---
    if (plugin.settings.syncEnabled || plugin.settings.configSyncEnabled) {
      SyncLogManager.getInstance().addOrUpdateLog({
        id: hashingLogId,
        type: 'info',
        action: `VaultScanning_${plugin.currentSyncType}`,
        status: 'success',
        progress: 100,
        message: `${plugin.currentSyncType === 'full' ? '全量' : '增量'}扫描完成 | 笔记: ${notes.length} | 附件: ${files.length} | 配置: ${configs.length} | 文件夹: ${folders.length}`
      });
    }

    plugin.progressTracker.finishSearch();

    // Yield to let the 100% progress message render before entering WebSocket send phase
    await sleep(0);

    if (plugin.syncState.activeSyncContext !== context) return;

    // 设置发起请求状态位，防止 checkSyncCompletion 过早判定结束 (Set requesting flag to prevent premature completion detection)
    plugin.isSyncRequesting = true;

    try {
      await handleRequestSend(plugin, syncMode, noteData, fileData, configData, folderData, configScanFailed);
    } finally {
      if (plugin.syncState.activeSyncContext === context) plugin.isSyncRequesting = false;
    }
    if (plugin.syncState.activeSyncContext !== context) return;

    // 启动进度检测循环,每 100ms 检测一次(更频繁以获得更平滑的进度更新)
    // 同时记录开始时间，用于活跃度看门狗兜底
    const syncStartTime = Date.now();
    lastStallScanTime = syncStartTime;
    plugin.progressTracker.touchActivity();
    const progressCheckInterval = window.setInterval(() => {
      void checkSyncCompletion(plugin, progressCheckInterval, syncStartTime, context);
    }, 100);
    plugin.syncState.progressCheckIntervalId = progressCheckInterval;
  } catch (error) {
    dump("Sync failed with error: " + (error instanceof Error ? error.message : String(error)));
    // 归属判断：只有当前活跃上下文仍是本次会话时才清空/重置，防止旧会话的迟到异常把新会话清掉
    if (plugin.syncState.activeSyncContext === context) {
      plugin.syncState.activeSyncContext = null;
      plugin.isSyncing = false;
      plugin.isSyncRequesting = false;
      resetFileDownloadSessions(plugin);
      settleAllBatchSendSessionsOnClose();
      plugin.concurrencyLimiter.clear();
      plugin.progressTracker.forceComplete();
      if (direction) showSyncNotice($("ui.status.failed") + " · " + String(error), 10000);
      plugin.updateStatusBar($("ui.status.failed") || "Sync Failed");
    } else {
      dump(`[SyncContext] Stale sync session (context=${context}) failed after being superseded; skip clobbering active state.`);
    }
  } finally {
    // 发送结束后仍须保持会话锁，直到所有下载和 ACK 完成。
    // Keep the round locked after sending, until downloads and ACKs finish.
    if (plugin.syncState.activeSyncContext === null) {
      plugin.isSyncing = false;
    }
  }
};

/**
 * 取消当前正在进行的同步，并重置所有运行时状态。
 * @param silent 为 true（插件卸载场景）时静默清理，不记录取消日志
 */
export function cancelSync(plugin: FastSync, silent = false): void {
  if (plugin.syncState.progressCheckIntervalId !== null) {
    window.clearInterval(plugin.syncState.progressCheckIntervalId);
    plugin.syncState.progressCheckIntervalId = null;
  }

  const direction = plugin.syncState.direction;
  if (plugin.websocket?.oneWayPending && !plugin.syncState.activeSyncContext) plugin.websocket.unRegister(true);
  plugin.syncState.activeSyncContext = null;
  plugin.isSyncRequesting = false;
  plugin.syncTypeCompleteCount = 0;

  // 清理下载会话、批发送窗口会话与并发槽位（P0-6 / P1-5）
  resetFileDownloadSessions(plugin);
  settleAllBatchSendSessionsOnClose();
  plugin.concurrencyLimiter.clear();

  plugin.resetSyncTasks();
  plugin.syncPageStateMap.clear();
  plugin.totalFilesToDownload = 0;
  plugin.downloadedFilesCount = 0;
  plugin.totalChunksToDownload = 0;
  plugin.downloadedChunksCount = 0;
  plugin.totalChunksToUpload = 0;
  plugin.uploadedChunksCount = 0;

  // 清理待确认与重命名队列 / Clear pending queues and renames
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
  plugin.syncState.pendingNotePushPaths.clear();
  plugin.syncState.pendingConfigPushPaths.clear();
  plugin.syncState.pendingNoteSendSnapshots.clear();
  plugin.syncState.pendingSyncEndTimestamps = {};
  if (!direction) {
    plugin.pendingConfigModifies.clear();
    plugin.localStorageManager.clearPending('pendingConfigModifies');
    plugin.pendingNoteModifies.clear();
    plugin.localStorageManager.clearPending('pendingNoteModifies');
    plugin.pendingUploadHashes.clear();
    plugin.localStorageManager.clearPending('pendingUploadHashes');
  }

  plugin.progressTracker.forceComplete();
  plugin.isSyncing = false;

  if (silent) {
    return;
  }

  plugin.updateStatusBar($("ui.status.cancelled") || "Sync Cancelled");

  // 记录一条“同步取消”的小结日志，供同步日志视图渲染卡片
  const syncType = plugin.syncState.currentSyncType;
  const summaryMessage = JSON.stringify({
    syncType, direction,
    hasChanges: false
  });

  SyncLogManager.getInstance().addOrUpdateLog({
    id: `summary-${Date.now()}`,
    type: 'info',
    action: 'SyncSummary',
    status: 'cancelled',
    message: summaryMessage,
    timestamp: Date.now()
  });

  dump("Sync cancelled by user");
}


/**
 * [保留] 原 stop-and-wait 逐批发送实现，一字未改。
 * W==0（旧服务端未协商 / 后台配置窗口=0 回滚开关）或 totalBatches<=1 快速路径时，
 * sendSyncInBatches 分发到这里，行为与 2.2.x 现状完全一致。
 *
 * [Preserved] Original stop-and-wait per-batch send implementation, unchanged.
 * sendSyncInBatches dispatches here when W==0 (pre-negotiation server, or the runtime
 * window=0 rollback switch) or the totalBatches<=1 fast path — behavior identical to 2.2.x.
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
    totalBatches: number
  ) => Record<string, unknown>,
  onLastBatchAcked?: () => void,
  syncUpChunkNum = plugin.syncState.syncUpChunkNum
): Promise<void> {
  const maxLen = Math.max(mainItems.length, delItems.length, missingItems.length);
  const totalBatches = Math.max(1, Math.ceil(maxLen / syncUpChunkNum));

  for (let batchIndex = 0; batchIndex < totalBatches; batchIndex++) {
    if (context && plugin.syncState.activeSyncContext !== context) throw new Error("Sync session superseded");
    const start = batchIndex * syncUpChunkNum;
    const end = start + syncUpChunkNum;

    const mainChunk = mainItems.slice(start, end);
    const delChunk = delItems.slice(start, end);
    const missingChunk = missingItems.slice(start, end);

    const isLast = batchIndex === totalBatches - 1;
    const payload = buildPayload(mainChunk, delChunk, missingChunk, batchIndex, totalBatches);

    if (!isLast) {
      // 非最后批：发送并阻塞等待服务端 BatchAck，超时则抛出异常
      // Non-final batch: send and await server BatchAck; throw on timeout
      await new Promise<void>((resolve, reject) => {
        let timer: number;
        const ackHandler = (data: unknown) => {
          const d = data as { context?: string; batchIndex?: number };
          if (d.context === context && d.batchIndex === batchIndex) {
            window.clearTimeout(timer);
            plugin.websocket.off(batchAckEvent, ackHandler);
            resolve();
          }
        };
        plugin.websocket.on(batchAckEvent, ackHandler);
        timer = window.setTimeout(() => {
          plugin.websocket.off(batchAckEvent, ackHandler);
          reject(new Error(`[BatchSync] ${action} batch ${batchIndex}/${totalBatches} ack timeout (15s)`));
        }, 15000);
        void plugin.websocket.SendMessage(action, payload).then((sent) => {
          if (!sent) {
            window.clearTimeout(timer);
            plugin.websocket.off(batchAckEvent, ackHandler);
            reject(new Error(`[BatchSync] ${action} batch ${batchIndex}/${totalBatches} failed to send`));
          }
        }).catch(error => {
          window.clearTimeout(timer);
          plugin.websocket.off(batchAckEvent, ackHandler);
          reject(error instanceof Error ? error : new Error("Sync batch send failed"));
        });
      });
    } else {
      // 最后批：发送后调用回调，交由原有 SyncEnd 流程完成
      const sent = await plugin.websocket.SendMessage(action, payload, undefined, () => {
        if (plugin.syncState.activeSyncContext === context) onLastBatchAcked?.();
      });
      if (!sent) {
        throw new Error(`[BatchSync] ${action} final batch ${batchIndex}/${totalBatches} failed to send`);
      }
    }
  }
}

/**
 * 单个上行批发送会话的滑动窗口状态机（设计稿 §3.2）。
 * P1-5 修复：发送前先占坑 inFlight、pump 重入保护、覆盖旧会话前先结算、SyncEnd 校验 context
 */
class BatchSendSession {
  private nextToSend = 0;
  private readonly inFlight = new Map<number, { payload: Record<string, unknown>; retries: number; timer: number | null }>();
  private readonly acked = new Set<number>();
  private settled = false;
  private pumping = false;
  private pendingPump = false;
  private resolveFn!: () => void;
  private rejectFn!: (e: Error) => void;
  public readonly promise: Promise<void>;
  private readonly ackHandler: (...args: unknown[]) => void;

  constructor(
    private readonly plugin: FastSync,
    private readonly action: string,
    private readonly batchAckEvent: string,
    public readonly context: string | undefined,
    private readonly totalBatches: number,
    private readonly window: number,
    private readonly buildPayloadForIndex: (batchIndex: number) => Record<string, unknown>,
    private readonly onLastBatchSent?: () => void,
  ) {
    this.promise = new Promise<void>((resolve, reject) => {
      this.resolveFn = resolve;
      this.rejectFn = reject;
    });
    this.ackHandler = (data: unknown) => this.onAck(data);
    this.plugin.websocket.on(this.batchAckEvent, this.ackHandler);

    // 覆盖前先结算同类型遗留会话，避免旧定时器/监听器泄漏
    const existing = activeBatchSendSessions.get(this.batchAckEvent);
    if (existing && existing !== this) {
      existing.settleFromClose();
    }
    activeBatchSendSessions.set(this.batchAckEvent, this);
    void this.pump().catch(error => this.fail(error));
  }

  private cleanup(): void {
    if (this.settled) return;
    this.settled = true;
    this.plugin.websocket.off(this.batchAckEvent, this.ackHandler);
    for (const entry of this.inFlight.values()) {
      if (entry.timer !== null) window.clearTimeout(entry.timer);
    }
    this.inFlight.clear();
    if (activeBatchSendSessions.get(this.batchAckEvent) === this) {
      activeBatchSendSessions.delete(this.batchAckEvent);
    }
  }

  private fail(error: unknown): void {
    if (this.settled) return;
    this.cleanup();
    this.rejectFn(error instanceof Error ? error : new Error("Sync batch send failed"));
  }

  private async pump(): Promise<void> {
    if (this.pumping) {
      this.pendingPump = true;
      return;
    }
    this.pumping = true;
    try {
      do {
        this.pendingPump = false;
        while (!this.settled && this.nextToSend < this.totalBatches && this.inFlight.size < this.window) {
          const idx = this.nextToSend++;
          await this.sendBatch(idx);
          if (this.settled) return;
          if (idx === this.totalBatches - 1) {
            this.onLastBatchSent?.();
          }
        }
      } while (this.pendingPump && !this.settled);
    } finally {
      this.pumping = false;
    }
  }

  private async sendBatch(idx: number, isRetry = false): Promise<void> {
    let entry = this.inFlight.get(idx);
    let payload: Record<string, unknown>;
    if (isRetry) {
      if (!entry) return;
      payload = entry.payload;
    } else {
      payload = this.buildPayloadForIndex(idx);
      // 在 await SendMessage 之前先登记 inFlight（timer: null），防止窗口并发超发与 ACK 先于注册到达
      entry = { payload, retries: 0, timer: null };
      this.inFlight.set(idx, entry);
    }

    const sent = await this.plugin.websocket.SendMessage(this.action, payload);
    if (this.settled) return;
    const currentEntry = this.inFlight.get(idx);
    if (!currentEntry) return; // 发送期间已收到该批次 ACK
    if (!sent) {
      this.fail(new Error(`[BatchSync] ${this.action} batch ${idx}/${this.totalBatches} failed to send`));
      return;
    }
    // 重传 timer 从 SendMessage 实际写入 socket 后起算
    currentEntry.timer = window.setTimeout(() => this.onTimeout(idx), 10000);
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
    void this.pump().catch(error => this.fail(error));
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
    void this.sendBatch(idx, true).catch(error => this.fail(error));
  }

  /** SyncEnd 到达：视为本类型全部批隐式 ack，清空 timer 并成功结束会话 */
  public settleFromSyncEnd(): void {
    if (this.settled) return;
    this.cleanup();
    this.resolveFn();
  }

  /** 连接断开或取消：清空全部 timer，会话直接终止 */
  public settleFromClose(): void {
    if (this.settled) return;
    this.cleanup();
    this.rejectFn(new Error(`[BatchSync] ${this.action} session aborted: connection closed`));
  }
}

/** 当前存活的窗口发送会话，按 batchAckEvent（如 "NoteSyncBatchAck"）索引，供 SyncEnd/onClose 钩子定位 */
const activeBatchSendSessions = new Map<string, BatchSendSession>();

/**
 * SyncEnd 到达时核对 context 后隐式结束对应类型的在途批发送会话
 */
function settleBatchSendSessionOnSyncEnd(batchAckEvent: string, context?: string): void {
  const session = activeBatchSendSessions.get(batchAckEvent);
  if (!session) return;
  if (context && session.context && session.context !== context) return;
  session.settleFromSyncEnd();
}

/**
 * 连接断开时清空所有在途批发送会话的 timer（设计稿 §3.2 异常路径表，挂在 websocket_manager onClose 现有清理处）。
 */
export function settleAllBatchSendSessionsOnClose(): void {
  for (const session of Array.from(activeBatchSendSessions.values())) {
    session.settleFromClose();
  }
}

/**
 * 串行分批发送 WebSocket 同步消息的通用辅助函数，支持同时对主项目、删除项目和缺失项目进行分片对齐发送。
 * W = min(syncState.pipelineWindowUp, 32)：W>0 走滑动窗口状态机（不等 ack 连发最多 W 批在途）；
 * W==0（旧服务端未协商 / 回滚开关）或 totalBatches<=1 快速路径，分发到保留的原 stop-and-wait 实现。
 *
 * Generic helper for serial batch-sending WebSocket sync messages, aligned-slicing main, delete, and missing arrays.
 * W = min(syncState.pipelineWindowUp, 32): W>0 uses the sliding-window state machine (up to W
 * batches in flight without waiting for acks); W==0 (pre-negotiation server / rollback switch) or
 * the totalBatches<=1 fast path dispatches to the preserved original stop-and-wait implementation.
 */
async function sendSyncInBatches<T1, T2, T3>(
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
    totalBatches: number
  ) => Record<string, unknown>,
  onLastBatchAcked?: () => void,
  syncUpChunkNum = plugin.syncState.syncUpChunkNum
): Promise<void> {
  const maxLen = Math.max(mainItems.length, delItems.length, missingItems.length);
  const totalBatches = Math.max(1, Math.ceil(maxLen / syncUpChunkNum));
  const W = Math.min(plugin.syncState.pipelineWindowUp, 32);

  // 新旧路径选路点：W<=0（含旧服务端/协商窗口关闭）或单批快速路径 → 保留的原 stop-and-wait 分支
  // Route selection point: W<=0 (incl. pre-negotiation server / window disabled) or the
  // single-batch fast path -> preserved original stop-and-wait branch
  if (W <= 0 || totalBatches <= 1) {
    return sendSyncInBatchesLegacy(plugin, action, batchAckEvent, context, mainItems, delItems, missingItems, buildPayload, onLastBatchAcked, syncUpChunkNum);
  }

  const buildPayloadForIndex = (batchIndex: number): Record<string, unknown> => {
    const start = batchIndex * syncUpChunkNum;
    const end = start + syncUpChunkNum;
    return buildPayload(mainItems.slice(start, end), delItems.slice(start, end), missingItems.slice(start, end), batchIndex, totalBatches);
  };

  const session = new BatchSendSession(plugin, action, batchAckEvent, context, totalBatches, W, buildPayloadForIndex, onLastBatchAcked);
  return session.promise;
}

/**
 * 发送同步请求
 * folder/note/file/setting 四类清单并发发出（不再串行等待 folder 屏障）；
 * 并发下的 createFolder 竞态由各消息处理器的惰性建目录兜底承接（设计稿 §6.2）
 * Send sync requests
 * The four batch types (folder/note/file/setting) are dispatched concurrently (folder barrier removed);
 * concurrent createFolder races are absorbed by each handler's lazy folder-creation fallback (design §6.2)
 */
export const handleRequestSend = async function (
  plugin: FastSync,
  syncMode: SyncMode,
  noteData: NoteSyncData,
  fileData: FileSyncData,
  configData: ConfigSyncData,
  folderData: FolderSyncData,
  configScanFailed = false
) {
  const shouldSyncNotes = syncMode === "auto" || syncMode === "note";
  const shouldSyncConfigs = (syncMode === "auto" || syncMode === "config") && !configScanFailed;

  const jobs: Promise<void>[] = [];

  if (plugin.settings.syncEnabled && shouldSyncNotes) {
    // P0-3: 在派发各类型同步批次之前即填充 pendingDelete*Paths，避免 SyncEnd 早于 Promise.allSettled 到达时漏清删除路径
    if (plugin.settings.offlineDeleteSyncEnabled) {
      plugin.pendingDeleteFolderPaths = new Set(folderData.delFolders.map(i => i.path));
      plugin.pendingDeleteNotePaths = new Set(noteData.delNotes.map(i => i.path));
      if (!plugin.settings.cloudPreviewEnabled || plugin.settings.cloudPreviewTypeRestricted) {
        plugin.pendingDeleteFilePaths = new Set(fileData.delFiles.map(i => i.path));
      }
    }

    // 并发分批发送 FolderSync / NoteSync / FileSync
    // Snapshot the round once so every batch uses the same direction. Omit it for two-way sync.
    const { direction } = plugin.syncState;
    const syncOptions = direction ? { direction } : {};
    dump(`[Sync] Starting batch send: ${folderData.folders.length} folders, ${noteData.notes.length} notes, ${fileData.files.length} files`);
    jobs.push(sendSyncInBatches(
      plugin,
      "FolderSync",
      "FolderSyncBatchAck",
      folderData.context,
      folderData.folders,
      plugin.settings.offlineDeleteSyncEnabled ? folderData.delFolders : [],
      folderData.missingFolders,
      (mainChunk, delChunk, missingChunk, batchIndex, totalBatches) => ({
        vault: plugin.settings.vault,
        lastTime: folderData.lastTime,
        ...syncOptions,
        folders: mainChunk,
        context: folderData.context,
        batchIndex,
        totalBatches,
        ...(plugin.settings.offlineDeleteSyncEnabled ? { delFolders: delChunk } : {}),
        ...(missingChunk.length > 0 ? { missingFolders: missingChunk } : {}),
      }),
      () => {
        const paths = folderData.folders.map(f => f.path);
        plugin.folderSnapshotManager.setFolderMtimes(paths, Date.now());
      }
    ));

    jobs.push(sendSyncInBatches(
      plugin,
      "NoteSync",
      "NoteSyncBatchAck",
      noteData.context,
      noteData.notes,
      plugin.settings.offlineDeleteSyncEnabled ? noteData.delNotes : [],
      noteData.missingNotes,
      (mainChunk, delChunk, missingChunk, batchIndex, totalBatches) => ({
        vault: plugin.settings.vault,
        lastTime: noteData.lastTime,
        ...syncOptions,
        notes: mainChunk,
        context: noteData.context,
        batchIndex,
        totalBatches,
        ...(plugin.settings.offlineDeleteSyncEnabled ? { delNotes: delChunk } : {}),
        ...(missingChunk.length > 0 ? { missingNotes: missingChunk } : {}),
      })
    ));

    // 云预览模式且未开启类型限制时跳过 FileSync
    if (!plugin.settings.cloudPreviewEnabled || plugin.settings.cloudPreviewTypeRestricted) {
      jobs.push(sendSyncInBatches(
        plugin,
        "FileSync",
        "FileSyncBatchAck",
        fileData.context,
        fileData.files,
        plugin.settings.offlineDeleteSyncEnabled ? fileData.delFiles : [],
        fileData.missingFiles,
        (mainChunk, delChunk, missingChunk, batchIndex, totalBatches) => ({
          vault: plugin.settings.vault,
          lastTime: fileData.lastTime,
          ...syncOptions,
          files: mainChunk,
          context: fileData.context,
          batchIndex,
          totalBatches,
          ...(plugin.settings.offlineDeleteSyncEnabled ? { delFiles: delChunk } : {}),
          ...(missingChunk.length > 0 ? { missingFiles: missingChunk } : {}),
        })
      ));
    }
  }

  if (plugin.settings.configSyncEnabled && shouldSyncConfigs) {
    // P0-3: 在派发 SettingSync 之前即填充 pendingDeleteConfigPaths
    if (plugin.settings.offlineDeleteSyncEnabled && plugin.configHashManager && plugin.configHashManager.isReady()) {
      plugin.pendingDeleteConfigPaths = new Set(configData.delConfigs.map(i => i.path));
    }

    const isCover = Number(plugin.localStorageManager.getMetadata("lastConfigSyncTime")) === 0;
    jobs.push(sendSyncInBatches(
      plugin,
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
      })
    ));
  }

  // 等待各类发送收尾，并将失败交给会话错误处理，避免空等超时
  const results = await Promise.allSettled(jobs);
  const failure = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
  if (failure) {
    throw failure.reason instanceof Error ? failure.reason : new Error("Sync batch send failed");
  }
};
