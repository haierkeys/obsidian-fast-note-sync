import { normalizePath } from "obsidian";
import { FileDownloadSession } from "../../utils/types";
import type FastSync from "../../../main";
import type { SyncLifecycleParticipant } from "../sync_runtime";
import { getPluginUnloading } from "./file_runtime";

/**
 * Download commit guard. A download may only overwrite the local path if, at commit time, it is
 * still the newest request for that path in the current connection and the local file has not
 * changed, been deleted or gained pending local work since the request was sent. Only file
 * stats are captured (after the concurrency slot is held), so no file is read ahead of time.
 * 下载提交竞态守卫：仅当下载在提交时仍是该路径在当前连接上的最新请求，
 * 且本地文件自发起请求以来未被修改、删除或产生待处理本地变更时，才允许覆盖落盘。
 * 只在拿到并发槽位后记录文件 stat，不提前读盘。
 */
export class FileDownloadGuard implements SyncLifecycleParticipant {
  private readonly owners = new Map<string, object>();
  private epoch = 0;

  /**
   * Invalidate all in-flight downloads when the WebSocket disconnects.
   * 断线时作废所有已发出的下载请求。
   */
  onDisconnect(): void {
    this.invalidate();
  }

  /**
   * Invalidate all in-flight downloads on manual cancelSync.
   * 手动取消同步时作废所有已发出的下载请求。
   */
  onCancel(): void {
    this.invalidate();
  }

  /**
   * Bump epoch and clear owner registrations so stale downloads can never commit.
   * 递增代次并清空所有权映射，使旧连接的下载会话无法再提交落盘。
   */
  invalidate(): void {
    this.epoch++;
    this.owners.clear();
  }

  /**
   * Register ownership for a download request and snapshot the current local file stats.
   * 为新下载请求登记所有权并捕获当前本地文件 stat 快照。
   * @param plugin Plugin instance / 插件实例
   * @param path Target file path / 目标文件路径
   * @returns Captured commit guard snapshot / 捕获的提交守卫快照
   */
  capture(plugin: FastSync, path: string): NonNullable<FileDownloadSession["commitGuard"]> {
    const owner = {};
    this.owners.set(path, owner);
    const file = plugin.app.vault.getFileByPath(normalizePath(path));
    return {
      owner,
      epoch: this.epoch,
      file,
      mtime: file?.stat.mtime,
      size: file?.stat.size,
    };
  }

  /**
   * Release path ownership if this session still owns it.
   * 释放会话仍持有的路径所有权。
   * @param session Download session releasing ownership / 要释放所有权的下载会话
   */
  release(session: FileDownloadSession): void {
    if (session.commitGuard && this.owners.get(session.path) === session.commitGuard.owner) {
      this.owners.delete(session.path);
    }
  }

  /**
   * Assert that the download session is still eligible to commit to disk.
   * 断言下载会话当前仍可安全提交落盘。
   * @param plugin Plugin instance / 插件实例
   * @param session Download session to validate / 待校验的下载会话
   */
  /**
   * Redirects a running download to the path a server rename gave it. Ownership moves with the session, and the
   * commit compares against the file now at the new path; a session that was already superseded stays superseded.
   * 服务端重命名把进行中的下载转到新路径：所有权随会话迁移，并改为与新路径上的文件比较；已被取代的会话仍保持取代状态。
   */
  move(plugin: FastSync, session: FileDownloadSession, newPath: string): void {
    const guard = session.commitGuard;
    if (guard && this.owners.get(session.path) === guard.owner) {
      this.owners.delete(session.path);
      this.owners.set(newPath, guard.owner);
      const file = plugin.app.vault.getFileByPath(normalizePath(newPath));
      guard.file = file;
      guard.mtime = file?.stat.mtime;
      guard.size = file?.stat.size;
    }
    session.path = newPath;
  }

  assertCommittable(plugin: FastSync, session: FileDownloadSession): void {
    const guard = session.commitGuard;
    if (!guard) return;
    if (
      getPluginUnloading() ||
      plugin.settings.syncEnabled === false ||
      plugin.fileDownloadSessions.get(session.sessionId) !== session ||
      this.owners.get(session.path) !== guard.owner ||
      this.epoch !== guard.epoch
    ) {
      throw new Error("Download superseded by a newer request, cancellation or reconnect");
    }
    if (
      plugin.pendingUploadHashes.has(session.path) ||
      plugin.pendingDeleteFilePaths.has(session.path) ||
      plugin.pendingFileDeleteAcks.has(session.path)
    ) {
      throw new Error("Download skipped: local change pending upload or deletion");
    }
    const current = plugin.app.vault.getFileByPath(normalizePath(session.path));
    if (current !== guard.file || current?.stat.mtime !== guard.mtime || current?.stat.size !== guard.size) {
      throw new Error("Download skipped: local file changed during download");
    }
  }

  /**
   * Check again after creating the parent folder. Nothing has been written yet, so drop the
   * in-progress marker on failure to protect any file the user created meanwhile.
   * 建目录后再检查一次；此时尚未写入内容，若失败则撤掉进行中标记，
   * 避免标记旁边若是用户刚新建的文件，恢复流程会把它当成残缺文件覆盖。
   * @param plugin Plugin instance / 插件实例
   * @param session Download session to validate / 待校验的下载会话
   * @param path Target file path / 目标文件路径
   * @param commit Mutable commit marker state / 可变的提交标记状态
   * @param clearCommit Callback to clear the pending commit marker / 清除待提交标记的回调
   */
  assertCreateCommittable(
    plugin: FastSync,
    session: FileDownloadSession,
    path: string,
    commit: { marked: boolean },
    clearCommit: (plugin: FastSync, path: string) => void,
  ): void {
    try {
      this.assertCommittable(plugin, session);
    } catch (e) {
      if (commit.marked) {
        clearCommit(plugin, path);
        commit.marked = false;
      }
      throw e;
    }
  }
}
