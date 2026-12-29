import assert from "node:assert/strict";
import { createTsLoader } from "./helpers/load_ts.mjs";

const path = ".obsidian/app.json";
let inventories = 0;
let stats = 0;
let failed = false;
let mutate;
const plugin = {
  settings: { configSyncEnabled: true, offlineDeleteSyncEnabled: true },
  syncState: { activeSyncContext: "scan" },
  localStorageManager: { getMetadata: () => 500, getStorageConfigs: async () => [] },
  pendingConfigModifies: new Map(),
  scannedConfigHashes: new Map(),
  app: { vault: { configDir: ".obsidian", adapter: { stat: async () => {
    stats++;
    return { mtime: 100, size: 5, ctime: 90, type: "file" };
  } } } },
};
const loader = createTsLoader({
  mocks: id => {
    if (id === "obsidian") return { normalizePath: p => p };
    if (id.endsWith("/helpers")) return {
      LocalStateFileMirror: class {}, debounce: () => () => {}, dump() {},
      getConfigSyncCustomDirs: () => [], configIsPathExcluded: () => false,
      isLargeBinarySyncRisk: () => false, hashFileAsync: async () => "new", hashContent: p => p,
    };
    if (id.endsWith("/operator_config")) return { configAllPaths: async (_, __, incomplete) => {
      inventories++;
      if (mutate) mutate();
      if (failed) { incomplete(); return []; }
      return [path];
    } };
    return {};
  },
});
const { ConfigHashManager } = loader.load("src/lib/storage/config_hash_manager.ts");
const { scanVaultForSync } = loader.load("src/lib/sync/vault_scanner.ts");
const manager = plugin.configHashManager = new ConfigHashManager(plugin);
manager.isInitialized = true;
manager.resetInventory(true);
manager.setFileHash(path, "old", 100, 5);
async function scan() {
  return (await scanVaultForSync(plugin, { context: "scan", isLoadLastTime: true, shouldSyncConfigs: true })).configData;
}
await scan();
await scan();
assert.equal(inventories, 1);
assert.equal(stats, 1, "clean configs require no stat calls");
manager.observeConfig(path);
const edit = await scan();
assert.equal(edit.configs[0].contentHash, "new");
assert.equal(manager.getPathHash(path), "old");
assert.equal((await scan()).configs.length, 1);
assert.equal(inventories, 1);
failed = true;
manager.observeConfig(".obsidian/new.json");
assert.equal((await scan()).delConfigs.length, 0, "list error cannot trigger offline deletes");
assert.equal((await scan()).delConfigs.length, 0);
assert.equal(inventories, 3);
failed = false;
manager.setFileHash(".obsidian/gone.json", "gone", 100, 5);
mutate = () => manager.observeConfig(path);
assert.equal((await scan()).delConfigs.length, 0, "concurrent event invalidates inventory");
mutate = null;
assert.equal((await scan()).delConfigs[0].path, ".obsidian/gone.json");
console.log("PASS: independent config inventory, offline edits and partial listing guard");

// --- Regression tests for watchable filtering, Round-1 offline deletion, and mutator inventory coherence ---
{
  const realPathRules = createTsLoader({
    mocks: id => {
      if (id === "obsidian") return { normalizePath: p => p.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "") };
      return {};
    },
  }).load("src/lib/utils/path_rules.ts");

  const realOpConfig = createTsLoader({
    mocks: id => {
      if (id === "obsidian") return { normalizePath: p => p.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "") };
      if (id.endsWith("/helpers")) return {
        ...realPathRules,
        dump() {}, dumpError() {}, hashContent: p => p,
        getSafeCtime: s => s?.ctime ?? 0, showSyncNotice() {},
        hashFileAsync: async () => "h", checkAndNotifyCaseConflict: () => false,
        notifySyncFailureOnce() {}, adapterRemove: async () => {},
      };
      return {};
    },
  }).load("src/lib/sync/operator_config.ts");

  const disk = new Map([
    [".obsidian/app.json", { mtime: 100, size: 5, ctime: 90, type: "file", hash: "app-v1" }],
    [".obsidian/hotkeys.json", { mtime: 100, size: 6, ctime: 90, type: "file", hash: "hk-v1" }],
  ]);
  let regInventories = 0;
  let regStats = 0;
  let regMutate = null;

  const regPlugin = {
    manifest: { id: "fast-note-sync" },
    settings: {
      configSyncEnabled: true,
      offlineDeleteSyncEnabled: true,
      syncExcludeWhitelist: "",
      syncExcludeFolders: "",
      configSyncOtherDirs: "",
    },
    syncState: { activeSyncContext: "reg-scan" },
    ignoredConfigFiles: new Set(),
    localStorageManager: { getMetadata: () => 500, getStorageConfigs: async () => [], syncPathPrefix: ".obsidian/fast-note-sync-localstorage/" },
    pendingConfigModifies: new Map(),
    scannedConfigHashes: new Map(),
    websocket: { isAuth: false },
    app: {
      loadLocalStorage: () => null,
      saveLocalStorage() {},
      vault: {
        configDir: ".obsidian",
        adapter: {
          stat: async (p) => {
            regStats++;
            return disk.get(p) ?? null;
          },
        },
      },
    },
  };

  const regLoader = createTsLoader({
    globals: { window: { setTimeout() {}, clearTimeout() {} } },
    mocks: id => {
      if (id === "obsidian") return {
        TFile: class {}, TFolder: class {}, Platform: { isMobile: false },
        normalizePath: p => p.replace(/\\/g, "/").replace(/^\/+|\/+$/g, ""),
      };
      if (id.endsWith("/helpers")) return {
        ...realPathRules,
        LocalStateFileMirror: class { scheduleWrite() {} flush() {} },
        debounce: () => () => {},
        dump() {},
        dumpError() {},
        isLargeBinarySyncRisk: () => false,
        hashFileAsync: async (_, p) => disk.get(p)?.hash ?? "missing",
        hashContent: p => p,
        sleep: async () => {},
      };
      if (id.endsWith("/operator_config")) return {
        isWatchableConfigPath: realOpConfig.isWatchableConfigPath,
        configAllPaths: async () => {
          regInventories++;
          if (regMutate) regMutate();
          return Array.from(disk.keys());
        },
      };
      return {};
    },
  });

  const { ConfigHashManager: RegConfigHashManager } = regLoader.load("src/lib/storage/config_hash_manager.ts");
  const { scanVaultForSync: regScanVault } = regLoader.load("src/lib/sync/vault_scanner.ts");
  const { EventManager: RegEventManager } = regLoader.load("src/lib/utils/events_manager.ts");

  const regManager = regPlugin.configHashManager = new RegConfigHashManager(regPlugin);
  const regEvents = new RegEventManager(regPlugin);
  regManager.isInitialized = true;
  regManager.resetInventory(true);
  regManager.setFileHash(".obsidian/app.json", "app-v1", 100, 5);
  regManager.setFileHash(".obsidian/hotkeys.json", "hk-v1", 100, 6);

  const regScan = async () => (await regScanVault(regPlugin, {
    context: "reg-scan",
    isLoadLastTime: true,
    shouldSyncNotes: false,
    shouldSyncConfigs: true,
    hashingLogId: "reg",
  })).configData;

  // (a) Unwatched .obsidian/ files (workspace.json, .git, .DS_Store, invalid plugin/theme/snippet paths, self mirror)
  // must NOT bump revision, wipe manifest, or cancel delConfigs/missingConfigs.
  await regScan();
  assert.equal(regInventories, 1);
  const statsAfterInit = regStats;
  for (const noisy of [
    ".obsidian/workspace.json",
    ".obsidian/workspace-mobile.json",
    ".obsidian/.DS_Store",
    ".obsidian/.git/HEAD",
    ".obsidian/plugins/my-plugin/readme.md",
    ".obsidian/plugins/my-plugin/sub/nested.json",
    ".obsidian/themes/Minimal/README.md",
    ".obsidian/snippets/notes.txt",
    ".obsidian/plugins/fast-note-sync/fileHashMap.json",
  ]) {
    regEvents.watchRaw(noisy);
    regManager.observeConfig(noisy);
  }
  await regScan();
  assert.equal(regInventories, 1, "unwatched .obsidian files must not reset config inventory");
  assert.equal(regStats, statsAfterInit, "unwatched .obsidian files must not cause stat calls");

  // Concurrent workspace.json writes during a full scan must NOT cancel delConfigs or missingConfigs.
  regManager.setFileHash(".obsidian/deleted-during-ws.json", "gone-h", 100, 5);
  regMutate = () => regEvents.watchRaw(".obsidian/workspace.json");
  const delWithWsNoise = await regScan();
  assert.deepEqual(Array.from(delWithWsNoise.delConfigs, c => c.path), [".obsidian/deleted-during-ws.json"],
    "workspace.json write during scan must not cancel delConfigs");
  regPlugin.settings.offlineDeleteSyncEnabled = false;
  const missingWithWsNoise = await regScan();
  assert.deepEqual(Array.from(missingWithWsNoise.missingConfigs, c => c.path), [".obsidian/deleted-during-ws.json"],
    "workspace.json write during scan must not cancel missingConfigs");
  regMutate = null;
  regManager.removeFileHash(".obsidian/deleted-during-ws.json");
  regPlugin.settings.offlineDeleteSyncEnabled = true;

  // Guardrail #3: whitelisted workspace.json and custom configSyncOtherDirs MUST still be observed.
  regPlugin.settings.syncExcludeWhitelist = ".obsidian/workspace.json";
  regPlugin.settings.configSyncOtherDirs = "my-custom";
  disk.set(".obsidian/workspace.json", { mtime: 100, size: 7, ctime: 90, type: "file", hash: "ws-v1" });
  disk.set("my-custom/sub/tool.toml", { mtime: 100, size: 8, ctime: 90, type: "file", hash: "tool-v1" });
  regManager.setFileHash(".obsidian/workspace.json", "ws-v1", 100, 7);
  regManager.setFileHash("my-custom/sub/tool.toml", "tool-v1", 100, 8);
  await regScan();
  const invBeforeCustomEdit = regInventories;
  disk.set(".obsidian/workspace.json", { mtime: 100, size: 7, ctime: 90, type: "file", hash: "ws-v2" });
  disk.set("my-custom/sub/tool.toml", { mtime: 100, size: 8, ctime: 90, type: "file", hash: "tool-v2" });
  regEvents.watchRaw(".obsidian/workspace.json");
  regEvents.watchRaw("my-custom/sub/tool.toml");
  const customEdit = await regScan();
  assert.equal(regInventories, invBeforeCustomEdit, "known whitelisted & custom files stay incremental");
  assert.deepEqual(
    Array.from(customEdit.configs, c => `${c.path}:${c.contentHash}`).sort(),
    [".obsidian/workspace.json:ws-v2", "my-custom/sub/tool.toml:tool-v2"],
    "whitelisted workspace.json and custom configSyncOtherDirs must never be dropped",
  );
  // Restore clean baseline for next section.
  disk.delete(".obsidian/workspace.json");
  disk.delete("my-custom/sub/tool.toml");
  regManager.removeFileHash(".obsidian/workspace.json");
  regManager.removeFileHash("my-custom/sub/tool.toml");
  regPlugin.settings.syncExcludeWhitelist = "";
  regPlugin.settings.configSyncOtherDirs = "";

  // (b) Offline deletion of an already-cached config file (e.g. .obsidian/hotkeys.json) must be
  // detected on Round 1, with zero duplicate configs when another subset file also changed.
  await regScan();
  const invBeforeOfflineDel = regInventories;
  disk.set(".obsidian/app.json", { mtime: 100, size: 5, ctime: 90, type: "file", hash: "app-v2" });
  disk.delete(".obsidian/hotkeys.json");
  regEvents.watchRaw(".obsidian/app.json");
  regEvents.watchRaw(".obsidian/hotkeys.json");
  const round1Del = await regScan();
  assert.equal(regInventories, invBeforeOfflineDel + 1, "missing subset stat triggers same-round full fallback");
  assert.deepEqual(Array.from(round1Del.delConfigs, c => c.path), [".obsidian/hotkeys.json"],
    "offline config deletion must be detected in Round 1");
  assert.equal(Array.from(round1Del.configs).filter(c => c.path === ".obsidian/app.json").length, 1,
    "fallback full pass must not push duplicate config entries");

  // Also verify Round 1 missingConfigs when offlineDeleteSyncEnabled is false.
  disk.set(".obsidian/app.json", { mtime: 100, size: 5, ctime: 90, type: "file", hash: "app-v2" });
  disk.set(".obsidian/hotkeys.json", { mtime: 100, size: 6, ctime: 90, type: "file", hash: "hk-v1" });
  regManager.setFileHash(".obsidian/app.json", "app-v2", 100, 5);
  regManager.setFileHash(".obsidian/hotkeys.json", "hk-v1", 100, 6);
  regPlugin.settings.offlineDeleteSyncEnabled = false;
  await regScan();
  disk.delete(".obsidian/hotkeys.json");
  regEvents.watchRaw(".obsidian/hotkeys.json");
  const round1Missing = await regScan();
  assert.deepEqual(Array.from(round1Missing.missingConfigs, c => c.path), [".obsidian/hotkeys.json"],
    "offline missing config must be detected in Round 1");

  // (c) Mutator inventory coherence & Guardrail #5 (bulkSetFromScanned / normal ACK / empty SyncEnd).
  regPlugin.settings.offlineDeleteSyncEnabled = true;
  disk.set(".obsidian/hotkeys.json", { mtime: 100, size: 6, ctime: 90, type: "file", hash: "hk-v1" });
  await regScan();
  const invStable = regInventories;

  // In-flight round must NOT be invalidated by bulkSetFromScanned, empty SyncEnd batch ops, or normal ACK of tracked path.
  const activeRound = regManager.beginInventory(true);
  assert.ok(activeRound && activeRound.current());
  regManager.bulkSetFromScanned(new Map([[".obsidian/app.json", { hash: "app-v2", mtime: 100, size: 5 }]]));
  regManager.removeFileHashes([]);
  await regManager.setFileHashes([]);
  regManager.setFileHash(".obsidian/app.json", "app-v2", 100, 5);
  assert.equal(activeRound.current(), true, "bulkSetFromScanned, empty batch ops, and normal ACK must not break configRound.current()");
  activeRound.finish([], true, false);

  // removeFileHash must clear manifest.paths and changed (no ghost entry).
  regEvents.watchRaw(".obsidian/hotkeys.json");
  disk.delete(".obsidian/hotkeys.json");
  regManager.removeFileHash(".obsidian/hotkeys.json");
  const statsBeforePostDeleteScan = regStats;
  await regScan();
  assert.equal(regInventories, invStable, "removeFileHash drops deleted path from changed without forcing fallback");
  assert.equal(regStats, statsBeforePostDeleteScan, "deleted path removed by removeFileHash must not be stat'd as ghost");
  // Recreating the previously removed path must be treated as unknown (not ghost-cached in manifest) and trigger re-inventory.
  disk.set(".obsidian/hotkeys.json", { mtime: 120, size: 9, ctime: 120, type: "file", hash: "hk-recreated" });
  regEvents.watchRaw(".obsidian/hotkeys.json");
  const recreated = await regScan();
  assert.equal(regInventories, invStable + 1, "recreating a path removed by removeFileHash must trigger full inventory");
  assert.ok(recreated.configs.some(c => c.path === ".obsidian/hotkeys.json" && c.contentHash === "hk-recreated"));

  // Baseline-only setFileHash(..., 0, 0) must surface path in incremental scan without full inventory.
  regManager.setFileHash(".obsidian/hotkeys.json", "hk-recreated", 120, 9);
  await regScan();
  const invBeforeZeroStat = regInventories;
  regManager.setFileHash(".obsidian/app.json", "app-v2", 0, 0);
  const zeroStatScan = await regScan();
  assert.equal(regInventories, invBeforeZeroStat);
  assert.ok(zeroStatScan.configs.some(c => c.path === ".obsidian/app.json"));

  // cleanupExcludedHashes must invalidate inventory.
  regManager.setFileHash(".obsidian/app.json", "app-v2", 100, 5);
  await regScan();
  const invBeforeCleanup = regInventories;
  regManager.cleanupExcludedHashes();
  await regScan();
  assert.equal(regInventories, invBeforeCleanup + 1, "cleanupExcludedHashes must reset inventory");

  console.log("PASS: config watchable filter, Round-1 offline delete fallback, and mutator inventory coherence");
}
