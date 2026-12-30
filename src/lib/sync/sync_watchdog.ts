import { dump } from "../utils/helpers";
import { SyncLogManager } from "./sync_log_manager";
import type FastSync from "../../main";

/**
 * Paged-sync stall watchdog threshold (300 s): restart when idle and unchanged past this limit.
 * 分页停滞看门狗阈值（300 秒）：本地无在途任务且进度签名长时间不变时触发重启。
 */
export const SYNC_STALL_RESTART_MS = 300000;

/**
 * Sync stall watchdog: tracks the active context's progress signature and triggers a restart
 * when the client is completely idle with no progress past SYNC_STALL_RESTART_MS.
 * 同步停滞看门狗：追踪当前会话的进度签名与上次变更时间，
 * 当本地没有任何在途工作且计数长期不动时判定为停滞并调度重启。
 */
export class SyncWatchdog {
  private readonly stallState: { context?: string; signature: string; lastProgressAt: number } = {
    signature: "",
    lastProgressAt: 0,
  };

  /**
   * Check whether the current sync round has stalled without progress.
   * 判定当前同步轮次是否已停滞。
   * @param plugin FastSync plugin instance / FastSync 插件实例
   * @param ownerContext Active sync context owning this watchdog check / 当前检查所属的同步上下文
   * @param now Current timestamp in milliseconds / 当前时间戳（毫秒）
   * @returns True if idle and unchanged past SYNC_STALL_RESTART_MS / 空闲且超时无进展时返回 true
   */
  isStalled(plugin: FastSync, ownerContext: string | undefined, now = Date.now()): boolean {
    const signature = JSON.stringify([
      plugin.noteSyncTasks.completed,
      plugin.fileSyncTasks.completed,
      plugin.folderSyncTasks.completed,
      plugin.configSyncTasks.completed,
      plugin.noteSyncTasks.failed,
      plugin.fileSyncTasks.failed,
      plugin.uploadedChunksCount,
      plugin.downloadedChunksCount,
      plugin.progressTracker.getOverallPct(),
    ]);
    if (this.stallState.context !== ownerContext || this.stallState.signature !== signature) {
      this.stallState.context = ownerContext;
      this.stallState.signature = signature;
      this.stallState.lastProgressAt = now;
      return false;
    }
    const limiter = plugin.concurrencyLimiter as unknown as { activeKeys: { size: number }; queue: unknown[] };
    const idle =
      limiter.activeKeys.size === 0 &&
      limiter.queue.length === 0 &&
      plugin.fileDownloadSessions.size === 0 &&
      !plugin.isSyncRequesting;
    return idle && now - this.stallState.lastProgressAt > SYNC_STALL_RESTART_MS;
  }

  /**
   * End a stalled round (without marking it successful) and schedule a restart.
   * 结束当前停滞轮次（不记为成功）并延时重启新一轮同步。
   * @param plugin FastSync plugin instance / FastSync 插件实例
   * @param intervalId Progress polling interval ID to clear / 需要清理的进度轮询定时器 ID
   * @param onRestart Callback to trigger the replacement sync round / 用于重启新一轮同步的回调
   * @param statusText Status bar message displayed while resetting / 重置期间显示的状态栏文案
   */
  restartStalledSync(
    plugin: FastSync,
    intervalId: number | undefined,
    onRestart: () => void,
    statusText: string,
  ): void {
    if (intervalId) {
      window.clearInterval(intervalId);
      if (plugin.syncState.progressCheckIntervalId === intervalId) {
        plugin.syncState.progressCheckIntervalId = null;
      }
    }
    dump(
      `Sync stalled without progress for ${SYNC_STALL_RESTART_MS}ms; restarting. Tasks: note=${JSON.stringify(plugin.noteSyncTasks)}, file=${JSON.stringify(plugin.fileSyncTasks)}`,
    );
    // SyncSummary messages must be JSON: the log view and log file both parse them as JSON.
    // SyncSummary 的 message 必须是 JSON，日志视图和日志文件都按 JSON 解析。
    SyncLogManager.getInstance().addOrUpdateLog({
      id: `summary-${Date.now()}`,
      type: "info",
      action: "SyncSummary",
      status: "error",
      message: JSON.stringify({ syncType: plugin.syncState.currentSyncType, hasChanges: false, stalled: true }),
      timestamp: Date.now(),
    });
    plugin.syncState.activeSyncContext = null;
    plugin.syncTypeCompleteCount = 0;
    plugin.resetSyncTasks();
    plugin.syncPageStateMap.clear();
    plugin.syncState.pendingNotePushPageIndex.clear();
    plugin.syncState.pendingFilePushPageIndex.clear();
    plugin.syncState.pendingConfigPushPageIndex.clear();
    plugin.totalFilesToDownload = 0;
    plugin.downloadedFilesCount = 0;
    plugin.totalChunksToDownload = 0;
    plugin.downloadedChunksCount = 0;
    plugin.totalChunksToUpload = 0;
    plugin.uploadedChunksCount = 0;
    plugin.isSyncing = false;
    plugin.syncOutbox?.wake();
    plugin.progressTracker.forceComplete();
    plugin.updateStatusBar(statusText);
    window.setTimeout(() => {
      if (plugin.websocket.isOpen && !plugin.isSyncing) {
        onRestart();
      }
    }, 5000);
  }
}
