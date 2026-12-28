import { normalizePath, TFile, TFolder } from "obsidian";
import type FastSync from "../../main";
import { hasPendingDownloadCommit } from "./operator_file";
import { FileCloudPreview } from "../storage/file_cloud_preview";
import { generateUUID, hashArrayBuffer, hashContent, isFolderSyncPathExcluded, isLargeBinarySyncRisk, isPathInConfigSyncDirs } from "../utils/helpers";

export type Direction = "push" | "pull" | "cleanup";
type Kind = "note" | "file" | "folder";
interface Item {
  kind: Kind;
  path: string;
  mtime: number;
  size: number;
  digest: string;
  revision: string;
  protected?: boolean;
}
export interface Change {
  path: string;
  kind: Kind;
  op: "create" | "replace" | "delete";
  excluded: boolean;
  local?: Item;
  remote?: Item;
}
type Inventory = Map<string, Item>;
const emptyDigest = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const active = new WeakSet<FastSync>();

function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Mirror snapshot unavailable or changed");
}

function safePath(path: string) {
  return path && path === normalizePath(path) && !/[\\:]/u.test(path) && [...path].every(x => x.charCodeAt(0) >= 32) &&
    path.split("/").every(part => part && !part.startsWith(".") && !part.endsWith(".") && part === part.trim());
}

export function parseMirrorItems(kind: Kind, data: Record<string, unknown>): Item[] {
  check(Array.isArray(data.items) && data.count === data.items.length);
  return data.items.map((row: Item) => {
    check(row && typeof row.path === "string" && row.path && Number.isSafeInteger(row.size) &&
      row.size >= 0 && Number.isSafeInteger(row.mtime) && typeof row.revision === "string" &&
      typeof row.digest === "string" && (row.protected === true || /^deleted:[1-9]\d*$/.test(row.revision) ||
      (/^sha256:[0-9a-f]{64}$/.test(row.revision) && /^[0-9a-f]{64}$/.test(row.digest))));
    return {kind, path: row.path, revision: row.revision, digest: row.digest, size: row.size, mtime: row.mtime, protected: row.protected};
  });
}

function live(item?: Item) {
  return item && !item.revision.startsWith("deleted:") ? item : undefined;
}

function same(a?: Item, b?: Item) {
  return a === b || (!!a && !!b && a.kind === b.kind && a.path === b.path && a.revision === b.revision &&
    a.digest === b.digest && a.size === b.size && a.mtime === b.mtime && a.protected === b.protected);
}

async function digest(data: ArrayBuffer) {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  return Array.from(bytes, n => n.toString(16).padStart(2, "0")).join("");
}

function encode(data: ArrayBuffer) {
  const bytes = new Uint8Array(data);
  let text = "";
  for (let i = 0; i < bytes.length; i += 16384) text += String.fromCharCode(...bytes.subarray(i, i + 16384));
  return btoa(text);
}

function allowed(p: FastSync, item: Item) {
  const {path, kind, size} = item;
  if (item.protected || hasPendingDownloadCommit(p, path) || size > 32 * 1048576 || !safePath(path) || isPathInConfigSyncDirs(path, p) ||
      path === p.app.vault.configDir || path.startsWith(p.app.vault.configDir + "/")) return false;
  if (kind === "folder") return true;
  if (kind === "note") return path.toLowerCase().endsWith(".md") && size <= (p.settings.noteSyncLimit ?? 20) * 1048576;
  return !path.toLowerCase().endsWith(".md") && !isLargeBinarySyncRisk(size, p) &&
    !(p.settings.cloudPreviewEnabled && (!p.settings.cloudPreviewTypeRestricted ||
      FileCloudPreview.isRestrictedType(path.slice(path.lastIndexOf(".")))));
}

// Keep tombstones in the reviewed precondition but never treat them as source files.
export function planMirror(p: FastSync, direction: Direction, local: Inventory, remote: Inventory) {
  const changes: Change[] = [];
  const names = new Map<string, string>();
  const protectedParents = new Set<string>();
  for (const path of new Set([...local.keys(), ...remote.keys()])) {
    const folded = path.normalize().toLowerCase();
    check(!names.has(folded) || names.get(folded) === path);
    names.set(folded, path);
    const left = local.get(path), right = live(remote.get(path));
    const excluded = isFolderSyncPathExcluded(path, p);
    const [from, to] = direction === "pull" ? [right, left] : [left, right];
    const item = from ?? to;
    if (!item) continue;
    const protectedPath = (left && !allowed(p, left)) || (right && !allowed(p, right)) ||
      p.syncState.conflictedPaths.has(path) || (left && right && left.kind !== right.kind);
    if (protectedPath || excluded || from) {
      for (let i = path.indexOf("/"); i !== -1; i = path.indexOf("/", i + 1)) protectedParents.add(path.slice(0, i));
    }
    if (protectedPath) continue;
    if (direction === "cleanup") {
      if (!right || right.kind === "folder" || (left && !excluded)) continue;
    } else if (excluded || (from && to && from.digest === to.digest)) continue;
    const op = direction === "cleanup" || !from ? "delete" : to ? "replace" : "create";
    changes.push({kind: item.kind, path, op, excluded, local: left, remote: remote.get(path)});
  }
  // Construct parents first. No destructive cleanup before all transfers have succeeded.
  return changes.filter(c => !(c.op === "delete" && c.kind === "folder" && protectedParents.has(c.path)))
    .sort((a,b) => Number(a.op === "delete") - Number(b.op === "delete") ||
      (a.op === "delete" ? b.path.length - a.path.length : a.path.length - b.path.length));
}

function scope(p: FastSync) {
  const s = p.settings;
  return JSON.stringify([s.api, s.vault, s.apiToken, p.runApi, s.syncExcludeFolders, s.syncExcludeExtensions,
    s.syncExcludeWhitelist, s.cloudPreviewEnabled, s.cloudPreviewTypeRestricted, s.noteSyncLimit, s.attachmentSyncLimit,
    s.binarySyncLimitEnabled, s.configSyncOtherDirs, p.app.vault.configDir]);
}

export class MirrorReview {
  private reviewed: Change[] = [];
  private readonly original: string;
  private readonly socket: WebSocket | null;
  private detached = false;
  completed = 0;

  constructor(private p: FastSync, private direction: Direction, private open: () => boolean, private loaded: () => boolean) {
    this.original = scope(p);
    this.socket = p.websocket.ws;
  }

  private guard() {
    const p = this.p, s = p.syncState;
    check(this.loaded() && this.open() && this.original === scope(p) && p.settings.syncEnabled && p.settings.manualSyncEnabled &&
      p.settings.vault && p.settings.apiToken && (this.direction === "pull" || !p.settings.readonlySyncEnabled) &&
      !p.isSyncing && !p.isSyncRequesting && !s.activeSyncContext && !s.pendingSyncType &&
      !s.pendingNoteRenames.size && !s.pendingFileRenames.length && !s.pendingUploadHashes.size &&
      !s.pendingNoteModifies.size && !s.pendingNoteDeleteAcks.size && !s.pendingFileDeleteAcks.size &&
      !s.pendingDeleteNotePaths.size && !s.pendingDeleteFilePaths.size && !s.pendingDeleteFolderPaths.size &&
      !p.fileDownloadSessions.size && p.fileHashManager?.isReady() && p.folderSnapshotManager?.isReady() &&
      (this.detached ? !p.websocket.ws && !p.websocket.isRegister : p.websocket.isAuth && p.websocket.ws === this.socket));
  }

  private async remote() {
    const rows: Inventory = new Map();
    for (const kind of ["note", "file", "folder"] as const) {
      this.guard();
      const entries = parseMirrorItems(kind, await this.p.api.mirrorRequest(kind));
      for (const entry of entries) {
        const before = rows.get(entry.path);
        if (before) {
          check(!live(entry) || !live(before));
          if (live(before) || before.kind === entry.kind) {
            check(before.kind !== entry.kind);
            continue;
          }
        }
        rows.set(entry.path, entry);
      }
    }
    this.guard();
    return rows;
  }

  private async local(path: string) {
    const vault = this.p.app.vault;
    const f = vault.getAbstractFileByPath(path);
    if (!f) {
      check(!await vault.adapter.exists(path));
      return;
    }
    check(f.path === path && f.vault === vault);
    if (f instanceof TFolder) return {kind:"folder", path, digest:emptyDigest, size:0, mtime:0, revision:""} as Item;
    check(f instanceof TFile);
    const item: Item = {path, kind:f.extension.toLowerCase() === "md" ? "note" : "file", size:f.stat.size, mtime:f.stat.mtime, digest:"", revision:""};
    if (allowed(this.p, item) && !isFolderSyncPathExcluded(path, this.p)) {
      const bytes = await vault.readBinary(f);
      check(bytes.byteLength === item.size && f.stat.mtime === item.mtime);
      item.digest = await digest(bytes);
    }
    return item;
  }

  async scan() {
    this.guard();
    this.reviewed = [];
    const remote = await this.remote();
    const local: Inventory = new Map();
    for (const file of this.p.app.vault.getAllLoadedFiles()) {
      if (file.path === "/" || !safePath(file.path)) continue;
      check(file.vault === this.p.app.vault && this.p.app.vault.getAbstractFileByPath(file.path) === file);
      this.guard();
      const item = await this.local(file.path);
      check(item && !local.has(item.path));
      local.set(item.path, item);
    }
    this.guard();
    this.reviewed = planMirror(this.p, this.direction, local, remote);
    return this.reviewed.slice();
  }

  private async transfer(c: Change) {
    const p = this.p, vault = p.app.vault;
    const {kind, path, op, local, remote} = c;
    this.guard();
    check(!p.syncState.conflictedPaths.has(path) && !hasPendingDownloadCommit(p, path) && same(local, await this.local(path)));
    this.guard();
    let body = new ArrayBuffer(0);
    if (this.direction === "pull") {
      if (op === "delete") {
        const revision = remote?.kind === kind ? remote.revision : "absent";
        const response = await p.api.mirrorRequest(kind, "&check=1&path=" + encodeURIComponent(path) +
          "&revision=" + encodeURIComponent(revision));
        check(response.path === path && response.revision === revision);
      } else if (kind !== "folder") {
        check(remote);
        const reply = await p.api.mirrorRequest(kind, "&path=" + encodeURIComponent(path) + "&revision=" + encodeURIComponent(remote.revision));
        const items = parseMirrorItems(kind, reply);
        check(items.length === 1 && same(remote, items[0]));
        const raw = (reply.items as {content?: string}[])[0].content ?? "";
        check(typeof raw === "string");
        body = Uint8Array.from(atob(raw), x => x.charCodeAt(0)).buffer;
        check(body.byteLength === remote.size && await digest(body) === remote.digest);
        if (kind === "note") new TextDecoder("utf-8", {fatal: true}).decode(body);
      }
      check(same(local, await this.local(path)));
      this.guard();
      const old = vault.getAbstractFileByPath(path);
      if (op === "delete") {
        check(old);
        if (old instanceof TFolder) {
          const children = await vault.adapter.list(path);
          check(!children.files.length && !children.folders.length);
          this.guard();
        }
        await vault.adapter.trashLocal(path);
        check(!await vault.adapter.exists(path));
      } else if (kind === "folder") {
        await vault.createFolder(path);
      } else {
        check(remote);
        const opts = remote.mtime > 0 ? {mtime:remote.mtime} : {};
        if (old instanceof TFile) {
          // Keep the previous bytes recoverable in the vault trash.
          const backup = normalizePath(".trash/mirror-" + generateUUID() + "-" + old.name);
          if (!await vault.adapter.exists(".trash")) await vault.adapter.mkdir(".trash");
          this.guard();
          await vault.adapter.copy(path, backup);
          check(local && await digest(await vault.adapter.readBinary(backup)) === local.digest);
          check(same(local, await this.local(path)));
          this.guard();
          await vault.modifyBinary(old, body, opts);
        } else {
          await vault.createBinary(path, body, opts);
        }
        const written = await this.local(path);
        check(written && written.digest === remote.digest);
      }
    } else {
      if (op !== "delete" && kind !== "folder") {
        const f = vault.getFileByPath(path);
        check(f && local);
        body = await vault.readBinary(f);
        check(local.digest === await digest(body));
      }
      this.guard();
      const operationId = generateUUID();
      const base = remote?.kind === kind ? remote.revision : "absent";
      const change = {path, op:op === "delete" ? "delete" : "put", base, operationId,
        mtime: local?.mtime || Date.now(), content: op === "delete" ? undefined : encode(body)};
      const ack = await p.api.mirrorRequest(kind, "", change);
      check(ack.operationId === operationId && ack.path === path);
      check(same(local, await this.local(path)));
    }
    this.guard();
    if (op === "delete") {
      if (kind === "folder") p.folderSnapshotManager.removeFolder(path);
      else p.fileHashManager.removeFileHash(path);
    } else if (kind === "folder") {
      p.folderSnapshotManager.setFolderMtime(path, Date.now());
    } else {
      const hash = kind === "note" ? hashContent(new TextDecoder("utf-8", {ignoreBOM: true}).decode(body)) : await hashArrayBuffer(body);
      this.guard();
      p.fileHashManager.setFileHash(path, hash);
    }
  }

  async apply(selected: Set<Change>, progress: (n: number) => void) {
    this.guard();
    check(!active.has(this.p) && selected.size && (this.direction === "cleanup" || selected.size === this.reviewed.length));
    const chosen = this.reviewed.filter(item => selected.has(item));
    check(chosen.length === selected.size);
    this.reviewed = [];
    const p = this.p;
    active.add(p);
    try {
      this.detached = true;
      p.websocket.unRegister(true);
      let latest = await this.remote(), removing = false;
      for (const c of chosen) {
        this.guard();
        if (c.op === "delete" && !removing) {
          if (this.completed) latest = await this.remote();
          removing = true;
        }
        check(same(c.remote, latest.get(c.path)));
        check(await p.lockManager.withLock(c.path, async () => {
          await this.transfer(c);
          return true;
        }));
        progress(++this.completed);
      }
    } finally {
      active.delete(p);
      if (this.loaded() && p.settings.syncEnabled && this.original === scope(p) && !p.websocket.ws && !p.websocket.isRegister) await p.websocket.register();
    }
  }
}
