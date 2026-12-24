import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

// #205 (follow-up): the first-install baseline migration (hashMap -> syncHashMap) fabricates a
// sync baseline for never-synced files. Fabricating one for an EMPTY local note (Obsidian's
// auto-created daily note on a new device joining an existing vault) defeats the empty-note
// probe: the first sync would upload the empty file and overwrite the server copy. The
// migration must skip size-0 files; non-empty files keep getting a baseline (upgrade users).
const root = path.resolve(import.meta.dirname, "..");

function transpile(relPath) {
  const sourcePath = path.join(root, relPath);
  const source = fs.readFileSync(sourcePath, "utf8");
  return ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    fileName: sourcePath,
  }).outputText;
}

function loadModule(relPath, requireStub, extraGlobals = {}) {
  const module = { exports: {} };
  vm.runInNewContext(transpile(relPath), {
    require: requireStub, module, exports: module.exports, console,
    window: { setTimeout, clearTimeout }, setTimeout, clearTimeout,
    ...extraGlobals,
  });
  return module.exports;
}

const helpersRequireStub = (id) => {
  switch (id) {
    case "obsidian":
      return {
        Notice: class { setMessage() {} hide() {} },
        normalizePath: (p) => p,
        TFolder: class {}, Platform: { isMobile: false }, App: class {},
      };
    case "../../i18n/lang":
      return { $: (key) => key };
    case "../../main":
      return {};
    case "../sync/sync_log_manager":
      return { SyncLogManager: { getInstance: () => ({ addOrUpdateLog: () => undefined }) } };
    case "../helpers_obsidian_bypass":
      return { nativeFetch: () => undefined, vaultDelete: () => undefined, dump: () => undefined, dumpError: () => undefined, setLogEnabled: () => undefined, logLevel: () => undefined };
    default:
      throw new Error(`Unexpected require in helpers: ${id}`);
  }
};
const helpers = loadModule("src/lib/utils/helpers.ts", helpersRequireStub, {
  activeDocument: undefined,
  crypto: { getRandomValues: (a) => a },
});
const { FileHashManager } = loadModule("src/lib/storage/file_hash_manager.ts", (id) => {
  if (id === "../utils/helpers") return helpers;
  if (id === "../../i18n/lang") return { $: (k) => k };
  if (id === "../../main") return {};
  throw new Error(`Unexpected require in file_hash_manager: ${id}`);
});

function makeFakePlugin(localStorageMap, files, { read } = {}) {
  return {
    manifest: { id: "fast-note-sync", dir: ".obsidian/plugins/fast-note-sync" },
    settings: {},
    app: {
      loadLocalStorage: (key) => (localStorageMap.has(key) ? localStorageMap.get(key) : null),
      saveLocalStorage: (key, value) => {
        if (value === null || value === undefined) localStorageMap.delete(key);
        else localStorageMap.set(key, String(value));
      },
      vault: {
        configDir: ".obsidian",
        getName: () => "TestVault",
        getFiles: () => files,
        adapter: {
          exists: async () => false,
          read: async () => { throw new Error("ENOENT"); },
          write: async () => undefined,
        },
        read: read ?? (async (f) => (f.path === "diary/today.md" ? "" : "real note")),
      },
    },
  };
}

// Fresh install: startup scan fills the disk-hash cache and migrates computed hashes into the
// sync baseline. The empty daily note (size 0) must be skipped so the empty-note probe still
// runs; a non-empty file keeps its migrated baseline (existing upgrade behavior).
{
  const ls = new Map();
  const files = [
    { path: "diary/today.md", extension: "md", stat: { ctime: 1, mtime: 1, size: 0 } },
    { path: "diary/real.md", extension: "md", stat: { ctime: 1, mtime: 1, size: 9 } },
  ];
  const mgr = new FileHashManager(makeFakePlugin(ls, files));
  await mgr.initialize();
  mgr.flush();
  const realHash = await helpers.hashContentAsync("real note");
  assert.equal(mgr.getPathHash("diary/real.md"), realHash, "fresh install: non-empty file keeps its migrated baseline");
  assert.equal(mgr.getPathHash("diary/today.md"), null, "fresh install: empty note gets NO fabricated baseline (#205)");
  assert.notEqual(mgr.getValidHash("diary/real.md", 1, 9), null, "fresh install: disk-hash cache is still populated");
  assert.notEqual(mgr.getValidHash("diary/today.md", 1, 0), null, "fresh install: empty note still has its disk-hash cache");
  const migrated = JSON.parse(ls.get("fns-syncHashMap"));
  assert.deepEqual(Object.keys(migrated), ["diary/real.md"], "fresh install: only non-empty files are migrated into the sync baseline");
}

// Upgrade user: hashMap pre-populated (old version data), no syncHashMap. Non-empty entries
// are promoted to syncHashMap as before; size-0 entries are skipped.
{
  const ls = new Map();
  ls.set("fns-fileHashMap", JSON.stringify({
    "a/old.md": { hash: "h1", mtime: 1, size: 5 },
    "a/blank.md": { hash: "h0", mtime: 1, size: 0 },
  }));
  const mgr = new FileHashManager(makeFakePlugin(ls, []));
  await mgr.initialize();
  mgr.flush();
  assert.equal(mgr.getPathHash("a/old.md"), "h1", "upgrade: non-empty legacy entry keeps its migrated baseline");
  assert.equal(mgr.getPathHash("a/blank.md"), null, "upgrade: empty entry is not migrated");
  const migrated = JSON.parse(ls.get("fns-syncHashMap"));
  assert.deepEqual(Object.keys(migrated), ["a/old.md"], "upgrade: empty entry is absent from the migrated sync baseline");
  assert.equal(mgr.getValidHash("a/blank.md", 1, 0), "h0", "upgrade: empty entry's disk-hash cache is untouched");
}

// End-to-end with the probe: fresh install, empty daily note (no baseline after migration).
{
  class TFile { constructor(p) { this.path = p; this.stat = { size: 0, mtime: 1, ctime: 1 }; } }
  const logs = [];
  const helpersStub = new Proxy({
    isPathExcluded: () => false,
    checkAndNotifyCaseConflict: () => false,
    hashContent: (s) => `h${s.length}`,
    hashContentAsync: async (s) => `h${s.length}`,
    getSafeCtime: (stat) => stat.ctime ?? 0,
    getPluginDir: () => ".obsidian/plugins/fast-note-sync",
    vaultDelete: async (vault, file) => { vault.__deleted.push(file.path); },
    dump: () => undefined,
    dumpError: () => undefined,
  }, { get: (target, name) => target[name] ?? (() => undefined) });
  const ops = loadModule("src/lib/sync/operator_note.ts", (id) => {
    if (id === "obsidian") return { TFile, normalizePath: (p) => p };
    if (id === "../utils/helpers") return helpersStub;
    if (id === "./remote_path_guard") return { blockAliasedRemoteMutation: () => false };
    if (id === "./remote_delete_guard") return loadModule("src/lib/sync/remote_delete_guard.ts", () => ({}));
    if (id === "./sync_log_manager") return { SyncLogManager: { getInstance: () => ({ addLog: (...a) => logs.push(a) }) } };
    throw new Error(`Unexpected require in operator_note: ${id}`);
  }, { Map, Set, Date, Promise, WeakMap });

  const makeFresh = () => {
    const ls = new Map();
    const files = [{ path: "diary/today.md", extension: "md", stat: { ctime: 1, mtime: 1, size: 0 } }];
    const mgr = new FileHashManager(makeFakePlugin(ls, files));
    const file = new TFile("diary/today.md");
    const sent = [], written = [], completed = [], ignored = new Set();
    const plugin = {
      settings: { syncEnabled: true, readonlySyncEnabled: false, manualSyncEnabled: false, vault: "v" },
      app: {
        fileManager: {
          trashFile: async (f) => { plugin.app.vault.__deleted.push(f.path); },
        },
        vault: {
          __deleted: [],
          getFileByPath: (p) => (p === file.path ? file : null),
          read: async () => "",
          modify: async (f, data) => written.push([f.path, data]),
          create: async (p, data) => written.push([p, data]),
          createFolder: async () => {},
          getFolderByPath: () => ({}),
          adapter: { exists: async () => false, mkdir: async () => {}, write: async () => {} },
        },
      },
      lockManager: { withLock: async (_, fn) => fn() },
      websocket: { SendMessage: async (action, data, _before, after) => { sent.push([action, data.path]); after?.(); } },
      syncState: { conflictedPaths: new Set(), newConflictedPathsThisRound: new Set(), pendingNotePushPageIndex: new Map() },
      fileHashManager: mgr,
      lastSyncMtime: new Map(), lastSyncPathDeleted: new Set(),
      pendingNoteModifies: new Map(), pendingNoteDeleteAcks: new Set(),
      localStorageManager: { getMetadata: () => 0, setMetadata() {}, savePending() {}, setConflictedPaths() {} },
      concurrencyLimiter: { waitForSlot: async () => true, releaseSlot() {} },
      statusBarManager: { updateConflictBadge() {} },
      isIgnoredFile: (p) => ignored.has(p),
      addIgnoredFile: (p) => ignored.add(p),
      removeIgnoredFile: (p) => ignored.delete(p),
      noteSyncTasks: { failed: 0 }, recordSyncCompleted: (...a) => completed.push(a),
    };
    return { file, sent, written, completed, ignored, deleted: plugin.app.vault.__deleted, plugin, mgr, ls };
  };

  // Server HAS the note -> NeedPush is intercepted by the probe -> NoteRePush -> NoteSyncModify
  // overwrites the local empty file and establishes the baseline.
  {
    const f = makeFresh();
    await f.mgr.initialize();
    assert.equal(f.mgr.getPathHash(f.file.path), null, "fresh install: no baseline for the empty note before sync");
    await ops.receiveNoteUpload({ path: f.file.path, pageIndex: 0 }, f.plugin);
    assert.deepEqual(f.sent, [["NoteRePush", f.file.path]], "NeedPush for never-synced empty note answered with a probe, not an upload");
    await ops.receiveNoteSyncModify({ path: f.file.path, content: "server diary", contentHash: "hs", ctime: 1, mtime: 9, lastTime: 0, pageIndex: 0 }, f.plugin);
    assert.deepEqual(f.written, [[f.file.path, "server diary"]], "server content overwrites the empty local file");
    assert.equal(f.plugin.syncState.conflictedPaths.size, 0, "no conflict raised");
    assert.equal(f.mgr.getPathHash(f.file.path), "hs", "baseline established after the server overwrite");
  }

  // Server does NOT have it -> probe verdict NoteSyncDelete keeps the local empty file and
  // re-uploads it as a genuine create.
  {
    const f = makeFresh();
    await f.mgr.initialize();
    await ops.receiveNoteUpload({ path: f.file.path, pageIndex: 0 }, f.plugin);
    await ops.receiveNoteSyncDelete({ path: f.file.path, pageIndex: 0 }, f.plugin);
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(f.deleted, [], "local empty note not deleted");
    assert.deepEqual(f.sent, [["NoteRePush", f.file.path], ["NoteModify", f.file.path]], "probe then direct empty-file upload");
    assert.equal(f.ignored.size, 0, "ignored-file guard released");
  }
}

console.log("empty note fabricated-baseline tests passed");
