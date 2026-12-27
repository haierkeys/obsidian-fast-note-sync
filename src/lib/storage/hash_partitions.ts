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

function parseIndex(raw: unknown): Index | undefined {
  if (typeof raw !== "string") return;
  try {
    const index = JSON.parse(raw) as Index;
    if (Number.isSafeInteger(index.generation) && index.generation > 0 &&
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
    return checksum(JSON.stringify([api, vault]));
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
    if (!newest || (marker != null && !saved)) {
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
    if (this.dirty.size) this.persist();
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
    const raw = JSON.stringify({ scope: this.scope(), generation: ++this.generation,
      ids: this.fingerprints, repair: [...this.repair] });
    this.dirty.clear();
    return this.write(INDEX, raw, this.indexMirror) && stored;
  }

  flush(): void {
    for (const mirror of this.mirrors.values()) mirror.flush();
    this.indexMirror.flush();
  }
}
