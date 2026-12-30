import { TFile, TFolder, normalizePath } from "obsidian";
import type FastSync from "../../main";
import type { ResourceHead } from "./commit_session";
import { FileCloudPreview } from "../storage/file_cloud_preview";
import {
  dumpError,
  hashContent,
  hashContentAsync,
  hashArrayBuffer,
  isPathExcluded,
  isFolderSyncPathExcluded,
  isLargeBinarySyncRisk,
  showSyncNotice,
} from "../utils/helpers";
import { noteDeleteByPath, noteModify, noteRename, hasNoteUploadInFlight } from "./operator_note";
import {
  fileModify,
  fileDeleteByPath,
  fileRename,
  hasPendingDownloadCommit,
  movePartialDownload,
  replacedPartialDownload,
  partialDownloadNeedsReview,
  recoverInterruptedDownloads,
} from "./operator_file";
import { folderModify, folderDeleteByPath, folderRename } from "./operator_folder";
import { getSyncRuntime } from "./sync_runtime";

type Kind = "note" | "file" | "folder";
const fileKind = (path: string): Kind => /\.md$/i.test(path) ? "note" : "file";

// One intent per original path. Keep the last destination and any earlier leg
// already on the wire. The actual bytes always come from the vault.
interface Intent {
  kind: Kind;
  from: string;
  to: string;
  base?: string;
  sent?: string;
  via?: string;
  retireTo?: string;
  remove?: boolean;
  changed?: boolean;
  recreated?: boolean;
  blocked?: boolean;
}

function validPath(path: unknown): path is string {
  return typeof path === "string" && path.length > 0 && path === normalizePath(path) &&
    !path.split("/").some(part => !part || part === ".." || part === ".") && !/[\\:\0]/.test(path);
}

/**
 * Durable operation queue for notes, attachments and folders.
 * Persists one intent per original path per server/account/vault scope and reconciles
 * with server resource heads after restarts, timeouts or dropped receipts.
 * 笔记、附件与文件夹的统一持久化操作队列：按服务器、账号和库隔离保存每个原路径的意图，
 * 在重启、超时或回执丢失后按服务端资源头核对并恢复。
 */
export class SyncOutbox {
  private key = "";
  private folderWait = new Map<string, number>();
  private jobs = new Map<string, Intent>();
  private timer?: number;
  private running = false;
  private delay = 1000;
  private warned = false;
  private stopped = false;
  private batching = false;
  private cachedScope?: { api: string; token: string; vault: string; key: string };

  constructor(private p: FastSync) {}

  private scope() {
    const { api, apiToken, vault } = this.p.settings;
    const cached = this.cachedScope;
    if (cached && cached.api === api && cached.token === apiToken && cached.vault === vault) return cached.key;
    // Retain the original storage key so queued notes survive the upgrade.
    const key = "fns-note-outbox-v1-" + hashContent(JSON.stringify([api, apiToken, vault]));
    this.cachedScope = { api, token: apiToken, vault, key };
    return key;
  }

  private load() {
    const key = this.scope();
    if (this.key === key) return;
    this.key = key;
    this.jobs.clear();
    this.folderWait.clear();
    try {
      const saved: unknown = this.p.app.loadLocalStorage(key);
      if (!saved) return;
      if (typeof saved !== "string") throw Error("Invalid outbox");
      const rows = JSON.parse(saved) as Intent[];
      if (!Array.isArray(rows)) throw Error("Invalid outbox");
      for (const row of rows) {
        if (!row || !validPath(row.from) || !validPath(row.to) || (row.via !== undefined && !validPath(row.via)) ||
            [row.remove, row.changed, row.recreated].some(x => x !== undefined && typeof x !== "boolean") ||
            [row.base, row.sent].some(x => x !== undefined && typeof x !== "string")) continue;
        row.kind ??= "note";
        if (!["note", "file", "folder"].includes(row.kind) ||
            (row.retireTo !== undefined && (row.kind !== "folder" || !row.remove || !validPath(row.retireTo) || row.retireTo === row.from)) ||
            (row.kind !== "folder" && [row.from, row.to, row.via ?? row.to].some(path => fileKind(path) !== row.kind))) continue;
        this.jobs.set(row.from, row);
      }
    } catch (e) {
      this.warn(e);
    }
  }

  private warn(error: unknown) {
    dumpError("Sync outbox storage failure", error);
    if (!this.warned) showSyncNotice("无法读写本地同步操作队列，请检查设备存储并保留本地笔记。", 8000);
    this.warned = true;
  }

  private save() {
    if (this.batching || this.key !== this.scope() || this.stopped) return;
    try {
      this.p.app.saveLocalStorage(this.key, this.jobs.size ? JSON.stringify([...this.jobs.values()]) : null);
    } catch (e) {
      this.warn(e);
    }
    if (this.jobs.size) this.wake(Math.max(2000, (this.p.settings.syncUpdateDelay || 0) + 1000));
  }

  private writable(kind?: Kind) {
    const p = this.p, s = p.settings;
    return !this.stopped && s.syncEnabled !== false && !s.readonlySyncEnabled && !s.manualSyncEnabled &&
      (!p.websocket?.isAuth || !kind || this.enabled(kind));
  }

  private enabled(kind: Kind) {
    const ws = this.p.websocket;
    return kind === "note" ? !!ws?.useNoteCommit?.() : !!ws?.useResourceCommit?.();
  }

  private allowed(path: string, kind: Kind = "note") {
    if (!validPath(path)) return false;
    if (kind === "folder") return !isFolderSyncPathExcluded(path, this.p);
    return fileKind(path) === kind && !isPathExcluded(path, this.p);
  }

  private cloudSkip(path: string) {
    const s = this.p.settings;
    if (!s.cloudPreviewEnabled) return false;
    const ext = path.substring(path.lastIndexOf(".")).toLowerCase();
    return !s.cloudPreviewTypeRestricted || FileCloudPreview.isRestrictedType(ext);
  }

  private target(path: string) {
    for (const job of this.jobs.values()) if (job.to === path) return job;
    return undefined;
  }

  private create(path: string, kind: Kind): Intent {
    const p = this.p;
    if (kind === "folder") return { kind, from: path, to: path };
    const base = p.fileHashManager.getPathHash(path) ?? undefined;
    const pending = kind === "note" ? p.pendingNoteModifies?.get(path) : p.pendingUploadHashes?.get(path);
    return { kind, from: path, to: path, base, sent: pending && pending !== base ? pending : undefined };
  }

  edit(path: string, sent?: string, kind: Kind = fileKind(path)) {
    if (!this.writable(kind) || !this.allowed(path, kind)) return;
    if (kind === "file" && hasPendingDownloadCommit(this.p, path) && (sent || !replacedPartialDownload(this.p, path))) return;
    this.load();
    const job = this.target(path) ?? this.jobs.get(path) ?? this.create(path, kind);
    if (job.kind !== kind) return;
    if (job.to !== path) {
      if (!sent && this.p.app.vault.getFileByPath(path)?.stat) {
        job.recreated = true;
        this.save();
      }
      return;
    }
    if (sent && job.remove) { job.sent = sent; this.save(); return; }
    if (sent) { job.sent = sent; job.changed = false; } else job.changed = true;
    job.blocked = false;
    job.remove = false;
    job.retireTo = undefined;
    this.jobs.set(job.from, job);
    this.save();
  }

  move(from: string, to: string, kind: Kind = fileKind(to)) {
    if (!this.writable(kind) || !this.allowed(from, kind) || !this.allowed(to, kind) || from === to) return;
    this.load();
    const job = this.target(from) ?? this.jobs.get(from) ?? this.create(from, kind);
    if (job.kind !== kind) return;
    if (job.to !== from && job.to !== to) return;
    if (kind === "file") {
      const partial = movePartialDownload(this.p, from, to);
      if (partial) job.base = partial.contentHash;
    }
    job.to = to;
    job.blocked = false;
    job.remove = false;
    job.retireTo = undefined;
    this.jobs.set(job.from, job);
    this.save();
  }

  sending(from: string, to: string) {
    this.load();
    const job = this.jobs.get(from);
    if (job) { job.via = to; this.save(); }
  }

  remove(path: string, kind: Kind = fileKind(path), retireTo?: string) {
    if (retireTo !== undefined && (kind !== "folder" || !this.allowed(retireTo, kind) || path === retireTo)) return;
    if (!this.writable(kind) || !this.allowed(path, kind) ||
        (kind === "file" && this.cloudSkip(path)) ||
        (!retireTo && !this.p.websocket?.isAuth && !this.p.settings.offlineDeleteSyncEnabled)) return;
    this.load();
    const job = this.target(path) ?? this.jobs.get(path) ?? this.create(path, kind);
    if (job.kind !== kind) return;
    if (job.to !== path) return;
    if (kind !== "folder" && job.from === path && !job.via && !job.base && !job.sent) {
      // A never-sent draft cannot authorize deleting an unseen remote note.
      this.jobs.delete(path);
      this.save();
      return;
    }
    job.blocked = false;
    job.remove = true;
    job.retireTo = retireTo ?? job.retireTo;
    this.jobs.set(job.from, job);
    this.save();
  }

  movingFile(from: string, to: string) {
    if (!this.writable("file")) return false;
    this.load();
    const job = this.jobs.get(from);
    return job?.kind === "file" && job.to === to && from !== to && !job.remove;
  }

  destination(path: string) {
    this.load();
    const job = this.jobs.get(path);
    if (!job || job.kind !== "note" || job.to === path || job.remove || !this.allowed(job.to)) return;
    const vault = this.p.app.vault;
    if (!vault.getFileByPath(path)?.stat && vault.getFileByPath(job.to)?.stat) return job.to;
  }

  protected(path: string) {
    if (!this.writable()) return false;
    this.load();
    for (const job of this.jobs.values()) {
      if (this.enabled(job.kind) && (job.from !== job.to || job.via || job.remove) &&
          (job.from === path || job.to === path || job.via === path)) return true;
    }
    return false;
  }

  deferPush(path: string) {
    return this.protected(path);
  }

  ackEdit(path: string, hash: string) {
    this.load();
    const job = this.jobs.get(path);
    if (!job || (job.sent && job.sent !== hash)) return;
    job.base = hash;
    job.sent = undefined;
    if (job.from === job.to && !job.via && !job.remove && !job.changed) this.jobs.delete(path);
    this.save();
  }

  ackDelete(path: string) {
    this.load();
    const job = this.jobs.get(path);
    this.folderWait.delete(path);
    if (job?.remove) { this.retireSent(job); this.jobs.delete(path); this.save(); }
  }

  ackMove(from: string, to: string, hash?: string) {
    this.load();
    const job = this.jobs.get(from);
    if (!job || (job.via ?? job.to) !== to) return;
    this.folderWait.delete(to);
    this.jobs.delete(from);
    this.retireSent(job);
    if (job.recreated && this.p.app.vault.getFileByPath(from)?.stat && job.to !== from) {
      this.jobs.set(from, { kind: job.kind, from, to: from, changed: true });
      this.wake();
    }
    job.recreated = undefined;
    job.from = to;
    job.base = hash ?? job.base;
    job.via = job.sent = undefined;
    if (job.kind !== "folder" || job.remove || job.to !== to) this.jobs.set(to, job);
    this.save();
    if (job.kind !== "note" || job.remove || job.to !== to) this.wake();
  }

  private retireSent(job: Intent) {
    const p = this.p;
    const field = job.kind === "file" ? "pendingUploadHashes" : "pendingNoteModifies";
    const pending = p[field] as Map<string, string> | undefined;
    if (!job.sent || !pending || pending.get(job.from) !== job.sent) return;
    const inFlight = job.kind === "file" ? this.fileInFlight(job.from) : hasNoteUploadInFlight(p, job.from);
    if (!inFlight && !p.app.vault.getFileByPath(job.from)?.stat) {
      pending.delete(job.from);
      p.localStorageManager.savePending(field, pending);
    }
  }

  verified(path: string, hash: string) {
    this.load();
    const job = this.jobs.get(path);
    if (job && job.to === path && !job.remove && !job.via && !job.sent && job.base === hash) {
      this.jobs.delete(path);
      this.save();
    }
  }

  // A recorded conflict takes ownership of both versions and the decision to retry.
  conflict(path: string) {
    this.load();
    const job = this.target(path) ?? this.jobs.get(path);
    if (job) { this.retireSent(job); this.jobs.delete(job.from); this.save(); }
    this.folderWait.delete(path);
  }

  stop() {
    this.stopped = true;
    if (this.timer !== undefined) window.clearTimeout(this.timer);
    this.timer = undefined;
  }

  wake(ms = 100) {
    if (this.stopped) return;
    if (this.timer !== undefined && ms >= 1000) return;
    if (this.timer !== undefined) window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => {
      this.timer = undefined;
      void this.recover().catch(e => dumpError("Sync outbox replay", e));
    }, ms);
  }

  private fileInFlight(path: string) {
    const tracker = getSyncRuntime(this.p).uploadTracker;
    return tracker.hasActiveUpload(path) || tracker.hasSentUpload(path);
  }

  private async getHeads(kind: Kind, paths: string[]) {
    const ws = this.p.websocket as unknown as {
      resourceHeads?: (kind: Kind, paths: string[]) => Promise<Map<string, ResourceHead>>;
    };
    if (!ws?.resourceHeads) throw Error("Resource heads unavailable");
    return await ws.resourceHeads(kind, paths);
  }

  async recover() {
    const p = this.p;
    if (this.running || this.stopped || !this.writable() || !p.websocket?.isAuth) return;
    this.load();
    if (!this.jobs.size) return;
    if (p.isSyncing) { this.wake(2000); return; }
    if (!(p.websocket as unknown as { resourceHeads?: unknown }).resourceHeads) return;
    this.running = true;
    const socket = p.websocket, key = this.key;
    const active = () => !this.stopped && !p.isSyncing && this.writable() && p.websocket.isAuth &&
      socket === p.websocket && key === this.scope();
    const count = this.jobs.size;
    try {
      const rank = (job: Intent) => job.kind !== "folder" ? 0 :
        (job.remove ? 1 : -1) * (10000 - job.from.split("/").length);
      for (const job of [...this.jobs.values()].sort((a, b) => rank(a) - rank(b))) {
        if (!active()) break;
        if (!this.enabled(job.kind)) continue;
        try {
          await this.replay(job, active);
        } catch (error) {
          dumpError("Failed to reconcile a pending sync operation", error);
        }
      }
    } finally {
      this.running = false;
      this.delay = this.jobs.size < count ? 1000 : Math.min(60000, this.delay * 2);
      if (this.jobs.size && p.websocket?.isAuth) this.wake(this.delay);
    }
  }

  private async replay(job: Intent, active: () => boolean) {
    const p = this.p;
    const { from, to, via, sent, remove, kind, retireTo } = job;
    if (!this.enabled(kind)) return;
    const paths = [from, to, ...(via ? [via] : []), ...(retireTo ? [retireTo] : [])];
    const destinationReady = () => !retireTo || (!this.jobs.has(retireTo) &&
      p.app.vault.getAbstractFileByPath(retireTo) instanceof TFolder);
    const ready = () => active() && this.jobs.get(from) === job && job.to === to && job.via === via &&
      job.sent === sent && job.remove === remove && job.retireTo === retireTo && destinationReady() &&
      paths.every(path => this.allowed(path, kind) &&
        !p.syncState.conflictedPaths.has(path) &&
        !p.pendingNoteRenames.has(path) &&
        !p.pendingNoteDeleteAcks.has(path) &&
        !p.pendingFileDeleteAcks.has(path) &&
        !p.pendingFileRenames.some(item => item.oldPath === path || item.newPath === path) &&
        !(kind === "note" && hasNoteUploadInFlight(p, path)) &&
        !(kind === "file" && this.fileInFlight(path)));
    if (!ready()) return;
    if (kind === "folder" && (this.folderWait.get(via ?? to) ?? 0) > Date.now()) return;
    const heads = await this.getHeads(kind, paths);
    const source = heads.get(from), target = heads.get(via ?? to);
    if (!ready() || !source || !target || (retireTo && !heads.get(retireTo)?.exists)) return;
    if (kind === "folder") return this.replayFolder(job, source, target, ready);
    if (kind === "file") return this.replayFile(job, source, target, ready);
    return this.replayNote(job, source, target, ready);
  }

  private headMatch(head: ResourceHead, ...hashes: Array<string | undefined>) {
    return head.exists && !head.deleted &&
      [head.contentHash, head.byteHash].some(hash => !!hash && hashes.some(value => !!value && value === hash));
  }

  private async replayNote(job: Intent, source: ResourceHead, target: ResourceHead, ready: () => boolean) {
    const p = this.p, vault = p.app.vault;
    const { from, to, via, sent, remove } = job;
    const file = vault.getFileByPath(to);
    const matches = (hash?: string) => this.headMatch(source, hash);
    if (via && !source.exists && target.exists && this.headMatch(target, job.base, sent)) {
      const hash = target.contentHash ?? target.byteHash ?? job.base;
      this.ackMove(from, via, hash);
      if (!vault.getFileByPath(from)?.stat) p.fileHashManager.removeFileHash(from);
      if (hash) p.fileHashManager.setBaselineHash(via, hash);
      this.wake();
      return;
    }
    if (remove) {
      if (file?.stat || vault.getFileByPath(from)?.stat || await vault.adapter.exists(from) || !ready()) return;
      if (!source.exists) { this.ackDelete(from); p.fileHashManager.removeFileHash(from); return; }
      if (source.contentHash && (matches(job.base) || matches(sent))) {
        p.fileHashManager.setBaselineHash(from, source.contentHash);
      }
      await noteDeleteByPath(from, p);
      return;
    }
    if (!(file instanceof TFile) || !file.stat || file.stat.size > (p.settings.noteSyncLimit ?? 20) * 1048576) return;
    const { mtime, size } = file.stat;
    const content = await p.app.vault.read(file);
    const local = await hashContentAsync(content);
    if (!ready() || file !== p.app.vault.getFileByPath(to) || mtime !== file.stat?.mtime || size !== file.stat.size) return;
    if (from !== to) {
      const entry = vault.getFileByPath(from);
      const replacement = job.recreated && entry?.stat && entry !== file && source.exists &&
        matches(source.contentHash) ? entry : undefined;
      if (!replacement && (entry?.stat || await vault.adapter.exists(from))) return;
      if (!ready() || file !== vault.getFileByPath(to)) return;
      if (!source.exists && !source.deleted && !job.base && !target.exists) {
        this.ackMove(from, via ?? to);
        this.wake();
        return;
      }
      const known = matches(job.base) || matches(sent) || local === source.contentHash;
      if (known && source.contentHash) p.fileHashManager.setBaselineHash(from, source.contentHash);
      await noteRename(file, from, p, false);
    } else if (local === source.contentHash && source.exists) {
      if (source.contentHash) p.fileHashManager.setFileHash(from, source.contentHash, mtime, size);
      if (p.pendingNoteModifies.get(from) === local) {
        p.pendingNoteModifies.delete(from);
        p.localStorageManager.savePending("pendingNoteModifies", p.pendingNoteModifies);
      }
      this.jobs.delete(from);
      this.save();
    } else {
      if (source.exists && source.contentHash && (matches(job.base) || matches(sent))) {
        p.fileHashManager.setBaselineHash(from, source.contentHash);
      } else if (!source.exists) {
        p.fileHashManager.removeFileHash(from);
      }
      await noteModify(file, p, false);
    }
  }

  // The server only retires empty folders. Persist all legs of a populated
  // folder move together before handing the individual events to Obsidian.
  moveFolder(folder: TFolder, from: string) {
    const to = folder.path;
    if (!this.writable("folder") || !this.allowed(from, "folder") || !this.allowed(to, "folder") || from === to) return false;
    this.load();
    if (!folder.children.length) {
      this.move(from, to, "folder");
      return false;
    }
    const previous = new Map<string, Intent[]>();
    for (const job of this.jobs.values()) {
      if (!job.retireTo) continue;
      const jobs = previous.get(job.retireTo) ?? [];
      jobs.push(job);
      previous.set(job.retireTo, jobs);
    }
    this.batching = true;
    try {
      const visit = (dir: TFolder, old: string, dest: string) => {
        if (!this.allowed(old, "folder") || !this.allowed(dest, "folder")) return;
        this.edit(dest, undefined, "folder");
        // Moving a tree is a structural operation even when standalone
        // offline deletes are disabled. Follow subsequent moves of the tree.
        for (const job of previous.get(old) ?? []) job.retireTo = dest;
        const origin = this.jobs.get(old);
        if (origin?.kind === "folder" && origin.changed && !this.folderWait.has(old) &&
            this.p.folderSnapshotManager.getMtime(old) == null) {
          // An unsent intermediate path cannot authorize a remote delete.
          this.jobs.delete(old);
        } else this.remove(old, "folder", dest);
        for (const child of dir.children) {
          if (child instanceof TFolder) visit(child, old + "/" + child.name, dest + "/" + child.name);
          else this.move(old + "/" + child.name, dest + "/" + child.name);
        }
      };
      visit(folder, from, to);
    } finally {
      this.batching = false;
      this.save();
      this.wake();
    }
    return true;
  }

  keepPopulatedFolder(path: string) {
    this.load();
    for (const job of this.jobs.values()) {
      if (job.kind !== "folder" || !job.remove || (path !== job.from && !path.startsWith(job.from + "/"))) continue;
      this.folderWait.delete(job.from);
      this.jobs.delete(job.from);
    }
    this.save();
  }

  folderSent(path: string) {
    this.load();
    if (this.target(path) || this.jobs.has(path)) this.folderWait.set(path, Date.now() + 30000);
  }

  folderCreated(path: string) {
    this.load();
    this.folderWait.delete(path);
    const job = this.jobs.get(path);
    if (job?.kind !== "folder") return;
    if (job.to === path && !job.remove && !job.via) this.jobs.delete(path);
    this.save();
    this.wake();
  }

  private async replayFolder(job: Intent, source: ResourceHead, target: ResourceHead, ready: () => boolean) {
    const p = this.p, vault = p.app.vault;
    const { from, to, via, remove } = job;
    const folder = vault.getAbstractFileByPath(to);
    if (via && !source.exists && target.exists) {
      this.ackMove(from, via);
      p.folderSnapshotManager.removeFolder(from);
      p.folderSnapshotManager.setFolderMtime(via, Date.now());
      return;
    }
    if (remove) {
      if (vault.getAbstractFileByPath(from) || folder || await vault.adapter.exists(from) || !ready()) return;
      if (!source.exists) {
        this.ackDelete(from);
        p.folderSnapshotManager.removeFolder(from);
        return;
      }
      for (const other of this.jobs.values()) {
        if (other !== job && (other.from.startsWith(from + "/") || other.to.startsWith(from + "/"))) return;
      }
      await folderDeleteByPath(from, p);
      return;
    }
    if (!(folder instanceof TFolder)) return;
    if (from !== to) {
      if (vault.getAbstractFileByPath(from) || await vault.adapter.exists(from) || !ready()) return;
      if (source.exists) {
        if (target.exists) return this.block(job);
        await folderRename(folder, from, p, false);
        return;
      }
      if (source.deleted || target.exists) return this.block(job);
      this.jobs.delete(from);
      job.from = to;
      job.via = undefined;
      this.jobs.set(to, job);
      this.save();
    } else if (source.exists) {
      p.folderSnapshotManager.setFolderMtime(from, Date.now());
      this.folderCreated(from);
      return;
    }
    await folderModify(folder, p, false);
  }

  private block(job: Intent) {
    if (job.blocked) return;
    job.blocked = true;
    this.save();
    showSyncNotice("云端路径已变化，已保留本地操作，请核对同步冲突：" + job.to, 8000);
  }

  private async replayFile(job: Intent, source: ResourceHead, target: ResourceHead, ready: () => boolean) {
    const p = this.p, vault = p.app.vault;
    const { from, to, via, sent, remove } = job;
    if (hasPendingDownloadCommit(p, from) && from !== to) return;
    const partial = hasPendingDownloadCommit(p, to);
    if (partial && partialDownloadNeedsReview(p, to)) return;
    const file = vault.getFileByPath(to);
    const known = (head: ResourceHead) => this.headMatch(head, job.base, sent);
    if (via && !source.exists && target.exists && known(target)) {
      const hash = target.contentHash ?? target.byteHash ?? job.base;
      this.ackMove(from, via, hash);
      if (!vault.getFileByPath(from)?.stat) p.fileHashManager.removeFileHash(from);
      if (hash) p.fileHashManager.setBaselineHash(via, hash);
      return;
    }
    if (partial) {
      if (remove || !(file instanceof TFile)) return;
      if (from === to) {
        // Only the existing crash recovery mechanism may replace partial bytes.
        await recoverInterruptedDownloads(p, to);
        return;
      }
      if (!known(source) || target.exists) return this.block(job);
      if (vault.getAbstractFileByPath(from) || await vault.adapter.exists(from) || !ready()) return;
      if (source.contentHash) p.fileHashManager.setBaselineHash(from, source.contentHash);
      await fileRename(file, from, p, false);
      return;
    }
    if (remove) {
      if (file?.stat || vault.getAbstractFileByPath(from) || this.cloudSkip(from) ||
          await vault.adapter.exists(from) || !ready()) return;
      if (!source.exists) {
        this.ackDelete(from);
        p.fileHashManager.removeFileHash(from);
        return;
      }
      if (!known(source)) return this.block(job);
      if (source.contentHash) p.fileHashManager.setBaselineHash(from, source.contentHash);
      await fileDeleteByPath(from, p);
      return;
    }
    if (!(file instanceof TFile) || !file.stat || isLargeBinarySyncRisk(file.stat.size, p)) return;
    const { mtime, size } = file.stat;
    const stable = () => ready() && vault.getFileByPath(to) === file &&
      file.stat?.mtime === mtime && file.stat.size === size;
    const bytes = await vault.readBinary(file);
    if (bytes.byteLength !== size || !stable()) return;
    const local = await hashArrayBuffer(bytes);
    if (!stable()) return;
    if (from !== to) {
      if (vault.getAbstractFileByPath(from) || await vault.adapter.exists(from) || !stable()) return;
      if (!source.exists && !source.deleted && !job.base && !target.exists) {
        this.ackMove(from, via ?? to);
        this.wake();
        return;
      }
      if (target.exists || !source.exists || (!known(source) && local !== source.contentHash)) return this.block(job);
      if (source.contentHash) p.fileHashManager.setBaselineHash(from, source.contentHash);
      await fileRename(file, from, p, false);
    } else if (source.exists && source.contentHash && local === source.contentHash) {
      p.fileHashManager.setFileHash(from, source.contentHash, mtime, size);
      if (p.pendingUploadHashes.get(from) === source.contentHash) {
        p.pendingUploadHashes.delete(from);
        p.localStorageManager.savePending("pendingUploadHashes", p.pendingUploadHashes);
      }
      this.jobs.delete(from);
      this.save();
    } else {
      if (source.exists && !known(source) && local !== source.contentHash) return this.block(job);
      if (source.exists && source.contentHash && (known(source) || local === source.contentHash)) {
        p.fileHashManager.setBaselineHash(from, source.contentHash);
      } else if (!source.exists) {
        p.fileHashManager.removeFileHash(from);
      }
      await fileModify(file, p, false, true);
    }
  }
}
