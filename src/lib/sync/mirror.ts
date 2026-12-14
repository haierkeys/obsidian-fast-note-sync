import { TFile, TFolder, normalizePath } from "obsidian";
import type FastSync from "../../main";
import { hashContentAsync, hashFileAsync, isFolderSyncPathExcluded, isLargeBinarySyncRisk } from "../utils/helpers";
import { FileCloudPreview } from "../storage/file_cloud_preview";
import { SyncLogManager } from "./sync_log_manager";

export type MirrorKind = "note" | "file" | "folder";
export interface MirrorItem { path: string; kind: MirrorKind; contentHash?: string; revision: number; size?: number }
type Snapshot = Map<string, MirrorItem>;

function inScope(p: FastSync, item: MirrorItem) {
  const { path, kind, size } = item;
  if (!path || path !== normalizePath(path) || path.split("/").some(part => !part || part.startsWith(".")) ||
      isFolderSyncPathExcluded(path, p)) return false;
  if (kind === "folder") return true;
  if (kind === "note") return path.endsWith(".md") && (size ?? 0) <= (p.settings.noteSyncLimit ?? 20) * 1048576;
  if (size === undefined || !Number.isSafeInteger(size) || size < 0) throw Error("Invalid attachment size");
  return !path.endsWith(".md") && !isLargeBinarySyncRisk(size, p) &&
    size <= (p.settings.attachmentSyncLimit ?? 50) * 1048576 &&
    !(p.settings.cloudPreviewEnabled && (!p.settings.cloudPreviewTypeRestricted ||
      FileCloudPreview.isRestrictedType("." + path.split(".").pop())));
}

function local(p: FastSync): Snapshot {
  const result: Snapshot = new Map();
  for (const f of p.app.vault.getAllLoadedFiles()) {
    if (!(f instanceof TFile || f instanceof TFolder) || f.path === "/") continue;
    const item: MirrorItem = f instanceof TFolder ? { path:f.path, kind:"folder", revision:0 } :
      { path:f.path, kind:f.extension === "md" ? "note" : "file", revision:f.stat.mtime, size:f.stat.size };
    if (inScope(p, item)) result.set(item.path, item);
  }
  return result;
}

async function remote(p: FastSync, excluded = new Set<string>()): Promise<Snapshot> {
  const rows = await Promise.all((["note","file","folder"] as const).map(kind => p.api.mirrorInventory(kind)));
  const result: Snapshot = new Map();
  for (const item of rows.flat()) {
    if (!inScope(p, item)) { excluded.add(item.path); continue; }
    if (result.has(item.path)) throw Error("Duplicate mirror path: " + item.path);
    result.set(item.path, item);
  }
  return result;
}

export function mirrorExtras(source: Snapshot, target: Snapshot) {
  return [...target.values()].filter(item => !source.has(item.path))
    .sort((a,b) => Number(a.kind === "folder") - Number(b.kind === "folder") || b.path.length - a.path.length);
}

function unchanged(before: Snapshot, after: Snapshot) {
  if (before.size !== after.size) return false;
  for (const [path, item] of before) {
    const now = after.get(path);
    if (!now || item.kind !== now.kind || item.revision !== now.revision || item.size !== now.size || item.contentHash !== now.contentHash) return false;
  }
  return true;
}

export async function prepareMirror(p: FastSync, ctx: string, direction: "push"|"pull",
    scanned: { path:string; contentHash?:string }[]) {
  const vault = p.settings.vault, api = p.runApi, token = p.settings.apiToken;
  const push = direction === "push";
  function guard() {
    if (p.syncState.activeSyncContext !== ctx || !p.settings.syncEnabled || vault !== p.settings.vault ||
        api !== p.runApi || token !== p.settings.apiToken || (push && p.settings.readonlySyncEnabled)) throw Error("Mirror cancelled");
  }
  const excluded = new Set<string>();
  const left = local(p), right = await remote(p, excluded);
  for (const path of left.keys()) {
    if (excluded.has(path)) throw Error("Remote path outside sync scope: " + path);
  }
  for (const path of right.keys()) {
    if (!left.has(path) && await p.app.vault.adapter.exists(path)) throw Error("Local path outside sync scope: " + path);
  }
  guard();
  const source = push ? left : right, target = push ? right : left;
  const hashes = new Map(scanned.map(x => [x.path,x.contentHash]));
  for (const [path, item] of left) {
    if (!hashes.has(path) || (item.kind !== "folder" && !hashes.get(path))) throw Error("Incomplete scan: " + path);
    if (right.has(path) && right.get(path)?.kind !== item.kind) throw Error("Path type conflict: " + path);
  }
  const extras = mirrorExtras(source,target);
  guard();
  const changes = new Map<string, MirrorKind>();
  for (const [path,item] of source) {
    if (!target.has(path) || (item.kind !== "folder" && hashes.get(path) !== right.get(path)?.contentHash))
      changes.set(path,item.kind);
  }
  const revisions = {note:1, file:1, folder:1};
  for (const item of right.values()) revisions[item.kind] = Math.max(revisions[item.kind], item.revision);
  return { revisions, changes, allowed: new Set(source.keys()), async finish() {
    guard();
    const skipped = new Set<string>();
    const latest = await remote(p, skipped);
    if (extras.some(item => skipped.has(item.path))) throw Error("Mirror scope changed");
    const current = local(p);
    guard();
    if (!unchanged(source, push ? current : latest)) throw Error("Source changed during mirror");
    const dest = push ? latest : current;
    for (const [path,item] of source) {
      const copy = dest.get(path);
      if (!copy || copy.kind !== item.kind) throw Error("Missing mirror item: " + path);
      if (item.kind === "folder") continue;
      const file = p.app.vault.getFileByPath(path);
      if (!file) throw Error("Missing file: " + path);
      const hash = push ? hashes.get(path) : item.kind === "note" ?
        await hashContentAsync(await p.app.vault.read(file)) : await hashFileAsync(p.app,path);
      if (!hash || hash !== latest.get(path)?.contentHash) throw Error("Mirror hash mismatch: " + path);
    }
    const pending = mirrorExtras(source,dest);
    if (!unchanged(new Map(extras.map(x => [x.path,x])),new Map(pending.map(x => [x.path,x]))))
      throw Error("Target changed during mirror");
    const removed = { note:0, file:0, folder:0 };
    for (const item of pending) {
      guard();
      const {path,kind} = item;
      if (!inScope(p,item)) throw Error("Scope changed");
      if (push) {
        if (await p.app.vault.adapter.exists(path)) throw Error("New source file: " + path);
        guard();
        await p.api.removeMirrorItem(item);
      } else {
        const f = p.app.vault.getAbstractFileByPath(path);
        if (f instanceof TFolder && kind === "folder") {
          const children = await p.app.vault.adapter.list(path);
          if (children.files.length || children.folders.length) continue;
          guard();
        } else if (!(f instanceof TFile) || kind === "folder" || f.stat.mtime !== item.revision || f.stat.size !== item.size) {
          throw Error("Target modified: " + path);
        }
        // Keep mirror removals recoverable even on systems without a desktop trash service.
        await p.app.vault.adapter.trashLocal(f.path);
      }
      if (!push && await p.app.vault.adapter.exists(path)) throw Error("Mirror cleanup failed: " + path);
      if (kind !== "folder") p.fileHashManager.removeFileHash(path);
      removed[kind]++;
      SyncLogManager.getInstance().addLog(push ? "send" : "receive",kind === "note" ? "NoteDelete" : kind === "file" ? "FileDelete" : "FolderDelete", "", "success", path);
    }
    guard();
    if (push && pending.length && !unchanged(latestWithoutExtras(dest,pending),await remote(p))) throw Error("Mirror cleanup verification failed");
    guard();
    for (const path of [...p.syncState.conflictedPaths]) {
      if (source.get(path)?.kind === "note" || target.get(path)?.kind === "note")
        p.syncState.dropConflict(path, () => p.localStorageManager.setConflictedPaths(p.syncState.conflictedPaths),
          () => p.statusBarManager.updateConflictBadge());
    }
    return removed;
  }};
}

function latestWithoutExtras(dest: Snapshot, pending: MirrorItem[]) {
  const kept = new Map(dest);
  for (const item of pending) kept.delete(item.path);
  return kept;
}
