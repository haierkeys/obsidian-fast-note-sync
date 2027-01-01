import { isExternalDocumentPath, hashContent, dump, SyncRule } from "../utils/helpers";
import { configModify } from "../sync/operator_config";
import type FastSync from "../../main";

const isExternalPath = (path: string) =>
  typeof isExternalDocumentPath === "function" && isExternalDocumentPath(path);


/**
 * LocalStorage manager.
 * Maps specific localStorage entries to virtual files for synchronization.
 * LocalStorage 管理器。
 * 负责将 localStorage 中的特定项映射为虚拟文件进行同步。
 */
export class LocalStorageManager {
    private plugin: FastSync;
    /**
     * Virtual path prefix for synced localStorage entries.
     * 同步虚拟路径前缀。
     */
    public syncPathPrefix: string = "_localStorage/";
    private lastHashes: Map<string, string> = new Map();
    private lastMtimes: Map<string, number> = new Map();
    private watchTimer: number | null = null;
    private storageHandler: ((event: StorageEvent) => void) | null = null;

    /**
     * Low-level atomic read from localStorage.
     * 底层读原子操作。
     * @param key Storage key / 存储键
     * @returns Stored string value or null / 存储的字符串值或 null
     */
    private read(key: string): string | null {
        return this.plugin.app.loadLocalStorage(key) as string | null;
    }

    /**
     * Low-level atomic write to localStorage.
     * 底层写原子操作。
     * @param key Storage key / 存储键
     * @param value Value to store or null to delete / 要存储的值，传 null 表示删除
     */
    private write(key: string, value: string | null): void {
        this.plugin.app.saveLocalStorage(key, value);
    }

    /**
     * Build the vault-name-independent internal storage key for a metadata field.
     * 构建与 vault 名无关的内部存储键。
     * @param field Metadata field name / 元数据字段名
     * @returns Internal localStorage key / 内部 localStorage 键
     */
    private getInternalKey(field: string): string {
        // Obsidian's loadLocalStorage/saveLocalStorage is already isolated per vault (appId), so
        // prefixing with the vault display name is unnecessary. The old `fns-${vaultName}-${field}`
        // key broke whenever the vault folder was renamed (very common on iCloud mobile sync
        // conflicts, e.g. "Vault 1"): the new key missed old values, api/token/vault were treated
        // as empty and overwritten, permanently losing sync config. Use a vault-name-independent
        // stable key and recover old values via the legacy migration in getMetadata.
        // Obsidian 的 loadLocalStorage/saveLocalStorage 已按 vault(appId) 隔离，无需再叠加 vault 显示名做前缀。
        // 旧实现用 `fns-${vaultName}-${field}`：vault 一旦被改名（iCloud 手机端同步冲突会把库文件夹改成 "Vault 1" 等，
        // 非常常见），新 key 读不到旧值 → api/token/vault 被判为空 → 又被回存覆盖，同步配置永久丢失。
        // 改用与 vault 名无关的稳定 key，配合 getMetadata 的历史键迁移逻辑找回旧数据。
        return `fns-${field}`;
    }

    /**
     * Read a plugin metadata field from localStorage, migrating legacy keys if needed.
     * 从 localStorage 读取插件元数据项，必要时迁移历史键。
     * @param field Metadata field name / 元数据字段名
     * @returns Parsed metadata value / 解析后的元数据值
     */
    getMetadata(field: 'lastNoteSyncTime' | 'lastFileSyncTime' | 'lastConfigSyncTime' | 'lastFolderSyncTime' | 'lastSyncSuccessTime' | 'clientName' | 'isInitSync' | 'serverVersion' | 'serverChangelog' | 'serverVersionIsNew' | 'serverVersionNewName' | 'serverVersionNewLink' | 'serverVersionNewChangelogContent' | 'serverVersionChangelogContent' | 'pluginVersionIsNew' | 'pluginVersionNewName' | 'pluginVersionNewLink' | 'pluginVersionNewChangelogContent' | 'pluginVersionChangelogContent' | 'internalExcludes' | 'apiToken' | 'apiUrl' | 'vault' | 'autoRedirectEnabled' | 'wsPreProbeEnabled' | 'serverVersionHistory' | 'pluginVersionHistory'): unknown {
        const newKey = this.getInternalKey(field);
        let value = this.read(newKey);

        // Migration: if the new key is missing, try legacy key formats and migrate the first hit.
        // 迁移逻辑：新 key 读不到时，依次回溯历史格式的键，命中即迁移到新的稳定 key。
        if (value === null) {
            const vaultName = this.plugin.app.vault.getName();
            const remoteVault = this.plugin.settings.vault;
            // Try legacy key formats from newest to oldest.
            // 按由新到旧的顺序尝试历史键格式。
            const legacyKeys = [
                // Previous version: bound to local vault name.
                // 上一版：绑定本地库名。
                `fns-${vaultName}-${field}`,
                // Earlier version: bound to local vault name.
                // 更早版：绑定本地库名。
                `fast-note-sync-${vaultName}-${field}`,
            ];
            // If settings contain a different remote vault name, also try those formats for early renames.
            // 若设置里存有与当前不同的远端库名，再补上远端库名格式（应对早期改名场景）。
            if (remoteVault && remoteVault !== vaultName) {
                legacyKeys.push(`fns-${remoteVault}-${field}`);
                legacyKeys.push(`fast-note-sync-${remoteVault}-${field}`);
            }

            let oldValue: string | null = null;
            for (const legacyKey of legacyKeys) {
                oldValue = this.read(legacyKey);
                if (oldValue !== null) break;
            }

            if (oldValue !== null) {
                value = oldValue;
                // Automatically migrate to the new stable key.
                // 自动同步到新键。
                this.write(newKey, value);
            }
        }
        if (field.endsWith('Time')) {
            return value ? Number(value) : 0;
        }
        if (field === 'isInitSync' || field === 'serverVersionIsNew' || field === 'pluginVersionIsNew') {
            return value === 'true';
        }
        return value || "";
    }

    /**
     * Write a plugin metadata field to localStorage.
     * 设置元数据项。
     * @param field Metadata field name / 元数据字段名
     * @param value Value to store / 要存储的值
     */
    setMetadata(field: 'lastNoteSyncTime' | 'lastFileSyncTime' | 'lastConfigSyncTime' | 'lastFolderSyncTime' | 'lastSyncSuccessTime' | 'clientName' | 'isInitSync' | 'serverVersion' | 'serverChangelog' | 'serverVersionIsNew' | 'serverVersionNewName' | 'serverVersionNewLink' | 'serverVersionNewChangelogContent' | 'serverVersionChangelogContent' | 'pluginVersionIsNew' | 'pluginVersionNewName' | 'pluginVersionNewLink' | 'pluginVersionNewChangelogContent' | 'pluginVersionChangelogContent' | 'internalExcludes' | 'apiToken' | 'apiUrl' | 'vault' | 'autoRedirectEnabled' | 'wsPreProbeEnabled' | 'serverVersionHistory' | 'pluginVersionHistory', value: unknown): void {
        this.write(this.getInternalKey(field), String(value));
    }

    /**
     * Get internal sync exclusion rules.
     * 获取内部排除规则。
     * @returns Array of internal exclusion rules / 内部排除规则数组
     */
    getInternalExcludes(): SyncRule[] {
        const value = this.getMetadata('internalExcludes');
        if (!value) return [];
        try {
            return JSON.parse(value as string) as SyncRule[];
        } catch (e) {
            dump("[LocalStorageManager] Failed to parse internalExcludes:", e);
            return [];
        }
    }

    /**
     * Set internal sync exclusion rules.
     * 设置内部排除规则。
     * @param rules Exclusion rules to store / 要保存的排除规则数组
     */
    setInternalExcludes(rules: SyncRule[]): void {
        this.setMetadata('internalExcludes', JSON.stringify(rules));
    }

    // --- Pending persistence methods: protect against data loss on crash ---
    // --- pending 持久化方法：防止崩溃导致数据丢失 ---

    /**
     * Serialize an in-memory pending Map to localStorage.
     * 将内存中的 pending Map 序列化写入 localStorage。
     * @param field Pending map field name / pending Map 字段名
     * @param map Map of pending entries to persist / 待持久化的 pending 映射
     */
    savePending(field: 'pendingNoteModifies' | 'pendingUploadHashes' | 'pendingConfigModifies' | 'pendingDownloadCommits', map: Map<string, string>): void {
        try {
            this.write(this.getInternalKey(field), JSON.stringify(Object.fromEntries(map)));
        } catch (e) {
            dump(`[LocalStorageManager] Failed to persist ${field}:`, e);
        }
    }

    /**
     * Load a pending Map from localStorage.
     * 从 localStorage 加载 pending Map。
     * @param field Pending map field name / pending Map 字段名
     * @returns Loaded pending entries map / 加载得到的 pending 映射
     */
    loadPending(field: 'pendingNoteModifies' | 'pendingUploadHashes' | 'pendingConfigModifies' | 'pendingDownloadCommits'): Map<string, string> {
        try {
            const raw = this.read(this.getInternalKey(field));
            if (!raw) return new Map();
            const obj = JSON.parse(raw) as Record<string, string>;
            return new Map(Object.entries(obj));
        } catch (e) {
            dump(`[LocalStorageManager] Failed to load pending ${field}:`, e);
            return new Map();
        }
    }

    /**
     * Clear persisted pending data from localStorage.
     * 清除 localStorage 中的 pending 持久化数据。
     * @param field Pending map field name / pending Map 字段名
     */
    clearPending(field: 'pendingNoteModifies' | 'pendingUploadHashes' | 'pendingConfigModifies' | 'pendingDownloadCommits'): void {
        const key = this.getInternalKey(field);
        this.plugin.app.saveLocalStorage(key, null);
    }

    /**
     * Clear all sync timestamps and persisted conflicted paths.
     * Must be called together when the user resets the sync cache,
     * so stale conflict paths do not ghost-resurrect after a fresh sync.
     * 清理所有同步记录时间戳，同时清除持久化的冲突路径记录。
     * 重置同步缓存时必须一并调用，避免旧冲突路径在全新同步后误复活。
     */
    clearSyncTime(): void {
        this.setMetadata('lastNoteSyncTime', 0);
        this.setMetadata('lastFileSyncTime', 0);
        this.setMetadata('lastConfigSyncTime', 0);
        this.setMetadata('lastFolderSyncTime', 0);
        this.setMetadata('isInitSync', false);
        // Also clear persisted conflicted paths so stale conflicts do not re-surface after a fresh sync.
        // 同步清除持久化的冲突路径，避免重启后旧冲突记录在全新同步后误触发冲突列表弹窗。
        this.setConflictedPaths(new Set());
    }

    /**
     * Create a LocalStorageManager instance.
     * 创建 LocalStorageManager 实例。
     * @param plugin Plugin instance / 插件实例
     */
    constructor(plugin: FastSync) {
        this.plugin = plugin;
    }

    /**
     * Start watching tracked localStorage keys for changes.
     * 启动定时检查。
     */
    startWatch() {
        if (this.watchTimer) return;

        dump("[LocalStorageManager] Starting watch...");
        // Load persisted hash and timestamp state.
        // 加载持久化的哈希和时间戳状态。
        this.loadState();

        // 1. Register workspace layout-ready check.
        // 1. 注册工作区布局就绪事件。
        this.plugin.app.workspace.onLayoutReady(() => {
            void this.checkChanges();
        });

        // 2. Register active note switch check.
        // 2. 注册活动笔记切换事件。
        this.plugin.registerEvent(
            this.plugin.app.workspace.on("active-leaf-change", () => {
                void this.checkChanges();
            })
        );

        // 3. Listen for cross-window/tab localStorage changes.
        // 3. 监听跨窗口/标签页的 localStorage 变更。
        if (this.storageHandler) {
            window.removeEventListener("storage", this.storageHandler);
        }
        this.storageHandler = (e) => {
            if (e.key && this.getKeys().includes(e.key)) {
                void this.checkChanges();
            }
        };
        window.addEventListener("storage", this.storageHandler);

        // Mark as started (reuse watchTimer as a boolean flag).
        // 标记为已启动（复用 watchTimer 作为布尔标志）。
        this.watchTimer = 1;
    }

    /**
     * Stop watching localStorage keys (event cleanup is handled by plugin.registerEvent).
     * 停止定时检查（事件清理由 plugin.registerEvent 处理）。
     */
    stopWatch() {
        if (this.storageHandler) {
            window.removeEventListener("storage", this.storageHandler);
            this.storageHandler = null;
        }
        this.watchTimer = null;
    }

    /**
     * Check tracked localStorage keys for changes and trigger sync.
     * 检查变更并触发同步。
     */
    private async checkChanges() {
        // Skip checks when disconnected, syncing, before first sync, or when config sync is disabled.
        // 如果未连接、正在同步、未完成首次同步或未开启配置同步，则跳过检查。
        if (!this.plugin.websocket || !this.plugin.websocket.isConnected()) {
            return;
        }
        if (this.plugin.isSyncing) {
            return;
        }
        if (!this.plugin.isFirstSync) {
            return;
        }
        if (!this.plugin.settings.configSyncEnabled) {
            return;
        }

        const keys = this.getKeys();
        for (const key of keys) {
            const val = this.getItemValue(key);
            if (val === null) continue;

            const currentHash = hashContent(val);
            const lastHash = this.lastHashes.get(key);

            if (currentHash !== lastHash) {
                dump(`[LocalStorageManager] Detected change in key: ${key}`);
                // Content changed: update timestamps and trigger sync.
                // 内容发生变化，更新时间戳并触发同步。
                const mtime = Date.now();
                this.lastHashes.set(key, currentHash);
                this.lastMtimes.set(key, mtime);
                this.saveState();

                const path = this.keyToPath(key);
                dump(`[LocalStorageManager] Triggering configModify for path: ${path}`);
                void configModify(path, this.plugin, false, val);
            }
        }
    }

    /**
     * Persist tracked hashes and timestamps to localStorage.
     * 保存状态（哈希表和时间戳）到 localStorage。
     */
    private saveState() {
        try {
            const state = {
                hashes: Object.fromEntries(this.lastHashes),
                mtimes: Object.fromEntries(this.lastMtimes)
            };
            this.write(this.getInternalKey("local-storage-state"), JSON.stringify(state));
            dump("[LocalStorageManager] State saved.");
        } catch (e) {
            dump("[LocalStorageManager] Failed to save state:", e);
        }
    }

    /**
     * Load persisted hashes and timestamps from localStorage.
     * 从 localStorage 加载状态。
     */
    private loadState() {
        try {
            const stored = this.read(this.getInternalKey("local-storage-state"));
            if (stored) {
                const state = JSON.parse(stored) as { hashes?: Record<string, string>; mtimes?: Record<string, number> };
                if (state.hashes) this.lastHashes = new Map(Object.entries(state.hashes));
                if (state.mtimes) this.lastMtimes = new Map(Object.entries(state.mtimes));
                dump("[LocalStorageManager] State loaded from storage.");
            } else {
                // Backward compatibility with legacy hashes-only format.
                // 兼容旧版。
                const oldHashes = this.read(this.getInternalKey("local-storage-hashes"));
                if (oldHashes) {
                    this.lastHashes = new Map(Object.entries(JSON.parse(oldHashes) as Record<string, string>));
                    dump("[LocalStorageManager] Old hashes loaded.");
                } else {
                    dump("[LocalStorageManager] No stored state found.");
                }
            }
        } catch (e) {
            dump("[LocalStorageManager] Failed to load state:", e);
        }
    }

    /**
     * Get the list of localStorage keys that should be synced.
     * 获取需要同步的键列表。
     * @returns Array of localStorage keys / 需要同步的 localStorage 键数组
     */
    getKeys(): string[] {
        const keys: string[] = [];
        if (this.plugin.settings.pdfSyncEnabled) {
            keys.push("pdfjs.history");
        }
        return keys;
    }

    /**
     * Convert a localStorage key to its virtual sync path.
     * 将键转换为虚拟路径。
     * @param key LocalStorage key / localStorage 键
     * @returns Virtual sync path / 虚拟同步路径
     */
    keyToPath(key: string): string {
        return `${this.syncPathPrefix}${key}`;
    }

    /**
     * Convert a virtual sync path back to its localStorage key.
     * 将虚拟路径转换为键。
     * @param path Virtual sync path / 虚拟同步路径
     * @returns LocalStorage key or null if prefix does not match / localStorage 键，前缀不匹配时返回 null
     */
    pathToKey(path: string): string | null {
        if (path.startsWith(this.syncPathPrefix)) {
            return path.substring(this.syncPathPrefix.length);
        }
        return null;
    }

    /**
     * Read the value of a synced localStorage item.
     * 读取同步项内容。
     * @param key LocalStorage key / localStorage 键
     * @returns Stored value or null / 存储的值或 null
     */
    getItemValue(key: string): string | null {
        return this.read(key);
    }

    /**
     * Write the value of a synced localStorage item.
     * 写入同步项内容。
     * @param key LocalStorage key / localStorage 键
     * @param value Value to write / 要写入的值
     */
    setItemValue(key: string, value: string): void {
        this.write(key, value);
    }

    /**
     * Build virtual config metadata records for all synced localStorage items.
     * 获取所有同步项的虚拟配置信息。
     * @returns Array of virtual config metadata objects / 虚拟配置元数据对象数组
     */
    async getStorageConfigs(): Promise<{ path: string; pathHash: string; contentHash: string; mtime: number; ctime: number; size: number; isLocalStorage: boolean }[]> {
        const keys = this.getKeys();
        const configs = [];

        for (const key of keys) {
            const value = this.getItemValue(key);
            if (value === null) continue;

            const contentHash = hashContent(value);
            const path = this.keyToPath(key);

            // Prefer the persisted mtime; otherwise initialize it to now and persist.
            // 优先使用持久化记录的 mtime，若无则使用当前时间并持久化。
            let mtime = this.lastMtimes.get(key);
            if (!mtime) {
                mtime = Date.now();
                this.lastMtimes.set(key, mtime);
                this.lastHashes.set(key, contentHash);
                this.saveState();
            }

            configs.push({
                path: path,
                pathHash: hashContent(path),
                contentHash: contentHash,
                mtime: mtime,
                ctime: mtime,
                size: value.length,
                isLocalStorage: true
            });
        }

        return configs;
    }

    /**
     * Apply a remote update received for a synced localStorage virtual path.
     * 处理接收到的同步项更新。
     * @param path Virtual sync path / 虚拟同步路径
     * @param content Remote content string / 远端内容字符串
     * @returns True if the path matched a localStorage key and was updated / 路径匹配并更新成功返回 true
     */
    handleReceivedDelete(path: string) {
        const key = this.pathToKey(path);
        if (!key || !this.getKeys().includes(key)) throw Error("Unrecognized storage key");
        this.write(key, null);
        this.lastHashes.delete(key);
        this.lastMtimes.delete(key);
        this.saveState();
    }

    async handleReceivedUpdate(path: string, content: string): Promise<boolean> {
        const key = this.pathToKey(path);
        if (key) {
            dump(`[LocalStorageManager] Received remote update for key: ${key}`);
            const contentHash = hashContent(content);
            this.setItemValue(key, content);

            // Update local hash and timestamp state to prevent echo sync loops.
            // 更新本地哈希和时间戳状态，防止产生回环同步。
            this.lastHashes.set(key, contentHash);
            // Treat remote sync arrival as a modification timestamp.
            // 远端同步过来视为一次修改。
            this.lastMtimes.set(key, Date.now());
            this.saveState();
            return true;
        }
        return false;
    }

    /**
     * Get the persisted set of file paths with pending conflicts.
     * 获取持久化挂起冲突的文件路径集合。
     * @returns Set of conflicted file paths / 挂起冲突的文件路径集合
     */
    getConflictedPaths(): Set<string> {
        try {
            const raw = this.read("fns-conflicted-paths");
            if (!raw) return new Set();
            const arr = JSON.parse(raw) as string[];
            const filtered = new Set(arr.filter(p => typeof p === "string" && !isExternalPath(p)));
            if (filtered.size !== arr.length) this.setConflictedPaths(filtered);
            return filtered;
        } catch (e) {
            dump("[LocalStorageManager] Failed to load conflicted paths:", e);
            return new Set();
        }
    }

    /**
     * Persist the set of file paths with pending conflicts.
     * 保存持久化挂起冲突的文件路径集合。
     * @param paths Set of conflicted file paths / 挂起冲突的文件路径集合
     */
    setConflictedPaths(paths: Set<string>): void {
        try {
            this.write("fns-conflicted-paths", JSON.stringify(Array.from(paths).filter(p => !isExternalPath(p))));
        } catch (e) {
            dump("[LocalStorageManager] Failed to save conflicted paths:", e);
        }
    }
}
