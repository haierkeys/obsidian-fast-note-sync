import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { test } from "node:test";
import ts from "typescript";

function loadTs(relPath, requireStub = () => ({})) {
  const src = readFileSync(relPath, "utf8");
  const mod = { exports: {} };
  const code = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  new Function("module", "exports", "require", code)(mod, mod.exports, requireStub);
  return mod.exports;
}

const wsMod = loadTs("src/lib/sync/websocket_manager.ts", (id) => {
  if (id === "./operator_file") {
    return {
      handleFileChunkDownload: () => {},
      receiveSyncChunkError: () => {},
      BINARY_PREFIX_FILE_SYNC: "00",
    };
  }
  if (id === "../utils/helpers") return { dump: () => {} };
  if (id === "./sync_log_manager") {
    return {
      SyncLogManager: {
        getInstance: () => ({
          addLog: () => {},
          logReceivedMessage: () => {},
          logSentMessage: () => {},
        }),
      },
    };
  }
  if (id === "./websocket_types") {
    return { isStructuredMessageData: (d) => Boolean(d && typeof d === "object" && "code" in d) };
  }
  if (id === "./websocket_action") {
    return { ClientReceiveAuth: "Authorization", ClientReceiveInfo: "ClientInfo" };
  }
  if (id === "./operator") return { receiveOperators: new Map() };
  return {};
});

function createManager(settings, initialCursor = undefined) {
  let stored = initialCursor;
  const sent = [];
  const manager = Object.create(wsMod.WebSocketManager.prototype);
  manager.client = {
    isAuth: true,
    isConnected: () => true,
    Send: (action, data) => sent.push({ action, data }),
    notifyActivity: () => {},
  };
  manager.plugin = {
    settings: { api: "local", vault: "one", syncEnabled: true, configSyncEnabled: false, cloudPreviewEnabled: false, ...settings },
    currentSyncType: "incremental",
    syncState: { activeSyncContext: "ctx-active" },
    app: {
      loadLocalStorage: () => stored,
      saveLocalStorage: (_k, v) => { stored = v; },
    },
  };
  return {
    manager,
    sent,
    getCursor: () => stored,
    setCursor: (v) => { stored = v; },
  };
}

test("replay cursor computes incremental floors, rolls back on failure, and guards vault scope", () => {
  const { manager, getCursor } = createManager({}, { epoch: "a", seq: 3 });
  manager.observeHead({ epoch: "a", seq: 5, changes: [{ seq: 4, kind: "note", stamp: 101 }, { seq: 5, kind: "note", stamp: 99 }] });
  assert.deepEqual([...manager.prepareReplay()], [["note", 98]]);
  manager.finishReplay(false);
  assert.equal(getCursor().seq, 3);
  manager.observeHead({ epoch: "a", seq: 6, changes: [{ seq: 6, kind: "file", stamp: 200 }] });
  assert.deepEqual([...manager.prepareReplay().values()], [0, 0, 0, 0]);
  manager.plugin.settings.vault = "two";
  manager.finishReplay(true);
  assert.equal(getCursor().seq, 3);
  manager.observeHead({ epoch: "b", seq: 7 });
  assert.equal(manager.prepareReplay().size, 4);
  manager.finishReplay(true);
  assert.equal(getCursor().epoch, "b");
  assert.equal(getCursor().seq, 7);
  assert.equal(getCursor().domains, "1:2:0");
});

test("#359-3: configSyncEnabled=false and cloudPreviewEnabled=true users advance cursor without full-inventory loops, and enabling a domain invalidates cursor", () => {
  // User with configSyncEnabled=false advances cursor normally on auto rounds
  const c1 = createManager({ syncEnabled: true, configSyncEnabled: false, cloudPreviewEnabled: false });
  c1.manager.observeHead({ epoch: "e1", seq: 10 });
  c1.manager.prepareReplay(true);
  c1.manager.finishReplay(true);
  assert.deepEqual(c1.getCursor(), { epoch: "e1", seq: 10, domains: "1:2:0" });

  // Next reconnect with same settings replays incrementally (not inventory=true!)
  c1.manager.watch({ syncSequence: true, syncReplay: true });
  assert.equal(c1.sent.at(-1).action, "SyncWatch");
  assert.equal(c1.sent.at(-1).data.replay, true);
  assert.equal(c1.sent.at(-1).data.after, 10);
  c1.manager.observeHead({ epoch: "e1", seq: 11, changes: [{ seq: 11, kind: "note", stamp: 500 }] });
  assert.deepEqual([...c1.manager.prepareReplay(true)], [["note", 499]]);
  c1.manager.finishReplay(true);
  assert.deepEqual(c1.getCursor(), { epoch: "e1", seq: 11, domains: "1:2:0" });

  // Turning configSyncEnabled false -> true invalidates cursor -> triggers fresh inventory
  c1.manager.plugin.settings.configSyncEnabled = true;
  c1.manager.watch({ syncSequence: true, syncReplay: true });
  assert.equal(c1.sent.at(-1).data.replay, undefined, "enabling configSync must invalidate prior cursor");
  c1.manager.observeHead({ epoch: "e1", seq: 12, changes: [{ seq: 12, kind: "note", stamp: 600 }] });
  assert.deepEqual([...c1.manager.prepareReplay(true).values()], [0, 0, 0, 0]);
  c1.manager.finishReplay(true);
  assert.deepEqual(c1.getCursor(), { epoch: "e1", seq: 12, domains: "1:2:1" });

  // User with cloudPreviewEnabled=true also advances cursor normally
  const c2 = createManager({ syncEnabled: true, configSyncEnabled: true, cloudPreviewEnabled: true, cloudPreviewTypeRestricted: false });
  c2.manager.observeHead({ epoch: "e2", seq: 4 });
  c2.manager.prepareReplay(true);
  c2.manager.finishReplay(true);
  assert.deepEqual(c2.getCursor(), { epoch: "e2", seq: 4, domains: "1:0:1" });
  c2.manager.watch({ syncSequence: true, syncReplay: true });
  assert.equal(c2.sent.at(-1).data.replay, true);
  assert.equal(c2.sent.at(-1).data.after, 4);

  // Turning cloudPreviewEnabled true -> false invalidates cursor for fresh attachment inventory
  c2.manager.plugin.settings.cloudPreviewEnabled = false;
  c2.manager.watch({ syncSequence: true, syncReplay: true });
  assert.equal(c2.sent.at(-1).data.replay, undefined, "disabling cloudPreview must invalidate prior cursor");
});

test("#359-3: targeted single-domain sync must NOT advance vault-wide cursor or swallow pending SyncHead", () => {
  const { manager, getCursor } = createManager({ configSyncEnabled: true }, { epoch: "a", seq: 3, domains: "1:2:1" });
  manager.observeHead({ epoch: "a", seq: 5, changes: [{ seq: 4, kind: "note", stamp: 100 }, { seq: 5, kind: "setting", stamp: 200 }] });

  // Targeted sync (syncMode="config" -> eligibleForAdvance=false) gets floors but does NOT set roundHead
  const targetedFloors = manager.prepareReplay(false);
  assert.equal(targetedFloors.get("setting"), 199);
  manager.finishReplay(true);
  assert.equal(getCursor().seq, 3, "targeted single-domain sync must not advance vault cursor");

  // Pending SyncHead is preserved for the next full-scope auto sync
  const autoFloors = manager.prepareReplay(true);
  assert.equal(autoFloors.get("note"), 99);
  manager.finishReplay(true);
  assert.equal(getCursor().seq, 5, "subsequent full-scope auto sync advances cursor");
});

test("#359-3: checkSyncCompletion refuses to advance cursor when replayCursorEligibleThisRound is false", () => {
  const completionMod = loadTs("src/lib/sync/sync_completion.ts", (id) => {
    if (id === "./verify_log_issues") return { verifyOpenIssues: async () => false };
    if (id === "../utils/helpers") return { dump: () => {}, dumpError: () => {}, showSyncNotice: () => {} };
    if (id === "./sync_log_manager") return { SyncLogManager: { getInstance: () => ({ addOrUpdateLog: () => {} }) } };
    if (id === "./operator_file") {
      return {
        sweepStalledDownloadSessions: async () => 0,
        recoverInterruptedDownloads: async () => {},
        checkAndUploadAttachments: async () => {},
        cleanupFileUploadGuards: () => {},
        applyDeferredFileSyncTime: () => {},
      };
    }
    if (id === "./sync_runtime") return { getSyncRuntime: () => ({ watchdog: { isStalled: () => false } }) };
    if (id === "./operator_note") return { cleanupNoteUploadGuards: () => {} };
    if (id === "./operator_config") return { cleanupConfigUploadSnapshots: () => {} };
    if (id === "../../i18n/lang") return { $: (k) => k };
    return {};
  });

  const calls = [];
  const makePlugin = (eligible) => ({
    settings: { syncEnabled: true, configSyncEnabled: true, isShowNotice: false, cloudPreviewEnabled: false },
    syncState: {
      activeSyncContext: "ctx-1",
      progressCheckIntervalId: null,
      currentSyncType: "incremental",
      offlineGuardSkippedThisRound: false,
      replayCursorEligibleThisRound: eligible,
      newConflictedPathsThisRound: new Set(),
    },
    websocket: { ws: null, finishReplay: (ok) => calls.push(ok) },
    progressTracker: { isTypeFullyDone: () => true, getOverallPct: () => 100, forceComplete: () => {} },
    fileDownloadSessions: new Map(),
    isSyncRequesting: false,
    isSyncing: true,
    noteSyncTasks: { needUpload: 0, needModify: 0, needSyncMtime: 0, needDelete: 0, failed: 0 },
    fileSyncTasks: { needUpload: 0, needModify: 0, needSyncMtime: 0, needDelete: 0, failed: 0 },
    configSyncTasks: { needUpload: 0, needModify: 0, needSyncMtime: 0, needDelete: 0, failed: 0 },
    folderSyncTasks: { needUpload: 0, needModify: 0, needSyncMtime: 0, needDelete: 0, failed: 0 },
    syncPageStateMap: new Map(),
    resetSyncTasks: () => {},
    updateStatusBar: () => {},
    statusBarManager: { updateConflictBadge: () => {} },
    expectedSyncCount: 4,
    localStorageManager: { getMetadata: () => true, setMetadata: () => {} },
    shareIndicatorManager: { syncWithServer: async () => {} },
  });

  const prevWindow = globalThis.window;
  globalThis.window = { clearInterval: () => {}, setTimeout: () => 0 };
  try {
    completionMod.checkSyncCompletion(makePlugin(false), undefined, Date.now(), "ctx-1");
    completionMod.checkSyncCompletion(makePlugin(true), undefined, Date.now(), "ctx-1");
  } finally {
    globalThis.window = prevWindow;
  }
  assert.deepEqual(calls, [false, true]);
});

test("#359-4: waitForReplayHead resolves on SyncHead, 0ms when not negotiated/already arrived/closed, and clears timers", async () => {
  // 1. Not negotiated -> 0ms immediate resolve
  const a = createManager({});
  a.manager.watch({ syncWindow: true });
  const t0 = performance.now();
  await a.manager.waitForReplayHead(5000);
  assert.ok(performance.now() - t0 < 50, "must not wait when syncReplay is not negotiated");

  // 2. Negotiated -> waits for SyncHead and resolves immediately once SyncHead arrives
  const b = createManager({}, { epoch: "e1", seq: 1, domains: "1:2:0" });
  b.manager.watch({ syncSequence: true, syncReplay: true });
  let resolved = false;
  const waiter = b.manager.waitForReplayHead(5000).then(() => { resolved = true; });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(resolved, false, "must still be waiting before SyncHead arrives");
  b.manager.observeHead({ epoch: "e1", seq: 2, changes: [{ seq: 2, kind: "note", stamp: 120 }] });
  await waiter;
  assert.equal(resolved, true);
  assert.deepEqual([...b.manager.prepareReplay(true)], [["note", 119]]);

  // 3. SyncHead already arrived -> 0ms immediate resolve
  const t1 = performance.now();
  await b.manager.waitForReplayHead(5000);
  assert.ok(performance.now() - t1 < 50);

  // 4. Socket closes while waiting -> resolves immediately and clears timer
  const c = createManager({});
  c.manager.watch({ syncSequence: true, syncReplay: true });
  const closeWait = c.manager.waitForReplayHead(5000);
  c.manager.resolveHeadWaiters();
  const t2 = performance.now();
  await closeWait;
  assert.ok(performance.now() - t2 < 50);

  // 5. Socket already disconnected -> 0ms immediate resolve
  const d = createManager({});
  d.manager.watch({ syncSequence: true, syncReplay: true });
  d.manager.client.isConnected = () => false;
  const t3 = performance.now();
  await d.manager.waitForReplayHead(5000);
  assert.ok(performance.now() - t3 < 50);

  // 6. Server never replies -> bounded timeout resolves cleanly and clears headPending
  const e = createManager({});
  e.manager.watch({ syncSequence: true, syncReplay: true });
  await e.manager.waitForReplayHead(20);
  const t4 = performance.now();
  await e.manager.waitForReplayHead(5000);
  assert.ok(performance.now() - t4 < 50, "subsequent wait after timeout must not re-wait");
});

test("#359-5: vNext control frames are excluded from SyncLog and do not trigger SyncContext discard noise", () => {
  // Check SyncLogManager exclusions directly
  const logMod = loadTs("src/lib/sync/sync_log_manager.ts", (id) => {
    if (id === "obsidian") return { moment: () => ({ format: () => "2026-01-01 00:00:00" }) };
    if (id === "../utils/helpers") return { dumpError: () => {} };
    if (id === "../../i18n/lang") return { $: (k) => k };
    if (id === "../utils/sync_diagnostics") return { mirrorSyncLog: () => {} };
    return {};
  });
  const logger = logMod.SyncLogManager.getInstance();
  for (const action of ["SyncHead", "SyncApplied", "SyncChunkError", "SyncUploadPrefix"]) {
    logger.logReceivedMessage(action, { code: 200, status: true, vault: "one", data: {} }, "incremental");
  }
  for (const action of ["SyncWatch", "SyncChunk", "SyncApplied"]) {
    logger.logSentMessage(action, { vault: "one" }, "incremental");
  }
  assert.equal(logger.getLogs().length, 0, "vNext control frames must not appear in SyncLog");

  // Check WebSocketManager.handleStructuredMessage handles SyncApplied / SyncUploadPrefix / SyncHead / SyncChunkError
  // before WebSocketMessageFilter (no SyncContext discard!)
  const { manager } = createManager({});
  let filterCalls = 0;
  manager.messageFilter = {
    shouldAcceptMessage: () => { filterCalls++; return false; },
    prepareHandlerDispatch: () => null,
    releaseDetailKey: () => {},
  };
  const applied = [];
  const prefixes = [];
  manager._listeners = new Map();
  manager.on("SyncApplied", (d) => applied.push(d));
  manager.on("SyncUploadPrefix", (d) => prefixes.push(d));

  manager.handleStructuredMessage("SyncApplied", { code: 200, status: true, vault: "one", data: { path: "a.md", clientName: "peer" } });
  manager.handleStructuredMessage("SyncUploadPrefix", { code: 200, status: true, vault: "one", data: { session: "s1", next: 4 } });
  manager.handleStructuredMessage("SyncHead", { code: 200, status: true, vault: "one", data: { epoch: "e1", seq: 1 } });
  manager.handleStructuredMessage("SyncChunkError", { code: 200, status: true, vault: "one", data: { session: "missing" } });
  // Wrong vault control frames must also be dropped silently without hitting SyncContext filter
  manager.handleStructuredMessage("SyncApplied", { code: 200, status: true, vault: "other", data: { path: "b.md" } });
  manager.handleStructuredMessage("SyncHead", { code: 200, status: true, vault: "other", data: { epoch: "e2", seq: 9 } });

  assert.equal(filterCalls, 0, "vNext control frames must never hit WebSocketMessageFilter / SyncContext discard");
  assert.deepEqual(applied, [{ path: "a.md", clientName: "peer" }]);
  assert.deepEqual(prefixes, [{ session: "s1", next: 4 }]);
});
