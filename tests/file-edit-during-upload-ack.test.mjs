// 附件上传 Ack 校验：只有本地内容仍等于实际上传字节时才写哈希缓存，否则只推进同步基准。
// Attachment upload Ack verification: cache hash+mtime+size only when the local content still
// equals the uploaded bytes; otherwise only advance the confirmed sync baseline.
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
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
    if (id.startsWith("@noble/hashes/")) return require(id);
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

(async () => {
  for (const variant of ["match", "different bytes", "edited"]) {
    const f = fixture("retry.bin", "ab");
    const manifest = "2:" + createHash("sha256").update(variant === "different bytes" ? "ac" : "ab").digest("hex");
    const calls = [];
    f.plugin.fileHashManager.removeCachedHash = noop;
    f.plugin.syncOutbox = { edit: noop, wake: () => calls.push("retry"), retryManifest: () => manifest, ackEdit: (...args) => calls.push(args) };
    await upload(f);
    if (variant === "different bytes") {
      assert.deepEqual(calls, ["retry"]);
      assert.equal(f.frames.length, 0);
      continue;
    }
    if (variant === "edited") f.file.stat.mtime++;
    await ack(f);
    assert.equal(calls[0][2], variant === "match" ? manifest : undefined, variant);
  }
  {
    // 在途再编辑：上传 v1 分片后本地改成 v2，v1 的 Ack 到达时不能把 v1 哈希绑定到 v2 的 stat
    // Edited in flight: upload v1, edit locally to v2, then the v1 Ack must not pair v1 hash with v2 stat
    const f = fixture("inflight.bin", "hello");
    await upload(f);
    f.edit("hello world", 200);
    await ack(f);
    assert.equal(f.valid(200, 11), null, "v1 hash must not be bound to the v2 stat");
    assert.equal(f.valid(), null, "stale v2 stat must not report a valid cached hash");
    assert.equal(f.base.get("inflight.bin"), hashOf("hello"), "baseline records what the server confirmed (v1)");
    assert.deepEqual(f.setCalls.at(-1), ["inflight.bin", hashOf("hello"), 0, 0], "in-flight edit advances baseline only via (0,0) cache entry");
    assert.equal(f.plugin.pendingUploadHashes.has("inflight.bin"), false, "old pending upload hash is cleared");
  }
  {
    // 缺陷 B：readBinary 拿到的字节与之后 hashFileAsync 重读到的不一致时，登记哈希必须对应上传字节
    // Defect B: when readBinary bytes differ from a later hashFileAsync re-read, the recorded hash must be the uploaded bytes
    const f = fixture("defect-b.bin", "sent-bytes");
    const uploadedBytes = encode("sent-bytes");
    f.afterReadBinary = () => { f.edit("different-bytes", 200); };
    await upload(f);
    assert.equal(f.frames.length, 1);
    assert.deepEqual(Array.from(f.frames[0].slice(40)), Array.from(uploadedBytes), "chunk payload is the bytes read first");
    assert.equal(f.plugin.pendingUploadHashes.get("defect-b.bin"), rollingHash(uploadedBytes), "registered hash matches uploaded bytes");
    assert.equal(f.valid(200, 15), null, "cache must not be written before Ack");
    assert.equal(f.setCalls.length, 0, "runUpload must not pre-write the hash cache before Ack");
    await ack(f);
    assert.equal(f.base.get("defect-b.bin"), rollingHash(uploadedBytes), "baseline confirms the uploaded bytes, not the re-read content");
    assert.equal(f.valid(200, 15), null, "acked old bytes are not cached under the newer file stat");
    assert.deepEqual(f.setCalls.at(-1), ["defect-b.bin", rollingHash(uploadedBytes), 0, 0], "mismatch advances baseline only via (0,0) cache entry");
    assert.equal(f.plugin.pendingUploadHashes.has("defect-b.bin"), false);
  }
  {
    const f = fixture("normal.bin", "hello");
    await upload(f);
    assert.equal(f.setCalls.length, 0, "no cache write before Ack");
    await ack(f);
    assert.equal(f.valid(100, 5), hashOf("hello"), "unchanged content is cached with its own stat");
    assert.equal(f.base.get("normal.bin"), hashOf("hello"));
    assert.equal(f.setCalls.length, 1, "Ack writes the cache exactly once");
    assert.equal(f.plugin.pendingUploadHashes.has("normal.bin"), false);
  }
  {
    // 文件已删除：只推进基准，不写 hashMap
    // File deleted: baseline advances, hashMap stays untouched
    const f = fixture("gone.bin", "v1");
    await upload(f);
    f.all.delete("gone.bin");
    await ack(f);
    assert.equal(f.base.get("gone.bin"), hashOf("v1"), "baseline still records the confirmed upload");
    assert.deepEqual(f.setCalls.at(-1), ["gone.bin", hashOf("v1"), 0, 0], "deleted file gets no usable cache entry");
    assert.equal(f.valid(), null, "deleted file never reports a valid cached hash");
    assert.equal(f.plugin.pendingUploadHashes.has("gone.bin"), false);
  }
  {
    // 读取失败：只推进基准、不写 hashMap、不静默吞
    // Read failure: baseline advances, no hashMap entry, failure is logged
    const f = fixture("unreadable.bin", "v1");
    await upload(f);
    f.failHash = true;
    errors.length = 0;
    await ack(f);
    assert.equal(f.base.get("unreadable.bin"), hashOf("v1"), "baseline advances even when current content cannot be read");
    assert.deepEqual(f.setCalls.at(-1), ["unreadable.bin", hashOf("v1"), 0, 0], "read failure advances baseline only via (0,0) cache entry");
    assert.equal(f.valid(), null, "read failure must not leave a usable cache entry");
    assert.equal(f.plugin.pendingUploadHashes.get("unreadable.bin"), hashOf("v1"), "pending is kept on read failure so the next incremental scan cannot skip the path");
    assert.ok(errors.some((e) => e.includes("FileUploadAck")), "read failure is logged, not swallowed");
  }
  {
    // 同路径多次上传：快照按 FIFO 配对 Ack
    // Multiple uploads per path: snapshots pair with Acks in FIFO order
    const f = fixture("multi.bin", "v1");
    await upload(f, { sessionId: "1".repeat(36) });
    f.edit("v2data", 150);
    await upload(f, { sessionId: "2".repeat(36) });
    await ack(f);
    assert.equal(f.base.get("multi.bin"), hashOf("v1"), "first Ack confirms the first sent snapshot");
    assert.equal(f.valid(150, 6), null, "v1 Ack must not cache v2");
    assert.deepEqual(f.setCalls.at(-1), ["multi.bin", hashOf("v1"), 0, 0], "first Ack only advances the v1 baseline");
    await ack(f);
    assert.equal(f.base.get("multi.bin"), hashOf("v2data"));
    assert.equal(f.valid(150, 6), hashOf("v2data"));
    assert.equal(f.plugin.pendingUploadHashes.size, 0);
    assert.deepEqual(f.setCalls, [
      ["multi.bin", hashOf("v1"), 0, 0],
      ["multi.bin", hashOf("v2data"), 150, 6],
    ], "only the matching Ack writes a usable cache entry");
  }
  {
    // 本地删除清理本路径快照：删除后迟到的 Ack 不再写任何状态
    // Local deletion clears the path snapshot: a late Ack writes nothing
    const f = fixture("del.bin", "v1");
    await upload(f);
    await files.fileDelete(f.file, f.plugin);
    f.all.delete("del.bin");
    await ack(f);
    assert.equal(f.base.has("del.bin"), false);
    assert.equal(f.cache.has("del.bin"), false);
    assert.equal(f.plugin.pendingUploadHashes.has("del.bin"), false);
    assert.equal(f.setCalls.length, 0);
  }
  {
    // 远端覆盖：服务端推送新内容并写盘建立新基线后，迟到旧 Ack 不得把基线回退成旧上传内容
    // Remote overwrite: after the server push writes its version and establishes the new baseline,
    // a late old Ack must not roll the baseline back to the old upload
    const f = fixture("remote-update.bin", "v1");
    await upload(f);
    f.plugin.pendingUploadHashes.clear(); // FileSyncEnd cleared pending before the overwrite detail arrives
    const remoteBytes = encode("remote");
    const session = {
      commitGuard: files.testCaptureGuard(f.plugin, "remote-update.bin"),
      path: "remote-update.bin",
      contentHash: hashOf("remote"),
      ctime: 1, mtime: 500, lastTime: 1000,
      sessionId: "r".repeat(36), totalChunks: 1, size: remoteBytes.length, pageIndex: 0,
      chunks: new Map([[0, remoteBytes.buffer]]),
    };
    f.plugin.fileDownloadSessions.set(session.sessionId, session);
    await files.testCompleteDownload(session, f.plugin);
    assert.equal(f.base.get("remote-update.bin"), hashOf("remote"), "remote overwrite establishes its baseline");
    assert.equal(f.valid(500, remoteBytes.length), hashOf("remote"), "remote overwrite caches its content");
    const callsAfterCommit = f.setCalls.length;
    await ack(f);
    assert.equal(f.base.get("remote-update.bin"), hashOf("remote"), "late Ack must not roll back the remote baseline");
    assert.equal(f.valid(500, remoteBytes.length), hashOf("remote"), "late Ack must not drop the remote cache");
    assert.equal(f.setCalls.length, callsAfterCommit, "late Ack writes nothing after the remote overwrite");
  }
  {
    // 远端删除：删除落地后迟到旧 Ack 不得为已删路径重建基线
    // Remote delete: after the deletion lands, a late old Ack must not rebuild a baseline for the deleted path
    const f = fixture("remote-delete.bin", "v1");
    await upload(f);
    f.plugin.pendingUploadHashes.clear(); // SyncEnd dropped pending before the delete detail arrives
    f.base.set("remote-delete.bin", hashOf("v1"));
    f.cache.set("remote-delete.bin", { hash: hashOf("v1"), mtime: 100, size: 2 });
    await files.receiveFileSyncDelete({ path: "remote-delete.bin", pageIndex: 0 }, f.plugin);
    assert.equal(f.all.has("remote-delete.bin"), false, "remote delete trashes the synced file");
    assert.equal(f.base.has("remote-delete.bin"), false);
    await ack(f);
    assert.equal(f.base.has("remote-delete.bin"), false, "late Ack must not rebuild a baseline for the deleted path");
    assert.equal(f.cache.has("remote-delete.bin"), false);
    assert.equal(f.setCalls.length, 0, "late Ack writes nothing after the remote delete");
  }
  {
    // 远端改名：旧路径已被改走，迟到旧 Ack 不得为旧路径重建基线
    // Remote rename: the old path is gone; a late old Ack must not resurrect a baseline there
    const f = fixture("old.bin", "v1");
    await upload(f);
    f.plugin.pendingUploadHashes.clear();
    await files.receiveFileSyncRename({ oldPath: "old.bin", path: "moved.bin", contentHash: "server-hash", pageIndex: 0 }, f.plugin);
    assert.equal(f.all.has("old.bin"), false);
    assert.equal(f.base.has("old.bin"), false);
    await ackPath(f, "old.bin");
    assert.equal(f.base.has("old.bin"), false, "late Ack must not resurrect a baseline at the renamed-away path");
    assert.deepEqual(f.setCalls, [["moved.bin", "server-hash", 0, 0]], "only the landed rename writes a baseline");
  }
  {
    // 远端改名覆盖已存在的目标：目标路径的在途上传快照同样作废，迟到旧 Ack 不得回退远端基线
    // Remote rename over an existing target: the target's in-flight upload snapshot is dropped too,
    // so a late old Ack cannot roll back the remote baseline
    const f = fixture("old.bin", "old-content");
    const target = new TFile("new.bin", { size: 6, mtime: 100 });
    f.all.set("new.bin", target);
    f.bytes.set("new.bin", encode("target"));
    await uploadPath(f, "new.bin", { sessionId: "n".repeat(36) });
    f.plugin.pendingUploadHashes.clear();
    await files.receiveFileSyncRename({ oldPath: "old.bin", path: "new.bin", contentHash: "remote-hash", mtime: 500, ctime: 1, pageIndex: 0 }, f.plugin);
    assert.ok(f.trashed.includes("new.bin"), "existing target is trashed before the rename");
    assert.equal(f.base.get("new.bin"), "remote-hash");
    const callsAfterRename = f.setCalls.length;
    await ackPath(f, "new.bin");
    assert.equal(f.base.get("new.bin"), "remote-hash", "late Ack for the overwritten target must not roll back the remote baseline");
    assert.equal(f.setCalls.length, callsAfterRename, "late Ack for the overwritten target writes nothing");
  }
  {
    // 取消同步/卸载清理在途快照：即使断线清理回调尚未到来，迟到的 Ack 也不再写任何状态
    // Cancel/unload clears in-flight snapshots: even before the socket-close cleanup runs,
    // a late Ack writes nothing
    const f = fixture("cancel.bin", "v1");
    await upload(f);
    completion.cancelSync(f.plugin);
    assert.equal(f.plugin.pendingUploadHashes.size, 0, "cancelSync clears pending upload hashes");
    await ack(f);
    assert.equal(f.base.has("cancel.bin"), false, "late Ack after cancelSync writes nothing");
    assert.equal(f.cache.has("cancel.bin"), false);
    assert.equal(f.setCalls.length, 0, "late Ack after cancelSync writes no hash");

    // 叠加 onClose 的 invalidateFileDownloads 与重复 cancelSync：清理幂等、无副作用
    // Stacking the onClose invalidateFileDownloads and a repeated cancelSync is idempotent
    const g = fixture("cancel-stacked.bin", "v1");
    await upload(g);
    completion.cancelSync(g.plugin);
    files.invalidateFileDownloads(g.plugin);
    completion.cancelSync(g.plugin);
    await ack(g);
    assert.equal(g.base.has("cancel-stacked.bin"), false);
    assert.equal(g.setCalls.length, 0, "stacked cancel/close cleanup is idempotent and a late Ack writes nothing");
  }
  {
    // 快照 Map key 统一走 normalizePath：非规范分隔符记录的发送快照也能被规范路径清理/命中
    // Snapshot map keys use normalizePath: a snapshot recorded under a non-canonical spelling is
    // cleared and matched through the canonical path
    const f = fixture("dir/meta.bin", "v1");
    await uploadPath(f, "dir\\meta.bin", { sessionId: "b".repeat(36) });
    f.plugin.pendingUploadHashes.clear(); // SyncEnd cleared pending; only the sent snapshot remains
    await files.fileDelete(f.file, f.plugin);
    f.all.delete("dir/meta.bin");
    await ackPath(f, "dir\\meta.bin");
    assert.equal(f.base.has("dir/meta.bin"), false, "late Ack writes no baseline under the canonical path");
    assert.equal(f.base.has("dir\\meta.bin"), false, "late Ack writes no baseline under the raw spelling");
    assert.equal(f.setCalls.length, 0, "snapshot recorded under a non-canonical spelling is cleared by the canonical path");

    const g = fixture("dir/ok.bin", "v1");
    await uploadPath(g, "dir\\ok.bin", { sessionId: "c".repeat(36) });
    await ackPath(g, "dir/ok.bin");
    assert.equal(g.valid(100, 2), hashOf("v1"), "Ack with canonical spelling pairs with the snapshot recorded under the raw spelling");
    assert.equal(g.base.get("dir/ok.bin"), hashOf("v1"));
  }
  console.log("file edit during upload ack tests passed");
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
