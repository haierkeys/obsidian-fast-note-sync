import { hashContentAsync, dump, isPathExcluded, showSyncNotice, isLargeBinarySyncRisk, describeBinarySyncLimit, logMemorySnapshot, hashFileAsync, debounce, LocalStateFileMirror } from "../utils/helpers";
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
  private debouncedFlush: (() => void) & { cancel: () => void };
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
    this.debouncedFlush.cancel();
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
    dump("FileHashManager: 开始初始化");

    // 1. 先恢复云端确认同步基准表 (syncHashMap)，防止后续保存 hashMap 时把空的 syncHashMap 写覆盖掉
    const loadedSync = this.loadSyncFromStorage();
    let hasRestoredSync = loadedSync;

    if (loadedSync && this.syncHashMap.size > 0) {
      dump(`FileHashManager: 从 localStorage 加载同步基准成功,共 ${this.syncHashMap.size} 个文件`);
    } else {
      const mirroredSync = await this.syncMirror.read();
      if (mirroredSync) {
        const parsedMirrorSync = this.parseSyncData(mirroredSync);
        if (parsedMirrorSync && (!loadedSync || parsedMirrorSync.size > 0)) {
          this.syncHashMap = parsedMirrorSync;
          dump(`FileHashManager: 从文件镜像恢复同步基准成功,共 ${this.syncHashMap.size} 个文件`);
          this.saveSyncToStorage();
          hasRestoredSync = true;
        }
      }
      if (loadedSync && !hasRestoredSync) {
        hasRestoredSync = true;
      }
    }

    // 2. 尝试加载本地最新计算哈希缓存表 (hashMap)
    const loaded = this.loadFromStorage();
    let hasRestoredMap = loaded;

    if (loaded && this.hashMap.size > 0) {
      dump(`FileHashManager: 从 localStorage 加载本地哈希缓存成功,共 ${this.hashMap.size} 个文件`);
    } else {
      const mirrored = await this.mirror.read();
      if (mirrored) {
        const parsedMirror = this.parseHashMapData(mirrored);
        if (parsedMirror && (!loaded || parsedMirror.map.size > 0)) {
          this.hashMap = parsedMirror.map;
          dump(`FileHashManager: 从文件镜像恢复本地哈希缓存成功,共 ${this.hashMap.size} 个文件`);
          this.saveHashMapOnlyToStorage();
          hasRestoredMap = true;
        }
      }
      if (loaded && !hasRestoredMap) {
        hasRestoredMap = true;
      }
    }

    if (!hasRestoredMap) {
      dump("FileHashManager: localStorage 与文件镜像均无本地缓存,开始构建哈希映射");
      await this.buildFileHashMap();
    }

    // 3. 数据平滑迁移：全新用户或旧版插件升级用户 (syncHashMap 尚未创建但 hashMap 已有历史数据)
    if (!hasRestoredSync) {
      dump("FileHashManager: 同步基准表无数据，正在使用本地哈希缓存进行平滑继承迁移...");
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
      dump("FileHashManager: 从 localStorage 加载同步基准失败", error);
      return false;
    }
  }

  private parseSyncData(data: string): Map<string, string> | null {
    try {
      const parsed: unknown = JSON.parse(data);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        dump("FileHashManager: 同步基准哈希数据格式非法（非对象）");
        return null;
      }
      const nextMap = new Map<string, string>();
      for (const [path, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof value !== "string") {
          dump("FileHashManager: 同步基准哈希条目格式非法", path);
          return null;
        }
        nextMap.set(path, value);
      }
      return nextMap;
    } catch (error) {
      dump("FileHashManager: 解析同步基准哈希数据失败", error);
      return null;
    }
  }

  private parseAndLoadSync(data: string): boolean {
    const parsedMap = this.parseSyncData(data);
    if (!parsedMap) return false;
    this.syncHashMap = parsedMap;
    return true;
  }

  /**
   * 检查是否已初始化
   */
  isReady(): boolean {
    return this.isInitialized;
  }

  private async buildFileHashMap(targetMap?: Map<string, HashCache>, persist: boolean = true): Promise<Map<string, HashCache>> {
    const notice = showSyncNotice("正在初始化文件哈希映射...", 0);
    const buildTarget = targetMap ?? new Map<string, HashCache>();

    try {
      const files = this.plugin.app.vault.getFiles();

      const totalFiles = files.length;
      let processedFiles = 0;

      dump(`FileHashManager: 开始遍历 ${totalFiles} 个文件`);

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

            buildTarget.set(file.path, {
              hash: contentHash,
              mtime: file.stat.mtime,
              size: file.stat.size
            });
          } catch (error) {
            // 单个文件哈希计算失败不应中断整个构建过程
            const msg = error instanceof Error ? error.message : String(error);
            dump(`FileHashManager: 计算哈希失败，跳过文件: ${file.path}`, error);
            console.warn(`[FastNoteSync] 跳过文件 ${file.path}: ${msg}`);
          }
        });

        processedFiles++;

        // 每处理 50 个文件更新一次进度 (Update progress every 50 files)
        if (processedFiles % 50 === 0) {
          notice.setMessage(`正在初始化文件哈希映射... (${processedFiles}/${totalFiles})`);
          // 让出主线程,避免阻塞 UI
          await new Promise(resolve => window.setTimeout(resolve, 0));
        }
      }

      // 等待所有并发哈希任务收尾，确保后续落盘基于完整结果
      if (hashInFlight.size > 0) {
        await Promise.all(Array.from(hashInFlight));
      }

      if (persist) {
        this.hashMap = buildTarget;
        // 仅保存本地缓存表，避免覆盖 syncHashMap
        this.saveHashMapOnlyToStorage();
      }

      notice.setMessage(`文件哈希映射初始化完成! 共处理 ${totalFiles} 个文件`);
      window.setTimeout(() => notice.hide(), 3000);

      dump(`FileHashManager: 构建完成,共 ${totalFiles} 个文件`);
      return buildTarget;
    } catch (error) {
      notice.hide();
      const msg = error instanceof Error ? error.message : String(error);
      showSyncNotice(`文件哈希映射初始化失败: ${msg}`);
      dump("FileHashManager: 构建失败", error);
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
   * 仅更新本地哈希缓存表 (不触碰同步基准表 syncHashMap)
   * Update only the local hash cache (hashMap) without touching syncHashMap
   */
  setLocalHashCache(path: string, hash: string, mtime: number, size: number): void {
    this.hashMap.set(path, { hash, mtime, size });
    this.scheduleSave();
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
    if (changed) this.saveHashMapOnlyToStorage();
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
      let migratedFromLegacy = false;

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
          dump("FileHashManager: 发现旧版哈希表数据，执行迁移");
          migratedFromLegacy = true;
        } else {
          return false;
        }
      }

      const ok = this.parseAndLoad(data);
      if (ok && migratedFromLegacy) {
        this.saveHashMapOnlyToStorage();
      }
      return ok;
    } catch (error) {
      dump("FileHashManager: 从 localStorage 加载失败", error);
      return false;
    }
  }

  private parseHashMapData(data: string): { map: Map<string, HashCache>; needsSave: boolean } | null {
    try {
      const parsed: unknown = JSON.parse(data);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        dump("FileHashManager: 哈希表数据格式非法（非对象）");
        return null;
      }
      // 数据迁移逻辑：如果值是字符串，说明是旧版数据，需要重新构建或设为默认值
      // Data migration: if value is string, it's old version data; need to migrate or default
      const migratedMap = new Map<string, HashCache>();
      let needsSave = false;

      for (const [path, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof value === "string") {
          // 旧版数据：只有哈希。由于缺失 mtime/size，我们将它们设为 0，
          // 这样下次同步时会重新触发计算并更新为新格式。
          // Old data: hash only. Set mtime/size to 0 so next sync triggers recalculation and updates to new format.
          migratedMap.set(path, { hash: value, mtime: 0, size: 0 });
          needsSave = true;
        } else if (value !== null && typeof value === "object" && !Array.isArray(value)) {
          const entry = value as Record<string, unknown>;
          if (
            typeof entry.hash !== "string" ||
            typeof entry.mtime !== "number" ||
            !Number.isFinite(entry.mtime) ||
            typeof entry.size !== "number" ||
            !Number.isFinite(entry.size)
          ) {
            dump("FileHashManager: 哈希表条目格式非法", path);
            return null;
          }
          migratedMap.set(path, { hash: entry.hash, mtime: entry.mtime, size: entry.size });
        } else {
          dump("FileHashManager: 哈希表条目值类型非法", path);
          return null;
        }
      }

      return { map: migratedMap, needsSave };
    } catch (error) {
      dump("FileHashManager: 解析哈希表数据失败", error);
      return null;
    }
  }

  /**
   * 解析哈希表数据并装入 this.hashMap，兼容旧版仅存哈希字符串的格式
   * Parse hash map data and load it into this.hashMap, compatible with the old hash-only string format
   */
  private parseAndLoad(data: string): boolean {
    const result = this.parseHashMapData(data);
    if (!result) return false;
    this.hashMap = result.map;
    if (result.needsSave) this.saveHashMapOnlyToStorage();
    return true;
  }

  /**
   * 仅保存本地哈希缓存表 (hashMap) 到 localStorage 与文件镜像，绝不触碰 syncHashMap
   */
  private saveHashMapOnlyToStorage(): void {
    let data: string;
    try {
      const obj = Object.fromEntries(this.hashMap);
      data = JSON.stringify(obj);
    } catch (error) {
      dump("FileHashManager: 序列化哈希表失败", error);
      return;
    }

    try {
      this.plugin.app.saveLocalStorage(this.storageKey, data);
    } catch (error) {
      dump("FileHashManager: 保存到 localStorage 失败", error);
      const msg = error instanceof Error ? error.message : String(error);
      showSyncNotice(`保存文件哈希映射失败: ${msg}`);
    }

    // 即使 localStorage 写入失败 (如配额)，镜像写入也照常进行
    this.mirror.scheduleWrite(data);
  }

  /**
   * 保存本地哈希映射及同步基准表到 localStorage，同时镜像写入文件 (兜底移动端 localStorage 被清除)
   */
  private saveToStorage(): void {
    this.isDirty = false;
    this.debouncedFlush.cancel();
    this.saveHashMapOnlyToStorage();
    this.saveSyncToStorage();
  }

  private saveSyncToStorage(): void {
    let data: string;
    try {
      const obj = Object.fromEntries(this.syncHashMap);
      data = JSON.stringify(obj);
    } catch (error) {
      dump("FileHashManager: 序列化同步基准哈希表失败", error);
      return;
    }

    try {
      this.plugin.app.saveLocalStorage(this.syncStorageKey, data);
    } catch (error) {
      dump("FileHashManager: 保存同步基准哈希表到 localStorage 失败", error);
    }

    this.syncMirror.scheduleWrite(data);
  }

  /**
   * 手动重建哈希表 (先构建临时表，完成后原子替换并持久化，避免中途失败清空已有数据)
   * 用于命令面板
   */
  async rebuildHashMap(): Promise<void> {
    dump("FileHashManager: 手动重建哈希映射");
    const nextHashMap = new Map<string, HashCache>();
    await this.buildFileHashMap(nextHashMap, false);
    const nextSyncMap = new Map<string, string>();
    for (const [path, cache] of nextHashMap.entries()) {
      nextSyncMap.set(path, cache.hash);
    }
    this.hashMap = nextHashMap;
    this.syncHashMap = nextSyncMap;
    this.saveToStorage();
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
      this.saveHashMapOnlyToStorage();
    }
  }

  /**
   * 清理已排除文件的哈希
   * 当同步排除设置变更时调用
   */
  cleanupExcludedHashes(): void {
    let deletedCount = 0;
    const allPaths = new Set<string>([...this.hashMap.keys(), ...this.syncHashMap.keys()]);
    for (const path of allPaths) {
      if (isPathExcluded(path, this.plugin)) {
        const removedLocal = this.hashMap.delete(path);
        const removedSync = this.syncHashMap.delete(path);
        if (removedLocal || removedSync) {
          deletedCount++;
        }
      }
    }

    if (deletedCount > 0) {
      dump(`FileHashManager: 清理了 ${deletedCount} 个已排除文件的哈希`);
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
