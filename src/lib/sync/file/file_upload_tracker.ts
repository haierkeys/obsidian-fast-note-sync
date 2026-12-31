import { TFile, normalizePath } from "obsidian";
import { dumpError } from "../../utils/helpers";
import { SyncLogManager } from "../sync_log_manager";
import type FastSync from "../../../main";
import type { SyncLifecycleParticipant } from "../sync_runtime";
import { getPluginUnloading } from "./file_runtime";

/**
 * Active upload task state.
 * 活跃上传任务状态。
 */
export interface ActiveUploadState {
  /**
   * Whether this upload was cancelled.
   * 是否已被取消（删除/重命名/断线）。
   */
  cancelled: boolean;
  /**
   * Resume checkpoint storage key.
   * 断点续传 checkpoint 键名。
   */
  checkpointKey?: string;
}

/**
 * Snapshot of attachment bytes actually sent, awaiting FileUploadAck.
 * 已发送待 FileUploadAck 确认的附件字节快照。
 */
export interface SentFileUploadSnapshot {
  /**
   * Hash of the bytes actually sent.
   * 实际发送字节的哈希。
   */
  hash: string;
  retryManifest?: string;
  mtime?: number;
  size?: number;
}

/**
 * Per-path cap for sent upload snapshots awaiting acknowledgement.
 * 单路径待确认上传快照上限。
 */
const SENT_UPLOAD_QUEUE_LIMIT = 32;

/**
 * Attachment upload tracker: manages active uploads, sessionId <-> path mappings,
 * ACK timeout timers, bounded retries, and owning sync contexts.
 * 附件上传会话追踪器：管理活跃上传任务、sessionId <-> path 双向映射、
 * ACK 超时定时器、有限重试次数与所属同步上下文。
 */
export class FileUploadTracker implements SyncLifecycleParticipant {
  private readonly activeUploads = new Map<string, ActiveUploadState>();
  private readonly sessionIdToPath = new Map<string, string>();
  private readonly pathToSessionId = new Map<string, string>();
  private readonly ackTimers = new Map<string, number>();
  private readonly retries = new Map<string, number>();
  private readonly contexts = new Map<string, string | null>();
  private readonly sentUploads = new Map<string, SentFileUploadSnapshot[]>();

  /**
   * Clear all upload tracking state on disconnect.
   * 断线时清理全部上传追踪状态。
   */
  onDisconnect(): void {
    this.clearAll();
  }

  /**
   * Clear all upload tracking state and ACK timers on manual cancelSync.
   * 手动取消同步时清理全部上传追踪状态与定时器。
   */
  onCancel(): void {
    this.clearAll();
  }

  /**
   * Register bidirectional path <-> sessionId mapping, replacing any previous session for the path.
   * 注册路径与上传会话 ID 的双向映射（自动替换同路径旧会话）。
   * @param path File path / 文件路径
   * @param sessionId Upload session ID / 上传会话 ID
   */
  registerSession(path: string, sessionId: string): void {
    const previousSession = this.pathToSessionId.get(path);
    if (previousSession) this.sessionIdToPath.delete(previousSession);
    this.sessionIdToPath.set(sessionId, path);
    this.pathToSessionId.set(path, sessionId);
  }

  /**
   * Check whether a session ID is currently registered.
   * 检查指定会话 ID 是否已注册。
   * @param sessionId Upload session ID / 上传会话 ID
   * @returns True if registered / 若已注册则返回 true
   */
  hasSession(sessionId: string): boolean {
    return this.sessionIdToPath.has(sessionId);
  }

  /**
   * Look up the file path associated with an upload session ID.
   * 根据上传会话 ID 查询对应的文件路径。
   * @param sessionId Upload session ID / 上传会话 ID
   * @returns Associated file path if found / 对应的文件路径（若存在）
   */
  getPathBySession(sessionId: string): string | undefined {
    return this.sessionIdToPath.get(sessionId);
  }

  /**
   * Look up the active upload session ID for a file path.
   * 根据文件路径查询对应的活跃上传会话 ID。
   * @param path File path / 文件路径
   * @returns Associated session ID if found / 对应的会话 ID（若存在）
   */
  getSessionByPath(path: string): string | undefined {
    return this.pathToSessionId.get(path);
  }

  /**
   * Check whether a file path currently has an active upload state.
   * 检查指定路径当前是否有活跃上传任务。
   * @param path File path / 文件路径
   * @returns True if an active upload exists / 若存在活跃上传任务则返回 true
   */
  /** Whether bytes for this path are still awaiting FileUploadAck. */
  hasSentUpload(path: string): boolean {
    return (this.sentUploads.get(path)?.length ?? 0) > 0;
  }

  hasActiveUpload(path: string): boolean {
    return this.activeUploads.has(path);
  }

  /**
   * Record the active upload state for a file path.
   * 记录指定路径的活跃上传任务状态。
   * @param path File path / 文件路径
   * @param state Active upload state object / 活跃上传任务状态对象
   */
  setActiveUpload(path: string, state: ActiveUploadState): void {
    this.activeUploads.set(path, state);
  }

  /**
   * Remove the active upload entry only if it still matches the given state instance.
   * 仅当当前记录与传入状态对象为同一实例时移除活跃上传条目。
   * @param path File path / 文件路径
   * @param state Expected active upload state instance / 预期的活跃上传状态实例
   */
  clearActiveUploadIfSame(path: string, state: ActiveUploadState): void {
    if (this.activeUploads.get(path) === state) {
      this.activeUploads.delete(path);
    }
  }

  /**
   * Bind the owning sync context identifier to a file path.
   * 为文件路径绑定所属的同步上下文标识。
   * @param path File path / 文件路径
   * @param context Active sync context identifier or null / 活跃同步上下文标识或 null
   */
  setContext(path: string, context: string | null): void {
    this.contexts.set(path, context);
  }

  /**
   * Clear any armed ACK timeout timer for a file path.
   * 清除指定路径已设置的 ACK 超时定时器。
   * @param path File path / 文件路径
   */
  clearAckTimer(path: string): void {
    const timer = this.ackTimers.get(path);
    if (timer !== undefined) window.clearTimeout(timer);
    this.ackTimers.delete(path);
  }

  /**
   * Clear retry count and sync context metadata for a file path.
   * 清除指定路径的重试计数与同步上下文元数据。
   * @param path File path / 文件路径
   */
  clearPathMeta(path: string): void {
    this.retries.delete(path);
    this.contexts.delete(path);
  }

  /**
   * Record a sent upload snapshot for a path (FIFO, bounded per path).
   * 记录指定路径的待确认上传快照（FIFO，单路径有上限）。
   * @param path File path / 文件路径
   * @param snapshot Snapshot of the bytes sent / 已发送字节的快照
   */
  recordSentUpload(path: string, snapshot: SentFileUploadSnapshot): void {
    const key = normalizePath(path);
    let queue = this.sentUploads.get(key);
    if (!queue) {
      queue = [];
      this.sentUploads.set(key, queue);
    }
    queue.push(snapshot);
    if (queue.length > SENT_UPLOAD_QUEUE_LIMIT) queue.shift();
  }

  /**
   * Take the oldest sent snapshot for a path.
   * 取走指定路径最早的待确认上传快照。
   * @param path File path / 文件路径
   * @returns Oldest snapshot if present / 最早的快照（若存在）
   */
  takeSentUpload(path: string): SentFileUploadSnapshot | undefined {
    const key = normalizePath(path);
    const queue = this.sentUploads.get(key);
    if (!queue) return undefined;
    const snapshot = queue.shift();
    if (queue.length === 0) this.sentUploads.delete(key);
    return snapshot;
  }

  /**
   * Remove a specific sent snapshot when that upload fails or is cancelled.
   * 上传失败或被取消时移除指定的发送快照。
   * @param path File path / 文件路径
   * @param snapshot Snapshot to remove / 要移除的快照
   */
  removeSentUpload(path: string, snapshot: SentFileUploadSnapshot): void {
    const key = normalizePath(path);
    const queue = this.sentUploads.get(key);
    if (!queue) return;
    const index = queue.indexOf(snapshot);
    if (index >= 0) queue.splice(index, 1);
    if (queue.length === 0) this.sentUploads.delete(key);
  }

  /**
   * Drop all sent snapshots for a path (remote overwrite, delete or rename landed).
   * 清空指定路径的全部发送快照（远端覆盖、删除或改名已落地）。
   * @param path File path / 文件路径
   */
  clearSentUploadsForPath(path: string): void {
    this.sentUploads.delete(normalizePath(path));
  }

  /**
   * Drop all sent snapshots (disconnect, cancel or unload).
   * 清空全部发送快照（断线、取消同步或卸载时）。
   */
  clearSentUploads(): void {
    this.sentUploads.clear();
  }

  /**
   * Clear timer, active upload, and session mapping for a path.
   * 清理指定路径的活跃上传、定时器与会话映射。
   * @param path File path / 文件路径
   */
  clearTracking(path: string): void {
    this.clearAckTimer(path);
    const active = this.activeUploads.get(path);
    if (active) active.cancelled = true;
    this.activeUploads.delete(path);
    const id = this.pathToSessionId.get(path);
    if (id) this.sessionIdToPath.delete(id);
    this.pathToSessionId.delete(path);
  }

  /**
   * Cancel an upload superseded by a local delete or rename and settle its sync-page item.
   * 取消被本地删除或重命名取代的活跃上传，并结算其所属同步页条目。
   * @param path File path / 文件路径
   * @param plugin Plugin instance / 插件实例
   * @returns True if an active upload was found and cancelled / 若找到并取消了活跃上传则返回 true
   */
  cancelActive(path: string, plugin: FastSync): boolean {
    const active = this.activeUploads.get(path);
    if (!active) return false;

    active.cancelled = true;
    const checkpointKey = active.checkpointKey;
    const pageIndex = plugin.syncState.pendingFilePushPageIndex.get(path);
    plugin.syncState.pendingFilePushPageIndex.delete(path);
    this.clearTracking(path);
    this.clearPathMeta(path);
    this.clearSentUploadsForPath(path);
    if (checkpointKey) {
      try {
        plugin.app.saveLocalStorage(checkpointKey, null);
      } catch {
        // Ignore localStorage cleanup errors
        // 忽略本地存储清理失败
      }
    }
    plugin.concurrencyLimiter.releaseSlot(path);
    if (pageIndex !== undefined) plugin.recordSyncCompleted("file", pageIndex);
    return true;
  }

  /**
   * Arm or reset the 60s upload ACK timeout timer.
   * 启动或重置上传 ACK 超时定时器（60s）。
   * @param path File path / 文件路径
   * @param plugin Plugin instance / 插件实例
   * @param onRetry Retry callback invoked on recovery / 恢复时调用的重试回调
   */
  armAckTimeout(
    path: string,
    plugin: FastSync,
    onRetry: (file: TFile, plugin: FastSync) => Promise<void>,
  ): void {
    this.clearAckTimer(path);
    this.ackTimers.set(
      path,
      window.setTimeout(() => this.recoverUpload(path, plugin, onRetry), 60000),
    );
  }

  /**
   * Bounded recovery retry (up to 2 attempts) on expired session or missing ACK.
   * 上传会话失效或 ACK 超时后的有限重试恢复（最多 2 次）。
   * @param path File path / 文件路径
   * @param plugin Plugin instance / 插件实例
   * @param onRetry Retry callback invoked with the current local file / 传入当前本地文件的重试回调
   */
  recoverUpload(
    path: string,
    plugin: FastSync,
    onRetry: (file: TFile, plugin: FastSync) => Promise<void>,
  ): void {
    const context = this.contexts.get(path);
    this.clearTracking(path);
    this.clearSentUploadsForPath(path);
    plugin.concurrencyLimiter.releaseSlot(path);
    if (getPluginUnloading() || !plugin.websocket.isOpen || context !== plugin.syncState.activeSyncContext) return;
    const attempts = (this.retries.get(path) || 0) + 1;
    this.retries.set(path, attempts);
    const file = plugin.app.vault.getFileByPath(path);
    if (attempts > 2 || !file) {
      plugin.fileSyncTasks.failed++;
      const page = plugin.syncState.pendingFilePushPageIndex.get(path);
      plugin.syncState.pendingFilePushPageIndex.delete(path);
      plugin.recordSyncCompleted("file", page);
      SyncLogManager.getInstance().addLog(
        "receive",
        "FileUpload",
        "Upload acknowledgement unavailable after bounded retries",
        "error",
        path,
      );
      return;
    }
    // Recheck current local content; never reuse an expired session or stale bytes.
    // 重新校验当前本地内容，绝不复用过期会话或陈旧字节。
    void onRetry(file, plugin).catch((error) => {
      dumpError("Upload recovery failed", error);
      this.recoverUpload(path, plugin, onRetry);
    });
  }

  /**
   * Clear all tracked uploads, sessions, retries, timers, and sent snapshots.
   * 清空全部上传队列追踪状态、会话、重试、定时器与发送快照。
   */
  clearAll(): void {
    for (const timer of this.ackTimers.values()) window.clearTimeout(timer);
    for (const state of this.activeUploads.values()) state.cancelled = true;
    this.ackTimers.clear();
    this.contexts.clear();
    this.retries.clear();
    this.activeUploads.clear();
    this.sessionIdToPath.clear();
    this.pathToSessionId.clear();
    this.sentUploads.clear();
  }

  /**
   * Abort all active uploads on plugin unload.
   * 中止全部活跃上传（插件卸载时调用）。
   */
  abortAll(): void {
    this.clearAll();
    for (const upload of this.activeUploads.values()) {
      upload.cancelled = true;
    }
  }
}
