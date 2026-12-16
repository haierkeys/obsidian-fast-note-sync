import { normalizePath, App } from "obsidian";

import { hashContent, dump, dumpError, configIsPathExcluded, getSafeCtime, isPathInConfigSyncDirs, showSyncNotice, isInWhitelist, hashFileAsync, checkAndNotifyCaseConflict, parseRules, isPathMatch, SyncRule, isSyncRulesFilePath, isSyncRulesAncestor } from "../utils/helpers";
import { SyncLogManager } from "./sync_log_manager";
import { ReceiveMessage, ReceiveMtimeMessage, ReceivePathMessage, SyncEndData } from "../utils/types";
import type FastSync from "../../main";
import { $ } from "../../i18n/lang";


/**
 * 排除监听文件的常量（针对 .obsidian 根目录）
 */
export const CONFIG_ROOT_FILES_EXCLUDE = ["workspace.json", "workspace-mobile.json"];
export const CONFIG_PLUGIN_EXTS_TO_WATCH = [".json", ".js", ".css"];
export const CONFIG_THEME_EXTS_TO_WATCH = [".css", ".json"];

// 已知非 UTF-8 二进制文件扩展名：无论位于 .obsidian 还是自定义配置目录均拒绝进入 SettingSync，
// 避免 TextDecoder("utf-8", { fatal: true }) 陷入死循环报错（Issue #278 / P1-2）
const CONFIG_BINARY_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|ico|pdf|zip|gz|tar|7z|rar|sqlite|sqlite3|db|wasm|ttf|otf|woff2?|mp3|mp4|mov|avi|wav|ogg|m4a|flac|exe|dll|so|dylib|node|bin|dat)$/i;

// .obsidian 目录内允许通过 SettingSync 同步的 UTF-8 文本配置/字典/样式扩展名（Issue #278）
const CONFIG_TEXT_EXT_RE = /\.(json|jsonc|jsonl|js|mjs|cjs|css|md|canvas|base|yaml|yml|txt|csv|ts|svg|html|htm|xml|toml|ini|conf|cfg|properties|env|dict|aff|dic|plist|sh|bat|ps1|lua|py|rb|sql|graphql|gql|scss|less|styl)$/i;

const REGEX_META_RE = /[.*+?^${}()|[\]\\]/;

function couldWhitelistMatchDescendant(dir: string, whitelist: SyncRule[]): boolean {
    if (whitelist.length === 0) return false;
    const normalizedDir = dir.replace(/\\/g, "/").replace(/\/+$/, "");
    for (const rule of whitelist) {
        if (isPathMatch(normalizedDir, rule.pattern, rule.caseSensitive)) {
            return true;
        }
        const normalizedPattern = rule.pattern.replace(/\\/g, "/").replace(/\/+$/, "");
        if (REGEX_META_RE.test(normalizedPattern)) {
            return true;
        }
        const d = rule.caseSensitive ? normalizedDir : normalizedDir.toLowerCase();
        const p = rule.caseSensitive ? normalizedPattern : normalizedPattern.toLowerCase();
        if (p === d || p.startsWith(d + "/")) {
            return true;
        }
    }
    return false;
}

function advanceLastConfigSyncTime(plugin: FastSync, lastTime?: number): void {
    if (lastTime && lastTime > Number(plugin.localStorageManager.getMetadata("lastConfigSyncTime"))) {
        plugin.localStorageManager.setMetadata("lastConfigSyncTime", lastTime);
    }
}

/**
 * 配置操作函数导出
 */

let reloadTimer: number | null = null;
const pendingConfigUpdates: Map<string, string> = new Map();

/**
 * 清理模块级 reloadTimer（插件卸载时调用，避免定时器在插件卸载后仍触发回调）
 * Clean up the module-level reloadTimer (called on plugin unload to prevent the
 * timer callback from firing after the plugin instance has been unloaded)
 */
export const cleanupConfigReloadTimer = function (): void {
    if (reloadTimer) {
        window.clearTimeout(reloadTimer);
        reloadTimer = null;
    }
    pendingConfigUpdates.clear();
};

export const configModify = async function (path: string, plugin: FastSync, eventEnter: boolean = false, content?: string) {
    if (plugin.settings.configSyncEnabled == false || plugin.settings.readonlySyncEnabled) return;
    const isVirtual = path.startsWith(plugin.localStorageManager.syncPathPrefix);
    const normalizedPath = isVirtual ? path : normalizePath(path);
    if (!isPathInConfigSyncDirs(normalizedPath, plugin)) return;
    if (eventEnter && plugin.ignoredConfigFiles.has(normalizedPath)) return;
    if (configIsPathExcluded(normalizedPath, plugin)) return;

    // 如果是文件系统事件（无 content），拦截 LocalStorage 虚拟路径
    if (content === undefined && isVirtual) return;

    plugin.addIgnoredConfigFile(normalizedPath);
    try {
        let contentStr = content || "";
        let contentHash = "";
        let mtime = 0;
        let ctime = 0;

        if (content !== undefined) {
            // 直接使用传入的内容（通常是 LocalStorage）
            contentHash = hashContent(content);
            mtime = Date.now();
            ctime = Date.now();
        } else {
            // 从文件系统读取
            try {
                const exists = await plugin.app.vault.adapter.exists(normalizedPath);
                if (exists) {
                    const stat = await plugin.app.vault.adapter.stat(normalizedPath);
                    if (stat) {
                        contentHash = await hashFileAsync(plugin.app, normalizedPath);
                        const contentBuf = await plugin.app.vault.adapter.readBinary(normalizedPath);
                        contentStr = new TextDecoder("utf-8", { fatal: true }).decode(contentBuf);
                        mtime = stat.mtime;
                        ctime = getSafeCtime(stat);
                    }
                }
            } catch (error) {
                dumpError("读取配置文件出错:", error);
                SyncLogManager.getInstance().addLog('send', 'ConfigModify', `Unable to read UTF-8 configuration: ${normalizedPath}`, 'error', normalizedPath);
            }
        }

        if (contentHash === "" || mtime === 0) {
            return;
        }

        // --- 哈希校验：相同内容即使 mtime 改变也无需再次上传，避免插件重写配置导致回声 ---
        const savedHash = plugin.configHashManager?.getPathHash(normalizedPath);
        if (savedHash === contentHash) {
            if (plugin.configManager && !isVirtual) {
                plugin.configManager.updateFileState(normalizedPath, mtime);
            }
            dump(`Config modify intercepted (content unchanged): ${normalizedPath}`);
            return;
        }

        const data = {
            vault: plugin.settings.vault,
            path: normalizedPath,
            pathHash: hashContent(normalizedPath),
            content: contentStr,
            contentHash: contentHash,
            mtime: mtime,
            ctime: ctime,
        };

        const acquired = await plugin.concurrencyLimiter.waitForSlot(normalizedPath);
        if (!acquired) return;

        plugin.pendingConfigDeleteAcks.delete(normalizedPath);
        plugin.pendingConfigModifies.set(normalizedPath, contentHash);
        plugin.localStorageManager.savePending('pendingConfigModifies', plugin.pendingConfigModifies);

        const sent = await plugin.websocket.SendMessage("SettingModify", data);
        if (!sent) {
            plugin.concurrencyLimiter.releaseSlot(normalizedPath);
        }
    } finally {
        plugin.removeIgnoredConfigFile(normalizedPath);
    }
};

export const configDelete = async function (path: string, plugin: FastSync, eventEnter: boolean = false) {
    if (plugin.settings.configSyncEnabled == false || plugin.settings.readonlySyncEnabled) return;
    const isVirtual = path.startsWith(plugin.localStorageManager.syncPathPrefix);
    const normalizedPath = isVirtual ? path : normalizePath(path);
    if (!isPathInConfigSyncDirs(normalizedPath, plugin)) return;
    if (eventEnter && plugin.ignoredConfigFiles.has(normalizedPath)) return;
    if (configIsPathExcluded(normalizedPath, plugin)) return;

    // --- 新增：删除拦截 ---
    if (plugin.lastSyncPathDeleted.has(normalizedPath)) {
        dump(`Config delete intercepted: ${normalizedPath}`);
        return;
    }

    plugin.addIgnoredConfigFile(normalizedPath);
    try {
        const acquired = await plugin.concurrencyLimiter.waitForSlot(normalizedPath);
        if (!acquired) return;

        const data = {
            vault: plugin.settings.vault,
            path: normalizedPath,
            pathHash: hashContent(normalizedPath),
        };
        const sent = await plugin.websocket.SendMessage("SettingDelete", data, undefined, () => {
            // 消息真正写入 TCP 缓冲区后加入 pending set，等待 SettingDeleteAck 再删 hash
            plugin.pendingConfigDeleteAcks.add(normalizedPath);
        });
        if (!sent) {
            plugin.concurrencyLimiter.releaseSlot(normalizedPath);
        }
    } finally {
        plugin.removeIgnoredConfigFile(normalizedPath);
    }
};

export const receiveConfigSyncModify = async function (data: ReceiveMessage, plugin: FastSync) {
    if (plugin.settings.configSyncEnabled == false) return;

    const isVirtual = data.path.startsWith(plugin.localStorageManager.syncPathPrefix);
    const normalizedPath = isVirtual ? data.path : normalizePath(data.path);

    if (!isPathInConfigSyncDirs(normalizedPath, plugin)) {
        plugin.recordSyncCompleted('setting', data.pageIndex);
        return;
    }

    if (configIsPathExcluded(normalizedPath, plugin)) {
        plugin.recordSyncCompleted('setting', data.pageIndex);
        return;
    }
    if (plugin.ignoredConfigFiles.has(normalizedPath)) {
        plugin.recordSyncCompleted('setting', data.pageIndex);
        return;
    }

    plugin.addIgnoredConfigFile(normalizedPath);
    try {
        // 拦截 LocalStorage 更新
        if (isVirtual) {
            const updated = await plugin.localStorageManager.handleReceivedUpdate(normalizedPath, data.content);
            if (updated) {
                advanceLastConfigSyncTime(plugin, data.lastTime);
                if (plugin.configHashManager && plugin.configHashManager.isReady()) {
                    const mtime = data.mtime || Date.now();
                    const size = data.content?.length || 0;
                    const hash = data.contentHash || hashContent(data.content || "");
                    plugin.configHashManager.setFileHash(normalizedPath, hash, mtime, size);
                    plugin.lastSyncMtime.set(normalizedPath, mtime);
                }
                plugin.pendingConfigModifies.delete(normalizedPath);
                plugin.localStorageManager.savePending('pendingConfigModifies', plugin.pendingConfigModifies);
                plugin.pendingConfigDeleteAcks.delete(normalizedPath);
            }
            return;
        }

        const folder = normalizedPath.split("/").slice(0, -1).join("/");
        if (folder !== "") {
            const fullFolderPath = normalizePath(folder);
            if (!(await plugin.app.vault.adapter.exists(fullFolderPath))) {
                await plugin.app.vault.adapter.mkdir(fullFolderPath);
            }
        }

        // Fail-safe：写盘前检查本地是否有未推送的编辑，避免服务端推送盲覆盖用户刚做的改动
        const hasPendingLocalEdit = plugin.pendingConfigModifies.has(normalizedPath);
        let hasDivergedSinceLastSync = false;
        let localContentHash: string | null = null;
        const existingStat = await plugin.app.vault.adapter.stat(normalizedPath);

        if (!hasPendingLocalEdit && existingStat) {
            const knownBaseHash = plugin.configHashManager.getPathHash(normalizedPath);
            if (knownBaseHash !== null) {
                localContentHash = await hashFileAsync(plugin.app, normalizedPath);
                hasDivergedSinceLastSync = localContentHash !== knownBaseHash;
            }
        }

        if (hasPendingLocalEdit || hasDivergedSinceLastSync) {
            // P1-10: 若本地内容哈希与服务端一致，说明已收敛，直接更新状态而不产生误报冲突
            if (existingStat) {
                if (localContentHash === null) {
                    localContentHash = await hashFileAsync(plugin.app, normalizedPath);
                }
                if (data.contentHash && localContentHash === data.contentHash) {
                    dump(`[FastSync] Config already matches server hash, converging cleanly: ${normalizedPath}`);
                    const effectiveMtime = existingStat.mtime || data.mtime || 0;
                    if (plugin.configHashManager && plugin.configHashManager.isReady()) {
                        plugin.configHashManager.setFileHash(normalizedPath, data.contentHash, effectiveMtime, existingStat.size || 0);
                        plugin.lastSyncMtime.set(normalizedPath, effectiveMtime);
                    }
                    plugin.configManager?.updateFileState(normalizedPath, effectiveMtime);
                    plugin.pendingConfigModifies.delete(normalizedPath);
                    plugin.localStorageManager.savePending('pendingConfigModifies', plugin.pendingConfigModifies);
                    plugin.pendingConfigDeleteAcks.delete(normalizedPath);
                    advanceLastConfigSyncTime(plugin, data.lastTime);
                    return;
                }
            }

            dump(`[FastSync] Skip config overwrite, local unsynced edit detected: ${normalizedPath}`);
            showSyncNotice($("ui.status.config_conflict_protected", { path: normalizedPath }), 8000);
            SyncLogManager.getInstance().addLog('receive', 'ConfigModifyConflict', `本地配置存在未同步的改动，跳过服务端覆盖，等待下一轮同步处理冲突: ${normalizedPath}`, 'cancelled', normalizedPath);
            return;
        }

        await plugin.app.vault.adapter.write(normalizedPath, data.content, { ...(data.ctime > 0 && { ctime: data.ctime }), ...(data.mtime > 0 && { mtime: data.mtime }) });

        if (isSyncRulesFilePath(plugin, normalizedPath)) {
            await plugin.reloadSyncRulesFromFile();
        }

        await configReload(normalizedPath, plugin, false, data.content);

        // P2-9: 写盘后优先以磁盘实际 stat.mtime 为准（部分移动端/文件系统不支持自定义 mtime）
        const stat = await plugin.app.vault.adapter.stat(normalizedPath);
        const effectiveMtime = stat?.mtime || data.mtime || 0;
        const effectiveSize = stat?.size || 0;

        if (plugin.configManager) {
            plugin.configManager.updateFileState(normalizedPath, effectiveMtime);
        }

        advanceLastConfigSyncTime(plugin, data.lastTime);

        if (plugin.configHashManager && plugin.configHashManager.isReady()) {
            plugin.configHashManager.setFileHash(normalizedPath, data.contentHash, effectiveMtime, effectiveSize);
            plugin.lastSyncMtime.set(normalizedPath, effectiveMtime);
        }

        plugin.pendingConfigModifies.delete(normalizedPath);
        plugin.localStorageManager.savePending('pendingConfigModifies', plugin.pendingConfigModifies);
        plugin.pendingConfigDeleteAcks.delete(normalizedPath);
    } catch (e) {
        dumpError("[writeConfigFile] error:", e);
        if (!checkAndNotifyCaseConflict(e, normalizedPath, plugin, 'ConfigModify')) {
            SyncLogManager.getInstance().addLog('receive', 'ConfigModify', e instanceof Error ? e.message : String(e), 'error', normalizedPath);
        }
        plugin.configSyncTasks.failed++;
    } finally {
        plugin.removeIgnoredConfigFile(normalizedPath);
        plugin.recordSyncCompleted('setting', data.pageIndex);
    }
};

export const receiveConfigUpload = async function (data: ReceivePathMessage, plugin: FastSync) {
    // Issue #275: 入口处即拦截 configSyncEnabled=false 或只读模式，不读取也不上传配置
    if (!plugin.settings.configSyncEnabled || plugin.settings.readonlySyncEnabled) {
        if (plugin.settings.readonlySyncEnabled) {
            dump(`Read-only mode: Intercepted config upload request for ${data.path}`);
        }
        plugin.recordSyncCompleted('setting', data.pageIndex);
        return;
    }

    const isVirtual = data.path.startsWith(plugin.localStorageManager.syncPathPrefix);
    const normalizedPath = isVirtual ? data.path : normalizePath(data.path);

    if (!isPathInConfigSyncDirs(normalizedPath, plugin)) {
        plugin.recordSyncCompleted('setting', data.pageIndex);
        return;
    }

    if (configIsPathExcluded(normalizedPath, plugin)) {
        plugin.recordSyncCompleted('setting', data.pageIndex);
        return;
    }
    if (isVirtual) {
        plugin.recordSyncCompleted('setting', data.pageIndex);
        return;
    }

    let contentStr = "";
    let contentHash = "";
    let contentBuf: ArrayBuffer | null = null;
    let mtime = 0;
    let ctime = 0;

    try {
        const exists = await plugin.app.vault.adapter.exists(normalizedPath);
        if (exists) {
            const stat = await plugin.app.vault.adapter.stat(normalizedPath);
            if (stat) {
                contentHash = await hashFileAsync(plugin.app, normalizedPath);
                const contentBufRead = await plugin.app.vault.adapter.readBinary(normalizedPath);
                contentStr = new TextDecoder("utf-8", { fatal: true }).decode(contentBufRead);
                contentBuf = contentBufRead;
                mtime = stat.mtime;
                ctime = getSafeCtime(stat);
            }
        }
    } catch (error) {
        dumpError("读取配置文件出错:", error);
        SyncLogManager.getInstance().addLog('send', 'ConfigModify', `Unable to read UTF-8 configuration: ${normalizedPath}`, 'error', normalizedPath);
        plugin.configSyncTasks.failed++;
        plugin.recordSyncCompleted('setting', data.pageIndex);
        return;
    }

    if (!contentBuf || mtime === 0) {
        plugin.recordSyncCompleted('setting', data.pageIndex);
        return;
    }

    const sendData = {
        vault: plugin.settings.vault,
        path: normalizedPath,
        pathHash: hashContent(normalizedPath),
        content: contentStr,
        contentHash: contentHash,
        mtime: mtime,
        ctime: ctime,
    };

    const acquired = await plugin.concurrencyLimiter.waitForSlot(normalizedPath);
    if (!acquired) {
        dump(`Config upload aborted (concurrency slot cancelled): ${normalizedPath}`);
        return;
    }

    // 登记 NeedPush 驱动的配置上传路径，供 SettingModifyAck 精确归账（P2-3）
    plugin.syncState.pendingConfigPushPaths.add(normalizedPath);
    if (data.pageIndex !== undefined) {
        plugin.syncState.pendingConfigPushPageIndex.set(normalizedPath, data.pageIndex);
    }
    plugin.pendingConfigModifies.set(normalizedPath, contentHash);
    plugin.localStorageManager.savePending('pendingConfigModifies', plugin.pendingConfigModifies);

    const pushContext = (data as ReceivePathMessage & { context?: string }).context || plugin.syncState.activeSyncContext || undefined;
    const sent = await plugin.websocket.SendMessage("SettingModify", sendData, undefined, undefined, pushContext);
    if (!sent) {
        plugin.concurrencyLimiter.releaseSlot(normalizedPath);
        plugin.syncState.pendingConfigPushPaths.delete(normalizedPath);
        plugin.syncState.pendingConfigPushPageIndex.delete(normalizedPath);
        plugin.configSyncTasks.failed++;
        plugin.recordSyncCompleted('setting', data.pageIndex);
    }
};

export const receiveConfigSyncMtime = async function (data: ReceiveMtimeMessage & { context?: string }, plugin: FastSync) {
    if (plugin.settings.configSyncEnabled == false) return;

    const isVirtual = data.path.startsWith(plugin.localStorageManager.syncPathPrefix);
    const normalizedPath = isVirtual ? data.path : normalizePath(data.path);

    if (!isPathInConfigSyncDirs(normalizedPath, plugin)) {
        plugin.concurrencyLimiter.releaseSlot(normalizedPath);
        plugin.recordSyncCompleted('setting', data.pageIndex);
        return;
    }

    if (configIsPathExcluded(normalizedPath, plugin)) {
        plugin.concurrencyLimiter.releaseSlot(normalizedPath);
        plugin.recordSyncCompleted('setting', data.pageIndex);
        return;
    }
    if (plugin.ignoredConfigFiles.has(normalizedPath)) {
        plugin.concurrencyLimiter.releaseSlot(normalizedPath);
        plugin.recordSyncCompleted('setting', data.pageIndex);
        return;
    }

    plugin.addIgnoredConfigFile(normalizedPath);
    try {
        if (!isVirtual && await plugin.app.vault.adapter.exists(normalizedPath)) {
            const content = await plugin.app.vault.adapter.readBinary(normalizedPath);
            await plugin.app.vault.adapter.writeBinary(normalizedPath, content, { ...(data.ctime > 0 && { ctime: data.ctime }), ...(data.mtime > 0 && { mtime: data.mtime }) });

            const stat = await plugin.app.vault.adapter.stat(normalizedPath);
            const effectiveMtime = stat?.mtime || data.mtime || 0;
            const effectiveSize = stat?.size || 0;

            plugin.configManager?.updateFileState(normalizedPath, effectiveMtime);
            plugin.lastSyncMtime.set(normalizedPath, effectiveMtime);

            if (plugin.configHashManager && plugin.configHashManager.isReady()) {
                const pendingHash = plugin.pendingConfigModifies.get(normalizedPath);
                const hashToStore = pendingHash ?? plugin.configHashManager.getPathHash(normalizedPath);
                if (hashToStore !== null) {
                    plugin.configHashManager.setFileHash(normalizedPath, hashToStore, effectiveMtime, effectiveSize);
                }
                if (pendingHash !== undefined) {
                    plugin.pendingConfigModifies.delete(normalizedPath);
                    plugin.localStorageManager.savePending('pendingConfigModifies', plugin.pendingConfigModifies);
                }
            }
        }

        advanceLastConfigSyncTime(plugin, data.lastTime);
    } catch (e) {
        dumpError("[updateConfigFileTime] error:", e);
        if (!checkAndNotifyCaseConflict(e, normalizedPath, plugin, 'ConfigMtime')) {
            SyncLogManager.getInstance().addLog('receive', 'ConfigMtime', e instanceof Error ? e.message : String(e), 'error', normalizedPath);
        }
        plugin.configSyncTasks.failed++;
    } finally {
        plugin.removeIgnoredConfigFile(normalizedPath);
        plugin.concurrencyLimiter.releaseSlot(normalizedPath);
        const wasSyncPush =
            plugin.syncState.pendingConfigPushPaths.delete(normalizedPath) ||
            plugin.syncState.pendingConfigPushPageIndex.has(normalizedPath);
        const pushPageIndex = data.pageIndex ?? plugin.syncState.pendingConfigPushPageIndex.get(normalizedPath);
        plugin.syncState.pendingConfigPushPageIndex.delete(normalizedPath);

        const isSyncRoundMtime =
            data.pageIndex !== undefined ||
            wasSyncPush ||
            (plugin.syncState.activeSyncContext !== null && typeof data.context === "string" && data.context === plugin.syncState.activeSyncContext);
        if (isSyncRoundMtime) {
            plugin.recordSyncCompleted('setting', pushPageIndex);
        }
    }
};

export const receiveConfigSyncDelete = async function (data: { path: string, lastTime?: number, pageIndex?: number }, plugin: FastSync) {
    if (plugin.settings.configSyncEnabled == false) return;

    const isVirtual = data.path.startsWith(plugin.localStorageManager.syncPathPrefix);
    const normalizedPath = isVirtual ? data.path : normalizePath(data.path);

    if (!isPathInConfigSyncDirs(normalizedPath, plugin)) {
        plugin.recordSyncCompleted('setting', data.pageIndex);
        return;
    }

    if (configIsPathExcluded(normalizedPath, plugin)) {
        plugin.recordSyncCompleted('setting', data.pageIndex);
        return;
    }
    if (plugin.ignoredConfigFiles.has(normalizedPath)) {
        plugin.recordSyncCompleted('setting', data.pageIndex);
        return;
    }

    try {
        if (!isVirtual && await plugin.app.vault.adapter.exists(normalizedPath)) {
            plugin.lastSyncPathDeleted.add(normalizedPath);
            try {
                await plugin.app.vault.adapter.remove(normalizedPath);
            } finally {
                window.setTimeout(() => {
                    plugin.lastSyncPathDeleted.delete(normalizedPath);
                }, 500);
            }
        }
        if (plugin.configManager && !isVirtual) {
            plugin.configManager.removeFileState(normalizedPath);
        }
        if (plugin.configHashManager && plugin.configHashManager.isReady()) {
            plugin.configHashManager.removeFileHash(normalizedPath);
        }
        plugin.pendingConfigModifies.delete(normalizedPath);
        plugin.localStorageManager.savePending('pendingConfigModifies', plugin.pendingConfigModifies);
        advanceLastConfigSyncTime(plugin, data.lastTime);
    } catch (e) {
        dumpError("[receiveConfigSyncDelete] error:", e);
        SyncLogManager.getInstance().addLog('receive', 'ConfigDelete', e instanceof Error ? e.message : String(e), 'error', normalizedPath);
        plugin.configSyncTasks.failed++;
    } finally {
        plugin.concurrencyLimiter.releaseSlot(normalizedPath);
        plugin.recordSyncCompleted('setting', data.pageIndex);
    }
};

export const receiveConfigSyncEnd = async function (data: unknown, plugin: FastSync) {
    if (plugin.settings.configSyncEnabled == false) return;
    dump(`Receive config sync end:`, data);

    const syncData = data as SyncEndData;
    // 更新任务统计信息，用于进度条计算 (Update task stats for progress bar)
    plugin.configSyncTasks.needUpload = syncData.needUploadCount || 0;
    plugin.configSyncTasks.needModify = syncData.needModifyCount || 0;
    plugin.configSyncTasks.needSyncMtime = syncData.needSyncMtimeCount || 0;
    plugin.configSyncTasks.needDelete = syncData.needDeleteCount || 0;

    const totalTasks = plugin.configSyncTasks.needUpload + plugin.configSyncTasks.needModify + plugin.configSyncTasks.needSyncMtime + plugin.configSyncTasks.needDelete;
    // 无待执行任务时立即推进 lastConfigSyncTime；有任务时由 checkSyncCompletion 在无失败完成后统一推进
    if (totalTasks === 0 && syncData.lastTime) {
        advanceLastConfigSyncTime(plugin, syncData.lastTime);
    }
    plugin.syncTypeCompleteCount++;
};

export const receiveConfigSyncClear = async function (_data: unknown, plugin: FastSync) {
    plugin.localStorageManager.setMetadata("lastConfigSyncTime", 0);
    showSyncNotice($("ui.status.clear_success"));
    plugin.configSyncTasks.completed++;

    if (plugin.isWaitClearSync) {
        plugin.isWaitClearSync = false;
        const { handleSync } = await import("./operator");
        void handleSync(plugin, false, "config");
    }
};

/**
 * 收到 SettingModifyAck，将 pending hash 转移到正式 configHashManager 并更新 lastConfigSyncTime
 * Receive SettingModifyAck, move pending hash to formal configHashManager and update lastConfigSyncTime
 */
export const receiveConfigModifyAck = async function (data: { lastTime?: number; path?: string }, plugin: FastSync) {
    const isVirtual = !!data.path && data.path.startsWith(plugin.localStorageManager.syncPathPrefix);
    const normalizedPath = data.path ? (isVirtual ? data.path : normalizePath(data.path)) : "";

    if (normalizedPath) {
        const contentHash = plugin.pendingConfigModifies.get(normalizedPath);
        if (contentHash !== undefined) {
            if (plugin.configHashManager && plugin.configHashManager.isReady()) {
                let mtime = 0;
                let size = 0;
                if (isVirtual) {
                    mtime = Date.now();
                    size = plugin.localStorageManager.getItemValue(plugin.localStorageManager.pathToKey(normalizedPath) || "")?.length || 0;
                } else {
                    const stat = await plugin.app.vault.adapter.stat(normalizedPath);
                    mtime = stat?.mtime || 0;
                    size = stat?.size || 0;
                }
                plugin.configHashManager.setFileHash(normalizedPath, contentHash, mtime, size);
            }
            plugin.pendingConfigModifies.delete(normalizedPath);
            plugin.localStorageManager.savePending('pendingConfigModifies', plugin.pendingConfigModifies);
        }
    }

    advanceLastConfigSyncTime(plugin, data.lastTime);

    if (normalizedPath) {
        plugin.concurrencyLimiter.releaseSlot(normalizedPath);
    }

    // P2-3: 仅当本次 ACK 对应同步轮次 NeedPush 上传时才推进同步进度
    const wasSyncPush = normalizedPath !== "" && (
        plugin.syncState.pendingConfigPushPaths.delete(normalizedPath) ||
        plugin.syncState.pendingConfigPushPageIndex.has(normalizedPath)
    );
    const pushPageIndex = normalizedPath ? plugin.syncState.pendingConfigPushPageIndex.get(normalizedPath) : undefined;
    if (normalizedPath) {
        plugin.syncState.pendingConfigPushPageIndex.delete(normalizedPath);
    }
    if (wasSyncPush) {
        plugin.recordSyncCompleted('setting', pushPageIndex);
    }
};

/**
 * 收到 SettingDeleteAck，仅当路径仍在 pending set 中时才从 configHashManager 移除并更新 lastConfigSyncTime
 */
export const receiveConfigDeleteAck = function (data: { lastTime?: number; path?: string }, plugin: FastSync) {
    const isVirtual = !!data.path && data.path.startsWith(plugin.localStorageManager.syncPathPrefix);
    const normalizedPath = data.path ? (isVirtual ? data.path : normalizePath(data.path)) : "";

    if (normalizedPath && plugin.pendingConfigDeleteAcks.has(normalizedPath)) {
        if (plugin.configHashManager && plugin.configHashManager.isReady()) {
            plugin.configHashManager.removeFileHash(normalizedPath);
        }
        plugin.pendingConfigDeleteAcks.delete(normalizedPath);
    }
    advanceLastConfigSyncTime(plugin, data.lastTime);
    if (normalizedPath) {
        plugin.concurrencyLimiter.releaseSlot(normalizedPath);
    }
};

/**
 * 辅助逻辑提取
 */

/**
 * 全量扫描和 raw 事件共用配置范围，避免嵌套插件数据被漏掉。
 * Share eligibility between scans and raw events, including nested plugin data.
 */
export const configShouldSyncFile = function (path: string, plugin: FastSync): boolean {
    const isVirtual = path.startsWith(plugin.localStorageManager.syncPathPrefix);
    const normalized = isVirtual ? path : normalizePath(path);
    if (!isPathInConfigSyncDirs(normalized, plugin) || configIsPathExcluded(normalized, plugin)) return false;
    if (normalized.split('/').some(part => part === '.git' || part === '.DS_Store')) return false;
    // Setting 协议仅支持 UTF-8 文本，拒绝已知二进制文件扩展名（含自定义目录），避免陷入 UTF-8 报错循环
    if (!isVirtual && CONFIG_BINARY_EXT_RE.test(normalized)) return false;
    if (isInWhitelist(normalized, plugin)) return true;
    const configRoot = normalizePath(plugin.app.vault.configDir);
    if (!normalized.startsWith(configRoot + '/')) return true;
    const relative = normalized.slice(configRoot.length + 1);
    if (CONFIG_ROOT_FILES_EXCLUDE.includes(relative)) return false;
    return CONFIG_TEXT_EXT_RE.test(relative);
};

export const configAllPaths = async function (configDirs: string[], plugin: FastSync): Promise<string[]> {
    const paths = new Set<string>();
    const visited = new Set<string>();
    const adapter = plugin.app.vault.adapter;
    const whitelistRules = parseRules(plugin.settings.syncExcludeWhitelist || "");

    const scan = async (rawDir: string): Promise<void> => {
        const dir = normalizePath(rawDir);
        if (visited.has(dir) || dir.split('/').includes('.git')) return;
        visited.add(dir);
        if (!(await adapter.exists(dir))) return;
        // Do not return a partial inventory on errors: callers also use it for deletions.
        // 扫描错误必须中止，不能把不完整清单误判为远端应删除的文件。
        const result = await adapter.list(dir);
        for (const file of result.files) {
            if (configShouldSyncFile(file, plugin)) paths.add(normalizePath(file));
            else dump('Config scan excluded unsupported or filtered file:', file);
        }
        // 跳过已被排除的目录，除非存在显式白名单规则可能命中其后代路径
        // Skip descending into excluded folders unless an explicit whitelist rule could match a descendant
        for (const folder of result.folders) {
            const normalizedFolder = normalizePath(folder);
            if (configIsPathExcluded(normalizedFolder, plugin) && !isSyncRulesAncestor(plugin, normalizedFolder) && !couldWhitelistMatchDescendant(normalizedFolder, whitelistRules)) {
                dump('Config scan skipped excluded folder:', normalizedFolder);
                continue;
            }
            await scan(normalizedFolder);
        }
    };
    for (const dir of configDirs) await scan(dir);
    return Array.from(paths);
};

export const configEmptyFoldersClean = async function (configDir: string, plugin: FastSync) {
    if (plugin.settings.configSyncEnabled == false) return;
    const folders = [normalizePath(`${configDir}/plugins`), normalizePath(`${configDir}/themes`)];
    for (const root of folders) {
        try {
            if (!(await plugin.app.vault.adapter.exists(root))) continue;
            const res = await plugin.app.vault.adapter.list(root);
            for (const folder of res.folders) {
                const itemRes = await plugin.app.vault.adapter.list(folder);
                if (itemRes.files.length === 0 && itemRes.folders.length === 0) {
                    await plugin.app.vault.adapter.rmdir(normalizePath(folder), true);
                }
            }
        } catch { /* ignore */ }
    }
};

export const configReload = async function (path: string, plugin: FastSync, _eventEnter: boolean = false, data: string = "") {
    pendingConfigUpdates.set(normalizePath(path), data);

    if (reloadTimer) {
        window.clearTimeout(reloadTimer);
    }

    const checkAndReload = async () => {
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
        };
        const configDir = normalizePath(plugin.app.vault.configDir);

        const updates = Array.from(pendingConfigUpdates.entries());
        const communityPluginsUpdated = updates.some(([p]) => p === `${configDir}/community-plugins.json`);
        pendingConfigUpdates.clear();
        reloadTimer = null;

        try {
            if (app.vault.reloadConfig) await app.vault.reloadConfig();
        } catch (e) {
            dumpError("[Sync] reloadConfig 失败:", e);
        }

        const pluginsToReload = new Set<string>();
        for (const [p, d] of updates) {
            if (p === `${configDir}/app.json` || p === `${configDir}/appearance.json`) {
                try {
                    const config = JSON.parse(d) as Record<string, unknown>;
                    for (const key in config) {
                        if (Object.prototype.hasOwnProperty.call(config, key)) {
                            if (app.vault.getConfig(key) !== config[key]) {
                                app.vault.setConfig(key, config[key]);
                            }
                        }
                    }

                    if (p === `${configDir}/appearance.json` && app.customCss) {
                        const targetTheme = config.cssTheme as string | undefined;
                        if (targetTheme !== undefined) {
                            const themes = (app.customCss as unknown as { themes?: Record<string, unknown> }).themes || {};
                            if (targetTheme === "" || Object.prototype.hasOwnProperty.call(themes, targetTheme)) {
                                if (app.customCss.theme !== targetTheme) {
                                    app.customCss.setTheme(targetTheme);
                                    app.customCss.onConfigChange();
                                }
                            } else {
                                console.warn(`[Sync] 主题 "${targetTheme}" 本地尚未就绪，暂不切换以防重置为默认`);
                            }
                        }
                    }
                } catch (e) {
                    dumpError(`[Sync] 处理 ${p} 失败:`, e);
                }
            } else if (p === `${configDir}/community-plugins.json`) {
                try {
                    const newP = JSON.parse(d) as string[];
                    const oldP = plugin.configManager ? Array.from(plugin.configManager.enabledPlugins) : [];
                    const toE = newP.filter((id: string) => !oldP.includes(id));
                    const toD = oldP.filter((id: string) => !newP.includes(id));
                    if (plugin.configManager) {
                        plugin.configManager.enabledPlugins = new Set(newP);
                    }
                    for (const id of toE) {
                        if (id !== "hot-reload" && id !== "fast-note-sync") {
                            pluginsToReload.add(id);
                        }
                    }
                    for (const id of toD) {
                        if (id !== "hot-reload" && id !== "fast-note-sync") {
                            try {
                                await app.plugins.disablePlugin(id);
                            } catch (e) {
                                dumpError(`[Sync] 停用插件 ${id} 失败:`, e);
                            }
                        }
                    }
                } catch (e) {
                    dumpError("[Sync] 处理 community-plugins.json 失败:", e);
                }
            } else if (p === `${configDir}/hotkeys.json`) {
                try {
                    if (app.hotkeys) await app.hotkeys.load();
                } catch (e) {
                    dumpError("[Sync] 重载 hotkeys.json 失败:", e);
                }
            } else if (p.startsWith(`${configDir}/snippets/`) && p.endsWith(".css")) {
                try {
                    if (app.customCss) await app.customCss.readSnippets();
                } catch (e) {
                    dumpError("[Sync] 重载 snippets 失败:", e);
                }
            } else if (p.startsWith(`${configDir}/plugins/`)) {
                // Issue #249 / #269: 仅当插件核心代码（main.js / manifest.json）更新时才触发完整重载；
                // data.json 变更绝不盲目执行 disablePlugin + enablePlugin，避免跨设备无限重载/弹窗循环
                const parts = p.split("/");
                // .obsidian/plugins/id/file -> parts=[".obsidian", "plugins", "id", "file"]
                if (parts.length === 4 && (parts[3] === "main.js" || parts[3] === "manifest.json")) {
                    const id = parts[2];
                    pluginsToReload.add(id);
                }
            }
        }

        // 将 fast-note-sync 移到最后处理，确保其他插件先重载
        const sortedPlugins = Array.from(pluginsToReload);
        const selfId = "fast-note-sync";
        if (sortedPlugins.includes(selfId)) {
            const index = sortedPlugins.indexOf(selfId);
            sortedPlugins.splice(index, 1);
            sortedPlugins.push(selfId);
        }

        for (const id of sortedPlugins) {
            if (id === "hot-reload") continue;

            const hasMainJsUpdate = updates.some(([p]) => p === `${configDir}/plugins/${id}/main.js`);
            const hasManifestUpdate = updates.some(([p]) => p === `${configDir}/plugins/${id}/manifest.json`);

            if (id === selfId) {
                if (hasMainJsUpdate || hasManifestUpdate) {
                    dump(`[FastNoteSync] Detected critical update for self, triggering reload.`);
                    plugin.websocket.unRegister();
                } else {
                    continue;
                }
            }

            const isCurrentlyEnabled = app.plugins.enabledPlugins.has(id);
            const shouldBeEnabled = plugin.configManager && plugin.configManager.enabledPlugins.has(id);

            try {
                if (isCurrentlyEnabled) {
                    if (hasMainJsUpdate || hasManifestUpdate) {
                        await app.plugins.disablePlugin(id);
                        await app.plugins.enablePlugin(id);
                    }
                } else if (communityPluginsUpdated && shouldBeEnabled) {
                    await app.plugins.enablePlugin(id);
                }
            } catch (e) {
                dumpError(`[Sync] 重载插件 ${id} 失败:`, e);
            }
        }
        if (app.setting?.activeTab) app.setting.activeTab.display();
    };

    reloadTimer = window.setTimeout(() => { void checkAndReload(); }, 1000);
};
