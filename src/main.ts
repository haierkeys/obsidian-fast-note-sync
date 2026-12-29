import { Plugin, Platform, addIcon, normalizePath } from "obsidian";

import { dump, dumpError, checkAndNotifyCaseConflict, setLogEnabled, isPathMatch, parseRules, stringifyRules, getPluginDir, showSyncNotice, loadApiToken, saveApiToken, loadApiUrl, saveApiUrl, loadVault, saveVault, loadAutoRedirect, saveAutoRedirect, loadWsPreProbe, saveWsPreProbe, obfuscateToken } from "./lib/utils/helpers";
import { clearAllTempChunks, abortAllFileOperations, resetFileOperations } from "./lib/sync/operator_file";
import { SettingTab, PluginSettings, DEFAULT_SETTINGS } from "./setting";
import { SyncLogView, SYNC_LOG_VIEW_TYPE } from "./views/sync-log-view";
import { ShareIndicatorManager } from "./lib/ui/share_indicator_manager";
import { FolderSnapshotManager } from "./lib/storage/folder_snapshot_manager";
import { AppWithInternal } from "./lib/utils/types";
import { LocalStorageManager } from "./lib/storage/local_storage_manager";
import { ConcurrencyLimiter } from "./lib/sync/concurrency_limiter";
import { ConfigHashManager } from "./lib/storage/config_hash_manager";
import { canMirrorFile, MirrorReview } from "./lib/sync/mirror";
import { MirrorModal, pickMirrorFile } from "./views/mirror-modal";
import { RecycleBinModal } from "./views/recycle-bin-modal";
import { FileCloudPreview } from "./lib/storage/file_cloud_preview";
import { FileHashManager } from "./lib/storage/file_hash_manager";
import { DebugLogManager } from "./lib/utils/debug_log_manager";
import { SyncLogManager } from "./lib/sync/sync_log_manager";
import { DebugLogModal } from "./views/debug-log-modal";
import { setDiagnosticRedactionContext } from "./lib/utils/redact_log";
import { recordStartupState, copySyncDiagnostics } from "./lib/utils/sync_diagnostics";
import { VersionManager } from "./lib/utils/version_manager";
import { ConfigManager } from "./lib/sync/config_manager";
import { EventManager } from "./lib/utils/events_manager";
import { WebSocketManager } from "./lib/sync/websocket_manager";
import { MenuManager } from "./lib/ui/menu_manager";
import { LockManager } from "./lib/sync/lock_manager";
import { handleSync, cancelSync } from "./lib/sync/operator";
import { cleanupConfigReloadTimer } from "./lib/sync/operator_config";
import { HttpApiService } from "./lib/api/http_api_service";
import { SyncState } from "./lib/sync/sync_state";
import { SyncRuntime } from "./lib/sync/sync_runtime";
import { RuntimeConfig } from "./lib/sync/runtime_config";
import { $ } from "./i18n/lang";
import { SsoImportModal } from "./views/sso-import-modal";
import { StatusBarManager } from "./lib/ui/status_bar_manager";
import { SyncProgressTracker } from "./lib/sync/sync_progress_tracker";



interface LegacySettings extends Partial<PluginSettings> {
  apiToken?: string;
  api?: string;
  vault?: string;
  autoRedirectEnabled?: boolean;
  wsPreProbeEnabled?: boolean;
  syncExcludeFolders?: string;
  configExclude?: string;
  configExcludeWhitelist?: string;
  showSyncNotice?: boolean;
}


/**
 * Main FastSync Obsidian plugin coordinating sync managers, state, commands, and lifecycle hooks.
 * FastSync Obsidian 插件主类，负责协调各类同步管理器、状态、命令与生命周期钩子。
 */
export default class FastSync extends Plugin {
  // ─── Obsidian Plugin lifecycle + Manager instances ───────────────────────────
  // ─── Obsidian 插件生命周期与管理器实例 ───────────────────────────────────────
  // Settings tab.
  // 设置面板。
  settingTab: SettingTab

  private mirrorLoaded = false;

  canMirrorFile(direction: "pull" | "push", path: string) {
    return this.mirrorLoaded && canMirrorFile(this, direction, path);
  }

  prepareVariantTrash(path: string, current: () => boolean) {
    return new MirrorReview(this, "pull", current, () => this.mirrorLoaded, {path}).prepareLocalTrash();
  }

  async compareMirrorFile(path: string, current: () => boolean) {
    if (!this.canMirrorFile("pull", path)) return;
    const review = new MirrorReview(this, "pull", current, () => this.mirrorLoaded, {path});
    const [row] = await review.scan();
    if (!row.local || !row.remote || !current()) return;
    return row.op === "verify";
  }

  openMirrorReview(direction: "pull" | "push", path?: string) {
    if (path !== undefined && !this.canMirrorFile(direction, path)) return;
    new MirrorModal(this, direction, () => this.mirrorLoaded, path === undefined ? undefined : {path}).open();
  }

  reviewLocalAttachmentDeletion(path: string, onSuccess?: () => void) {
    if (!this.canMirrorFile("pull", path) || !this.app.vault.getFileByPath(path) || /\.md$/i.test(path)) return;
    new MirrorModal(this, "pull", () => this.mirrorLoaded, {path, retryDelete:true}, onSuccess).open();
  }

  // Plugin settings.
  // 插件设置。
  settings: PluginSettings
  // HTTP API service.
  // HTTP API 服务。
  api: HttpApiService
  // WebSocket client.
  // WebSocket 客户端。
  websocket: WebSocketManager
  // Version notice and auto-upgrade manager.
  // 版本提示与自动升级管理器。
  versionManager: VersionManager
  // Config manager.
  // 配置管理器。
  configManager: ConfigManager
  // Lock manager.
  // 锁管理器。
  lockManager: LockManager
  // Concurrency limiter.
  // 并发管理器。
  concurrencyLimiter: ConcurrencyLimiter
  // Event manager.
  // 事件管理器。
  eventManager: EventManager
  // Menu manager.
  // 菜单管理器。
  menuManager: MenuManager
  // Share indicator manager.
  // 分享指示器管理器。
  shareIndicatorManager: ShareIndicatorManager
  // File hash manager.
  // 文件哈希管理器。
  fileHashManager: FileHashManager
  // Config hash manager.
  // 配置哈希管理器。
  configHashManager: ConfigHashManager
  // Local storage manager.
  // 本地存储管理器。
  localStorageManager: LocalStorageManager
  // Cloud file preview manager.
  // 云端文件预览管理器。
  fileCloudPreview: FileCloudPreview
  // Folder snapshot manager.
  // 文件夹快照管理器。
  folderSnapshotManager: FolderSnapshotManager
  // Status bar manager.
  // 状态栏管理器。
  statusBarManager: StatusBarManager
  // Sync progress tracker.
  // 进度追踪器。
  readonly progressTracker = new SyncProgressTracker()
  // Guard against duplicate onLayoutReady init.
  // 防止 onLayoutReady 重复初始化。
  private menuManagerInitialized = false

  // ─── Aggregated state objects (replaces 30+ scattered fields) ────────────────
  // ─── 聚合状态对象（替代 30 多个分散字段）────────────────────────────────────
  /**
   * Sync-session runtime state.
   * 同步会话运行时状态。
   */
  readonly syncState = new SyncState()
  /**
   * Stateful sync sub-module runtime container.
   * 同步子模块生命周期容器。
   */
  readonly syncRuntime = new SyncRuntime()

  // ─── Sync page state tracking ───────────────────────────────────────────────
  // ─── 同步分页状态追踪 ────────────────────────────────────────────────────────
  /**
   * Tracks the active download pagination state for each sync type.
   * 追踪每个同步类型的当前下载分页状态。
   */
  readonly syncPageStateMap = new Map<string, {
    pageIndex: number;
    pageSize: number;
    totalCount: number;
    isLast: boolean;
    completedCount: number;
    context: string;
  }>();

  /**
   * Connects progress tracker callbacks to page ACK dispatch, status bar rendering, and workspace events.
   * 将进度追踪器回调连接至分页 ACK 发送、状态栏渲染与工作区事件广播。
   */
  setupProgressTracker() {
    this.progressTracker.onPageComplete = (type, pageIndex) => {
      this.sendSyncPageAck(type, pageIndex);
    };
    this.progressTracker.onChange = (pct, detail, phase) => {
      this.statusBarManager?.render(pct, detail, phase);
    };
    this.progressTracker.onProgressChange = (pct, detail, phase) => {
      // Broadcast progress via workspace event bus to decouple plugin from view reference.
      // 通过 workspace 事件总线广播进度，解耦 plugin 与 view 的直接引用。
      (this.app.workspace as unknown as { trigger: (name: string, data: unknown) => void })
        .trigger('fns:sync-progress', { pct, detail, phase });
    };
    this.syncState.onCompletedChange = (type) => {
      // pageIndex is smuggled in via the syncState transient field by recordSyncCompleted() (see
      // sync_state.ts comment); read and clear immediately. Bare `xxxSyncTasks.completed++` call
      // sites read undefined here, naturally falling back to the legacy path.
      // pageIndex 由 recordSyncCompleted() 通过 syncState 瞬时字段传入（见 sync_state.ts 注释），
      // 读取后立即清空；裸 `xxxSyncTasks.completed++` 调用点读到的会是 undefined，天然回退旧路径。
      const pageIndex = this.syncState.pendingCompletionPageIndex;
      this.syncState.pendingCompletionPageIndex = undefined;
      this.progressTracker.recordCompleted(type, pageIndex);
    };
  }

  /**
   * Record completion of one downstream sync item (design §4.3, C3). When pageIndex is provided,
   * it's attributed to that download page (multi-page-in-flight case, drives the ack watermark);
   * undefined falls back to progressTracker's legacy path (single-page global count), unchanged.
   * 记录一条下行同步条目完成（设计稿 §4.3 C3）。pageIndex 有值时归账到对应下载页（多页在途场景，
   * 供 ack 水位线推进）；undefined 时走 progressTracker 的旧路径（单页全局计数），语义与改造前一致。
   * @param type Sync category of the completed item / 已完成条目的同步类型
   * @param pageIndex Optional 0-based download page index / 可选的从 0 开始的下载页索引
   */
  recordSyncCompleted(type: "note" | "file" | "setting" | "folder", pageIndex?: number): void {
    this.syncState.pendingCompletionPageIndex = pageIndex;
    const tasks = type === "note" ? this.noteSyncTasks : type === "file" ? this.fileSyncTasks : type === "setting" ? this.configSyncTasks : this.folderSyncTasks;
    tasks.completed++;
  }

  /**
   * Sends a pagination acknowledgement message for the given sync type and page index.
   * 为指定同步类型和页码发送分页确认（ACK）消息。
   * @param type Sync category being acknowledged / 待确认的同步类型
   * @param pageIndex Page index to acknowledge (-1 for initial pull ACK) / 要确认的页码（-1 表示首拉 ACK）
   */
  sendSyncPageAck(type: "note" | "file" | "setting" | "folder", pageIndex: number) {
    let action = "";
    if (type === "note") action = "NoteSyncPageAck";
    else if (type === "file") action = "FileSyncPageAck";
    else if (type === "setting") action = "SettingSyncPageAck";
    else if (type === "folder") action = "FolderSyncPageAck";

    if (!action) return;

    // If it's the initial ACK signal (pageIndex === -1), ignore any stale pageState and force activeSyncContext.
    // 如果是首拉 ACK 信号 (pageIndex === -1)，强行忽略可能残留的 pageState，强制使用当前的 activeSyncContext。
    const pageState = pageIndex === -1 ? undefined : this.syncPageStateMap.get(type);
    const msgContext = pageState?.context || this.syncState.activeSyncContext || "";

    dump(`[sendSyncPageAck] Sending ACK for type: ${type}, action: ${action}, pageIndex: ${pageIndex}, context: ${msgContext}`);

    this.websocket.Send(action, {
      context: msgContext,
      vault: this.settings.vault,
      pageIndex: pageIndex
    });

    // Only delete from the map if we used a real pageState and it's not the initial ACK.
    // 只有当存在真正的 pageState 且非首拉时，才在发送后删除对应状态。
    if (pageIndex !== -1) {
      this.syncPageStateMap.delete(type);
    }
  }
  /**
   * Runtime API configuration.
   * 运行时 API 配置。
   */
  readonly runtimeConfig = new RuntimeConfig()

  // ─── Misc plugin-level fields ────────────────────────────────────────────────
  // ─── 其他插件级字段 ──────────────────────────────────────────────────────────
  // Clipboard read tip message.
  // 剪贴板读取提示信息。
  clipboardReadTip = ""

  // ─── Compatibility getters/setters ───────────────────────────────────────────
  // All sub-modules continue to use `plugin.xxx` without any modification.
  // ─── 兼容性 getter/setter ────────────────────────────────────────────────────
  // 所有子模块继续使用 `plugin.xxx`，无需任何修改。

  // RuntimeConfig proxies.
  // RuntimeConfig 代理属性。
  /**
   * Gets the runtime HTTP API URL.
   * 获取运行时 HTTP API 地址。
   * @returns Runtime HTTP API URL / 运行时 HTTP API 地址
   */
  get runApi() { return this.runtimeConfig.runApi }
  /**
   * Sets the runtime HTTP API URL.
   * 设置运行时 HTTP API 地址。
   * @param v Runtime HTTP API URL / 运行时 HTTP API 地址
   */
  set runApi(v: string) { this.runtimeConfig.runApi = v }
  /**
   * Gets the runtime WebSocket API URL.
   * 获取运行时 WebSocket API 地址。
   * @returns Runtime WebSocket URL / 运行时 WebSocket 地址
   */
  get runWsApi() { return this.runtimeConfig.runWsApi }
  /**
   * Sets the runtime WebSocket API URL.
   * 设置运行时 WebSocket API 地址。
   * @param v Runtime WebSocket URL / 运行时 WebSocket 地址
   */
  set runWsApi(v: string) { this.runtimeConfig.runWsApi = v }
  /**
   * Gets whether WebSocket settings changed.
   * 获取 WebSocket 设置是否变更。
   * @returns True when changed / 变更时返回 true
   */
  get wsSettingChange() { return this.runtimeConfig.wsSettingChange }
  /**
   * Sets whether WebSocket settings changed.
   * 设置 WebSocket 设置是否变更。
   * @param v Changed flag / 变更标记
   */
  set wsSettingChange(v: boolean) { this.runtimeConfig.wsSettingChange = v }

  // SyncState — control flags.
  // SyncState — 控制标志。
  /**
   * Gets whether a sync is active.
   * 获取是否正在同步。
   * @returns Syncing flag / 同步中标记
   */
  get isSyncing() { return this.syncState.isSyncing }
  /**
   * Sets whether a sync is active.
   * 设置是否正在同步。
   * @param v Syncing flag / 同步中标记
   */
  set isSyncing(v: boolean) { this.syncState.isSyncing = v }
  /**
   * Gets whether a sync request is in flight.
   * 获取是否正在请求同步。
   * @returns Requesting flag / 请求同步中标记
   */
  get isSyncRequesting() { return this.syncState.isSyncRequesting }
  /**
   * Sets whether a sync request is in flight.
   * 设置是否正在请求同步。
   * @param v Requesting flag / 请求同步中标记
   */
  set isSyncRequesting(v: boolean) { this.syncState.isSyncRequesting = v }
  /**
   * Gets whether this is the first sync.
   * 获取是否为首次同步。
   * @returns First-sync flag / 首次同步标记
   */
  get isFirstSync() { return this.syncState.isFirstSync }
  /**
   * Sets whether this is the first sync.
   * 设置是否为首次同步。
   * @param v First-sync flag / 首次同步标记
   */
  set isFirstSync(v: boolean) { this.syncState.isFirstSync = v }
  /**
   * Gets whether waiting to clear sync state.
   * 获取是否等待清理同步。
   * @returns Wait-clear flag / 等待清理标记
   */
  get isWaitClearSync() { return this.syncState.isWaitClearSync }
  /**
   * Sets whether waiting to clear sync state.
   * 设置是否等待清理同步。
   * @param v Wait-clear flag / 等待清理标记
   */
  set isWaitClearSync(v: boolean) { this.syncState.isWaitClearSync = v }
  /**
   * Gets the current sync mode.
   * 获取当前同步模式。
   * @returns Current sync type / 当前同步类型
   */
  get currentSyncType() { return this.syncState.currentSyncType }
  /**
   * Sets the current sync mode.
   * 设置当前同步模式。
   * @param v Sync type / 同步类型
   */
  set currentSyncType(v: "full" | "incremental") { this.syncState.currentSyncType = v }

  // SyncState — task stats.
  // SyncState — 任务统计。
  /**
   * Gets note sync task counters.
   * 获取笔记同步任务统计。
   * @returns Note sync task stats / 笔记同步任务统计
   */
  get noteSyncTasks() { return this.syncState.noteSyncTasks }
  /**
   * Sets note sync task counters.
   * 设置笔记同步任务统计。
   * @param v Note sync task stats / 笔记同步任务统计
   */
  set noteSyncTasks(v: SyncState["noteSyncTasks"]) { this.syncState.noteSyncTasks = v }
  /**
   * Gets file sync task counters.
   * 获取文件同步任务统计。
   * @returns File sync task stats / 文件同步任务统计
   */
  get fileSyncTasks() { return this.syncState.fileSyncTasks }
  /**
   * Sets file sync task counters.
   * 设置文件同步任务统计。
   * @param v File sync task stats / 文件同步任务统计
   */
  set fileSyncTasks(v: SyncState["fileSyncTasks"]) { this.syncState.fileSyncTasks = v }
  /**
   * Gets config sync task counters.
   * 获取配置同步任务统计。
   * @returns Config sync task stats / 配置同步任务统计
   */
  get configSyncTasks() { return this.syncState.configSyncTasks }
  /**
   * Sets config sync task counters.
   * 设置配置同步任务统计。
   * @param v Config sync task stats / 配置同步任务统计
   */
  set configSyncTasks(v: SyncState["configSyncTasks"]) { this.syncState.configSyncTasks = v }
  /**
   * Gets folder sync task counters.
   * 获取文件夹同步任务统计。
   * @returns Folder sync task stats / 文件夹同步任务统计
   */
  get folderSyncTasks() { return this.syncState.folderSyncTasks }
  /**
   * Sets folder sync task counters.
   * 设置文件夹同步任务统计。
   * @param v Folder sync task stats / 文件夹同步任务统计
   */
  set folderSyncTasks(v: SyncState["folderSyncTasks"]) { this.syncState.folderSyncTasks = v }

  // SyncState — progress counters.
  // SyncState — 进度计数器。
  /**
   * Gets completed sync type count.
   * 获取已完成同步类型数。
   * @returns Completed type count / 已完成类型数
   */
  get syncTypeCompleteCount() { return this.syncState.syncTypeCompleteCount }
  /**
   * Sets completed sync type count.
   * 设置已完成同步类型数。
   * @param v Completed type count / 已完成类型数
   */
  set syncTypeCompleteCount(v: number) { this.syncState.syncTypeCompleteCount = v }
  /**
   * Gets expected sync type count.
   * 获取预期同步类型数。
   * @returns Expected sync count / 预期同步数
   */
  get expectedSyncCount() { return this.syncState.expectedSyncCount }
  /**
   * Sets expected sync type count.
   * 设置预期同步类型数。
   * @param v Expected sync count / 预期同步数
   */
  set expectedSyncCount(v: number) { this.syncState.expectedSyncCount = v }
  /**
   * Gets total files queued for download.
   * 获取待下载文件总数。
   * @returns Total files to download / 待下载文件总数
   */
  get totalFilesToDownload() { return this.syncState.totalFilesToDownload }
  /**
   * Sets total files queued for download.
   * 设置待下载文件总数。
   * @param v Total files to download / 待下载文件总数
   */
  set totalFilesToDownload(v: number) { this.syncState.totalFilesToDownload = v }
  /**
   * Gets downloaded files count.
   * 获取已下载文件数。
   * @returns Downloaded files count / 已下载文件数
   */
  get downloadedFilesCount() { return this.syncState.downloadedFilesCount }
  /**
   * Sets downloaded files count.
   * 设置已下载文件数。
   * @param v Downloaded files count / 已下载文件数
   */
  set downloadedFilesCount(v: number) { this.syncState.downloadedFilesCount = v }
  /**
   * Gets total chunks queued for download.
   * 获取待下载分片总数。
   * @returns Total chunks to download / 待下载分片总数
   */
  get totalChunksToDownload() { return this.syncState.totalChunksToDownload }
  /**
   * Sets total chunks queued for download.
   * 设置待下载分片总数。
   * @param v Total chunks to download / 待下载分片总数
   */
  set totalChunksToDownload(v: number) { this.syncState.totalChunksToDownload = v }
  /**
   * Gets downloaded chunks count.
   * 获取已下载分片数。
   * @returns Downloaded chunks count / 已下载分片数
   */
  get downloadedChunksCount() { return this.syncState.downloadedChunksCount }
  /**
   * Sets downloaded chunks count.
   * 设置已下载分片数。
   * @param v Downloaded chunks count / 已下载分片数
   */
  set downloadedChunksCount(v: number) { this.syncState.downloadedChunksCount = v }
  /**
   * Gets total chunks queued for upload.
   * 获取待上传分片总数。
   * @returns Total chunks to upload / 待上传分片总数
   */
  get totalChunksToUpload() { return this.syncState.totalChunksToUpload }
  /**
   * Sets total chunks queued for upload.
   * 设置待上传分片总数。
   * @param v Total chunks to upload / 待上传分片总数
   */
  set totalChunksToUpload(v: number) { this.syncState.totalChunksToUpload = v }
  /**
   * Gets uploaded chunks count.
   * 获取已上传分片数。
   * @returns Uploaded chunks count / 已上传分片数
   */
  get uploadedChunksCount() { return this.syncState.uploadedChunksCount }
  /**
   * Sets uploaded chunks count.
   * 设置已上传分片数。
   * @param v Uploaded chunks count / 已上传分片数
   */
  set uploadedChunksCount(v: number) { this.syncState.uploadedChunksCount = v }

  // SyncState — sync-end flags.
  // SyncState — 同步结束标志。
  /**
   * Gets note sync completion flag.
   * 获取笔记同步结束标志。
   * @returns Note sync end flag / 笔记同步结束标志
   */
  get noteSyncEnd() { return this.syncState.noteSyncEnd }
  /**
   * Sets note sync completion flag.
   * 设置笔记同步结束标志。
   * @param v Note sync end flag / 笔记同步结束标志
   */
  set noteSyncEnd(v: boolean) { this.syncState.noteSyncEnd = v }
  /**
   * Gets file sync completion flag.
   * 获取文件同步结束标志。
   * @returns File sync end flag / 文件同步结束标志
   */
  get fileSyncEnd() { return this.syncState.fileSyncEnd }
  /**
   * Sets file sync completion flag.
   * 设置文件同步结束标志。
   * @param v File sync end flag / 文件同步结束标志
   */
  set fileSyncEnd(v: boolean) { this.syncState.fileSyncEnd = v }
  /**
   * Gets config sync completion flag.
   * 获取配置同步结束标志。
   * @returns Config sync end flag / 配置同步结束标志
   */
  get configSyncEnd() { return this.syncState.configSyncEnd }
  /**
   * Sets config sync completion flag.
   * 设置配置同步结束标志。
   * @param v Config sync end flag / 配置同步结束标志
   */
  set configSyncEnd(v: boolean) { this.syncState.configSyncEnd = v }
  /**
   * Gets folder sync completion flag.
   * 获取文件夹同步结束标志。
   * @returns Folder sync end flag / 文件夹同步结束标志
   */
  get folderSyncEnd() { return this.syncState.folderSyncEnd }
  /**
   * Sets folder sync completion flag.
   * 设置文件夹同步结束标志。
   * @param v Folder sync end flag / 文件夹同步结束标志
   */
  set folderSyncEnd(v: boolean) { this.syncState.folderSyncEnd = v }

  // SyncState — pending queues.
  // SyncState — 待处理队列。
  /**
   * Gets pending file renames queue.
   * 获取待处理文件重命名队列。
   * @returns Pending file renames / 待处理文件重命名队列
   */
  get pendingFileRenames(): SyncState["pendingFileRenames"] { return this.syncState.pendingFileRenames }
  /**
   * Sets pending file renames queue.
   * 设置待处理文件重命名队列。
   * @param v Pending file renames / 待处理文件重命名队列
   */
  set pendingFileRenames(v: SyncState["pendingFileRenames"]) { this.syncState.pendingFileRenames = v }
  /**
   * Gets pending note renames queue.
   * 获取待处理笔记重命名队列。
   * @returns Pending note renames / 待处理笔记重命名队列
   */
  get pendingNoteRenames(): SyncState["pendingNoteRenames"] { return this.syncState.pendingNoteRenames }
  /**
   * Sets pending note renames queue.
   * 设置待处理笔记重命名队列。
   * @param v Pending note renames / 待处理笔记重命名队列
   */
  set pendingNoteRenames(v: SyncState["pendingNoteRenames"]) { this.syncState.pendingNoteRenames = v }
  /**
   * Gets pending upload hashes map.
   * 获取待上传文件哈希映射。
   * @returns Pending upload hashes / 待上传文件哈希映射
   */
  get pendingUploadHashes() { return this.syncState.pendingUploadHashes }
  /**
   * Sets pending upload hashes map.
   * 设置待上传文件哈希映射。
   * @param v Pending upload hashes / 待上传文件哈希映射
   */
  set pendingUploadHashes(v: Map<string, string>) { this.syncState.pendingUploadHashes = v }
  /**
   * Gets pending note modifications map.
   * 获取待处理笔记修改映射。
   * @returns Pending note modifies / 待处理笔记修改映射
   */
  get pendingNoteModifies() { return this.syncState.pendingNoteModifies }
  /**
   * Sets pending note modifications map.
   * 设置待处理笔记修改映射。
   * @param v Pending note modifies / 待处理笔记修改映射
   */
  set pendingNoteModifies(v: Map<string, string>) { this.syncState.pendingNoteModifies = v }
  /**
   * Gets pending note delete ACKs set.
   * 获取待确认笔记删除集合。
   * @returns Pending note delete ACKs / 待确认笔记删除集合
   */
  get pendingNoteDeleteAcks() { return this.syncState.pendingNoteDeleteAcks }
  /**
   * Sets pending note delete ACKs set.
   * 设置待确认笔记删除集合。
   * @param v Pending note delete ACKs / 待确认笔记删除集合
   */
  set pendingNoteDeleteAcks(v: Set<string>) { this.syncState.pendingNoteDeleteAcks = v }
  /**
   * Gets pending file delete ACKs set.
   * 获取待确认文件删除集合。
   * @returns Pending file delete ACKs / 待确认文件删除集合
   */
  get pendingFileDeleteAcks() { return this.syncState.pendingFileDeleteAcks }
  /**
   * Sets pending file delete ACKs set.
   * 设置待确认文件删除集合。
   * @param v Pending file delete ACKs / 待确认文件删除集合
   */
  set pendingFileDeleteAcks(v: Set<string>) { this.syncState.pendingFileDeleteAcks = v }
  /**
   * Gets pending config delete ACKs set.
   * 获取待确认配置删除集合。
   * @returns Pending config delete ACKs / 待确认配置删除集合
   */
  get pendingConfigDeleteAcks() { return this.syncState.pendingConfigDeleteAcks }
  /**
   * Sets pending config delete ACKs set.
   * 设置待确认配置删除集合。
   * @param v Pending config delete ACKs / 待确认配置删除集合
   */
  set pendingConfigDeleteAcks(v: Set<string>) { this.syncState.pendingConfigDeleteAcks = v }
  /**
   * Gets pending config modifications map.
   * 获取待处理配置修改映射。
   * @returns Pending config modifies / 待处理配置修改映射
   */
  get pendingConfigModifies() { return this.syncState.pendingConfigModifies }
  /**
   * Sets pending config modifications map.
   * 设置待处理配置修改映射。
   * @param v Pending config modifies / 待处理配置修改映射
   */
  set pendingConfigModifies(v: Map<string, string>) { this.syncState.pendingConfigModifies = v }
  /**
   * Gets pending note delete paths set.
   * 获取待删除笔记路径集合。
   * @returns Pending note delete paths / 待删除笔记路径集合
   */
  get pendingDeleteNotePaths() { return this.syncState.pendingDeleteNotePaths }
  /**
   * Sets pending note delete paths set.
   * 设置待删除笔记路径集合。
   * @param v Pending note delete paths / 待删除笔记路径集合
   */
  set pendingDeleteNotePaths(v: Set<string>) { this.syncState.pendingDeleteNotePaths = v }
  /**
   * Gets pending file delete paths set.
   * 获取待删除文件路径集合。
   * @returns Pending file delete paths / 待删除文件路径集合
   */
  get pendingDeleteFilePaths() { return this.syncState.pendingDeleteFilePaths }
  /**
   * Sets pending file delete paths set.
   * 设置待删除文件路径集合。
   * @param v Pending file delete paths / 待删除文件路径集合
   */
  set pendingDeleteFilePaths(v: Set<string>) { this.syncState.pendingDeleteFilePaths = v }
  /**
   * Gets pending folder delete paths set.
   * 获取待删除文件夹路径集合。
   * @returns Pending folder delete paths / 待删除文件夹路径集合
   */
  get pendingDeleteFolderPaths() { return this.syncState.pendingDeleteFolderPaths }
  /**
   * Sets pending folder delete paths set.
   * 设置待删除文件夹路径集合。
   * @param v Pending folder delete paths / 待删除文件夹路径集合
   */
  set pendingDeleteFolderPaths(v: Set<string>) { this.syncState.pendingDeleteFolderPaths = v }
  /**
   * Gets pending config delete paths set.
   * 获取待删除配置路径集合。
   * @returns Pending config delete paths / 待删除配置路径集合
   */
  get pendingDeleteConfigPaths() { return this.syncState.pendingDeleteConfigPaths }
  /**
   * Sets pending config delete paths set.
   * 设置待删除配置路径集合。
   * @param v Pending config delete paths / 待删除配置路径集合
   */
  set pendingDeleteConfigPaths(v: Set<string>) { this.syncState.pendingDeleteConfigPaths = v }

  // SyncState — scanned hash caches.
  // SyncState — 已扫描哈希缓存。
  /**
   * Gets scanned note hashes cache.
   * 获取已扫描笔记哈希缓存。
   * @returns Scanned note hashes / 已扫描笔记哈希缓存
   */
  get scannedNoteHashes() { return this.syncState.scannedNoteHashes }
  /**
   * Gets scanned file hashes cache.
   * 获取已扫描文件哈希缓存。
   * @returns Scanned file hashes / 已扫描文件哈希缓存
   */
  get scannedFileHashes() { return this.syncState.scannedFileHashes }
  /**
   * Gets scanned config hashes cache.
   * 获取已扫描配置哈希缓存。
   * @returns Scanned config hashes / 已扫描配置哈希缓存
   */
  get scannedConfigHashes() { return this.syncState.scannedConfigHashes }

  // SyncState — watch / tracking sets.
  // SyncState — 监听与追踪集合。
  /**
   * Gets ignored note/file paths set.
   * 获取已忽略文件/笔记路径集合。
   * @returns Ignored paths set / 忽略路径集合
   */
  get ignoredFiles() { return this.syncState.ignoredFiles }
  /**
   * Sets ignored note/file paths set.
   * 设置已忽略文件/笔记路径集合。
   * @param v Ignored paths set / 忽略路径集合
   */
  set ignoredFiles(v: Set<string>) { this.syncState.ignoredFiles = v }
  /**
   * Gets ignored config paths set.
   * 获取已忽略配置路径集合。
   * @returns Ignored config paths / 忽略配置路径集合
   */
  get ignoredConfigFiles() { return this.syncState.ignoredConfigFiles }
  /**
   * Sets ignored config paths set.
   * 设置已忽略配置路径集合。
   * @param v Ignored config paths / 忽略配置路径集合
   */
  set ignoredConfigFiles(v: Set<string>) { this.syncState.ignoredConfigFiles = v }
  /**
   * Gets last sync mtime map.
   * 获取上次同步 mtime 映射。
   * @returns Last sync mtime map / 上次同步 mtime 映射
   */
  get lastSyncMtime() { return this.syncState.lastSyncMtime }
  /**
   * Sets last sync mtime map.
   * 设置上次同步 mtime 映射。
   * @param v Last sync mtime map / 上次同步 mtime 映射
   */
  set lastSyncMtime(v: Map<string, number>) { this.syncState.lastSyncMtime = v }
  /**
   * Gets paths deleted during last sync.
   * 获取上次同步删除的路径集合。
   * @returns Deleted paths set / 已删除路径集合
   */
  get lastSyncPathDeleted() { return this.syncState.lastSyncPathDeleted }
  /**
   * Sets paths deleted during last sync.
   * 设置上次同步删除的路径集合。
   * @param v Deleted paths set / 已删除路径集合
   */
  set lastSyncPathDeleted(v: Set<string>) { this.syncState.lastSyncPathDeleted = v }
  /**
   * Gets paths renamed during last sync.
   * 获取上次同步重命名的路径集合。
   * @returns Renamed paths set / 已重命名路径集合
   */
  get lastSyncPathRenamed() { return this.syncState.lastSyncPathRenamed }
  /**
   * Sets paths renamed during last sync.
   * 设置上次同步重命名的路径集合。
   * @param v Renamed paths set / 已重命名路径集合
   */
  set lastSyncPathRenamed(v: Set<string>) { this.syncState.lastSyncPathRenamed = v }
  /**
   * Gets the active sync debounce timer ID.
   * 获取当前同步防抖定时器 ID。
   * @returns Timer ID or null / 定时器 ID 或 null
   */
  get syncTimer() { return this.syncState.syncTimer }
  /**
   * Sets the active sync debounce timer ID.
   * 设置当前同步防抖定时器 ID。
   * @param v Timer ID or null / 定时器 ID 或 null
   */
  set syncTimer(v: number | null) { this.syncState.syncTimer = v }
  /**
   * Gets active file download sessions map.
   * 获取进行中的文件下载会话映射。
   * @returns File download sessions / 文件下载会话映射
   */
  get fileDownloadSessions() { return this.syncState.fileDownloadSessions }
  /**
   * Sets active file download sessions map.
   * 设置进行中的文件下载会话映射。
   * @param v File download sessions / 文件下载会话映射
   */
  set fileDownloadSessions(v: SyncState["fileDownloadSessions"]) { this.syncState.fileDownloadSessions = v }

  // ─── Delegated helpers (keep API surface unchanged) ──────────────────────────
  // ─── 委托辅助方法（保持对外 API 不变）────────────────────────────────────────

  /**
   * Reset all per-session task statistics.
   * 重置所有任务统计。
   */
  resetSyncTasks() {
    this.syncState.resetSession()
  }

  /**
   * Calculate total task count.
   * 计算总任务数。
   * @returns Total number of sync tasks / 同步任务总数
   */
  getTotalTasks() {
    return this.syncState.getTotalTasks()
  }

  /**
   * Calculate completed task count.
   * 计算已完成任务数。
   * @returns Number of completed sync tasks / 已完成的同步任务数
   */
  getCompletedTasks() {
    return this.syncState.getCompletedTasks()
  }

  /**
   * Builds the unified client display name in the format "[custom name] [platform]" (e.g. "My Test Mac").
   * 获取统一的客户端名称，格式为 "[自定义名称] [平台标识]"（例如："我的测试 Mac"）。
   * @returns Formatted client name string / 格式化后的客户端名称
   */
  getClientName(): string {
    let platformName = "";
    if (Platform.isDesktopApp && Platform.isMacOS) {
      platformName = "Mac";
    } else if (Platform.isDesktopApp && Platform.isWin) {
      platformName = "Win";
    } else if (Platform.isDesktopApp && Platform.isLinux) {
      platformName = "Linux";
    } else if (Platform.isIosApp && Platform.isTablet) {
      platformName = "iPad";
    } else if (Platform.isIosApp && Platform.isPhone) {
      platformName = "iPhone";
    } else if (Platform.isAndroidApp && Platform.isTablet) {
      platformName = "Android";
    } else if (Platform.isAndroidApp && Platform.isPhone) {
      platformName = "Android";
    }

    const clientMetadata = (this.localStorageManager.getMetadata("clientName") as string) || "";
    return clientMetadata + (clientMetadata !== "" && platformName !== "" ? " " + platformName : platformName);
  }

  /**
   * Marks a vault file path as temporarily ignored by sync watchers.
   * 将指定仓库文件路径加入同步监听临时忽略集合。
   * @param path Vault-relative path to ignore / 要忽略的仓库相对路径
   */
  addIgnoredFile(path: string) {
    this.ignoredFiles.add(path)
  }

  /**
   * Removes a vault file path from the temporary ignore set.
   * 将指定仓库文件路径移出临时忽略集合。
   * @param path Vault-relative path to unignore / 要取消忽略的仓库相对路径
   */
  removeIgnoredFile(path: string) {
    this.ignoredFiles.delete(path)
  }

  /**
   * Checks whether a vault path matches any entry in the temporary ignore set.
   * 检查仓库路径是否命中临时忽略集合中的任意规则。
   * @param path Vault-relative path to check / 要检查的仓库相对路径
   * @returns True if ignored / 若被忽略则返回 true
   */
  isIgnoredFile(path: string): boolean {
    if (this.ignoredFiles.has(path)) return true
    for (const ignoredPath of this.ignoredFiles) {
      if (isPathMatch(path, ignoredPath)) return true
    }
    return false
  }

  /**
   * Marks a config file path as temporarily ignored by sync watchers.
   * 将指定配置文件路径加入同步监听临时忽略集合。
   * @param path Config file path to ignore / 要忽略的配置文件路径
   */
  addIgnoredConfigFile(path: string) {
    this.ignoredConfigFiles.add(path)
  }

  /**
   * Removes a config file path from the temporary ignore set.
   * 将指定配置文件路径移出临时忽略集合。
   * @param path Config file path to unignore / 要取消忽略的配置文件路径
   */
  removeIgnoredConfigFile(path: string) {
    this.ignoredConfigFiles.delete(path)
  }

  /**
   * Updates the ribbon icon visual connection status.
   * 更新侧边栏功能区图标的连接状态样式。
   * @param status Whether the WebSocket connection is active / WebSocket 是否已连接
   */
  updateRibbonIcon(status: boolean) {
    this.menuManager.updateRibbonIcon(status)
  }

  /**
   * Updates the status bar text and optional progress counters.
   * 更新状态栏显示文本及可选的进度计数。
   * @param text Status text to display / 要显示的状态文本
   * @param current Optional completed item count / 可选的已完成数量
   * @param total Optional total item count / 可选的总数量
   */
  updateStatusBar(text: string, current?: number, total?: number) {
    if (this.statusBarManager) {
      this.statusBarManager.update(text, current, total);
    }
  }

  /**
   * Injects mobileToastTop as a CSS variable to override `.fns-mobile-toast` top offset.
   * 将 mobileToastTop 设置注入为 CSS 变量，覆盖 `.fns-mobile-toast` 的 top 值。
   */
  applyMobileToastTop() {
    if (!Platform.isMobile) return
    activeDocument.body.style.setProperty("--fns-toast-top", `${this.settings.mobileToastTop}px`)
  }

  /**
   * Initializes plugin services, protocol handlers, settings, and layout-ready startup tasks.
   * 初始化插件服务、协议处理器、设置项以及布局就绪后的启动任务。
   */
  async onload() {
    (window as Window & {
      FastSyncDebug?: {
        dumpError: typeof dumpError;
        checkAndNotifyCaseConflict: typeof checkAndNotifyCaseConflict;
        DebugLogManager: typeof DebugLogManager;
      };
    }).FastSyncDebug = {
      dumpError,
      checkAndNotifyCaseConflict,
      DebugLogManager
    };

    // Register custom colored icons.
    // 注册自定义颜色图标。
    resetFileOperations()
    const colors = {
      'note': '#08b94e',
      'attachment': '#7C4DFF',
      'folder': '#1E88E5',
      'config': '#FF8A33',
      'other': '#6367FF',
      'send': '#FF8C00',
      'receive': '#007BFF'
    };

    Object.entries(colors).forEach(([key, color]) => {
      // Default viewBox for addIcon is 0 0 100 100, so 50, 50 is the center.
      // Obsidian addIcon 默认 viewBox 是 0 0 100 100，因此居中需要 50, 50。
      addIcon(`fns-dot-${key}`, `<circle cx="50" cy="50" r="30" fill="${color}" />`);
    });

    this.setupProgressTracker();
    this.localStorageManager = new LocalStorageManager(this)
    this.api = new HttpApiService(this)
    this.websocket = new WebSocketManager(this)

    await this.loadSettings()

    // Diagnostic-log redaction context, read on every redaction so mid-session setting
    // changes are honoured. The vault base path is unavailable on mobile and stays empty.
    // 诊断日志脱敏上下文：每次脱敏时现取，用户中途改设置也能按新值遮住。
    // 库路径桌面端从 adapter 取；移动端没有 getBasePath，留空跳过。
    setDiagnosticRedactionContext(() => {
      let vaultPath: string;
      try {
        const adapter = this.app.vault.adapter as unknown as { getBasePath?: () => string };
        vaultPath = typeof adapter.getBasePath === "function" ? adapter.getBasePath() : "";
      } catch {
        vaultPath = "";
      }
      const debugRemoteUrls = typeof this.settings?.debugRemoteUrls === "string"
        ? this.settings.debugRemoteUrls.split(/\r?\n/)
        : [];
      return {
        vaultPath,
        vaultName: this.settings?.vault || this.app.vault.getName(),
        serverHosts: [this.settings?.api || "", this.runApi || "", this.runWsApi || "", ...debugRemoteUrls],
      };
    });

    // Initialize VersionManager after settings are loaded to avoid reading undefined 'settings.vault'.
    // 在加载设置后初始化 VersionManager，避免在 settings 未加载时访问 settings.vault。
    this.versionManager = new VersionManager(this)

    this.settingTab = new SettingTab(this.app, this)
    // Register the settings tab.
    // 注册设置选项。
    this.addSettingTab(this.settingTab)

    // Start localStorage watching (must run after dependent components are instantiated).
    // 启动监听（必须在依赖组件实例化后）。
    this.localStorageManager.startWatch()

    // Initialize lock manager (must run before event manager and operator modules).
    // 初始化锁管理器（必须在事件管理器和操作模块之前）。
    this.lockManager = new LockManager()

    // Initialize concurrency limiter.
    // 初始化并发管理器。
    this.concurrencyLimiter = new ConcurrencyLimiter(this)


    // Register Obsidian protocol handler (core feature).
    // 注册协议处理器（核心功能）。
    const ssoAction = "fast-note-sync/sso";
    try {
      this.registerObsidianProtocolHandler(ssoAction, async (data: Record<string, string>) => {
        if (data?.pushApi) {
          const getDomainOrHost = (urlStr: string): string => {
            if (!urlStr) return "";
            try {
              let formattedUrl = urlStr.trim();
              if (!/^[a-zA-Z]+:\/\//.test(formattedUrl)) {
                formattedUrl = "http://" + formattedUrl;
              }
              return new URL(formattedUrl).hostname || "";
            } catch {
              let host = urlStr.trim();
              host = host.replace(/^(https?:\/\/|wss?:\/\/)/i, "");
              return host.split("/")[0].split(":")[0] || "";
            }
          };

          const currentApi = (this.settings.api || "").trim();
          const currentToken = (this.settings.apiToken || "").trim();
          const isCurrentEmpty = !currentApi && !currentToken;

          const importApi = (data.pushApi || "").trim();
          const isSameOrSameDomain = !!currentApi && (
            currentApi === importApi ||
            getDomainOrHost(currentApi) === getDomainOrHost(importApi)
          );

          const isHighRisk = !(isCurrentEmpty || isSameOrSameDomain);

          new SsoImportModal(
            this.app,
            {
              pushApi: data.pushApi,
              pushApiToken: data.pushApiToken,
              pushVault: data.pushVault,
            },
            () => {
              void (async () => {
                this.settings.api = data.pushApi;
                this.settings.apiToken = data.pushApiToken;
                if (data?.pushVault) {
                  this.settings.vault = data.pushVault;
                }
                this.wsSettingChange = true;
                this.localStorageManager.clearSyncTime();
                this.syncRuntime.onVaultReset(this);
                await this.saveSettings();
                showSyncNotice($("ui.status.config_imported"), 5000);
                void this.reloadServices();
              })();
            },
            isHighRisk
          ).open();
        }
      });
    } catch (e) {
      console.warn(`Fast Note Sync: Protocol handler ${ssoAction} registration skipped or already exists:`, e);
    }

    // Create MenuManager and init ribbon before onLayoutReady so that when Obsidian
    // applies the saved ribbon order config, the button already exists and its position is preserved.
    // 提前创建 MenuManager 并初始化 ribbon，必须在 onLayoutReady 之前完成，
    // 这样 Obsidian 应用保存的 ribbon 排序配置时按钮已存在，用户调整的位置才能被正确恢复。
    this.statusBarManager = new StatusBarManager(this)
    this.statusBarManager.init()
    this.menuManager = new MenuManager(this)
    this.menuManager.statusBarManager = this.statusBarManager
    this.menuManager.initRibbon()

    // Defer most initialization work until after onLayoutReady to avoid blocking Obsidian startup.
    // 大部分初始化逻辑移动到 onLayoutReady 之后，避免阻塞 Obsidian 启动。
    this.app.workspace.onLayoutReady(async () => {
      // Prevent duplicate initialization.
      // 防止重复初始化。
      if (this.menuManagerInitialized) return;
      this.menuManagerInitialized = true

      // Validate and clean up redundant version badges.
      // 校验与清洗陈旧的版本元数据标记。
      this.versionManager.validateAndRefreshTags();

      // 0. Cleanup residual temp download dirs.
      // 0. 清理残留的临时下载目录。
      void clearAllTempChunks(this).catch(e => dumpError("Failed to clear temp chunks:", e))

      // 1. Initialize stats and log UI.
      // 1. 初始化统计和日志（UI）。
      void SyncLogManager.getInstance().init(this)
      this.registerView(SYNC_LOG_VIEW_TYPE, (leaf) => new SyncLogView(leaf, this))

      // 2. Register commands.
      // 2. 注册命令。
      this.mirrorLoaded = true;
      this.register(() => { this.mirrorLoaded = false; });
      this.addCommand({
        id: "mirror-single-file",
        name: $("mirror.pickFile"),
        callback: () => pickMirrorFile(this, () => this.mirrorLoaded),
      });
      for (const direction of ["pull", "push", "cleanup"] as const) {
        this.addCommand({
          id: "mirror-" + direction,
          name: $(`mirror.${direction}`),
          callback: () => direction === "cleanup"
            ? new MirrorModal(this, direction, () => this.mirrorLoaded).open()
            : this.openMirrorReview(direction),
        });
      }

      this.addCommand({
        id: "open-recycle-bin",
        name: $("ui.recycle_bin.title"),
        callback: () => {
          new RecycleBinModal(this.app, this).open();
        },
      });

      this.addCommand({
        id: "open-debug-log",
        name: $("ui.log.debug_title"),
        callback: () => {
          new DebugLogModal(this.app).open();
        },
      });

      // Copy sync diagnostics (startup state / last 5 rounds / failure records; in-memory, local copy).
      // 复制同步诊断（启动状态 / 最近 5 轮摘要 / 失败记录，仅内存缓冲、本地复制）。
      this.addCommand({
        id: "copy-sync-diagnostics",
        name: $("setting.support.copy_diagnostics"),
        callback: () => {
          void copySyncDiagnostics(this).then(ok => {
            showSyncNotice(ok ? $("ui.history.copied") : $("setting.support.copy_diagnostics_failed"))
          })
        },
      });

      // 3. UI manager: ribbon was already created before onLayoutReady; finish the rest here.
      // 3. 初始化 UI 管理器（ribbon 已在 onLayoutReady 之前创建，这里只完成其余初始化）。
      this.menuManager.init()

      // Register WebSocket status listener.
      // 注册 WebSocket 状态监听。
      this.websocket.addStatusListener((status: boolean) => this.updateRibbonIcon(status))

      // Register data transfer activity listener — show sync indicator on any send/receive activity.
      // 注册 WebSocket 数据传输活动监听 — 任何数据收发时显示同步指示器。
      let activityTimer: number | null = null;
      this.websocket.addActivityListener(() => {
        this.menuManager.setSyncStatus(true);
        if (activityTimer) window.clearTimeout(activityTimer);
        activityTimer = window.setTimeout(() => {
          this.menuManager.setSyncStatus(false);
        }, 1000);
      });

      // Initialize share indicator manager.
      // 初始化分享指示器管理器。
      this.shareIndicatorManager = new ShareIndicatorManager(this)
      void this.shareIndicatorManager.initialize()

      // 4. Instantiate feature managers.
      // 4. 初始化功能管理器（实例化）。
      this.fileCloudPreview = new FileCloudPreview(this)
      this.fileHashManager = new FileHashManager(this)
      this.configHashManager = new ConfigHashManager(this)
      this.folderSnapshotManager = new FolderSnapshotManager(this)
      this.configManager = new ConfigManager(this)

      // 5. Initialize hashes and snapshots in parallel (expensive tasks).
      // 5. 并行初始化哈希和快照（耗时任务）。
      const initPromises: Promise<void>[] = [
        this.fileHashManager.initialize(),
        this.folderSnapshotManager.initialize()
      ]
      if (this.settings.configSyncEnabled) {
        initPromises.push(this.configHashManager.initialize())
      }
      await Promise.all(initPromises)

      // Crash recovery: restore persisted pending Maps, filtering out paths that no longer exist locally.
      // 崩溃恢复：从 localStorage 恢复持久化的 pending Map，过滤本地已不存在的路径。
      const allFiles = this.app.vault.getAllLoadedFiles()
      const existingPaths = new Set(allFiles.map(f => f.path))

      const restoredNoteModifies = this.localStorageManager.loadPending('pendingNoteModifies')
      for (const [path] of restoredNoteModifies) {
        if (!existingPaths.has(path)) restoredNoteModifies.delete(path)
      }
      if (restoredNoteModifies.size > 0) {
        this.pendingNoteModifies = restoredNoteModifies
        dump(`[Crash Recovery] Restored ${restoredNoteModifies.size} pendingNoteModifies`)
      } else {
        this.localStorageManager.clearPending('pendingNoteModifies')
      }

      const restoredUploadHashes = this.localStorageManager.loadPending('pendingUploadHashes')
      for (const [path] of restoredUploadHashes) {
        if (!existingPaths.has(path)) restoredUploadHashes.delete(path)
      }
      if (restoredUploadHashes.size > 0) {
        this.pendingUploadHashes = restoredUploadHashes
        dump(`[Crash Recovery] Restored ${restoredUploadHashes.size} pendingUploadHashes`)
      } else {
        this.localStorageManager.clearPending('pendingUploadHashes')
      }

      const restoredConfigModifies = this.localStorageManager.loadPending('pendingConfigModifies')
      // Config paths not filtered: getAllLoadedFiles excludes .obsidian/ paths; configModify re-reads files before sending and skips missing ones.
      // 配置文件不过滤路径：getAllLoadedFiles 不含 .obsidian/ 路径，且 configModify 发送前会重新读文件，文件不存在时自动跳过。
      if (restoredConfigModifies.size > 0) {
        this.pendingConfigModifies = restoredConfigModifies
        dump(`[Crash Recovery] Restored ${restoredConfigModifies.size} pendingConfigModifies`)
      } else {
        this.localStorageManager.clearPending('pendingConfigModifies')
      }

      // Clean up expired upload resume checkpoints (>20 min matches server session timeout).
      // 清理过期的断点续传 checkpoint（超过 20 分钟即视为过期，与服务端 session 超时一致）。
      const uploadCheckpointPrefix = `fns-${this.app.vault.getName()}-uploadSession-`
      const anyUploadCheckpointPattern = /^fns-.+-uploadSession-/
      const expireMs = 20 * 60 * 1000
      const now = Date.now()

      // Note: these entries live in window.localStorage and app.loadLocalStorage does not support iteration,
      // so window.localStorage is used here solely for cleanup.
      // 注意：这里需要清理的是 localStorage 中的项，由于 app.loadLocalStorage 不支持遍历，
      // 我们只能继续使用 window.localStorage，但仅限于清理。
      for (let i = window.localStorage.length - 1; i >= 0; i--) {
        const key = window.localStorage.key(i)
        if (key && (key.startsWith(uploadCheckpointPrefix) || anyUploadCheckpointPattern.test(key))) {
          try {
            const data = window.localStorage.getItem(key)
            const cp = JSON.parse(data || '{}') as { timestamp?: number }
            if (!cp.timestamp || now - cp.timestamp > expireMs) {
              window.localStorage.removeItem(key)
            }
          } catch {
            window.localStorage.removeItem(key)
          }
        }
      }

      if (this.fileHashManager.isReady()) {
        this.eventManager = new EventManager(this)
        void this.eventManager.registerEvents()
      }

      // 7. Refresh runtime settings (includes network probe, non-blocking).
      // 7. 刷新运行时设置（包含网络探测，不阻塞主流程）。
      void this.reloadServices()

      // 8. Listen for CSS/Theme changes.
      // 8. 监听外观变更。
      this.registerEvent(
        this.app.workspace.on("css-change", () => {
          this.menuManager?.refreshUpgradeBadge()
          this.shareIndicatorManager?.regenerateCss()
        })
      )

      // Apply mobile toast top CSS variable on startup.
      // 应用移动端 toast 高度 CSS 变量。
      this.applyMobileToastTop()

      // Restore the paths currently locked by an unresolved manual merge conflict.
      // 从本地存储还原当前处于手动合并冲突锁定状态的文件路径。
      const storedConflictedPaths = this.localStorageManager.getConflictedPaths()
      this.syncState.conflictedPaths = storedConflictedPaths
      // Prune stale records: when the conflicted note was deleted on another device the
      // local file is gone, so the entry can never be resolved and lingers as a ghost item.
      // 清理失效冲突记录：冲突笔记若已在其他端被删除，本地已无对应文件，
      // 该条目会永久残留在冲突列表中，且点击「去解决冲突」没有任何反馈。
      const staleConflictedPaths = this.syncState.pruneMissingConflicts(
        (conflictedPath) => this.app.vault.getFileByPath(conflictedPath) !== null,
        normalizePath
      )
      if (staleConflictedPaths.length > 0) {
        this.localStorageManager.setConflictedPaths(storedConflictedPaths)
        console.warn("[FastNoteSync] pruned stale conflict records:", staleConflictedPaths)
      }

      // Diagnostics: record the startup state after restoring/pruning conflicts (independent of the debug log toggle, existing fields only).
      // 诊断缓冲：在恢复并清理失效冲突记录之后记录本次启动状态（不依赖调试日志开关，仅上游现有字段）。
      recordStartupState(this)
    })
  }

  /**
   * Cleans up timers, active syncs, watchers, and pending hash/snapshot writes when the plugin unloads.
   * 插件卸载时清理计时器、进行中的同步、监听器以及防抖累积的哈希/快照写入。
   */
  onunload() {
    // Clear redaction context so the plugin reference is not retained after unload.
    // 清除脱敏上下文，避免卸载后继续持有插件引用。
    setDiagnosticRedactionContext(null)
    // Cancel active syncs and reset runtime state.
    // 取消当前正在进行的同步，重置运行时状态。
    cancelSync(this)
    abortAllFileOperations(this)
    this.localStorageManager?.stopWatch()
    this.shareIndicatorManager?.unload()
    this.menuManager?.unload()
    // Clear module-level config reload timer to prevent callbacks after unload.
    // 清理配置重载模块级计时器，避免插件卸载后仍触发回调。
    cleanupConfigReloadTimer()
    // Flush debounced hash/snapshot writes before unload to avoid data loss.
    // 卸载前强制落盘防抖累积的哈希/快照写入，避免丢失。
    this.fileHashManager?.flush()
    this.configHashManager?.flush()
    this.folderSnapshotManager?.flush()
    // Unregister file events and disconnect services.
    // 取消注册文件事件。
    void this.reloadServices(false)
    this.updateStatusBar("")
  }

  /**
   * Loads plugin settings from storage and migrates legacy fields and rule formats.
   * 从存储加载插件设置，并迁移旧版字段与规则格式。
   */
  async loadSettings() {
    const data = await this.loadData() as LegacySettings | null
    this.settings = Object.assign({}, DEFAULT_SETTINGS, data)

    let hasMigration = false

    // Load order matters: load vault before api/token because getMetadata's legacy-key migration
    // reads this.settings.vault (the remote vault name) to look up old keys.
    // 注意加载顺序：先 vault，再 api/token。getMetadata 的历史键迁移会用到 this.settings.vault
    // （远端库名）来回溯旧键，因此必须先把 vault 装载好，否则 token 的迁移兜底拿不到远端库名。

    // 1. Load Vault (LocalStorage cache > data.json fallback).
    // 1. 处理 Vault（LocalStorage 缓存 > data.json 兜底）。
    const vault = await loadVault(this.app, this, data?.vault);
    this.settings.vault = vault || this.app.vault.getName();

    // 2. Load API URL (LocalStorage cache > data.json fallback).
    // 2. 处理 API URL（LocalStorage 缓存 > data.json 兜底）。
    const api = await loadApiUrl(this.app, this, data?.api);
    this.settings.api = api;
    this.runApi = api;
    this.runWsApi = api ? api.replace(/^http/, "ws") : "";

    // 3. Load API Token (LocalStorage cache > data.json fallback; obfuscated in data.json).
    // 3. 处理 API Token（LocalStorage 缓存 > data.json 兜底；data.json 里为混淆形式）。
    const apiToken = await loadApiToken(this.app, this, data?.apiToken);
    this.settings.apiToken = apiToken;

    // 4. Load auto-redirect setting (LocalStorage > data.json).
    // 4. 处理自动重定向设置（LocalStorage > data.json）。
    const autoRedirect = await loadAutoRedirect(this.app, this, data?.autoRedirectEnabled);
    this.settings.autoRedirectEnabled = autoRedirect;

    // 4.1 Load WS pre-probe setting (LocalStorage > data.json).
    // 4.1 处理 WS 前探测设置（LocalStorage > data.json）。
    const wsPreProbe = await loadWsPreProbe(this.app, this, data?.wsPreProbeEnabled);
    this.settings.wsPreProbeEnabled = wsPreProbe;

    // Trigger one save when:
    // - data.json still contains legacy fields kept only in LocalStorage (autoRedirect/wsPreProbe)
    // - Connection config exists in memory/LocalStorage but is not yet backed up in data.json
    // 触发一次保存的场景：
    // - data.json 仍留有需迁出的旧字段（autoRedirect/wsPreProbe 仍走 LocalStorage，不再写 data.json）
    // - 连接配置已在内存/LocalStorage 但 data.json 尚未持久兜底（首次升级到「data.json 混淆兜底 + LocalStorage 缓存」双写）
    const dataMissingConn =
      (!!this.settings.apiToken && data?.apiToken !== obfuscateToken(this.app, this.settings.apiToken)) ||
      (!!this.settings.api && data?.api !== this.settings.api) ||
      (!!this.settings.vault && data?.vault !== this.settings.vault);
    if (data && (data.autoRedirectEnabled !== undefined || data.wsPreProbeEnabled !== undefined)) {
      hasMigration = true;
    }
    if (dataMissingConn) {
      hasMigration = true;
    }

    // Data migration and cleanup: normalize rule formats to JSON.
    // 数据迁移与清理：统一规则格式为 JSON。

    // 1. Handle sync exclude folders (syncExcludeFolders).
    // 1. 处理同步排除文件夹 (syncExcludeFolders)。
    const pluginSelfDir = getPluginDir(this);
    const internalExcludes = this.localStorageManager.getInternalExcludes();
    const folderRules = parseRules(this.settings.syncExcludeFolders)
    const initialFolderRulesStr = this.settings.syncExcludeFolders;

    // Migration: move plugin-directory rules from data.json into LocalStorage.
    // 迁移：如果 data.json 中包含插件目录规则，则移动到 LocalStorage。
    if (data && data.syncExcludeFolders) {
      const rawRules = parseRules(data.syncExcludeFolders);
      const toMove = rawRules.filter(r => isPathMatch(r.pattern, pluginSelfDir));
      if (toMove.length > 0) {
        toMove.forEach(rule => {
          if (!internalExcludes.some(ir => ir.pattern === rule.pattern)) {
            internalExcludes.push(rule);
          }
        });
        this.localStorageManager.setInternalExcludes(internalExcludes);
        hasMigration = true;
      }
    }

    // Migrate legacy config exclusions (configExclude).
    // 迁移旧版配置排除 (configExclude)。
    if (data && data.configExclude) {
      const oldConfigRules = parseRules(data.configExclude)
      oldConfigRules.forEach(oldRule => {
        if (!folderRules.some(r => r.pattern === oldRule.pattern)) {
          folderRules.push(oldRule)
        }
      })
      delete (this.settings as PluginSettings & { configExclude?: unknown }).configExclude
      hasMigration = true
    }

    // Automatically add this plugin's own directory and core config exclusions only during clean install (no legacy data).
    // 仅在首次安装（无旧数据）时自动添加插件自身目录及核心配置排除。
    if (!data) {
      const defaultExcludes = [
        `${pluginSelfDir}/data.json`,
        `${pluginSelfDir}/configHashMap.json`,
        `${pluginSelfDir}/fileHashMap.json`,
        `${pluginSelfDir}/folderSnapshot.json`,
        `${this.app.vault.configDir}/community-plugins.json`,
      ];
      defaultExcludes.forEach(pattern => {
        if (!folderRules.some(r => r.pattern === pattern)) {
          folderRules.push({ pattern: pattern, caseSensitive: false });
        }
      });
    }

    // Ensure internal exclusion rules are always included at runtime and serialize the final string.
    // 确保运行时始终包含内部排除规则，并计算最终规则字符串。
    const externalRules = folderRules.filter(r => !isPathMatch(r.pattern, pluginSelfDir));
    const mergedRules = [...externalRules, ...internalExcludes];
    const finalFolderRulesStr = stringifyRules(mergedRules);

    // Change detection: rule content changed or legacy non-JSON format needs migration.
    // 变更检测：规则内容变化 或 需要格式迁移（非空且不以 [ 开头）。
    const needsFolderFormatMigration = initialFolderRulesStr && !initialFolderRulesStr.startsWith("[");
    if (finalFolderRulesStr !== initialFolderRulesStr || needsFolderFormatMigration) {
      this.settings.syncExcludeFolders = finalFolderRulesStr;
      hasMigration = true;
    }

    // 2. Handle sync exclude whitelist (syncExcludeWhitelist).
    // 2. 处理同步白名单 (syncExcludeWhitelist)。
    const whitelistRules = parseRules(this.settings.syncExcludeWhitelist)
    const initialWhitelistStr = this.settings.syncExcludeWhitelist;

    // Migrate legacy whitelist (configExcludeWhitelist).
    // 迁移旧版白名单 (configExcludeWhitelist)。
    if (data && data.configExcludeWhitelist) {
      const oldWhitelistRules = parseRules(data.configExcludeWhitelist)
      oldWhitelistRules.forEach(oldRule => {
        if (!whitelistRules.some(r => r.pattern === oldRule.pattern)) {
          whitelistRules.push(oldRule)
        }
      })
      delete (this.settings as PluginSettings & { configExcludeWhitelist?: unknown }).configExcludeWhitelist
      hasMigration = true
    }

    const finalWhitelistStr = stringifyRules(whitelistRules);
    const needsWhitelistFormatMigration = initialWhitelistStr && !initialWhitelistStr.startsWith("[");
    if (finalWhitelistStr !== initialWhitelistStr || needsWhitelistFormatMigration) {
      this.settings.syncExcludeWhitelist = finalWhitelistStr;
      hasMigration = true;
    }

    // 3. Handle extension exclusions (syncExcludeExtensions) — normalize format.
    // 3. 处理扩展名排除 (syncExcludeExtensions) — 确保格式统一。
    const initialExtStr = this.settings.syncExcludeExtensions;
    if (initialExtStr && !initialExtStr.startsWith("[")) {
      const extRules = parseRules(initialExtStr)
      this.settings.syncExcludeExtensions = stringifyRules(extRules)
      hasMigration = true
    }

    // 4. Migrate legacy notice setting (showSyncNotice).
    // 4. 迁移旧版通知设置 (showSyncNotice)。
    if (data && data.showSyncNotice !== undefined) {
      if (data.isShowNotice === undefined) {
        this.settings.isShowNotice = data.showSyncNotice
      }
      delete (this.settings as PluginSettings & { showSyncNotice?: unknown }).showSyncNotice
      hasMigration = true
    }

    // 5. Migration for log setting.
    // 5. 处理日志设置迁移。
    if (data && typeof data.logEnabled === "boolean") {
      this.settings.logEnabled = data.logEnabled ? "console" : "off"
      hasMigration = true
    }

    if (hasMigration) {
      await this.saveSettings()
    }
  }

  private applyingExternalSettings = false
  private externalSettingsDirty = false

  /**
   * Reloads settings after external file changes while preventing save feedback loops.
   * 在外部修改配置文件后重新加载设置，并避免触发无限保存循环。
   */
  async onExternalSettingsChange() {
    dump("onExternalSettingsChange")
    // Saving unconditionally rewrote data.json (and the token cache) on every external change.
    // With iCloud or config sync touching data.json, that write could raise another external
    // change, producing a continuous save loop. Save only when the loaded settings differ.
    // A change arriving while one is being applied is not dropped: it is applied once more
    // afterwards. The rerun saves only if the file still differs, so the loop stays bounded.
    // 此前每次外部变更都会无条件重写 data.json（及 token 缓存）；当 iCloud 或配置同步触碰
    // data.json 时，该写入可能再次触发外部变更形成死循环。现在仅当加载结果确有差异时才保存。
    // 应用过程中若再次收到变更不会丢弃，而是在完成后再执行一次，且仅在仍有差异时写入，确保有界。
    if (this.applyingExternalSettings) {
      this.externalSettingsDirty = true
      return
    }
    this.applyingExternalSettings = true
    try {
      do {
        this.externalSettingsDirty = false
        const before = JSON.stringify(this.settings)
        await this.loadSettings()
        if (JSON.stringify(this.settings) !== before) {
          await this.saveSettings()
        }
      } while (this.externalSettingsDirty)
    } finally {
      this.applyingExternalSettings = false
    }
  }

  /**
   * Persists plugin settings to data.json and dual-writes connection config to LocalStorage cache.
   * 将插件设置持久化至 data.json，并将连接配置双写至 LocalStorage 缓存。
   */
  async saveSettings() {
    if (this.settings.api && this.settings.apiToken) {
      // Strip trailing slashes.
      // 去除尾部斜杠。
      this.settings.api = this.settings.api.replace(/\/+$/, "")
    }
    this.fileHashManager?.cleanupExcludedHashes()
    this.configHashManager?.cleanupExcludedHashes()
    // FolderHashManager has no cleanupExcludedHashes yet, but filters automatically during init.
    // 文件夹暂未实现 cleanupExcludedHashes，但 FolderHashManager 初始化时会自动过滤。

    // Split rules: store plugin-directory rules in LocalStorage and the rest in data.json.
    // 拆分规则：将匹配插件自身目录的规则存入 LocalStorage，其余存入 data.json。
    const pluginSelfDir = getPluginDir(this);
    const allRules = parseRules(this.settings.syncExcludeFolders);
    const internalRules = allRules.filter(r => isPathMatch(r.pattern, pluginSelfDir));
    const externalRules = allRules.filter(r => !isPathMatch(r.pattern, pluginSelfDir));

    this.localStorageManager.setInternalExcludes(internalRules);

    // Keep autoRedirectEnabled and wsPreProbeEnabled solely in LocalStorage, not in data.json.
    // autoRedirectEnabled / wsPreProbeEnabled 仍只走 LocalStorage，不入 data.json。
    const { apiToken, api, vault, autoRedirectEnabled, wsPreProbeEnabled, ...restSettings } = this.settings;

    // --- Dual-write connection config: LocalStorage (cache) + data.json (durable fallback) ---
    // On iOS, Obsidian's LocalStorage lives in webview storage and can be evicted under pressure;
    // writing connection config to data.json as well (token obfuscated) keeps it recoverable across devices.
    // Empty-value guard: if an unrelated save occurs while memory holds an empty value, keep the existing
    // non-empty stored value rather than overwriting it.
    // --- 连接配置持久化：LocalStorage(缓存) + data.json(持久兜底) 双写 ---
    // iOS 上 Obsidian 的 LocalStorage 是 webview 存储，系统在存储压力下会清掉；连接配置若只存这里，
    // 被清后 api/token/vault 同时消失且无处恢复 → 手机端「配好、用一阵、同步设置全丢、无法同步」。
    // 因此同时把连接配置写进 data.json（随库文件持久、不被 iOS 清、可跨设备），token 以混淆形式落盘（不明文）。
    // 空值兜底：saveSettings 会被 onExternalSettingsChange 及每次无关开关触发，一旦此刻内存值因偶发读空为空，
    // 沿用存储中已有的非空值，绝不用空覆盖好值（重置按钮走独立备份/恢复流程，不受影响）。
    const storedTokenEnc = (this.localStorageManager.getMetadata("apiToken") as string) || "";
    const storedApi = (this.localStorageManager.getMetadata("apiUrl") as string) || "";
    const storedVault = (this.localStorageManager.getMetadata("vault") as string) || "";

    // 1) Write LocalStorage cache (skip when in-memory value is empty and storage already has a value).
    // 1) 写 LocalStorage 缓存（内存值为空且存储已有非空值时跳过）。
    if (apiToken || !storedTokenEnc) {
      await saveApiToken(this.app, this, apiToken || "");
    }
    if (api || !storedApi) {
      await saveApiUrl(this.app, this, api || "");
    }
    if (vault || !storedVault) {
      await saveVault(this.app, this, vault || "");
    }
    await saveAutoRedirect(this.app, this, autoRedirectEnabled || false);
    await saveWsPreProbe(this.app, this, wsPreProbeEnabled !== false);

    // 2) Compute data.json fallback values: prefer valid in-memory values, otherwise reuse LocalStorage.
    //    Empty is only written when both memory and LocalStorage are empty.
    // 2) 计算 data.json 兜底值：优先用内存有效值，否则沿用 LocalStorage 里已有的（token 存混淆串）
    //    三者同时为空才会写空——此时 LocalStorage 与内存皆空，说明确实无配置，不构成误删。
    const persistTokenEnc = apiToken ? obfuscateToken(this.app, apiToken) : storedTokenEnc;
    const persistApi = api || storedApi;
    const persistVault = vault || storedVault;

    const settingsToSave = {
      ...restSettings,
      syncExcludeFolders: stringifyRules(externalRules),
      apiToken: persistTokenEnc,
      api: persistApi,
      vault: persistVault,
    };

    await this.saveData(settingsToSave)
  }

  /**
   * Saves plugin settings and immediately reloads sync services.
   * 保存插件设置并立即重新加载同步服务。
   * @param setItem Optional identifier of the setting item that changed / 可选的变更设置项标识
   */
  async saveAndReloadServices(setItem: string = "") {
    await this.saveSettings()
    this.reloadServices(true, setItem)
  }

  /**
   * Reloads runtime API endpoints, WebSocket registration, and transient sync state.
   * 重新加载运行时 API 地址、WebSocket 注册状态与临时同步状态。
   * @param forceRegister Whether to register/connect WebSocket when configured / 配置完整时是否强制注册并连接 WebSocket
   * @param setItem Optional identifier of the setting item that triggered reload / 可选的触发重载的设置项标识
   */
  reloadServices(forceRegister: boolean = true, setItem: string = "") {
    if (setItem === "api" || !this.runApi) {
      this.runApi = this.settings.api;
      this.runWsApi = this.settings.api ? this.settings.api.replace(/^http/, "ws") : "";
    }

    if (forceRegister && this.settings.api && this.settings.apiToken) {
      const runRegister = () => {
        if (this.wsSettingChange) {
          this.websocket?.unRegister()
          this.wsSettingChange = false
        }

        if (this.websocket?.isRegister) {
          void this.websocket?.register()
        }

        if (this.syncTimer) {
          window.clearTimeout(this.syncTimer)
        }
        // Trigger initial sync test when connected for the first time.
        // 用于首次同步测试。
        if (this.isFirstSync && this.websocket?.isAuth) {
          this.syncTimer = window.setTimeout(() => {
            if (setItem == "syncEnabled" && this.settings.syncEnabled) {
              void handleSync(this, false, "note")
            } else if (setItem == "configSyncEnabled" && this.settings.configSyncEnabled) {
              void handleSync(this, false, "config")
            }
            this.syncTimer = null
          }, 2000)
        }
      };

      const needProbe = this.settings.autoRedirectEnabled || this.settings.wsPreProbeEnabled;
      if (needProbe) {
        // 1. Pre-probe API redirects and update runApi asynchronously in the background.
        // 1. 前置探测跳转，更新 runApi（后台异步执行）。
        this.api?.probeApiRedirect().then(() => {
          runRegister();
        }).catch(e => {
          dumpError("Fast Note Sync: Background API probe failed", e)
        })
      } else {
        runRegister();
      }
      this.ignoredFiles = new Set()
      this.ignoredConfigFiles = new Set()
      this.lastSyncMtime = new Map()
      this.lastSyncPathDeleted = new Set()
      this.lastSyncPathRenamed = new Set()
      this.fileDownloadSessions = new Map()
    } else {
      this.websocket?.unRegister()
      this.ignoredFiles = new Set()
      this.ignoredConfigFiles = new Set()
      this.lastSyncMtime.clear()
      this.lastSyncPathDeleted.clear()
      this.lastSyncPathRenamed.clear()
      this.fileDownloadSessions.clear()
      this.updateStatusBar("")
    }

    setLogEnabled(this.settings.logEnabled || "off")
  }

  /**
   * Gets the current hotkey string assigned to a plugin command (linked with system hotkeys).
   * 获取命令当前的快捷键字符串（与系统热键联动）。
   * @param commandId Plugin command ID without manifest prefix / 不含插件前缀的命令 ID
   * @returns Formatted hotkey string, or empty string if unset / 格式化后的快捷键字符串，未设置时返回空串
   */
  getCommandHotkey(commandId: string): string {
    const fullId = `${this.manifest.id}:${commandId}`;
    const hotkeyManager = (this.app as unknown as { hotkeyManager?: { getHotkeys(id: string): { modifiers: string[]; key: string }[]; getDefaultHotkeys(id: string): { modifiers: string[]; key: string }[] } }).hotkeyManager;
    let hotkeys = hotkeyManager?.getHotkeys(fullId);

    // Fall back to default hotkeys when no custom hotkey is set.
    // 如果没有自定义热键，尝试获取默认热键。
    if (!hotkeys || hotkeys.length === 0) {
      hotkeys = hotkeyManager?.getDefaultHotkeys(fullId);
    }

    if (hotkeys && hotkeys.length > 0) {
      const { modifiers, key } = hotkeys[0];
      const parts = [...modifiers];
      if (key) parts.push(key.toUpperCase());
      return parts.join("+");
    }
    return "";
  }

  /**
   * Sets the hotkey string assigned to a plugin command (linked with system hotkeys).
   * 设置命令的快捷键（与系统热键联动）。
   * @param commandId Plugin command ID without manifest prefix / 不含插件前缀的命令 ID
   * @param shortcutStr Shortcut string such as "Mod+Shift+S" / 快捷键字符串，例如 "Mod+Shift+S"
   */
  async setCommandHotkey(commandId: string, shortcutStr: string) {
    const fullId = `${this.manifest.id}:${commandId}`;
    const parts = shortcutStr.split("+");
    const modifiers = parts.filter(p => ["Mod", "Ctrl", "Alt", "Shift", "Meta"].includes(p));
    const key = parts.find(p => !["Mod", "Ctrl", "Alt", "Shift", "Meta"].includes(p));

    const hotkey = { modifiers, key: key || "" };
    const hotkeyManager = (this.app as unknown as { hotkeyManager?: { setHotkeys(id: string, hotkeys: { modifiers: string[]; key: string }[]): Promise<void> } }).hotkeyManager;
    await hotkeyManager?.setHotkeys(fullId, [hotkey]);
  }

  /**
   * Updates the runtime API base URL when a 301/302 redirect is detected.
   * 当检测到 301/302 重定向时更新运行时 API 基准地址。
   * @param newBaseUrl New base URL using http/https / 新的基准地址（http/https）
   */
  updateRuntimeApi(newBaseUrl: string) {
    const cleanUrl = newBaseUrl.replace(/\/+$/, "");
    if (this.runApi === cleanUrl) return;

    dump(`Updating runtime API due to redirect: ${this.runApi} -> ${cleanUrl}`);
    this.runApi = cleanUrl;
    // Update the WebSocket URL in sync.
    // 同步更新 WS 地址。
    this.runWsApi = cleanUrl.replace(/^http/, "ws");

  }

  /**
   * Opens, reveals, or collapses the sync log sidebar view, optionally filtering to failed entries.
   * 打开、显示或折叠同步日志侧边栏视图，并可选地仅筛选失败记录。
   * @param onlyFailed Whether to activate the failed-only filter / 是否启用仅显示失败记录的筛选器
   */
  async activateLogView(onlyFailed?: boolean) {
    const { workspace } = this.app;
    const rightSplit = workspace.rightSplit;
    const leaves = workspace.getLeavesOfType(SYNC_LOG_VIEW_TYPE);

    if (onlyFailed) {
      // Consumed once by a freshly-mounted log view on open; an already-mounted view switches
      // immediately via the workspace event triggered below.
      // 供尚未挂载的新日志视图在 onOpen 时消费一次；已挂载的视图则靠下方的 workspace 事件即时切换。
      SyncLogManager.getInstance().requestOnlyFailedFilter();
      workspace.trigger('fns:log-view-set-only-failed');
    }

    if (leaves.length > 0) {
      const leaf = leaves[0];
      // Check if the current log panel is fully visible: 1. Right sidebar is not collapsed 2. The log view's container element is shown in the DOM.
      // 检查当前日志面板是否处于完全可见状态：1. 右侧边栏未折叠 2. 日志视图的容器元素在 DOM 中是显示状态。
      const isVisible = !rightSplit.collapsed && leaf.view.containerEl.isShown();

      if (isVisible) {
        // If already visible and active, collapse the right sidebar to "hide" it, keeping React state without destroying the view.
        // 如果已经显示且处于活动状态，则折叠右侧栏以“隐藏”它，避免销毁视图保留 React 状态。
        rightSplit.collapse();
      } else {
        // If hidden by other tabs or the right sidebar is collapsed, reveal it and expand right sidebar.
        // 如果被遮挡或右侧栏已折叠，则重新激活并展开右侧栏。
        void workspace.revealLeaf(leaf);
        rightSplit.expand();
      }
    } else {
      // Otherwise, create a new leaf, set view state, and expand the right sidebar.
      // 否则创建新的叶子节点，设置视图状态，并展开右侧栏。
      const leaf = workspace.getRightLeaf(false);
      await leaf?.setViewState({ type: SYNC_LOG_VIEW_TYPE, active: true });
      if (leaf) {
        void workspace.revealLeaf(leaf);
        rightSplit.expand();
      }
    }
  }

  /**
   * Opens the recycle bin modal view.
   * 打开回收站模态框视图。
   */
  async activateRecycleBinView() {
    new RecycleBinModal(this.app, this).open();
  }

  /**
   * Opens Obsidian settings and navigates directly to this plugin's settings tab.
   * 打开 Obsidian 设置面板并直接跳转至本插件的设置选项卡。
   */
  activateSettings() {
    const appWithInternal = this.app as AppWithInternal;
    if (appWithInternal.setting) {
      appWithInternal.setting.open();
      appWithInternal.setting.openTabById(this.manifest.id);
    }
  }

}
