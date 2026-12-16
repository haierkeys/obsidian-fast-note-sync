import { TFile, TAbstractFile, normalizePath } from "obsidian";

import { ReceiveMessage, ReceiveMtimeMessage, ReceivePathMessage, SyncEndData } from "../utils/types";
import { hashContent, hashContentAsync, dump, dumpError, isPathExcluded, getSafeCtime, vaultDelete, checkAndNotifyCaseConflict, getPluginDir, ensureParentFolder, showSyncNotice } from "../utils/helpers";
import { SyncLogManager } from "./sync_log_manager";
import type FastSync from "../../main";
import { $ } from "../../i18n/lang";

function advanceLastNoteSyncTime(plugin: FastSync, lastTime?: number): void {
  if (lastTime && lastTime > Number(plugin.localStorageManager.getMetadata("lastNoteSyncTime"))) {
    plugin.localStorageManager.setMetadata("lastNoteSyncTime", lastTime);
  }
}

/**
 * 笔记修改事件处理
 */
export const noteModify = async function (file: TAbstractFile, plugin: FastSync, eventEnter: boolean = false) {
  if (plugin.settings.syncEnabled == false || plugin.settings.readonlySyncEnabled) return;
  if (!(file instanceof TFile)) return;
  const normalizedPath = normalizePath(file.path);
  if (!normalizedPath.toLowerCase().endsWith(".md")) return;
  if (eventEnter && plugin.isIgnoredFile(normalizedPath)) return;
  if (isPathExcluded(normalizedPath, plugin)) return;

  // Issue #276: 处于未解决冲突状态的笔记禁止自动上传，避免静默覆盖其他设备
  if (plugin.syncState.conflictedPaths.has(normalizedPath)) {
    dump(`Note modify skipped (pending conflict resolution): ${normalizedPath}`);
    return;
  }

  await plugin.lockManager.withLock(normalizedPath, async () => {
    const latestFile = plugin.app.vault.getFileByPath(normalizedPath);
    if (!(latestFile instanceof TFile)) return;
    if (plugin.syncState.conflictedPaths.has(normalizedPath)) return;

    const baseHash = plugin.fileHashManager.getPathHash(normalizedPath);
    const lastSyncMtime = plugin.lastSyncMtime.get(normalizedPath);

    let sendMtime = latestFile.stat.mtime;
    let sendSize = latestFile.stat.size;

    // 实时修改推送始终读取最新内容并直接计算内容哈希，避免同毫秒同字节长度改动（如切换复选框 - [ ] -> - [x] 或快速连续写入）
    // 命中 (mtime, size) 缓存导致发送新内容却携带旧哈希
    let content = await plugin.app.vault.read(latestFile);
    if (latestFile.stat.mtime !== sendMtime || latestFile.stat.size !== sendSize) {
      sendMtime = latestFile.stat.mtime;
      sendSize = latestFile.stat.size;
      content = await plugin.app.vault.read(latestFile);
    }
    const contentHash = await hashContentAsync(content);
    const finalMtime = latestFile.stat.mtime;
    const finalSize = latestFile.stat.size;

    if (contentHash === baseHash && (lastSyncMtime !== undefined && lastSyncMtime === finalMtime)) {
      dump(`Note modify intercepted (content hash & mtime match): ${normalizedPath}`);
      return;
    }

    const data = {
      vault: plugin.settings.vault,
      ctime: getSafeCtime(latestFile.stat),
      mtime: finalMtime,
      path: normalizedPath,
      pathHash: hashContent(normalizedPath),
      content: content,
      contentHash: contentHash,
      // 始终传递 baseHash 信息，如果不可用则标记 baseHashMissing
      ...(baseHash !== null ? { baseHash } : { baseHashMissing: true }),
    };

    // Issue #304: 等待槽位期间绝不持有 ignoredFiles，避免队列等待期间的本地二次编辑被吞掉
    const acquired = await plugin.concurrencyLimiter.waitForSlot(normalizedPath);
    if (!acquired) {
      dump(`Note modify aborted (concurrency slot cancelled): ${normalizedPath}`);
      return;
    }

    if (contentHash !== baseHash) {
      // 新建操作覆盖删除意图，清除 pending 防止晚到的 Ack 错误删除新文件 hash
      plugin.pendingNoteDeleteAcks.delete(normalizedPath);
      plugin.pendingNoteModifies.set(normalizedPath, contentHash);
      plugin.localStorageManager.savePending('pendingNoteModifies', plugin.pendingNoteModifies);
    }
    plugin.syncState.pendingNoteSendSnapshots.set(normalizedPath, {
      hash: contentHash,
      mtime: finalMtime,
      size: finalSize,
    });

    const sent = await plugin.websocket.SendMessage("NoteModify", data);
    if (!sent) {
      plugin.syncState.pendingNoteSendSnapshots.delete(normalizedPath);
      plugin.concurrencyLimiter.releaseSlot(normalizedPath);
      dump(`Note modify send failed (not connected/cancelled): ${normalizedPath}`);
      return;
    }
    dump(`Note modify send`, data.path, data.contentHash, data.mtime, data.pathHash);
  }, { maxRetries: 5, retryInterval: 50 });
};

/**
 * 笔记删除事件处理
 */
export const noteDelete = async function (file: TAbstractFile, plugin: FastSync, eventEnter: boolean = false) {
  if (plugin.settings.syncEnabled == false || plugin.settings.readonlySyncEnabled) return;
  if (!(file instanceof TFile)) return;
  const normalizedPath = normalizePath(file.path);
  if (!normalizedPath.toLowerCase().endsWith(".md")) return;
  if (eventEnter && plugin.isIgnoredFile(normalizedPath)) return;
  if (isPathExcluded(normalizedPath, plugin)) return;

  // --- 新增：删除拦截 ---
  if (plugin.lastSyncPathDeleted.has(normalizedPath)) {
    dump(`Note delete intercepted: ${normalizedPath}`);
    return;
  }

  await plugin.lockManager.withLock(normalizedPath, async () => {
    // 清理可能存在的待确认上传记录，避免 pending map 内存泄漏
    plugin.pendingNoteModifies.delete(normalizedPath);
    plugin.syncState.pendingNoteSendSnapshots.delete(normalizedPath);
    plugin.localStorageManager.savePending('pendingNoteModifies', plugin.pendingNoteModifies);

    const acquired = await plugin.concurrencyLimiter.waitForSlot(normalizedPath);
    if (!acquired) return;

    const data = {
      vault: plugin.settings.vault,
      path: normalizedPath,
      pathHash: hashContent(normalizedPath),
    };
    const sent = await plugin.websocket.SendMessage("NoteDelete", data, undefined, () => {
      // 消息真正写入 TCP 缓冲区后加入 pending set，等待 NoteDeleteAck 再删 hash
      plugin.pendingNoteDeleteAcks.add(normalizedPath);
    });
    if (!sent) {
      plugin.concurrencyLimiter.releaseSlot(normalizedPath);
      return;
    }
    dump(`Note delete send`, normalizedPath);
  }, { maxRetries: 3, retryInterval: 50 });
};

/**
 * 按路径字符串发送笔记删除消息（用于无法获取 TFile 对象的场景，如 rename 后旧路径已不存在）
 * Send note delete message by path string (for scenarios where TFile object is unavailable, e.g., old path after rename)
 */
export const noteDeleteByPath = async function (filePath: string, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false || plugin.settings.readonlySyncEnabled) return;
  const normalizedPath = normalizePath(filePath);
  if (!normalizedPath.toLowerCase().endsWith(".md")) return;
  if (isPathExcluded(normalizedPath, plugin)) return;
  if (plugin.lastSyncPathDeleted.has(normalizedPath)) return;

  await plugin.lockManager.withLock(normalizedPath, async () => {
    // 清理可能存在的待确认上传记录，避免 pending map 内存泄漏
    plugin.pendingNoteModifies.delete(normalizedPath);
    plugin.syncState.pendingNoteSendSnapshots.delete(normalizedPath);
    plugin.localStorageManager.savePending('pendingNoteModifies', plugin.pendingNoteModifies);

    const acquired = await plugin.concurrencyLimiter.waitForSlot(normalizedPath);
    if (!acquired) return;

    const sent = await plugin.websocket.SendMessage("NoteDelete", {
      vault: plugin.settings.vault,
      path: normalizedPath,
      pathHash: hashContent(normalizedPath),
    }, undefined, () => {
      plugin.pendingNoteDeleteAcks.add(normalizedPath);
    });
    if (!sent) {
      plugin.concurrencyLimiter.releaseSlot(normalizedPath);
      return;
    }
    dump(`Note delete by path send`, normalizedPath);
  }, { maxRetries: 3, retryInterval: 50 });
};

/**
 * 笔记重命名事件处理
 */
export const noteRename = async function (file: TAbstractFile, oldfile: string, plugin: FastSync, eventEnter: boolean = false) {
  if (plugin.settings.syncEnabled == false || plugin.settings.readonlySyncEnabled) return;
  if (!(file instanceof TFile)) return;
  const normalizedNewPath = normalizePath(file.path);
  const normalizedOldPath = normalizePath(oldfile);
  if (!normalizedNewPath.toLowerCase().endsWith(".md")) return;
  if (eventEnter && plugin.isIgnoredFile(normalizedNewPath)) return;
  const newExcluded = isPathExcluded(normalizedNewPath, plugin);
  const oldExcluded = isPathExcluded(normalizedOldPath, plugin);

  // Cross-exclusion-boundary rename handling
  // 跨排除边界重命名处理
  if (newExcluded && !oldExcluded) {
    // Moving from normal folder to excluded folder: delete old path on server
    void noteDeleteByPath(normalizedOldPath, plugin);
    return;
  }
  if (!newExcluded && oldExcluded) {
    // Moving from excluded folder to normal folder: create new note on server
    void noteModify(file, plugin, true);
    return;
  }
  if (newExcluded && oldExcluded) {
    return;
  }

  // --- 新增：重命名拦截 ---
  if (plugin.lastSyncPathRenamed.has(normalizedNewPath)) {
    dump(`Note rename intercepted: ${normalizedNewPath}`);
    return;
  }

  // 重命名涉及两个路径，我们锁定新路径，旧路径由调用方或原子性保证
  await plugin.lockManager.withLock(normalizedNewPath, async () => {
    let contentHash = plugin.fileHashManager.getPathHash(normalizedOldPath);
    if (contentHash == null) {
      const content: string = await plugin.app.vault.read(file);
      contentHash = await hashContentAsync(content);
    }

    const data = {
      vault: plugin.settings.vault,
      path: normalizedNewPath,
      pathHash: hashContent(normalizedNewPath),
      oldPath: normalizedOldPath,
      oldPathHash: hashContent(normalizedOldPath),
    };

    const acquired = await plugin.concurrencyLimiter.waitForSlot(normalizedNewPath, true, 0, "note");
    if (!acquired) return;

    // 将重命名信息存入 Map（key 为 newPath），等待服务端 NoteRenameAck 按 path 精确匹配后再更新 hashManager
    plugin.pendingNoteRenames.set(normalizedNewPath, { oldPath: normalizedOldPath, newPath: normalizedNewPath, contentHash });
    const sent = await plugin.websocket.SendMessage("NoteRename", data);
    if (!sent) {
      plugin.pendingNoteRenames.delete(normalizedNewPath);
      plugin.concurrencyLimiter.releaseSlot(normalizedNewPath, "note");
      return;
    }
    dump(`Note rename send`, data.path, data.pathHash);
  }, { maxRetries: 5, retryInterval: 50 });
};

/**
 * 接收服务端笔记修改通知
 */
export const receiveNoteSyncModify = async function (data: ReceiveMessage, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return;
  const normalizedPath = normalizePath(data.path);
  if (isPathExcluded(normalizedPath, plugin)) {
    plugin.recordSyncCompleted('note', data.pageIndex);
    return;
  }
  dump(`Receive note modify:`, normalizedPath, data.contentHash, data.mtime, data.pathHash);

  try {
    await plugin.lockManager.withLock(normalizedPath, async () => {
      const file = plugin.app.vault.getFileByPath(normalizedPath);
      plugin.addIgnoredFile(normalizedPath);
      try {
        if (file) {
          // Fail-safe：写盘前检查本地是否有未推送的编辑，避免服务端推送盲覆盖用户刚做的改动
          const hasPendingLocalEdit = plugin.pendingNoteModifies.has(normalizedPath);
          let hasDivergedSinceLastSync = false;
          let computedLocalHash: string | null = null;

          const getLocalHash = async (): Promise<string> => {
            if (computedLocalHash !== null) return computedLocalHash;
            const cached = plugin.fileHashManager.getValidHash(normalizedPath, file.stat.mtime, file.stat.size);
            if (cached !== null) {
              computedLocalHash = cached;
              return cached;
            }
            const localContent = await plugin.app.vault.read(file);
            computedLocalHash = await hashContentAsync(localContent);
            return computedLocalHash;
          };

          if (!hasPendingLocalEdit) {
            const knownSyncMtime = plugin.lastSyncMtime.get(normalizedPath);
            const localMtimeIsNewer = knownSyncMtime !== undefined && file.stat.mtime > knownSyncMtime;
            if (localMtimeIsNewer) {
              const knownBaseHash = plugin.fileHashManager.getPathHash(normalizedPath);
              const localContentHash = await getLocalHash();
              hasDivergedSinceLastSync = localContentHash !== knownBaseHash;
            }
          }

          if (plugin.syncState.direction !== "pull" && (hasPendingLocalEdit || hasDivergedSinceLastSync || plugin.syncState.conflictedPaths.has(normalizedPath))) {
            // Issue #306: 若本地内容哈希与服务端一致，说明双方已天然收敛，无需制造误报冲突
            const localContentHash = await getLocalHash();
            if (data.contentHash && localContentHash === data.contentHash) {
              dump(`[FastSync] Local note already matches server hash, converging cleanly: ${normalizedPath}`);
              plugin.fileHashManager.setFileHash(normalizedPath, data.contentHash, data.mtime || file.stat.mtime, file.stat.size);
              plugin.lastSyncMtime.set(normalizedPath, data.mtime || file.stat.mtime);
              plugin.pendingNoteModifies.delete(normalizedPath);
              plugin.syncState.pendingNoteSendSnapshots.delete(normalizedPath);
              plugin.localStorageManager.savePending('pendingNoteModifies', plugin.pendingNoteModifies);
              plugin.pendingNoteDeleteAcks.delete(normalizedPath);
              plugin.syncState.dropConflict(
                normalizedPath,
                () => plugin.localStorageManager.setConflictedPaths(plugin.syncState.conflictedPaths),
                () => plugin.statusBarManager.updateConflictBadge()
              );
              advanceLastNoteSyncTime(plugin, data.lastTime);
              return;
            }

            dump(`[FastSync] Skip overwrite, local unsynced edit detected: ${normalizedPath}`);

            // 将服务端最新推送的内容写入/更新到远端备份文件 xxx.remote.md，并持久化 .meta.json 保存 serverHash
            try {
              const adapter = plugin.app.vault.adapter;
              const conflictDir = `${getPluginDir(plugin)}/conflict-notes`;
              const safeName = normalizedPath.replace(/\.md$/, "").replace(/[/\\]/g, "_");
              const pathHash = hashContent(normalizedPath);
              const baseBackupPath = `${conflictDir}/${safeName}_${pathHash}.base.md`;
              const remoteBackupPath = `${conflictDir}/${safeName}_${pathHash}.remote.md`;
              const metaBackupPath = `${conflictDir}/${safeName}_${pathHash}.meta.json`;

              if (!(await adapter.exists(conflictDir))) {
                await adapter.mkdir(conflictDir);
              }

              await adapter.write(remoteBackupPath, data.content || "");
              await adapter.write(metaBackupPath, JSON.stringify({
                path: normalizedPath,
                serverHash: data.contentHash || "",
                updatedAt: Date.now(),
              }));

              if (!(await adapter.exists(baseBackupPath))) {
                const localContent = await plugin.app.vault.read(file);
                await adapter.write(baseBackupPath, localContent);
              }

              dump(`[FastSync] Updated remote backup file for conflict: ${remoteBackupPath}`);
            } catch (err) {
              dumpError(`[FastSync] Failed to update remote backup file: ${normalizedPath}`, err);
            }

            // 保持在冲突列表中并刷新状态栏
            const wasConflicted = plugin.syncState.conflictedPaths.has(normalizedPath);
            plugin.syncState.conflictedPaths.add(normalizedPath);
            plugin.syncState.newConflictedPathsThisRound.add(normalizedPath);
            plugin.localStorageManager.setConflictedPaths(plugin.syncState.conflictedPaths);
            plugin.statusBarManager.updateConflictBadge();
            if (!wasConflicted) {
              showSyncNotice($("ui.status.conflict_protected_modify", { path: normalizedPath }), 8000);
            }

            SyncLogManager.getInstance().addLog('receive', 'NoteModifyConflict', `本地存在未同步的改动，跳过服务端覆盖，等待下一轮同步处理冲突: ${normalizedPath}`, 'cancelled', normalizedPath);
            return;
          }

          await plugin.app.vault.modify(file, data.content, { ...(data.ctime > 0 && { ctime: data.ctime }), ...(data.mtime > 0 && { mtime: data.mtime }) });
        } else {
          await ensureParentFolder(plugin, normalizedPath);
          await plugin.app.vault.create(normalizedPath, data.content, { ...(data.ctime > 0 && { ctime: data.ctime }), ...(data.mtime > 0 && { mtime: data.mtime }) });
        }

        advanceLastNoteSyncTime(plugin, data.lastTime);

        // 服务端推送笔记更新，更新哈希表(使用内容哈希)
        const updatedFile = plugin.app.vault.getFileByPath(normalizedPath);
        plugin.fileHashManager.setFileHash(normalizedPath, data.contentHash, data.mtime, updatedFile?.stat.size || 0);
        // 记录同步后的 mtime 用于拦截
        plugin.lastSyncMtime.set(normalizedPath, data.mtime);
        // 服务端版本已覆盖本地，清理 pending 避免增量过滤器旁路导致该笔记无限重传
        plugin.pendingNoteModifies.delete(normalizedPath);
        plugin.syncState.pendingNoteSendSnapshots.delete(normalizedPath);
        plugin.localStorageManager.savePending('pendingNoteModifies', plugin.pendingNoteModifies);
        // 服务端推送新内容说明该路径已被创建/更新，清理可能残留的 deleteAck pending
        plugin.pendingNoteDeleteAcks.delete(normalizedPath);
      } finally {
        window.setTimeout(() => {
          plugin.removeIgnoredFile(normalizedPath);
        }, 500);
      }
    }, { maxRetries: 5, retryInterval: 100 });
  } catch (e) {
    dumpError(`[FastSync] Failed to receiveNoteSyncModify: ${normalizedPath}`, e);
    if (!checkAndNotifyCaseConflict(e, normalizedPath, plugin, 'NoteModify')) {
      SyncLogManager.getInstance().addLog('receive', 'NoteModify', e instanceof Error ? e.message : String(e), 'error', normalizedPath);
    }
    plugin.noteSyncTasks.failed++;
  } finally {
    plugin.recordSyncCompleted('note', data.pageIndex);
  }
};

/**
 * 接收服务端请求上传笔记
 */
export const receiveNoteUpload = async function (data: ReceivePathMessage, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return;
  const normalizedPath = normalizePath(data.path);
  if (plugin.settings.readonlySyncEnabled) {
    dump(`Read-only mode: Intercepted note upload request for ${normalizedPath}`);
    plugin.recordSyncCompleted('note', data.pageIndex);
    return;
  }
  if (isPathExcluded(normalizedPath, plugin)) {
    plugin.recordSyncCompleted('note', data.pageIndex);
    return;
  }
  dump(`Receive note need push:`, normalizedPath);
  if (!normalizedPath.toLowerCase().endsWith(".md")) {
    plugin.recordSyncCompleted('note', data.pageIndex);
    return;
  }
  const file = plugin.app.vault.getFileByPath(normalizedPath);
  if (!file) {
    plugin.recordSyncCompleted('note', data.pageIndex);
    return;
  }

  let slotAcquired = false;
  try {
    const baseHash = plugin.fileHashManager.getPathHash(normalizedPath);
    const readMtime = file.stat.mtime;
    const readSize = file.stat.size;
    let contentHash = plugin.syncState.direction === "push" ? null : plugin.fileHashManager.getValidHash(normalizedPath, readMtime, readSize);
    const content = await plugin.app.vault.read(file);
    if (contentHash === null) contentHash = await hashContentAsync(content);

    if (content.length === 0) {
      dump(`Empty note upload: ${normalizedPath}`);
    }

    const sendMtime = file.stat.mtime;
    const sendSize = file.stat.size;

    const sendData = {
      vault: plugin.settings.vault,
      ctime: getSafeCtime(file.stat),
      mtime: sendMtime,
      path: normalizedPath,
      pathHash: hashContent(normalizedPath),
      content: content,
      contentHash: contentHash,
      // 始终传递 baseHash 信息，如果不可用则标记 baseHashMissing
      ...(baseHash !== null ? { baseHash } : { baseHashMissing: true }),
    };

    const acquired = await plugin.concurrencyLimiter.waitForSlot(normalizedPath);
    if (!acquired) {
      dump(`Note upload aborted (concurrency slot cancelled): ${normalizedPath}`);
      return;
    }
    slotAcquired = true;

    // 登记 NeedPush 驱动的上传状态，便于 ACK 到达时区分同步轮次与用户 live-edit
    plugin.syncState.pendingNotePushPaths.add(normalizedPath);
    if (data.pageIndex !== undefined) {
      plugin.syncState.pendingNotePushPageIndex.set(normalizedPath, data.pageIndex);
    }
    plugin.pendingNoteModifies.set(normalizedPath, contentHash);
    plugin.localStorageManager.savePending('pendingNoteModifies', plugin.pendingNoteModifies);
    plugin.syncState.pendingNoteSendSnapshots.set(normalizedPath, {
      hash: contentHash,
      mtime: sendMtime,
      size: sendSize,
    });

    const pushContext = (data as ReceivePathMessage & { context?: string }).context || plugin.syncState.activeSyncContext || undefined;
    const sent = await plugin.websocket.SendMessage("NoteModify", sendData, undefined, undefined, pushContext);
    if (!sent) {
      plugin.concurrencyLimiter.releaseSlot(normalizedPath);
      slotAcquired = false;
      plugin.syncState.pendingNotePushPaths.delete(normalizedPath);
      plugin.syncState.pendingNotePushPageIndex.delete(normalizedPath);
      plugin.syncState.pendingNoteSendSnapshots.delete(normalizedPath);
      plugin.noteSyncTasks.failed++;
      plugin.recordSyncCompleted('note', data.pageIndex);
      dump(`Note upload failed to send: ${normalizedPath}`);
      return;
    }
    dump(`Note modify send`, sendData.path, sendData.contentHash, sendData.mtime, sendData.pathHash);
  } catch (e) {
    dumpError(`[FastSync] Failed to receiveNoteUpload: ${normalizedPath}`, e);
    if (slotAcquired) {
      plugin.concurrencyLimiter.releaseSlot(normalizedPath);
    }
    plugin.syncState.pendingNotePushPaths.delete(normalizedPath);
    plugin.syncState.pendingNotePushPageIndex.delete(normalizedPath);
    plugin.syncState.pendingNoteSendSnapshots.delete(normalizedPath);
    SyncLogManager.getInstance().addLog('send', 'NoteModify', e instanceof Error ? e.message : String(e), 'error', normalizedPath);
    plugin.noteSyncTasks.failed++;
    plugin.recordSyncCompleted('note', data.pageIndex);
  }
};

/**
 * 接收服务端笔记元数据(mtime)更新通知
 */
export const receiveNoteSyncMtime = async function (data: ReceiveMtimeMessage & { context?: string }, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return;
  const normalizedPath = normalizePath(data.path);
  if (isPathExcluded(normalizedPath, plugin)) {
    plugin.concurrencyLimiter.releaseSlot(normalizedPath);
    plugin.recordSyncCompleted('note', data.pageIndex);
    return;
  }
  dump(`Receive note sync mtime:`, normalizedPath, data.mtime);

  try {
    await plugin.lockManager.withLock(normalizedPath, async () => {
      const file = plugin.app.vault.getFileByPath(normalizedPath);
      if (file) {
        const content: string = await plugin.app.vault.read(file);
        plugin.addIgnoredFile(normalizedPath);
        try {
          await plugin.app.vault.modify(file, content, { ...(data.ctime > 0 && { ctime: data.ctime }), ...(data.mtime > 0 && { mtime: data.mtime }) });
          // 记录 mtime
          plugin.lastSyncMtime.set(normalizedPath, data.mtime);
          // 服务端走 UpdateMtime 说明内容 hash 与客户端一致，更新 hashManager 缓存的 mtime（含 pendingHash === undefined 场景）
          const pendingHash = plugin.pendingNoteModifies.get(normalizedPath);
          if (pendingHash !== undefined) {
            plugin.fileHashManager.setFileHash(normalizedPath, pendingHash, data.mtime, file.stat.size);
            plugin.pendingNoteModifies.delete(normalizedPath);
            plugin.localStorageManager.savePending('pendingNoteModifies', plugin.pendingNoteModifies);
          } else {
            const existingHash = plugin.fileHashManager.getPathHash(normalizedPath);
            if (existingHash !== null) {
              plugin.fileHashManager.setFileHash(normalizedPath, existingHash, data.mtime, file.stat.size);
            }
          }
          plugin.syncState.pendingNoteSendSnapshots.delete(normalizedPath);
          advanceLastNoteSyncTime(plugin, data.lastTime);
        } finally {
          window.setTimeout(() => {
            plugin.removeIgnoredFile(normalizedPath);
          }, 500);
        }
      }
    }, { maxRetries: 5, retryInterval: 100 });
  } catch (e) {
    dumpError(`[FastSync] Failed to receiveNoteSyncMtime: ${normalizedPath}`, e);
    if (!checkAndNotifyCaseConflict(e, normalizedPath, plugin, 'NoteMtime')) {
      SyncLogManager.getInstance().addLog('receive', 'NoteMtime', e instanceof Error ? e.message : String(e), 'error', normalizedPath);
    }
    plugin.noteSyncTasks.failed++;
  } finally {
    // Issue #279 / P1-7: 服务端对 NoteModify 回复 NoteSyncMtime 时必须释放并发槽位
    plugin.concurrencyLimiter.releaseSlot(normalizedPath);
    const wasSyncPush =
      plugin.syncState.pendingNotePushPaths.delete(normalizedPath) ||
      plugin.syncState.pendingNotePushPageIndex.has(normalizedPath);
    const pushPageIndex = data.pageIndex ?? plugin.syncState.pendingNotePushPageIndex.get(normalizedPath);
    plugin.syncState.pendingNotePushPageIndex.delete(normalizedPath);

    const isSyncRoundMtime =
      data.pageIndex !== undefined ||
      wasSyncPush ||
      (plugin.syncState.activeSyncContext !== null && typeof data.context === "string" && data.context === plugin.syncState.activeSyncContext);
    if (isSyncRoundMtime) {
      plugin.recordSyncCompleted('note', pushPageIndex);
    }
  }
};

/**
 * 接收服务端笔记删除通知
 */
export const receiveNoteSyncDelete = async function (data: ReceiveMessage, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return;
  const normalizedPath = normalizePath(data.path);
  if (isPathExcluded(normalizedPath, plugin)) {
    plugin.recordSyncCompleted('note', data.pageIndex);
    return;
  }
  dump(`Receive note delete:`, normalizedPath, data.mtime, data.pathHash);

  try {
    await plugin.lockManager.withLock(normalizedPath, async () => {
      const file = plugin.app.vault.getFileByPath(normalizedPath);
      if (file instanceof TFile) {
        // Issue #306 / P1-11: 若本地存在冲突、未同步编辑，或 manualMerge 策略下本地已偏离同步基准，则保护本地文件不静默删除
        const isConflicted = plugin.syncState.conflictedPaths.has(normalizedPath);
        const hasPendingLocal = plugin.pendingNoteModifies.has(normalizedPath);
        let hasDivergedManualMerge = false;
        if (!isConflicted && !hasPendingLocal && plugin.settings.offlineSyncStrategy === "manualMerge") {
          const knownBaseHash = plugin.fileHashManager.getPathHash(normalizedPath);
          let localHash = plugin.fileHashManager.getValidHash(normalizedPath, file.stat.mtime, file.stat.size);
          if (localHash === null) {
            const localContent = await plugin.app.vault.read(file);
            localHash = await hashContentAsync(localContent);
          }
          if (knownBaseHash === null || localHash !== knownBaseHash) {
            hasDivergedManualMerge = true;
          }
        }

        if (isConflicted || hasPendingLocal || hasDivergedManualMerge) {
          dump(`[FastSync] Protect local note from remote delete (unsynced edits/conflict): ${normalizedPath}`);
          plugin.syncState.conflictedPaths.add(normalizedPath);
          plugin.syncState.newConflictedPathsThisRound.add(normalizedPath);
          plugin.localStorageManager.setConflictedPaths(plugin.syncState.conflictedPaths);
          plugin.statusBarManager.updateConflictBadge();
          SyncLogManager.getInstance().addLog('receive', 'NoteDeleteConflict', `本地存在未同步的改动，已保护文件不被远端删除: ${normalizedPath}`, 'cancelled', normalizedPath);
          showSyncNotice($("ui.status.conflict_protected_delete", { path: normalizedPath }), 8000);
          return;
        }

        plugin.addIgnoredFile(normalizedPath);
        // 记录待删除路径，用于拦截本地删除事件
        plugin.lastSyncPathDeleted.add(normalizedPath);
        try {
          await vaultDelete(plugin.app.vault, file);
          // 服务端推送删除，从哈希表中移除
          plugin.fileHashManager.removeFileHash(normalizedPath);
          plugin.lastSyncMtime.delete(normalizedPath);
          plugin.pendingNoteModifies.delete(normalizedPath);
          plugin.syncState.pendingNoteSendSnapshots.delete(normalizedPath);
          plugin.localStorageManager.savePending('pendingNoteModifies', plugin.pendingNoteModifies);
          advanceLastNoteSyncTime(plugin, data.lastTime);
        } finally {
          // 延时 500ms 清理拦截集合，确保本地事件已被处理
          window.setTimeout(() => {
            plugin.removeIgnoredFile(normalizedPath);
            plugin.lastSyncPathDeleted.delete(normalizedPath);
          }, 500);
        }
      } else {
        plugin.fileHashManager.removeFileHash(normalizedPath);
        plugin.lastSyncMtime.delete(normalizedPath);
        plugin.pendingNoteModifies.delete(normalizedPath);
        plugin.syncState.pendingNoteSendSnapshots.delete(normalizedPath);
        plugin.localStorageManager.savePending('pendingNoteModifies', plugin.pendingNoteModifies);
        advanceLastNoteSyncTime(plugin, data.lastTime);
      }
    }, { maxRetries: 5, retryInterval: 100 });
  } catch (e) {
    dumpError(`[FastSync] Failed to receiveNoteSyncDelete: ${normalizedPath}`, e);
    SyncLogManager.getInstance().addLog('receive', 'NoteDelete', e instanceof Error ? e.message : String(e), 'error', normalizedPath);
    plugin.noteSyncTasks.failed++;
  } finally {
    plugin.recordSyncCompleted('note', data.pageIndex);
  }
};

/**
 * 接收笔记同步结束通知
 */
export const receiveNoteSyncEnd = async function (data: unknown, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return;
  dump(`Receive note end:`, data);

  const syncData = data as SyncEndData;
  // 更新任务统计信息，用于进度条计算 (Update task stats for progress bar)
  plugin.noteSyncTasks.needUpload = syncData.needUploadCount || 0;
  plugin.noteSyncTasks.needModify = syncData.needModifyCount || 0;
  plugin.noteSyncTasks.needSyncMtime = syncData.needSyncMtimeCount || 0;
  plugin.noteSyncTasks.needDelete = syncData.needDeleteCount || 0;

  const totalTasks = plugin.noteSyncTasks.needUpload + plugin.noteSyncTasks.needModify + plugin.noteSyncTasks.needSyncMtime + plugin.noteSyncTasks.needDelete;
  // 仅当本轮无待执行任务时立即推进 lastNoteSyncTime；有任务时由 checkSyncCompletion 在无失败完成后统一推进
  if (totalTasks === 0 && syncData.lastTime) {
    advanceLastNoteSyncTime(plugin, syncData.lastTime);
  }
  plugin.syncTypeCompleteCount++;
};

/**
 * 接收服务端笔记重命名通知
 */
export const receiveNoteSyncRename = async function (data: { path: string, oldPath: string, contentHash: string, mtime?: number, ctime?: number, lastTime?: number, pathHash?: string, pageIndex?: number }, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return;
  const normalizedOldPath = normalizePath(data.oldPath);
  const normalizedNewPath = normalizePath(data.path);
  if (isPathExcluded(normalizedNewPath, plugin) || isPathExcluded(normalizedOldPath, plugin)) {
    plugin.recordSyncCompleted('note', data.pageIndex);
    return;
  }

  if (normalizedOldPath === normalizedNewPath) {
    dump(`Receive note rename skipped (same path): ${normalizedNewPath}`);
    advanceLastNoteSyncTime(plugin, data.lastTime);
    plugin.recordSyncCompleted('note', data.pageIndex);
    return;
  }

  dump(`Receive note rename:`, normalizedOldPath, "->", normalizedNewPath);

  try {
    // 对于重命名，我们需要确保新路径不被占用。旧路径通常正在被移动，所以锁定新路径。
    await plugin.lockManager.withLock(normalizedNewPath, async () => {
      const file = plugin.app.vault.getFileByPath(normalizedOldPath);
      if (file instanceof TFile) {
        plugin.addIgnoredFile(normalizedNewPath);
        plugin.addIgnoredFile(normalizedOldPath);

        // 记录重命名后的新路径，用于拦截本地事件
        plugin.lastSyncPathRenamed.add(normalizedNewPath);

        try {
          const targetFile = plugin.app.vault.getFileByPath(normalizedNewPath);
          if (targetFile && targetFile !== file) {
            // manualMerge 模式下，若目标路径存在未同步的本地改动或冲突，则保护目标文件不静默覆盖
            if (plugin.settings.offlineSyncStrategy === "manualMerge") {
              const targetHasPending = plugin.pendingNoteModifies.has(normalizedNewPath) || plugin.syncState.conflictedPaths.has(normalizedNewPath);
              let targetDiverged = false;
              if (!targetHasPending) {
                const knownBaseHash = plugin.fileHashManager.getPathHash(normalizedNewPath);
                let targetHash = plugin.fileHashManager.getValidHash(normalizedNewPath, targetFile.stat.mtime, targetFile.stat.size);
                if (targetHash === null) {
                  targetHash = await hashContentAsync(await plugin.app.vault.read(targetFile));
                }
                if (knownBaseHash === null || targetHash !== knownBaseHash) {
                  targetDiverged = true;
                }
              }
              if (targetHasPending || targetDiverged) {
                dump(`[FastSync] Protect target note on rename (unsynced local edits): ${normalizedOldPath} -> ${normalizedNewPath}`);
                plugin.syncState.conflictedPaths.add(normalizedNewPath);
                plugin.syncState.newConflictedPathsThisRound.add(normalizedNewPath);
                plugin.localStorageManager.setConflictedPaths(plugin.syncState.conflictedPaths);
                plugin.statusBarManager.updateConflictBadge();
                SyncLogManager.getInstance().addLog('receive', 'NoteRenameConflict', `目标路径存在未同步改动，跳过重命名覆盖: ${normalizedNewPath}`, 'cancelled', normalizedNewPath);
                return;
              }
            }
            await vaultDelete(plugin.app.vault, targetFile);
          }

          await ensureParentFolder(plugin, normalizedNewPath);
          await plugin.app.vault.rename(file, normalizedNewPath);

          // 更新元数据
          if (data.mtime) {
            const renamedFile = plugin.app.vault.getFileByPath(normalizedNewPath);
            if (renamedFile instanceof TFile) {
              const content = await plugin.app.vault.read(renamedFile);
              const options: { ctime?: number; mtime?: number } = {};
              if (data.ctime && data.ctime > 0) options.ctime = data.ctime;
              if (data.mtime && data.mtime > 0) options.mtime = data.mtime;
              await plugin.app.vault.modify(renamedFile, content, options);
            }
          }

          // 更新哈希表：移除旧路径，添加新路径
          plugin.fileHashManager.removeFileHash(normalizedOldPath);
          const renamedFile = plugin.app.vault.getFileByPath(normalizedNewPath);
          plugin.fileHashManager.setFileHash(
            normalizedNewPath,
            data.contentHash,
            data.mtime || (renamedFile instanceof TFile ? renamedFile.stat.mtime : 0),
            renamedFile instanceof TFile ? renamedFile.stat.size : 0
          );

          advanceLastNoteSyncTime(plugin, data.lastTime);
        } finally {
          window.setTimeout(() => {
            plugin.removeIgnoredFile(normalizedNewPath);
            plugin.removeIgnoredFile(normalizedOldPath);
            plugin.lastSyncPathRenamed.delete(normalizedNewPath);
          }, 500);
        }
      } else {
        // 找不到旧文件...
        const targetFile = plugin.app.vault.getFileByPath(normalizedNewPath);
        if (targetFile instanceof TFile) {
          const content = await plugin.app.vault.read(targetFile);
          const localContentHash = await hashContentAsync(content);
          if (localContentHash === data.contentHash) {
            dump(`Target file already exists and matches hash, skipping rename: ${normalizedNewPath}`);
            plugin.fileHashManager.removeFileHash(normalizedOldPath);
            plugin.fileHashManager.setFileHash(normalizedNewPath, data.contentHash, targetFile.stat.mtime, targetFile.stat.size);
            advanceLastNoteSyncTime(plugin, data.lastTime);
            return;
          }
        }

        // P0-4: 请求 NoteRePush 时绝不提前写入 setFileHash，等服务端推送 NoteSyncModify 写盘成功后再写入
        dump(`Local file not found for rename, requesting RePush: ${normalizedOldPath} -> ${normalizedNewPath}`);
        plugin.fileHashManager.removeFileHash(normalizedOldPath);
        const rePushData = {
          vault: plugin.settings.vault,
          path: normalizedNewPath,
          pathHash: data.pathHash || hashContent(normalizedNewPath),
        };
        void plugin.websocket.SendMessage("NoteRePush", rePushData);
      }
    }, { maxRetries: 10, retryInterval: 100 });
  } catch (e) {
    dumpError(`[FastSync] Failed to receiveNoteSyncRename: ${normalizedOldPath} -> ${normalizedNewPath}`, e);
    if (!checkAndNotifyCaseConflict(e, normalizedNewPath, plugin, 'NoteRename')) {
      SyncLogManager.getInstance().addLog('receive', 'NoteRename', e instanceof Error ? e.message : String(e), 'error', normalizedNewPath);
    }
    plugin.noteSyncTasks.failed++;
  } finally {
    plugin.recordSyncCompleted('note', data.pageIndex);
  }
};

// 收到 NoteModifyAck，将 pending hash 转移到正式 hashManager 并更新 lastNoteSyncTime
export const receiveNoteModifyAck = function (data: { lastTime?: number; path?: string }, plugin: FastSync) {
  const normalizedPath = data.path ? normalizePath(data.path) : "";

  // P2-3: 仅当本次 ACK 对应同步轮次 NeedPush 上传时才推进同步进度，避免实时编辑 ACK 污染同步计数
  const wasSyncPush = normalizedPath !== "" && (
    plugin.syncState.pendingNotePushPaths.delete(normalizedPath) ||
    plugin.syncState.pendingNotePushPageIndex.has(normalizedPath)
  );
  const pushPageIndex = normalizedPath ? plugin.syncState.pendingNotePushPageIndex.get(normalizedPath) : undefined;
  if (normalizedPath) {
    plugin.syncState.pendingNotePushPageIndex.delete(normalizedPath);
  }

  let needSameMsVerifyExpectedHash: string | null = null;
  if (normalizedPath) {
    const contentHash = plugin.pendingNoteModifies.get(normalizedPath);
    const snapshot = plugin.syncState.pendingNoteSendSnapshots.get(normalizedPath);
    plugin.syncState.pendingNoteSendSnapshots.delete(normalizedPath);

    if (contentHash !== undefined) {
      const file = plugin.app.vault.getFileByPath(normalizedPath);
      // Issue #304: 比对发送前快照与当前文件 mtime/size，防止在途期间二次编辑被 v1 的 ACK 掩盖
      const matchesSnapshot = !snapshot || (file !== null && file.stat.mtime === snapshot.mtime && file.stat.size === snapshot.size);
      if (matchesSnapshot) {
        plugin.fileHashManager.setFileHash(normalizedPath, contentHash, file?.stat.mtime || 0, file?.stat.size || 0);
        plugin.pendingNoteModifies.delete(normalizedPath);
        plugin.localStorageManager.savePending('pendingNoteModifies', plugin.pendingNoteModifies);
        // 实时编辑在同毫秒且同字节长度下可能绕过 (mtime, size) 快照比对且被文件系统合并 modify 事件：
        // 仅对非批量同步的近期中小笔记做轻量异步内容校验，若盘面内容已变则补推最新版本
        if (!wasSyncPush && snapshot && file instanceof TFile && file.stat.size <= 256 * 1024 && Math.abs(Date.now() - snapshot.mtime) < 2000) {
          needSameMsVerifyExpectedHash = snapshot.hash;
        }
      } else {
        // 文件在上传在途期间又被编辑：将 syncHashMap 推进到 v1（作为 v2 的 baseHash），保留 v1 快照时间戳使 v2 不命中缓存，并重触发 noteModify 上传 v2
        plugin.fileHashManager.setFileHash(normalizedPath, contentHash, snapshot.mtime, snapshot.size);
        dump(`[FastSync] Note edited while v1 upload was in-flight, re-queueing v2 upload: ${normalizedPath}`);
        if (file instanceof TFile) {
          void noteModify(file, plugin, false);
        }
      }
    } else {
      dump(`NoteModifyAck received for non-pending path: ${normalizedPath}`);
    }
  }

  advanceLastNoteSyncTime(plugin, data.lastTime);

  if (normalizedPath) {
    plugin.concurrencyLimiter.releaseSlot(normalizedPath);
  }

  if (wasSyncPush) {
    plugin.recordSyncCompleted('note', pushPageIndex);
  }

  if (needSameMsVerifyExpectedHash !== null) {
    const expectedHash = needSameMsVerifyExpectedHash;
    void (async () => {
      try {
        if (!plugin.websocket?.isAuth || plugin.syncState.conflictedPaths.has(normalizedPath)) return;
        const latest = plugin.app.vault.getFileByPath(normalizedPath);
        if (!(latest instanceof TFile)) return;
        const latestContent = await plugin.app.vault.read(latest);
        const latestHash = await hashContentAsync(latestContent);
        if (latestHash !== expectedHash && !plugin.pendingNoteModifies.has(normalizedPath)) {
          dump(`[FastSync] Detected same-ms same-size edit after ACK, re-queueing latest note: ${normalizedPath}`);
          void noteModify(latest, plugin, false);
        }
      } catch {
        // Ignore transient read error if file was deleted/renamed concurrently
      }
    })();
  }
};

// 收到 NoteRenameAck，按 data.path 精确匹配待确认条目并更新 hashManager；老服务端不下发 path 时回退 FIFO
export const receiveNoteRenameAck = function (data: { lastTime?: number; path?: string }, plugin: FastSync) {
  const normalizedPath = data.path ? normalizePath(data.path) : "";
  let pending: { oldPath: string; newPath: string; contentHash: string } | undefined;
  if (normalizedPath) {
    pending = plugin.pendingNoteRenames.get(normalizedPath);
    if (pending) plugin.pendingNoteRenames.delete(normalizedPath);
  } else {
    const firstKey = Array.from(plugin.pendingNoteRenames.keys())[0];
    if (firstKey !== undefined) {
      pending = plugin.pendingNoteRenames.get(firstKey);
      plugin.pendingNoteRenames.delete(firstKey);
    }
  }
  if (pending) {
    plugin.fileHashManager.removeFileHash(pending.oldPath);
    const file = plugin.app.vault.getFileByPath(normalizePath(pending.newPath));
    plugin.fileHashManager.setFileHash(pending.newPath, pending.contentHash, file?.stat.mtime || 0, file?.stat.size || 0);
  }
  advanceLastNoteSyncTime(plugin, data.lastTime);
  plugin.concurrencyLimiter.releaseSlot(normalizedPath || undefined, "note");
};

// 收到 NoteDeleteAck，仅当路径仍在 pending set 中时才从 hashManager 移除
export const receiveNoteDeleteAck = function (data: { lastTime?: number; path?: string }, plugin: FastSync) {
  const normalizedPath = data.path ? normalizePath(data.path) : "";
  if (normalizedPath && plugin.pendingNoteDeleteAcks.has(normalizedPath)) {
    plugin.fileHashManager.removeFileHash(normalizedPath);
    plugin.pendingNoteDeleteAcks.delete(normalizedPath);
  }
  if (normalizedPath) {
    plugin.concurrencyLimiter.releaseSlot(normalizedPath);
  }
  advanceLastNoteSyncTime(plugin, data.lastTime);
};
