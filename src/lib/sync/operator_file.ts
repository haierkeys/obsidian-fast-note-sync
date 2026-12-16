import { TFile, TAbstractFile, normalizePath, Platform } from "obsidian";

import { ReceiveFileSyncUpdateMessage, FileUploadMessage, FileSyncChunkDownloadMessage, FileDownloadSession, ReceiveMtimeMessage, ReceivePathMessage, SyncEndData } from "../utils/types";
import { hashContent, hashArrayBuffer, getPluginDir, dump, dumpError, sleep, isPathExcluded, getSafeCtime, isLargeBinarySyncRisk, describeBinarySyncLimit, showSyncNotice, checkAndNotifyCaseConflict, logMemorySnapshot, hashFileAsync, vaultDelete, ensureParentFolder } from "../utils/helpers";
import { FileCloudPreview } from "../storage/file_cloud_preview";
import { SyncLogManager } from "./sync_log_manager";
import { HttpApiService } from "../api/http_api_service";
import type FastSync from "../../main";
import { $ } from "../../i18n/lang";


// 下载内存缓冲控制 (20MB 阈值防止 OOM)
let currentDownloadBufferBytes = 0;
const MAX_DOWNLOAD_BUFFER_BYTES = 20 * 1024 * 1024;

// 上传中的文件追踪，用于删除/重命名/463 时取消上传
const activeUploadsMap = new Map<string, { cancelled: boolean }>();

// 全局中止信号，用于插件卸载时
export let isPluginUnloading = false;

// 会话 ID 到文件路径的映射，用于处理 463 会话不存在错误
const sessionIdToPathMap = new Map<string, string>();

// 每个下载会话的扩展运行时状态（不修改 types.ts 的情况下跟踪活动时间、完成锁和本地文件快照）
interface DownloadSessionRuntime {
  lastActivityAt: number;
  completing: boolean;
  localSnapshot: { existed: boolean; mtime: number; size: number };
}
const sessionRuntimeMap = new WeakMap<FileDownloadSession, DownloadSessionRuntime>();

// 每个下载 sessionId 的串行处理链，避免并发分片乱序写盘或重复触发组装
const chunkProcessingChains = new Map<string, Promise<void>>();

// 大文件跳过同步通知去重：本会话内已提示过的 "path|size"，避免同一文件每轮同步重复弹 toast
const sessionLargeFileNotified = new Set<string>();

function getFileExtension(path: string): string {
  const dotIdx = path.lastIndexOf(".");
  return dotIdx > path.lastIndexOf("/") ? path.substring(dotIdx).toLowerCase() : "";
}

function shouldSkipForCloudPreview(path: string, plugin: FastSync): boolean {
  if (!plugin.settings.cloudPreviewEnabled) return false;
  if (plugin.settings.cloudPreviewTypeRestricted) {
    return FileCloudPreview.isRestrictedType(getFileExtension(path));
  }
  return true;
}

function advanceLastFileSyncTime(plugin: FastSync, lastTime?: number): void {
  if (lastTime && lastTime > Number(plugin.localStorageManager.getMetadata("lastFileSyncTime"))) {
    plugin.localStorageManager.setMetadata("lastFileSyncTime", lastTime);
  }
}

function captureLocalFileSnapshot(plugin: FastSync, normalizedPath: string): { existed: boolean; mtime: number; size: number } {
  const existing = plugin.app.vault.getFileByPath(normalizedPath);
  if (existing instanceof TFile) {
    return { existed: true, mtime: existing.stat.mtime, size: existing.stat.size };
  }
  return { existed: false, mtime: 0, size: 0 };
}

/**
 * 大文件跳过同步的通知去重：同一 (path, size) 组合本会话或历史设置中已提示过则只 dump，不再弹 toast
 */
function notifyLargeFileSkipped(plugin: FastSync, path: string, size: number, message: string): void {
  const key = `${path}|${size}`;
  const shown = plugin.settings.largeFileNoticeShown ?? [];
  if (sessionLargeFileNotified.has(key) || shown.includes(key)) {
    dump(`Large file skip notice suppressed (already shown): ${key}`);
    return;
  }
  showSyncNotice(message, 5000);
  sessionLargeFileNotified.add(key);
  // 重新赋值而非 push：settings 可能与 DEFAULT_SETTINGS 浅拷贝共享同一数组引用，原地 push 会污染默认值
  const next = [...shown, key];
  if (next.length > 200) next.shift();
  plugin.settings.largeFileNoticeShown = next;
  void plugin.saveSettings();
}

/**
 * 获取临时分片目录路径
 */
export const getTempChunksDir = (plugin: FastSync, sessionId?: string) => {
  const base = normalizePath(`${getPluginDir(plugin)}/temp-chunks`);
  return sessionId ? normalizePath(`${base}/${sessionId}`) : base;
};

/**
 * 清理指定会话的临时目录
 */
export const clearTempChunksDir = async (plugin: FastSync, sessionId: string) => {
  const path = getTempChunksDir(plugin, sessionId);
  if (await plugin.app.vault.adapter.exists(path)) {
    await plugin.app.vault.adapter.rmdir(path, true);
  }
};

const shouldUseMemoryDownload = (size: number) => Platform.isMobile && size <= MAX_DOWNLOAD_BUFFER_BYTES;

const createDownloadStorage = (plugin: FastSync, sessionId: string, size: number): Pick<FileDownloadSession, "chunks" | "downloadedChunks" | "tempDir"> => {
  if (shouldUseMemoryDownload(size)) {
    return { chunks: new Map<number, ArrayBuffer>() };
  }
  return {
    downloadedChunks: new Set<number>(),
    tempDir: getTempChunksDir(plugin, sessionId),
  };
};

const getCompletedDownloadChunks = (session: FileDownloadSession) => {
  return session.tempDir ? session.downloadedChunks?.size || 0 : session.chunks?.size || 0;
};

const getSessionMemoryBytes = (session: FileDownloadSession) => {
  if (session.tempDir) return 0;
  return Array.from(session.chunks?.values() || []).reduce((sum, c) => sum + c.byteLength, 0);
};

const releaseSessionMemory = (session: FileDownloadSession) => {
  const sessionSize = getSessionMemoryBytes(session);
  if (sessionSize > 0) {
    currentDownloadBufferBytes = Math.max(0, currentDownloadBufferBytes - sessionSize);
  }
  session.chunks?.clear();
};

const formatDownloadError = (e: unknown) => {
  return e instanceof Error ? e.message : String(e);
};

const cleanupFileDownloadSession = async (plugin: FastSync, session: FileDownloadSession, failed = false) => {
  releaseSessionMemory(session);
  if (session.sessionId) {
    plugin.fileDownloadSessions.delete(session.sessionId);
  }
  plugin.fileDownloadSessions.delete(`temp_${session.path}`);
  plugin.fileDownloadSessions.delete(`temp_${normalizePath(session.path)}`);
  if (session.tempDir && session.sessionId) {
    try {
      await clearTempChunksDir(plugin, session.sessionId);
    } catch (e) {
      dump(`Failed to clear temp chunks dir for ${session.sessionId}:`, e);
    }
  }
  if (failed) plugin.fileSyncTasks.failed++;
  plugin.recordSyncCompleted('file', session.pageIndex);
};

const failFileDownloadSession = async (plugin: FastSync, session: FileDownloadSession, message: string, releaseSlot = true) => {
  dumpError(`File download failed: ${session.path} (${session.sessionId}) - ${message}`);
  const completedCount = getCompletedDownloadChunks(session);
  SyncLogManager.getInstance().addOrUpdateLog({
    id: session.sessionId || `download_${session.path}`,
    type: 'receive',
    action: 'FileDownload',
    path: session.path,
    status: 'error',
    progress: session.totalChunks === 0 ? 0 : Math.floor((completedCount / session.totalChunks) * 100),
    message
  });
  await cleanupFileDownloadSession(plugin, session, true);
  if (releaseSlot) {
    const slotKey = session.initialSlotKey || `download_${session.path}`;
    plugin.concurrencyLimiter.releaseSlot(slotKey);
  }
};

/**
 * 重置所有活跃的文件下载会话（断线、取消同步或超时时调用）
 */
export const resetFileDownloadSessions = (plugin: FastSync): void => {
  for (const [, session] of Array.from(plugin.fileDownloadSessions.entries())) {
    const rt = sessionRuntimeMap.get(session);
    if (rt) rt.completing = true;
    releaseSessionMemory(session);
    if (session.tempDir && session.sessionId) {
      void clearTempChunksDir(plugin, session.sessionId).catch(e => {
        dump(`Failed to clean temp dir on reset for ${session.sessionId}:`, e);
      });
    }
    const slotKey = session.initialSlotKey || `download_${session.path}`;
    plugin.concurrencyLimiter.releaseSlot(slotKey);
  }
  plugin.fileDownloadSessions.clear();
  currentDownloadBufferBytes = 0;
  chunkProcessingChains.clear();
};

/**
 * 扫描并失败化超过 idleTimeoutMs 无新分片进展的停滞下载会话，返回被清理的会话数
 */
export const failStalledFileDownloadSessions = (plugin: FastSync, idleTimeoutMs = 120000): number => {
  const now = Date.now();
  let stalledCount = 0;
  for (const [key, session] of Array.from(plugin.fileDownloadSessions.entries())) {
    const rt = sessionRuntimeMap.get(session);
    if (rt?.completing) continue;
    const lastActivity = rt?.lastActivityAt ?? 0;
    if (lastActivity > 0 && now - lastActivity > idleTimeoutMs) {
      stalledCount++;
      if (rt) rt.completing = true;
      plugin.fileDownloadSessions.delete(key);
      const idleSec = Math.round((now - lastActivity) / 1000);
      void failFileDownloadSession(plugin, session, `File download stalled for ${idleSec}s without activity`, true);
    }
  }
  return stalledCount;
};

const storeMemoryChunk = (session: FileDownloadSession, chunkIndex: number, chunkData: ArrayBuffer) => {
  if (!session.chunks) session.chunks = new Map<number, ArrayBuffer>();
  const existingChunk = session.chunks.get(chunkIndex);
  session.chunks.set(chunkIndex, chunkData);
  if (existingChunk) {
    currentDownloadBufferBytes = Math.max(0, currentDownloadBufferBytes - existingChunk.byteLength + chunkData.byteLength);
    return false;
  }
  currentDownloadBufferBytes += chunkData.byteLength;
  return true;
};

const fallbackFileDownloadSessionToMemory = async (plugin: FastSync, session: FileDownloadSession, chunkIndex: number, chunkData: ArrayBuffer) => {
  const oldTempDir = session.tempDir;
  const downloadedChunks = Array.from(session.downloadedChunks || []);
  session.chunks = new Map<number, ArrayBuffer>();

  if (oldTempDir) {
    for (const index of downloadedChunks) {
      const chunkPath = normalizePath(`${oldTempDir}/${index}.bin`);
      if (await plugin.app.vault.adapter.exists(chunkPath)) {
        const chunk = await plugin.app.vault.adapter.readBinary(chunkPath);
        storeMemoryChunk(session, index, chunk);
      }
    }
  }

  const wasNewChunk = storeMemoryChunk(session, chunkIndex, chunkData);
  session.tempDir = undefined;
  session.downloadedChunks = undefined;
  if (oldTempDir && session.sessionId) await clearTempChunksDir(plugin, session.sessionId);
  return wasNewChunk;
};

/**
 * 清理所有残留的临时目录
 */
export const clearAllTempChunks = async (plugin: FastSync) => {
  const path = getTempChunksDir(plugin);
  if (await plugin.app.vault.adapter.exists(path)) {
    dump(`Cleaning all temp chunks: ${path}`);
    await plugin.app.vault.adapter.rmdir(path, true);
  }
  if (!(await plugin.app.vault.adapter.exists(path))) {
    await plugin.app.vault.adapter.mkdir(path);
  }
};

export const clearUploadQueue = () => {
};

/**
 * 中止所有进行中的文件操作 (插件卸载时调用)
 */
export const abortAllFileOperations = () => {
  isPluginUnloading = true;
  for (const upload of activeUploadsMap.values()) {
    upload.cancelled = true;
  }
  dump("All file operations aborted.");
};

/**
 * 重置文件操作状态 (插件加载时调用)
 */
export const resetFileOperations = () => {
  isPluginUnloading = false;
};

export const BINARY_PREFIX_FILE_SYNC = "00";

/**
 * 文件（非笔记）修改事件处理
 */
export const fileModify = async function (file: TAbstractFile, plugin: FastSync, eventEnter: boolean = false) {
  if (plugin.settings.syncEnabled == false || plugin.settings.readonlySyncEnabled) return;
  if (!(file instanceof TFile)) return;
  const normalizedPath = normalizePath(file.path);
  if (normalizedPath.endsWith(".md")) return;
  if (eventEnter && plugin.isIgnoredFile(normalizedPath)) return;
  if (isPathExcluded(normalizedPath, plugin)) return;

  if (isLargeBinarySyncRisk(file.stat.size, plugin)) {
    dump(`Skip file modify for large attachment (${describeBinarySyncLimit(plugin)} limit): ${normalizedPath}`, file.stat.size);
    notifyLargeFileSkipped(plugin, normalizedPath, file.stat.size, `Fast Note Sync skipped large file: ${normalizedPath}`);
    return;
  }

  await plugin.lockManager.withLock(normalizedPath, async () => {
    const latestFile = plugin.app.vault.getFileByPath(normalizedPath);
    if (!(latestFile instanceof TFile)) return;

    const baseHash = plugin.fileHashManager.getPathHash(normalizedPath);
    const lastSyncMtime = plugin.lastSyncMtime.get(normalizedPath);

    let contentHash = plugin.fileHashManager.getValidHash(normalizedPath, latestFile.stat.mtime, latestFile.stat.size);

    if (contentHash !== null) {
      if (contentHash === baseHash && (lastSyncMtime !== undefined && lastSyncMtime === latestFile.stat.mtime)) {
        dump(`File modify intercepted (cache match): ${normalizedPath}`);
        return;
      }
    } else {
      contentHash = await hashFileAsync(plugin.app, normalizedPath);
      logMemorySnapshot(`after modify hash ${normalizedPath}`);
    }

    const data = {
      vault: plugin.settings.vault,
      path: normalizedPath,
      pathHash: hashContent(normalizedPath),
      contentHash: contentHash,
      mtime: latestFile.stat.mtime,
      ctime: getSafeCtime(latestFile.stat),
      size: latestFile.stat.size,
      ...(baseHash !== null ? { baseHash } : { baseHashMissing: true }),
    };

    const acquired = await plugin.concurrencyLimiter.waitForSlot(normalizedPath);
    if (!acquired) return;

    plugin.pendingFileDeleteAcks.delete(normalizedPath);
    plugin.pendingUploadHashes.set(normalizedPath, contentHash);
    plugin.localStorageManager.savePending('pendingUploadHashes', plugin.pendingUploadHashes);

    const sent = await plugin.websocket.SendMessage("FileUploadCheck", data);
    if (!sent) {
      plugin.concurrencyLimiter.releaseSlot(normalizedPath);
      return;
    }
    dump(`File modify check sent`, data.path, data.contentHash);
  }, { maxRetries: 5, retryInterval: 50 });
};

/**
 * 文件删除事件处理
 */
export const fileDelete = async function (file: TAbstractFile, plugin: FastSync, eventEnter: boolean = false) {
  if (plugin.settings.syncEnabled == false || plugin.settings.readonlySyncEnabled) return;
  if (!(file instanceof TFile)) return;
  const normalizedPath = normalizePath(file.path);
  if (normalizedPath.endsWith(".md")) return;
  if (eventEnter && plugin.isIgnoredFile(normalizedPath)) return;
  if (isPathExcluded(normalizedPath, plugin)) return;

  if (plugin.lastSyncPathDeleted.has(normalizedPath)) {
    dump(`File delete intercepted: ${normalizedPath}`);
    return;
  }

  await plugin.lockManager.withLock(normalizedPath, async () => {
    const existsOnServer = plugin.fileHashManager.getPathHash(normalizedPath) !== null;

    if (activeUploadsMap.has(normalizedPath)) {
      activeUploadsMap.get(normalizedPath)!.cancelled = true;
      dump(`Upload cancelled due to file deletion: ${normalizedPath}`);
      plugin.pendingUploadHashes.delete(normalizedPath);
      plugin.localStorageManager.savePending('pendingUploadHashes', plugin.pendingUploadHashes);
      if (!existsOnServer) {
        // 新文件从未成功落库服务端，取消上传即可
        plugin.fileHashManager.removeFileHash(normalizedPath);
        return;
      }
      // 文件已在服务端存在（syncHashMap 命中）：取消覆盖上传后仍需继续发送 FileDelete，避免云端旧版本复活
    }

    plugin.pendingUploadHashes.delete(normalizedPath);
    plugin.localStorageManager.savePending('pendingUploadHashes', plugin.pendingUploadHashes);

    const acquired = await plugin.concurrencyLimiter.waitForSlot(normalizedPath);
    if (!acquired) return;

    const data = {
      vault: plugin.settings.vault,
      path: normalizedPath,
      pathHash: hashContent(normalizedPath),
    };
    const sent = await plugin.websocket.SendMessage("FileDelete", data, undefined, () => {
      plugin.pendingFileDeleteAcks.add(normalizedPath);
    });
    if (!sent) {
      plugin.concurrencyLimiter.releaseSlot(normalizedPath);
      return;
    }
    dump(`File delete send`, normalizedPath);
  }, { maxRetries: 3, retryInterval: 50 });
};

/**
 * 按路径字符串发送文件删除消息（用于无法获取 TFile 对象的场景，如 rename 后旧路径已不存在）
 */
export const fileDeleteByPath = async function (filePath: string, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false || plugin.settings.readonlySyncEnabled) return;
  const normalizedPath = normalizePath(filePath);
  if (normalizedPath.endsWith(".md")) return;
  if (isPathExcluded(normalizedPath, plugin)) return;
  if (plugin.lastSyncPathDeleted.has(normalizedPath)) return;

  await plugin.lockManager.withLock(normalizedPath, async () => {
    const existsOnServer = plugin.fileHashManager.getPathHash(normalizedPath) !== null;

    if (activeUploadsMap.has(normalizedPath)) {
      activeUploadsMap.get(normalizedPath)!.cancelled = true;
      plugin.pendingUploadHashes.delete(normalizedPath);
      plugin.localStorageManager.savePending('pendingUploadHashes', plugin.pendingUploadHashes);
      if (!existsOnServer) {
        plugin.fileHashManager.removeFileHash(normalizedPath);
        return;
      }
    }

    plugin.pendingUploadHashes.delete(normalizedPath);
    plugin.localStorageManager.savePending('pendingUploadHashes', plugin.pendingUploadHashes);

    const acquired = await plugin.concurrencyLimiter.waitForSlot(normalizedPath);
    if (!acquired) return;

    const sent = await plugin.websocket.SendMessage("FileDelete", {
      vault: plugin.settings.vault,
      path: normalizedPath,
      pathHash: hashContent(normalizedPath),
    }, undefined, () => {
      plugin.pendingFileDeleteAcks.add(normalizedPath);
    });
    if (!sent) {
      plugin.concurrencyLimiter.releaseSlot(normalizedPath);
      return;
    }
    dump(`File delete by path send`, normalizedPath);
  }, { maxRetries: 3, retryInterval: 50 });
};

/**
 * 文件重命名事件处理
 */
export const fileRename = async function (file: TAbstractFile, oldfile: string, plugin: FastSync, eventEnter: boolean = false) {
  if (plugin.settings.syncEnabled == false || plugin.settings.readonlySyncEnabled) return;
  const normalizedNewPath = normalizePath(file.path);
  const normalizedOldPath = normalizePath(oldfile);
  if (normalizedNewPath.endsWith(".md")) return;
  if (plugin.isIgnoredFile(normalizedNewPath) && eventEnter) return;
  const newExcluded = isPathExcluded(normalizedNewPath, plugin);
  const oldExcluded = isPathExcluded(normalizedOldPath, plugin);

  if (newExcluded && !oldExcluded) {
    void fileDeleteByPath(normalizedOldPath, plugin);
    return;
  }
  if (!newExcluded && oldExcluded) {
    void fileModify(file, plugin, true);
    return;
  }
  if (newExcluded && oldExcluded) {
    return;
  }

  if (!(file instanceof TFile)) return;

  if (plugin.lastSyncPathRenamed.has(normalizedNewPath)) {
    dump(`File rename intercepted: ${normalizedNewPath}`);
    return;
  }

  await plugin.lockManager.withLock(normalizedNewPath, async () => {
    dump(`File rename`, normalizedOldPath, normalizedNewPath);

    if (activeUploadsMap.has(normalizedOldPath)) {
      const oldExistsOnServer = plugin.fileHashManager.getPathHash(normalizedOldPath) !== null;
      activeUploadsMap.get(normalizedOldPath)!.cancelled = true;
      dump(`Upload cancelled due to file rename: ${normalizedOldPath}`);
      if (oldExistsOnServer) {
        // 旧路径已在服务端存在：删除旧路径并重新上传新路径，防止服务端保留僵尸旧文件
        void fileDeleteByPath(normalizedOldPath, plugin);
      } else {
        plugin.fileHashManager.removeFileHash(normalizedOldPath);
      }
      void fileModify(file, plugin);
      return;
    }

    let contentHash = plugin.fileHashManager.getPathHash(normalizedOldPath);
    if (contentHash == null) {
      contentHash = plugin.fileHashManager.getValidHash(normalizedNewPath, file.stat.mtime, file.stat.size);
      if (contentHash == null) {
        if (isLargeBinarySyncRisk(file.stat.size, plugin)) {
          dump(`Skip rename hash for large attachment (${describeBinarySyncLimit(plugin)} limit): ${normalizedNewPath}`, file.stat.size);
          return;
        }
        contentHash = await hashFileAsync(plugin.app, normalizedNewPath);
      }
    }

    const acquired = await plugin.concurrencyLimiter.waitForSlot(normalizedNewPath, true, 0, "file");
    if (!acquired) return;

    const data = {
      vault: plugin.settings.vault,
      oldPath: normalizedOldPath,
      oldPathHash: hashContent(normalizedOldPath),
      path: normalizedNewPath,
      pathHash: hashContent(normalizedNewPath),
    };
    const pendingEntry = { oldPath: normalizedOldPath, newPath: normalizedNewPath, contentHash };
    plugin.pendingFileRenames.push(pendingEntry);

    const sent = await plugin.websocket.SendMessage("FileRename", data);
    if (!sent) {
      const idx = plugin.pendingFileRenames.indexOf(pendingEntry);
      if (idx !== -1) plugin.pendingFileRenames.splice(idx, 1);
      plugin.concurrencyLimiter.releaseSlot(normalizedNewPath, "file");
    }
  }, { maxRetries: 5, retryInterval: 50 });
};


/**
 * 接收服务端文件上传指令 (FileUpload)
 */
export const receiveFileUpload = async function (data: FileUploadMessage, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return;
  const normalizedPath = normalizePath(data.path);
  const directionalUpload = !!plugin.syncState.direction;
  const incomingContext = (data as { context?: string }).context;
  const isSyncRoundUpload =
    data.pageIndex !== undefined ||
    (plugin.syncState.activeSyncContext !== null && incomingContext === plugin.syncState.activeSyncContext);

  const completeSyncPush = (failed = false) => {
    plugin.syncState.pendingFilePushPaths.delete(normalizedPath);
    const pageIndex = data.pageIndex ?? plugin.syncState.pendingFilePushPageIndex.get(normalizedPath);
    plugin.syncState.pendingFilePushPageIndex.delete(normalizedPath);
    if (isSyncRoundUpload) {
      if (failed) plugin.fileSyncTasks.failed++;
      plugin.recordSyncCompleted('file', pageIndex);
    }
  };

  if (plugin.settings.readonlySyncEnabled) {
    dump(`Read-only mode: Intercepted file upload request for ${normalizedPath}`);
    completeSyncPush(false);
    return;
  }
  if (isPathExcluded(normalizedPath, plugin)) {
    completeSyncPush(false);
    return;
  }
  dump(`Receive file need upload (queued): `, normalizedPath, data.sessionId);

  const file = plugin.app.vault.getFileByPath(normalizedPath);
  if (!file) {
    dump(`File not found for upload: ${normalizedPath}`);
    completeSyncPush(false);
    return;
  }
  if (isLargeBinarySyncRisk(file.stat.size, plugin)) {
    dump(`Skip file upload for large attachment (${describeBinarySyncLimit(plugin)} limit): ${normalizedPath}`, file.stat.size);
    notifyLargeFileSkipped(plugin, normalizedPath, file.stat.size, `Fast Note Sync skipped large file upload: ${normalizedPath}`);
    completeSyncPush(false);
    return;
  }

  // 在所有早期返回守卫之后再登记 sessionId 映射，避免泄漏无效条目
  sessionIdToPathMap.set(data.sessionId, normalizedPath);

  if (isSyncRoundUpload) {
    plugin.syncState.pendingFilePushPaths.add(normalizedPath);
    if (data.pageIndex !== undefined) {
      plugin.syncState.pendingFilePushPageIndex.set(normalizedPath, data.pageIndex);
    }
  }

  const chunkSize = data.chunkSize || 1024 * 1024;
  let actualTotalChunks = file.stat.size === 0 ? 1 : Math.ceil(file.stat.size / chunkSize);
  plugin.totalChunksToUpload += actualTotalChunks;

  const runUpload = async () => {
    const uploadHandle = { cancelled: false };
    activeUploadsMap.set(normalizedPath, uploadHandle);

    const vaultName = plugin.app.vault.getName();
    const checkpointKey = `fns-${vaultName}-uploadSession-${data.pathHash}`;
    let slotAcquired = false;

    try {
      const acquired = await plugin.concurrencyLimiter.waitForSlot(normalizedPath, false, 10);
      if (!acquired) {
        plugin.totalChunksToUpload = Math.max(0, plugin.totalChunksToUpload - actualTotalChunks);
        plugin.syncState.pendingFilePushPaths.delete(normalizedPath);
        plugin.syncState.pendingFilePushPageIndex.delete(normalizedPath);
        dump(`File upload aborted (concurrency slot cancelled): ${normalizedPath}`);
        return;
      }
      slotAcquired = true;

      if (uploadHandle.cancelled || isPluginUnloading) {
        try { plugin.app.saveLocalStorage(checkpointKey, null); } catch { /* ignore */ }
        plugin.totalChunksToUpload = Math.max(0, plugin.totalChunksToUpload - actualTotalChunks);
        plugin.concurrencyLimiter.releaseSlot(normalizedPath);
        slotAcquired = false;
        completeSyncPush(false);
        return;
      }

      // 延迟到任务排到时才读取文件内容，减少内存积压
      let content: ArrayBuffer | null = null;
      try {
        logMemorySnapshot(`before upload read ${normalizedPath}`);
        content = await plugin.app.vault.readBinary(file);
      } catch (e) {
        dump(`Failed to read file for upload: ${normalizedPath}`, e);
      }
      if (!content) {
        plugin.totalChunksToUpload = Math.max(0, plugin.totalChunksToUpload - actualTotalChunks);
        plugin.concurrencyLimiter.releaseSlot(normalizedPath);
        slotAcquired = false;
        completeSyncPush(true);
        return;
      }

      if (uploadHandle.cancelled || isPluginUnloading) {
        content = null;
        try { plugin.app.saveLocalStorage(checkpointKey, null); } catch { /* ignore */ }
        plugin.totalChunksToUpload = Math.max(0, plugin.totalChunksToUpload - actualTotalChunks);
        plugin.concurrencyLimiter.releaseSlot(normalizedPath);
        slotAcquired = false;
        completeSyncPush(false);
        return;
      }

      // 根据实际读到的字节数重算分片总数并修正进度分母差值
      const realTotalChunks = content.byteLength === 0 ? 1 : Math.ceil(content.byteLength / chunkSize);
      if (realTotalChunks !== actualTotalChunks) {
        plugin.totalChunksToUpload = Math.max(0, plugin.totalChunksToUpload + (realTotalChunks - actualTotalChunks));
        actualTotalChunks = realTotalChunks;
      }

      // 直接基于已读入内存的 content 计算哈希，避免二次读盘
      const contentHash = await hashArrayBuffer(content);
      logMemorySnapshot(`after upload hash ${normalizedPath}`);

      // 将 hash 暂存到 pending map，等待服务端 FileUploadAck 后再写入 syncHashMap；
      // 此处仅更新本地哈希缓存（setLocalHashCache），绝不提前污染同步基准表（syncHashMap）
      plugin.pendingUploadHashes.set(normalizedPath, contentHash);
      plugin.localStorageManager.savePending('pendingUploadHashes', plugin.pendingUploadHashes);
      plugin.fileHashManager.setLocalHashCache(normalizedPath, contentHash, file.stat.mtime, content.byteLength);

      // 断点续传：从 localStorage 读取上次中断的 checkpoint
      let startChunkIndex = 0;
      try {
        const cpRaw = plugin.app.loadLocalStorage(checkpointKey) as string | undefined;
        if (cpRaw) {
          const cp = JSON.parse(cpRaw) as { sessionId?: string; lastChunkIndex?: number; contentHash?: string };
          if (cp.sessionId === data.sessionId &&
            cp.contentHash === contentHash &&
            typeof cp.lastChunkIndex === 'number' &&
            cp.lastChunkIndex >= 0 &&
            cp.lastChunkIndex < actualTotalChunks - 1) {
            startChunkIndex = cp.lastChunkIndex + 1;
            dump(`Resume upload from chunk ${startChunkIndex}/${actualTotalChunks}: ${normalizedPath}`);
          }
        }
      } catch (e) {
        dump(`Failed to read upload checkpoint for ${normalizedPath}`, e);
      }

      if (startChunkIndex > 0) {
        plugin.uploadedChunksCount += startChunkIndex;
      }

      dump([
        {
          操作: "文件上传",
          路径: normalizedPath,
          文件大小: `${(content.byteLength / 1024 / 1024).toFixed(2)} MB`,
          分片大小: `${(chunkSize / 1024).toFixed(0)} KB`,
          分片数量: actualTotalChunks,
          SessionID: data.sessionId.substring(0, 8) + "...",
        },
      ]);

      const sleepTime = Platform.isMobile ? 10 : 2;
      const sessionIdBytes = new TextEncoder().encode(data.sessionId);

      for (let i = startChunkIndex; i < actualTotalChunks; i++) {
        const start = i * chunkSize;
        const end = Math.min(start + chunkSize, content.byteLength);
        const length = end - start;

        const chunk = new Uint8Array(content, start, length);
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
            if (isPluginUnloading || uploadHandle.cancelled) {
              dump(`Upload aborted for ${normalizedPath} (cancelled before send)`);
              return true;
            }
            return false;
          },
          () => {
            plugin.uploadedChunksCount++;
            plugin.progressTracker.touchActivity();
            const currentProgress = Math.floor(((i + 1) / actualTotalChunks) * 100);
            const isLastChunk = (i + 1) === actualTotalChunks;

            if (!isLastChunk) {
              try {
                plugin.app.saveLocalStorage(checkpointKey, JSON.stringify({
                  sessionId: data.sessionId,
                  lastChunkIndex: i,
                  contentHash: contentHash,
                  timestamp: Date.now(),
                }));
              } catch (e) {
                dump(`Failed to save upload checkpoint for ${normalizedPath}`, e);
              }
            }

            SyncLogManager.getInstance().addOrUpdateLog({
              id: data.sessionId,
              type: 'send',
              action: 'FileUpload',
              path: normalizedPath,
              status: isLastChunk ? 'success' : 'pending',
              progress: currentProgress
            });
          }
        );

        // 连接断开：必须释放并发槽位，但保留断点续传 checkpoint 供重连后续传
        if (sendResult === 'closed') {
          dump(`Upload interrupted for ${normalizedPath} at chunk ${i}/${actualTotalChunks} (connection closed), will resume after reconnect`);
          plugin.concurrencyLimiter.releaseSlot(normalizedPath);
          slotAcquired = false;
          SyncLogManager.getInstance().addOrUpdateLog({
            id: data.sessionId,
            type: 'send',
            action: 'FileUpload',
            path: normalizedPath,
            status: 'pending',
            message: '连接已断开，等待重连后续传'
          });
          return;
        }

        if (sendResult === 'cancelled' || isPluginUnloading) {
          try { plugin.app.saveLocalStorage(checkpointKey, null); } catch { /* ignore */ }
          plugin.concurrencyLimiter.releaseSlot(normalizedPath);
          slotAcquired = false;
          completeSyncPush(false);
          return;
        }

        await sleep(sleepTime);
      }

      // 手动置空辅助 GC
      content = null;

      // 上传完成后，如果开启了附件云预览 - 上传后删除，则安全删除本地附件（P0-1）
      if (!directionalUpload && plugin.settings.cloudPreviewEnabled && plugin.settings.cloudPreviewAutoDeleteLocal) {
        const ext = getFileExtension(normalizedPath);
        const isRestricted = FileCloudPreview.isRestrictedType(ext);

        if (plugin.settings.cloudPreviewTypeRestricted && !isRestricted) {
          return;
        }

        void (async () => {
          await sleep(2000);
          if (isPluginUnloading) return;
          try {
            const apiService = new HttpApiService(plugin);
            const serverInfo = await apiService.getFileInfo(normalizedPath);

            if (serverInfo) {
              await plugin.lockManager.withLock(normalizedPath, async () => {
                if (isPluginUnloading) return;
                const currentFile = plugin.app.vault.getFileByPath(normalizedPath);
                if (!(currentFile instanceof TFile)) return;
                if (serverInfo.path === normalizedPath &&
                  serverInfo.size === currentFile.stat.size &&
                  serverInfo.mtime === currentFile.stat.mtime) {
                  dump(`Cloud Preview: Auto delete verified file: ${normalizedPath}`);
                  plugin.lastSyncPathDeleted.add(normalizedPath);
                  plugin.addIgnoredFile(normalizedPath);
                  const releaseDelay = Math.max(500, (plugin.settings.syncUpdateDelay || 0) + 300);
                  try {
                    await vaultDelete(plugin.app.vault, currentFile);
                    plugin.fileHashManager.removeFileHash(normalizedPath);
                  } finally {
                    window.setTimeout(() => {
                      plugin.removeIgnoredFile(normalizedPath);
                      plugin.lastSyncPathDeleted.delete(normalizedPath);
                    }, releaseDelay);
                  }
                } else {
                  dump(`Cloud Preview: Auto delete skip, info mismatch for ${normalizedPath}`, { server: serverInfo, local: currentFile.stat });
                }
              });
            }
          } catch (e) {
            dump(`Cloud Preview: Auto delete failed to fetch info for ${normalizedPath}`, e);
          }
        })();
      }
    } catch (e) {
      dump(`Upload process error for ${normalizedPath}`, e);
      try { plugin.app.saveLocalStorage(checkpointKey, null); } catch { /* ignore */ }
      plugin.totalChunksToUpload = Math.max(0, plugin.totalChunksToUpload - actualTotalChunks);
      if (slotAcquired) {
        plugin.concurrencyLimiter.releaseSlot(normalizedPath);
      }
      completeSyncPush(true);
    } finally {
      if (activeUploadsMap.get(normalizedPath) === uploadHandle) {
        activeUploadsMap.delete(normalizedPath);
      }
      sessionIdToPathMap.delete(data.sessionId);
    }
  };

  void runUpload();
};

/**
 * 接收服务端文件更新通知 (FileSyncUpdate)
 */
export const receiveFileSyncUpdate = async function (data: ReceiveFileSyncUpdateMessage, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return;
  const normalizedPath = normalizePath(data.path);

  plugin.pendingFileDeleteAcks.delete(normalizedPath);
  if (isPathExcluded(normalizedPath, plugin)) {
    plugin.recordSyncCompleted('file', data.pageIndex);
    return;
  }
  if (isLargeBinarySyncRisk(data.size, plugin)) {
    dump(`Skip file download for large attachment (${describeBinarySyncLimit(plugin)} limit): ${normalizedPath}`, data.size);
    notifyLargeFileSkipped(plugin, normalizedPath, data.size, $("ui.status.large_file_skipped", { path: normalizedPath }));
    plugin.recordSyncCompleted('file', data.pageIndex);
    return;
  }

  // Issue #266 / PR #292 / PR #298: 移除反转的 isInitSync 判断，从首次同步即按云预览策略跳过附件下载
  if (shouldSkipForCloudPreview(normalizedPath, plugin)) {
    dump(`Cloud Preview: Skipping file download: ${normalizedPath}`);
    plugin.recordSyncCompleted('file', data.pageIndex);
    return;
  }

  const slotKey = `download_${normalizedPath}`;
  const acquired = await plugin.concurrencyLimiter.waitForSlot(slotKey, false, -10);
  if (!acquired) {
    dump(`File download aborted (concurrency slot cancelled): ${normalizedPath}`);
    return;
  }

  try {
    // 排队等待槽位期间用户可能开启了云预览，重新校验避免下载被跳过的附件
    if (shouldSkipForCloudPreview(normalizedPath, plugin)) {
      dump(`Cloud Preview: Skipping file download (re-check after slot): ${normalizedPath}`);
      plugin.concurrencyLimiter.releaseSlot(slotKey);
      plugin.recordSyncCompleted('file', data.pageIndex);
      return;
    }

    // 下载内存缓冲控制：等待期间若连接断开或插件卸载立即退出，避免无限空等
    while (currentDownloadBufferBytes > MAX_DOWNLOAD_BUFFER_BYTES) {
      if (!plugin.websocket.isConnected() || isPluginUnloading) {
        plugin.concurrencyLimiter.releaseSlot(slotKey);
        return;
      }
      await sleep(200);
    }

    if (!plugin.websocket.isConnected() || isPluginUnloading) {
      plugin.concurrencyLimiter.releaseSlot(slotKey);
      return;
    }

    dump(`Receive file sync update(download): `, normalizedPath);
    const localSnapshot = captureLocalFileSnapshot(plugin, normalizedPath);
    const tempKey = `temp_${normalizedPath}`;
    const tempSession: FileDownloadSession = {
      path: normalizedPath,
      contentHash: data.contentHash,
      ctime: data.ctime,
      mtime: data.mtime,
      lastTime: data.lastTime,
      sessionId: "",
      totalChunks: 0,
      size: data.size,
      pageIndex: data.pageIndex,
      initialSlotKey: slotKey,
      ...createDownloadStorage(plugin, `init_${data.pathHash}`, data.size),
    };
    sessionRuntimeMap.set(tempSession, {
      lastActivityAt: Date.now(),
      completing: false,
      localSnapshot,
    });
    plugin.fileDownloadSessions.set(tempKey, tempSession);
    plugin.progressTracker.touchActivity();

    const requestData = {
      vault: plugin.settings.vault,
      path: normalizedPath,
      pathHash: data.pathHash,
    };
    plugin.totalFilesToDownload++;
    const sent = await plugin.websocket.SendMessage("FileChunkDownload", requestData);
    if (!sent) {
      plugin.fileDownloadSessions.delete(tempKey);
      plugin.totalFilesToDownload = Math.max(0, plugin.totalFilesToDownload - 1);
      plugin.concurrencyLimiter.releaseSlot(slotKey);
      plugin.fileSyncTasks.failed++;
      plugin.recordSyncCompleted('file', data.pageIndex);
      return;
    }
    // P0-6: 不在此处提前更新 lastFileSyncTime，仅在下载落盘成功（handleFileChunkDownloadComplete）后再推进
  } catch (e) {
    plugin.fileDownloadSessions.delete(`temp_${normalizedPath}`);
    plugin.concurrencyLimiter.releaseSlot(slotKey);
    throw e;
  }
};

/**
 * 接收服务端文件删除通知
 * PR #292 / #298: 不因云预览跳过服务端删除，确保本地仍存在的附件能正确响应远端删除
 */
export const receiveFileSyncDelete = async function (data: ReceivePathMessage, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return;
  const normalizedPath = normalizePath(data.path);

  if (isPathExcluded(normalizedPath, plugin)) {
    plugin.recordSyncCompleted('file', data.pageIndex);
    return;
  }

  dump(`Receive file delete: `, normalizedPath);

  await plugin.lockManager.withLock(normalizedPath, async () => {
    const file = plugin.app.vault.getFileByPath(normalizedPath);
    if (file instanceof TFile) {
      plugin.addIgnoredFile(normalizedPath);
      plugin.lastSyncPathDeleted.add(normalizedPath);
      try {
        await vaultDelete(plugin.app.vault, file);
        plugin.fileHashManager.removeFileHash(normalizedPath);
        plugin.lastSyncMtime.delete(normalizedPath);
        advanceLastFileSyncTime(plugin, data.lastTime);
      } finally {
        window.setTimeout(() => {
          plugin.removeIgnoredFile(normalizedPath);
          plugin.lastSyncPathDeleted.delete(normalizedPath);
        }, 500);
      }
    } else {
      plugin.fileHashManager.removeFileHash(normalizedPath);
      plugin.lastSyncMtime.delete(normalizedPath);
      advanceLastFileSyncTime(plugin, data.lastTime);
    }
  }, { maxRetries: 5, retryInterval: 100 }).catch(e => {
    dumpError(`[FastSync] Failed to receiveFileSyncDelete: ${normalizedPath}`, e);
    SyncLogManager.getInstance().addLog('receive', 'FileDelete', e instanceof Error ? e.message : String(e), 'error', normalizedPath);
    plugin.fileSyncTasks.failed++;
  });

  plugin.recordSyncCompleted('file', data.pageIndex);
};

/**
 * 接收服务端文件元数据(mtime)更新通知
 * PR #292 / #298: 不因云预览跳过 mtime 更新，确保本地已存在附件能正确同步时间戳
 */
export const receiveFileSyncMtime = async function (data: ReceiveMtimeMessage, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return;
  const normalizedPath = normalizePath(data.path);

  if (isPathExcluded(normalizedPath, plugin)) {
    plugin.concurrencyLimiter.releaseSlot(normalizedPath);
    plugin.recordSyncCompleted('file', data.pageIndex);
    return;
  }

  dump(`Receive file sync mtime: `, normalizedPath, data.mtime);

  await plugin.lockManager.withLock(normalizedPath, async () => {
    const file = plugin.app.vault.getFileByPath(normalizedPath);
    if (file) {
      if (isLargeBinarySyncRisk(file.stat.size, plugin)) {
        dump(`Skip binary mtime rewrite for large attachment (${describeBinarySyncLimit(plugin)} limit): ${normalizedPath}`, file.stat.size);
        plugin.lastSyncMtime.set(normalizedPath, data.mtime);
        advanceLastFileSyncTime(plugin, data.lastTime);
        return;
      }
      const content = await plugin.app.vault.readBinary(file);
      plugin.addIgnoredFile(normalizedPath);
      try {
        await plugin.app.vault.modifyBinary(file, content, { ...(data.ctime > 0 && { ctime: data.ctime }), ...(data.mtime > 0 && { mtime: data.mtime }) });
        plugin.lastSyncMtime.set(normalizedPath, data.mtime);
        const pendingHash = plugin.pendingUploadHashes.get(normalizedPath);
        if (pendingHash !== undefined) {
          plugin.fileHashManager.setFileHash(normalizedPath, pendingHash, data.mtime, file.stat.size);
          plugin.pendingUploadHashes.delete(normalizedPath);
          plugin.localStorageManager.savePending('pendingUploadHashes', plugin.pendingUploadHashes);
        } else {
          const existingHash = plugin.fileHashManager.getPathHash(normalizedPath);
          if (existingHash !== null) {
            plugin.fileHashManager.setFileHash(normalizedPath, existingHash, data.mtime, file.stat.size);
          }
        }
        advanceLastFileSyncTime(plugin, data.lastTime);
      } finally {
        window.setTimeout(() => {
          plugin.removeIgnoredFile(normalizedPath);
        }, 500);
      }
    }
  }, { maxRetries: 5, retryInterval: 100 }).catch(e => {
    dumpError(`[FastSync] Failed to receiveFileSyncMtime: ${normalizedPath}`, e);
    if (!checkAndNotifyCaseConflict(e, normalizedPath, plugin, 'FileMtime')) {
      SyncLogManager.getInstance().addLog('receive', 'FileMtime', e instanceof Error ? e.message : String(e), 'error', normalizedPath);
    }
    plugin.fileSyncTasks.failed++;
  });

  if (normalizedPath) plugin.concurrencyLimiter.releaseSlot(normalizedPath);
  const wasSyncPush = normalizedPath
    ? (plugin.syncState.pendingFilePushPaths.delete(normalizedPath) || plugin.syncState.pendingFilePushPageIndex.has(normalizedPath))
    : false;
  const pushPageIndex = normalizedPath ? plugin.syncState.pendingFilePushPageIndex.get(normalizedPath) : undefined;
  if (normalizedPath) plugin.syncState.pendingFilePushPageIndex.delete(normalizedPath);
  const incomingContext = (data as { context?: string }).context;
  const isSyncRoundMtime =
    data.pageIndex !== undefined ||
    wasSyncPush ||
    (plugin.syncState.activeSyncContext !== null && incomingContext === plugin.syncState.activeSyncContext);
  if (isSyncRoundMtime) {
    plugin.recordSyncCompleted('file', data.pageIndex ?? pushPageIndex);
  }
};

/**
 * 接收服务端分片下载响应 (FileSyncChunkDownload)
 */
export const receiveFileSyncChunkDownload = async function (data: FileSyncChunkDownloadMessage, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return;
  const normalizedPath = normalizePath(data.path);
  // 防御性校验：即使服务端直接下发分片下载，也绝不接收已排除路径
  // Defense-in-depth: never accept chunk downloads for excluded paths even if initiated directly by the server
  if (isPathExcluded(normalizedPath, plugin)) {
    dump(`File chunk download ignored (excluded): ${normalizedPath}`);
    return;
  }

  dump(`Receive file chunk download: `, normalizedPath, data.sessionId, `totalChunks: ${data.totalChunks}`);

  dump(
    "文件下载",
    {
      路径: normalizedPath,
      文件大小: `${(data.size / 1024 / 1024).toFixed(2)} MB`,
      分片大小: `${(data.chunkSize / 1024).toFixed(0)} KB`,
      分片数量: data.totalChunks,
      SessionID: data.sessionId.substring(0, 8) + "...",
    }
  );

  const tempKey = `temp_${normalizedPath}`;
  const tempSession = plugin.fileDownloadSessions.get(tempKey) ?? plugin.fileDownloadSessions.get(`temp_${data.path}`);
  const prevRt = tempSession ? sessionRuntimeMap.get(tempSession) : undefined;
  let session: FileDownloadSession;

  if (tempSession) {
    // 保留已被 receiveFileSyncRename 重定向后的 tempSession.path，避免被旧 path 覆写
    const targetPath = tempSession.path || normalizedPath;
    session = {
      path: targetPath,
      contentHash: data.contentHash ?? tempSession.contentHash,
      ctime: data.ctime,
      mtime: data.mtime,
      lastTime: tempSession.lastTime,
      sessionId: data.sessionId,
      totalChunks: data.totalChunks,
      size: data.size,
      pageIndex: tempSession.pageIndex,
      initialSlotKey: tempSession.initialSlotKey,
      ...createDownloadStorage(plugin, data.sessionId, data.size),
    };
    plugin.fileDownloadSessions.set(data.sessionId, session);
    plugin.fileDownloadSessions.delete(tempKey);
    plugin.fileDownloadSessions.delete(`temp_${data.path}`);
  } else {
    session = {
      path: normalizedPath,
      contentHash: data.contentHash,
      ctime: data.ctime,
      mtime: data.mtime,
      lastTime: 0,
      sessionId: data.sessionId,
      totalChunks: data.totalChunks,
      size: data.size,
      initialSlotKey: `download_${normalizedPath}`,
      ...createDownloadStorage(plugin, data.sessionId, data.size),
    };
    plugin.fileDownloadSessions.set(data.sessionId, session);
  }

  sessionRuntimeMap.set(session, {
    lastActivityAt: Date.now(),
    completing: false,
    localSnapshot: prevRt?.localSnapshot ?? captureLocalFileSnapshot(plugin, normalizedPath),
  });
  plugin.progressTracker.touchActivity();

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
    type: 'receive',
    action: 'FileDownload',
    path: normalizedPath,
    status: isTotalChunksZero ? 'success' : 'pending',
    progress: isTotalChunksZero ? 100 : 0
  });

  if (data.totalChunks === 0) {
    const finalSession = plugin.fileDownloadSessions.get(data.sessionId);
    if (finalSession) {
      const rt = sessionRuntimeMap.get(finalSession);
      if (rt && !rt.completing) {
        rt.completing = true;
        await handleFileChunkDownloadComplete(finalSession, plugin);
      }
    }
  }
};

/**
 * 接收文件同步结束通知
 */
export const receiveFileSyncEnd = async function (data: unknown, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return;
  dump(`Receive file sync end:`, data);

  const syncData = data as SyncEndData;
  plugin.fileSyncTasks.needUpload = syncData.needUploadCount || 0;
  plugin.fileSyncTasks.needModify = syncData.needModifyCount || 0;
  plugin.fileSyncTasks.needSyncMtime = syncData.needSyncMtimeCount || 0;
  plugin.fileSyncTasks.needDelete = syncData.needDeleteCount || 0;

  const totalTasks = plugin.fileSyncTasks.needUpload + plugin.fileSyncTasks.needModify + plugin.fileSyncTasks.needSyncMtime + plugin.fileSyncTasks.needDelete;
  // 仅当本轮无待执行任务时立即推进 lastFileSyncTime；有任务时由 checkSyncCompletion 在无失败完成后统一推进
  if (totalTasks === 0 && syncData.lastTime) {
    advanceLastFileSyncTime(plugin, syncData.lastTime);
  }
  plugin.syncTypeCompleteCount++;
};

/**
 * 检查并上传附件 (用于开启云预览后的首次同步后)
 */
export const checkAndUploadAttachments = async function (plugin: FastSync) {
  if (!plugin.settings.cloudPreviewEnabled || plugin.settings.readonlySyncEnabled) return;

  const apiService = new HttpApiService(plugin);
  const files = plugin.app.vault.getFiles();

  dump(`Cloud Preview: Start checking ${files.length} files for server status...`);

  let checkedCount = 0;
  let uploadCount = 0;

  for (const file of files) {
    if (isPluginUnloading) break;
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
 * 处理接收到的二进制文件分片（按 sessionId 串行化处理，避免并发竞态与重复组装）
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

  const prev = chunkProcessingChains.get(sessionId) ?? Promise.resolve();
  const next = prev.then(async () => {
    await processDownloadedChunk(sessionId, chunkIndex, chunkData, plugin);
  }).catch((e) => {
    dumpError(`Unexpected error in chunk chain for session ${sessionId}:`, e);
  }).finally(() => {
    if (chunkProcessingChains.get(sessionId) === next) {
      chunkProcessingChains.delete(sessionId);
    }
  });
  chunkProcessingChains.set(sessionId, next);
  await next;
};

async function processDownloadedChunk(sessionId: string, chunkIndex: number, chunkData: ArrayBuffer, plugin: FastSync): Promise<void> {
  if (plugin.settings.syncEnabled == false || isPluginUnloading) return;

  const session = plugin.fileDownloadSessions.get(sessionId);
  if (!session) {
    const message = `File download chunk dropped: session not found (${sessionId}), chunk ${chunkIndex}`;
    dumpError(message);
    SyncLogManager.getInstance().addOrUpdateLog({
      id: sessionId,
      type: 'receive',
      action: 'FileDownload',
      status: 'error',
      progress: 0,
      message
    });
    return;
  }

  const rt = sessionRuntimeMap.get(session);
  if (rt?.completing) {
    dump(`File chunk ${chunkIndex} ignored for completing session ${sessionId}`);
    return;
  }
  if (rt) {
    rt.lastActivityAt = Date.now();
  }
  plugin.progressTracker.touchActivity();

  try {
    if (chunkIndex >= session.totalChunks) {
      if (rt) rt.completing = true;
      await failFileDownloadSession(plugin, session, `Invalid chunk index ${chunkIndex}, total chunks ${session.totalChunks}`);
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
          isNewChunk = await fallbackFileDownloadSessionToMemory(plugin, session, chunkIndex, chunkData);
        } else {
          if (rt) rt.completing = true;
          await failFileDownloadSession(plugin, session, `Failed to write temp chunk ${chunkIndex}: ${formatDownloadError(e)}`);
          return;
        }
      }
    } else {
      isNewChunk = storeMemoryChunk(session, chunkIndex, chunkData);
    }

    if (isNewChunk) {
      plugin.downloadedChunksCount++;
    }

    const completedCount = getCompletedDownloadChunks(session);
    SyncLogManager.getInstance().addOrUpdateLog({
      id: sessionId,
      type: 'receive',
      action: 'FileDownload',
      path: session.path,
      status: completedCount === session.totalChunks ? 'success' : 'pending',
      progress: session.totalChunks === 0 ? 100 : Math.floor((completedCount / session.totalChunks) * 100)
    });

    if (completedCount === session.totalChunks) {
      if (rt) {
        if (rt.completing) return;
        rt.completing = true;
      }
      await handleFileChunkDownloadComplete(session, plugin);
    }
  } catch (e) {
    if (rt) rt.completing = true;
    await failFileDownloadSession(plugin, session, `Failed to receive chunk ${chunkIndex}: ${formatDownloadError(e)}`);
  }
}

/**
 * 接收服务端文件重命名通知
 */
export const receiveFileSyncRename = async function (data: { oldPath: string; path: string; mtime?: number; ctime?: number; contentHash?: string; lastTime?: number; size?: number; pathHash?: string; pageIndex?: number }, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return;
  const normalizedOldPath = normalizePath(data.oldPath);
  const normalizedNewPath = normalizePath(data.path);

  if (isPathExcluded(normalizedNewPath, plugin) || isPathExcluded(normalizedOldPath, plugin)) {
    plugin.recordSyncCompleted('file', data.pageIndex);
    return;
  }

  if (normalizedOldPath === normalizedNewPath) {
    dump(`Receive file rename skipped (same path): ${normalizedNewPath}`);
    advanceLastFileSyncTime(plugin, data.lastTime);
    plugin.recordSyncCompleted('file', data.pageIndex);
    return;
  }

  dump(`Receive file rename:`, normalizedOldPath, "->", normalizedNewPath);

  let downloadingSession: FileDownloadSession | undefined;
  for (const sess of plugin.fileDownloadSessions.values()) {
    if (normalizePath(sess.path) === normalizedOldPath) {
      downloadingSession = sess;
      break;
    }
  }

  if (downloadingSession) {
    dump(`Redirecting active file download session: ${downloadingSession.path} -> ${normalizedNewPath}`);
    downloadingSession.path = normalizedNewPath;
    if (data.contentHash) {
      downloadingSession.contentHash = data.contentHash;
    }
    const rt = sessionRuntimeMap.get(downloadingSession);
    if (rt) {
      rt.localSnapshot = captureLocalFileSnapshot(plugin, normalizedNewPath);
    }
    plugin.recordSyncCompleted('file', data.pageIndex);
    return;
  }

  await plugin.lockManager.withLock(normalizedNewPath, async () => {
    const file = plugin.app.vault.getFileByPath(normalizedOldPath);
    if (file instanceof TFile) {
      plugin.addIgnoredFile(normalizedNewPath);
      plugin.addIgnoredFile(normalizedOldPath);
      plugin.lastSyncPathRenamed.add(normalizedNewPath);

      try {
        const targetFile = plugin.app.vault.getFileByPath(normalizedNewPath);
        if (targetFile && targetFile !== file) {
          await vaultDelete(plugin.app.vault, targetFile);
        }

        await ensureParentFolder(plugin, normalizedNewPath);
        await plugin.app.vault.rename(file, normalizedNewPath);

        if (data.mtime) {
          const renamedFile = plugin.app.vault.getFileByPath(normalizedNewPath);
          if (renamedFile instanceof TFile) {
            if (isLargeBinarySyncRisk(renamedFile.stat.size, plugin)) {
              dump(`Skip renamed binary mtime rewrite for large attachment (${describeBinarySyncLimit(plugin)} limit): ${normalizedNewPath}`, renamedFile.stat.size);
            } else {
              const content = await plugin.app.vault.readBinary(renamedFile);
              await plugin.app.vault.modifyBinary(renamedFile, content, { ...((data.ctime ?? 0) > 0 && { ctime: data.ctime }), ...((data.mtime ?? 0) > 0 && { mtime: data.mtime }) });
            }
          }
        }

        plugin.fileHashManager.removeFileHash(normalizedOldPath);
        const renamedFile = plugin.app.vault.getFileByPath(normalizedNewPath);
        plugin.fileHashManager.setFileHash(normalizedNewPath, data.contentHash || "", renamedFile instanceof TFile ? renamedFile.stat.mtime : 0, renamedFile instanceof TFile ? renamedFile.stat.size : 0);

        advanceLastFileSyncTime(plugin, data.lastTime);
      } finally {
        window.setTimeout(() => {
          plugin.removeIgnoredFile(normalizedNewPath);
          plugin.removeIgnoredFile(normalizedOldPath);
          plugin.lastSyncPathRenamed.delete(normalizedNewPath);
        }, 500);
      }
    } else {
      // 找不到旧文件...
      const targetFile = plugin.app.vault.getFileByPath(normalizedNewPath);
      if (targetFile instanceof TFile) {
        const sizeMatch = data.size === undefined || targetFile.stat.size === data.size;
        if (sizeMatch) {
          if (isLargeBinarySyncRisk(targetFile.stat.size, plugin)) {
            dump(`Skip rename target hash for large attachment (${describeBinarySyncLimit(plugin)} limit): ${normalizedNewPath}`, targetFile.stat.size);
            return;
          }
          const localContentHash = await hashFileAsync(plugin.app, targetFile.path);
          if (localContentHash === data.contentHash) {
            dump(`Target attachment already exists and matches hash, skipping rename: ${normalizedNewPath}`);
            plugin.fileHashManager.removeFileHash(normalizedOldPath);
            plugin.fileHashManager.setFileHash(normalizedNewPath, data.contentHash, targetFile.stat.mtime, targetFile.stat.size);
            advanceLastFileSyncTime(plugin, data.lastTime);
            return;
          }
        }
      }

      // P0-4: 请求 FileRePush 时绝不提前写入 setFileHash，等实际下载落盘后再写入
      dump(`Local attachment not found for rename, requesting RePush: ${normalizedOldPath} -> ${normalizedNewPath}`);
      plugin.fileHashManager.removeFileHash(normalizedOldPath);
      const rePushData = {
        vault: plugin.settings.vault,
        path: normalizedNewPath,
        pathHash: data.pathHash || hashContent(normalizedNewPath),
      };
      void plugin.websocket.SendMessage("FileRePush", rePushData);
    }
  }, { maxRetries: 10, retryInterval: 100 }).catch(e => {
    dumpError(`[FastSync] Failed to receiveFileSyncRename: ${normalizedOldPath} -> ${normalizedNewPath}`, e);
    if (!checkAndNotifyCaseConflict(e, normalizedNewPath, plugin, 'FileRename')) {
      SyncLogManager.getInstance().addLog('receive', 'FileRename', e instanceof Error ? e.message : String(e), 'error', normalizedNewPath);
    }
    plugin.fileSyncTasks.failed++;
  });

  // P0-3: 锁外单一完成计数调用点（锁内分支不再重复调用）
  plugin.recordSyncCompleted('file', data.pageIndex);
};

/**
 * 完成文件下载
 */
const handleFileChunkDownloadComplete = async function (session: FileDownloadSession, plugin: FastSync) {
  const slotKey = session.initialSlotKey || `download_${session.path}`;
  const rt = sessionRuntimeMap.get(session);
  try {
    // 落盘前再次校验排除规则（规则可能在下载过程中被修改）
    // Re-check exclusion rules before writing to disk (rules may change during download)
    if (isPathExcluded(normalizePath(session.path), plugin)) {
      dump(`Skip assembling downloaded attachment (excluded): ${session.path}`);
      await cleanupFileDownloadSession(plugin, session);
      return;
    }
    if (isLargeBinarySyncRisk(session.size, plugin)) {
      dump(`Skip assembling large downloaded attachment (${describeBinarySyncLimit(plugin)} limit): ${session.path}`, session.size);
      await cleanupFileDownloadSession(plugin, session);
      return;
    }

    // 逐片读入后立即写入目标缓冲区并释放分片引用，实时扣减 currentDownloadBufferBytes 避免 2x 峰值
    let completeFile = new Uint8Array(Math.max(0, session.size));
    let offset = 0;
    for (let i = 0; i < session.totalChunks; i++) {
      let chunk: ArrayBuffer | undefined;
      if (session.tempDir) {
        const chunkPath = normalizePath(`${session.tempDir}/${i}.bin`);
        if (await plugin.app.vault.adapter.exists(chunkPath)) {
          chunk = await plugin.app.vault.adapter.readBinary(chunkPath);
        }
      } else if (session.chunks) {
        chunk = session.chunks.get(i);
        if (chunk) {
          session.chunks.delete(i);
          currentDownloadBufferBytes = Math.max(0, currentDownloadBufferBytes - chunk.byteLength);
        }
      }

      if (!chunk) {
        await failFileDownloadSession(plugin, session, `Missing downloaded chunk ${i}`, false);
        return;
      }

      // PR #289: 服务端元信息中的 size 可能过期，当实际字节超出预分配空间时动态扩容，随后用内容哈希校验完整性
      if (offset + chunk.byteLength > completeFile.byteLength) {
        const grown = new Uint8Array(offset + chunk.byteLength);
        grown.set(completeFile.subarray(0, offset), 0);
        completeFile = grown;
      }
      completeFile.set(new Uint8Array(chunk), offset);
      offset += chunk.byteLength;
    }

    const finalBytes = offset === completeFile.byteLength ? completeFile : completeFile.slice(0, offset);
    const actualHash = await hashArrayBuffer(finalBytes.buffer);

    // 校验下载字节完整性：如有服务端 contentHash 则强制比对；若 size 不一致仅当实际字节哈希与服务端 contentHash 匹配时放行（PR #289）
    if (session.contentHash && actualHash !== session.contentHash) {
      await failFileDownloadSession(
        plugin,
        session,
        `Downloaded file hash mismatch: got ${actualHash}, expected ${session.contentHash} (bytes=${offset}, expectedSize=${session.size})`,
        false
      );
      return;
    }
    if (offset !== session.size) {
      if (session.contentHash && actualHash === session.contentHash) {
        dump(`[FastSync] Accepting downloaded file with stale server size metadata (got ${offset}, expected ${session.size}, hash verified): ${session.path}`);
      } else {
        await failFileDownloadSession(plugin, session, `Downloaded file size mismatch: got ${offset}, expected ${session.size}`, false);
        return;
      }
    }

    const normalizedPath = normalizePath(session.path);
    const contentHash = session.contentHash || actualHash;
    let commitAborted = false;

    await plugin.lockManager.withLock(normalizedPath, async () => {
      // PR #295: 落盘前确认同步仍启用且未断连/卸载
      if (!plugin.settings.syncEnabled || isPluginUnloading || !plugin.websocket.isConnected()) {
        dump(`[FastSync] Abort download commit (sync disabled/disconnected/unloading): ${normalizedPath}`);
        commitAborted = true;
        return;
      }

      const file = plugin.app.vault.getFileByPath(normalizedPath);
      const snapshot = rt?.localSnapshot;
      if (snapshot) {
        const localChangedDuringDownload = snapshot.existed
          ? (!(file instanceof TFile) || file.stat.mtime !== snapshot.mtime || file.stat.size !== snapshot.size)
          : (file !== null);
        if (localChangedDuringDownload) {
          dump(`[FastSync] Abort download commit, local file changed during download: ${normalizedPath}`);
          SyncLogManager.getInstance().addLog('receive', 'FileDownloadConflict', `本地文件在下载期间发生变更，跳过覆盖: ${normalizedPath}`, 'cancelled', normalizedPath);
          commitAborted = true;
          return;
        }
      }

      plugin.addIgnoredFile(normalizedPath);
      try {
        if (file) {
          await plugin.app.vault.modifyBinary(file, finalBytes.buffer, { ...(session.ctime > 0 && { ctime: session.ctime }), ...(session.mtime > 0 && { mtime: session.mtime }) });
        } else {
          await ensureParentFolder(plugin, normalizedPath);
          await plugin.app.vault.createBinary(normalizedPath, finalBytes.buffer, { ...(session.ctime > 0 && { ctime: session.ctime }), ...(session.mtime > 0 && { mtime: session.mtime }) });
        }

        advanceLastFileSyncTime(plugin, session.lastTime);

        const writtenFile = plugin.app.vault.getFileByPath(normalizedPath);
        const effectiveMtime = session.mtime || (writtenFile instanceof TFile ? writtenFile.stat.mtime : 0);
        const effectiveSize = writtenFile instanceof TFile ? writtenFile.stat.size : finalBytes.byteLength;
        plugin.fileHashManager.setFileHash(normalizedPath, contentHash, effectiveMtime, effectiveSize);
        plugin.lastSyncMtime.set(normalizedPath, effectiveMtime);
        plugin.pendingUploadHashes.delete(normalizedPath);
        plugin.localStorageManager.savePending('pendingUploadHashes', plugin.pendingUploadHashes);
        dump(`Download complete and hash updated for: ${normalizedPath}`, contentHash);
      } finally {
        window.setTimeout(() => {
          plugin.removeIgnoredFile(normalizedPath);
        }, 500);
      }
    }, { maxRetries: 5, retryInterval: 100 });

    releaseSessionMemory(session);
    plugin.fileDownloadSessions.delete(session.sessionId);
    if (session.tempDir) await clearTempChunksDir(plugin, session.sessionId);
    if (!commitAborted) {
      plugin.downloadedFilesCount++;
    }
    // P0-3: 不再重复调用 progressTracker.recordDownloadComplete('file')，recordSyncCompleted 已通过 Proxy 推进进度
    plugin.recordSyncCompleted('file', session.pageIndex);
  } catch (e) {
    dumpError(`Error completing file download for ${session.path}`, e);
    if (!checkAndNotifyCaseConflict(e, session.path, plugin, 'FileDownload')) {
      SyncLogManager.getInstance().addOrUpdateLog({
        id: session.sessionId,
        type: 'receive',
        action: 'FileDownload',
        path: session.path,
        status: 'error',
        progress: session.totalChunks === 0 ? 0 : Math.floor((getCompletedDownloadChunks(session) / session.totalChunks) * 100),
        message: `Failed to complete download: ${formatDownloadError(e)}`
      });
    }
    await cleanupFileDownloadSession(plugin, session, true);
  } finally {
    plugin.concurrencyLimiter.releaseSlot(slotKey);
  }
};

// 收到 FileRenameAck，优先按 data.path 精确匹配待确认条目，老服务端未下发 path 时回退 FIFO
export const receiveFileRenameAck = function (data: { lastTime?: number; path?: string }, plugin: FastSync) {
  const normalizedPath = data.path ? normalizePath(data.path) : "";
  let pending: { oldPath: string; newPath: string; contentHash: string } | undefined;

  if (normalizedPath) {
    const idx = plugin.pendingFileRenames.findIndex(item => normalizePath(item.newPath) === normalizedPath);
    if (idx !== -1) {
      pending = plugin.pendingFileRenames.splice(idx, 1)[0];
    }
  }
  if (!pending) {
    pending = plugin.pendingFileRenames.shift();
  }

  if (pending) {
    const file = plugin.app.vault.getFileByPath(normalizePath(pending.newPath));
    plugin.fileHashManager.setFileHash(pending.newPath, pending.contentHash, file?.stat.mtime || 0, file?.stat.size || 0);
    plugin.fileHashManager.removeFileHash(pending.oldPath);
  }
  advanceLastFileSyncTime(plugin, data.lastTime);
  plugin.concurrencyLimiter.releaseSlot(normalizedPath || undefined, "file");
};

// 收到 FileUploadAck，将 pending hash 转移到正式 hashManager 并更新 lastFileSyncTime
export const receiveFileUploadAck = function (data: { lastTime?: number; path?: string; pathHash?: string }, plugin: FastSync) {
  const normalizedPath = data.path ? normalizePath(data.path) : "";
  if (normalizedPath) {
    const contentHash = plugin.pendingUploadHashes.get(normalizedPath);
    if (contentHash !== undefined) {
      const file = plugin.app.vault.getFileByPath(normalizedPath);
      plugin.fileHashManager.setFileHash(normalizedPath, contentHash, file?.stat.mtime || 0, file?.stat.size || 0);
      plugin.pendingUploadHashes.delete(normalizedPath);
      plugin.localStorageManager.savePending('pendingUploadHashes', plugin.pendingUploadHashes);
    }
  }
  if (data.pathHash) {
    const vaultName = plugin.app.vault.getName();
    try { plugin.app.saveLocalStorage(`fns-${vaultName}-uploadSession-${data.pathHash}`, null); } catch { /* ignore */ }
  }
  advanceLastFileSyncTime(plugin, data.lastTime);
  if (normalizedPath) {
    plugin.concurrencyLimiter.releaseSlot(normalizedPath);
  }
  const wasSyncPush = normalizedPath
    ? (plugin.syncState.pendingFilePushPaths.delete(normalizedPath) || plugin.syncState.pendingFilePushPageIndex.has(normalizedPath))
    : false;
  const pushPageIndex = normalizedPath ? plugin.syncState.pendingFilePushPageIndex.get(normalizedPath) : undefined;
  if (normalizedPath) plugin.syncState.pendingFilePushPageIndex.delete(normalizedPath);
  if (wasSyncPush) {
    plugin.recordSyncCompleted('file', pushPageIndex);
  }
};

// 收到 FileDeleteAck，仅当路径仍在 pending set 中时才从 hashManager 移除
export const receiveFileDeleteAck = function (data: { lastTime?: number; path?: string }, plugin: FastSync) {
  const normalizedPath = data.path ? normalizePath(data.path) : "";
  if (normalizedPath && plugin.pendingFileDeleteAcks.has(normalizedPath)) {
    plugin.fileHashManager.removeFileHash(normalizedPath);
    plugin.pendingFileDeleteAcks.delete(normalizedPath);
  }
  advanceLastFileSyncTime(plugin, data.lastTime);
  if (normalizedPath) {
    plugin.concurrencyLimiter.releaseSlot(normalizedPath);
  }
};

/**
 * 收到服务端 463 错误（上传附件会话不存在），避免活跃上传与 463 重复完成计数
 */
export const receiveFileUploadSessionNotFound = function (sessionId: string, plugin: FastSync) {
  const path = sessionIdToPathMap.get(sessionId);
  if (!path) return;
  sessionIdToPathMap.delete(sessionId);

  const isSyncPush = plugin.syncState.pendingFilePushPaths.has(path) || plugin.syncState.pendingFilePushPageIndex.has(path);
  const active = activeUploadsMap.get(path);
  if (active) {
    // 仅标记取消：由 receiveFileUpload 的取消分支统一清理 checkpoint、释放槽位并按归属记录一次 completed
    active.cancelled = true;
    if (isSyncPush) {
      plugin.fileSyncTasks.failed++;
    }
    dump(`FileUploadSessionNotFound: Marked active upload cancelled for path: ${path} (${sessionId})`);
  } else {
    plugin.concurrencyLimiter.releaseSlot(path);
    const pageIndex = plugin.syncState.pendingFilePushPageIndex.get(path);
    plugin.syncState.pendingFilePushPaths.delete(path);
    plugin.syncState.pendingFilePushPageIndex.delete(path);
    if (isSyncPush) {
      plugin.fileSyncTasks.failed++;
      plugin.recordSyncCompleted('file', pageIndex);
    }
    dump(`FileUploadSessionNotFound: Cleaned inactive state for path: ${path} (${sessionId})`);
  }
};
