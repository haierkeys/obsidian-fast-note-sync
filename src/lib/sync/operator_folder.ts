import { TFolder, normalizePath } from "obsidian";

import { SyncEndData, FolderSyncRenameMessage } from "../utils/types";
import { hashContent, dump, dumpError, isFolderSyncPathExcluded, waitForFolderEmpty, vaultDelete, checkAndNotifyCaseConflict, ensureParentFolder } from "../utils/helpers";
import { SyncLogManager } from "./sync_log_manager";
import type FastSync from "../../main";

function isNotFoundError(error: unknown): boolean {
    if (!error) return false;
    if (typeof error === "object" && "code" in error) {
        const rawCode = (error as { code?: unknown }).code;
        if (typeof rawCode === "string" && rawCode.toUpperCase() === "ENOENT") {
            return true;
        }
    }
    const msg = (error instanceof Error ? error.message : typeof error === "string" ? error : "").toLowerCase();
    return msg.includes("enoent") || msg.includes("no such file") || msg.includes("does not exist") || msg.includes("not found");
}

function advanceLastFolderSyncTime(plugin: FastSync, lastTime?: number): void {
    if (lastTime && lastTime > Number(plugin.localStorageManager.getMetadata("lastFolderSyncTime"))) {
        plugin.localStorageManager.setMetadata("lastFolderSyncTime", lastTime);
    }
}

/**
 * 文件夹修改/创建事件处理
 */
export const folderModify = async function (folder: TFolder, plugin: FastSync, eventEnter: boolean = false) {
    if (plugin.settings.syncEnabled == false || plugin.settings.readonlySyncEnabled) return;
    const normalizedPath = normalizePath(folder.path);
    if (eventEnter && plugin.isIgnoredFile(normalizedPath)) return;
    if (isFolderSyncPathExcluded(normalizedPath, plugin)) return;

    await plugin.lockManager.withLock(normalizedPath, async () => {
        plugin.addIgnoredFile(normalizedPath);
        try {
            const now = Date.now();
            const data = {
                vault: plugin.settings.vault,
                path: normalizedPath,
                pathHash: hashContent(normalizedPath),
            };
            void plugin.websocket.SendMessage("FolderModify", data, undefined, () => {
                plugin.folderSnapshotManager.setFolderMtime(normalizedPath, now);
            });
            dump(`Folder modify send`, data.path, data.pathHash);
        } finally {
            plugin.removeIgnoredFile(normalizedPath);
        }
    }, { maxRetries: 3, retryInterval: 50 });
};

/**
 * 文件夹删除事件处理
 */
export const folderDelete = async function (folder: TFolder, plugin: FastSync, eventEnter: boolean = false) {
    if (plugin.settings.syncEnabled == false || plugin.settings.readonlySyncEnabled) return;
    const normalizedPath = normalizePath(folder.path);
    if (eventEnter && plugin.isIgnoredFile(normalizedPath)) return;
    if (isFolderSyncPathExcluded(normalizedPath, plugin)) return;

    // --- 新增：删除拦截 ---
    if (plugin.lastSyncPathDeleted.has(normalizedPath)) {
        dump(`Folder delete intercepted: ${normalizedPath}`);
        return;
    }

    await plugin.lockManager.withLock(normalizedPath, async () => {
        plugin.addIgnoredFile(normalizedPath);
        try {
            const data = {
                vault: plugin.settings.vault,
                path: normalizedPath,
                pathHash: hashContent(normalizedPath),
            };
            void plugin.websocket.SendMessage("FolderDelete", data, undefined, () => {
                plugin.folderSnapshotManager.removeFolder(normalizedPath);
            });
            dump(`Folder delete send`, normalizedPath);
        } finally {
            plugin.removeIgnoredFile(normalizedPath);
        }
    }, { maxRetries: 3, retryInterval: 50 });
};

/**
 * 按路径字符串发送文件夹删除消息（用于无法获取 TFolder 对象的场景，如 rename 后旧路径已不存在）
 * Send folder delete message by path string (for scenarios where TFolder object is unavailable, e.g., old path after rename)
 */
export const folderDeleteByPath = async function (folderPath: string, plugin: FastSync) {
    if (plugin.settings.syncEnabled == false || plugin.settings.readonlySyncEnabled) return;
    const normalizedPath = normalizePath(folderPath);
    if (isFolderSyncPathExcluded(normalizedPath, plugin)) return;
    if (plugin.lastSyncPathDeleted.has(normalizedPath)) return;

    await plugin.lockManager.withLock(normalizedPath, async () => {
        plugin.addIgnoredFile(normalizedPath);
        try {
            const data = {
                vault: plugin.settings.vault,
                path: normalizedPath,
                pathHash: hashContent(normalizedPath),
            };
            void plugin.websocket.SendMessage("FolderDelete", data, undefined, () => {
                plugin.folderSnapshotManager.removeFolder(normalizedPath);
            });
            dump('Folder delete by path send', normalizedPath);
        } finally {
            plugin.removeIgnoredFile(normalizedPath);
        }
    }, { maxRetries: 3, retryInterval: 50 });
};

/**
 * 文件夹重命名事件处理
 */
export const folderRename = async function (folder: TFolder, oldPath: string, plugin: FastSync, eventEnter: boolean = false) {
    if (plugin.settings.syncEnabled == false || plugin.settings.readonlySyncEnabled) return;
    const normalizedNewPath = normalizePath(folder.path);
    const normalizedOldPath = normalizePath(oldPath);
    if (eventEnter && plugin.isIgnoredFile(normalizedNewPath)) return;
    const newExcluded = isFolderSyncPathExcluded(normalizedNewPath, plugin);
    const oldExcluded = isFolderSyncPathExcluded(normalizedOldPath, plugin);

    // Cross-exclusion-boundary rename handling
    // 跨排除边界重命名处理
    if (newExcluded && !oldExcluded) {
        // Moving from normal folder to excluded folder: delete old path on server
        // 从正常文件夹移至排除文件夹：删除服务端旧路径
        void folderDeleteByPath(normalizedOldPath, plugin);
        return;
    }
    if (!newExcluded && oldExcluded) {
        // Moving from excluded folder to normal folder: create new folder on server
        // 从排除文件夹移至正常文件夹：在服务端创建新文件夹
        void folderModify(folder, plugin, true);
        return;
    }
    if (newExcluded && oldExcluded) {
        // Both paths excluded: do nothing
        // 两个路径均被排除：不处理
        return;
    }

    // --- 新增：重命名拦截 ---
    if (plugin.lastSyncPathRenamed.has(normalizedNewPath)) {
        dump(`Folder rename intercepted: ${normalizedNewPath}`);
        return;
    }

    await plugin.lockManager.withLock(normalizedNewPath, async () => {
        plugin.addIgnoredFile(normalizedNewPath);
        try {
            const now = Date.now();
            const data = {
                vault: plugin.settings.vault,
                path: normalizedNewPath,
                pathHash: hashContent(normalizedNewPath),
                oldPath: normalizedOldPath,
                oldPathHash: hashContent(normalizedOldPath),
            };
            void plugin.websocket.SendMessage("FolderRename", data, undefined, () => {
                plugin.folderSnapshotManager.removeFolder(normalizedOldPath);
                plugin.folderSnapshotManager.setFolderMtime(normalizedNewPath, now);
            });
            dump(`Folder rename send`, data.path, data.pathHash);
        } finally {
            plugin.removeIgnoredFile(normalizedNewPath);
        }
    }, { maxRetries: 5, retryInterval: 50 });
};

/**
 * 接收服务端文件夹修改通知
 */
export const receiveFolderSyncModify = async function (data: { path: string, mtime?: number, lastTime?: number, pathHash?: string, pageIndex?: number }, plugin: FastSync) {
    if (plugin.settings.syncEnabled == false) return;
    const normalizedPath = normalizePath(data.path);
    if (isFolderSyncPathExcluded(normalizedPath, plugin)) {
        plugin.recordSyncCompleted('folder', data.pageIndex);
        return;
    }
    dump(`Receive folder modify:`, normalizedPath, data.pathHash);

    try {
        await plugin.lockManager.withLock(normalizedPath, async () => {
            plugin.addIgnoredFile(normalizedPath);
            try {
                const existingFolder = plugin.app.vault.getAbstractFileByPath(normalizedPath);
                if (!existingFolder) {
                    try {
                        await plugin.app.vault.createFolder(normalizedPath);
                    } catch (e) {
                        if (checkAndNotifyCaseConflict(e, normalizedPath, plugin, 'FolderModify')) {
                            throw e;
                        }
                        if (!plugin.app.vault.getFolderByPath(normalizedPath)) {
                            throw e;
                        }
                        // 文件夹因并发创建已存在（Linux 上会抛 "Folder already exists"），视为成功
                        dump(`Folder create ignored (already exists): ${normalizedPath}`, e);
                    }
                }
                plugin.folderSnapshotManager.setFolderMtime(normalizedPath, data.mtime || Date.now());
                advanceLastFolderSyncTime(plugin, data.lastTime);
            } finally {
                window.setTimeout(() => {
                    plugin.removeIgnoredFile(normalizedPath);
                }, 500);
            }
        }, { maxRetries: 5, retryInterval: 100 });
    } catch (e) {
        dumpError(`[FastSync] Failed to receiveFolderSyncModify: ${normalizedPath}`, e);
        if (!checkAndNotifyCaseConflict(e, normalizedPath, plugin, 'FolderModify')) {
            SyncLogManager.getInstance().addLog('receive', 'FolderModify', e instanceof Error ? e.message : String(e), 'error', normalizedPath);
        }
        plugin.folderSyncTasks.failed++;
    } finally {
        plugin.recordSyncCompleted('folder', data.pageIndex);
    }
};

/**
 * 接收服务端文件夹删除通知
 */
export const receiveFolderSyncDelete = async function (data: { path: string, lastTime?: number, pathHash?: string, pageIndex?: number }, plugin: FastSync) {
    if (plugin.settings.syncEnabled == false) return;
    const normalizedPath = normalizePath(data.path);
    if (isFolderSyncPathExcluded(normalizedPath, plugin)) {
        plugin.recordSyncCompleted('folder', data.pageIndex);
        return;
    }
    dump(`Receive folder delete:`, normalizedPath, data.pathHash);

    try {
        await plugin.lockManager.withLock(normalizedPath, async () => {
            const folder = plugin.app.vault.getAbstractFileByPath(normalizedPath);
            if (folder instanceof TFolder) {
                plugin.addIgnoredFile(normalizedPath);
                try {
                    // 必须检测并等到目录里的所有文件数量为 0 之后再执行
                    const isEmpty = await waitForFolderEmpty(normalizedPath, plugin);
                    if (!isEmpty) {
                        // 超时后目录仍非空（可能有文件未下载完或用户新建了文件），放弃本次删除，
                        // 避免强制递归删除误删用户数据；不推进 lastFolderSyncTime，等待下一轮同步重新判定
                        dump(`[FastSync] Folder not empty after wait, skip delete: ${normalizedPath}`);
                        SyncLogManager.getInstance().addLog('receive', 'FolderDeleteSkipped', `目录非空，跳过删除，等待下轮同步: ${normalizedPath}`, 'cancelled', normalizedPath);
                        return;
                    }
                    // 重新确认文件夹仍然存在
                    const latestFolder = plugin.app.vault.getAbstractFileByPath(normalizedPath);
                    if (latestFolder instanceof TFolder) {
                        plugin.lastSyncPathDeleted.add(normalizedPath);
                        try {
                            await vaultDelete(plugin.app.vault, latestFolder, true);
                        } catch (deleteErr) {
                            // Issue #257: 删除时若目录已被系统/父目录删除（ENOENT），视为幂等成功
                            if (isNotFoundError(deleteErr) || !plugin.app.vault.getAbstractFileByPath(normalizedPath)) {
                                dump(`[FastSync] Folder already gone (ENOENT), treating delete as idempotent success: ${normalizedPath}`);
                            } else {
                                throw deleteErr;
                            }
                        }
                    }
                    plugin.folderSnapshotManager.removeFolder(normalizedPath);
                    advanceLastFolderSyncTime(plugin, data.lastTime);
                } finally {
                    window.setTimeout(() => {
                        plugin.removeIgnoredFile(normalizedPath);
                        plugin.lastSyncPathDeleted.delete(normalizedPath);
                    }, 500);
                }
            } else {
                // 目录已不存在，视为幂等成功并清理快照
                plugin.folderSnapshotManager.removeFolder(normalizedPath);
                advanceLastFolderSyncTime(plugin, data.lastTime);
            }
        }, { maxRetries: 10, retryInterval: 200 });
    } catch (e) {
        dumpError(`[FastSync] Failed to receiveFolderSyncDelete: ${normalizedPath}`, e);
        SyncLogManager.getInstance().addLog('receive', 'FolderDelete', e instanceof Error ? e.message : String(e), 'error', normalizedPath);
        plugin.folderSyncTasks.failed++;
    } finally {
        plugin.recordSyncCompleted('folder', data.pageIndex);
    }
};

/**
 * 接收服务端文件夹重命名通知
 */
export const receiveFolderSyncRename = async function (data: FolderSyncRenameMessage, plugin: FastSync) {
    if (plugin.settings.syncEnabled == false) return;
    const normalizedOldPath = normalizePath(data.oldPath);
    const normalizedNewPath = normalizePath(data.path);
    if (isFolderSyncPathExcluded(normalizedNewPath, plugin) || isFolderSyncPathExcluded(normalizedOldPath, plugin)) {
        plugin.recordSyncCompleted('folder', data.pageIndex);
        return;
    }

    if (normalizedOldPath === normalizedNewPath) {
        dump(`Receive folder rename skipped (same path): ${normalizedNewPath}`);
        advanceLastFolderSyncTime(plugin, data.lastTime);
        plugin.recordSyncCompleted('folder', data.pageIndex);
        return;
    }

    dump(`Receive folder rename:`, normalizedOldPath, "->", normalizedNewPath);

    try {
        await plugin.lockManager.withLock(normalizedNewPath, async () => {
            const folder = plugin.app.vault.getAbstractFileByPath(normalizedOldPath);
            if (folder instanceof TFolder) {
                plugin.addIgnoredFile(normalizedNewPath);
                plugin.addIgnoredFile(normalizedOldPath);

                // 记录新路径
                plugin.lastSyncPathRenamed.add(normalizedNewPath);

                try {
                    const target = plugin.app.vault.getAbstractFileByPath(normalizedNewPath);
                    if (target && target !== folder) {
                        if (target instanceof TFolder) {
                            // 绝不强制递归删除非空目标目录，防止误删用户数据
                            const isEmpty = await waitForFolderEmpty(normalizedNewPath, plugin);
                            if (!isEmpty) {
                                dump(`[FastSync] Target folder not empty, skip rename: ${normalizedOldPath} -> ${normalizedNewPath}`);
                                SyncLogManager.getInstance().addLog('receive', 'FolderRenameSkipped', `目标目录非空，跳过重命名: ${normalizedOldPath} -> ${normalizedNewPath}`, 'cancelled', normalizedNewPath);
                                return;
                            }
                            await vaultDelete(plugin.app.vault, target, true);
                        } else {
                            await vaultDelete(plugin.app.vault, target, true);
                        }
                    }

                    await ensureParentFolder(plugin, normalizedNewPath);
                    await plugin.app.vault.rename(folder, normalizedNewPath);
                    plugin.folderSnapshotManager.removeFolder(normalizedOldPath);
                    plugin.folderSnapshotManager.setFolderMtime(normalizedNewPath, data.mtime || Date.now());
                    advanceLastFolderSyncTime(plugin, data.lastTime);
                } finally {
                    window.setTimeout(() => {
                        plugin.removeIgnoredFile(normalizedNewPath);
                        plugin.removeIgnoredFile(normalizedOldPath);
                        plugin.lastSyncPathRenamed.delete(normalizedNewPath);
                    }, 500);
                }
            } else {
                plugin.addIgnoredFile(normalizedNewPath);
                try {
                    const target = plugin.app.vault.getAbstractFileByPath(normalizedNewPath);
                    if (!target) {
                        try {
                            await plugin.app.vault.createFolder(normalizedNewPath);
                        } catch (e) {
                            if (checkAndNotifyCaseConflict(e, normalizedNewPath, plugin, 'FolderRename')) {
                                throw e;
                            }
                            if (!plugin.app.vault.getFolderByPath(normalizedNewPath)) {
                                throw e;
                            }
                            dump(`Folder create ignored (already exists): ${normalizedNewPath}`, e);
                        }
                    }
                    plugin.folderSnapshotManager.removeFolder(normalizedOldPath);
                    plugin.folderSnapshotManager.setFolderMtime(normalizedNewPath, data.mtime || Date.now());
                    advanceLastFolderSyncTime(plugin, data.lastTime);
                } finally {
                    window.setTimeout(() => {
                        plugin.removeIgnoredFile(normalizedNewPath);
                    }, 500);
                }
            }
        }, { maxRetries: 10, retryInterval: 100 });
    } catch (e) {
        dumpError(`[FastSync] Failed to receiveFolderSyncRename: ${normalizedOldPath} -> ${normalizedNewPath}`, e);
        if (!checkAndNotifyCaseConflict(e, normalizedNewPath, plugin, 'FolderRename')) {
            SyncLogManager.getInstance().addLog('receive', 'FolderRename', e instanceof Error ? e.message : String(e), 'error', normalizedNewPath);
        }
        plugin.folderSyncTasks.failed++;
    } finally {
        plugin.recordSyncCompleted('folder', data.pageIndex);
    }
};

/**
 * 接收文件夹修改确认 ACK，推进 lastFolderSyncTime
 */
export const receiveFolderModifyAck = function (data: { lastTime?: number; path?: string }, plugin: FastSync) {
    advanceLastFolderSyncTime(plugin, data?.lastTime);
};

/**
 * 接收文件夹重命名确认 ACK，推进 lastFolderSyncTime
 */
export const receiveFolderRenameAck = function (data: { lastTime?: number; path?: string }, plugin: FastSync) {
    advanceLastFolderSyncTime(plugin, data?.lastTime);
};

/**
 * 接收文件夹删除确认 ACK，推进 lastFolderSyncTime
 */
export const receiveFolderDeleteAck = function (data: { lastTime?: number; path?: string }, plugin: FastSync) {
    advanceLastFolderSyncTime(plugin, data?.lastTime);
};

/**
 * 接收文件夹同步结束通知
 */
export const receiveFolderSyncEnd = async function (data: unknown, plugin: FastSync) {
    if (plugin.settings.syncEnabled == false) return;
    dump(`Receive folder end:`, data);

    const syncData = data as SyncEndData;
    // 更新任务统计信息，用于进度条计算 (Update task stats for progress bar)
    plugin.folderSyncTasks.needUpload = syncData.needUploadCount || 0;
    plugin.folderSyncTasks.needModify = syncData.needModifyCount || 0;
    plugin.folderSyncTasks.needSyncMtime = syncData.needSyncMtimeCount || 0;
    plugin.folderSyncTasks.needDelete = syncData.needDeleteCount || 0;

    const totalTasks = plugin.folderSyncTasks.needUpload + plugin.folderSyncTasks.needModify + plugin.folderSyncTasks.needSyncMtime + plugin.folderSyncTasks.needDelete;
    // 仅当本轮无待执行任务时立即推进 lastFolderSyncTime；存在待执行任务时由 checkSyncCompletion 在无失败完成后统一推进
    if (totalTasks === 0 && syncData.lastTime) {
        advanceLastFolderSyncTime(plugin, syncData.lastTime);
    }
    plugin.syncTypeCompleteCount++;
};
