import { blockAliasedRemoteMutation } from "./remote_path_guard";
import { TFolder, normalizePath } from "obsidian";

import { SyncEndData, FolderSyncRenameMessage } from "../utils/types";
import { hashContent, dump, dumpError, isFolderSyncPathExcluded, waitForFolderEmpty, checkAndNotifyCaseConflict } from "../utils/helpers";
import { SyncLogManager } from "./sync_log_manager";
import type FastSync from "../../main";


/**
 * 文件夹修改/创建事件处理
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
            void plugin.websocket.SendMessage("FolderModify", data, undefined, () => {
                plugin.folderSnapshotManager.setFolderMtime(folder.path, now)
            })
            dump(`Folder modify send`, data.path, data.pathHash)
        } finally {
            plugin.removeIgnoredFile(folder.path)
        }
    }, { maxRetries: 3, retryInterval: 50 });
}

/**
 * 文件夹删除事件处理
 */
export const folderDelete = async function (folder: TFolder, plugin: FastSync, eventEnter: boolean = false) {
    if (plugin.settings.syncEnabled == false || plugin.settings.readonlySyncEnabled) return
    if (eventEnter && plugin.isIgnoredFile(folder.path)) return
    if (isFolderSyncPathExcluded(folder.path, plugin)) return

    // --- 新增：删除拦截 ---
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
            void plugin.websocket.SendMessage("FolderDelete", data, undefined, () => {
                plugin.folderSnapshotManager.removeFolder(folder.path)
            })
            dump(`Folder delete send`, folder.path)
        } finally {
            plugin.removeIgnoredFile(folder.path)
        }
    }, { maxRetries: 3, retryInterval: 50 });
}

/**
 * 按路径字符串发送文件夹删除消息（用于无法获取 TFolder 对象的场景，如 rename 后旧路径已不存在）
 * Send folder delete message by path string (for scenarios where TFolder object is unavailable, e.g., old path after rename)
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
            void plugin.websocket.SendMessage("FolderDelete", data, undefined, () => {
                plugin.folderSnapshotManager.removeFolder(folderPath)
            })
            dump('Folder delete by path send', folderPath)
        } finally {
            plugin.removeIgnoredFile(folderPath)
        }
    }, { maxRetries: 3, retryInterval: 50 });
}

/**
 * 文件夹重命名事件处理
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

    // --- 新增：重命名拦截 ---
    if (plugin.lastSyncPathRenamed.has(folder.path)) {
        dump(`Folder rename intercepted: ${folder.path}`)
        return
    }

    await plugin.lockManager.withLock(folder.path, async () => {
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
            void plugin.websocket.SendMessage("FolderRename", data, undefined, () => {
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
 * 接收服务端文件夹修改通知
 */
export const receiveFolderSyncModify = async function (data: { path: string, mtime?: number, lastTime?: number, pathHash?: string, pageIndex?: number }, plugin: FastSync) {
    if (plugin.settings.syncEnabled == false) return
    if (isFolderSyncPathExcluded(data.path, plugin)) {
        plugin.recordSyncCompleted('folder', data.pageIndex)
        return
    }
    dump(`Receive folder modify:`, data.path, data.pathHash)

    const normalizedPath = normalizePath(data.path)

    try {
        await plugin.lockManager.withLock(normalizedPath, async () => {
            plugin.addIgnoredFile(normalizedPath)
            try {
                const existingFolder = plugin.app.vault.getAbstractFileByPath(normalizedPath)
                if (!existingFolder) {
                    try {
                        await plugin.app.vault.createFolder(normalizedPath)
                    } catch (e) {
                        if (!checkAndNotifyCaseConflict(e, data.path, plugin, 'FolderModify')) {
                            // 文件夹可能因并发创建已存在（Linux 上会抛 "Folder already exists"），忽略此错误
                            // Folder may already exist due to concurrent creation (Linux throws "Folder already exists"), ignore
                            dump(`Folder create ignored (may already exist): ${normalizedPath}`, e)
                        }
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
            SyncLogManager.getInstance().addLog('receive', 'FolderModify', e instanceof Error ? e.message : String(e), 'error', data.path);
        }
        plugin.folderSyncTasks.failed++
    } finally {
        // 实时更新同步时间戳，与 note 端保持一致
        // Update sync timestamp in real time, consistent with note side
        if (data.lastTime && data.lastTime > Number(plugin.localStorageManager.getMetadata("lastFolderSyncTime"))) {
            plugin.localStorageManager.setMetadata("lastFolderSyncTime", data.lastTime)
        }
        plugin.recordSyncCompleted('folder', data.pageIndex)
    }
}

/**
 * 接收服务端文件夹删除通知
 */
export const receiveFolderSyncDelete = async function (data: { path: string, lastTime?: number, pathHash?: string, pageIndex?: number }, plugin: FastSync) {
    if (plugin.settings.syncEnabled == false) return
    if (isFolderSyncPathExcluded(data.path, plugin)) {
        plugin.recordSyncCompleted('folder', data.pageIndex)
        return
    }
    dump(`Receive folder deletion record:`, data.path, data.pathHash)

    const normalizedPath = normalizePath(data.path)

    try {
        const result = await plugin.lockManager.withLock(normalizedPath, async () => {
            const folder = plugin.app.vault.getAbstractFileByPath(normalizedPath)
            if (folder instanceof TFolder) {
                if (blockAliasedRemoteMutation(plugin, folder, data.path, "FolderDelete")) return
                plugin.addIgnoredFile(normalizedPath)
                try {
                    // 必须检测并等到 目录里的所有文件数量 为 0 之后再执行
                    const isEmpty = await waitForFolderEmpty(normalizedPath, plugin);
                    const current = plugin.app.vault.getAbstractFileByPath(normalizedPath)
                    if (!current) {
                        plugin.folderSyncTasks.alreadyAbsent = (plugin.folderSyncTasks.alreadyAbsent ?? 0) + 1
                        plugin.folderSnapshotManager.removeFolder(normalizedPath)
                        return
                    }
                    if (current !== folder || !isEmpty || folder.children.length > 0) {
                        // 超时后目录仍非空（可能有文件未下载完或用户新建了文件），放弃本次删除，
                        // 避免强制递归删除误删用户数据；等待下一轮同步重新判定
                        // Folder still non-empty after timeout (e.g. pending downloads or new user files);
                        // skip the delete instead of force-recursing, wait for next sync round
                        dump(`[FastSync] Folder changed or not empty after wait, skip delete: ${normalizedPath}`);
                        SyncLogManager.getInstance().addLog('receive', 'FolderDeleteSkipped', `目录已变化或非空，跳过删除，等待下轮同步: ${normalizedPath}`, 'cancelled', data.path);
                        return
                    }
                    // 记录待删除路径
                    if (blockAliasedRemoteMutation(plugin, folder, data.path, "FolderDelete")) return
                    plugin.lastSyncPathDeleted.add(normalizedPath)
                    let alreadyAbsent = false
                    try {
                        await plugin.app.vault.trash(folder, false)
                    } catch (error) {
                        const missing = (error as { code?: string } | null)?.code === "ENOENT" ||
                            (error instanceof Error && /\bENOENT\b/.test(error.message))
                        if (!missing) throw error
                        alreadyAbsent = true
                    }
                    if (await plugin.app.vault.adapter.exists(normalizedPath)) {
                        throw new Error("Could not move folder to trash")
                    }
                    if (alreadyAbsent) {
                        plugin.folderSyncTasks.alreadyAbsent = (plugin.folderSyncTasks.alreadyAbsent ?? 0) + 1
                    } else {
                        plugin.folderSyncTasks.deleted = (plugin.folderSyncTasks.deleted ?? 0) + 1
                        SyncLogManager.getInstance().addLog('receive', 'FolderSyncDelete', undefined, 'success', data.path,
                            undefined, { skipPersist: true })
                    }
                    plugin.folderSnapshotManager.removeFolder(normalizedPath)
                } finally {
                    window.setTimeout(() => {
                        plugin.removeIgnoredFile(normalizedPath)
                        plugin.lastSyncPathDeleted.delete(normalizedPath)
                    }, 500);
                }
            } else if (!folder) {
                plugin.folderSyncTasks.alreadyAbsent = (plugin.folderSyncTasks.alreadyAbsent ?? 0) + 1
            }
        }, { maxRetries: 10, retryInterval: 200 });
        if (result === null) throw new Error("Could not lock folder for deletion")
    } catch (e) {
        dumpError(`[FastSync] Failed to receiveFolderSyncDelete: ${normalizedPath}`, e);
        SyncLogManager.getInstance().addLog('receive', 'FolderDelete', e instanceof Error ? e.message : String(e), 'error', data.path);
        plugin.folderSyncTasks.failed++
    } finally {
        // 实时更新同步时间戳，与 note 端保持一致
        // Update sync timestamp in real time, consistent with note side
        if (data.lastTime && data.lastTime > Number(plugin.localStorageManager.getMetadata("lastFolderSyncTime"))) {
            plugin.localStorageManager.setMetadata("lastFolderSyncTime", data.lastTime)
        }
        plugin.recordSyncCompleted('folder', data.pageIndex)
    }
}

/**
 * 接收服务端文件夹重命名通知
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
        await plugin.lockManager.withLock(normalizedNewPath, async () => {
            const folder = plugin.app.vault.getAbstractFileByPath(normalizedOldPath)
            if (folder instanceof TFolder) {
                if (blockAliasedRemoteMutation(plugin, folder, data.oldPath, "FolderRename")) return
                if (blockAliasedRemoteMutation(plugin, plugin.app.vault.getAbstractFileByPath(normalizedNewPath), data.path, "FolderRename")) return
                plugin.addIgnoredFile(normalizedNewPath)
                plugin.addIgnoredFile(normalizedOldPath)

                // 记录新路径
                plugin.lastSyncPathRenamed.add(normalizedNewPath)

                try {
                    const target = plugin.app.vault.getAbstractFileByPath(normalizedNewPath)
                    if (target && target !== folder) {
                        await plugin.app.vault.trash(target, false)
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
                        if (!checkAndNotifyCaseConflict(e, data.path, plugin, 'FolderRename')) {
                            dump(`Folder create ignored (may already exist): ${normalizedNewPath}`, e)
                        }
                    }
                    plugin.folderSnapshotManager.setFolderMtime(normalizedNewPath, data.mtime || Date.now())
                }
            }
        }, { maxRetries: 10, retryInterval: 100 });
    } catch (e) {
        dumpError(`[FastSync] Failed to receiveFolderSyncRename: ${normalizedOldPath} -> ${normalizedNewPath}`, e);
        if (!checkAndNotifyCaseConflict(e, data.path, plugin, 'FolderRename')) {
            SyncLogManager.getInstance().addLog('receive', 'FolderRename', e instanceof Error ? e.message : String(e), 'error', data.path);
        }
        plugin.folderSyncTasks.failed++
    } finally {
        // 实时更新同步时间戳，与 note 端保持一致
        // Update sync timestamp in real time, consistent with note side
        if (data.lastTime && data.lastTime > Number(plugin.localStorageManager.getMetadata("lastFolderSyncTime"))) {
            plugin.localStorageManager.setMetadata("lastFolderSyncTime", data.lastTime)
        }
        plugin.recordSyncCompleted('folder', data.pageIndex)
    }
}

/**
 * 接收文件夹同步结束通知
 */
export const receiveFolderSyncEnd = async function (data: unknown, plugin: FastSync) {
    if (plugin.settings.syncEnabled == false) return
    dump(`Receive folder end:`, data)

    const syncData = data as SyncEndData
    // 更新任务统计信息，用于进度条计算 (Update task stats for progress bar)
    plugin.folderSyncTasks.needUpload = syncData.needUploadCount || 0
    plugin.folderSyncTasks.needModify = syncData.needModifyCount || 0
    plugin.folderSyncTasks.needSyncMtime = syncData.needSyncMtimeCount || 0
    plugin.folderSyncTasks.needDelete = syncData.needDeleteCount || 0

    // 无条件更新 lastFolderSyncTime，确保包含服务端本轮同步后的所有异步操作（如 SyncResourceFID）
    // Unconditionally update lastFolderSyncTime to cover all async server-side ops after this sync round (e.g., SyncResourceFID)
    plugin.localStorageManager.setMetadata("lastFolderSyncTime", syncData.lastTime)
    plugin.syncTypeCompleteCount++
}
