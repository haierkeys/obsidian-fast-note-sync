// Regression tests for 0-byte Protobuf3 *SyncEnd decoding and duplicate/fallback empty SyncEnd handling.
// Run: node tests/sync-end-empty-fallback.test.mjs
import assert from "node:assert/strict";
import { proto } from "../src/pb/v1/sync.js";
import { createTsLoader, loadTsModule } from "./helpers/load_ts.mjs";

const noop = () => {};

// ─── 1. Protobuf3 0-byte *SyncEnd decoding ──────────────────────────────────────────
{
  const WSAction = loadTsModule("src/lib/sync/websocket_action.ts");
  const { deReceivePacket } = loadTsModule("src/pb/protobuf_mapper.ts", {
    mocks: {
      "../lib/sync/websocket_action": WSAction,
      "./v1/sync": { proto },
    },
  });

  const encodePacket = (action, innerBytes, context = "ctx-pb", vault = "TestVault") => {
    const respBytes = proto.v1.WSResponse.encode(
      proto.v1.WSResponse.create({
        code: 200,
        status: true,
        message: "ok",
        data: innerBytes,
        vault,
        context,
      }),
    ).finish();
    return proto.v1.WSMessage.encode(
      proto.v1.WSMessage.create({
        type: action,
        data: respBytes,
      }),
    ).finish();
  };

  const zeroSyncEndExpected = {
    lastTime: 0,
    needUploadCount: 0,
    needModifyCount: 0,
    needSyncMtimeCount: 0,
    needDeleteCount: 0,
  };

  for (const action of [
    WSAction.NoteSyncEnd,
    WSAction.FileSyncEnd,
    WSAction.SettingSyncEnd,
    WSAction.FolderSyncEnd,
  ]) {
    const encodedEmpty = proto.v1.NoteSyncEndMessage.encode(
      proto.v1.NoteSyncEndMessage.create({ lastTime: 0 }),
    ).finish();
    assert.equal(encodedEmpty.length, 0, "all-zero Protobuf3 SyncEnd encodes to 0 bytes");

    const decoded = deReceivePacket(encodePacket(action, encodedEmpty));
    assert.deepEqual({ ...decoded.data }, zeroSyncEndExpected, `${action} 0-byte payload decodes to zero counts`);
    assert.equal(decoded.context, "ctx-pb");
    assert.equal(decoded.vault, "TestVault");
  }

  // Other actions with empty payloads keep returning null.
  const clearDecoded = deReceivePacket(encodePacket(WSAction.SettingSyncClear, new Uint8Array(0)));
  assert.equal(clearDecoded.data, null, "SettingSyncClear with empty payload still decodes to null");
}

// ─── Shared loader for operator.ts + SyncProgressTracker + SyncRuntime ──────────────
function makeOperatorEnv() {
  const timers = new Map();
  let nextTimerId = 1;
  const clearedIntervals = [];
  const clearedTimeouts = [];
  const dumps = [];
  const windowStub = {
    setTimeout: (fn, delay = 0) => {
      const id = nextTimerId++;
      timers.set(id, { fn, delay });
      return id;
    },
    clearTimeout: (id) => {
      clearedTimeouts.push(id);
      timers.delete(id);
    },
    clearInterval: (id) => {
      clearedIntervals.push(id);
    },
    setInterval: () => nextTimerId++,
  };
  const loader = createTsLoader({
    fallbackEmpty: true,
    globals: { window: windowStub, WebSocket: { OPEN: 1 } },
    mocks: (id) => {
      if (id === "obsidian") {
        return { normalizePath: (p) => p, TFile: class {}, TFolder: class {}, Platform: { isMobile: false } };
      }
      if (id.includes("utils/helpers")) {
        return {
          dump: (...args) => dumps.push(args),
          dumpError: noop,
          hashContent: (s) => String(s),
          isPathExcluded: () => false,
          showSyncNotice: noop,
          sleep: async () => {},
          generateUUID: () => "uuid-new",
        };
      }
      if (id.includes("sync_log_manager")) {
        return { SyncLogManager: { getInstance: () => ({ addLog: noop, addOrUpdateLog: noop }) } };
      }
      if (id.includes("i18n/lang")) return { $: (key) => key };
      if (id.includes("operator_file") || id.includes("operator_config") || id.includes("operator_folder")) {
        return {
          receiveFileSyncEnd: async (d, p) => {
            p.localStorageManager.setMetadata("lastFileSyncTime", d.lastTime);
          },
          receiveConfigSyncEnd: async (d, p) => {
            p.localStorageManager.setMetadata("lastConfigSyncTime", d.lastTime);
          },
          receiveFolderSyncEnd: async (d, p) => {
            p.localStorageManager.setMetadata("lastFolderSyncTime", d.lastTime);
          },
        };
      }
      if (id.includes("operator_note")) {
        return {
          receiveNoteSyncEnd: async (d, p) => {
            p.localStorageManager.setMetadata("lastNoteSyncTime", d.lastTime);
            p.syncTypeCompleteCount++;
          },
        };
      }
      if (id.includes("file_cloud_preview") || id.includes("confirm-modal")) return {};
      return undefined;
    },
  });
  const WSAction = loader.load("src/lib/sync/websocket_action.ts");
  const { SyncProgressTracker } = loader.load("src/lib/sync/sync_progress_tracker.ts");
  const { SyncRuntime } = loader.load("src/lib/sync/sync_runtime.ts");
  const { receiveOperators } = loader.load("src/lib/sync/operator.ts");

  function makePlugin(tracker, runtime) {
    const metadata = new Map([["isInitSync", true]]);
    const statusUpdates = [];
    const acks = [];
    const tasks = () => ({ needUpload: 0, needModify: 0, needSyncMtime: 0, needDelete: 0, completed: 0, failed: 0 });
    const plugin = {
      settings: { syncEnabled: true, configSyncEnabled: false, isShowNotice: false },
      app: { vault: { getFileByPath: () => null } },
      syncRuntime: runtime,
      progressTracker: tracker,
      isSyncing: true,
      isSyncRequesting: false,
      syncTypeCompleteCount: 0,
      noteSyncEnd: false,
      fileSyncEnd: false,
      configSyncEnd: false,
      folderSyncEnd: false,
      noteSyncTasks: tasks(),
      fileSyncTasks: tasks(),
      configSyncTasks: tasks(),
      folderSyncTasks: tasks(),
      totalFilesToDownload: 0,
      downloadedFilesCount: 0,
      totalChunksToDownload: 0,
      downloadedChunksCount: 0,
      totalChunksToUpload: 0,
      uploadedChunksCount: 0,
      syncPageStateMap: new Map(),
      pendingDeleteNotePaths: new Set(),
      pendingNoteModifies: new Map(),
      pendingDeleteFilePaths: new Set(),
      pendingUploadHashes: new Map(),
      pendingDeleteFolderPaths: new Set(),
      pendingDeleteConfigPaths: new Set(),
      pendingConfigModifies: new Map(),
      scannedNoteHashes: new Map(),
      scannedFileHashes: new Map(),
      scannedConfigHashes: new Map(),
      fileHashManager: {
        removeFileHashes: noop,
        setFileHashes: noop,
        bulkSetFromScanned: noop,
        flush: noop,
      },
      folderSnapshotManager: { removeFolders: noop, flush: noop },
      configHashManager: {
        isReady: () => true,
        removeFileHashes: noop,
        setFileHashes: async () => {},
        bulkSetFromScanned: noop,
        flush: noop,
      },
      localStorageManager: {
        syncPathPrefix: "_localStorage/",
        pathToKey: (p) => p,
        getItemValue: () => "",
        clearPending: noop,
        getMetadata: (k) => metadata.get(k),
        setMetadata: (k, v) => metadata.set(k, v),
      },
      syncState: {
        activeSyncContext: "ctx-1",
        currentSyncType: "incremental",
        syncDownChunkNum: 50,
        progressCheckIntervalId: 42,
        offlineGuardSkippedThisRound: false,
        pendingNotePushPageIndex: new Map(),
        pendingFilePushPageIndex: new Map(),
        pendingConfigPushPageIndex: new Map(),
      },
      resetSyncTasks() {
        this.noteSyncTasks = tasks();
        this.fileSyncTasks = tasks();
        this.configSyncTasks = tasks();
        this.folderSyncTasks = tasks();
      },
      updateStatusBar: (text) => statusUpdates.push(text),
      sendSyncPageAck: (type, pageIndex) => acks.push([type, pageIndex]),
      websocket: { isOpen: false },
    };
    return { plugin, metadata, statusUpdates, acks };
  }

  const countTimers = (delay) => [...timers.values()].filter((t) => t.delay === delay).length;
  return { WSAction, SyncProgressTracker, SyncRuntime, receiveOperators, makePlugin, timers, countTimers, clearedIntervals, clearedTimeouts, dumps };
}

// ─── 2. Initial NoteSyncEnd with data = null (JSON fallback) ────────────────────────
{
  const env = makeOperatorEnv();
  const tracker = new env.SyncProgressTracker();
  tracker.reset(["note"]);
  const runtime = new env.SyncRuntime();
  const { plugin } = env.makePlugin(tracker, runtime);

  await env.receiveOperators.get(env.WSAction.NoteSyncEnd)(null, plugin);
  assert.equal(plugin.noteSyncEnd, true, "initial null NoteSyncEnd completes without throwing");
  assert.equal(plugin.syncTypeCompleteCount, 1);
  assert.equal(tracker.isTypeFullyDone("note"), true, "empty initial NoteSyncEnd marks note done");
}

// ─── 3. Late empty fallback NoteSyncEnd after all pages received ────────────────────
{
  const env = makeOperatorEnv();
  const tracker = new env.SyncProgressTracker();
  const acks = [];
  tracker.onPageComplete = (type, page) => acks.push([type, page]);
  tracker.reset(["note"]);
  const runtime = new env.SyncRuntime();
  const { plugin, metadata } = env.makePlugin(tracker, runtime);

  // 2 uploads completed before SyncEnd (mirroring SyncState Proxy calling recordCompleted)
  plugin.noteSyncTasks.completed = 2;
  tracker.recordCompleted("note");
  tracker.recordCompleted("note");
  plugin.pendingNoteModifies.set("keep.md", "h1");
  await env.receiveOperators.get(env.WSAction.NoteSyncEnd)(
    { context: "ctx-1", lastTime: 12345, needModifyCount: 3 },
    plugin,
  );
  assert.equal(plugin.noteSyncEnd, true);
  assert.equal(metadata.get("lastNoteSyncTime"), 12345);

  // Page 0 (2 items, not last) and Page 1 (1 item, isLast) arrive; Page 0 finishes -> arms stagnation timer
  tracker.recordPageProgress("note", 0, 2, false, true);
  tracker.recordPageProgress("note", 1, 1, true, true);
  tracker.recordCompleted("note", 0);
  tracker.recordCompleted("note", 0);
  plugin.noteSyncTasks.completed = 4; // 2 uploads + 2 downloads
  assert.equal(env.countTimers(15000), 1, "stagnation timer armed after page 0");
  assert.equal(tracker.hasReceivedAllPages("note"), true);

  // Re-add a pending edit made after initial SyncEnd; late fallback SyncEnd must NOT touch it
  plugin.pendingNoteModifies.set("in-flight.md", "h2");
  await env.receiveOperators.get(env.WSAction.NoteSyncEnd)(
    { context: "ctx-1", lastTime: 0, needUploadCount: 0, needModifyCount: 0, needSyncMtimeCount: 0, needDeleteCount: 0 },
    plugin,
  );
  assert.equal(env.countTimers(15000), 0, "late fallback SyncEnd clears stagnation timer");
  assert.equal(metadata.get("lastNoteSyncTime"), 12345, "late fallback must not overwrite lastNoteSyncTime with 0");
  assert.equal(plugin.noteSyncTasks.needModify, 3, "late fallback must not wipe task counts");
  assert.equal(plugin.pendingNoteModifies.get("in-flight.md"), "h2", "late fallback must not clear pending edits");
  assert.equal(plugin.isSyncing, true, "late fallback after isLast must not abort the round");

  // Also ensure a null payload fallback is ignored identically
  await env.receiveOperators.get(env.WSAction.NoteSyncEnd)(null, plugin);
  assert.equal(metadata.get("lastNoteSyncTime"), 12345);

  // Completing the final page must still finish cleanly (uploadTasksBase was NOT corrupted to 4)
  tracker.recordCompleted("note", 1);
  assert.equal(tracker.isTypeFullyDone("note"), true, "uploadTasksBase preserved so final page finishes cleanly");
}

// ─── 4. Empty fallback NoteSyncEnd before final page (server cache evicted) ─────────
{
  const env = makeOperatorEnv();
  const tracker = new env.SyncProgressTracker();
  tracker.reset(["note"]);
  const runtime = new env.SyncRuntime();
  const { plugin, metadata, statusUpdates } = env.makePlugin(tracker, runtime);

  await env.receiveOperators.get(env.WSAction.NoteSyncEnd)(
    { context: "ctx-1", lastTime: 54321, needModifyCount: 10 },
    plugin,
  );
  tracker.recordPageProgress("note", 0, 1, false, true);
  tracker.recordCompleted("note", 0);
  assert.equal(tracker.hasReceivedAllPages("note"), false);
  assert.equal(env.countTimers(15000), 1, "stagnation timer armed");

  await env.receiveOperators.get(env.WSAction.NoteSyncEnd)(
    { context: "ctx-1", lastTime: 0, needUploadCount: 0, needModifyCount: 0, needSyncMtimeCount: 0, needDeleteCount: 0 },
    plugin,
  );
  assert.equal(metadata.get("lastNoteSyncTime"), 54321, "fallback before isLast must not clobber lastNoteSyncTime");
  assert.equal(plugin.isSyncing, false, "fallback before isLast ends the stalled round via watchdog");
  assert.equal(plugin.syncState.activeSyncContext, null, "activeSyncContext cleared on stall restart");
  assert.ok(env.clearedIntervals.includes(42), "polling interval cleared");
  assert.deepEqual(statusUpdates, ["ui.status.stalled_restarting"]);
  assert.equal(env.countTimers(15000), 0, "stagnation timer cleared on fallback restart");
  assert.equal(env.countTimers(5000), 1, "5s restart timer scheduled");

  // A second consecutive empty fallback SyncEnd must be a safe no-op
  await env.receiveOperators.get(env.WSAction.NoteSyncEnd)(
    { context: "ctx-1", lastTime: 0, needUploadCount: 0, needModifyCount: 0, needSyncMtimeCount: 0, needDeleteCount: 0 },
    plugin,
  );
  assert.equal(statusUpdates.length, 1, "second consecutive fallback SyncEnd is a safe no-op");
  assert.equal(metadata.get("lastNoteSyncTime"), 54321);
}

console.log("PASS: empty SyncEnd protobuf decoding and duplicate/fallback handling");
