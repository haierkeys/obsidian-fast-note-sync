import { normalizePath } from "obsidian";

import { FileDownloadSession, ReceiveFileSyncUpdateMessage } from "../../utils/types";
import { dump, dumpError, hashContent, hashFileAsync } from "../../utils/helpers";
import type { SyncLifecycleParticipant } from "../sync_runtime";
import { SyncLogManager } from "../sync_log_manager";
import { getPluginUnloading } from "./file_runtime";
import type FastSync from "../../../main";


/**
 * 大文件落盘阈值（5 MiB）：移动端 writeBinary 对 ≥5 MiB 数据会先清空再分段追加，
 * 中途被杀会留下残缺文件，因此超过阈值改用分片追加并持久化“提交中”标记。
 * Large-file streaming threshold (5 MiB): on mobile, writeBinary truncates >= 5 MiB targets
 * before appending, so downloads at/above this threshold stream chunk by chunk with a persisted marker.
 */
export const STREAM_COMMIT_MIN_BYTES = 5 * 1024 * 1024;
const MAX_DOWNLOAD_RECOVERY_ATTEMPTS = 3;
/** 重试计数冷却期（1 天），过期后允许再次尝试恢复下载 / Cooldown before recovery attempts expire (1 day) */
export const DOWNLOAD_RECOVERY_COOLDOWN_MS = 24 * 60 * 60 * 1000;

/** 未完成下载写盘标记的持久化元数据 / Persisted metadata for an interrupted download commit */
export interface DownloadCommitMeta {
  /** 期望文件大小（字节） / Expected file size in bytes */
  size: number;
  /** 服务端 mtime / Server mtime */
  mtime: number;
  /** 服务端 ctime / Server ctime */
  ctime: number;
  /** 服务端内容哈希（可选） / Server content hash (optional) */
  contentHash?: string;
  /** 开始落盘时间戳 / Write start timestamp */
  startedAt: number;
  /** 已尝试恢复次数 / Number of recovery attempts made */
  attempts?: number;
  /** 最近一次恢复尝试时间戳 / Timestamp of the last recovery attempt */
  lastAttemptAt?: number;
}

/**
 * 大文件下载提交标记管理器：负责持久化记录被中断的落盘路径，并在同步轮次结束后调度恢复下载。
 * Pending download-commit marker store: persists interrupted write paths and schedules recovery downloads.
 */
export class FileDownloadCommitStore implements SyncLifecycleParticipant {
  private commits: Map<string, string> | null = null;

  /**
   * 切换远端库或重新导入配置时清空全部中断下载标记
   * Clear all pending download commit markers on vault reset or config re-import.
   */
  onVaultReset(plugin: FastSync): void {
    this.clearAll(plugin);
  }

  /**
   * 获取当前实例的未完成下载写盘标记 Map（首次调用时从 localStorage 懒加载并缓存）
   * Get pending download commit markers (lazy-loaded from localStorage on first access).
   */
  private getCommits(plugin: FastSync): Map<string, string> {
    if (!this.commits) {
      // 标记存取失败不能影响正常的下载、删除和上传处理 / Marker storage failures must never break normal sync handling
      try {
        this.commits = plugin.localStorageManager.loadPending("pendingDownloadCommits");
      } catch (e) {
        dumpError("Failed to load pending download commits", e);
        this.commits = new Map<string, string>();
      }
    }
    return this.commits;
  }

  /**
   * 将内存中的标记持久化到 localStorage；为空时清除存储项
   * Persist in-memory markers to localStorage; clear the stored entry when empty.
   */
  private persist(plugin: FastSync, commits: Map<string, string>): void {
    try {
      if (commits.size > 0) plugin.localStorageManager.savePending("pendingDownloadCommits", commits);
      else plugin.localStorageManager.clearPending("pendingDownloadCommits");
    } catch (e) {
      dumpError("Failed to persist pending download commits", e);
    }
  }

  /**
   * 读取指定路径的未完成下载写盘元数据，不存在或解析失败时返回 null
   * Read pending commit metadata for a path, returning null if absent or malformed.
   */
  read(plugin: FastSync, path: string): DownloadCommitMeta | null {
    const raw = this.getCommits(plugin).get(normalizePath(path));
    if (!raw) return null;
    try {
      return JSON.parse(raw) as DownloadCommitMeta;
    } catch {
      return null;
    }
  }

  /**
   * 写入或更新指定路径的未完成下载写盘标记并持久化
   * Set or update the pending commit marker for a path and persist it.
   */
  mark(plugin: FastSync, path: string, meta: DownloadCommitMeta): void {
    const commits = this.getCommits(plugin);
    commits.set(normalizePath(path), JSON.stringify(meta));
    this.persist(plugin, commits);
  }

  /**
   * 清除指定路径的未完成下载写盘标记并在变更时持久化
   * Remove the pending commit marker for a path and persist if changed.
   */
  clear(plugin: FastSync, path: string): void {
    const commits = this.getCommits(plugin);
    if (commits.delete(normalizePath(path))) this.persist(plugin, commits);
  }

  /**
   * 将未完成下载写盘标记从旧路径迁移到新路径，可选合并更新元数据；旧路径无标记返回 false
   * Move a pending commit marker from oldPath to newPath with an optional metadata patch.
   */
  move(
    plugin: FastSync,
    oldPath: string,
    newPath: string,
    patch?: Partial<DownloadCommitMeta>,
  ): boolean {
    const normalizedOld = normalizePath(oldPath);
    const normalizedNew = normalizePath(newPath);
    const meta = this.read(plugin, normalizedOld);
    if (!meta) return false;
    const commits = this.getCommits(plugin);
    commits.delete(normalizedOld);
    commits.set(normalizedNew, JSON.stringify({ ...meta, ...patch }));
    this.persist(plugin, commits);
    return true;
  }

  /**
   * 重置所有标记的重试计数与冷却时间，但保留标记本身以继续防止残缺文件上传
   * Reset attempt counts and cooldown timestamps while keeping all markers intact.
   */
  resetAttempts(plugin: FastSync): void {
    const commits = this.getCommits(plugin);
    //111
    if (commits.size === 0) return;
    let changed = false;
    for (const [path, raw] of Array.from(commits.entries())) {
      try {
        const meta = JSON.parse(raw) as DownloadCommitMeta;
        if (meta.attempts !== undefined || meta.lastAttemptAt !== undefined) {
          delete meta.attempts;
          delete meta.lastAttemptAt;
          commits.set(path, JSON.stringify(meta));
          changed = true;
        }
      } catch {
        // 跳过损坏的记录，交给 recoverInterrupted 清理 / Skip malformed entry; recovery will clear it
      }
    }
    if (changed) this.persist(plugin, commits);
  }

  /**
   * 清空全部未完成下载写盘标记（内存与 localStorage 同步清空）
   * Clear all pending download commit markers from both memory and localStorage.
   */
  clearAll(plugin: FastSync): void {
    const commits = this.getCommits(plugin);
    if (commits.size === 0) return;
    commits.clear();
    this.persist(plugin, commits);
  }

  /**
   * 判断该路径上次下载写盘是否被打断（本地文件可能残缺）
   * Check whether the last download write to this path was interrupted.
   */
  hasPending(plugin: FastSync, path: string): boolean {
    return this.getCommits(plugin).has(normalizePath(path));
  }

  /**
   * 重新下载上次写盘被打断的附件（同步一轮结束后调用）。
   * 本地大小与哈希一致则仅补记缓存；否则通过回调请求服务端当前版本覆盖。
   *
   * Re-download attachments whose last write was interrupted (invoked after a sync round).
   * If local size and hash already match the record, only refresh the cache; otherwise trigger a download.
   */
  async recoverInterrupted(
    plugin: FastSync,
    triggerDownload: (msg: ReceiveFileSyncUpdateMessage, plugin: FastSync) => Promise<void>,
  ): Promise<number> {
    if (plugin.settings.syncEnabled == false) return 0;
    const commits = this.getCommits(plugin);
    if (commits.size === 0) return 0;
    let requested = 0;
    for (const path of Array.from(commits.keys())) {
      if (getPluginUnloading() || !plugin.settings.syncEnabled || plugin.isSyncing || plugin.syncState?.activeSyncContext) break;
      if (Array.from(plugin.fileDownloadSessions.values()).some((s) => normalizePath(s.path) === path)) continue;
      const meta = this.read(plugin, path);
      if (!meta) {
        this.clear(plugin, path);
        continue;
      }
      try {
        const stat = await plugin.app.vault.adapter.stat(path);
        if (stat?.type === "file" && stat.size === meta.size && meta.contentHash) {
          const localHash = await hashFileAsync(plugin.app, path);
          if (localHash === meta.contentHash) {
            plugin.fileHashManager.setFileHash(path, localHash, stat.mtime, stat.size);
            plugin.lastSyncMtime.set(path, stat.mtime);
            this.clear(plugin, path);
            dump(`Interrupted download was complete after all: ${path}`);
            continue;
          }
        }
      } catch (e) {
        dumpError(`Failed to check interrupted download: ${path}`, e);
      }

      const now = Date.now();
      const prevAttempts = meta.attempts || 0;
      // 超过 1 天冷却期后重置尝试计数，让中断下载可以自动重试，同时全程保留保护标记
      // Reset attempt count after the 1-day cooldown so interrupted downloads retry automatically while staying protected
      const attemptsExpired =
        prevAttempts >= MAX_DOWNLOAD_RECOVERY_ATTEMPTS &&
        meta.lastAttemptAt !== undefined &&
        now - meta.lastAttemptAt >= DOWNLOAD_RECOVERY_COOLDOWN_MS;
      const attempts = (attemptsExpired ? 0 : prevAttempts) + 1;
      if (attempts > MAX_DOWNLOAD_RECOVERY_ATTEMPTS) {
        // 多次重下仍未成功：保留标记（不上传可能残缺的本地文件），只记日志，1 天后再允许重新尝试
        // Still not recovered after several tries: keep the marker, log once, and retry after cooldown.
        if (attempts === MAX_DOWNLOAD_RECOVERY_ATTEMPTS + 1) {
          this.mark(plugin, path, { ...meta, attempts, lastAttemptAt: meta.lastAttemptAt ?? now });
          SyncLogManager.getInstance().addLog(
            "receive",
            "FileDownloadRecover",
            `Interrupted download could not be recovered after ${MAX_DOWNLOAD_RECOVERY_ATTEMPTS} tries; the local file is kept and not uploaded`,
            "error",
            path,
          );
        } else if (meta.lastAttemptAt === undefined) {
          // 兼容旧版本遗留的超限记录，补记冷却起点以便 1 天后自动恢复重试
          // Backfill cooldown timestamp for legacy exhausted markers so they can retry after 1 day
          this.mark(plugin, path, { ...meta, lastAttemptAt: now });
        }
        continue;
      }
      // 发起无 context 恢复下载前再次确认没有新一轮同步占用，避免回包被 context 过滤丢弃
      // Re-check before sending a contextless recovery download so a new sync round cannot drop it
      if (plugin.isSyncing || plugin.syncState?.activeSyncContext) break;
      this.mark(plugin, path, { ...meta, attempts, lastAttemptAt: now });
      SyncLogManager.getInstance().addLog(
        "receive",
        "FileDownloadRecover",
        "Previous download was interrupted while writing; downloading the file again",
        "success",
        path,
      );
      requested++;
      await triggerDownload(
        {
          vault: plugin.settings.vault,
          path,
          pathHash: hashContent(path),
          contentHash: meta.contentHash || "",
          size: meta.size,
          mtime: meta.mtime,
          ctime: meta.ctime,
          lastTime: 0,
        },
        plugin,
      );
    }
    return requested;
  }
}

/**
 * 读取指定分片数据（磁盘临时文件或内存分片）
 * Read a single downloaded chunk from temp disk storage or memory buffer.
 */
export async function readDownloadChunk(
  plugin: FastSync,
  session: FileDownloadSession,
  index: number,
): Promise<ArrayBuffer | undefined> {
  if (session.tempDir) {
    const chunkPath = normalizePath(`${session.tempDir}/${index}.bin`);
    if (await plugin.app.vault.adapter.exists(chunkPath)) {
      return await plugin.app.vault.adapter.readBinary(chunkPath);
    }
    return undefined;
  }
  return session.chunks?.get(index);
}

/**
 * 在写目标文件前确认所有分片均存在且总大小正确，避免用残缺下载覆盖本地文件
 * Confirm every chunk is present and total size matches before touching the target file.
 */
export async function checkDownloadChunks(plugin: FastSync, session: FileDownloadSession): Promise<string | null> {
  let total = 0;
  for (let i = 0; i < session.totalChunks; i++) {
    let size: number | undefined;
    if (session.tempDir) {
      const stat = await plugin.app.vault.adapter.stat(normalizePath(`${session.tempDir}/${i}.bin`));
      size = stat?.type === "file" ? stat.size : undefined;
    } else {
      size = session.chunks?.get(i)?.byteLength;
    }
    if (size === undefined) return `Missing downloaded chunk ${i}`;
    total += size;
  }
  if (total !== session.size) return `Downloaded file size mismatch: got ${total}, expected ${session.size}`;
  return null;
}

/**
 * 确保目标路径的父目录存在（并发创建时忽略“已存在”竞争异常）
 * Ensure the parent folder exists for a target path, ignoring concurrent-creation races.
 */
export async function ensureParentFolder(plugin: FastSync, normalizedPath: string): Promise<void> {
  const folder = normalizedPath.split("/").slice(0, -1).join("/");
  if (folder == "") return;
  if (plugin.app.vault.getFolderByPath(folder) != null) return;
  try {
    await plugin.app.vault.createFolder(folder);
  } catch (e) {
    // 并发竞争时只有一个调用成功，另一方忽略"已存在"错误
    // In concurrent race only one call succeeds; ignore "already exists" error
    if (!plugin.app.vault.getFolderByPath(folder)) throw e;
  }
}
