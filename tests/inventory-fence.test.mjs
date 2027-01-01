import assert from "node:assert/strict";
import { test } from "node:test";
import { createTsLoader } from "./helpers/load_ts.mjs";

function fixture() {
  const writes = {}, applied = [], completed = [], timers = [];
  let starts = 0, cancels = 0;
  const actions = ["NoteSyncRename", "NoteSyncModify", "FileSyncDelete", "FolderSyncModify"];
  const loader = createTsLoader({
    fallbackEmpty: true,
    globals: { window: {
      setTimeout(fn, delay) { timers.push({ fn, delay }); return timers.length; },
      clearTimeout() {},
    } },
    mocks(id) {
      if (id === "obsidian") return { normalizePath: s => s.normalize("NFC") };
      if (id === "./operator") return {
        receiveOperators: new Map(actions.map(a => [a, item => applied.push(item.path)])),
        startupSync() { starts++; },
        cancelSync(p, reason) {
          assert.equal(reason, "incomplete");
          cancels++;
          p.websocket.finishReplay(false);
          p.syncState.activeSyncContext = null;
        },
      };
      if (id === "./sync_log_manager") return { SyncLogManager: { getInstance: () => ({ logReceivedMessage() {} }) } };
      if (id === "../utils/helpers") return { dump() {} };
      if (id === "./empty_note_probe") return { isEmptyNoteProbePending: () => false };
      if (["./websocket_types", "./websocket_message_filter", "./websocket_action", "./file/file_runtime"].includes(id)) return;
      return {};
    },
  });
  const { WebSocketManager } = loader.load("src/lib/sync/websocket_manager.ts");
  const ws = Object.create(WebSocketManager.prototype);
  ws.pageFailures = 0; // prototype fixture bypasses the class initializer
  ws.client = { isAuth: true, ws: {}, notifyActivity() {} };
  const p = ws.plugin = {
    websocket: ws, settings: { vault: "v", api: "local", syncEnabled: true },
    syncState: { activeSyncContext: "r" },
    localStorageManager: { setMetadata(k, v) { writes[k] = v; } },
    recordSyncCompleted: (...args) => completed.push(args),
  };
  ws.beginInventory(true);
  return { p, ws, writes, timers, applied, completed, starts: () => starts, cancels: () => cancels,
    send: (action, data, extra = {}) => ws.handleStructuredMessage(action, { code: 200, vault: "v", data, ...extra }) };
}

test("rename fences both names, credits stale pages and caps even an earlier SyncEnd", () => {
  const f = fixture();
  assert.ok(f.ws.deferCheckpoint("lastNoteSyncTime", 90));
  assert.ok(f.ws.deferCheckpoint("lastFileSyncTime", 85));
  assert.deepEqual(f.writes, {});
  f.send("NoteSyncRename", { oldPath: "a", path: "b", lastTime: 60 });
  const page = { context: "r", pageIndex: 2 };
  for (const path of ["a", "b"]) f.send("NoteSyncModify", { path, lastTime: 59 }, page);
  assert.deepEqual(f.completed, [["note", 1], ["note", 1]]);
  for (const lastTime of [60, 61]) f.send("NoteSyncModify", { path: "a", lastTime }, page);
  f.send("FileSyncDelete", { path: "b", lastTime: 10 }, page);
  assert.deepEqual(f.applied, ["a", "a", "b"]);
  f.ws.finishReplay(true);
  assert.deepEqual(f.writes, { lastNoteSyncTime: 59, lastFileSyncTime: 85 });
  f.p.isSyncing = true;
  f.timers.shift().fn();
  assert.equal(f.starts(), 0);
  f.p.isSyncing = false;
  f.timers.shift().fn();
  assert.equal(f.starts(), 1);
});

test("439 discards uncommitted clocks and backs off at most three times", () => {
  const f = fixture();
  for (const delay of [750, 1500, 3000, undefined]) {
    f.p.syncState.activeSyncContext = "r";
    f.ws.beginInventory(true);
    f.ws.deferCheckpoint("lastNoteSyncTime", 100);
    f.send("NoteSync", {}, { code: 439, context: "r" });
    assert.deepEqual(f.writes, {});
    assert.equal(f.timers[0]?.delay, delay);
    f.timers.shift()?.fn();
  }
  assert.equal(f.starts(), 3);
  assert.equal(f.cancels(), 4);
});

test("ignore foreign broadcasts and cancel catch-up after scope/socket or mode changes", () => {
  for (const change of [f => f.p.settings.vault = "other", f => f.ws.client.ws = {},
    f => f.p.settings.manualSyncEnabled = true, f => f.ws.client.isAuth = false]) {
    const f = fixture();
    f.send("FolderSyncModify", { path: "dir", lastTime: 1 }, { vault: "other" });
    f.send("FolderSyncModify", { path: "dir", lastTime: 30 });
    f.ws.deferCheckpoint("lastFolderSyncTime", 40);
    f.ws.finishReplay(true);
    assert.equal(f.writes.lastFolderSyncTime, 29);
    change(f);
    f.timers.shift().fn();
    assert.equal(f.starts(), 0);
  }
});

test("defer a scan until live rename receipts settle and coalesce requests", () => {
  const f = fixture();
  f.p.pendingNoteRenames = new Map([["new.md", {}]]);
  assert.ok(f.ws.deferForMove());
  assert.ok(f.ws.deferForMove());
  assert.equal(f.timers.length, 1);
  f.timers.shift().fn();
  assert.equal(f.starts(), 0);
  f.p.pendingNoteRenames.clear();
  f.timers.shift().fn();
  assert.equal(f.starts(), 1);
  assert.equal(f.ws.deferForMove(), false);
});
