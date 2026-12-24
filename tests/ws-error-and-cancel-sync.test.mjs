import assert from "node:assert/strict";
import { createTsLoader } from "./helpers/load_ts.mjs";

const noop = () => undefined;

const timers = new Map();
let nextTimerId = 1;
const fakeWindow = {
  setTimeout: (fn) => {
    const id = nextTimerId++;
    timers.set(id, fn);
    return id;
  },
  clearTimeout: (id) => {
    timers.delete(id);
  },
  setInterval: (fn) => {
    const id = nextTimerId++;
    timers.set(id, fn);
    return id;
  },
  clearInterval: (id) => {
    timers.delete(id);
  },
};

const notices = [];
const logs = [];
const helpersStub = {
  dump: noop,
  dumpError: noop,
  showSyncNotice: (msg) => notices.push(msg),
  getPluginDir: () => ".obsidian/plugins/fns",
  hashContent: (v) => `h_${v}`,
  safeStringify: (v) => {
    try {
      return JSON.stringify(v);
    } catch {
      return String(v);
    }
  },
  notifySyncFailureOnce: noop,
  isPathExcluded: () => false,
  isLargeBinarySyncRisk: () => false,
  describeBinarySyncLimit: () => "50 MB",
  logMemorySnapshot: noop,
};

const loader = createTsLoader({
  fallbackEmpty: true,
  globals: {
    window: fakeWindow,
    setTimeout: fakeWindow.setTimeout,
    clearTimeout: fakeWindow.clearTimeout,
  },
  mocks: (id) => {
    if (id === "obsidian") {
      return {
        normalizePath: (p) => p,
        Platform: { isMobile: false },
        TFile: class {},
        TFolder: class {},
      };
    }
    if (id.includes("helpers_obsidian_bypass")) return helpersStub;
    if (id.includes("utils/helpers")) return helpersStub;
    if (id.includes("i18n/lang")) return { $: (k) => k };
    if (id.includes("sync_log_manager")) {
      return {
        SyncLogManager: {
          getInstance: () => ({
            addLog: (...args) => logs.push(args),
            addOrUpdateLog: (entry) => logs.push(entry),
            logReceivedMessage: noop,
            logSentMessage: noop,
          }),
        },
      };
    }
    if (id === "./conflict_manager") {
      return { safeWriteConflictBackups: noop, markConflictPath: noop };
    }
    return undefined;
  },
});

const { handleWebSocketErrorResponse } = loader.load("src/lib/sync/websocket_error_handler.ts");
const { SyncRuntime } = loader.load("src/lib/sync/sync_runtime.ts");
const { ConcurrencyLimiter } = loader.load("src/lib/sync/concurrency_limiter.ts");
const { BatchSendSession } = loader.load("src/lib/sync/batch_sender.ts");
const { cancelSync } = loader.load("src/lib/sync/sync_completion.ts");

// ─── 问题 2：WS 通用错误按真实同步类型归账 ─────────────────────────────────────────
{
  const released = [];
  const completed = [];
  const runtime = new SyncRuntime();
  const plugin = {
    syncRuntime: runtime,
    settings: { vault: "v1", offlineSyncStrategy: "" },
    concurrencyLimiter: { releaseSlot: (p) => released.push(p) },
    syncState: {
      pendingNotePushPageIndex: new Map([
        ["notes/a.md", 2],
        ["notes/no-action.md", 5],
      ]),
      pendingConfigPushPageIndex: new Map([
        [".obsidian/app.json", 1],
        ["config/no-action.json", 6],
      ]),
      pendingFilePushPageIndex: new Map([
        ["assets/a.png", 3],
        ["assets/no-action.bin", 7],
      ]),
    },
    recordSyncCompleted: (type, pageIndex) => completed.push([type, pageIndex]),
  };

  // Note error attributes to "note" and consumes pendingNotePushPageIndex
  handleWebSocketErrorResponse({ code: 500, message: "boom", data: { path: "notes/a.md" } }, plugin, "NoteModify");
  assert.deepEqual(completed.at(-1), ["note", 2]);
  assert.equal(plugin.syncState.pendingNotePushPageIndex.has("notes/a.md"), false);
  assert.equal(plugin.syncState.pendingFilePushPageIndex.has("assets/a.png"), true);

  // Config error attributes to "setting" and consumes pendingConfigPushPageIndex
  handleWebSocketErrorResponse({ code: 500, message: "boom", data: { path: ".obsidian/app.json" } }, plugin, "SettingModify");
  assert.deepEqual(completed.at(-1), ["setting", 1]);
  assert.equal(plugin.syncState.pendingConfigPushPageIndex.has(".obsidian/app.json"), false);

  // File error attributes to "file" and consumes pendingFilePushPageIndex
  handleWebSocketErrorResponse({ code: 500, message: "boom", data: { path: "assets/a.png" } }, plugin, "FileUpload");
  assert.deepEqual(completed.at(-1), ["file", 3]);
  assert.equal(plugin.syncState.pendingFilePushPageIndex.has("assets/a.png"), false);

  // Missing msgAction falls back to pending*PushPageIndex ownership
  handleWebSocketErrorResponse({ code: 500, message: "boom", data: { path: "notes/no-action.md" } }, plugin);
  assert.deepEqual(completed.at(-1), ["note", 5]);
  handleWebSocketErrorResponse({ code: 500, message: "boom", data: { path: "config/no-action.json" } }, plugin);
  assert.deepEqual(completed.at(-1), ["setting", 6]);
  handleWebSocketErrorResponse({ code: 500, message: "boom", data: { path: "assets/no-action.bin" } }, plugin);
  assert.deepEqual(completed.at(-1), ["file", 7]);

  assert.equal(released.length, 6);
}

// ─── 问题 3：cancelSync 触发统一取消清理与并发槽位释放 ────────────────────────────────
{
  timers.clear();
  const removedDirs = [];
  const runtime = new SyncRuntime();
  const listeners = new Map();
  const plugin = {
    syncRuntime: runtime,
    settings: { syncEnabled: true, concurrencyControlEnabled: true, maxConcurrentUploads: 1 },
    app: {
      vault: {
        getFileByPath: () => null,
        adapter: {
          exists: async () => true,
          rmdir: async (dir) => removedDirs.push(dir),
        },
      },
    },
    websocket: {
      on: (event, cb) => {
        if (!listeners.has(event)) listeners.set(event, new Set());
        listeners.get(event).add(cb);
      },
      off: (event, cb) => {
        listeners.get(event)?.delete(cb);
      },
      SendMessage: async () => undefined,
    },
    syncState: {
      progressCheckIntervalId: fakeWindow.setInterval(noop, 1000),
      activeSyncContext: "ctx-cancel-1",
      currentSyncType: "full",
      pendingNotePushPageIndex: new Map([["a.md", 0]]),
      pendingFilePushPageIndex: new Map([["b.png", 1]]),
      pendingConfigPushPageIndex: new Map([["c.json", 2]]),
    },
    isSyncing: true,
    isSyncRequesting: true,
    syncTypeCompleteCount: 2,
    resetSyncTasks: noop,
    syncPageStateMap: new Map([["note", {}]]),
    fileSyncTasks: { failed: 0, completed: 0 },
    fileDownloadSessions: new Map(),
    pendingFileRenames: [],
    pendingNoteRenames: new Map(),
    pendingDeleteNotePaths: new Set(),
    pendingDeleteFilePaths: new Set(),
    pendingDeleteFolderPaths: new Set(),
    pendingDeleteConfigPaths: new Set(),
    pendingNoteDeleteAcks: new Set(),
    pendingFileDeleteAcks: new Set(),
    pendingConfigDeleteAcks: new Set(),
    pendingConfigModifies: new Map(),
    pendingNoteModifies: new Map(),
    pendingUploadHashes: new Map(),
    localStorageManager: {
      clearPending: noop,
      savePending: noop,
      loadPending: () => new Map(),
    },
    progressTracker: { forceComplete: noop },
    updateStatusBar: noop,
  };
  plugin.concurrencyLimiter = new ConcurrencyLimiter(plugin);

  // 1) In-flight download guard ownership (memory session + disk temp session)
  const downloadGuard = runtime.downloadGuard.capture(plugin, "assets/doc.pdf");
  const memDownloadSession = {
    sessionId: "dl-mem",
    path: "assets/doc.pdf",
    chunks: new Map(),
    totalChunks: 2,
    commitGuard: downloadGuard,
  };
  const diskDownloadSession = {
    sessionId: "dl-disk",
    path: "assets/video.mp4",
    tempDir: ".obsidian/plugins/fns/temp-chunks/dl-disk",
    downloadedChunks: new Set([0]),
    totalChunks: 4,
  };
  runtime.downloadStorage.storeMemoryChunk(memDownloadSession, 0, new ArrayBuffer(128));
  plugin.fileDownloadSessions.set("dl-mem", memDownloadSession);
  plugin.fileDownloadSessions.set("dl-disk", diskDownloadSession);
  assert.equal(runtime.downloadStorage.getBufferBytes(), 128);

  // 2) Persisted interrupted download commit marker MUST survive cancelSync
  runtime.downloadCommits.mark(plugin, "assets/interrupted.bin", {
    size: 1024,
    mtime: 100,
    ctime: 100,
    startedAt: 100,
  });
  assert.equal(runtime.downloadCommits.hasPending(plugin, "assets/interrupted.bin"), true);

  // 3) Active upload + ACK timeout timer
  const uploadState = { cancelled: false, checkpointKey: "ckpt-1" };
  runtime.uploadTracker.setActiveUpload("assets/up.bin", uploadState);
  runtime.uploadTracker.registerSession("assets/up.bin", "up-sess-1");
  runtime.uploadTracker.armAckTimeout("assets/up.bin", plugin, async () => undefined);
  assert.equal(runtime.uploadTracker.hasActiveUpload("assets/up.bin"), true);

  // 4) In-flight empty-note probe
  runtime.emptyNoteProbe.probing.set("notes/empty.md", { startedAt: Date.now() });
  assert.equal(runtime.emptyNoteProbe.isPending("notes/empty.md"), true);

  // 5) Active BatchSendSession
  const batchSession = new BatchSendSession(
    plugin,
    "NoteSync",
    "NoteSyncBatchAck",
    "ctx-cancel-1",
    2,
    1,
    () => ({ vault: "v1" }),
    runtime.batchSessions,
  );
  let batchRejectedError = null;
  batchSession.promise.catch((err) => {
    batchRejectedError = err;
  });

  // 6) Saturated ConcurrencyLimiter (1 active + 2 queued waiters)
  assert.equal(await plugin.concurrencyLimiter.waitForSlot("active-slot"), true);
  const waiter1 = plugin.concurrencyLimiter.waitForSlot("waiter-1");
  const waiter2 = plugin.concurrencyLimiter.waitForSlot("waiter-2");

  // Trigger cancelSync
  cancelSync(plugin);
  await new Promise((resolve) => setImmediate(resolve));

  // State resets
  assert.equal(plugin.isSyncing, false);
  assert.equal(plugin.isSyncRequesting, false);
  assert.equal(plugin.syncState.activeSyncContext, null);

  // Download session cleared + memory freed + temp dir removal triggered + no failure counted
  assert.equal(plugin.fileDownloadSessions.size, 0);
  assert.equal(runtime.downloadStorage.getBufferBytes(), 0);
  assert.equal(plugin.fileSyncTasks.failed, 0);
  assert.deepEqual(removedDirs, [".obsidian/plugins/fns/temp-chunks/dl-disk"]);

  // Download guard invalidated
  assert.throws(() => runtime.downloadGuard.assertCommittable(plugin, memDownloadSession));

  // Upload tracker cleared & active upload marked cancelled
  assert.equal(uploadState.cancelled, true);
  assert.equal(runtime.uploadTracker.hasActiveUpload("assets/up.bin"), false);
  assert.equal(runtime.uploadTracker.hasSession("up-sess-1"), false);

  // Empty-note probe cleared
  assert.equal(runtime.emptyNoteProbe.isPending("notes/empty.md"), false);

  // BatchSendSession aborted
  assert.ok(batchRejectedError instanceof Error);
  assert.match(batchRejectedError.message, /sync cancelled/);
  assert.equal(listeners.get("NoteSyncBatchAck")?.size ?? 0, 0);

  // ConcurrencyLimiter waiters cancelled and slot immediately reusable for next round
  assert.equal(await waiter1, false);
  assert.equal(await waiter2, false);
  assert.equal(await plugin.concurrencyLimiter.waitForSlot("next-round"), true);

  // Persisted interrupted download marker MUST remain intact
  assert.equal(runtime.downloadCommits.hasPending(plugin, "assets/interrupted.bin"), true);
}

console.log("ws-error-and-cancel-sync tests passed");
