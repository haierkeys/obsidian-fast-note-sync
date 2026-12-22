import { hashContentAsync, dump, isPathExcluded, showSyncNotice, isLargeBinarySyncRisk, describeBinarySyncLimit, logMemorySnapshot, hashFileAsync, debounce, LocalStateFileMirror } from "../utils/helpers";
import { $ } from "../../i18n/lang";
import type FastSync from "../../main";


/**
 * 哈希缓存结构
 */
interface HashCache {
  hash: string;
  mtime: number;
  size: number;
}

/**
 * 文件哈希管理器
 * 负责管理文件路径与哈希值的映射关系,存储在 localStorage 中
 */
export class FileHashManager {
  private plugin: FastSync;
  private hashMap: Map<string, HashCache> = new Map();
  private syncHashMap: Map<string, string> = new Map(); // path -> baseHash
  private storageKey: string;
  private syncStorageKey: string;
  private isInitialized: boolean = false;
  // 脏标记 + 防抖落盘：高频单条写入（下载/Ack 路径）不再逐条同步整表 JSON.stringify，
  // 避免高频写 localStorage 阻塞主线程导致界面白屏
  private isDirty: boolean = false;
  private debouncedFlush: () => void;
  // 文件镜像：localStorage 被移动端系统清除后的兜底恢复
  private mirror: LocalStateFileMirror;
  private syncMirror: LocalStateFileMirror;

  constructor(plugin: FastSync) {
    this.plugin = plugin;
    // 与 vault 名无关的稳定存储键：iCloud 手机端会把库文件夹改名，绑定 vault 名的旧 key 会失效
    // (与 local_storage_manager.ts getInternalKey 的修复同理)，历史键迁移见 loadFromStorage
    this.storageKey = `fns-fileHashMap`;
    this.syncStorageKey = `fns-syncHashMap`;
    this.debouncedFlush = debounce(() => this.flush(), 500);
    this.mirror = new LocalStateFileMirror(plugin, "fileHashMap.json");
    this.syncMirror = new LocalStateFileMirror(plugin, "syncHashMap.json");
  }

  /**
   * 标记为脏并安排一次防抖落盘（用于高频单条写入路径）
   */
  private scheduleSave(): void {
    this.isDirty = true;
    this.debouncedFlush();
  }

  /**
   * 立即将脏数据落盘（用于同步结束、插件卸载等需要保证持久化的时机）
   */
  flush(): void {
    if (this.isDirty) {
      this.isDirty = false;
      this.saveToStorage();
    }
    // 最后冲镜像：既包含 saveToStorage 刚安排的一份，也包含与 isDirty 无关的防抖中镜像写
    this.mirror.flush();
    this.syncMirror.flush();
  }

  /**
   * 初始化哈希表
   * 只在 localStorage 不存在时执行完整的文件遍历；localStorage 未命中时先尝试文件镜像恢复，
   * 镜像也没有才真正重建 (移动端 localStorage 被系统清除时避免每次启动全量重建 + 弹通知)
   */
  async initialize(): Promise<void> {
    dump("FileHashManager: starting init");

    // 1. 先恢复云端确认同步基准表 (syncHashMap)。
    // Restore the acknowledged baseline first: restoring the computed cache below may call
    // saveToStorage(), which also persists syncHashMap. Saving before this step overwrote the
    // saved baseline (localStorage and syncHashMap.json) with the constructor-empty map, so a
    // restart after iOS evicted localStorage lost every acknowledgement.
    let hasRestoredSync = this.loadSyncFromStorage();
    if (hasRestoredSync) {
      dump(`FileHashManager: loaded sync baseline from localStorage (${this.syncHashMap.size} files)`);
    }
    if (!hasRestoredSync || this.syncHashMap.size === 0) {
      // An empty localStorage baseline must not win over a populated mirror.
      const mirroredSync = await this.syncMirror.read();
      if (mirroredSync && this.parseAndLoadSync(mirroredSync) && this.syncHashMap.size > 0) {
        dump(`FileHashManager: restored sync baseline from file mirror (${this.syncHashMap.size} files)`);
        this.saveSyncToStorage();
        hasRestoredSync = true;
      }
    }

    // 2. 恢复本地最新计算哈希缓存表 (hashMap)
    const loaded = this.loadFromStorage();
    let hasRestoredMap = false;

    if (loaded) {
      dump(`FileHashManager: loaded local hash cache from localStorage (${this.hashMap.size} files)`);
      hasRestoredMap = true;
    } else {
      const mirrored = await this.mirror.read();
      if (mirrored && this.parseAndLoad(mirrored)) {
        dump("FileHashManager: restored local hash cache from file mirror");
        this.saveHashMapToStorage();
        hasRestoredMap = true;
      }
    }

    if (!hasRestoredMap) {
      dump("FileHashManager: no local cache in localStorage or file mirror, building hash map");
      await this.buildFileHashMap();
    }

    // 3. 数据平滑迁移：全新用户或旧版插件升级用户 (syncHashMap 尚未创建但 hashMap 已有历史数据)
    if (!hasRestoredSync) {
      dump("FileHashManager: sync baseline is empty, migrating from local hash cache...");
      for (const [path, cache] of this.hashMap.entries()) {
        this.syncHashMap.set(path, cache.hash);
      }
      this.saveSyncToStorage();
    }

    this.isInitialized = true;
  }

  private loadSyncFromStorage(): boolean {
    try {
      const data = this.plugin.app.loadLocalStorage(this.syncStorageKey) as string | null;
      if (!data) return false;
      return this.parseAndLoadSync(data);
    } catch (error) {
      dump("FileHashManager: failed to load sync baseline from localStorage", error);
      return false;
    }
  }

  private parseAndLoadSync(data: string): boolean {
    try {
      const parsed = JSON.parse(data) as Record<string, string>;
      this.syncHashMap = new Map(Object.entries(parsed));
      return true;
    } catch (error) {
      dump("FileHashManager: failed to parse sync baseline hash data", error);
      return false;
    }
  }

  /**
   * 检查是否已初始化
   */
  isReady(): boolean {
    return this.isInitialized;
  }

  private async buildFileHashMap(): Promise<void> {
    const notice = showSyncNotice($("ui.notice.file_hash_init_start"), 0);

    try {
      const files = this.plugin.app.vault.getFiles();

      const totalFiles = files.length;
      let processedFiles = 0;

      dump(`FileHashManager: scanning ${totalFiles} files`);

      // --- PERF: bounded concurrency for cold-build read+hash ---
      // 冷建路径原先完全串行 read+hash，参照 operator.ts 扫描阶段的 6 路有限并发改造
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

      for (const file of files) {
        // 跳过已排除的文件
        if (isPathExcluded(file.path, this.plugin)) {
          processedFiles++;
          continue;
        }

        if (file.extension !== "md" && isLargeBinarySyncRisk(file.stat.size, this.plugin)) {
          dump(`FileHashManager: skip large binary hash (${describeBinarySyncLimit(this.plugin)} limit): ${file.path}`, file.stat.size);
          processedFiles++;
          continue;
        }

        await scheduleHashTask(async () => {
          try {
            let contentHash: string;

            // 根据文件类型选择不同的哈希计算方式
            if (file.extension === "md") {
              // md 文件使用文本内容计算哈希
              let content: string | null = await this.plugin.app.vault.read(file);
              contentHash = await hashContentAsync(content);
              content = null; // 显式释放引用 (Explicitly release reference)
            } else {
              contentHash = await hashFileAsync(this.plugin.app, file.path);
              logMemorySnapshot(`after hash ${file.path}`);
            }

            this.hashMap.set(file.path, {
              hash: contentHash,
              mtime: file.stat.mtime,
              size: file.stat.size
            });
          } catch (error) {
            // 单个文件哈希计算失败不应中断整个构建过程
            const msg = error instanceof Error ? error.message : String(error);
            dump(`FileHashManager: hash failed, skipping file: ${file.path}`, error);
            console.warn(`[FastNoteSync] skipping file ${file.path}: ${msg}`);
          }
        });

        processedFiles++;

        // 每处理 50 个文件更新一次进度 (Update progress every 50 files)
        if (processedFiles % 50 === 0) {
          notice.setMessage($("ui.notice.file_hash_init_progress", { done: processedFiles, total: totalFiles }));
          // 让出主线程,避免阻塞 UI
          await new Promise(resolve => window.setTimeout(resolve, 0));
        }
      }

      // 等待所有并发哈希任务收尾，确保后续落盘基于完整结果
      if (hashInFlight.size > 0) {
        await Promise.all(Array.from(hashInFlight));
      }

      // 仅保存到本地哈希缓存表，避免在 initialize() 加载 syncHashMap 之前覆盖写入空基准表
      // Save only the local hash cache so we do not overwrite syncHashMap before initialize() loads it
      this.saveHashMapToStorage();

      notice.setMessage($("ui.notice.file_hash_init_done", { total: totalFiles }));
      window.setTimeout(() => notice.hide(), 3000);

      dump(`FileHashManager: build complete, ${totalFiles} files`);
    } catch (error) {
      notice.hide();
      const msg = error instanceof Error ? error.message : String(error);
      showSyncNotice($("ui.notice.file_hash_init_failed", { msg }));
      dump("FileHashManager: build failed", error);
      throw error;
    }
  }

  /**
   * 获取有效的哈希值
   * 如果缓存存在且 mtime/size 匹配，则返回缓存的哈希，否则返回 null
   */
  getValidHash(path: string, mtime: number, size: number): string | null {
    const cache = this.hashMap.get(path);
    if (cache && cache.mtime === mtime && cache.size === size) {
      return cache.hash;
    }
    return null;
  }

  /**
   * 获取指定路径的同步基准哈希值 (提供给同步作为 baseHash 的唯一来源)
   */
  getPathHash(path: string): string | null {
    return this.syncHashMap.get(path) || null;
  }

  /**
   * 获取已成功同步的所有文件路径 (用于检测离线删除与拉取缺失文件)
   */
  getAllPaths(): string[] {
    return Array.from(this.syncHashMap.keys());
  }

  /**
   * 添加或更新单个文件的对齐基准哈希值 (在 Ack 确认或收到推送时调用)
   */
  setFileHash(path: string, hash: string, mtime: number = 0, size: number = 0): void {
    this.hashMap.set(path, { hash, mtime, size });
    this.syncHashMap.set(path, hash);
    this.scheduleSave();
  }

  /**
   * 仅更新已确认的同步基准哈希，不缓存当前文件的 stat 与本地哈希
   * 用于 Ack 确认时本地内容已再次变更：只能确认服务端持有发送时的旧哈希，
   * 不能把当前新内容标成已同步；同时丢弃该路径可能残留的旧本地缓存，迫使后续重新计算哈希
   * Update only the confirmed sync baseline without caching a local stat/hash.
   * Used when local content changed again before Ack: confirm the sent hash while keeping
   * the current bytes unsynced and dropping any stale local cache entry for that path.
   */
  setBaselineHash(path: string, hash: string): void {
    const cacheDeleted = this.hashMap.delete(path);
    const previous = this.syncHashMap.get(path);
    const baselineChanged = previous !== hash;
    if (baselineChanged) this.syncHashMap.set(path, hash);
    if (baselineChanged || cacheDeleted) this.scheduleSave();
  }

  /**
   * SyncEnd 兜底补偿写入 (仅更新本地缓存, 绝不更新同步基准表)
   * SyncEnd fallback cannot prove server confirmed the write; only Ack path may update syncHashMap
   */
  setFileHashes(entries: Iterable<[string, string]>, getStat?: (path: string) => { mtime?: number; size?: number } | null | undefined): void {
    let changed = false;
    for (const [path, hash] of entries) {
      const stat = getStat?.(path);
      this.hashMap.set(path, { hash, mtime: stat?.mtime || 0, size: stat?.size || 0 });
      changed = true;
    }
    if (changed) this.saveHashMapToStorage();
  }

  /**
   * 删除指定路径的哈希
   */
  removeFileHash(path: string): void {
    const deleted1 = this.hashMap.delete(path);
    const deleted2 = this.syncHashMap.delete(path);
    if (deleted1 || deleted2) {
      this.scheduleSave();
    }
  }

  removeFileHashes(paths: Iterable<string>): void {
    let changed = false;
    for (const path of paths) {
      changed = this.hashMap.delete(path) || changed;
      changed = this.syncHashMap.delete(path) || changed;
    }
    if (changed) this.scheduleSave();
  }

  /**
   * 从 localStorage 加载哈希映射
   */
  private loadFromStorage(): boolean {
    try {
      let data = this.plugin.app.loadLocalStorage(this.storageKey) as string | null;

      // 迁移逻辑：如果新键无数据，按由新到旧依次回溯历史键格式
      if (!data) {
        const vaultName = this.plugin.app.vault.getName();
        const legacyKeys = [
          `fns-${vaultName}-fileHashMap`,                      // 上一版：绑定本地库名的稳定前缀
          `fast-note-sync-${vaultName}-fileHashMap`,           // 更早版
          `fast-note-sync-${vaultName}-file-hash-map`,         // 更更早版
          `fast-note-sync-file-hash-map-${vaultName}`,         // 最原始格式
        ];
        for (const legacyKey of legacyKeys) {
          data = this.plugin.app.loadLocalStorage(legacyKey) as string | null;
          if (data) break;
        }

        if (data) {
          dump("FileHashManager: legacy hash map data found, migrating");
          this.plugin.app.saveLocalStorage(this.storageKey, data);
        } else {
          return false;
        }
      }

      return this.parseAndLoad(data);
    } catch (error) {
      dump("FileHashManager: failed to load from localStorage", error);
      return false;
    }
  }

  /**
   * 解析哈希表数据并装入 this.hashMap，兼容旧版仅存哈希字符串的格式
   * Parse hash map data and load it into this.hashMap, compatible with the old hash-only string format
   */
  private parseAndLoad(data: string): boolean {
    try {
      const parsed = JSON.parse(data) as Record<string, unknown>;
      // 数据迁移逻辑：如果值是字符串，说明是旧版数据，需要重新构建或设为默认值
      // Data migration: if value is string, it's old version data; need to migrate or default
      const migratedMap = new Map<string, HashCache>();
      let needsSave = false;

      for (const [path, value] of Object.entries(parsed)) {
        if (typeof value === "string") {
          // 旧版数据：只有哈希。由于缺失 mtime/size，我们将它们设为 0，
          // 这样下次同步时会重新触发计算并更新为新格式。
          // Old data: hash only. Set mtime/size to 0 so next sync triggers recalculation and updates to new format.
          migratedMap.set(path, { hash: value, mtime: 0, size: 0 });
          needsSave = true;
        } else {
          migratedMap.set(path, value as HashCache);
        }
      }

      this.hashMap = migratedMap;
      if (needsSave) this.saveHashMapToStorage();

      return true;
    } catch (error) {
      dump("FileHashManager: failed to parse hash map data", error);
      return false;
    }
  }

  /**
   * 仅将本地哈希缓存表 (hashMap) 保存到 localStorage 并镜像写入文件，不触碰同步基准表 (syncHashMap)
   * Persist only the local hash cache (hashMap) to localStorage and its file mirror without touching syncHashMap
   */
  private saveHashMapToStorage(): void {
    let data: string;
    try {
      const obj = Object.fromEntries(this.hashMap);
      data = JSON.stringify(obj);
    } catch (error) {
      dump("FileHashManager: failed to serialize hash map", error);
      return;
    }

    try {
      this.plugin.app.saveLocalStorage(this.storageKey, data);
    } catch (error) {
      dump("FileHashManager: failed to save to localStorage", error);
      const msg = error instanceof Error ? error.message : String(error);
      showSyncNotice($("ui.notice.file_hash_save_failed", { msg }));
    }

    // 即使 localStorage 写入失败 (如配额)，镜像写入也照常进行
    this.mirror.scheduleWrite(data);
  }

  /**
   * 保存哈希映射到 localStorage，同时镜像写入文件 (兜底移动端 localStorage 被清除)
   */
  private saveToStorage(): void {
    this.saveHashMapToStorage();
    // 同步保存基准哈希表
    this.saveSyncToStorage();
  }

  private saveSyncToStorage(): void {
    let data: string;
    try {
      const obj = Object.fromEntries(this.syncHashMap);
      data = JSON.stringify(obj);
    } catch (error) {
      dump("FileHashManager: failed to serialize sync baseline hash map", error);
      return;
    }

    try {
      this.plugin.app.saveLocalStorage(this.syncStorageKey, data);
    } catch (error) {
      dump("FileHashManager: failed to save sync baseline hash map to localStorage", error);
    }

    this.syncMirror.scheduleWrite(data);
  }

  /**
   * 手动重建哈希表
   * 用于命令面板
   */
  /**
   * 手动重建哈希表
   * 用于命令面板
   */
  async rebuildHashMap(): Promise<void> {
    dump("FileHashManager: manual hash map rebuild");
    this.clearAll();
    await this.buildFileHashMap();
    // 重新扫描完成后，将本地最新计算的哈希复制写入同步基准，作为当前最新的同步对齐基准
    for (const [path, cache] of this.hashMap.entries()) {
      this.syncHashMap.set(path, cache.hash);
    }
    this.saveSyncToStorage();
  }

  /**
   * 清理所有哈希表内容
   */
  clearAll(): void {
    this.hashMap.clear();
    this.syncHashMap.clear();
    this.saveToStorage();
  }

  /**
   * Bulk-set hashes from a scanned hash map and persist once.
   * Used to eagerly commit computed hashes during scan, breaking the
   * Catch-22 where hashes are never persisted because SyncEnd is never received.
   */
  /**
   * 批量更新扫描得出的哈希值 (仅写入本地缓存以优化性能，绝不更新同步基准表)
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
    if (changed) {
      // 仅触发本地缓存表的 localStorage 和文件镜像保存
      // Persist only the local hash cache and its file mirror
      this.saveHashMapToStorage();
    }
  }

  /**
   * 清清理已排除文件的哈希
   * 当同步排除设置变更时调用
   */
  cleanupExcludedHashes(): void {
    let deletedCount = 0;
    for (const path of this.hashMap.keys()) {
      if (isPathExcluded(path, this.plugin)) {
        this.hashMap.delete(path);
        this.syncHashMap.delete(path);
        deletedCount++;
      }
    }

    if (deletedCount > 0) {
      dump(`FileHashManager: cleaned up ${deletedCount} hashes of excluded files`);
      this.scheduleSave();
    }
  }

  /**
   * 获取统计信息
   */
  getStats(): { totalFiles: number; storageKey: string } {
    return {
      totalFiles: this.hashMap.size,
      storageKey: this.storageKey,
    };
  }
}
