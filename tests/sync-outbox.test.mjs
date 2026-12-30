import assert from "node:assert/strict";
import { test } from "node:test";
import { createTsLoader } from "./helpers/load_ts.mjs";

const noop = () => {};
class TFile {
  constructor(path, content = "x") {
    this.path = path;
    this.name = path.split("/").pop();
    this.content = content;
    this.stat = { mtime: 100, ctime: 10, size: new TextEncoder().encode(content).length };
  }
}
class TFolder {
  constructor(path, children = []) {
    this.path = path;
    this.name = path.split("/").pop();
    this.children = children;
  }
}
const hashText = text => "t" + text.length + ":" + text;
const hashBytes = buffer => "b" + new Uint8Array(buffer).length + ":" + Array.from(new Uint8Array(buffer)).join(",");
const textBytes = text => new TextEncoder().encode(text).buffer;

function fixture(options = {}) {
  const calls = [];
  const saved = new Map();
  const baseline = new Map(options.baseline ?? []);
  const invalidHashes = new Map();
  const files = new Map();
  const folders = new Map();
  const partial = new Set(options.partial ?? []);
  const review = new Set(options.review ?? []);
  const inflightNotes = new Set();
  const inflightFiles = new Set();
  const heads = new Map();
  const notices = [];
  const errors = [];
  let ops = {};
  const helpers = {
    dumpError: (message, error) => errors.push([message, error instanceof Error ? error.stack : error]),
    hashContent: text => hashText(String(text)),
    hashContentAsync: async text => hashText(text),
    hashArrayBuffer: async buffer => hashBytes(buffer),
    isPathExcluded: () => false,
    isFolderSyncPathExcluded: () => false,
    isLargeBinarySyncRisk: () => false,
    showSyncNotice: (message, duration) => notices.push([message, duration]),
  };
  const loader = createTsLoader({
    fallbackEmpty: true,
    globals: { window: { setTimeout: () => 1, clearTimeout: noop } },
    mocks: id => {
      if (id === "obsidian") {
        return { TFile, TFolder, normalizePath: p => String(p).replace(/\\/g, "/") };
      }
      if (id.endsWith("utils/helpers")) return helpers;
      if (id.endsWith("file_cloud_preview")) {
        return { FileCloudPreview: { isRestrictedType: extension => extension === ".pdf" } };
      }
      if (id.endsWith("operator_note")) {
        return {
          noteModify: async (file, _plugin, eventEnter) => {
            calls.push(["noteModify", file.path, !!eventEnter]);
            await ops.noteModify?.(file);
          },
          noteRename: async (file, from, _plugin, eventEnter) => {
            calls.push(["noteRename", from, file.path, !!eventEnter]);
            await ops.noteRename?.(file, from);
          },
          noteDeleteByPath: async (path, _plugin) => { calls.push(["noteDeleteByPath", path]); },
          hasNoteUploadInFlight: (_plugin, path) => inflightNotes.has(path),
        };
      }
      if (id.endsWith("operator_file")) {
        return {
          fileModify: async (file, _plugin, _eventEnter, force) => {
            calls.push(["fileModify", file.path, !!force]);
            await ops.fileModify?.(file);
          },
          fileRename: async (file, from, _plugin, _eventEnter) => {
            calls.push(["fileRename", from, file.path]);
            await ops.fileRename?.(file, from);
          },
          fileDeleteByPath: async (path, _plugin) => { calls.push(["fileDeleteByPath", path]); },
          hasPendingDownloadCommit: (_plugin, path) => partial.has(path),
          movePartialDownload: (_plugin, from, to) => {
            if (!partial.has(from)) return;
            partial.delete(from);
            partial.add(to);
            return { contentHash: "partial-base", size: 10, mtime: 10, ctime: 10, startedAt: 1 };
          },
          replacedPartialDownload: () => false,
          partialDownloadNeedsReview: (_plugin, path) => review.has(path),
          recoverInterruptedDownloads: async (_plugin, path) => { calls.push(["recoverInterruptedDownloads", path]); return 1; },
        };
      }
      if (id.endsWith("operator_folder")) {
        return {
          folderModify: async (folder, _plugin, eventEnter) => {
            calls.push(["folderModify", folder.path, !!eventEnter]);
            await ops.folderModify?.(folder);
          },
          folderRename: async (folder, from, _plugin, eventEnter) => {
            calls.push(["folderRename", from, folder.path, !!eventEnter]);
            await ops.folderRename?.(folder, from);
          },
          folderDeleteByPath: async (path, _plugin) => {
            calls.push(["folderDeleteByPath", path]);
            await ops.folderDeleteByPath?.(path);
          },
        };
      }
      if (id.endsWith("sync_runtime")) {
        return {
          getSyncRuntime: () => ({
            uploadTracker: {
              hasActiveUpload: path => inflightFiles.has(path),
              hasSentUpload: path => inflightFiles.has(path),
            },
          }),
        };
      }
      return undefined;
    },
  });
  const { SyncOutbox } = loader.load("src/lib/sync/sync_outbox.ts");
  const plugin = {
    settings: {
      api: "http://127.0.0.1:9527", apiToken: "token", vault: "vault",
      syncEnabled: true, readonlySyncEnabled: false, manualSyncEnabled: false,
      offlineDeleteSyncEnabled: true, cloudPreviewEnabled: false, cloudPreviewTypeRestricted: true,
      noteSyncLimit: 20, syncUpdateDelay: 0,
    },
    isSyncing: false,
    syncState: { conflictedPaths: new Set() },
    pendingNoteModifies: new Map(),
    pendingUploadHashes: new Map(),
    pendingNoteRenames: new Map(),
    pendingFileRenames: [],
    pendingNoteDeleteAcks: new Set(),
    pendingFileDeleteAcks: new Set(),
    localStorageManager: { savePending: noop },
    folderSnapshotManager: {
      getMtime: path => invalidHashes.get(path) ?? null,
      setFolderMtime: (path, mtime) => invalidHashes.set(path, mtime),
      removeFolder: path => invalidHashes.delete(path),
    },
    fileHashManager: {
      getPathHash: path => baseline.get(path) ?? null,
      setBaselineHash: (path, hash) => baseline.set(path, hash),
      setFileHash: (path, hash, mtime, size) => {
        baseline.set(path, hash);
        invalidHashes.set(path + ":cache", { hash, mtime, size });
      },
      removeFileHash: path => { baseline.delete(path); invalidHashes.delete(path + ":cache"); },
    },
    app: {
      loadLocalStorage: key => saved.get(key) ?? null,
      saveLocalStorage: (key, value) => value === null ? saved.delete(key) : saved.set(key, value),
      vault: {
        getFileByPath: path => files.get(path) ?? null,
        getAbstractFileByPath: path => files.get(path) ?? folders.get(path) ?? null,
        adapter: { exists: async path => files.has(path) || folders.has(path) },
        read: async file => file.content,
        readBinary: async file => textBytes(file.content),
      },
    },
    websocket: {
      isAuth: true,
      useNoteCommit: () => true,
      useResourceCommit: () => true,
      resourceHeads: async (_kind, paths) => new Map(paths.flatMap(path => heads.has(path) ? [[path, heads.get(path)]] : [])),
    },
  };
  const outbox = new SyncOutbox(plugin);
  plugin.syncOutbox = outbox;
  const setFile = (path, content) => {
    const file = new TFile(path, content);
    files.set(path, file);
    return file;
  };
  const setFolder = path => {
    const folder = new TFolder(path);
    folders.set(path, folder);
    return folder;
  };
  const setHead = (path, value) => heads.set(path, {
    path, exists: true, deleted: false, revision: "sha256:" + "a".repeat(64), ...value,
  });
  const rows = () => {
    const values = [...saved.values()];
    return values.length ? JSON.parse(values.at(-1)) : [];
  };
  return {
    plugin, outbox, calls, saved, baseline, files, folders, partial, review, inflightNotes, inflightFiles,
    heads, notices, errors, rows, setFile, setFolder, setHead,
    setOps: value => { ops = value; },
    load: () => {
      const instance = new SyncOutbox(plugin);
      plugin.syncOutbox = instance;
      return instance;
    },
  };
}

test("outbox persists per server/account/vault scope and loads legacy rows", () => {
  const f = fixture();
  f.outbox.edit("a.md");
  f.outbox.move("a.md", "docs/b.md");
  f.outbox.sending("a.md", "docs/b.md");
  assert.deepEqual(f.rows().map(row => [row.kind, row.from, row.to, row.via]), [
    ["note", "a.md", "docs/b.md", "docs/b.md"],
  ]);
  const reloaded = f.load();
  assert.equal(reloaded.protected("a.md"), true);
  assert.equal(reloaded.protected("docs/b.md"), true);

  const key = [...f.saved.keys()][0];
  f.saved.set(key, JSON.stringify([
    { from: "legacy.md", to: "legacy.md", remove: true, base: "b1" },
    { from: "../bad.md", to: "../bad.md", remove: true },
    { from: "x.md", to: "y.png", changed: true },
  ]));
  const legacy = f.load();
  assert.equal(legacy.protected("legacy.md"), true);
  assert.equal(legacy.protected("../bad.md"), false);

  f.plugin.settings.vault = "another-vault";
  const other = f.load();
  assert.equal(other.protected("legacy.md"), false);
  assert.equal(f.saved.size, 1, "another vault writes to its own storage key");
});

test("recovery settles edits the server already holds and uploads newer bytes", async () => {
  const f = fixture({ baseline: [["a.md", "told"]] });
  f.setFile("a.md", "hello");
  f.setHead("a.md", { contentHash: hashText("hello") });
  f.outbox.edit("a.md");
  await f.outbox.recover();
  assert.deepEqual(f.calls, [], "matching bytes need no write");
  assert.equal(f.baseline.get("a.md"), hashText("hello"));
  assert.deepEqual(f.rows(), []);

  const g = fixture({ baseline: [["b.md", hashText("old")]] });
  g.setFile("b.md", "newer");
  g.setHead("b.md", { contentHash: hashText("old") });
  g.outbox.edit("b.md");
  await g.outbox.recover();
  assert.deepEqual(g.calls, [["noteModify", "b.md", false]]);
  assert.equal(g.baseline.get("b.md"), hashText("old"));
});

test("a lost move receipt settles on the destination and queues a recreated source", async () => {
  const f = fixture({ baseline: [["a.md", hashText("moved")]] });
  f.setFile("b.md", "moved");
  f.setFile("a.md", "recreated");
  f.outbox.move("a.md", "b.md");
  f.outbox.sending("a.md", "b.md");
  f.outbox.edit("a.md");
  f.setHead("a.md", { exists: false, revision: "absent" });
  f.setHead("b.md", { contentHash: hashText("moved") });
  await f.outbox.recover();
  assert.deepEqual(f.calls, []);
  assert.equal(f.baseline.get("b.md"), hashText("moved"));
  assert.ok(f.rows().some(row => row.from === "a.md" && row.to === "a.md" && row.changed), "recreated source queued");

  f.setHead("a.md", { exists: false, revision: "absent" });
  await f.outbox.recover();
  assert.deepEqual(f.calls, [["noteModify", "a.md", false]]);
});

test("attachment deletes skip unknown remote changes and settle absent paths", async () => {
  const blocked = fixture({ baseline: [["x.png", "bold"]] });
  blocked.setHead("x.png", { contentHash: "bchanged" });
  blocked.outbox.remove("x.png");
  await blocked.outbox.recover();
  assert.deepEqual(blocked.calls, [], "unknown remote attachment must not be deleted");
  assert.equal(blocked.rows().length, 1);
  assert.equal(blocked.notices.length, 1);

  const absent = fixture({ baseline: [["y.png", "bold"]] });
  absent.setHead("y.png", { exists: false, revision: "absent" });
  absent.outbox.remove("y.png");
  await absent.outbox.recover();
  assert.deepEqual(absent.calls, []);
  assert.equal(absent.baseline.has("y.png"), false);
  assert.deepEqual(absent.rows(), []);

  const known = fixture({ baseline: [["z.png", "bold"]] });
  known.setHead("z.png", { contentHash: "bold" });
  known.outbox.remove("z.png");
  await known.outbox.recover();
  assert.deepEqual(known.calls, [["fileDeleteByPath", "z.png"]]);
});

test("populated folder moves plan target folders, child moves and old-folder cleanup in order", async () => {
  const f = fixture({ baseline: [["old/note.md", hashText("note")], ["old/bin.dat", hashBytes(textBytes("bin"))]] });
  const root = new TFolder("new", [new TFolder("old/sub"), new TFile("old/note.md", "note"), new TFile("old/bin.dat", "bin")]);
  f.setFolder("new");
  f.setFolder("new/sub");
  f.setFile("new/note.md", "note");
  f.setFile("new/bin.dat", "bin");
  f.setOps({
    folderModify: async folder => { f.outbox.folderCreated(folder.path); f.setHead(folder.path, {}); },
    folderDeleteByPath: async path => f.outbox.ackDelete(path),
    noteRename: async (_file, from) => f.outbox.ackMove(from, "new/note.md", hashText("note")),
    fileRename: async (_file, from) => f.outbox.ackMove(from, "new/bin.dat", hashBytes(textBytes("bin"))),
  });
  assert.equal(f.outbox.moveFolder(root, "old"), true);
  assert.deepEqual(f.rows().map(row => [row.kind, row.from, row.to, !!row.remove, row.retireTo ?? null]).sort(), [
    ["file", "old/bin.dat", "new/bin.dat", false, null],
    ["folder", "new", "new", false, null],
    ["folder", "new/sub", "new/sub", false, null],
    ["folder", "old", "old", true, "new"],
    ["folder", "old/sub", "old/sub", true, "new/sub"],
    ["note", "old/note.md", "new/note.md", false, null],
  ].sort());
  f.setHead("new", { exists: false, revision: "absent" });
  f.setHead("new/sub", { exists: false, revision: "absent" });
  f.setHead("old/note.md", { contentHash: hashText("note") });
  f.setHead("new/note.md", { exists: false, revision: "absent" });
  f.setHead("old/bin.dat", { contentHash: hashBytes(textBytes("bin")) });
  f.setHead("new/bin.dat", { exists: false, revision: "absent" });
  f.setHead("old/sub", {});
  f.setHead("old", {});
  await f.outbox.recover();
  assert.deepEqual(f.calls, [
    ["folderModify", "new", false],
    ["folderModify", "new/sub", false],
    ["noteRename", "old/note.md", "new/note.md", false],
    ["fileRename", "old/bin.dat", "new/bin.dat"],
    ["folderDeleteByPath", "old/sub"],
    ["folderDeleteByPath", "old"],
  ]);
  assert.deepEqual(f.errors, []);
  f.outbox.keepPopulatedFolder("old");
  assert.equal(f.rows().some(row => row.from === "old"), false, "folder_not_empty keeps the old tree");
});

test("folder cleanup waits while child moves are still outstanding", async () => {
  const f = fixture({ baseline: [["old/note.md", hashText("note")]] });
  const root = new TFolder("new", [new TFile("old/note.md", "note")]);
  f.setFolder("new");
  f.setFile("new/note.md", "note");
  f.outbox.moveFolder(root, "old");
  f.setHead("new", { exists: false, revision: "absent" });
  f.setHead("old/note.md", { contentHash: hashText("note") });
  f.setHead("new/note.md", { exists: false, revision: "absent" });
  f.setHead("old", {});
  await f.outbox.recover();
  assert.deepEqual(f.calls, [
    ["folderModify", "new", false],
    ["noteRename", "old/note.md", "new/note.md", false],
  ]);
  assert.equal(f.calls.some(([name]) => name === "folderDeleteByPath"), false);
});

test("offline delete setting, cloud preview and partial download guards", async () => {
  const f = fixture({ baseline: [["d.md", "b"], ["doc.pdf", "b"], ["x.png", "b"]] });
  f.plugin.websocket.isAuth = false;
  f.plugin.settings.offlineDeleteSyncEnabled = false;
  f.outbox.remove("d.md");
  assert.deepEqual(f.rows(), [], "offline delete must not queue while the setting is off");
  f.plugin.settings.offlineDeleteSyncEnabled = true;
  f.outbox.remove("d.md");
  assert.equal(f.rows().length, 1);

  f.plugin.websocket.isAuth = true;
  f.plugin.settings.cloudPreviewEnabled = true;
  f.plugin.settings.cloudPreviewTypeRestricted = true;
  f.outbox.remove("doc.pdf");
  assert.equal(f.rows().some(row => row.from === "doc.pdf"), false, "restricted cloud preview is never uploaded or deleted");
  f.outbox.remove("x.png");
  assert.equal(f.rows().some(row => row.from === "x.png"), true);

  const partial = fixture({ baseline: [["p.bin", "b"]] });
  partial.partial.add("p.bin");
  partial.review.add("p.bin");
  partial.setFile("p.bin", "fragment");
  partial.outbox.edit("p.bin");
  partial.setHead("p.bin", { contentHash: "b" });
  await partial.outbox.recover();
  assert.equal(partial.calls.some(([name]) => name === "fileModify"), false);
  assert.equal(partial.calls.some(([name]) => name === "recoverInterruptedDownloads"), false);
});

test("outbox edit records sent bytes for in-flight uploads and file moves track mid-download renames", async () => {
  const f = fixture({ baseline: [["a.md", "old"], ["old.dat", "base"]] });
  f.setFile("a.md", "sent");
  f.outbox.edit("a.md", "senthash");
  assert.equal(f.rows()[0].sent, "senthash");
  f.outbox.ackEdit("a.md", "senthash");
  assert.deepEqual(f.rows(), [], "acknowledged edit retires the queue row");

  f.setFile("new.dat", "base");
  f.partial.add("old.dat");
  f.outbox.move("old.dat", "new.dat");
  assert.equal(f.outbox.movingFile("old.dat", "new.dat"), true);
  assert.equal(f.rows()[0].base, "partial-base");
});
