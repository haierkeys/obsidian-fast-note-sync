import { blockAliasedRemoteMutation } from "./remote_path_guard";
import { decideRemoteDeleteAction } from "./remote_delete_guard";
import { safeWriteConflictBackups, markConflictPath, clearConflictPath, clearConflictBackupsForPath } from "./conflict_manager";
import {
  probeEmptyNoteInsteadOfUpload,
  consumeEmptyNoteProbe,
  isEmptyNoteProbePending,
  markEmptyNoteConfirmedAbsent,
  clearEmptyNoteConfirmedAbsent,
  releaseEmptyNoteProbe,
  clearEmptyNoteProbes,
} from "./empty_note_probe";
import { TFile, TAbstractFile, normalizePath } from "obsidian";

import { ReceiveMessage, ReceiveMtimeMessage, ReceivePathMessage, SyncEndData } from "../utils/types";
import { hashContent, hashContentAsync, dump, dumpError, isPathExcluded, getSafeCtime, checkAndNotifyCaseConflict, notifySyncFailureOnce } from "../utils/helpers";
import { SyncLogManager } from "./sync_log_manager";
import type FastSync from "../../main";

export {
  probeEmptyNoteInsteadOfUpload,
  consumeEmptyNoteProbe,
  isEmptyNoteProbePending,
  releaseEmptyNoteProbe,
  clearEmptyNoteProbes,
};


/**
 * Handle note create or modify events.
 * 笔记修改事件处理。
 * @param file Abstract file from vault event / Vault 事件传入的抽象文件
 * @param plugin Plugin instance / 插件实例
 * @param eventEnter Whether triggered from a vault event listener / 是否由 Vault 事件监听器触发
 */
export const noteModify = async function (file: TAbstractFile, plugin: FastSync, eventEnter: boolean = false) {
  if (plugin.settings.syncEnabled == false || plugin.settings.readonlySyncEnabled) return
  if (!(file instanceof TFile)) return
  if (!file.path.endsWith(".md")) return
  if (eventEnter && plugin.isIgnoredFile(file.path)) return
  if (isPathExcluded(file.path, plugin)) return
  // Uploads of an unresolved conflict are paused, or this device's stale copy overwrites newer content
  // from other devices (#276); the conflict resolve modal pushes the merged result itself
  // 冲突未解决的路径暂停上传，否则本端旧稿会覆盖其他端的新内容（#276）；解决冲突时由冲突合并窗口自行推送
  if (plugin.syncState.conflictedPaths.has(file.path)) {
    dump(`Note modify paused, unresolved conflict: ${file.path}`)
    return
  }

  await plugin.lockManager.withLock(file.path, async () => {
    plugin.addIgnoredFile(file.path)

    try {
      const baseHash = plugin.fileHashManager.getPathHash(file.path)
      const lastSyncMtime = plugin.lastSyncMtime.get(file.path)

      // Optimization: try reading a valid hash from cache first
      // 优化：先尝试从缓存获取有效哈希
      let contentHash = plugin.fileHashManager.getValidHash(file.path, file.stat.mtime, file.stat.size);
      let content: string | null = null;

      if (contentHash !== null) {
        // Intercept if the cached hash matches baseHash and the last synced mtime
        // 如果哈希有效，且与 baseHash 和最后同步时间一致，则拦截
        if (contentHash === baseHash && (lastSyncMtime !== undefined && lastSyncMtime === file.stat.mtime)) {
          dump(`Note modify intercepted (cache match): ${file.path}`)
          return
        }
      } else {
        // Cache missing or stale; recompute content hash
        // 缓存失效或不存在，计算新哈希
        content = await plugin.app.vault.read(file)
        contentHash = await hashContentAsync(content)
      }

      if (content === null) content = await plugin.app.vault.read(file)

      // #205: empty + never synced + not conflicted -> hold the upload, probe the server first
      // #205：空白 + 从未同步 + 非冲突 → 不上传，先探测服务端是否已有该笔记
      if (probeEmptyNoteInsteadOfUpload(plugin, file.path, content, baseHash)) return

      const data = {
        vault: plugin.settings.vault,
        ctime: getSafeCtime(file.stat),
        mtime: file.stat.mtime,
        path: file.path,
        pathHash: hashContent(file.path),
        content: content,
        contentHash: contentHash,
        // Always pass baseHash info; set baseHashMissing if unavailable
        // 始终传递 baseHash 信息，如果不可用则标记 baseHashMissing
        ...(baseHash !== null ? { baseHash } : { baseHashMissing: true }),
      }
      // Temporarily store hash in pending map, update hashManager only after server NoteModifyAck
      // 将 hash 暂存到 pending map，等待服务端 NoteModifyAck 后再写入 hashManager
      if (contentHash != baseHash) {
        // New create supersedes delete intent; clear pending to prevent stale Ack from removing new hash
        // 新建操作覆盖删除意图，清除 pending 防止晚到的 Ack 错误删除新文件 hash
        plugin.pendingNoteDeleteAcks.delete(file.path)
        plugin.pendingNoteModifies.set(file.path, contentHash)
        plugin.localStorageManager.savePending('pendingNoteModifies', plugin.pendingNoteModifies)
      }
      if (!await plugin.concurrencyLimiter.waitForSlot(file.path)) return
      void plugin.websocket.SendMessage("NoteModify", data)
      dump(`Note modify send`, data.path, data.contentHash, data.mtime, data.pathHash)
    } finally {
      plugin.removeIgnoredFile(file.path)
    }
  }, { maxRetries: 5, retryInterval: 50 });
}

/**
 * Handle note delete events.
 * 笔记删除事件处理。
 * @param file Abstract file from vault event / Vault 事件传入的抽象文件
 * @param plugin Plugin instance / 插件实例
 * @param eventEnter Whether triggered from a vault event listener / 是否由 Vault 事件监听器触发
 */
export const noteDelete = async function (file: TAbstractFile, plugin: FastSync, eventEnter: boolean = false) {
  if (plugin.settings.syncEnabled == false || plugin.settings.readonlySyncEnabled) return
  if (!(file instanceof TFile)) return
  if (!file.path.endsWith(".md")) return
  if (eventEnter && plugin.isIgnoredFile(file.path)) return
  if (isPathExcluded(file.path, plugin)) return

  // Intercept echoed deletions triggered by inbound sync
  // 新增：删除拦截
  if (plugin.lastSyncPathDeleted.has(file.path)) {
    dump(`Note delete intercepted: ${file.path}`)
    return
  }

  await plugin.lockManager.withLock(file.path, async () => {
    // Clean up any pending note modify record and stale empty-note confirmed-absent mark
    // 清理可能存在的待确认上传记录与滞留的空白探测标记
    clearEmptyNoteConfirmedAbsent(plugin, file.path)
    plugin.pendingNoteModifies.delete(file.path)
    plugin.localStorageManager.savePending('pendingNoteModifies', plugin.pendingNoteModifies)
    plugin.addIgnoredFile(file.path)
    try {
      const data = {
        vault: plugin.settings.vault,
        path: file.path,
        pathHash: hashContent(file.path),
      }
      if (!await plugin.concurrencyLimiter.waitForSlot(file.path)) return
      void plugin.websocket.SendMessage("NoteDelete", data, undefined, () => {
        // Add to pending set only after message is actually buffered; remove hash only on NoteDeleteAck
        // 消息真正写入 TCP 缓冲区后加入 pending set，等待 NoteDeleteAck 再删 hash
        plugin.pendingNoteDeleteAcks.add(file.path)
      })

      dump(`Note delete send`, file.path)
    } finally {
      plugin.removeIgnoredFile(file.path)
    }
  }, { maxRetries: 3, retryInterval: 50 });
}

/**
 * Send note delete message by path string (for scenarios where TFile object is unavailable, e.g., old path after rename).
 * 按路径字符串发送笔记删除消息（用于无法获取 TFile 对象的场景，如 rename 后旧路径已不存在）。
 * @param filePath Note path to delete / 要删除的笔记路径
 * @param plugin Plugin instance / 插件实例
 */
export const noteDeleteByPath = async function (filePath: string, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false || plugin.settings.readonlySyncEnabled) return
  if (!filePath.endsWith(".md")) return
  if (isPathExcluded(filePath, plugin)) return
  if (plugin.lastSyncPathDeleted.has(filePath)) return

  await plugin.lockManager.withLock(filePath, async () => {
    // Clean up any pending note modify record and stale empty-note confirmed-absent mark
    // 清理可能存在的待确认上传记录与滞留的空白探测标记
    clearEmptyNoteConfirmedAbsent(plugin, filePath)
    plugin.pendingNoteModifies.delete(filePath)
    plugin.localStorageManager.savePending('pendingNoteModifies', plugin.pendingNoteModifies)
    plugin.addIgnoredFile(filePath)
    try {
      if (!await plugin.concurrencyLimiter.waitForSlot(filePath)) return
      void plugin.websocket.SendMessage("NoteDelete", {
        vault: plugin.settings.vault,
        path: filePath,
        pathHash: hashContent(filePath),
      }, undefined, () => {
        // Add to pending set only after message is actually buffered; remove hash only on NoteDeleteAck
        // 消息真正写入 TCP 缓冲区后加入 pending set，等待 NoteDeleteAck 再删 hash
        plugin.pendingNoteDeleteAcks.add(filePath)
      })
      dump(`Note delete by path send`, filePath)
    } finally {
      plugin.removeIgnoredFile(filePath)
    }
  }, { maxRetries: 3, retryInterval: 50 });
}

/**
 * Handle note rename events.
 * 笔记重命名事件处理。
 * @param file Renamed file with its new path / 重命名后的文件对象（含新路径）
 * @param oldfile Previous note path before rename / 重命名前的旧笔记路径
 * @param plugin Plugin instance / 插件实例
 * @param eventEnter Whether triggered from a vault event listener / 是否由 Vault 事件监听器触发
 */
export const noteRename = async function (file: TAbstractFile, oldfile: string, plugin: FastSync, eventEnter: boolean = false) {
  if (plugin.settings.syncEnabled == false || plugin.settings.readonlySyncEnabled) return
  if (!(file instanceof TFile)) return
  if (!file.path.endsWith(".md")) return
  if (eventEnter && plugin.isIgnoredFile(file.path)) return
  const newExcluded = isPathExcluded(file.path, plugin)
  const oldExcluded = isPathExcluded(oldfile, plugin)

  // Cross-exclusion-boundary rename handling
  // 跨排除边界重命名处理
  if (newExcluded && !oldExcluded) {
    // Moving from normal folder to excluded folder: delete old path on server
    // 从正常文件夹移至排除文件夹：删除服务端旧路径
    void noteDeleteByPath(oldfile, plugin)
    return
  }
  if (!newExcluded && oldExcluded) {
    // Moving from excluded folder to normal folder: create new note on server
    // 从排除文件夹移至正常文件夹：在服务端创建新笔记
    void noteModify(file, plugin, true)
    return
  }
  if (newExcluded && oldExcluded) {
    // Both paths excluded: do nothing
    // 两个路径均被排除：不处理
    return
  }

  // Intercept echoed renames triggered by inbound sync
  // 新增：重命名拦截
  if (plugin.lastSyncPathRenamed.has(file.path)) {
    dump(`Note rename intercepted: ${file.path}`)
    return
  }

  // Rename involves two paths; lock the new path while the caller or atomicity guards the old path
  // 重命名涉及两个路径，我们锁定新路径，旧路径由调用方或原子性保证
  await plugin.lockManager.withLock(file.path, async () => {
    clearEmptyNoteConfirmedAbsent(plugin, oldfile)
    clearEmptyNoteConfirmedAbsent(plugin, file.path)
    plugin.addIgnoredFile(file.path)
    try {
      const { mtime, size } = file.stat
      let contentHash = plugin.fileHashManager.getPathHash(oldfile)
      // The base hash is that of the last synced content; with unsynced local changes it must not be paired
      // with the current mtime and size
      // 基准哈希是上次同步的内容；本地若有未同步的修改，就不能和现在的时间、大小配对
      let isCurrent = contentHash != null && plugin.fileHashManager.getValidHash(oldfile, mtime, size) === contentHash
      if (contentHash == null) {
        const content: string = await plugin.app.vault.read(file)
        contentHash = await hashContentAsync(content)
        isCurrent = true
      }

      const data = {
        vault: plugin.settings.vault,
        path: file.path,
        pathHash: hashContent(file.path),
        oldPath: oldfile,
        oldPathHash: hashContent(oldfile),
      }

      // Store rename info in Map (keyed by newPath), update hashManager only after server NoteRenameAck matches by path
      // 将重命名信息存入 Map（key 为 newPath），等待服务端 NoteRenameAck 按 path 精确匹配后再更新 hashManager
      plugin.pendingNoteRenames.set(file.path, { oldPath: oldfile, newPath: file.path, contentHash, mtime: isCurrent ? mtime : 0, size: isCurrent ? size : 0 })
      if (!await plugin.concurrencyLimiter.waitForSlot(file.path, true)) return
      void plugin.websocket.SendMessage("NoteRename", data)
      dump(`Note rename send`, data.path, data.pathHash)
    } finally {
      plugin.removeIgnoredFile(file.path)
    }
  }, { maxRetries: 5, retryInterval: 50 });
}

/**
 * Handle inbound note modify notifications from the server.
 * 接收服务端笔记修改通知。
 * @param data Note modify payload from server / 服务端笔记修改消息载荷
 * @param plugin Plugin instance / 插件实例
 */
export const receiveNoteSyncModify = async function (data: ReceiveMessage, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return
  if (isPathExcluded(data.path, plugin)) {
    plugin.recordSyncCompleted('note', data.pageIndex)
    return
  }
  dump(`Receive note modify:`, data.path, data.contentHash, data.mtime, data.pathHash)

  const normalizedPath = normalizePath(data.path)
  // #205: this NoteSyncModify may be the verdict of an empty-note probe (server has the note);
  // clear the in-flight probe mark
  // #205：NoteSyncModify 可能是空白笔记探测的结论（服务端已有该笔记），清除在途探测标记
  consumeEmptyNoteProbe(plugin, data.path)

  try {
    await plugin.lockManager.withLock(normalizedPath, async () => {
      const file = plugin.app.vault.getFileByPath(normalizedPath)
      plugin.addIgnoredFile(normalizedPath)
      try {
        if (file) {
          // Fail-safe: before overwriting, check for unsynced local edits so a server push
          // doesn't blindly clobber changes the user just made
          // Fail-safe：写盘前检查本地是否有未推送的编辑，避免服务端推送盲覆盖用户刚做的改动
          const hasPendingLocalEdit = plugin.pendingNoteModifies.has(data.path)
          let localContentHash: string | null = null
          let hasDivergedSinceLastSync = false
          if (!hasPendingLocalEdit) {
            const knownSyncMtime = plugin.lastSyncMtime.get(data.path)
            const localMtimeIsNewer = knownSyncMtime !== undefined && file.stat.mtime > knownSyncMtime
            if (localMtimeIsNewer) {
              // mtime is newer than what we last synced; confirm with content hash whether
              // local content actually diverged from the known baseline
              // mtime 已比上次同步记录的新，进一步用内容哈希确认本地内容是否真的偏离了已知基准
              const knownBaseHash = plugin.fileHashManager.getPathHash(normalizedPath)
              localContentHash = plugin.fileHashManager.getValidHash(normalizedPath, file.stat.mtime, file.stat.size)
              if (localContentHash === null) {
                const localContent = await plugin.app.vault.read(file)
                localContentHash = await hashContentAsync(localContent)
              }
              hasDivergedSinceLastSync = localContentHash !== knownBaseHash
            }
          }

          if (hasPendingLocalEdit || hasDivergedSinceLastSync || plugin.syncState.conflictedPaths.has(normalizedPath)) {
            // Only resolve local and remote hashes inside the conflict guard, preferring cache to avoid
            // extra disk reads on normal non-conflicting overwrites
            // 仅在命中冲突保护分支时按需计算本地与远端内容哈希，优先复用缓存以避免正常覆盖的额外读盘开销
            if (localContentHash === null) {
              localContentHash = plugin.fileHashManager.getValidHash(normalizedPath, file.stat.mtime, file.stat.size)
              if (localContentHash === null) {
                const localContent = await plugin.app.vault.read(file)
                localContentHash = await hashContentAsync(localContent)
              }
            }
            const remoteContentHash = data.contentHash || await hashContentAsync(data.content)
            const contentsMatch = localContentHash === remoteContentHash
            const baseHashNow = plugin.fileHashManager.getPathHash(normalizedPath)

            // A replay of the unchanged server baseline is not a two-sided edit: keep local changes pending
            // 服务端仅回放未变更的旧基线时不构成双端并发修改：保留本地修改并记录为待推送
            if (!contentsMatch && baseHashNow !== null && remoteContentHash === baseHashNow) {
              plugin.pendingNoteModifies.set(normalizedPath, localContentHash)
              plugin.localStorageManager.savePending('pendingNoteModifies', plugin.pendingNoteModifies)
              return
            }

            if (!contentsMatch) {
              dump(`[FastSync] Skip overwrite, local unsynced edit detected: ${normalizedPath}`)

              // If local unsynced edit exists or path is in conflict state, write/update the server's latest content into xxx.remote.md
              // 如果存在未同步的本地修改或已在冲突列表中，将服务端最新推送的内容写入/更新到远端备份文件 xxx.remote.md
              await safeWriteConflictBackups(
                plugin,
                normalizedPath,
                {
                  remoteContent: data.content || "",
                  createBaseIfMissing: () => plugin.app.vault.read(file),
                },
                `[FastSync] Failed to update remote backup file: ${normalizedPath}`,
              );

              // Keep path in the conflict list and refresh the status bar
              // 保持在冲突列表中并刷新状态栏
              markConflictPath(plugin, normalizedPath);

              SyncLogManager.getInstance().addLog('receive', 'NoteModifyConflict', `本地存在未同步的改动，跳过服务端覆盖，等待下一轮同步处理冲突: ${normalizedPath}`, 'cancelled', data.path)
              return
            }

            // Auto-resolve conflict and remove backups when remote content converges identically with local content
            // 双端内容已完全一致且路径仍在冲突列表时，自动解除冲突并清理备份
            if (plugin.syncState.conflictedPaths.has(normalizedPath)) {
              clearConflictPath(plugin, normalizedPath)
              void clearConflictBackupsForPath(plugin, normalizedPath).catch((err) =>
                dumpError(`[FastSync] Failed to clear converged conflict backups: ${normalizedPath}`, err),
              )
              dump(`[FastSync] Auto-resolved conflict on identical remote content: ${normalizedPath}`)
            }
          }

          await plugin.app.vault.modify(file, data.content, { ...(data.ctime > 0 && { ctime: data.ctime }), ...(data.mtime > 0 && { mtime: data.mtime }) })
        } else {
          const folder = normalizedPath.split("/").slice(0, -1).join("/")
          if (folder != "") {
            const dirExists = plugin.app.vault.getFolderByPath(folder)
            if (dirExists == null) {
              try {
                await plugin.app.vault.createFolder(folder)
              } catch (e) {
                // In concurrent race only one call succeeds; ignore "already exists" error
                // 并发竞争时只有一个调用成功，另一方忽略"已存在"错误
                if (!plugin.app.vault.getFolderByPath(folder)) throw e
              }
            }
          }
          await plugin.app.vault.create(normalizedPath, data.content, { ...(data.ctime > 0 && { ctime: data.ctime }), ...(data.mtime > 0 && { mtime: data.mtime }) })
        }
        if (data.lastTime && data.lastTime > Number(plugin.localStorageManager.getMetadata("lastNoteSyncTime"))) {
          plugin.localStorageManager.setMetadata("lastNoteSyncTime", data.lastTime)
        }

        // Server pushed a note update; update hash table using the content hash and trust server mtime
        // 服务端推送笔记更新，更新哈希表（使用内容哈希），并信任服务端返回的 mtime 与本地文件大小
        const updatedFile = plugin.app.vault.getFileByPath(normalizedPath);
        plugin.fileHashManager.setFileHash(data.path, data.contentHash, data.mtime, updatedFile?.stat.size || 0)
        // Record synced mtime for local event echo interception
        // 记录同步后的 mtime 用于拦截
        plugin.lastSyncMtime.set(data.path, data.mtime)
        // Server version overrides local; clear pending to avoid incremental filter bypass loop
        // 服务端版本已覆盖本地，清理 pending 避免增量过滤器旁路导致该笔记无限重传
        plugin.pendingNoteModifies.delete(data.path)
        plugin.localStorageManager.savePending('pendingNoteModifies', plugin.pendingNoteModifies)
        // Server push means path was created/updated; clear any stale deleteAck pending and confirmed-absent mark
        // 服务端推送新内容说明该路径已被创建/更新，清理可能残留的 deleteAck pending 与空笔记缺失标记
        clearEmptyNoteConfirmedAbsent(plugin, normalizedPath)
        plugin.pendingNoteDeleteAcks.delete(data.path)
      } finally {
        window.setTimeout(() => {
          plugin.removeIgnoredFile(normalizedPath)
        }, 500);
      }
    }, { maxRetries: 5, retryInterval: 100 });
  } catch (e) {
    dumpError(`[FastSync] Failed to receiveNoteSyncModify: ${normalizedPath}`, e);
    if (!checkAndNotifyCaseConflict(e, data.path, plugin, 'NoteModify')) {
      const message = e instanceof Error ? e.message : String(e);
      SyncLogManager.getInstance().addLog('receive', 'NoteModify', message, 'error', data.path);
      notifySyncFailureOnce(plugin, data.path, message);
    }
    plugin.noteSyncTasks.failed++
  } finally {
    plugin.recordSyncCompleted('note', data.pageIndex)
  }
}

/**
 * Handle inbound server requests asking the client to upload a note.
 * 接收服务端请求上传笔记。
 * @param data Note upload request payload / 服务端请求上传笔记的消息载荷
 * @param plugin Plugin instance / 插件实例
 */
export const receiveNoteUpload = async function (data: ReceivePathMessage, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return
  if (plugin.settings.readonlySyncEnabled) {
    dump(`Read-only mode: Intercepted note upload request for ${data.path}`)
    plugin.recordSyncCompleted('note', data.pageIndex)
    return
  }
  if (isPathExcluded(data.path, plugin)) {
    plugin.recordSyncCompleted('note', data.pageIndex)
    return
  }
  dump(`Receive note need push:`, data.path)
  if (!data.path.endsWith(".md")) {
    plugin.recordSyncCompleted('note', data.pageIndex)
    return
  }
  const file = plugin.app.vault.getFileByPath(normalizePath(data.path))
  if (!file) {
    plugin.recordSyncCompleted('note', data.pageIndex)
    return
  }

  // Unresolved conflict: do not answer the server's upload request, so the stale copy never overwrites the server (#276)
  // 冲突未解决：不响应服务端的上传请求，避免旧稿覆盖服务端（#276）
  if (plugin.syncState.conflictedPaths.has(file.path)) {
    SyncLogManager.getInstance().addLog('send', 'NoteModifyConflict', `冲突未解决，暂停上传: ${file.path}`, 'cancelled', data.path)
    plugin.recordSyncCompleted('note', data.pageIndex)
    return
  }

  // NeedPush-driven upload/ack round trip: the Ack (receiveNoteModifyAck) carries no pageIndex;
  // record the owning page by path here so the Ack can look it up on arrival (see sync_state.ts
  // pendingNotePushPageIndex comment)
  // NeedPush 驱动的上传-回执往返：Ack（receiveNoteModifyAck）本身不带 pageIndex，
  // 在此按 path 记下所属页，供 Ack 到达时查表归账（见 sync_state.ts pendingNotePushPageIndex 注释）
  if (data.pageIndex !== undefined) {
    plugin.syncState.pendingNotePushPageIndex.set(file.path, data.pageIndex)
  }

  plugin.addIgnoredFile(file.path)

  const baseHash = plugin.fileHashManager.getPathHash(file.path)
  // Try to get from cache
  // 尝试从缓存获取
  let contentHash = plugin.fileHashManager.getValidHash(file.path, file.stat.mtime, file.stat.size);
  const content = await plugin.app.vault.read(file);
  if (contentHash === null) contentHash = await hashContentAsync(content);

  // #205: empty + never synced + not conflicted -> do not answer the NeedPush upload, probe the
  // server first; the page item is counted complete right away, and the probe verdict
  // (Modify/Delete) arrives as a non-paginated item, never blocking the page flow
  // #205：空白 + 从未同步 + 非冲突 → 不响应 NeedPush 上传，先探测服务端是否已有该笔记；
  // 该页条目立即记为完成，探测结论（Modify/Delete）作为非分页项到达，不阻塞翻页
  if (probeEmptyNoteInsteadOfUpload(plugin, file.path, content, baseHash)) {
    plugin.removeIgnoredFile(file.path);
    // The probe verdict carries no pageIndex and no NoteModifyAck will follow; drop the page
    // mapping just recorded so the later keep-branch re-upload's Ack cannot double-count this page
    // 探测结论不带 pageIndex，也不会回 NoteModifyAck；清掉刚登记的页归属，避免之后保留
    // 重传的 Ack 把同一页重复归账
    plugin.syncState.pendingNotePushPageIndex.delete(file.path);
    plugin.recordSyncCompleted('note', data.pageIndex);
    return
  }

  if (content.length === 0) {
    dump(`Empty note upload: ${data.path}`);
  }

  const sendData = {
    vault: plugin.settings.vault,
    ctime: getSafeCtime(file.stat),
    mtime: file.stat.mtime,
    path: file.path,
    pathHash: hashContent(file.path),
    content: content,
    contentHash: contentHash,
    // Always pass baseHash info; set baseHashMissing if unavailable
    // 始终传递 baseHash 信息，如果不可用则标记 baseHashMissing
    ...(baseHash !== null ? { baseHash } : { baseHashMissing: true }),
  }
  // Store hash in pending map; hashManager is written only after NoteModifyAck arrives.
  // Overwrites any stale pending entry left by a previously interrupted noteModify.
  // 将 hash 写入 pending map，等待 NoteModifyAck 确认后再写 hashManager
  // 若此路径已有旧 pending（来自中断的 noteModify），覆盖为最新 hash
  plugin.pendingNoteModifies.set(file.path, contentHash)
  plugin.localStorageManager.savePending('pendingNoteModifies', plugin.pendingNoteModifies)
  if (!await plugin.concurrencyLimiter.waitForSlot(file.path)) {
    plugin.removeIgnoredFile(file.path)
    return
  }
  void plugin.websocket.SendMessage("NoteModify", sendData, undefined, () => {
    plugin.removeIgnoredFile(file.path)
  }, (data as ReceivePathMessage & { context?: string }).context)
  dump(`Note modify send`, sendData.path, sendData.contentHash, sendData.mtime, sendData.pathHash)
}

/**
 * Handle inbound note metadata (mtime) update notifications from the server.
 * 接收服务端笔记元数据(mtime)更新通知。
 * @param data Note mtime update payload / 服务端笔记 mtime 更新消息载荷
 * @param plugin Plugin instance / 插件实例
 */
export const receiveNoteSyncMtime = async function (data: ReceiveMtimeMessage, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return
  const pushPageIndex = plugin.syncState.pendingNotePushPageIndex.get(data.path);
  const completionPageIndex = pushPageIndex ?? data.pageIndex;
  plugin.syncState.pendingNotePushPageIndex.delete(data.path);
  plugin.concurrencyLimiter.releaseSlot(data.path);
  if (isPathExcluded(data.path, plugin)) {
    plugin.recordSyncCompleted('note', completionPageIndex)
    return
  }
  dump(`Receive note sync mtime:`, data.path, data.mtime)

  const normalizedPath = normalizePath(data.path)

  try {
    await plugin.lockManager.withLock(normalizedPath, async () => {
      const file = plugin.app.vault.getFileByPath(normalizedPath)
      if (file) {
        const content: string = await plugin.app.vault.read(file)
        plugin.addIgnoredFile(normalizedPath)
        try {
          await plugin.app.vault.modify(file, content, { ...(data.ctime > 0 && { ctime: data.ctime }), ...(data.mtime > 0 && { mtime: data.mtime }) })
          // Record synced mtime
          // 记录 mtime
          plugin.lastSyncMtime.set(data.path, data.mtime)
          // Server UpdateMtime means content hash matches what client sent; commit pending hash to hashManager
          // 服务端走 UpdateMtime 说明内容 hash 与客户端发送的一致，提交 pending hash 到 hashManager
          const pendingHash = plugin.pendingNoteModifies.get(data.path)
          if (pendingHash !== undefined) {
            const isCurrent = await hashContentAsync(content) === pendingHash
            plugin.fileHashManager.setFileHash(data.path, pendingHash, isCurrent ? data.mtime : 0, isCurrent ? file.stat.size : 0)
            plugin.pendingNoteModifies.delete(data.path)
            plugin.localStorageManager.savePending('pendingNoteModifies', plugin.pendingNoteModifies)
          }
          // Update last sync timestamp
          // 更新同步时间
          if (data.lastTime && data.lastTime > Number(plugin.localStorageManager.getMetadata("lastNoteSyncTime"))) {
            plugin.localStorageManager.setMetadata("lastNoteSyncTime", data.lastTime)
          }
        } finally {
          plugin.removeIgnoredFile(normalizedPath)
        }
      }
    }, { maxRetries: 5, retryInterval: 100 });
  } catch (e) {
    dumpError(`[FastSync] Failed to receiveNoteSyncMtime: ${normalizedPath}`, e);
    if (!checkAndNotifyCaseConflict(e, data.path, plugin, 'NoteMtime')) {
      const message = e instanceof Error ? e.message : String(e);
      SyncLogManager.getInstance().addLog('receive', 'NoteMtime', message, 'error', data.path);
      notifySyncFailureOnce(plugin, data.path, message);
    }
    plugin.noteSyncTasks.failed++
  } finally {
    plugin.recordSyncCompleted('note', completionPageIndex)
  }
}

/**
 * Handle inbound note delete notifications from the server.
 * 接收服务端笔记删除通知。
 * @param data Note delete payload from server / 服务端笔记删除消息载荷
 * @param plugin Plugin instance / 插件实例
 */
export const receiveNoteSyncDelete = async function (data: ReceiveMessage, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return
  if (isPathExcluded(data.path, plugin)) {
    plugin.recordSyncCompleted('note', data.pageIndex)
    return
  }
  dump(`Receive note delete:`, data.path, data.mtime, data.pathHash)
  const normalizedPath = normalizePath(data.path)
  let keptLocal: TFile | null = null
  // #205: this NoteSyncDelete may be the verdict of an empty-note probe (server doesn't have
  // the note). Take the in-flight mark first and record "confirmed absent" so the keep-branch
  // re-upload below uploads the empty file directly without probing again
  // #205：NoteSyncDelete 可能是空白笔记探测的结论（服务端没有该笔记）。先取走在途标记，
  // 并记下“已确认服务端没有该笔记”，供下面的保留分支重传时跳过探测直接上传空文件
  const wasEmptyNoteProbing = isEmptyNoteProbePending(plugin, normalizedPath)
  if (wasEmptyNoteProbing) {
    consumeEmptyNoteProbe(plugin, normalizedPath)
    markEmptyNoteConfirmedAbsent(plugin, normalizedPath)
  }

  try {
    await plugin.lockManager.withLock(normalizedPath, async () => {
      const file = plugin.app.vault.getFileByPath(normalizedPath)
      if (file instanceof TFile) {
        if (blockAliasedRemoteMutation(plugin, file, data.path, "NoteDelete")) return
        if (!plugin.settings.readonlySyncEnabled) {
          // #205: an in-flight probe means this local empty file was never synced; the server's
          // NoteSyncDelete is the probe verdict, not a delete of a synced note. Keep the local
          // file and re-submit it outside the lock (the verdict lets the upload through).
          // #205：探测在途意味着本地空白文件从未同步过，服务端回 NoteSyncDelete 是探测结论
          // 而不是对已同步笔记的删除；保留本地文件并在锁外重新提交（探测结论已放行上传）
          if (wasEmptyNoteProbing) {
            SyncLogManager.getInstance().addLog('receive', 'NoteDeleteConflict', `本地存在未同步的改动，保留本地并重新上传: ${normalizedPath}`, 'cancelled', data.path)
            keptLocal = file
            return
          }
          const decision = await decideRemoteDeleteAction({
            plugin,
            normalizedPath,
            hasPendingEdit: plugin.pendingNoteModifies.has(normalizedPath),
            computeLocalHash: async () =>
              plugin.fileHashManager.getValidHash(normalizedPath, file.stat.mtime, file.stat.size)
                ?? await hashContentAsync(await plugin.app.vault.read(file)),
          })
          if (decision === "keep-only") {
            SyncLogManager.getInstance().addLog('receive', 'NoteDeleteConflict', `本地文件尚未同步且已重新上传，等待服务端确认，保留本地: ${normalizedPath}`, 'cancelled', data.path)
            return
          }
          if (decision === "keep-and-reupload") {
            SyncLogManager.getInstance().addLog('receive', 'NoteDeleteConflict', `本地存在未同步的改动，保留本地并重新上传: ${normalizedPath}`, 'cancelled', data.path)
            keptLocal = file
            return
          }
        }
        plugin.addIgnoredFile(normalizedPath)
        // Record pending delete path to intercept echoed local delete events
        // 记录待删除路径，用于拦截本地删除事件
        plugin.lastSyncPathDeleted.add(normalizedPath)
        try {
          await plugin.app.fileManager.trashFile(file)
          // Server pushed delete; remove path from hash table
          // 服务端推送删除，从哈希表中移除
          plugin.fileHashManager.removeFileHash(normalizedPath)
          plugin.lastSyncMtime.delete(normalizedPath)
          // Clean up pending to prevent memory leak for deleted path
          // 清理 pending，避免已删除路径的 pending 条目泄漏
          plugin.pendingNoteModifies.delete(normalizedPath)
          plugin.localStorageManager.savePending('pendingNoteModifies', plugin.pendingNoteModifies)
          // Update last sync timestamp
          // 更新同步时间
          if (data.lastTime && data.lastTime > Number(plugin.localStorageManager.getMetadata("lastNoteSyncTime"))) {
            plugin.localStorageManager.setMetadata("lastNoteSyncTime", data.lastTime)
          }
        } finally {
          // Delay 500ms before clearing interception sets to ensure local events are drained
          // 延时 500ms 清理拦截集合，确保本地事件已被处理
          window.setTimeout(() => {
            plugin.removeIgnoredFile(normalizedPath)
            plugin.lastSyncPathDeleted.delete(normalizedPath)
          }, 500);
        }
      }
    }, { maxRetries: 5, retryInterval: 100 });
  } catch (e) {
    dumpError(`[FastSync] Failed to receiveNoteSyncDelete: ${normalizedPath}`, e);
    const message = e instanceof Error ? e.message : String(e);
    SyncLogManager.getInstance().addLog('receive', 'NoteDelete', message, 'error', data.path);
    notifySyncFailureOnce(plugin, data.path, message);
    plugin.noteSyncTasks.failed++
  } finally {
    plugin.recordSyncCompleted('note', data.pageIndex)
  }
  if (keptLocal) void noteModify(keptLocal, plugin)
}

/**
 * Handle inbound note sync end notification.
 * 接收笔记同步结束通知。
 * @param data Raw note sync end payload / 原始笔记同步结束消息载荷
 * @param plugin Plugin instance / 插件实例
 */
export const receiveNoteSyncEnd = async function (data: unknown, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return
  dump(`Receive note end:`, data)

  const syncData = data as SyncEndData
  // Update task stats for progress bar
  // 更新任务统计信息，用于进度条计算
  plugin.noteSyncTasks.needUpload = syncData.needUploadCount || 0
  plugin.noteSyncTasks.needModify = syncData.needModifyCount || 0
  plugin.noteSyncTasks.needSyncMtime = syncData.needSyncMtimeCount || 0
  plugin.noteSyncTasks.needDelete = syncData.needDeleteCount || 0

  // Unconditionally update lastNoteSyncTime to cover all async server-side ops after this sync round (e.g., SyncResourceFID)
  // 无条件更新 lastNoteSyncTime，确保包含服务端本轮同步后的所有异步操作（如 SyncResourceFID）
  plugin.localStorageManager.setMetadata("lastNoteSyncTime", syncData.lastTime)
  plugin.syncTypeCompleteCount++
}

/**
 * Handle inbound note rename notifications from the server.
 * 接收服务端笔记重命名通知。
 * @param data Note rename payload from server / 服务端笔记重命名消息载荷
 * @param plugin Plugin instance / 插件实例
 */
export const receiveNoteSyncRename = async function (data: { path: string, oldPath: string, contentHash: string, mtime?: number, ctime?: number, lastTime?: number, pathHash?: string, pageIndex?: number }, plugin: FastSync) {
  if (plugin.settings.syncEnabled == false) return
  if (isPathExcluded(data.path, plugin) || isPathExcluded(data.oldPath, plugin)) {
    plugin.recordSyncCompleted('note', data.pageIndex)
    return
  }

  dump(`Receive note rename:`, data.oldPath, "->", data.path)

  const normalizedOldPath = normalizePath(data.oldPath)
  const normalizedNewPath = normalizePath(data.path)

  try {
    // Lock the new path so it is not claimed concurrently; the old path is being moved out
    // 对于重命名，我们需要确保新路径不被占用。旧路径通常正在被移动，所以锁定新路径。
    await plugin.lockManager.withLock(normalizedNewPath, async () => {
      const file = plugin.app.vault.getFileByPath(normalizedOldPath)
      if (file instanceof TFile) {
        if (blockAliasedRemoteMutation(plugin, file, data.oldPath, "NoteRename")) return
        if (blockAliasedRemoteMutation(plugin, plugin.app.vault.getFileByPath(normalizedNewPath), data.path, "NoteRename")) return
        plugin.addIgnoredFile(normalizedNewPath)
        plugin.addIgnoredFile(normalizedOldPath)

        // Record new path to intercept echoed local rename events
        // 记录重命名后的新路径，用于拦截本地事件
        plugin.lastSyncPathRenamed.add(normalizedNewPath)

        try {
          // If a file already exists at the destination path, trash it first
          // 如果目标路径已存在文件，先尝试删除
          const targetFile = plugin.app.vault.getFileByPath(normalizedNewPath)
          if (targetFile && targetFile !== file) {
            await plugin.app.fileManager.trashFile(targetFile)
          }

          await plugin.app.vault.rename(file, normalizedNewPath)

          // The local content may differ from the server's; pair the server's hash with the file only if it matches
          // 本地内容可能与服务端不同，相同时才能把服务端的哈希和本地文件配对
          let isCurrent = false
          // Update file timestamps metadata
          // 更新元数据
          if (data.mtime) {
            const renamedFile = plugin.app.vault.getFileByPath(normalizedNewPath)
            if (renamedFile instanceof TFile) {
              const content = await plugin.app.vault.read(renamedFile)
              isCurrent = await hashContentAsync(content) === data.contentHash
              const options: { ctime?: number; mtime?: number } = {};
              if (data.ctime && data.ctime > 0) options.ctime = data.ctime;
              if (data.mtime && data.mtime > 0) options.mtime = data.mtime;
              await plugin.app.vault.modify(renamedFile, content, options);
            }
          }

          // Update hash table: remove old path and record new path
          // 更新哈希表：移除旧路径，添加新路径
          plugin.fileHashManager.removeFileHash(data.oldPath)
          const renamedFile = plugin.app.vault.getFileByPath(normalizedNewPath)
          plugin.fileHashManager.setFileHash(data.path, data.contentHash, isCurrent && data.mtime ? data.mtime : 0, isCurrent && renamedFile instanceof TFile ? renamedFile.stat.size : 0)

          // Update last sync timestamp
          // 更新同步时间
          if (data.lastTime && data.lastTime > Number(plugin.localStorageManager.getMetadata("lastNoteSyncTime"))) {
            plugin.localStorageManager.setMetadata("lastNoteSyncTime", data.lastTime)
          }
        } finally {
          window.setTimeout(() => {
            plugin.removeIgnoredFile(normalizedNewPath)
            plugin.removeIgnoredFile(normalizedOldPath)
            plugin.lastSyncPathRenamed.delete(normalizedNewPath)
          }, 500);
        }
      } else {
        // Old file not found locally
        // 找不到旧文件...
        const targetFile = plugin.app.vault.getFileByPath(normalizedNewPath)
        if (targetFile instanceof TFile) {
          const content = await plugin.app.vault.read(targetFile)
          const localContentHash = await hashContentAsync(content)
          if (localContentHash === data.contentHash) {
            dump(`Target file already exists and matches hash, skipping rename: ${data.path}`)
            plugin.fileHashManager.setFileHash(data.path, data.contentHash)
            return
          }
        }

        dump(`Local file not found for rename, requesting RePush: ${data.oldPath} -> ${data.path}`)
        const rePushData = {
          vault: plugin.settings.vault,
          path: data.path,
          pathHash: data.pathHash,
        }
        void plugin.websocket.SendMessage("NoteRePush", rePushData)
        // A local file, if any, has different content: do not pair it
        // 本地若有文件，其内容与该哈希不同，不能配对
        plugin.fileHashManager.setFileHash(data.path, data.contentHash)
      }
    }, { maxRetries: 10, retryInterval: 100 });
  } catch (e) {
    dumpError(`[FastSync] Failed to receiveNoteSyncRename: ${normalizedOldPath} -> ${normalizedNewPath}`, e);
    if (!checkAndNotifyCaseConflict(e, data.path, plugin, 'NoteRename')) {
      const message = e instanceof Error ? e.message : String(e);
      SyncLogManager.getInstance().addLog('receive', 'NoteRename', message, 'error', data.path);
      notifySyncFailureOnce(plugin, data.path, message);
    }
    plugin.noteSyncTasks.failed++
  } finally {
    plugin.recordSyncCompleted('note', data.pageIndex)
  }
}

/**
 * Receive NoteModifyAck, move pending hash to formal hashManager and update lastNoteSyncTime.
 * 收到 NoteModifyAck，将 pending hash 转移到正式 hashManager 并更新 lastNoteSyncTime。
 * @param data NoteModifyAck payload / NoteModifyAck 消息载荷
 * @param plugin Plugin instance / 插件实例
 */
export const receiveNoteModifyAck = function (data: { lastTime?: number; path?: string }, plugin: FastSync) {
  // Server confirmed note write success, move pending hash to formal hashManager
  // 服务端确认笔记写入成功，将 pending hash 转移到正式 hashManager
  if (data.path) {
    const contentHash = plugin.pendingNoteModifies.get(data.path)
    if (contentHash !== undefined) {
      // Read local file stats to store alongside the confirmed hash in cache
      // 尝试获取本地文件信息以存入缓存
      const file = plugin.app.vault.getFileByPath(normalizePath(data.path))
      plugin.fileHashManager.setFileHash(data.path, contentHash, file?.stat.mtime || 0, file?.stat.size || 0)
      plugin.pendingNoteModifies.delete(data.path)
      plugin.localStorageManager.savePending('pendingNoteModifies', plugin.pendingNoteModifies)
    } else {
      dump(`NoteModifyAck received for non-pending path: ${data.path}`)
    }
  }
  if (data.lastTime && data.lastTime > Number(plugin.localStorageManager.getMetadata("lastNoteSyncTime"))) {
    plugin.localStorageManager.setMetadata("lastNoteSyncTime", data.lastTime)
  }
  if (data.path) {
    plugin.concurrencyLimiter.releaseSlot(data.path)
  }
  // If this Ack corresponds to a server NeedPush-driven upload, look up its owning download page
  // for correct accounting (drives the ack watermark); a miss means a local user-initiated edit
  // triggered it — doesn't belong to any page, falls back to the legacy path (unchanged semantics)
  // 该 Ack 若对应服务端 NeedPush 驱动的上传，查表取回其所属下载页归账（供 ack 水位线推进）；
  // 查不到说明是本地用户自发编辑触发的 Ack，不属于任何页，走旧路径（现状语义不变）
  const pushPageIndex = data.path ? plugin.syncState.pendingNotePushPageIndex.get(data.path) : undefined;
  if (data.path) plugin.syncState.pendingNotePushPageIndex.delete(data.path)
  plugin.recordSyncCompleted('note', pushPageIndex)
}

/**
 * Receive NoteRenameAck, match pending entry precisely by data.path and update hashManager; falls back to FIFO when legacy server omits path.
 * 收到 NoteRenameAck，按 data.path 精确匹配待确认条目并更新 hashManager；老服务端不下发 path 时回退 FIFO。
 * @param data NoteRenameAck payload / NoteRenameAck 消息载荷
 * @param plugin Plugin instance / 插件实例
 */
export const receiveNoteRenameAck = function (data: { lastTime?: number; path?: string }, plugin: FastSync) {
  let pending: { oldPath: string; newPath: string; contentHash: string; mtime: number; size: number } | undefined
  if (data.path) {
    pending = plugin.pendingNoteRenames.get(data.path)
    if (pending) plugin.pendingNoteRenames.delete(data.path)
  } else {
    // Legacy server omits path, fall back to FIFO (first inserted entry in Map order)
    // 老服务端未下发 path，回退 FIFO（Map 插入顺序取首个）
    const firstKey = Array.from(plugin.pendingNoteRenames.keys())[0];
    if (firstKey !== undefined) {
      pending = plugin.pendingNoteRenames.get(firstKey)
      plugin.pendingNoteRenames.delete(firstKey)
    }
  }
  if (pending) {
    plugin.fileHashManager.removeFileHash(pending.oldPath)
    plugin.fileHashManager.setFileHash(pending.newPath, pending.contentHash, pending.mtime, pending.size)
  }
  if (data.lastTime && data.lastTime > Number(plugin.localStorageManager.getMetadata("lastNoteSyncTime"))) {
    plugin.localStorageManager.setMetadata("lastNoteSyncTime", data.lastTime)
  }
  plugin.concurrencyLimiter.releaseFifoSlot()
}

/**
 * Receive NoteDeleteAck; only remove from hashManager if path is still pending.
 * 收到 NoteDeleteAck，仅当路径仍在 pending set 中时才从 hashManager 移除。
 * @param data NoteDeleteAck payload / NoteDeleteAck 消息载荷
 * @param plugin Plugin instance / 插件实例
 */
export const receiveNoteDeleteAck = function (data: { lastTime?: number; path?: string }, plugin: FastSync) {
  if (data.path && plugin.pendingNoteDeleteAcks.has(data.path)) {
    plugin.fileHashManager.removeFileHash(data.path)
    plugin.pendingNoteDeleteAcks.delete(data.path)
  }
  // Release concurrency slot: consistent with FileDeleteAck/ConfigDeleteAck, only check data.path
  // 释放并发槽位：与 FileDeleteAck/ConfigDeleteAck 保持一致，仅检查 data.path 是否存在
  if (data.path) {
    plugin.concurrencyLimiter.releaseSlot(data.path)
  }
  if (data.lastTime && data.lastTime > Number(plugin.localStorageManager.getMetadata("lastNoteSyncTime"))) {
    plugin.localStorageManager.setMetadata("lastNoteSyncTime", data.lastTime)
  }
}
