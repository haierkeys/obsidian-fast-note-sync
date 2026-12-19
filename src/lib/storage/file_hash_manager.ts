import { hashContentAsync, dump, isPathExcluded, showSyncNotice, isLargeBinarySyncRisk, describeBinarySyncLimit, logMemorySnapshot, hashFileAsync, debounce, generateUUID, getPluginDir } from "../utils/helpers";
import type FastSync from "../../main";
import { VersionedHashStore, type BaselineIdentity } from "./versioned_hash_store";
import { $ } from "../../i18n/lang";


/**
 * 哈希缓存结构
 */
interface HashCache {
  hash: string;
  mtime: number;
  size: number;
}

interface HashRestoreDiagnostics {
  cacheSource: "localStorage" | "mirror" | "rebuild";
  baselineSource: "localStorage" | "mirror" | "none" | "conflict";
  cacheEntries: number;
  baselineEntries: number;
}

const DEVICE_KEY = "fns-hashStateDevice";

function remoteTarget(settings: FastSync["settings"]): string {
  const api = (settings.api ?? "").trim().replace(/\/+$/, "");
  // Normalize the authority, not the case-sensitive URL path or vault name.
  return JSON.stringify([api.replace(/^[a-z][a-z\d+.-]*:\/\/[^/?#]+/i, origin => origin.toLowerCase()),
    (settings.vault ?? "").trim(), (settings.apiToken ?? "").trim()]);
}

async function remoteScope(target: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(target));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * 文件哈希管理器
 * 负责管理文件路径与哈希值的映射关系,存储在 localStorage 中
 */
export class FileHashManager {
  private plugin: FastSync;
  private hashMap: Map<string, HashCache> = new Map();
  private syncHashMap: Map<string, string> = new Map(); // path -> baseHash
  private confirmed = new Set<string>();
  private device = "";
  private target: string | null = null;
  private scope = "";
  private needsFullSync = false;
  private explicitlyRecovered = false;
  private savedCursors: BaselineIdentity["cursors"] = [0, 0];
  private storageKey: string;
  private syncStorageKey: string;
  private isInitialized: boolean = false;
  private restoreDiagnostics: HashRestoreDiagnostics | null = null;
  private isRecovering = false;
  // 脏标记 + 防抖落盘：高频单条写入（下载/Ack 路径）不再逐条同步整表 JSON.stringify，
  // 避免高频写 localStorage 阻塞主线程导致界面白屏
  private isDirty: boolean = false;
  private debouncedFlush: () => void;
  // 文件镜像：localStorage 被移动端系统清除后的兜底恢复
  private mirror: VersionedHashStore;
  private syncMirror: VersionedHashStore;

  constructor(plugin: FastSync) {
    this.plugin = plugin;
    // 与 vault 名无关的稳定存储键：iCloud 手机端会把库文件夹改名，绑定 vault 名的旧 key 会失效
    // (与 local_storage_manager.ts getInternalKey 的修复同理)，历史键迁移由 VersionedHashStore 处理
    this.storageKey = `fns-fileHashMap`;
    this.syncStorageKey = `fns-syncHashMap`;
    this.debouncedFlush = debounce(() => this.flush(), 500);
    this.mirror = new VersionedHashStore(plugin, this.storageKey, "fileHashMap.json", "cache");
    this.syncMirror = new VersionedHashStore(plugin, this.syncStorageKey, "syncHashMap.json", "baseline");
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
    if (!this.isReady()) return;
    if (this.isDirty) {
      this.isDirty = false;
      this.saveToStorage();
    } else {
      const cursors = this.readCursors();
      if (cursors.some((time, i) => time !== this.savedCursors[i])) this.saveBaselineToStorage(cursors);
    }
    // 最后冲镜像：既包含 saveToStorage 刚安排的一份，也包含与 isDirty 无关的防抖中镜像写
    this.mirror.flush();
    this.syncMirror.flush();
  }

  /**
   * 初始化哈希表
   * 比较 localStorage 与文件镜像的版本后恢复；两处都无有效缓存才重建。
   * Compare both storage revisions before restoring; conflicting baselines pause sync.
   */
  async initialize(): Promise<void> {
    dump("FileHashManager: 开始初始化");
    this.isInitialized = false;
    this.restoreDiagnostics = null;
    let cacheSource: HashRestoreDiagnostics["cacheSource"] = "rebuild";
    let baselineSource: HashRestoreDiagnostics["baselineSource"] = "none";
    try {
      this.target = remoteTarget(this.plugin.settings);
      this.scope = await remoteScope(this.target);
      const [cache, baseline] = await Promise.all([this.mirror.load(), this.syncMirror.load()]);
      if (this.hasRemoteChanged() || cache.source === "conflict" || baseline.source === "conflict") {
        throw new Error("Saved hash snapshots conflict or their target changed during initialization");
      }
      const localOwner = baseline.local?.identity?.device;
      const mirrorOwner = baseline.mirror?.identity?.device;
      if (localOwner && mirrorOwner && localOwner !== mirrorOwner) {
        const selected = baseline.snapshot?.identity;
        const marker: unknown = this.plugin.app.loadLocalStorage(DEVICE_KEY);
        if (!selected || selected.device !== marker || (baseline.source !== "localStorage" && !selected.recovered)) {
          throw new Error("Saved baseline snapshots have different device origins");
        }
      }
      this.loadDevice(localOwner);
      if (baseline.snapshot && baseline.source) {
        const identity = baseline.snapshot.identity;
        const cursorAhead = identity && this.readCursors().some((time, i) => time > identity.cursors[i]);
        this.applyBaseline(baseline.snapshot.data, identity, baseline.damagedMirror || cursorAhead);
        baselineSource = baseline.source;
      } else {
        this.needsFullSync = this.hasLocalSyncHistory();
      }
      if (cache.snapshot && cache.source) {
        this.applyCache(cache.snapshot.data);
        cacheSource = cache.source;
      } else {
        await this.buildFileHashMap();
      }
      if (this.hasRemoteChanged()) throw new Error("Remote changed while restoring hash snapshots");
      // Persist only after both tables have been validated. Scans never create acknowledged history.
      this.isInitialized = true;
      this.saveToStorage();
    } catch (error) {
      this.isInitialized = false;
      this.restoreDiagnostics = { cacheSource, baselineSource: "conflict", cacheEntries: 0, baselineEntries: 0 };
      dump("FileHashManager: cannot safely restore saved hash state", error);
      showSyncNotice($("ui.hash_recovery.required"));
      return;
    }

    this.restoreDiagnostics = {
      cacheSource, baselineSource,
      cacheEntries: this.hashMap.size, baselineEntries: this.syncHashMap.size,
    };
    dump("FileHashManager: startup restore", this.restoreDiagnostics);
  }

  requiresRecovery(): boolean {
    return this.restoreDiagnostics?.baselineSource === "conflict";
  }

  hasRemoteChanged(): boolean {
    return this.target !== null && remoteTarget(this.plugin.settings) !== this.target;
  }

  requiresFullSync(): boolean {
    return this.needsFullSync;
  }

  wasExplicitlyRecovered(): boolean {
    return this.explicitlyRecovered;
  }

  markFullSyncComplete(): void {
    if (!this.isReady() || !this.needsFullSync) return;
    this.needsFullSync = false;
    this.explicitlyRecovered = false;
    this.scheduleSave();
    this.flush();
  }

  private hasLocalSyncHistory(): boolean {
    const storage = this.plugin.localStorageManager;
    return !!storage && (storage.getMetadata("isInitSync") === true ||
      (["lastNoteSyncTime", "lastFileSyncTime", "lastFolderSyncTime", "lastConfigSyncTime", "lastSyncSuccessTime"] as const)
        .some(key => Number(storage.getMetadata(key)) > 0));
  }

  private readCursors(): BaselineIdentity["cursors"] {
    const storage = this.plugin.localStorageManager;
    const read = (key: "lastNoteSyncTime" | "lastFileSyncTime") => {
      const value = Number(storage?.getMetadata(key));
      return Number.isFinite(value) && value > 0 ? value : 0;
    };
    return [read("lastNoteSyncTime"), read("lastFileSyncTime")];
  }

  private loadDevice(localDevice?: string): void {
    const saved: unknown = this.plugin.app.loadLocalStorage(DEVICE_KEY);
    this.device = (typeof saved === "string" && saved) || localDevice || generateUUID();
    if (saved === this.device) return;
    try {
      this.plugin.app.saveLocalStorage(DEVICE_KEY, this.device);
      if (this.plugin.app.loadLocalStorage(DEVICE_KEY) !== this.device) dump("Hash-state device marker did not persist");
    } catch (error) {
      dump("Could not persist hash-state device marker", error);
    }
  }

  private applyBaseline(data: Record<string, unknown>, identity?: BaselineIdentity, uncertain = false): void {
    const scoped = identity?.scope === this.scope;
    const trusted = scoped && identity.device === this.device && !uncertain;
    this.syncHashMap.clear();
    this.confirmed.clear();
    if (!identity || scoped) {
      for (const [path, hash] of Object.entries(data)) {
        if (typeof hash === "string") this.syncHashMap.set(path, hash);
      }
      if (trusted) this.confirmed = new Set(identity.confirmed);
    }
    this.needsFullSync = !trusted || !!identity?.needsFullSync ||
      (this.confirmed.size > 0 && this.plugin.localStorageManager?.getMetadata("isInitSync") !== true);
    this.explicitlyRecovered = scoped && !!identity?.recovered;
  }

  private baselineIdentity(cursors = this.readCursors()): BaselineIdentity {
    return { scope: this.scope, device: this.device, confirmed: [...this.confirmed].sort(),
      cursors, recovered: this.explicitlyRecovered, needsFullSync: this.needsFullSync };
  }

  async recoverFromMirrors(baselineSlot?: 0 | 1): Promise<void> {
    if (this.plugin.isSyncing) throw new Error("Finish or cancel the current sync before recovery");
    if (this.isRecovering) throw new Error("Hash-state recovery is already running");
    const wasReady = this.isReady();
    if (!wasReady && !this.requiresRecovery()) throw new Error("Hash state is not ready for recovery");
    if (wasReady) this.flush();
    this.isRecovering = true;
    try {
      // Drain any pending normal writes before reading the sources selected for recovery.
      if (wasReady) await Promise.all([this.mirror.flushAsync(), this.syncMirror.flushAsync()]);
      const [cache, baseline] = await Promise.all([this.mirror.load(), this.syncMirror.load(baselineSlot)]);
      if (!baseline.mirror) throw new Error("No valid baseline mirror is available");
      if (baselineSlot === undefined && baseline.slotConflict) throw new Error("Choose a syncHashMap mirror slot");
      if (this.hasRemoteChanged() || (baseline.mirror.identity && baseline.mirror.identity.scope !== this.scope)) {
        throw new Error("The saved baseline mirror belongs to a different remote");
      }
      const adapter = this.plugin.app.vault.adapter;
      const dir = `${getPluginDir(this.plugin)}/hash-state-backups`;
      if (!await adapter.exists(dir)) await adapter.mkdir(dir);
      let suffix = 0, backup: string;
      do { backup = `${dir}/${Date.now()}-${suffix++}`; } while (await adapter.exists(backup));
      await adapter.mkdir(backup);
      await this.mirror.backupSources(backup, cache);
      await this.syncMirror.backupSources(backup, baseline);
      const device: unknown = this.plugin.app.loadLocalStorage(DEVICE_KEY);
      if (typeof device === "string") {
        const path = `${backup}/hashStateDevice.localStorage.txt`;
        await adapter.write(path, device);
        if (await adapter.read(path) !== device) throw new Error("Hash-state device backup verification failed");
      }
      if (this.hasRemoteChanged()) throw new Error("Remote changed during recovery");
      this.isInitialized = false;
      this.restoreDiagnostics = { cacheSource: "mirror", baselineSource: "conflict",
        cacheEntries: 0, baselineEntries: 0 };
      this.loadDevice(baseline.local?.identity?.device);
      this.applyBaseline(baseline.mirror.data, baseline.mirror.identity, true);
      this.explicitlyRecovered = true;
      // Choosing a mirror does not attest that it matches the current local cursors.
      this.needsFullSync = true;
      this.hashMap.clear();
      if (cache.mirror && !cache.slotConflict) {
        this.applyCache(cache.mirror.data);
      } else {
        await this.buildFileHashMap();
      }
      if (this.hasRemoteChanged()) throw new Error("Remote changed during recovery");
      const cacheEncoded = this.mirror.stageRecovery(Object.fromEntries(this.hashMap));
      await this.mirror.flushAsync();
      const baselineEncoded = this.syncMirror.stageRecovery(Object.fromEntries(this.syncHashMap), this.baselineIdentity());
      await this.syncMirror.flushAsync();
      if (this.hasRemoteChanged()) throw new Error("Remote changed during recovery; original snapshots are backed up");
      this.mirror.commitRecovery(cacheEncoded);
      this.syncMirror.commitRecovery(baselineEncoded);
      // Stay paused; only a new startup can select and validate the recovered records.
    } finally {
      this.isRecovering = false;
    }
  }

  /**
   * 检查是否已初始化
   */
  isReady(): boolean {
    return this.isInitialized && !this.isRecovering && !this.hasRemoteChanged();
  }

  getRestoreDiagnostics(): HashRestoreDiagnostics | null {
    return this.restoreDiagnostics ? { ...this.restoreDiagnostics } : null;
  }

  getPersistenceDiagnostics() {
    return { ready: this.isReady(), recoveryRequired: this.requiresRecovery(), needsFullSync: this.needsFullSync,
      confirmedBaselines: this.confirmed.size,
      cacheEntries: this.hashMap.size, baselineEntries: this.syncHashMap.size,
      cache: this.mirror.getDiagnostics(), baseline: this.syncMirror.getDiagnostics() };
  }

  private async buildFileHashMap(): Promise<void> {
    const notice = showSyncNotice("正在初始化文件哈希映射...", 0);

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

            this.hashMap.set(file.path, {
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

      notice.setMessage(`文件哈希映射初始化完成! 共处理 ${totalFiles} 个文件`);
      window.setTimeout(() => notice.hide(), 3000);

      dump(`FileHashManager: 构建完成,共 ${totalFiles} 个文件`);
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
  getPathHash(path: string, currentContentHash?: string): string | null {
    if (!this.isReady()) return null;
    const hash = this.syncHashMap.get(path);
    return hash && (this.confirmed.has(path) || currentContentHash === hash) ? hash : null;
  }

  /**
   * 获取已成功同步的所有文件路径 (用于检测离线删除与拉取缺失文件)
   */
  getAllPaths(): string[] {
    return this.isReady() ? [...this.confirmed] : [];
  }

  /**
   * 添加或更新单个文件的对齐基准哈希值 (在 Ack 确认或收到推送时调用)
   */
  setFileHash(path: string, hash: string, mtime: number = 0, size: number = 0): void {
    if (!this.isReady() || !hash) return;
    this.hashMap.set(path, { hash, mtime, size });
    this.syncHashMap.set(path, hash);
    this.confirmed.add(path);
    this.scheduleSave();
  }

  /**
   * SyncEnd 兜底补偿写入 (仅更新本地缓存, 绝不更新同步基准表)
   * SyncEnd fallback cannot prove server confirmed the write; only Ack path may update syncHashMap
   */
  setFileHashes(entries: Iterable<[string, string]>, getStat?: (path: string) => { mtime?: number; size?: number } | null | undefined): void {
    if (!this.isReady()) return;
    let changed = false;
    for (const [path, hash] of entries) {
      const stat = getStat?.(path);
      this.hashMap.set(path, { hash, mtime: stat?.mtime || 0, size: stat?.size || 0 });
      changed = true;
    }
    if (changed) this.saveCacheToStorage();
  }

  /**
   * 删除指定路径的哈希
   */
  removeFileHash(path: string): void {
    if (!this.isReady()) return;
    const deleted1 = this.hashMap.delete(path);
    const deleted2 = this.syncHashMap.delete(path);
    this.confirmed.delete(path);
    if (deleted1 || deleted2) {
      this.scheduleSave();
    }
  }

  removeFileHashes(paths: Iterable<string>): void {
    if (!this.isReady()) return;
    let changed = false;
    for (const path of paths) {
      changed = this.hashMap.delete(path) || changed;
      changed = this.syncHashMap.delete(path) || changed;
      this.confirmed.delete(path);
    }
    if (changed) this.scheduleSave();
  }

  /**
   * 解析哈希表数据并装入 this.hashMap，兼容旧版仅存哈希字符串的格式
   * Parse hash map data and load it into this.hashMap, compatible with the old hash-only string format
   */
  private applyCache(data: Record<string, unknown>): void {
    const migratedMap = new Map<string, HashCache>();
    for (const [path, value] of Object.entries(data)) {
      if (typeof value === "string") {
        // Legacy string-only entries cannot match real file stat metadata.
        migratedMap.set(path, { hash: value, mtime: -1, size: -1 });
      } else {
        const incoming = value as HashCache; // Decoded by the versioned cache store.
        migratedMap.set(path, incoming);
      }
    }
    this.hashMap = migratedMap;
  }

  /**
   * 保存哈希映射到 localStorage，同时镜像写入文件 (兜底移动端 localStorage 被清除)
   */
  private saveToStorage(): void {
    if (!this.isReady()) return;
    this.saveCacheToStorage();
    this.saveBaselineToStorage();
  }

  private saveBaselineToStorage(cursors = this.readCursors()): void {
    this.syncMirror.save(Object.fromEntries(this.syncHashMap), this.baselineIdentity(cursors));
    this.savedCursors = cursors;
  }

  private saveCacheToStorage(): void {
    this.mirror.save(Object.fromEntries(this.hashMap));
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
    if (!this.isReady()) throw new Error("Hash state is not ready for rebuilding");
    dump("FileHashManager: 手动重建哈希映射");
    this.hashMap.clear();
    await this.buildFileHashMap();
    if (this.isReady()) this.saveCacheToStorage();
  }

  /**
   * 清理所有哈希表内容
   */
  clearAll(): void {
    if (!this.isReady()) throw new Error("Hash state is not ready for clearing");
    this.hashMap.clear();
    this.syncHashMap.clear();
    this.confirmed.clear();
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
    if (!this.isReady()) return;
    if (scanned.size === 0) return;
    let changed = false;
    for (const [path, cache] of scanned) {
      const existing = this.hashMap.get(path);
      if (!existing || existing.mtime <= cache.mtime) {
        this.hashMap.set(path, { hash: cache.hash, mtime: cache.mtime, size: cache.size });
        changed = true;
      }
    }
    if (changed) this.saveCacheToStorage();
  }

  /**
   * 清清理已排除文件的哈希
   * 当同步排除设置变更时调用
   */
  cleanupExcludedHashes(): void {
    if (!this.isReady()) return;
    let deletedCount = 0;
    for (const path of new Set([...this.hashMap.keys(), ...this.syncHashMap.keys()])) {
      if (isPathExcluded(path, this.plugin)) {
        this.hashMap.delete(path);
        this.syncHashMap.delete(path);
        this.confirmed.delete(path);
        deletedCount++;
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
