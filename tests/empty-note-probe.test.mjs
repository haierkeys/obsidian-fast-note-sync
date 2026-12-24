import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

// #205: a never-synced empty local note (e.g. Obsidian's auto-created daily note) must not
// overwrite the server copy. Both upload entries (live noteModify and scan-driven
// receiveNoteUpload) hold the upload and probe with NoteRePush instead:
// - server has the note  -> NoteSyncModify overwrites the local empty file
// - server doesn't      -> NoteSyncDelete keeps the local empty file and re-uploads it directly
// An empty note WITH a sync baseline (user deliberately cleared it) still uploads directly.
const root = path.resolve(import.meta.dirname, "..");
class TFile { constructor(p) { this.path = p; this.stat = { size: 0, mtime: 5, ctime: 1 }; } }
const logs = [];
function load(name) {
  const sourcePath = path.join(root, `src/lib/sync/${name}.ts`);
  const source = fs.readFileSync(sourcePath, "utf8");
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    fileName: sourcePath,
  }).outputText;
  const module = { exports: {} };
  const helpers = new Proxy({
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
  vm.runInNewContext(code, {
    module, exports: module.exports, console, Map, Set, Date, Promise, WeakMap,
    window: { setTimeout: (fn) => { fn(); return 1; }, clearTimeout() {} },
    require(id) {
      if (id === "obsidian") return { TFile, normalizePath: (p) => p };
      if (id === "../utils/helpers") return helpers;
      if (id === "./remote_path_guard") return { blockAliasedRemoteMutation: () => false };
      if (id === "./remote_delete_guard") return load("remote_delete_guard");
      if (id === "./sync_log_manager") return { SyncLogManager: { getInstance: () => ({ addLog: (...a) => logs.push(a) }) } };
      throw new Error(`Unexpected require in operator_note: ${id}`);
    },
  });
  return module.exports;
}
const note = load("operator_note");

function fixture({ content = "", base = null, conflicted = false } = {}, { sendMode = "ok" } = {}) {
  const file = new TFile("diary/2026-11-18.md"), sent = [], completed = [], written = [], ignored = new Set();
  const plugin = {
    settings: { syncEnabled: true, readonlySyncEnabled: false, manualSyncEnabled: false, vault: "v" },
    app: {
      fileManager: {
        trashFile: async (f) => { plugin.app.vault.__deleted.push(f.path); },
      },
      vault: {
        __deleted: [],
        getFileByPath: (p) => (p === file.path ? file : null),
        read: async () => content,
        modify: async (f, data) => written.push([f.path, data]),
        create: async (p, data) => written.push([p, data]),
        createFolder: async () => {},
        getFolderByPath: () => ({}),
        adapter: { exists: async () => false, mkdir: async () => {}, write: async () => {} },
      },
    },
    lockManager: { withLock: async (_, fn) => fn() },
    websocket: {
      SendMessage: async (action, data, _before, after) => {
        sent.push([action, data.path]);
        // 模拟“消息真正交给连接”：第四个回调只在真正发出时被调用
        // Simulate "handed to the connection": the 4th-arg callback only fires on a real send
        if (sendMode === "ok") after?.();
        if (sendMode === "reject") throw new Error("connection not open");
      },
    },
    syncState: {
      conflictedPaths: new Set(conflicted ? [file.path] : []),
      newConflictedPathsThisRound: new Set(),
      pendingNotePushPageIndex: new Map(),
    },
    fileHashManager: {
      getPathHash: () => base,
      getValidHash: () => null,
      setFileHash(p, hash) { this.getPathHash = () => hash; },
      removeFileHash() {},
    },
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
  return { file, plugin, sent, completed, written, ignored, deleted: plugin.app.vault.__deleted };
}

// --- live path (noteModify) ---
// never-synced empty note: upload held, probe sent instead
{
  const f = fixture();
  await note.noteModify(f.file, f.plugin, true);
  assert.deepEqual(f.sent, [["NoteRePush", f.file.path]], "live: probe instead of upload");
  assert.equal(note.isEmptyNoteProbePending(f.plugin, f.file.path), true, "live: probe is tracked as pending");
  // repeated modify events while probing must not spam a second probe
  await note.noteModify(f.file, f.plugin, true);
  assert.equal(f.sent.length, 1, "live: probe is deduplicated while in flight");
  assert.equal(f.ignored.size, 0, "live: ignored-file guard is released on the probe path");
}
// empty note WITH a baseline (user cleared a synced note): uploads directly
{
  const f = fixture({ base: "h5" });
  await note.noteModify(f.file, f.plugin, true);
  assert.deepEqual(f.sent, [["NoteModify", f.file.path]], "live: baseline present, empty note uploads");
}
// non-empty never-synced note: uploads directly
{
  const f = fixture({ content: "hello" });
  await note.noteModify(f.file, f.plugin, true);
  assert.deepEqual(f.sent, [["NoteModify", f.file.path]], "live: non-empty note uploads");
}
// conflicted path: upload paused by #276, and probe guard itself skips conflicted paths
{
  const f = fixture({ conflicted: true });
  await note.noteModify(f.file, f.plugin, true);
  assert.deepEqual(f.sent, [], "live: conflicted path pauses upload (#276)");
  assert.equal(note.probeEmptyNoteInsteadOfUpload(f.plugin, f.file.path, "", null), false, "probe guard skips conflicted paths");
}

// --- scan path (receiveNoteUpload / NeedPush) ---
// never-synced empty note: NeedPush answered with a probe, page item still completed
{
  const f = fixture();
  await note.receiveNoteUpload({ path: f.file.path, pageIndex: 3 }, f.plugin);
  assert.deepEqual(f.sent, [["NoteRePush", f.file.path]], "scan: probe instead of upload");
  assert.deepEqual(f.completed, [["note", 3]], "scan: held NeedPush still completes its page item");
  assert.equal(f.plugin.syncState.pendingNotePushPageIndex.size, 0, "scan: intercepted NeedPush drops its page attribution");
  assert.equal(f.ignored.size, 0, "scan: ignored-file guard is released on the probe path");
}
// empty note WITH a baseline: NeedPush answered with a normal upload
{
  const f = fixture({ base: "h5" });
  await note.receiveNoteUpload({ path: f.file.path, pageIndex: 3 }, f.plugin);
  assert.deepEqual(f.sent, [["NoteModify", f.file.path]], "scan: baseline present, empty note uploads");
}

// --- probe verdict: server HAS the note -> NoteSyncModify overwrites the local empty file ---
{
  const f = fixture();
  await note.noteModify(f.file, f.plugin, true);
  assert.equal(f.sent.length, 1, "probe sent");
  await note.receiveNoteSyncModify({
    path: f.file.path, content: "server diary", contentHash: "hs",
    ctime: 1, mtime: 9, lastTime: 0, pageIndex: 0,
  }, f.plugin);
  assert.deepEqual(f.written, [[f.file.path, "server diary"]], "verdict modify: server content written locally");
  assert.equal(f.plugin.fileHashManager.getPathHash(), "hs", "verdict modify: baseline established");
  assert.equal(note.isEmptyNoteProbePending(f.plugin, f.file.path), false, "verdict modify: probe is no longer pending");
  // baseline now exists: a later empty modify is a deliberate clear and uploads normally
  f.sent.length = 0;
  await note.noteModify(f.file, f.plugin, true);
  assert.deepEqual(f.sent, [["NoteModify", f.file.path]], "after server overwrite, empty modify uploads (baseline exists)");
}

// --- probe verdict: server DOES NOT have the note -> NoteSyncDelete keeps the local empty
// --- file and re-uploads it directly (must not be deleted, must not probe again) ---
{
  const f = fixture();
  await note.noteModify(f.file, f.plugin, true);
  assert.equal(f.sent[0][0], "NoteRePush", "probe sent");
  assert.equal(note.isEmptyNoteProbePending(f.plugin, f.file.path), true, "probe pending before verdict");
  await note.receiveNoteSyncDelete({ path: f.file.path, pageIndex: 0 }, f.plugin);
  assert.deepEqual(f.deleted, [], "verdict delete: local empty file is NOT deleted");
  assert.equal(f.plugin.noteSyncTasks.failed, 0, "verdict delete: not counted as failure");
  assert.equal(note.isEmptyNoteProbePending(f.plugin, f.file.path), false, "verdict delete: probe is cleared");
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(f.sent.slice(1), [["NoteModify", f.file.path]], "verdict delete: empty file re-uploaded directly");
  assert.equal(f.sent.filter((s) => s[0] === "NoteRePush").length, 1, "verdict delete: no repeated probe loop");
}

// --- a remote NoteSyncDelete for a path with no in-flight probe still deletes as before ---
{
  const f = fixture({ content: "", base: "h0" });
  await note.receiveNoteSyncDelete({ path: f.file.path, pageIndex: 0 }, f.plugin);
  assert.deepEqual(f.deleted, [f.file.path], "plain remote delete still deletes the local file");
  assert.deepEqual(f.sent, [], "plain remote delete sends nothing");
}

// --- disconnect clears in-flight probe state; the next modify re-probes ---
{
  const f = fixture();
  await note.noteModify(f.file, f.plugin, true);
  assert.equal(f.sent.length, 1, "probe sent");
  note.clearEmptyNoteProbes(f.plugin);
  assert.equal(note.isEmptyNoteProbePending(f.plugin, f.file.path), false, "cleared on disconnect");
  f.sent.length = 0;
  await note.noteModify(f.file, f.plugin, true);
  assert.deepEqual(f.sent, [["NoteRePush", f.file.path]], "after disconnect-clear, modify re-probes");
}

// --- a probe whose message never actually left (connection closed / dropped) must not stay
// --- "in flight" forever; the next scan probes again. The upload is still held either way. ---
{
  const f = fixture({}, { sendMode: "drop" });
  assert.equal(note.probeEmptyNoteInsteadOfUpload(f.plugin, f.file.path, "", null), true, "dropped: upload still held");
  await new Promise((r) => setImmediate(r));
  assert.equal(note.probeEmptyNoteInsteadOfUpload(f.plugin, f.file.path, "", null), true, "dropped: still held on retry");
  assert.equal(f.sent.length, 2, "dropped: the unsent probe is released and re-sent");
}

// --- a probe that was really sent is not repeated within the TTL ---
{
  const f = fixture();
  assert.equal(note.probeEmptyNoteInsteadOfUpload(f.plugin, f.file.path, "", null), true);
  await new Promise((r) => setImmediate(r));
  assert.equal(note.probeEmptyNoteInsteadOfUpload(f.plugin, f.file.path, "", null), true, "in-flight: upload held");
  assert.equal(f.sent.length, 1, "in-flight: no duplicate probe within the TTL");
}

// --- a probe with no verdict past the 60s TTL is retried ---
{
  const f = fixture();
  assert.equal(note.probeEmptyNoteInsteadOfUpload(f.plugin, f.file.path, "", null), true);
  await new Promise((r) => setImmediate(r));
  const realNow = Date.now;
  const base = realNow();
  try {
    Date.now = () => base + 61_000;
    assert.equal(note.probeEmptyNoteInsteadOfUpload(f.plugin, f.file.path, "", null), true, "expired: upload still held");
  } finally {
    Date.now = realNow;
  }
  assert.equal(f.sent.length, 2, "expired: the probe is re-sent after the TTL");
}

// --- a rejected send releases the registration ---
{
  const f = fixture({}, { sendMode: "reject" });
  assert.equal(note.probeEmptyNoteInsteadOfUpload(f.plugin, f.file.path, "", null), true, "rejected: upload still held");
  await new Promise((r) => setImmediate(r));
  assert.equal(note.probeEmptyNoteInsteadOfUpload(f.plugin, f.file.path, "", null), true, "rejected: still held on retry");
  assert.equal(f.sent.length, 2, "rejected: the next scan re-sends");
}

// --- releaseEmptyNoteProbe (plain server error) allows an immediate re-probe ---
{
  const f = fixture();
  assert.equal(note.probeEmptyNoteInsteadOfUpload(f.plugin, f.file.path, "", null), true);
  await new Promise((r) => setImmediate(r));
  note.releaseEmptyNoteProbe(f.plugin, f.file.path);
  assert.equal(note.probeEmptyNoteInsteadOfUpload(f.plugin, f.file.path, "", null), true, "released: upload still held");
  assert.equal(f.sent.length, 2, "released: the next scan re-sends");
}

assert(logs.some((l) => l[1] === "NoteEmptyProbe"), "probe is recorded in the sync log");
console.log("empty note probe tests passed");
