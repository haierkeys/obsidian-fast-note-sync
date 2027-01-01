import { blockAliasedRemoteMutation } from "./remote_path_guard";
import { TFolder, normalizePath } from "obsidian";

import { SyncEndData, FolderSyncRenameMessage } from "../utils/types";
import { hashContent, dump, dumpError, isFolderSyncPathExcluded, waitForFolderEmpty, checkAndNotifyCaseConflict, notifySyncFailureOnce } from "../utils/helpers";
import { SyncLogManager } from "./sync_log_manager";
import type FastSync from "../../main";


/**
 * Handle folder create or modify events.
 * 文件夹修改/创建事件处理。
 * @param folder Folder that was created or modified / 被创建或修改的文件夹
 * @param plugin Plugin instance / 插件实例
 * @param eventEnter Whether triggered from a vault event listener / 是否由 Vault 事件监听器触发
 */
export const folderModify = async function (folder: TFolder, plugin: FastSync, eventEnter: boolean = false) {
    if (plugin.settings.syncEnabled == false || plugin.settings.readonlySyncEnabled) return
    if (eventEnter && plugin.isIgnoredFile(folder.path)) return
    if (isFolderSyncPathExcluded(folder.path, plugin)) return

    await plugin.lockManager.withLock(folder.path, async () => {
        plugin.addIgnoredFile(folder.path)
        try {
            const now = Date.now();
            const data = {
                vault: plugin.settings.vault,
                path: folder.path,
                pathHash: hashContent(folder.path),
            }
            if (plugin.websocket?.useResourceCommit?.()) plugin.syncOutbox?.folderSent(normalizePath(folder.path))
            void plugin.websocket.SendMessage("FolderModify", data, undefined, () => {
                plugin.folderSnapshotManager.setFolderMtime(folder.path, now)
                plugin.syncOutbox?.folderCreated(normalizePath(folder.path))
            })
            dump(`Folder modify send`, data.path, data.pathHash)
        } finally {
            plugin.removeIgnoredFile(folder.path)
        }
    }, { maxRetries: 3, retryInterval: 50 });
}

/**
 * Handle folder delete events.
 * 文件夹删除事件处理。
 * @param folder Folder that was deleted / 被删除的文件夹
 * @param plugin Plugin instance / 插件实例
 * @param eventEnter Whether triggered from a vault event listener / 是否由 Vault 事件监听器触发
 */
export const folderDelete = async function (folder: TFolder, plugin: FastSync, eventEnter: boolean = false) {
    if (plugin.settings.syncEnabled == false || plugin.settings.readonlySyncEnabled) return
    if (eventEnter && plugin.isIgnoredFile(folder.path)) return
    if (isFolderSyncPathExcluded(folder.path, plugin)) return

    // Intercept echoed deletions triggered by inbound sync
    // 新增：删除拦截
    if (plugin.lastSyncPathDeleted.has(folder.path)) {
        dump(`Folder delete intercepted: ${folder.path}`)
        return
    }

    await plugin.lockManager.withLock(folder.path, async () => {
        plugin.addIgnoredFile(folder.path)
        try {
            const data = {
                vault: plugin.settings.vault,
                path: folder.path,
                pathHash: hashContent(folder.path),
            }
            if (plugin.websocket?.useResourceCommit?.()) plugin.syncOutbox?.folderSent(normalizePath(folder.path))
            void plugin.websocket.SendMessage("FolderDelete", data, undefined, () => {
                plugin.syncOutbox?.ackDelete(normalizePath(folder.path))
                plugin.folderSnapshotManager.removeFolder(folder.path)
            })
            dump(`Folder delete send`, folder.path)
        } finally {
            plugin.removeIgnoredFile(folder.path)
        }
    }, { maxRetries: 3, retryInterval: 50 });
}

/**
 * Send folder delete message by path string (for scenarios where TFolder object is unavailable, e.g., old path after rename).
 * 按路径字符串发送文件夹删除消息（用于无法获取 TFolder 对象的场景，如 rename 后旧路径已不存在）。
 * @param folderPath Folder path to delete / 要删除的文件夹路径
 * @param plugin Plugin instance / 插件实例
 */
export const folderDeleteByPath = async function (folderPath: string, plugin: FastSync) {
    if (plugin.settings.syncEnabled == false || plugin.settings.readonlySyncEnabled) return
    if (isFolderSyncPathExcluded(folderPath, plugin)) return
    if (plugin.lastSyncPathDeleted.has(folderPath)) return

    await plugin.lockManager.withLock(folderPath, async () => {
        plugin.addIgnoredFile(folderPath)
        try {
            const data = {
                vault: plugin.settings.vault,
                path: folderPath,
                pathHash: hashContent(folderPath),
            }
            if (plugin.websocket?.useResourceCommit?.()) plugin.syncOutbox?.folderSent(normalizePath(folderPath))
            void plugin.websocket.SendMessage("FolderDelete", data, undefined, () => {
                plugin.syncOutbox?.ackDelete(normalizePath(folderPath))
                plugin.folderSnapshotManager.removeFolder(folderPath)
            })
            dump('Folder delete by path send', folderPath)
        } finally {
            plugin.removeIgnoredFile(folderPath)
        }
    }, { maxRetries: 3, retryInterval: 50 });
}

/**
 * Handle folder rename events.
 * 文件夹重命名事件处理。
 * @param folder Renamed folder with its new path / 重命名后的文件夹对象（含新路径）
 * @param oldPath Previous folder path before rename / 重命名前的旧文件夹路径
 * @param plugin Plugin instance / 插件实例
 * @param eventEnter Whether triggered from a vault event listener / 是否由 Vault 事件监听器触发
 */
export const folderRename = async function (folder: TFolder, oldPath: string, plugin: FastSync, eventEnter: boolean = false) {
    if (plugin.settings.syncEnabled == false || plugin.settings.readonlySyncEnabled) return
    if (eventEnter && plugin.isIgnoredFile(folder.path)) return
    const newExcluded = isFolderSyncPathExcluded(folder.path, plugin)
    const oldExcluded = isFolderSyncPathExcluded(oldPath, plugin)

    // Cross-exclusion-boundary rename handling
    // 跨排除边界重命名处理
    if (newExcluded && !oldExcluded) {
        // Moving from normal folder to excluded folder: delete old path on server
        // 从正常文件夹移至排除文件夹：删除服务端旧路径
        void folderDeleteByPath(oldPath, plugin)
        return
    }
    if (!newExcluded && oldExcluded) {
        // Moving from excluded folder to normal folder: create new folder on server
        // 从排除文件夹移至正常文件夹：在服务端创建新文件夹
        void folderModify(folder, plugin, true)
        return
    }
    if (newExcluded && oldExcluded) {
        // Both paths excluded: do nothing
        // 两个路径均被排除：不处理
        return
    }

    // Intercept echoed renames triggered by inbound sync
    // 新增：重命名拦截
    if (plugin.lastSyncPathRenamed.has(folder.path)) {
        dump(`Folder rename intercepted: ${folder.path}`)
        return
    }

    await plugin.lockManager.withLock([oldPath, folder.path], async () => {
        plugin.addIgnoredFile(folder.path)
        try {
            const now = Date.now();
            const data = {
                vault: plugin.settings.vault,
                path: folder.path,
                pathHash: hashContent(folder.path),
                oldPath: oldPath,
                oldPathHash: hashContent(oldPath),
            }
            if (plugin.websocket?.useResourceCommit?.()) {
                plugin.syncOutbox?.sending(normalizePath(oldPath), normalizePath(folder.path))
                plugin.syncOutbox?.folderSent(normalizePath(folder.path))
            }
            void plugin.websocket.SendMessage("FolderRename", data, undefined, () => {
                plugin.syncOutbox?.ackMove(normalizePath(oldPath), normalizePath(folder.path))
                plugin.folderSnapshotManager.removeFolder(oldPath)
                plugin.folderSnapshotManager.setFolderMtime(folder.path, now)
            })
            dump(`Folder rename send`, data.path, data.pathHash)
        } finally {
            plugin.removeIgnoredFile(folder.path)
        }
    }, { maxRetries: 5, retryInterval: 50 });
}

/**
 * Handle inbound folder modify notifications from the server.
 * 接收服务端文件夹修改通知。
 * @param data Folder modify payload from server / 服务端文件夹修改消息载荷
 * @param plugin Plugin instance / 插件实例
 */
export const receiveFolderSyncModify = async function (data: { path: string, mtime?: number, lastTime?: number, pathHash?: string, pageIndex?: number }, plugin: FastSync) {
    if (plugin.settings.syncEnabled == false) return
    if (isFolderSyncPathExcluded(data.path, plugin)) {
        plugin.recordSyncCompleted('folder', data.pageIndex)
        return
    }
    dump(`Receive folder modify:`, data.path, data.pathHash)

    const normalizedPath = normalizePath(data.path)
    if (!plugin.app.vault.getAbstractFileByPath(normalizedPath) && plugin.syncOutbox?.deferPush(normalizedPath)) {
        plugin.recordSyncCompleted('folder', data.pageIndex)
        return
    }

    try {
        await plugin.lockManager.withLock(normalizedPath, async () => {
            plugin.addIgnoredFile(normalizedPath)
            try {
                const existingFolder = plugin.app.vault.getAbstractFileByPath(normalizedPath)
                if (!existingFolder) {
                    try {
                        await plugin.app.vault.createFolder(normalizedPath)
                    } catch (e) {
                        // In a concurrent race only one call succeeds; ignore only when the folder already exists, otherwise rethrow for unified logging and notice
                        // 并发竞争时只有一个调用成功，仅当目录已存在时忽略错误；否则抛给外层统一记账与通知
                        if (!plugin.app.vault.getAbstractFileByPath(normalizedPath)) throw e
                        dump(`Folder create ignored (already exists): ${normalizedPath}`, e)
                    }
                }
                plugin.folderSnapshotManager.setFolderMtime(normalizedPath, data.mtime || Date.now())
            } finally {
                window.setTimeout(() => {
                    plugin.removeIgnoredFile(normalizedPath)
                }, 500);
            }
        }, { maxRetries: 5, retryInterval: 100 });
    } catch (e) {
        dumpError(`[FastSync] Failed to receiveFolderSyncModify: ${normalizedPath}`, e);
        if (!checkAndNotifyCaseConflict(e, data.path, plugin, 'FolderModify')) {
            const message = e instanceof Error ? e.message : String(e);
            SyncLogManager.getInstance().addLog('receive', 'FolderModify', message, 'error', data.path);
            notifySyncFailureOnce(plugin, data.path, message);
        }
        plugin.folderSyncTasks.failed++
    } finally {
        // Update sync timestamp in real time, consistent with note side
        // 实时更新同步时间戳，与 note 端保持一致
        if (data.lastTime && data.lastTime > Number(plugin.localStorageManager.getMetadata("lastFolderSyncTime"))) {
            plugin.localStorageManager.setMetadata("lastFolderSyncTime", data.lastTime)
        }
        plugin.recordSyncCompleted('folder', data.pageIndex)
    }
}

/**
 * Handle inbound folder delete notifications from the server.
 * 接收服务端文件夹删除通知。
 * @param data Folder delete payload from server / 服务端文件夹删除消息载荷
 * @param plugin Plugin instance / 插件实例
 */
export const receiveFolderSyncDelete = async function (data: { path: string, lastTime?: number, pathHash?: string, pageIndex?: number }, plugin: FastSync) {
    if (plugin.settings.syncEnabled == false) return
    if (isFolderSyncPathExcluded(data.path, plugin)) {
        plugin.recordSyncCompleted('folder', data.pageIndex)
        return
    }
    dump(`Receive folder delete:`, data.path, data.pathHash)

    const normalizedPath = normalizePath(data.path)

    try {
        await plugin.lockManager.withLock(normalizedPath, async () => {
            const folder = plugin.app.vault.getAbstractFileByPath(normalizedPath)
            if (folder instanceof TFolder) {
                if (blockAliasedRemoteMutation(plugin, folder, data.path, "FolderDelete")) return
                plugin.addIgnoredFile(normalizedPath)
                try {
                    // Check and wait until all files inside the folder are removed before deleting
                    // 必须检测并等到目录里的所有文件数量为 0 之后再执行
                    const isEmpty = await waitForFolderEmpty(normalizedPath, plugin);
                    if (!isEmpty) {
                        // Folder still non-empty after timeout (e.g. pending downloads or new user files);
                        // skip the delete instead of force-recursing, wait for next sync round
                        // 超时后目录仍非空（可能有文件未下载完或用户新建了文件），放弃本次删除，
                        // 避免强制递归删除误删用户数据；等待下一轮同步重新判定
                        dump(`[FastSync] Folder not empty after wait, skip delete: ${normalizedPath}`);
                        SyncLogManager.getInstance().addLog('receive', 'FolderDeleteSkipped', `目录非空，跳过删除，等待下轮同步: ${normalizedPath}`, 'cancelled', data.path);
                        return
                    }
                    // Parent folder may have been removed while waiting; avoid using a stale TFolder reference.
                    // 等待期间父目录可能已被清理，不再使用过期的目录对象。
                    const currentFolder = plugin.app.vault.getAbstractFileByPath(normalizedPath)
                    if (!currentFolder) {
                        plugin.folderSnapshotManager.removeFolder(normalizedPath)
                        return
                    }
                    if (currentFolder !== folder) return
                    // Track the path about to be deleted to suppress echoed delete events
                    // 记录待删除路径
                    if (blockAliasedRemoteMutation(plugin, folder, data.path, "FolderDelete")) return
                    plugin.lastSyncPathDeleted.add(normalizedPath)
                    try {
                        await plugin.app.fileManager.trashFile(folder)
                    } catch (e) {
                        const missing = (e as { code?: string })?.code === "ENOENT"
                            || (e instanceof Error && /\bENOENT\b/.test(e.message))
                        // Treat ENOENT as idempotent success only when the path is confirmed gone; rethrow other errors.
                        // 仅在确认路径已消失时将 ENOENT 视为成功，其余错误保留。
                        if (!missing || await plugin.app.vault.adapter.exists(normalizedPath)) throw e
                    }
                    plugin.folderSnapshotManager.removeFolder(normalizedPath)
                } finally {
                    window.setTimeout(() => {
                        plugin.removeIgnoredFile(normalizedPath)
                        plugin.lastSyncPathDeleted.delete(normalizedPath)
                    }, 500);
                }
            }
        }, { maxRetries: 10, retryInterval: 200 });
    } catch (e) {
        dumpError(`[FastSync] Failed to receiveFolderSyncDelete: ${normalizedPath}`, e);
        const message = e instanceof Error ? e.message : String(e);
        SyncLogManager.getInstance().addLog('receive', 'FolderDelete', message, 'error', data.path);
        notifySyncFailureOnce(plugin, data.path, message);
        plugin.folderSyncTasks.failed++
    } finally {
        // Update sync timestamp in real time, consistent with note side
        // 实时更新同步时间戳，与 note 端保持一致
        if (data.lastTime && data.lastTime > Number(plugin.localStorageManager.getMetadata("lastFolderSyncTime"))) {
            plugin.localStorageManager.setMetadata("lastFolderSyncTime", data.lastTime)
        }
        plugin.recordSyncCompleted('folder', data.pageIndex)
    }
}

/**
 * Handle inbound folder rename notifications from the server.
 * 接收服务端文件夹重命名通知。
 * @param data Folder rename payload from server / 服务端文件夹重命名消息载荷
 * @param plugin Plugin instance / 插件实例
 */
export const receiveFolderSyncRename = async function (data: FolderSyncRenameMessage, plugin: FastSync) {
    if (plugin.settings.syncEnabled == false) return
    if (isFolderSyncPathExcluded(data.path, plugin) || isFolderSyncPathExcluded(data.oldPath, plugin)) {
        plugin.recordSyncCompleted('folder', data.pageIndex)
        return
    }

    dump(`Receive folder rename:`, data.oldPath, "->", data.path)

    const normalizedOldPath = normalizePath(data.oldPath)
    const normalizedNewPath = normalizePath(data.path)

    try {
        await plugin.lockManager.withLock([normalizedOldPath, normalizedNewPath], async () => {
            const folder = plugin.app.vault.getAbstractFileByPath(normalizedOldPath)
            if (folder instanceof TFolder) {
                if (blockAliasedRemoteMutation(plugin, folder, data.oldPath, "FolderRename")) return
                if (blockAliasedRemoteMutation(plugin, plugin.app.vault.getAbstractFileByPath(normalizedNewPath), data.path, "FolderRename")) return
                plugin.addIgnoredFile(normalizedNewPath)
                plugin.addIgnoredFile(normalizedOldPath)

                // Record the new path to suppress echoed rename events
                // 记录新路径
                plugin.lastSyncPathRenamed.add(normalizedNewPath)

                try {
                    const target = plugin.app.vault.getAbstractFileByPath(normalizedNewPath)
                    if (target && target !== folder) {
                        await plugin.app.fileManager.trashFile(target)
                    }

                    await plugin.app.vault.rename(folder, normalizedNewPath)
                    plugin.folderSnapshotManager.removeFolder(normalizedOldPath)
                    plugin.folderSnapshotManager.setFolderMtime(normalizedNewPath, data.mtime || Date.now())
                } finally {
                    window.setTimeout(() => {
                        plugin.removeIgnoredFile(normalizedNewPath)
                        plugin.removeIgnoredFile(normalizedOldPath)
                        plugin.lastSyncPathRenamed.delete(normalizedNewPath)
                    }, 500);
                }
            } else {
                const target = plugin.app.vault.getAbstractFileByPath(normalizedNewPath)
                if (!target) {
                    try {
                        await plugin.app.vault.createFolder(normalizedNewPath)
                    } catch (e) {
                        // In a concurrent race only one call succeeds; ignore only when the folder already exists, otherwise rethrow for unified logging and notice
                        // 并发竞争时只有一个调用成功，仅当目录已存在时忽略错误；否则抛给外层统一记账与通知
                        if (!plugin.app.vault.getAbstractFileByPath(normalizedNewPath)) throw e
                        dump(`Folder create ignored (already exists): ${normalizedNewPath}`, e)
                    }
                    plugin.folderSnapshotManager.setFolderMtime(normalizedNewPath, data.mtime || Date.now())
                }
            }
        }, { maxRetries: 10, retryInterval: 100 });
    } catch (e) {
        dumpError(`[FastSync] Failed to receiveFolderSyncRename: ${normalizedOldPath} -> ${normalizedNewPath}`, e);
        if (!checkAndNotifyCaseConflict(e, data.path, plugin, 'FolderRename')) {
            const message = e instanceof Error ? e.message : String(e);
            SyncLogManager.getInstance().addLog('receive', 'FolderRename', message, 'error', data.path);
            notifySyncFailureOnce(plugin, data.path, message);
        }
        plugin.folderSyncTasks.failed++
    } finally {
        // Update sync timestamp in real time, consistent with note side
        // 实时更新同步时间戳，与 note 端保持一致
        if (data.lastTime && data.lastTime > Number(plugin.localStorageManager.getMetadata("lastFolderSyncTime"))) {
            plugin.localStorageManager.setMetadata("lastFolderSyncTime", data.lastTime)
        }
        plugin.recordSyncCompleted('folder', data.pageIndex)
    }
}

/**
 * Handle inbound folder sync end notification.
 * 接收文件夹同步结束通知。
 * @param data Raw folder sync end payload / 原始文件夹同步结束消息载荷
 * @param plugin Plugin instance / 插件实例
 */
export const receiveFolderSyncEnd = async function (data: unknown, plugin: FastSync) {
    if (plugin.settings.syncEnabled == false) return
    dump(`Receive folder end:`, data)

    const syncData = data as SyncEndData
    // Update task stats for progress bar
    // 更新任务统计信息，用于进度条计算
    plugin.folderSyncTasks.needUpload = syncData.needUploadCount || 0
    plugin.folderSyncTasks.needModify = syncData.needModifyCount || 0
    plugin.folderSyncTasks.needSyncMtime = syncData.needSyncMtimeCount || 0
    plugin.folderSyncTasks.needDelete = syncData.needDeleteCount || 0

    // Unconditionally update lastFolderSyncTime to cover all async server-side ops after this sync round (e.g., SyncResourceFID)
    // 无条件更新 lastFolderSyncTime，确保包含服务端本轮同步后的所有异步操作（如 SyncResourceFID）
    plugin.localStorageManager.setMetadata("lastFolderSyncTime", syncData.lastTime)
    // A scan takes a folder as synced only if its snapshot time is before lastFolderSyncTime, which comes from
    // the server's clock. With a slightly fast local clock, every folder just reported would be reported again
    // in each round and broadcast to all other devices, so use the server's time here.
    // 扫描时，快照时间早于 lastFolderSyncTime 才算已同步，而后者是服务端时钟。本机时钟稍快时，刚报过的文件夹
    // 下一轮又会全部重报，服务端再逐个广播给其他设备，所以改用服务端时间
    const reported = plugin.syncState.reportedFolderPaths
    plugin.syncState.reportedFolderPaths = []
    if (syncData.lastTime > 0) {
        plugin.folderSnapshotManager.setFolderMtimes(reported.filter(path => plugin.folderSnapshotManager.getMtime(path) !== null), syncData.lastTime - 1)
    }
    plugin.syncTypeCompleteCount++
}
