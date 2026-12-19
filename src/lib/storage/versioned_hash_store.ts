import type FastSync from "../../main";
import { dump, getPluginDir, LocalStateFileMirror } from "../utils/helpers";

type StoreKind = "cache" | "baseline";
type HashSource = "localStorage" | "mirror";
type Slot = 0 | 1;
const FORMAT = "fast-note-sync-hash-state";

export interface BaselineIdentity {
  device: string;
  scope: string;
  confirmed: string[];
  cursors: [number, number];
  recovered: boolean;
  needsFullSync: boolean;
}

interface Snapshot {
  revision: number;
  data: Record<string, unknown>;
  identity?: BaselineIdentity;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export class VersionedHashStore {
  private readonly mirror: LocalStateFileMirror;
  private readonly slots: [LocalStateFileMirror, LocalStateFileMirror];
  private readonly slotNames: [string, string];
  private activeSlot: Slot | null = null;
  private revision = 0;
  private failedWrites = 0;
  private writeVerified: boolean | null = null;
  private loadedMirrorRevision: number | null = null;
  private loadedMirrorEntries: number | null = null;

  constructor(
    private readonly plugin: FastSync,
    private readonly key: string,
    private readonly fileName: string,
    private readonly kind: StoreKind,
  ) {
    this.slotNames = [fileName, fileName.replace(/\.json$/, ".previous.json")];
    this.mirror = new LocalStateFileMirror(plugin, fileName, data => this.writeMirror(data));
    this.slots = [this.mirror, new LocalStateFileMirror(plugin, this.slotNames[1])];
  }

  private readLocal(key = this.key): string | null {
    const data: unknown = this.plugin.app.loadLocalStorage(key);
    return typeof data === "string" ? data : null;
  }

  private decode(raw: string | null): Snapshot | null {
    if (raw === null) return null;
    let value: unknown;
    try { value = JSON.parse(raw); } catch { return null; }
    if (!isRecord(value)) return null;
    const versioned = value.format === FORMAT;
    const v2 = versioned && value.version === 2 && this.kind === "baseline";
    let revision = 0;
    if (versioned) {
      if ((!v2 && value.version !== 1) || value.kind !== this.kind || typeof value.revision !== "number" ||
        !Number.isSafeInteger(value.revision) || value.revision < 1) return null;
      revision = value.revision;
    }
    const data = versioned ? value.data : value;
    if (!isRecord(data)) return null;
    const entries: [string, unknown][] = [];
    for (const [path, record] of Object.entries(data)) {
      if (this.kind === "baseline" || typeof record === "string") {
        if (typeof record !== "string") return null;
        entries.push([path, record]);
      } else {
        if (!isRecord(record) || typeof record.hash !== "string" ||
          !Number.isFinite(record.mtime) || !Number.isFinite(record.size)) return null;
        entries.push([path, { hash: record.hash, mtime: record.mtime, size: record.size }]);
      }
    }

    let identity: BaselineIdentity | undefined;
    if (v2) {
      const meta = value.identity;
      if (!isRecord(meta) || typeof meta.device !== "string" || !meta.device ||
        typeof meta.scope !== "string" || !meta.scope || !Array.isArray(meta.confirmed) ||
        typeof meta.recovered !== "boolean" || typeof meta.needsFullSync !== "boolean") return null;
      const cursors = meta.cursors;
      if (!Array.isArray(cursors) || cursors.length !== 2 || typeof cursors[0] !== "number" ||
        typeof cursors[1] !== "number" || !cursors.every(time => Number.isFinite(time) && time >= 0)) return null;
      const confirmed = new Set<string>();
      for (const path of meta.confirmed) {
        if (typeof path !== "string" || !Object.prototype.hasOwnProperty.call(data, path) || data[path] === "") return null;
        confirmed.add(path);
      }
      identity = { device: meta.device, scope: meta.scope, confirmed: [...confirmed].sort(),
        cursors: [cursors[0], cursors[1]], recovered: meta.recovered, needsFullSync: meta.needsFullSync };
    }
    return { revision, data: Object.fromEntries(entries), identity };
  }

  private equivalent(a: Snapshot, b: Snapshot): boolean {
    const normalize = ({ data, identity }: Snapshot) => [
      Object.entries(data).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0),
      identity,
    ];
    return JSON.stringify(normalize(a)) === JSON.stringify(normalize(b));
  }

  async load(preferredSlot?: Slot) {
    let localRaw = this.readLocal();
    if (localRaw === null && this.kind === "cache") {
      const vaultName = this.plugin.app.vault.getName();
      for (const key of [
        `fns-${vaultName}-fileHashMap`, `fast-note-sync-${vaultName}-fileHashMap`,
        `fast-note-sync-${vaultName}-file-hash-map`, `fast-note-sync-file-hash-map-${vaultName}`,
      ]) {
        const raw = this.readLocal(key);
        if (this.decode(raw)) { localRaw = raw; break; }
      }
    }
    // Read both slots before overwriting either. A rejected read is not an absent file.
    const mirrorRaws = await Promise.all(this.slots.map(slot => slot.read(true)));
    const local = this.decode(localRaw);
    const primary = this.decode(mirrorRaws[0]);
    const secondary = this.decode(mirrorRaws[1]);
    const slotConflict = !!(primary && secondary && primary.revision === secondary.revision &&
      !this.equivalent(primary, secondary));
    const latestSlot = secondary && (!primary || secondary.revision > primary.revision) ? 1 : 0;
    const selectedSlot = preferredSlot ?? latestSlot;
    const mirror = selectedSlot === 0 ? primary : secondary;
    this.activeSlot = mirror ? selectedSlot : null;
    this.loadedMirrorRevision = mirror?.revision ?? null;
    this.loadedMirrorEntries = mirror ? Object.keys(mirror.data).length : null;
    this.revision = Math.max(this.revision, local?.revision ?? 0, primary?.revision ?? 0, secondary?.revision ?? 0);

    const damagedMirror = (mirrorRaws[0] !== null && !primary) || (mirrorRaws[1] !== null && !secondary);
    const read = { local, mirror, localRaw, mirrorRaws, slotConflict, damagedMirror };
    const selected = (snapshot: Snapshot | null, source: HashSource | "conflict" | null) =>
      ({ ...read, snapshot, source });
    if (preferredSlot !== undefined) {
      if (!mirror) throw new Error(`No valid ${this.kind} mirror is available`);
      return selected(mirror, "mirror");
    }
    if (slotConflict || (local && mirror && local.revision === mirror.revision &&
      (this.kind === "baseline" || local.revision > 0) && !this.equivalent(local, mirror))) return selected(null, "conflict");

    if (mirror && (!local || mirror.revision > local.revision)) return selected(mirror, "mirror");
    if (local) return selected(local, "localStorage");
    return selected(null, this.kind === "baseline" && (localRaw !== null || mirrorRaws.some(raw => raw !== null))
      ? "conflict" : null);
  }

  private encode(data: Record<string, unknown>, identity?: BaselineIdentity): string {
    if (this.revision === Number.MAX_SAFE_INTEGER) throw new Error("Hash snapshot revision exhausted");
    return JSON.stringify({ format: FORMAT, version: identity ? 2 : 1, kind: this.kind,
      revision: ++this.revision, identity, data });
  }

  private writeLocal(encoded: string): void {
    let verified = false;
    try {
      this.plugin.app.saveLocalStorage(this.key, encoded);
      verified = this.readLocal() === encoded;
    } catch (error) {
      dump(`Hash storage: ${this.kind} localStorage write/read failed`, error);
    }
    if (!verified) {
      this.failedWrites++;
      if (this.writeVerified !== false) dump(`Hash storage: ${this.kind} localStorage write did not persist; using mirror`);
    }
    this.writeVerified = verified;
  }

  private async writeMirror(encoded: string): Promise<void> {
    // Publish into the inactive slot; leave the last verified generation untouched on failure.
    const slot = this.activeSlot === 0 ? 1 : 0;
    const path = `${getPluginDir(this.plugin)}/${this.slotNames[slot]}`;
    await this.plugin.app.vault.adapter.write(path, encoded);
    if (await this.slots[slot].read(true) !== encoded) throw new Error(`Hash mirror verification failed: ${path}`);
    this.activeSlot = slot;
  }

  save(data: Record<string, unknown>, identity?: BaselineIdentity): void {
    const encoded = this.encode(data, identity);
    this.writeLocal(encoded);
    this.mirror.scheduleWrite(encoded);
  }

  stageRecovery(data: Record<string, unknown>, identity?: BaselineIdentity): string {
    const encoded = this.encode(data, identity);
    this.mirror.scheduleWrite(encoded);
    return encoded;
  }

  commitRecovery(encoded: string): void {
    this.writeLocal(encoded);
  }

  flush(): void { this.mirror.flush(); }
  async flushAsync(): Promise<void> { await this.mirror.flushAsync(); }

  async backupSources(dir: string, { localRaw, mirrorRaws }: Awaited<ReturnType<VersionedHashStore["load"]>>): Promise<void> {
    const adapter = this.plugin.app.vault.adapter;
    for (const [name, raw] of [
      [`${this.fileName}.localStorage.json`, localRaw],
      ...mirrorRaws.map((raw, slot) => [`${this.slotNames[slot]}.mirror.json`, raw] as const),
    ] as const) {
      if (raw === null) continue;
      const path = `${dir}/${name}`;
      await adapter.write(path, raw);
      if (await adapter.read(path) !== raw) throw new Error(`Hash-state backup verification failed: ${name}`);
    }
  }

  getDiagnostics() {
    let local: Snapshot | null = null;
    try { local = this.decode(this.readLocal()); } catch (error) {
      dump(`Hash storage: ${this.kind} localStorage read failed`, error);
    }
    return {
      revision: this.revision,
      localStorageEntries: local ? Object.keys(local.data).length : null,
      localStorageRevision: local?.revision ?? null,
      lastLocalStorageWriteVerified: this.writeVerified,
      localStorageWriteFailures: this.failedWrites,
      loadedMirrorEntries: this.loadedMirrorEntries,
      loadedMirrorRevision: this.loadedMirrorRevision,
      mirrorWrite: this.mirror.getWriteDiagnostics(),
    };
  }
}
