// 上传内容须与询问时报给服务端的哈希一致：不一致（文件中途被改，或报上去的缓存哈希已过期）时放弃上传并重新询问。
// The uploaded content must match the hash announced to the server: if it does not (the file changed in
// between, or the announced cached hash was stale), the upload is dropped and the file announced again.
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
  const f = { file, all, bytes, cache, base, setCalls, sent, frames, trashed, failHash: false, afterReadBinary: null };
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
      announcedUploadHashes: new Map(),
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
      getMetadata: () => 0, setMetadata: noop,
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
      removeCachedHash: (p) => { cache.delete(p); },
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

const checks = (f) => f.sent.filter(([action]) => action === "FileUploadCheck").map(([, data]) => data.contentHash);

(async () => {
  {
    // 内容与报上去的哈希一致：照常上传
    // Content matches the announced hash: uploaded as usual
    const f = fixture("same.bin", "hello");
    await files.fileModify(f.file, f.plugin);
    await flush();
    assert.deepEqual(checks(f), [hashOf("hello")], "announced the content hash");
    await upload(f);
    assert.equal(f.frames.length, 1, "uploaded");
    assert.deepEqual(checks(f), [hashOf("hello")], "not announced again");
    await ack(f);
    assert.equal(f.plugin.syncState.announcedUploadHashes.has("same.bin"), false, "Ack forgets the announced hash");
  }
  {
    // 询问之后、上传之前文件被改：不发这份内容，按新内容重新询问
    // The file changed after it was announced and before the upload: these bytes are not sent, and the
    // file is announced again with its new content
    const f = fixture("edited.bin", "v1");
    await files.fileModify(f.file, f.plugin);
    await flush();
    f.edit("v2-longer", 200);
    await upload(f);
    assert.equal(f.frames.length, 0, "bytes of another version are not uploaded under the announced hash");
    assert.deepEqual(checks(f), [hashOf("v1"), hashOf("v2-longer")], "announced again with the new content");
    assert.equal(f.plugin.totalChunksToUpload, 0, "dropped upload is taken out of the progress count");
    await upload(f, { sessionId: "t".repeat(36) });
    assert.equal(f.frames.length, 1, "the new announcement is uploaded");
  }
  {
    // 报上去的是过期的缓存哈希：丢弃缓存（保留同步基准），按实际内容重新询问
    // A stale cached hash was announced: the cache entry is dropped (the baseline is kept) and the file is
    // announced again with its real content
    const f = fixture("stale.bin", "real");
    f.cache.set("stale.bin", { hash: "stale", mtime: 100, size: 4 });
    f.base.set("stale.bin", "baseline");
    await files.fileModify(f.file, f.plugin);
    await flush();
    assert.deepEqual(checks(f), ["stale"], "the cached hash was announced");
    await upload(f);
    assert.equal(f.frames.length, 0, "not uploaded under the stale hash");
    assert.deepEqual(checks(f), ["stale", hashOf("real")], "announced again with the real hash, not the stale cache");
    assert.equal(f.base.get("stale.bin"), "baseline", "the sync baseline is kept");
  }
  {
    // 没有记录（例如服务端主动要求上传）：照常上传
    // Nothing announced (for example an upload the server asked for): uploaded as usual
    const f = fixture("unknown.bin", "data");
    await upload(f);
    assert.equal(f.frames.length, 1);
  }
  console.log("upload announced hash tests passed");
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
