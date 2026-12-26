import { normalizePath } from "obsidian";

import { hashContentAsync, dump, dumpError, configIsPathExcluded, getConfigSyncCustomDirs, showSyncNotice, hashFileAsync, debounce, LocalStateFileMirror } from "../utils/helpers";
import { configAllPaths, isWatchableConfigPath } from "../sync/operator_config";
import { $ } from "../../i18n/lang";
import type FastSync from "../../main";


/**
 * Hash cache structure.
 * 哈希缓存结构。
 */
interface HashCache {
    hash: string;
    mtime: number;
    size: number;
}

/**
 * Config hash manager.
 * Manages the mapping between config file paths and their hashes, persisted in localStorage.
 * 配置哈希管理器。
 * 负责管理配置文件路径与哈希值的映射关系，存储在 localStorage 中。
 */
export class ConfigHashManager {
    private listening = false;
    private revision = 0;
    private manifest?: { paths: Set<string>; time: number; scope: string; cursor: number };
    private changed = new Set<string>();

    private isVirtualPath(path: string): boolean {
        const prefix = this.plugin.localStorageManager?.syncPathPrefix;
        return typeof prefix === "string" && prefix.length > 0 && path.startsWith(prefix);
    }

    /** Invalidate independently of the note/attachment inventory. / 配置与笔记附件清单独立失效。 */
    resetInventory(active = this.listening): void {
        this.revision++;
        this.listening = active;
        this.manifest = undefined;
        this.changed.clear();
    }

    /** Never admit unknown paths past the directory whitelist. / 未知路径必须重新走目录白名单。 */
    observeConfig(path: string): void {
        const normalizedPath = normalizePath(path);
        if (
            typeof isWatchableConfigPath === "function" &&
            (!isWatchableConfigPath(normalizedPath, this.plugin) || configIsPathExcluded(normalizedPath, this.plugin))
        ) {
            return;
        }
        this.revision++;
        if (!this.manifest?.paths.has(normalizedPath)) this.resetInventory();
        else this.changed.add(normalizedPath);
        const hash = this.getPathHash(normalizedPath);
        if (hash && this.hashMap.get(normalizedPath)?.mtime) this.setBaselineHash(normalizedPath, hash);
    }

    beginInventory(incremental: boolean) {
        if (!this.listening) return;
        const scope = JSON.stringify(this.plugin.settings);
        const cursor = Number(this.plugin.localStorageManager.getMetadata("lastConfigSyncTime"));
        const now = Date.now();
        const manifest = this.manifest;
        const pending = this.plugin.pendingConfigModifies;
        const generation = ++this.revision;
        const current = () => generation === this.revision;
        const subset = incremental && manifest && scope === manifest.scope && cursor >= manifest.cursor &&
            now >= manifest.time && now - manifest.time < 300_000 && pending.size === 0
            ? Array.from(this.changed) : undefined;
        const retry = new Set<string>();
        return {
            subset, retry, current,
            finish: (paths: string[], complete: boolean, isFull = !subset) => {
                if (!current()) return;
                if (!complete || retry.size > 4096) { this.resetInventory(); return; }
                this.manifest = !isFull && manifest
                    ? manifest
                    : { paths: new Set(paths.map((p) => normalizePath(p))), scope, cursor, time: now };
                this.manifest.cursor = cursor;
                this.changed = retry;
            },
        };
    }

    private plugin: FastSync;
    private hashMap: Map<string, HashCache> = new Map();
    private storageKey: string;
    private isInitialized: boolean = false;
    // Dirty flag + debounced flush: high-frequency single writes (download/Ack paths) no longer
    // synchronously JSON.stringify the entire map per item, preventing main-thread blocking and blank screens.
    // 脏标记 + 防抖落盘：高频单条写入（下载/Ack 路径）不再逐条同步整表 JSON.stringify，
    // 避免高频写 localStorage 阻塞主线程导致界面白屏。
    private isDirty: boolean = false;
    private debouncedFlush: () => void;
    // File mirror: fallback recovery after mobile OS clears localStorage.
    // 文件镜像：localStorage 被移动端系统清除后的兜底恢复。
    private mirror: LocalStateFileMirror;

    /**
     * Create a ConfigHashManager instance.
     * 创建 ConfigHashManager 实例。
     * @param plugin Plugin instance / 插件实例
     */
    constructor(plugin: FastSync) {
        this.plugin = plugin;
        // Stable storage key independent of vault name: mobile iCloud may rename the vault folder,
        // which would invalidate vault-name-bound legacy keys (same fix as getInternalKey in
        // local_storage_manager.ts). Legacy key migration is handled in loadFromStorage.
        // 与 vault 名无关的稳定存储键：iCloud 手机端会把库文件夹改名，绑定 vault 名的旧 key 会失效
        // (与 local_storage_manager.ts getInternalKey 的修复同理)，历史键迁移见 loadFromStorage。
        this.storageKey = `fns-configHashMap`;
        this.debouncedFlush = debounce(() => this.flush(), 500);
        this.mirror = new LocalStateFileMirror(plugin, "configHashMap.json");
    }

    /**
     * Mark as dirty and schedule a debounced flush (used on high-frequency single-write paths).
     * 标记为脏并安排一次防抖落盘（用于高频单条写入路径）。
     */
    private scheduleSave(): void {
        this.isDirty = true;
        this.debouncedFlush();
    }

    /**
     * Flush dirty data immediately (used when persistence must be guaranteed, e.g. sync end or plugin unload).
     * 立即将脏数据落盘（用于同步结束、插件卸载等需要保证持久化的时机）。
     */
    flush(): void {
        if (this.isDirty) {
            this.isDirty = false;
            this.saveToStorage();
        }
        // Flush the mirror last: covers both the write just scheduled by saveToStorage
        // and any in-flight debounced mirror write unrelated to isDirty.
        // 最后冲镜像：既包含 saveToStorage 刚安排的一份，也包含与 isDirty 无关的防抖中镜像写。
        this.mirror.flush();
    }

    /**
     * Initialize the hash map.
     * Only performs a full config file traversal when localStorage is absent; on a miss it tries
     * restoring from the file mirror first, and rebuilds only if the mirror is also missing.
     * 初始化哈希表。
     * 只在 localStorage 不存在时执行完整的配置文件遍历；localStorage 未命中时先尝试文件镜像恢复，
     * 镜像也没有才真正重建。
     */
    async initialize(): Promise<void> {
        dump("ConfigHashManager: starting init");

        // Try loading from localStorage.
        // 尝试从 localStorage 加载。
        const loaded = this.loadFromStorage();

        if (loaded) {
            dump(`ConfigHashManager: loaded from localStorage (${this.hashMap.size} configs)`);
            this.isInitialized = true;
            return;
        }

        // localStorage miss: try restoring from the file mirror without notices or rebuild.
        // localStorage 未命中：尝试从文件镜像恢复，不弹通知、不重建。
        const mirrored = await this.mirror.read();
        if (mirrored && this.parseAndLoad(mirrored)) {
            dump("ConfigHashManager: restored hash map from file mirror");
            this.saveToStorage();
            this.isInitialized = true;
            return;
        }

        dump("ConfigHashManager: no data in localStorage or file mirror, building config hash map");
        await this.buildConfigHashMap();
        this.isInitialized = true;
    }

    /**
     * Check whether the manager has finished initializing.
     * 检查是否已初始化。
     * @returns True if initialized / 已初始化返回 true
     */
    isReady(): boolean {
        return this.isInitialized;
    }

    /**
     * Scan all config files and LocalStorage entries to build the hash map.
     * 扫描所有配置文件和 LocalStorage 项以构建哈希表。
     */
    private async buildConfigHashMap(): Promise<void> {
        const notice = showSyncNotice($("ui.notice.config_hash_init_start"), 0);

        try {
            // Collect all config file paths.
            // 获取所有配置文件路径。
            const configDir = this.plugin.app.vault.configDir;
            const customDirs = getConfigSyncCustomDirs(this.plugin);
            const configPaths = await configAllPaths([configDir, ...customDirs], this.plugin);

            // Include LocalStorage virtual paths.
            // 添加 LocalStorage 虚拟路径。
            const localStorageConfigs = await this.plugin.localStorageManager.getStorageConfigs();
            const allPaths = [...configPaths, ...localStorageConfigs.map(c => c.path)];

            const totalConfigs = allPaths.length;
            let processedConfigs = 0;

            dump(`ConfigHashManager: scanning ${totalConfigs} configs`);

            // --- PERF: bounded concurrency for cold-build read+hash ---
            // Cold-build path was previously strictly serial read+hash; switched to 6-way bounded
            // concurrency following the scan phase in operator.ts.
            // 冷建路径原先完全串行 read+hash，参照 operator.ts 扫描阶段的 6 路有限并发改造。
            const MAX_CONCURRENT_HASH = 6;
            const hashInFlight = new Set<Promise<void>>();
            const scheduleHashTask = async (task: () => Promise<void>) => {
                let p: Promise<void>;
                p = task().finally(() => hashInFlight.delete(p));
                hashInFlight.add(p);
                if (hashInFlight.size >= MAX_CONCURRENT_HASH) {
                    await Promise.race(hashInFlight);
                }
            };

            for (const path of allPaths) {
                // Skip excluded configs.
                // 跳过已排除的配置。
                if (configIsPathExcluded(path, this.plugin)) {
                    processedConfigs++;
                    continue;
                }

                await scheduleHashTask(async () => {
                    let contentHash: string;

                    // Check whether this is a LocalStorage virtual path.
                    // 检查是否为 LocalStorage 虚拟路径。
                    if (path.startsWith(this.plugin.localStorageManager.syncPathPrefix)) {
                        const key = this.plugin.localStorageManager.pathToKey(path);
                        if (key) {
                            const value = this.plugin.localStorageManager.getItemValue(key);
                            if (value) {
                                contentHash = await hashContentAsync(value);
                                this.hashMap.set(path, { hash: contentHash, mtime: 0, size: 0 });
                            }
                        }
                    } else {
                        // Read the config file from the filesystem.
                        // Note: paths returned by configAllPaths are already relative to the vault,
                        // so there is no need to prepend configDir.
                        // 从文件系统读取配置文件。
                        // 注意：configAllPaths 返回的已经是相对于 Vault 的路径，无需再拼接 configDir。
                        const filePath = normalizePath(path);
                        try {
                            const stat = await this.plugin.app.vault.adapter.stat(filePath);
                            if (stat) {
                                contentHash = await hashFileAsync(this.plugin.app, filePath);
                                this.hashMap.set(path, { hash: contentHash, mtime: stat.mtime, size: stat.size });
                            }
                        } catch (error) {
                            dumpError("Failed to read config file:", error);
                        }
                    }
                });

                processedConfigs++;

                // Update progress every 50 processed configs.
                // 每处理 50 个配置更新一次进度。
                if (processedConfigs % 50 === 0) {
                    notice.setMessage($("ui.notice.config_hash_init_progress", { done: processedConfigs, total: totalConfigs }));
                    // Yield to the main thread to avoid blocking the UI.
                    // 让出主线程，避免阻塞 UI。
                    await new Promise(resolve => window.setTimeout(resolve, 0));
                }
            }

            // Wait for all concurrent hash tasks to finish so persistence sees complete results.
            // 等待所有并发哈希任务收尾，确保后续落盘基于完整结果。
            if (hashInFlight.size > 0) {
                await Promise.all(Array.from(hashInFlight));
            }

            // Persist to localStorage.
            // 保存到 localStorage。
            this.saveToStorage();

            notice.setMessage($("ui.notice.config_hash_init_done", { total: totalConfigs }));
            window.setTimeout(() => notice.hide(), 3000);

            dump(`ConfigHashManager: build complete, ${totalConfigs} configs`);
        } catch (error) {
            notice.hide();
            const errorMsg = error instanceof Error ? error.message : String(error);
            showSyncNotice($("ui.notice.config_hash_init_failed", { msg: errorMsg }));
            dump("ConfigHashManager: build failed", error);
            throw error;
        }
    }

    /**
     * Get the cached hash if mtime and size still match.
     * 获取有效的哈希值。
     * @param path Config path / 配置路径
     * @param mtime File modification time in ms / 文件修改时间戳（毫秒）
     * @param size File size in bytes / 文件大小（字节）
     * @returns Cached hash if valid, otherwise null / 有效则返回缓存哈希，否则返回 null
     */
    getValidHash(path: string, mtime: number, size: number): string | null {
        const cache = this.hashMap.get(path);
        // When mtime and size are 0 (usually virtual paths or legacy entries), force revalidation.
        // 如果 mtime 和 size 为 0，通常是虚拟路径或旧数据，强制重新校验。
        if (cache && cache.mtime === mtime && cache.size === size && mtime !== 0) {
            return cache.hash;
        }
        return null;
    }

    /**
     * Get the stored hash for the given config path.
     * 获取指定路径的哈希值。
     * @param path Config path / 配置路径
     * @returns Stored hash or null if absent / 存储的哈希值，不存在时返回 null
     */
    getPathHash(path: string): string | null {
        return this.hashMap.get(path)?.hash || null;
    }

    /**
     * Get all config paths currently stored in the hash map.
     * 获取哈希表中存储的所有配置路径。
     * @returns Array of config paths / 配置路径数组
     */
    getAllPaths(): string[] {
        return Array.from(this.hashMap.keys());
    }

    /**
     * Add or update the hash entry for a single config.
     * 添加或更新单个配置的哈希。
     * @param path Config path / 配置路径
     * @param hash Content hash / 内容哈希
     * @param mtime File modification time in ms / 文件修改时间戳（毫秒）
     * @param size File size in bytes / 文件大小（字节）
     */
    setFileHash(path: string, hash: string, mtime: number = 0, size: number = 0): void {
        const normalizedPath = normalizePath(path);
        const existed = this.hashMap.has(path);
        this.hashMap.set(path, { hash, mtime, size });
        if (mtime === 0 && size === 0) {
            if (this.manifest?.paths.has(normalizedPath)) {
                this.changed.add(normalizedPath);
                this.revision++;
            } else if (this.manifest && !this.isVirtualPath(normalizedPath)) {
                this.resetInventory();
            } else {
                this.revision++;
            }
        } else if (
            !this.isVirtualPath(normalizedPath) &&
            (!existed || (this.manifest && !this.manifest.paths.has(normalizedPath)))
        ) {
            this.resetInventory();
        }
        this.scheduleSave();
    }

    /**
     * Update only the confirmed baseline hash without binding the current file stat.
     * Used when local config changed again before Ack: getPathHash keeps the server-confirmed
     * hash while getValidHash stays invalid (mtime 0) so the local content is re-checked.
     * 仅更新已确认的同步基准哈希，不绑定当前文件的 mtime/size。
     * 用于 Ack 确认时本地配置已再次变更：getPathHash 仍返回服务端已确认的哈希，
     * 但 getValidHash 会因 mtime 为 0 强制失效，后续必须重新读取校验。
     * @param path Config path / 配置路径
     * @param hash Confirmed baseline hash / 已确认的基准哈希
     */
    setBaselineHash(path: string, hash: string): void {
        const normalizedPath = normalizePath(path);
        if (this.manifest?.paths.has(normalizedPath)) {
            this.changed.add(normalizedPath);
            this.revision++;
        } else if (this.manifest && !this.isVirtualPath(normalizedPath)) {
            this.resetInventory();
        } else {
            this.revision++;
        }
        this.hashMap.set(path, { hash, mtime: 0, size: 0 });
        this.scheduleSave();
    }

    /**
     * Batch-set hash entries and persist once when any entry changes.
     * 批量设置哈希条目并在有变更时持久化一次。
     * @param entries Iterable of [path, hash] pairs / [路径, 哈希] 键值对集合
     * @param getStat Optional callback returning file stat metadata / 可选的文件状态查询回调
     */
    async setFileHashes(entries: Iterable<[string, string]>, getStat?: (path: string) => Promise<{ mtime?: number; size?: number } | null | undefined> | { mtime?: number; size?: number } | null | undefined): Promise<void> {
        let changed = false;
        let needsReset = false;
        for (const [path, hash] of entries) {
            const normalizedPath = normalizePath(path);
            const existed = this.hashMap.has(path);
            const stat = await getStat?.(path);
            this.hashMap.set(path, { hash, mtime: stat?.mtime || 0, size: stat?.size || 0 });
            changed = true;
            if (!this.isVirtualPath(normalizedPath)) {
                if (this.manifest?.paths.has(normalizedPath)) {
                    this.changed.add(normalizedPath);
                } else if (this.manifest || !existed) {
                    needsReset = true;
                }
            }
        }
        if (changed) {
            if (needsReset) this.resetInventory();
            else this.revision++;
            this.saveToStorage();
        }
    }

    /**
     * Bulk-set hashes from a scanned hash map and persist once.
     * 批量从扫描的哈希表中设置并持久化一次。
     * @param scanned Map of scanned path hash caches / 扫描得到的路径哈希缓存映射
     */
    bulkSetFromScanned(scanned: Map<string, { hash: string; mtime: number; size: number }>): void {
        if (scanned.size === 0) return;
        let changed = false;
        for (const [path, cache] of scanned) {
            const existing = this.hashMap.get(path);
            if (!existing || existing.mtime <= cache.mtime) {
                this.hashMap.set(path, { hash: cache.hash, mtime: cache.mtime, size: cache.size });
                changed = true;
            }
        }
        if (changed) this.saveToStorage();
    }


    /**
     * Remove the hash entry for a single config path.
     * 删除指定路径的哈希。
     * @param path Config path / 配置路径
     */
    removeFileHash(path: string): void {
        const normalizedPath = normalizePath(path);
        const deleted = this.hashMap.delete(path) || (normalizedPath !== path && this.hashMap.delete(normalizedPath));
        const removedFromManifest = (this.manifest?.paths.delete(path) ?? false) ||
            (normalizedPath !== path && (this.manifest?.paths.delete(normalizedPath) ?? false));
        const removedFromChanged = this.changed.delete(path) || (normalizedPath !== path && this.changed.delete(normalizedPath));
        if (deleted || removedFromManifest || removedFromChanged) {
            this.revision++;
        }
        if (deleted) {
            this.scheduleSave();
        }
    }

    /**
     * Remove hash entries for multiple config paths.
     * 批量删除指定路径的哈希。
     * @param paths Iterable of config paths to remove / 要删除的配置路径集合
     */
    removeFileHashes(paths: Iterable<string>): void {
        let changed = false;
        let inventoryChanged = false;
        for (const path of paths) {
            const normalizedPath = normalizePath(path);
            const deleted = this.hashMap.delete(path) || (normalizedPath !== path && this.hashMap.delete(normalizedPath));
            const removedFromManifest = (this.manifest?.paths.delete(path) ?? false) ||
                (normalizedPath !== path && (this.manifest?.paths.delete(normalizedPath) ?? false));
            const removedFromChanged = this.changed.delete(path) || (normalizedPath !== path && this.changed.delete(normalizedPath));
            changed = deleted || changed;
            inventoryChanged = deleted || removedFromManifest || removedFromChanged || inventoryChanged;
        }
        if (inventoryChanged) {
            this.revision++;
        }
        if (changed) this.scheduleSave();
    }

    /**
     * Load the hash map from localStorage, migrating legacy key formats if needed.
     * 从 localStorage 加载哈希映射，必要时迁移历史键格式。
     * @returns True if loaded successfully / 加载成功返回 true
     */
    private loadFromStorage(): boolean {
        try {
            let data = this.plugin.app.loadLocalStorage(this.storageKey) as string | null;

            // Migration: if the new key is empty, fall back through legacy key formats from newest to oldest.
            // 迁移逻辑：如果新键无数据，按由新到旧依次回溯历史键格式。
            if (!data) {
                const vaultName = this.plugin.app.vault.getName();
                const legacyKeys = [
                    // Previous version: stable prefix bound to the local vault name.
                    // 上一版：绑定本地库名的稳定前缀。
                    `fns-${vaultName}-configHashMap`,
                    // Earlier version.
                    // 更早版。
                    `fast-note-sync-${vaultName}-configHashMap`,
                    // Even earlier version.
                    // 更更早版。
                    `fast-note-sync-${vaultName}-config-hash-map`,
                    // Original format.
                    // 最原始格式。
                    `fast-note-sync-config-hash-map-${vaultName}`,
                ];
                for (const legacyKey of legacyKeys) {
                    data = this.plugin.app.loadLocalStorage(legacyKey) as string | null;
                    if (data) break;
                }

                if (data) {
                    dump("ConfigHashManager: legacy config hash data found, migrating");
                    this.plugin.app.saveLocalStorage(this.storageKey, data);
                } else {
                    return false;
                }
            }

            return this.parseAndLoad(data);
        } catch (error) {
            dump("ConfigHashManager: failed to load from localStorage", error);
            return false;
        }
    }

    /**
     * Parse serialized hash map data and load it into this.hashMap, supporting legacy hash-only string entries.
     * 解析哈希表数据并装入 this.hashMap，兼容旧版仅存哈希字符串的格式。
     * @param data Serialized JSON string / 序列化的 JSON 字符串
     * @returns True if parsed and loaded successfully / 解析并加载成功返回 true
     */
    private parseAndLoad(data: string): boolean {
        try {
            const parsed = JSON.parse(data) as Record<string, unknown>;
            const migratedMap = new Map<string, HashCache>();
            let needsSave = false;

            for (const [path, value] of Object.entries(parsed)) {
                if (typeof value === "string") {
                    migratedMap.set(path, { hash: value, mtime: 0, size: 0 });
                    needsSave = true;
                } else {
                    migratedMap.set(path, value as HashCache);
                }
            }

            this.hashMap = migratedMap;
            if (needsSave) this.saveToStorage();

            return true;
        } catch (error) {
            dump("ConfigHashManager: failed to parse hash map data", error);
            return false;
        }
    }

    /**
     * Save the hash map to localStorage and mirror it to a file as a fallback against mobile eviction.
     * 保存哈希映射到 localStorage，同时镜像写入文件（兜底移动端 localStorage 被清除）。
     */
    private saveToStorage(): void {
        let data: string;
        try {
            const obj = Object.fromEntries(this.hashMap);
            data = JSON.stringify(obj);
        } catch (error) {
            dump("ConfigHashManager: failed to serialize hash map", error);
            return;
        }

        try {
            this.plugin.app.saveLocalStorage(this.storageKey, data);
        } catch (error) {
            dump("ConfigHashManager: failed to save to localStorage", error);
            const errorMsg = error instanceof Error ? error.message : String(error);
            showSyncNotice($("ui.notice.config_hash_save_failed", { msg: errorMsg }));
        }

        // Still schedule the file mirror write even if localStorage fails (e.g. quota exceeded).
        // 即使 localStorage 写入失败（如配额），镜像写入也照常进行。
        this.mirror.scheduleWrite(data);
    }

    /**
     * Manually rebuild the hash map.
     * Used by the command palette.
     * 手动重建哈希表。
     * 用于命令面板。
     */
    async rebuildHashMap(): Promise<void> {
        dump("ConfigHashManager: manual config hash map rebuild");
        this.clearAll();
        await this.buildConfigHashMap();
    }

    /**
     * Clear all entries from the hash map and persist.
     * 清理哈希表内容。
     */
    clearAll(): void {
        this.resetInventory();
        this.hashMap.clear();
        this.saveToStorage();
    }

    /**
     * Remove hashes for excluded configs.
     * Called when config exclusion settings change.
     * 清理已排除配置的哈希。
     * 当配置排除设置变更时调用。
     */
    cleanupExcludedHashes(): void {
        this.resetInventory();
        let deletedCount = 0;
        for (const path of this.hashMap.keys()) {
            if (configIsPathExcluded(path, this.plugin)) {
                this.hashMap.delete(path);
                deletedCount++;
            }
        }

        if (deletedCount > 0) {
            dump(`ConfigHashManager: cleaned up ${deletedCount} hashes of excluded configs`);
            this.scheduleSave();
        }
    }

    /**
     * Get hash map statistics.
     * 获取统计信息。
     * @returns Object containing total config count and storage key / 包含配置总数和存储键的对象
     */
    getStats(): { totalConfigs: number; storageKey: string } {
        return {
            totalConfigs: this.hashMap.size,
            storageKey: this.storageKey,
        };
    }
}
