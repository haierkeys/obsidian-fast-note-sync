import assert from "node:assert/strict";
import ts from "typescript";
import { createTsLoader } from "./helpers/load_ts.mjs";

const noop = () => undefined;

const helpersStub = {
  dump: noop,
  dumpError: noop,
  showSyncNotice: noop,
  getPluginDir: () => ".obsidian/plugins/fns",
  hashContent: (v) => `h_${v}`,
  hashContentAsync: async (v) => `h_${v}`,
  hashFileAsync: async () => "h_file",
  isPathExcluded: () => false,
  getSafeCtime: () => 1,
  checkAndNotifyCaseConflict: () => false,
  notifySyncFailureOnce: noop,
  isLargeBinarySyncRisk: () => false,
  describeBinarySyncLimit: () => "50 MB",
  logMemorySnapshot: noop,
  safeStringify: (v) => {
    try {
      return JSON.stringify(v);
    } catch {
      return String(v);
    }
  },
};

const logs = [];
const callOrder = [];

const makeLoader = (extraMocks = {}, extraGlobals = {}) =>
  createTsLoader({
    fallbackEmpty: true,
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX },
    globals: {
      window: { setTimeout: (fn) => { void fn; return 1; }, clearTimeout: noop, setInterval: () => 1, clearInterval: noop },
      WebSocket: { OPEN: 1 },
      ...extraGlobals,
    },
    mocks: (id) => {
      if (Object.prototype.hasOwnProperty.call(extraMocks, id)) return extraMocks[id];
      if (id === "obsidian") {
        return {
          normalizePath: (p) => p,
          Platform: { isMobile: false, isDesktopApp: true, isTablet: false },
          TFile: class {},
          TFolder: class {},
          setIcon: noop,
        };
      }
      if (id.includes("helpers_obsidian_bypass")) return helpersStub;
      if (id.includes("utils/helpers")) return helpersStub;
      if (id.includes("i18n/lang")) return { $: (k) => k, getLocale: () => "en" };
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
      return undefined;
    },
  });

// ─── 问题 4：recoverInterrupted 避让新一轮同步 + 云预览等待恢复完成后触发 ─────────────────
{
  let triggerCalls = 0;
  const loader = makeLoader();
  const { FileDownloadCommitStore } = loader.load("src/lib/sync/file/file_download_commit.ts");
  const store = new FileDownloadCommitStore();
  const plugin = {
    settings: { syncEnabled: true, vault: "v1" },
    isSyncing: true,
    syncState: { activeSyncContext: "ctx-new" },
    fileDownloadSessions: new Map(),
    localStorageManager: {
      loadPending: () => new Map([["big.bin", JSON.stringify({ size: 100, mtime: 1, ctime: 1, startedAt: 1 })]]),
      savePending: noop,
      clearPending: noop,
    },
    app: { vault: { adapter: { stat: async () => null } } },
  };
  const requested = await store.recoverInterrupted(plugin, async () => {
    triggerCalls++;
  });
  assert.equal(requested, 0);
  assert.equal(triggerCalls, 0);
  assert.equal(store.read(plugin, "big.bin")?.attempts ?? 0, 0, "must not consume recovery attempt when yielding to active sync");

  // checkSyncCompletion serializes recoverInterruptedDownloads before checkAndUploadAttachments
  callOrder.length = 0;
  let resolveRecovery;
  const recoveryPromise = new Promise((resolve) => {
    resolveRecovery = resolve;
  });
  const completionLoader = makeLoader({
    "./operator_file": {
      sweepStalledDownloadSessions: async () => 0,
      applyDeferredFileSyncTime: () => {},
      recoverInterruptedDownloads: async () => {
        callOrder.push("recover:start");
        await recoveryPromise;
        callOrder.push("recover:end");
        return 0;
      },
      checkAndUploadAttachments: async () => {
        callOrder.push("cloudPreview");
      },
    },
  });
  const { checkSyncCompletion } = completionLoader.load("src/lib/sync/sync_completion.ts");
  const compPlugin = {
    syncState: {
      activeSyncContext: "ctx-done",
      offlineGuardSkippedThisRound: false,
      newConflictedPathsThisRound: new Set(),
      progressCheckIntervalId: null,
    },
    isSyncing: true,
    isSyncRequesting: false,
    settings: { syncEnabled: true, configSyncEnabled: false, cloudPreviewEnabled: true, isShowNotice: false },
    websocket: { ws: { readyState: 1, bufferedAmount: 0 } },
    fileDownloadSessions: new Map(),
    noteSyncTasks: { completed: 0, failed: 0, upload: 0, modify: 0, delete: 0 },
    fileSyncTasks: { completed: 0, failed: 0, upload: 0, modify: 0, delete: 0 },
    folderSyncTasks: { completed: 0, failed: 0 },
    configSyncTasks: { completed: 0, failed: 0, upload: 0, modify: 0, delete: 0 },
    progressTracker: { isTypeFullyDone: () => true, getOverallPct: () => 100, getDetailText: () => "", forceComplete: noop },
    statusBarManager: { updateConflictBadge: noop },
    localStorageManager: { getMetadata: () => 0, setMetadata: noop },
    resetSyncTasks: noop,
    syncPageStateMap: new Map(),
    expectedSyncCount: 0,
    updateStatusBar: noop,
  };
  checkSyncCompletion(compPlugin, undefined, Date.now(), "ctx-done");
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(callOrder, ["recover:start"], "cloud preview must wait until recovery finishes");
  resolveRecovery();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(callOrder, ["recover:start", "recover:end", "cloudPreview"]);
}

// ─── 问题 5：sweepStalledSessions 异步清理循环二次校验 ──────────────────────────────────
{
  const loader = makeLoader();
  const { FileDownloadStorage } = loader.load("src/lib/sync/file/file_download_storage.ts");
  const storage = new FileDownloadStorage();
  const sessionA = {
    sessionId: "sess-a",
    path: "a.bin",
    tempDir: ".obsidian/plugins/fns/temp-chunks/sess-a",
    downloadedChunks: new Set([0]),
    totalChunks: 2,
    isCompleting: false,
    lastActivityAt: 0,
  };
  const sessionB = {
    sessionId: "sess-b",
    path: "b.bin",
    tempDir: ".obsidian/plugins/fns/temp-chunks/sess-b",
    downloadedChunks: new Set([0, 1]),
    totalChunks: 2,
    isCompleting: false,
    lastActivityAt: 0,
  };
  const removed = [];
  const plugin = {
    fileDownloadSessions: new Map([
      ["sess-a", sessionA],
      ["sess-b", sessionB],
    ]),
    fileSyncTasks: { failed: 0 },
    concurrencyLimiter: { releaseSlot: noop },
    recordSyncCompleted: noop,
    app: {
      vault: {
        adapter: {
          exists: async () => true,
          rmdir: async (dir) => {
            removed.push(dir);
            // While awaiting cleanup for sessionA, sessionB finishes receiving chunks and enters completion
            if (dir.endsWith("sess-a")) {
              sessionB.isCompleting = true;
            }
          },
        },
      },
    },
  };
  await storage.sweepStalledSessions(plugin, noop, 1000, 20000);
  assert.deepEqual(removed, [".obsidian/plugins/fns/temp-chunks/sess-a"]);
  assert.equal(plugin.fileDownloadSessions.has("sess-a"), false);
  assert.equal(plugin.fileDownloadSessions.has("sess-b"), true, "session entering completion must not be swept");
  assert.equal(plugin.fileSyncTasks.failed, 1);
}

// ─── 问题 6：EmptyNoteProbe.confirmedAbsent 在非空/删除/重命名/远端更新时清理 ─────────────────
{
  const loader = makeLoader();
  const { EmptyNoteProbe } = loader.load("src/lib/sync/empty_note_probe.ts");
  const probe = new EmptyNoteProbe();
  const plugin = {
    settings: { vault: "v1" },
    syncState: { conflictedPaths: new Set() },
    websocket: { SendMessage: noop },
  };

  // Mark absent, then note becomes non-empty -> stale mark cleared
  probe.markConfirmedAbsent("diary/a.md");
  assert.equal(probe.probeInsteadOfUpload(plugin, "diary/a.md", "now has text", null), false);
  assert.equal(probe.probeInsteadOfUpload(plugin, "diary/a.md", "", null), true, "subsequent empty note must re-probe");

  // Explicit clearConfirmedAbsent (called on delete / rename / remote modify)
  probe.markConfirmedAbsent("diary/b.md");
  probe.clearConfirmedAbsent("diary/b.md");
  assert.equal(probe.probeInsteadOfUpload(plugin, "diary/b.md", "", null), true, "cleared path must re-probe");
}

// ─── 问题 7：冲突笔记收到与本地内容一致的远端推送时自动解除冲突并删备份 ───────────────────────
{
  const removedBackups = [];
  let badgeUpdated = 0;
  let savedConflicts = null;
  const loader = makeLoader();
  const { receiveNoteSyncModify } = loader.load("src/lib/sync/operator_note.ts");
  const file = { path: "notes/c.md", stat: { mtime: 20, size: 4 } };
  const plugin = {
    settings: { syncEnabled: true, vault: "v1" },
    syncState: {
      conflictedPaths: new Set(["notes/c.md"]),
      newConflictedPathsThisRound: new Set(["notes/c.md"]),
      pendingNotePushPageIndex: new Map(),
      dropConflict(p, persist, refresh) {
        const had = this.conflictedPaths.delete(p);
        this.newConflictedPathsThisRound.delete(p);
        if (had) {
          persist(Array.from(this.conflictedPaths));
          refresh();
        }
        return had;
      },
    },
    pendingNoteModifies: new Map([["notes/c.md", "h_same"]]),
    pendingNoteDeleteAcks: new Set(),
    lastSyncMtime: new Map([["notes/c.md", 10]]),
    lockManager: { withLock: async (_k, fn) => fn() },
    addIgnoredFile: noop,
    removeIgnoredFile: noop,
    recordSyncCompleted: noop,
    noteSyncTasks: { failed: 0 },
    statusBarManager: { updateConflictBadge: () => badgeUpdated++ },
    fileHashManager: {
      getPathHash: () => "h_old",
      getValidHash: () => "h_same",
      setFileHash: noop,
    },
    localStorageManager: {
      savePending: noop,
      getMetadata: () => 0,
      setMetadata: noop,
      setConflictedPaths: (arr) => {
        savedConflicts = arr;
      },
    },
    app: {
      vault: {
        getFileByPath: () => file,
        read: async () => "same",
        modify: async () => undefined,
        adapter: {
          exists: async () => true,
          remove: async (p) => removedBackups.push(p),
        },
      },
    },
  };
  await receiveNoteSyncModify(
    { path: "notes/c.md", content: "same", contentHash: "h_same", mtime: 30, ctime: 1, lastTime: 30 },
    plugin,
  );
  await new Promise((r) => setImmediate(r));
  assert.equal(plugin.syncState.conflictedPaths.has("notes/c.md"), false);
  assert.deepEqual(savedConflicts, []);
  assert.ok(badgeUpdated >= 1);
  assert.equal(removedBackups.length, 2);
}

// ─── 问题 8：剪贴板导入仅变更 vault 时也置 wsSettingChange 并调用 onVaultReset ────────────
{
  const loader = makeLoader({
    react: { useState: (v) => [v, noop], useEffect: noop, useRef: (v) => ({ current: v }) },
    "src/lib/utils/helpers_image": { KofiImage: "", WXImage: "" },
    "src/lib/utils/helpers": { dump: noop },
    "../i18n/lang": { $: (k) => k, getLocale: () => "en" },
    "../lib/utils/redact_log": { copyRedactedDebugLog: noop },
    "../lib/utils/sync_diagnostics": { copySyncDiagnostics: noop },
    "../lib/utils/clipboard_config": undefined,
  });
  const { importRemoteConfigFromText } = loader.load("src/views/settings-view.tsx");
  let resetCalls = 0;
  const plugin = {
    settings: { api: "https://same.example.com", apiToken: "same-token", vault: "vault-a" },
    wsSettingChange: false,
    clipboardReadTip: "",
    syncRuntime: { onVaultReset: () => resetCalls++ },
    localStorageManager: { clearSyncTime: noop },
    saveAndReloadServices: async () => undefined,
    settingTab: { refresh: noop },
  };
  const sameVaultRes = await importRemoteConfigFromText(
    plugin,
    JSON.stringify({ api: "https://same.example.com", apiToken: "same-token", vault: "vault-a" }),
  );
  assert.equal(sameVaultRes.status, "success");
  assert.equal(plugin.wsSettingChange, false);
  assert.equal(resetCalls, 0);

  const newVaultRes = await importRemoteConfigFromText(
    plugin,
    JSON.stringify({ api: "https://same.example.com", apiToken: "same-token", vault: "vault-b" }),
  );
  assert.equal(newVaultRes.status, "success");
  assert.equal(plugin.wsSettingChange, true);
  assert.equal(resetCalls, 1);
  assert.equal(plugin.settings.vault, "vault-b");
}

// ─── 问题 9：mirrorSyncLog 保留 status === "error" 的 SyncSummary ────────────────────────
{
  const loader = makeLoader();
  const diag = loader.load("src/lib/utils/sync_diagnostics.ts");
  diag.mirrorSyncLog({
    action: "SyncSummary",
    status: "error",
    message: JSON.stringify({ syncType: "incremental", hasChanges: false, stalled: true }),
  });
  const text = diag.buildSyncDiagnosticsText({
    manifest: { version: "2.4.0" },
    app: { version: "1.8.0" },
  });
  assert.ok(text.includes('"status":"error"'), "diagnostics must include error-status SyncSummary");
  assert.ok(text.includes('"stalled":true'), "diagnostics must preserve stalled flag");
  assert.ok(text.includes("error SyncRoundSummary"), "diagnostics entry must use error level");
}

console.log("medium-low fixes tests passed");
