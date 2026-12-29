import { Platform, normalizePath } from "obsidian";
import { dump, dumpError, getPluginDir, notifySyncFailureOnce, showSyncNotice } from "../../utils/helpers";
import { FileDownloadSession } from "../../utils/types";
import { SyncLogManager } from "../sync_log_manager";
import type FastSync from "../../../main";

/**
 * In-memory download buffer limit (20 MB) to prevent OOM.
 * 下载内存缓冲上限（20 MB，防止 OOM）。
 */
export const MAX_DOWNLOAD_BUFFER_BYTES = 20 * 1024 * 1024;
/**
 * Idle timeout for stalled download sessions (120 s).
 * 下载会话闲置超时阈值（120 秒）。
 */
export const DOWNLOAD_SESSION_IDLE_MS = 120000;

/**
 * Get the temp-chunks directory path (optionally scoped to a session ID).
 * 获取临时分片目录路径（可选限定到指定会话 ID）。
 * @param plugin Plugin instance / 插件实例
 * @param sessionId Optional download session ID / 可选的下载会话 ID
 * @returns Normalized temp-chunks directory path / 规范化后的临时分片目录路径
 */
export const getTempChunksDir = (plugin: FastSync, sessionId?: string) => {
  const base = normalizePath(`${getPluginDir(plugin)}/temp-chunks`);
  return sessionId ? normalizePath(`${base}/${sessionId}`) : base;
};

/**
 * Remove the temporary chunk directory for a given session.
 * 清理指定会话的临时目录。
 * @param plugin Plugin instance / 插件实例
 * @param sessionId Download session ID / 下载会话 ID
 */
export const clearTempChunksDir = async (plugin: FastSync, sessionId: string) => {
  const path = getTempChunksDir(plugin, sessionId);
  if (await plugin.app.vault.adapter.exists(path)) {
    await plugin.app.vault.adapter.rmdir(path, true);
  }
};

/**
 * Clean all leftover temp-chunks directories (falling back to entry-by-entry removal on error).
 * 清理所有残留的临时分片目录（失败时退回逐项删除，不中断初始化）。
 * @param plugin Plugin instance / 插件实例
 */
export const clearAllTempChunks = async (plugin: FastSync) => {
  const adapter = plugin.app.vault.adapter;
  const path = getTempChunksDir(plugin);

  const removeEntries = async (dirPath: string) => {
    if (typeof adapter.list !== "function") return;
    try {
      const entries = await adapter.list(dirPath);
      for (const file of entries.files || []) {
        try {
          await adapter.remove(file);
        } catch (err) {
          dumpError(`Failed to remove temp chunk file: ${file}`, err);
        }
      }
      for (const folder of entries.folders || []) {
        await removeEntries(folder);
        try {
          await adapter.rmdir(folder, true);
        } catch (err) {
          dumpError(`Failed to remove temp chunk folder: ${folder}`, err);
        }
      }
    } catch (err) {
      dumpError(`Failed to list temp chunk dir: ${dirPath}`, err);
    }
  };

  try {
    if (await adapter.exists(path)) {
      dump(`Cleaning all temp chunks: ${path}`);
      try {
        await adapter.rmdir(path, true);
      } catch (e) {
        dumpError(`Failed to remove temp chunks dir: ${path}`, e);
        await removeEntries(path);
      }
    }
  } catch (e) {
    dumpError(`Failed to clean temp chunks: ${path}`, e);
  }

  // Ensure base dir exists immediately after cleanup
  // 确保基础目录在清理后立即存在
  try {
    if (!(await adapter.exists(path))) {
      await adapter.mkdir(path);
    }
  } catch (e) {
    dumpError(`Failed to ensure temp chunks dir exists: ${path}`, e);
  }
};

/**
 * Format an unknown download error into a readable string.
 * 格式化下载错误为字符串。
 * @param e Unknown error value / 未知错误值
 * @returns Readable error message / 可读的错误消息字符串
 */
export const formatDownloadError = (e: unknown): string => {
  return e instanceof Error ? e.message : String(e);
};

/**
 * Manages download chunk storage, memory buffer accounting, fallback-to-memory,
 * session cleanup/failure, stalled-download watchdog, and large-file notice deduplication.
 * 下载存储与会话状态管理：负责内存缓冲计量、磁盘分片降级、会话清理、
 * 停滞会话看门狗与大文件跳过通知去重。
 */
export class FileDownloadStorage {
  private currentDownloadBufferBytes = 0;
  private lastDownloadSweepAt = 0;
  private readonly sessionLargeFileNotified = new Set<string>();

  /**
   * Current in-memory download buffer bytes.
   * 当前内存下载缓冲占用字节数。
   * @returns Bytes currently held in memory download buffers / 当前内存下载缓冲占用的字节数
   */
  getBufferBytes(): number {
    return this.currentDownloadBufferBytes;
  }

  /**
   * Whether this download should buffer chunks in memory.
   * 是否应走内存分片下载。
   * @param size Total file size in bytes / 文件总大小（字节）
   * @returns True if memory buffering should be used / 若应使用内存缓冲则返回 true
   */
  shouldUseMemoryDownload(size: number): boolean {
    return Platform.isMobile && size <= MAX_DOWNLOAD_BUFFER_BYTES;
  }

  /**
   * Create chunk storage metadata for a session (memory map or disk temp dir).
   * 为下载会话创建存储结构（内存 Map 或磁盘临时目录）。
   * @param plugin Plugin instance / 插件实例
   * @param sessionId Download session ID / 下载会话 ID
   * @param size Total file size in bytes / 文件总大小（字节）
   * @returns Initial chunk storage fields for the session / 会话的初始分片存储字段
   */
  createDownloadStorage(
    plugin: FastSync,
    sessionId: string,
    size: number,
  ): Pick<FileDownloadSession, "chunks" | "downloadedChunks" | "tempDir"> {
    if (this.shouldUseMemoryDownload(size)) {
      return { chunks: new Map<number, ArrayBuffer>() };
    }
    return {
      downloadedChunks: new Set<number>(),
      tempDir: getTempChunksDir(plugin, sessionId),
    };
  }

  /**
   * Count downloaded chunks for a session.
   * 统计会话已下载的分片数。
   * @param session Download session / 下载会话
   * @returns Number of downloaded chunks / 已下载的分片数量
   */
  getCompletedDownloadChunks(session: FileDownloadSession): number {
    return session.tempDir ? session.downloadedChunks?.size || 0 : session.chunks?.size || 0;
  }

  /**
   * Calculate total bytes held in memory by a download session.
   * 计算下载会话在内存中占用的总字节数。
   * @param session Download session / 下载会话
   * @returns Total buffered bytes in memory / 内存缓冲总字节数
   */
  private getSessionMemoryBytes(session: FileDownloadSession): number {
    if (session.tempDir) return 0;
    return Array.from(session.chunks?.values() || []).reduce((sum, c) => sum + c.byteLength, 0);
  }

  /**
   * Release memory buffer accounting held by a session.
   * 释放会话占用的内存缓冲计数。
   * @param session Download session / 下载会话
   */
  releaseSessionMemory(session: FileDownloadSession): void {
    const sessionSize = this.getSessionMemoryBytes(session);
    if (sessionSize > 0) {
      this.currentDownloadBufferBytes = Math.max(0, this.currentDownloadBufferBytes - sessionSize);
    }
  }

  /**
   * Store one chunk in memory and update buffer accounting.
   * 写入单个内存分片并更新缓冲字节数。
   * @param session Download session / 下载会话
   * @param chunkIndex Zero-based chunk index / 从 0 开始的分片索引
   * @param chunkData Raw chunk binary data / 分片二进制数据
   * @returns True if this chunk was newly added, false if it replaced an existing chunk / 新增分片返回 true，覆盖已有分片返回 false
   */
  storeMemoryChunk(session: FileDownloadSession, chunkIndex: number, chunkData: ArrayBuffer): boolean {
    if (!session.chunks) session.chunks = new Map<number, ArrayBuffer>();
    const existingChunk = session.chunks.get(chunkIndex);
    session.chunks.set(chunkIndex, chunkData);
    if (existingChunk) {
      this.currentDownloadBufferBytes = Math.max(
        0,
        this.currentDownloadBufferBytes - existingChunk.byteLength + chunkData.byteLength,
      );
      return false;
    }
    this.currentDownloadBufferBytes += chunkData.byteLength;
    return true;
  }

  /**
   * Fall back from disk temp chunks to memory buffer when temp writes fail.
   * 临时目录写盘失败时回退到内存缓冲。
   * @param plugin Plugin instance / 插件实例
   * @param session Download session / 下载会话
   * @param chunkIndex Index of the chunk currently being stored / 当前写入的分片索引
   * @param chunkData Raw binary data of the current chunk / 当前分片的二进制数据
   * @returns True if the current chunk was newly added / 当前分片为新增时返回 true
   */
  async fallbackToMemory(
    plugin: FastSync,
    session: FileDownloadSession,
    chunkIndex: number,
    chunkData: ArrayBuffer,
  ): Promise<boolean> {
    const oldTempDir = session.tempDir;
    const downloadedChunks = Array.from(session.downloadedChunks || []);
    session.chunks = new Map<number, ArrayBuffer>();

    if (oldTempDir) {
      for (const index of downloadedChunks) {
        const chunkPath = normalizePath(`${oldTempDir}/${index}.bin`);
        if (await plugin.app.vault.adapter.exists(chunkPath)) {
          const chunk = await plugin.app.vault.adapter.readBinary(chunkPath);
          this.storeMemoryChunk(session, index, chunk);
        }
      }
    }

    const wasNewChunk = this.storeMemoryChunk(session, chunkIndex, chunkData);
    session.tempDir = undefined;
    session.downloadedChunks = undefined;
    if (oldTempDir) await clearTempChunksDir(plugin, session.sessionId);
    return wasNewChunk;
  }

  /**
   * Stop a windowed download session's credit controller and notify the server once to cancel
   * the window when terminated before all chunks complete.
   * 停止窗口下载会话的信用控制器，并在未收齐分片提前终止时向服务端发送至多一次取消帧。
   * @param plugin Plugin instance / 插件实例
   * @param session Download session to stop / 待停止的下载会话
   * @param notifyServer Whether to send the `-1` cancel control frame to the server / 是否向服务端发送 `-1` 取消控制帧
   */
  stopDownloadWindow(plugin: FastSync, session: FileDownloadSession, notifyServer: boolean): void {
    session.credits?.stop();
    const isWindowed = Boolean(session.windowed || session.credits);
    if (!notifyServer || !isWindowed || session.windowCancelSent || session.isCompleting) {
      return;
    }
    session.windowCancelSent = true;
    if (session.sessionId) {
      plugin.websocket?.requestChunk?.(session.sessionId, -1);
    }
  }

  /**
   * Clean up a download session (memory, ownership, temp dir, and task/page bookkeeping).
   * 清理下载会话（释放内存、所有权、临时目录并归账完成/失败）。
   * @param plugin Plugin instance / 插件实例
   * @param session Download session to clean up / 待清理的下载会话
   * @param releaseOwner Callback releasing the session's commit-guard ownership / 释放提交守卫所有权的回调
   * @param failed Whether to increment the failed task counter / 是否计入失败任务计数
   */
  async cleanupSession(
    plugin: FastSync,
    session: FileDownloadSession,
    releaseOwner: (session: FileDownloadSession) => void,
    failed = false,
  ): Promise<void> {
    this.stopDownloadWindow(plugin, session, !session.isCompleting);
    this.releaseSessionMemory(session);
    releaseOwner(session);
    plugin.fileDownloadSessions.delete(session.sessionId);
    // A temp-dir cleanup failure must not abort bookkeeping; otherwise failure/page/slot accounting is lost
    // 清理临时目录失败不能中断记账：否则会话已移除，但失败计数、页完成与名额释放都会丢失
    if (session.tempDir) {
      try {
        await clearTempChunksDir(plugin, session.sessionId);
      } catch (e) {
        dumpError(`Temp chunk cleanup failed for session ${session.sessionId}`, e);
      }
    }
    if (failed) plugin.fileSyncTasks.failed++;
    plugin.recordSyncCompleted("file", session.pageIndex);
  }

  /**
   * Fail a download session, record error logs/notice, clean up, and optionally release its slot.
   * 标记下载会话失败并执行清理与槽位释放。
   * @param plugin Plugin instance / 插件实例
   * @param session Download session to fail / 待标记失败的下载会话
   * @param message Error message describing the failure / 描述失败原因的错误信息
   * @param releaseOwner Callback releasing the session's commit-guard ownership / 释放提交守卫所有权的回调
   * @param releaseSlot Whether to release the concurrency limiter slot / 是否释放并发限流槽位
   */
  async failSession(
    plugin: FastSync,
    session: FileDownloadSession,
    message: string,
    releaseOwner: (session: FileDownloadSession) => void,
    releaseSlot = true,
  ): Promise<void> {
    this.stopDownloadWindow(plugin, session, !session.isCompleting);
    dumpError(`File download failed: ${session.path} (${session.sessionId}) - ${message}`);
    const completedCount = this.getCompletedDownloadChunks(session);
    SyncLogManager.getInstance().addOrUpdateLog({
      id: session.sessionId,
      type: "receive",
      action: "FileDownload",
      path: session.path,
      status: "error",
      progress: session.totalChunks === 0 ? 0 : Math.floor((completedCount / session.totalChunks) * 100),
      message,
    });
    notifySyncFailureOnce(plugin, session.path, message);
    await this.cleanupSession(plugin, session, releaseOwner, true);
    if (releaseSlot) {
      plugin.concurrencyLimiter.releaseSlot(session.initialSlotKey || `download_${session.path}`);
    }
  }

  /**
   * Download watchdog: fail sessions idle past the limit so slots and pages are released.
   * 下载会话看门狗：超过闲置期仍无响应/分片的会话按失败处理，释放名额并归账所属页。
   * @param plugin Plugin instance / 插件实例
   * @param releaseOwner Callback releasing each failed session's commit-guard ownership / 释放失败会话所有权的回调
   * @param idleMs Idle timeout threshold in milliseconds / 闲置超时阈值（毫秒）
   * @param now Current timestamp in milliseconds / 当前时间戳（毫秒）
   * @returns Number of stalled sessions failed / 本次清理的停滞会话数量
   */
  async sweepStalledSessions(
    plugin: FastSync,
    releaseOwner: (session: FileDownloadSession) => void,
    idleMs = DOWNLOAD_SESSION_IDLE_MS,
    now = Date.now(),
  ): Promise<number> {
    if (now - this.lastDownloadSweepAt < 10000) return 0;
    this.lastDownloadSweepAt = now;
    const stalled: Array<[string, FileDownloadSession]> = [];
    for (const [key, session] of plugin.fileDownloadSessions) {
      if (!session.isCompleting && session.lastActivityAt !== undefined && now - session.lastActivityAt > idleMs) {
        stalled.push([key, session]);
      }
    }
    for (const [key, session] of stalled) {
      // Re-verify before failing: the session may have entered completion or been replaced while awaiting an earlier cleanup
      // 异步清理前一个超时会话期间，当前会话可能已收齐分片进入落盘或被替换，须二次确认
      if (plugin.fileDownloadSessions.get(key) !== session || session.isCompleting) {
        continue;
      }
      this.stopDownloadWindow(plugin, session, true);
      plugin.fileDownloadSessions.delete(key);
      // Temp sessions have an empty sessionId: clean up by their own temp dir name, never the whole temp-chunks base
      // 临时会话 sessionId 为空：用其自身临时目录名清理，绝不能以空 id 删除整个 temp-chunks 目录
      const sessionId = session.sessionId || session.tempDir?.split("/").pop() || key;
      await this.failSession(
        plugin,
        { ...session, sessionId },
        `No download data received for ${Math.round(idleMs / 1000)}s`,
        releaseOwner,
      );
    }
    return stalled.length;
  }

  /**
   * Clear all in-flight download sessions on manual cancel without counting failures.
   * 手动取消同步时清理所有在途下载会话（释放内存与临时分片目录，不计入失败统计）。
   * @param plugin Plugin instance / 插件实例
   */
  cancelAllSessions(plugin: FastSync): void {
    if (!plugin.fileDownloadSessions || plugin.fileDownloadSessions.size === 0) return;
    for (const [key, session] of Array.from(plugin.fileDownloadSessions.entries())) {
      this.stopDownloadWindow(plugin, session, !session.isCompleting);
      this.releaseSessionMemory(session);
      const sessionId = session.sessionId || session.tempDir?.split("/").pop() || key;
      if (session.tempDir) {
        void clearTempChunksDir(plugin, sessionId).catch((e) =>
          dumpError(`Failed to clear temp chunks on cancel for session ${sessionId}`, e),
        );
      }
    }
    plugin.fileDownloadSessions.clear();
  }

  /**
   * Dedup notice for large-file-skip across this session and persisted settings history.
   * 大文件跳过同步的通知去重：同一 (path, size) 组合本会话或历史设置中已提示过则只 dump，不再弹 toast。
   * @param plugin Plugin instance / 插件实例
   * @param path Skipped file path / 被跳过的文件路径
   * @param size Skipped file size in bytes / 被跳过的文件大小（字节）
   * @param message Notice message to display / 要显示的提示消息
   */
  notifyLargeFileSkipped(plugin: FastSync, path: string, size: number, message: string): void {
    const key = `${path}|${size}`;
    const shown = plugin.settings.largeFileNoticeShown ?? [];
    if (this.sessionLargeFileNotified.has(key) || shown.includes(key)) {
      dump(`Large file skip notice suppressed (already shown): ${key}`);
      return;
    }
    showSyncNotice(message, 5000);
    this.sessionLargeFileNotified.add(key);
    // Reassign instead of push: settings may share the same array reference as a shallow copy of DEFAULT_SETTINGS
    // 重新赋值而非 push：settings 可能与 DEFAULT_SETTINGS 浅拷贝共享同一数组引用，原地 push 会污染默认值
    const next = [...shown, key];
    if (next.length > 200) next.shift();
    plugin.settings.largeFileNoticeShown = next;
    void plugin.saveSettings();
  }
}
