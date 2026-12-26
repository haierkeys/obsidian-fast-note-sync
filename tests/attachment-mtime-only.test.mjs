// 附件只有 mtime 变了、内容与同步基准相同时，不再向服务端询问（服务端对此的回复不带路径，上传槽位会等到 Ack 超时）。
// An attachment whose content equals the sync baseline and whose mtime alone changed is not announced to the
// server again (the server's reply carries no path, so the upload slot would wait for the Ack timeout).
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

const checks = (f) => f.sent.filter(([action]) => action === "FileUploadCheck").length;

(async () => {
  {
    // 只改了 mtime：不询问服务端，记下新 stat 对应的哈希
    // Only the mtime changed: no check is sent, and the hash is recorded for the new stat
    const f = fixture("photo.jpg", "pixels");
    f.base.set("photo.jpg", hashOf("pixels"));
    f.cache.set("photo.jpg", { hash: hashOf("pixels"), mtime: 100, size: 6 });
    f.edit("pixels", 200);
    await files.fileModify(f.file, f.plugin, true);
    assert.equal(checks(f), 0, "no FileUploadCheck for unchanged content");
    assert.equal(f.valid(200, 6), hashOf("pixels"), "the hash is cached for the new stat");
    assert.equal(f.base.get("photo.jpg"), hashOf("pixels"), "the baseline is unchanged");
    assert.equal(f.plugin.pendingUploadHashes.has("photo.jpg"), false, "nothing waits for an Ack");
  }
  {
    // 内容变了：照常询问
    // The content changed: checked as usual
    const f = fixture("photo.jpg", "pixels");
    f.base.set("photo.jpg", hashOf("pixels"));
    f.edit("edited pixels", 200);
    await files.fileModify(f.file, f.plugin, true);
    assert.equal(checks(f), 1);
  }
  {
    // 强制询问（例如服务端已没有该文件）：内容与基准相同也照常询问
    // A forced check (for example when the server no longer has the file) is sent even with unchanged content
    const f = fixture("photo.jpg", "pixels");
    f.base.set("photo.jpg", hashOf("pixels"));
    f.edit("pixels", 200);
    await files.fileModify(f.file, f.plugin, false, true);
    assert.equal(checks(f), 1);
  }
  {
    // 没有同步基准（从未同步过）：照常询问
    // No sync baseline (never synced): checked as usual
    const f = fixture("new.jpg", "pixels");
    await files.fileModify(f.file, f.plugin, true);
    assert.equal(checks(f), 1);
  }
  console.log("attachment mtime-only change tests passed");
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
