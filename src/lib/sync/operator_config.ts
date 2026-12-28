import { normalizePath, App } from "obsidian";

import { hashArrayBuffer, hashContent, dump, dumpError, configIsPathExcluded, getConfigSyncCustomDirs, getSafeCtime, isPathInConfigSyncDirs, showSyncNotice, isInWhitelist, hashFileAsync, checkAndNotifyCaseConflict, notifySyncFailureOnce, adapterRemove } from "../utils/helpers";
import { SyncLogManager } from "./sync_log_manager";
import { ReceiveMessage, ReceiveMtimeMessage, ReceivePathMessage, SyncEndData } from "../utils/types";
import type FastSync from "../../main";
import { $ } from "../../i18n/lang";


/**
 * Constants for files excluded from watching (for the .obsidian root directory).
 * 排除监听文件的常量（针对 .obsidian 根目录）。
 */
export const CONFIG_ROOT_FILES_EXCLUDE = ["workspace.json", "workspace-mobile.json"]
export const CONFIG_PLUGIN_EXTS_TO_WATCH = [".json", ".js", ".css"]
export const CONFIG_THEME_EXTS_TO_WATCH = [".css", ".json"]

/**
 * Check whether a vault-relative raw event path falls within watched config sync rules
 * (mirrors configAllPaths and ConfigManager.handleRawEvent).
 * 判断库内相对路径是否属于受监控的配置同步规则（与 configAllPaths 及 ConfigManager.handleRawEvent 保持一致）。
 * @param path Vault-relative path / 库内相对路径
 * @param plugin Plugin instance / 插件实例
 * @returns True if the path is watchable under config sync rules / 属于受监控配置路径时返回 true
 */
export const isWatchableConfigPath = function (path: string, plugin: FastSync): boolean {
    if (!path) return false
    const normalizedPath = normalizePath(path).replace(/\\/g, "/")
    if (normalizedPath.includes("/.git") || normalizedPath.includes("/.DS_Store")) return false
    if (!isPathInConfigSyncDirs(normalizedPath, plugin)) return false

    const configDir = normalizePath(plugin.app.vault.configDir).replace(/\\/g, "/")
    // Paths outside the core config dir (custom sync dirs or virtual paths) pass through unless excluded.
    // 核心配置目录以外的路径（自定义同步目录或虚拟路径）全量放行（除非被排除）。
    if (!normalizedPath.startsWith(configDir + "/")) {
        return true
    }

    // Custom config sync subdirectories placed inside the core config dir are scanned recursively by configAllPaths.
    // 位于核心配置目录内部的自定义配置同步子目录会由 configAllPaths 递归扫描，同样全量放行。
    if (typeof getConfigSyncCustomDirs === "function") {
        const customDirs = getConfigSyncCustomDirs(plugin)
        if (customDirs.some((dir) => {
            const normalizedDir = normalizePath(dir).replace(/\\/g, "/")
            return normalizedDir !== "" && !normalizedDir.endsWith(configDir) &&
                (normalizedPath === normalizedDir || normalizedPath.startsWith(normalizedDir + "/"))
        })) {
            return true
        }
    }

    // Whitelist has highest priority: bypass all type/structure filtering if matched.
    // 白名单最高优先级：命中则直接放行，不受任何文件类型/目录结构限制。
    if (isInWhitelist(normalizedPath, plugin)) {
        return true
    }

    const relativePathInConfig = normalizedPath.slice(configDir.length + 1)
    const parts = relativePathInConfig.split("/")
    const topDir = parts[0]
    const lastSegment = parts[parts.length - 1] || ""
    const fileName = lastSegment.includes(".") ? lastSegment : ""

    if (parts.length === 1) {
        // Root config: only sync JSON files not in the hard exclude list.
        // 根配置：仅同步 JSON，且不在硬编码排除名单内。
        return fileName.endsWith(".json") && !CONFIG_ROOT_FILES_EXCLUDE.includes(fileName)
    }
    if (topDir === "plugins" || topDir === "themes") {
        if (parts.length === 2) {
            // Plugin/theme directory change (name without dot, e.g. deleting a plugin directory).
            // 插件/主题目录变动（不含点号的目录名，如删除整个插件目录）。
            return parts[1] !== "" && !parts[1].includes(".")
        }
        if (parts.length === 3 && parts[1] !== "" && fileName !== "") {
            const exts = topDir === "plugins" ? CONFIG_PLUGIN_EXTS_TO_WATCH : CONFIG_THEME_EXTS_TO_WATCH
            return exts.some(ext => fileName.endsWith(ext))
        }
        return false
    }
    if (topDir === "snippets") {
        return parts.length === 2 && fileName.endsWith(".css")
    }
    return false
}


/**
 * Config operator function exports.
 * 配置操作函数导出。
 */

let reloadTimer: number | null = null
const pendingConfigUpdates: Map<string, string> = new Map()

interface SentConfigUploadSnapshot {
    hash: string;
    mtime: number;
    size: number;
}

const MAX_SENT_CONFIG_UPLOADS_PER_PATH = 32;

// Record each sent SettingModify snapshot so Ack can detect local edits made while it was in flight.
// 记录每次实际发出的 SettingModify 内容快照，供 Ack 确认时判断本地配置是否又被修改。
// Snapshot queues are keyed by normalizePath(path) to match the note side and avoid misses on path separator differences.
// 快照队列以 normalizePath(path) 为键，与 Note 侧保持一致，避免路径分隔符差异导致查找/清理未命中。
const sentConfigUploads = new WeakMap<FastSync, Map<string, SentConfigUploadSnapshot[]>>();

const sentConfigUploadKey = (path: string): string => normalizePath(path);

const recordSentConfigUpload = (plugin: FastSync, path: string, hash: string, mtime: number, size: number): void => {
    let map = sentConfigUploads.get(plugin);
    if (!map) {
        map = new Map();
        sentConfigUploads.set(plugin, map);
    }
    const key = sentConfigUploadKey(path)
    let queue = map.get(key);
    if (!queue) {
        queue = [];
        map.set(key, queue);
    }
    queue.push({ hash, mtime, size });
    if (queue.length > MAX_SENT_CONFIG_UPLOADS_PER_PATH) {
        queue.splice(0, queue.length - MAX_SENT_CONFIG_UPLOADS_PER_PATH);
    }
};

export const takeSentConfigUpload = (plugin: FastSync, path: string): SentConfigUploadSnapshot | undefined => {
    const map = sentConfigUploads.get(plugin);
    const queue = map?.get(sentConfigUploadKey(path));
    if (!map || !queue || queue.length === 0) return undefined;
    const snapshot = queue.shift();
    if (queue.length === 0) map.delete(sentConfigUploadKey(path));
    return snapshot;
};

const clearConfigUploadSnapshotsForPath = (plugin: FastSync, path: string): void => {
    const map = sentConfigUploads.get(plugin);
    if (!map) return;
    map.delete(sentConfigUploadKey(path));
    if (map.size === 0) sentConfigUploads.delete(plugin);
};

/**
 * Drop all in-flight config upload snapshots for a plugin instance (called on cancel, disconnect or unload).
 * 清理插件实例的所有配置上传快照（取消同步、断线或卸载时调用）。
 * @param plugin Plugin instance / 插件实例
 */
export const cleanupConfigUploadSnapshots = (plugin: FastSync): void => {
    sentConfigUploads.delete(plugin);
    plugin.configConflicts?.cancel();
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

/**
 * Clean up the module-level reloadTimer (called on plugin unload to prevent the
 * timer callback from firing after the plugin instance has been unloaded).
 * 清理模块级 reloadTimer（插件卸载时调用，避免定时器在插件卸载后仍触发回调）。
 */
export const cleanupConfigReloadTimer = function (): void {
    if (reloadTimer) {
        window.clearTimeout(reloadTimer)
        reloadTimer = null
    }
    pendingConfigUpdates.clear()
}

/**
 * Handle a local config file modification and push it to the server.
 * 处理本地配置文件修改并推送到服务端。
 * @param path Config file path / 配置文件路径
 * @param plugin Plugin instance / 插件实例
 * @param eventEnter Whether triggered by a file system event / 是否由文件系统事件触发
 * @param content Optional content (e.g. LocalStorage virtual file) / 可选内容（如 LocalStorage 虚拟文件）
 */
export const configModify = async function (path: string, plugin: FastSync, eventEnter: boolean = false, content?: string) {
    if (plugin.settings.configSyncEnabled == false || plugin.settings.readonlySyncEnabled) return
    if (!isPathInConfigSyncDirs(path, plugin)) return
    if (plugin.configConflicts?.has(path)) return
    if (eventEnter && plugin.ignoredConfigFiles.has(path)) return
    if (configIsPathExcluded(path, plugin)) return

    // For file system events (no content), intercept LocalStorage virtual paths
    // 如果是文件系统事件（无 content），拦截 LocalStorage 虚拟路径
    if (!content && path.startsWith(plugin.localStorageManager.syncPathPrefix)) return

    plugin.addIgnoredConfigFile(path)

    let contentStr = content || ""
    let contentHash = ""
    let contentSize = 0
    let mtime = 0
    let ctime = 0

    if (content !== undefined) {
        // Use the provided content directly (usually LocalStorage)
        // 直接使用传入的内容（通常是 LocalStorage）
        contentHash = hashContent(content)
        contentSize = content.length
        mtime = Date.now()
        ctime = Date.now()
    } else {
        // Read from the file system
        // 从文件系统读取
        const filePath = normalizePath(path)
        try {
            const exists = await plugin.app.vault.adapter.exists(filePath)
            if (exists) {
                const stat = await plugin.app.vault.adapter.stat(filePath)
                if (stat) {
                    contentHash = await hashFileAsync(plugin.app, filePath)
                    const contentBuf = await plugin.app.vault.adapter.readBinary(filePath)
                    contentStr = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(contentBuf)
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

    // --- Hash check ---
    // If the current content hash matches the recorded hash, there is no need to send.
    // This usually happens in file system callbacks after a server update is written locally.
    // --- 新增：哈希校验 ---
    // 如果当前内容哈希与已记录的哈希一致，则说明无需发送
    // 这通常发生在接收到服务端更新并写入本地后，文件系统事件触发的回调中
    const savedHash = plugin.configHashManager?.getPathHash(path)
    const lastSyncMtime = plugin.lastSyncMtime.get(path)

    if (savedHash === contentHash && (lastSyncMtime !== undefined && lastSyncMtime === mtime)) {
        plugin.removeIgnoredConfigFile(path)
        // Also update ConfigManager state to avoid misjudgment next time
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
    // Temporarily store hash in pending map, update configHashManager only after server SettingModifyAck
    // 将 hash 暂存到 pending map，等待服务端 SettingModifyAck 后再写入 configHashManager
    plugin.pendingConfigDeleteAcks.delete(path)
    plugin.pendingConfigModifies.set(path, contentHash)
    plugin.localStorageManager.savePending('pendingConfigModifies', plugin.pendingConfigModifies)
    if (!await plugin.concurrencyLimiter.waitForSlot(path)) {
        plugin.removeIgnoredConfigFile(path)
        return
    }
    recordSentConfigUpload(plugin, path, contentHash, mtime, contentSize)
    void plugin.websocket.SendMessage("SettingModify", data)

    plugin.removeIgnoredConfigFile(path)
}

/**
 * Handle a local config file deletion and notify the server.
 * 处理本地配置文件删除并通知服务端。
 * @param path Config file path / 配置文件路径
 * @param plugin Plugin instance / 插件实例
 * @param eventEnter Whether triggered by a file system event / 是否由文件系统事件触发
 */
export const configDelete = async function (path: string, plugin: FastSync, eventEnter: boolean = false) {
    if (plugin.settings.configSyncEnabled == false || plugin.settings.readonlySyncEnabled) return
    if (!isPathInConfigSyncDirs(path, plugin)) return
    if (plugin.configConflicts?.has(path)) return
    if (eventEnter && plugin.ignoredConfigFiles.has(path)) return
    if (configIsPathExcluded(path, plugin)) return

    // --- Delete interception ---
    // --- 新增：删除拦截 ---
    if (plugin.lastSyncPathDeleted.has(path)) {
        dump(`Config delete intercepted: ${path}`)
        return
    }
    clearConfigUploadSnapshotsForPath(plugin, path)

    plugin.addIgnoredConfigFile(path)
    const data = {
        vault: plugin.settings.vault,
        path: path,
        pathHash: hashContent(path),
    }
    if (!await plugin.concurrencyLimiter.waitForSlot(path)) {
        plugin.removeIgnoredConfigFile(path)
        return
    }
    void plugin.websocket.SendMessage("SettingDelete", data, undefined, () => {
        // Add to pending set only after message is actually buffered; remove hash only on SettingDeleteAck
        // 消息真正写入 TCP 缓冲区后加入 pending set，等待 SettingDeleteAck 再删 hash
        plugin.pendingConfigDeleteAcks.add(path)
    })
    plugin.removeIgnoredConfigFile(path)
}

/**
 * Handle a server-pushed config modification and write it locally.
 * 处理服务端推送的配置修改并写入本地。
 * @param data Received message / 接收到的消息
 * @param plugin Plugin instance / 插件实例
 */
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
    let remoteOverwroteLocal = false
    try {
        if (await plugin.configConflicts?.protect({
            path: data.path, content: data.content, deleted: false,
            revision: (data as ReceiveMessage & { revision?: string }).revision,
        })) {
            plugin.removeIgnoredConfigFile(data.path)
            plugin.recordSyncCompleted('setting', data.pageIndex)
            return
        }
        // Intercept LocalStorage updates
        // 拦截 LocalStorage 更新
        if (isVirtual) {
            if (await plugin.localStorageManager.handleReceivedUpdate(data.path, data.content)) {
                remoteOverwroteLocal = true
                // Remote overwrote the local virtual config: drop in-flight send snapshots for this path so a
                // late Ack cannot roll back the just-established remote baseline.
                // 远端已覆盖本地虚拟配置：清掉本路径在途发送快照，防止迟到旧 Ack 回退刚建立的远端基线。
                clearConfigUploadSnapshotsForPath(plugin, data.path)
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

        // Fail-safe: before overwriting, check for unsynced local edits so a server push
        // doesn't blindly clobber changes the user just made
        // Fail-safe：写盘前检查本地是否有未推送的编辑，避免服务端推送盲覆盖用户刚做的改动
        const hasPendingLocalEdit = plugin.pendingConfigModifies.has(data.path)
        let hasDivergedSinceLastSync = false
        if (!plugin.websocket?.useResourceCommit?.() && !hasPendingLocalEdit) {
            const existingStat = await plugin.app.vault.adapter.stat(filePath)
            if (existingStat) {
                const knownSyncMtime = plugin.lastSyncMtime.get(data.path)
                const localMtimeIsNewer = knownSyncMtime !== undefined && existingStat.mtime > knownSyncMtime
                if (localMtimeIsNewer) {
                    // mtime is newer than what we last synced; confirm with content hash whether
                    // local content actually diverged from the known baseline
                    // mtime 已比上次同步记录的新，进一步用内容哈希确认本地内容是否真的偏离了已知基准
                    const knownBaseHash = plugin.configHashManager.getPathHash(data.path)
                    let localContentHash = plugin.configHashManager.getValidHash(data.path, existingStat.mtime, existingStat.size)
                    if (localContentHash === null) {
                        localContentHash = await hashFileAsync(plugin.app, filePath)
                    }
                    hasDivergedSinceLastSync = localContentHash !== knownBaseHash
                }
            }
        }

        if (!plugin.websocket?.useResourceCommit?.() && (hasPendingLocalEdit || hasDivergedSinceLastSync)) {
            dump(`[FastSync] Skip config overwrite, local unsynced edit detected: ${filePath}`)
            SyncLogManager.getInstance().addLog('receive', 'ConfigModifyConflict', `本地配置存在未同步的改动，跳过服务端覆盖，等待下一轮同步处理冲突: ${filePath}`, 'cancelled', data.path)
            plugin.removeIgnoredConfigFile(data.path)
            plugin.recordSyncCompleted('setting', data.pageIndex)
            return
        }

        await plugin.app.vault.adapter.write(filePath, data.content, { ...(data.ctime > 0 && { ctime: data.ctime }), ...(data.mtime > 0 && { mtime: data.mtime }) })
        remoteOverwroteLocal = true
    } catch (e) {
        dumpError("[writeConfigFile] error:", e)
        if (!checkAndNotifyCaseConflict(e, data.path, plugin, 'ConfigModify')) {
            const message = e instanceof Error ? e.message : String(e);
            SyncLogManager.getInstance().addLog('receive', 'ConfigModify', message, 'error', data.path);
            notifySyncFailureOnce(plugin, data.path, message);
        }
        plugin.configSyncTasks.failed++
    }

    if (!remoteOverwroteLocal) {
        plugin.removeIgnoredConfigFile(data.path)
        plugin.recordSyncCompleted('setting', data.pageIndex)
        return
    }
    // Drop stale upload snapshots before accepting the new baseline.
    clearConfigUploadSnapshotsForPath(plugin, data.path)

    await configReload(data.path, plugin, false, data.content)
    plugin.removeIgnoredConfigFile(data.path)

    // Update ConfigManager file state to avoid re-triggering configModify
    // 更新 ConfigManager 的文件状态，防止重复触发 configModify
    if (plugin.configManager) {
        const absPath = normalizePath(data.path)
        plugin.configManager.updateFileState(absPath, data.mtime)
    }

    if (data.lastTime && data.lastTime > Number(plugin.localStorageManager.getMetadata("lastConfigSyncTime"))) {
        plugin.localStorageManager.setMetadata("lastConfigSyncTime", data.lastTime)
    }

    // Update the config hash table
    // 更新配置哈希表
    if (plugin.configHashManager && plugin.configHashManager.isReady()) {
        const filePath = normalizePath(data.path);
        const stat = isVirtual ? null : await plugin.app.vault.adapter.stat(filePath);
        // For virtual paths, use pushed mtime and content length as size
        // 如果是虚拟路径，mtime 使用推送过来的，size 使用内容长度
        const size = isVirtual ? (data.content?.length || 0) : (stat?.size || 0);
        const mtime = data.mtime || (stat?.mtime || 0);
        
        const localHash = plugin.configConflicts && !isVirtual
            ? await hashArrayBuffer(new TextEncoder().encode(data.content).buffer) : data.contentHash
        plugin.configHashManager.setFileHash(data.path, localHash, mtime, size)
        // Record mtime
        // 记录 mtime
        plugin.lastSyncMtime.set(data.path, mtime)
    }

    plugin.recordSyncCompleted('setting', data.pageIndex)
}

/**
 * Handle a server request to upload a local config file.
 * 处理服务端要求上传本地配置文件的请求。
 * @param data Received path message / 接收到的路径消息
 * @param plugin Plugin instance / 插件实例
 */
export const receiveConfigUpload = async function (data: ReceivePathMessage, plugin: FastSync) {
    if (plugin.settings.configSyncEnabled == false) return;
    if (plugin.configConflicts?.has(data.path)) {
        plugin.recordSyncCompleted('setting', data.pageIndex)
        return
    }
    // Read-only mode: do not answer the server's upload request, so local config never overwrites the server (#275)
    // 只读模式：不响应服务端的补传请求，避免本地配置覆盖服务端（#275）
    if (plugin.settings.readonlySyncEnabled) {
        dump(`Read-only mode: Intercepted config upload request for ${data.path}`)
        plugin.recordSyncCompleted('setting', data.pageIndex)
        return
    }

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
                contentStr = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(contentBufRead);
                // Keep compatibility logic
                // 保持兼容性逻辑
                contentBuf = contentBufRead;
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
    // Temporarily store hash in pending map, update configHashManager only after server SettingModifyAck
    // 将 hash 暂存到 pending map，等待服务端 SettingModifyAck 后再写入 configHashManager
    plugin.pendingConfigModifies.set(data.path, contentHash)
    plugin.localStorageManager.savePending('pendingConfigModifies', plugin.pendingConfigModifies)
    // NeedPush-driven upload/ack round trip: SettingModifyAck carries no pageIndex; record the
    // owning page by path for the Ack to look up (see sync_state.ts pendingConfigPushPageIndex comment)
    // NeedPush 驱动的上传-回执往返：SettingModifyAck 本身不带 pageIndex，按 path 记下所属页供 Ack 归账
    // （见 sync_state.ts pendingConfigPushPageIndex 注释）
    if (data.pageIndex !== undefined) {
        plugin.syncState.pendingConfigPushPageIndex.set(data.path, data.pageIndex)
    }
    if (!await plugin.concurrencyLimiter.waitForSlot(data.path)) {
        plugin.removeIgnoredConfigFile(data.path)
        return
    }
    recordSentConfigUpload(plugin, data.path, contentHash, mtime, contentSize)
    void plugin.websocket.SendMessage("SettingModify", sendData, undefined, function () {
        plugin.removeIgnoredConfigFile(data.path);
    }, (data as ReceivePathMessage & { context?: string }).context);
};

/**
 * Handle a server-pushed config mtime update.
 * 处理服务端推送的配置文件 mtime 更新。
 * @param data Received mtime message / 接收到的 mtime 消息
 * @param plugin Plugin instance / 插件实例
 */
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
    let remoteSyncedTime = false
    try {
        if (await plugin.app.vault.adapter.exists(filePath)) {
            const content = await plugin.app.vault.adapter.readBinary(filePath)
            await plugin.app.vault.adapter.writeBinary(filePath, content, { ...(data.ctime > 0 && { ctime: data.ctime }), ...(data.mtime > 0 && { mtime: data.mtime }) })
            remoteSyncedTime = true
        }
    } catch (e) {
        dumpError("[updateConfigFileTime] error:", e)
        if (!checkAndNotifyCaseConflict(e, data.path, plugin, 'ConfigMtime')) {
            const message = e instanceof Error ? e.message : String(e);
            SyncLogManager.getInstance().addLog('receive', 'ConfigMtime', message, 'error', data.path);
            notifySyncFailureOnce(plugin, data.path, message);
        }
        plugin.configSyncTasks.failed++
    }
    if (remoteSyncedTime) {
        // Remote synced this path's timestamp: drop in-flight send snapshots for this path so a late
        // Ack cannot roll back the remote baseline.
        // 远端已同步该路径时间戳：清掉本路径在途发送快照，防止迟到旧 Ack 回退远端基线。
        clearConfigUploadSnapshotsForPath(plugin, data.path)
    }
    plugin.removeIgnoredConfigFile(data.path)

    // Update sync time
    // 更新同步时间
    if (data.lastTime && data.lastTime > Number(plugin.localStorageManager.getMetadata("lastConfigSyncTime"))) {
        plugin.localStorageManager.setMetadata("lastConfigSyncTime", data.lastTime)
    }

    plugin.recordSyncCompleted('setting', data.pageIndex)
}

/**
 * Handle a server-pushed config deletion.
 * 处理服务端推送的配置删除。
 * @param data Received delete message / 接收到的删除消息
 * @param plugin Plugin instance / 插件实例
 */
export const receiveConfigSyncDelete = async function (data: { path: string, lastTime?: number, pageIndex?: number, revision?: string }, plugin: FastSync) {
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
        if (await plugin.configConflicts?.protect({ path: data.path, content: "", deleted: true, revision: data.revision })) {
            plugin.concurrencyLimiter.releaseSlot(data.path)
            plugin.recordSyncCompleted('setting', data.pageIndex)
            return
        }
        const fullPath = normalizePath(data.path)
        if (data.path.startsWith(plugin.localStorageManager.syncPathPrefix)) {
            plugin.localStorageManager.handleReceivedDelete(data.path)
        } else if (await plugin.app.vault.adapter.exists(fullPath)) {
            // Record the deleted path
            // 记录删除路径
            plugin.lastSyncPathDeleted.add(data.path)
            try {
                await adapterRemove(plugin.app.vault.adapter, fullPath)
            } finally {
                // Clean up after 500ms
                // 延时 500ms 清理
                window.setTimeout(() => {
                    plugin.lastSyncPathDeleted.delete(data.path)
                }, 500);
            }
        }
    } catch (e) {
        dumpError("[receiveConfigSyncDelete] error:", e)
        const message = e instanceof Error ? e.message : String(e);
        SyncLogManager.getInstance().addLog('receive', 'ConfigDelete', message, 'error', data.path);
        notifySyncFailureOnce(plugin, data.path, message);
        plugin.configSyncTasks.failed++
        // Preserve hash/state when config deletion fails.
        // 删除失败时保留本地哈希和状态
        if (data.path) plugin.concurrencyLimiter.releaseSlot(data.path)
        plugin.recordSyncCompleted('setting', data.pageIndex)
        return
    }

    // Remote deleted this path: drop in-flight send snapshots for this path so a late Ack cannot
    // roll back or rebuild a baseline for a path the remote just deleted.
    // 远端已删除该路径：清掉本路径在途发送快照，防止迟到旧 Ack 回退或重建已删除路径的基线。
    clearConfigUploadSnapshotsForPath(plugin, data.path)

    // Update ConfigManager file state
    // 更新 ConfigManager 的文件状态
    if (plugin.configManager) {
        plugin.configManager.removeFileState(normalizePath(data.path))
    }

    // Remove from the config hash table
    // 从配置哈希表中删除
    if (plugin.configHashManager && plugin.configHashManager.isReady()) {
        plugin.configHashManager.removeFileHash(data.path)
    }

    // Update sync time
    // 更新同步时间
    if (data.lastTime && data.lastTime > Number(plugin.localStorageManager.getMetadata("lastConfigSyncTime"))) {
        plugin.localStorageManager.setMetadata("lastConfigSyncTime", data.lastTime)
    }
    if (data.path) { plugin.concurrencyLimiter.releaseSlot(data.path) }

    plugin.recordSyncCompleted('setting', data.pageIndex)
}

/**
 * Handle the config sync end message and update task statistics.
 * 处理配置同步结束消息并更新任务统计。
 * @param data Sync end payload / 同步结束数据
 * @param plugin Plugin instance / 插件实例
 */
export const receiveConfigSyncEnd = async function (data: unknown, plugin: FastSync) {
    if (plugin.settings.configSyncEnabled == false) return
    dump(`Receive config sync end:`, data)

    const syncData = data as SyncEndData
    // Update task stats for progress bar
    // 更新任务统计信息，用于进度条计算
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

/**
 * Handle the config sync clear message and optionally restart config sync.
 * 处理配置同步清除消息，并按需重新发起配置同步。
 * @param data Clear message payload / 清除消息数据
 * @param plugin Plugin instance / 插件实例
 */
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
 * Receive SettingModifyAck. Only when a snapshot of this actual send exists and the current
 * content still matches the sent content, write the sent hash into configHashManager and clear
 * pending; otherwise advance the confirmed baseline only (invalidating the cache), with no
 * automatic re-upload and never writing never-sent local content into pendingConfigModifies.
 * Sync accounting that does not depend on disk reads completes before the first await, so a stale
 * Ack resuming after I/O cannot delete a newer round's page index or release a slot prematurely.
 * 收到 SettingModifyAck：仅当存在本次实际发送的快照、且当前内容仍与发送内容一致时，
 * 才把发送哈希写入 configHashManager 并清除 pending；否则只推进已确认基准（让缓存失效），
 * 不做自动补传，也绝不把从未发送的本地内容写进 pendingConfigModifies。
 * 不依赖磁盘读取的同步记账在首个 await 前完成，避免旧 Ack 在 I/O 期间误删新一轮页号或提前释放槽位。
 * @param data Ack payload / 回执数据
 * @param plugin Plugin instance / 插件实例
 */
export const receiveConfigModifyAck = async function (data: { lastTime?: number; path?: string; clientOpId?: string }, plugin: FastSync) {
    if (data.path && data.clientOpId?.startsWith("cfg-")) {
        // A late resolution receipt cannot consume an unrelated FIFO upload.
        if (await plugin.configConflicts?.acknowledge(data.path, data.clientOpId)) {
            plugin.concurrencyLimiter.releaseSlot(data.path)
        }
        return
    }
    // Complete sync accounting that does not depend on disk reads first (#325): sync time, slot, page attribution.
    // 先同步完成不依赖磁盘读取的记账（#325）：lastConfigSyncTime、并发槽位、页归账。
    if (data.lastTime && data.lastTime > Number(plugin.localStorageManager.getMetadata("lastConfigSyncTime"))) {
        plugin.localStorageManager.setMetadata("lastConfigSyncTime", data.lastTime)
    }
    if (data.path) {
        plugin.concurrencyLimiter.releaseSlot(data.path)
    }
    // Look up the owning download page (NeedPush-driven); a miss means a local user-initiated
    // edit triggered this Ack, falls back to the legacy path
    // 查表归账所属下载页（NeedPush 驱动）；查不到说明是本地用户自发编辑触发的 Ack，走旧路径
    const pushPageIndex = data.path ? plugin.syncState.pendingConfigPushPageIndex.get(data.path) : undefined;
    if (data.path) plugin.syncState.pendingConfigPushPageIndex.delete(data.path)
    plugin.recordSyncCompleted('setting', pushPageIndex)

    if (data.path) {
        const path = data.path
        // Only confirm a snapshot of an actual send. With no snapshot (duplicate/late Ack or a
        // cleared queue) never fall back to pendingConfigModifies: pending may hold local content
        // that was never sent, which must not be treated as server-confirmed.
        // 只确认本次实际发送过的快照。快照缺失（重复/迟到 Ack、队列已被清理）时不得回退到
        // pendingConfigModifies：pending 里可能是从未发送的本地内容，不能当作服务端已确认内容。
        const sentSnapshot = takeSentConfigUpload(plugin, path)
        if (sentSnapshot) {
            const ackedHash = sentSnapshot.hash
            const prefix = plugin.localStorageManager.syncPathPrefix
            const isVirtual = typeof prefix === "string" && path.startsWith(prefix)
            let currentHash: string | null = null
            let exists = false
            let readFailed = false
            if (isVirtual) {
                try {
                    const key = plugin.localStorageManager.pathToKey(path) || ""
                    const value = plugin.localStorageManager.getItemValue(key)
                    if (value !== null && value !== undefined) {
                        exists = true
                        currentHash = hashContent(value)
                    }
                } catch (e) {
                    readFailed = true
                    dumpError(`[FastSync] SettingModifyAck failed to read virtual config: ${path}`, e)
                }
            } else {
                try {
                    const filePath = normalizePath(path)
                    // Capture stat before hashing so a write during the read cannot pair a new stat with old content.
                    // 先抓 stat 再读内容哈希：读期间再变也不会把新 stat 配给旧哈希。
                    const stat = await plugin.app.vault.adapter.stat(filePath)
                    if (stat) {
                        exists = true
                        currentHash = await hashFileAsync(plugin.app, filePath)
                    }
                } catch (e) {
                    readFailed = true
                    dumpError(`[FastSync] SettingModifyAck failed to verify current config: ${path}`, e)
                }
            }
            const currentPending = plugin.pendingConfigModifies.get(path)
            if (!exists && !readFailed) {
                // Config deleted: confirm the server baseline only; clear matching pending per delete flow.
                // 配置已删除：只确认服务端基准，不写缓存；匹配的 pending 按删除流程清掉。
                confirmConfigBaselineWithoutCache(plugin, path, ackedHash)
                if (currentPending === ackedHash) {
                    plugin.pendingConfigModifies.delete(path)
                    plugin.localStorageManager.savePending('pendingConfigModifies', plugin.pendingConfigModifies)
                }
            } else if (readFailed) {
                // Read failed: advance baseline only, no cache write, keep pending and never swallow silently.
                // 读取失败：只推进基准、不写缓存，保留 pending 不静默吞掉。
                confirmConfigBaselineWithoutCache(plugin, path, ackedHash)
            } else if (currentHash === ackedHash) {
                // Current content still matches what was sent: cache with the frozen sent stat/virtual time.
                // 当前内容仍等于已发送内容：用发送时冻结的 stat/虚拟时间写缓存。
                if (plugin.configHashManager && plugin.configHashManager.isReady()) {
                    plugin.configHashManager.setFileHash(
                        path,
                        ackedHash,
                        sentSnapshot.mtime,
                        sentSnapshot.size,
                    )
                }
                if (currentPending === ackedHash) {
                    plugin.pendingConfigModifies.delete(path)
                    plugin.localStorageManager.savePending('pendingConfigModifies', plugin.pendingConfigModifies)
                }
            } else {
                // Content changed: advance the confirmed baseline and invalidate the cache only. The newer
                // content is discovered by the local scan / in-flight configModify; this PR adds no automatic
                // re-upload and never writes a never-sent currentHash into pending; only a stale pending that
                // still equals this confirmed ackedHash is cleared.
                // 内容已变：只推进已确认基准并让缓存失效。新内容由本地扫描 / 在途 configModify 发现，
                // 本 PR 不加自动补传，也绝不把从未发送的 currentHash 写进 pending；仅当旧 pending
                // 仍等于本次已确认的 ackedHash 时才清除它。
                confirmConfigBaselineWithoutCache(plugin, path, ackedHash)
                if (currentPending === ackedHash) {
                    plugin.pendingConfigModifies.delete(path)
                    plugin.localStorageManager.savePending('pendingConfigModifies', plugin.pendingConfigModifies)
                }
            }
        }
    }
}

/**
 * Receive SettingDeleteAck; only remove from configHashManager if path is still pending and update lastConfigSyncTime.
 * 收到 SettingDeleteAck，仅当路径仍在 pending set 中时才从 configHashManager 移除并更新 lastConfigSyncTime。
 * @param data Ack payload / 回执数据
 * @param plugin Plugin instance / 插件实例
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

// Helper logic extraction.
// 辅助逻辑提取。

/**
 * Collect all syncable config file paths under the given config directories.
 * 收集指定配置目录下所有可同步的配置文件路径。
 * @param configDirs Config directories to scan / 待扫描的配置目录列表
 * @param plugin Plugin instance / 插件实例
 * @returns List of config file paths / 配置文件路径列表
 */
export const configAllPaths = async function (configDirs: string[], plugin: FastSync, incomplete?: () => void): Promise<string[]> {
    const paths: string[] = []
    const adapter = plugin.app.vault.adapter
    const isExcluded = (p: string) => configIsPathExcluded(p, plugin)

    /**
     * Recursively scan a generic directory.
     * 递归扫描通用目录。
     * @param dirPath Directory path / 目录路径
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
            incomplete?.()
            dump(`Error scanning directory ${dirPath}:`, e)
        }
    }

    for (const configDir of configDirs) {
        try {
            // Parse the directory name to determine whether it is a custom directory
            // 解析目录名称，用于判断是否为自定义目录
            const normalizedConfigDir = configDir.replace(/\\/g, "/")

            // Special handling for the config directory (backward compatibility and plugin/theme-specific scanning)
            // 特殊处理配置目录（为了向后兼容和针对插件/主题的特定扫描逻辑）
            if (normalizedConfigDir.endsWith(plugin.app.vault.configDir)) {
                const rootItems = await adapter.list(normalizePath(configDir))
                for (const file of rootItems.files) {
                    const fileName = file.split("/").pop() || ""
                    if (fileName.endsWith(".json")) {
                        // 1. Whitelist has highest priority: if matched, include unconditionally
                        // 1. 白名单最高优先级：命中则直接纳入，跳过所有后续排除规则
                        if (isInWhitelist(file, plugin)) {
                            paths.push(file)
                            continue
                        }
                        // 2. Hard exclude (e.g. workspace.json)
                        // 2. 硬编码排除（如 workspace.json）
                        if (CONFIG_ROOT_FILES_EXCLUDE.includes(fileName)) continue
                        // 3. User-defined exclude rules
                        // 3. 用户自定义排除规则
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
                // Generic recursive scan (custom directories sync all files)
                // 通用递归扫描 (自定义目录同步所有文件)
                await scanDirRecursive(configDir)
            }
        } catch (e) {
            incomplete?.()
            dump(`Error processing config dir ${configDir}:`, e)
        }
    }
    return paths
}

/**
 * Remove empty plugin and theme folders under the config directory.
 * 清理配置目录下空的插件与主题文件夹。
 * @param configDir Config directory / 配置目录
 * @param plugin Plugin instance / 插件实例
 */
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
        } catch { /* Ignore errors
        忽略错误 */ }
    }
}

/**
 * Queue a config update and debounce reloading Obsidian config, themes and plugins.
 * 将配置更新加入队列，并防抖重载 Obsidian 配置、主题与插件。
 * @param path Config file path / 配置文件路径
 * @param plugin Plugin instance / 插件实例
 * @param eventEnter Whether triggered by a file system event / 是否由文件系统事件触发
 * @param data Config file content / 配置文件内容
 */
export const configReload = async function (path: string, plugin: FastSync, eventEnter: boolean = false, data: string = "") {
    // Add the update to the pending list
    // 将更新加入待处理列表

    pendingConfigUpdates.set(path, data)

    // Clear the old timer
    // 清除旧计时器
    if (reloadTimer) {
        window.clearTimeout(reloadTimer)
    }

    // Set a new timer with a 1-second delay
    // 设置新计时器，延迟 1 秒

    /**
     * Check sync status and reload configs once syncing has settled.
     * 检查同步状态，并在同步稳定后重载配置。
     */
    const checkAndReload = async () => {
        // If syncing and config sync not marked as end, or tasks not all completed, continue waiting
        // 如果正在同步且配置同步尚未标记结束，或任务尚未全部完成，则继续等待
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
                    // Only set when the value actually changed, to reduce refresh frequency
                    // 仅在值确实改变时才设置，减少刷新频率
                    for (const key in config) {
                        if (Object.prototype.hasOwnProperty.call(config, key)) {
                            if (app.vault.getConfig(key) !== config[key]) {
                                app.vault.setConfig(key, config[key]);
                            }
                        }
                    }

                    if (p === `${configDir}/appearance.json` && app.customCss) {
                        // Fix property name: community themes use cssTheme
                        // 修正属性名：社区主题使用的是 cssTheme
                        const targetTheme = config.cssTheme as string | undefined;
                        if (targetTheme !== undefined) {
                            // Core check: before switching themes, verify the theme exists locally,
                            // to avoid switching before the theme folder finishes downloading and triggering Obsidian's fallback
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
                } catch { /* Ignore errors
                忽略错误 */ }
            } else if (p === `${configDir}/hotkeys.json`) {
                if (app.hotkeys) await app.hotkeys.load()
            } else if (p.startsWith(`${configDir}/snippets/`) && p.endsWith(".css")) {
                if (app.customCss) await app.customCss.readSnippets()
            } else if (p.startsWith(`${configDir}/plugins/`)) {
                const parts = p.split("/")
                // Path layout: .obsidian/plugins/id/file -> parts=[".obsidian", "plugins", "id", "file"]
                // 路径结构：.obsidian/plugins/id/file -> parts=[".obsidian", "plugins", "id", "file"]
                if (parts.length >= 4) {
                    const id = parts[2]
                    pluginsToReload.add(id)
                }
            }
        }

        // Handle plugin reloads uniformly
        // Process fast-note-sync last to ensure other plugins reload first
        // 统一处理插件重载
        // 将 fast-note-sync 移到最后处理，确保其他插件先重载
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

            // Special handling for this plugin's own update:
            // if main.js or manifest.json changed, follow the normal reload flow;
            // otherwise (e.g. only data.json changed), skip reloading to avoid disrupting the plugin
            // 特殊处理本插件的更新：
            // 如果 main.js 或 manifest.json 更新了，则进行正常的重载流程
            // 否则（例如仅 data.json 更新），跳过重载以免影响插件运行
            if (id === selfId) {
                if (hasMainJsUpdate || hasManifestUpdate) {
                    dump(`[FastNoteSync] Detected critical update for self, triggering reload.`);
                    plugin.websocket.unRegister();
                    // Fall through to reload logic
                    // 继续执行后续重载逻辑
                } else {
                    continue;
                }
            }

            const isCurrentlyEnabled = app.plugins.enabledPlugins.has(id)
            const shouldBeEnabled = plugin.configManager && plugin.configManager.enabledPlugins.has(id)

            if (isCurrentlyEnabled) {
                // If currently enabled, reload it (disable then enable)
                // 如果当前已启用，则执行重载逻辑（先停再开）
                await app.plugins.disablePlugin(id)
                await app.plugins.enablePlugin(id)
            } else if (communityPluginsUpdated && shouldBeEnabled) {
                // If currently disabled, enable only when this sync includes the latest community-plugins.json requiring it
                // 如果当前未启用，仅当本次同步包含了最新的 community-plugins.json 且要求启用时才开启
                await app.plugins.enablePlugin(id)
            }
        }
        if (app.setting?.activeTab) app.setting.activeTab.display()
    }

    reloadTimer = window.setTimeout(() => { void checkAndReload(); }, 1000)
}


/**
 * Extracted operator mapping.
 * 提取 Operator 映射。
 */
// Legacy operator map (kept for reference):
// 旧版 Operator 映射（保留备查）：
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
