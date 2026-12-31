import { normalizePath } from "obsidian";
import type FastSync from "../../main";
import { configIsPathExcluded, isExternalDocumentPath, isLargeBinarySyncRisk, isPathExcluded, isPathInConfigSyncDirs } from "../utils/helpers";
import { hasPendingDownloadCommit } from "./operator_file";
import { isPluginUnloading } from "./file/file_runtime";
import { SyncLogManager, type SyncLog } from "./sync_log_manager";

const actions = {
  note: ["NoteModify", "NoteSyncModify", "NoteModifyCheck", "NoteCommit", "NoteCommitAck", "NoteModifyAck"],
  setting: ["ConfigModify", "SettingSyncModify", "SettingModify", "SettingModifyCheck", "SettingCommit", "SettingCommitAck", "SettingModifyAck"],
  file: ["FileUploadCheck", "FileUpload", "FileUploadAck", "FileCommit", "FileCommitAck", "FileDownload", "FileSyncUpdate"],
};
type Kind = keyof typeof actions;
type Head = { path: string; exists: boolean; deleted: boolean; lastTime?: number; mtime?: number; revision: string };
// Optional vNext capabilities. Older servers must never infer success from a skipped upload.
interface Probe {
  resourceHeads?: (kind: Kind, paths: string[]) => Promise<Map<string, Head>>;
  useNoteCommit?: () => boolean;
  useResourceCommit?: () => boolean;
  hasPendingRename?: (path: string) => boolean;
  isConfigConflict?: (path: string) => boolean;
}

function eligible(p: FastSync, kind: Kind, path: string) {
  const ws = p.websocket as Probe;
  const s = p.syncState;
  if (!path || isExternalDocumentPath(path) || normalizePath(path) !== path || /[:\\\0]/.test(path) ||
      path.split("/").some(part => !part || part === "." || part === "..") || s.conflictedPaths.has(path)) return false;
  if (kind === "setting") return p.settings.configSyncEnabled && isPathInConfigSyncDirs(path, p) &&
    !path.startsWith(p.localStorageManager.syncPathPrefix) && !configIsPathExcluded(path, p) &&
    !s.pendingConfigModifies.has(path) && !s.pendingConfigDeleteAcks.has(path) && !s.pendingDeleteConfigPaths.has(path) &&
    !ws.isConfigConflict?.(path);
  const outbox = (p as FastSync & {syncOutbox?: {protected(path: string): boolean}}).syncOutbox;
  if (!p.settings.syncEnabled || isPathInConfigSyncDirs(path, p) || isPathExcluded(path, p) ||
      (kind === "note") !== /\.md$/i.test(path) || outbox?.protected(path) || ws.hasPendingRename?.(path) ||
      s.pendingNoteModifies.has(path) || s.pendingUploadHashes.has(path) || s.pendingNoteDeleteAcks.has(path) ||
      s.pendingFileDeleteAcks.has(path) || s.pendingDeleteNotePaths.has(path) || s.pendingDeleteFilePaths.has(path)) return false;
  for (const move of [...s.pendingNoteRenames.values(), ...s.pendingFileRenames]) {
    if (move.oldPath === path || move.newPath === path) return false;
  }
  if (kind === "file" && (hasPendingDownloadCommit(p, path) ||
      Array.from(s.fileDownloadSessions.values()).some(file => file.path === path))) return false;
  return true;
}

async function matches(p: FastSync, path: string, head: Head | undefined, current: () => boolean) {
  if (!head?.exists || head.deleted || head.path !== path || !Number.isSafeInteger(head.lastTime) ||
      !Number.isSafeInteger(head.mtime ?? 0) || !current()) return false;
  const adapter = p.app.vault.adapter;
  const before = await adapter.stat(path);
  if (!before || before.type !== "file" || before.size > 15 * 1024 * 1024 ||
      isLargeBinarySyncRisk(before.size, p) || !current()) return false;
  const data = await adapter.readBinary(path);
  if (data.byteLength !== before.size || !current()) return false;
  const prefix = new TextEncoder().encode(String(head.lastTime) + ":" + String(head.mtime ?? 0) + ":");
  const bytes = new Uint8Array(prefix.length + data.byteLength);
  bytes.set(prefix);
  bytes.set(new Uint8Array(data), prefix.length);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  if ("sha256:" + Array.from(digest, b => b.toString(16).padStart(2, "0")).join("") !== head.revision) return false;
  const after = await adapter.stat(path);
  return current() && after?.type === "file" && before.mtime === after.mtime && before.size === after.size;
}

const offsets = new WeakMap<FastSync, number>();
export async function verifyOpenIssues(p: FastSync, target?: SyncLog): Promise<boolean> {
  const ws = p.websocket as Probe;
  if (!ws?.resourceHeads || !p.websocket.isAuth) return false;
  const logs = SyncLogManager.getInstance();
  const rows = target ? [target] : logs.openPathIssues();
  if (!rows.length) return false;
  const {api, apiToken, vault} = p.settings;
  const socket = p.websocket.ws;
  const current = () => !isPluginUnloading && !p.isSyncing && !p.syncState.activeSyncContext &&
    socket === p.websocket.ws && p.websocket.isAuth && api === p.settings.api &&
    apiToken === p.settings.apiToken && vault === p.settings.vault;
  const start = target ? 0 : (offsets.get(p) ?? 0) % rows.length;
  const batch = rows.slice(start, start + 8);
  if (!target) offsets.set(p, (start + batch.length) % rows.length);
  let resolved = false;
  for (const kind of ["note", "setting", "file"] as const) {
    if (!current() || !(kind === "note" ? ws.useNoteCommit?.() : ws.useResourceCommit?.())) continue;
    const candidates = batch.filter(row => row.path && actions[kind].includes(row.action) &&
      logs.canRecover(row) && eligible(p, kind, row.path));
    if (!candidates.length) continue;
    const paths = [...new Set(candidates.map(row => row.path!))];
    try {
      const heads = await ws.resourceHeads(kind, paths);
      for (const path of paths) {
        if (!current()) return resolved;
        if (await matches(p, path, heads.get(path), () => current() && eligible(p, kind, path)) && current() && eligible(p, kind, path)) {
          if (logs.resolveFailuresMatching((key, row) => key === path && candidates.includes(row), vault)) resolved = true;
        }
      }
    } catch { /* An unavailable head or unreadable local file leaves the log open. */ }
  }
  return resolved;
}
