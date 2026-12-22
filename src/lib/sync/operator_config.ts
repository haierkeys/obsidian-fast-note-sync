import { normalizePath, App } from "obsidian";

import { hashContent, dump, dumpError, configIsPathExcluded, getSafeCtime, isPathInConfigSyncDirs, showSyncNotice, isInWhitelist, hashFileAsync, checkAndNotifyCaseConflict } from "../utils/helpers";
import { SyncLogManager } from "./sync_log_manager";
import { ReceiveMessage, ReceiveMtimeMessage, ReceivePathMessage, SyncEndData } from "../utils/types";
import type FastSync from "../../main";
import { $ } from "../../i18n/lang";


/**
 * 排除监听文件的常量（针对 .obsidian 根目录）
 */
export const CONFIG_ROOT_FILES_EXCLUDE = ["workspace.json", "workspace-mobile.json"]
export const CONFIG_PLUGIN_EXTS_TO_WATCH = [".json", ".js", ".css"]
export const CONFIG_THEME_EXTS_TO_WATCH = [".css", ".json"]


/**
 * 配置操作函数导出
 */

let reloadTimer: number | null = null
const pendingConfigUpdates: Map<string, string> = new Map()

interface SentConfigUploadSnapshot {
    hash: string;
    mtime: number;
    size: number;
}

const MAX_SENT_CONFIG_UPLOADS_PER_PATH = 32;

// 记录每次实际发出的 SettingModify 内容快照，供 Ack 确认时判断本地配置是否又被修改
// Record each sent SettingModify snapshot so Ack can detect local edits made while it was in flight
const sentConfigUploads = new WeakMap<FastSync, Map<string, SentConfigUploadSnapshot[]>>();
const configUploadFollowupTimers = new WeakMap<FastSync, Map<string, number>>();

const getSentConfigUploads = (plugin: FastSync): Map<string, SentConfigUploadSnapshot[]> => {
    let map = sentConfigUploads.get(plugin);
    if (!map) {
        map = new Map();
        sentConfigUploads.set(plugin, map);
    }
    return map;
};

const recordSentConfigUpload = (plugin: FastSync, path: string, hash: string, mtime: number, size: number): void => {
    const map = getSentConfigUploads(plugin);
    let queue = map.get(path);
    if (!queue) {
        queue = [];
        map.set(path, queue);
    }
    queue.push({ hash, mtime, size });
    if (queue.length > MAX_SENT_CONFIG_UPLOADS_PER_PATH) {
        queue.splice(0, queue.length - MAX_SENT_CONFIG_UPLOADS_PER_PATH);
    }
};

const takeSentConfigUpload = (plugin: FastSync, path: string): SentConfigUploadSnapshot | undefined => {
    const map = sentConfigUploads.get(plugin);
    const queue = map?.get(path);
    if (!map || !queue || queue.length === 0) return undefined;
    const snapshot = queue.shift();
    if (queue.length === 0) map.delete(path);
    return snapshot;
};

const hasSentConfigUpload = (plugin: FastSync, path: string, hash: string): boolean => {
    const queue = sentConfigUploads.get(plugin)?.get(path);
    return queue ? queue.some((snapshot) => snapshot.hash === hash) : false;
};

const clearConfigFollowupTimer = (plugin: FastSync, path: string): void => {
    const timers = configUploadFollowupTimers.get(plugin);
    const timerId = timers?.get(path);
    if (timers && timerId !== undefined) {
        window.clearTimeout(timerId);
        timers.delete(path);
        if (timers.size === 0) configUploadFollowupTimers.delete(plugin);
    }
};

const clearConfigUploadPathGuard = (plugin: FastSync, path: string): void => {
    const map = sentConfigUploads.get(plugin);
    if (map) {
        map.delete(path);
        if (map.size === 0) sentConfigUploads.delete(plugin);
    }
    clearConfigFollowupTimer(plugin, path);
};

/** 清理插件实例的所有配置上传快照与补传定时器（断线、取消同步或卸载时调用） */
export const cleanupConfigUploadGuards = (plugin: FastSync): void => {
    const timers = configUploadFollowupTimers.get(plugin);
    if (timers) {
        for (const timerId of timers.values()) window.clearTimeout(timerId);
        timers.clear();
        configUploadFollowupTimers.delete(plugin);
    }
    sentConfigUploads.delete(plugin);
};

const confirmConfigBaselineWithoutCache = (plugin: FastSync, path: string, hash: string): void => {
    const manager = plugin.configHashManager;
    if (!manager || !manager.isReady()) return;
    const baselineWriter = manager as typeof manager & { setBaselineHash?: (path: string, hash: string) => void };
    if (typeof baselineWriter.setBaselineHash === "function") {
        baselineWriter.setBaselineHash(path, hash);
    } else {
        manager.setFileHash(path, hash, 0, 0);
    }
};

const scheduleConfigUploadFollowup = (plugin: FastSync, path: string): void => {
    let timers = configUploadFollowupTimers.get(plugin);
    if (!timers) {
        timers = new Map();
        configUploadFollowupTimers.set(plugin, timers);
    }
    if (timers.has(path)) return;
    const timerId = window.setTimeout(() => {
        const activeTimers = configUploadFollowupTimers.get(plugin);
        if (activeTimers?.get(path) === timerId) {
            activeTimers.delete(path);
            if (activeTimers.size === 0) configUploadFollowupTimers.delete(plugin);
        }
        const prefix = plugin.localStorageManager.syncPathPrefix;
        const isVirtual = typeof prefix === "string" && path.startsWith(prefix);
        let content: string | undefined;
        if (isVirtual) {
            const key = plugin.localStorageManager.pathToKey(path);
            if (!key) return;
            const value = plugin.localStorageManager.getItemValue(key);
            if (value === null || value === undefined) return;
            content = value;
        }
        void configModify(path, plugin, false, content).catch((e) => {
            dumpError(`[FastSync] Config follow-up upload failed: ${path}`, e);
        });
    }, 0);
    timers.set(path, timerId);
};

/**
 * 清理模块级 reloadTimer（插件卸载时调用，避免定时器在插件卸载后仍触发回调）
 * Clean up the module-level reloadTimer (called on plugin unload to prevent the
 * timer callback from firing after the plugin instance has been unloaded)
 */
export const cleanupConfigReloadTimer = function (): void {
    if (reloadTimer) {
        window.clearTimeout(reloadTimer)
        reloadTimer = null
    }
    pendingConfigUpdates.clear()
}

export const configModify = async function (path: string, plugin: FastSync, eventEnter: boolean = false, content?: string) {
    if (plugin.settings.configSyncEnabled == false || plugin.settings.readonlySyncEnabled) return
    if (!isPathInConfigSyncDirs(path, plugin)) return
    if (eventEnter && plugin.ignoredConfigFiles.has(path)) return
    if (configIsPathExcluded(path, plugin)) return

    // 如果是文件系统事件（无 content），拦截 LocalStorage 虚拟路径
    if (!content && path.startsWith(plugin.localStorageManager.syncPathPrefix)) return

    plugin.addIgnoredConfigFile(path)

    let contentStr = content || ""
    let contentHash = ""
    let contentSize = 0
    let mtime = 0
    let ctime = 0

    if (content !== undefined) {
        // 直接使用传入的内容（通常是 LocalStorage）
        contentHash = hashContent(content)
        contentSize = content.length
        mtime = Date.now()
        ctime = Date.now()
    } else {
        // 从文件系统读取
        const filePath = normalizePath(path)
        try {
            const exists = await plugin.app.vault.adapter.exists(filePath)
            if (exists) {
                const stat = await plugin.app.vault.adapter.stat(filePath)
                if (stat) {
                    contentHash = await hashFileAsync(plugin.app, filePath)
                    const contentBuf = await plugin.app.vault.adapter.readBinary(filePath)
                    contentStr = new TextDecoder().decode(contentBuf)
                    contentSize = stat.size
                    mtime = stat.mtime
                    ctime = getSafeCtime(stat)
                }
            }
        } catch (error) {
            dumpError("Failed to read config file:", error)
        }
    }

    if (contentHash === "" || mtime === 0) {
        plugin.removeIgnoredConfigFile(path)
        return
    }

    // --- 新增：哈希校验 ---
    // 如果当前内容哈希与已记录的哈希一致，则说明无需发送
    // 这通常发生在接收到服务端更新并写入本地后，文件系统事件触发的回调中
    const savedHash = plugin.configHashManager?.getPathHash(path)
    const lastSyncMtime = plugin.lastSyncMtime.get(path)

    if (savedHash === contentHash && (lastSyncMtime !== undefined && lastSyncMtime === mtime)) {
        plugin.removeIgnoredConfigFile(path)
        // 顺便更新一下 ConfigManager 的状态，防止下次误判
        if (plugin.configManager) {
            plugin.configManager.updateFileState(normalizePath(path), mtime)
        }
        dump(`Config modify intercepted (hash & mtime match): ${path}`)
        return
    }

    const data = {
        vault: plugin.settings.vault,
        path: path,
        pathHash: hashContent(path),
        content: contentStr,
        contentHash: contentHash,
        mtime: mtime,
        ctime: ctime,
    }
    // 将 hash 暂存到 pending map，等待服务端 SettingModifyAck 后再写入 configHashManager
    // Temporarily store hash in pending map, update configHashManager only after server SettingModifyAck
    plugin.pendingConfigDeleteAcks.delete(path)
    plugin.pendingConfigModifies.set(path, contentHash)
    plugin.localStorageManager.savePending('pendingConfigModifies', plugin.pendingConfigModifies)
    await plugin.concurrencyLimiter.waitForSlot(path)
    recordSentConfigUpload(plugin, path, contentHash, mtime, contentSize)
    void plugin.websocket.SendMessage("SettingModify", data)

    plugin.removeIgnoredConfigFile(path)
}

export const configDelete = async function (path: string, plugin: FastSync, eventEnter: boolean = false) {
    if (plugin.settings.configSyncEnabled == false || plugin.settings.readonlySyncEnabled) return
    if (!isPathInConfigSyncDirs(path, plugin)) return
    if (eventEnter && plugin.ignoredConfigFiles.has(path)) return
    if (configIsPathExcluded(path, plugin)) return

    // --- 新增：删除拦截 ---
    if (plugin.lastSyncPathDeleted.has(path)) {
        dump(`Config delete intercepted: ${path}`)
        return
    }
    clearConfigUploadPathGuard(plugin, path)

    plugin.addIgnoredConfigFile(path)
    const data = {
        vault: plugin.settings.vault,
        path: path,
        pathHash: hashContent(path),
    }
    await plugin.concurrencyLimiter.waitForSlot(path)
    void plugin.websocket.SendMessage("SettingDelete", data, undefined, () => {
        // 消息真正写入 TCP 缓冲区后加入 pending set，等待 SettingDeleteAck 再删 hash
        // Add to pending set only after message is actually buffered; remove hash only on SettingDeleteAck
        plugin.pendingConfigDeleteAcks.add(path)
    })
    plugin.removeIgnoredConfigFile(path)
}

export const receiveConfigSyncModify = async function (data: ReceiveMessage, plugin: FastSync) {
    if (plugin.settings.configSyncEnabled == false) return

    if (!isPathInConfigSyncDirs(data.path, plugin)) {
        plugin.recordSyncCompleted('setting', data.pageIndex)
        return
    }

    const isVirtual = data.path.startsWith(plugin.localStorageManager.syncPathPrefix)

    if (configIsPathExcluded(data.path, plugin)) {
        plugin.recordSyncCompleted('setting', data.pageIndex)
        return
    }
    if (plugin.ignoredConfigFiles.has(data.path)) {
        plugin.recordSyncCompleted('setting', data.pageIndex)
        return
    }

    plugin.addIgnoredConfigFile(data.path)
    try {
        // 拦截 LocalStorage 更新
        if (isVirtual) {
            if (await plugin.localStorageManager.handleReceivedUpdate(data.path, data.content)) {
                plugin.removeIgnoredConfigFile(data.path)
                if (data.lastTime && data.lastTime > Number(plugin.localStorageManager.getMetadata("lastConfigSyncTime"))) {
                    plugin.localStorageManager.setMetadata("lastConfigSyncTime", data.lastTime)
                }
                plugin.recordSyncCompleted('setting', data.pageIndex)
                return
            }
            plugin.recordSyncCompleted('setting', data.pageIndex)
            return
        }

        const folder = data.path.split("/").slice(0, -1).join("/")
        if (folder !== "") {
            const fullFolderPath = normalizePath(folder)
            if (!(await plugin.app.vault.adapter.exists(fullFolderPath))) {
                await plugin.app.vault.adapter.mkdir(fullFolderPath)
            }
        }
        const filePath = normalizePath(data.path)

        // Fail-safe：写盘前检查本地是否有未推送的编辑，避免服务端推送盲覆盖用户刚做的改动
        // Fail-safe: before overwriting, check for unsynced local edits so a server push
        // doesn't blindly clobber changes the user just made
        const hasPendingLocalEdit = plugin.pendingConfigModifies.has(data.path)
        let hasDivergedSinceLastSync = false
        if (!hasPendingLocalEdit) {
            const existingStat = await plugin.app.vault.adapter.stat(filePath)
            if (existingStat) {
                const knownSyncMtime = plugin.lastSyncMtime.get(data.path)
                const localMtimeIsNewer = knownSyncMtime !== undefined && existingStat.mtime > knownSyncMtime
                if (localMtimeIsNewer) {
                    // mtime 已比上次同步记录的新，进一步用内容哈希确认本地内容是否真的偏离了已知基准
                    // mtime is newer than what we last synced; confirm with content hash whether
                    // local content actually diverged from the known baseline
                    const knownBaseHash = plugin.configHashManager.getPathHash(data.path)
                    let localContentHash = plugin.configHashManager.getValidHash(data.path, existingStat.mtime, existingStat.size)
                    if (localContentHash === null) {
                        localContentHash = await hashFileAsync(plugin.app, filePath)
                    }
                    hasDivergedSinceLastSync = localContentHash !== knownBaseHash
                }
            }
        }

        if (hasPendingLocalEdit || hasDivergedSinceLastSync) {
            dump(`[FastSync] Skip config overwrite, local unsynced edit detected: ${filePath}`)
            SyncLogManager.getInstance().addLog('receive', 'ConfigModifyConflict', `本地配置存在未同步的改动，跳过服务端覆盖，等待下一轮同步处理冲突: ${filePath}`, 'cancelled', data.path)
            plugin.removeIgnoredConfigFile(data.path)
            plugin.recordSyncCompleted('setting', data.pageIndex)
            return
        }

        await plugin.app.vault.adapter.write(filePath, data.content, { ...(data.ctime > 0 && { ctime: data.ctime }), ...(data.mtime > 0 && { mtime: data.mtime }) })
    } catch (e) {
        dumpError("[writeConfigFile] error:", e)
        if (!checkAndNotifyCaseConflict(e, data.path, plugin, 'ConfigModify')) {
            SyncLogManager.getInstance().addLog('receive', 'ConfigModify', e instanceof Error ? e.message : String(e), 'error', data.path);
        }
        plugin.configSyncTasks.failed++
    }

    await configReload(data.path, plugin, false, data.content)
    plugin.removeIgnoredConfigFile(data.path)

    // 更新 ConfigManager 的文件状态，防止重复触发 configModify
    if (plugin.configManager) {
        const absPath = normalizePath(data.path)
        plugin.configManager.updateFileState(absPath, data.mtime)
    }

    if (data.lastTime && data.lastTime > Number(plugin.localStorageManager.getMetadata("lastConfigSyncTime"))) {
        plugin.localStorageManager.setMetadata("lastConfigSyncTime", data.lastTime)
    }

    // 更新配置哈希表
    if (plugin.configHashManager && plugin.configHashManager.isReady()) {
        const filePath = normalizePath(data.path);
        const stat = isVirtual ? null : await plugin.app.vault.adapter.stat(filePath);
        // 如果是虚拟路径，mtime 使用推送过来的，size 使用内容长度
        // For virtual paths, use pushed mtime and content length as size
        const size = isVirtual ? (data.content?.length || 0) : (stat?.size || 0);
        const mtime = data.mtime || (stat?.mtime || 0);
        
        plugin.configHashManager.setFileHash(data.path, data.contentHash, mtime, size)
        // 记录 mtime
        plugin.lastSyncMtime.set(data.path, mtime)
    }

    plugin.recordSyncCompleted('setting', data.pageIndex)
}

export const receiveConfigUpload = async function (data: ReceivePathMessage, plugin: FastSync) {
    if (plugin.settings.configSyncEnabled == false) return;

    if (!isPathInConfigSyncDirs(data.path, plugin)) {
        plugin.recordSyncCompleted('setting', data.pageIndex)
        return
    }

    const isVirtual = data.path.startsWith(plugin.localStorageManager.syncPathPrefix)

    if (configIsPathExcluded(data.path, plugin)) {
        plugin.recordSyncCompleted('setting', data.pageIndex)
        return
    }
    if (isVirtual) {
        plugin.recordSyncCompleted('setting', data.pageIndex)
        return
    }

    plugin.addIgnoredConfigFile(data.path);

    const filePath = normalizePath(data.path);
    let contentStr = "";
    let contentHash = "";
    let contentSize = 0;
    let contentBuf: ArrayBuffer | null = null;
    let mtime = 0;
    let ctime = 0;

    try {
        const exists = await plugin.app.vault.adapter.exists(filePath);
        if (exists) {
            const stat = await plugin.app.vault.adapter.stat(filePath);
            if (stat) {
                contentHash = await hashFileAsync(plugin.app, filePath);
                const contentBufRead = await plugin.app.vault.adapter.readBinary(filePath);
                contentStr = new TextDecoder().decode(contentBufRead);
                contentBuf = contentBufRead; // 保持兼容性逻辑
                contentSize = stat.size;
                mtime = stat.mtime;
                ctime = getSafeCtime(stat);
            }
        }
    } catch (error) {
        dumpError("Failed to read config file:", error);
        plugin.configSyncTasks.failed++;
        plugin.recordSyncCompleted('setting', data.pageIndex);
        return
    }

    if (!contentBuf || mtime === 0) {
        plugin.recordSyncCompleted('setting', data.pageIndex);
        return;
    }

    plugin.removeIgnoredConfigFile(data.path);

    const sendData = {
        vault: plugin.settings.vault,
        path: data.path,
        pathHash: hashContent(data.path),
        content: contentStr,
        contentHash: contentHash,
        mtime: mtime,
        ctime: ctime,
    };
    // 将 hash 暂存到 pending map，等待服务端 SettingModifyAck 后再写入 configHashManager
    // Temporarily store hash in pending map, update configHashManager only after server SettingModifyAck
    plugin.pendingConfigModifies.set(data.path, contentHash)
    plugin.localStorageManager.savePending('pendingConfigModifies', plugin.pendingConfigModifies)
    // NeedPush 驱动的上传-回执往返：SettingModifyAck 本身不带 pageIndex，按 path 记下所属页供 Ack 归账
    // （见 sync_state.ts pendingConfigPushPageIndex 注释）
    // NeedPush-driven upload/ack round trip: SettingModifyAck carries no pageIndex; record the
    // owning page by path for the Ack to look up (see sync_state.ts pendingConfigPushPageIndex comment)
    if (data.pageIndex !== undefined) {
        plugin.syncState.pendingConfigPushPageIndex.set(data.path, data.pageIndex)
    }
    await plugin.concurrencyLimiter.waitForSlot(data.path)
    recordSentConfigUpload(plugin, data.path, contentHash, mtime, contentSize)
    void plugin.websocket.SendMessage("SettingModify", sendData, undefined, function () {
        plugin.removeIgnoredConfigFile(data.path);
    }, (data as ReceivePathMessage & { context?: string }).context);
};

export const receiveConfigSyncMtime = async function (data: ReceiveMtimeMessage, plugin: FastSync) {
    if (plugin.settings.configSyncEnabled == false) return

    if (!isPathInConfigSyncDirs(data.path, plugin)) {
        plugin.recordSyncCompleted('setting', data.pageIndex)
        return
    }

    if (configIsPathExcluded(data.path, plugin)) {
        plugin.recordSyncCompleted('setting', data.pageIndex)
        return
    }
    if (plugin.ignoredConfigFiles.has(data.path)) {
        plugin.recordSyncCompleted('setting', data.pageIndex)
        return
    }

    plugin.addIgnoredConfigFile(data.path)
    const filePath = normalizePath(data.path)
    try {
        if (await plugin.app.vault.adapter.exists(filePath)) {
            const content = await plugin.app.vault.adapter.readBinary(filePath)
            await plugin.app.vault.adapter.writeBinary(filePath, content, { ...(data.ctime > 0 && { ctime: data.ctime }), ...(data.mtime > 0 && { mtime: data.mtime }) })
        }
    } catch (e) {
        dumpError("[updateConfigFileTime] error:", e)
        if (!checkAndNotifyCaseConflict(e, data.path, plugin, 'ConfigMtime')) {
            SyncLogManager.getInstance().addLog('receive', 'ConfigMtime', e instanceof Error ? e.message : String(e), 'error', data.path);
        }
        plugin.configSyncTasks.failed++
    }
    plugin.removeIgnoredConfigFile(data.path)

    // 更新同步时间
    if (data.lastTime && data.lastTime > Number(plugin.localStorageManager.getMetadata("lastConfigSyncTime"))) {
        plugin.localStorageManager.setMetadata("lastConfigSyncTime", data.lastTime)
    }

    plugin.recordSyncCompleted('setting', data.pageIndex)
}

export const receiveConfigSyncDelete = async function (data: { path: string, lastTime?: number, pageIndex?: number }, plugin: FastSync) {
    if (plugin.settings.configSyncEnabled == false) return

    if (!isPathInConfigSyncDirs(data.path, plugin)) {
        plugin.recordSyncCompleted('setting', data.pageIndex)
        return
    }

    if (configIsPathExcluded(data.path, plugin)) {
        plugin.recordSyncCompleted('setting', data.pageIndex)
        return
    }
    if (plugin.ignoredConfigFiles.has(data.path)) {
        plugin.recordSyncCompleted('setting', data.pageIndex)
        return
    }

    try {
        const fullPath = normalizePath(data.path)
        if (await plugin.app.vault.adapter.exists(fullPath)) {
            // 记录删除路径
            plugin.lastSyncPathDeleted.add(data.path)
            try {
                await plugin.app.vault.adapter.remove(fullPath)
            } finally {
                // 延时 500ms 清理
                window.setTimeout(() => {
                    plugin.lastSyncPathDeleted.delete(data.path)
                }, 500);
            }
        }
    } catch (e) {
        dumpError("[receiveConfigSyncDelete] error:", e)
        SyncLogManager.getInstance().addLog('receive', 'ConfigDelete', e instanceof Error ? e.message : String(e), 'error', data.path);
        plugin.configSyncTasks.failed++
    }

    // 更新 ConfigManager 的文件状态
    if (plugin.configManager) {
        plugin.configManager.removeFileState(normalizePath(data.path))
    }

    // 从配置哈希表中删除
    if (plugin.configHashManager && plugin.configHashManager.isReady()) {
        plugin.configHashManager.removeFileHash(data.path)
    }

    // 更新同步时间
    if (data.lastTime && data.lastTime > Number(plugin.localStorageManager.getMetadata("lastConfigSyncTime"))) {
        plugin.localStorageManager.setMetadata("lastConfigSyncTime", data.lastTime)
    }
    if (data.path) { plugin.concurrencyLimiter.releaseSlot(data.path) }

    plugin.recordSyncCompleted('setting', data.pageIndex)
}

export const receiveConfigSyncEnd = async function (data: unknown, plugin: FastSync) {
    if (plugin.settings.configSyncEnabled == false) return
    dump(`Receive config sync end:`, data)

    const syncData = data as SyncEndData
    // 更新任务统计信息，用于进度条计算 (Update task stats for progress bar)
    plugin.configSyncTasks.needUpload = syncData.needUploadCount || 0
    plugin.configSyncTasks.needModify = syncData.needModifyCount || 0
    plugin.configSyncTasks.needSyncMtime = syncData.needSyncMtimeCount || 0
    plugin.configSyncTasks.needDelete = syncData.needDeleteCount || 0

    const hasUpdates = (syncData.needUploadCount || 0) + (syncData.needModifyCount || 0) + (syncData.needSyncMtimeCount || 0) + (syncData.needDeleteCount || 0) > 0;
    if (hasUpdates) {
        plugin.localStorageManager.setMetadata("lastConfigSyncTime", syncData.lastTime)
    }
    plugin.syncTypeCompleteCount++
}

export const receiveConfigSyncClear = async function (data: unknown, plugin: FastSync) {
    plugin.localStorageManager.setMetadata("lastConfigSyncTime", 0)
    showSyncNotice($("ui.status.clear_success"))
    plugin.configSyncTasks.completed++

    if (plugin.isWaitClearSync) {
        plugin.isWaitClearSync = false
        const { handleSync } = await import("./operator");
        void handleSync(plugin, false, "config")
    }
}

/**
 * 收到 SettingModifyAck，将 pending hash 转移到正式 configHashManager 并更新 lastConfigSyncTime
 * Receive SettingModifyAck, move pending hash to formal configHashManager and update lastConfigSyncTime
 */
export const receiveConfigModifyAck = async function (data: { lastTime?: number; path?: string }, plugin: FastSync) {
    if (data.path) {
        const path = data.path
        const pendingHash = plugin.pendingConfigModifies.get(path)
        const sent = takeSentConfigUpload(plugin, path)
        const confirmedHash = sent?.hash ?? pendingHash
        if (confirmedHash !== undefined) {
            const prefix = plugin.localStorageManager.syncPathPrefix
            const isVirtual = typeof prefix === "string" && path.startsWith(prefix)
            let diskHash: string | null = null
            let verified = false
            let exists = false
            let checkFailed = false
            let mtime = 0, size = 0
            if (isVirtual) {
                try {
                    const key = plugin.localStorageManager.pathToKey(path) || ""
                    const value = plugin.localStorageManager.getItemValue(key)
                    if (value !== null && value !== undefined) {
                        exists = true
                        verified = true
                        diskHash = hashContent(value)
                        mtime = Date.now()
                        size = value.length
                    }
                } catch (e) {
                    checkFailed = true
                    dumpError(`[FastSync] SettingModifyAck failed to read virtual config: ${path}`, e)
                }
            } else {
                try {
                    const filePath = normalizePath(path)
                    const stat = await plugin.app.vault.adapter.stat(filePath)
                    if (stat) {
                        exists = true
                        diskHash = await hashFileAsync(plugin.app, filePath)
                        verified = true
                        mtime = stat.mtime || 0
                        size = stat.size || 0
                    }
                } catch (e) {
                    checkFailed = true
                    dumpError(`[FastSync] SettingModifyAck failed to verify current config: ${path}`, e)
                }
            }
            if (verified && diskHash === confirmedHash) {
                if (plugin.configHashManager && plugin.configHashManager.isReady()) {
                    plugin.configHashManager.setFileHash(path, confirmedHash, mtime, size)
                }
                const currentPending = plugin.pendingConfigModifies.get(path)
                if (currentPending === confirmedHash) {
                    plugin.pendingConfigModifies.delete(path)
                    plugin.localStorageManager.savePending('pendingConfigModifies', plugin.pendingConfigModifies)
                }
                if (currentPending === undefined || currentPending === confirmedHash) {
                    clearConfigFollowupTimer(plugin, path)
                }
            } else if (verified && diskHash !== null && diskHash !== confirmedHash) {
                confirmConfigBaselineWithoutCache(plugin, path, confirmedHash)
                const currentPending = plugin.pendingConfigModifies.get(path)
                const hasNewerPending = currentPending === diskHash
                const hasNewerSent = hasSentConfigUpload(plugin, path, diskHash)
                if (currentPending !== diskHash) {
                    plugin.pendingConfigModifies.set(path, diskHash)
                    plugin.localStorageManager.savePending('pendingConfigModifies', plugin.pendingConfigModifies)
                }
                if (!hasNewerPending && !hasNewerSent) {
                    scheduleConfigUploadFollowup(plugin, path)
                }
            } else if (!exists && !checkFailed) {
                // 配置文件已不存在：仅确认服务端基准，不绑定当前 stat，由删除流程收尾
                // Config file is gone: confirm only the server baseline without caching current stat
                confirmConfigBaselineWithoutCache(plugin, path, confirmedHash)
                const currentPending = plugin.pendingConfigModifies.get(path)
                if (currentPending === confirmedHash) {
                    plugin.pendingConfigModifies.delete(path)
                    plugin.localStorageManager.savePending('pendingConfigModifies', plugin.pendingConfigModifies)
                }
                clearConfigFollowupTimer(plugin, path)
            } else {
                // 读取失败无法校验磁盘内容：只确认服务端基准，不写当前 stat 缓存，保留 pending 以免静默丢失
                confirmConfigBaselineWithoutCache(plugin, path, confirmedHash)
            }
        }
    }
    if (data.lastTime && data.lastTime > Number(plugin.localStorageManager.getMetadata("lastConfigSyncTime"))) {
        plugin.localStorageManager.setMetadata("lastConfigSyncTime", data.lastTime)
    }
    if (data.path) {
        plugin.concurrencyLimiter.releaseSlot(data.path)
    }
    // 查表归账所属下载页（NeedPush 驱动）；查不到说明是本地用户自发编辑触发的 Ack，走旧路径
    // Look up the owning download page (NeedPush-driven); a miss means a local user-initiated
    // edit triggered this Ack, falls back to the legacy path
    const pushPageIndex = data.path ? plugin.syncState.pendingConfigPushPageIndex.get(data.path) : undefined;
    if (data.path) plugin.syncState.pendingConfigPushPageIndex.delete(data.path)
    plugin.recordSyncCompleted('setting', pushPageIndex)
}

/**
 * 收到 SettingDeleteAck，仅当路径仍在 pending set 中时才从 configHashManager 移除并更新 lastConfigSyncTime
 * Receive SettingDeleteAck; only remove from configHashManager if path is still pending and update lastConfigSyncTime
 */
export const receiveConfigDeleteAck = function (data: { lastTime?: number; path?: string }, plugin: FastSync) {
    if (data.path && plugin.pendingConfigDeleteAcks.has(data.path)) {
        if (plugin.configHashManager && plugin.configHashManager.isReady()) {
            plugin.configHashManager.removeFileHash(data.path)
        }
        plugin.pendingConfigDeleteAcks.delete(data.path)
    }
    if (data.lastTime && data.lastTime > Number(plugin.localStorageManager.getMetadata("lastConfigSyncTime"))) {
        plugin.localStorageManager.setMetadata("lastConfigSyncTime", data.lastTime)
    }
    if (data.path) {
        plugin.concurrencyLimiter.releaseSlot(data.path)
    }
}

/**
 * 辅助逻辑提取
 */

export const configAllPaths = async function (configDirs: string[], plugin: FastSync): Promise<string[]> {
    const paths: string[] = []
    const adapter = plugin.app.vault.adapter
    const isExcluded = (p: string) => configIsPathExcluded(p, plugin)

    /**
     * 递归扫描通用目录
     */
    const scanDirRecursive = async (dirPath: string) => {
        try {
            if (!(await adapter.exists(normalizePath(dirPath)))) return
            const result = await adapter.list(normalizePath(dirPath))
            for (const file of result.files) {
                if (isExcluded(file)) continue
                paths.push(file)
            }
            for (const folder of result.folders) {
                if (isExcluded(folder)) continue
                await scanDirRecursive(folder)
            }
        } catch (e) {
            dump(`Error scanning directory ${dirPath}:`, e)
        }
    }

    for (const configDir of configDirs) {
        try {
            // 解析目录名称，用于判断是否为自定义目录
            const normalizedConfigDir = configDir.replace(/\\/g, "/")

            // 特殊处理配置目录（为了向后兼容和针对插件/主题的特定扫描逻辑）
            if (normalizedConfigDir.endsWith(plugin.app.vault.configDir)) {
                const rootItems = await adapter.list(normalizePath(configDir))
                for (const file of rootItems.files) {
                    const fileName = file.split("/").pop() || ""
                    if (fileName.endsWith(".json")) {
                        // 1. 白名单最高优先级：命中则直接纳入，跳过所有后续排除规则
                        // 1. Whitelist has highest priority: if matched, include unconditionally
                        if (isInWhitelist(file, plugin)) {
                            paths.push(file)
                            continue
                        }
                        // 2. 硬编码排除（如 workspace.json）
                        // 2. Hard exclude (e.g. workspace.json)
                        if (CONFIG_ROOT_FILES_EXCLUDE.includes(fileName)) continue
                        // 3. 用户自定义排除规则
                        // 3. User-defined exclude rules
                        if (isExcluded(file)) continue
                        paths.push(file)
                    }
                }
                const pluginsPath = normalizePath(`${configDir}/plugins`)
                if (await adapter.exists(pluginsPath)) {
                    const result = await adapter.list(pluginsPath)
                    for (const folderPath of result.folders) {
                        const folderName = folderPath.split("/").pop()
                        const folderItems = await adapter.list(folderPath)
                        for (const file of folderItems.files) {
                            const fileName = file.split("/").pop() || ""
                            if (CONFIG_PLUGIN_EXTS_TO_WATCH.some(ext => fileName.endsWith(ext))) {
                                const rel = `${configDir}/plugins/${folderName}/${fileName}`
                                if (!isExcluded(rel)) paths.push(rel)
                            }
                        }
                    }
                }
                const themesPath = normalizePath(`${configDir}/themes`)
                if (await adapter.exists(themesPath)) {
                    const result = await adapter.list(themesPath)
                    for (const folderPath of result.folders) {
                        const folderName = folderPath.split("/").pop()
                        const folderItems = await adapter.list(folderPath)
                        for (const file of folderItems.files) {
                            const fileName = file.split("/").pop() || ""
                            if (CONFIG_THEME_EXTS_TO_WATCH.some(ext => fileName.endsWith(ext))) {
                                const rel = `${configDir}/themes/${folderName}/${fileName}`
                                if (!isExcluded(rel)) paths.push(rel)
                            }
                        }
                    }
                }
                const snippetsPath = normalizePath(`${configDir}/snippets`)
                if (await adapter.exists(snippetsPath)) {
                    const result = await adapter.list(snippetsPath)
                    for (const filePath of result.files) {
                        if (filePath.endsWith(".css")) {
                            const rel = `${configDir}/snippets/${filePath.split("/").pop()}`
                            if (!isExcluded(rel)) paths.push(rel)
                        }
                    }
                }
            } else {
                // 通用递归扫描 (自定义目录同步所有文件)
                await scanDirRecursive(configDir)
            }
        } catch (e) {
            dump(`Error processing config dir ${configDir}:`, e)
        }
    }
    return paths
}

export const configEmptyFoldersClean = async function (configDir: string, plugin: FastSync) {
    if (plugin.settings.configSyncEnabled == false) return
    const folders = [normalizePath(`${configDir}/plugins`), normalizePath(`${configDir}/themes`)]
    for (const root of folders) {
        try {
            if (!(await plugin.app.vault.adapter.exists(root))) continue
            const res = await plugin.app.vault.adapter.list(root)
            for (const folder of res.folders) {
                const itemRes = await plugin.app.vault.adapter.list(folder)
                if (itemRes.files.length === 0 && itemRes.folders.length === 0) {
                    await plugin.app.vault.adapter.rmdir(normalizePath(folder), true)
                }
            }
        } catch { /* ignore */ }
    }
}

export const configReload = async function (path: string, plugin: FastSync, eventEnter: boolean = false, data: string = "") {
    // 将更新加入待处理列表

    pendingConfigUpdates.set(path, data)

    // 清除旧计时器
    if (reloadTimer) {
        window.clearTimeout(reloadTimer)
    }

    // 设置新计时器，延迟 1 秒

    const checkAndReload = async () => {
        // 如果正在同步且配置同步尚未标记结束，或任务尚未全部完成，则继续等待
        // If syncing and config sync not marked as end, or tasks not all completed, continue waiting
        if (plugin.isSyncing) {
            const tasks = plugin.configSyncTasks;
            const totalTasks = tasks.needModify + tasks.needSyncMtime + tasks.needDelete;
            if (!plugin.configSyncEnd || tasks.completed < totalTasks) {
                reloadTimer = window.setTimeout(() => { void checkAndReload(); }, 500);
                return;
            }
        }

        const app = plugin.app as App & {
            vault: {
                reloadConfig?(): Promise<void>;
                getConfig(key: string): unknown;
                setConfig(key: string, value: unknown): void;
            };
            customCss?: {
                themes: Record<string, unknown>;
                theme: string;
                setTheme(theme: string): void;
                onConfigChange(): void;
                readSnippets(): Promise<void>;
            };
            plugins: {
                enabledPlugins: Set<string>;
                disablePlugin(id: string): Promise<void>;
                enablePlugin(id: string): Promise<void>;
            };
            hotkeys?: {
                load(): Promise<void>;
            };
            setting?: {
                activeTab?: {
                    display(): void;
                };
            };
        }
        const configDir = plugin.app.vault.configDir

        const updates = Array.from(pendingConfigUpdates.entries())
        const communityPluginsUpdated = updates.some(([p]) => p === `${configDir}/community-plugins.json`)
        pendingConfigUpdates.clear()
        reloadTimer = null

        if (app.vault.reloadConfig) await app.vault.reloadConfig()

        const pluginsToReload = new Set<string>()
        for (const [p, d] of updates) {
            if (p === `${configDir}/app.json` || p === `${configDir}/appearance.json`) {
                try {
                    const config = JSON.parse(d) as Record<string, unknown>;
                    // 仅在值确实改变时才设置，减少刷新频率
                    for (const key in config) {
                        if (Object.prototype.hasOwnProperty.call(config, key)) {
                            if (app.vault.getConfig(key) !== config[key]) {
                                app.vault.setConfig(key, config[key]);
                            }
                        }
                    }

                    if (p === `${configDir}/appearance.json` && app.customCss) {
                        // 修正属性名：社区主题使用的是 cssTheme
                        const targetTheme = config.cssTheme as string | undefined;
                        if (targetTheme !== undefined) {
                            // 核心检查：在切换主题前，先检查本地是否存在该主题文件
                            // 防止因为同步延迟导致主题文件夹还没下载完就切换，触发 Obsidian 的自动回落
                            const themes = (app.customCss as unknown as { themes?: Record<string, unknown> }).themes || {};
                            if (targetTheme === "" || Object.prototype.hasOwnProperty.call(themes, targetTheme)) {
                                if (app.customCss.theme !== targetTheme) {
                                    app.customCss.setTheme(targetTheme)
                                    app.customCss.onConfigChange()
                                }
                            } else {
                                console.warn(`[Sync] theme "${targetTheme}" not ready locally, skipping switch to avoid resetting to default`);
                            }
                        }
                    }
                } catch (e) {
                    dumpError(`[Sync] failed to process ${p}:`, e);
                }
            } else if (p === `${configDir}/community-plugins.json`) {
                try {
                    const newP = JSON.parse(d) as string[]
                    const oldP = plugin.configManager ? Array.from(plugin.configManager.enabledPlugins) : []
                    const toE = newP.filter((p: string) => !oldP.includes(p))
                    const toD = oldP.filter((p: string) => !newP.includes(p))
                    if (plugin.configManager) {
                        plugin.configManager.enabledPlugins = new Set(newP)
                    }
                    for (const id of toE) {
                        if (id != "hot-reload" && id != "fast-note-sync") {
                            pluginsToReload.add(id)
                        }
                    }
                    for (const id of toD) {
                        if (id != "hot-reload" && id != "fast-note-sync") await app.plugins.disablePlugin(id)
                    }
                } catch { /* ignore */ }
            } else if (p === `${configDir}/hotkeys.json`) {
                if (app.hotkeys) await app.hotkeys.load()
            } else if (p.startsWith(`${configDir}/snippets/`) && p.endsWith(".css")) {
                if (app.customCss) await app.customCss.readSnippets()
            } else if (p.startsWith(`${configDir}/plugins/`)) {
                const parts = p.split("/")
                // .obsidian/plugins/id/file -> parts=[".obsidian", "plugins", "id", "file"]
                if (parts.length >= 4) {
                    const id = parts[2]
                    pluginsToReload.add(id)
                }
            }
        }

        // 统一处理插件重载
        // 将 fast-note-sync 移到最后处理，确保其他插件先重载
        // Process fast-note-sync last to ensure other plugins reload first
        const sortedPlugins = Array.from(pluginsToReload);
        const selfId = "fast-note-sync";
        if (sortedPlugins.includes(selfId)) {
            const index = sortedPlugins.indexOf(selfId);
            sortedPlugins.splice(index, 1);
            sortedPlugins.push(selfId);
        }

        for (const id of sortedPlugins) {
            if (id === "hot-reload") continue

            const hasMainJsUpdate = updates.some(([p]) => p === `${configDir}/plugins/${id}/main.js`)
            const hasManifestUpdate = updates.some(([p]) => p === `${configDir}/plugins/${id}/manifest.json`)

            // 特殊处理本插件的更新：
            // 如果 main.js 或 manifest.json 更新了，则进行正常的重载流程
            // 否则（例如仅 data.json 更新），跳过重载以免影响插件运行
            if (id === selfId) {
                if (hasMainJsUpdate || hasManifestUpdate) {
                    dump(`[FastNoteSync] Detected critical update for self, triggering reload.`);
                    plugin.websocket.unRegister();
                    // Fall through to reload logic
                } else {
                    continue;
                }
            }

            const isCurrentlyEnabled = app.plugins.enabledPlugins.has(id)
            const shouldBeEnabled = plugin.configManager && plugin.configManager.enabledPlugins.has(id)

            if (isCurrentlyEnabled) {
                // 如果当前已启用，则执行重载逻辑（先停再开）
                await app.plugins.disablePlugin(id)
                await app.plugins.enablePlugin(id)
            } else if (communityPluginsUpdated && shouldBeEnabled) {
                // 如果当前未启用，仅当本次同步包含了最新的 community-plugins.json 且要求启用时才开启
                await app.plugins.enablePlugin(id)
            }
        }
        if (app.setting?.activeTab) app.setting.activeTab.display()
    }

    reloadTimer = window.setTimeout(() => { void checkAndReload(); }, 1000)
}


/**
 * 提取 Operator 映射
 */
// type ConfigOperator = (relativePath: string, plugin: FastSync, eventEnter?: boolean, data?: string) => void
// const configOperators: Map<string, ConfigOperator> = new Map([
//     ["ConfigModify", configModify],
//     ["ConfigDelete", configDelete],
//     ["ConfigEmptyFoldersClean", configEmptyFoldersClean],
//     ["ConfigReload", configReload],
//     ["ConfigAllPaths", configAllPaths as unknown as ConfigOperator],
//     ["ConfigIsPathExcluded", configIsPathExcluded],
//     ["ConfigAddPathExcluded", configAddPathExcluded],
// ])
