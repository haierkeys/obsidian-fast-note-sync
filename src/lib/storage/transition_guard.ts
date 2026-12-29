import type { App } from "obsidian";

export interface TransitionGuardOptions {
  pluginDir?: string;
  pluginId?: string;
  pluginData?: unknown;
  localStorage?: Pick<Storage, "length" | "key"> | null;
}

const INCOMPATIBLE_STORAGE_KEYS = [
  "fns-hash-schema",
  "fns-hash-revisions-v2",
  "fns-hash-parts-v1",
] as const;

const PARTITION_KEY_PREFIX = "fns-hash-part-v1-";

const HASH_CACHE_NAMES = [
  "fileHashMap",
  "syncHashMap",
  "configHashMap",
] as const;

const DEFAULT_PLUGIN_ID = "fast-note-sync";

function parseJsonObject(raw: unknown): Record<string, unknown> | null {
  if (raw == null || raw === "") return null;
  let value: unknown = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

// The app storage namespace belongs to the vault, not the plugin ID. A plain
// path-map reader would mistake the fields in an envelope for tracked paths.
// Corrupt JSON or non-envelope values return false so genuine 2.5.1 vaults
// are not permanently paused by a broken plain cache.
export function wrappedCache(raw: unknown): boolean {
  const map = parseJsonObject(raw);
  if (!map) return false;
  return (
    (map.format === "fns-map-1" && ("rows" in map || "generation" in map)) ||
    (typeof map.schema === "number" && ("entries" in map || "confirmationTracked" in map))
  );
}

function hasIncompatiblePluginData(raw: unknown): boolean {
  const data = parseJsonObject(raw);
  if (!data) return false;
  return "syncListMode" in data && data.syncListMode != null;
}

function safeLoadLocalStorage(app: App, key: string): unknown {
  try {
    if (typeof app?.loadLocalStorage !== "function") return null;
    return app.loadLocalStorage(key);
  } catch {
    return null;
  }
}

function hasPartitionKeys(app: App, storageOverride?: Pick<Storage, "length" | "key"> | null): boolean {
  const firstBucket = safeLoadLocalStorage(app, `${PARTITION_KEY_PREFIX}0`);
  if (firstBucket != null && firstBucket !== "") return true;

  try {
    const storage = storageOverride !== undefined
      ? storageOverride
      : (typeof window !== "undefined" ? window.localStorage : null);
    if (!storage || typeof storage.length !== "number" || typeof storage.key !== "function") {
      return false;
    }
    const appId = typeof (app as { appId?: unknown })?.appId === "string"
      ? (app as { appId?: string }).appId
      : "";
    const prefixed = appId ? `${appId}-${PARTITION_KEY_PREFIX}` : "";
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (!key) continue;
      if (key.startsWith(PARTITION_KEY_PREFIX)) return true;
      if (prefixed && key.startsWith(prefixed)) return true;
    }
  } catch {
    return false;
  }
  return false;
}

function normalizeDir(dir?: string): string {
  if (!dir) return "";
  return dir.replace(/\\/g, "/").replace(/\/+$/, "");
}

async function safeAdapterExists(adapter: App["vault"]["adapter"] | undefined, path: string): Promise<boolean> {
  try {
    if (!adapter || typeof adapter.exists !== "function") return false;
    return Boolean(await adapter.exists(path));
  } catch {
    return false;
  }
}

async function safeAdapterRead(adapter: App["vault"]["adapter"] | undefined, path: string): Promise<string | null> {
  try {
    if (!adapter || typeof adapter.read !== "function") return null;
    if (typeof adapter.exists === "function" && !(await adapter.exists(path))) {
      return null;
    }
    return await adapter.read(path);
  } catch {
    return null;
  }
}

// Run before loading credentials, restoring queues, registering events or
// touching storage. Pause only when cross-format vault state is positively
// detected, without mutating either installation.
export async function incompatibleSyncState(
  app: App,
  options?: TransitionGuardOptions
): Promise<boolean> {
  for (const key of INCOMPATIBLE_STORAGE_KEYS) {
    const value = safeLoadLocalStorage(app, key);
    if (value != null && value !== "") return true;
  }

  if (hasPartitionKeys(app, options?.localStorage)) {
    return true;
  }

  for (const name of HASH_CACHE_NAMES) {
    if (wrappedCache(safeLoadLocalStorage(app, `fns-${name}`))) {
      return true;
    }
  }

  if (options?.pluginData !== undefined && hasIncompatiblePluginData(options.pluginData)) {
    return true;
  }

  const adapter = app?.vault?.adapter;
  const configDir = normalizeDir(app?.vault?.configDir);
  if (configDir && await safeAdapterExists(adapter, `${configDir}/fns-sync-rules.json`)) {
    return true;
  }

  const pluginId = options?.pluginId || DEFAULT_PLUGIN_ID;
  const pluginDir = normalizeDir(options?.pluginDir) || (configDir ? `${configDir}/plugins/${pluginId}` : "");

  const mirrorDirs = Array.from(new Set([pluginDir, configDir].filter(Boolean)));
  for (const dir of mirrorDirs) {
    for (const name of HASH_CACHE_NAMES) {
      const raw = await safeAdapterRead(adapter, `${dir}/${name}.json`);
      if (wrappedCache(raw)) {
        return true;
      }
    }
  }

  if (options?.pluginData === undefined && pluginDir) {
    const rawData = await safeAdapterRead(adapter, `${pluginDir}/data.json`);
    if (hasIncompatiblePluginData(rawData)) {
      return true;
    }
  }

  return false;
}
