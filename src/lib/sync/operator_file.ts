import { blockAliasedRemoteMutation } from "./remote_path_guard";
import { firstKeepWithoutBaseline } from "./remote_delete_guard";
import { TFile, TAbstractFile, normalizePath, Platform } from "obsidian";

import { ReceiveFileSyncUpdateMessage, FileUploadMessage, FileSyncChunkDownloadMessage, FileDownloadSession, ReceiveMtimeMessage, ReceivePathMessage, SyncEndData } from "../utils/types";
import { hashContent, hashArrayBuffer, getPluginDir, dump, dumpError, sleep, isPathExcluded, getSafeCtime, isLargeBinarySyncRisk, describeBinarySyncLimit, showSyncNotice, checkAndNotifyCaseConflict, notifySyncFailureOnce, logMemorySnapshot, hashFileAsync, vaultDelete } from "../utils/helpers";
import { FileCloudPreview } from "../storage/file_cloud_preview";
import { SyncLogManager } from "./sync_log_manager";
import { HttpApiService } from "../api/http_api_service";
import type FastSync from "../../main";


// Download commit guard. A download may only overwrite the local path if, at commit time, it is
// still the newest request for that path in the current connection and the local file has not
// changed, been deleted or gained pending local work since the request was sent. Only file
// stats are captured (after the concurrency slot is held), so no file is read ahead of time.
const downloadOwners = new WeakMap<FastSync, Map<string, object>>()
const downloadEpochs = new WeakMap<FastSync, number>()

export function invalidateFileDownloads(plugin: FastSync): void {
  downloadEpochs.set(plugin, (downloadEpochs.get(plugin) || 0) + 1)
  downloadOwners.delete(plugin)
}

function captureDownloadGuard(plugin: FastSync, path: string): NonNullable<FileDownloadSession["commitGuard"]> {
  const owners = downloadOwners.get(plugin) || new Map<string, object>()
  downloadOwners.set(plugin, owners)
  const owner = {}
  owners.set(path, owner)
  const file = plugin.app.vault.getFileByPath(normalizePath(path))
  return { owner, epoch: downloadEpochs.get(plugin) || 0, file, mtime: file?.stat.mtime, size: file?.stat.size }
}

function releaseDownloadOwner(plugin: FastSync, session: FileDownloadSession): void {
  const owners = downloadOwners.get(plugin)
  if (session.commitGuard && owners?.get(session.path) === session.commitGuard.owner) owners.delete(session.path)
}

function assertDownloadCommittable(plugin: FastSync, session: FileDownloadSession): void {
  const guard = session.commitGuard
  if (!guard) return
  if (isPluginUnloading || plugin.settings.syncEnabled === false ||
    plugin.fileDownloadSessions.get(session.sessionId) !== session ||
    downloadOwners.get(plugin)?.get(session.path) !== guard.owner ||
    (downloadEpochs.get(plugin) || 0) !== guard.epoch) {
    throw new Error("Download superseded by a newer request, cancellation or reconnect")
  }
  if (plugin.pendingUploadHashes.has(session.path) || plugin.pendingDeleteFilePaths.has(session.path) ||
    plugin.pendingFileDeleteAcks.has(session.path)) {
    throw new Error("Download skipped: local change pending upload or deletion")
  }
  const current = plugin.app.vault.getFileByPath(normalizePath(session.path))
  if (current !== guard.file || current?.stat.mtime !== guard.mtime || current?.stat.size !== guard.size) {
    throw new Error("Download skipped: local file changed during download")
  }
}

// 建目录后再检查一次；这时还没写入任何内容，失败就撤掉进行中标记，
// 否则标记旁边若是用户刚新建的文件，恢复流程会把它当成残缺文件重新下载覆盖。
// Check again after creating the parent folder. Nothing has been written yet, so drop the in-progress
// marker on failure; left beside a file the user created meanwhile, it would make recovery download over it.
function assertCreateCommittable(plugin: FastSync, session: FileDownloadSession, path: string, commit: { marked: boolean }): void {
  try {
    assertDownloadCommittable(plugin, session)
  } catch (e) {
    if (commit.marked) {
      clearDownloadCommit(plugin, path)
      commit.marked = false
    }
    throw e
  }
}

// 下载内存缓冲控制 (20MB 阈值防止 OOM)
let currentDownloadBufferBytes = 0
const MAX_DOWNLOAD_BUFFER_BYTES = 20 * 1024 * 1024

// 大文件落盘：Obsidian 移动端的 writeBinary 对 ≥5 MiB 的数据会先把目标文件清空，再以 1 MiB 为单位逐段追加。
// 若 App 在写入中途被系统杀掉（看门狗 / 内存压力），目标路径上只留下前 N MiB 的残缺文件，下次启动时扫描
// 会把它当成本地修改上传，覆盖服务端的完整版本。因此：
// 1) 超过阈值的下载按分片逐段追加写入（不再把整个文件拼进一个内存缓冲）；
// 2) 写入前记录一个持久化的“提交中”标记，写完并校验大小后才清除；
// 3) 标记残留（说明上次写入被打断）时，该路径不上传、不作为本地删除上报，同步结束后重新下载。
// Large-file commits. On mobile, Obsidian's writeBinary for data >= 5 MiB first truncates the target and
// then appends 1 MiB pieces. If the app is killed mid-write (watchdog / memory pressure) the target path is
// left holding only the first N MiB, and the next startup scan uploads that truncated file as a local change,
// overwriting the complete version on the server. So:
// 1) downloads above the threshold are written chunk by chunk with appendBinary (no whole-file buffer);
// 2) a persisted "commit in progress" marker is set before writing and cleared only after the size checks out;
// 3) a leftover marker (an interrupted write) keeps the path from being uploaded or reported as a local
//    deletion, and the file is downloaded again once the sync round finishes.
export const STREAM_COMMIT_MIN_BYTES = 5 * 1024 * 1024
const MAX_DOWNLOAD_RECOVERY_ATTEMPTS = 3
// 重试计数冷却期（1 天），过期后允许再次尝试恢复下载 / Cooldown before recovery attempts expire (1 day)
export const DOWNLOAD_RECOVERY_COOLDOWN_MS = 24 * 60 * 60 * 1000

interface DownloadCommitMeta {
  size: number
  mtime: number
  ctime: number
  contentHash?: string
  startedAt: number
  attempts?: number
  lastAttemptAt?: number
}

const downloadCommits = new WeakMap<FastSync, Map<string, string>>()

/**
 * 获取当前插件实例的未完成下载写盘标记 Map（首次调用时从 localStorage 懒加载并缓存在 WeakMap 中）
 * Get the pending download commit markers Map for this plugin instance (lazy-loaded from localStorage and cached in a WeakMap)
 */
const getDownloadCommits = (plugin: FastSync): Map<string, string> => {
  let commits = downloadCommits.get(plugin)
  if (!commits) {
    // 标记存取失败不能影响正常的下载、删除和上传处理 / Marker storage failures must never break normal sync handling
    try {
      commits = plugin.localStorageManager.loadPending('pendingDownloadCommits')
    } catch (e) {
      dumpError("Failed to load pending download commits", e)
      commits = new Map<string, string>()
    }
    downloadCommits.set(plugin, commits)
  }
  return commits
}

/**
 * 将内存中未完成下载写盘标记持久化到 localStorage；集合为空时清除对应存储项
 * Persist in-memory pending download commit markers to localStorage; clear the stored entry when empty
 */
const persistDownloadCommits = (plugin: FastSync, commits: Map<string, string>) => {
  try {
    if (commits.size > 0) plugin.localStorageManager.savePending('pendingDownloadCommits', commits)
    else plugin.localStorageManager.clearPending('pendingDownloadCommits')
  } catch (e) {
    dumpError("Failed to persist pending download commits", e)
  }
}

/**
 * 读取指定路径的未完成下载写盘元数据，不存在或 JSON 解析失败时返回 null
 * Read the pending download commit metadata for a path, returning null if absent or invalid JSON
 */
const readDownloadCommit = (plugin: FastSync, path: string): DownloadCommitMeta | null => {
  const raw = getDownloadCommits(plugin).get(normalizePath(path))
  if (!raw) return null
  try {
    return JSON.parse(raw) as DownloadCommitMeta
  } catch {
    return null
  }
}

/**
 * 写入或更新指定路径的未完成下载写盘标记，并同步持久化到 localStorage
 * Set or update the pending download commit marker for a path and persist it to localStorage
 */
const markDownloadCommit = (plugin: FastSync, path: string, meta: DownloadCommitMeta) => {
  const commits = getDownloadCommits(plugin)
  commits.set(normalizePath(path), JSON.stringify(meta))
  persistDownloadCommits(plugin, commits)
}

/**
 * 清除指定路径的未完成下载写盘标记，并在发生变更时同步持久化
 * Remove the pending download commit marker for a path and persist the change if removed
 */
export const clearDownloadCommit = (plugin: FastSync, path: string) => {
  const commits = getDownloadCommits(plugin)
  if (commits.delete(normalizePath(path))) persistDownloadCommits(plugin, commits)
}

/**
 * 将未完成下载写盘标记从旧路径迁移到新路径，可选合并更新元数据并持久化；旧路径无标记时返回 false
 * Move a pending download commit marker from oldPath to newPath, optionally merging metadata updates and persisting; returns false if oldPath is not marked
 */
const moveDownloadCommit = (
  plugin: FastSync,
  oldPath: string,
  newPath: string,
  patch?: Partial<DownloadCommitMeta>,
): boolean => {
  const normalizedOld = normalizePath(oldPath)
  const normalizedNew = normalizePath(newPath)
  const meta = readDownloadCommit(plugin, normalizedOld)
  if (!meta) return false
  const commits = getDownloadCommits(plugin)
  commits.delete(normalizedOld)
  commits.set(normalizedNew, JSON.stringify({ ...meta, ...patch }))
  persistDownloadCommits(plugin, commits)
  return true
}

/**
 * 重置所有未完成下载写盘标记的重试计数与冷却时间，但保留标记本身以继续防止残缺文件上传
 * Reset recovery attempt counts and cooldown timestamps while keeping all markers to protect against uploading truncated files
 */
export const resetDownloadCommitAttempts = (plugin: FastSync): void => {
  const commits = getDownloadCommits(plugin)
  if (commits.size === 0) return
  let changed = false
  for (const [path, raw] of Array.from(commits.entries())) {
    try {
      const meta = JSON.parse(raw) as DownloadCommitMeta
      if (meta.attempts !== undefined || meta.lastAttemptAt !== undefined) {
        delete meta.attempts
        delete meta.lastAttemptAt
        commits.set(path, JSON.stringify(meta))
        changed = true
      }
    } catch {
      // 跳过损坏的记录，交给 recoverInterruptedDownloads 清理 / Skip malformed entry; recovery will clear it
    }
  }
  if (changed) persistDownloadCommits(plugin, commits)
}

/**
 * 清空当前插件实例的全部未完成下载写盘标记（同步清空内存 WeakMap 与 localStorage）
 * Clear all pending download commit markers for this plugin instance (both WeakMap and localStorage)
 */
export const clearAllDownloadCommits = (plugin: FastSync): void => {
  const commits = getDownloadCommits(plugin)
  if (commits.size === 0) return
  commits.clear()
  persistDownloadCommits(plugin, commits)
}

/**
 * 该路径上次下载写盘是否被打断（本地文件可能残缺）
 * Whether the last download write to this path was interrupted (the local file may be truncated)
 */
export const hasPendingDownloadCommit = (plugin: FastSync, path: string): boolean => {
  return getDownloadCommits(plugin).has(normalizePath(path))
}

// 上传中的文件追踪，用于删除时取消上传
const activeUploadsMap = new Map<string, { cancelled: boolean; checkpointKey?: string }>()

// 全局中止信号，用于插件卸载时
export let isPluginUnloading = false;

// 会话 ID 到文件路径的映射，用于处理 463 会话不存在错误
const sessionIdToPathMap = new Map<string, string>()
const pathToSessionIdMap = new Map<string, string>()
const uploadAckTimers = new Map<string, number>()
const uploadRetries = new Map<string, number>()
const uploadContexts = new Map<string, string | null>()

function clearUploadTracking(path: string): void {
  const timer = uploadAckTimers.get(path)
  if (timer !== undefined) window.clearTimeout(timer)
  uploadAckTimers.delete(path)
  const active = activeUploadsMap.get(path)
  if (active) active.cancelled = true
  activeUploadsMap.delete(path)
  const id = pathToSessionIdMap.get(path)
  if (id) sessionIdToPathMap.delete(id)
  pathToSessionIdMap.delete(path)
}

/** Cancel an upload superseded by a local delete or rename and settle its sync-page item. */
function cancelActiveUpload(path: string, plugin: FastSync): boolean {
  const active = activeUploadsMap.get(path)
  if (!active) return false

  active.cancelled = true
  const checkpointKey = active.checkpointKey
  const pageIndex = plugin.syncState.pendingFilePushPageIndex.get(path)
  plugin.syncState.pendingFilePushPageIndex.delete(path)
  clearUploadTracking(path)
  uploadRetries.delete(path)
  uploadContexts.delete(path)
  if (checkpointKey) {
    try { plugin.app.saveLocalStorage(checkpointKey, null) } catch { /* ignore */ }
  }
  plugin.concurrencyLimiter.releaseSlot(path)
  if (pageIndex !== undefined) plugin.recordSyncCompleted('file', pageIndex)
  return true
}

function armUploadAckTimeout(path: string, plugin: FastSync): void {
  const previous = uploadAckTimers.get(path)
  if (previous !== undefined) window.clearTimeout(previous)
  uploadAckTimers.set(path, window.setTimeout(() => recoverUpload(path, plugin), 60000))
}

function recoverUpload(path: string, plugin: FastSync): void {
  const context = uploadContexts.get(path)
  clearUploadTracking(path)
  plugin.concurrencyLimiter.releaseSlot(path)
  if (isPluginUnloading || !plugin.websocket.isOpen || context !== plugin.syncState.activeSyncContext) return
  const attempts = (uploadRetries.get(path) || 0) + 1
  uploadRetries.set(path, attempts)
  const file = plugin.app.vault.getFileByPath(path)
  if (attempts > 2 || !file) {
    plugin.fileSyncTasks.failed++
    const page = plugin.syncState.pendingFilePushPageIndex.get(path)
    plugin.syncState.pendingFilePushPageIndex.delete(path)
    plugin.recordSyncCompleted('file', page)
    SyncLogManager.getInstance().addLog('receive', 'FileUpload', 'Upload acknowledgement unavailable after bounded retries', 'error', path)
    return
  }
  // Recheck current local content; never reuse an expired session or stale bytes.
  void fileModify(file, plugin, false, true).catch(error => {
    dumpError('Upload recovery failed', error)
    recoverUpload(path, plugin)
  })
}

// 大文件跳过同步通知去重：本会话内已提示过的 "path|size"，避免同一文件每轮同步重复弹 toast
const sessionLargeFileNotified = new Set<string>()

/**
 * 大文件跳过同步的通知去重：同一 (path, size) 组合本会话或历史设置中已提示过则只 dump，不再弹 toast
 * Dedup notice for large-file-skip: only dump (no toast) if this (path, size) pair was already notified
 * either in this session or recorded in settings history
 */
function notifyLargeFileSkipped(plugin: FastSync, path: string, size: number, message: string): void {
  const key = `${path}|${size}`
  const shown = plugin.settings.largeFileNoticeShown ?? []
  if (sessionLargeFileNotified.has(key) || shown.includes(key)) {
    dump(`Large file skip notice suppressed (already shown): ${key}`)
    return
  }
  showSyncNotice(message, 5000)
  sessionLargeFileNotified.add(key)
  // 重新赋值而非 push：settings 可能与 DEFAULT_SETTINGS 浅拷贝共享同一数组引用，原地 push 会污染默认值
  const next = [...shown, key]
  if (next.length > 200) next.shift()
  plugin.settings.largeFileNoticeShown = next
  void plugin.saveSettings()
}

/**
 * 获取临时分片目录路径
 */
export const getTempChunksDir = (plugin: FastSync, sessionId?: string) => {
  const base = normalizePath(`${getPluginDir(plugin)}/temp-chunks`)
  return sessionId ? normalizePath(`${base}/${sessionId}`) : base
}

/**
 * 清理指定会话的临时目录
 */
export const clearTempChunksDir = async (plugin: FastSync, sessionId: string) => {
  const path = getTempChunksDir(plugin, sessionId)
  if (await plugin.app.vault.adapter.exists(path)) {
    await plugin.app.vault.adapter.rmdir(path, true)
  }
}

const shouldUseMemoryDownload = (size: number) => Platform.isMobile && size <= MAX_DOWNLOAD_BUFFER_BYTES

const createDownloadStorage = (plugin: FastSync, sessionId: string, size: number): Pick<FileDownloadSession, "chunks" | "downloadedChunks" | "tempDir"> => {
  if (shouldUseMemoryDownload(size)) {
    return { chunks: new Map<number, ArrayBuffer>() }
  }
  return {
    downloadedChunks: new Set<number>(),
    tempDir: getTempChunksDir(plugin, sessionId),
  }
}

const getCompletedDownloadChunks = (session: FileDownloadSession) => {
  return session.tempDir ? session.downloadedChunks?.size || 0 : session.chunks?.size || 0
}

const getSessionMemoryBytes = (session: FileDownloadSession) => {
  if (session.tempDir) return 0
  return Array.from(session.chunks?.values() || []).reduce((sum, c) => sum + c.byteLength, 0)
}

const releaseSessionMemory = (session: FileDownloadSession) => {
  const sessionSize = getSessionMemoryBytes(session)
  if (sessionSize > 0) {
    currentDownloadBufferBytes = Math.max(0, currentDownloadBufferBytes - sessionSize)
  }
}

const formatDownloadError = (e: unknown) => {
  return e instanceof Error ? e.message : String(e)
}

// failed=true 表示本次会话是因下载/写盘失败而清理，需计入 fileSyncTasks.failed，
// 与 completed（驱动完成判定/翻页 ACK，语义不变）区分开，避免失败被状态栏当作成功展示
// failed=true means this session is being cleaned up due to a download/write failure and
// should count toward fileSyncTasks.failed, kept separate from completed (which still drives
// completion detection / page ACK unchanged), so failures aren't surfaced as success in the status bar
const cleanupFileDownloadSession = async (plugin: FastSync, session: FileDownloadSession, failed = false) => {
  releaseSessionMemory(session)
  releaseDownloadOwner(plugin, session)
  plugin.fileDownloadSessions.delete(session.sessionId)
  // 清理临时目录失败不能中断记账：否则会话已移除，但失败计数、页完成与名额释放都会丢失
  // A temp-dir cleanup failure must not abort bookkeeping; otherwise the session is gone but
  // the failure count, page completion and slot release are all lost
  if (session.tempDir) {
    try {
      await clearTempChunksDir(plugin, session.sessionId)
    } catch (e) {
      dumpError(`Temp chunk cleanup failed for session ${session.sessionId}`, e)
    }
  }
  if (failed) plugin.fileSyncTasks.failed++
  plugin.recordSyncCompleted('file', session.pageIndex)
}

const failFileDownloadSession = async (plugin: FastSync, session: FileDownloadSession, message: string, releaseSlot = true) => {
  dumpError(`File download failed: ${session.path} (${session.sessionId}) - ${message}`)
  const completedCount = getCompletedDownloadChunks(session)
  SyncLogManager.getInstance().addOrUpdateLog({
    id: session.sessionId,
    type: 'receive',
    action: 'FileDownload',
    path: session.path,
    status: 'error',
    progress: session.totalChunks === 0 ? 0 : Math.floor((completedCount / session.totalChunks) * 100),
    message
  });
  notifySyncFailureOnce(plugin, session.path, message);
  await cleanupFileDownloadSession(plugin, session, true)
  if (releaseSlot) {
    plugin.concurrencyLimiter.releaseSlot(session.initialSlotKey || `download_${session.path}`)
  }
}

// 下载会话看门狗：服务端下载会话会过期（download-session-timeout），分片不再到达时客户端会话
// 会永久占住并发名额，并让 checkSyncCompletion 的 fileDownloadSessions.size === 0 永远不成立。
// 超过闲置期仍无响应/分片的会话按失败处理，释放名额并归账所属页；下一轮同步会重新下载。
// Download watchdog: when the server-side download session expires and chunks stop arriving, the
// client session would hold its concurrency slot forever and keep checkSyncCompletion from ever
// finishing. Fail sessions idle past the limit, releasing the slot and page; the next round retries.
export const DOWNLOAD_SESSION_IDLE_MS = 120000
let lastDownloadSweepAt = 0
export const sweepStalledDownloadSessions = async (plugin: FastSync, idleMs = DOWNLOAD_SESSION_IDLE_MS, now = Date.now()) => {
  if (now - lastDownloadSweepAt < 10000) return 0
  lastDownloadSweepAt = now
  const stalled: Array<[string, FileDownloadSession]> = []
  for (const [key, session] of plugin.fileDownloadSessions) {
    if (!session.isCompleting && session.lastActivityAt !== undefined && now - session.lastActivityAt > idleMs) stalled.push([key, session])
  }
  for (const [key, session] of stalled) {
    plugin.fileDownloadSessions.delete(key)
    // 临时会话 sessionId 为空：用其自身临时目录名清理，绝不能以空 id 删除整个 temp-chunks 目录
    // Temp sessions have an empty sessionId: clean up by their own temp dir name, never the whole temp-chunks base
    const sessionId = session.sessionId || session.tempDir?.split("/").pop() || key
    await failFileDownloadSession(plugin, { ...session, sessionId }, `No download data received for ${Math.round(idleMs / 1000)}s`)
  }
  return stalled.length
}

const storeMemoryChunk = (session: FileDownloadSession, chunkIndex: number, chunkData: ArrayBuffer) => {
  if (!session.chunks) session.chunks = new Map<number, ArrayBuffer>()
  const existingChunk = session.chunks.get(chunkIndex)
  session.chunks.set(chunkIndex, chunkData)
  if (existingChunk) {
    currentDownloadBufferBytes = Math.max(0, currentDownloadBufferBytes - existingChunk.byteLength + chunkData.byteLength)
    return false
  }
  currentDownloadBufferBytes += chunkData.byteLength
  return true
}

const fallbackFileDownloadSessionToMemory = async (plugin: FastSync, session: FileDownloadSession, chunkIndex: number, chunkData: ArrayBuffer) => {
  const oldTempDir = session.tempDir
  const downloadedChunks = Array.from(session.downloadedChunks || [])
  session.chunks = new Map<number, ArrayBuffer>()

  if (oldTempDir) {
    for (const index of downloadedChunks) {
      const chunkPath = normalizePath(`${oldTempDir}/${index}.bin`)
      if (await plugin.app.vault.adapter.exists(chunkPath)) {
        const chunk = await plugin.app.vault.adapter.readBinary(chunkPath)
        storeMemoryChunk(session, index, chunk)
      }
    }
  }

  const wasNewChunk = storeMemoryChunk(session, chunkIndex, chunkData)
  session.tempDir = undefined
  session.downloadedChunks = undefined
  if (oldTempDir) await clearTempChunksDir(plugin, session.sessionId)
  return wasNewChunk
}

/**
 * 清理所有残留的临时目录
 */
export const clearAllTempChunks = async (plugin: FastSync) => {
  const adapter = plugin.app.vault.adapter
  const path = getTempChunksDir(plugin)

  const removeEntries = async (dirPath: string) => {
    if (typeof adapter.list !== "function") return
    try {
      const entries = await adapter.list(dirPath)
      for (const file of entries.files || []) {
        try {
          await adapter.remove(file)
        } catch (err) {
          dumpError(`Failed to remove temp chunk file: ${file}`, err)
        }
      }
      for (const folder of entries.folders || []) {
        await removeEntries(folder)
        try {
          await adapter.rmdir(folder, true)
        } catch (err) {
          dumpError(`Failed to remove temp chunk folder: ${folder}`, err)
        }
      }
    } catch (err) {
      dumpError(`Failed to list temp chunk dir: ${dirPath}`, err)
    }
  }

  try {
    if (await adapter.exists(path)) {
      dump(`Cleaning all temp chunks: ${path}`)
      try {
        await adapter.rmdir(path, true)
      } catch (e) {
        dumpError(`Failed to remove temp chunks dir: ${path}`, e)
        await removeEntries(path)
      }
    }
  } catch (e) {
    dumpError(`Failed to clean temp chunks: ${path}`, e)
  }

  // 确保基础目录在清理后立即存在 (Ensure base dir exists immediately after cleanup)
  try {
    if (!(await adapter.exists(path))) {
      await adapter.mkdir(path)
    }
  } catch (e) {
    dumpError(`Failed to ensure temp chunks dir exists: ${path}`, e)
  }
}

export const clearUploadQueue = () => {
  for (const timer of uploadAckTimers.values()) window.clearTimeout(timer)
  for (const state of activeUploadsMap.values()) state.cancelled = true
  uploadAckTimers.clear()
  uploadContexts.clear()
  uploadRetries.clear()
  activeUploadsMap.clear()
  sessionIdToPathMap.clear()
  pathToSessionIdMap.clear()
}

/**
 * 中止所有进行中的文件操作 (插件卸载时调用)
 */
export const abortAllFileOperations = () => {
  isPluginUnloading = true;
  clearUploadQueue();
  for (const upload of activeUploadsMap.values()) {
    upload.cancelled = true;
  }
  dump("All file operations aborted.");
}

/**
 * 重置文件操作状态 (插件加载时调用)
 */
export const resetFileOperations = () => {
  isPluginUnloading = false;
}

export const BINARY_PREFIX_FILE_SYNC = "00"

/**
 * 文件（非笔记）修改事件处理
 */
export const fileModify = async function (file: TAbstractFile, plugin: FastSync, eventEnter: boolean = false, forceCheck = false) {
  if (plugin.settings.syncEnabled == false || plugin.settings.readonlySyncEnabled) return
  if (!(file instanceof TFile)) return
  if (file.path.endsWith(".md")) return
  if (eventEnter && plugin.isIgnoredFile(file.path)) return
  if (isPathExcluded(file.path, plugin)) return
  // 上次下载写盘被打断，本地文件可能残缺：不上传，等重新下载覆盖
  // The last download write was interrupted and the local file may be truncated: don't upload it
  if (hasPendingDownloadCommit(plugin, file.path)) {
    dump(`Skip file modify: previous download write was interrupted: ${file.path}`)
    return
  }

  if (isLargeBinarySyncRisk(file.stat.size, plugin)) {
    dump(`Skip file modify for large attachment (${describeBinarySyncLimit(plugin)} limit): ${file.path}`, file.stat.size)
    notifyLargeFileSkipped(plugin, file.path, file.stat.size, `Fast Note Sync skipped large file: ${file.path}`)
    return
  }

  await plugin.lockManager.withLock(file.path, async () => {
    plugin.addIgnoredFile(file.path)
    try {
      const baseHash = plugin.fileHashManager.getPathHash(file.path)
      const lastSyncMtime = plugin.lastSyncMtime.get(file.path)

      // --- 优化：先尝试从缓存获取有效哈希 ---
      let contentHash = plugin.fileHashManager.getValidHash(file.path, file.stat.mtime, file.stat.size);

      if (contentHash !== null) {
        if (!forceCheck && contentHash === baseHash && (lastSyncMtime !== undefined && lastSyncMtime === file.stat.mtime)) {
          dump(`File modify intercepted (cache match): ${file.path}`)
          return
        }
      } else {
        contentHash = await hashFileAsync(plugin.app, file.path);
        logMemorySnapshot(`after modify hash ${file.path}`)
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
      }
      // 将 hash 暂存到 pending map，等待服务端 FileUploadAck 后再写入 hashManager
      // Temporarily store hash in pending map, update hashManager only after server FileUploadAck
      // 新建操作覆盖删除意图，清除 pending 防止晚到的 Ack 错误删除新文件 hash
      // New upload supersedes delete intent; clear pending to prevent stale Ack from removing new hash
      plugin.pendingFileDeleteAcks.delete(file.path)
      plugin.pendingUploadHashes.set(file.path, contentHash)
      plugin.localStorageManager.savePending('pendingUploadHashes', plugin.pendingUploadHashes)
      if (!await plugin.concurrencyLimiter.waitForSlot(file.path)) return
      uploadContexts.set(file.path, plugin.syncState.activeSyncContext)
      armUploadAckTimeout(file.path, plugin)
      void plugin.websocket.SendMessage("FileUploadCheck", data)
      dump(`File modify check sent`, data.path, data.contentHash)
    } finally {
      plugin.removeIgnoredFile(file.path)
    }
  }, { maxRetries: 5, retryInterval: 50 });
}

/**
 * 文件删除事件处理
 */
export const fileDelete = async function (file: TAbstractFile, plugin: FastSync, eventEnter: boolean = false) {
  if (plugin.settings.syncEnabled == false || plugin.settings.readonlySyncEnabled) return
  if (!(file instanceof TFile)) return
  if (file.path.endsWith(".md")) return
  if (eventEnter && plugin.isIgnoredFile(file.path)) return
  if (isPathExcluded(file.path, plugin)) return


  // --- 新增：删除拦截 ---
  if (plugin.lastSyncPathDeleted.has(file.path)) {
    dump(`File delete intercepted: ${file.path}`)
    return
  }
  // 用户删掉了一个上次没写完的文件：删除照常同步，标记不再需要
  // The user deleted a file whose last download write was interrupted: sync the delete, drop the marker
  clearDownloadCommit(plugin, file.path)

  await plugin.lockManager.withLock(file.path, async () => {
    // 如果该文件正在上传或在队列中，则标记为取消，且不再发送服务端删除消息
    if (activeUploadsMap.has(file.path)) {
      cancelActiveUpload(file.path, plugin)
      dump(`Upload cancelled due to file deletion: ${file.path}`);
      // 仅清理本地状态
      plugin.fileHashManager.removeFileHash(file.path)
      plugin.pendingUploadHashes.delete(file.path)
      plugin.localStorageManager.savePending('pendingUploadHashes', plugin.pendingUploadHashes)
      return
    }

    // 清理可能存在的待确认上传记录，避免 pending map 内存泄漏
    // Clean up any pending upload record to avoid pending map memory leak
    plugin.pendingUploadHashes.delete(file.path)
    plugin.localStorageManager.savePending('pendingUploadHashes', plugin.pendingUploadHashes)

    plugin.addIgnoredFile(file.path)
    try {
      const data = {
        vault: plugin.settings.vault,
        path: file.path,
        pathHash: hashContent(file.path),
      }
      if (!await plugin.concurrencyLimiter.waitForSlot(file.path)) return
      void plugin.websocket.SendMessage("FileDelete", data, undefined, () => {
        // 消息真正写入 TCP 缓冲区后加入 pending set，等待 FileDeleteAck 再删 hash
        // Add to pending set only after message is actually buffered; remove hash only on FileDeleteAck
        plugin.pendingFileDeleteAcks.add(file.path)
      })
      dump(`File delete send`, file.path)
    } finally {
      plugin.removeIgnoredFile(file.path)
    }
  }, { maxRetries: 3, retryInterval: 50 });
}

/**
 * 按路径字符串发送文件删除消息（用于无法获取 TFile 对象的场景，如 rename 后旧路径已不存在）
 * Send file delete message by path string (for scenarios where TFile object is unavailable, e.g., old path after rename)
 */
export const fileDeleteByPath = async function (filePath: string, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false || plugin.settings.readonlySyncEnabled) return
  if (filePath.endsWith(".md")) return
  if (isPathExcluded(filePath, plugin)) return

  if (plugin.lastSyncPathDeleted.has(filePath)) return

  await plugin.lockManager.withLock(filePath, async () => {
    // 如果该文件正在上传或在队列中，则标记为取消，且不再发送服务端删除消息
    // If the file is being uploaded or in the queue, cancel and skip server delete
    if (activeUploadsMap.has(filePath)) {
      cancelActiveUpload(filePath, plugin)
      plugin.fileHashManager.removeFileHash(filePath)
      plugin.pendingUploadHashes.delete(filePath)
      plugin.localStorageManager.savePending('pendingUploadHashes', plugin.pendingUploadHashes)
      return
    }

    // 清理可能存在的待确认上传记录，避免 pending map 内存泄漏
    // Clean up any pending upload record to avoid pending map memory leak
    plugin.pendingUploadHashes.delete(filePath)
    plugin.localStorageManager.savePending('pendingUploadHashes', plugin.pendingUploadHashes)

    plugin.addIgnoredFile(filePath)
    try {
      if (!await plugin.concurrencyLimiter.waitForSlot(filePath)) return
      void plugin.websocket.SendMessage("FileDelete", {
        vault: plugin.settings.vault,
        path: filePath,
        pathHash: hashContent(filePath),
      }, undefined, () => {
        // 消息真正写入 TCP 缓冲区后加入 pending set，等待 FileDeleteAck 再删 hash
        // Add to pending set only after message is actually buffered; remove hash only on FileDeleteAck
        plugin.pendingFileDeleteAcks.add(filePath)
      })
      dump(`File delete by path send`, filePath)
    } finally {
      plugin.removeIgnoredFile(filePath)
    }
  }, { maxRetries: 3, retryInterval: 50 });
}

/**
 * 文件重命名事件处理
 */
export const fileRename = async function (file: TAbstractFile, oldfile: string, plugin: FastSync, eventEnter: boolean = false) {
  if (plugin.settings.syncEnabled == false || plugin.settings.readonlySyncEnabled) return
  if (file.path.endsWith(".md")) return
  if (plugin.isIgnoredFile(file.path) && eventEnter) return
  const newExcluded = isPathExcluded(file.path, plugin)
  const oldExcluded = isPathExcluded(oldfile, plugin)

  // Cross-exclusion-boundary rename handling
  // 跨排除边界重命名处理
  if (newExcluded && !oldExcluded) {
    // Moving from normal folder to excluded folder: delete old path on server
    // 从正常文件夹移至排除文件夹：删除服务端旧路径，并清除旧中断标记
    clearDownloadCommit(plugin, oldfile)
    void fileDeleteByPath(oldfile, plugin)
    return
  }
  if (!newExcluded && oldExcluded) {
    // Moving from excluded folder to normal folder: create new file on server
    // 从排除文件夹移至正常文件夹：在服务端创建新文件
    void fileModify(file, plugin, true)
    return
  }
  if (newExcluded && oldExcluded) {
    // Both paths excluded: do nothing
    // 两个路径均被排除：不处理
    return
  }

  if (!(file instanceof TFile)) return

  // --- 新增：重命名拦截 ---
  if (plugin.lastSyncPathRenamed.has(file.path)) {
    dump(`File rename intercepted: ${file.path}`)
    return
  }

  await plugin.lockManager.withLock(file.path, async () => {
    plugin.addIgnoredFile(file.path)
    try {
      dump(`File rename`, oldfile, file.path)

      // 如果旧文件正在上传，则取消上传且不发送删除消息
      if (activeUploadsMap.has(oldfile)) {
        cancelActiveUpload(oldfile, plugin)
        // 重新上传
        void fileModify(file, plugin)
        dump(`Upload cancelled due to file rename: ${oldfile}`);
      } else {
        // 若旧路径有未完成下载写盘标记，迁移到新路径并跳过对残缺文件计算哈希
        // Move any pending download commit marker to the new path and skip hashing the truncated file
        const movedPendingCommit = moveDownloadCommit(plugin, oldfile, file.path)
        const { mtime, size } = file.stat
        // 基准哈希是上次同步的内容；本地若有未同步的修改，就不能和现在的时间、大小配对
        // The base hash is that of the last synced content; with unsynced local changes it must not be paired
        // with the current mtime and size
        const cachedHash = plugin.fileHashManager.getValidHash(oldfile, mtime, size)
        let contentHash: string | null = null
        let isCurrent = false
        if (movedPendingCommit) {
          contentHash = ""
        } else {
          contentHash = plugin.fileHashManager.getPathHash(oldfile)
          isCurrent = contentHash != null && contentHash === cachedHash
          if (contentHash == null) {
            // 尝试新路径哈希缓存 (Try new path cache)
            contentHash = plugin.fileHashManager.getValidHash(file.path, mtime, size);
            if (contentHash == null) {
              if (isLargeBinarySyncRisk(file.stat.size, plugin)) {
                dump(`Skip rename hash for large attachment (${describeBinarySyncLimit(plugin)} limit): ${file.path}`, file.stat.size)
                return
              }
              contentHash = await hashFileAsync(plugin.app, file.path)
            }
            isCurrent = true
          }
        }

        const data = {
          vault: plugin.settings.vault,
          oldPath: oldfile,
          oldPathHash: hashContent(oldfile),
          path: file.path,
          pathHash: hashContent(file.path),
        }
        // 将重命名推入待确认队列，等待服务端 FileRenameAck 后再更新 hashManager
        // Push rename to pending queue; hashManager will be updated after server FileRenameAck
        plugin.pendingFileRenames.push({ oldPath: oldfile, newPath: file.path, contentHash, mtime: isCurrent ? mtime : 0, size: isCurrent ? size : 0 })
        if (!await plugin.concurrencyLimiter.waitForSlot(file.path, true)) return
        void plugin.websocket.SendMessage("FileRename", data)
      }
    } finally {
      plugin.removeIgnoredFile(file.path)
    }
  }, { maxRetries: 5, retryInterval: 50 });
}


/**
 * 接收服务端文件上传指令 (FileUpload)
 */
export const receiveFileUpload = async function (data: FileUploadMessage, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return

  if (plugin.settings.readonlySyncEnabled) {
    dump(`Read-only mode: Intercepted file upload request for ${data.path}`)
    plugin.recordSyncCompleted('file', data.pageIndex)
    return
  }
  if (isPathExcluded(data.path, plugin)) {
    plugin.recordSyncCompleted('file', data.pageIndex)
    return
  }
  dump(`Receive file need upload (queued): `, data.path, data.sessionId)
  const previousSession = pathToSessionIdMap.get(data.path)
  if (previousSession) sessionIdToPathMap.delete(previousSession)
  sessionIdToPathMap.set(data.sessionId, data.path)
  pathToSessionIdMap.set(data.path, data.sessionId)

  const file = plugin.app.vault.getFileByPath(normalizePath(data.path))
  if (!file) {
    dump(`File not found for upload: ${data.path} `)
    plugin.recordSyncCompleted('file', data.pageIndex)
    return
  }
  if (isLargeBinarySyncRisk(file.stat.size, plugin)) {
    dump(`Skip file upload for large attachment (${describeBinarySyncLimit(plugin)} limit): ${data.path}`, file.stat.size)
    notifyLargeFileSkipped(plugin, data.path, file.stat.size, `Fast Note Sync skipped large file upload: ${data.path}`)
    plugin.recordSyncCompleted('file', data.pageIndex)
    return
  }

  // NeedPush(FileUpload) 驱动的上传-回执往返：FileUploadAck 本身不带 pageIndex，按 path 记下所属页
  // 供 Ack 到达时查表归账（见 sync_state.ts pendingFilePushPageIndex 注释）
  // NeedPush(FileUpload)-driven upload/ack round trip: FileUploadAck carries no pageIndex; record
  // the owning page by path for the Ack to look up on arrival (see sync_state.ts
  // pendingFilePushPageIndex comment)
  if (data.pageIndex !== undefined) {
    plugin.syncState.pendingFilePushPageIndex.set(data.path, data.pageIndex)
  }

  const chunkSize = data.chunkSize || 1024 * 1024
  const actualTotalChunks = file.stat.size === 0 ? 1 : Math.ceil(file.stat.size / chunkSize)

  // 始终在进入并发队列前就累加待上传分片总数，以精确驱动进度条
  plugin.totalChunksToUpload += actualTotalChunks

  const runUpload = async () => {
    // 标记该路径进入活跃上传状态
    if (!await plugin.concurrencyLimiter.waitForSlot(data.path, false, 10)) return;
    const vaultName = plugin.app.vault.getName()
    const checkpointKey = `fns-${vaultName}-uploadSession-${data.pathHash}`
    const previousTimer = uploadAckTimers.get(data.path)
    if (previousTimer !== undefined) window.clearTimeout(previousTimer)
    uploadAckTimers.delete(data.path)
    const uploadState = { cancelled: false, checkpointKey };
    activeUploadsMap.set(data.path, uploadState);
    uploadContexts.set(data.path, plugin.syncState.activeSyncContext);

    // 断点续传 checkpoint key，提升到 try 外以便 catch 块中也能清除
    // Resume checkpoint key hoisted outside try so the catch block can also remove it
    try {
      // 延迟到任务排到时才读取文件内容, 减少内存积压
      let content: ArrayBuffer | null = null;
      try {
        logMemorySnapshot(`before upload read ${data.path}`)
        content = await plugin.app.vault.readBinary(file)
      } catch (e) {
        dump(`Failed to read file for upload: ${data.path}`, e)
      }
      if (!content) {
        clearUploadTracking(data.path)
        plugin.fileSyncTasks.failed++
        plugin.totalChunksToUpload -= actualTotalChunks
        plugin.concurrencyLimiter.releaseSlot(data.path)
        plugin.recordSyncCompleted('file', data.pageIndex)
        return;
      }

      const contentHash = await hashFileAsync(plugin.app, file.path)
      logMemorySnapshot(`after upload hash ${data.path}`)
      // 将 hash 暂存到 pending map，等待服务端 FileUploadAck 后再写入 hashManager
      // Temporarily store hash in pending map, update hashManager only after server FileUploadAck
      plugin.pendingUploadHashes.set(data.path, contentHash)
      plugin.localStorageManager.savePending('pendingUploadHashes', plugin.pendingUploadHashes)
      // 记录当前文件的 mtime/size 到缓存，以便后续利用
      plugin.fileHashManager.setFileHash(data.path, contentHash, file.stat.mtime, file.stat.size)

      // 使用外层计算好的 actualTotalChunks

      // 断点续传：从 localStorage 读取上次中断的 checkpoint
      // Resume upload: read checkpoint from localStorage for the last interrupted upload
      let startChunkIndex = 0
      try {
        const cpRaw = plugin.app.loadLocalStorage(checkpointKey) as string | undefined;
        if (cpRaw) {
          const cp = JSON.parse(cpRaw) as { sessionId?: string; lastChunkIndex?: number; contentHash?: string }
          if (cp.sessionId === data.sessionId &&
            cp.contentHash === contentHash &&
            typeof cp.lastChunkIndex === 'number' &&
            cp.lastChunkIndex >= 0 &&
            cp.lastChunkIndex < actualTotalChunks - 1) {
            startChunkIndex = cp.lastChunkIndex + 1
            dump(`Resume upload from chunk ${startChunkIndex}/${actualTotalChunks}: ${data.path}`)
          }
        }
      } catch (e) {
        dump(`Failed to read upload checkpoint for ${data.path}`, e)
      }

      // 如从断点恢复，则同步累加已上传计数以对齐进度
      if (startChunkIndex > 0) {
        plugin.uploadedChunksCount += startChunkIndex
      }

      // 打印上传信息表格
      dump([
        {
          操作: "文件上传",
          路径: data.path,
          文件大小: `${(content.byteLength / 1024 / 1024).toFixed(2)} MB`,
          分片大小: `${(chunkSize / 1024).toFixed(0)} KB`,
          分片数量: actualTotalChunks,
          SessionID: data.sessionId.substring(0, 8) + "...",
        },
      ])

      const sleepTime = Platform.isMobile ? 10 : 2;

      for (let i = startChunkIndex; i < actualTotalChunks; i++) {
        const start = i * chunkSize
        const end = Math.min(start + chunkSize, content.byteLength)
        const length = end - start;

        // 使用 Uint8Array 视图代替 slice 拷贝，减少内存翻倍
        const chunk = new Uint8Array(content, start, length)

        const sessionIdBytes = new TextEncoder().encode(data.sessionId)
        const chunkIndexBytes = new Uint8Array(4)
        const view = new DataView(chunkIndexBytes.buffer)
        view.setUint32(0, i, false)

        const frame = new Uint8Array(36 + 4 + chunk.byteLength)
        frame.set(sessionIdBytes, 0)
        frame.set(chunkIndexBytes, 36)
        frame.set(chunk, 40)

        // 在 before 回调中检查是否已被取消,这样可以在数据真正进入 WebSocket 缓冲区之前拦截
        const sendResult = await plugin.websocket.SendBinary(
          frame,
          BINARY_PREFIX_FILE_SYNC,
          () => {
            // before: 检查是否已被取消(例如由于文件在上传过程中被删除)
            if (isPluginUnloading || uploadState.cancelled) {
              dump(`Upload aborted for ${data.path} (cancelled before send)`);
              return true; // 返回 true 表示应该取消发送
            }
            return false;
          },
          () => {
            // after: 发送成功后更新计数和日志
            plugin.uploadedChunksCount++
            const currentProgress = Math.floor(((i + 1) / actualTotalChunks) * 100);
            const isLastChunk = (i + 1) === actualTotalChunks;

            // 更新断点续传 checkpoint（发送成功后，非最后一块）
            // Update resume checkpoint after successful send (not the last chunk)
            if (!isLastChunk) {
              try {
                plugin.app.saveLocalStorage(checkpointKey, JSON.stringify({
                  sessionId: data.sessionId,
                  lastChunkIndex: i,
                  contentHash: contentHash,
                  timestamp: Date.now(),
                }))
              } catch (e) {
                dump(`Failed to save upload checkpoint for ${data.path}`, e)
              }
            }

            // 更新日志进度
            SyncLogManager.getInstance().addOrUpdateLog({
              id: data.sessionId,
              type: 'send',
              action: 'FileUpload',
              path: data.path,
              status: isLastChunk ? 'success' : 'pending',
              progress: currentProgress
            });
          }
        )

        // 连接不可用：分片未真正发出，立即中断循环，保留断点续传 checkpoint（不清除、不标记完成任务数），
        // 等重连后由后续同步轮次从 checkpoint 处续传，避免"分片假成功"（空转跑完循环但数据未真正传完）
        // Connection unavailable: the chunk was never actually sent. Break immediately and keep the
        // resume checkpoint intact (don't clear it, don't bump the completed counter) so the next
        // sync round can resume from the checkpoint after reconnect.
        if (sendResult === 'closed') {
          dump(`Upload interrupted for ${data.path} at chunk ${i}/${actualTotalChunks} (connection closed), will resume after reconnect`);
          SyncLogManager.getInstance().addOrUpdateLog({
            id: data.sessionId,
            type: 'send',
            action: 'FileUpload',
            path: data.path,
            status: 'pending',
            message: '连接已断开，等待重连后续传'
          });
          plugin.concurrencyLimiter.releaseSlot(data.path);
          return;
        }

        // 如果被取消,立即退出循环并释放槽位
        if (uploadState.cancelled) {
          // Deletion/recovery settled the old task. A delayed send callback may
          // have written its checkpoint after cleanup; clear it unless a newer
          // session for this path now owns that checkpoint.
          const currentSessionId = pathToSessionIdMap.get(data.path)
          if (!currentSessionId || currentSessionId === data.sessionId) {
            try { plugin.app.saveLocalStorage(checkpointKey, null) } catch { /* ignore */ }
          }
          return; // The cancellation owner already released or replaced this slot.
        }
        if (sendResult === 'cancelled' || isPluginUnloading) {
          // 取消时清除 checkpoint，避免使用已失效的会话
          // Clear checkpoint on cancel to avoid stale session reuse
          try { plugin.app.saveLocalStorage(checkpointKey, null) } catch { /* ignore */ }
          plugin.concurrencyLimiter.releaseSlot(data.path)
          plugin.recordSyncCompleted('file', data.pageIndex)
          return;
        }

        // 让出主线程，手机端给更多呼吸时间
        await sleep(sleepTime)
      }

      // 手动置空辅助 GC
      content = null;
      if (!uploadState.cancelled && sessionIdToPathMap.has(data.sessionId)) armUploadAckTimeout(data.path, plugin);

      // 上传完成后，如果开启了附件云预览 - 上传后删除，则删除本地附件
      if (plugin.settings.cloudPreviewEnabled && plugin.settings.cloudPreviewAutoDeleteLocal) {
        const ext = file.path.substring(file.path.lastIndexOf(".")).toLowerCase();
        const isRestricted = FileCloudPreview.isRestrictedType(ext);

        // 如果开启了类型限制，则仅删除受限类型 (图片/音频/视频/PDF)
        // 如果未开启类型限制，则全部删除
        if (plugin.settings.cloudPreviewTypeRestricted && !isRestricted) {
          return;
        }

        void (async () => {
          await sleep(2000);
          if (isPluginUnloading) return;
          try {
            const apiService = new HttpApiService(plugin);
            const serverInfo = await apiService.getFileInfo(file.path);

            if (serverInfo) {
              // 核对 path、size、mtime 是否一致
              if (serverInfo.path === file.path &&
                serverInfo.size === file.stat.size &&
                serverInfo.mtime === file.stat.mtime) {
                dump(`Cloud Preview: Auto delete verified file: ${file.path}`);
                plugin.addIgnoredFile(file.path);
                try {
                  await vaultDelete(plugin.app.vault, file);
                  plugin.fileHashManager.removeFileHash(file.path);
                } finally {
                  plugin.removeIgnoredFile(file.path);
                }
              } else {
                dump(`Cloud Preview: Auto delete skip, info mismatch for ${file.path}`, { server: serverInfo, local: file.stat });
              }
            }
          } catch (e) {
            dump(`Cloud Preview: Auto delete failed to fetch info for ${file.path}`, e);
          }
        })();
      }
    } catch (e) {
      dump(`Upload process error for ${data.path}`, e);
      // 异常退出时清除 checkpoint，避免下次用无效的 sessionId 继续
      try { plugin.app.saveLocalStorage(checkpointKey, null) } catch { /* ignore */ }
      clearUploadTracking(data.path)
      plugin.fileSyncTasks.failed++
      plugin.totalChunksToUpload -= actualTotalChunks
      plugin.concurrencyLimiter.releaseSlot(data.path);
      plugin.recordSyncCompleted('file', data.pageIndex)
    } finally {
      // 任务结束（完成或取消/失败），移除活跃标记
      // Keep the session mapping until ACK/error, which arrives after the send loop.
      if (activeUploadsMap.get(data.path) === uploadState) activeUploadsMap.delete(data.path);
    }
  }

  // 任务立即执行，受外部 ConcurrencyLimiter 控制
  void runUpload()
}

/**
 * Notes (.md) travel on the note channel, and the outbound attachment handlers already skip them
 * (fileModify, fileDelete, fileDeleteByPath, fileRename). Inbound attachment messages must skip
 * them as well: the server can hold an attachment record whose path equals a note's path, and
 * applying its delete, rename, update or mtime message here deleted, overwrote or renamed the note
 * on every device. Returns true when the message was skipped and its page has been accounted for.
 *
 * 笔记 (.md) 走笔记通道，发送端的附件处理已跳过 .md；接收端的附件消息同样须跳过 .md，
 * 否则服务端一条与笔记同路径的附件记录（删除、改名、更新、mtime）会在所有设备上删除、覆盖或改名该笔记。
 */
const skipNotePathAttachmentMessage = (plugin: FastSync, action: string, paths: string[], pageIndex?: number): boolean => {
  const notePath = paths.find(path => normalizePath(path).endsWith(".md"))
  if (notePath === undefined) return false
  dump(`Skip attachment ${action} for a note path: ${notePath}`)
  SyncLogManager.getInstance().addLog(
    "receive", `${action}NotePathSkipped`,
    "Attachment message for a note (.md) path ignored; notes are synced on the note channel.",
    "error", notePath,
  )
  plugin.recordSyncCompleted('file', pageIndex)
  return true
}

/**
 * 接收服务端文件更新通知 (FileSyncUpdate)
 */
export const receiveFileSyncUpdate = async function (data: ReceiveFileSyncUpdateMessage, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return

  // 服务端推送说明该路径已有新内容，清除可能残留的 deleteAck pending 防止 Ack 删除新 hash
  // Server push means path has new content; clear stale deleteAck pending to protect newly-written hash
  plugin.pendingFileDeleteAcks.delete(data.path)
  if (isPathExcluded(data.path, plugin)) {
    plugin.recordSyncCompleted('file', data.pageIndex);
    return
  }
  if (skipNotePathAttachmentMessage(plugin, "FileUpdate", [data.path], data.pageIndex)) return
  if (isLargeBinarySyncRisk(data.size, plugin)) {
    dump(`Skip file download for large attachment (${describeBinarySyncLimit(plugin)} limit): ${data.path}`, data.size)
    notifyLargeFileSkipped(plugin, data.path, data.size, `Fast Note Sync skipped large file download: ${data.path}`)
    plugin.recordSyncCompleted('file', data.pageIndex);
    return
  }

  // 按需预览从首次同步起生效，不能依赖首次同步已经成功完成。
  if (plugin.settings.cloudPreviewEnabled) {
    if (plugin.settings.cloudPreviewTypeRestricted) {
      // 开启了类型限制：仅跳过受限类型 (图片、视频、音频、PDF)
      const ext = data.path.substring(data.path.lastIndexOf(".")).toLowerCase();
      if (FileCloudPreview.isRestrictedType(ext)) {
        dump(`Cloud Preview: Skipping restricted file download: ${data.path}`);
        plugin.recordSyncCompleted('file', data.pageIndex);
        return;
      }
    } else {
      // 未开启类型限制：由于启用了云预览，跳过所有附件下载
      dump(`Cloud Preview: Skipping all file downloads: ${data.path}`);
      plugin.recordSyncCompleted('file', data.pageIndex);
      return;
    }
  }

  // 等待并发槽位，防止大量并发下载导致内存耗尽
  const slotKey = `download_${data.path}`
  if (!await plugin.concurrencyLimiter.waitForSlot(slotKey, false, -10)) return;

  try {
    // 等待并发槽位时用户可能开启云预览，旧排队任务也必须遵守当前设置。
    if (plugin.settings.cloudPreviewEnabled && (!plugin.settings.cloudPreviewTypeRestricted ||
      FileCloudPreview.isRestrictedType(data.path.substring(data.path.lastIndexOf(".")).toLowerCase()))) {
      plugin.concurrencyLimiter.releaseSlot(slotKey);
      plugin.recordSyncCompleted('file', data.pageIndex);
      return;
    }
    // 下载内存缓冲控制：如果当前内存中待写盘的分块过多，由于下载是异步触发的，此处等待
    while (currentDownloadBufferBytes > MAX_DOWNLOAD_BUFFER_BYTES) {
      await sleep(200);
    }

    dump(`Receive file sync update(download): `, data.path)
    const tempKey = `temp_${data.path}`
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
      ...createDownloadStorage(plugin, `init_${data.pathHash}`, data.size),
    }
    plugin.fileDownloadSessions.set(tempKey, tempSession)

    const requestData = {
      vault: plugin.settings.vault,
      path: data.path,
      pathHash: data.pathHash,
    }
    void plugin.websocket.SendMessage("FileChunkDownload", requestData)
    plugin.totalFilesToDownload++
    // lastFileSyncTime advances when the download commits, so a failed download stays eligible.
  } catch (e) {
    plugin.concurrencyLimiter.releaseSlot(slotKey)
    throw e;
  }
}

// 编码变体删除前的服务端规范路径查询超时时间（毫秒） / Timeout (ms) for canonical path lookup before a variant delete
const VARIANT_DELETE_LOOKUP_TIMEOUT_MS = 5000

/**
 * 服务端可能同时存有同一文件名的 NFC 与 NFD 两条记录（例如 macOS/iOS 上传过 NFD 路径）。本地路径统一是 NFC，
 * 删除其中 NFD 那条时，消息路径会被规范化到本地这一个文件上，把仍在服务端存在的 NFC 版本的本地文件删掉。
 * 删除消息的路径不是规范形式时，先查服务端是否还有规范路径的记录：还有就保留本地文件。
 * The server may hold both an NFC and an NFD record for the same name (e.g. an NFD path uploaded from
 * macOS/iOS). Local paths are always NFC, so deleting the NFD record normalizes onto the one local file and
 * removes the local copy of the NFC record that still exists. When the delete path is not in canonical form,
 * ask the server whether the canonical path still has a record; if so, keep the file.
 */
const keepFileForVariantDelete = async (plugin: FastSync, rawPath: string, normalizedPath: string): Promise<boolean> => {
  if (rawPath === normalizedPath || rawPath.normalize("NFC") === rawPath) return false
  const controller = typeof AbortController !== "undefined" ? new AbortController() : undefined
  const timeoutId = controller
    ? window.setTimeout(() => controller.abort(), VARIANT_DELETE_LOOKUP_TIMEOUT_MS)
    : undefined
  try {
    const info = await new HttpApiService(plugin).getFileInfo(normalizedPath, controller?.signal)
    if (!info || !info.path || info.isRecycle) return false
    SyncLogManager.getInstance().addLog('receive', 'FileDeleteVariantSkipped', 'Remote delete was for a differently encoded duplicate (NFD/NFC); the canonical file still exists on the server, so the local file is kept', 'success', normalizedPath)
    return true
  } catch (e) {
    // 查不到（记录不存在或请求失败）就按原来的方式删除，否则别处删掉的文件会被重新上传
    // If the lookup fails (no record, or the request failed), delete as before; otherwise files deleted elsewhere would be re-uploaded
    dump(`Canonical record not found before variant delete, deleting as before: ${normalizedPath}`, e)
    return false
  } finally {
    if (timeoutId !== undefined) window.clearTimeout(timeoutId)
  }
}

/**
 * 接收服务端文件删除通知
 */
export const receiveFileSyncDelete = async function (data: ReceivePathMessage, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return

  if (isPathExcluded(data.path, plugin)) {
    plugin.recordSyncCompleted('file', data.pageIndex);
    return
  }

  if (skipNotePathAttachmentMessage(plugin, "FileDelete", [data.path], data.pageIndex)) return

  // 云预览仅阻止附件下载；服务端删除仍需同步删除本地副本，否则已删附件会残留在本地并在后续对账时被重新上传。
  // Cloud preview only avoids downloading attachments. A server deletion must still remove a
  // local copy; skipping it left deleted attachments on the device to be uploaded again.

  dump(`Receive file delete: `, data.path)
  const normalizedPath = normalizePath(data.path)

  // 删除路径为非规范编码变体且本地存在文件或未完成下载标记时，先在锁外查服务端规范路径是否仍存在：
  // 既避免持锁做网络请求阻塞同路径操作，也防止在确认跳过删除前误清 pendingDownloadCommits 保护标记。
  // When the delete path is a non-canonical encoding variant and a local file or pending download commit
  // exists, check the canonical path outside the lock first: avoids holding the path lock across network
  // I/O and prevents clearing pendingDownloadCommits before deciding to skip the delete.
  const hasLocalOrPending =
    plugin.app.vault.getFileByPath(normalizedPath) instanceof TFile ||
    hasPendingDownloadCommit(plugin, normalizedPath)
  if (hasLocalOrPending && await keepFileForVariantDelete(plugin, data.path, normalizedPath)) {
    // 推进同步游标，避免实时推送场景下下次增量同步重复拉取同一条 NFD 删除消息
    // Advance lastFileSyncTime so realtime pushes don't replay the same NFD delete on the next incremental sync
    if (data.lastTime && data.lastTime > Number(plugin.localStorageManager.getMetadata("lastFileSyncTime"))) {
      plugin.localStorageManager.setMetadata("lastFileSyncTime", data.lastTime)
    }
    plugin.recordSyncCompleted('file', data.pageIndex)
    return
  }

  let keptLocal: TFile | null = null
  await plugin.lockManager.withLock(normalizedPath, async () => {
    const file = plugin.app.vault.getFileByPath(normalizedPath)
    if (file instanceof TFile) {
      if (blockAliasedRemoteMutation(plugin, file, data.path, "FileDelete")) return
      // 本地有未同步的改动时不执行远端删除：保留本地并重新上传（#277）。只读端以服务端为准，照常删除；
      // 超大附件不读内容，统计信息与已同步记录不符即视为有改动
      // Unsynced local edits win over a remote delete: keep the file and upload it again (#277).
      // A read-only device still deletes; large attachments are not read, a stat mismatch counts as changed
      if (!plugin.settings.readonlySyncEnabled) {
        const baseHash = plugin.fileHashManager.getPathHash(normalizedPath)
        let changed = plugin.pendingUploadHashes.has(normalizedPath)
        if (!changed && baseHash !== null) {
          let localHash = plugin.fileHashManager.getValidHash(normalizedPath, file.stat.mtime, file.stat.size)
          if (localHash === null && !isLargeBinarySyncRisk(file.stat.size, plugin)) localHash = await hashFileAsync(plugin.app, normalizedPath)
          changed = localHash !== baseHash
        }
        // 无同步基线：服务端从未确认过这份内容，不能按远端删除处理。本连接内首次：保留并重新上传；
        // 已重传过：只保留（haierkeys/fast-note-sync-service#514 #391）
        // No sync baseline: the server never confirmed this content, so a remote delete must not remove
        // it. First time on this connection: keep and upload again; already re-uploaded: keep only
        if (!changed && baseHash === null) {
          if (!firstKeepWithoutBaseline(plugin, normalizedPath)) {
            SyncLogManager.getInstance().addLog('receive', 'FileDeleteConflict', `本地文件尚未同步且已重新上传，等待服务端确认，保留本地: ${normalizedPath}`, 'cancelled', data.path)
            return
          }
          changed = true
        }
        if (changed) {
          SyncLogManager.getInstance().addLog('receive', 'FileDeleteConflict', `本地存在未同步的改动，保留本地并重新上传: ${normalizedPath}`, 'cancelled', data.path)
          keptLocal = file
          return
        }
      }
      // 服务端已删除该路径，不必再为它重新下载
      // The server deleted this path; no need to download it again
      clearDownloadCommit(plugin, normalizedPath)
      plugin.addIgnoredFile(normalizedPath)
      // 记录待删除路径
      plugin.lastSyncPathDeleted.add(normalizedPath)
      try {
        await plugin.app.fileManager.trashFile(file)
        // 服务端推送删除,从哈希表中移除
        plugin.fileHashManager.removeFileHash(normalizedPath)
        plugin.lastSyncMtime.delete(normalizedPath)
        // 更新同步时间
        if (data.lastTime && data.lastTime > Number(plugin.localStorageManager.getMetadata("lastFileSyncTime"))) {
          plugin.localStorageManager.setMetadata("lastFileSyncTime", data.lastTime)
        }
      } finally {
        // 延时 500ms 清理
        window.setTimeout(() => {
          plugin.removeIgnoredFile(normalizedPath)
          plugin.lastSyncPathDeleted.delete(normalizedPath)
        }, 500);
      }
    } else {
      // 本地无文件但可能残留未完成下载标记，服务端已删除该路径时清理标记
      // No local file, but a pending download commit marker may remain; clear it since server deleted the path
      clearDownloadCommit(plugin, normalizedPath)
    }
  }, { maxRetries: 5, retryInterval: 100 }).catch(e => {
    dumpError(`[FastSync] Failed to receiveFileSyncDelete: ${normalizedPath}`, e);
    const message = e instanceof Error ? e.message : String(e);
    SyncLogManager.getInstance().addLog('receive', 'FileDelete', message, 'error', data.path);
    notifySyncFailureOnce(plugin, data.path, message);
    plugin.fileSyncTasks.failed++
  });

  plugin.recordSyncCompleted('file', data.pageIndex)
  if (keptLocal) void fileModify(keptLocal, plugin)
}

/**
 * 接收服务端文件元数据(mtime)更新通知
 */
export const receiveFileSyncMtime = async function (data: ReceiveMtimeMessage, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return
  const pendingPage = plugin.syncState.pendingFilePushPageIndex.get(data.path)
  const completionPage = pendingPage ?? data.pageIndex
  clearUploadTracking(data.path)
  uploadContexts.delete(data.path)
  uploadRetries.delete(data.path)
  plugin.syncState.pendingFilePushPageIndex.delete(data.path)
  plugin.concurrencyLimiter.releaseSlot(data.path)

  if (isPathExcluded(data.path, plugin)) {
    plugin.recordSyncCompleted('file', completionPage);
    return
  }

  if (skipNotePathAttachmentMessage(plugin, "FileMtime", [data.path], completionPage)) return

  // 云预览不跳过 mtime 更新：该处理器仅操作本地已存在的文件，跳过会导致本地时间戳陈旧并在每轮同步中被反复校验。
  // Cloud preview does not skip mtime updates: the handler only touches files that already
  // exist locally, and skipping left their mtime stale so every round re-checked them.

  dump(`Receive file sync mtime: `, data.path, data.mtime)
  const normalizedPath = normalizePath(data.path)

  await plugin.lockManager.withLock(normalizedPath, async () => {
    const file = plugin.app.vault.getFileByPath(normalizedPath)
    if (file) {
      // 手机端改 mtime 只能整份重写；≥5 MiB 时 Obsidian 会先清空文件再分段追加，中途被杀会留下残缺文件，
      // 还会白白写入整个文件。只记录同步状态，不重写。
      // On mobile, setting mtime means rewriting the whole file; for >= 5 MiB Obsidian truncates first and
      // then appends, so being killed mid-way leaves a truncated file, and the full file is written for
      // nothing. Only record the sync state instead of rewriting.
      if (isLargeBinarySyncRisk(file.stat.size, plugin) || (Platform.isMobile && file.stat.size >= STREAM_COMMIT_MIN_BYTES)) {
        dump(`Skip binary mtime rewrite for large attachment: ${normalizedPath}`, file.stat.size)
        plugin.lastSyncMtime.set(data.path, data.mtime)
        if (data.lastTime && data.lastTime > Number(plugin.localStorageManager.getMetadata("lastFileSyncTime"))) {
          plugin.localStorageManager.setMetadata("lastFileSyncTime", data.lastTime)
        }
        return
      }
      const content = await plugin.app.vault.readBinary(file)
      plugin.addIgnoredFile(normalizedPath)
      try {
        await plugin.app.vault.modifyBinary(file, content, { ...(data.ctime > 0 && { ctime: data.ctime }), ...(data.mtime > 0 && { mtime: data.mtime }) })
        // 记录 mtime
        plugin.lastSyncMtime.set(data.path, data.mtime)
        // 更新同步时间
        if (data.lastTime && data.lastTime > Number(plugin.localStorageManager.getMetadata("lastFileSyncTime"))) {
          plugin.localStorageManager.setMetadata("lastFileSyncTime", data.lastTime)
        }
      } finally {
        window.setTimeout(() => {
          plugin.removeIgnoredFile(normalizedPath)
        }, 500);
      }
    }
  }, { maxRetries: 5, retryInterval: 100 }).catch(e => {
    dumpError(`[FastSync] Failed to receiveFileSyncMtime: ${normalizedPath}`, e);
    if (!checkAndNotifyCaseConflict(e, data.path, plugin, 'FileMtime')) {
      const message = e instanceof Error ? e.message : String(e);
      SyncLogManager.getInstance().addLog('receive', 'FileMtime', message, 'error', data.path);
      notifySyncFailureOnce(plugin, data.path, message);
    }
    plugin.fileSyncTasks.failed++
  });

  // FileSyncMtime 表示文件已在服务端存在（无需上传），释放 fileModify 中获取的并发槽位
  // FileSyncMtime indicates file already exists on server (no upload needed), release slot acquired by fileModify
  if (data.path) plugin.concurrencyLimiter.releaseSlot(data.path)
  plugin.recordSyncCompleted('file', completionPage)
}

/**
 * 接收服务端分片下载响应 (FileSyncChunkDownload)
 */
export const receiveFileSyncChunkDownload = async function (data: FileSyncChunkDownloadMessage, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return

  dump(`Receive file chunk download: `, data.path, data.sessionId, `totalChunks: ${data.totalChunks}`)

  // 打印下载信息 (Print download info)
  dump(
    "文件下载",
    {
      路径: data.path,
      文件大小: `${(data.size / 1024 / 1024).toFixed(2)} MB`,
      分片大小: `${(data.chunkSize / 1024).toFixed(0)} KB`,
      分片数量: data.totalChunks,
      SessionID: data.sessionId.substring(0, 8) + "...",
    }
  )

  const tempKey = `temp_${data.path}`
  const tempSession = plugin.fileDownloadSessions.get(tempKey)
  // A reply without a pending request (e.g. one sent before a reconnect) must not write to disk.
  // The reply's metadata describes the server's current version and is used as is.
  if (!tempSession) {
    dump(`Ignore unsolicited file chunk download reply: ${data.path}`)
    return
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
    ...createDownloadStorage(plugin, data.sessionId, data.size),
  }
  plugin.fileDownloadSessions.set(data.sessionId, session)
  plugin.fileDownloadSessions.delete(tempKey)

  // 确保临时目录存在 (Ensure temp directory exists)
  // 并发下多个下载会话可能同时 mkdir 同一目录而抛错：catch 后复验是否已存在（并发创建属正常，吞掉）；
  // 真正未创建成功则不在此处兜底，交给首个分片写入时的既有失败路径处理（handleFileChunkDownload 的内存 fallback / failFileDownloadSession）
  if (data.totalChunks > 0 && session.tempDir) {
    const baseDir = getTempChunksDir(plugin)
    try {
      if (!(await plugin.app.vault.adapter.exists(baseDir))) {
        await plugin.app.vault.adapter.mkdir(baseDir)
      }
      if (!(await plugin.app.vault.adapter.exists(session.tempDir))) {
        await plugin.app.vault.adapter.mkdir(session.tempDir)
      }
    } catch (e) {
      if (!(await plugin.app.vault.adapter.exists(session.tempDir))) {
        dumpError(`Temp dir creation failed for session ${session.sessionId}, will retry on first chunk`, e)
      }
    }
  }

  // 仅在非同步期间(实时监听时)手动增加分片计数。同步期间由 SyncEnd 包装器统一预估
  if (!plugin.isSyncing) {
    plugin.totalChunksToDownload += data.totalChunks
  }

  // 创建初始日志记录
  const isTotalChunksZero = data.totalChunks === 0
  SyncLogManager.getInstance().addOrUpdateLog({
    id: data.sessionId,
    type: 'receive',
    action: 'FileDownload',
    path: data.path,
    status: isTotalChunksZero ? 'success' : 'pending',
    progress: isTotalChunksZero ? 100 : 0
  });

  // 如果分片数为 0（空文件），立即触发完成逻辑1
  if (data.totalChunks === 0) {
    const finalSession = plugin.fileDownloadSessions.get(data.sessionId);
    if (finalSession) {
      await handleFileChunkDownloadComplete(finalSession, plugin);
    }
  }
}



/**
 * 接收文件同步结束通知
 */
export const receiveFileSyncEnd = async function (data: unknown, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return
  dump(`Receive file sync end:`, data)

  const syncData = data as SyncEndData
  // 更新任务统计信息，用于进度条计算 (Update task stats for progress bar)
  plugin.fileSyncTasks.needUpload = syncData.needUploadCount || 0
  plugin.fileSyncTasks.needModify = syncData.needModifyCount || 0
  plugin.fileSyncTasks.needSyncMtime = syncData.needSyncMtimeCount || 0
  plugin.fileSyncTasks.needDelete = syncData.needDeleteCount || 0

  // 无条件更新 lastFileSyncTime，确保包含服务端本轮同步后的所有异步操作（如 SyncResourceFID）
  // Unconditionally update lastFileSyncTime to cover all async server-side ops after this sync round (e.g., SyncResourceFID)
  plugin.localStorageManager.setMetadata("lastFileSyncTime", syncData.lastTime)
  plugin.syncTypeCompleteCount++
}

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
    if (file.extension === "md") continue;
    if (isPathExcluded(file.path, plugin)) continue;

    checkedCount++;
    try {
      const res = await apiService.getFileInfo(file.path);

      // 如果没有数据，说明服务端不存在
      if (!res) {
        dump(`Cloud Preview: File missing on server, starting upload: ${file.path}`);
        await fileModify(file, plugin, false);
        uploadCount++;
      }
    } catch (e) {
      dump(`Cloud Preview: Failed to check file status for ${file.path}`, e);
    }

    // 适当延迟，避免接口频率过高
    if (checkedCount % 10 === 0) {
      await sleep(50);
    }
  }

  dump(`Cloud Preview: Check complete. Total attachment files: ${checkedCount}, Uploaded: ${uploadCount}`);
}

/**
 * 处理接收到的二进制文件分片
 */
export const handleFileChunkDownload = async function (buf: ArrayBuffer | Blob, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false || isPluginUnloading) return

  const binaryData = buf instanceof Blob ? await buf.arrayBuffer() : buf
  if (binaryData.byteLength < 40 || isPluginUnloading) {
    dump(`File chunk download dropped: invalid payload length ${binaryData.byteLength}`)
    return
  }

  const sessionIdBytes = new Uint8Array(binaryData, 0, 36)
  const sessionId = new TextDecoder().decode(sessionIdBytes)
  const chunkIndexBytes = new Uint8Array(binaryData, 36, 4)
  const view = new DataView(chunkIndexBytes.buffer, chunkIndexBytes.byteOffset, 4)
  const chunkIndex = view.getUint32(0, false)
  const chunkData = binaryData.slice(40)

  const session = plugin.fileDownloadSessions.get(sessionId)
  if (!session) {
    const message = `File download chunk dropped: session not found (${sessionId}), chunk ${chunkIndex}`
    dumpError(message)
    SyncLogManager.getInstance().addOrUpdateLog({
      id: sessionId,
      type: 'receive',
      action: 'FileDownload',
      status: 'error',
      progress: 0,
      message
    });
    return
  }
  session.lastActivityAt = Date.now()

  try {
    if (chunkIndex >= session.totalChunks) {
      await failFileDownloadSession(plugin, session, `Invalid chunk index ${chunkIndex}, total chunks ${session.totalChunks}`)
      return
    }

    let isNewChunk = false

    if (session.tempDir) {
      try {
        if (!(await plugin.app.vault.adapter.exists(session.tempDir))) {
          const baseDir = getTempChunksDir(plugin)
          try {
            if (!(await plugin.app.vault.adapter.exists(baseDir))) {
              await plugin.app.vault.adapter.mkdir(baseDir)
            }
            await plugin.app.vault.adapter.mkdir(session.tempDir)
          } catch (mkdirErr) {
            // 并发下多个分片会话可能同时 mkdir 同一目录：复验已存在则吞掉；
            // 仍不存在说明是真实创建失败，交给外层 catch 走既有失败路径（内存 fallback / failFileDownloadSession）
            if (!(await plugin.app.vault.adapter.exists(session.tempDir))) {
              throw mkdirErr
            }
          }
        }
        const chunkPath = normalizePath(`${session.tempDir}/${chunkIndex}.bin`)
        isNewChunk = !session.downloadedChunks?.has(chunkIndex)
        await plugin.app.vault.adapter.writeBinary(chunkPath, chunkData)
        session.downloadedChunks?.add(chunkIndex)
      } catch (e) {
        if (session.size <= MAX_DOWNLOAD_BUFFER_BYTES) {
          dumpError(`File chunk temp write failed, fallback to memory: ${session.path} chunk ${chunkIndex}`, e)
          isNewChunk = await fallbackFileDownloadSessionToMemory(plugin, session, chunkIndex, chunkData)
        } else {
          await failFileDownloadSession(plugin, session, `Failed to write temp chunk ${chunkIndex}: ${formatDownloadError(e)}`)
          return
        }
      }
    } else {
      isNewChunk = storeMemoryChunk(session, chunkIndex, chunkData)
    }

    if (isNewChunk) {
      plugin.downloadedChunksCount++
    }

    // 更新日志进度
    const completedCount = getCompletedDownloadChunks(session)
    SyncLogManager.getInstance().addOrUpdateLog({
      id: sessionId,
      type: 'receive',
      action: 'FileDownload',
      path: session.path,
      status: completedCount === session.totalChunks ? 'success' : 'pending',
      progress: session.totalChunks === 0 ? 100 : Math.floor((completedCount / session.totalChunks) * 100)
    });


    if (completedCount === session.totalChunks) {
      await handleFileChunkDownloadComplete(session, plugin)
    }
  } catch (e) {
    await failFileDownloadSession(plugin, session, `Failed to receive chunk ${chunkIndex}: ${formatDownloadError(e)}`)
  }
}

/**
 * 接收服务端文件重命名通知
 */
export const receiveFileSyncRename = async function (data: { oldPath: string; path: string; mtime?: number; ctime?: number; contentHash?: string; lastTime?: number; size?: number; pathHash?: string; pageIndex?: number }, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return

    if (isPathExcluded(data.path, plugin) || isPathExcluded(data.oldPath, plugin)) {
    clearDownloadCommit(plugin, data.oldPath)
    plugin.recordSyncCompleted('file', data.pageIndex);
    return
  }

  if (skipNotePathAttachmentMessage(plugin, "FileRename", [data.oldPath, data.path], data.pageIndex)) return

  dump(`Receive file rename:`, data.oldPath, "->", data.path)

  const normalizedOldPath = normalizePath(data.oldPath)
  const normalizedNewPath = normalizePath(data.path)
  const commitPatch: Partial<DownloadCommitMeta> = {
    ...(data.size !== undefined && { size: data.size }),
    ...(data.mtime !== undefined && { mtime: data.mtime }),
    ...(data.ctime !== undefined && { ctime: data.ctime }),
    ...(data.contentHash && { contentHash: data.contentHash }),
  }

  // Check if there is an active file download session for this old path
  // 检查本地是否存在该旧路径的活跃下载会话
  let downloadingSession: FileDownloadSession | undefined
  for (const sess of plugin.fileDownloadSessions.values()) {
    if (normalizePath(sess.path) === normalizedOldPath) {
      downloadingSession = sess
      break
    }
  }

  if (downloadingSession) {
    dump(`Redirecting active file download session: ${downloadingSession.path} -> ${data.path}`)
    // 重定向活跃下载会话时同步迁移旧路径上的中断标记 / Move any pending marker alongside the redirected session
    moveDownloadCommit(plugin, normalizedOldPath, normalizedNewPath, commitPatch)
    downloadingSession.path = data.path
    if (data.contentHash) {
      downloadingSession.contentHash = data.contentHash
    }
    // Session redirected, bypass the rename execution and skip RePush
    // 会话已成功重定向，直接跳过重命名执行和 RePush
    plugin.recordSyncCompleted('file', data.pageIndex)
    return
  }

  await plugin.lockManager.withLock(normalizedNewPath, async () => {
    const file = plugin.app.vault.getFileByPath(normalizedOldPath)
    if (file instanceof TFile) {
      if (blockAliasedRemoteMutation(plugin, file, data.oldPath, "FileRename")) return
      if (blockAliasedRemoteMutation(plugin, plugin.app.vault.getFileByPath(normalizedNewPath), data.path, "FileRename")) return
      plugin.addIgnoredFile(normalizedNewPath)
      plugin.addIgnoredFile(normalizedOldPath)

      // 记录新路径
      plugin.lastSyncPathRenamed.add(normalizedNewPath)

      try {
        const targetFile = plugin.app.vault.getFileByPath(normalizedNewPath)
        if (targetFile && targetFile !== file) {
          await plugin.app.fileManager.trashFile(targetFile)
        }

        // 本地内容可能与服务端不同，相同时才能把服务端的哈希和本地文件配对
        // The local content may differ from the server's; pair the server's hash with the file only if it matches
        const isCurrent = !!data.contentHash && plugin.fileHashManager.getValidHash(data.oldPath, file.stat.mtime, file.stat.size) === data.contentHash
        await plugin.app.vault.rename(file, normalizedNewPath)
        // 旧路径若有未完成下载写盘标记，迁移到新路径；否则说明是完整文件覆盖新路径，清除新路径上残留的旧标记
        // Move any pending commit marker from the old path; otherwise clear any stale marker on the overwritten target path
        const hadPendingOld = moveDownloadCommit(plugin, normalizedOldPath, normalizedNewPath, commitPatch)
        if (!hadPendingOld) {
          clearDownloadCommit(plugin, normalizedNewPath)
        }

        if (data.mtime) {
          const renamedFile = plugin.app.vault.getFileByPath(normalizedNewPath)
          if (renamedFile instanceof TFile) {
            // 手机端改 mtime 只能整份重写；≥5 MiB 时 Obsidian 会先清空文件再分段追加，中途被杀会留下残缺文件，只保留本地 mtime，不重写。
            // On mobile, setting mtime rewrites the whole file; for >= 5 MiB Obsidian truncates first and then appends, so skip rewriting to avoid truncation on kill.
            if (isLargeBinarySyncRisk(renamedFile.stat.size, plugin) || (Platform.isMobile && renamedFile.stat.size >= STREAM_COMMIT_MIN_BYTES)) {
              dump(`Skip renamed binary mtime rewrite for large attachment: ${normalizedNewPath}`, renamedFile.stat.size)
            } else {
              const content = await plugin.app.vault.readBinary(renamedFile)
              await plugin.app.vault.modifyBinary(renamedFile, content, { ...((data.ctime ?? 0) > 0 && { ctime: data.ctime }), ...((data.mtime ?? 0) > 0 && { mtime: data.mtime }) })
            }
          }
        }

        plugin.fileHashManager.removeFileHash(data.oldPath)
        // 旧路径存在中断标记时，不将服务端完整文件哈希误绑到残缺本地文件上，等待恢复下载完成后更新
        // Do not bind the server's complete hash to a possibly truncated file; recovery will update it
        if (!hadPendingOld) {
          const renamedFile = plugin.app.vault.getFileByPath(normalizedNewPath)
          plugin.fileHashManager.setFileHash(data.path, data.contentHash || "", isCurrent && renamedFile instanceof TFile ? renamedFile.stat.mtime : 0, isCurrent && renamedFile instanceof TFile ? renamedFile.stat.size : 0)
        }

        // 更新同步时间
        if (data.lastTime && data.lastTime > Number(plugin.localStorageManager.getMetadata("lastFileSyncTime"))) {
          plugin.localStorageManager.setMetadata("lastFileSyncTime", data.lastTime)
        }
      } finally {
        window.setTimeout(() => {
          plugin.removeIgnoredFile(normalizedNewPath)
          plugin.removeIgnoredFile(normalizedOldPath)
          plugin.lastSyncPathRenamed.delete(normalizedNewPath)
        }, 500);
      }
    } else {
      // 找不到旧文件...
      const targetFile = plugin.app.vault.getFileByPath(normalizedNewPath)
      if (targetFile instanceof TFile) {
        const sizeMatch = data.size === undefined || targetFile.stat.size === data.size
        if (sizeMatch) {
          if (isLargeBinarySyncRisk(targetFile.stat.size, plugin)) {
            dump(`Skip rename target hash for large attachment (${describeBinarySyncLimit(plugin)} limit): ${data.path}`, targetFile.stat.size)
            plugin.recordSyncCompleted('file', data.pageIndex)
            return
          }
          const localContentHash = await hashFileAsync(plugin.app, targetFile.path)
          if (localContentHash === data.contentHash) {
            dump(`Target attachment already exists and matches hash, skipping rename: ${data.path}`)
            clearDownloadCommit(plugin, normalizedOldPath)
            clearDownloadCommit(plugin, normalizedNewPath)
            plugin.fileHashManager.setFileHash(data.path, data.contentHash, targetFile.stat.mtime, targetFile.stat.size)
            plugin.recordSyncCompleted('file', data.pageIndex)
            return
          }
        }
      }

      dump(`Local attachment not found for rename, requesting RePush: ${data.oldPath} -> ${data.path}`)
      clearDownloadCommit(plugin, normalizedOldPath)
      const rePushData = {
        vault: plugin.settings.vault,
        path: data.path,
        pathHash: data.pathHash,
      }
      void plugin.websocket.SendMessage("FileRePush", rePushData)
      if (data.contentHash) {
        // 本地若有文件，其内容与该哈希不同，不能配对 / A local file, if any, has different content: do not pair it
        plugin.fileHashManager.setFileHash(data.path, data.contentHash)
      }
    }
  }, { maxRetries: 10, retryInterval: 100 }).catch(e => {
    dumpError(`[FastSync] Failed to receiveFileSyncRename: ${normalizedOldPath} -> ${normalizedNewPath}`, e);
    if (!checkAndNotifyCaseConflict(e, data.path, plugin, 'FileRename')) {
      const message = e instanceof Error ? e.message : String(e);
      SyncLogManager.getInstance().addLog('receive', 'FileRename', message, 'error', data.path);
      notifySyncFailureOnce(plugin, data.path, message);
    }
    plugin.fileSyncTasks.failed++
  });

  plugin.recordSyncCompleted('file', data.pageIndex)
}

/**
 * 完成文件下载
 */
const readDownloadChunk = async (plugin: FastSync, session: FileDownloadSession, index: number): Promise<ArrayBuffer | undefined> => {
  if (session.tempDir) {
    const chunkPath = normalizePath(`${session.tempDir}/${index}.bin`)
    if (await plugin.app.vault.adapter.exists(chunkPath)) {
      return await plugin.app.vault.adapter.readBinary(chunkPath)
    }
    return undefined
  }
  return session.chunks?.get(index)
}

// 在动目标文件之前确认所有分片都在且总大小正确，避免用不完整的下载覆盖本地文件
// Confirm every chunk is present and the total size matches before touching the target file,
// so an incomplete download never overwrites the local file.
const checkDownloadChunks = async (plugin: FastSync, session: FileDownloadSession): Promise<string | null> => {
  let total = 0
  for (let i = 0; i < session.totalChunks; i++) {
    let size: number | undefined
    if (session.tempDir) {
      const stat = await plugin.app.vault.adapter.stat(normalizePath(`${session.tempDir}/${i}.bin`))
      size = stat?.type === "file" ? stat.size : undefined
    } else {
      size = session.chunks?.get(i)?.byteLength
    }
    if (size === undefined) return `Missing downloaded chunk ${i}`
    total += size
  }
  if (total !== session.size) return `Downloaded file size mismatch: got ${total}, expected ${session.size}`
  return null
}

const ensureParentFolder = async (plugin: FastSync, normalizedPath: string) => {
  const folder = normalizedPath.split("/").slice(0, -1).join("/")
  if (folder == "") return
  if (plugin.app.vault.getFolderByPath(folder) != null) return
  try {
    await plugin.app.vault.createFolder(folder)
  } catch (e) {
    // 并发竞争时只有一个调用成功，另一方忽略"已存在"错误
    // In concurrent race only one call succeeds; ignore "already exists" error
    if (!plugin.app.vault.getFolderByPath(folder)) throw e
  }
}

const handleFileChunkDownloadComplete = async function (session: FileDownloadSession, plugin: FastSync) {
  if (session.isCompleting) return
  session.isCompleting = true
  const slotKey = session.initialSlotKey || `download_${session.path}`;
  const normalizedPath = normalizePath(session.path)
  const commit = { marked: false }
  try {
    if (isLargeBinarySyncRisk(session.size, plugin)) {
      dump(`Skip assembling large downloaded attachment (${describeBinarySyncLimit(plugin)} limit): ${session.path}`, session.size)
      await cleanupFileDownloadSession(plugin, session)
      return
    }

    const chunkError = await checkDownloadChunks(plugin, session)
    if (chunkError) {
      await failFileDownloadSession(plugin, session, chunkError, false)
      return
    }

    // 大文件逐片追加写入，峰值内存只有一个分片；小文件或不支持 appendBinary 的旧版 Obsidian 仍整份写入
    // Large files are appended chunk by chunk (peak memory: one chunk); small files, and Obsidian
    // versions without appendBinary (< 1.12.3), are still written in one piece.
    // appendBinary 自 Obsidian 1.12.3 起才有；minAppVersion 更低，所以按能力检测 / appendBinary exists since Obsidian 1.12.3, below minAppVersion, so detect it
    const vault = plugin.app.vault as unknown as { appendBinary?: (file: TFile, data: ArrayBuffer, options?: { ctime?: number; mtime?: number }) => Promise<void> }
    const streamCommit = session.totalChunks > 1 && session.size >= STREAM_COMMIT_MIN_BYTES && typeof vault.appendBinary === "function"

    let completeFile: Uint8Array | null = null
    if (!streamCommit) {
      // 逐片读入后立即写入目标缓冲区并释放分片引用，避免 chunks 数组与整份 buffer 同时驻留内存 (2x 峰值)
      // Write each chunk into the target buffer as it is read, then drop the reference immediately,
      // instead of accumulating a chunks array alongside the full assembled buffer (avoids the 2x peak).
      completeFile = new Uint8Array(session.size)
      let offset = 0
      for (let i = 0; i < session.totalChunks; i++) {
        const chunk = await readDownloadChunk(plugin, session, i)
        if (!chunk) {
          await failFileDownloadSession(plugin, session, `Missing downloaded chunk ${i}`, false)
          return
        }
        if (offset + chunk.byteLength > completeFile.byteLength) {
          await failFileDownloadSession(plugin, session, `Downloaded file size mismatch: exceeds expected ${session.size}`, false)
          return
        }
        completeFile.set(new Uint8Array(chunk), offset)
        offset += chunk.byteLength
      }

      if (offset !== session.size) {
        await failFileDownloadSession(plugin, session, `Downloaded file size mismatch: got ${offset}, expected ${session.size}`, false)
        return
      }
    }

    await plugin.lockManager.withLock(normalizedPath, async () => {
      assertDownloadCommittable(plugin, session)
      plugin.addIgnoredFile(normalizedPath)
      const timeOptions = { ...(session.ctime > 0 && { ctime: session.ctime }), ...(session.mtime > 0 && { mtime: session.mtime }) }
      markDownloadCommit(plugin, normalizedPath, { size: session.size, mtime: session.mtime, ctime: session.ctime, contentHash: session.contentHash || undefined, startedAt: Date.now() })
      commit.marked = true
      try {
        if (completeFile) {
          const file = plugin.app.vault.getFileByPath(normalizedPath)
          if (file) {
            await plugin.app.vault.modifyBinary(file, completeFile.buffer as ArrayBuffer, timeOptions)
          } else {
            await ensureParentFolder(plugin, normalizedPath)
            // Folder creation yields; a local create or cancellation may have won meanwhile.
            assertCreateCommittable(plugin, session, normalizedPath, commit)
            await plugin.app.vault.createBinary(normalizedPath, completeFile.buffer as ArrayBuffer, timeOptions)
          }
        } else {
          const first = await readDownloadChunk(plugin, session, 0)
          if (!first) throw new Error(`Missing downloaded chunk 0`)
          let file = plugin.app.vault.getFileByPath(normalizedPath)
          if (file) {
            await plugin.app.vault.modifyBinary(file, first)
          } else {
            await ensureParentFolder(plugin, normalizedPath)
            // Folder creation yields; a local create or cancellation may have won meanwhile.
            assertCreateCommittable(plugin, session, normalizedPath, commit)
            await plugin.app.vault.createBinary(normalizedPath, first)
            file = plugin.app.vault.getFileByPath(normalizedPath)
            if (!file) throw new Error(`Created file not found: ${normalizedPath}`)
          }
          for (let i = 1; i < session.totalChunks; i++) {
            const chunk = await readDownloadChunk(plugin, session, i)
            if (!chunk) throw new Error(`Missing downloaded chunk ${i}`)
            await vault.appendBinary!(file, chunk, i === session.totalChunks - 1 ? timeOptions : undefined)
          }
          const written = await plugin.app.vault.adapter.stat(normalizedPath)
          if (!written || written.size !== session.size) {
            throw new Error(`Written file size mismatch: got ${written?.size}, expected ${session.size}`)
          }
        }
      } finally {
        window.setTimeout(() => {
          plugin.removeIgnoredFile(normalizedPath)
        }, 500);
      }

      if (Number(plugin.localStorageManager.getMetadata("lastFileSyncTime")) < session.lastTime) {
        plugin.localStorageManager.setMetadata("lastFileSyncTime", session.lastTime)
      }

      // 下载完成后自动计算哈希并更新缓存 (如果服务器传了内容哈希就直接使用，否则重新计算以兼容旧版本)
      let contentHash = session.contentHash
      if (!contentHash) {
        contentHash = completeFile ? await hashArrayBuffer(completeFile.buffer as ArrayBuffer) : await hashFileAsync(plugin.app, normalizedPath)
        dump(`Download complete: server missing hash, local calculated: ${session.path}`, contentHash)
      } else {
        dump(`Download complete: using server provided hash: ${session.path}`, contentHash)
      }
      plugin.fileHashManager.setFileHash(session.path, contentHash, session.mtime, session.size)
      // 记录同步后的 mtime
      plugin.lastSyncMtime.set(session.path, session.mtime)
      clearDownloadCommit(plugin, normalizedPath)
      commit.marked = false
      dump(`Download complete and hash updated for: ${session.path}`, contentHash)
    }, { maxRetries: 5, retryInterval: 100 });

    // 释放内存计数
    releaseSessionMemory(session)

    plugin.fileDownloadSessions.delete(session.sessionId)
    if (session.tempDir) await clearTempChunksDir(plugin, session.sessionId)
    releaseDownloadOwner(plugin, session)
    plugin.downloadedFilesCount++
    plugin.recordSyncCompleted('file', session.pageIndex)
  } catch (e) {
    dumpError(`Error completing file download for ${session.path}`, e)
    // 写盘失败：若目标路径上没有文件，就没有残缺文件需要保护，撤掉标记；否则保留，交给同步结束后的重新下载
    // Write failed: with no file at the target there is nothing truncated to protect, so drop the marker;
    // otherwise keep it so the path is downloaded again after the sync round.
    if (commit.marked && !plugin.app.vault.getFileByPath(normalizedPath)) clearDownloadCommit(plugin, normalizedPath)
    if (!checkAndNotifyCaseConflict(e, session.path, plugin, 'FileDownload')) {
      const message = `Failed to complete download: ${formatDownloadError(e)}`;
      SyncLogManager.getInstance().addOrUpdateLog({
        id: session.sessionId,
        type: 'receive',
        action: 'FileDownload',
        path: session.path,
        status: 'error',
        progress: session.totalChunks === 0 ? 0 : Math.floor((getCompletedDownloadChunks(session) / session.totalChunks) * 100),
        message
      });
      notifySyncFailureOnce(plugin, session.path, message);
    }
    await cleanupFileDownloadSession(plugin, session, true)
  } finally {
    plugin.concurrencyLimiter.releaseSlot(slotKey)
  }
}

/**
 * 重新下载上次写盘被打断的附件（同步一轮结束后调用）
 * Download again the attachments whose last write was interrupted (called after a sync round).
 * 本地文件大小与哈希都和记录一致时视为其实已写完，只补记缓存；否则请求服务端当前版本覆盖。
 * If the local file's size and hash already match the record the write did finish, so only the
 * cache is updated; otherwise the server's current version is requested to overwrite it.
 */
export const recoverInterruptedDownloads = async function (plugin: FastSync): Promise<number> {
  if (plugin.settings.syncEnabled == false) return 0
  const commits = getDownloadCommits(plugin)
  if (commits.size === 0) return 0
  let requested = 0
  for (const path of Array.from(commits.keys())) {
    if (isPluginUnloading || !plugin.settings.syncEnabled) break
    if (Array.from(plugin.fileDownloadSessions.values()).some(s => normalizePath(s.path) === path)) continue
    const meta = readDownloadCommit(plugin, path)
    if (!meta) {
      clearDownloadCommit(plugin, path)
      continue
    }
    try {
      const stat = await plugin.app.vault.adapter.stat(path)
      if (stat?.type === "file" && stat.size === meta.size && meta.contentHash) {
        const localHash = await hashFileAsync(plugin.app, path)
        if (localHash === meta.contentHash) {
          plugin.fileHashManager.setFileHash(path, localHash, stat.mtime, stat.size)
          plugin.lastSyncMtime.set(path, stat.mtime)
          clearDownloadCommit(plugin, path)
          dump(`Interrupted download was complete after all: ${path}`)
          continue
        }
      }
    } catch (e) {
      dumpError(`Failed to check interrupted download: ${path}`, e)
    }

    const now = Date.now()
    const prevAttempts = meta.attempts || 0
    // 超过 1 天冷却期后重置尝试计数，让中断下载可以自动重试，同时全程保留保护标记
    // Reset attempt count after the 1-day cooldown so interrupted downloads retry automatically while staying protected
    const attemptsExpired = prevAttempts >= MAX_DOWNLOAD_RECOVERY_ATTEMPTS
      && meta.lastAttemptAt !== undefined
      && (now - meta.lastAttemptAt) >= DOWNLOAD_RECOVERY_COOLDOWN_MS
    const attempts = (attemptsExpired ? 0 : prevAttempts) + 1
    if (attempts > MAX_DOWNLOAD_RECOVERY_ATTEMPTS) {
      // 多次重下仍未成功：保留标记（不上传可能残缺的本地文件），只记日志，1 天后再允许重新尝试
      // Still not recovered after several tries: keep the marker (never upload the possibly truncated
      // local file), log once, and allow retrying again after the 1-day cooldown.
      if (attempts === MAX_DOWNLOAD_RECOVERY_ATTEMPTS + 1) {
        markDownloadCommit(plugin, path, { ...meta, attempts, lastAttemptAt: meta.lastAttemptAt ?? now })
        SyncLogManager.getInstance().addLog('receive', 'FileDownloadRecover', `Interrupted download could not be recovered after ${MAX_DOWNLOAD_RECOVERY_ATTEMPTS} tries; the local file is kept and not uploaded`, 'error', path)
      } else if (meta.lastAttemptAt === undefined) {
        // 兼容旧版本遗留的超限记录，补记冷却起点以便 1 天后自动恢复重试
        // Backfill cooldown timestamp for legacy exhausted markers so they can retry after 1 day
        markDownloadCommit(plugin, path, { ...meta, lastAttemptAt: now })
      }
      continue
    }
    markDownloadCommit(plugin, path, { ...meta, attempts, lastAttemptAt: now })
    SyncLogManager.getInstance().addLog('receive', 'FileDownloadRecover', 'Previous download was interrupted while writing; downloading the file again', 'success', path)
    requested++
    await receiveFileSyncUpdate({
      vault: plugin.settings.vault,
      path,
      pathHash: hashContent(path),
      contentHash: meta.contentHash || "",
      size: meta.size,
      mtime: meta.mtime,
      ctime: meta.ctime,
      lastTime: 0,
    }, plugin)
  }
  return requested
}

// 收到 FileRenameAck，服务端确认后更新 hashManager（FIFO 出队）并更新 lastFileSyncTime
// Receive FileRenameAck, update hashManager after server confirmation (FIFO dequeue) and update lastFileSyncTime
export const receiveFileRenameAck = function (data: { lastTime?: number }, plugin: FastSync) {
  // 服务端确认重命名成功，FIFO 出队并更新 hashManager
  // Server confirmed rename success, dequeue FIFO and update hashManager
  const pending = plugin.pendingFileRenames.shift()
  if (pending) {
    plugin.fileHashManager.removeFileHash(pending.oldPath)
    // 新路径仍有未完成下载写盘标记时不写入残缺文件哈希，待恢复下载完成后写入
    // Skip caching hash while the new path still has a pending download commit; recovery will update it
    if (!hasPendingDownloadCommit(plugin, pending.newPath)) {
      plugin.fileHashManager.setFileHash(pending.newPath, pending.contentHash, pending.mtime, pending.size)
    }
  }
  if (data.lastTime && data.lastTime > Number(plugin.localStorageManager.getMetadata("lastFileSyncTime"))) {
    plugin.localStorageManager.setMetadata("lastFileSyncTime", data.lastTime)
    dump(`FileRenameAck: lastFileSyncTime updated to`, data.lastTime)
  }
  plugin.concurrencyLimiter.releaseFifoSlot()
}

// 收到 FileUploadAck，将 pending hash 转移到正式 hashManager 并更新 lastFileSyncTime
// Receive FileUploadAck, move pending hash to formal hashManager and update lastFileSyncTime
export const receiveFileUploadAck = function (data: { lastTime?: number; path?: string; pathHash?: string }, plugin: FastSync) {
  // 服务端确认上传成功，将 pending hash 转移到正式 hashManager
  // Server confirmed upload success, move pending hash to formal hashManager
  if (data.path) {
    clearUploadTracking(data.path)
    uploadRetries.delete(data.path)
    uploadContexts.delete(data.path)
    const contentHash = plugin.pendingUploadHashes.get(data.path)
    if (contentHash !== undefined) {
      const file = plugin.app.vault.getFileByPath(normalizePath(data.path))
      plugin.fileHashManager.setFileHash(data.path, contentHash, file?.stat.mtime || 0, file?.stat.size || 0)
      plugin.pendingUploadHashes.delete(data.path)
      plugin.localStorageManager.savePending('pendingUploadHashes', plugin.pendingUploadHashes)
    }
  }
  // 上传完成，清除断点续传 checkpoint
  // Upload complete, clear resume checkpoint
  if (data.pathHash) {
    const vaultName = plugin.app.vault.getName()
    try { plugin.app.saveLocalStorage(`fns-${vaultName}-uploadSession-${data.pathHash}`, null) } catch { /* ignore */ }
  }
  if (data.lastTime && data.lastTime > Number(plugin.localStorageManager.getMetadata("lastFileSyncTime"))) {
    plugin.localStorageManager.setMetadata("lastFileSyncTime", data.lastTime)
    dump(`FileUploadAck: lastFileSyncTime updated to`, data.lastTime)
  }
  if (data.path) {
    plugin.concurrencyLimiter.releaseSlot(data.path)
  }
  // 查表归账所属下载页（NeedPush=FileUpload 驱动）；查不到说明是本地用户自发编辑触发的上传 Ack，走旧路径
  // Look up the owning download page (NeedPush=FileUpload-driven); a miss means a local
  // user-initiated edit triggered this upload Ack, falls back to the legacy path
  const pushPageIndex = data.path ? plugin.syncState.pendingFilePushPageIndex.get(data.path) : undefined;
  if (data.path) plugin.syncState.pendingFilePushPageIndex.delete(data.path)
  plugin.recordSyncCompleted('file', pushPageIndex)
}

// 收到 FileDeleteAck，仅当路径仍在 pending set 中时才从 hashManager 移除
// Receive FileDeleteAck; only remove from hashManager if path is still pending
export const receiveFileDeleteAck = function (data: { lastTime?: number; path?: string }, plugin: FastSync) {
  if (data.path && plugin.pendingFileDeleteAcks.has(data.path)) {
    plugin.fileHashManager.removeFileHash(data.path)
    plugin.pendingFileDeleteAcks.delete(data.path)
  }
  if (data.lastTime && data.lastTime > Number(plugin.localStorageManager.getMetadata("lastFileSyncTime"))) {
    plugin.localStorageManager.setMetadata("lastFileSyncTime", data.lastTime)
  }
  if (data.path) {
    plugin.concurrencyLimiter.releaseSlot(data.path)
  }
}

/**
 * 收到服务端 463 错误（上传附件会话不存在），清理该文件的活跃上传状态并增加完成计数
 */
export const receiveFileUploadSessionNotFound = function (sessionId: string, plugin: FastSync) {
  const path = sessionIdToPathMap.get(sessionId)
  if (path) recoverUpload(path, plugin)
}
