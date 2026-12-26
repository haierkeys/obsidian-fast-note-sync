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
