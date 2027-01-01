// #359-1 regression test: replay floors (including floor=0 inventory rewind) must widen
// scanVaultForSync across all 4 domains (folder, note, file, setting/config), reuse valid
// cached hashes instead of re-hashing unchanged files on disk, and keep deletion/missing
// detection undistorted.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

const root = path.resolve(import.meta.dirname, "..");

class TFolder {
  constructor(p) { this.path = p; }
}

class TFile {
  constructor(p, stat) {
    this.path = p;
    this.extension = p.includes(".") ? p.split(".").pop() : "";
    this.stat = { ctime: 1, ...stat };
  }
}

let hashFileCalls = 0;
let noteReadCalls = 0;

function loadScanner() {
  const mod = { exports: {} };
  const code = ts.transpileModule(
    fs.readFileSync(path.join(root, "src/lib/sync/vault_scanner.ts"), "utf8"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
  ).outputText;

  const requireStub = (id) => {
    if (id === "obsidian") return { TFile, TFolder, normalizePath: (p) => p };
    if (id === "../utils/helpers") {
      return {
        hashContent: (s) => `ph:${s}`,
        hashContentAsync: async (s) => `hc:${s}`,
        dump: () => {},
        isPathExcluded: () => false,
        isFolderSyncPathExcluded: () => false,
        configIsPathExcluded: () => false,
        getConfigSyncCustomDirs: () => [],
        isLargeBinarySyncRisk: () => false,
        describeBinarySyncLimit: () => "",
        hashFileAsync: async (_app, p) => { hashFileCalls++; return `disk:${p}`; },
        formatFileSize: (n) => String(n),
        yieldToMain: async () => {},
        sleep: async () => {},
      };
    }
    if (id === "./operator_config") {
      return { configAllPaths: async () => [".obsidian/app.json"] };
    }
    if (id === "./empty_note_probe") {
      return { probeEmptyNoteInsteadOfUpload: () => false };
    }
    if (id === "./operator_file") {
      return { isPluginUnloading: false, hasPendingDownloadCommit: () => false };
    }
    if (id === "../storage/file_cloud_preview") {
      return { FileCloudPreview: { isRestrictedType: () => false } };
    }
    if (id === "./sync_log_manager") {
      return { SyncLogManager: { getInstance: () => ({ addOrUpdateLog: () => {} }) } };
    }
    return {};
  };

  vm.runInNewContext(code, {
    module: mod,
    exports: mod.exports,
    console,
    window: { setTimeout, clearTimeout },
    require: requireStub,
  });
  return mod.exports;
}

const { scanVaultForSync } = loadScanner();

function makePlugin({ offlineDeleteSyncEnabled = false } = {}) {
  const folder = new TFolder("docs");
  const note = new TFile("docs/old.md", { mtime: 100, size: 12 });
  const att = new TFile("assets/big.bin", { mtime: 100, size: 500_000_000 });
  const loaded = [folder, note, att];

  const meta = {
    lastNoteSyncTime: 1000,
    lastFileSyncTime: 1000,
    lastConfigSyncTime: 1000,
    lastFolderSyncTime: 1000,
  };

  const fileHashes = new Map([
    ["docs/old.md", { hash: "cached-note-hash", mtime: 100, size: 12 }],
    ["assets/big.bin", { hash: "cached-big-bin-hash", mtime: 100, size: 500_000_000 }],
    ["docs/deleted.md", { hash: "deleted-note-hash", mtime: 50, size: 5 }],
    ["assets/deleted.bin", { hash: "deleted-file-hash", mtime: 50, size: 10 }],
  ]);

  const configHashes = new Map([
    [".obsidian/app.json", { hash: "cached-cfg-hash", mtime: 100, size: 24 }],
    [".obsidian/deleted.json", { hash: "deleted-cfg-hash", mtime: 50, size: 8 }],
  ]);

  const folderMtimes = new Map([
    ["docs", 100],
    ["deleted-folder", 50],
  ]);

  return {
    currentSyncType: "incremental",
    settings: {
      syncEnabled: true,
      configSyncEnabled: true,
      readonlySyncEnabled: false,
      manualSyncEnabled: false,
      cloudPreviewEnabled: false,
      cloudPreviewTypeRestricted: true,
      offlineDeleteSyncEnabled,
      noteSyncLimit: 20,
      hashSyncLimitEnabled: true,
      hashSyncLimit: 20000,
    },
    syncState: {
      activeSyncContext: "ctx-scan",
      conflictedPaths: new Set(),
      announcedUploadHashes: new Map(),
    },
    app: {
      vault: {
        configDir: ".obsidian",
        getAllLoadedFiles: () => loaded,
        read: async () => { noteReadCalls++; return "old"; },
        adapter: {
          stat: async (p) => (p === ".obsidian/app.json" ? { mtime: 100, ctime: 1, size: 24 } : null),
        },
      },
    },
    progressTracker: { recordHashProgress: () => {} },
    localStorageManager: {
      getMetadata: (k) => meta[k],
      getStorageConfigs: async () => [],
    },
    folderSnapshotManager: {
      isReady: () => true,
      getMtime: (p) => folderMtimes.get(p) ?? null,
      getAllPaths: () => Array.from(folderMtimes.keys()),
    },
    fileHashManager: {
      getPathHash: (p) => fileHashes.get(p)?.hash ?? null,
      getValidHash: (p, mtime, size) => {
        const e = fileHashes.get(p);
        return e && e.mtime === mtime && e.size === size ? e.hash : null;
      },
      getAllPaths: () => Array.from(fileHashes.keys()),
      bulkSetFromScanned: () => {},
    },
    configHashManager: {
      isReady: () => true,
      getValidHash: (p, mtime, size) => {
        const e = configHashes.get(p);
        return e && e.mtime === mtime && e.size === size ? e.hash : null;
      },
      getAllPaths: () => Array.from(configHashes.keys()),
    },
    pendingNoteModifies: new Map(),
    pendingUploadHashes: new Map(),
    pendingConfigModifies: new Map(),
    scannedNoteHashes: new Map(),
    scannedFileHashes: new Map(),
    scannedConfigHashes: new Map(),
  };
}

(async () => {
  // 1. Baseline incremental scan without replayFloors skips unchanged files older than 1000
  hashFileCalls = 0;
  noteReadCalls = 0;
  const baseRes = await scanVaultForSync(makePlugin(), {
    context: "ctx-scan",
    isLoadLastTime: true,
    shouldSyncNotes: true,
    shouldSyncConfigs: true,
    hashingLogId: "h1",
  });
  assert.equal(baseRes.aborted, false);
  assert.equal(baseRes.noteData.lastTime, 1000);
  assert.equal(baseRes.noteData.notes.length, 0);
  assert.equal(baseRes.fileData.lastTime, 1000);
  assert.equal(baseRes.fileData.files.length, 0);
  assert.equal(baseRes.folderData.lastTime, 1000);
  assert.equal(baseRes.folderData.folders.length, 0);
  assert.equal(baseRes.configData.lastTime, 1000);
  assert.equal(baseRes.configData.configs.length, 0);

  // 2. Inventory rewind (replayFloors=0 on all 4 domains) forces full local manifest scan,
  // reuses cached (mtime, size) hashes (0 disk re-hashes!), and never sends { lastTime: 0, notes: [], files: [] }
  hashFileCalls = 0;
  noteReadCalls = 0;
  const fullFloors = new Map([["note", 0], ["file", 0], ["folder", 0], ["setting", 0]]);
  const warm = makePlugin();
  // A recently surveyed vault may have no dirty paths at all. Such a subset
  // must never be used as the inventory for a server-requested replay.
  const begin = incremental => ({
    subset: incremental ? [] : undefined,
    retry: new Set(),
    current: () => true,
    finish() {},
  });
  warm.fileHashManager.scanIndex = { begin: (_, incremental) => begin(incremental) };
  warm.configHashManager.beginInventory = begin;
  const rewindRes = await scanVaultForSync(warm, {
    context: "ctx-scan",
    isLoadLastTime: true,
    shouldSyncNotes: true,
    shouldSyncConfigs: true,
    hashingLogId: "h2",
    replayFloors: fullFloors,
  });
  assert.equal(rewindRes.aborted, false);
  assert.equal(rewindRes.noteData.lastTime, 0);
  assert.deepEqual(Array.from(rewindRes.noteData.notes, (n) => [n.path, n.contentHash]), [["docs/old.md", "cached-note-hash"]]);
  assert.equal(rewindRes.fileData.lastTime, 0);
  assert.deepEqual(Array.from(rewindRes.fileData.files, (f) => [f.path, f.contentHash]), [["assets/big.bin", "cached-big-bin-hash"]]);
  assert.equal(rewindRes.folderData.lastTime, 0);
  assert.deepEqual(Array.from(rewindRes.folderData.folders, (f) => f.path), ["docs"]);
  assert.equal(rewindRes.configData.lastTime, 0);
  assert.deepEqual(Array.from(rewindRes.configData.configs, (c) => [c.path, c.contentHash]), [[".obsidian/app.json", "cached-cfg-hash"]]);
  assert.equal(hashFileCalls, 0, "must reuse cached hashes for unchanged attachments/configs when floor=0");
  assert.equal(noteReadCalls, 0, "must reuse cached hashes for unchanged notes when floor=0");
  assert.equal(rewindRes.noteData.delNotes.length, 0, "delNotes must stay empty when offlineDeleteSyncEnabled=false");
  assert.equal(rewindRes.fileData.delFiles.length, 0, "delFiles must stay empty when offlineDeleteSyncEnabled=false");
  assert.equal(rewindRes.configData.delConfigs.length, 0, "delConfigs must stay empty when offlineDeleteSyncEnabled=false");

  // 3. With offlineDeleteSyncEnabled=true, delNotes/delFiles/delConfigs/delFolders remain exact under floor=0
  const delRes = await scanVaultForSync(makePlugin({ offlineDeleteSyncEnabled: true }), {
    context: "ctx-scan",
    isLoadLastTime: true,
    shouldSyncNotes: true,
    shouldSyncConfigs: true,
    hashingLogId: "h3",
    replayFloors: fullFloors,
  });
  assert.deepEqual(Array.from(delRes.noteData.delNotes, (d) => d.path), ["docs/deleted.md"]);
  assert.deepEqual(Array.from(delRes.fileData.delFiles, (d) => d.path), ["assets/deleted.bin"]);
  assert.deepEqual(Array.from(delRes.folderData.delFolders, (d) => d.path), ["deleted-folder"]);
  assert.deepEqual(Array.from(delRes.configData.delConfigs, (d) => d.path), [".obsidian/deleted.json"]);

  // 4. Per-domain partial floors widen ONLY domains whose floor <= file.mtime
  const partialFloors = new Map([["note", 50], ["folder", 50], ["file", 200], ["setting", 200]]);
  const partialRes = await scanVaultForSync(makePlugin(), {
    context: "ctx-scan",
    isLoadLastTime: true,
    shouldSyncNotes: true,
    shouldSyncConfigs: true,
    hashingLogId: "h4",
    replayFloors: partialFloors,
  });
  assert.equal(partialRes.noteData.lastTime, 50);
  assert.equal(partialRes.noteData.notes.length, 1);
  assert.equal(partialRes.folderData.lastTime, 50);
  assert.equal(partialRes.folderData.folders.length, 1);
  assert.equal(partialRes.fileData.lastTime, 200);
  assert.equal(partialRes.fileData.files.length, 0);
  assert.equal(partialRes.configData.lastTime, 200);
  assert.equal(partialRes.configData.configs.length, 0);

  console.log("replay scan floor tests passed");
})().catch((e) => { console.error(e); process.exitCode = 1; });

for (const offlineDeleteSyncEnabled of [true, false]) {
  const p = makePlugin({ offlineDeleteSyncEnabled });
  p.eventManager = { hasPendingRename: path => ["docs/deleted.md", "docs/old.md"].includes(path) };
  p.websocket = { hasPendingRename: path => ["assets/deleted.bin", "assets/big.bin"].includes(path) };
  const result = await scanVaultForSync(p, {
    context: "ctx-scan", isLoadLastTime: true, shouldSyncNotes: true, shouldSyncConfigs: false,
    hashingLogId: "moving", replayFloors: new Map([["note", 0], ["file", 0]]),
  });
  for (const list of [result.noteData.notes, result.noteData.missingNotes, result.noteData.delNotes,
    result.fileData.files, result.fileData.missingFiles, result.fileData.delFiles]) {
    assert.equal(list.length, 0, "live moves must not be split into a create and a missing path or delete");
  }
  assert.equal((offlineDeleteSyncEnabled ? result.folderData.delFolders : result.folderData.missingFolders).length, 1);
}
