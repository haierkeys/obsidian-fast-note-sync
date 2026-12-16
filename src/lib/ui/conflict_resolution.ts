import { normalizePath, type TFile } from "obsidian";
import type FastSync from "../../main";
import { getPluginDir, hashContent, hashContentAsync } from "../utils/helpers";
import { SyncLogManager } from "../sync/sync_log_manager";

export interface ConflictData {
  path: string;
  file: TFile;
  localContent: string;
  serverContent: string;
  baseContent: string;
  serverHash: string;
}

export type ConflictResolveOutcome = "sent" | "offline" | "locked";
export type ConflictBatchMode = "local" | "remote" | "larger" | "smaller";

interface SyncLogItem {
  path?: string;
  action?: string;
  message?: string;
}

/** Load local/remote/base content and server hash for a conflicted note. */
export async function loadConflictData(plugin: FastSync, path: string): Promise<ConflictData | null> {
  const normalizedPath = normalizePath(path);
  const file = plugin.app.vault.getFileByPath(normalizedPath);
  if (!file) return null;

  const adapter = plugin.app.vault.adapter;
  const safeName = normalizedPath.replace(/\.md$/, "").replace(/[/\\]/g, "_");
  const pathHash = hashContent(normalizedPath);
  const conflictDir = `${getPluginDir(plugin)}/conflict-notes`;
  const baseBackupPath = `${conflictDir}/${safeName}_${pathHash}.base.md`;
  const remoteBackupPath = `${conflictDir}/${safeName}_${pathHash}.remote.md`;
  const metaBackupPath = `${conflictDir}/${safeName}_${pathHash}.meta.json`;

  let baseContent = "";
  let serverContent = "";
  let serverHash = "";
  if (await adapter.exists(baseBackupPath)) {
    baseContent = await adapter.read(baseBackupPath);
  }
  if (await adapter.exists(remoteBackupPath)) {
    serverContent = await adapter.read(remoteBackupPath);
  }
  if (await adapter.exists(metaBackupPath)) {
    try {
      const metaRaw = await adapter.read(metaBackupPath);
      const meta = JSON.parse(metaRaw) as Record<string, unknown>;
      if (typeof meta.serverHash === "string") {
        serverHash = meta.serverHash;
      } else if (typeof meta.serverHash === "number") {
        serverHash = String(meta.serverHash);
      }
    } catch {
      // Ignore corrupt meta JSON and fall back to SyncLogManager
    }
  }

  const localContent = await plugin.app.vault.read(file);

  const logs = SyncLogManager.getInstance().getLogs();
  const targetLog = (logs as SyncLogItem[]).find(
    (log) => log.path && normalizePath(log.path) === normalizedPath && log.action === "NoteManualMergeConflict"
  );
  if (targetLog && targetLog.message) {
    try {
      const conflictData = JSON.parse(targetLog.message) as Record<string, unknown>;
      if (!serverHash) {
        if (typeof conflictData.serverHash === "string") {
          serverHash = conflictData.serverHash;
        } else if (typeof conflictData.serverHash === "number") {
          serverHash = String(conflictData.serverHash);
        }
      }
      if (!serverContent && typeof conflictData.serverContent === "string") {
        serverContent = conflictData.serverContent;
      }
      if (!baseContent && typeof conflictData.baseContent === "string") {
        baseContent = conflictData.baseContent;
      }
    } catch {
      // Ignore JSON parse error
    }
  }

  return { path: normalizedPath, file, localContent, serverContent, baseContent, serverHash };
}

/** Pick the final content for a conflicted note according to the batch scheme. */
export function pickConflictContent(mode: ConflictBatchMode, data: ConflictData): string {
  if (mode === "local") return data.localContent;
  if (mode === "remote") return data.serverContent;
  const byteLength = (value: string) => new TextEncoder().encode(value).length;
  const localSize = byteLength(data.localContent);
  const remoteSize = byteLength(data.serverContent);
  if (localSize === remoteSize) return data.localContent;
  if (mode === "larger") return localSize > remoteSize ? data.localContent : data.serverContent;
  return localSize < remoteSize ? data.localContent : data.serverContent;
}

/** Remove backup files generated for a conflicted note. */
export async function cleanupConflictBackups(plugin: FastSync, path: string): Promise<void> {
  try {
    const adapter = plugin.app.vault.adapter;
    const normalizedPath = normalizePath(path);
    const filePath = normalizedPath;
    const safeName = filePath.replace(/\.md$/, "").replace(/[/\\]/g, "_");
    const pathHash = hashContent(filePath);
    const conflictDir = `${getPluginDir(plugin)}/conflict-notes`;
    const baseBackupPath = `${conflictDir}/${safeName}_${pathHash}.base.md`;
    const remoteBackupPath = `${conflictDir}/${safeName}_${pathHash}.remote.md`;
    const metaBackupPath = `${conflictDir}/${safeName}_${pathHash}.meta.json`;

    const deletePromises: Promise<void>[] = [];
    if (await adapter.exists(baseBackupPath)) {
      deletePromises.push(adapter.remove(baseBackupPath));
    }
    if (await adapter.exists(remoteBackupPath)) {
      deletePromises.push(adapter.remove(remoteBackupPath));
    }
    if (await adapter.exists(metaBackupPath)) {
      deletePromises.push(adapter.remove(metaBackupPath));
    }
    await Promise.all(deletePromises);

    if (await adapter.exists(conflictDir)) {
      const files = await adapter.list(conflictDir);
      if (files && files.files.length === 0 && files.folders.length === 0) {
        try {
          await adapter.rmdir(conflictDir, true);
        } catch {
          // Ignore EBUSY/locked folder error, keeping empty folder is harmless
        }
      }
    }
  } catch (e) {
    console.error("Failed to clean up conflict-notes files on resolve:", e);
  }
}

/**
 * Resolve one conflict with explicit final content using the existing NoteModify
 * isConflictResolved protocol, then persist the conflict removal and clean backups.
 */
export async function resolveConflictWithContent(
  plugin: FastSync,
  data: ConflictData,
  finalContent: string
): Promise<ConflictResolveOutcome> {
  const contentHash = await hashContentAsync(finalContent);
  const filePath = data.file.path;

  const lockResult = await plugin.lockManager.withLock<ConflictResolveOutcome>(
    filePath,
    async () => {
      plugin.addIgnoredFile(filePath);
      try {
        await plugin.app.vault.modify(data.file, finalContent);

        const payload = {
          vault: plugin.settings.vault,
          path: filePath,
          pathHash: hashContent(filePath),
          baseHash: data.serverHash,
          content: finalContent,
          contentHash,
          ctime: data.file.stat.ctime,
          mtime: data.file.stat.mtime,
          isConflictResolved: true,
        };

        plugin.pendingNoteModifies.set(filePath, contentHash);
        plugin.localStorageManager.savePending("pendingNoteModifies", plugin.pendingNoteModifies);

        const acquired = await plugin.concurrencyLimiter.waitForSlot(filePath);
        if (!acquired) return "offline";

        const sent = await plugin.websocket.SendMessage("NoteModify", payload);
        if (!sent) {
          plugin.concurrencyLimiter.releaseSlot(filePath);
          return "offline";
        }

        return "sent";
      } finally {
        window.setTimeout(() => {
          plugin.removeIgnoredFile(filePath);
        }, 500);
      }
    },
    { maxRetries: 5, retryInterval: 50 }
  );

  if (lockResult !== "sent") return lockResult ?? "locked";

  plugin.syncState.dropConflict(
    filePath,
    () => plugin.localStorageManager.setConflictedPaths(plugin.syncState.conflictedPaths),
    () => plugin.statusBarManager?.updateConflictBadge()
  );
  await cleanupConflictBackups(plugin, pathOf(data, filePath));
  return "sent";
}

function pathOf(data: ConflictData, fallback: string): string {
  return data.path || fallback;
}
