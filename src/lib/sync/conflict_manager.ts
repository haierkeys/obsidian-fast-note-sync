import { normalizePath } from "obsidian";
import { dump, dumpError, getPluginDir, hashContent } from "../utils/helpers";
import type FastSync from "../../main";

/** 冲突备份路径集合 / Resolved paths for conflict backup files */
export interface ConflictBackupPaths {
  /** conflict-notes 目录路径 / Path to the conflict-notes directory */
  conflictDir: string;
  /** 归一化后的笔记路径 / Normalized vault-relative note path */
  normalizedPath: string;
  /** base 备份文件路径 / Path to the .base.md backup file */
  baseBackupPath: string;
  /** remote 备份文件路径 / Path to the .remote.md backup file */
  remoteBackupPath: string;
}

/**
 * 获取插件目录下的 conflict-notes 冲突备份目录路径
 * Get the conflict-notes backup directory under the plugin directory.
 */
export function getConflictDir(plugin: FastSync): string {
  return `${getPluginDir(plugin)}/conflict-notes`;
}

/**
 * 计算指定笔记对应的 base/remote 备份文件路径（附加路径哈希防止同名碰撞）
 * Compute the .base.md and .remote.md backup paths for a note (suffixed with path hash to avoid collisions).
 */
export function getConflictBackupPaths(plugin: FastSync, notePath: string): ConflictBackupPaths {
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
 * 写入冲突备份文件（remote 始终覆盖为最新远端内容；base 可显式写入或仅在缺失时按回调生成）
 * Write conflict backup files (remote is always updated; base is either written explicitly or created lazily if missing).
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
 * 读取指定笔记已保存的 base/remote 冲突备份内容（缺失时返回空字符串）
 * Read saved base/remote conflict backup contents for a note (empty string if missing).
 */
export async function readConflictBackups(
  plugin: FastSync,
  notePath: string,
): Promise<{ baseContent: string; remoteContent: string }> {
  const paths = getConflictBackupPaths(plugin, notePath);
  const adapter = plugin.app.vault.adapter;
  let baseContent = "";
  let remoteContent = "";
  if (await adapter.exists(paths.baseBackupPath)) {
    baseContent = await adapter.read(paths.baseBackupPath);
  }
  if (await adapter.exists(paths.remoteBackupPath)) {
    remoteContent = await adapter.read(paths.remoteBackupPath);
  }
  return { baseContent, remoteContent };
}

/**
 * 清理指定笔记的冲突备份文件；若 conflict-notes 目录已空则顺手移除（忽略 Windows EBUSY）
 * Remove backup files for a resolved conflict path and remove the empty directory if possible (ignoring Windows EBUSY).
 */
export async function clearConflictBackupsForPath(plugin: FastSync, notePath: string): Promise<void> {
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
        // Ignore EBUSY/locked folder error, keeping empty folder is harmless / 忽略文件夹繁忙/锁定错误，保留空文件夹无害
      }
    }
  }
}

/**
 * 同步开始前清理残留的 conflict-notes 备份文件，保留仍在 conflictedPaths 中的未解决备份（#276）
 * Clear stale conflict-notes backup files before a sync round while keeping backups for unresolved conflicts (#276).
 */
export async function pruneStaleConflictBackups(plugin: FastSync): Promise<void> {
  const adapter = plugin.app.vault.adapter;
  const conflictDir = getConflictDir(plugin);
  try {
    if (!(await adapter.exists(conflictDir))) return;
    const files = await adapter.list(conflictDir);
    const keep = new Set<string>();
    for (const p of plugin.syncState.conflictedPaths) {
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
 * 将路径标记为未解决冲突并持久化、刷新状态栏角标
 * Mark a path as conflicted, persist conflictedPaths, and refresh the status bar badge.
 */
export function markConflictPath(plugin: FastSync, notePath: string): void {
  const normalizedPath = normalizePath(notePath);
  plugin.syncState.conflictedPaths.add(normalizedPath);
  plugin.syncState.newConflictedPathsThisRound.add(normalizedPath);
  plugin.localStorageManager.setConflictedPaths(plugin.syncState.conflictedPaths);
  plugin.statusBarManager.updateConflictBadge();
}

/**
 * 移除单条冲突记录并持久化、刷新状态栏角标
 * Remove a single conflict record, persist conflictedPaths, and refresh the status bar badge.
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
 * 安全写入冲突备份（吞掉并记录 IO 异常，避免打断主同步流程）
 * Safely write conflict backups, logging I/O failures without interrupting sync.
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
