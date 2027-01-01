import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { webcrypto } from "node:crypto";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  const saved = options.saved ?? new Map();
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
  const badge = { updates: 0 };
  let ops = {};
  const helpers = {
    dumpError: (message, error) => errors.push([message, error instanceof Error ? error.stack : error]),
    hashContent: text => hashText(String(text)),
    hashContentAsync: async text => hashText(text),
    hashArrayBuffer: async buffer => hashBytes(buffer),
    isPathExcluded: () => false,
    isFolderSyncPathExcluded: () => false,
    isLargeBinarySyncRisk: () => false,
    vaultDelete: async (_vault, file) => { files.delete(file.path); },
    showSyncNotice: (message, duration) => notices.push([message, duration]),
  };
  const windowObj = { setTimeout: () => 1, clearTimeout: noop };
  if (options.mobileDB) {
    windowObj.Capacitor = { isNativePlatform: () => true };
    windowObj.indexedDB = options.mobileDB;
    windowObj.require = options.mobileRequire;
  }
  if (options.profile) {
    const require = createRequire(import.meta.url);
    windowObj.require = id => id === "electron"
      ? { remote: { app: { getPath: () => options.profile } } } : require(id);
  }
  const loader = createTsLoader({
    fallbackEmpty: true,
    globals: {
      window: windowObj,
      crypto: globalThis.crypto ?? webcrypto,
      structuredClone: globalThis.structuredClone,
    },
    mocks: id => {
      if (id === "../../i18n/lang") return { $: key => key };
      if (id === "obsidian") {
        return { TFile, TFolder, Platform: { isDesktopApp: !!options.profile }, normalizePath: p => String(p).replace(/\\/g, "/") };
      }
      if (id.endsWith("utils/helpers")) return helpers;
      if (id.endsWith("file_cloud_preview")) {
        return { FileCloudPreview: { isRestrictedType: extension => extension === ".pdf" } };
      }
      if (id.endsWith("operator_note")) {
        return {
          noteModify: async (file, _plugin, eventEnter, options) => {
            const entry = ["noteModify", file.path, !!eventEnter];
            if (options?.baseHash) entry.push(options.baseHash);
            calls.push(entry);
            await ops.noteModify?.(file, options);
          },
          recordMissingRenameSource: async (_plugin, path, revision, current) => {
            calls.push(["recordMissingRenameSource", path, revision, current()]);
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
          fileModify: async (file, _plugin, _eventEnter, force, options) => {
            const entry = ["fileModify", file.path, !!force];
            if (options?.baseHash) entry.push(options.baseHash);
            calls.push(entry);
            await ops.fileModify?.(file, options);
            return true;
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
    lockManager: { withLock: async (_path, fn) => await fn() },
    addIgnoredFile: noop,
    removeIgnoredFile: noop,
    lastSyncMtime: new Map(),
    pendingNoteSendSnapshots: new Map(),
    statusBarManager: { updateConflictBadge: () => { badge.updates++; } },
    app: {
      ...(options.appId ? { appId: options.appId } : {}),
      fileManager: { trashFile: async file => { files.delete(file.path); } },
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
    heads, notices, errors, badge, rows, setFile, setFolder, setHead,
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
  assert.deepEqual(g.calls, [["noteModify", "b.md", false, "sha256:" + "a".repeat(64)]]);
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

async function manifestOf(text) {
  const bytes = new TextEncoder().encode(text);
  const digest = await webcrypto.subtle.digest("SHA-256", bytes);
  return `${bytes.byteLength}:${Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("")}`;
}

test("outbox cleans stale intermediate-path drafts only after verifying heads and disk state", async () => {
  const f = fixture();
  f.outbox.edit("seed.md");
  const key = [...f.saved.keys()].find(k => k.startsWith("fns-note-outbox-v1-"));
  const absent = { exists: false, deleted: false, revision: "absent" };
  f.saved.set(key, JSON.stringify([
    { from: "mid/a.md", to: "end/a.md", blocked: true },
    { from: "mid2/a.md", to: "end/a.md", blocked: true },
    { from: "end/a.md", to: "end/a.md", changed: true },
    { from: "mid/gone.md", to: "end/gone.md" },
    { from: "mid/b.md", to: "end/b.md", blocked: true },
    { from: "mid/local.md", to: "end/local.md" },
    { from: "mid/src.md", to: "end/src.md" },
    { from: "mid/mismatch.md", to: "end/mismatch.md", blocked: true },
    { from: "prior.md", to: "gone.md", sent: "in-flight" },
    { from: "real.md", to: "missing.md", base: "real" },
    { from: "from.md", to: "to.md", changed: true },
    { from: "deleted.md", to: "lost.md" },
  ]));
  const outbox = f.load();
  for (const path of ["mid/a.md", "mid2/a.md", "mid/gone.md", "mid/b.md", "mid/local.md",
    "mid/mismatch.md", "prior.md", "real.md", "from.md", "end/gone.md", "end/local.md", "lost.md"]) {
    f.setHead(path, absent);
  }
  f.setHead("end/a.md", { contentHash: hashText("body") });
  f.setHead("end/b.md", { contentHash: hashText("body") });
  f.setHead("mid/src.md", { contentHash: hashText("remote") });
  f.setHead("end/src.md", { contentHash: hashText("remote") });
  f.setHead("end/mismatch.md", { contentHash: hashText("other") });
  f.setHead("gone.md", { contentHash: hashText("other") });
  f.setHead("missing.md", { contentHash: hashText("other") });
  f.setHead("to.md", { contentHash: hashText("other") });
  f.setHead("deleted.md", { exists: false, deleted: true, revision: "deleted:3011" });
  f.setFile("end/a.md", "body");
  f.setFile("end/b.md", "body");
  f.setFile("end/mismatch.md", "body");
  f.setFile("mid/local.md", "draft");
  await outbox.recover();
  assert.deepEqual([...outbox.jobs.keys()].sort(), [
    "deleted.md", "from.md", "mid/local.md", "mid/mismatch.md", "mid/src.md", "prior.md", "real.md",
  ].sort());
  assert.equal(f.calls.some(([name]) => name === "noteModify" || name === "fileModify"), false);
});

test("attachment conflict binds keep-local and confirmed-delete to the displayed deletion", async () => {
  const deleted = { exists: false, deleted: true, revision: "deleted:3010" };
  const f = fixture();
  f.setFile("x.dat", "ab");
  f.setHead("x.dat", { ...deleted });
  f.outbox.edit("x.dat");
  await f.outbox.recover();
  const items = f.outbox.attachmentConflicts();
  assert.equal(items.length, 1);
  const item = items[0];
  assert.deepEqual({ path: item.path, revision: item.revision }, { path: "x.dat", revision: "deleted:3010" });
  assert.equal(item.manifest, await manifestOf("ab"));
  assert.equal(f.rows()[0].blocked, true);
  assert.ok(f.badge.updates > 0);

  const r = f.load();
  assert.equal(r.attachmentConflicts().length, 1, "conflict survives restart");
  f.setHead("x.dat", { exists: false, deleted: true, revision: "deleted:3011" });
  assert.equal(await r.resolveAttachment(item, "delete"), false, "stale revision rejected");
  f.setHead("x.dat", { ...deleted });
  const file = f.files.get("x.dat");
  file.content = "ac";
  assert.equal(await r.resolveAttachment(item, "delete"), false, "changed bytes rejected");
  assert.equal(f.files.has("x.dat"), true);
  file.content = "ab";
  f.plugin.settings.readonlySyncEnabled = true;
  assert.equal(await r.resolveAttachment(item, "delete"), false);
  f.plugin.settings.readonlySyncEnabled = false;
  assert.equal(await r.resolveAttachment(item, "delete"), true);
  assert.equal(f.files.has("x.dat"), false);
  assert.equal(r.jobs.size, 0);
  assert.deepEqual(f.rows(), []);
  assert.equal(f.calls.some(([name]) => name === "fileDeleteByPath"), false);

  const g = fixture();
  g.setFile("y.dat", "ab");
  g.setHead("y.dat", { ...deleted });
  g.outbox.edit("y.dat");
  await g.outbox.recover();
  const keep = g.outbox.attachmentConflicts()[0];
  assert.equal(await g.outbox.resolveAttachment(keep, "local"), true);
  assert.deepEqual(g.calls[0], ["fileModify", "y.dat", true, "deleted:3010"]);
  g.outbox.edit("y.dat", hashBytes(textBytes("ab")));
  g.outbox.ackEdit("y.dat", hashBytes(textBytes("ab")), keep.manifest);
  assert.deepEqual(g.rows(), []);
});

test("an attachment ACK without matching bytes or after a later edit leaves the job dirty", async () => {
  for (const edited of [false, true]) {
    const f = fixture();
    const path = "retry.dat";
    f.setFile(path, "ab");
    f.setHead(path, { exists: false, deleted: true, revision: "deleted:3010" });
    f.outbox.edit(path);
    await f.outbox.recover();
    const item = f.outbox.attachmentConflicts()[0];
    const hash = hashBytes(textBytes("ab"));
    f.outbox.ackEdit(path, hash);
    assert.equal(f.outbox.attachmentConflicts().length, 1, "unrelated ACK cannot clear a blocked choice");
    assert.equal(await f.outbox.resolveAttachment(item, "local"), true);
    f.outbox.edit(path, hash);
    assert.equal(f.outbox.retryManifest(path), item.manifest);
    if (edited) f.outbox.edit(path);
    f.outbox.ackEdit(path, hash, edited ? item.manifest : undefined);
    assert.equal(f.rows()[0].changed, true);
  }
});

async function mobileOutboxFixture({ failOpen = false } = {}) {
  const writes = [], probes = [];
  const request = result => {
    const req = { result };
    queueMicrotask(() => req.onsuccess());
    return req;
  };
  const mobileDB = { open() {
    if (failOpen) throw new Error("open failed");
    return request({ close: noop, transaction(_store, mode) {
      const tx = { objectStore: () => ({ getAll: () => request([null]), put: noop, clear: noop }) };
      if (mode === "readwrite") writes.push(tx);
      return tx;
    } });
  } };
  const mobileRequire = id => { probes.push(id); throw new Error("unavailable"); };
  const h = fixture({ mobileDB, mobileRequire, appId: "mobile-test" });
  const { outbox: q, errors } = h;
  await q.prepareMobile();
  h.plugin.app.saveLocalStorage = () => { throw new Error("quota"); };
  return { q, writes, probes, errors, notices: h.notices };
}

test("mobile outbox skips Electron and logs a failed legacy copy after commit without hiding later aborts", async () => {
  const { q, writes, probes, errors, notices } = await mobileOutboxFixture();
  assert.deepEqual(probes, []);
  q.edit("a.md");
  writes[0].oncomplete();
  q.legacyCopy();
  assert.match(errors.at(-1)[0], /IndexedDB committed/);
  assert.equal(notices.length, 0);
  for (const path of ["b.md", "c.md"]) {
    q.edit(path);
    writes.at(-1).onabort();
  }
  assert.equal(notices.length, 1);
  assert.ok(errors.some(([msg]) => msg.includes("indexeddb-write")));
  q.edit("d.md");
  writes.at(-1).oncomplete();
  q.legacyCopy();
  assert.match(errors.at(-1)[0], /after IndexedDB failure/);
});

test("mobile outbox waits for all commits before treating a backup failure as harmless", async () => {
  const { q, writes, errors, notices } = await mobileOutboxFixture();
  q.edit("a.md");
  q.edit("b.md");
  writes[0].oncomplete();
  q.legacyCopy();
  assert.equal(notices.length, 0);
  assert.equal(errors.length, 0);
  writes[1].oncomplete();
  assert.match(errors.at(-1)[0], /IndexedDB committed/);
  assert.equal(notices.length, 0);
  q.edit("c.md");
  q.legacyCopy();
  writes[2].onabort();
  assert.equal(notices.length, 1);
  assert.ok(errors.some(([msg]) => msg.includes("indexeddb-write")));
});

test("mobile outbox warns when closing with an unconfirmed write and a failed copy", async () => {
  const { q, writes, errors, notices } = await mobileOutboxFixture();
  q.edit("a.md");
  q.legacyCopy();
  q.closeMobile();
  assert.match(errors.at(-1)[0], /legacy-copy-pending/);
  writes[0].onabort();
  assert.equal(notices.length, 1);
});

test("mobile outbox still warns on open failure and on localStorage as primary storage", async () => {
  const { q, errors, notices } = await mobileOutboxFixture({ failOpen: true });
  assert.match(errors.at(-1)[0], /indexeddb-init/);
  assert.equal(notices.length, 1);
  q.edit("a.md");
  assert.match(errors.at(-1)[0], /snapshot-write/);
  assert.equal(notices.length, 2);
});

test("mobile outbox reports synchronous write failures and ignores aborts after close", async () => {
  const { q, writes, errors, notices } = await mobileOutboxFixture();
  q.edit("a.md");
  q.mobile.db.transaction = () => { throw new Error("closed"); };
  q.edit("b.md");
  assert.ok(errors.some(([msg]) => msg.includes("indexeddb-write")));
  assert.equal(notices.length, 1);
  q.closeMobile();
  const count = errors.length;
  writes[0].onabort();
  assert.equal(errors.length, count);
});

test("mobile outbox commits deltas to IndexedDB before browser storage flush and ignores stale copies", async () => {
  const databases = new Map();
  function request(result) {
    const req = { result };
    queueMicrotask(() => req.onsuccess());
    return req;
  }
  const mobileDB = { open(name) {
    if (!databases.has(name)) databases.set(name, new Map());
    const rows = databases.get(name);
    return request({ close: noop, transaction: (table, mode, options) => {
      assert.equal(table, "operations");
      if (mode === "readwrite") assert.equal(options.durability, "strict");
      return { objectStore: () => ({
        getAll: () => request(structuredClone([...rows.values()])),
        put: (row, key) => rows.set(key, structuredClone(row)),
        clear: () => rows.clear(), delete: key => rows.delete(key),
      }) };
    } });
  } };
  const boot = async (stale = new Map()) => {
    const f = fixture({ mobileDB, appId: "mobile-test", saved: new Map() });
    for (const [key, value] of stale) f.saved.set(key, value);
    await f.outbox.prepareMobile();
    return f;
  };
  const h = await boot(), q = h.outbox;
  for (let i = 0; i < 60; i++) q.edit("item" + i + ".md");
  q.move("item0.md", "moved.md");
  q.move("x.bin", "y.bin");
  q.move("folder", "dir", "folder");
  assert.equal(q.jobs.size, 62);
  const r = (await boot()).outbox;
  assert.equal(r.jobs.size, 62);
  assert.equal(r.jobs.get("item0.md").to, "moved.md");
  assert.equal(r.jobs.get("x.bin").to, "y.bin");
  assert.equal(r.jobs.get("folder").to, "dir");
  q.closeMobile();
  const stale = new Map(h.saved);
  assert.equal(JSON.parse(stale.get(q.key)).length, 62);
  for (const intent of [...r.jobs.values()]) r.conflict(intent.to);
  assert.equal(r.jobs.size, 0);
  const t = (await boot(stale)).outbox;
  assert.equal(t.jobs.size, 0);
});

test("outbox: switching account, server or vault during a heads request cancels replay before commit", async () => {
  for (const key of ["apiToken", "api", "vault"]) {
    const f = fixture();
    f.setFile("pending.md", "original");
    f.setHead("pending.md", { contentHash: hashText("remote") });
    f.outbox.edit("pending.md");
    const previous = f.plugin.settings[key];
    const heads = f.plugin.websocket.resourceHeads;
    let interrupted = false;
    f.plugin.websocket.resourceHeads = async (kind, paths) => {
      const result = await heads(kind, paths);
      interrupted = true;
      f.plugin.settings[key] = "changed";
      return result;
    };
    await f.outbox.recover();
    assert.ok(interrupted);
    assert.deepEqual(f.calls, []);
    f.outbox.protected("pending.md");
    assert.equal(f.outbox.jobs.size, 0);
    f.plugin.settings[key] = previous;
    f.plugin.websocket.resourceHeads = heads;
    f.outbox.protected("pending.md");
    assert.equal(f.outbox.jobs.size, 1);
    await f.outbox.recover();
    assert.deepEqual(f.calls, [["noteModify", "pending.md", false]]);
  }
});

test("desktop queue survives lost browser writes and an empty snapshot supersedes stale intents", t => {
  const profile = mkdtempSync(join(tmpdir(), "fns-outbox-"));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const boot = (appId = "a") => fixture({ profile, appId });
  const h = boot();
  h.outbox.move("draft.md", "mid.md");
  const stale = new Map(h.saved);
  h.outbox.move("mid.md", "final.md");
  const next = boot();
  next.setFile("final.md", "saved");
  assert.equal(next.outbox.destination("draft.md"), "final.md");
  assert.equal(boot("b").outbox.protected("draft.md"), false);
  next.outbox.conflict("final.md");
  const settled = boot();
  for (const [k, v] of stale) settled.saved.set(k, v);
  assert.equal(settled.outbox.protected("draft.md"), false);
});

test("desktop delta writes stay bounded and recover from a torn final operation", t => {
  const profile = mkdtempSync(join(tmpdir(), "fns-outbox-"));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const boot = () => fixture({ profile, appId: "test" }).outbox;
  const q = boot();
  for (let i = 0; i < 500; i++) q.edit("path" + i + ".md");
  const dir = join(profile, "fast-note-sync-outbox");
  const file = join(dir, readdirSync(dir)[0]);
  assert.ok(readFileSync(file).length < 100000);
  appendFileSync(file, '["path0.md",{"from":');
  const next = boot();
  next.conflict("path1.md");
  const last = boot();
  last.protected("path1.md");
  assert.equal(last.jobs.size, 499);
  assert.equal(last.jobs.has("path0.md"), true);
  assert.equal(last.jobs.has("path1.md"), false);
});

test("segmented browser snapshots restore and retire every entry after a restart", () => {
  const f = fixture();
  let writes = 0;
  const save = f.plugin.app.saveLocalStorage;
  f.plugin.app.saveLocalStorage = (key, data) => { writes += data?.length ?? 0; save(key, data); };
  for (let i = 0; i < 500; i++) f.outbox.edit("p" + i + ".md");
  assert.ok(writes < 1500000);
  const r = f.load();
  r.edit("p0.md");
  assert.equal(r.jobs.size, 500);
  for (let i = 0; i < 500; i++) r.conflict("p" + i + ".md");
  assert.equal([...f.saved.keys()].some(k => k.startsWith("fns-note-outbox-v1-")), false);
});

test("rename ACK carries destination and retired source revisions for recreated notes", () => {
  const f = fixture();
  f.setFile("b.md", "moved");
  f.setFile("a.md", "new");
  f.outbox.move("a.md", "b.md");
  f.outbox.sending("a.md", "b.md");
  f.outbox.edit("a.md");
  assert.equal(f.rows()[0].recreated, true);
  assert.equal(f.outbox.deferRecreatedDelete("a.md", 3010), true, "recreated source delete is deferred while the move is in flight");
  const live = "sha256:" + "b".repeat(64);
  f.outbox.ackMove("a.md", "b.md", hashText("moved"), live, "deleted:3010");
  assert.equal(f.outbox.jobs.get("b.md").revision, live);
  const recreated = f.outbox.jobs.get("a.md");
  assert.equal(recreated.to, "a.md");
  assert.equal(recreated.changed, true);
  assert.equal(recreated.revision, "deleted:3010");
  assert.equal(f.outbox.deferRecreatedDelete("a.md", 3010), true, "the matching tombstone defers its paged delete");
  assert.equal(f.outbox.deferRecreatedDelete("a.md", 3011), false);
  assert.equal(f.outbox.deferRecreatedDelete("a.md"), false);
});

test("outbox replay passes matching live or tombstone revisions to noteModify", async () => {
  const live = "sha256:" + "c".repeat(64);
  const seed = (path, row) => {
    const f = fixture();
    f.outbox.edit("seed.md");
    const key = [...f.saved.keys()].find(k => k.startsWith("fns-note-outbox-v1-"));
    f.saved.set(key, JSON.stringify([row]));
    return { f, outbox: f.load() };
  };

  const tomb = seed("a.md", { from: "a.md", to: "a.md", changed: true, revision: "deleted:3010" });
  tomb.f.setFile("a.md", "new");
  tomb.f.setHead("a.md", { exists: false, deleted: true, revision: "deleted:3010" });
  await tomb.outbox.recover();
  assert.deepEqual(tomb.f.calls, [["noteModify", "a.md", false, "deleted:3010"]]);

  const stale = seed("a.md", { from: "a.md", to: "a.md", changed: true, revision: "deleted:3010" });
  stale.f.setFile("a.md", "new");
  stale.f.setHead("a.md", { exists: false, deleted: true, revision: "deleted:9999" });
  await stale.outbox.recover();
  assert.deepEqual(stale.f.calls, [["noteModify", "a.md", false]], "a newer tombstone is not authorized");

  const liveCase = seed("b.md", { from: "b.md", to: "b.md", changed: true, base: hashText("old") });
  liveCase.f.setFile("b.md", "new");
  liveCase.f.setHead("b.md", { contentHash: hashText("old"), revision: live });
  await liveCase.outbox.recover();
  assert.deepEqual(liveCase.f.calls, [["noteModify", "b.md", false, live]]);
});

test("rename whose source was deleted on another device records a conflict instead of renaming", async () => {
  const f = fixture();
  f.setFile("dest.md", "renamed");
  f.outbox.move("src.md", "dest.md");
  f.setHead("src.md", { exists: false, deleted: true, revision: "deleted:3010" });
  f.setHead("dest.md", { exists: false, deleted: false, revision: "absent" });
  await f.outbox.recover();
  assert.deepEqual(f.calls, [["recordMissingRenameSource", "dest.md", "absent", true]]);

  const g = fixture();
  g.setFile("dest.md", "renamed");
  g.outbox.move("src.md", "dest.md");
  g.setHead("src.md", { exists: false, deleted: true, revision: "deleted:3010" });
  g.setHead("dest.md", { contentHash: hashText("other"), revision: "sha256:" + "d".repeat(64) });
  await g.outbox.recover();
  assert.deepEqual(g.calls, []);
  assert.equal(g.outbox.jobs.get("src.md").blocked, true);
});

test("manual replacement of a recreated source retires the rename job only when both files match", async () => {
  const f = fixture();
  f.outbox.edit("seed.md");
  const key = [...f.saved.keys()].find(k => k.startsWith("fns-note-outbox-v1-"));
  f.saved.set(key, JSON.stringify([{ from: "a.md", to: "b.md", via: "b.md", recreated: true }]));
  const outbox = f.load();
  f.setFile("b.md", "moved");
  f.setFile("a.md", "orig");
  f.setHead("a.md", { contentHash: hashText("orig") });
  f.setHead("b.md", { contentHash: hashText("moved") });
  await outbox.recover();
  assert.equal(outbox.jobs.size, 0);
  assert.deepEqual(f.calls, []);
});

test("parent move retargeting suppresses the duplicate child move from the intermediate path", () => {
  const f = fixture();
  const root = new TFolder("new", [new TFile("old/note.md", "note")]);
  f.setFolder("new");
  f.setFile("new/note.md", "note");
  f.outbox.moveFolder(root, "old");
  f.outbox.move("mid/note.md", "new/note.md");
  assert.deepEqual([...f.outbox.jobs.keys()].sort(), ["new", "old", "old/note.md"]);
  assert.equal(f.outbox.jobs.get("old/note.md").to, "new/note.md");
});

for (const change of ["none", "withdraw", "bytes", "revision", "keep"]) {
  test("offline attachment choice rechecks the original deletion: " + change, async () => {
    const f = fixture();
    f.setFile("offline.dat", "ab");
    f.setHead("offline.dat", { exists: false, deleted: true, revision: "deleted:3010" });
    f.outbox.edit("offline.dat");
    await f.outbox.recover();
    f.plugin.websocket.isAuth = false;
    const [item] = f.outbox.attachmentConflicts();
    const action = change === "keep" ? "local" : "delete";
    assert.ok(f.outbox.rememberAttachment(item, action));
    await f.outbox.recover();
    assert.equal(f.outbox.attachmentConflicts()[0].action, action);
    assert.ok(f.files.has(item.path));
    if (change === "withdraw") f.outbox.rememberAttachment(item);
    if (change === "bytes") f.files.get(item.path).content = "ac";
    if (change === "revision") f.setHead(item.path, { exists: false, deleted: true, revision: "deleted:3050" });
    f.plugin.websocket.isAuth = true;
    await f.outbox.recover();
    assert.equal(f.files.has(item.path), change !== "none");
    assert.equal(f.calls.some(([name]) => name === "fileModify"), change === "keep");
    assert.equal(f.outbox.attachmentConflicts()[0]?.action, undefined);
  });
}
