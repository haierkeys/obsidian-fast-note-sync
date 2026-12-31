import type FastSync from "../../main";
import type { ConfigSyncData, FileSyncData, FolderSyncData, NoteSyncData, SnapFile, SnapFolder } from "../utils/types";
import type { StructuredMessageData } from "./websocket_types";
import { generateUUID, hashArrayBuffer, hashContent } from "../utils/helpers";

import { getSyncRuntime } from "./sync_runtime";

type Kind = "Note" | "File" | "Folder" | "Setting";
type Body = Record<string, unknown>;
type Intent = Body & { path: string; vault: string; context?: string };
export interface ResourceHead {
  lastTime?: number;
  mtime?: number;
  path: string;
  exists: boolean;
  deleted: boolean;
  revision: string;
  contentHash?: string;
  byteHash?: string;
}
type Head = ResourceHead;
type Wire = (action: string, data: Body, cancelled: () => boolean, sent: () => void) => Promise<unknown>;
type Pending = { action: string; path?: string; finish: (response?: StructuredMessageData) => void };

const mutations = /^(Note|File|Folder|Setting)(Modify|UploadCheck|Delete|Rename)$/;
const live = /^sha256:[0-9a-f]{64}$/;
const deleted = /^deleted:[1-9]\d*$/;
const FOLDER_NOT_EMPTY_RETRY_DELAYS_MS = [300, 600, 1200, 2000];
const RECENT_DESCENDANT_DELETE_TTL_MS = 15000;
function revision(value: unknown): value is string {
  return typeof value === "string" && (value === "absent" || live.test(value) || deleted.test(value));
}

function isFolderNotEmptyError(error: unknown): boolean {
  if (!(error instanceof CommitError)) return false;
  const conflict = error.frame.data?.conflict as Body | undefined;
  return error.frame.code === 441 && conflict?.cause === "folder_not_empty";
}

function matches(head: Head, baseline: string | null): boolean {
  return head.exists && !head.deleted && !!baseline && (head.contentHash === baseline || head.byteHash === baseline);
}

export function negotiateCommits(data: Body | null | undefined) {
  const block = data?.commitProtocol as Body | undefined;
  const available = data?.protocolVersion === 3 && data.resourceHeads === true && data.clientOpId === true &&
    block?.enabled === true && block.version === 1;
  const note = available && block?.note === true;
  const resource = available && block?.resource === true;
  const blocked = (!note && block?.requireNoteCommit === true) || (!resource && block?.requireResourceCommit === true);
  return { note, resource, blocked };
}

/** A session never carries hydrated revisions or outstanding operations across socket/account changes. */
export class CommitSession {
  private pending = new Map<string, Pending>();
  private queued = new Map<string, Promise<void>>();
  // A receipt belongs only to the immediately preceding queued job, never a later session.
  private noteReceipts = new WeakMap<Promise<void>, { path: string; revision: string; hash: string }>();
  private renames = new Set<Intent>();
  private movedInRound = new Set<string>();
  private moveContext?: string | null;
  private queuedDeletes = new Map<string, Set<Promise<void>>>();
  private recentDescendantDeleteAt = new Map<string, number>();
  private retryTimers = new Set<{ timer: number; wake: () => void }>();
  private tombstones = new Map<string, string>();
  private closed = false;
  private readonly scope: string;

  constructor(private plugin: FastSync, readonly capabilities: ReturnType<typeof negotiateCommits>, private wire: Wire) {
    this.scope = this.identity();
  }

  private identity() {
    const { api, apiToken, vault } = this.plugin.settings;
    return JSON.stringify([api, apiToken, vault]);
  }

  private current(context?: string) {
    return !this.closed && this.plugin.websocket.isAuth && this.scope === this.identity() &&
      (!context || context === this.plugin.syncState.activeSyncContext);
  }

  close() {
    this.closed = true;
    for (const op of this.pending.values()) op.finish();
    for (const entry of Array.from(this.retryTimers)) {
      window.clearTimeout(entry.timer);
      entry.wake();
    }
    this.retryTimers.clear();
    this.queued.clear();
    this.renames.clear();
    this.movedInRound.clear();
    this.queuedDeletes.clear();
    this.recentDescendantDeleteAt.clear();
    this.tombstones.clear();
  }

  private rememberMove(source: string) {
    const context = this.plugin.syncState.activeSyncContext;
    if (!context) return;
    if (context !== this.moveContext) this.movedInRound.clear();
    this.moveContext = context;
    this.movedInRound.add(source);
  }

  hasPendingRename(path: string) {
    if (this.moveContext && this.moveContext === this.plugin.syncState.activeSyncContext &&
        this.movedInRound.has(path) && !this.plugin.app.vault.getAbstractFileByPath(path)) return true;
    for (const move of this.renames) {
      if (move.path === path || move.oldPath === path) return true;
    }
    return false;
  }

  private markAncestorsDeleted(path: string) {
    if (!path || !path.includes("/")) return;
    const now = Date.now();
    const parts = path.split("/").filter(Boolean);
    for (let i = 1; i < parts.length; i++) {
      this.recentDescendantDeleteAt.set(parts.slice(0, i).join("/"), now);
    }
    if (this.recentDescendantDeleteAt.size > 512) {
      const cutoff = now - RECENT_DESCENDANT_DELETE_TTL_MS;
      for (const [key, ts] of this.recentDescendantDeleteAt) {
        if (ts < cutoff) this.recentDescendantDeleteAt.delete(key);
      }
    }
  }

  private hasPendingDescendantDeletes(folderPath: string): boolean {
    const prefix = folderPath + "/";
    for (const key of this.queuedDeletes.keys()) {
      if (key.startsWith(prefix)) return true;
    }
    return false;
  }

  private hadRecentDescendantDelete(folderPath: string): boolean {
    const ts = this.recentDescendantDeleteAt.get(folderPath);
    return typeof ts === "number" && Date.now() - ts <= RECENT_DESCENDANT_DELETE_TTL_MS;
  }

  private async waitForDescendantDeletes(folderPath: string, context?: string) {
    const prefix = folderPath + "/";
    while (!this.closed && this.current(context)) {
      const pending: Promise<void>[] = [];
      for (const [key, jobs] of this.queuedDeletes) {
        if (key.startsWith(prefix)) pending.push(...jobs);
      }
      if (!pending.length) return;
      await Promise.allSettled(pending);
    }
  }

  private sleepRetry(ms: number): Promise<void> {
    return new Promise(resolve => {
      if (this.closed) { resolve(); return; }
      const entry = {
        timer: 0,
        wake: () => {
          this.retryTimers.delete(entry);
          resolve();
        },
      };
      entry.timer = window.setTimeout(entry.wake, ms);
      this.retryTimers.add(entry);
    });
  }

  accepts(action: string) {
    const kind = mutations.exec(action)?.[1];
    return kind && (kind === "Note" ? this.capabilities.note : this.capabilities.resource);
  }

  /** Match both owner and operation. Duplicate, cross-vault or late ACKs must not consume a newer send. */
  receive(action: string, frame: StructuredMessageData): boolean {
    if (action !== "ResourceHeadsAck" && !/^(Note|File|Setting|Folder)Commit(Delete|Rename)?Ack$/.test(action)) return false;
    if (!this.current() || frame.vault !== this.plugin.settings.vault) return true;
    const id = action === "ResourceHeadsAck" ? frame.context : frame.data?.clientOpId;
    const pending = typeof id === "string" && this.pending.get(id);
    if (pending && pending.action === action && (!pending.path || pending.path === frame.data?.path)) pending.finish(frame);
    return true;
  }

  private request(action: string, data: Body, context?: string, sent?: () => void, invalid?: () => boolean): Promise<StructuredMessageData> {
    const id = String(data.clientOpId ?? data.context);
    if (this.pending.has(id) || !this.current(context)) throw Error("Inactive sync operation");
    return new Promise((resolve, reject) => {
      const finish = (frame?: StructuredMessageData) => {
        if (this.pending.get(id)?.finish !== finish) return;
        window.clearTimeout(timer);
        this.pending.delete(id);
        if (frame && this.current(context)) resolve(frame);
        else reject(Error("Sync operation cancelled or timed out"));
      };
      const timer = window.setTimeout(finish, action === "FileCommit" ? 600000 : action === "ResourceHeads" ? 10000 : 30000);
      this.pending.set(id, { action: action + "Ack", path: typeof data.path === "string" ? data.path : undefined, finish });
      const cancelled = () => !this.current(context) || !this.pending.has(id) || !!invalid?.() ||
        (action !== "ResourceHeads" && this.plugin.settings.readonlySyncEnabled);
      let buffered = false;
      void this.wire(action, data, cancelled, () => { buffered = true; sent?.(); })
        .then(() => { if (!buffered) finish(); }, () => finish());
    });
  }

  private async heads(kind: Kind, paths: string[], context?: string) {
    const result = new Map<string, Head>();
    for (let i = 0; i < paths.length; i += 200) {
      const chunk = Array.from(new Set(paths.slice(i, i + 200)));
      const frame = await this.request("ResourceHeads", {
        vault: this.plugin.settings.vault, kind: kind.toLowerCase(), paths: chunk, context: "rh-" + generateUUID(),
      }, context);
      const body = frame.data;
      if (!frame.status || frame.code <= 0 || frame.code >= 300 || body?.kind !== kind.toLowerCase() || !Array.isArray(body.items)) throw Error("Resource heads unavailable");
      const expected = new Set(chunk);
      for (const item of body.items as Head[]) {
        if (!item || !expected.delete(item.path) || !revision(item.revision) ||
            typeof item.exists !== "boolean" || typeof item.deleted !== "boolean" ||
            (item.deleted ? item.exists || !deleted.test(item.revision) : item.exists ? !live.test(item.revision) : item.revision !== "absent")) {
          throw Error("Invalid resource heads");
        }
        result.set(item.path, item);
      }
      if (expected.size) throw Error("Incomplete resource heads");
    }
    return result;
  }

  /** Expose resource heads to the persistent outbox for recovery reconciliation. */
  async resourceHeads(kind: "note" | "file" | "folder" | "setting", paths: string[], context?: string): Promise<Map<string, ResourceHead>> {
    const title = kind === "note" ? "Note" : kind === "file" ? "File" : kind === "setting" ? "Setting" : "Folder";
    return this.heads(title, paths, context);
  }

  private baseline(kind: Kind, path: string) {
    if (kind === "Folder") return null;
    return (kind === "Setting" ? this.plugin.configHashManager : this.plugin.fileHashManager).getPathHash(path);
  }

  // Obsidian can briefly return a stale TFile with no stat after a move.
  private async absentSource(kind: Kind, path: string) {
    const vault = this.plugin.app.vault;
    const entry = vault.getAbstractFileByPath(path);
    if (!entry) return true;
    if (kind !== "Note" || !("stat" in entry) || entry.stat) return false;
    return !await vault.adapter.exists(path).catch(() => true) && !entry.stat && vault.getAbstractFileByPath(path) === entry;
  }

  /** Retry only the failed precondition. Never adopt a live destination or unseen source edit. */
  private async retryRename(kind: Kind, data: Intent, body: Body, result: StructuredMessageData, invalid?: () => boolean) {
    const vault = this.plugin.app.vault;
    const source = String(data.oldPath);
    const target = vault.getAbstractFileByPath(data.path);
    const original = vault.getAbstractFileByPath(source);
    const current = () => this.current(data.context) && !invalid?.() && this.plugin.settings.syncEnabled &&
      !this.plugin.settings.readonlySyncEnabled && vault.getAbstractFileByPath(source) === original && (!original || ("stat" in original && !original.stat)) &&
      target && vault.getAbstractFileByPath(data.path) === target;
    for (let attempt = 0; attempt < 2 && current(); attempt++) {
      const conflict = result.data?.conflict as Body | undefined;
      if ((result.code !== 441 && result.code !== 530) || !conflict || !revision(conflict.revision)) break;
      if (conflict.kind && conflict.kind !== kind.toLowerCase()) break;
      if (conflict.cause === "target_exists" && conflict.path === data.path && conflict.deleted === true && !conflict.exists &&
          deleted.test(conflict.revision) && conflict.revision !== body.targetBaseHash) {
        body = { ...body, targetBaseHash: conflict.revision };
      } else if (kind === "Note" && conflict.cause === "modified" && conflict.path === source &&
          !conflict.deleted && live.test(conflict.revision) && conflict.revision !== body.baseHash && !conflict.contentOmitted &&
          typeof conflict.content === "string") {
        const file = vault.getFileByPath(data.path);
        if (!file?.stat || file !== target || this.plugin.syncState.conflictedPaths.has(data.path)) break;
        const { mtime, size } = file.stat;
        const unchanged = this.plugin.fileHashManager.scanGuard?.(file);
        const local = await vault.read(file).catch(() => undefined);
        if (local !== conflict.content || !current() || unchanged?.() === false ||
            mtime !== file.stat?.mtime || size !== file.stat.size) break;
        // The rename ACK must install the verified source bytes, not a stale cached baseline.
        const pending = this.plugin.pendingNoteRenames.get(data.path);
        if (pending?.oldPath !== source) break;
        Object.assign(pending, { contentHash: hashContent(conflict.content), mtime, size });
        body = { ...body, baseHash: conflict.revision };
      } else break;
      if (!await this.absentSource(kind, source) || !current()) break;
      body.clientOpId = generateUUID();
      result = await this.request(kind + "CommitRename", body, data.context, undefined, () => !current());
    }
    return result;
  }

  private async commit(action: string, data: Intent, head?: Head, sent?: () => void, invalid?: () => boolean, emitConflict = true) {
    const [, domain, op] = mutations.exec(action)!;
    const kind = domain as Kind;
    const path = data.path;
    const source = op === "Rename" ? String(data.oldPath) : path;
    const structural = op === "Delete" || op === "Rename";
    const key = kind + ":" + source;
    const baseline = data.isConflictResolved && typeof data.baseHash === "string" ? data.baseHash : this.baseline(kind, source);
    let baseHash = data.baseHash;
    if (!revision(baseHash)) {
      head ??= (await this.heads(kind, [source], data.context)).get(source)!;
      if (invalid?.()) throw Error("Operation cancelled");
      if (op === "Delete" && !head.exists && this.current(data.context)) {
        if (head.deleted) this.tombstones.set(key, head.revision);
        sent?.();
        return { status: true, code: 1, context: data.context, vault: data.vault, data: { path, revision: head.revision } } as StructuredMessageData;
      }
      // Never adopt the observed remote revision when it diverges from the last synchronized bytes.
      const matched = kind === "Folder" ? op !== "Modify" : matches(head, baseline);
      baseHash = head.exists && matched ? head.revision : this.tombstones.get(key) ?? "absent";
      if (structural && !live.test(String(baseHash))) baseHash = "sha256:" + "0".repeat(64);
    }

    const wireAction = kind + "Commit" + (structural ? op : "");
    const body: Body = { vault: data.vault, path, context: data.context, baseHash, clientOpId: data.clientOpId ?? generateUUID() };
    if (op === "Rename") {
      body.oldPath = source;
      body.targetBaseHash = data.targetBaseHash ?? this.tombstones.get(kind + ":" + path) ?? "absent";
    } else if (!structural) {
      body.pathHash = hashContent(path);
      body.mtime = Number(data.mtime) || Date.now();
      body.ctime = Number(data.ctime) || body.mtime;
      if (kind === "File") {
        const bytes = await this.plugin.app.vault.adapter.readBinary(path);
        const hash = await hashArrayBuffer(bytes);
        if (hash !== data.contentHash || bytes.byteLength !== data.size) throw Error("Attachment changed before commit");
        const digest = await crypto.subtle.digest("SHA-256", bytes);
        body.content = bytes.byteLength + ":" + Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
        body.contentHash = hash;
      } else if (kind !== "Folder") {
        if (typeof data.content !== "string") throw Error("Missing content");
        body.content = data.content;
        body.contentHash = hashContent(data.content);
        if (kind === "Note" && body.contentHash !== data.contentHash) throw Error("Note changed before commit");
      }
    }

    if (data.vault !== this.plugin.settings.vault || this.plugin.settings.readonlySyncEnabled) throw Error("Invalid write scope");
    let result = await this.request(wireAction, body, data.context, sent, invalid);
    if (op === "Rename" && (result.code === 441 || result.code === 530)) {
      result = await this.retryRename(kind, data, body, result, invalid);
    }
    if (!result.status || result.code <= 0 || result.code >= 300) {
      if (emitConflict && (result.code === 441 || result.code === 530)) this.plugin.websocket.emit(kind + "CommitConflict", result.data);
      throw new CommitError(result);
    }
    const rev = result.data?.revision;
    if (!revision(rev) || (op === "Delete" ? !deleted.test(rev) : !live.test(rev))) throw Error("Invalid commit revision");
    if (op === "Delete") this.tombstones.set(key, rev);
    else this.tombstones.delete(kind + ":" + path);
    return result;
  }

  /** Serialize edits on the same path so FIFO config/file snapshots still refer to the right intent. */
  send(action: string, data: Intent, after: (() => void) | undefined, dispatch: (action: string, frame: StructuredMessageData) => void,
       invalid?: () => boolean, uploadMoved?: () => Promise<void>) {
    const key = data.path;
    const isDelete = action.endsWith("Delete");
    if (isDelete) this.markAncestorsDeleted(key);
    const source = action.endsWith("Rename") ? String(data.oldPath) : undefined;
    if (source) this.renames.add(data);
    // A create or earlier move to the source may still be waiting for its receipt.
    const predecessor = this.queued.get(source ?? key);
    const previous = source ? Promise.all([predecessor, this.queued.get(key)]) : predecessor ?? Promise.resolve();
    let deleteSet: Set<Promise<void>> | undefined;
    let job!: Promise<void>;
    job = previous.then(async () => {
      const folder = action.startsWith("Folder");
      try {
        let frame: StructuredMessageData;
        const receipt = predecessor && this.noteReceipts.get(predecessor);
        const move = action === "NoteRename" ? this.plugin.pendingNoteRenames?.get(key) : undefined;
        // A queued edit may settle after the move captured its hash. Use only our own
        // confirmed revision, so another device changing the source still causes a conflict.
        if (receipt && receipt.path === (source ?? key) && !revision(data.baseHash) && !data.isConflictResolved &&
            (action === "NoteRename" || action === "NoteModify")) {
          if (move && move.oldPath === source && move.contentHash !== receipt.hash) {
            Object.assign(move, { contentHash: receipt.hash, mtime: 0, size: 0 });
          }
          frame = await this.commit(action, { ...data, baseHash: receipt.revision }, undefined, after, invalid);
        } else if (source && !folder && !revision(data.baseHash)) {
          const kind = action === "NoteRename" ? "Note" : "File";
          const head = (await this.heads(kind, [source], data.context)).get(source)!;
          if (!this.current(data.context) || invalid?.()) throw Error("Operation cancelled");
          const baseline = this.baseline(kind, source);
          if (move && move.oldPath === source && matches(head, baseline) && move.contentHash !== baseline) {
            Object.assign(move, { contentHash: baseline, mtime: 0, size: 0 });
          }
          if (!head.exists && !head.deleted && uploadMoved && await this.absentSource(kind, source)) {
            if (!this.current(data.context) || invalid?.()) throw Error("Operation cancelled");
            // The original create never reached the server. Use the normal guarded upload pipeline.
            await uploadMoved();
            return;
          }
          frame = await this.commit(action, data, head, after, invalid);
        } else if (action === "FolderDelete") {
          const existedBefore = Boolean(this.plugin.app?.vault?.getAbstractFileByPath?.(key));
          let attempt = 0;
          for (;;) {
            await this.waitForDescendantDeletes(key, data.context);
            if (this.closed || !this.current(data.context) || invalid?.()) return;
            if (!existedBefore && this.plugin.app?.vault?.getAbstractFileByPath?.(key)) return;
            try {
              const attemptData = attempt === 0 ? data : { ...data, clientOpId: generateUUID() };
              frame = await this.commit(action, attemptData, undefined, undefined, invalid, false);
              break;
            } catch (error) {
              const canRetry =
                isFolderNotEmptyError(error) &&
                attempt < FOLDER_NOT_EMPTY_RETRY_DELAYS_MS.length &&
                !this.closed &&
                this.current(data.context) &&
                !invalid?.() &&
                !this.plugin.app?.vault?.getAbstractFileByPath?.(key) &&
                (this.hasPendingDescendantDeletes(key) || this.hadRecentDescendantDelete(key));
              if (!canRetry) {
                if (error instanceof CommitError && (error.frame.code === 441 || error.frame.code === 530)) {
                  this.plugin.websocket.emit("FolderCommitConflict", error.frame.data);
                }
                throw error;
              }
              const backoffMs = FOLDER_NOT_EMPTY_RETRY_DELAYS_MS[attempt++] ?? 2000;
              await this.sleepRetry(backoffMs);
            }
          }
        } else {
          frame = await this.commit(action, data, undefined, folder ? undefined : after, invalid);
        }
        const hash = action === "NoteModify" ? data.contentHash : move?.oldPath === source ? move?.contentHash : undefined;
        if (typeof hash === "string" && typeof frame.data?.revision === "string") {
          this.noteReceipts.set(job, { path: key, revision: frame.data.revision, hash });
        }
        if (source) this.rememberMove(source);
        if (folder) after?.();
        if (action === "NoteModify" && !data.clientOpId && frame.data) {
          // The legacy manual-merge sender has no snapshot; only credit the exact content we sent.
          this.plugin.fileHashManager.setBaselineHash(data.path, String(data.contentHash));
          this.plugin.concurrencyLimiter.releaseSlot(data.path);
          return;
        }
        dispatch(action === "FileUploadCheck" ? "FileUploadAck" : action + "Ack", frame);
      } catch (error) {
        if (this.closed || this.scope !== this.identity()) return;
        const frame = failure(data.path, error);
        dispatch(action + "Ack", { ...frame, data: { ...frame.data, path: data.path, clientOpId: data.clientOpId } });
      } finally {
        if (source) {
          this.renames.delete(data);
          if (this.queued.get(source) === job) this.queued.delete(source);
        }
        if (this.queued.get(key) === job) this.queued.delete(key);
        if (deleteSet) {
          deleteSet.delete(job);
          if (deleteSet.size === 0 && this.queuedDeletes.get(key) === deleteSet) {
            this.queuedDeletes.delete(key);
          }
          this.markAncestorsDeleted(key);
        }
      }
    });
    this.queued.set(key, job);
    if (source) this.queued.set(source, job);
    if (isDelete) {
      deleteSet = this.queuedDeletes.get(key);
      if (!deleteSet) {
        deleteSet = new Set();
        this.queuedDeletes.set(key, deleteSet);
      }
      deleteSet.add(job);
    }
    return job;
  }

  /** In v3 the inventory is pull-only. Resolve offline writes first and stop before pulling over a conflict. */
  async prepare(notes: NoteSyncData, files: FileSyncData, configs: ConfigSyncData, folders: FolderSyncData) {
    const p = this.plugin;
    const context = notes.context ?? files.context ?? configs.context ?? folders.context;
    const writable = !p.settings.readonlySyncEnabled;
    const note = this.capabilities.note && p.settings.syncEnabled;
    const resource = this.capabilities.resource;
    const file = resource && p.settings.syncEnabled && (!p.settings.cloudPreviewEnabled || p.settings.cloudPreviewTypeRestricted);
    const dirty = (items: SnapFile[]) => items.filter(item => item.contentHash !== p.fileHashManager.getPathHash(item.path));
    const dirtyNotes = note ? dirty(notes.notes) : [];
    const dirtyFiles = file ? dirty(files.files) : [];
    const count = dirtyNotes.length + dirtyFiles.length;
    if (writable && count) {
      const { confirmOfflineTombstoneUpload, isOfflineTombstoneGuardDue } = await import("./offline_tombstone_guard");
      if (isOfflineTombstoneGuardDue(p) && !await confirmOfflineTombstoneUpload(p, count)) throw Error("Offline uploads cancelled");
    }
    const ensure = () => {
      if (!this.current(context) || p.settings.readonlySyncEnabled) throw Error("Sync round superseded");
    };
    const write = async (kind: Kind, items: SnapFolder[], remove = false) => {
      if (!writable || !items.length) return;
      ensure();
      const heads = await this.heads(kind, items.map(item => item.path), context);
      for (const item of items) {
        ensure();
        const { path } = item;
        const head = heads.get(path)!;
        if (kind === "Setting" && p.websocket.isConfigConflict?.(path)) continue;
        const manager = kind === "Setting" ? p.configHashManager : p.fileHashManager;
        const data: Intent = { ...item, path, vault: p.settings.vault, context };
        if (remove) {
          const storage = p.localStorageManager;
          const virtual = kind === "Setting" && path.startsWith(storage.syncPathPrefix);
          if (virtual ? storage.getItemValue(storage.pathToKey(path) || "") != null : await p.app.vault.adapter.exists(path)) {
            throw Error("Path recreated during inventory");
          }
          if (head.exists) await this.commit(kind + "Delete", data, head);
          if (kind === "Folder") p.folderSnapshotManager.removeFolder(path);
          else manager.removeFileHash(path);
          if (kind !== "Setting") p.syncOutbox?.ackDelete(path);
          continue;
        }
        if (kind === "Folder") {
          if (!head.exists) await this.commit("FolderModify", data, head);
          p.syncOutbox?.folderCreated(path);
          continue;
        }
        const snapshot = item as SnapFile;
        if (!matches(head, snapshot.contentHash)) {
          if (kind === "Note") {
            if (p.syncState.conflictedPaths.has(path)) throw Error("Unresolved note conflict");
            data.content = await p.app.vault.adapter.read(path);
            if (!data.content && snapshot.size > 0) throw Error("Unreadable note");
          } else if (kind === "Setting") {
            const storage = p.localStorageManager;
            if (path.startsWith(storage.syncPathPrefix)) {
              const content = storage.getItemValue(storage.pathToKey(path) || "");
              if (content === null || hashContent(content) !== snapshot.contentHash) throw Error("Setting changed during scan");
              data.content = content;
            } else {
              const bytes = await p.app.vault.adapter.readBinary(path);
              if (bytes.byteLength !== snapshot.size || await hashArrayBuffer(bytes) !== snapshot.contentHash) throw Error("Setting changed during scan");
              data.content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
            }
          } else {
            p.syncState.announcedUploadHashes.set(path, snapshot.contentHash);
          }
          try {
            ensure();
            await this.commit(kind === "Note" ? "NoteModify" : kind === "Setting" ? "SettingModify" : "FileUploadCheck", data, head);
          } finally {
            if (kind === "File") {
              const tracker = getSyncRuntime(p).uploadTracker;
              tracker.clearTracking(path);
              tracker.clearSentUploadsForPath(path);
              p.syncState.announcedUploadHashes.delete(path);
              p.concurrencyLimiter.releaseSlot(path);
            }
          }
        }
        manager.setBaselineHash(path, snapshot.contentHash);
        (kind === "Note" ? p.pendingNoteModifies : kind === "Setting" ? p.pendingConfigModifies : p.pendingUploadHashes).delete(path);
        if (kind !== "Setting") p.syncOutbox?.ackEdit(path, snapshot.contentHash);
      }
    };
    const depth = (item: SnapFolder) => item.path.split("/").length;
    if (resource && p.settings.syncEnabled) await write("Folder", folders.folders.filter(f => p.folderSnapshotManager.getMtime(f.path) === null).sort((a,b) => depth(a)-depth(b)));
    await write("Note", dirtyNotes);
    await write("File", dirtyFiles);
    if (resource && p.settings.configSyncEnabled && p.configHashManager?.isReady()) {
      await write("Setting", configs.configs.filter(item => item.contentHash !== p.configHashManager.getPathHash(item.path)));
    }
    if (p.settings.offlineDeleteSyncEnabled) {
      if (note) await write("Note", notes.delNotes, true);
      if (file) await write("File", files.delFiles, true);
      if (resource && p.settings.configSyncEnabled) await write("Setting", configs.delConfigs, true);
      if (resource && p.settings.syncEnabled) await write("Folder", [...folders.delFolders].sort((a,b) => depth(b)-depth(a)), true);
    }
    if (note) notes.delNotes = [];
    if (resource) {
      files.delFiles = [];
      folders.delFolders = [];
      configs.delConfigs = [];
    }
    if (!this.current(context)) throw Error("Sync round superseded");
  }
}

class CommitError extends Error {
  constructor(readonly frame: StructuredMessageData) { super(frame.details || frame.message || "Commit failed"); }
}

export function failure(path: string, error: unknown): StructuredMessageData {
  if (error instanceof CommitError) return error.frame;
  return { code: 500, status: false, message: error instanceof Error ? error.message : "Commit failed", data: { path } };
}
