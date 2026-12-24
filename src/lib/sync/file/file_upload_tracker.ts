import { TFile } from "obsidian";
import { dumpError } from "../../utils/helpers";
import { SyncLogManager } from "../sync_log_manager";
import type FastSync from "../../../main";
import type { SyncLifecycleParticipant } from "../sync_runtime";
import { getPluginUnloading } from "./file_runtime";

/** 活跃上传任务状态 / Active upload task state */
export interface ActiveUploadState {
  /** 是否已被取消（删除/重命名/断线） / Whether this upload was cancelled */
  cancelled: boolean;
  /** 断点续传 checkpoint 键名 / Resume checkpoint storage key */
  checkpointKey?: string;
}

/**
 * 附件上传会话追踪器：管理活跃上传任务、sessionId <-> path 双向映射、
 * ACK 超时定时器、有限重试次数与所属同步上下文。
 *
 * Attachment upload tracker: manages active uploads, sessionId <-> path mappings,
 * ACK timeout timers, bounded retries, and owning sync contexts.
 */
export class FileUploadTracker implements SyncLifecycleParticipant {
  private readonly activeUploads = new Map<string, ActiveUploadState>();
  private readonly sessionIdToPath = new Map<string, string>();
  private readonly pathToSessionId = new Map<string, string>();
  private readonly ackTimers = new Map<string, number>();
  private readonly retries = new Map<string, number>();
  private readonly contexts = new Map<string, string | null>();

  /** 断线时清理全部上传追踪状态 / Clear all upload tracking state on disconnect */
  onDisconnect(): void {
    this.clearAll();
  }

  /**
   * 手动取消同步时清理全部上传追踪状态与定时器
   * Clear all upload tracking state and ACK timers on manual cancelSync.
   */
  onCancel(): void {
    this.clearAll();
  }

  /** 注册路径与上传会话 ID 的双向映射（自动替换同路径旧会话） / Register path <-> sessionId mapping */
  registerSession(path: string, sessionId: string): void {
    const previousSession = this.pathToSessionId.get(path);
    if (previousSession) this.sessionIdToPath.delete(previousSession);
    this.sessionIdToPath.set(sessionId, path);
    this.pathToSessionId.set(path, sessionId);
  }

  hasSession(sessionId: string): boolean {
    return this.sessionIdToPath.has(sessionId);
  }

  getPathBySession(sessionId: string): string | undefined {
    return this.sessionIdToPath.get(sessionId);
  }

  getSessionByPath(path: string): string | undefined {
    return this.pathToSessionId.get(path);
  }

  hasActiveUpload(path: string): boolean {
    return this.activeUploads.has(path);
  }

  setActiveUpload(path: string, state: ActiveUploadState): void {
    this.activeUploads.set(path, state);
  }

  clearActiveUploadIfSame(path: string, state: ActiveUploadState): void {
    if (this.activeUploads.get(path) === state) {
      this.activeUploads.delete(path);
    }
  }

  setContext(path: string, context: string | null): void {
    this.contexts.set(path, context);
  }

  clearAckTimer(path: string): void {
    const timer = this.ackTimers.get(path);
    if (timer !== undefined) window.clearTimeout(timer);
    this.ackTimers.delete(path);
  }

  clearPathMeta(path: string): void {
    this.retries.delete(path);
    this.contexts.delete(path);
  }

  /** 清理指定路径的活跃上传、定时器与会话映射 / Clear timer, active upload, and session mapping for a path */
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
   * 取消被本地删除或重命名取代的活跃上传，并结算其所属同步页条目
   * Cancel an upload superseded by a local delete or rename and settle its sync-page item.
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
    if (checkpointKey) {
      try {
        plugin.app.saveLocalStorage(checkpointKey, null);
      } catch {
        /* ignore */
      }
    }
    plugin.concurrencyLimiter.releaseSlot(path);
    if (pageIndex !== undefined) plugin.recordSyncCompleted("file", pageIndex);
    return true;
  }

  /** 启动或重置上传 ACK 超时定时器（60s） / Arm or reset the 60s upload ACK timeout timer */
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
   * 上传会话失效或 ACK 超时后的有限重试恢复（最多 2 次）
   * Bounded recovery retry (up to 2 attempts) on expired session or missing ACK.
   */
  recoverUpload(
    path: string,
    plugin: FastSync,
    onRetry: (file: TFile, plugin: FastSync) => Promise<void>,
  ): void {
    const context = this.contexts.get(path);
    this.clearTracking(path);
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
    void onRetry(file, plugin).catch((error) => {
      dumpError("Upload recovery failed", error);
      this.recoverUpload(path, plugin, onRetry);
    });
  }

  /** 清空全部上传队列追踪状态与定时器 / Clear all tracked uploads, sessions, retries, and timers */
  clearAll(): void {
    for (const timer of this.ackTimers.values()) window.clearTimeout(timer);
    for (const state of this.activeUploads.values()) state.cancelled = true;
    this.ackTimers.clear();
    this.contexts.clear();
    this.retries.clear();
    this.activeUploads.clear();
    this.sessionIdToPath.clear();
    this.pathToSessionId.clear();
  }

  /** 中止全部活跃上传（插件卸载时调用） / Abort all active uploads on plugin unload */
  abortAll(): void {
    this.clearAll();
    for (const upload of this.activeUploads.values()) {
      upload.cancelled = true;
    }
  }
}
