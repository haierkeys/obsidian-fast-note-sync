import assert from "node:assert/strict";
import test from "node:test";
import { createTsLoader } from "./helpers/load_ts.mjs";

class TFile {
  constructor(path) {
    this.path = path;
    this.extension = path.split(".").at(-1);
    this.stat = {size: 9, mtime: 1, ctime: 1};
  }
}
const noop = () => {};
const logs = [];
const files = ["a.md", "b.bin", "excluded.md", "partial.bin"].map(path => new TFile(path));
const loader = createTsLoader({
  globals: {window: {setTimeout: noop}},
  mocks: id => ({
    obsidian: {TFile, TFolder: class {}, normalizePath: path => path},
    "../utils/helpers": {
      dump: noop, formatFileSize: String, generateUUID: () => "test", showSyncNotice: noop,
      readVaultNoteText: async () => "updated", hashContentAsync: async text => "note:" + text,
      hashContent: p => p, hashFileAsync: async (_, path) => "fresh:" + path,
      getConfigSyncCustomDirs: () => [], isPathExcluded: path => path === "excluded.md",
      isLargeBinarySyncRisk: () => false, configIsPathExcluded: () => false,
    },
    "./operator_file": {hasPendingDownloadCommit: (_,path) => path === "partial.bin"},
    "./operator_config": {configAllPaths: async () => [".obsidian/app.json"]},
    "./conflict_manager": {pruneStaleConflictBackups: noop},
    "./sync_log_manager": {SyncLogManager: {getInstance: () => ({addOrUpdateLog: row => logs.push(row)})}},
    "../../i18n/lang": {$: key => key},
  })[id] ?? (id === "./vault_scanner" ? undefined : {}),
});
const {scanVaultForSync} = loader.load("src/lib/sync/vault_scanner.ts");
const {startupDeepSync} = loader.load("src/lib/sync/operator.ts");

function fixture() {
  const cache = {scanGuard: () => () => true, getValidHash: () => "cached", getPathHash: () => "acknowledged", bulkSetFromScanned: noop};
  const pending = {clear: noop};
  return {
    app: {vault: {configDir: ".obsidian", getAllLoadedFiles: () => files, adapter: {stat: async () => files[0].stat}}},
    settings: {syncEnabled: true, configSyncEnabled: true, hashSyncLimit: 10},
    fileHashManager: cache, configHashManager: cache, localStorageManager: {getStorageConfigs: async () => []},
    syncState: {activeSyncContext: "test", newConflictedPathsThisRound: pending, announcedUploadHashes: new Map(),
      pendingNotePushPageIndex: pending, pendingFilePushPageIndex: pending, pendingConfigPushPageIndex: pending},
    pendingDeleteNotePaths: pending, pendingDeleteFilePaths: pending, pendingDeleteFolderPaths: pending,
    pendingDeleteConfigPaths: pending, pendingNoteDeleteAcks: pending, pendingFileDeleteAcks: pending, pendingConfigDeleteAcks: pending,
    scannedNoteHashes: new Map(), scannedFileHashes: new Map(), scannedConfigHashes: new Map(),
    menuManager: {ribbonIconStatus: true}, websocket: {isAuth: true, isConnected: () => true},
    resetSyncTasks: noop, updateStatusBar: noop, syncPageStateMap: pending, progressTracker: {reset: noop},
  };
}

test("deep recovery re-reads unchanged metadata, preserves ACKs and respects exclusions", async () => {
  const p = fixture();
  const scan = deepScan => scanVaultForSync(p, {context:"test", isLoadLastTime:false, shouldSyncNotes:true, shouldSyncConfigs:true, deepScan});
  const fresh = await scan(true);
  assert.equal(fresh.noteData.notes.length,1);
  assert.equal(fresh.fileData.files.length,1);
  assert.equal(fresh.noteData.notes[0].contentHash,"note:updated");
  assert.equal(fresh.fileData.files[0].contentHash,"fresh:b.bin");
  assert.equal(fresh.configData.configs[0].contentHash,"fresh:.obsidian/app.json");
  assert.equal(fresh.noteData.notes[0].baseHash,"acknowledged");
  assert.equal(fresh.fileData.files[0].baseHash,"acknowledged");
  assert.equal(fresh.noteData.lastTime,0);
  const regular = await scan(false);
  assert.equal(regular.noteData.notes[0].contentHash,"cached");
  assert.equal(regular.fileData.files[0].contentHash,"cached");
  assert.equal(regular.configData.configs[0].contentHash,"cached");
});

test("the deep entry stops at the hash limit and replaces pending progress with a failure", async () => {
  const p = fixture();
  p.settings.hashSyncLimit = 1;
  await startupDeepSync(p);
  assert.equal(p.isSyncing,false);
  assert.equal(p.syncState.activeSyncContext,null);
  assert.equal(logs.at(-1).id,logs.at(-2).id);
  assert.equal(logs.at(-1).status,"error");
  assert.equal(logs.at(-1).action,"SyncFailed");
  assert.match(logs.at(-1).message,/hash_limit/);
});
