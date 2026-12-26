import type { FileDownloadSession } from "../utils/types";

/**
 * Stats for a single sync type (notes / files / configs / folders).
 * 单类同步任务的统计数据（笔记 / 文件 / 配置 / 文件夹）。
 */
export interface SyncTaskStats {
  // Need to upload.
  // 需要上传。
  needUpload: number;
  // Need to modify.
  // 需要修改。
  needModify: number;
  // Need to sync mtime.
  // 需要同步时间戳。
  needSyncMtime: number;
  // Need to delete.
  // 需要删除。
  needDelete: number;
  // Processed count (success + failure; drives completion detection / page ACK, semantics unchanged).
  // 已处理数量（含成功与失败，驱动完成判定/翻页 ACK，语义不变）。
  completed: number;
  // Subset that failed; stats-only, does not affect completion detection.
  // 其中处理失败的数量，仅用于统计展示，不参与完成判定。
  failed: number;
}

/**
 * Centralised container for all runtime sync-session state.
 * Eliminates the need to scatter 30+ fields across the FastSync plugin class.
 * 集中管理同步会话的运行时状态，避免在 FastSync 插件类中散落 30+ 个字段。
 */
export class SyncState {
  /**
   * Paths with pending conflict resolution (suppresses duplicate uploads and prompts until resolved).
   * 发生冲突且等待手动解决的笔记路径集合，用于在解决前抑制重复上传和弹窗。
   */
  public conflictedPaths: Set<string> = new Set();
  /**
   * New conflicted paths detected in this round (used to decide whether to show the conflict list modal at sync end).
   * 本轮同步中新捕获到的需要手动解决的冲突路径集合，用以在同步结束时判定是否弹出冲突列表框。
   */
  public newConflictedPathsThisRound: Set<string> = new Set();

  // ─── Chunk size settings from server ─────────────────────────────────────────
  // ─── 服务端下发的分片大小配置 ────────────────────────────────────────────────
  /**
   * Upload chunk size from server.
   * 上传分片数量。
   */
  syncUpChunkNum = 100;
  /**
   * Download chunk size from server.
   * 下载分片数量。
   */
  syncDownChunkNum = 50;
  /**
   * Upload pipeline window (negotiated), 0 = stop-and-wait (disabled by default until overridden by auth negotiation).
   * 上行流水线窗口（协商值），0 = stop-and-wait（默认关闭，等 auth 协商块覆盖）。
   */
  pipelineWindowUp = 0;
  /**
   * Download pipeline window (negotiated), 0 = stop-and-wait (disabled by default until overridden by auth negotiation).
   * 下行流水线窗口（协商值），0 = stop-and-wait（默认关闭，等 auth 协商块覆盖）。
   */
  pipelineWindowDown = 0;
  /**
   * Whether this connection completed pv2 negotiation (auth response carried a negotiation block).
   * 本次连接是否已完成 pv2 协商（auth 响应携带协商块）。
   */
  negotiated = false;

  // ─── C3 multi-page in-flight attribution: pageIndex pass-through for completed count ───
  // ─── C3 多页在途归属：completed 计数的 pageIndex 透传通道 ──────────────────────────────
  /**
   * Transient field: FastSync.recordSyncCompleted() writes it right before incrementing
   * xxxSyncTasks.completed; onCompletedChange (fired synchronously in the same call stack, no
   * await in between) reads and clears it immediately. Smuggles pageIndex from the call site into
   * the Proxy's set-trap callback without changing the Proxy's signature.
   * 瞬时字段：FastSync.recordSyncCompleted() 在自增 xxxSyncTasks.completed 前写入，
   * 由 onCompletedChange（同一同步调用栈内触发，无 await 间隙）读取后立即清空，
   * 用于把 pageIndex 从调用点透传到 Proxy 的 set trap 回调里，无需改动 Proxy 签名。
   */
  pendingCompletionPageIndex: number | undefined = undefined;

  /**
   * In the NeedPush-driven upload/ack round trip, the Ack message itself carries no pageIndex (it
   * responds to the client's own upload request, not a server-side page push). Record the
   * originating pageIndex by path when the NeedPush detail arrives; consume it when the matching
   * Ack arrives, so the completion is attributed to the correct download page (needed for the ack
   * watermark to advance correctly). A miss (Ack from a local user-initiated edit, not server
   * NeedPush) correctly falls back to the pageIndex-less legacy path — such items never belonged to
   * a page in the first place.
   * NeedPush 驱动的上传-回执往返（NoteSyncNeedPush/FileUpload/SettingSyncNeedUpload → 对应 Ack）
   * 中，Ack 消息本身不携带 pageIndex（它是响应客户端自己发起的上传请求，不是服务端下行页推送）。
   * 在 NeedPush 明细到达时按 path 记下其所属 pageIndex，等对应 Ack 到达时查表消费，
   * 从而把该条目的完成正确归账到发起它的下载页（供 ack 水位线正确推进）。
   * 查不到（本地用户自发编辑触发的 Ack，非服务端 NeedPush 驱动）时退回不带 pageIndex 的旧路径，
   * 语义正确（这类条目本就不属于任何页）。
   */
  pendingNotePushPageIndex = new Map<string, number>();
  pendingFilePushPageIndex = new Map<string, number>();
  pendingConfigPushPageIndex = new Map<string, number>();

  // ─── Sync-session control flags ──────────────────────────────────────────────
  // ─── 同步会话控制标志 ────────────────────────────────────────────────────────
  /**
   * Whether sync process is running.
   * 是否正在执行同步流程。
   */
  isSyncing = false;
  /**
   * Whether sync request is being initiated.
   * 是否正在发起同步请求。
   */
  isSyncRequesting = false;
  /**
   * Whether this is the first sync.
   * 是否为首次同步。
   */
  isFirstSync = false;
  /**
   * Whether waiting for clear-sync confirmation.
   * 是否正在等待清理确认以便后续同步。
   */
  isWaitClearSync = false;
  /**
   * Current sync type.
   * 当前同步类型。
   */
  currentSyncType: "full" | "incremental" = "incremental";
  /**
   * Current active sync context UUID.
   * 当前活跃的同步上下文 UUID。
   */
  activeSyncContext: string | null = null;
  /**
   * Pending sync type triggered manually via ribbon (stored when disconnected, executed after reconnect).
   * 用户通过 ribbon 手动触发的待执行同步类型（断开时暂存，重连成功后执行）。
   */
  pendingSyncType: 'incremental' | 'full' | null = null;
  /**
   * C9: whether any type was intercepted by the offline tombstone-retention guard this round
   * (user clicked "Cancel"). checkSyncCompletion uses this to decide whether the round can be
   * trusted as genuinely "complete", so it doesn't unconditionally refresh lastSyncSuccessTime and
   * silently reset the offline duration, defeating the guard on the very next round.
   * C9: 本轮同步中是否有类型被离线超墓碑期保护拦截（用户点击「取消」）。
   * checkSyncCompletion 需据此判断本轮是否可信地"完成"，避免无条件刷新 lastSyncSuccessTime
   * 导致离线时长被清零、下一轮保护形同虚设。
   */
  offlineGuardSkippedThisRound = false;
  /**
   * Whether the active sync round covers the full enabled vault scope (`syncMode === "auto"`)
   * and is eligible to advance the vault-wide replay cursor on clean completion.
   * 本轮同步是否覆盖了全部已启用的库范围（`syncMode === "auto"`），
   * 仅覆盖完整启用范围且无失败、无跳过时才允许推进库级 replay 游标。
   */
  replayCursorEligibleThisRound = false;

  // ─── Per-type sync task statistics ───────────────────────────────────────────
  // ─── 各类型同步任务统计 ──────────────────────────────────────────────────────
  onCompletedChange?: (type: "note" | "file" | "setting" | "folder") => void;

  /**
   * Wraps a stats object in a Proxy that notifies onCompletedChange when `completed` changes.
   * 使用 Proxy 包装统计对象，在 `completed` 字段变化时触发 onCompletedChange 回调。
   * @param type Sync task category / 同步任务类别
   * @param initVal Initial stats object / 初始统计对象
   * @returns Proxied SyncTaskStats object / 经过代理包装的统计对象
   */
  private createStatsProxy(type: "note" | "file" | "setting" | "folder", initVal: SyncTaskStats): SyncTaskStats {
    return new Proxy(initVal, {
      set: (target, prop, value, receiver) => {
        const oldVal = Reflect.get(target, prop, receiver) as number;
        const success = Reflect.set(target, prop, value, receiver);
        if (success && prop === "completed" && value !== oldVal) {
          if (this.onCompletedChange) {
            this.onCompletedChange(type);
          }
        }
        return success;
      }
    });
  }

  private _noteSyncTasks = this.createStatsProxy("note", { needUpload: 0, needModify: 0, needSyncMtime: 0, needDelete: 0, completed: 0, failed: 0 });
  /**
   * Gets the note sync task statistics.
   * 获取笔记同步任务统计。
   * @returns Note task stats proxy / 笔记任务统计代理对象
   */
  get noteSyncTasks() { return this._noteSyncTasks; }
  /**
   * Replaces the note sync task statistics and re-wraps them in a Proxy.
   * 替换笔记同步任务统计并重新建立 Proxy 包装。
   * @param v New note task stats / 新的笔记任务统计
   */
  set noteSyncTasks(v: SyncTaskStats) { this._noteSyncTasks = this.createStatsProxy("note", v); }

  private _fileSyncTasks = this.createStatsProxy("file", { needUpload: 0, needModify: 0, needSyncMtime: 0, needDelete: 0, completed: 0, failed: 0 });
  /**
   * Gets the file sync task statistics.
   * 获取附件同步任务统计。
   * @returns File task stats proxy / 附件任务统计代理对象
   */
  get fileSyncTasks() { return this._fileSyncTasks; }
  /**
   * Replaces the file sync task statistics and re-wraps them in a Proxy.
   * 替换附件同步任务统计并重新建立 Proxy 包装。
   * @param v New file task stats / 新的附件任务统计
   */
  set fileSyncTasks(v: SyncTaskStats) { this._fileSyncTasks = this.createStatsProxy("file", v); }

  private _configSyncTasks = this.createStatsProxy("setting", { needUpload: 0, needModify: 0, needSyncMtime: 0, needDelete: 0, completed: 0, failed: 0 });
  /**
   * Gets the config sync task statistics.
   * 获取配置同步任务统计。
   * @returns Config task stats proxy / 配置任务统计代理对象
   */
  get configSyncTasks() { return this._configSyncTasks; }
  /**
   * Replaces the config sync task statistics and re-wraps them in a Proxy.
   * 替换配置同步任务统计并重新建立 Proxy 包装。
   * @param v New config task stats / 新的配置任务统计
   */
  set configSyncTasks(v: SyncTaskStats) { this._configSyncTasks = this.createStatsProxy("setting", v); }

  private _folderSyncTasks = this.createStatsProxy("folder", { needUpload: 0, needModify: 0, needSyncMtime: 0, needDelete: 0, completed: 0, failed: 0 });
  /**
   * Gets the folder sync task statistics.
   * 获取文件夹同步任务统计。
   * @returns Folder task stats proxy / 文件夹任务统计代理对象
   */
  get folderSyncTasks() { return this._folderSyncTasks; }
  /**
   * Replaces the folder sync task statistics and re-wraps them in a Proxy.
   * 替换文件夹同步任务统计并重新建立 Proxy 包装。
   * @param v New folder task stats / 新的文件夹任务统计
   */
  set folderSyncTasks(v: SyncTaskStats) { this._folderSyncTasks = this.createStatsProxy("folder", v); }

  // ─── Overall progress counters ────────────────────────────────────────────────
  // ─── 总体进度计数器 ──────────────────────────────────────────────────────────
  // Completed sync type count.
  // 已完成同步的类型计数。
  syncTypeCompleteCount = 0;
  // Expected sync type count.
  // 预期的同步类型计数。
  expectedSyncCount = 0;
  // Total files to download.
  // 待下载文件总数。
  totalFilesToDownload = 0;
  // Downloaded files count.
  // 已下载文件计数。
  downloadedFilesCount = 0;
  // Total chunks to download.
  // 待下载分片总数。
  totalChunksToDownload = 0;
  // Downloaded chunks count.
  // 已下载分片计数。
  downloadedChunksCount = 0;
  // Total chunks to upload.
  // 待上传分片总数。
  totalChunksToUpload = 0;
  // Uploaded chunks count.
  // 已上传分片计数。
  uploadedChunksCount = 0;
  // Last status bar percentage.
  // 上次状态栏进度百分比。
  lastStatusBarPercentage = 0;

  // ─── Per-type sync-end flags ─────────────────────────────────────────────────
  // ─── 各类型 SyncEnd 完成标志 ─────────────────────────────────────────────────
  // Note sync completed.
  // 笔记同步是否完成。
  noteSyncEnd = false;
  // File sync completed.
  // 文件同步是否完成。
  fileSyncEnd = false;
  // Config sync completed.
  // 配置同步是否完成。
  configSyncEnd = false;
  // Folder sync completed.
  // 文件夹同步是否完成。
  folderSyncEnd = false;

  // ─── Pending queues (waiting for server ACK) ──────────────────────────────────
  // ─── 待服务端 ACK 确认的队列 ─────────────────────────────────────────────────
  /**
   * Pending file rename queue, wait for server FileRenameAck before updating hashManager.
   * 待确认的文件重命名队列，等待服务端 FileRenameAck 后再更新 hashManager。
   */
  pendingFileRenames: { oldPath: string; newPath: string; contentHash: string; mtime: number; size: number }[] = [];
  /**
   * Pending note rename map keyed by newPath, update hashManager only after server NoteRenameAck
   * (matched precisely by path); falls back to FIFO (first inserted entry) when legacy server omits path.
   * 待确认的笔记重命名映射，key 为 newPath，等待服务端 NoteRenameAck（按 path 精确匹配）后再更新 hashManager；
   * 老服务端不下发 path 时回退 FIFO（按 Map 插入顺序取首个）。
   */
  pendingNoteRenames: Map<string, { oldPath: string; newPath: string; contentHash: string; mtime: number; size: number }> = new Map();
  /**
   * Pending upload hash map, update hashManager only after server FileUploadAck.
   * 待确认的文件上传 hash 映射，等待服务端 FileUploadAck 后再写入 hashManager。
   */
  pendingUploadHashes = new Map<string, string>();
  /**
   * Pending note upload hash map, update hashManager only after server NoteModifyAck.
   * 待确认的笔记上传 hash 映射，等待服务端 NoteModifyAck 后再写入 hashManager。
   */
  pendingNoteModifies = new Map<string, string>();
  /**
   * Paths pending NoteDeleteAck.
   * 待服务端 NoteDeleteAck 确认的路径集合。
   */
  pendingNoteDeleteAcks = new Set<string>();
  /**
   * Paths pending FileDeleteAck.
   * 待服务端 FileDeleteAck 确认的路径集合。
   */
  pendingFileDeleteAcks = new Set<string>();
  /**
   * Content hash last announced to the server for each attachment (FileUploadCheck or scan). The server records
   * the announced hash with the upload, so the uploaded bytes must match it.
   * 每个附件最近一次报给服务端的内容哈希（FileUploadCheck 或扫描）。服务端按报上去的哈希记录这次上传，上传的字节必须与之一致。
   */
  announcedUploadHashes = new Map<string, string>();
  /**
   * Paths pending SettingDeleteAck.
   * 待服务端 SettingDeleteAck 确认的路径集合。
   */
  pendingConfigDeleteAcks = new Set<string>();
  /**
   * Pending config upload hash map, update configHashManager only after server SettingModifyAck.
   * 待确认的配置上传 hash 映射，等待服务端 SettingModifyAck 后再写入 configHashManager。
   */
  pendingConfigModifies = new Map<string, string>();

  // ─── Pending delete path sets (cleared on SyncEnd) ───────────────────────────
  // ─── 待删除路径集合（SyncEnd 时清理） ────────────────────────────────────────
  /**
   * Pending delete path sets, remove from hashManager/snapshotManager only after SyncEnd.
   * 待服务端确认删除的路径集合，SyncEnd 到达后再从 hashManager/snapshotManager 移除。
   */
  pendingDeleteNotePaths = new Set<string>();
  pendingDeleteFilePaths = new Set<string>();
  pendingDeleteFolderPaths = new Set<string>();
  /** Folders reported in this round, marked as synced on SyncEnd / 本轮报给服务端的文件夹，SyncEnd 到达后标为已同步 */
  reportedFolderPaths: string[] = [];
  pendingDeleteConfigPaths = new Set<string>();

  // ─── Scanned hash caches (committed to HashManager on SyncEnd) ───────────────
  // ─── 扫描哈希缓存（SyncEnd 时提交至 HashManager） ────────────────────────────
  /**
   * Temporarily store newly calculated hashes during scan, commit to HashManager on SyncEnd.
   * 暂存本轮同步扫描过程中新计算出的哈希，待同步结束（SyncEnd）时统一持久化到 HashManager。
   */
  scannedNoteHashes = new Map<string, { hash: string; mtime: number; size: number }>();
  scannedFileHashes = new Map<string, { hash: string; mtime: number; size: number }>();
  scannedConfigHashes = new Map<string, { hash: string; mtime: number; size: number }>();
  /**
   * lastFileSyncTime held back during a sync round; applied when the round has finished. Not persisted, so a
   * round that is cut off leaves the previous value and the next round offers its files again.
   * 同步轮次进行中暂存的 lastFileSyncTime，本轮结束时写入。不持久化：中途被打断的轮次保留原值，下一轮会重新收到这些文件。
   */
  deferredFileSyncTime: { context: string; end?: number; item: number } | null = null;

  // ─── Watch / tracking sets ────────────────────────────────────────────────────
  // ─── 监听与追踪集合 ──────────────────────────────────────────────────────────
  /**
   * Ignored files set.
   * 忽略的文件集合。
   */
  ignoredFiles = new Set<string>();
  /**
   * Ignored config files set.
   * 忽略的配置文件集合。
   */
  ignoredConfigFiles = new Set<string>();
  /**
   * Last sync mtime map.
   * 最后同步的修改时间。
   */
  lastSyncMtime = new Map<string, number>();
  /**
   * Paths deleted via sync.
   * 通过同步删除的路径。
   */
  lastSyncPathDeleted = new Set<string>();
  /**
   * Paths renamed via sync.
   * 通过同步重命名的路径。
   */
  lastSyncPathRenamed = new Set<string>();
  /**
   * Auto-sync timer.
   * 自动同步定时器。
   */
  syncTimer: number | null = null;
  /**
   * Progress check interval ID for sync cancellation.
   * 进度检测定时器 ID，供取消同步时使用。
   */
  progressCheckIntervalId: number | null = null;
  /**
   * File download session map.
   * 文件下载会话管理。
   */
  fileDownloadSessions = new Map<string, FileDownloadSession>();

  // ─── Helpers ─────────────────────────────────────────────────────────────────
  // ─── 辅助方法 ────────────────────────────────────────────────────────────────

  /**
   * Reset all per-session task statistics and sync-end flags.
   * 重置所有任务统计与本轮会话状态。
   */
  resetSession() {
    if (this.progressCheckIntervalId !== null) {
      window.clearInterval(this.progressCheckIntervalId);
      this.progressCheckIntervalId = null;
    }
    this.noteSyncTasks = { needUpload: 0, needModify: 0, needSyncMtime: 0, needDelete: 0, completed: 0, failed: 0 };
    this.fileSyncTasks = { needUpload: 0, needModify: 0, needSyncMtime: 0, needDelete: 0, completed: 0, failed: 0 };
    this.configSyncTasks = { needUpload: 0, needModify: 0, needSyncMtime: 0, needDelete: 0, completed: 0, failed: 0 };
    this.folderSyncTasks = { needUpload: 0, needModify: 0, needSyncMtime: 0, needDelete: 0, completed: 0, failed: 0 };
    this.lastStatusBarPercentage = 0;
    this.noteSyncEnd = false;
    this.fileSyncEnd = false;
    this.configSyncEnd = false;
    this.folderSyncEnd = false;
    this.offlineGuardSkippedThisRound = false;
    this.replayCursorEligibleThisRound = false;
    // Note: scannedXxxHashes are intentionally NOT cleared here. They are real computed hashes
    // carrying their own mtime/size for validation, so they stay valid for the next commit.
    // Clearing them here threw away work from a round that was still finishing, forcing the same
    // files to be re-hashed on every sync. Entries are removed per-key by commitScannedHashes.
    // 注意：不再清空 scannedXxxHashes。这些哈希是扫描期实打实算出来的，条目自带 mtime/size 校验，
    // 留到下一轮同步结束时提交依然有效；在这里清空会把上一轮（可能仍在收尾）算出的哈希白白丢掉，
    // 导致同一批文件每次同步都要重算。提交由 operator.ts 的 commitScannedHashes 按键移除。
  }

  /**
   * Calculate total task count.
   * 计算总任务数。
   * @returns Sum of all pending task counts across categories / 各类型待处理任务总数
   */
  getTotalTasks(): number {
    const sum = (t: SyncTaskStats) => t.needUpload + t.needModify + t.needSyncMtime + t.needDelete;
    return sum(this.noteSyncTasks) + sum(this.fileSyncTasks) + sum(this.configSyncTasks) + sum(this.folderSyncTasks);
  }

  /**
   * Calculate completed task count.
   * 计算已完成任务数。
   * @returns Sum of completed tasks across categories / 各类型已完成任务总数
   */
  getCompletedTasks(): number {
    return this.noteSyncTasks.completed + this.fileSyncTasks.completed
      + this.configSyncTasks.completed + this.folderSyncTasks.completed;
  }

  /**
   * Drop conflict records whose note no longer exists locally and return the removed
   * paths. Records are persisted and only the "resolve conflict" action clears them, so a
   * note deleted elsewhere would otherwise leave an unresolvable ghost entry forever.
   * 剔除本地已不存在对应文件的冲突记录（幽灵条目），返回被剔除的路径。
   * 冲突记录会持久化保存，且只有「解决冲突」按钮会删除；一旦冲突笔记在别的设备上被删除，
   * 本地再无对应文件，记录既无法解析也不会自动消失，角标与冲突列表会永久残留。
   *
   * @param hasFile Predicate: does the path exist locally / 判定路径在本地是否存在文件
   * @param normalize Path normalizer, identity by default / 路径归一化函数，默认原样返回
   * @returns Array of removed ghost conflict paths / 被剔除的幽灵冲突路径列表
   */
  pruneMissingConflicts(
    hasFile: (path: string) => boolean,
    normalize: (path: string) => string = (path) => path
  ): string[] {
    const removed: string[] = [];
    for (const path of this.conflictedPaths) {
      if (!hasFile(normalize(path))) {
        removed.push(path);
      }
    }
    for (const path of removed) {
      this.conflictedPaths.delete(path);
    }
    return removed;
  }

  /**
   * Drop a single conflict record and run the persist + badge-refresh callbacks.
   * 删除单条冲突记录，并触发持久化与角标刷新回调。
   *
   * @param path Conflict note path to remove / 待删除的冲突笔记路径
   * @param persist Callback to persist the updated conflict set / 持久化更新后冲突集合的回调
   * @param refreshBadge Callback to refresh the conflict badge UI / 刷新冲突角标界面的回调
   * @returns Whether the record existed and was removed / 记录是否存在并被删除
   */
  dropConflict(
    path: string,
    persist: (paths: Set<string>) => void,
    refreshBadge: () => void
  ): boolean {
    if (!this.conflictedPaths.delete(path)) {
      return false;
    }
    persist(this.conflictedPaths);
    refreshBadge();
    return true;
  }
}
