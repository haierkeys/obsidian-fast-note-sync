// 同步轮次进行中不推进 lastFileSyncTime：本轮请求的下载可能还在排队，客户端在下载完成前被杀掉时，下一次增量同步必须重新收到它们。
// lastFileSyncTime is not advanced during a sync round: the round's downloads may still be queued, and a client
// killed before they finish must be offered them again by the next incremental sync.
import assert from "node:assert/strict";
import { createTsLoader } from "./helpers/load_ts.mjs";

const noop = () => {};
class TFile {
  constructor(p, stat) {
    this.path = p;
    this.stat = { ctime: 1, ...stat };
  }
}
const encode = (text) => new TextEncoder().encode(text);
// 与 helpers.computeRollingHash 一致的 JS 滚动哈希
// Same JS rolling hash as helpers.computeRollingHash
const rollingHash = (bytes) => {
  let h = 0;
  for (const b of bytes) {
    h = (h << 5) - h + b;
    h &= h;
  }
  return String(h);
};
const hashOf = (text) => rollingHash(encode(text));

let current = null;
const errors = [];
const helpers = {
  dump: noop,
  dumpError: (msg) => { errors.push(String(msg)); },
  isPathExcluded: () => false,
  isLargeBinarySyncRisk: () => false,
  describeBinarySyncLimit: () => "limit",
  getSafeCtime: (stat) => stat?.ctime ?? 1,
  hashContent: (text) => hashOf(text),
  hashContentAsync: async (text) => hashOf(text),
  checkAndNotifyCaseConflict: () => false,
  notifySyncFailureOnce: noop,
  logMemorySnapshot: noop,
  sleep: async () => {},
  showSyncNotice: noop,
  getPluginDir: () => ".plugin",
  vaultDelete: async (vault, file) => { await vault.delete?.(file); },
  hashArrayBuffer: async (buffer) => rollingHash(new Uint8Array(buffer)),
  hashFileAsync: async (_app, p) => {
    const f = current;
    if (!f) throw new Error("no fixture");
    if (f.failHash) throw new Error("hash read failed");
    const bytes = f.bytes.get(p);
    if (!bytes) throw new Error(`missing file ${p}`);
    return rollingHash(bytes);
  },
};

const loader = createTsLoader({
  fallbackEmpty: true,
  globals: {
    window: { setTimeout: () => 1, clearTimeout: noop, clearInterval: noop },
  },
  mocks: (id) => {
    if (id === "obsidian") {
      return {
        TFile,
        TFolder: class {},
        normalizePath: (p) => p.replace(/\\/g, "/").normalize("NFC"),
        Platform: { isMobile: false },
      };
    }
    if (id.includes("utils/helpers")) return helpers;
    if (id.includes("remote_path_guard")) return { blockAliasedRemoteMutation: () => false };
    if (id.includes("file_cloud_preview")) return { FileCloudPreview: { isRestrictedType: () => true } };
    if (id.includes("http_api_service")) return { HttpApiService: class {} };
    if (id.includes("sync_log_manager")) return { SyncLogManager: { getInstance: () => ({ addLog: noop, addOrUpdateLog: noop }) } };
    if (id.includes("i18n/lang")) return { $: (key) => key };
    return undefined;
  },
});
const files = loader.load("src/lib/sync/operator_file.ts", {
  appendSource: "\nexport { handleFileChunkDownloadComplete as testCompleteDownload, captureDownloadGuard as testCaptureGuard };\n",
});
const completion = loader.load("src/lib/sync/sync_completion.ts");

function fixture(name, initial) {
  const file = new TFile(name, { size: encode(initial).length, mtime: 100 });
  const all = new Map([[name, file]]);
  const bytes = new Map([[name, encode(initial)]]);
  const cache = new Map();
  const base = new Map();
  const setCalls = [];
  const sent = [];
  const frames = [];
  const trashed = [];
  const f = { file, all, bytes, cache, base, setCalls, sent, frames, trashed, failHash: false, afterReadBinary: null, meta: new Map([["lastFileSyncTime", 100]]) };
  f.edit = (text, mtime) => {
    bytes.set(file.path, encode(text));
    Object.assign(file.stat, { size: encode(text).length, mtime });
  };
  f.valid = (mtime = file.stat.mtime, size = file.stat.size) => {
    const c = cache.get(file.path);
    return c && c.mtime === mtime && c.size === size ? c.hash : null;
  };
  const plugin = {
    settings: {
      syncEnabled: true, readonlySyncEnabled: false, vault: "v",
      cloudPreviewEnabled: false, concurrencyControlEnabled: false,
    },
    app: {
      vault: {
        adapter: {},
        getFileByPath: (p) => all.get(p) ?? null,
        getName: () => "v",
        readBinary: async (x) => {
          const stored = bytes.get(x.path);
          if (!stored) throw new Error(`missing file ${x.path}`);
          const copy = new Uint8Array(stored);
          if (f.afterReadBinary) {
            const hook = f.afterReadBinary;
            f.afterReadBinary = null;
            hook();
          }
          return copy.buffer;
        },
        modifyBinary: async (x, data, options) => {
          bytes.set(x.path, new Uint8Array(data));
          Object.assign(x.stat, options ?? {}, { size: data.byteLength });
        },
        rename: async (x, to) => {
          const stored = bytes.get(x.path);
          bytes.delete(x.path);
          if (stored) bytes.set(to, stored);
          all.delete(x.path);
          x.path = to;
          all.set(to, x);
        },
      },
      fileManager: {
        trashFile: async (x) => {
          trashed.push(x.path);
          all.delete(x.path);
          bytes.delete(x.path);
        },
      },
      loadLocalStorage: () => undefined,
      saveLocalStorage: noop,
    },
    syncState: {
      activeSyncContext: "ctx", pendingFilePushPageIndex: new Map(), conflictedPaths: new Set(),
      pendingNotePushPageIndex: new Map(), pendingConfigPushPageIndex: new Map(),
      progressCheckIntervalId: null, currentSyncType: undefined,
    },
    pendingUploadHashes: new Map(),
    pendingFileDeleteAcks: new Set(),
    pendingFileRenames: [],
    pendingNoteModifies: new Map(),
    pendingNoteRenames: new Map(),
    pendingConfigModifies: new Map(),
    pendingNoteDeleteAcks: new Set(),
    pendingConfigDeleteAcks: new Set(),
    pendingDeleteNotePaths: new Set(),
    pendingDeleteFilePaths: new Set(),
    pendingDeleteFolderPaths: new Set(),
    pendingDeleteConfigPaths: new Set(),
    lastSyncMtime: new Map(),
    lastSyncPathDeleted: new Set(),
    lastSyncPathRenamed: new Set(),
    fileDownloadSessions: new Map(),
    fileSyncTasks: { failed: 0 },
    totalChunksToUpload: 0,
    uploadedChunksCount: 0,
    totalChunksToDownload: 0,
    downloadedChunksCount: 0,
    totalFilesToDownload: 0,
    downloadedFilesCount: 0,
    syncTypeCompleteCount: 0,
    syncPageStateMap: new Map(),
    isSyncing: false,
    resetSyncTasks: noop,
    progressTracker: { forceComplete: noop },
    updateStatusBar: noop,
    lockManager: { withLock: async (_p, fn) => fn() },
    localStorageManager: {
      savePending: noop, loadPending: () => new Map(), clearPending: noop,
      getMetadata: (k) => f.meta.get(k) ?? 0, setMetadata: (k, v) => f.meta.set(k, v),
    },
    fileHashManager: {
      getPathHash: (p) => base.get(p) ?? null,
      getValidHash: (p, mtime, size) => {
        const c = cache.get(p);
        return c && c.mtime === mtime && c.size === size ? c.hash : null;
      },
      setFileHash: (p, h, mtime = 0, size = 0) => {
        setCalls.push([p, h, mtime, size]);
        cache.set(p, { hash: h, mtime, size });
        base.set(p, h);
      },
      removeFileHash: (p) => { cache.delete(p); base.delete(p); },
      setFileHashes: noop,
      flush: noop,
    },
    concurrencyLimiter: { waitForSlot: async () => true, releaseSlot: noop, releaseFifoSlot: noop, clear: noop },
    websocket: {
      isOpen: true,
      ws: {},
      SendMessage: (action, data, _opts, cb) => { sent.push([action, data]); cb?.(); },
      SendBinary: async (frame, _prefix, before, after) => {
        if (before && before()) return "cancelled";
        frames.push(frame);
        after?.();
        return "sent";
      },
    },
    addIgnoredFile: noop,
    removeIgnoredFile: noop,
    isIgnoredFile: () => false,
    recordSyncCompleted: noop,
    saveSettings: async () => {},
  };
  f.plugin = plugin;
  current = f;
  return f;
}

const flush = async () => { for (let i = 0; i < 120; i++) await Promise.resolve(); };
async function uploadPath(f, path, { sessionId = "s".repeat(36), chunkSize = 1024, pageIndex = 0 } = {}) {
  const pathHash = `ph-${path}`;
  await files.receiveFileUpload({ path, pathHash, sessionId, chunkSize, pageIndex }, f.plugin);
  await flush();
}
async function upload(f, opts) {
  return uploadPath(f, f.file.path, opts);
}
async function ackPath(f, path, pathHash = `ph-${path}`) {
  await files.receiveFileUploadAck({ path, pathHash, lastTime: 123 }, f.plugin);
  await flush();
}
async function ack(f) {
  return ackPath(f, f.file.path);
}

const download = async (f, path, text, lastTime) => {
  const bytes = encode(text);
  const session = {
    commitGuard: files.testCaptureGuard(f.plugin, path),
    path, contentHash: hashOf(text), ctime: 1, mtime: 500, lastTime,
    sessionId: `d${lastTime}`.padEnd(36, "0"), totalChunks: 1, size: bytes.length, pageIndex: 0,
    chunks: new Map([[0, bytes.buffer]]),
  };
  f.plugin.fileDownloadSessions.set(session.sessionId, session);
  await files.testCompleteDownload(session, f.plugin);
};
const synced = (f) => f.meta.get("lastFileSyncTime");

(async () => {
  {
    // 轮次中：较晚的下载先完成、FileSyncEnd 也到了，lastFileSyncTime 仍不变；轮次结束才写入
    // During a round: a later download finishing first and FileSyncEnd arriving leave lastFileSyncTime alone;
    // it is written when the round has finished
    const f = fixture("a.bin", "old");
    f.plugin.syncState.activeSyncContext = "round-1";
    await download(f, "a.bin", "new", 900);
    assert.equal(f.bytes.has("a.bin"), true);
    assert.equal(synced(f), 100, "a download with a later time does not skip the ones still queued");
    await files.receiveFileSyncEnd({ lastTime: 1000 }, f.plugin);
    assert.equal(synced(f), 100, "FileSyncEnd arrives before the round's downloads have finished");
    files.applyDeferredFileSyncTime(f.plugin, "round-1");
    assert.equal(synced(f), 1000, "written once the round has finished");
  }
  {
    // 轮次被打断（取消、断线、被杀）：不写入，下一轮从原来的时间开始，重新收到未完成的文件
    // A round that is cut off (cancelled, disconnected, killed) writes nothing, so the next round starts from
    // the old time and the unfinished files are offered again
    const f = fixture("b.bin", "old");
    f.plugin.syncState.activeSyncContext = "round-1";
    await download(f, "b.bin", "new", 900);
    await files.receiveFileSyncEnd({ lastTime: 1000 }, f.plugin);
    f.plugin.syncState.activeSyncContext = "round-2";
    files.applyDeferredFileSyncTime(f.plugin, "round-2");
    assert.equal(synced(f), 100, "a different round does not apply the cut-off round's time");
  }
  {
    // 不在轮次中（实时推送）：照常立即推进
    // Outside a round (live pushes): advanced at once as before
    const f = fixture("c.bin", "old");
    f.plugin.syncState.activeSyncContext = null;
    await download(f, "c.bin", "new", 900);
    assert.equal(synced(f), 900);
    await files.receiveFileRenameAck({ lastTime: 950 }, f.plugin);
    assert.equal(synced(f), 950);
    await files.receiveFileSyncEnd({ lastTime: 1000 }, f.plugin);
    assert.equal(synced(f), 1000);
  }
  {
    // 重做的轮次再次下发已下载好的文件：不重复下载
    // A redone round offers a file that was already downloaded: it is not downloaded again
    const f = fixture("d.bin", "old");
    f.plugin.syncState.activeSyncContext = "round-1";
    await download(f, "d.bin", "new", 900);
    f.plugin.syncState.activeSyncContext = "round-2";
    const sentBefore = f.sent.length;
    await files.receiveFileSyncUpdate({ path: "d.bin", pathHash: "ph", contentHash: hashOf("new"), size: 3, mtime: 500, ctime: 1, lastTime: 900, pageIndex: 0 }, f.plugin);
    assert.equal(f.sent.slice(sentBefore).some(([action]) => action === "FileChunkDownload"), false, "no second download of the same version");
    await files.receiveFileSyncUpdate({ path: "d.bin", pathHash: "ph", contentHash: hashOf("newer"), size: 5, mtime: 600, ctime: 1, lastTime: 950, pageIndex: 0 }, f.plugin);
    assert.equal(f.sent.slice(sentBefore).some(([action]) => action === "FileChunkDownload"), true, "a different version is downloaded");
  }
  {
    const f = fixture("a.bin", "old");
    const released = [];
    f.plugin.concurrencyLimiter.releaseSlot = path => released.push(path);
    f.plugin.pendingFileRenames = [
      { oldPath: "a.bin", newPath: "a2.bin", contentHash: "a" },
      { oldPath: "b.bin", newPath: "b2.bin", contentHash: "b" },
    ];
    files.receiveFileRenameAck({ path: "b2.bin" }, f.plugin);
    files.receiveFileRenameAck({ path: "b2.bin" }, f.plugin);
    assert.equal(f.plugin.fileHashManager.getPathHash("b2.bin"), "b");
    assert.deepEqual(released, ["b2.bin"]);
    assert.equal(f.plugin.pendingFileRenames[0].newPath, "a2.bin");
  }
  console.log("file sync time round tests passed");
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
