import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

// #205 scan-path empty-note probe: a zero-byte note that was never synced has no trusted
// baseline; listing it straight away as a regular new note would either overwrite the server
// copy (if the server already has today's daily note) or report baseHashMissing and never
// download the existing server content. The scan must probe the server first with NoteRePush
// (mirroring the live edit path). Read-only / manual-only modes, non-empty notes and a
// deliberate clear (has baseline) keep the previous behavior.
//
// #205 扫描路径空白笔记探测：0 字节且从未同步的笔记没有可信基线，直接作为普通新笔记
// 进清单会覆盖服务端已有内容（若服务端已有当日日记），或以 baseHashMissing 上报导致
// 服务端的已有内容永远不会下载。扫描必须先与实时路径一致地用 NoteRePush 探测服务端；
// 只读 / 仅手动模式、非空笔记以及已有基线的有意清空保持原行为。
const root = path.resolve(import.meta.dirname, "..");
const noop = () => undefined;

class TFile {
  constructor(filePath, ext, size, mtime = 200) {
    this.path = filePath;
    this.extension = ext;
    this.stat = { mtime, ctime: mtime, size };
  }
}
class TFolder {}

const transpileAndRun = (relPath, customRequire) => {
  const absPath = path.join(root, relPath);
  const module = { exports: {} };
  const code = ts.transpileModule(fs.readFileSync(absPath, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  vm.runInNewContext(code, {
    module,
    exports: module.exports,
    console,
    Map,
    Set,
    Promise,
    Proxy,
    sleep: async () => {},
    window: { setTimeout: () => 1, clearTimeout: noop, setInterval: () => 1, clearInterval: noop },
    require: customRequire,
  });
  return module.exports;
};

const { SyncState } = transpileAndRun("src/lib/sync/sync_state.ts", () => ({}));

const probes = [];
const op = transpileAndRun("src/lib/sync/operator.ts", (id) => {
  if (id === "obsidian") return { normalizePath: (x) => x, TFile, TFolder, Platform: {} };
  if (id.includes("helpers")) {
    return {
      hashContent: (x) => `ph_${x}`,
      hashContentAsync: async (x) => `ch_${x}`,
      hashFileAsync: async (_app, p) => `fh_${p}`,
      dump: noop,
      dumpError: noop,
      isPathExcluded: () => false,
      isFolderSyncPathExcluded: () => false,
      configIsPathExcluded: () => false,
      getConfigSyncCustomDirs: () => [],
      generateUUID: () => "ctx-1",
      showSyncNotice: noop,
      isLargeBinarySyncRisk: () => false,
      describeBinarySyncLimit: () => "",
      formatFileSize: (n) => String(n),
      yieldToMain: async () => {},
      getPluginDir: () => ".obsidian/plugins/fast-note-sync",
    };
  }
  if (id.includes("sync_log_manager")) return { SyncLogManager: { getInstance: () => ({ addOrUpdateLog: noop, addLog: noop }) } };
  if (id.includes("i18n")) return { $: (k) => k };
  if (id === "./operator_file") {
    return {
      receiveFileUpload: noop,
      receiveFileSyncUpdate: noop,
      receiveFileSyncDelete: noop,
      receiveFileSyncMtime: noop,
      receiveFileSyncChunkDownload: noop,
      receiveFileSyncEnd: noop,
      checkAndUploadAttachments: async () => {},
      receiveFileSyncRename: noop,
      receiveFileRenameAck: noop,
      receiveFileUploadAck: noop,
      receiveFileDeleteAck: noop,
      isPluginUnloading: () => false,
      hasPendingDownloadCommit: () => false,
      recoverInterruptedDownloads: async () => {},
      resetDownloadCommitAttempts: noop,
    };
  }
  if (id === "./operator_config") {
    return {
      receiveConfigSyncModify: noop,
      receiveConfigUpload: noop,
      receiveConfigSyncMtime: noop,
      receiveConfigSyncDelete: noop,
      receiveConfigSyncEnd: noop,
      configAllPaths: async () => [],
      receiveConfigSyncClear: noop,
      receiveConfigModifyAck: noop,
      receiveConfigDeleteAck: noop,
    };
  }
  if (id === "./operator_folder") {
    return {
      receiveFolderSyncModify: noop,
      receiveFolderSyncDelete: noop,
      receiveFolderSyncRename: noop,
      receiveFolderSyncEnd: noop,
    };
  }
  if (id === "./operator_note") {
    return {
      receiveNoteSyncModify: noop,
      receiveNoteUpload: noop,
      receiveNoteSyncMtime: noop,
      receiveNoteSyncDelete: noop,
      receiveNoteSyncEnd: noop,
      receiveNoteSyncRename: noop,
      receiveNoteModifyAck: noop,
      receiveNoteRenameAck: noop,
      receiveNoteDeleteAck: noop,
      probeEmptyNoteInsteadOfUpload: (plugin, p, content, baseHash) => {
        probes.push({ path: p, content, baseHash });
        return true;
      },
    };
  }
  if (id === "../storage/file_cloud_preview") {
    return { FileCloudPreview: { isRestrictedType: () => false } };
  }
  if (id === "./websocket_action") {
    return new Proxy({}, { get: (_t, prop) => String(prop) });
  }
  if (id === "../../views/confirm-modal") {
    return { ConfirmModal: class { open() {} } };
  }
  if (id === "./sync_progress_tracker") return {};
  if (id === "../../main") return {};
  if (id === "../utils/types") return {};
  return {};
});

const tasks = () => ({ needUpload: 0, needModify: 0, needSyncMtime: 0, needDelete: 0, completed: 0, failed: 0 });

function mkPlugin(fileList, settingsOverride = {}, options = {}) {
  const meta = new Map([
    ["lastNoteSyncTime", 0],
    ["lastFileSyncTime", 0],
    ["lastFolderSyncTime", 0],
    ["lastConfigSyncTime", 0],
    ["isInitSync", true],
  ]);
  const sentActions = [];
  const baseHashes = options.baseHashes ?? {};
  const syncState = new SyncState();
  const plugin = {
    sentActions,
    syncState,
    settings: {
      syncEnabled: true,
      configSyncEnabled: false,
      isShowNotice: false,
      hashSyncLimitEnabled: false,
      hashSyncLimit: 50000,
      noteSyncLimit: 20,
      binarySyncLimitEnabled: true,
      attachmentSyncLimit: 50,
      vault: "v1",
      offlineDeleteSyncEnabled: false,
      readonlySyncEnabled: false,
      manualSyncEnabled: false,
      cloudPreviewEnabled: false,
      cloudPreviewTypeRestricted: false,
      ...settingsOverride,
    },
    isSyncing: false,
    isSyncRequesting: false,
    currentSyncType: "full",
    syncTypeCompleteCount: 0,
    expectedSyncCount: 3,
    totalFilesToDownload: 0,
    downloadedFilesCount: 0,
    totalChunksToDownload: 0,
    downloadedChunksCount: 0,
    totalChunksToUpload: 0,
    uploadedChunksCount: 0,
    noteSyncTasks: tasks(),
    fileSyncTasks: tasks(),
    folderSyncTasks: tasks(),
    configSyncTasks: tasks(),
    pendingFileRenames: [],
    pendingNoteRenames: new Map(),
    pendingDeleteNotePaths: new Set(),
    pendingDeleteFilePaths: new Set(),
    pendingDeleteFolderPaths: new Set(),
    pendingDeleteConfigPaths: new Set(),
    pendingNoteDeleteAcks: new Set(),
    pendingFileDeleteAcks: new Set(),
    pendingConfigDeleteAcks: new Set(),
    pendingNoteModifies: new Map(),
    pendingUploadHashes: new Map(),
    pendingConfigModifies: new Map(),
    scannedNoteHashes: new Map(),
    scannedFileHashes: new Map(),
    scannedConfigHashes: new Map(),
    syncPageStateMap: new Map(),
    menuManager: { ribbonIconStatus: true },
    statusBarManager: { updateConflictBadge: noop, update: noop, render: noop },
    concurrencyLimiter: { activeKeys: new Set(), queue: [] },
    resetSyncTasks: noop,
    updateStatusBar: noop,
    progressTracker: {
      reset: noop,
      recordHashProgress: noop,
      isTypeFullyDone: () => false,
      getOverallPct: () => 50,
      getDetailText: () => "",
      forceComplete: noop,
    },
    localStorageManager: {
      getMetadata: (k) => meta.get(k) ?? 0,
      setMetadata: (k, v) => meta.set(k, v),
      savePending: noop,
      clearPending: noop,
      getStorageConfigs: async () => [],
    },
    fileHashManager: {
      getPathHash: (p) => (p in baseHashes ? baseHashes[p] : null),
      getValidHash: () => null,
      isBaselineConfirmed: (p) => p in baseHashes,
      getAllPaths: () => [],
      bulkSetFromScanned: noop,
    },
    folderSnapshotManager: { getMtime: () => undefined, isReady: () => false, setFolderMtimes: noop, removeFolders: noop },
    websocket: {
      ws: { readyState: 1, bufferedAmount: 0 },
      isOpen: true,
      SendMessage: async (action, payload, _before, after) => {
        sentActions.push({ action, payload });
        after?.();
      },
    },
    app: {
      vault: {
        configDir: ".obsidian",
        adapter: {
          exists: async () => false,
          list: async () => ({ files: [], folders: [] }),
          remove: async () => {},
        },
        getAllLoadedFiles: () => fileList,
        read: async (f) => (f.stat.size === 0 ? "" : `content:${f.path}`),
      },
    },
  };
  return plugin;
}

const reportedNotePaths = (plugin) =>
  plugin.sentActions
    .filter((a) => a.action === "NoteSync")
    .flatMap((a) => (a.payload.notes || []).map((n) => n.path));

// 1. Zero-byte, never synced (no baseline): probe instead of listing. The empty local file
//    has no trusted baseline, so the scan must ask the server first.
{
  probes.length = 0;
  const p = mkPlugin([new TFile("diary/2026-11-18.md", "md", 0)]);
  await op.handleSync(p, false);
  assert.deepEqual(probes.map((x) => x.path), ["diary/2026-11-18.md"], "scan probes the empty unsynced note");
  assert.equal(probes[0].content, "", "probe reads the note as empty");
  assert.equal(probes[0].baseHash, null, "probe passes the missing baseline");
  assert.deepEqual(reportedNotePaths(p), [], "probed note is not listed");
}

// 2. Zero-byte WITH a baseline (deliberate clear): lists normally, no probe.
{
  probes.length = 0;
  const p = mkPlugin([new TFile("diary/cleared.md", "md", 0)], {}, { baseHashes: { "diary/cleared.md": "base-hash" } });
  await op.handleSync(p, false);
  assert.deepEqual(probes, [], "a cleared note with a baseline is never probed");
  assert.deepEqual(reportedNotePaths(p), ["diary/cleared.md"], "the deliberate clear is listed as before");
}

// 3. Read-only mode: unchanged, no probe.
{
  probes.length = 0;
  const p = mkPlugin([new TFile("diary/readonly.md", "md", 0)], { readonlySyncEnabled: true });
  await op.handleSync(p, false);
  assert.deepEqual(probes, [], "read-only mode never probes");
  assert.deepEqual(reportedNotePaths(p), ["diary/readonly.md"], "read-only mode lists the note as before");
}

// 4. Manual-only mode: unchanged, no probe.
{
  probes.length = 0;
  const p = mkPlugin([new TFile("diary/manual.md", "md", 0)], { manualSyncEnabled: true });
  await op.handleSync(p, false);
  assert.deepEqual(probes, [], "manual-only mode never probes");
  assert.deepEqual(reportedNotePaths(p), ["diary/manual.md"], "manual-only mode lists the note as before");
}

// 5. Non-empty note without baseline: lists normally, no probe.
{
  probes.length = 0;
  const p = mkPlugin([new TFile("diary/written.md", "md", 5)]);
  await op.handleSync(p, false);
  assert.deepEqual(probes, [], "non-empty notes are not probed");
  assert.deepEqual(reportedNotePaths(p), ["diary/written.md"], "non-empty note is listed");
}

// 6. Mixed scan: only the empty unsynced note is withheld.
{
  probes.length = 0;
  const p = mkPlugin([
    new TFile("diary/blank.md", "md", 0),
    new TFile("diary/filled.md", "md", 3),
  ]);
  await op.handleSync(p, false);
  assert.deepEqual(probes.map((x) => x.path), ["diary/blank.md"], "only the blank unsynced note is probed");
  assert.deepEqual(reportedNotePaths(p), ["diary/filled.md"], "other notes are still listed");
}

console.log("empty-note-scan-probe.test.mjs: all scenarios passed");
