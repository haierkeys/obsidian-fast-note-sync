import { verifyOpenIssues } from "./verify_log_issues";
import { dump, dumpError, showSyncNotice } from "../utils/helpers";
import { SyncLogManager } from "./sync_log_manager";
import {
  sweepStalledDownloadSessions,
  recoverInterruptedDownloads,
  checkAndUploadAttachments,
  cleanupFileUploadGuards,
  applyDeferredFileSyncTime,
} from "./operator_file";
import { getSyncRuntime } from "./sync_runtime";
import { cleanupNoteUploadGuards } from "./operator_note";
import { cleanupConfigUploadSnapshots } from "./operator_config";
import { $ } from "../../i18n/lang";
import type FastSync from "../../main";

/**
 * Check whether the active sync round has completed; restart via SyncWatchdog when stalled and idle.
 * 检查同步是否完成；在停滞且完全空闲时委托 SyncWatchdog 重启本轮。
 * @param plugin Plugin instance / 插件实例
 * @param intervalId Polling interval timer ID to clear on completion or supersession / 轮询定时器 ID，完成或被取代时清理
 * @param _syncStartTime Unused sync start timestamp retained for signature compatibility / 保留以兼容签名的同步开始时间（未使用）
 * @param ownerContext Sync context identifier owning this polling loop / 当前轮询所属的同步上下文标识
 * @param onStalledRestart Callback invoked when the watchdog restarts a stalled sync / 看门狗重启停滞同步时触发的回调
 */
export function checkSyncCompletion(
  plugin: FastSync,
  intervalId?: number,
  _syncStartTime?: number,
  ownerContext?: string,
  onStalledRestart?: () => void,
): void {
  // Ownership guard: if superseded by a newer sync context, only clear this interval.
  // 会话归属守卫：本轮检测所属的 context 已被新会话取代时只清理自身 interval。
  if (ownerContext && plugin.syncState.activeSyncContext !== ownerContext) {
    if (intervalId) {
      window.clearInterval(intervalId);
      if (plugin.syncState.progressCheckIntervalId === intervalId) {
        plugin.syncState.progressCheckIntervalId = null;
      }
    }
    return;
  }

  void sweepStalledDownloadSessions(plugin).catch((e) => dumpError("[Sync] Stalled download sweep failed", e));

  const runtime = getSyncRuntime(plugin);
  if (ownerContext && runtime.watchdog.isStalled(plugin, ownerContext)) {
    runtime.watchdog.restartStalledSync(plugin, intervalId, () => onStalledRestart?.(), $("ui.status.stalled_restarting"));
    return;
  }

  const ws = plugin.websocket.ws;
  const bufferedAmount = ws && ws.readyState === WebSocket.OPEN ? ws.bufferedAmount : 0;

  const noteSyncDone = plugin.progressTracker.isTypeFullyDone("note");
  const fileSyncDone = plugin.progressTracker.isTypeFullyDone("file");
  const configSyncDone = plugin.progressTracker.isTypeFullyDone("setting");
  const folderSyncDone = plugin.progressTracker.isTypeFullyDone("folder");

  const allSyncDone =
    (!plugin.settings.syncEnabled || (noteSyncDone && folderSyncDone && fileSyncDone)) &&
    (!plugin.settings.configSyncEnabled || configSyncDone);

  const allDownloadsComplete = plugin.fileDownloadSessions.size === 0;
  const bufferCleared = bufferedAmount === 0;
  const overallPercentage = plugin.progressTracker.getOverallPct();

  if (allSyncDone && allDownloadsComplete && bufferCleared && !plugin.isSyncRequesting) {
    if (intervalId) {
      window.clearInterval(intervalId);
      if (plugin.syncState.progressCheckIntervalId === intervalId) {
        plugin.syncState.progressCheckIntervalId = null;
      }
    }

    const syncType = plugin.syncState.currentSyncType;
    const noteStats = {
      upload: plugin.noteSyncTasks.needUpload,
      modify: plugin.noteSyncTasks.needModify + plugin.noteSyncTasks.needSyncMtime,
      delete: plugin.noteSyncTasks.needDelete,
    };
    const fileStats = {
      upload: plugin.fileSyncTasks.needUpload,
      modify: plugin.fileSyncTasks.needModify + plugin.fileSyncTasks.needSyncMtime,
      delete: plugin.fileSyncTasks.needDelete,
    };
    const configStats = {
      upload: plugin.configSyncTasks.needUpload,
      modify: plugin.configSyncTasks.needModify + plugin.configSyncTasks.needSyncMtime,
      delete: plugin.configSyncTasks.needDelete,
    };

    const hasChanges =
      Object.values(noteStats).some((v) => v > 0) ||
      Object.values(fileStats).some((v) => v > 0) ||
      Object.values(configStats).some((v) => v > 0);

    const totalFailed =
      plugin.noteSyncTasks.failed +
      plugin.fileSyncTasks.failed +
      plugin.configSyncTasks.failed +
      plugin.folderSyncTasks.failed;

    const errors = {note: plugin.noteSyncTasks.failed, attachment: plugin.fileSyncTasks.failed,
      config: plugin.configSyncTasks.failed, folder: plugin.folderSyncTasks.failed};
    const details = SyncLogManager.getInstance().roundIssues?.(plugin.syncState.activeSyncContext, errors);
    const warnings = details?.warnings;
    const warned = warnings ? Object.values(warnings).reduce((sum, n) => sum + n, 0) : 0;
    const summaryMessage = JSON.stringify({
      errors, warnings, warned,
      syncType,
      hasChanges,
      note: noteStats,
      file: fileStats,
      config: configStats,
      failed: totalFailed,
    });

    SyncLogManager.getInstance().addOrUpdateLog({
      id: `summary-${Date.now()}`,
      type: "info",
      action: "SyncSummary",
      status: totalFailed ? "error" : warned ? "warning" : "success",
      failureIds: details?.ids,
      message: summaryMessage,
      timestamp: Date.now(),
    });

    const offlineGuardSkippedThisRound = plugin.syncState.offlineGuardSkippedThisRound;

    // The round's downloads have all finished: now its lastTime may be recorded
    // 本轮的下载已全部完成，此时才记录本轮的 lastTime
    applyDeferredFileSyncTime(plugin, plugin.syncState.activeSyncContext);
    plugin.syncState.activeSyncContext = null;
    plugin.isSyncing = false;
    plugin.syncTypeCompleteCount = 0;
    plugin.resetSyncTasks();
    plugin.syncPageStateMap.clear();
    plugin.totalFilesToDownload = 0;
    plugin.downloadedFilesCount = 0;
    plugin.totalChunksToDownload = 0;
    plugin.downloadedChunksCount = 0;
    plugin.totalChunksToUpload = 0;
    plugin.uploadedChunksCount = 0;

    plugin.progressTracker.forceComplete();

    const completionText =
      totalFailed > 0
        ? $("ui.status.completed_with_failures", { count: String(totalFailed) })
        : $("ui.status.completed");
    if (plugin.settings.isShowNotice) {
      showSyncNotice(completionText);
    }
    plugin.updateStatusBar(completionText);

    if (plugin.syncState.newConflictedPathsThisRound.size > 0) {
      plugin.syncState.newConflictedPathsThisRound.clear();
      void (async () => {
        const { ConflictListModal } = await import("../../views/conflict-list-modal");
        new ConflictListModal(plugin.app, plugin).open();
      })();
    }

    plugin.statusBarManager.updateConflictBadge();

    if (plugin.expectedSyncCount > 0 && !plugin.localStorageManager.getMetadata("isInitSync")) {
      plugin.localStorageManager.setMetadata("isInitSync", true);
    }

    if (!offlineGuardSkippedThisRound && totalFailed === 0) {
      plugin.localStorageManager.setMetadata("lastSyncSuccessTime", Date.now());
      void verifyOpenIssues(plugin).catch(() => { /* Keep unresolved on unsupported servers. */ });
    }

    // Run interrupted download recovery before cloud preview upload, skipping preview if a new sync round started.
    // 串行执行中断下载恢复后再触发云预览，且新一轮同步已启动时跳过云预览避免竞态。
    void (async () => {
      try {
        await recoverInterruptedDownloads(plugin);
      } catch (e) {
        dumpError("[Sync] Interrupted download recovery failed", e);
      }
      if (plugin.settings.cloudPreviewEnabled && !plugin.isSyncing && !plugin.syncState.activeSyncContext) {
        void checkAndUploadAttachments(plugin);
      }
    })();

    void plugin.shareIndicatorManager?.syncWithServer();

    window.setTimeout(() => plugin.updateStatusBar(""), 10000);
  } else {
    let statusText = $("ui.status.syncing");
    if (bufferedAmount > 0) {
      const bufferMB = (bufferedAmount / 1024 / 1024).toFixed(2);
      statusText = `${$("ui.status.syncing")} (${$("ui.status.buffer", { mb: bufferMB })})`;
    }

    const detailText = plugin.progressTracker.getDetailText();
    const finalStatusText = detailText ? `${statusText} · ${detailText}` : statusText;

    plugin.updateStatusBar(finalStatusText, Math.min(overallPercentage, 99), 100);
  }
}

/**
 * Cancel the active sync round and reset runtime state.
 * 取消当前正在进行的同步，并重置所有运行时状态。
 * @param plugin Plugin instance / 插件实例
 */
export function cancelSync(plugin: FastSync): void {
  if (plugin.syncState.progressCheckIntervalId !== null) {
    window.clearInterval(plugin.syncState.progressCheckIntervalId);
    plugin.syncState.progressCheckIntervalId = null;
  }

  plugin.syncState.activeSyncContext = null;
  plugin.isSyncRequesting = false;
  plugin.syncTypeCompleteCount = 0;
  plugin.resetSyncTasks();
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
  plugin.pendingConfigModifies.clear();
  plugin.localStorageManager.clearPending("pendingConfigModifies");
  // Sync cancelled: stop waiting for Acks; clear in-flight config upload snapshots (#325).
  // 取消同步后不再等待 Ack，清掉配置上传在途发送快照（#325）。
  cleanupConfigUploadSnapshots(plugin);
  plugin.pendingNoteModifies.clear();
  plugin.localStorageManager.clearPending("pendingNoteModifies");
  // #325: sync cancelled; stop waiting for Acks and clear note upload snapshots/timers.
  // #325：取消同步后不再等待 Ack，清掉笔记上传快照队列与补传 timer。
  cleanupNoteUploadGuards(plugin);
  plugin.pendingUploadHashes.clear();
  plugin.localStorageManager.clearPending("pendingUploadHashes");

  const runtime = getSyncRuntime(plugin);
  // Clean up in-flight file download sessions (memory & temp dirs, without counting failures).
  // 清理在途文件下载会话（释放分片内存与临时目录，不计入失败数）。
  runtime.downloadStorage.cancelAllSessions(plugin);
  // Trigger unified cancel cleanup across session-scoped stateful sub-modules.
  // 触发各会话级有状态子模块取消清理（下载守卫、上传追踪、空白笔记探测、批发送会话）。
  runtime.onCancel();
  // Sync cancelled: stop waiting for Acks; clear in-flight attachment upload snapshots
  // (#325, also covers plugin unload).
  // 取消同步后不再等待 Ack，清掉附件在途上传快照（#325，同时覆盖插件卸载路径）。
  cleanupFileUploadGuards(plugin);
  // Clear concurrency slots and cancel queued waiters so the next sync round does not stall.
  // 释放并发槽位并取消排队等待者，防止下一轮同步卡死。
  plugin.concurrencyLimiter?.clear();

  plugin.progressTracker.forceComplete();
  plugin.updateStatusBar($("ui.status.cancelled") || "Sync Cancelled");
  window.setTimeout(() => plugin.updateStatusBar(""), 10000);

  const syncType = plugin.syncState.currentSyncType;
  const summaryMessage = JSON.stringify({
    syncType,
    hasChanges: false,
  });

  SyncLogManager.getInstance().addOrUpdateLog({
    id: `summary-${Date.now()}`,
    type: "info",
    action: "SyncSummary",
    status: "cancelled",
    message: summaryMessage,
    timestamp: Date.now(),
  });

  plugin.isSyncing = false;
  dump("Sync cancelled by user");
}
