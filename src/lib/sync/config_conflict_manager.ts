import { normalizePath } from "obsidian";
import type FastSync from "../../main";
import { $ } from "../../i18n/lang";
import { HttpApiService } from "../api/http_api_service";
import { configIsPathExcluded, dumpError, generateUUID, getPluginDir, hashArrayBuffer,
  hashContent, isPathInConfigSyncDirs, showSyncNotice } from "../utils/helpers";

export interface ConfigConflict {
  path: string;
  content: string;
  revision?: string;
  deleted: boolean;
  omitted?: boolean;
}

export interface ConflictDraft {
  configuration: boolean;
  deleted: boolean;
  local: string;
  remote: string;
  base: string;
  intent: "local" | "remote" | "merged";
  content: string;
  parts?: string[];
}

interface Pending {
  record: ConfigConflict;
  local: string | null;
  content: string;
  id: string;
  timer: number;
}

export function configPathAllowed(plugin: FastSync, path: string): boolean {
  if (!path || path.includes("\\") || path.split("/").some(s => !s || s === "." || s === "..") ||
      normalizePath(path) !== path || !isPathInConfigSyncDirs(path, plugin) || configIsPathExcluded(path, plugin)) return false;
  const storage = plugin.localStorageManager;
  const key = storage.pathToKey(path);
  return key === null || storage.getKeys().includes(key);
}

async function digest(value: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, "0")).join("");
}

function validRecord(value: unknown): value is ConfigConflict {
  const row = value as Partial<ConfigConflict> | null;
  return !!row && typeof row.path === "string" && typeof row.content === "string" &&
    typeof row.deleted === "boolean" && (row.revision === undefined || typeof row.revision === "string");
}

// Keep snapshots out of the sync inventory. Key each directory to the configured
// account without storing its credentials. A stale dialog never owns a new record.
export class ConfigConflictManager {
  // No authoritative note revision is available in this UI. Restore the exact
  // choice for explicit review instead of blindly submitting after reconnect.
  private readonly drafts = new Map<string, ConflictDraft>();
  private draftScope = "";

  private currentDrafts() {
    const scope = this.identity();
    if (this.closed || this.draftScope !== scope) {
      this.drafts.clear();
      this.draftScope = scope;
    }
    return this.drafts;
  }

  getDraft(path: string) { return this.currentDrafts().get(path); }
  get draftCount() { return this.currentDrafts().size; }
  forgetDraft(path: string) { this.currentDrafts().delete(path); }

  rememberDraft(path: string, draft: ConflictDraft) {
    if (this.closed || this.plugin.settings.readonlySyncEnabled || this.busy.has(path) || this.pending.has(path)) return false;
    if (draft.configuration ? !this.has(path) : !this.plugin.syncState.conflictedPaths.has(path)) return false;
    this.currentDrafts().set(path, draft);
    return true;
  }

  private readonly records = new Map<string, ConfigConflict>();
  private readonly pending = new Map<string, Pending>();
  private readonly busy = new Set<string>();
  private writes = Promise.resolve();
  private unsaved = new WeakSet<ConfigConflict>();
  private scope = "";
  private loading?: { scope: string; promise: Promise<void> };
  private directory = "";
  private closed = false;

  constructor(private readonly plugin: FastSync) {}

  private identity() {
    const { api, apiToken, vault } = this.plugin.settings;
    return JSON.stringify([api, apiToken, vault]);
  }

  private active() {
    return !this.closed && this.scope === this.identity();
  }

  paths() { return this.active() ? Array.from(this.records.keys()) : []; }
  has(path: string) { return this.active() && this.records.has(path); }

  private save(task: () => Promise<void>) {
    const result = this.writes.then(task);
    this.writes = result.catch(error => dumpError("Configuration conflict storage", error));
    return result;
  }

  async initialize() {
    const scope = this.identity();
    if (this.closed) return;
    if (this.loading?.scope === scope) return this.loading.promise;
    if (scope === this.scope && this.directory) return;
    const promise = this.load(scope);
    this.loading = { scope, promise };
    try { await promise; }
    finally { if (this.loading?.promise === promise) this.loading = undefined; }
  }

  private async load(scope: string) {
    this.cancel();
    this.directory = "";
    this.records.clear();
    this.scope = scope;
    const root = getPluginDir(this.plugin) + "/conflict-configs";
    const dir = root + "/" + await digest(scope);
    if (!this.active() || this.scope !== scope) return;
    this.directory = dir;
    const adapter = this.plugin.app.vault.adapter;
    if (!await adapter.exists(dir)) return;
    for (const file of (await adapter.list(dir)).files) {
      if (!file.endsWith(".json")) continue;
      try {
        const row: unknown = JSON.parse(await adapter.read(file));
        if (!validRecord(row) || !configPathAllowed(this.plugin, row.path) ||
            file !== dir + "/" + await digest(row.path) + ".json") continue;
        if (!this.active() || this.scope !== scope) return;
        if (!this.records.has(row.path)) this.records.set(row.path, row);
      } catch (error) { dumpError("Cannot read configuration conflict", error); }
    }
    this.plugin.statusBarManager?.updateConflictBadge();
  }

  async read(path: string): Promise<string | null> {
    if (!configPathAllowed(this.plugin, path)) throw Error("Configuration outside sync scope");
    const storage = this.plugin.localStorageManager;
    const key = storage.pathToKey(path);
    if (key) return storage.getItemValue(key);
    const adapter = this.plugin.app.vault.adapter;
    const stat = await adapter.stat(path);
    if (!stat) return null;
    if (stat.type !== "file") throw Error("Expected a file");
    const bytes = await adapter.readBinary(path);
    const after = await adapter.stat(path);
    if (!after || stat.mtime !== after.mtime || bytes.byteLength !== stat.size || stat.size !== after.size) {
      throw Error("Configuration changed while reading");
    }
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  }

  private hash(path: string, content: string) {
    return this.plugin.localStorageManager.pathToKey(path)
      ? hashContent(content) : hashArrayBuffer(new TextEncoder().encode(content).buffer);
  }

  async protect(record: ConfigConflict): Promise<boolean> {
    const p = this.plugin;
    const { path } = record;
    if (!configPathAllowed(p, path)) return true;
    if (!p.websocket.useResourceCommit()) return this.has(path);
    await this.initialize();
    const scope = this.scope;
    const local = await this.read(path);
    const baseline = p.configHashManager?.getPathHash(path);
    const differs = record.deleted ? local !== null : local !== record.content;
    const dirty = local !== null && (!baseline || baseline !== await this.hash(path, local));
    if (!this.active() || this.scope !== scope) return true;
    if (!this.has(path) && (!differs || (!dirty && !p.pendingConfigModifies.has(path) &&
        !p.pendingConfigDeleteAcks.has(path)))) return false;
    await this.record(record);
    return true;
  }

  async rejected(value: unknown) {
    const message = value as { path?: string; clientOpId?: string; conflict?: Partial<ConfigConflict> &
      { exists?: boolean; contentOmitted?: boolean; size?: number } };
    const row = message?.conflict;
    const path = message?.path;
    if (!path || !configPathAllowed(this.plugin, path)) return;
    const current = this.pending.get(path);
    if (current && current.id !== message.clientOpId) return;
    this.cancel(path);
    if (!row || row.path !== path) return;
    const deleted = row.deleted === true || row.exists === false;
    await this.initialize();
    await this.record({ path, deleted, content: row.content ?? "", revision: row.revision || (deleted ? "absent" : undefined),
      omitted: !deleted && (row.contentOmitted === true || (row.content === undefined && row.size !== 0)) });
  }

  private async record(row: ConfigConflict) {
    if (!this.active() || !this.directory) return;
    const { path } = row;
    const old = this.records.get(path);
    if (old && !this.unsaved.has(old) && old.content === row.content && old.deleted === row.deleted && old.omitted === row.omitted &&
        (!row.revision || old.revision === row.revision)) return;
    this.cancel(path);
    this.records.set(path, row);
    this.unsaved.add(row);
    this.plugin.statusBarManager?.updateConflictBadge();
    const dir = this.directory;
    const adapter = this.plugin.app.vault.adapter;
    await this.save(async () => {
      const parent = dir.slice(0, dir.lastIndexOf("/"));
      for (const folder of [parent, dir]) if (!await adapter.exists(folder)) await adapter.mkdir(folder);
      await adapter.write(dir + "/" + await digest(path) + ".json", JSON.stringify(row));
      this.unsaved.delete(row);
    });
    if (!old && this.records.get(path) === row) showSyncNotice($("ui.conflict.config_changed", { path }));
  }

  async open(path: string) {
    let row = this.records.get(path);
    if (!row || !this.active()) throw Error("Configuration changed");
    const local = await this.read(path);
    let fetchContent = false;
    if (this.plugin.websocket.useResourceCommit()) {
      const head = await this.plugin.websocket.settingHead(path);
      if (!head || !this.active() || this.records.get(path) !== row) throw Error("Session changed");
      if (!head.exists || head.deleted) {
        await this.record({ path, deleted: true, content: "", revision: head.revision });
        row = this.records.get(path)!;
      } else if (head.revision !== row.revision) {
        fetchContent = true;
      }
    }
    if (fetchContent || row.omitted || (!row.deleted && !row.revision)) {
      const latest = await new HttpApiService(this.plugin).getSettingHead(path);
      if (!this.active() || this.records.get(path) !== row) throw Error("Configuration changed");
      const fresh = { path, content: latest.content, revision: latest.revision, deleted: false };
      await this.record(fresh);
      row = this.records.get(path)!;
    }
    const { ConflictResolveModal } = await import("../../views/conflict-resolve-modal");
    if (!this.active() || this.records.get(path) !== row) throw Error("Configuration changed");
    const snapshot = row;
    new ConflictResolveModal(this.plugin.app, this.plugin, null, local ?? "", row.content, "", "", false, false, undefined, {
      path, deleted: row.deleted, submit: (content, remote) => this.resolve(snapshot, local, content, remote)
    }).open();
  }

  private owns(row: ConfigConflict) {
    return this.active() && this.records.get(row.path) === row && this.plugin.settings.configSyncEnabled &&
      !this.plugin.settings.readonlySyncEnabled && configPathAllowed(this.plugin, row.path);
  }

  async resolve(row: ConfigConflict, local: string | null, content: string, remote: boolean) {
    const p = this.plugin;
    const path = row.path;
    const online = () => this.owns(row) && p.websocket.isAuth && p.websocket.isConnected();
    if (!online() || this.pending.has(path) || this.busy.has(path)) throw Error("Configuration unavailable");
    this.busy.add(path);
    let acquired = false;
    let sent = false;
    try {
      if (remote || (!row.deleted && content === row.content)) {
        if (row.deleted) {
          const head = await p.websocket.settingHead(path);
          if (!head || head.exists || !row.revision || row.revision !== head.revision || !online()) throw Error("Deletion changed");
        } else {
          const head = await new HttpApiService(p).getSettingHead(path);
          if (!online() || head.content !== row.content || head.revision !== row.revision) throw Error("Server changed");
        }
        await this.apply(row, local, row.deleted ? null : row.content);
        return;
      }
      if (local === null && !content) throw Error("Missing local configuration");
      if (!p.websocket.useResourceCommit() || !row.revision || row.omitted) throw Error("Conditional writes unavailable");
      acquired = await p.concurrencyLimiter.waitForSlot(path);
      const hash = await this.hash(path, content);
      if (!acquired || await this.read(path) !== local || !online()) throw Error("Local configuration changed");
      const id = "cfg-" + generateUUID();
      const timer = window.setTimeout(() => {
        if (this.pending.get(path)?.id === id) {
          this.cancel(path);
          p.concurrencyLimiter.releaseSlot(path);
          showSyncNotice($("ui.conflict.action_failed"));
        }
      }, 35000);
      this.pending.set(path, { record: row, content, local, id, timer });
      await p.websocket.SendMessage("SettingModify", { path, vault: p.settings.vault, content,
        contentHash: hash, pathHash: hashContent(path), baseHash: row.revision, clientOpId: id,
        mtime: Date.now(), ctime: Date.now() }, () => !online() || this.pending.get(path)?.id !== id, () => { sent = true; });
      if (!sent) throw Error("Configuration was not submitted");
    } finally {
      this.busy.delete(path);
      if (!sent && acquired) {
        this.cancel(path);
        p.concurrencyLimiter.releaseSlot(path);
      }
    }
  }

  rejectReceipt(path: string, id: string) {
    if (this.pending.get(path)?.id === id) this.cancel(path);
  }

  async acknowledge(path: string, id?: string) {
    const pending = this.pending.get(path);
    if (!pending || !id || id !== pending.id) return false;
    this.cancel(path);
    this.busy.add(path);
    try {
      await this.apply(pending.record, pending.local, pending.content);
    } catch (error) {
      dumpError("Configuration changed during resolution", error);
      showSyncNotice($("ui.conflict.action_failed"));
    } finally {
      this.busy.delete(path);
    }
    return true;
  }

  private async apply(row: ConfigConflict, local: string | null, content: string | null) {
    const p = this.plugin;
    const { path } = row;
    const adapter = p.app.vault.adapter;
    const storage = p.localStorageManager;
    const key = storage.pathToKey(path);
    const hash = content === null ? null : await this.hash(path, content);
    if (!this.owns(row)) throw Error("Configuration changed");
    if (!key && local === null && content !== null) {
      let dir = "";
      for (const part of path.split("/").slice(0, -1)) {
        dir = dir ? dir + "/" + part : part;
        if (!await adapter.exists(dir) && this.owns(row)) await adapter.mkdir(dir);
      }
    }
    if (await this.read(path) !== local || !this.owns(row)) throw Error("Configuration changed");
    p.addIgnoredConfigFile(path);
    try {
      if (content !== local) {
        if (key) {
          if (content === null) storage.handleReceivedDelete(path);
          else await storage.handleReceivedUpdate(path, content);
        } else if (content === null) await adapter.remove(path);
        else await adapter.write(path, content);
      }
      if (await this.read(path) !== content || !this.owns(row)) throw Error("Configuration changed");
      if (hash === null) {
        p.configHashManager.removeFileHash(path);
        p.configManager?.removeFileState(path);
        p.lastSyncMtime.delete(path);
      } else {
        p.configHashManager.setFileHash(path, hash, -1, 0);
        p.lastSyncMtime.set(path, Date.now());
      }
      p.pendingConfigModifies.delete(path);
      storage.savePending("pendingConfigModifies", p.pendingConfigModifies);
      p.pendingConfigDeleteAcks.delete(path);
      const file = this.directory + "/" + await digest(path) + ".json";
      await this.save(async () => {
        if (this.owns(row) && await adapter.exists(file)) await adapter.remove(file);
      });
      if (!this.owns(row)) return;
      this.records.delete(path);
      this.forgetDraft(path);
      p.statusBarManager?.updateConflictBadge();
      showSyncNotice($("ui.conflict.resolved_notice"));
      if (!key && content !== null && content !== local) {
        const { configReload } = await import("./operator_config");
        await configReload(path, p, false, content);
      }
    } finally { p.removeIgnoredConfigFile(path); }
  }

  cancel(path?: string) {
    for (const [key, entry] of this.pending) {
      if (path && key !== path) continue;
      window.clearTimeout(entry.timer);
      this.pending.delete(key);
    }
  }

  dispose() { this.drafts.clear(); this.closed = true; this.cancel(); }
}
