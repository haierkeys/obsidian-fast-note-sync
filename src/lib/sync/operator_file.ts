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
  hashFileAsync,
  vaultDelete,
} from "../utils/helpers";
import { FileCloudPreview } from "../storage/file_cloud_preview";
import { SyncLogManager } from "./sync_log_manager";
import { HttpApiService } from "../api/http_api_service";
import type FastSync from "../../main";

import { getSyncRuntime, getLatestSyncRuntime } from "./sync_runtime";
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

/** 作废当前插件实例上所有在途下载会话 / Invalidate all in-flight downloads for this plugin instance */
export function invalidateFileDownloads(plugin: FastSync): void {
  getSyncRuntime(plugin).downloadGuard.invalidate();
}

/** 捕获当前本地文件 stat 作为下载提交守卫快照 / Capture local file stats for the download commit guard */
function captureDownloadGuard(plugin: FastSync, path: string): NonNullable<FileDownloadSession["commitGuard"]> {
  return getSyncRuntime(plugin).downloadGuard.capture(plugin, path);
}

/** 清除指定路径的未完成下载写盘标记 / Remove the pending download commit marker for a path */
export const clearDownloadCommit = (plugin: FastSync, path: string): void => {
  getSyncRuntime(plugin).downloadCommits.clear(plugin, path);
};

/** 重置所有未完成下载写盘标记的重试计数 / Reset recovery attempt counts for pending download commits */
export const resetDownloadCommitAttempts = (plugin: FastSync): void => {
  getSyncRuntime(plugin).downloadCommits.resetAttempts(plugin);
};

/** 清空全部未完成下载写盘标记 / Clear all pending download commit markers */
export const clearAllDownloadCommits = (plugin: FastSync): void => {
  getSyncRuntime(plugin).downloadCommits.clearAll(plugin);
};

/** 判断路径是否存在未完成的下载写盘标记 / Whether a path has an interrupted download commit marker */
export const hasPendingDownloadCommit = (plugin: FastSync, path: string): boolean => {
  return getSyncRuntime(plugin).downloadCommits.hasPending(plugin, path);
};

/** 扫描并失败化超时的停滞下载会话 / Sweep and fail stalled download sessions */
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

/** 清空上传队列追踪状态（无参时兼容清理最近活跃实例） / Clear upload queue tracking state */
export const clearUploadQueue = (plugin?: FastSync): void => {
  const runtime = plugin ? getSyncRuntime(plugin) : getLatestSyncRuntime();
  runtime?.uploadTracker.clearAll();
};

/** 中止所有进行中的文件操作（插件卸载时调用） / Abort all active file operations on plugin unload */
export const abortAllFileOperations = (plugin?: FastSync): void => {
  setPluginUnloading(true);
  const runtime = plugin ? getSyncRuntime(plugin) : getLatestSyncRuntime();
  runtime?.uploadTracker.abortAll();
  dump("All file operations aborted.");
};

/** 重置文件操作状态（插件加载时调用） / Reset file operations state on plugin load */
export const resetFileOperations = (): void => {
  setPluginUnloading(false);
};

// ─── Outbound file handlers / 上行文件操作处理 ─────────────────────────────────────────────

/**
 * 文件（非笔记）修改事件处理
 * Handle local attachment modification events.
 */
export const fileModify = async function (
  file: TAbstractFile,
  plugin: FastSync,
  eventEnter: boolean = false,
  forceCheck = false,
) {
  if (plugin.settings.syncEnabled == false || plugin.settings.readonlySyncEnabled) return;
  if (!(file instanceof TFile)) return;
  if (file.path.endsWith(".md")) return;
  if (eventEnter && plugin.isIgnoredFile(file.path)) return;
  if (isPathExcluded(file.path, plugin)) return;
  const runtime = getSyncRuntime(plugin);
  // 上次下载写盘被打断，本地文件可能残缺：不上传，等重新下载覆盖
  // The last download write was interrupted and the local file may be truncated: don't upload it
  if (runtime.downloadCommits.hasPending(plugin, file.path)) {
    dump(`Skip file modify: previous download write was interrupted: ${file.path}`);
    return;
  }

  if (isLargeBinarySyncRisk(file.stat.size, plugin)) {
    dump(`Skip file modify for large attachment (${describeBinarySyncLimit(plugin)} limit): ${file.path}`, file.stat.size);
    runtime.downloadStorage.notifyLargeFileSkipped(plugin, file.path, file.stat.size, `Fast Note Sync skipped large file: ${file.path}`);
    return;
  }

  await plugin.lockManager.withLock(file.path, async () => {
    plugin.addIgnoredFile(file.path);
    try {
      const baseHash = plugin.fileHashManager.getPathHash(file.path);
      const lastSyncMtime = plugin.lastSyncMtime.get(file.path);

      // --- 优化：先尝试从缓存获取有效哈希 ---
      let contentHash = plugin.fileHashManager.getValidHash(file.path, file.stat.mtime, file.stat.size);

      if (contentHash !== null) {
        if (!forceCheck && contentHash === baseHash && (lastSyncMtime !== undefined && lastSyncMtime === file.stat.mtime)) {
          dump(`File modify intercepted (cache match): ${file.path}`);
          return;
        }
      } else {
        contentHash = await hashFileAsync(plugin.app, file.path);
        logMemorySnapshot(`after modify hash ${file.path}`);
      }

      const data = {
        vault: plugin.settings.vault,
        path: file.path,
        pathHash: hashContent(file.path),
        contentHash: contentHash,
        mtime: file.stat.mtime,
        ctime: getSafeCtime(file.stat),
        size: file.stat.size,
        // 始终传递 baseHash 信息，如果不可用则标记 baseHashMissing
        ...(baseHash !== null ? { baseHash } : { baseHashMissing: true }),
      };
      // 将 hash 暂存到 pending map，等待服务端 FileUploadAck 后再写入 hashManager
      // Temporarily store hash in pending map, update hashManager only after server FileUploadAck
      plugin.pendingFileDeleteAcks.delete(file.path);
      plugin.pendingUploadHashes.set(file.path, contentHash);
      plugin.localStorageManager.savePending("pendingUploadHashes", plugin.pendingUploadHashes);
      if (!await plugin.concurrencyLimiter.waitForSlot(file.path)) return;
      runtime.uploadTracker.setContext(file.path, plugin.syncState.activeSyncContext);
      runtime.uploadTracker.armAckTimeout(file.path, plugin, (target, p) => fileModify(target, p, false, true));
      void plugin.websocket.SendMessage("FileUploadCheck", data);
      dump(`File modify check sent`, data.path, data.contentHash);
    } finally {
      plugin.removeIgnoredFile(file.path);
    }
  }, { maxRetries: 5, retryInterval: 50 });
};

/**
 * 文件删除事件处理
 * Handle local attachment deletion events.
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
  // 用户删掉了一个上次没写完的文件：删除照常同步，标记不再需要
  // The user deleted a file whose last download write was interrupted: sync the delete, drop the marker
  runtime.downloadCommits.clear(plugin, file.path);

  await plugin.lockManager.withLock(file.path, async () => {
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
 * 按路径字符串发送文件删除消息（用于无法获取 TFile 对象的场景）
 * Send file delete message by path string (when TFile is unavailable, e.g. old path after rename).
 */
export const fileDeleteByPath = async function (filePath: string, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false || plugin.settings.readonlySyncEnabled) return;
  if (filePath.endsWith(".md")) return;
  if (isPathExcluded(filePath, plugin)) return;
  if (plugin.lastSyncPathDeleted.has(filePath)) return;

  const runtime = getSyncRuntime(plugin);
  await plugin.lockManager.withLock(filePath, async () => {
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
 * 文件重命名事件处理
 * Handle local attachment rename events.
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

  // 跨排除边界重命名处理 / Cross-exclusion-boundary rename handling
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

  await plugin.lockManager.withLock(file.path, async () => {
    plugin.addIgnoredFile(file.path);
    try {
      dump(`File rename`, oldfile, file.path);

      if (runtime.uploadTracker.hasActiveUpload(oldfile)) {
        runtime.uploadTracker.cancelActive(oldfile, plugin);
        void fileModify(file, plugin);
        dump(`Upload cancelled due to file rename: ${oldfile}`);
      } else {
        // 若旧路径有未完成下载写盘标记，迁移到新路径并跳过对残缺文件计算哈希
        // Move any pending download commit marker to the new path and skip hashing the truncated file
        const movedPendingCommit = runtime.downloadCommits.move(plugin, oldfile, file.path);
        const { mtime, size } = file.stat;
        // 基准哈希是上次同步的内容；本地若有未同步的修改，就不能和现在的时间、大小配对
        // The base hash is that of the last synced content; with unsynced local changes it must not be paired with current mtime/size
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
        void plugin.websocket.SendMessage("FileRename", data);
      }
    } finally {
      plugin.removeIgnoredFile(file.path);
    }
  }, { maxRetries: 5, retryInterval: 50 });
};

// ─── Inbound file handlers / 下行文件操作处理 ──────────────────────────────────────────────

/**
 * 接收服务端文件上传指令 (FileUpload)
 * Handle server instruction to upload attachment chunks.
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

  // NeedPush(FileUpload) 驱动的上传-回执往返：记录所属下载页供 Ack 到达时归账
  // Record owning download page for FileUploadAck attribution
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

    try {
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

      const contentHash = await hashFileAsync(plugin.app, file.path);
      logMemorySnapshot(`after upload hash ${file.path}`);
      plugin.pendingUploadHashes.set(data.path, contentHash);
      plugin.localStorageManager.savePending("pendingUploadHashes", plugin.pendingUploadHashes);
      plugin.fileHashManager.setFileHash(data.path, contentHash, file.stat.mtime, file.stat.size);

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
          const currentSessionId = runtime.uploadTracker.getSessionByPath(data.path);
          if (!currentSessionId || currentSessionId === data.sessionId) {
            try { plugin.app.saveLocalStorage(checkpointKey, null); } catch { /* ignore */ }
          }
          return;
        }
        if (sendResult === "cancelled" || isPluginUnloading) {
          try { plugin.app.saveLocalStorage(checkpointKey, null); } catch { /* ignore */ }
          plugin.concurrencyLimiter.releaseSlot(data.path);
          plugin.recordSyncCompleted("file", data.pageIndex);
          return;
        }

        await sleep(sleepTime);
      }

      content = null;
      if (!uploadState.cancelled && runtime.uploadTracker.hasSession(data.sessionId)) {
        runtime.uploadTracker.armAckTimeout(data.path, plugin, (target, p) => fileModify(target, p, false, true));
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
      try { plugin.app.saveLocalStorage(checkpointKey, null); } catch { /* ignore */ }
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
 * 接收服务端文件更新通知 (FileSyncUpdate)
 * Handle server file update notification and initiate download.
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
  if (isLargeBinarySyncRisk(data.size, plugin)) {
    dump(`Skip file download for large attachment (${describeBinarySyncLimit(plugin)} limit): ${data.path}`, data.size);
    runtime.downloadStorage.notifyLargeFileSkipped(plugin, data.path, data.size, `Fast Note Sync skipped large file download: ${data.path}`);
    plugin.recordSyncCompleted("file", data.pageIndex);
    return;
  }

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
 * 接收服务端文件删除通知
 * Handle remote attachment deletion notifications.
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
    if (data.lastTime && data.lastTime > Number(plugin.localStorageManager.getMetadata("lastFileSyncTime"))) {
      plugin.localStorageManager.setMetadata("lastFileSyncTime", data.lastTime);
    }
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
        if (data.lastTime && data.lastTime > Number(plugin.localStorageManager.getMetadata("lastFileSyncTime"))) {
          plugin.localStorageManager.setMetadata("lastFileSyncTime", data.lastTime);
        }
      } finally {
        window.setTimeout(() => {
          plugin.removeIgnoredFile(normalizedPath);
          plugin.lastSyncPathDeleted.delete(normalizedPath);
        }, 500);
      }
    } else {
      runtime.downloadCommits.clear(plugin, normalizedPath);
    }
  }, { maxRetries: 5, retryInterval: 100 }).catch((e) => {
    dumpError(`[FastSync] Failed to receiveFileSyncDelete: ${normalizedPath}`, e);
    const message = e instanceof Error ? e.message : String(e);
    SyncLogManager.getInstance().addLog("receive", "FileDelete", message, "error", data.path);
    notifySyncFailureOnce(plugin, data.path, message);
    plugin.fileSyncTasks.failed++;
  });

  plugin.recordSyncCompleted("file", data.pageIndex);
  if (keptLocal) void fileModify(keptLocal, plugin);
};

/**
 * 接收服务端文件 mtime 更新通知
 * Handle remote attachment mtime update notifications.
 */
export const receiveFileSyncMtime = async function (data: ReceiveMtimeMessage, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return;
  const runtime = getSyncRuntime(plugin);
  const pendingPage = plugin.syncState.pendingFilePushPageIndex.get(data.path);
  const completionPage = pendingPage ?? data.pageIndex;
  runtime.uploadTracker.clearTracking(data.path);
  runtime.uploadTracker.clearPathMeta(data.path);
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
        if (data.lastTime && data.lastTime > Number(plugin.localStorageManager.getMetadata("lastFileSyncTime"))) {
          plugin.localStorageManager.setMetadata("lastFileSyncTime", data.lastTime);
        }
        return;
      }
      plugin.addIgnoredFile(normalizedPath);
      try {
        const content = await plugin.app.vault.readBinary(file);
        await plugin.app.vault.modifyBinary(file, content, { ...(data.ctime > 0 && { ctime: data.ctime }), ...(data.mtime > 0 && { mtime: data.mtime }) });
        plugin.lastSyncMtime.set(data.path, data.mtime);
        if (data.lastTime && data.lastTime > Number(plugin.localStorageManager.getMetadata("lastFileSyncTime"))) {
          plugin.localStorageManager.setMetadata("lastFileSyncTime", data.lastTime);
        }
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
 * 接收服务端分片下载响应 (FileSyncChunkDownload)
 * Handle server metadata response for a chunked file download.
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
    path: data.path,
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

  if (data.totalChunks === 0) {
    const finalSession = plugin.fileDownloadSessions.get(data.sessionId);
    if (finalSession) {
      await handleFileChunkDownloadComplete(finalSession, plugin);
    }
  }
};

/**
 * 接收文件同步结束通知
 * Handle FileSyncEnd notification.
 */
export const receiveFileSyncEnd = async function (data: unknown, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return;
  dump(`Receive file sync end:`, data);

  const syncData = data as SyncEndData;
  plugin.fileSyncTasks.needUpload = syncData.needUploadCount || 0;
  plugin.fileSyncTasks.needModify = syncData.needModifyCount || 0;
  plugin.fileSyncTasks.needSyncMtime = syncData.needSyncMtimeCount || 0;
  plugin.fileSyncTasks.needDelete = syncData.needDeleteCount || 0;

  plugin.localStorageManager.setMetadata("lastFileSyncTime", syncData.lastTime);
  plugin.syncTypeCompleteCount++;
};

/**
 * 检查并上传附件 (用于开启云预览后的首次同步后)
 * Check local attachments against the server after initial sync when cloud preview is enabled.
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
        await fileModify(file, plugin, false);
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
 * 处理接收到的二进制文件分片
 * Handle an incoming binary attachment chunk frame.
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
  const chunkData = binaryData.slice(40);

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
 * 接收服务端文件重命名通知
 * Handle remote attachment rename notifications.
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
    downloadingSession.path = data.path;
    if (data.contentHash) {
      downloadingSession.contentHash = data.contentHash;
    }
    plugin.recordSyncCompleted("file", data.pageIndex);
    return;
  }

  await plugin.lockManager.withLock(normalizedNewPath, async () => {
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

        if (data.lastTime && data.lastTime > Number(plugin.localStorageManager.getMetadata("lastFileSyncTime"))) {
          plugin.localStorageManager.setMetadata("lastFileSyncTime", data.lastTime);
        }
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
            plugin.recordSyncCompleted("file", data.pageIndex);
            return;
          }
        }
      }

      dump(`Local attachment not found for rename, requesting RePush: ${data.oldPath} -> ${data.path}`);
      runtime.downloadCommits.clear(plugin, normalizedOldPath);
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
 * 完成文件下载并校验落盘
 * Assemble/stream a completed download session to disk with commit guards and markers.
 */
const handleFileChunkDownloadComplete = async function (session: FileDownloadSession, plugin: FastSync) {
  if (session.isCompleting) return;
  session.isCompleting = true;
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

    await plugin.lockManager.withLock(normalizedPath, async () => {
      runtime.downloadGuard.assertCommittable(plugin, session);
      plugin.addIgnoredFile(normalizedPath);
      const timeOptions = { ...(session.ctime > 0 && { ctime: session.ctime }), ...(session.mtime > 0 && { mtime: session.mtime }) };
      runtime.downloadCommits.mark(plugin, normalizedPath, {
        size: session.size,
        mtime: session.mtime,
        ctime: session.ctime,
        contentHash: session.contentHash || undefined,
        startedAt: Date.now(),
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
          const first = await readDownloadChunk(plugin, session, 0);
          if (!first) throw new Error(`Missing downloaded chunk 0`);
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
          for (let i = 1; i < session.totalChunks; i++) {
            const chunk = await readDownloadChunk(plugin, session, i);
            if (!chunk) throw new Error(`Missing downloaded chunk ${i}`);
            await vault.appendBinary!(file, chunk, i === session.totalChunks - 1 ? timeOptions : undefined);
          }
          const written = await plugin.app.vault.adapter.stat(normalizedPath);
          if (!written || written.size !== session.size) {
            throw new Error(`Written file size mismatch: got ${written?.size}, expected ${session.size}`);
          }
        }
      } finally {
        window.setTimeout(() => {
          plugin.removeIgnoredFile(normalizedPath);
        }, 500);
      }

      if (Number(plugin.localStorageManager.getMetadata("lastFileSyncTime")) < session.lastTime) {
        plugin.localStorageManager.setMetadata("lastFileSyncTime", session.lastTime);
      }

      let contentHash = session.contentHash;
      if (!contentHash) {
        contentHash = completeFile ? await hashArrayBuffer(completeFile.buffer as ArrayBuffer) : await hashFileAsync(plugin.app, normalizedPath);
        dump(`Download complete: server missing hash, local calculated: ${session.path}`, contentHash);
      } else {
        dump(`Download complete: using server provided hash: ${session.path}`, contentHash);
      }
      plugin.fileHashManager.setFileHash(session.path, contentHash, session.mtime, session.size);
      plugin.lastSyncMtime.set(session.path, session.mtime);
      runtime.downloadCommits.clear(plugin, normalizedPath);
      commit.marked = false;
      dump(`Download complete and hash updated for: ${session.path}`, contentHash);
    }, { maxRetries: 5, retryInterval: 100 });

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
 * 重新下载上次写盘被打断的附件（同步一轮结束后调用）
 * Recover interrupted downloads after a sync round finishes.
 */
export const recoverInterruptedDownloads = async function (plugin: FastSync): Promise<number> {
  return getSyncRuntime(plugin).downloadCommits.recoverInterrupted(plugin, receiveFileSyncUpdate);
};

// ─── File ACK handlers / 文件同步回执处理 ──────────────────────────────────────────────────

export const receiveFileRenameAck = function (data: { lastTime?: number }, plugin: FastSync) {
  const pending = plugin.pendingFileRenames.shift();
  if (pending) {
    plugin.fileHashManager.removeFileHash(pending.oldPath);
    if (!getSyncRuntime(plugin).downloadCommits.hasPending(plugin, pending.newPath)) {
      plugin.fileHashManager.setFileHash(pending.newPath, pending.contentHash, pending.mtime, pending.size);
    }
  }
  if (data.lastTime && data.lastTime > Number(plugin.localStorageManager.getMetadata("lastFileSyncTime"))) {
    plugin.localStorageManager.setMetadata("lastFileSyncTime", data.lastTime);
    dump(`FileRenameAck: lastFileSyncTime updated to`, data.lastTime);
  }
  plugin.concurrencyLimiter.releaseFifoSlot();
};

export const receiveFileUploadAck = function (
  data: { lastTime?: number; path?: string; pathHash?: string },
  plugin: FastSync,
) {
  const runtime = getSyncRuntime(plugin);
  if (data.path) {
    runtime.uploadTracker.clearTracking(data.path);
    runtime.uploadTracker.clearPathMeta(data.path);
    const contentHash = plugin.pendingUploadHashes.get(data.path);
    if (contentHash !== undefined) {
      const file = plugin.app.vault.getFileByPath(normalizePath(data.path));
      plugin.fileHashManager.setFileHash(data.path, contentHash, file?.stat.mtime || 0, file?.stat.size || 0);
      plugin.pendingUploadHashes.delete(data.path);
      plugin.localStorageManager.savePending("pendingUploadHashes", plugin.pendingUploadHashes);
    }
  }
  if (data.pathHash) {
    const vaultName = plugin.app.vault.getName();
    try { plugin.app.saveLocalStorage(`fns-${vaultName}-uploadSession-${data.pathHash}`, null); } catch { /* ignore */ }
  }
  if (data.lastTime && data.lastTime > Number(plugin.localStorageManager.getMetadata("lastFileSyncTime"))) {
    plugin.localStorageManager.setMetadata("lastFileSyncTime", data.lastTime);
    dump(`FileUploadAck: lastFileSyncTime updated to`, data.lastTime);
  }
  if (data.path) {
    plugin.concurrencyLimiter.releaseSlot(data.path);
  }
  const pushPageIndex = data.path ? plugin.syncState.pendingFilePushPageIndex.get(data.path) : undefined;
  if (data.path) plugin.syncState.pendingFilePushPageIndex.delete(data.path);
  plugin.recordSyncCompleted("file", pushPageIndex);
};

export const receiveFileDeleteAck = function (data: { lastTime?: number; path?: string }, plugin: FastSync) {
  if (data.path && plugin.pendingFileDeleteAcks.has(data.path)) {
    plugin.fileHashManager.removeFileHash(data.path);
    plugin.pendingFileDeleteAcks.delete(data.path);
  }
  if (data.lastTime && data.lastTime > Number(plugin.localStorageManager.getMetadata("lastFileSyncTime"))) {
    plugin.localStorageManager.setMetadata("lastFileSyncTime", data.lastTime);
  }
  if (data.path) {
    plugin.concurrencyLimiter.releaseSlot(data.path);
  }
};

export const receiveFileUploadSessionNotFound = function (sessionId: string, plugin: FastSync) {
  const runtime = getSyncRuntime(plugin);
  const path = runtime.uploadTracker.getPathBySession(sessionId);
  if (path) {
    runtime.uploadTracker.recoverUpload(path, plugin, (target, p) => fileModify(target, p, false, true));
  }
};
