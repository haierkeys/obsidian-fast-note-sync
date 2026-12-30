import { normalizePath } from "obsidian";
import { isExternalDocumentPath, dump, dumpError, getPluginDir, hashContent } from "../utils/helpers";
import type FastSync from "../../main";

const isExternalPath = (path: string) =>
  typeof isExternalDocumentPath === "function" && isExternalDocumentPath(path);

/**
 * Resolved paths for conflict backup files.
 * 冲突备份路径集合。
 */
export interface ConflictBackupPaths {
  /**
   * Path to the conflict-notes directory.
   * conflict-notes 目录路径。
   */
  conflictDir: string;
  /**
   * Normalized vault-relative note path.
   * 归一化后的笔记路径。
   */
  normalizedPath: string;
  /**
   * Path to the .base.md backup file.
   * base 备份文件路径。
   */
  baseBackupPath: string;
  /**
   * Path to the .remote.md backup file.
   * remote 备份文件路径。
   */
  remoteBackupPath: string;
}

/**
 * Get the conflict-notes backup directory under the plugin directory.
 * 获取插件目录下的 conflict-notes 冲突备份目录路径。
 * @param plugin Plugin instance / 插件实例
 * @returns Conflict backup directory path / 冲突备份目录路径
 */
export function getConflictDir(plugin: FastSync): string {
  return `${getPluginDir(plugin)}/conflict-notes`;
}

/**
 * Compute the .base.md and .remote.md backup paths for a note (suffixed with path hash to avoid collisions).
 * 计算指定笔记对应的 base/remote 备份文件路径（附加路径哈希防止同名碰撞）。
 * @param plugin Plugin instance / 插件实例
 * @param notePath Vault-relative note path / 库内相对笔记路径
 * @returns Resolved backup file paths / 解析后的备份文件路径集合
 */
export function getConflictBackupPaths(plugin: FastSync, notePath: string): ConflictBackupPaths {
  if (isExternalPath(notePath)) throw new Error("External conflict path");
  const normalizedPath = normalizePath(notePath);
  const conflictDir = getConflictDir(plugin);
  const safeName = normalizedPath.replace(/\.md$/, "").replace(/[/\\]/g, "_");
  const pathHash = hashContent(normalizedPath);
  const stem = `${conflictDir}/${safeName}_${pathHash}`;
  return {
    conflictDir,
    normalizedPath,
    baseBackupPath: `${stem}.base.md`,
    remoteBackupPath: `${stem}.remote.md`,
  };
}

/**
 * Write conflict backup files (remote is always updated; base is either written explicitly or created lazily if missing).
 * 写入冲突备份文件（remote 始终覆盖为最新远端内容；base 可显式写入或仅在缺失时按回调生成）。
 * @param plugin Plugin instance / 插件实例
 * @param notePath Vault-relative note path / 库内相对笔记路径
 * @param options Backup contents and optional lazy base loader / 备份内容及可选的延迟 base 生成回调
 * @returns Resolved backup file paths / 解析后的备份文件路径集合
 */
export async function writeConflictBackups(
  plugin: FastSync,
  notePath: string,
  options: {
    remoteContent: string;
    baseContent?: string;
    createBaseIfMissing?: () => Promise<string>;
  },
): Promise<ConflictBackupPaths> {
  const paths = getConflictBackupPaths(plugin, notePath);
  const adapter = plugin.app.vault.adapter;
  if (!(await adapter.exists(paths.conflictDir))) {
    await adapter.mkdir(paths.conflictDir);
  }
  await adapter.write(paths.remoteBackupPath, options.remoteContent);
  if (options.baseContent !== undefined) {
    await adapter.write(paths.baseBackupPath, options.baseContent);
  } else if (options.createBaseIfMissing && !(await adapter.exists(paths.baseBackupPath))) {
    const content = await options.createBaseIfMissing();
    await adapter.write(paths.baseBackupPath, content);
  }
  return paths;
}

/**
 * Read saved base/remote conflict backup contents for a note (empty string if missing).
 * 读取指定笔记已保存的 base/remote 冲突备份内容（缺失时返回空字符串）。
 * @param plugin Plugin instance / 插件实例
 * @param notePath Vault-relative note path / 库内相对笔记路径
 * @returns Saved base and remote contents / 已保存的 base 与 remote 内容
 */
export async function readConflictBackups(
  plugin: FastSync,
  notePath: string,
): Promise<{ baseContent: string; remoteContent: string; remoteUnreadable: boolean; remoteExists: boolean }> {
  const paths = getConflictBackupPaths(plugin, notePath);
  const adapter = plugin.app.vault.adapter;
  const readBackup = async (path: string) => {
    try {
      if (!await adapter.exists(path)) return { text: "", exists: false, unreadable: false };
      const text = await adapter.read(path);
      const unreadable = !text && ((await adapter.stat(path))?.size ?? 0) > 0;
      return { text, exists: true, unreadable };
    } catch {
      return { text: "", exists: true, unreadable: true };
    }
  };
  const base = await readBackup(paths.baseBackupPath);
  const remote = await readBackup(paths.remoteBackupPath);
  return { baseContent: base.text, remoteContent: remote.text, remoteUnreadable: remote.unreadable, remoteExists: remote.exists };
}

/**
 * Remove backup files for a resolved conflict path and remove the empty directory if possible (ignoring Windows EBUSY).
 * 清理指定笔记的冲突备份文件；若 conflict-notes 目录已空则顺手移除（忽略 Windows EBUSY）。
 * @param plugin Plugin instance / 插件实例
 * @param notePath Vault-relative note path / 库内相对笔记路径
 */
export async function clearConflictBackupsForPath(plugin: FastSync, notePath: string): Promise<void> {
  if (isExternalPath(notePath)) return;
  const paths = getConflictBackupPaths(plugin, notePath);
  const adapter = plugin.app.vault.adapter;
  const deletePromises: Promise<void>[] = [];
  if (await adapter.exists(paths.baseBackupPath)) {
    deletePromises.push(adapter.remove(paths.baseBackupPath));
  }
  if (await adapter.exists(paths.remoteBackupPath)) {
    deletePromises.push(adapter.remove(paths.remoteBackupPath));
  }
  await Promise.all(deletePromises);

  if (await adapter.exists(paths.conflictDir)) {
    const files = await adapter.list(paths.conflictDir);
    if (files && files.files.length === 0 && files.folders.length === 0) {
      try {
        await adapter.rmdir(paths.conflictDir, true);
      } catch {
        // Ignore EBUSY/locked folder error, keeping empty folder is harmless.
        // 忽略文件夹繁忙或锁定错误，保留空文件夹无害。
      }
    }
  }
}

/**
 * Clear stale conflict-notes backup files before a sync round while keeping backups for unresolved conflicts (#276).
 * 同步开始前清理残留的 conflict-notes 备份文件，保留仍在 conflictedPaths 中的未解决备份（#276）。
 * @param plugin Plugin instance / 插件实例
 */
export async function pruneStaleConflictBackups(plugin: FastSync): Promise<void> {
  const adapter = plugin.app.vault.adapter;
  const conflictDir = getConflictDir(plugin);
  try {
    // Drop any external document paths that may have leaked into conflictedPaths before computing backup paths.
    // 在计算备份路径前，先清理可能残留在 conflictedPaths 中的外部文档路径。
    const externalPaths: string[] = [];
    for (const p of plugin.syncState.conflictedPaths) {
      if (isExternalPath(p)) {
        externalPaths.push(p);
      }
    }
    if (externalPaths.length > 0) {
      for (const p of externalPaths) {
        plugin.syncState.conflictedPaths.delete(p);
        plugin.syncState.newConflictedPathsThisRound?.delete(p);
      }
      plugin.localStorageManager?.setConflictedPaths(plugin.syncState.conflictedPaths);
      plugin.statusBarManager?.updateConflictBadge();
    }

    if (!(await adapter.exists(conflictDir))) return;
    const files = await adapter.list(conflictDir);
    const keep = new Set<string>();
    for (const p of plugin.syncState.conflictedPaths) {
      if (isExternalPath(p)) continue;
      const paths = getConflictBackupPaths(plugin, p);
      keep.add(paths.baseBackupPath);
      keep.add(paths.remoteBackupPath);
    }
    const deletePromises: Promise<void>[] = [];
    if (files && files.files) {
      for (const f of files.files) {
        if (keep.has(f)) continue;
        deletePromises.push(adapter.remove(f));
      }
    }
    await Promise.all(deletePromises);
  } catch (e) {
    dump("Failed to clear conflict-notes folder:", e);
  }
}

/**
 * Mark a path as conflicted, persist conflictedPaths, and refresh the status bar badge.
 * 将路径标记为未解决冲突并持久化、刷新状态栏角标。
 * @param plugin Plugin instance / 插件实例
 * @param notePath Vault-relative note path / 库内相对笔记路径
 */
export function markConflictPath(plugin: FastSync, notePath: string): void {
  if (isExternalPath(notePath)) return;
  const normalizedPath = normalizePath(notePath);
  plugin.syncState.conflictedPaths.add(normalizedPath);
  plugin.syncState.newConflictedPathsThisRound.add(normalizedPath);
  plugin.localStorageManager.setConflictedPaths(plugin.syncState.conflictedPaths);
  plugin.statusBarManager.updateConflictBadge();
  plugin.syncOutbox?.conflict(normalizedPath);
}

/**
 * Remove a single conflict record, persist conflictedPaths, and refresh the status bar badge.
 * 移除单条冲突记录并持久化、刷新状态栏角标。
 * @param plugin Plugin instance / 插件实例
 * @param notePath Vault-relative note path / 库内相对笔记路径
 * @returns True if the path was previously marked conflicted / 若路径原先处于冲突状态则返回 true
 */
export function clearConflictPath(plugin: FastSync, notePath: string): boolean {
  const normalizedPath = normalizePath(notePath);
  return plugin.syncState.dropConflict(
    normalizedPath,
    (paths) => plugin.localStorageManager.setConflictedPaths(paths),
    () => plugin.statusBarManager.updateConflictBadge(),
  );
}

/**
 * Safely write conflict backups, logging I/O failures without interrupting sync.
 * 安全写入冲突备份（吞掉并记录 IO 异常，避免打断主同步流程）。
 * @param plugin Plugin instance / 插件实例
 * @param notePath Vault-relative note path / 库内相对笔记路径
 * @param options Backup contents and optional lazy base loader / 备份内容及可选的延迟 base 生成回调
 * @param logContext Error log prefix / 错误日志上下文前缀
 */
export async function safeWriteConflictBackups(
  plugin: FastSync,
  notePath: string,
  options: {
    remoteContent: string;
    baseContent?: string;
    createBaseIfMissing?: () => Promise<string>;
  },
  logContext: string,
): Promise<void> {
  try {
    const paths = await writeConflictBackups(plugin, notePath, options);
    dump(`[FastSync] Updated remote backup file for conflict: ${paths.remoteBackupPath}`);
  } catch (err) {
    dumpError(logContext, err);
  }
}
