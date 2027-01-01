import { TFile, TFolder, normalizePath } from "obsidian";
import { readVaultNoteText,
  hashContent,
  hashContentAsync,
  dump,
  isPathExcluded,
  isFolderSyncPathExcluded,
  configIsPathExcluded,
  getConfigSyncCustomDirs,
  isLargeBinarySyncRisk,
  describeBinarySyncLimit,
  hashFileAsync,
  formatFileSize,
  yieldToMain,
  sleep,
} from "../utils/helpers";
import {
  SnapFile,
  SnapFolder,
  PathHashFile,
  NoteSyncData,
  FileSyncData,
  ConfigSyncData,
  FolderSyncData,
} from "../utils/types";
import { configAllPaths } from "./operator_config";
import { probeEmptyNoteInsteadOfUpload } from "./empty_note_probe";
import { isPluginUnloading, hasPendingDownloadCommit } from "./operator_file";
import { FileCloudPreview } from "../storage/file_cloud_preview";
import { SyncLogManager } from "./sync_log_manager";
import type FastSync from "../../main";

/**
 * Map of hashes computed during a vault/config scan.
 * 扫描期计算出的哈希缓存表类型。
 */
export type ScannedHashMap = Map<string, { hash: string; mtime: number; size: number }>;

/**
 * Commit hashes computed during the scan, removing only the entries just committed.
 * Since scannedXxxHashes is shared on syncState, clearing the whole map could drop
 * hashes computed by another overlapping scan before they are persisted.
 * 提交扫描期算出的哈希，并只移除本次已提交的条目。
 * scannedXxxHashes 是挂在 syncState 上的全局表，整表 clear 会连带清掉另一轮
 * 并发扫描刚算出、还没落盘的哈希，导致这些文件的哈希白算、下次同步继续重算。
 * @param scanned Mutable scanned-hash map to drain after commit / 提交后按已提交键移除的扫描哈希表
 * @param commit Persistence callback receiving a snapshot of the map / 接收快照并落盘提交的回调
 */
export function commitScannedHashes(scanned: ScannedHashMap, commit: (m: ScannedHashMap) => void): void {
  if (scanned.size === 0) return;
  const committed: ScannedHashMap = new Map(scanned);
  commit(committed);
  for (const path of committed.keys()) {
    scanned.delete(path);
  }
}

/**
 * Result returned by scanVaultForSync.
 * scanVaultForSync 返回的扫描结果。
 */
export type VaultScanResult =
  | { aborted: true }
  | {
      aborted: false;
      noteData: NoteSyncData;
      fileData: FileSyncData;
      configData: ConfigSyncData;
      folderData: FolderSyncData;
    };

/**
 * Scan the local vault (notes, attachments, folders) and config directories with bounded
 * 6-way concurrent hashing, collecting upload/delete/missing manifests.
 * 执行本地 Vault（笔记、附件、文件夹）与配置目录扫描，
 * 使用 6 路并发有限哈希计算并收集新增/修改/删除/缺失清单。
 * @param plugin FastSync plugin instance / FastSync 插件实例
 * @param options Scan context, incremental flag, category switches, and log ID / 扫描上下文、增量标志、类型开关与日志 ID
 * @returns Aborted marker or collected sync payload manifests / 中止标记或汇总后的各类型同步清单
 */
export async function scanVaultForSync(
  plugin: FastSync,
  options: {
    context: string;
    isLoadLastTime: boolean;
    shouldSyncNotes: boolean;
    shouldSyncConfigs: boolean;
    hashingLogId: string;
    replayFloors?: ReadonlyMap<string, number>;
  },
): Promise<VaultScanResult> {
  const { context, isLoadLastTime, shouldSyncNotes, shouldSyncConfigs, hashingLogId, replayFloors } = options;

  const effectiveTime = (
    metaKey: "lastNoteSyncTime" | "lastFileSyncTime" | "lastConfigSyncTime" | "lastFolderSyncTime",
    kind: "note" | "file" | "folder" | "setting",
  ): number => {
    if (!isLoadLastTime) return 0;
    const raw = Number(plugin.localStorageManager.getMetadata(metaKey));
    const stored = Number.isFinite(raw) && raw > 0 ? raw : 0;
    const floor = replayFloors?.get(kind);
    return floor !== undefined && Number.isFinite(floor) ? Math.max(0, Math.min(stored, floor)) : stored;
  };

  // Compute per-domain scan floors up front so replay rewinds (including floor=0 inventory
  // rewinds) widen the local manifest scan itself rather than lowering payload.lastTime after
  // skipping local files.
  // 扫描前先计算各域的有效时间下限，确保 replay 回退（含 floor=0 全量盘点）能真正放宽本地扫描范围，
  // 而不是跳过本地文件后才压低 payload.lastTime。
  const noteTime = effectiveTime("lastNoteSyncTime", "note");
  const fileTime = effectiveTime("lastFileSyncTime", "file");
  const configTime = effectiveTime("lastConfigSyncTime", "setting");
  const folderTime = effectiveTime("lastFolderSyncTime", "folder");

  const notes: SnapFile[] = [],
    files: SnapFile[] = [],
    configs: SnapFile[] = [],
    folders: SnapFolder[] = [];
  const delNotes: PathHashFile[] = [],
    delFiles: PathHashFile[] = [],
    delConfigs: PathHashFile[] = [],
    delFolders: PathHashFile[] = [];
  const missingNotes: PathHashFile[] = [],
    missingFiles: PathHashFile[] = [],
    missingConfigs: PathHashFile[] = [],
    missingFolders: PathHashFile[] = [];

  let baseProcessedCount = 0;
  if (plugin.settings.syncEnabled && shouldSyncNotes) {
    const foldersBefore = folders.length;
    // A replay widens the manifest without changing persisted cursors. A warm
    // index only knows about edits since the last survey and cannot cover it.
    const allowSubset = isLoadLastTime && noteTime > 0 && fileTime > 0 && folderTime > 0 &&
      !replayFloors?.has("note") && !replayFloors?.has("file") && !replayFloors?.has("folder");
    const round = plugin.fileHashManager.scanIndex?.begin(plugin, allowSubset);
    // A live rename owns both paths from the debounce timer through the conditional ACK.
    const moving = (path: string) => plugin.eventManager?.hasPendingRename?.(path) ||
      plugin.websocket?.hasPendingRename?.(path) || plugin.syncOutbox?.protected(path);
    const list = round?.subset ?? plugin.app.vault.getAllLoadedFiles();
    baseProcessedCount = list.length;
    let complete = true;
    let processedCount = 0;
    const totalFiles = list.length;
    const estimatedConfigCount = plugin.settings.configSyncEnabled ? 100 : 0;
    const totalToProcess = totalFiles + estimatedConfigCount;

    const MAX_HASH_PER_CYCLE =
      plugin.settings.hashSyncLimitEnabled !== false ? (plugin.settings.hashSyncLimit ?? 20000) : Infinity;
    let hashComputeCount = 0;

    // PERF: bounded concurrency for cache-miss hash computation (6-way).
    // 性能优化：缓存未命中时使用 6 路有界并发计算哈希。
    const MAX_CONCURRENT_HASH = 6;
    const hashInFlight = new Set<Promise<void>>();
    /**
     * Schedules a hash computation task under the 6-way concurrency cap.
     * 在 6 路并发上限下调度单个哈希计算任务。
     * @param task Async hash computation routine / 异步哈希计算任务
     */
    const scheduleHashTask = async (task: () => Promise<void>) => {
      let p: Promise<void>;
      p = task().finally(() => hashInFlight.delete(p));
      hashInFlight.add(p);
      if (hashInFlight.size >= MAX_CONCURRENT_HASH) {
        await Promise.race(hashInFlight);
      }
    };

    for (const file of list) {
      if (++processedCount % 20 === 0) {
        await yieldToMain();
        if (isPluginUnloading) {
          plugin.syncState.activeSyncContext = null;
          return { aborted: true };
        }
        // Abort if superseded by a newer sync context.
        // 本轮扫描已被新一轮同步取代，立即退出。
        if (plugin.syncState.activeSyncContext !== context) {
          dump(`[SyncContext] Scan (context=${context}) superseded, aborting vault scan.`);
          return { aborted: true };
        }
        const pct = Math.floor((processedCount / totalToProcess) * 100);
        plugin.progressTracker.recordHashProgress(pct);
        if (processedCount % 100 === 0) {
          SyncLogManager.getInstance().addOrUpdateLog({
            id: hashingLogId,
            type: "info",
            action: `VaultScanning_${plugin.currentSyncType}`,
            status: "pending",
            progress: pct,
            message: `${plugin.currentSyncType === "full" ? "🔍 正在全量扫描" : "🔍 正在增量扫描"}... (${processedCount}/${totalFiles})`,
          });
        }
      }

      if (moving(file.path)) { complete = false; continue; }
      try {
        if (file instanceof TFolder) {
          if (file.path === "/") continue;
          if (isFolderSyncPathExcluded(file.path, plugin)) continue;
          // A folder missing from the snapshot is always reported, whatever the local clock says
          // 快照里没有的文件夹一律上报，不受本机时钟影响
          const mtime = plugin.folderSnapshotManager.getMtime(file.path);
          if (
            isLoadLastTime &&
            mtime !== null &&
            mtime < folderTime
          ) {
            continue;
          }
          folders.push({
            path: file.path,
            pathHash: hashContent(file.path),
          });
          continue;
        }

        if (file instanceof TFile) {
          if (isPathExcluded(file.path, plugin)) continue;
          if (file.extension === "md") {
            const cachedNoteHash = plugin.fileHashManager.getValidHash(file.path, file.stat.mtime, file.stat.size);
            if (
              isLoadLastTime &&
              noteTime > 0 &&
              file.stat.mtime < noteTime &&
              cachedNoteHash !== null &&
              cachedNoteHash === plugin.fileHashManager.getPathHash(file.path) &&
              !plugin.pendingNoteModifies.has(file.path) &&
              !plugin.syncState.conflictedPaths.has(file.path)
            ) {
              continue;
            }

            round?.retry.add(file.path);
            const noteLimit = (plugin.settings.noteSyncLimit ?? 20) * 1024 * 1024;
            if (file.stat.size > noteLimit) continue;

            // #205 scan path: probe the server first for never-synced empty notes.
            // #205 扫描路径：0 字节且没有任何同步基线的笔记先探测服务端是否已有该笔记。
            if (
              !plugin.settings.readonlySyncEnabled &&
              !plugin.settings.manualSyncEnabled &&
              file.stat.size === 0 &&
              plugin.fileHashManager.getPathHash(file.path) === null &&
              probeEmptyNoteInsteadOfUpload(plugin, file.path, "", null)
            ) {
              continue;
            }

            if (cachedNoteHash !== null) {
              const baseHash = plugin.fileHashManager.getPathHash(file.path);
              notes.push({
                path: file.path,
                pathHash: hashContent(file.path),
                contentHash: cachedNoteHash,
                mtime: file.stat.mtime,
                ctime: file.stat.ctime,
                size: file.stat.size,
                ...(baseHash !== null ? { baseHash } : { baseHashMissing: true }),
              });
            } else {
              if (hashComputeCount >= MAX_HASH_PER_CYCLE) continue;
              hashComputeCount++;
              const notePath = file.path,
                noteMtime = file.stat.mtime,
                noteCtime = file.stat.ctime,
                noteSize = file.stat.size;
              const current = plugin.fileHashManager.scanGuard(file);
              await scheduleHashTask(async () => {
                try {
                  const contentHash = await Promise.race([
                    (typeof readVaultNoteText === "function" ? readVaultNoteText(plugin.app, file) : plugin.app.vault.read(file)).then((content) => hashContentAsync(content)),
                    new Promise<never>((_, reject) => window.setTimeout(() => reject(new Error(`Hash timeout`)), 15000)),
                  ]);
                  if (!current()) return;
                  plugin.scannedNoteHashes.set(notePath, { hash: contentHash, mtime: noteMtime, size: noteSize });
                  const baseHash = plugin.fileHashManager.getPathHash(notePath);
                  notes.push({
                    path: notePath,
                    pathHash: hashContent(notePath),
                    contentHash: contentHash,
                    mtime: noteMtime,
                    ctime: noteCtime,
                    size: noteSize,
                    ...(baseHash !== null ? { baseHash } : { baseHashMissing: true }),
                  });
                } catch {
                  // Skip file on hash failure or timeout.
                  // 哈希失败或超时，跳过该文件，不计入本轮同步。
                }
              });
            }
          } else {
            if (isLargeBinarySyncRisk(file.stat.size, plugin)) continue;
            // Skip files with an interrupted download commit so they are re-downloaded instead of uploaded.
            // 上次下载写盘被打断，本地文件可能残缺：本轮不列入（不上传），同步结束后重新下载。
            if (hasPendingDownloadCommit(plugin, file.path)) { round?.retry.add(file.path); continue; }
            const skipSync =
              plugin.settings.cloudPreviewEnabled &&
              (!plugin.settings.cloudPreviewTypeRestricted ||
                FileCloudPreview.isRestrictedType("." + file.extension));
            if (skipSync) continue;

            const cachedFileHash = plugin.fileHashManager.getValidHash(file.path, file.stat.mtime, file.stat.size);
            if (
              isLoadLastTime &&
              fileTime > 0 &&
              file.stat.mtime < fileTime &&
              cachedFileHash !== null &&
              cachedFileHash === plugin.fileHashManager.getPathHash(file.path) &&
              !plugin.pendingUploadHashes.has(file.path)
            ) {
              continue;
            }

            round?.retry.add(file.path);
            if (cachedFileHash !== null) {
              const baseHash = plugin.fileHashManager.getPathHash(file.path);
              plugin.syncState?.announcedUploadHashes?.set(file.path, cachedFileHash);
              files.push({
                path: file.path,
                pathHash: hashContent(file.path),
                contentHash: cachedFileHash,
                mtime: file.stat.mtime,
                ctime: file.stat.ctime,
                size: file.stat.size,
                ...(baseHash !== null ? { baseHash } : { baseHashMissing: true }),
              });
            } else {
              if (hashComputeCount >= MAX_HASH_PER_CYCLE) continue;
              hashComputeCount++;
              const attPath = file.path,
                attMtime = file.stat.mtime,
                attCtime = file.stat.ctime,
                attSize = file.stat.size;
              const current = plugin.fileHashManager.scanGuard(file);
              await scheduleHashTask(async () => {
                try {
                  const contentHash = await Promise.race([
                    hashFileAsync(plugin.app, attPath),
                    new Promise<never>((_, reject) => window.setTimeout(() => reject(new Error(`Hash timeout`)), 15000)),
                  ]);
                  if (!current()) return;
                  plugin.scannedFileHashes.set(attPath, { hash: contentHash, mtime: attMtime, size: attSize });
                  plugin.syncState?.announcedUploadHashes?.set(attPath, contentHash);
                  const baseHash = plugin.fileHashManager.getPathHash(attPath);
                  files.push({
                    path: attPath,
                    pathHash: hashContent(attPath),
                    contentHash: contentHash,
                    mtime: attMtime,
                    ctime: attCtime,
                    size: attSize,
                    ...(baseHash !== null ? { baseHash } : { baseHashMissing: true }),
                  });
                } catch {
                  // Skip file on hash failure or timeout.
                  // 哈希失败或超时，跳过该文件，不计入本轮同步。
                }
              });
            }
          }
        }
      } catch {
        complete = false;
        continue;
      }
    }

    if (hashInFlight.size > 0) {
      await Promise.all(Array.from(hashInFlight));
    }

    commitScannedHashes(plugin.scannedNoteHashes, (m) => plugin.fileHashManager.bulkSetFromScanned(m));
    commitScannedHashes(plugin.scannedFileHashes, (m) => plugin.fileHashManager.bulkSetFromScanned(m));
    dump(`[ScanPerf] Scan done: ${hashComputeCount}/${MAX_HASH_PER_CYCLE} hashes computed, notes=${notes.length}, files=${files.length}, folders=${folders.length}`);

    if (!round?.subset && plugin.settings.offlineDeleteSyncEnabled) {
      const trackedPaths = plugin.fileHashManager.getAllPaths();
      const localPathsSet = new Set(list.map((f) => f.path));
      let delCount = 0;
      for (const path of trackedPaths) {
        if (++delCount % 100 === 0) await yieldToMain();
        if (isPathExcluded(path, plugin)) continue;
        if (moving(path)) { complete = false; continue; }
        if (!localPathsSet.has(path)) {
          if (hasPendingDownloadCommit(plugin, path)) { complete = false; continue; }
          const item = { path, pathHash: hashContent(path) };
          if (path.endsWith(".md")) delNotes.push(item);
          else delFiles.push(item);
        }
      }

      if (plugin.folderSnapshotManager && plugin.folderSnapshotManager.isReady()) {
        const trackedFolderPaths = plugin.folderSnapshotManager.getAllPaths();
        const localFolderPathsSet = new Set(list.filter((f) => f instanceof TFolder).map((f) => f.path));
        let folderCount = 0;
        for (const path of trackedFolderPaths) {
          if (++folderCount % 100 === 0) await yieldToMain();
          if (isFolderSyncPathExcluded(path, plugin)) continue;
          if (moving(path)) { complete = false; continue; }
          if (!localFolderPathsSet.has(path)) {
            delFolders.push({ path, pathHash: hashContent(path) });
          }
        }
      }
    } else if (!round?.subset && isLoadLastTime) {
      const trackedPaths = plugin.fileHashManager.getAllPaths();
      const localPathsSet = new Set(list.map((f) => f.path));
      let missingCount = 0;
      for (const path of trackedPaths) {
        if (++missingCount % 100 === 0) await yieldToMain();
        if (isPathExcluded(path, plugin)) continue;
        if (moving(path)) { complete = false; continue; }
        if (!localPathsSet.has(path)) {
          const item = { path, pathHash: hashContent(path) };
          if (path.endsWith(".md")) missingNotes.push(item);
          else missingFiles.push(item);
        }
      }

      if (plugin.folderSnapshotManager && plugin.folderSnapshotManager.isReady()) {
        const trackedFolderPaths = plugin.folderSnapshotManager.getAllPaths();
        const localFolderPathsSet = new Set(list.filter((f) => f instanceof TFolder).map((f) => f.path));
        let folderCount = 0;
        for (const path of trackedFolderPaths) {
          if (++folderCount % 100 === 0) await yieldToMain();
          if (isFolderSyncPathExcluded(path, plugin)) continue;
          if (moving(path)) { complete = false; continue; }
          if (!localFolderPathsSet.has(path)) {
            missingFolders.push({ path, pathHash: hashContent(path) });
          }
        }
      }
    }
    if (folders.length > foldersBefore) complete = false;
    round?.finish(complete && !delNotes.length && !delFiles.length && !delFolders.length &&
      !missingNotes.length && !missingFiles.length && !missingFolders.length &&
      plugin.syncState.activeSyncContext === context);
  }

  const configDirs = [plugin.app.vault.configDir, ...getConfigSyncCustomDirs(plugin)];
  const needsConfigs = plugin.settings.configSyncEnabled && shouldSyncConfigs;
  const allowConfigSubset = isLoadLastTime && configTime > 0 && !replayFloors?.has("setting");
  const configRound = needsConfigs ? plugin.configHashManager?.beginInventory?.(allowConfigSubset) : undefined;
  let listed = true;
  let usingConfigSubset = Boolean(configRound?.subset);
  let configPaths: string[] = [];
  const preStatedConfigs = new Map<string, NonNullable<Awaited<ReturnType<typeof plugin.app.vault.adapter.stat>>>>();

  if (needsConfigs) {
    if (configRound?.subset) {
      let subsetValid = true;
      let preStatCount = 0;
      for (const path of configRound.subset) {
        if (++preStatCount % 20 === 0) {
          await sleep(0);
          if (isPluginUnloading) {
            plugin.syncState.activeSyncContext = null;
            return { aborted: true };
          }
          if (plugin.syncState.activeSyncContext !== context) {
            dump(`[SyncContext] Scan (context=${context}) superseded, aborting config scan.`);
            return { aborted: true };
          }
        }
        if (configIsPathExcluded(path, plugin)) continue;
        try {
          const stat = await plugin.app.vault.adapter.stat(normalizePath(path));
          if (!stat || stat.type === "folder") {
            subsetValid = false;
            break;
          }
          preStatedConfigs.set(path, stat);
        } catch {
          subsetValid = false;
          break;
        }
      }
      if (subsetValid) {
        configPaths = configRound.subset;
      } else {
        usingConfigSubset = false;
        preStatedConfigs.clear();
        if (isPluginUnloading) {
          plugin.syncState.activeSyncContext = null;
          return { aborted: true };
        }
        if (plugin.syncState.activeSyncContext !== context) {
          dump(`[SyncContext] Scan (context=${context}) superseded, aborting config scan.`);
          return { aborted: true };
        }
        configPaths = await configAllPaths(configDirs, plugin, () => { listed = false; });
      }
    } else {
      configPaths = await configAllPaths(configDirs, plugin, () => { listed = false; });
    }
  }

  let configCount = 0;
  const totalConfigs = configPaths.length;
  const overallTotal = baseProcessedCount + totalConfigs;

  for (const path of configPaths) {
    if (++configCount % 20 === 0) {
      await sleep(0);
      if (isPluginUnloading) {
        plugin.syncState.activeSyncContext = null;
        return { aborted: true };
      }
      if (plugin.syncState.activeSyncContext !== context) {
        dump(`[SyncContext] Scan (context=${context}) superseded, aborting config scan.`);
        return { aborted: true };
      }
      const pct = overallTotal > 0 ? Math.floor(((baseProcessedCount + configCount) / overallTotal) * 100) : 100;
      plugin.progressTracker.recordHashProgress(pct);
      SyncLogManager.getInstance().addOrUpdateLog({
        id: hashingLogId,
        type: "info",
        action: `VaultScanning_${plugin.currentSyncType}`,
        status: "pending",
        progress: pct,
        message: `${plugin.currentSyncType === "full" ? "⚙️ 正在全量扫描配置" : "⚙️ 正在增量扫描配置"}... (${configCount}/${totalConfigs})`,
      });
    }

    try {
      if (configIsPathExcluded(path, plugin)) continue;
      const fullPath = normalizePath(path);
      const stat = preStatedConfigs.get(path) ?? await plugin.app.vault.adapter.stat(fullPath);
      if (!stat || stat.type === "folder") { listed = false; continue; }
      if (isLargeBinarySyncRisk(stat.size, plugin)) {
        dump(`Skip scanning large config file (${describeBinarySyncLimit(plugin)} limit): ${path}`, stat.size);
        continue;
      }
      if (
        isLoadLastTime &&
        configTime > 0 &&
        stat.mtime < configTime &&
        plugin.configHashManager.getValidHash(path, stat.mtime, stat.size) !== null &&
        !plugin.pendingConfigModifies.has(path)
      ) {
        continue;
      }

      configRound?.retry.add(path);
      if (stat.size > 2 * 1024 * 1024) {
        SyncLogManager.getInstance().addOrUpdateLog({
          id: hashingLogId,
          type: "info",
          action: `VaultScanning_${plugin.currentSyncType}`,
          message: `⚙️ 正在哈希配置: ${path.split("/").pop()} (${formatFileSize(stat.size)})`,
        });
      }

      let contentHash = plugin.configHashManager.getValidHash(path, stat.mtime, stat.size);
      if (contentHash === null) {
        try {
          contentHash = await hashFileAsync(plugin.app, path);
          plugin.scannedConfigHashes.set(path, { hash: contentHash, mtime: stat.mtime, size: stat.size });
        } catch (e) {
          console.warn(`[FastNoteSync] config hash failed, skipping: ${path}`, e);
          continue;
        }
      } else {
        dump(`[HashConfig] [Cache] path=${path} size=${formatFileSize(stat.size)} hash=${contentHash}`);
      }

      configs.push({
        path,
        pathHash: hashContent(path),
        contentHash,
        mtime: stat.mtime,
        ctime: stat.ctime,
        size: stat.size,
      });
    } catch (e) {
      listed = false;
      const errorMsg = e instanceof Error ? e.message : String(e);
      console.warn(`[FastNoteSync] skipping invalid config file ${path}: ${errorMsg}`);
      dump(`Error processing config file ${path}:`, e);
    }
  }

  if (plugin.settings.configSyncEnabled && shouldSyncConfigs) {
    const storageConfigs = await plugin.localStorageManager.getStorageConfigs();
    for (const sc of storageConfigs) {
      configs.push(sc);
    }
  }

  // Partial listings can prove presence only. / 不完整清单只能证明存在，不能判断删除。
  const canCompare = () => listed && !usingConfigSubset && (configRound?.current() ?? true);
  if (needsConfigs && canCompare() && plugin.settings.offlineDeleteSyncEnabled) {
    if (plugin.configHashManager && plugin.configHashManager.isReady()) {
      const trackedConfigPaths = plugin.configHashManager.getAllPaths();
      const localConfigPathsSet = new Set(configPaths);
      const storageConfigs = await plugin.localStorageManager.getStorageConfigs();
      for (const sc of storageConfigs) {
        localConfigPathsSet.add(sc.path);
      }
      for (const path of trackedConfigPaths) {
        if (configIsPathExcluded(path, plugin)) continue;
        if (!localConfigPathsSet.has(path)) {
          delConfigs.push({ path, pathHash: hashContent(path) });
        }
      }
    }
  } else if (needsConfigs && canCompare() && isLoadLastTime) {
    if (plugin.configHashManager && plugin.configHashManager.isReady()) {
      const trackedConfigPaths = plugin.configHashManager.getAllPaths();
      const localConfigPathsSet = new Set(configPaths);
      const storageConfigs = await plugin.localStorageManager.getStorageConfigs();
      for (const sc of storageConfigs) {
        localConfigPathsSet.add(sc.path);
      }
      for (const path of trackedConfigPaths) {
        if (configIsPathExcluded(path, plugin)) continue;
        if (!localConfigPathsSet.has(path)) {
          missingConfigs.push({ path, pathHash: hashContent(path) });
        }
      }
    }
  }

  if (!canCompare()) { delConfigs.length = 0; missingConfigs.length = 0; }
  configRound?.finish(configPaths, listed && !delConfigs.length && !missingConfigs.length &&
    plugin.syncState.activeSyncContext === context, !usingConfigSubset);

  dump(`[Sync] Arrays ready: notes=${notes.length}, files=${files.length}, folders=${folders.length}, configs=${configs.length}`);

  return {
    aborted: false,
    noteData: { lastTime: noteTime, notes, delNotes, missingNotes, context },
    fileData: { lastTime: fileTime, files, delFiles, missingFiles, context },
    configData: { lastTime: configTime, configs, delConfigs, missingConfigs, context },
    folderData: { lastTime: folderTime, folders, delFolders, missingFolders, context },
  };
}
