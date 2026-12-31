import assert from "node:assert/strict";
import { test } from "node:test";
import { createTsLoader } from "./helpers/load_ts.mjs";

const noop = () => {};
class TFile {
  constructor(path) {
    this.path = path;
    this.name = path.split("/").pop();
    this.stat = { size: 1, mtime: 9, ctime: 1 };
  }
}

const notices = [];
const logs = [];
const backups = [];
const marked = [];

const helpers = new Proxy({
  readVaultNoteText: (app, file) => app.vault.read(file),
  isPathExcluded: () => false,
  isLargeBinarySyncRisk: () => false,
  checkAndNotifyCaseConflict: () => false,
  hashContent: s => "p" + String(s).length,
  hashContentAsync: async s => "h" + s,
  getSafeCtime: () => 1,
  dump: noop,
  dumpError: noop,
  notifySyncFailureOnce: noop,
  showSyncNotice: message => notices.push(message),
}, { get: (target, name) => target[name] ?? (() => undefined) });

const loader = createTsLoader({
  fallbackEmpty: true,
  globals: { window: { setTimeout: fn => fn(), clearTimeout: noop } },
  mocks: id => {
    if (id === "obsidian") return { TFile, TAbstractFile: Object, normalizePath: p => String(p) };
    if (id.includes("utils/helpers")) return helpers;
    if (id.includes("remote_path_guard")) return { blockAliasedRemoteMutation: () => false };
    if (id.includes("remote_delete_guard")) return { decideRemoteDeleteAction: async () => "delete" };
    if (id.includes("conflict_manager")) {
      return {
        safeWriteConflictBackups: async (_plugin, path, options) => { backups.push([path, options]); },
        markConflictPath: (_plugin, path) => { marked.push(path); },
        clearConflictPath: () => false,
        clearConflictBackupsForPath: async () => {},
      };
    }
    if (id.includes("sync_log_manager")) {
      return { SyncLogManager: { getInstance: () => ({ addLog: (...args) => logs.push(args), addOrUpdateLog: noop }) } };
    }
    if (id.includes("empty_note_probe")) {
      return {
        probeEmptyNoteInsteadOfUpload: () => false,
        consumeEmptyNoteProbe: noop,
        isEmptyNoteProbePending: () => false,
        markEmptyNoteConfirmedAbsent: noop,
        clearEmptyNoteConfirmedAbsent: noop,
        releaseEmptyNoteProbe: noop,
        clearEmptyNoteProbes: noop,
      };
    }
    if (id.includes("file_cloud_preview") || id.includes("http_api_service")) return {};
    return undefined;
  },
});
const ops = loader.load("src/lib/sync/operator_note.ts");

function basePlugin() {
  const trashed = [];
  const file = new TFile("a.md");
  return {
    trashed,
    settings: { syncEnabled: true, readonlySyncEnabled: false, vault: "v" },
    app: {
      fileManager: { trashFile: async f => { trashed.push(f.path); } },
      vault: {
        getFileByPath: path => (path === "a.md" ? file : null),
        read: async () => "content",
        delete: async f => { trashed.push(f.path); },
      },
    },
    lockManager: { withLock: async (_path, fn) => fn() },
    websocket: { SendMessage: async () => {}, useNoteCommit: () => false },
    fileHashManager: {
      getPathHash: () => null, getValidHash: () => null,
      setFileHash: noop, removeFileHash: noop, setBaselineHash: noop,
    },
    pendingNoteModifies: new Map(),
    pendingNoteDeleteAcks: new Set(),
    pendingNoteRenames: new Map(),
    pendingFileDeleteAcks: new Set(),
    pendingFileRenames: [],
    lastSyncPathDeleted: new Set(),
    lastSyncMtime: new Map(),
    localStorageManager: { getMetadata: () => 0, setMetadata: noop, savePending: noop },
    concurrencyLimiter: { waitForSlot: async () => true, releaseSlot: noop, releaseFifoSlot: noop },
    syncState: { activeSyncContext: null, conflictedPaths: new Set(), pendingNotePushPageIndex: new Map() },
    isIgnoredFile: () => false,
    addIgnoredFile: noop,
    removeIgnoredFile: noop,
    recordSyncCompleted: noop,
    noteSyncTasks: { failed: 0 },
    fileSyncTasks: { failed: 0 },
  };
}

test("receiveNoteSyncDelete defers a delete while the outbox owns the recreated source", async () => {
  const deferred = [];
  const plugin = basePlugin();
  plugin.syncOutbox = {
    deferRecreatedDelete: (path, lastTime) => { deferred.push([path, lastTime]); return true; },
  };
  await ops.receiveNoteSyncDelete({ path: "a.md", lastTime: 3010 }, plugin);
  assert.deepEqual(deferred, [["a.md", 3010]]);
  assert.deepEqual(plugin.trashed, []);
  assert.equal(plugin.noteSyncTasks.failed, 0);
});

test("recordMissingRenameSource writes an empty remote conflict backup and aborts when stale", async () => {
  backups.length = 0;
  marked.length = 0;
  notices.length = 0;
  logs.length = 0;
  const plugin = basePlugin();
  await ops.recordMissingRenameSource(plugin, "dest.md", "deleted:3010", () => true);
  assert.equal(backups.length, 1);
  assert.equal(backups[0][0], "dest.md");
  assert.equal(backups[0][1].remoteContent, "");
  assert.equal(backups[0][1].baseContent, "");
  assert.deepEqual(marked, ["dest.md"]);
  assert.equal(notices.length, 1);
  assert.ok(logs.some(args => args[1] === "NoteRenameConflict"));

  backups.length = 0;
  marked.length = 0;
  notices.length = 0;
  let checks = 0;
  await ops.recordMissingRenameSource(plugin, "stale.md", "absent", () => ++checks === 1);
  assert.equal(backups.length, 1);
  assert.deepEqual(marked, [], "no conflict is marked after the local file changed");
  assert.equal(notices.length, 0);
});

test("receiveNoteRenameAck passes the acknowledged and retired revisions to the outbox", () => {
  const calls = [];
  const plugin = basePlugin();
  plugin.pendingNoteRenames = new Map([["b.md", {
    oldPath: "a.md", newPath: "b.md", contentHash: "h1", mtime: 100, size: 1,
  }]]);
  plugin.syncOutbox = { ackMove: (...args) => calls.push(args) };
  const live = "sha256:" + "e".repeat(64);
  ops.receiveNoteRenameAck({ path: "b.md", lastTime: 3010, revision: live }, plugin);
  assert.deepEqual(calls, [["a.md", "b.md", "h1", live, "deleted:3010"]]);
});

test("receiveNoteModifyAck passes the acknowledged revision to the outbox", async () => {
  const calls = [];
  const plugin = basePlugin();
  plugin.pendingNoteModifies = new Map([["a.md", "hcontent"]]);
  plugin.syncOutbox = { ackEdit: (...args) => calls.push(args) };
  const live = "sha256:" + "f".repeat(64);
  await ops.receiveNoteModifyAck({ path: "a.md", lastTime: 100, revision: live }, plugin);
  assert.deepEqual(calls, [["a.md", "hcontent", undefined, live]]);
});

test("noteModify accepts an explicit base revision and aborts when the current guard fails", async () => {
  const sent = [];
  const plugin = basePlugin();
  plugin.app.vault.getFileByPath = () => {
    const file = new TFile("a.md");
    file.stat = { size: 7, mtime: 50, ctime: 1 };
    return file;
  };
  plugin.app.vault.read = async () => "hello";
  plugin.websocket.SendMessage = (action, data) => { sent.push([action, data]); };

  await ops.noteModify(plugin.app.vault.getFileByPath("a.md"), plugin, false, { baseHash: "deleted:3010", current: () => true });
  assert.equal(sent.length, 1);
  assert.equal(sent[0][0], "NoteModify");
  assert.equal(sent[0][1].baseHash, "deleted:3010");

  await ops.noteModify(plugin.app.vault.getFileByPath("a.md"), plugin, false, { baseHash: "deleted:3010", current: () => false });
  assert.equal(sent.length, 1, "stale guard prevents the upload");
});
