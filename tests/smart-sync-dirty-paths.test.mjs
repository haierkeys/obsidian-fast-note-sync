import assert from "node:assert/strict";
import { createTsLoader } from "./helpers/load_ts.mjs";

class TFile {
  constructor(path) {
    this.path = path;
    this.extension = path.split(".").pop();
    this.stat = { mtime: 100, ctime: 50, size: 4 };
  }
}
const note = new TFile("draft.md");
const attachment = new TFile("photo.png");
const quiet = new TFile("unchanged.md");
const files = [note, attachment, quiet];
const storage = new Map();
const reads = [];
const vault = {
  getAllLoadedFiles: () => files,
  read: async file => { reads.push(file.path); return "edit"; },
};
const noop = () => {};
const helpers = {
  dump: noop, debounce: () => noop, isPathExcluded: () => false,
  isLargeBinarySyncRisk: () => false, getConfigSyncCustomDirs: () => [],
  hashContent: path => path, hashContentAsync: async value => value,
  hashFileAsync: async (_, path) => { reads.push(path); return "data"; },
  LocalStateFileMirror: class { async read() { return null; } scheduleWrite() {} flush() {} },
};
const loader = createTsLoader({
  globals: { window: { setTimeout: noop, clearTimeout: noop } },
  mocks: id => {
    if (id === "./hash_partitions") return undefined;
    if (id === "obsidian") return { TFile, TFolder: class {} };
    if (id.endsWith("/helpers")) return helpers;
    if (id.endsWith("/operator_file")) return { hasPendingDownloadCommit: () => false };
    return {};
  },
});
const { FileHashManager } = loader.load("src/lib/storage/file_hash_manager.ts");
const { scanVaultForSync } = loader.load("src/lib/sync/vault_scanner.ts");
const { EventManager } = loader.load("src/lib/utils/events_manager.ts");
const plugin = {
  app: { vault, loadLocalStorage: key => storage.get(key), saveLocalStorage: (key, value) => storage.set(key, value) },
  settings: { syncEnabled: true },
  syncState: { conflictedPaths: new Set() },
  scannedNoteHashes: new Map(), scannedFileHashes: new Map(),
  pendingNoteModifies: new Map(), pendingUploadHashes: new Map(),
  localStorageManager: { getMetadata: () => 500 },
  isIgnoredFile: () => false,
  websocket: { isAuth: false },
};
const scan = (isLoadLastTime = true) => scanVaultForSync(plugin, {
  context: "test", isLoadLastTime, shouldSyncNotes: true, shouldSyncConfigs: false, hashingLogId: "test",
});
plugin.fileHashManager = new FileHashManager(plugin);
const events = new EventManager(plugin);
for (const f of files) plugin.fileHashManager.setFileHash(f.path, "base", 100, 4);
plugin.fileHashManager.flush();
assert.equal((await scan()).noteData.notes.length, 0);
assert.equal((await scan(false)).fileData.files.length, 1);
assert.deepEqual(reads, [], "matching baselines reuse the local cache");

// Same-size, same-timestamp edits while disconnected survive a plugin restart.
events.watchModify(note);
events.watchModify(attachment);
plugin.fileHashManager.flush();
plugin.fileHashManager = new FileHashManager(plugin);
await plugin.fileHashManager.initialize();
const first = await scan();
assert.deepEqual(reads, [note.path, attachment.path]);
assert.equal(first.noteData.notes[0].contentHash, "edit");
assert.equal(first.fileData.files[0].contentHash, "data");
assert.equal(first.noteData.notes[0].baseHash, "base");
assert.equal(first.fileData.files[0].baseHash, "base");
const retry = await scan();
assert.equal(retry.noteData.notes.length, 1);
assert.equal(retry.fileData.files.length, 1);
assert.equal(reads.length, 2, "a scan is not an ACK, but its hashes are reusable");

plugin.fileHashManager.setFileHash(note.path, "edit", 100, 4);
plugin.fileHashManager.setFileHash(attachment.path, "data", 100, 4);
assert.equal((await scan()).noteData.notes.length, 0);
note.stat.mtime = 110;
vault.read = async () => { events.watchModify(note); return "stale"; };
assert.equal((await scan()).noteData.notes.length, 0);
assert.equal(plugin.fileHashManager.getValidHash(note.path, 110, 4), null);
vault.read = async () => "last";
assert.equal((await scan()).noteData.notes[0].contentHash, "last");
assert.equal(plugin.fileHashManager.getPathHash(note.path), "edit");

// Pending and conflicted paths must not get the clean-path optimization.
plugin.pendingUploadHashes.set(attachment.path, "data");
plugin.syncState.conflictedPaths.add(quiet.path);
const pending = await scan();
assert.equal(pending.fileData.files[0].path, attachment.path);
assert.ok(pending.noteData.notes.some(item => item.path === quiet.path));
plugin.pendingUploadHashes.clear();
plugin.syncState.conflictedPaths.clear();

// Ignore the plugin's own writes, but invalidate an offline rename target.
plugin.isIgnoredFile = () => true;
events.watchModify(quiet);
assert.equal(plugin.fileHashManager.getValidHash(quiet.path, 100, 4), "base");
plugin.isIgnoredFile = () => false;
events.watchRename(quiet, "previous.md");
assert.equal(plugin.fileHashManager.getValidHash(quiet.path, 100, 4), null);
assert.equal(plugin.fileHashManager.getPathHash(quiet.path), "base");
assert.ok((await scan()).noteData.notes.some(item => item.path === quiet.path && item.contentHash === "last"));
console.log("PASS: Smart Sync invalidates stale cache entries and preserves unacknowledged changes");

// A complete inventory enables path-only incremental scans. Missing candidates
// and structural events must switch back before applying deletion policy.
let inventories = 0;
vault.getAllLoadedFiles = () => { inventories++; return files; };
vault.getFileByPath = path => files.find(file => file.path === path) ?? null;
plugin.syncState.activeSyncContext = "test";
plugin.fileHashManager.scanIndex.listen(true);
for (const f of files) plugin.fileHashManager.setFileHash(f.path, "base", f.stat.mtime, f.stat.size);
await scan();
events.watchModify(note);
assert.equal((await scan()).noteData.notes[0].path, note.path);
assert.equal((await scan()).noteData.notes[0].path, note.path, "unacknowledged edit remains a candidate");
assert.equal(inventories, 1);
plugin.fileHashManager.setFileHash(note.path, "last", note.stat.mtime, note.stat.size);
assert.equal((await scan()).noteData.notes.length, 0);
// Cache invalidations via removeCachedHash and baseline-only setFileHash(..., 0, 0)
// must touch scanIndex so the next incremental scan re-evaluates them immediately.
plugin.fileHashManager.removeCachedHash(attachment.path);
assert.equal((await scan()).fileData.files[0].path, attachment.path, "removeCachedHash must surface in incremental scan");
assert.equal(inventories, 1);
plugin.fileHashManager.setFileHash(attachment.path, "data", attachment.stat.mtime, attachment.stat.size);
assert.equal((await scan()).fileData.files.length, 0);
plugin.fileHashManager.setFileHash(note.path, "base", 0, 0);
assert.equal((await scan()).noteData.notes[0].path, note.path, "baseline-only setFileHash(..., 0, 0) must surface in incremental scan");
assert.equal(inventories, 1);
plugin.fileHashManager.setFileHash(note.path, "last", note.stat.mtime, note.stat.size);
assert.equal((await scan()).noteData.notes.length, 0);
plugin.settings.offlineDeleteSyncEnabled = true;
await scan();
assert.equal(inventories, 2);
events.watchModify(quiet);
files.pop();
const deletion = await scan();
assert.equal(deletion.noteData.delNotes.length, 1);
assert.equal(deletion.noteData.delNotes[0].path, quiet.path);
assert.equal(inventories, 3);
files.push(quiet);
await scan();
events.watchDelete(attachment);
await scan();
assert.equal(inventories, 5);
await scan(false);
assert.equal(inventories, 6);
plugin.fileHashManager.scanIndex.listen(false);
await scan();
await scan();
assert.equal(inventories, 8, "a vault without listeners always enumerates");

// Bounded stat audits must not compete with foreground sync and must resume.
plugin.settings.syncEnabled = true;
plugin.fileHashManager.isInitialized = true;
let inspected = 0;
vault.getFileByPath = () => { inspected++; return null; };
for (let i = 0; i < 100; i++) plugin.fileHashManager.setFileHash("idle-" + i, "base", 1, 1);
plugin.isSyncing = true;
plugin.fileHashManager.auditSlice();
assert.equal(inspected, 0);
plugin.isSyncing = false;
plugin.syncState.activeSyncContext = "scan-in-flight";
plugin.fileHashManager.auditSlice();
assert.equal(inspected, 0, "idle audit must yield while activeSyncContext is set");
plugin.syncState.activeSyncContext = null;
plugin.fileHashManager.auditSlice();
assert.ok(inspected > 0 && inspected <= 64);
for (let i = 0; i < 10 && plugin.fileHashManager.auditCursor; i++) plugin.fileHashManager.auditSlice();
assert.equal(inspected, plugin.fileHashManager.getStats().totalFiles);

// A chain of moves inside one debounce window retains the original source.
plugin.websocket.isAuth = true;
plugin.settings.syncUpdateDelay = 500;
const moved = new TFile("middle.md");
events.watchRename(moved, "original.md");
moved.path = "final.md";
events.watchRename(moved, "middle.md");
assert.equal(events.hasPendingRename("original.md"), true);
assert.equal(events.hasPendingRename("middle.md"), false);
assert.equal(events.hasPendingRename("final.md"), true);
events.stop();
assert.equal(events.hasPendingRename("original.md"), false);
