import { Platform, TFile, TFolder, normalizePath } from "obsidian";
import { $ } from "../../i18n/lang";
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
  vaultDelete,
  showSyncNotice,
} from "../utils/helpers";
import { noteDeleteByPath, noteModify, noteRename, recordMissingRenameSource, hasNoteUploadInFlight } from "./operator_note";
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
  revision?: string;
  deletedRevision?: string;
  manifest?: string;
}

function validPath(path: unknown): path is string {
  return typeof path === "string" && path.length > 0 && path === normalizePath(path) &&
    !path.split("/").some(part => !part || part === ".." || part === ".") && !/[\\:\0]/.test(path);
}

/** Server revision tokens: live "sha256:<hex>" and tombstone "deleted:<lastTime>". */
// 服务端版本号：存活 "sha256:<hex>" 与墓碑 "deleted:<lastTime>"。
const LIVE_REVISION = /^sha256:[0-9a-f]{64}$/;
const TOMBSTONE_REVISION = /^deleted:[1-9]\d*$/;
function isLiveRevision(value: unknown): value is string {
  return typeof value === "string" && LIVE_REVISION.test(value);
}
function isTombstoneRevision(value: unknown): value is string {
  return typeof value === "string" && TOMBSTONE_REVISION.test(value);
}
function tombstoneRevision(lastTime: unknown): string | undefined {
  return typeof lastTime === "number" && Number.isSafeInteger(lastTime) && lastTime > 0
    ? `deleted:${lastTime}` : undefined;
}

/** Attachment manifest "<byteSize>:<sha256 hex>" bound to a conflict choice. */
// 附件清单 "<字节数>:<sha256 十六进制>"，用于把冲突选择绑定到具体字节。
async function attachmentManifest(bytes: Uint8Array | ArrayBuffer): Promise<string> {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const copy = new Uint8Array(view.byteLength);
  copy.set(view);
  const digest = await crypto.subtle.digest("SHA-256", copy.buffer);
  return `${view.byteLength}:${Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("")}`;
}

/** Move a local attachment to trash using the vault deletion setting when available. */
// 按库的删除设置把本地附件移入回收站（无 trashFile 时退回删除）。
async function trashVaultItem(p: FastSync, file: TFile): Promise<void> {
  const manager = (p.app as unknown as { fileManager?: { trashFile?: (file: TFile) => Promise<void> } }).fileManager;
  if (typeof manager?.trashFile === "function") {
    await manager.trashFile(file);
    return;
  }
  await vaultDelete(p.app.vault, file);
}

// Chromium can lose several seconds of acknowledged localStorage writes on
// SIGKILL, including the final leg of a rename chain. Desktop snapshots live
// outside the vault. An atomic rename exposes either the old or the new plan.
// Chromium 在 SIGKILL 时可能丢失数秒内已确认的 localStorage 写入（包括改名链的最后一段）。
// 桌面快照存放在库外，原子改名只会暴露旧计划或新计划。
function desktopSnapshot(p: FastSync) {
  // Other plugins can expose window.require in a mobile WebView.
  if (!Platform.isDesktopApp) return;
  const appId = (p.app as { appId?: string }).appId;
  const host = window as Window & { require?: (id: string) => unknown };
  if (!appId || !host.require) return;
  const electron = host.require("electron") as { remote?: { app?: { getPath(name: string): string } } };
  const profile = electron.remote?.app?.getPath("userData");
  if (!profile) return;
  const fs = host.require("fs") as typeof import("fs");
  const path = host.require("path") as typeof import("path");
  const cryptoLib = host.require("crypto") as typeof import("crypto");
  const { api, apiToken, vault } = p.settings;
  const scope = cryptoLib.createHash("sha256").update(JSON.stringify([appId, api, apiToken, vault])).digest("hex");
  const dir = path.join(profile, "fast-note-sync-outbox");
  const target = path.join(dir, scope + ".json");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return {
    read: () => fs.existsSync(target) ? fs.readFileSync(target, "utf8") : undefined,
    append(data: string) { fs.appendFileSync(target, data, { mode: 0o600 }); },
    write(data: string) {
      const temp = target + ".tmp";
      fs.writeFileSync(temp, data, { mode: 0o600 });
      fs.renameSync(temp, target);
    },
  };
}

/**
 * Durable operation queue for notes, attachments and folders.
 * Persists one intent per original path per server/account/vault scope and reconciles
 * with server resource heads after restarts, timeouts or dropped receipts.
 * 笔记、附件与文件夹的统一持久化操作队列：按服务器、账号和库隔离保存每个原路径的意图，
 * 在重启、超时或回执丢失后按服务端资源头核对并恢复。
 */
export class SyncOutbox {
  private snapshot?: ReturnType<typeof desktopSnapshot>;
  private journalSize = 0;
  private checkpoint = false;
  private segment = 0;
  private tail = "";
  private epoch = "";
  // Only a choice for this exact job and bytes may be retried in this session.
  private readonly choices = new WeakMap<Intent, { revision: string; manifest: string; action: "delete" | "local" }>();
  private readonly resolving = new Set<string>();
  private key = "";
  private folderWait = new Map<string, number>();
  private jobs = new Map<string, Intent>();
  private timer?: number;
  private running = false;
  private delay = 1000;
  private readonly warned = new Set<string>();
  private stopped = false;
  private batching = false;
  private cachedScope?: { api: string; token: string; vault: string; key: string };
  // Android may kill the WebView before its localStorage batch reaches disk.
  // Commit each mutation to IndexedDB as a single transaction, including both
  // ends of a rename. Keep a debounced v1 snapshot for older plugin versions.
  // Android 可能在 localStorage 批量落盘前强杀 WebView。每次变更都以单个事务写入
  // IndexedDB（含改名两端）；旧版本插件仍读取防抖写入的 v1 快照副本。
  private mobile?: { db: IDBDatabase; key: string; pending: number; failed: boolean; copyFailure?: { error: unknown } };
  private legacyTimer?: number;
  private restoring = 0;
  private writes = 0;

  constructor(private p: FastSync) {}

  async prepareMobile() {
    const host = window as Window & { Capacitor?: { isNativePlatform?(): boolean } };
    const id = (this.p.app as { appId?: string }).appId;
    if (!id || !host.Capacitor?.isNativePlatform?.() || !host.indexedDB) return;
    const key = this.scope();
    if (this.mobile?.key === key) return;
    const turn = ++this.restoring;
    this.closeMobile();
    if (!this.p.settings.api || !this.p.settings.apiToken || !this.p.settings.vault) return;
    const baseline = this.writes;
    let db: IDBDatabase | undefined;
    try {
      const request = host.indexedDB.open("fns-queue-" + id + "-" + key, 1);
      db = await new Promise<IDBDatabase>((resolve, reject) => {
        request.onupgradeneeded = () => request.result.createObjectStore("operations");
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error ?? new Error("Cannot open mobile outbox"));
      });
      const read = db.transaction("operations").objectStore("operations").getAll();
      const rows = await new Promise<(Intent | null)[]>((resolve, reject) => {
        read.onsuccess = () => resolve(read.result as (Intent | null)[]);
        read.onerror = () => reject(read.error ?? new Error("Cannot load mobile outbox"));
      });
      if (turn !== this.restoring || key !== this.scope() || this.stopped) return;
      if (rows.length && baseline === this.writes) {
        this.key = "";
        this.load(JSON.stringify(rows.filter(Boolean)));
      } else this.load();
      this.mobile = { key, db, pending: 0, failed: false };
      db = undefined;
      if (!rows.length || baseline !== this.writes) this.writeMobile([]);
    } catch (e) {
      if (turn === this.restoring && key === this.scope()) this.warn("indexeddb-init", e);
      else dumpError("Sync outbox storage failure (stale indexeddb-init)", e);
    } finally { db?.close(); }
  }

  private legacyCopy() {
    if (this.legacyTimer !== undefined) window.clearTimeout(this.legacyTimer);
    this.legacyTimer = undefined;
    if (!this.mobile || this.key !== this.mobile.key) return;
    try {
      this.p.app.saveLocalStorage(this.key, this.jobs.size ? JSON.stringify([...this.jobs.values()]) : null);
      this.mobile.copyFailure = undefined;
    } catch (error) {
      // A later successful delta cannot prove that a previously failed write is safe.
      if (!this.mobile.failed && this.mobile.pending === 0) {
        dumpError("Sync outbox legacy copy failed (IndexedDB committed)", error);
      } else if (!this.mobile.failed) {
        // Wait for the outstanding transactions. An abort already raises the primary warning.
        this.mobile.copyFailure = { error };
      } else {
        dumpError("Sync outbox legacy copy failed after IndexedDB failure", error);
      }
    }
  }

  closeMobile() {
    if (this.legacyTimer !== undefined) this.legacyCopy();
    const active = this.mobile;
    if (active?.copyFailure && !active.failed) this.warn("legacy-copy-pending", active.copyFailure.error);
    active?.db.close();
    this.mobile = undefined;
  }

  private writeMobile(paths: string[]) {
    const active = this.mobile;
    if (!active || active.key !== this.key) return;
    let tx: IDBTransaction;
    try {
      tx = active.db.transaction("operations", "readwrite", { durability: "strict" });
    } catch (error) {
      active.failed = true;
      throw error;
    }
    active.pending++;
    tx.oncomplete = () => {
      active.pending--;
      if (this.mobile !== active || active.pending || active.failed || !active.copyFailure) return;
      dumpError("Sync outbox legacy copy failed (IndexedDB committed)", active.copyFailure.error);
      active.copyFailure = undefined;
    };
    tx.onabort = () => {
      if (this.mobile !== active) return;
      active.pending--;
      active.failed = true;
      active.copyFailure = undefined;
      this.warn("indexeddb-write", tx.error);
      this.legacyCopy();
    };
    try {
      const store = tx.objectStore("operations");
      if (!paths.length || !this.jobs.size) {
        store.clear();
        // An empty committed queue supersedes stale browser data.
        // 已提交的空队列覆盖浏览器里的过期数据。
        store.put(null, "");
        for (const job of this.jobs.values()) store.put(job, job.from);
      } else for (const path of paths) {
        const job = this.jobs.get(path);
        if (job) store.put(job, path);
        else store.delete(path);
      }
    } catch (error) {
      active.failed = true;
      tx.abort();
      throw error;
    }
    if (this.legacyTimer === undefined) this.legacyTimer = window.setTimeout(() => this.legacyCopy(), 500);
  }

  private scope() {
    const { api, apiToken, vault } = this.p.settings;
    const cached = this.cachedScope;
    if (cached && cached.api === api && cached.token === apiToken && cached.vault === vault) return cached.key;
    // Retain the original storage key so queued notes survive the upgrade.
    const key = "fns-note-outbox-v1-" + hashContent(JSON.stringify([api, apiToken, vault]));
    this.cachedScope = { api, token: apiToken, vault, key };
    return key;
  }

  private load(restored?: string) {
    const key = this.scope();
    if (this.key === key) return;
    if (this.mobile && this.mobile.key !== key) this.closeMobile();
    this.warned.clear();
    this.key = key;
    this.jobs.clear();
    this.folderWait.clear();
    try {
      this.snapshot = undefined;
      this.journalSize = this.segment = 0;
      this.checkpoint = false;
      this.epoch = this.tail = "";
      let disk: string | undefined;
      try {
        this.snapshot = desktopSnapshot(this.p);
        disk = this.snapshot?.read();
      } catch (error) { this.warn("desktop-read", error); }
      const saved: unknown = restored ?? disk ?? this.p.app.loadLocalStorage(key);
      if (!saved) return;
      if (typeof saved !== "string") throw Error("Invalid outbox");
      // Old snapshots contain one JSON array. New ones add newline-terminated
      // transactions. A crash before the final newline cannot publish half a move.
      // 旧快照是单个 JSON 数组；新快照追加换行分隔的事务，末尾换行未写完时不会发布半条操作。
      const lines = saved.split("\n");
      const first = JSON.parse(lines.shift()!) as Intent[] | { epoch: string; rows: Intent[] };
      const rows = Array.isArray(first) ? first : first.rows;
      if (!Array.isArray(rows)) throw Error("Invalid outbox");
      if (!Array.isArray(first)) {
        if (typeof first.epoch !== "string" || !/^[a-z0-9-]+$/.test(first.epoch)) throw Error("Invalid outbox epoch");
        this.epoch = first.epoch;
        for (let i = 0; ; i++) {
          const chunk: unknown = this.p.app.loadLocalStorage(this.segmentKey(i));
          if (typeof chunk !== "string") break;
          this.segment = i;
          this.tail = chunk;
          this.journalSize += chunk.length;
          lines.push(...chunk.trimEnd().split("\n"));
        }
      } else if (disk !== undefined && lines.length) {
        this.journalSize = saved.length - saved.indexOf("\n");
        this.checkpoint = !lines.pop();
      }
      const apply = (batch: (Intent | string)[]) => {
        for (const row of batch) {
          if (typeof row === "string") { this.jobs.delete(row); continue; }
          if (!row || !validPath(row.from) || !validPath(row.to) || (row.via !== undefined && !validPath(row.via)) ||
              [row.remove, row.changed, row.recreated].some(x => x !== undefined && typeof x !== "boolean") ||
              [row.base, row.sent, row.revision, row.deletedRevision, row.manifest].some(x => x !== undefined && typeof x !== "string")) continue;
          row.kind ??= "note";
          if (!["note", "file", "folder"].includes(row.kind) ||
              (row.retireTo !== undefined && (row.kind !== "folder" || !row.remove || !validPath(row.retireTo) || row.retireTo === row.from)) ||
              (row.kind !== "folder" && [row.from, row.to, row.via ?? row.to].some(path => fileKind(path) !== row.kind))) continue;
          this.jobs.set(row.from, row);
        }
      };
      apply(rows);
      for (const line of lines) {
        const changes = JSON.parse(line) as (Intent | string)[];
        if (!Array.isArray(changes)) throw Error("Invalid outbox delta");
        apply(changes);
      }
    } catch (e) {
      this.warn("restore", e);
    }
  }

  private warn(stage: string, error: unknown) {
    dumpError(`Sync outbox storage failure (${stage})`, error);
    if (this.warned.has(stage)) return;
    this.warned.add(stage);
    showSyncNotice("无法读写本地同步操作队列，请检查设备存储并保留本地笔记。", 8000);
  }

  private segmentKey(index: number) {
    return this.key + "-" + this.epoch + "-" + index;
  }

  // Small mobile queues keep the original representation. Larger queues
  // append bounded chunks and switch generations only after a full checkpoint.
  // 小队列保持原数组格式；大队列追加有界分片，只有完成全量检查点后才切换代。
  private store(changes: string[]) {
    const app = this.p.app;
    if (changes.length && this.jobs.size && this.journalSize < 512 * 1024 &&
        (this.snapshot ? this.checkpoint : !!this.epoch)) {
      const delta = JSON.stringify(changes.map(path => this.jobs.get(path) ?? path)) + "\n";
      if (this.snapshot) {
        try { this.snapshot.append(delta); }
        catch (error) {
          this.checkpoint = false;
          this.warn("desktop-append", error);
          this.store([]);
          return;
        }
      } else {
        const rotate = this.tail.length + delta.length > 4096;
        const index = this.segment + Number(rotate);
        const next = (rotate ? "" : this.tail) + delta;
        app.saveLocalStorage(this.segmentKey(index), next);
        this.segment = index;
        this.tail = next;
      }
      this.journalSize += delta.length;
      return;
    }
    const rows = [...this.jobs.values()];
    const oldEpoch = this.epoch;
    if (this.snapshot) {
      this.snapshot.write(JSON.stringify(rows) + "\n");
      this.checkpoint = true;
      if (oldEpoch || app.loadLocalStorage(this.key)) app.saveLocalStorage(this.key, null);
    } else {
      const epoch = rows.length > 32 ? Date.now().toString(36) + "-" + Math.random().toString(36).slice(2) : "";
      app.saveLocalStorage(this.key, rows.length ? JSON.stringify(epoch ? { epoch, rows } : rows) : null);
      this.epoch = epoch;
    }
    const last = this.segment;
    this.segment = this.journalSize = 0;
    this.tail = "";
    if (oldEpoch) {
      if (this.snapshot) this.epoch = "";
      for (let i = 0; i <= last; i++) app.saveLocalStorage(this.key + "-" + oldEpoch + "-" + i, null);
    }
  }

  private save(...changes: string[]) {
    if (this.batching || this.key !== this.scope() || this.stopped) return;
    try {
      this.writes++;
      if (this.mobile?.key === this.key) {
        try { this.writeMobile(changes); }
        catch (error) { this.warn("indexeddb-write", error); this.legacyCopy(); }
      } else this.store(changes);
    } catch (e) {
      this.warn("snapshot-write", e);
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
        this.save(job.from);
      }
      return;
    }
    if (sent && job.remove) { job.sent = sent; this.save(job.from); return; }
    if (sent) { job.sent = sent; job.changed = false; } else job.changed = true;
    this.choices.delete(job);
    job.blocked = false;
    job.remove = false;
    job.retireTo = undefined;
    this.jobs.set(job.from, job);
    this.save(job.from);
  }

  move(from: string, to: string, kind: Kind = fileKind(to)) {
    if (!this.writable(kind) || !this.allowed(from, kind) || !this.allowed(to, kind) || from === to) return;
    this.load();
    const pending = this.target(from) ?? this.jobs.get(from);
    // A parent move already retargeted the child. Obsidian subsequently
    // reports the same move from its intermediate (never uploaded) name.
    // 父目录移动已重定向子项后，Obsidian 会以从未上传过的中间路径再次上报同一移动。
    const owner = !pending && this.target(to);
    if (owner && owner.kind === kind && owner.from !== to && !owner.remove &&
        (kind === "folder" ? this.p.folderSnapshotManager.getMtime(from) == null : !this.p.fileHashManager.getPathHash(from))) return;
    const job = pending ?? this.create(from, kind);
    if (job.kind !== kind) return;
    if (job.to !== from && job.to !== to) return;
    if (kind === "file") {
      const partial = movePartialDownload(this.p, from, to);
      if (partial) job.base = partial.contentHash;
    }
    job.to = to;
    this.choices.delete(job);
    job.blocked = false;
    job.remove = false;
    job.retireTo = undefined;
    this.jobs.set(job.from, job);
    this.save(job.from);
  }

  sending(from: string, to: string) {
    this.load();
    const job = this.jobs.get(from);
    if (job) { job.via = to; this.save(from); }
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
    if (kind !== "folder" && job.from === path && !job.via && !job.base && !job.sent && !job.revision) {
      // A never-sent draft cannot authorize deleting an unseen remote note.
      this.jobs.delete(path);
      this.save(job.from);
      return;
    }
    this.choices.delete(job);
    job.blocked = false;
    job.remove = true;
    job.retireTo = retireTo ?? job.retireTo;
    this.jobs.set(job.from, job);
    this.save(job.from);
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

  // A page can report the source tombstone before our rename ACK arrives.
  // The replacement belongs to a separate operation. Let replay verify both
  // heads first; only the matching tombstone authorizes the new create.
  // 页面可能先于改名 ACK 上报源路径墓碑；重建属于独立操作，先让重放核对两端，
  // 只有墓碑版本号匹配时才授权新的创建。
  deferRecreatedDelete(path: string, lastTime?: number) {
    if (!this.writable("note") || !this.enabled("note")) return false;
    this.load();
    const job = this.jobs.get(path);
    if (!job || job.kind !== "note" || job.remove) return false;
    if (job.recreated && job.via && job.to !== path) { this.wake(); return true; }
    const tombstone = tombstoneRevision(lastTime);
    return !!tombstone && job.to === path && !!job.revision && job.revision === tombstone;
  }

  retryManifest(path: string) {
    const job = this.jobs.get(path);
    return job?.kind === "file" && job.deletedRevision && !job.remove && job.to === path
      ? job.manifest : undefined;
  }

  ackEdit(path: string, hash: string, confirmedManifest?: string, revision?: string) {
    this.load();
    const job = this.jobs.get(path);
    if (!job || (job.sent && job.sent !== hash)) return;
    if (job.deletedRevision) {
      // A late ACK must not resolve a new conflict or erase a subsequent edit.
      if (job.blocked) return;
      if (!confirmedManifest || confirmedManifest !== job.manifest) job.changed = true;
      job.deletedRevision = job.manifest = undefined;
      job.blocked = false;
      this.p.statusBarManager?.updateConflictBadge?.();
    }
    if (revision !== undefined) job.revision = isLiveRevision(revision) ? revision : undefined;
    job.base = hash;
    job.sent = undefined;
    if (job.from === job.to && !job.via && !job.remove && !job.changed) this.jobs.delete(path);
    this.save(path);
  }

  ackDelete(path: string) {
    this.load();
    const job = this.jobs.get(path);
    this.folderWait.delete(path);
    if (job?.remove) { this.retireSent(job); this.jobs.delete(path); this.save(path); }
  }

  ackMove(from: string, to: string, hash?: string, revisionAfterMove?: string, retiredRevision?: string) {
    this.load();
    const job = this.jobs.get(from);
    if (!job || (job.via ?? job.to) !== to) return;
    this.folderWait.delete(to);
    this.jobs.delete(from);
    this.retireSent(job);
    if (job.recreated && this.p.app.vault.getFileByPath(from)?.stat && job.to !== from) {
      this.jobs.set(from, {
        kind: job.kind, from, to: from, changed: true,
        revision: isTombstoneRevision(retiredRevision) ? retiredRevision : undefined,
      });
      this.wake();
    }
    job.recreated = undefined;
    job.from = to;
    // The destination keeps the revision the server acknowledged; a later
    // edit must build on it rather than the old path's state.
    // 目标路径保存服务端确认的版本号，后续编辑必须基于它而不是旧路径状态。
    job.revision = isLiveRevision(revisionAfterMove) ? revisionAfterMove : undefined;
    job.base = hash ?? job.base;
    job.via = job.sent = undefined;
    if (job.kind !== "folder" || job.remove || job.to !== to) this.jobs.set(to, job);
    this.save(from, to);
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
      this.save(path);
    }
  }

  // A recorded conflict takes ownership of both versions and the decision to retry.
  conflict(path: string) {
    this.load();
    const job = this.target(path) ?? this.jobs.get(path);
    if (job) { this.retireSent(job); this.jobs.delete(job.from); this.save(job.from); }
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
    const ready = () => active() && !this.resolving.has(from) && this.jobs.get(from) === job && job.to === to && job.via === via &&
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
    const choice = this.choices.get(job);
    if (choice && kind === "file" && from === to && !via && !remove && job.blocked &&
        job.deletedRevision === choice.revision && job.manifest === choice.manifest) {
      const connection = p.websocket.ws;
      const ok = await this.resolveAttachment({ path: from, ...choice }, choice.action);
      if (ok || (active() && connection === p.websocket.ws)) {
        this.choices.delete(job);
        if (!ok) showSyncNotice($("ui.conflict.attachment_retry"), 5000);
      }
      if (ok || !ready()) return;
    } else if (choice) this.choices.delete(job);
    if (kind === "folder" && (this.folderWait.get(via ?? to) ?? 0) > Date.now()) return;
    const heads = await this.getHeads(kind, paths);
    const source = heads.get(from), target = heads.get(via ?? to);
    if (!ready() || !source || !target || (retireTo && !heads.get(retireTo)?.exists)) return;
    if (kind === "folder") return this.replayFolder(job, source, target, ready);
    // Older clients sometimes enqueued the same child once per intermediate
    // directory. Only discard a leg with no local or remote origin and no
    // evidence it was ever submitted. A real move/delete or a tombstone wins.
    // 旧客户端有时会按每个中间目录重复入队同一子项。仅丢弃既无本地/远端来源、
    // 也没有提交迹象的草稿腿；真实移动/删除或墓碑始终保留。
    const draftMove = from !== to && !via && !sent && !remove && !job.recreated && !job.base &&
        !source.exists && !source.deleted && source.revision === "absent";
    if (draftMove && !p.app.vault.getAbstractFileByPath(from) && !await p.app.vault.adapter.exists(from) && ready()) {
      const owner = this.jobs.get(to);
      const duplicate = owner && owner.kind === kind && owner.to === to && owner.changed &&
        !owner.remove && !owner.via && target.exists && p.app.vault.getFileByPath(to)?.stat;
      const file = p.app.vault.getFileByPath(to);
      const mtime = file?.stat.mtime, size = file?.stat.size;
      let settled = false;
      if (!duplicate && !owner && job.blocked && target.exists && file instanceof TFile) {
        if (kind === "note") {
          const local = await hashContentAsync(await p.app.vault.read(file));
          settled = !!target.contentHash && target.contentHash === local;
        } else if (!isLargeBinarySyncRisk(file.stat.size, p)) {
          const local = await hashArrayBuffer(await p.app.vault.readBinary(file));
          settled = (!!target.contentHash && target.contentHash === local) ||
            (!!target.byteHash && target.byteHash === local);
        }
        if (settled && (file !== p.app.vault.getFileByPath(to) || mtime !== file.stat.mtime || size !== file.stat.size)) {
          settled = false;
        }
      }
      if (!ready()) return;
      const vanished = !job.changed && !target.exists && !target.deleted && target.revision === "absent" &&
        !p.app.vault.getAbstractFileByPath(to) && !await p.app.vault.adapter.exists(to);
      if ((duplicate || settled || vanished) && ready() && !p.app.vault.getAbstractFileByPath(from) &&
          !job.recreated && !job.base &&
          (duplicate || settled || (!job.changed && !p.app.vault.getAbstractFileByPath(to)))) {
        this.jobs.delete(from);
        this.save(from);
        this.wake();
        return;
      }
    }
    if (!ready()) return;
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
      this.ackMove(from, via, hash, target.revision);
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
      // A previous client may have resolved the replacement manually after
      // losing the rename ACK. Retire only if both current files are confirmed.
      // 旧版客户端可能在丢失改名回执后手动处理了重建文件；仅在确认两端当前文件后退役队列项。
      if (job.recreated && via === to && entry?.stat && source.exists && target.exists &&
          target.contentHash === local && source.contentHash) {
        const { mtime: modified, size: length } = entry.stat;
        const original = await hashContentAsync(await p.app.vault.read(entry));
        if (!ready() || entry !== p.app.vault.getFileByPath(from) || entry.stat?.mtime !== modified ||
            entry.stat.size !== length || file !== p.app.vault.getFileByPath(to) ||
            file.stat?.mtime !== mtime || file.stat.size !== size) return;
        if (source.contentHash === original) {
          this.jobs.delete(from);
          this.save(from);
          return;
        }
      }
      const replacement = job.recreated && entry?.stat && entry !== file && source.exists &&
        matches(source.contentHash) ? entry : undefined;
      if (!replacement && (entry?.stat || await vault.adapter.exists(from))) return;
      if (!ready() || file !== vault.getFileByPath(to)) return;
      if (!source.exists && !source.deleted && !job.base && !target.exists) {
        this.ackMove(from, via ?? to);
        this.wake();
        return;
      }
      // A peer already removed/moved the source. Never submit a tombstone
      // as the base of a rename, or silently recreate it as a second note.
      // 其他设备已删除/移动源路径时，绝不以墓碑作为改名基准，也不静默重建出第二篇笔记。
      if (!source.exists) {
        if (target.exists || (via && via !== to)) return this.block(job);
        const current = () => ready() && !job.remove && file === vault.getFileByPath(to) &&
          file.stat?.mtime === mtime && file.stat.size === size;
        if (current()) await recordMissingRenameSource(p, to, target.revision, current);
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
      this.save(from);
    } else {
      if (source.exists && source.contentHash && (matches(job.base) || matches(sent))) {
        p.fileHashManager.setBaselineHash(from, source.contentHash);
      } else if (!source.exists) {
        p.fileHashManager.removeFileHash(from);
      }
      // Pass the server revision only when it matches local bytes or the exact
      // tombstone recorded for a deliberate recreation; otherwise CommitSession
      // rejects the write with a conflict.
      // 仅当版本号与本地字节一致，或是重建记录的那条墓碑时才显式传入；
      // 其余情况交由 CommitSession 以冲突拒绝写入。
      let revision: string | undefined;
      if (source.exists) {
        if (source.contentHash && (matches(job.base) || matches(sent) || local === source.contentHash) &&
            isLiveRevision(source.revision)) revision = source.revision;
      } else if (source.deleted && job.revision === source.revision && isTombstoneRevision(source.revision)) {
        revision = source.revision;
      }
      const current = () => ready() && file === vault.getFileByPath(to) &&
        file.stat?.mtime === mtime && file.stat.size === size;
      await noteModify(file, p, false, revision ? { baseHash: revision, current } : undefined);
    }
  }

  // The server only retires empty folders. Persist all legs of a populated
  // folder move together before handing the individual events to Obsidian.
  moveFolder(folder: TFolder, from: string) {
    const to = folder.path;
    if (!this.writable("folder") || !this.allowed(from, "folder") || !this.allowed(to, "folder") || from === to) return false;
    this.load();
    // Obsidian emits a separate rename for every descendant. The parent
    // already owns both legs, including empty leaves. Do not convert its
    // deferred cleanup into a rename against a newly created target.
    // Obsidian 会为每个子项单独发改名事件；父目录已拥有两端（含空叶子），
    // 不要把它的延迟清理转成针对新建目标的改名。
    const planned = this.jobs.get(from);
    if (planned?.kind === "folder" && planned.remove && planned.retireTo === to) return true;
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
    let removed = false;
    for (const job of this.jobs.values()) {
      if (job.kind !== "folder" || !job.remove || (path !== job.from && !path.startsWith(job.from + "/"))) continue;
      this.folderWait.delete(job.from);
      this.jobs.delete(job.from);
      removed = true;
    }
    if (removed) this.save();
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
    this.save(path);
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
      this.save(from, to);
    } else if (source.exists) {
      p.folderSnapshotManager.setFolderMtime(from, Date.now());
      this.folderCreated(from);
      return;
    }
    await folderModify(folder, p, false);
  }

  rememberAttachment(item: { path: string; revision: string; manifest: string }, action?: "local" | "delete") {
    this.load();
    const job = this.jobs.get(item.path);
    if (!job || this.resolving.has(item.path) || job.kind !== "file" || !job.blocked || job.remove ||
        job.to !== item.path || job.via || job.manifest !== item.manifest || job.deletedRevision !== item.revision) return false;
    if (!action) return this.choices.delete(job);
    if (!this.writable("file") || !this.allowed(item.path, "file")) return false;
    this.choices.set(job, { revision: item.revision, manifest: item.manifest, action });
    this.wake();
    return true;
  }

  attachmentConflicts() {
    this.load();
    return [...this.jobs.values()].filter(job => job.kind === "file" && job.from === job.to &&
      !job.remove && !job.via && job.blocked && isTombstoneRevision(job.deletedRevision) && !!job.manifest)
      .map(job => {
        const saved = this.choices.get(job);
        const action = saved && saved.revision === job.deletedRevision && saved.manifest === job.manifest ? saved.action : undefined;
        return { path: job.from, revision: job.deletedRevision!, manifest: job.manifest!, ...(action && { action }) };
      });
  }

  // A choice is valid for this exact conflict only. Do not authorize a
  // later upload or apply an old delete to a replacement at the same path.
  // 选择只对当前这个冲突有效：不会授权之后的任意上传，也不会把旧删除套用到同路径的新文件。
  async resolveAttachment(item: { path: string; revision: string; manifest: string }, choice: "local" | "delete") {
    this.load();
    const { path, revision, manifest } = item;
    const job = this.jobs.get(path), p = this.p, key = this.key;
    const file = p.app.vault.getFileByPath(path);
    if (!job || !(file instanceof TFile) || this.resolving.has(path) || !isTombstoneRevision(revision) ||
        !manifest || isLargeBinarySyncRisk(file.stat.size, p)) return false;
    const { size, mtime } = file.stat, socket = p.websocket.ws;
    const current = () => key === this.scope() && this.jobs.get(path) === job && job.kind === "file" &&
      job.to === path && !job.via && !job.remove && job.blocked === true && job.deletedRevision === revision &&
      job.manifest === manifest && this.writable("file") && this.allowed(path, "file") && !p.isSyncing &&
      p.websocket.isAuth && socket === p.websocket.ws && !hasPendingDownloadCommit(p, path) &&
      p.app.vault.getFileByPath(path) === file && file.path === path && file.stat.mtime === mtime && file.stat.size === size;
    if (!current()) return false;
    this.resolving.add(path);
    try {
      const head = (await this.getHeads("file", [path])).get(path);
      if (!current() || !head?.deleted || head.exists || head.revision !== revision) return false;
      if (choice === "local") {
        if (await attachmentManifest(await p.app.vault.readBinary(file)) !== manifest || !current()) return false;
        return !!(await fileModify(file, p, false, true, { baseHash: revision, current }));
      }
      if (choice !== "delete") return false;
      return await p.lockManager.withLock(path, async () => {
        if (!current() || await attachmentManifest(await p.app.vault.readBinary(file)) !== manifest || !current()) return false;
        p.addIgnoredFile(path);
        try {
          await trashVaultItem(p, file);
          if (key !== this.scope() || this.jobs.get(path) !== job || p.app.vault.getAbstractFileByPath(path) ||
              await p.app.vault.adapter.exists(path) || key !== this.scope() || this.jobs.get(path) !== job ||
              p.app.vault.getAbstractFileByPath(path)) return false;
          this.jobs.delete(path);
          this.save(path);
          p.fileHashManager.removeFileHash(path);
          p.lastSyncMtime.delete(path);
          if (p.pendingUploadHashes.delete(path)) p.localStorageManager.savePending("pendingUploadHashes", p.pendingUploadHashes);
          return true;
        } finally { p.removeIgnoredFile(path); }
      });
    } finally {
      this.resolving.delete(path);
      this.wake();
      p.statusBarManager?.updateConflictBadge?.();
    }
  }

  private block(job: Intent) {
    if (job.blocked) return;
    job.blocked = true;
    this.save(job.from);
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
      this.ackMove(from, via, hash, target.revision);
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
    if (from === to && !via && source.deleted && !source.exists && isTombstoneRevision(source.revision)) {
      const manifest = await attachmentManifest(bytes);
      if (!stable()) return;
      if (job.blocked && job.deletedRevision === source.revision && job.manifest === manifest) return;
      job.deletedRevision = source.revision;
      job.manifest = manifest;
      job.blocked = false;
      this.block(job);
      p.statusBarManager?.updateConflictBadge?.();
      return;
    }
    if (job.deletedRevision) {
      job.deletedRevision = job.manifest = undefined;
      job.blocked = false;
      this.save(from);
      p.statusBarManager?.updateConflictBadge?.();
    }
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
      this.save(from);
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
