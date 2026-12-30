// 改名、只改时间、重推时，哈希缓存里的哈希与修改时间、大小必须出自同一份内容（内存 Vault，无网络）。
// 上传确认（Ack）那一段由 haierkeys/obsidian-fast-note-sync#325 处理。
// On renames, mtime-only updates and re-push requests, a cached hash and its mtime and size must belong to the
// same content (in-memory vault, no network). The upload Ack path is covered by haierkeys/obsidian-fast-note-sync#325.
const assert = require("node:assert/strict");
const { createTsLoader } = require("./helpers/load_ts.cjs");

const noop = () => {};
class TFile { constructor(p, stat) { this.path = p; this.stat = { ctime: 1, ...stat }; } }
const hash = (text) => { let h = 0; for (const c of text) h = ((h << 5) - h + c.charCodeAt(0)) | 0; return String(h); };
const timers = [];
const loader = createTsLoader({
  fallbackEmpty: true,
  globals: { window: { setTimeout: fn => timers.push(fn), clearTimeout: noop } },
  mocks: (id) => {
    if (id === "obsidian") return { TFile, normalizePath: (p) => p, Platform: { isMobile: false } };
    if (id.includes("utils/helpers")) {
      return {
        dump: noop, dumpError: noop, isPathExcluded: () => false, isLargeBinarySyncRisk: () => false, getSafeCtime: () => 1,
        hashContent: hash, hashContentAsync: async (text) => hash(text), hashFileAsync: async () => "file-hash", checkAndNotifyCaseConflict: () => false,
        hashArrayBuffer: async (b) => hash(new TextDecoder().decode(b)),
      };
    }
    if (id.includes("remote_path_guard")) return { blockAliasedRemoteMutation: () => false };
    if (id.includes("sync_log_manager")) return { SyncLogManager: { getInstance: () => ({ addLog: noop, addOrUpdateLog: noop }) } };
    if (id.includes("file_cloud_preview") || id.includes("http_api_service")) return {};
    return undefined;
  },
});
const notes = loader.load("src/lib/sync/operator_note.ts");
const files = loader.load("src/lib/sync/operator_file.ts");

function fixture(name, text) {
  const file = new TFile(name, { size: text.length, mtime: 100 });
  const content = new Map([[name, text]]);
  const all = new Map([[name, file]]);
  const cache = new Map();
  const base = new Map();
  const f = { file, all, cache, base, sent: [] };
  f.edit = (next, mtime) => { content.set(file.path, next); Object.assign(file.stat, { size: next.length, mtime }); };
  f.synced = (p, h, mtime, size) => { cache.set(p, { hash: h, mtime, size }); base.set(p, h); };
  f.rename = (to) => {
    content.set(to, content.get(file.path)); content.delete(file.path); all.delete(file.path); file.path = to; all.set(to, file);
  };
  f.valid = (p) => { const c = cache.get(p); return c && c.mtime === file.stat.mtime && c.size === file.stat.size ? c.hash : null; };
  f.plugin = {
    settings: { syncEnabled: true, vault: "v" },
    app: {
      vault: {
        getFileByPath: (p) => all.get(p) ?? null, getName: () => "v",
        read: async (x) => content.get(x.path),
        readBinary: async (x) => new TextEncoder().encode(content.get(x.path)).buffer,
        modify: async (x, _text, options) => Object.assign(x.stat, options),
        modifyBinary: async (x, _data, options) => Object.assign(x.stat, options),
        append: async (x, _text, options) => Object.assign(x.stat, options),
        rename: async (_x, to) => f.rename(to),
      },
      saveLocalStorage: noop,
    },
    syncState: { pendingNotePushPageIndex: new Map(), conflictedPaths: new Set() },
    pendingNoteModifies: new Map(), pendingNoteDeleteAcks: new Set(), pendingNoteRenames: new Map(), pendingFileRenames: [],
    lastSyncMtime: new Map(), lastSyncPathRenamed: new Set(), noteSyncTasks: { failed: 0 }, fileSyncTasks: { failed: 0 },
    fileDownloadSessions: new Map(), pendingUploadHashes: new Map(),
    addIgnoredFile: noop, removeIgnoredFile: noop, isIgnoredFile: () => false, recordSyncCompleted: noop,
    lockManager: { withLock: async (_p, fn) => fn() },
    localStorageManager: { savePending: noop, loadPending: () => new Map(), clearPending: noop, getMetadata: () => 0, setMetadata: noop },
    fileHashManager: {
      getPathHash: (p) => base.get(p) ?? null,
      getValidHash: (p, mtime, size) => { const c = cache.get(p); return c && c.mtime === mtime && c.size === size ? c.hash : null; },
      setFileHash: (p, h, mtime = 0, size = 0) => f.synced(p, h, mtime, size),
      removeFileHash: (p) => { cache.delete(p); base.delete(p); },
    },
    concurrencyLimiter: { waitForSlot: async () => true, releaseSlot: noop, releaseFifoSlot: noop },
    websocket: { SendMessage: (action, data) => f.sent.push([action, data]) },
  };
  return f;
}

(async () => {
  { // An edit plus move in one debounce window must reach the new path after rename ACK.
    const f = fixture("a.md", "first");
    f.synced("a.md", hash("first"), 100, 5);
    f.plugin.websocket.useNoteCommit = () => true;
    f.edit("changed", 200);
    f.rename("b.md");
    await notes.noteRename(f.file, "a.md", f.plugin);
    f.plugin.websocket.hasPendingRename = path => path === "a.md";
    f.plugin.app.vault.create = () => assert.fail("must not resurrect the move source during replay");
    await notes.receiveNoteSyncModify({ path: "a.md", content: "first" }, f.plugin);
    assert.equal(f.plugin.noteSyncTasks.failed, 0);
    notes.receiveNoteRenameAck({ path: "b.md" }, f.plugin);
    await new Promise(resolve => setImmediate(resolve));
    for (const fn of timers.splice(0)) fn();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.sent.map(([action, d]) => [action, d.path]), [["NoteRename", "b.md"], ["NoteModify", "b.md"]]);
    assert.equal(f.sent[1][1].content, "changed");
    assert.equal(f.base.has("a.md"), false);
  }
  { // 服务端只改时间 / The server only updates the mtime
    const f = fixture("a.md", "first");
    await notes.noteModify(f.file, f.plugin);
    f.edit("other", 200);
    await notes.receiveNoteSyncMtime({ path: "a.md", mtime: 300, ctime: 1 }, f.plugin);
    assert.equal(f.valid("a.md"), null);
    const g = fixture("a.md", "first");
    await notes.noteModify(g.file, g.plugin);
    await notes.receiveNoteSyncMtime({ path: "a.md", mtime: 300, ctime: 1 }, g.plugin);
    assert.equal(g.valid("a.md"), hash("first"));
  }
  for (const [kind, ext, rename, ack] of [
    ["note", "md", notes.noteRename, () => ({ path: "b.md" })],
    ["attachment", "pdf", files.fileRename, () => ({})],
  ]) { // 本地改名：有未同步的修改时不配对 / Local rename: not paired while there are unsynced changes
    const receiveAck = kind === "note" ? notes.receiveNoteRenameAck : files.receiveFileRenameAck;
    for (const unsynced of [false, true]) {
      const f = fixture(`a.${ext}`, "first");
      f.synced(`a.${ext}`, hash("first"), 100, 5);
      if (unsynced) f.edit("changed", 200);
      f.rename(`b.${ext}`);
      await rename(f.file, `a.${ext}`, f.plugin);
      receiveAck(ack(), f.plugin);
      assert.equal(f.base.get(`b.${ext}`), hash("first"));
      assert.equal(f.valid(`b.${ext}`), unsynced ? null : hash("first"), `${kind}, unsynced: ${unsynced}`);
    }
  }
  for (const [kind, ext, receive] of [["note", "md", notes.receiveNoteSyncRename], ["attachment", "pdf", files.receiveFileSyncRename]]) {
    // 服务端改名，且服务端内容已不同 / Server rename while the server's content differs
    for (const same of [true, false]) {
      const f = fixture(`a.${ext}`, "first");
      f.synced(`a.${ext}`, hash("first"), 100, 5);
      await receive({ oldPath: `a.${ext}`, path: `b.${ext}`, contentHash: same ? hash("first") : "server", mtime: 300, ctime: 1 }, f.plugin);
      assert.equal(f.valid(`b.${ext}`), same ? hash("first") : null, `${kind}, same: ${same}`);
    }
    // 旧路径不在，新路径上是别的内容：请求重推，但不得把服务端哈希配给它
    // The old path is gone and the new path holds other content: ask for it, without pairing the server's hash with it
    const f = fixture(`b.${ext}`, "local");
    await receive({ oldPath: `a.${ext}`, path: `b.${ext}`, contentHash: "server", mtime: 300 }, f.plugin);
    assert.equal(f.sent.length, 1);
    assert.equal(f.valid(`b.${ext}`), null, kind);
  }
  console.log("hash cache pairing tests passed");
})().catch((e) => { console.error(e); process.exitCode = 1; });
