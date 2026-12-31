import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { blockAliasedRemoteMutation } from "./remote_path_guard";
import { decideRemoteDeleteAction } from "./remote_delete_guard";
import { TFile, TAbstractFile, normalizePath, Platform } from "obsidian";

import {
  ReceiveFileSyncUpdateMessage,
  FileUploadMessage,
  FileSyncChunkDownloadMessage,
  FileDownloadSession,
  ReceiveMtimeMessage,
  ReceivePathMessage,
  SyncEndData,
} from "../utils/types";
import {
  hashContent,
  hashArrayBuffer,
  StreamingFileHash,
  dump,
  dumpError,
  sleep,
  isPathExcluded,
  getSafeCtime,
  isLargeBinarySyncRisk,
  describeBinarySyncLimit,
  checkAndNotifyCaseConflict,
  notifySyncFailureOnce,
  logMemorySnapshot,
  showSyncNotice,
  hashFileAsync,
  vaultDelete,
} from "../utils/helpers";
import { FileCloudPreview } from "../storage/file_cloud_preview";
import { SyncLogManager } from "./sync_log_manager";
import { HttpApiService } from "../api/http_api_service";
import type FastSync from "../../main";

import { getSyncRuntime, getLatestSyncRuntime } from "./sync_runtime";
import type { SentFileUploadSnapshot } from "./file/file_upload_tracker";
import { isPluginUnloading, setPluginUnloading } from "./file/file_runtime";
import {
  STREAM_COMMIT_MIN_BYTES,
  DOWNLOAD_RECOVERY_COOLDOWN_MS,
  type DownloadCommitMeta,
  readDownloadChunk,
  checkDownloadChunks,
  ensureParentFolder,
} from "./file/file_download_commit";
import {
  MAX_DOWNLOAD_BUFFER_BYTES,
  DOWNLOAD_SESSION_IDLE_MS,
  getTempChunksDir,
  clearTempChunksDir,
  clearAllTempChunks,
  formatDownloadError,
} from "./file/file_download_storage";
import {
  keepFileForVariantDelete,
  skipNotePathAttachmentMessage,
} from "./file/file_variant_delete";

// ─── Re-exported constants & facade helpers (keep public API 100% compatible) ───────────
// ─── 对外转发常量与兼容门面函数（保持公共 API 100% 向后兼容） ─────────────────────────────
export {
  isPluginUnloading,
  STREAM_COMMIT_MIN_BYTES,
  DOWNLOAD_RECOVERY_COOLDOWN_MS,
  DOWNLOAD_SESSION_IDLE_MS,
  getTempChunksDir,
  clearTempChunksDir,
  clearAllTempChunks,
};

export const BINARY_PREFIX_FILE_SYNC = "00";

/**
 * Invalidate all in-flight downloads for this plugin instance.
 * 作废当前插件实例上所有在途下载会话。
 * @param plugin Plugin instance / 插件实例
 */
export function invalidateFileDownloads(plugin: FastSync): void {
  getSyncRuntime(plugin).downloadGuard.invalidate();
  // After disconnect no Ack will arrive on the old connection; drop in-flight upload snapshots too.
  // 连接断开后旧连接不会再有 Ack，在途上传快照一并作废。
  cleanupFileUploadGuards(plugin);
}

/**
 * Clear all in-flight upload snapshots (disconnect, cancelSync or unload).
 * 清理插件实例的全部在途上传快照（断线、取消同步或卸载时调用）。
 * @param plugin Optional plugin instance / 可选的插件实例
 */
export const cleanupFileUploadGuards = (plugin?: FastSync): void => {
  if (plugin) {
    getSyncRuntime(plugin).uploadTracker.clearSentUploads();
    return;
  }
  getLatestSyncRuntime()?.uploadTracker.clearSentUploads();
};

/**
 * Drop sent upload snapshots for a path.
 * 清空指定路径的在途上传快照。
 * @param plugin Plugin instance / 插件实例
 * @param path File path / 文件路径
 */
const clearSentFileUploadsForPath = (plugin: FastSync, path: string): void => {
  getSyncRuntime(plugin).uploadTracker.clearSentUploadsForPath(path);
};

/**
 * Remote overwrite, delete or rename landed: drop the path's in-flight upload snapshots and
 * pending upload hashes so a late old Ack cannot roll the new baseline back to the old upload.
 * 远端覆盖、删除或重命名已落地：作废该路径的在途上传快照与待确认哈希，
 * 避免迟到的旧 Ack 消费快照后把已建立的新基线回退成旧上传内容。
 * @param plugin Plugin instance / 插件实例
 * @param path File path / 文件路径
 */
const clearFileUploadStateForPath = (plugin: FastSync, path: string): void => {
  clearSentFileUploadsForPath(plugin, path);
  plugin.syncState?.announcedUploadHashes?.delete(path);
  if (!plugin.pendingUploadHashes) return;
  let removed = false;
  for (const key of new Set([path, normalizePath(path)])) {
    if (plugin.pendingUploadHashes.delete(key)) removed = true;
  }
  if (removed && typeof plugin.localStorageManager?.savePending === "function") {
    plugin.localStorageManager.savePending("pendingUploadHashes", plugin.pendingUploadHashes);
  }
};

/**
 * Advance the confirmed baseline only: sync hash map gets the sent hash while the (0, 0) cache
 * entry can never match a real stat, so getValidHash is forced to miss.
 * 只推进已确认基准：同步哈希表收到发送哈希，缓存项配 mtime=0/size=0 使 getValidHash 必然失效。
 * @param plugin Plugin instance / 插件实例
 * @param path File path / 文件路径
 * @param hash Confirmed content hash / 已确认的内容哈希
 */
const advanceFileUploadBaseline = (plugin: FastSync, path: string, hash: string): void => {
  plugin.fileHashManager.setFileHash(path, hash, 0, 0);
};

/**
 * Capture local file stats for the download commit guard.
 * 捕获当前本地文件 stat 作为下载提交守卫快照。
 * @param plugin Plugin instance / 插件实例
 * @param path Target file path / 目标文件路径
 * @returns Captured commit guard snapshot / 捕获的提交守卫快照
 */
function captureDownloadGuard(plugin: FastSync, path: string): NonNullable<FileDownloadSession["commitGuard"]> {
  return getSyncRuntime(plugin).downloadGuard.capture(plugin, path);
}

/**
 * Get the lastFileSyncTime held back for the given sync round, starting a new record for a new round.
 * 获取指定同步轮次暂存的 lastFileSyncTime，新的一轮从新记录开始。
 * @param plugin Plugin instance / 插件实例
 * @param context Sync round context / 同步轮次 context
 * @returns The round's deferred record / 本轮的暂存记录
 */
const deferredFileSyncTime = (plugin: FastSync, context: string): { context: string; end?: number; item: number } => {
  const current = plugin.syncState.deferredFileSyncTime;
  if (current && current.context === context) return current;
  const next = { context, item: 0 };
  plugin.syncState.deferredFileSyncTime = next;
  return next;
};

/**
 * Advance lastFileSyncTime after an attachment change was applied or acknowledged. During a sync round the
 * value is held back until the round has finished, because downloads with earlier times may still be queued
 * or running; advancing past them would skip them on the next incremental sync if the client is killed.
 * 附件变更落地或被确认后推进 lastFileSyncTime。同步轮次进行中时暂存到本轮结束：更早时间的下载可能仍在排队或进行，
 * 若此时推进而客户端被杀，下一次增量同步就会跳过它们。
 * @param plugin Plugin instance / 插件实例
 * @param lastTime Server time of the change / 该变更的服务端时间
 */
const advanceFileSyncTime = (plugin: FastSync, lastTime: number | undefined): void => {
  if (!lastTime) return;
  const roundContext = plugin.syncState?.activeSyncContext;
  if (roundContext) {
    const deferred = deferredFileSyncTime(plugin, roundContext);
    if (lastTime > deferred.item) deferred.item = lastTime;
    return;
  }
  if (lastTime > Number(plugin.localStorageManager.getMetadata("lastFileSyncTime"))) {
    plugin.localStorageManager.setMetadata("lastFileSyncTime", lastTime);
  }
};

/**
 * Apply the lastFileSyncTime held back for a sync round that has finished.
 * 本轮同步结束后写入暂存的 lastFileSyncTime。
 * @param plugin Plugin instance / 插件实例
 * @param context Context of the finished round / 已结束轮次的 context
 */
export const applyDeferredFileSyncTime = (plugin: FastSync, context: string | null): void => {
  const deferred = plugin.syncState.deferredFileSyncTime;
  plugin.syncState.deferredFileSyncTime = null;
  if (!deferred || !context || deferred.context !== context) return;
  if (deferred.end !== undefined) {
    plugin.localStorageManager.setMetadata("lastFileSyncTime", Math.max(deferred.end, deferred.item));
  } else if (deferred.item > Number(plugin.localStorageManager.getMetadata("lastFileSyncTime"))) {
    plugin.localStorageManager.setMetadata("lastFileSyncTime", deferred.item);
  }
};

/**
 * Remove the pending download commit marker for a path.
 * 清除指定路径的未完成下载写盘标记。
 * @param plugin Plugin instance / 插件实例
 * @param path Target file path / 目标文件路径
 */
export const clearDownloadCommit = (plugin: FastSync, path: string): void => {
  getSyncRuntime(plugin).downloadCommits.clear(plugin, path);
};

/**
 * Reset recovery attempt counts for pending download commits.
 * 重置所有未完成下载写盘标记的重试计数。
 * @param plugin Plugin instance / 插件实例
 */
export const resetDownloadCommitAttempts = (plugin: FastSync): void => {
  getSyncRuntime(plugin).downloadCommits.resetAttempts(plugin);
};

/**
 * Clear all pending download commit markers.
 * 清空全部未完成下载写盘标记。
 * @param plugin Plugin instance / 插件实例
 */
export const clearAllDownloadCommits = (plugin: FastSync): void => {
  getSyncRuntime(plugin).downloadCommits.clearAll(plugin);
};

/**
 * Check whether a path has an interrupted download commit marker.
 * 判断路径是否存在未完成的下载写盘标记。
 * @param plugin Plugin instance / 插件实例
 * @param path Target file path / 目标文件路径
 * @returns True if a pending download commit marker exists / 若存在未完成下载写盘标记则返回 true
 */
export const hasPendingDownloadCommit = (plugin: FastSync, path: string): boolean => {
  return getSyncRuntime(plugin).downloadCommits.hasPending(plugin, path);
};

/**
 * Sweep and fail stalled download sessions.
 * 扫描并失败化超时的停滞下载会话。
 * @param plugin Plugin instance / 插件实例
 * @param idleMs Idle timeout threshold in milliseconds / 闲置超时阈值（毫秒）
 * @param now Current timestamp in milliseconds / 当前时间戳（毫秒）
 * @returns Number of stalled sessions failed / 被清理的停滞会话数量
 */
export const sweepStalledDownloadSessions = async (
  plugin: FastSync,
  idleMs = DOWNLOAD_SESSION_IDLE_MS,
  now = Date.now(),
): Promise<number> => {
  const runtime = getSyncRuntime(plugin);
  return runtime.downloadStorage.sweepStalledSessions(
    plugin,
    (session) => runtime.downloadGuard.release(session),
    idleMs,
    now,
  );
};

/**
 * Clear upload queue tracking state (falls back to the most recent active instance when omitted).
 * 清空上传队列追踪状态（无参时兼容清理最近活跃实例）。
 * @param plugin Optional plugin instance / 可选的插件实例
 */
export const clearUploadQueue = (plugin?: FastSync): void => {
  const runtime = plugin ? getSyncRuntime(plugin) : getLatestSyncRuntime();
  runtime?.uploadTracker.clearAll();
};

/**
 * Abort all active file operations on plugin unload.
 * 中止所有进行中的文件操作（插件卸载时调用）。
 * @param plugin Optional plugin instance / 可选的插件实例
 */
export const abortAllFileOperations = (plugin?: FastSync): void => {
  setPluginUnloading(true);
  const runtime = plugin ? getSyncRuntime(plugin) : getLatestSyncRuntime();
  runtime?.uploadTracker.abortAll();
  dump("All file operations aborted.");
};

/**
 * Reset file operations state on plugin load.
 * 重置文件操作状态（插件加载时调用）。
 */
export const resetFileOperations = (): void => {
  setPluginUnloading(false);
};

// ─── Outbound file handlers ───────────────────────────────────────────────────────────────
// ─── 上行文件操作处理 ──────────────────────────────────────────────────────────────────────

/**
 * Handle local attachment modification events.
 * 文件（非笔记）修改事件处理。
 * @param file Abstract file from vault event / Vault 事件传入的抽象文件
 * @param plugin Plugin instance / 插件实例
 * @param eventEnter Whether triggered from a vault event listener / 是否由 Vault 事件监听器触发
 * @param forceCheck Whether to bypass the cache-match fast return / 是否跳过缓存命中快速拦截
 */
// The vault keeps the same TFile object when it is renamed. Move the
// interrupted-write marker synchronously, before another modify event.
export function movePartialDownload(plugin: FastSync, from: string, to: string) {
  const runtime = getSyncRuntime(plugin);
  const meta = runtime.downloadCommits.read(plugin, from);
  if (!meta || !runtime.downloadCommits.move(plugin, from, to, { moved: true })) return;
  return meta;
}

export function replacedPartialDownload(plugin: FastSync, path: string) {
  const runtime = getSyncRuntime(plugin);
  const meta = runtime.downloadCommits.read(plugin, path);
  const file = plugin.app.vault.getFileByPath(path);
  if (!meta?.moved || !file?.stat || plugin.isIgnoredFile?.(path)) return false;
  if (file.stat.size !== meta.size) {
    // An explicit edit of a partial file may itself be partial. Preserve both
    // versions instead of uploading a fragment or downloading over the edit.
    if (!meta.needsReview) {
      runtime.downloadCommits.mark(plugin, path, { ...meta, needsReview: true });
      showSyncNotice("下载中移动的附件又发生了修改，已暂停覆盖，请核对本地文件：" + path, 8000);
    }
    return false;
  }
  runtime.downloadCommits.clear(plugin, path);
  return true;
}

export function partialDownloadNeedsReview(plugin: FastSync, path: string) {
  return getSyncRuntime(plugin).downloadCommits.read(plugin, path)?.needsReview === true;
}

export const fileModify = async function (
  file: TAbstractFile,
  plugin: FastSync,
  eventEnter: boolean = false,
  forceCheck = false,
  options?: { baseHash?: string; current?: () => boolean },
): Promise<boolean> {
  if (plugin.settings.syncEnabled == false || plugin.settings.readonlySyncEnabled) return false;
  if (!(file instanceof TFile)) return false;
  if (file.path.endsWith(".md")) return false;
  if (eventEnter && plugin.isIgnoredFile(file.path)) return false;
  if (isPathExcluded(file.path, plugin)) return false;
  if (options?.current && !options.current()) return false;
  if (!forceCheck && plugin.syncOutbox?.protected(normalizePath(file.path))) return false;
  const runtime = getSyncRuntime(plugin);
  // The last download write was interrupted and the local file may be truncated: don't upload it
  // 上次下载写盘被打断，本地文件可能残缺：不上传，等重新下载覆盖
  if (runtime.downloadCommits.hasPending(plugin, file.path)) {
    dump(`Skip file modify: previous download write was interrupted: ${file.path}`);
    return false;
  }

  if (isLargeBinarySyncRisk(file.stat.size, plugin)) {
    dump(`Skip file modify for large attachment (${describeBinarySyncLimit(plugin)} limit): ${file.path}`, file.stat.size);
    runtime.downloadStorage.notifyLargeFileSkipped(plugin, file.path, file.stat.size, `Fast Note Sync skipped large file: ${file.path}`);
    return false;
  }

  let sent = false;
  await plugin.lockManager.withLock(file.path, async () => {
    if (options?.current && !options.current()) return;
    plugin.addIgnoredFile(file.path);
    try {
      // A conflict resolution pins the exact tombstone revision it was shown for.
      // 冲突解决会固定使用用户看到的那一个墓碑版本号。
      const baseHash = options?.baseHash ?? plugin.fileHashManager.getPathHash(file.path);
      const lastSyncMtime = plugin.lastSyncMtime.get(file.path);

      // Optimization: try reading a valid hash from cache first
      // 优化：先尝试从缓存获取有效哈希
      let contentHash = plugin.fileHashManager.getValidHash(file.path, file.stat.mtime, file.stat.size);

      if (contentHash !== null) {
        if (!forceCheck && contentHash === baseHash && (lastSyncMtime !== undefined && lastSyncMtime === file.stat.mtime)) {
          dump(`File modify intercepted (cache match): ${file.path}`);
          return;
        }
      } else {
        contentHash = await hashFileAsync(plugin.app, file.path);
        logMemorySnapshot(`after modify hash ${file.path}`);
        // Only the mtime changed (for example after a mtime rewrite that the server asked for): the server already
        // holds this content, so record the hash for the new stat and do not ask the server again. Asking would
        // get a reply without a path for content that is unchanged, and the upload slot would wait for its Ack.
        // 只是 mtime 变了（例如按服务端要求改写了时间戳）：服务端已有这份内容，记下新 stat 对应的哈希即可，不再询问服务端。
        // 内容未变时服务端的回复不带路径，上传槽位会一直等到 Ack 超时。
        if (!forceCheck && contentHash === baseHash) {
          plugin.fileHashManager.setFileHash(file.path, contentHash, file.stat.mtime, file.stat.size);
          dump(`File modify intercepted (content unchanged): ${file.path}`);
          return;
        }
      }
      if (options?.current && !options.current()) return;

      const data = {
        vault: plugin.settings.vault,
        path: file.path,
        pathHash: hashContent(file.path),
        contentHash: contentHash,
        mtime: file.stat.mtime,
        ctime: getSafeCtime(file.stat),
        size: file.stat.size,
        // Always pass baseHash info; set baseHashMissing if unavailable
        // 始终传递 baseHash 信息，如果不可用则标记 baseHashMissing
        ...(baseHash !== null ? { baseHash } : { baseHashMissing: true }),
      };
      // Temporarily store hash in pending map, update hashManager only after server FileUploadAck
      // 将 hash 暂存到 pending map，等待服务端 FileUploadAck 后再写入 hashManager
      plugin.pendingFileDeleteAcks.delete(file.path);
      plugin.pendingUploadHashes.set(file.path, contentHash);
      plugin.syncState?.announcedUploadHashes?.set(file.path, contentHash);
      plugin.localStorageManager.savePending("pendingUploadHashes", plugin.pendingUploadHashes);
      if (!await plugin.concurrencyLimiter.waitForSlot(file.path)) return;
      runtime.uploadTracker.setContext(file.path, plugin.syncState.activeSyncContext);
      runtime.uploadTracker.armAckTimeout(file.path, plugin, async (target, p) => { await fileModify(target, p, false, true); });
      if (plugin.websocket?.useResourceCommit?.()) plugin.syncOutbox?.edit(normalizePath(file.path), contentHash);
      void plugin.websocket.SendMessage("FileUploadCheck", data);
      sent = true;
      dump(`File modify check sent`, data.path, data.contentHash);
    } finally {
      plugin.removeIgnoredFile(file.path);
    }
  }, { maxRetries: 5, retryInterval: 50 });
  return sent;
};

/**
 * Handle local attachment deletion events.
 * 文件删除事件处理。
 * @param file Abstract file from vault event / Vault 事件传入的抽象文件
 * @param plugin Plugin instance / 插件实例
 * @param eventEnter Whether triggered from a vault event listener / 是否由 Vault 事件监听器触发
 */
export const fileDelete = async function (file: TAbstractFile, plugin: FastSync, eventEnter: boolean = false) {
  if (plugin.settings.syncEnabled == false || plugin.settings.readonlySyncEnabled) return;
  if (!(file instanceof TFile)) return;
  if (file.path.endsWith(".md")) return;
  if (eventEnter && plugin.isIgnoredFile(file.path)) return;
  if (isPathExcluded(file.path, plugin)) return;

  if (plugin.lastSyncPathDeleted.has(file.path)) {
    dump(`File delete intercepted: ${file.path}`);
    return;
  }
  const runtime = getSyncRuntime(plugin);
  // The user deleted a file whose last download write was interrupted: sync the delete, drop the marker
  // 用户删掉了一个上次没写完的文件：删除照常同步，标记不再需要
  runtime.downloadCommits.clear(plugin, file.path);

  await plugin.lockManager.withLock(file.path, async () => {
    clearSentFileUploadsForPath(plugin, file.path);
    // If the file is uploading or queued, cancel the upload instead of sending a server delete message
    // 如果该文件正在上传或在队列中，则标记为取消，且不再发送服务端删除消息
    if (runtime.uploadTracker.hasActiveUpload(file.path)) {
      runtime.uploadTracker.cancelActive(file.path, plugin);
      dump(`Upload cancelled due to file deletion: ${file.path}`);
      plugin.fileHashManager.removeFileHash(file.path);
      plugin.pendingUploadHashes.delete(file.path);
      plugin.localStorageManager.savePending("pendingUploadHashes", plugin.pendingUploadHashes);
      return;
    }

    plugin.pendingUploadHashes.delete(file.path);
    plugin.localStorageManager.savePending("pendingUploadHashes", plugin.pendingUploadHashes);

    plugin.addIgnoredFile(file.path);
    try {
      const data = {
        vault: plugin.settings.vault,
        path: file.path,
        pathHash: hashContent(file.path),
      };
      if (!await plugin.concurrencyLimiter.waitForSlot(file.path)) return;
      void plugin.websocket.SendMessage("FileDelete", data, undefined, () => {
        plugin.pendingFileDeleteAcks.add(file.path);
      });
      dump(`File delete send`, file.path);
    } finally {
      plugin.removeIgnoredFile(file.path);
    }
  }, { maxRetries: 3, retryInterval: 50 });
};

/**
 * Send file delete message by path string (when TFile is unavailable, e.g. old path after rename).
 * 按路径字符串发送文件删除消息（用于无法获取 TFile 对象的场景）。
 * @param filePath File path to delete / 要删除的文件路径
 * @param plugin Plugin instance / 插件实例
 */
export const fileDeleteByPath = async function (filePath: string, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false || plugin.settings.readonlySyncEnabled) return;
  if (filePath.endsWith(".md")) return;
  if (isPathExcluded(filePath, plugin)) return;
  if (plugin.lastSyncPathDeleted.has(filePath)) return;

  const runtime = getSyncRuntime(plugin);
  await plugin.lockManager.withLock(filePath, async () => {
    clearSentFileUploadsForPath(plugin, filePath);
    if (runtime.uploadTracker.hasActiveUpload(filePath)) {
      runtime.uploadTracker.cancelActive(filePath, plugin);
      plugin.fileHashManager.removeFileHash(filePath);
      plugin.pendingUploadHashes.delete(filePath);
      plugin.localStorageManager.savePending("pendingUploadHashes", plugin.pendingUploadHashes);
      return;
    }

    plugin.pendingUploadHashes.delete(filePath);
    plugin.localStorageManager.savePending("pendingUploadHashes", plugin.pendingUploadHashes);

    plugin.addIgnoredFile(filePath);
    try {
      if (!await plugin.concurrencyLimiter.waitForSlot(filePath)) return;
      void plugin.websocket.SendMessage(
        "FileDelete",
        {
          vault: plugin.settings.vault,
          path: filePath,
          pathHash: hashContent(filePath),
        },
        undefined,
        () => {
          plugin.pendingFileDeleteAcks.add(filePath);
        },
      );
      dump(`File delete by path send`, filePath);
    } finally {
      plugin.removeIgnoredFile(filePath);
    }
  }, { maxRetries: 3, retryInterval: 50 });
};

/**
 * Handle local attachment rename events.
 * 文件重命名事件处理。
 * @param file Renamed file with its new path / 重命名后的文件对象（含新路径）
 * @param oldfile Previous file path before rename / 重命名前的旧文件路径
 * @param plugin Plugin instance / 插件实例
 * @param eventEnter Whether triggered from a vault event listener / 是否由 Vault 事件监听器触发
 */
export const fileRename = async function (
  file: TAbstractFile,
  oldfile: string,
  plugin: FastSync,
  eventEnter: boolean = false,
) {
  if (plugin.settings.syncEnabled == false || plugin.settings.readonlySyncEnabled) return;
  if (file.path.endsWith(".md")) return;
  if (plugin.isIgnoredFile(file.path) && eventEnter) return;
  const newExcluded = isPathExcluded(file.path, plugin);
  const oldExcluded = isPathExcluded(oldfile, plugin);
  const runtime = getSyncRuntime(plugin);

  // Cross-exclusion-boundary rename handling
  // 跨排除边界重命名处理
  if (newExcluded && !oldExcluded) {
    runtime.downloadCommits.clear(plugin, oldfile);
    void fileDeleteByPath(oldfile, plugin);
    return;
  }
  if (!newExcluded && oldExcluded) {
    void fileModify(file, plugin, true);
    return;
  }
  if (newExcluded && oldExcluded) return;

  if (!(file instanceof TFile)) return;
  if (plugin.lastSyncPathRenamed.has(file.path)) {
    dump(`File rename intercepted: ${file.path}`);
    return;
  }

  if (plugin.syncOutbox && plugin.websocket?.useResourceCommit?.()) {
    const from = normalizePath(oldfile);
    const to = normalizePath(file.path);
    plugin.syncOutbox.move(from, to);
    // A live upload owns the old path until its receipt, timeout or disconnect.
    if (runtime.uploadTracker.hasActiveUpload(from) || runtime.uploadTracker.hasSentUpload(from) ||
        plugin.pendingFileRenames.some(entry => entry.newPath === from)) return;
  }

  await plugin.lockManager.withLock([oldfile, file.path], async () => {
    plugin.addIgnoredFile(file.path);
    try {
      dump(`File rename`, oldfile, file.path);

      if (runtime.uploadTracker.hasActiveUpload(oldfile)) {
        runtime.uploadTracker.cancelActive(oldfile, plugin);
        void fileModify(file, plugin);
        dump(`Upload cancelled due to file rename: ${oldfile}`);
      } else {
        // Move any pending download commit marker to the new path and skip hashing the truncated file
        // 若旧路径有未完成下载写盘标记，迁移到新路径并跳过对残缺文件计算哈希
        const movedPendingCommit = runtime.downloadCommits.move(plugin, oldfile, file.path, { moved: true });
        const { mtime, size } = file.stat;
        // The base hash is that of the last synced content; with unsynced local changes it must not be paired with current mtime/size
        // 基准哈希是上次同步的内容；本地若有未同步的修改，就不能和现在的时间、大小配对
        const cachedHash = plugin.fileHashManager.getValidHash(oldfile, mtime, size);
        let contentHash: string | null = null;
        let isCurrent = false;
        if (movedPendingCommit) {
          contentHash = "";
        } else {
          contentHash = plugin.fileHashManager.getPathHash(oldfile);
          isCurrent = contentHash != null && contentHash === cachedHash;
          if (contentHash == null) {
            contentHash = plugin.fileHashManager.getValidHash(file.path, mtime, size);
            if (contentHash == null) {
              if (isLargeBinarySyncRisk(file.stat.size, plugin)) {
                dump(`Skip rename hash for large attachment (${describeBinarySyncLimit(plugin)} limit): ${file.path}`, file.stat.size);
                return;
              }
              contentHash = await hashFileAsync(plugin.app, file.path);
            }
            isCurrent = true;
          }
        }

        const data = {
          vault: plugin.settings.vault,
          oldPath: oldfile,
          oldPathHash: hashContent(oldfile),
          path: file.path,
          pathHash: hashContent(file.path),
        };
        plugin.pendingFileRenames.push({
          oldPath: oldfile,
          newPath: file.path,
          contentHash,
          mtime: isCurrent ? mtime : 0,
          size: isCurrent ? size : 0,
        });
        if (!await plugin.concurrencyLimiter.waitForSlot(file.path, true)) return;
        if (plugin.websocket?.useResourceCommit?.()) plugin.syncOutbox?.sending(normalizePath(oldfile), normalizePath(file.path));
        void plugin.websocket.SendMessage("FileRename", data);
      }
    } finally {
      plugin.removeIgnoredFile(file.path);
    }
  }, { maxRetries: 5, retryInterval: 50 });
};

// ─── Inbound file handlers ────────────────────────────────────────────────────────────────
// ─── 下行文件操作处理 ──────────────────────────────────────────────────────────────────────

/**
 * Handle server instruction to upload attachment chunks.
 * 接收服务端文件上传指令 (FileUpload)。
 * @param data File upload instruction payload / 服务端文件上传指令消息载荷
 * @param plugin Plugin instance / 插件实例
 */
export const receiveFileUpload = async function (data: FileUploadMessage, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return;

  if (plugin.settings.readonlySyncEnabled) {
    dump(`Read-only mode: Intercepted file upload request for ${data.path}`);
    plugin.recordSyncCompleted("file", data.pageIndex);
    return;
  }
  if (isPathExcluded(data.path, plugin)) {
    plugin.recordSyncCompleted("file", data.pageIndex);
    return;
  }
  const runtime = getSyncRuntime(plugin);
  dump(`Receive file need upload (queued): `, data.path, data.sessionId);
  runtime.uploadTracker.registerSession(data.path, data.sessionId);

  const file = plugin.app.vault.getFileByPath(normalizePath(data.path));
  if (!file) {
    dump(`File not found for upload: ${data.path} `);
    plugin.recordSyncCompleted("file", data.pageIndex);
    return;
  }
  if (isLargeBinarySyncRisk(file.stat.size, plugin)) {
    dump(`Skip file upload for large attachment (${describeBinarySyncLimit(plugin)} limit): ${data.path}`, file.stat.size);
    runtime.downloadStorage.notifyLargeFileSkipped(plugin, data.path, file.stat.size, `Fast Note Sync skipped large file upload: ${data.path}`);
    plugin.recordSyncCompleted("file", data.pageIndex);
    return;
  }

  // Record owning download page for FileUploadAck attribution
  // NeedPush(FileUpload) 驱动的上传-回执往返：记录所属下载页供 Ack 到达时归账
  if (data.pageIndex !== undefined) {
    plugin.syncState.pendingFilePushPageIndex.set(data.path, data.pageIndex);
  }

  const chunkSize = data.chunkSize || 1024 * 1024;
  const actualTotalChunks = file.stat.size === 0 ? 1 : Math.ceil(file.stat.size / chunkSize);
  plugin.totalChunksToUpload += actualTotalChunks;

  const runUpload = async () => {
    if (!await plugin.concurrencyLimiter.waitForSlot(data.path, false, 10)) return;
    const vaultName = plugin.app.vault.getName();
    const checkpointKey = `fns-${vaultName}-uploadSession-${data.pathHash}`;
    runtime.uploadTracker.clearAckTimer(data.path);
    const uploadState = { cancelled: false, checkpointKey };
    runtime.uploadTracker.setActiveUpload(data.path, uploadState);
    runtime.uploadTracker.setContext(data.path, plugin.syncState.activeSyncContext);

    let sentSnapshot: SentFileUploadSnapshot | null = null;
    try {
      const { mtime, size } = file.stat;
      const retryManifest = plugin.syncOutbox?.retryManifest?.(normalizePath(data.path));
      let content: ArrayBuffer | null = null;
      try {
        logMemorySnapshot(`before upload read ${data.path}`);
        content = await plugin.app.vault.readBinary(file);
      } catch (e) {
        dump(`Failed to read file for upload: ${data.path}`, e);
      }
      if (!content) {
        runtime.uploadTracker.clearTracking(data.path);
        plugin.fileSyncTasks.failed++;
        plugin.totalChunksToUpload -= actualTotalChunks;
        plugin.concurrencyLimiter.releaseSlot(data.path);
        plugin.recordSyncCompleted("file", data.pageIndex);
        return;
      }

      // Hash the exact bytes about to be uploaded; a second read could see different content.
      // 哈希直接取自即将上传的字节，避免读取与重新读盘之间文件被改导致字节与哈希不同源。
      const contentHash = await hashArrayBuffer(content);
      logMemorySnapshot(`after upload hash ${file.path}`);
      // The server records the hash that was announced for this upload, but the content is only read now. If the
      // file changed in between, or the cached hash that was announced was stale, drop this upload and announce
      // the file again; otherwise the server would store these bytes under another version's hash.
      // 服务端按询问时报上去的哈希记录这次上传，内容却在此刻才读取。两者不符（文件中途被改，或报上去的缓存哈希已过期）时
      // 放弃这次上传并重新询问，否则服务端会把这份内容记在另一个版本的哈希下。
      const announcedHash = plugin.syncState?.announcedUploadHashes?.get(data.path);
      const mismatch = retryManifest && retryManifest !== `${content.byteLength}:${bytesToHex(sha256(new Uint8Array(content)))}`;
      if (mismatch || (announcedHash !== undefined && announcedHash !== contentHash)) {
        dump(`File content differs from the announced hash, announcing it again: ${data.path}`);
        content = null;
        try {
          plugin.app.saveLocalStorage(checkpointKey, null);
        } catch {
          /* ignore */
        }
        plugin.syncState?.announcedUploadHashes?.delete(data.path);
        plugin.syncState.pendingFilePushPageIndex.delete(data.path);
        // A stale cache entry would be announced again unchanged / 过期的缓存会被原样再报一次
        plugin.fileHashManager.removeCachedHash(data.path);
        runtime.uploadTracker.clearTracking(data.path);
        plugin.totalChunksToUpload -= actualTotalChunks;
        plugin.concurrencyLimiter.releaseSlot(data.path);
        plugin.recordSyncCompleted("file", data.pageIndex);
        if (retryManifest) {
          // Changed bytes require a fresh conflict choice, never a blind re-announcement.
          plugin.pendingUploadHashes.delete(data.path);
          plugin.localStorageManager.savePending("pendingUploadHashes", plugin.pendingUploadHashes);
          plugin.syncOutbox?.edit(normalizePath(data.path));
          plugin.syncOutbox?.wake();
          return;
        }
        void fileModify(file, plugin, false, true).catch((e) => dumpError(`Failed to announce changed file: ${data.path}`, e));
        return;
      }
      // Record the snapshot actually sent; FileUploadAck verifies local content against it.
      // 记录本次实际发送的快照，FileUploadAck 到达时据此校验本地内容是否仍等于上传内容。
      sentSnapshot = retryManifest ? { hash: contentHash, retryManifest, mtime, size } : { hash: contentHash };
      runtime.uploadTracker.recordSentUpload(data.path, sentSnapshot);
      // Temporarily store hash in pending map, update hashManager only after server FileUploadAck.
      // 将 hash 暂存到 pending map，等待服务端 FileUploadAck 后再写入 hashManager。
      plugin.pendingUploadHashes.set(data.path, contentHash);
      plugin.localStorageManager.savePending("pendingUploadHashes", plugin.pendingUploadHashes);

      // Resume upload: load the last interrupted checkpoint from localStorage
      // 断点续传：从 localStorage 读取上次中断的 checkpoint
      let startChunkIndex = 0;
      try {
        const cpRaw = plugin.app.loadLocalStorage(checkpointKey) as string | undefined;
        if (cpRaw) {
          const cp = JSON.parse(cpRaw) as { sessionId?: string; lastChunkIndex?: number; contentHash?: string };
          if (
            cp.sessionId === data.sessionId &&
            cp.contentHash === contentHash &&
            typeof cp.lastChunkIndex === "number" &&
            cp.lastChunkIndex >= 0 &&
            cp.lastChunkIndex < actualTotalChunks - 1
          ) {
            startChunkIndex = cp.lastChunkIndex + 1;
            dump(`Resume upload from chunk ${startChunkIndex}/${actualTotalChunks}: ${data.path}`);
          }
        }
      } catch (e) {
        dump(`Failed to read upload checkpoint for ${data.path}`, e);
      }

      if (startChunkIndex > 0) {
        plugin.uploadedChunksCount += startChunkIndex;
      }

      dump([
        {
          操作: "文件上传",
          路径: data.path,
          文件大小: `${(content.byteLength / 1024 / 1024).toFixed(2)} MB`,
          分片大小: `${(chunkSize / 1024).toFixed(0)} KB`,
          分片数量: actualTotalChunks,
          SessionID: data.sessionId.substring(0, 8) + "...",
        },
      ]);

      const sleepTime = Platform.isMobile ? 10 : 2;

      for (let i = startChunkIndex; i < actualTotalChunks; i++) {
        const start = i * chunkSize;
        const end = Math.min(start + chunkSize, content.byteLength);
        const length = end - start;
        const chunk = new Uint8Array(content, start, length);

        const sessionIdBytes = new TextEncoder().encode(data.sessionId);
        const chunkIndexBytes = new Uint8Array(4);
        const view = new DataView(chunkIndexBytes.buffer);
        view.setUint32(0, i, false);

        const frame = new Uint8Array(36 + 4 + chunk.byteLength);
        frame.set(sessionIdBytes, 0);
        frame.set(chunkIndexBytes, 36);
        frame.set(chunk, 40);

        const sendResult = await plugin.websocket.SendBinary(
          frame,
          BINARY_PREFIX_FILE_SYNC,
          () => {
            if (isPluginUnloading || uploadState.cancelled) {
              dump(`Upload aborted for ${data.path} (cancelled before send)`);
              return true;
            }
            return false;
          },
          () => {
            plugin.uploadedChunksCount++;
            const currentProgress = Math.floor(((i + 1) / actualTotalChunks) * 100);
            const isLastChunk = i + 1 === actualTotalChunks;

            if (!isLastChunk) {
              try {
                plugin.app.saveLocalStorage(
                  checkpointKey,
                  JSON.stringify({
                    sessionId: data.sessionId,
                    lastChunkIndex: i,
                    contentHash: contentHash,
                    timestamp: Date.now(),
                  }),
                );
              } catch (e) {
                dump(`Failed to save upload checkpoint for ${data.path}`, e);
              }
            }

            SyncLogManager.getInstance().addOrUpdateLog({
              id: data.sessionId,
              type: "send",
              action: "FileUpload",
              path: data.path,
              status: isLastChunk ? "success" : "pending",
              progress: currentProgress,
            });
          },
        );

        if (sendResult === "closed") {
          dump(`Upload interrupted for ${data.path} at chunk ${i}/${actualTotalChunks} (connection closed), will resume after reconnect`);
          if (sentSnapshot) runtime.uploadTracker.removeSentUpload(data.path, sentSnapshot);
          SyncLogManager.getInstance().addOrUpdateLog({
            id: data.sessionId,
            type: "send",
            action: "FileUpload",
            path: data.path,
            status: "pending",
            message: "连接已断开，等待重连后续传",
          });
          plugin.concurrencyLimiter.releaseSlot(data.path);
          return;
        }

        if (uploadState.cancelled) {
          if (sentSnapshot) runtime.uploadTracker.removeSentUpload(data.path, sentSnapshot);
          const currentSessionId = runtime.uploadTracker.getSessionByPath(data.path);
          if (!currentSessionId || currentSessionId === data.sessionId) {
            try { plugin.app.saveLocalStorage(checkpointKey, null); } catch {
              // Ignore localStorage cleanup errors
              // 忽略本地存储清理失败
            }
          }
          return;
        }
        if (sendResult === "cancelled" || isPluginUnloading) {
          if (sentSnapshot) runtime.uploadTracker.removeSentUpload(data.path, sentSnapshot);
          try { plugin.app.saveLocalStorage(checkpointKey, null); } catch {
            // Ignore localStorage cleanup errors
            // 忽略本地存储清理失败
          }
          plugin.concurrencyLimiter.releaseSlot(data.path);
          plugin.recordSyncCompleted("file", data.pageIndex);
          return;
        }

        await sleep(sleepTime);
      }

      content = null;
      if (!uploadState.cancelled && runtime.uploadTracker.hasSession(data.sessionId)) {
        runtime.uploadTracker.armAckTimeout(data.path, plugin, async (target, p) => { await fileModify(target, p, false, true); });
      }

      if (plugin.settings.cloudPreviewEnabled && plugin.settings.cloudPreviewAutoDeleteLocal) {
        const ext = file.path.substring(file.path.lastIndexOf(".")).toLowerCase();
        const isRestricted = FileCloudPreview.isRestrictedType(ext);
        if (plugin.settings.cloudPreviewTypeRestricted && !isRestricted) return;

        void (async () => {
          await sleep(2000);
          if (isPluginUnloading) return;
          try {
            const apiService = new HttpApiService(plugin);
            const serverInfo = await apiService.getFileInfo(file.path);
            if (
              serverInfo &&
              serverInfo.path === file.path &&
              serverInfo.size === file.stat.size &&
              serverInfo.mtime === file.stat.mtime
            ) {
              dump(`Cloud Preview: Auto delete verified file: ${file.path}`);
              plugin.addIgnoredFile(file.path);
              try {
                await vaultDelete(plugin.app.vault, file);
                plugin.fileHashManager.removeFileHash(file.path);
              } finally {
                plugin.removeIgnoredFile(file.path);
              }
            } else if (serverInfo) {
              dump(`Cloud Preview: Auto delete skip, info mismatch for ${file.path}`, { server: serverInfo, local: file.stat });
            }
          } catch (e) {
            dump(`Cloud Preview: Auto delete failed to fetch info for ${file.path}`, e);
          }
        })();
      }
    } catch (e) {
      dump(`Upload process error for ${data.path}`, e);
      if (sentSnapshot) runtime.uploadTracker.removeSentUpload(data.path, sentSnapshot);
      try { plugin.app.saveLocalStorage(checkpointKey, null); } catch {
        // Ignore localStorage cleanup errors
        // 忽略本地存储清理失败
      }
      runtime.uploadTracker.clearTracking(data.path);
      plugin.fileSyncTasks.failed++;
      plugin.totalChunksToUpload -= actualTotalChunks;
      plugin.concurrencyLimiter.releaseSlot(data.path);
      plugin.recordSyncCompleted("file", data.pageIndex);
    } finally {
      runtime.uploadTracker.clearActiveUploadIfSame(data.path, uploadState);
    }
  };

  void runUpload();
};

/**
 * Handle server file update notification and initiate download.
 * 接收服务端文件更新通知 (FileSyncUpdate)。
 * @param data File sync update payload / 服务端文件更新通知消息载荷
 * @param plugin Plugin instance / 插件实例
 */
export const receiveFileSyncUpdate = async function (data: ReceiveFileSyncUpdateMessage, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return;

  plugin.pendingFileDeleteAcks.delete(data.path);
  if (isPathExcluded(data.path, plugin)) {
    plugin.recordSyncCompleted("file", data.pageIndex);
    return;
  }
  if (skipNotePathAttachmentMessage(plugin, "FileUpdate", [data.path], data.pageIndex)) return;
  const runtime = getSyncRuntime(plugin);
  if (plugin.syncOutbox?.deferPush(normalizePath(data.path)) ||
      partialDownloadNeedsReview(plugin, normalizePath(data.path))) {
    const receipt = (data as { receipt?: string }).receipt;
    if (receipt) plugin.websocket.confirmApplied(receipt);
    plugin.recordSyncCompleted("file", data.pageIndex);
    return;
  }
  // Server push will overwrite the path: drop in-flight upload snapshots so a late old Ack cannot
  // confirm stale bytes while the remote version is being applied.
  // 服务端推送将覆盖该路径：作废在途上传快照，避免迟到旧 Ack 在远端版本落盘前确认陈旧字节。
  clearSentFileUploadsForPath(plugin, data.path);
  if (isLargeBinarySyncRisk(data.size, plugin)) {
    dump(`Skip file download for large attachment (${describeBinarySyncLimit(plugin)} limit): ${data.path}`, data.size);
    runtime.downloadStorage.notifyLargeFileSkipped(plugin, data.path, data.size, `Fast Note Sync skipped large file download: ${data.path}`);
    plugin.recordSyncCompleted("file", data.pageIndex);
    return;
  }

  // On-demand preview takes effect from the very first sync and must not depend on initial sync completion.
  // 按需预览从首次同步起生效，不能依赖首次同步已经成功完成。
  if (plugin.settings.cloudPreviewEnabled) {
    if (plugin.settings.cloudPreviewTypeRestricted) {
      const ext = data.path.substring(data.path.lastIndexOf(".")).toLowerCase();
      if (FileCloudPreview.isRestrictedType(ext)) {
        dump(`Cloud Preview: Skipping restricted file download: ${data.path}`);
        plugin.recordSyncCompleted("file", data.pageIndex);
        return;
      }
    } else {
      dump(`Cloud Preview: Skipping all file downloads: ${data.path}`);
      plugin.recordSyncCompleted("file", data.pageIndex);
      return;
    }
  }

  // Already have this version (for example a round that was cut off is offered again): don't download it again
  // 本地已是这个版本（例如被打断的轮次重新下发）：不再重复下载
  const localFile = plugin.app.vault.getFileByPath(normalizePath(data.path));
  if (
    localFile &&
    data.contentHash &&
    !runtime.downloadCommits.hasPending(plugin, data.path) &&
    plugin.fileHashManager.getValidHash(localFile.path, localFile.stat.mtime, localFile.stat.size) === data.contentHash
  ) {
    dump(`Skip file download, local copy is already this version: ${data.path}`);
    plugin.fileHashManager.setFileHash(localFile.path, data.contentHash, localFile.stat.mtime, localFile.stat.size);
    advanceFileSyncTime(plugin, data.lastTime);
    plugin.recordSyncCompleted("file", data.pageIndex);
    return;
  }

  const slotKey = `download_${data.path}`;
  if (!await plugin.concurrencyLimiter.waitForSlot(slotKey, false, -10)) return;

  try {
    if (
      plugin.settings.cloudPreviewEnabled &&
      (!plugin.settings.cloudPreviewTypeRestricted ||
        FileCloudPreview.isRestrictedType(data.path.substring(data.path.lastIndexOf(".")).toLowerCase()))
    ) {
      plugin.concurrencyLimiter.releaseSlot(slotKey);
      plugin.recordSyncCompleted("file", data.pageIndex);
      return;
    }
    while (runtime.downloadStorage.getBufferBytes() > MAX_DOWNLOAD_BUFFER_BYTES) {
      await sleep(200);
    }

    dump(`Receive file sync update(download): `, data.path);
    const tempKey = `temp_${data.path}`;
    const tempSession: FileDownloadSession = {
      commitGuard: captureDownloadGuard(plugin, data.path),
      path: data.path,
      contentHash: data.contentHash,
      ctime: data.ctime,
      mtime: data.mtime,
      lastTime: data.lastTime,
      sessionId: "",
      totalChunks: 0,
      size: data.size,
      pageIndex: data.pageIndex,
      initialSlotKey: slotKey,
      lastActivityAt: Date.now(),
      ...runtime.downloadStorage.createDownloadStorage(plugin, `init_${data.pathHash}`, data.size),
    };
    plugin.fileDownloadSessions.set(tempKey, tempSession);

    void plugin.websocket.SendMessage("FileChunkDownload", {
      vault: plugin.settings.vault,
      path: data.path,
      pathHash: data.pathHash,
    });
    plugin.totalFilesToDownload++;
  } catch (e) {
    plugin.concurrencyLimiter.releaseSlot(slotKey);
    throw e;
  }
};

/**
 * Handle remote attachment deletion notifications.
 * 接收服务端文件删除通知。
 * @param data File delete payload from server / 服务端文件删除消息载荷
 * @param plugin Plugin instance / 插件实例
 */
export const receiveFileSyncDelete = async function (data: ReceivePathMessage, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return;

  if (isPathExcluded(data.path, plugin)) {
    plugin.recordSyncCompleted("file", data.pageIndex);
    return;
  }
  if (skipNotePathAttachmentMessage(plugin, "FileDelete", [data.path], data.pageIndex)) return;

  dump(`Receive file delete: `, data.path);
  const normalizedPath = normalizePath(data.path);
  const runtime = getSyncRuntime(plugin);

  const hasLocalOrPending =
    plugin.app.vault.getFileByPath(normalizedPath) instanceof TFile ||
    runtime.downloadCommits.hasPending(plugin, normalizedPath);
  if (hasLocalOrPending && await keepFileForVariantDelete(plugin, data.path, normalizedPath)) {
    advanceFileSyncTime(plugin, data.lastTime);
    plugin.recordSyncCompleted("file", data.pageIndex);
    return;
  }

  let keptLocal: TFile | null = null;
  await plugin.lockManager.withLock(normalizedPath, async () => {
    const file = plugin.app.vault.getFileByPath(normalizedPath);
    if (file instanceof TFile) {
      if (blockAliasedRemoteMutation(plugin, file, data.path, "FileDelete")) return;
      const decision = await decideRemoteDeleteAction({
        plugin,
        normalizedPath,
        hasPendingEdit: plugin.pendingUploadHashes.has(normalizedPath),
        computeLocalHash: async () => {
          const digest = plugin.fileHashManager.getPlaintextDigest?.(normalizedPath);
          if (digest) {
            if (isLargeBinarySyncRisk(file.stat.size, plugin)) return null;
            const bytes = await plugin.app.vault.readBinary(file);
            if (bytesToHex(sha256(new Uint8Array(bytes))) !== digest) {
              plugin.fileHashManager.removeCachedHash(normalizedPath);
              return null;
            }
          }
          let localHash = plugin.fileHashManager.getValidHash(normalizedPath, file.stat.mtime, file.stat.size);
          if (localHash === null && !isLargeBinarySyncRisk(file.stat.size, plugin)) {
            localHash = await hashFileAsync(plugin.app, normalizedPath);
          }
          return localHash;
        },
      });
      if (decision === "keep-only") {
        SyncLogManager.getInstance().addLog("receive", "FileDeleteConflict", `本地文件尚未同步且已重新上传，等待服务端确认，保留本地: ${normalizedPath}`, "cancelled", data.path);
        return;
      }
      if (decision === "keep-and-reupload") {
        SyncLogManager.getInstance().addLog("receive", "FileDeleteConflict", `本地存在未同步的改动，保留本地并重新上传: ${normalizedPath}`, "cancelled", data.path);
        keptLocal = file;
        return;
      }
      runtime.downloadCommits.clear(plugin, normalizedPath);
      plugin.addIgnoredFile(normalizedPath);
      plugin.lastSyncPathDeleted.add(normalizedPath);
      try {
        await plugin.app.fileManager.trashFile(file);
        plugin.fileHashManager.removeFileHash(normalizedPath);
        plugin.lastSyncMtime.delete(normalizedPath);
        // Server deleted the path: drop old upload snapshots and pending hashes so a late old Ack
        // cannot rebuild a baseline for the deleted path.
        // 服务端已删除该路径：作废旧上传快照与待确认哈希，避免迟到旧 Ack 为已删路径重建基线。
        clearFileUploadStateForPath(plugin, data.path);
        advanceFileSyncTime(plugin, data.lastTime);
      } finally {
        window.setTimeout(() => {
          plugin.removeIgnoredFile(normalizedPath);
          plugin.lastSyncPathDeleted.delete(normalizedPath);
        }, 500);
      }
    } else {
      runtime.downloadCommits.clear(plugin, normalizedPath);
      clearFileUploadStateForPath(plugin, data.path);
    }
  }, { maxRetries: 5, retryInterval: 100 }).catch((e) => {
    dumpError(`[FastSync] Failed to receiveFileSyncDelete: ${normalizedPath}`, e);
    const message = e instanceof Error ? e.message : String(e);
    SyncLogManager.getInstance().addLog("receive", "FileDelete", message, "error", data.path);
    notifySyncFailureOnce(plugin, data.path, message);
    plugin.fileSyncTasks.failed++;
  });

  plugin.recordSyncCompleted("file", data.pageIndex);
  // The server no longer has this file, so its content must be sent even if it equals the old baseline
  // 服务端已没有这个文件，即使内容与旧基准相同也要上传
  if (keptLocal) void fileModify(keptLocal, plugin, false, true);
};

/**
 * Handle remote attachment mtime update notifications.
 * 接收服务端文件 mtime 更新通知。
 * @param data File mtime update payload / 服务端文件 mtime 更新消息载荷
 * @param plugin Plugin instance / 插件实例
 */
export const receiveFileSyncMtime = async function (data: ReceiveMtimeMessage, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return;
  const runtime = getSyncRuntime(plugin);
  const pendingPage = plugin.syncState.pendingFilePushPageIndex.get(data.path);
  const completionPage = pendingPage ?? data.pageIndex;
  runtime.uploadTracker.clearTracking(data.path);
  runtime.uploadTracker.clearPathMeta(data.path);
  clearSentFileUploadsForPath(plugin, data.path);
  plugin.syncState.pendingFilePushPageIndex.delete(data.path);
  plugin.concurrencyLimiter.releaseSlot(data.path);

  if (isPathExcluded(data.path, plugin)) {
    plugin.recordSyncCompleted("file", completionPage);
    return;
  }
  if (skipNotePathAttachmentMessage(plugin, "FileMtime", [data.path], completionPage)) return;

  dump(`Receive file sync mtime: `, data.path, data.mtime);
  const normalizedPath = normalizePath(data.path);

  await plugin.lockManager.withLock(normalizedPath, async () => {
    const file = plugin.app.vault.getFileByPath(normalizedPath);
    if (file) {
      if (isLargeBinarySyncRisk(file.stat.size, plugin) || (Platform.isMobile && file.stat.size >= STREAM_COMMIT_MIN_BYTES)) {
        dump(`Skip binary mtime rewrite for large attachment: ${normalizedPath}`, file.stat.size);
        plugin.lastSyncMtime.set(data.path, data.mtime);
        advanceFileSyncTime(plugin, data.lastTime);
        return;
      }
      plugin.addIgnoredFile(normalizedPath);
      try {
        const content = await plugin.app.vault.readBinary(file);
        await plugin.app.vault.modifyBinary(file, content, { ...(data.ctime > 0 && { ctime: data.ctime }), ...(data.mtime > 0 && { mtime: data.mtime }) });
        plugin.lastSyncMtime.set(data.path, data.mtime);
        advanceFileSyncTime(plugin, data.lastTime);
      } finally {
        window.setTimeout(() => {
          plugin.removeIgnoredFile(normalizedPath);
        }, 500);
      }
    }
  }, { maxRetries: 5, retryInterval: 100 }).catch((e) => {
    dumpError(`[FastSync] Failed to receiveFileSyncMtime: ${normalizedPath}`, e);
    if (!checkAndNotifyCaseConflict(e, data.path, plugin, "FileMtime")) {
      const message = e instanceof Error ? e.message : String(e);
      SyncLogManager.getInstance().addLog("receive", "FileMtime", message, "error", data.path);
      notifySyncFailureOnce(plugin, data.path, message);
    }
    plugin.fileSyncTasks.failed++;
  });

  if (data.path) plugin.concurrencyLimiter.releaseSlot(data.path);
  plugin.recordSyncCompleted("file", completionPage);
};

/**
 * Handle server metadata response for a chunked file download.
 * 接收服务端分片下载响应 (FileSyncChunkDownload)。
 * @param data Chunked download metadata payload / 分片下载元数据消息载荷
 * @param plugin Plugin instance / 插件实例
 */
export const receiveFileSyncChunkDownload = async function (data: FileSyncChunkDownloadMessage, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return;
  const runtime = getSyncRuntime(plugin);

  dump(`Receive file chunk download: `, data.path, data.sessionId, `totalChunks: ${data.totalChunks}`);
  dump("文件下载", {
    路径: data.path,
    文件大小: `${(data.size / 1024 / 1024).toFixed(2)} MB`,
    分片大小: `${(data.chunkSize / 1024).toFixed(0)} KB`,
    分片数量: data.totalChunks,
    SessionID: data.sessionId.substring(0, 8) + "...",
  });

  const tempKey = `temp_${data.path}`;
  const tempSession = plugin.fileDownloadSessions.get(tempKey);
  if (!tempSession) {
    dump(`Ignore unsolicited file chunk download reply: ${data.path}`);
    return;
  }
  const session: FileDownloadSession = {
    commitGuard: tempSession.commitGuard,
    // The request may have been redirected by a server rename before this reply arrived.
    // 回复到达前，请求可能已被服务端重命名转到新路径
    path: tempSession.path || data.path,
    contentHash: data.contentHash,
    ctime: data.ctime,
    mtime: data.mtime,
    lastTime: tempSession.lastTime,
    sessionId: data.sessionId,
    totalChunks: data.totalChunks,
    size: data.size,
    pageIndex: tempSession.pageIndex,
    initialSlotKey: tempSession.initialSlotKey,
    lastActivityAt: Date.now(),
    windowed: Boolean(data.window),
    ...runtime.downloadStorage.createDownloadStorage(plugin, data.sessionId, data.size),
  };
  plugin.fileDownloadSessions.set(data.sessionId, session);
  plugin.fileDownloadSessions.delete(tempKey);

  if (data.totalChunks > 0 && session.tempDir) {
    const baseDir = getTempChunksDir(plugin);
    try {
      if (!(await plugin.app.vault.adapter.exists(baseDir))) {
        await plugin.app.vault.adapter.mkdir(baseDir);
      }
      if (!(await plugin.app.vault.adapter.exists(session.tempDir))) {
        await plugin.app.vault.adapter.mkdir(session.tempDir);
      }
    } catch (e) {
      if (!(await plugin.app.vault.adapter.exists(session.tempDir))) {
        dumpError(`Temp dir creation failed for session ${session.sessionId}, will retry on first chunk`, e);
      }
    }
  }

  if (!plugin.isSyncing) {
    plugin.totalChunksToDownload += data.totalChunks;
  }

  const isTotalChunksZero = data.totalChunks === 0;
  SyncLogManager.getInstance().addOrUpdateLog({
    id: data.sessionId,
    type: "receive",
    action: "FileDownload",
    path: data.path,
    status: isTotalChunksZero ? "success" : "pending",
    progress: isTotalChunksZero ? 100 : 0,
  });

  if (data.window && data.totalChunks > 0) {
    const fail = (error: unknown) => {
      if (plugin.fileDownloadSessions.get(data.sessionId) !== session) return;
      void runtime.downloadStorage.failSession(plugin, session, formatDownloadError(error), s => runtime.downloadGuard.release(s));
    };
    if (!Number.isSafeInteger(data.chunkSize) || data.chunkSize < 65536 ||
        !Number.isSafeInteger(data.size) || data.size <= 0 ||
        Math.ceil(data.size / data.chunkSize) !== data.totalChunks) {
      fail(new Error("Invalid download geometry"));
      return;
    }
    const { DownloadWindow } = await import("./download_window");
    if (plugin.fileDownloadSessions.get(data.sessionId) !== session || session.isCompleting) return;
    session.credits = new DownloadWindow(data.size, data.chunkSize, Platform.isMobile,
      () => Promise.resolve(undefined),
      index => plugin.fileDownloadSessions.get(data.sessionId) === session && plugin.websocket.requestChunk(data.sessionId, index),
      fail, () => activeDocument.hidden || plugin.pendingNoteModifies.size > 0,
      () => plugin.fileDownloadSessions.size);
    void session.credits.pump();
  }
  if (data.totalChunks === 0) {
    const finalSession = plugin.fileDownloadSessions.get(data.sessionId);
    if (finalSession) {
      await handleFileChunkDownloadComplete(finalSession, plugin);
    }
  }
};

/**
 * Handle FileSyncEnd notification.
 * 接收文件同步结束通知。
 * @param data Raw file sync end payload / 原始文件同步结束消息载荷
 * @param plugin Plugin instance / 插件实例
 */
export const receiveFileSyncEnd = async function (data: unknown, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return;
  dump(`Receive file sync end:`, data);

  const syncData = data as SyncEndData;
  plugin.fileSyncTasks.needUpload = syncData.needUploadCount || 0;
  plugin.fileSyncTasks.needModify = syncData.needModifyCount || 0;
  plugin.fileSyncTasks.needSyncMtime = syncData.needSyncMtimeCount || 0;
  plugin.fileSyncTasks.needDelete = syncData.needDeleteCount || 0;

  // During a sync round, apply the round's lastTime only when the round has finished: the downloads it
  // requested may still be queued, and a client killed before they finish must be offered them again.
  // 同步轮次进行中时，等本轮结束才写入 lastTime：本轮请求的下载可能仍在排队，客户端在下载完成前被杀掉时，
  // 下一轮必须重新收到这些文件。
  const roundContext = plugin.syncState?.activeSyncContext;
  if (roundContext) {
    deferredFileSyncTime(plugin, roundContext).end = syncData.lastTime;
  } else {
    plugin.localStorageManager.setMetadata("lastFileSyncTime", syncData.lastTime);
  }
  plugin.syncTypeCompleteCount++;
};

/**
 * Check local attachments against the server after initial sync when cloud preview is enabled.
 * 检查并上传附件（用于开启云预览后的首次同步后）。
 * @param plugin Plugin instance / 插件实例
 */
export const checkAndUploadAttachments = async function (plugin: FastSync) {
  if (!plugin.settings.cloudPreviewEnabled || plugin.settings.readonlySyncEnabled) return;

  const apiService = new HttpApiService(plugin);
  const files = plugin.app.vault.getFiles();
  dump(`Cloud Preview: Start checking ${files.length} files for server status...`);

  let checkedCount = 0;
  let uploadCount = 0;
  for (const file of files) {
    if (file.extension === "md") continue;
    if (isPathExcluded(file.path, plugin)) continue;
    checkedCount++;
    try {
      const res = await apiService.getFileInfo(file.path);
      if (!res) {
        dump(`Cloud Preview: File missing on server, starting upload: ${file.path}`);
        // Missing on the server: upload even if the content equals the local baseline
        // 服务端没有此文件：即使内容与本地基准相同也要上传
        await fileModify(file, plugin, false, true);
        uploadCount++;
      }
    } catch (e) {
      dump(`Cloud Preview: Failed to check file status for ${file.path}`, e);
    }
    if (checkedCount % 10 === 0) {
      await sleep(50);
    }
  }

  dump(`Cloud Preview: Check complete. Total attachment files: ${checkedCount}, Uploaded: ${uploadCount}`);
};

/**
 * Handle an incoming binary attachment chunk frame.
 * 处理接收到的二进制文件分片。
 * @param buf Raw binary frame buffer or Blob / 原始二进制分片帧缓冲或 Blob
 * @param plugin Plugin instance / 插件实例
 */
export const handleFileChunkDownload = async function (buf: ArrayBuffer | Blob, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false || isPluginUnloading) return;

  const binaryData = buf instanceof Blob ? await buf.arrayBuffer() : buf;
  if (binaryData.byteLength < 40 || isPluginUnloading) {
    dump(`File chunk download dropped: invalid payload length ${binaryData.byteLength}`);
    return;
  }

  const sessionIdBytes = new Uint8Array(binaryData, 0, 36);
  const sessionId = new TextDecoder().decode(sessionIdBytes);
  const chunkIndexBytes = new Uint8Array(binaryData, 36, 4);
  const view = new DataView(chunkIndexBytes.buffer, chunkIndexBytes.byteOffset, 4);
  const chunkIndex = view.getUint32(0, false);
  let chunkData = binaryData.slice(40);

  const session = plugin.fileDownloadSessions.get(sessionId);
  if (!session) {
    const message = `File download chunk dropped: session not found (${sessionId}), chunk ${chunkIndex}`;
    dumpError(message);
    SyncLogManager.getInstance().addOrUpdateLog({
      id: sessionId,
      type: "receive",
      action: "FileDownload",
      status: "error",
      progress: 0,
      message,
    });
    return;
  }
  const runtime = getSyncRuntime(plugin);
  const releaseOwner = (s: FileDownloadSession) => runtime.downloadGuard.release(s);
  session.lastActivityAt = Date.now();

  try {
    if (chunkIndex >= session.totalChunks) {
      await runtime.downloadStorage.failSession(plugin, session, `Invalid chunk index ${chunkIndex}, total chunks ${session.totalChunks}`, releaseOwner);
      return;
    }

    const startedAt = performance.now();
    if (session.credits) chunkData = session.credits.resolve(chunkIndex, chunkData);
    let isNewChunk = false;
    if (session.tempDir) {
      try {
        if (!(await plugin.app.vault.adapter.exists(session.tempDir))) {
          const baseDir = getTempChunksDir(plugin);
          try {
            if (!(await plugin.app.vault.adapter.exists(baseDir))) {
              await plugin.app.vault.adapter.mkdir(baseDir);
            }
            await plugin.app.vault.adapter.mkdir(session.tempDir);
          } catch (mkdirErr) {
            if (!(await plugin.app.vault.adapter.exists(session.tempDir))) {
              throw mkdirErr;
            }
          }
        }
        const chunkPath = normalizePath(`${session.tempDir}/${chunkIndex}.bin`);
        isNewChunk = !session.downloadedChunks?.has(chunkIndex);
        await plugin.app.vault.adapter.writeBinary(chunkPath, chunkData);
        session.downloadedChunks?.add(chunkIndex);
      } catch (e) {
        if (session.size <= MAX_DOWNLOAD_BUFFER_BYTES) {
          dumpError(`File chunk temp write failed, fallback to memory: ${session.path} chunk ${chunkIndex}`, e);
          isNewChunk = await runtime.downloadStorage.fallbackToMemory(plugin, session, chunkIndex, chunkData);
        } else {
          await runtime.downloadStorage.failSession(plugin, session, `Failed to write temp chunk ${chunkIndex}: ${formatDownloadError(e)}`, releaseOwner);
          return;
        }
      }
    } else {
      isNewChunk = runtime.downloadStorage.storeMemoryChunk(session, chunkIndex, chunkData);
    }

    if (isNewChunk) plugin.downloadedChunksCount++;
    session.credits?.committed(chunkIndex, performance.now() - startedAt);

    const completedCount = runtime.downloadStorage.getCompletedDownloadChunks(session);
    SyncLogManager.getInstance().addOrUpdateLog({
      id: sessionId,
      type: "receive",
      action: "FileDownload",
      path: session.path,
      status: completedCount === session.totalChunks ? "success" : "pending",
      progress: session.totalChunks === 0 ? 100 : Math.floor((completedCount / session.totalChunks) * 100),
    });

    if (completedCount === session.totalChunks) {
      await handleFileChunkDownloadComplete(session, plugin);
    }
  } catch (e) {
    await runtime.downloadStorage.failSession(plugin, session, `Failed to receive chunk ${chunkIndex}: ${formatDownloadError(e)}`, releaseOwner);
  }
};

/**
 * Handle server-initiated windowed download failure (`SyncChunkError`).
 * Matches the exact `sessionId` so a stale error for an older session never terminates a newer
 * download session for the same path.
 * 处理服务端下发的窗口下载失败通知（`SyncChunkError`），按精确 sessionId 匹配，
 * 避免旧会话的迟到错误误杀同路径的新下载会话。
 * @param data SyncChunkError payload containing the failed session ID / 包含失败会话 ID 的错误载荷
 * @param plugin Plugin instance / 插件实例
 */
export const receiveSyncChunkError = async function (
  data: { session?: unknown; message?: unknown },
  plugin: FastSync,
): Promise<void> {
  const sessionId = typeof data?.session === "string" ? data.session : "";
  if (!sessionId) return;
  const session = plugin.fileDownloadSessions.get(sessionId);
  if (!session || session.sessionId !== sessionId || session.isCompleting) return;
  const runtime = getSyncRuntime(plugin);
  const releaseOwner = (s: FileDownloadSession) => runtime.downloadGuard.release(s);
  // Server already failed and closed this download window; stop local credits immediately
  // without echoing a redundant `-1` cancel back.
  // 服务端已关闭该下载窗口：立即停止本地信用窗口，无需回发多余的 `-1` 取消帧。
  session.windowCancelSent = true;
  const message = typeof data.message === "string" && data.message
    ? data.message
    : "Server chunk download failed";
  await runtime.downloadStorage.failSession(plugin, session, message, releaseOwner);
};

/**
 * Handle remote attachment rename notifications.
 * 接收服务端文件重命名通知。
 * @param data File rename payload from server / 服务端文件重命名消息载荷
 * @param plugin Plugin instance / 插件实例
 */
export const receiveFileSyncRename = async function (
  data: {
    oldPath: string;
    path: string;
    mtime?: number;
    ctime?: number;
    contentHash?: string;
    lastTime?: number;
    size?: number;
    pathHash?: string;
    pageIndex?: number;
  },
  plugin: FastSync,
) {
  if (plugin.settings.syncEnabled == false) return;
  const runtime = getSyncRuntime(plugin);

  if (isPathExcluded(data.path, plugin) || isPathExcluded(data.oldPath, plugin)) {
    runtime.downloadCommits.clear(plugin, data.oldPath);
    plugin.recordSyncCompleted("file", data.pageIndex);
    return;
  }
  if (skipNotePathAttachmentMessage(plugin, "FileRename", [data.oldPath, data.path], data.pageIndex)) return;

  dump(`Receive file rename:`, data.oldPath, "->", data.path);
  const normalizedOldPath = normalizePath(data.oldPath);
  const normalizedNewPath = normalizePath(data.path);
  const commitPatch: Partial<DownloadCommitMeta> = {
    ...(data.size !== undefined && { size: data.size }),
    ...(data.mtime !== undefined && { mtime: data.mtime }),
    ...(data.ctime !== undefined && { ctime: data.ctime }),
    ...(data.contentHash && { contentHash: data.contentHash }),
  };

  let downloadingSession: FileDownloadSession | undefined;
  for (const sess of plugin.fileDownloadSessions.values()) {
    if (normalizePath(sess.path) === normalizedOldPath) {
      downloadingSession = sess;
      break;
    }
  }

  if (downloadingSession) {
    dump(`Redirecting active file download session: ${downloadingSession.path} -> ${data.path}`);
    runtime.downloadCommits.move(plugin, normalizedOldPath, normalizedNewPath, commitPatch);
    runtime.downloadGuard.move(plugin, downloadingSession, data.path);
    if (data.contentHash) {
      downloadingSession.contentHash = data.contentHash;
    }
    // The old path was renamed on the server: drop its in-flight upload state so a late old Ack
    // leaves no baseline at the vanished path.
    // 旧路径已在服务端改名，作废旧路径的在途上传状态，避免迟到旧 Ack 为已不存在的路径留下基线。
    clearFileUploadStateForPath(plugin, data.oldPath);
    plugin.recordSyncCompleted("file", data.pageIndex);
    return;
  }

  await plugin.lockManager.withLock([normalizedOldPath, normalizedNewPath], async () => {
    const file = plugin.app.vault.getFileByPath(normalizedOldPath);
    if (file instanceof TFile) {
      if (blockAliasedRemoteMutation(plugin, file, data.oldPath, "FileRename")) return;
      if (blockAliasedRemoteMutation(plugin, plugin.app.vault.getFileByPath(normalizedNewPath), data.path, "FileRename")) return;
      plugin.addIgnoredFile(normalizedNewPath);
      plugin.addIgnoredFile(normalizedOldPath);
      plugin.lastSyncPathRenamed.add(normalizedNewPath);

      try {
        const targetFile = plugin.app.vault.getFileByPath(normalizedNewPath);
        if (targetFile && targetFile !== file) {
          await plugin.app.fileManager.trashFile(targetFile);
        }

        const isCurrent = !!data.contentHash && plugin.fileHashManager.getValidHash(data.oldPath, file.stat.mtime, file.stat.size) === data.contentHash;
        await plugin.app.vault.rename(file, normalizedNewPath);
        const hadPendingOld = runtime.downloadCommits.move(plugin, normalizedOldPath, normalizedNewPath, commitPatch);
        if (!hadPendingOld) {
          runtime.downloadCommits.clear(plugin, normalizedNewPath);
        }

        if (data.mtime) {
          const renamedFile = plugin.app.vault.getFileByPath(normalizedNewPath);
          if (renamedFile instanceof TFile) {
            if (isLargeBinarySyncRisk(renamedFile.stat.size, plugin) || (Platform.isMobile && renamedFile.stat.size >= STREAM_COMMIT_MIN_BYTES)) {
              dump(`Skip renamed binary mtime rewrite for large attachment: ${normalizedNewPath}`, renamedFile.stat.size);
            } else {
              const content = await plugin.app.vault.readBinary(renamedFile);
              await plugin.app.vault.modifyBinary(renamedFile, content, { ...((data.ctime ?? 0) > 0 && { ctime: data.ctime }), ...((data.mtime ?? 0) > 0 && { mtime: data.mtime }) });
            }
          }
        }

        plugin.fileHashManager.removeFileHash(data.oldPath);
        if (!hadPendingOld) {
          const renamedFile = plugin.app.vault.getFileByPath(normalizedNewPath);
          plugin.fileHashManager.setFileHash(
            data.path,
            data.contentHash || "",
            isCurrent && renamedFile instanceof TFile ? renamedFile.stat.mtime : 0,
            isCurrent && renamedFile instanceof TFile ? renamedFile.stat.size : 0,
          );
        }
        // Remote rename landed: the old path is gone and the new path now holds the remote version;
        // drop in-flight upload state for both paths so a late old Ack cannot roll the baseline back.
        // 远端改名已落地：旧路径不再存在、新路径由远端版本接管，清理两路径的在途上传状态，避免迟到旧 Ack 回退新基线。
        clearFileUploadStateForPath(plugin, data.oldPath);
        clearFileUploadStateForPath(plugin, data.path);

        advanceFileSyncTime(plugin, data.lastTime);
      } finally {
        window.setTimeout(() => {
          plugin.removeIgnoredFile(normalizedNewPath);
          plugin.removeIgnoredFile(normalizedOldPath);
          plugin.lastSyncPathRenamed.delete(normalizedNewPath);
        }, 500);
      }
    } else {
      const targetFile = plugin.app.vault.getFileByPath(normalizedNewPath);
      if (targetFile instanceof TFile) {
        const sizeMatch = data.size === undefined || targetFile.stat.size === data.size;
        if (sizeMatch) {
          if (isLargeBinarySyncRisk(targetFile.stat.size, plugin)) {
            dump(`Skip rename target hash for large attachment (${describeBinarySyncLimit(plugin)} limit): ${data.path}`, targetFile.stat.size);
            plugin.recordSyncCompleted("file", data.pageIndex);
            return;
          }
          const localContentHash = await hashFileAsync(plugin.app, targetFile.path);
          if (localContentHash === data.contentHash) {
            dump(`Target attachment already exists and matches hash, skipping rename: ${data.path}`);
            runtime.downloadCommits.clear(plugin, normalizedOldPath);
            runtime.downloadCommits.clear(plugin, normalizedNewPath);
            plugin.fileHashManager.setFileHash(data.path, data.contentHash, targetFile.stat.mtime, targetFile.stat.size);
            clearFileUploadStateForPath(plugin, data.oldPath);
            clearFileUploadStateForPath(plugin, data.path);
            plugin.recordSyncCompleted("file", data.pageIndex);
            return;
          }
        }
      }

      dump(`Local attachment not found for rename, requesting RePush: ${data.oldPath} -> ${data.path}`);
      runtime.downloadCommits.clear(plugin, normalizedOldPath);
      // The old path was renamed on the server: drop its in-flight upload state so a late old Ack
      // leaves no baseline at the vanished path.
      // 旧路径已被服务端改名：作废旧路径在途上传状态，避免迟到旧 Ack 为不存在的路径留下基线。
      clearFileUploadStateForPath(plugin, data.oldPath);
      void plugin.websocket.SendMessage("FileRePush", {
        vault: plugin.settings.vault,
        path: data.path,
        pathHash: data.pathHash,
      });
      if (data.contentHash) {
        plugin.fileHashManager.setFileHash(data.path, data.contentHash);
      }
    }
  }, { maxRetries: 10, retryInterval: 100 }).catch((e) => {
    dumpError(`[FastSync] Failed to receiveFileSyncRename: ${normalizedOldPath} -> ${normalizedNewPath}`, e);
    if (!checkAndNotifyCaseConflict(e, data.path, plugin, "FileRename")) {
      const message = e instanceof Error ? e.message : String(e);
      SyncLogManager.getInstance().addLog("receive", "FileRename", message, "error", data.path);
      notifySyncFailureOnce(plugin, data.path, message);
    }
    plugin.fileSyncTasks.failed++;
  });

  plugin.recordSyncCompleted("file", data.pageIndex);
};

/**
 * Assemble/stream a completed download session to disk with commit guards and markers.
 * 完成文件下载并校验落盘。
 * @param session Completed download session / 已收齐分片的下载会话
 * @param plugin Plugin instance / 插件实例
 */
const handleFileChunkDownloadComplete = async function (session: FileDownloadSession, plugin: FastSync) {
  if (session.isCompleting) return;
  session.isCompleting = true;
  session.credits?.stop();
  const runtime = getSyncRuntime(plugin);
  const releaseOwner = (s: FileDownloadSession) => runtime.downloadGuard.release(s);
  const slotKey = session.initialSlotKey || `download_${session.path}`;
  const normalizedPath = normalizePath(session.path);
  const commit = { marked: false };
  try {
    if (isLargeBinarySyncRisk(session.size, plugin)) {
      dump(`Skip assembling large downloaded attachment (${describeBinarySyncLimit(plugin)} limit): ${session.path}`, session.size);
      await runtime.downloadStorage.cleanupSession(plugin, session, releaseOwner);
      return;
    }

    const chunkError = await checkDownloadChunks(plugin, session);
    if (chunkError) {
      await runtime.downloadStorage.failSession(plugin, session, chunkError, releaseOwner, false);
      return;
    }

    const vault = plugin.app.vault as unknown as {
      appendBinary?: (file: TFile, data: ArrayBuffer, options?: { ctime?: number; mtime?: number }) => Promise<void>;
    };
    const streamCommit = session.totalChunks > 1 && session.size >= STREAM_COMMIT_MIN_BYTES && typeof vault.appendBinary === "function";

    let completeFile: Uint8Array | null = null;
    if (!streamCommit) {
      completeFile = new Uint8Array(session.size);
      let offset = 0;
      for (let i = 0; i < session.totalChunks; i++) {
        const chunk = await readDownloadChunk(plugin, session, i);
        if (!chunk) {
          await runtime.downloadStorage.failSession(plugin, session, `Missing downloaded chunk ${i}`, releaseOwner, false);
          return;
        }
        if (offset + chunk.byteLength > completeFile.byteLength) {
          await runtime.downloadStorage.failSession(plugin, session, `Downloaded file size mismatch: exceeds expected ${session.size}`, releaseOwner, false);
          return;
        }
        completeFile.set(new Uint8Array(chunk), offset);
        offset += chunk.byteLength;
      }
      if (offset !== session.size) {
        await runtime.downloadStorage.failSession(plugin, session, `Downloaded file size mismatch: got ${offset}, expected ${session.size}`, releaseOwner, false);
        return;
      }
    }

    let commitAborted = false;
    const plaintext = streamCommit ? sha256.create() : undefined;
    let streamedHash: StreamingFileHash | undefined;
    await plugin.lockManager.withLock(normalizedPath, async () => {
      runtime.downloadGuard.assertCommittable(plugin, session);
      plugin.addIgnoredFile(normalizedPath);
      const timeOptions = { ...(session.ctime > 0 && { ctime: session.ctime }), ...(session.mtime > 0 && { mtime: session.mtime }) };
      // Keep the retry count when the same version is written again. Resetting it on every write would mean the
      // limit is never reached for a write that keeps getting interrupted.
      // 重下同一个版本时沿用已用的重试次数，否则每次重写都会清零，写盘反复被打断时上限永远不会生效
      const previous = runtime.downloadCommits.read(plugin, normalizedPath);
      const sameVersion =
        previous &&
        previous.size === session.size &&
        previous.mtime === session.mtime &&
        (previous.contentHash || "") === (session.contentHash || "");
      runtime.downloadCommits.mark(plugin, normalizedPath, {
        size: session.size,
        mtime: session.mtime,
        ctime: session.ctime,
        contentHash: session.contentHash || undefined,
        startedAt: Date.now(),
        ...(sameVersion && { attempts: previous.attempts, lastAttemptAt: previous.lastAttemptAt }),
      });
      commit.marked = true;
      try {
        if (completeFile) {
          const file = plugin.app.vault.getFileByPath(normalizedPath);
          if (file) {
            await plugin.app.vault.modifyBinary(file, completeFile.buffer as ArrayBuffer, timeOptions);
          } else {
            await ensureParentFolder(plugin, normalizedPath);
            runtime.downloadGuard.assertCreateCommittable(plugin, session, normalizedPath, commit, (p, target) => runtime.downloadCommits.clear(p, target));
            await plugin.app.vault.createBinary(normalizedPath, completeFile.buffer as ArrayBuffer, timeOptions);
          }
        } else {
          // Hash the incoming plaintext, not a subsequent read of a possibly
          // edited local file.
          // 对收到的明文分片直接计算哈希，避免写盘后重读被编辑过的本地文件。
          streamedHash = session.contentHash ? undefined : new StreamingFileHash(session.size);
          const first = await readDownloadChunk(plugin, session, 0);
          if (!first) throw new Error(`Missing downloaded chunk 0`);
          plaintext?.update(new Uint8Array(first));
          streamedHash?.update(new Uint8Array(first));
          let file = plugin.app.vault.getFileByPath(normalizedPath);
          if (file) {
            await plugin.app.vault.modifyBinary(file, first);
          } else {
            await ensureParentFolder(plugin, normalizedPath);
            runtime.downloadGuard.assertCreateCommittable(plugin, session, normalizedPath, commit, (p, target) => runtime.downloadCommits.clear(p, target));
            await plugin.app.vault.createBinary(normalizedPath, first);
            file = plugin.app.vault.getFileByPath(normalizedPath);
            if (!file) throw new Error(`Created file not found: ${normalizedPath}`);
          }
          const interrupted = async (chunk: ArrayBuffer) => {
            commitAborted = true;
            // Android can finish an already-dispatched append at the old path
            // after the vault moved the file. Only trash our exact orphan chunk.
            if (!plugin.syncOutbox?.movingFile(normalizedPath, file.path)) return;
            await sleep(100);
            const orphan = plugin.app.vault.getFileByPath(normalizedPath);
            if (!orphan || orphan === file || orphan.stat.size !== chunk.byteLength) return;
            const mtime = orphan.stat.mtime;
            const written = new Uint8Array(await plugin.app.vault.readBinary(orphan));
            const expected = new Uint8Array(chunk);
            if (written.length !== expected.length || !written.every((byte, i) => byte === expected[i])) return;
            if (!plugin.syncOutbox.movingFile(normalizedPath, file.path) ||
                plugin.app.vault.getFileByPath(normalizedPath) !== orphan || orphan.stat.mtime !== mtime ||
                orphan.stat.size !== chunk.byteLength || plugin.app.vault.getFileByPath(file.path) !== file) return;
            plugin.addIgnoredFile(normalizedPath);
            try {
              await vaultDelete(plugin.app.vault, orphan);
            } finally {
              plugin.removeIgnoredFile(normalizedPath);
            }
            plugin.syncOutbox.wake();
          };
          for (let i = 1; i < session.totalChunks; i++) {
            const chunk = await readDownloadChunk(plugin, session, i);
            if (!chunk) throw new Error(`Missing downloaded chunk ${i}`);
            // A user can rename a still-streaming file between chunk reads.
            // Never follow the mutable TFile into their new destination.
            if (file.path !== normalizedPath || plugin.app.vault.getFileByPath(normalizedPath) !== file) {
              commitAborted = true;
              return;
            }
            plaintext?.update(new Uint8Array(chunk));
            streamedHash?.update(new Uint8Array(chunk));
            await vault.appendBinary!(file, chunk, i === session.totalChunks - 1 ? timeOptions : undefined);
            if (file.path !== normalizedPath) {
              await interrupted(chunk);
              return;
            }
          }
          if (file.path !== normalizedPath) { commitAborted = true; return; }
          const written = await plugin.app.vault.adapter.stat(normalizedPath);
          if (!written || written.size !== session.size) {
            throw new Error(`Written file size mismatch: got ${written?.size}, expected ${session.size}`);
          }
          if (file.path !== normalizedPath || plugin.app.vault.getFileByPath(normalizedPath) !== file) {
            commitAborted = true;
            return;
          }
        }
      } finally {
        window.setTimeout(() => {
          plugin.removeIgnoredFile(normalizedPath);
        }, 500);
      }

      advanceFileSyncTime(plugin, session.lastTime);

      let contentHash = session.contentHash;
      if (!contentHash) {
        contentHash = completeFile
          ? await hashArrayBuffer(completeFile.buffer as ArrayBuffer)
          : streamedHash ? streamedHash.digest() : await hashFileAsync(plugin.app, normalizedPath);
        dump(`Download complete: server missing hash, local calculated: ${session.path}`, contentHash);
      } else {
        dump(`Download complete: using server provided hash: ${session.path}`, contentHash);
      }
      plugin.fileHashManager.setFileHash(session.path, contentHash, session.mtime, session.size,
        plaintext ? bytesToHex(plaintext.digest()) : undefined);
      plugin.lastSyncMtime.set(session.path, session.mtime);
      // Remote version committed: drop old upload snapshots and pending hashes so a late old Ack
      // cannot roll the freshly established baseline back.
      // 远端版本已写盘：作废旧上传快照与待确认哈希，防止迟到旧 Ack 回退刚建立的新基线。
      clearFileUploadStateForPath(plugin, session.path);
      runtime.downloadCommits.clear(plugin, normalizedPath);
      commit.marked = false;
      dump(`Download complete and hash updated for: ${session.path}`, contentHash);
    }, { maxRetries: 5, retryInterval: 100 });

    if (commitAborted) {
      runtime.downloadStorage.releaseSessionMemory(session);
      plugin.fileDownloadSessions.delete(session.sessionId);
      if (session.tempDir) await clearTempChunksDir(plugin, session.sessionId);
      releaseOwner(session);
      plugin.recordSyncCompleted("file", session.pageIndex);
      return;
    }
    runtime.downloadStorage.releaseSessionMemory(session);
    plugin.fileDownloadSessions.delete(session.sessionId);
    if (session.tempDir) await clearTempChunksDir(plugin, session.sessionId);
    releaseOwner(session);
    plugin.downloadedFilesCount++;
    plugin.recordSyncCompleted("file", session.pageIndex);
  } catch (e) {
    dumpError(`Error completing file download for ${session.path}`, e);
    if (commit.marked && !plugin.app.vault.getFileByPath(normalizedPath)) {
      runtime.downloadCommits.clear(plugin, normalizedPath);
    }
    if (!checkAndNotifyCaseConflict(e, session.path, plugin, "FileDownload")) {
      const message = `Failed to complete download: ${formatDownloadError(e)}`;
      SyncLogManager.getInstance().addOrUpdateLog({
        id: session.sessionId,
        type: "receive",
        action: "FileDownload",
        path: session.path,
        status: "error",
        progress: session.totalChunks === 0 ? 0 : Math.floor((runtime.downloadStorage.getCompletedDownloadChunks(session) / session.totalChunks) * 100),
        message,
      });
      notifySyncFailureOnce(plugin, session.path, message);
    }
    await runtime.downloadStorage.cleanupSession(plugin, session, releaseOwner, true);
  } finally {
    plugin.concurrencyLimiter.releaseSlot(slotKey);
  }
};

/**
 * Recover interrupted downloads after a sync round finishes.
 * 重新下载上次写盘被打断的附件（同步一轮结束后调用）。
 * @param plugin Plugin instance / 插件实例
 * @returns Number of recovery downloads requested / 本次发起的恢复下载数量
 */
export const recoverInterruptedDownloads = async function (plugin: FastSync, onlyPath?: string): Promise<number> {
  return getSyncRuntime(plugin).downloadCommits.recoverInterrupted(plugin, receiveFileSyncUpdate, onlyPath);
};

// ─── File ACK handlers ────────────────────────────────────────────────────────────────────
// ─── 文件同步回执处理 ──────────────────────────────────────────────────────────────────────

/**
 * Use the acknowledged destination path. Only legacy receipts without a path use FIFO.
 * 收到 FileRenameAck 时只确认对应路径，旧版无路径回执沿用队首匹配。
 * @param data FileRenameAck payload / FileRenameAck 消息载荷
 * @param plugin Plugin instance / 插件实例
 */
export const receiveFileRenameAck = function (data: { lastTime?: number; path?: string }, plugin: FastSync) {
  const queue = plugin.pendingFileRenames;
  const index = data.path ? queue.findIndex(item => item.newPath === data.path) : 0;
  if (index < 0) return;
  const pending = queue.splice(index, 1)[0];
  if (pending) {
    plugin.syncOutbox?.ackMove(normalizePath(pending.oldPath), normalizePath(pending.newPath), pending.contentHash || undefined);
    plugin.fileHashManager.removeFileHash(pending.oldPath);
    if (!getSyncRuntime(plugin).downloadCommits.hasPending(plugin, pending.newPath)) {
      plugin.fileHashManager.setFileHash(pending.newPath, pending.contentHash, pending.mtime, pending.size);
    }
  }
  advanceFileSyncTime(plugin, data.lastTime);
  if (data.path) plugin.concurrencyLimiter.releaseSlot(data.path);
  else plugin.concurrencyLimiter.releaseFifoSlot();
};

/**
 * Handle FileUploadAck by committing the pending hash, clearing the upload checkpoint, and settling the page.
 * 收到 FileUploadAck，提交待确认哈希、清除断点续传记录并归账所属同步页。
 * @param data FileUploadAck payload / FileUploadAck 消息载荷
 * @param plugin Plugin instance / 插件实例
 */
export const receiveFileUploadAck = async function (
  data: { lastTime?: number; path?: string; pathHash?: string; revision?: string },
  plugin: FastSync,
) {
  // Server confirmed the upload: finish synchronous bookkeeping first (release slot, settle
  // page, clear watchdog), then verify local content asynchronously. Cache only when it still
  // matches the sent bytes; otherwise advance the baseline only.
  // 服务端确认上传成功，先同步完成记账（释放槽位、归账分页、清看门狗），
  // 再异步校验本地内容是否仍是发送时的字节：只有一致才写哈希缓存，不一致只推进同步基准。
  const runtime = getSyncRuntime(plugin);
  let path: string | undefined;
  let sent: SentFileUploadSnapshot | undefined;
  let confirmedHash: string | undefined;
  if (data.path) {
    path = data.path;
    runtime.uploadTracker.clearTracking(path);
    runtime.uploadTracker.clearPathMeta(path);
    sent = runtime.uploadTracker.takeSentUpload(path);
    plugin.syncState?.announcedUploadHashes?.delete(path);
    confirmedHash = sent?.hash ?? plugin.pendingUploadHashes?.get(path);
    plugin.concurrencyLimiter.releaseSlot(path);
  }
  if (data.pathHash) {
    const vaultName = plugin.app.vault.getName();
    try { plugin.app.saveLocalStorage(`fns-${vaultName}-uploadSession-${data.pathHash}`, null); } catch {
      // Ignore localStorage cleanup errors
      // 忽略本地存储清理失败
    }
  }
  advanceFileSyncTime(plugin, data.lastTime);
  const pushPageIndex = path ? plugin.syncState.pendingFilePushPageIndex.get(path) : undefined;
  if (path) plugin.syncState.pendingFilePushPageIndex.delete(path);
  plugin.recordSyncCompleted("file", pushPageIndex);

  if (!path || confirmedHash === undefined) return;
  // The server only confirmed the bytes actually sent; a local edit in flight must not pair the old hash with the new stat.
  // 服务端确认的内容只是实际发送的字节；上传期间若本地又改了，不能把旧哈希配到新 stat 上。
  let file: TFile | null;
  try {
    file = plugin.app.vault.getFileByPath(normalizePath(path));
  } catch {
    file = null;
  }
  const confirmed = sent?.retryManifest && file && file.stat.mtime === sent.mtime && file.stat.size === sent.size
    ? sent.retryManifest : undefined;
  plugin.syncOutbox?.ackEdit(normalizePath(path), confirmedHash, confirmed, data.revision);
  let verified = false;
  let diskHash: string | null = null;
  let frozenMtime = 0;
  let frozenSize = 0;
  if (file) {
    // Snapshot stat before hashing so a concurrent edit cannot get the old hash cached under the new stat.
    // 先固定 stat 再校验哈希：等待期间若附件又被编辑，不能用新 stat 配旧哈希写入缓存。
    frozenMtime = file.stat.mtime;
    frozenSize = file.stat.size;
    try {
      diskHash = await hashFileAsync(plugin.app, normalizePath(path));
      verified = true;
    } catch (e) {
      dumpError(`[FastSync] FileUploadAck failed to read current attachment: ${path}`, e);
    }
  }
  if (verified && diskHash === confirmedHash) {
    plugin.fileHashManager.setFileHash(path, confirmedHash, frozenMtime, frozenSize);
  } else {
    advanceFileUploadBaseline(plugin, path, confirmedHash);
    if (!file) dump(`FileUploadAck: local attachment gone, baseline advanced only: ${path}`);
  }
  // Clear the pending entry only when the content state is known (file gone or read succeeded)
  // and it still holds the confirmed hash; a read failure keeps pending like note/config so the
  // incremental scan cannot skip the path on its mtime filter.
  // 仅当内容状态已判定（本地已删或读取成功）且 pending 仍是本次确认的哈希时才清除；
  // 读取失败时保留 pending，与笔记/配置一致，避免增量扫描按 mtime 跳过该路径。
  const contentStateKnown = !file || verified;
  if (contentStateKnown && plugin.pendingUploadHashes?.get(path) === confirmedHash) {
    plugin.pendingUploadHashes.delete(path);
    plugin.localStorageManager.savePending("pendingUploadHashes", plugin.pendingUploadHashes);
  }
};

/**
 * Handle FileDeleteAck by removing the confirmed path from the hash manager and releasing its slot.
 * 收到 FileDeleteAck，从 hashManager 移除已确认删除的路径并释放并发槽位。
 * @param data FileDeleteAck payload / FileDeleteAck 消息载荷
 * @param plugin Plugin instance / 插件实例
 */
export const receiveFileDeleteAck = function (data: { lastTime?: number; path?: string }, plugin: FastSync) {
  if (data.path && plugin.pendingFileDeleteAcks.has(data.path)) {
    plugin.syncOutbox?.ackDelete(normalizePath(data.path));
    plugin.fileHashManager.removeFileHash(data.path);
    plugin.pendingFileDeleteAcks.delete(data.path);
  }
  advanceFileSyncTime(plugin, data.lastTime);
  if (data.path) {
    plugin.concurrencyLimiter.releaseSlot(data.path);
  }
};

/**
 * Recover an upload whose server-side session was expired or not found.
 * 当服务端上传会话过期或不存在时触发重新上传恢复。
 * @param sessionId Missing upload session ID / 缺失的上传会话 ID
 * @param plugin Plugin instance / 插件实例
 */
export const receiveFileUploadSessionNotFound = function (sessionId: string, plugin: FastSync) {
  const runtime = getSyncRuntime(plugin);
  const path = runtime.uploadTracker.getPathBySession(sessionId);
  if (path) {
    runtime.uploadTracker.recoverUpload(path, plugin, async (target, p) => { await fileModify(target, p, false, true); });
  }
};
