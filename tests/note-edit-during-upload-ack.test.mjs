// A NoteModifyAck must confirm only the content that was actually sent, never pair the
// sent hash with a newer local file stat, and schedule a re-upload when the note was edited
// while the upload was in flight. In-memory vault, no network.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

const root = path.resolve(import.meta.dirname, "..");

let timers = new Map();
let nextTimerId = 1;
const fakeWindow = {
  setTimeout: (fn, ms = 0) => {
    const id = nextTimerId++;
    timers.set(id, { fn, ms });
    return id;
  },
  clearTimeout: (id) => { timers.delete(id); },
};

class TFile {
  constructor(p, stat) { this.path = p; this.stat = { ctime: 1, ...stat }; }
}

const noop = () => {};
const hash = (text) => `h:${text}`;

const helpersStub = {
  dump: noop,
  dumpError: noop,
  hashContent: hash,
  hashContentAsync: async (text) => hash(text),
  hashFileAsync: async () => "file-hash",
  getSafeCtime: () => 1,
  isPathExcluded: () => false,
  checkAndNotifyCaseConflict: () => false,
  notifySyncFailureOnce: noop,
  vaultDelete: noop,
  getPluginDir: () => "/plugin",
};

const requireStub = (id) => {
  if (id === "obsidian") return { TFile, TAbstractFile: TFile, normalizePath: (p) => p };
  if (id === "../utils/helpers") return helpersStub;
  if (id === "./remote_path_guard") return { blockAliasedRemoteMutation: () => false };
  if (id === "./remote_delete_guard") return { decideRemoteDeleteAction: async () => "delete" };
  if (id === "./conflict_manager") {
    return {
      safeWriteConflictBackups: noop,
      markConflictPath: noop,
      clearConflictPath: noop,
      clearConflictBackupsForPath: async () => {},
    };
  }
  if (id === "./empty_note_probe") {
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
  if (id.includes("sync_log_manager")) {
    return { SyncLogManager: { getInstance: () => ({ addLog: noop, addOrUpdateLog: noop }) } };
  }
  return {};
};

function load(relPath) {
  const mod = { exports: {} };
  const code = ts.transpileModule(fs.readFileSync(path.join(root, relPath), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  vm.runInNewContext(code, {
    module: mod,
    exports: mod.exports,
    console,
    Uint8Array,
    ArrayBuffer,
    window: fakeWindow,
    require: requireStub,
  });
  return mod.exports;
}

const notes = load("src/lib/sync/operator_note.ts");

function fixture(name = "a.md", text = "v1") {
  timers = new Map();
  nextTimerId = 1;
  const file = new TFile(name, { size: text.length, mtime: 100 });
  const content = new Map([[name, text]]);
  const all = new Map([[name, file]]);
  const cache = new Map();
  const base = new Map();
  const ignored = new Set();
  const f = {
    file, content, all, cache, base, sent: [], errors: [], failRead: false, lastNoteSyncTime: 0,
    released: [], completed: [], readHook: null, slotGate: null,
  };
  f.edit = (next, mtime) => {
    content.set(file.path, next);
    Object.assign(file.stat, { size: next.length, mtime });
  };
  f.valid = (p) => {
    const entry = cache.get(p);
    const current = all.get(p);
    return entry && current && entry.mtime === current.stat.mtime && entry.size === current.stat.size
      ? entry.hash : null;
  };
  f.plugin = {
    settings: { syncEnabled: true, readonlySyncEnabled: false, vault: "v" },
    app: {
      vault: {
        getFileByPath: (p) => all.get(p) ?? null,
        getName: () => "v",
        read: async (x) => {
          if (f.failRead) throw new Error("read failed");
          const value = content.get(x.path);
          if (f.readHook) {
            const hook = f.readHook;
            f.readHook = null;
            await hook();
          }
          return value;
        },
        modify: async (x, text, options) => {
          content.set(x.path, text);
          Object.assign(x.stat, options, { size: text.length });
        },
      },
    },
    syncState: { pendingNotePushPageIndex: new Map(), conflictedPaths: new Set() },
    pendingNoteModifies: new Map(),
    pendingNoteDeleteAcks: new Set(),
    lastSyncPathDeleted: new Set(),
    lastSyncMtime: new Map(),
    noteSyncTasks: { failed: 0 },
    addIgnoredFile: (p) => ignored.add(p),
    removeIgnoredFile: (p) => ignored.delete(p),
    isIgnoredFile: (p) => ignored.has(p),
    recordSyncCompleted: (type, page) => f.completed.push([type, page]),
    lockManager: { withLock: async (_p, fn) => fn() },
    localStorageManager: {
      savePending: noop,
      loadPending: () => new Map(),
      clearPending: noop,
      getMetadata: () => f.lastNoteSyncTime,
      setMetadata: (_k, v) => { f.lastNoteSyncTime = v; },
    },
    fileHashManager: {
      getPathHash: (p) => base.get(p) ?? null,
      getValidHash: (p, mtime, size) => {
        const entry = cache.get(p);
        return entry && entry.mtime === mtime && entry.size === size ? entry.hash : null;
      },
      setFileHash: (p, h, mtime = 0, size = 0) => {
        cache.set(p, { hash: h, mtime, size });
        base.set(p, h);
      },
      setBaselineHash: (p, h) => {
        cache.delete(p);
        base.set(p, h);
      },
      removeFileHash: (p) => { cache.delete(p); base.delete(p); },
    },
    concurrencyLimiter: {
      waitForSlot: async () => {
        if (f.slotGate) {
          const gate = f.slotGate;
          f.slotGate = null;
          await gate;
        }
        return true;
      },
      releaseSlot: (p) => f.released.push(p),
      releaseFifoSlot: noop,
    },
    websocket: {
      SendMessage: (action, data, _before, after) => {
        f.sent.push({ action, data });
        after?.();
        return Promise.resolve();
      },
    },
  };
  return f;
}

async function flushTimers() {
  for (let round = 0; round < 10 && timers.size > 0; round++) {
    const entries = [...timers.entries()];
    timers.clear();
    for (const [, timer] of entries) timer.fn();
    await new Promise((resolve) => setImmediate(resolve));
  }
}

async function flushMicrotasks(count = 20) {
  for (let i = 0; i < count; i++) await Promise.resolve();
}

(async () => {
  { // vNext: delayed and duplicate receipts must not consume another upload.
    const f = fixture("a.md", "first");
    await notes.noteModify(f.file, f.plugin);
    f.edit("second", 200);
    await notes.noteModify(f.file, f.plugin);
    const [first, second] = f.sent.map(s => s.data.clientOpId);
    assert.ok(first && second && first !== second);
    const ack = clientOpId => notes.receiveNoteModifyAck({path:"a.md",clientOpId}, f.plugin);
    await ack("unrelated");
    assert.equal(f.released.length, 0);
    await ack(second);
    assert.equal(f.valid("a.md"), hash("second"));
    await ack(second);
    assert.equal(f.released.length, 1);
    await ack(first);
    assert.equal(f.released.length, 2);
    assert.equal(f.base.get("a.md"), hash("second"));
    assert.equal(f.plugin.pendingNoteModifies.has("a.md"), false);
    assert.equal(timers.size, 0);
  }

  { // A moved source can remain in the index with no stat while its receipts arrive.
    const f = fixture();
    await notes.noteModify(f.file, f.plugin);
    f.edit("latest", 200);
    await notes.noteModify(f.file, f.plugin);
    f.file.stat = null;
    for (const { data } of f.sent) {
      await notes.receiveNoteModifyAck({ path: "a.md", clientOpId: data.clientOpId }, f.plugin);
    }
    assert.equal(f.base.get("a.md"), hash("latest"));
    assert.equal(f.plugin.pendingNoteModifies.has("a.md"), false);
    assert.equal(f.released.length, 2);
    assert.equal(timers.size, 0);
  }

  { // Normal Ack: content unchanged, cache keeps the sent hash with its frozen stat
    const f = fixture("a.md", "v1");
    await notes.noteModify(f.file, f.plugin);
    assert.equal(f.sent.length, 1);
    assert.equal(f.sent[0].action, "NoteModify");
    assert.equal(f.sent[0].data.contentHash, hash("v1"));
    await notes.receiveNoteModifyAck({ path: "a.md" }, f.plugin);
    assert.equal(f.valid("a.md"), hash("v1"));
    assert.equal(f.base.get("a.md"), hash("v1"));
    assert.equal(f.plugin.pendingNoteModifies.has("a.md"), false);
    assert.equal(timers.size, 0, "no re-upload when content did not change");
  }

  { // Edit while upload is in flight: stale hash must not be paired with the new stat
    const f = fixture("a.md", "v1");
    await notes.noteModify(f.file, f.plugin);
    f.edit("v2new", 200);
    await notes.receiveNoteModifyAck({ path: "a.md" }, f.plugin);
    assert.equal(f.valid("a.md"), null, "v1 hash must not be paired with the v2 stat");
    assert.equal(f.base.get("a.md"), hash("v1"), "sync baseline advances to the acknowledged v1");
    assert.equal(timers.size, 1, "a re-upload is scheduled for the newer local edit");
    assert.equal(f.sent.length, 1);
    await flushTimers();
    assert.equal(f.sent.length, 2, "re-upload sends the latest content");
    assert.equal(f.sent[1].action, "NoteModify");
    assert.equal(f.sent[1].data.contentHash, hash("v2new"));
    assert.equal(f.sent[1].data.content, "v2new");
  }

  { // Duplicate Ack for the same send: no duplicate re-upload, state stays consistent
    const f = fixture("a.md", "v1");
    await notes.noteModify(f.file, f.plugin);
    f.edit("v2", 200);
    await notes.receiveNoteModifyAck({ path: "a.md" }, f.plugin);
    await notes.receiveNoteModifyAck({ path: "a.md" }, f.plugin);
    assert.equal(timers.size, 1, "duplicate Ack does not schedule a second re-upload");
    await flushTimers();
    assert.equal(f.sent.length, 2, "only one re-upload is sent");
    assert.equal(f.sent[1].data.contentHash, hash("v2"));
    await notes.receiveNoteModifyAck({ path: "a.md" }, f.plugin);
    assert.equal(f.valid("a.md"), hash("v2"));
    assert.equal(f.base.get("a.md"), hash("v2"));
  }

  { // Delete race: local delete clears the in-flight send snapshot and timer
    const f = fixture("a.md", "v1");
    await notes.noteModify(f.file, f.plugin);
    await notes.noteDelete(f.file, f.plugin);
    f.all.delete("a.md");
    f.content.delete("a.md");
    await notes.receiveNoteModifyAck({ path: "a.md" }, f.plugin);
    assert.equal(timers.size, 0);
    assert.equal(f.base.has("a.md"), false, "delete-cleared snapshot must not revive a baseline");
    assert.equal(f.cache.has("a.md"), false);
    assert.equal(f.plugin.pendingNoteModifies.has("a.md"), false);
  }

  { // File removed before Ack arrives: baseline advances, no cache, guard leaves nothing behind
    const f = fixture("a.md", "v1");
    await notes.noteModify(f.file, f.plugin);
    f.all.delete("a.md");
    f.content.delete("a.md");
    await notes.receiveNoteModifyAck({ path: "a.md" }, f.plugin);
    assert.equal(f.cache.has("a.md"), false);
    assert.equal(f.base.get("a.md"), hash("v1"));
    assert.equal(f.plugin.pendingNoteModifies.has("a.md"), false);
    assert.equal(timers.size, 0);
  }

  { // Read failure on Ack: advance baseline only, keep pending, log the error
    const f = fixture("a.md", "v1");
    await notes.noteModify(f.file, f.plugin);
    f.failRead = true;
    let errors = 0;
    helpersStub.dumpError = () => { errors++; };
    try {
      await notes.receiveNoteModifyAck({ path: "a.md" }, f.plugin);
    } finally {
      helpersStub.dumpError = noop;
    }
    assert.equal(f.valid("a.md"), null, "must not write the hash cache when the read failed");
    assert.equal(f.base.get("a.md"), hash("v1"));
    assert.ok(errors > 0, "read failure is logged, not silently swallowed");
    assert.equal(f.plugin.pendingNoteModifies.has("a.md"), true, "pending is kept on read failure");
    assert.equal(timers.size, 0, "no re-upload without knowing the current content");
  }

  { // Two sends in flight: Acks consume snapshots FIFO, final baseline is v2
    const f = fixture("a.md", "v1");
    await notes.noteModify(f.file, f.plugin);
    f.edit("v2", 200);
    await notes.noteModify(f.file, f.plugin);
    assert.equal(f.sent.length, 2);
    assert.equal(f.sent[1].data.contentHash, hash("v2"));
    await notes.receiveNoteModifyAck({ path: "a.md" }, f.plugin);
    assert.equal(f.base.get("a.md"), hash("v1"), "first Ack confirms v1 only");
    assert.equal(f.valid("a.md"), null);
    assert.equal(timers.size, 0, "v2 is already in flight, no duplicate re-upload");
    await notes.receiveNoteModifyAck({ path: "a.md" }, f.plugin);
    assert.equal(f.base.get("a.md"), hash("v2"));
    assert.equal(f.valid("a.md"), hash("v2"));
    assert.equal(f.plugin.pendingNoteModifies.has("a.md"), false);
  }

  { // UpdateMtime is also a NoteModify response: it consumes its snapshot so a later Ack pairs with its own send
    const f = fixture("a.md", "v1");
    await notes.noteModify(f.file, f.plugin);
    await notes.receiveNoteSyncMtime({ path: "a.md", mtime: 300, ctime: 1 }, f.plugin);
    assert.equal(f.plugin.pendingNoteModifies.has("a.md"), false);
    assert.equal(f.base.get("a.md"), hash("v1"));
    f.edit("v2", 400);
    await notes.noteModify(f.file, f.plugin);
    assert.equal(f.sent.length, 2);
    await notes.receiveNoteModifyAck({ path: "a.md" }, f.plugin);
    assert.equal(f.valid("a.md"), hash("v2"), "Ack pairs with its own send, not the stale Mtime-resolved one");
    assert.equal(f.base.get("a.md"), hash("v2"));
  }

  { // Server content push overrides local: cleared in-flight snapshot cannot clobber the new baseline on a late Ack
    const f = fixture("a.md", "v1");
    f.base.set("a.md", hash("v1"));
    f.cache.set("a.md", { hash: hash("v1"), mtime: 100, size: 2 });
    f.plugin.lastSyncMtime.set("a.md", 50);
    await notes.noteModify(f.file, f.plugin);
    assert.equal(f.sent.length, 1);
    assert.equal(f.plugin.pendingNoteModifies.has("a.md"), false);
    await notes.receiveNoteSyncModify({
      path: "a.md", content: "remote", contentHash: hash("remote"), mtime: 500, ctime: 1, lastTime: 1000,
    }, f.plugin);
    assert.equal(f.base.get("a.md"), hash("remote"));
    await notes.receiveNoteModifyAck({ path: "a.md" }, f.plugin);
    assert.equal(f.base.get("a.md"), hash("remote"), "late Ack must not overwrite the pushed baseline");
    assert.equal(f.valid("a.md"), hash("remote"));
    await flushTimers();
    assert.equal(f.sent.length, 1, "no echo re-upload of the server-pushed content");
  }

  { // Cancel/disconnect cleanup clears the pending re-upload timer and blocks a racing callback
    const f = fixture("a.md", "v1");
    await notes.noteModify(f.file, f.plugin);
    f.edit("v2", 200);
    await notes.receiveNoteModifyAck({ path: "a.md" }, f.plugin);
    assert.equal(timers.size, 1);
    const racingCallback = [...timers.values()][0].fn;
    notes.cleanupNoteUploadGuards(f.plugin);
    assert.equal(timers.size, 0, "cleanup clears the pending re-upload timer");
    racingCallback();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(f.sent.length, 1, "no re-upload after cancel/disconnect cleanup");
  }

  { // Cleanup during the Ack read: stale Ack must not rebuild the guard, seed a timer or send
    const f = fixture("a.md", "v1");
    await notes.noteModify(f.file, f.plugin);
    f.edit("v2", 200);
    f.readHook = async () => { notes.cleanupNoteUploadGuards(f.plugin); };
    await notes.receiveNoteModifyAck({ path: "a.md" }, f.plugin);
    assert.equal(timers.size, 0, "cleanup during read leaves no re-upload timer");
    await flushTimers();
    assert.equal(f.sent.length, 1, "no re-upload after cleanup during read");
    assert.equal(f.valid("a.md"), null);
    // A fresh round after cleanup still works normally
    f.edit("v3", 300);
    await notes.noteModify(f.file, f.plugin);
    assert.equal(f.sent.length, 2);
    assert.equal(f.sent[1].data.contentHash, hash("v3"));
    await notes.receiveNoteModifyAck({ path: "a.md" }, f.plugin);
    assert.equal(f.valid("a.md"), hash("v3"));
    assert.equal(f.base.get("a.md"), hash("v3"));
    assert.equal(f.plugin.pendingNoteModifies.has("a.md"), false);
  }

  { // A newer noteModify(v2) parks on waitForSlot during the Ack read: its pending must survive
    const f = fixture("a.md", "v1");
    await notes.noteModify(f.file, f.plugin);
    let releaseGate;
    f.slotGate = new Promise((resolve) => { releaseGate = resolve; });
    let v2Send;
    f.readHook = async () => {
      f.edit("v2", 200);
      v2Send = notes.noteModify(f.file, f.plugin);
      await flushMicrotasks();
      assert.equal(f.plugin.pendingNoteModifies.get("a.md"), hash("v2"), "v2 pending is set while blocked on the slot");
    };
    await notes.receiveNoteModifyAck({ path: "a.md" }, f.plugin);
    assert.equal(f.plugin.pendingNoteModifies.get("a.md"), hash("v2"), "stale Ack must not wipe the newer pending");
    releaseGate();
    await v2Send;
    assert.equal(f.sent.length, 2);
    assert.equal(f.sent[1].data.contentHash, hash("v2"));
    await notes.receiveNoteModifyAck({ path: "a.md" }, f.plugin);
    assert.equal(f.valid("a.md"), hash("v2"));
    assert.equal(f.base.get("a.md"), hash("v2"));
    assert.equal(f.plugin.pendingNoteModifies.has("a.md"), false);
  }

  { // Ack bookkeeping happens synchronously before the disk read awaits
    const f = fixture("a.md", "v1");
    await notes.noteModify(f.file, f.plugin);
    f.plugin.syncState.pendingNotePushPageIndex.set("a.md", 3);
    let releaseRead;
    f.readHook = () => new Promise((resolve) => { releaseRead = resolve; });
    const ackPromise = notes.receiveNoteModifyAck({ path: "a.md", lastTime: 5000 }, f.plugin);
    assert.deepEqual(f.released, ["a.md"], "slot released before the read finishes");
    assert.equal(f.lastNoteSyncTime, 5000, "lastNoteSyncTime updated before the read finishes");
    assert.deepEqual(f.completed, [["note", 3]], "page accounting done before the read finishes");
    assert.equal(f.plugin.syncState.pendingNotePushPageIndex.has("a.md"), false);
    // A new NeedPush on the same path arrives while the old Ack is still reading
    f.plugin.syncState.pendingNotePushPageIndex.set("a.md", 7);
    releaseRead();
    await ackPromise;
    assert.equal(f.plugin.syncState.pendingNotePushPageIndex.get("a.md"), 7, "old Ack must not delete the new round's page");
    assert.equal(f.valid("a.md"), hash("v1"));
  }

  { // #355-1: cleared path guard (local delete) while NeedPush clientOpId upload is in flight must still release slot & complete page once
    const f = fixture("a.md", "v1");
    await notes.receiveNoteUpload({ path: "a.md", pageIndex: 3 }, f.plugin);
    assert.equal(f.sent.length, 1);
    const opId = f.sent[0].data.clientOpId;
    assert.ok(opId);
    assert.equal(f.plugin.syncState.pendingNotePushPageIndex.get("a.md"), 3);

    // Local delete clears pendingNoteModifies and calls clearNoteUploadPathGuard("a.md")
    await notes.noteDelete(f.file, f.plugin);
    f.all.delete("a.md");
    f.content.delete("a.md");
    assert.equal(f.released.length, 0);
    assert.deepEqual(f.completed, []);

    // Late Ack for the cleared clientOpId must still release slot and finish page 3 without reviving a baseline
    await notes.receiveNoteModifyAck({ path: "a.md", clientOpId: opId, lastTime: 1100 }, f.plugin);
    assert.deepEqual(f.released, ["a.md"], "late Ack after cleared guard must release concurrency slot");
    assert.deepEqual(f.completed, [["note", 3]], "late Ack after cleared guard must complete NeedPush page");
    assert.equal(f.plugin.syncState.pendingNotePushPageIndex.has("a.md"), false);
    assert.equal(f.base.has("a.md"), false, "late Ack must not revive deleted baseline");
    assert.equal(f.cache.has("a.md"), false);
    assert.equal(timers.size, 0);

    // Duplicate Ack for the already-consumed orphaned clientOpId must be a strict no-op
    await notes.receiveNoteModifyAck({ path: "a.md", clientOpId: opId, lastTime: 1100 }, f.plugin);
    assert.deepEqual(f.released, ["a.md"], "duplicate Ack must not double-release slot");
    assert.deepEqual(f.completed, [["note", 3]], "duplicate Ack must not double-complete page");
  }

  { // #355-1: cleared path guard (remote push) while clientOpId upload is in flight releases slot once without clobbering remote baseline
    const f = fixture("a.md", "v1");
    f.base.set("a.md", hash("v1"));
    f.cache.set("a.md", { hash: hash("v1"), mtime: 100, size: 2 });
    f.plugin.lastSyncMtime.set("a.md", 50);
    await notes.noteModify(f.file, f.plugin);
    const opId = f.sent[0].data.clientOpId;
    assert.ok(opId);

    // Remote push overrides local and calls clearNoteUploadPathGuard("a.md")
    await notes.receiveNoteSyncModify({
      path: "a.md", content: "remote", contentHash: hash("remote"), mtime: 500, ctime: 1, lastTime: 1000,
    }, f.plugin);
    assert.equal(f.base.get("a.md"), hash("remote"));
    assert.equal(f.released.length, 0);

    // Late Ack releases slot once and leaves remote baseline untouched
    await notes.receiveNoteModifyAck({ path: "a.md", clientOpId: opId, lastTime: 1100 }, f.plugin);
    assert.deepEqual(f.released, ["a.md"], "late Ack after remote override must release concurrency slot");
    assert.equal(f.base.get("a.md"), hash("remote"), "late Ack must not clobber remote baseline");
    assert.equal(f.valid("a.md"), hash("remote"));
    await flushTimers();
    assert.equal(f.sent.length, 1, "no echo re-upload after cleared-guard Ack");

    // Duplicate Ack is a strict no-op
    await notes.receiveNoteModifyAck({ path: "a.md", clientOpId: opId, lastTime: 1100 }, f.plugin);
    assert.deepEqual(f.released, ["a.md"]);
  }

  { // #355-1: snapshot eviction at MAX_NOTE_UPLOAD_SNAPSHOTS (32) must still release slot & complete page once
    const f = fixture("a.md", "v0");
    await notes.receiveNoteUpload({ path: "a.md", pageIndex: 5 }, f.plugin);
    const evictedOpId = f.sent[0].data.clientOpId;
    for (let i = 1; i <= 32; i++) {
      f.edit(`v${i}`, 100 + i);
      await notes.noteModify(f.file, f.plugin);
    }
    assert.equal(f.sent.length, 33);

    await notes.receiveNoteModifyAck({ path: "a.md", clientOpId: evictedOpId }, f.plugin);
    assert.deepEqual(f.released, ["a.md"], "evicted snapshot Ack must release concurrency slot");
    assert.deepEqual(f.completed, [["note", 5]], "evicted snapshot Ack must complete its NeedPush page");
    assert.equal(f.plugin.syncState.pendingNotePushPageIndex.has("a.md"), false);
    assert.equal(f.base.has("a.md"), false, "evicted snapshot Ack must not write stale baseline");

    // Duplicate Ack for evicted clientOpId must be a no-op
    await notes.receiveNoteModifyAck({ path: "a.md", clientOpId: evictedOpId }, f.plugin);
    assert.deepEqual(f.released, ["a.md"]);
    assert.deepEqual(f.completed, [["note", 5]]);
  }

  { // #355-1: cleanupNoteUploadGuards clears orphaned op IDs so late Acks after disconnect are ignored
    const f = fixture("a.md", "v1");
    await notes.receiveNoteUpload({ path: "a.md", pageIndex: 8 }, f.plugin);
    const opId = f.sent[0].data.clientOpId;
    await notes.noteDelete(f.file, f.plugin);
    notes.cleanupNoteUploadGuards(f.plugin);
    await notes.receiveNoteModifyAck({ path: "a.md", clientOpId: opId }, f.plugin);
    assert.deepEqual(f.released, [], "Ack after full cleanup must not release new session slots");
    assert.deepEqual(f.completed, [], "Ack after full cleanup must not complete new session pages");
  }

  console.log("note edit during upload ack tests passed");
})().catch((e) => { console.error(e); process.exitCode = 1; });