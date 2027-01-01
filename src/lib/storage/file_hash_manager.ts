import { HashPartitions, mirrorBucket, isVaultPath } from "./hash_partitions";
import type { TFile } from "obsidian";
import { isExternalDocumentPath, readVaultNoteText, hashContentAsync, hashArrayBuffer, dump, isPathExcluded, showSyncNotice, isLargeBinarySyncRisk, describeBinarySyncLimit, logMemorySnapshot, hashFileAsync, debounce, LocalStateFileMirror } from "../utils/helpers";
import { $ } from "../../i18n/lang";
import type FastSync from "../../main";

const isExternalPath = (path: string) =>
  typeof isExternalDocumentPath === "function" && isExternalDocumentPath(path);


/**
 * Hash cache structure.
 * 哈希缓存结构。
 */
interface HashCache {
  digest?: string;
  hash: string;
  mtime: number;
  size: number;
}

/**
 * Session-only scan hints. Never infer absence from a subset of paths.
 * 仅保存本次会话的扫描提示，不能从局部列表判断文件缺失。
 */
class ScanIndex {
  private active = false;
  private generation = 0;
  private scope = "";
  private surveyed = 0;
  private cursors: number[] = [];
  private paths = new Set<string>();

  listen(active: boolean): void {
    this.active = active;
    this.reset();
  }

  reset(): void {
    this.generation++;
    this.scope = "";
    this.paths.clear();
  }

  touch(path: string): void {
    this.generation++;
    if (this.scope) this.paths.add(path);
    if (this.paths.size > 4096) this.reset();
  }

  /** A cold start, clock jump, scope change or missed path requires a real inventory.
   * 冷启动、时钟跳变、范围变更或路径缺失时强制重新枚举。
   */
  begin(plugin: FastSync, incremental: boolean) {
    if (!this.active) return;
    const now = Date.now();
    const scope = JSON.stringify(plugin.settings);
    const cursors = (["lastNoteSyncTime", "lastFileSyncTime", "lastFolderSyncTime"] as const)
      .map(key => Number(plugin.localStorageManager.getMetadata(key)));
    if (cursors.some((cursor, i) => !Number.isFinite(cursor) || cursor < this.cursors[i])) this.reset();
    const age = now - this.surveyed;
    let subset: TFile[] | undefined;
    if (incremental && this.scope === scope && age >= 0 && age < 300_000) {
      const paths = new Set([...this.paths, ...plugin.pendingNoteModifies.keys(),
        ...plugin.pendingUploadHashes.keys(), ...plugin.syncState.conflictedPaths]);
      if (paths.size <= 4096) {
        subset = [];
        for (const path of paths) {
          const file = plugin.app.vault.getFileByPath(path);
          if (!file) { subset = undefined; break; }
          subset.push(file);
        }
      }
    }
    if (!subset) this.reset();
    const generation = ++this.generation;
    const retry = new Set<string>();
    return {
      subset,
      retry,
      finish: (complete: boolean) => {
        if (generation !== this.generation) return;
        if (!complete || retry.size > 4096) { this.reset(); return; }
        this.scope = scope;
        this.cursors = cursors;
        this.paths = retry;
        if (!subset) this.surveyed = now;
      },
    };
  }
}

/**
 * File hash manager.
 * Manages the mapping between file paths and content hashes, persisted in localStorage.
 * 文件哈希管理器。
 * 负责管理文件路径与哈希值的映射关系，存储在 localStorage 中。
 */
export class FileHashManager {
  private plugin: FastSync;
  readonly scanIndex = new ScanIndex();
  private partitions?: HashPartitions;
  private partitioning = false;
  private mutationSeq = 0;
  private recovering = false;
  private retryAfter = 0;
  private recoveryEpoch = 0;

  private ensureScope(): boolean {
    if (!this.partitions || this.partitions.isCurrentScope()) return false;
    this.scanIndex.reset();
    this.syncHashMap.clear();
    this.recoveryEpoch++;
    this.retryAfter = 0;
    this.auditCursor = undefined;
    this.partitions.rebind();
    return true;
  }

  /** Rebind partitioned hash storage to the current (api, vault) scope after a runtime switch.
   * 运行时切换远端 API 或库后，将分片哈希存储重新绑定到当前作用域。
   */
  rebindScope(): void {
    if (this.ensureScope()) {
      this.mutationSeq++;
      this.saveToStorage();
    }
  }

  private retireMonolithicLocalStorage(): void {
    try {
      this.plugin.app.saveLocalStorage(this.storageKey, null);
      this.plugin.app.saveLocalStorage(this.syncStorageKey, null);
    } catch (error) { dump("Could not retire old hash snapshots", error); }
  }

  private retireMonolithicMirrors(): void {
    this.mirror.scheduleWrite("{}");
    this.syncMirror.scheduleWrite("{}");
  }

  private async partitionIfLarge(): Promise<void> {
    if (this.partitions || this.partitioning || Math.max(this.hashMap.size, this.syncHashMap.size) < 1024) return;
    this.partitioning = true;
    const epoch = this.recoveryEpoch;
    const startSeq = this.mutationSeq;
    try {
      const parts = new HashPartitions(this.plugin, this.hashMap, this.syncHashMap);
      parts.reindex();
      // Persist the partitioned disk backup first so monolithic localStorage keys can be freed
      // before writing shards into localStorage (avoids holding 2x payloads during migration).
      // 先将分片完整落盘到磁盘镜像，再释放 localStorage 中的整表旧键后写入分片，
      // 避免迁移期间在 localStorage 中同时占用 2 倍配额。
      const backup = await parts.persistDiskBackup();
      if (this.partitions || this.recoveryEpoch !== epoch) return;
      if (backup.ok) {
        this.retireMonolithicLocalStorage();
        this.partitions = parts;
        if (this.mutationSeq !== startSeq) {
          parts.reindex();
          parts.persist();
          parts.flush();
        } else {
          parts.writeLocalSnapshot(backup.shards, backup.indexRaw);
        }
        this.retireMonolithicMirrors();
        return;
      }
      // Disk backup unavailable: try direct localStorage migration while keeping monolithic
      // keys intact until every shard and manifest write succeeds.
      // 磁盘备份不可用时，在保留旧整表键的前提下尝试直接写入 localStorage；失败则回滚分片键。
      parts.reindex();
      if (parts.persist()) {
        this.partitions = parts;
        this.retireMonolithicLocalStorage();
        this.retireMonolithicMirrors();
        parts.flush();
      } else {
        parts.clearLocalKeys();
        dump("FileHashManager: partitioned migration deferred due to storage failure");
      }
    } finally {
      this.partitioning = false;
    }
  }

  /** Rebuild only equal, stable local bytes. Missing remote entries never imply deletion.
   * 仅重建本地内容稳定且与远端相同的基准。远端缺项不代表删除。
   */
  private async recoverBuckets(parts: HashPartitions): Promise<void> {
    const p = this.plugin;
    const ids = [...parts.repair];
    const epoch = this.recoveryEpoch;
    const { api, vault, apiToken } = p.settings;
    const endpoint = p.runApi;
    const valid = () => this.recoveryEpoch === epoch && p.settings.syncEnabled && !p.isSyncing &&
      !p.syncState.activeSyncContext && p.websocket?.isAuth &&
      p.runApi === endpoint && p.settings.api === api && p.settings.vault === vault && p.settings.apiToken === apiToken;
    const eligible = (path: string) => !this.syncHashMap.has(path) && !isPathExcluded(path, p) &&
      !p.syncState.conflictedPaths.has(path) && !p.pendingUploadHashes.has(path) && !p.pendingNoteModifies.has(path);
    this.recovering = true;
    try {
      for (const kind of ["note", "file"] as const) {
        if (!valid()) return;
        const rows = await p.api.mirrorBuckets(kind, ids);
        const note = kind === "note";
        let index = 0;
        for (const { path, contentHash, size } of rows) {
          if (++index % 64 === 0) await new Promise<void>(resolve => window.setTimeout(resolve, 0));
          if (!valid()) return;
          if (!isVaultPath(path) || !parts.repair.has(mirrorBucket(path)) ||
              path.toLowerCase().endsWith(".md") !== note || !eligible(path) ||
              size <= 0 || size > 10 * 1024 * 1024 ||
              (note ? size > (p.settings.noteSyncLimit ?? 20) * 1048576 : isLargeBinarySyncRisk(size, p))) continue;
          const file = p.app.vault.getFileByPath(path);
          if (!file || file.path !== path || file.stat.size !== size) continue;
          const unchanged = this.scanGuard(file);
          try {
            const bytes = await p.app.vault.readBinary(file);
            if (bytes.byteLength !== size) continue;
            let hash: string;
            if (note) {
              const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
              if (!text) continue;
              hash = await hashContentAsync(text);
            } else {
              hash = await hashArrayBuffer(bytes);
            }
            if (!valid()) return;
            if (hash === contentHash && unchanged() && p.app.vault.getFileByPath(path) === file && eligible(path)) {
              this.setFileHash(path, hash, file.stat.mtime, size);
            }
          } catch (error) {
            // An unreadable file stays unconfirmed and does not block its neighbors.
            // 不可读的文件保留未确认状态，不阻塞同桶其他文件。
            dump("Skipping unreadable file during mirror verification", error);
          }
          await new Promise<void>(resolve => window.setTimeout(resolve, 0));
        }
      }
      // All unmatched paths keep the normal baseHashMissing conflict protections.
      // 未匹配的路径继续走原有的基准缺失保护。
      if (valid()) parts.repaired(ids);
    } catch (error) {
      this.retryAfter = Date.now() + 300_000;
      dump("Mirror buckets unavailable", error);
    } finally {
      this.recovering = false;
    }
  }

  private auditCursor?: IterableIterator<string>;

  /** Bounded idle stat audit, retaining its iterator across pauses. / 空闲分片巡检文件属性，暂停后从原位置继续。 */
  auditSlice(): void {
    if (!this.isReady() || !this.plugin.settings.syncEnabled || this.plugin.isSyncing || this.plugin.syncState?.activeSyncContext) return;
    const parts = this.partitions;
    if (parts?.repair.size && parts.isCurrentScope() && !this.recovering && Date.now() >= this.retryAfter && this.plugin.websocket?.isAuth) {
      void this.recoverBuckets(parts);
    }
    this.auditCursor ??= this.hashMap.keys();
    const deadline = Date.now() + 4;
    for (let n = 0; n < 64 && Date.now() < deadline; n++) {
      const next = this.auditCursor.next();
      if (next.done) { this.auditCursor = undefined; return; }
      const file = this.plugin.app.vault.getFileByPath(next.value);
      if (!file) this.scanIndex.reset();
      else if (this.getValidHash(file.path, file.stat.mtime, file.stat.size) === null) this.scanIndex.touch(file.path);
    }
  }

  private readonly edits = new WeakMap<TFile, number>();
  private hashMap: Map<string, HashCache> = new Map();
  // Mapping from file path to acknowledged base hash.
  // 文件路径到已确认基准哈希的映射。
  private syncHashMap: Map<string, string> = new Map();
  private storageKey: string;
  private syncStorageKey: string;
  private baselineFiltered = false;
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
  private syncMirror: LocalStateFileMirror;

  /**
   * Create a FileHashManager instance.
   * 创建 FileHashManager 实例。
   * @param plugin Plugin instance / 插件实例
   */
  constructor(plugin: FastSync) {
    this.plugin = plugin;
    // Stable storage key independent of vault name: mobile iCloud may rename the vault folder,
    // which would invalidate vault-name-bound legacy keys (same fix as getInternalKey in
    // local_storage_manager.ts). Legacy key migration is handled in loadFromStorage.
    // 与 vault 名无关的稳定存储键：iCloud 手机端会把库文件夹改名，绑定 vault 名的旧 key 会失效
    // (与 local_storage_manager.ts getInternalKey 的修复同理)，历史键迁移见 loadFromStorage。
    this.storageKey = `fns-fileHashMap`;
    this.syncStorageKey = `fns-syncHashMap`;
    this.debouncedFlush = debounce(() => this.flush(), 500);
    plugin.register?.(() => { this.recoveryEpoch++; });
    this.mirror = new LocalStateFileMirror(plugin, "fileHashMap.json");
    this.syncMirror = new LocalStateFileMirror(plugin, "syncHashMap.json");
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
    // Flush the mirrors last: covers both writes just scheduled by saveToStorage
    // and any in-flight debounced mirror writes unrelated to isDirty.
    // 最后冲镜像：既包含 saveToStorage 刚安排的一份，也包含与 isDirty 无关的防抖中镜像写。
    this.mirror.flush();
    this.syncMirror.flush();
    this.partitions?.flush();
  }

  /**
   * Initialize the hash maps.
   * Only performs a full file traversal when localStorage is absent; on a miss it tries
   * restoring from the file mirror first, and rebuilds only if the mirror is also missing
   * (avoids full rebuild and notice spam on every launch after mobile localStorage eviction).
   * 初始化哈希表。
   * 只在 localStorage 不存在时执行完整的文件遍历；localStorage 未命中时先尝试文件镜像恢复，
   * 镜像也没有才真正重建（移动端 localStorage 被系统清除时避免每次启动全量重建 + 弹通知）。
   */
  async initialize(): Promise<void> {
    dump("FileHashManager: starting init");
    const parts = new HashPartitions(this.plugin, this.hashMap, this.syncHashMap);
    if (await parts.restore()) {
      this.partitions = parts;
      this.isInitialized = true;
      return;
    }

    // 1. Restore the acknowledged sync baseline (syncHashMap) first: restoring the computed cache
    // below may call saveToStorage(), which also persists syncHashMap. Saving before this step
    // overwrote the saved baseline (localStorage and syncHashMap.json) with the constructor-empty
    // map, so a restart after iOS evicted localStorage lost every acknowledgement.
    // 1. 先恢复云端确认同步基准表 (syncHashMap)。后续恢复本地计算缓存时可能触发 saveToStorage()，
    // 该方法也会持久化 syncHashMap；若在此之前保存，会用构造函数里的空 Map 覆盖已保存的基准表。
    let hasRestoredSync = this.loadSyncFromStorage();
    if (hasRestoredSync) {
      dump(`FileHashManager: loaded sync baseline from localStorage (${this.syncHashMap.size} files)`);
    }
    if (!hasRestoredSync || this.syncHashMap.size === 0) {
      // An empty localStorage baseline must not win over a populated mirror.
      // 空的 localStorage 基准表不得覆盖有数据的文件镜像。
      const mirroredSync = await this.syncMirror.read();
      if (mirroredSync && this.parseAndLoadSync(mirroredSync) && this.syncHashMap.size > 0) {
        dump(`FileHashManager: restored sync baseline from file mirror (${this.syncHashMap.size} files)`);
        this.saveSyncToStorage();
        hasRestoredSync = true;
      }
    }

    // 2. Restore the local computed hash cache (hashMap).
    if (this.baselineFiltered) {
      this.saveSyncToStorage();
      this.baselineFiltered = false;
    }
    // 2. 恢复本地最新计算哈希缓存表 (hashMap)。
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

    // 3. Smooth data migration: new users or upgrades from older plugin versions where syncHashMap
    // does not exist yet while hashMap already contains historical data.
    // 3. 数据平滑迁移：全新用户或旧版插件升级用户（syncHashMap 尚未创建但 hashMap 已有历史数据）。
    if (!hasRestoredSync) {
      dump("FileHashManager: sync baseline is empty, migrating from local hash cache...");
      for (const [path, cache] of this.hashMap.entries()) {
        // #205: zero-byte empty files have no trusted sync baseline; skip them in migration
        // so a fabricated baseline never bypasses the empty-note probe.
        // #205：0 字节空文件没有可信同步基线，迁移时跳过，避免伪造基线绕过空白笔记探测。
        if (cache.size === 0) continue;
        this.syncHashMap.set(path, cache.hash);
      }
      this.saveSyncToStorage();
    }

    await this.partitionIfLarge();
    this.isInitialized = true;
  }

  /**
   * Load the acknowledged sync baseline map from localStorage.
   * 从 localStorage 加载云端确认同步基准表。
   * @returns True if loaded successfully / 加载成功返回 true
   */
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

  /**
   * Parse serialized sync baseline data and load it into this.syncHashMap.
   * 解析同步基准表数据并装入 this.syncHashMap。
   * @param data Serialized JSON string / 序列化的 JSON 字符串
   * @returns True if parsed successfully / 解析成功返回 true
   */
  private parseAndLoadSync(data: string): boolean {
    try {
      const parsed: unknown = JSON.parse(data);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
      const record = parsed as Record<string, unknown>;
      // Reject fork 3.3.6 fns-map-1 envelope objects so metadata keys are never loaded as vault paths.
      // 拒绝 fork 3.3.6 的 fns-map-1 包装对象，避免元数据键被误读为库内文件路径。
      if (record.format === "fns-map-1") return false;
      const loaded = new Map<string, string>();
      let filtered = false;
      for (const [path, value] of Object.entries(record)) {
        if (!path || typeof value !== "string" || !value) return false;
        if (isExternalPath(path)) {
          filtered = true;
          continue;
        }
        loaded.set(path, value);
      }
      this.syncHashMap = loaded;
      // Defer persistence until initialize has tried a populated mirror.
      if (filtered) this.baselineFiltered = true;
      return true;
    } catch (error) {
      dump("FileHashManager: failed to parse sync baseline hash data", error);
      return false;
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
   * Scan all vault files to build the local hash cache.
   * 扫描所有库文件以构建本地哈希缓存表。
   */
  private async buildFileHashMap(): Promise<void> {
    const notice = showSyncNotice($("ui.notice.file_hash_init_start"), 0);

    try {
      const files = this.plugin.app.vault.getFiles();

      const totalFiles = files.length;
      let processedFiles = 0;

      dump(`FileHashManager: scanning ${totalFiles} files`);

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

      for (const file of files) {
        // Skip excluded files.
        // 跳过已排除的文件。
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

            // Choose hash calculation method based on file type.
            // 根据文件类型选择不同的哈希计算方式。
            if (file.extension === "md") {
              // Hash Markdown files by text content.
              // md 文件使用文本内容计算哈希。
              let content: string | null = await (typeof readVaultNoteText === "function" ? readVaultNoteText(this.plugin.app, file) : this.plugin.app.vault.read(file));
              contentHash = await hashContentAsync(content);
              // Explicitly release reference.
              // 显式释放引用。
              content = null;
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
            // A single file hash failure should not abort the entire build.
            // 单个文件哈希计算失败不应中断整个构建过程。
            const msg = error instanceof Error ? error.message : String(error);
            dump(`FileHashManager: hash failed, skipping file: ${file.path}`, error);
            console.warn(`[FastNoteSync] skipping file ${file.path}: ${msg}`);
          }
        });

        processedFiles++;

        // Update progress every 50 files.
        // 每处理 50 个文件更新一次进度。
        if (processedFiles % 50 === 0) {
          notice.setMessage($("ui.notice.file_hash_init_progress", { done: processedFiles, total: totalFiles }));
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

      // Save only the local hash cache so we do not overwrite syncHashMap before initialize() loads it.
      // 仅保存到本地哈希缓存表，避免在 initialize() 加载 syncHashMap 之前覆盖写入空基准表。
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
   * A missing local cache entry is the persistent dirty marker. Keep the acknowledged
   * hash for conflict detection and offline deletes, even before authentication.
   * 通过本地缓存缺项持久化脏路径，离线修改仍保留冲突检测和删除判断所需的确认基准。
   */
  markDirty(file: TFile): void {
    this.scanIndex.touch(file.path);
    this.edits.set(file, (this.edits.get(file) ?? 0) + 1);
    this.plugin.scannedNoteHashes.delete(file.path);
    this.plugin.scannedFileHashes.delete(file.path);
    if (this.hashMap.delete(file.path)) {
      this.mutationSeq++;
      this.partitions?.touch(file.path);
      this.scheduleSave();
    }
  }

  /** Discard reads overtaken by edits, even with identical stats. / 即使文件属性相同，也丢弃编辑前开始的读取。 */
  scanGuard(file: TFile): () => boolean {
    const generation = this.edits.get(file);
    const { path, stat: { mtime, size } } = file;
    return () => file.path === path && file.stat.mtime === mtime && file.stat.size === size &&
      this.edits.get(file) === generation;
  }

  /** Full digest of the last streamed download, independent of the sampled wire hash. */
  getPlaintextDigest(path: string) {
    this.ensureScope();
    const cached = this.hashMap.get(path);
    return cached?.hash === this.syncHashMap.get(path) ? cached?.digest : undefined;
  }

  /**
   * Get the valid cached hash.
   * Returns the cached hash if present and both mtime and size match; otherwise returns null.
   * 获取有效的哈希值。
   * 如果缓存存在且 mtime/size 匹配，则返回缓存的哈希，否则返回 null。
   * @param path File path / 文件路径
   * @param mtime File modification time in ms / 文件修改时间戳（毫秒）
   * @param size File size in bytes / 文件大小（字节）
   * @returns Cached hash if valid, otherwise null / 有效则返回缓存哈希，否则返回 null
   */
  getValidHash(path: string, mtime: number, size: number): string | null {
    if (isExternalPath(path)) return null;
    const cache = this.hashMap.get(path);
    if (cache && cache.mtime === mtime && cache.size === size) {
      return cache.hash;
    }
    return null;
  }

  /**
   * Get the acknowledged sync baseline hash for the given path (single source for sync baseHash).
   * 获取指定路径的同步基准哈希值（提供给同步作为 baseHash 的唯一来源）。
   * @param path File path / 文件路径
   * @returns Baseline hash or null if absent / 基准哈希值，不存在时返回 null
   */
  getPathHash(path: string): string | null {
    if (isExternalPath(path)) return null;
    if (this.partitions && !this.partitions.isCurrentScope()) return null;
    return this.syncHashMap.get(path) || null;
  }

  /**
   * Get all successfully synced file paths (used for offline deletion detection and fetching missing files).
   * 获取已成功同步的所有文件路径（用于检测离线删除与拉取缺失文件）。
   * @returns Array of synced file paths / 已同步文件路径数组
   */
  getAllPaths(): string[] {
    if (this.partitions && !this.partitions.isCurrentScope()) return [];
    return Array.from(this.syncHashMap.keys());
  }

  /**
   * Add or update the aligned baseline hash for a single file (called on Ack confirmation or received push).
   * 添加或更新单个文件的对齐基准哈希值（在 Ack 确认或收到推送时调用）。
   * @param path File path / 文件路径
   * @param hash Content hash / 内容哈希
   * @param mtime File modification time in ms / 文件修改时间戳（毫秒）
   * @param size File size in bytes / 文件大小（字节）
   */
  setFileHash(path: string, hash: string, mtime: number = 0, size: number = 0, digest?: string): void {
    if (isExternalPath(path)) return;
    this.ensureScope();
    this.mutationSeq++;
    if (mtime === 0 && size === 0) this.scanIndex.touch(path);
    this.hashMap.set(path, { hash, mtime, size, ...(digest && { digest }) });
    this.syncHashMap.set(path, hash);
    this.partitions?.touch(path);
    this.scheduleSave();
  }

  /**
   * Advance only the confirmed sync baseline and drop the local cache entry for this path
   * (used when the local file was edited again while an upload was in flight).
   * 仅推进已确认同步基准，丢弃该路径本地缓存（用于 Ack 时本地已再编辑）。
   * @param path File path / 文件路径
   * @param hash Content hash / 内容哈希
   */
  setBaselineHash(path: string, hash: string): void {
    if (isExternalPath(path)) return;
    const rebound = this.ensureScope();
    this.scanIndex.touch(path);
    const cacheDeleted = this.hashMap.delete(path);
    const changed = this.syncHashMap.get(path) !== hash;
    if (changed) this.syncHashMap.set(path, hash);
    if (changed || cacheDeleted || rebound) {
      this.mutationSeq++;
      this.partitions?.touch(path);
      this.scheduleSave();
    }
  }

  /**
   * SyncEnd fallback write (updates only local cache, never the sync baseline).
   * SyncEnd fallback cannot prove server confirmed the write; only Ack path may update syncHashMap.
   * SyncEnd 兜底补偿写入（仅更新本地缓存，绝不更新同步基准表）。
   * SyncEnd 无法证明服务端已确认写入，仅 Ack 路径可更新 syncHashMap。
   * @param entries Iterable of [path, hash] pairs / [路径, 哈希] 键值对集合
   * @param getStat Optional callback returning file stat metadata / 可选的文件状态查询回调
   */
  setFileHashes(entries: Iterable<[string, string]>, getStat?: (path: string) => { mtime?: number; size?: number } | null | undefined): void {
    const rebound = this.ensureScope();
    let changed = false;
    for (const [path, hash] of entries) {
      if (isExternalPath(path)) continue;
      this.scanIndex.touch(path);
      const stat = getStat?.(path);
      this.hashMap.set(path, { hash, mtime: stat?.mtime || 0, size: stat?.size || 0 });
      this.partitions?.touch(path);
      changed = true;
    }
    if (changed || rebound) {
      this.mutationSeq++;
      this.saveHashMapToStorage();
    }
  }

  /**
   * Drop only the local cache entry for a path, keeping its sync baseline (used when the cached hash turned out
   * not to match the file's content).
   * 仅丢弃该路径的本地缓存，保留同步基准（用于发现缓存的哈希与文件内容不符时）。
   * @param path File path / 文件路径
   */
  removeCachedHash(path: string): void {
    this.scanIndex.touch(path);
    if (this.hashMap.delete(path)) {
      this.mutationSeq++;
      this.partitions?.touch(path);
      this.scheduleSave();
    }
  }

  /**
   * Remove both cached and baseline hashes for the specified path.
   * 删除指定路径的哈希。
   * @param path File path / 文件路径
   */
  removeFileHash(path: string): void {
    this.scanIndex.touch(path);
    const deleted1 = this.hashMap.delete(path);
    const deleted2 = this.syncHashMap.delete(path);
    if (deleted1 || deleted2) {
      this.mutationSeq++;
      this.partitions?.touch(path);
      this.scheduleSave();
    }
  }

  /**
   * Remove cached and baseline hashes for multiple paths.
   * 批量删除指定路径的哈希。
   * @param paths Iterable of file paths to remove / 要删除的文件路径集合
   */
  removeFileHashes(paths: Iterable<string>): void {
    this.scanIndex.reset();
    let changed = false;
    for (const path of paths) {
      changed = this.hashMap.delete(path) || changed;
      changed = this.syncHashMap.delete(path) || changed;
      this.partitions?.touch(path);
    }
    if (changed) {
      this.mutationSeq++;
      this.scheduleSave();
    }
  }

  /**
   * Load the local hash cache from localStorage, migrating legacy key formats if needed.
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
          `fns-${vaultName}-fileHashMap`,
          // Earlier version.
          // 更早版。
          `fast-note-sync-${vaultName}-fileHashMap`,
          // Even earlier version.
          // 更更早版。
          `fast-note-sync-${vaultName}-file-hash-map`,
          // Original format.
          // 最原始格式。
          `fast-note-sync-file-hash-map-${vaultName}`,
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
   * Parse hash map data and load it into this.hashMap, compatible with the old hash-only string format.
   * 解析哈希表数据并装入 this.hashMap，兼容旧版仅存哈希字符串的格式。
   * @param data Serialized JSON string / 序列化的 JSON 字符串
   * @returns True if parsed and loaded successfully / 解析并加载成功返回 true
   */
  private parseAndLoad(data: string): boolean {
    try {
      const parsed: unknown = JSON.parse(data);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
      const record = parsed as Record<string, unknown>;
      // Reject fork 3.3.6 fns-map-1 envelope objects so metadata keys are never loaded as vault paths.
      // 拒绝 fork 3.3.6 的 fns-map-1 包装对象，避免元数据键被误读为库内文件路径。
      if (record.format === "fns-map-1") return false;
      // Data migration: if value is string, it is old-version data; need to migrate or default.
      // 数据迁移逻辑：如果值是字符串，说明是旧版数据，需要重新构建或设为默认值。
      const migratedMap = new Map<string, HashCache>();
      let needsSave = false;

      for (const [path, value] of Object.entries(record)) {
        if (!path) return false;
        if (isExternalPath(path)) { needsSave = true; continue; }
        if (typeof value === "string") {
          if (!value) return false;
          // Old data: hash only. Set mtime/size to 0 so next sync triggers recalculation and updates to new format.
          // 旧版数据：只有哈希。由于缺失 mtime/size，我们将它们设为 0，
          // 这样下次同步时会重新触发计算并更新为新格式。
          migratedMap.set(path, { hash: value, mtime: 0, size: 0 });
          needsSave = true;
        } else if (value && typeof value === "object" && !Array.isArray(value)) {
          const entry = value as Partial<HashCache>;
          if (
            typeof entry.hash !== "string" || !entry.hash ||
            typeof entry.mtime !== "number" || !Number.isFinite(entry.mtime) ||
            typeof entry.size !== "number" || !Number.isSafeInteger(entry.size) || entry.size < 0
          ) {
            return false;
          }
          migratedMap.set(path, { hash: entry.hash, mtime: entry.mtime, size: entry.size,
            ...(typeof entry.digest === "string" && /^[0-9a-f]{64}$/.test(entry.digest) && { digest: entry.digest }) });
        } else {
          return false;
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
   * Persist only the local hash cache (hashMap) to localStorage and its file mirror without touching syncHashMap.
   * 仅将本地哈希缓存表 (hashMap) 保存到 localStorage 并镜像写入文件，不触碰同步基准表 (syncHashMap)。
   */
  private saveHashMapToStorage(): void {
    if (this.isInitialized && !this.partitions && !this.partitioning &&
        Math.max(this.hashMap.size, this.syncHashMap.size) >= 1024) {
      void this.partitionIfLarge();
    }
    if (this.partitions) { this.partitions.persist(); return; }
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

    // Still schedule the file mirror write even if localStorage fails (e.g. quota exceeded).
    // 即使 localStorage 写入失败（如配额），镜像写入也照常进行。
    this.mirror.scheduleWrite(data);
  }

  /**
   * Save both the local hash cache and the sync baseline map to localStorage and file mirrors
   * (fallback against mobile localStorage eviction).
   * 保存哈希映射到 localStorage，同时镜像写入文件（兜底移动端 localStorage 被清除）。
   */
  private saveToStorage(): void {
    this.saveHashMapToStorage();
    // Also persist the sync baseline hash map.
    // 同步保存基准哈希表。
    this.saveSyncToStorage();
  }

  /**
   * Persist the acknowledged sync baseline map (syncHashMap) to localStorage and its file mirror.
   * 将云端确认同步基准表 (syncHashMap) 保存到 localStorage 并镜像写入文件。
   */
  private saveSyncToStorage(): void {
    if (this.partitions) { this.partitions.persist(); return; }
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
   * Manually rebuild the hash map.
   * Used by the command palette.
   * 手动重建哈希表。
   * 用于命令面板。
   */
  async rebuildHashMap(): Promise<void> {
    dump("FileHashManager: manual hash map rebuild");
    this.clearAll();
    await this.buildFileHashMap();
    // After rescanning, copy newly computed local hashes into the sync baseline as the current alignment baseline.
    // 重新扫描完成后，将本地最新计算的哈希复制写入同步基准，作为当前最新的同步对齐基准。
    for (const [path, cache] of this.hashMap.entries()) {
      this.syncHashMap.set(path, cache.hash);
    }
    this.partitions?.reindex();
    this.saveSyncToStorage();
  }

  /**
   * Clear all entries from both the local cache and the sync baseline map.
   * 清理所有哈希表内容。
   */
  clearAll(): void {
    this.scanIndex.reset();
    this.hashMap.clear();
    this.syncHashMap.clear();
    this.isDirty = false;
    this.mutationSeq++;
    this.recoveryEpoch++;
    this.retryAfter = 0;
    this.auditCursor = undefined;
    this.partitions?.reindex();
    this.saveToStorage();
  }

  /**
   * Bulk-set hashes from a scanned hash map and persist once.
   * Used to eagerly commit computed hashes during scan, breaking the
   * Catch-22 where hashes are never persisted because SyncEnd is never received.
   * Only writes to the local cache for performance and never updates the sync baseline map.
   * 批量更新扫描得出的哈希值并持久化一次。
   * 用于在扫描阶段提前提交计算出的哈希，打破因未收到 SyncEnd 而永远无法落盘的循环依赖。
   * 仅写入本地缓存以优化性能，绝不更新同步基准表。
   * @param scanned Map of scanned file hash caches / 扫描得到的文件哈希缓存映射
   */
  bulkSetFromScanned(scanned: Map<string, { hash: string; mtime: number; size: number }>): void {
    if (scanned.size === 0) return;
    const rebound = this.ensureScope();
    let changed = false;
    for (const [path, cache] of scanned) {
      if (isExternalPath(path)) continue;
      const existing = this.hashMap.get(path);
      if (!existing || existing.mtime <= cache.mtime) {
        this.hashMap.set(path, { hash: cache.hash, mtime: cache.mtime, size: cache.size });
        this.partitions?.touch(path);
        changed = true;
      }
    }
    if (changed || rebound) {
      this.mutationSeq++;
      // Persist only the local hash cache and its file mirror.
      // 仅触发本地缓存表的 localStorage 和文件镜像保存。
      this.saveHashMapToStorage();
    }
  }

  /**
   * Clean up hashes for excluded files.
   * Called when sync exclusion settings change.
   * 清理已排除文件的哈希。
   * 当同步排除设置变更时调用。
   */
  cleanupExcludedHashes(): void {
    this.scanIndex.reset();
    let deletedCount = 0;
    for (const path of this.hashMap.keys()) {
      if (isPathExcluded(path, this.plugin)) {
        this.hashMap.delete(path);
        this.syncHashMap.delete(path);
        this.partitions?.touch(path);
        deletedCount++;
      }
    }

    if (deletedCount > 0) {
      this.mutationSeq++;
      dump(`FileHashManager: cleaned up ${deletedCount} hashes of excluded files`);
      this.scheduleSave();
    }
  }

  /**
   * Get hash map statistics.
   * 获取统计信息。
   * @returns Object containing total file count and storage key / 包含文件总数和存储键的对象
   */
  getStats(): { totalFiles: number; storageKey: string } {
    return {
      totalFiles: this.hashMap.size,
      storageKey: this.storageKey,
    };
  }
}
