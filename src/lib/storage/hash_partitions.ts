import type FastSync from "../../main";
import { LocalStateFileMirror, dump } from "../utils/helpers";

type Cached = { hash: string; mtime: number; size: number };
type Row = [path: string, local: Cached | null, baseline: string | null];
const COUNT = 64;
const INDEX = "hash-index-v1";
type Index = { scope: number; generation: number; ids: (number | null)[]; repair: number[] };

// FNV-1a over UTF-16 code units, including both halves of non-BMP characters.
// 与服务端一致，按 UTF-16 码元计算，保留代理对的两部分。
function checksum(text: string): number {
  let value = 2166136261;
  for (let i = 0; i < text.length; i++) value = Math.imul(value ^ text.charCodeAt(i), 16777619);
  return value >>> 0;
}

export function mirrorBucket(path: string): number {
  const value = checksum(path);
  return (value ^ (value >>> 16)) & (COUNT - 1);
}

export function isVaultPath(path: string): boolean {
  return typeof path === "string" && !!path.trim() && !/^(?:file:|[a-z]:\/|[a-z][a-z0-9+.-]*:\/\/|\/)/i.test(path.trim()) &&
    !path.includes("\\") && !path.includes("\0") && !path.split("/").some(p => !p || p === "." || p === "..");
}

function parseRows(raw: unknown, id: number, expected: number): Row[] | undefined {
  if (typeof raw !== "string" || checksum(raw) !== expected) return;
  try {
    const rows: unknown = JSON.parse(raw);
    if (!Array.isArray(rows)) return;
    const seen = new Set<string>();
    for (const row of rows as Row[]) {
      if (!Array.isArray(row) || row.length !== 3) return;
      const [path, local, base] = row;
      if (!isVaultPath(path) || mirrorBucket(path) !== id || seen.has(path)) return;
      if (!local && !base) return;
      if (base !== null && (typeof base !== "string" || !base)) return;
      if (local !== null && (!local || typeof local.hash !== "string" || !local.hash ||
        !Number.isFinite(local.mtime) || !Number.isSafeInteger(local.size) || local.size < 0)) return;
      seen.add(path);
    }
    return rows as Row[];
  } catch { return; }
}

function canonicalApi(api: string | undefined): string {
  const trimmed = (api ?? "").trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.origin === "null") return trimmed;
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
  } catch {
    return trimmed;
  }
}

function parseIndex(raw: unknown): Index | undefined {
  if (typeof raw !== "string") return;
  try {
    const index = JSON.parse(raw) as Index | null;
    if (index && typeof index === "object" && !Array.isArray(index) &&
        Number.isSafeInteger(index.generation) && index.generation > 0 &&
        Number.isSafeInteger(index.scope) && Array.isArray(index.ids) && index.ids.length === COUNT &&
        Array.isArray(index.repair) && index.repair.every(id => Number.isInteger(id) && id >= 0 && id < COUNT)) {
      return index;
    }
  } catch { /* quarantine below / 在下方隔离 */ }
}

/**
 * Keep computed cache and confirmed baseline together. A manifest fingerprint
 * rejects mismatched shards after interrupted writes or localStorage eviction.
 * 同一分桶同时保存本地缓存和确认基准，通过清单指纹拒绝中断写入留下的旧副本。
 */
export class HashPartitions {
  private readonly members = Array.from({ length: COUNT }, () => new Set<string>());
  private readonly fingerprints: (number | null)[] = Array.from({ length: COUNT }, () => null);
  private readonly dirty = new Set<number>();
  private readonly indexMirror: LocalStateFileMirror;
  private readonly mirrors = new Map<number, LocalStateFileMirror>();
  private boundScope: number;
  private generation = 0;
  readonly repair = new Set<number>();

  constructor(private plugin: FastSync, private local: Map<string, Cached>, private base: Map<string, string>) {
    this.boundScope = this.scope();
    this.indexMirror = new LocalStateFileMirror(plugin, INDEX + ".json");
  }

  private mirror(id: number): LocalStateFileMirror {
    let mirror = this.mirrors.get(id);
    if (!mirror) {
      mirror = new LocalStateFileMirror(this.plugin, "hash-v1-" + id + ".json");
      this.mirrors.set(id, mirror);
    }
    return mirror;
  }

  private read(name: string): unknown {
    try { return this.plugin.app.loadLocalStorage("fns-" + name); }
    catch { return null; }
  }

  private write(name: string, raw: string, mirror: LocalStateFileMirror): boolean {
    mirror.scheduleWrite(raw);
    try {
      this.plugin.app.saveLocalStorage("fns-" + name, raw);
      return true;
    } catch (e) {
      dump("Local hash storage unavailable", e);
      return false;
    }
  }

  private scope(): number {
    const { api, vault } = this.plugin.settings;
    return checksum(JSON.stringify([canonicalApi(api), vault ?? ""]));
  }

  isCurrentScope(): boolean {
    return this.scope() === this.boundScope;
  }

  /** Drop stale remote baselines and rebind to the current (api, vault) scope.
   * 丢弃旧远端基准并重新绑定到当前的 (api, vault) 作用域。
   */
  rebind(): void {
    this.base.clear();
    this.reindex();
  }

  async restore(): Promise<boolean> {
    const marker = this.read(INDEX);
    const disk = await this.indexMirror.read();
    if (marker == null && disk == null && this.read("hash-v1-0") == null && await this.mirror(0).read() == null) {
      return false;
    }
    const saved = parseIndex(marker);
    const backup = parseIndex(disk);
    // A quota failure may leave localStorage one generation behind the file mirror.
    // 本地存储空间不足时，文件镜像可能较新。
    const newest = backup && (!saved || backup.generation > saved.generation) ? backup : saved;
    this.generation = newest?.generation ?? 0;
    // Never fall back to pre-migration snapshots after a damaged manifest.
    // 清单损坏时不能回退到迁移前的旧基准。
    if (!newest) {
      for (let id = 0; id < COUNT; id++) this.repair.add(id);
      return true;
    }
    if (newest.scope !== this.boundScope) return true;
    for (const id of newest.repair) this.repair.add(id);
    for (let id = 0; id < COUNT; id++) {
      const expected = newest.ids[id];
      if (expected === null) continue;
      if (!Number.isSafeInteger(expected)) { this.repair.add(id); continue; }
      const name = "hash-v1-" + id;
      const local = parseRows(this.read(name), id, expected);
      const rows = local ?? parseRows(await this.mirror(id).read(), id, expected);
      if (!rows) { this.repair.add(id); continue; }
      for (const [path, cached, baseline] of rows) {
        if (cached) this.local.set(path, cached);
        if (baseline) this.base.set(path, baseline);
        this.members[id].add(path);
      }
      this.fingerprints[id] = expected;
      if (!local) this.dirty.add(id);
    }
    if (this.dirty.size) {
      this.persist();
    } else if (!saved || saved.generation < newest.generation) {
      // Heal a corrupt or stale localStorage manifest from the healthy disk backup.
      // 使用健康的磁盘备份修复损坏或落后的 localStorage 清单。
      try {
        this.plugin.app.saveLocalStorage("fns-" + INDEX, JSON.stringify({
          scope: this.boundScope,
          generation: this.generation,
          ids: this.fingerprints,
          repair: [...this.repair],
        }));
      } catch (e) {
        dump("Local hash storage unavailable", e);
      }
    }
    return true;
  }

  touch(path: string): void {
    if (!isVaultPath(path)) return;
    const id = mirrorBucket(path);
    this.dirty.add(id);
    if (this.local.has(path) || this.base.has(path)) this.members[id].add(path);
    else this.members[id].delete(path);
  }

  reindex(): void {
    this.boundScope = this.scope();
    this.repair.clear();
    this.members.forEach((set, id) => { set.clear(); this.dirty.add(id); });
    for (const path of this.local.keys()) this.touch(path);
    for (const path of this.base.keys()) this.touch(path);
  }

  repaired(ids: number[]): void {
    for (const id of ids) {
      this.repair.delete(id);
      this.dirty.add(id);
    }
    this.persist();
  }

  private async flushMirror(mirror: LocalStateFileMirror): Promise<boolean> {
    const asyncMirror = mirror as LocalStateFileMirror & { flushAsync?: () => Promise<boolean> };
    if (typeof asyncMirror.flushAsync === "function") return await asyncMirror.flushAsync();
    mirror.flush();
    return true;
  }

  /**
   * Persist all dirty shards and the manifest to disk mirrors before touching localStorage.
   * Writes shard 0 and the manifest last so an aborted disk write never leaves a partial
   * partition marker behind.
   * 在写入 localStorage 之前先把所有脏分片和清单落盘到文件镜像。
   * 最后写入 0 号分片与清单，避免写盘中途失败残留半截分片标记。
   */
  async persistDiskBackup(): Promise<{ ok: boolean; shards: Map<number, string>; indexRaw: string }> {
    const shards = new Map<number, string>();
    if (!this.dirty.size) return { ok: true, shards, indexRaw: "" };
    if (this.scope() !== this.boundScope) return { ok: false, shards, indexRaw: "" };
    const dirtyIds = [...this.dirty];
    for (const id of dirtyIds) {
      const rows = Array.from(this.members[id], path => [path, this.local.get(path), this.base.get(path)]);
      const raw = JSON.stringify(rows);
      this.fingerprints[id] = rows.length ? checksum(raw) : null;
      shards.set(id, raw);
    }
    const nonZeroIds = dirtyIds.filter(id => id !== 0);
    for (const id of nonZeroIds) {
      this.mirror(id).scheduleWrite(shards.get(id)!);
    }
    const nonZeroOk = (await Promise.all(nonZeroIds.map(id => this.flushMirror(this.mirror(id))))).every(Boolean);
    if (!nonZeroOk) return { ok: false, shards, indexRaw: "" };
    if (shards.has(0)) {
      this.mirror(0).scheduleWrite(shards.get(0)!);
      if (!await this.flushMirror(this.mirror(0))) return { ok: false, shards, indexRaw: "" };
    }
    const indexRaw = JSON.stringify({
      scope: this.boundScope,
      generation: ++this.generation,
      ids: this.fingerprints,
      repair: [...this.repair],
    });
    this.indexMirror.scheduleWrite(indexRaw);
    const indexOk = await this.flushMirror(this.indexMirror);
    return { ok: indexOk, shards, indexRaw };
  }

  /**
   * Write a pre-serialized shard + manifest snapshot to localStorage (used after disk backup
   * and retiring monolithic keys during quota-safe migration).
   * 将预序列化的分片与清单写入 localStorage（用于配额安全迁移中磁盘备份并释放旧键之后）。
   */
  writeLocalSnapshot(shards: Map<number, string>, indexRaw: string): boolean {
    if (this.scope() !== this.boundScope) return false;
    let stored = true;
    for (const [id, raw] of shards) {
      try {
        this.plugin.app.saveLocalStorage("fns-hash-v1-" + id, raw);
      } catch (e) {
        dump("Local hash storage unavailable", e);
        stored = false;
      }
    }
    if (indexRaw) {
      try {
        this.plugin.app.saveLocalStorage("fns-" + INDEX, indexRaw);
      } catch (e) {
        dump("Local hash storage unavailable", e);
        stored = false;
      }
    }
    this.dirty.clear();
    return stored;
  }

  /** Remove all partitioned localStorage keys (rollback helper if both disk and localStorage fail).
   * 清理 localStorage 中已写入的分片键（磁盘与 localStorage 双双失败时用于回滚）。
   */
  clearLocalKeys(): void {
    for (let id = 0; id < COUNT; id++) {
      try { this.plugin.app.saveLocalStorage("fns-hash-v1-" + id, null); } catch { /* ignore */ }
    }
    try { this.plugin.app.saveLocalStorage("fns-" + INDEX, null); } catch { /* ignore */ }
  }

  persist(): boolean {
    if (!this.dirty.size) return true;
    // Never stamp an old baseline with a new vault identity.
    // 切换远端库后不能把旧基准写到新库名下。
    if (this.scope() !== this.boundScope) return false;
    let stored = true;
    for (const id of this.dirty) {
      const rows = Array.from(this.members[id], path => [path, this.local.get(path), this.base.get(path)]);
      const raw = JSON.stringify(rows);
      this.fingerprints[id] = rows.length ? checksum(raw) : null;
      if (!this.write("hash-v1-" + id, raw, this.mirror(id))) stored = false;
    }
    const raw = JSON.stringify({ scope: this.boundScope, generation: ++this.generation,
      ids: this.fingerprints, repair: [...this.repair] });
    this.dirty.clear();
    return this.write(INDEX, raw, this.indexMirror) && stored;
  }

  flush(): void {
    for (const mirror of this.mirrors.values()) mirror.flush();
    this.indexMirror.flush();
  }
}
