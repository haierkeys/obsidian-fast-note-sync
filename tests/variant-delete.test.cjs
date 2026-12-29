// NFD/NFC 编码变体重复删除测试，使用内存 Vault 与可控定时器运行真实 receiveFileSyncDelete（无网络与真实库依赖）
// NFD/NFC duplicate delete tests, run against the real receiveFileSyncDelete with an in-memory vault and controllable timers (no network, no live vault).

const assert = require("node:assert/strict");
const { loadTsModule } = require("./helpers/load_ts.cjs");

const noop = () => {};

class TFile {
  constructor(filePath) {
    this.path = filePath;
    this.stat = { size: 0, ctime: 1, mtime: 100 };
  }
}

let fileInfo = async () => null;
let isLocked = false;
let nextTimerId = 1;
let fireLookupTimeoutImmediately = false;
const infoCalls = [];
const logs = [];
const activeTimers = new Map();
const clearedTimerIds = [];

const helpers = {
  dump: noop,
  dumpError: noop,
  isPathExcluded: () => false,
  hashContent: (p) => "ph:" + p,
  notifySyncFailureOnce: noop,
  vaultDelete: async (v, f) => v.delete(f),
};

const mod = {
  exports: loadTsModule("src/lib/sync/operator_file.ts", {
    fallbackEmpty: true,
    globals: {
      window: {
        setTimeout: (fn, delay) => {
          const id = nextTimerId++;
          activeTimers.set(id, { fn, delay });
          if (fireLookupTimeoutImmediately && delay === 5000) {
            queueMicrotask(() => {
              if (activeTimers.has(id)) {
                activeTimers.delete(id);
                fn();
              }
            });
          }
          return id;
        },
        clearTimeout: (id) => {
          clearedTimerIds.push(id);
          activeTimers.delete(id);
        },
      },
    },
    mocks: (id) => {
      if (id === "obsidian") {
        return {
          TFile,
          normalizePath: (p) => p.normalize("NFC"),
          Platform: { isMobile: false },
        };
      }
      if (id.includes("utils/helpers")) return helpers;
      if (id.includes("remote_path_guard")) return { blockAliasedRemoteMutation: () => false };
      if (id.includes("remote_delete_guard")) return { firstKeepWithoutBaseline: () => true, decideRemoteDeleteAction: async () => "delete" };
      if (id.includes("sync_log_manager")) {
        return {
          SyncLogManager: {
            getInstance: () => ({
              addLog: (...args) => logs.push(args),
              addOrUpdateLog: noop,
            }),
          },
        };
      }
      if (id.includes("http_api_service")) {
        return {
          HttpApiService: class {
            // Like the server: info also returns deleted files, unflagged; the list only holds live records
            // 与服务端一致：info 对已删除的文件也返回记录且不带标志，列表只含未删除的记录
            async getFileInfo(filePath) {
              const { isRecycle: _deleted, ...record } = (await fileInfo(filePath)) ?? {};
              return record;
            }
            async getFileList(_page, _pageSize, isRecycle, filePath, signal) {
              infoCalls.push({ path: filePath, signal, lockedDuringCall: isLocked });
              const record = await fileInfo(filePath, signal);
              const similar = { path: filePath + ".bak" };
              const list = record && Boolean(record.isRecycle) === isRecycle ? [similar, record] : [similar];
              return { list, pager: {page:1, totalRows:record?.partial ? 80 : list.length} };
            }
          },
        };
      }
      if (id.includes("file_cloud_preview")) return {};
      return undefined;
    },
  }),
};

const E = mod.exports;
const nfc = "資料/ガイド.pdf";
const nfd = nfc.normalize("NFD");

function resetGlobalState() {
  infoCalls.length = 0;
  logs.length = 0;
  activeTimers.clear();
  clearedTimerIds.length = 0;
  isLocked = false;
  fireLookupTimeoutImmediately = false;
}

function fixture(options = {}) {
  const { hasFile = true, hasPendingCommit = false, lastFileSyncTime = 100 } = options;
  const files = new Map();
  if (hasFile) {
    files.set(nfc, new TFile(nfc));
  }
  const deleted = [];
  const pendingStore = new Map();
  if (hasPendingCommit) {
    pendingStore.set(
      nfc,
      JSON.stringify({ size: 6 * 1024 * 1024, mtime: 100, ctime: 1, startedAt: 1 })
    );
  }
  const metadata = new Map([["lastFileSyncTime", lastFileSyncTime]]);
  const completedCalls = [];
  const removedHashes = [];
  const plugin = {
    settings: { syncEnabled: true, cloudPreviewEnabled: false, vault: "v" },
    lastSyncMtime: new Map([[nfc, 100]]),
    lastSyncPathDeleted: new Set(),
    pendingUploadHashes: new Map(),
    app: {
      fileManager: {
        trashFile: async (f) => {
          deleted.push(f.path);
          files.delete(f.path);
        },
      },
      vault: {
        getFileByPath: (p) => files.get(p),
        delete: async (f) => {
          deleted.push(f.path);
          files.delete(f.path);
        },
      },
    },
    lockManager: {
      withLock: async (_p, fn) => {
        isLocked = true;
        try {
          return await fn();
        } finally {
          isLocked = false;
        }
      },
    },
    addIgnoredFile: noop,
    removeIgnoredFile: noop,
    localStorageManager: {
      getMetadata: (k) => metadata.get(k) ?? 0,
      setMetadata: (k, v) => metadata.set(k, v),
      loadPending: (k) => (k === "pendingDownloadCommits" ? new Map(pendingStore) : new Map()),
      savePending: (k, map) => {
        if (k === "pendingDownloadCommits") {
          pendingStore.clear();
          for (const [ek, ev] of map.entries()) pendingStore.set(ek, ev);
        }
      },
      clearPending: (k) => {
        if (k === "pendingDownloadCommits") pendingStore.clear();
      },
    },
    fileHashManager: {
      removeFileHash: (p) => removedHashes.push(p),
      getPathHash: () => "synced",
      getValidHash: () => "synced",
    },
    recordSyncCompleted: (type, pageIndex) => completedCalls.push({ type, pageIndex }),
    fileSyncTasks: { failed: 0 },
  };
  return { plugin, deleted, pendingStore, metadata, completedCalls, removedHashes };
}

(async () => {
  assert.notEqual(nfc, nfd);

  // 1. 服务端存在有效 NFC 记录：NFD 删除在锁外查询，保留本地文件，记录跳过日志并推进游标
  // Canonical (NFC) record exists on server: lookup happens outside the lock, local file is kept, skip is logged, and lastFileSyncTime advances.
  resetGlobalState();
  fileInfo = async () => ({ path: nfc, isRecycle: false });
  let f = fixture({ hasFile: true, lastFileSyncTime: 100 });
  await E.receiveFileSyncDelete({ path: nfd, lastTime: 250, pageIndex: 3 }, f.plugin);
  assert.deepEqual(f.deleted, [], "kept: canonical record still exists");
  assert.equal(infoCalls.length, 1, "looked up once");
  assert.equal(infoCalls[0].path, nfc, "looked up the canonical path");
  assert.equal(infoCalls[0].lockedDuringCall, false, "lookup must run outside the path lock");
  assert.ok(infoCalls[0].signal instanceof AbortSignal, "passed AbortSignal to the lookup");
  assert.ok(logs.some((l) => l[1] === "FileDeleteVariantSkipped"), "logged the skip");
  assert.equal(f.metadata.get("lastFileSyncTime"), 250, "advanced lastFileSyncTime on skip");
  assert.deepEqual(f.completedCalls, [{ type: "file", pageIndex: 3 }], "accounted completion once");
  assert.equal(clearedTimerIds.length, 1, "cleared timeout timer after lookup");

  // 2. 本地同时存在文件与未完成下载标记（PR #315 联动）：NFD 删除跳过时二者均须保留
  // Local file + pending download commit marker (PR #315 interaction): both must be preserved when skipped.
  resetGlobalState();
  fileInfo = async () => ({ path: nfc, isRecycle: false });
  f = fixture({ hasFile: true, hasPendingCommit: true });
  await E.receiveFileSyncDelete({ path: nfd, lastTime: 300 }, f.plugin);
  assert.deepEqual(f.deleted, [], "kept local file");
  assert.equal(E.hasPendingDownloadCommit(f.plugin, nfc), true, "kept pending download commit marker");
  assert.equal(f.pendingStore.has(nfc), true, "persisted marker stayed intact");

  // 3. 本地无文件但存在未完成下载标记：服务端 NFC 仍存在时保留标记
  // No local file, only pending download commit marker: marker must stay intact when canonical record exists.
  resetGlobalState();
  fileInfo = async () => ({ path: nfc, isRecycle: false });
  f = fixture({ hasFile: false, hasPendingCommit: true });
  await E.receiveFileSyncDelete({ path: nfd, lastTime: 310 }, f.plugin);
  assert.equal(infoCalls.length, 1, "looked up because pending commit marker existed");
  assert.equal(E.hasPendingDownloadCommit(f.plugin, nfc), true, "kept pending marker without local file");
  assert.deepEqual(f.completedCalls, [{ type: "file", pageIndex: undefined }], "accounted completion once");

  // 4. 服务端返回回收站记录或缺少 path 的空对象：视为无效记录，照常删除并清除标记
  // Server returns recycle-bin record or empty object without path: treat as absent, delete and clear marker.
  for (const invalidInfo of [{ path: nfc, isRecycle: true }, {}]) {
    resetGlobalState();
    fileInfo = async () => invalidInfo;
    f = fixture({ hasFile: true, hasPendingCommit: true });
    await E.receiveFileSyncDelete({ path: nfd }, f.plugin);
    assert.deepEqual(f.deleted, [nfc], `deleted for invalid info: ${JSON.stringify(invalidInfo)}`);
    assert.equal(E.hasPendingDownloadCommit(f.plugin, nfc), false, "cleared pending marker on real delete");
  }

  // 5. 服务端查询抛错（如 404）：保留本地文件及标记
  // Lookup error (e.g. 404): keep the local copy and pending marker.
  resetGlobalState();
  fileInfo = async () => {
    throw new Error("not found");
  };
  f = fixture({ hasFile: true, hasPendingCommit: true });
  await E.receiveFileSyncDelete({ path: nfd }, f.plugin);
  assert.deepEqual(f.deleted, [], "failed lookup keeps the local copy");
  assert.equal(f.plugin.fileSyncTasks.failed, 1);
  assert.ok(logs.some(l => l[1] === "FileDeleteVariantCheckFailed" && l[3] === "error" && l[4] === nfc));
  assert.equal(E.hasPendingDownloadCommit(f.plugin, nfc), true, "keep pending marker on lookup error");

  resetGlobalState();
  fileInfo = async () => ({ path: nfc + ".other", partial:true });
  f = fixture({hasFile:true, lastFileSyncTime:100});
  await E.receiveFileSyncDelete({path:nfd, lastTime:200}, f.plugin);
  assert.deepEqual(f.deleted, [], "a partial list cannot prove absence");
  assert.equal(f.metadata.get("lastFileSyncTime"), 100);
  assert.equal(f.plugin.fileSyncTasks.failed, 1);

  // 6. 服务端返回 null：照常删除
  // Empty (null) answer: delete as before.
  resetGlobalState();
  fileInfo = async () => null;
  f = fixture({ hasFile: true });
  await E.receiveFileSyncDelete({ path: nfd }, f.plugin);
  assert.deepEqual(f.deleted, [nfc], "deleted: server returned null");

  // 7. 服务端查询挂起超时：触发 AbortSignal 取消并保留文件，清理定时器
  // Lookup hangs past timeout: AbortSignal fires, keeps the file, and clears timer.
  resetGlobalState();
  fireLookupTimeoutImmediately = true;
  let abortedSignal = null;
  fileInfo = async (_p, signal) => {
    abortedSignal = signal;
    return new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error("Network request timeout")));
    });
  };
  f = fixture({ hasFile: true });
  await E.receiveFileSyncDelete({ path: nfd }, f.plugin);
  assert.equal(abortedSignal?.aborted, true, "signal was aborted on timeout");
  assert.deepEqual(f.deleted, [], "kept after timeout");
  assert.equal(clearedTimerIds.length, 1, "clearTimeout called in finally");

  // 8. 正常 NFC 路径删除：不发起查询，直接删除并清除标记
  // Canonical (NFC) delete path: no lookup, delete and clear marker directly.
  resetGlobalState();
  fileInfo = async () => ({ path: nfc, isRecycle: false });
  f = fixture({ hasFile: true, hasPendingCommit: true });
  await E.receiveFileSyncDelete({ path: nfc }, f.plugin);
  assert.deepEqual(f.deleted, [nfc], "deleted canonical path");
  assert.equal(E.hasPendingDownloadCommit(f.plugin, nfc), false, "cleared pending marker");
  assert.equal(infoCalls.length, 0, "no lookup for canonical paths");

  // 9. 本地既无文件也无中断下载标记时收到 NFD 删除：不发起多余查询，正常计完成
  // NFD delete when neither local file nor pending marker exists: skip unnecessary lookup and record completion.
  resetGlobalState();
  fileInfo = async () => ({ path: nfc, isRecycle: false });
  f = fixture({ hasFile: false, hasPendingCommit: false });
  await E.receiveFileSyncDelete({ path: nfd, pageIndex: 7 }, f.plugin);
  assert.equal(infoCalls.length, 0, "no lookup when nothing exists locally");
  assert.deepEqual(f.deleted, [], "nothing to delete");
  assert.deepEqual(f.completedCalls, [{ type: "file", pageIndex: 7 }], "accounted completion once");

  assert.equal(f.plugin.fileSyncTasks.failed, 0);
  console.log("variant delete tests passed (10 cases)");
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
