import { TFolder } from "obsidian";

import { dump, isFolderSyncPathExcluded, debounce, LocalStateFileMirror } from "../utils/helpers";
import type FastSync from "../../main";

// Reconciliation delay: wait a few seconds after init to avoid the plugin's startup load spike.
// 对账延迟：初始化后等待若干秒再比对，避开插件刚加载时的启动开销高峰。
const RECONCILE_DELAY_MS = 5000;


/**
 * Folder snapshot manager.
 * Records local folder paths and their last synced timestamp (mtime).
 * Used for offline deletion detection and fast sync checks at startup.
 * 文件夹快照管理器。
 * 负责记录本地文件夹路径及其上一次同步的时间戳 (mtime)，
 * 用于离线删除检测以及启动时的快速同步判定。
 */
export class FolderSnapshotManager {
    private plugin: FastSync;
    private snapshotMap: Map<string, number> = new Map();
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
     * Create a FolderSnapshotManager instance.
     * 创建 FolderSnapshotManager 实例。
     * @param plugin Plugin instance / 插件实例
     */
    constructor(plugin: FastSync) {
        this.plugin = plugin;
        // Stable storage key independent of vault name: mobile iCloud may rename the vault folder,
        // which would invalidate vault-name-bound legacy keys (same fix as getInternalKey in
        // local_storage_manager.ts). Legacy key migration is handled in loadFromStorage.
        // 与 vault 名无关的稳定存储键：iCloud 手机端会把库文件夹改名，绑定 vault 名的旧 key 会失效
        // (与 local_storage_manager.ts getInternalKey 的修复同理)，历史键迁移见 loadFromStorage。
        this.storageKey = `fns-folderSnapshot`;
        this.debouncedFlush = debounce(() => this.flush(), 500);
        this.mirror = new LocalStateFileMirror(plugin, "folderSnapshot.json");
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
     * Initialize the folder snapshot map.
     * 初始化快照表。
     */
    async initialize(): Promise<void> {
        const loaded = this.loadFromStorage();
        if (loaded) {
            this.isInitialized = true;
            // Adopted a persisted snapshot, which may have drifted if external tools changed
            // folders (it has never been reconciled against the real vault). Schedule a lightweight
            // background reconciliation to fix it; the buildSnapshot branch is freshly built from
            // vault state and is inherently consistent, so it does not need reconciliation.
            // 采用了持久化快照，其内容可能因外部工具改动目录而漂移（新增/删除文件夹后从未与
            // 真实 vault 对账过）。安排一次轻量后台对账去修正，buildSnapshot 分支是刚从 vault
            // 现状构建的，天然一致，无需对账。
            this.scheduleReconciliation();
            return;
        }

        // localStorage miss: try restoring from the file mirror without notices or rebuild.
        // localStorage 未命中：尝试从文件镜像恢复，不弹通知、不重建。
        const mirrored = await this.mirror.read();
        if (mirrored && this.parseAndLoad(mirrored)) {
            dump("FolderSnapshotManager: restored snapshot from file mirror");
            this.saveToStorage();
            this.isInitialized = true;
            // Mirror-restored data may also have drifted; schedule reconciliation just like the localStorage hit branch.
            // 镜像恢复的数据同样可能漂移，与 localStorage 命中分支一样安排对账。
            this.scheduleReconciliation();
            return;
        }

        await this.buildSnapshot();
        this.isInitialized = true;
    }

    /**
     * Schedule a lightweight background reconciliation.
     * 安排一次轻量后台对账。
     */
    private scheduleReconciliation(): void {
        window.setTimeout(() => {
            this.reconcileWithVault();
        }, RECONCILE_DELAY_MS);
    }

    /**
     * Diff the current vault's folder set against the snapshot's key set and correct drift:
     * add folders present locally but missing from the snapshot, remove snapshot entries whose
     * local folder is gone. Batches the in-memory Map update then flushes once, instead of
     * triggering the debounced write per item.
     * 比对当前 vault 的文件夹集合与快照 key 集合的差集，修正漂移：
     * 本地新增但快照缺失的文件夹补进去，快照里有但本地已消失的文件夹删掉。
     * 批量更新内存 Map 后走一次 flush 落盘，不逐条触发防抖写入。
     */
    private reconcileWithVault(): void {
        try {
            const files = this.plugin.app.vault.getAllLoadedFiles();
            const vaultFolderPaths = new Set<string>();
            for (const file of files) {
                if (file instanceof TFolder) {
                    if (file.path === "/" || isFolderSyncPathExcluded(file.path, this.plugin)) continue;
                    vaultFolderPaths.add(file.path);
                }
            }

            const toAdd: string[] = [];
            for (const path of vaultFolderPaths) {
                if (!this.snapshotMap.has(path)) toAdd.push(path);
            }
            const toRemove: string[] = [];
            for (const path of this.snapshotMap.keys()) {
                if (!vaultFolderPaths.has(path)) toRemove.push(path);
            }

            if (toAdd.length === 0 && toRemove.length === 0) {
                dump("FolderSnapshotManager: [Reconcile] no drift detected against vault");
                return;
            }

            const now = Date.now();
            for (const path of toAdd) this.snapshotMap.set(path, now);
            for (const path of toRemove) this.snapshotMap.delete(path);

            dump(`FolderSnapshotManager: [Reconcile] drift corrected, added=${toAdd.length}, removed=${toRemove.length}`, { toAdd, toRemove });

            // Reconciliation is a low-frequency one-off event; mark dirty and flush immediately
            // rather than waiting for the debounce window.
            // 对账是低频一次性事件，直接标脏并立即落盘一次，不必等待防抖窗口。
            this.isDirty = true;
            this.flush();
        } catch (error) {
            dump("FolderSnapshotManager: [Reconcile] failed", error);
        }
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
     * Build the initial folder snapshot from the current vault state.
     * 构建初始快照。
     */
    private async buildSnapshot(): Promise<void> {
        try {
            const files = this.plugin.app.vault.getAllLoadedFiles();
            const now = Date.now();
            for (const file of files) {
                if (file instanceof TFolder) {
                    if (file.path === "/" || isFolderSyncPathExcluded(file.path, this.plugin)) continue;

                    // On initial snapshot build, set every folder's mtime to the current timestamp (virtualized).
                    // 初始快照时，所有文件夹的 mtime 设为当前时间（虚拟化）。
                    this.snapshotMap.set(file.path, now);
                }
            }
            this.saveToStorage();
        } catch (error) {
            dump("FolderSnapshotManager: failed to build snapshot", error);
        }
    }

    /**
     * Get the snapshot timestamp for the given folder path.
     * 获取路径的快照时间。
     * @param path Folder path / 文件夹路径
     * @returns Snapshot timestamp in ms, or null if absent / 快照时间戳（毫秒），不存在时返回 null
     */
    getMtime(path: string): number | null {
        return this.snapshotMap.get(path) || null;
    }

    /**
     * Get all folder paths recorded in the snapshot.
     * 获取快照中记录的所有路径。
     * @returns Array of folder paths / 文件夹路径数组
     */
    getAllPaths(): string[] {
        return Array.from(this.snapshotMap.keys());
    }

    /**
     * Update the snapshot timestamp for a single folder.
     * 更新单个文件夹的快照时间。
     * @param path Folder path / 文件夹路径
     * @param mtime Timestamp in ms / 时间戳（毫秒）
     */
    setFolderMtime(path: string, mtime: number): void {
        this.snapshotMap.set(path, mtime);
        this.scheduleSave();
    }

    /**
     * Update the snapshot timestamp for multiple folders and persist once.
     * 批量更新文件夹的快照时间。
     * @param paths Folder paths to update / 要更新的文件夹路径数组
     * @param mtime Timestamp in ms / 时间戳（毫秒）
     */
    setFolderMtimes(paths: string[], mtime: number): void {
        for (const path of paths) {
            this.snapshotMap.set(path, mtime);
        }
        this.saveToStorage();
    }

    /**
     * Remove the snapshot entry for a single folder.
     * 删除路径快照。
     * @param path Folder path / 文件夹路径
     */
    removeFolder(path: string): void {
        if (this.snapshotMap.delete(path)) {
            this.scheduleSave();
        }
    }

    /**
     * Remove snapshot entries for multiple folders.
     * 批量删除文件夹快照。
     * @param paths Iterable of folder paths to remove / 要删除的文件夹路径集合
     */
    removeFolders(paths: Iterable<string>): void {
        let changed = false;
        for (const path of paths) {
            if (this.snapshotMap.delete(path)) {
                changed = true;
            }
        }
        if (changed) {
            this.scheduleSave();
        }
    }

    /**
     * Load the folder snapshot from localStorage, migrating legacy key formats if needed.
     * 从 localStorage 加载快照，必要时迁移历史键格式。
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
                    `fns-${vaultName}-folderSnapshot`,
                    // Earlier version.
                    // 更早版。
                    `fast-note-sync-${vaultName}-folderSnapshot`,
                    // Even earlier version.
                    // 更更早版。
                    `fast-note-sync-${vaultName}-folder-snapshot`,
                    // Original format.
                    // 最原始格式。
                    `fast-note-sync-folder-snapshot-${vaultName}`,
                ];
                for (const legacyKey of legacyKeys) {
                    data = this.plugin.app.loadLocalStorage(legacyKey) as string | null;
                    if (data) break;
                }

                if (data) {
                    dump("FolderSnapshotManager: legacy snapshot data found, migrating");
                    this.plugin.app.saveLocalStorage(this.storageKey, data);
                } else {
                    return false;
                }
            }
            return this.parseAndLoad(data);
        } catch (error) {
            dump("FolderSnapshotManager: failed to load snapshot", error);
            return false;
        }
    }

    /**
     * Parse serialized snapshot data and load it into this.snapshotMap.
     * 解析快照数据并装入 this.snapshotMap。
     * @param data Serialized JSON string / 序列化的 JSON 字符串
     * @returns True if parsed successfully / 解析成功返回 true
     */
    private parseAndLoad(data: string): boolean {
        try {
            const parsed = JSON.parse(data) as Record<string, number>;
            this.snapshotMap = new Map(
                Object.entries(parsed).map(([key, value]) => [key, Number(value)])
            );
            return true;
        } catch (error) {
            dump("FolderSnapshotManager: failed to parse snapshot data", error);
            return false;
        }
    }

    /**
     * Save the snapshot to localStorage and mirror it to a file as a fallback against mobile eviction.
     * 保存快照到 localStorage，同时镜像写入文件（兜底移动端 localStorage 被清除）。
     */
    private saveToStorage(): void {
        let data: string;
        try {
            const obj = Object.fromEntries(this.snapshotMap);
            data = JSON.stringify(obj);
        } catch (error) {
            dump("FolderSnapshotManager: failed to serialize snapshot", error);
            return;
        }

        try {
            this.plugin.app.saveLocalStorage(this.storageKey, data);
        } catch (error) {
            dump("FolderSnapshotManager: failed to save snapshot", error);
        }

        // Still schedule the file mirror write even if localStorage fails.
        // 即使 localStorage 写入失败，镜像写入也照常进行。
        this.mirror.scheduleWrite(data);
    }
}
