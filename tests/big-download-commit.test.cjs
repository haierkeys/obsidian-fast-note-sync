// 大附件分片落盘、中断写盘恢复、移动端 mtime 保护与重命名标记联动测试（使用内存 Vault，无网络与真实库依赖）
// Large attachment commits, interrupted-write recovery, mobile mtime guards, and rename marker sync tests (in-memory vault, no network or live vault)

const assert = require("node:assert/strict");
const { loadTsModule } = require("./helpers/load_ts.cjs");

const noop = () => {};
const MiB = 1024 * 1024;

class TFile {
  constructor(filePath) {
    this.path = filePath;
    this.stat = { size: 0, ctime: 1, mtime: 100 };
    this.data = new Uint8Array(0);
  }
}

const Platform = { isMobile: false };
const logs = [];
const hashFileCalls = [];
const streamedCalls = [];

const helpers = {
  dump: noop,
  dumpError: noop,
  isLargeBinarySyncRisk: () => false,
  describeBinarySyncLimit: () => "",
  isPathExcluded: (p) => p.startsWith("excluded/"),
  checkAndNotifyCaseConflict: () => false,
  notifySyncFailureOnce: noop,
  hashArrayBuffer: async (buf) => "h" + buf.byteLength,
  hashFileAsync: async (app, filePath) => {
    hashFileCalls.push(filePath);
    return "h" + (app.vault.getFileByPath(filePath)?.data.byteLength ?? 0);
  },
  StreamingFileHash: class {
    constructor(size) { this.size = size; this.total = 0; }
    update(bytes) { this.total += bytes.byteLength; }
    digest() { streamedCalls.push(this.size); return "h" + this.total; }
  },
  hashContent: (p) => "ph:" + p,
  getPluginDir: () => ".plugin",
  logMemorySnapshot: noop,
  getSafeCtime: (stat) => stat.ctime,
  sleep: async () => {},
  vaultDelete: async (vault, file) => vault.trash(file),
};

const operatorFile = loadTsModule(
  "src/lib/sync/operator_file.ts",
  {
    fallbackEmpty: true,
    globals: {
      window: {
        setTimeout: () => 1,
        clearTimeout: noop,
      },
    },
    mocks: (id) => {
      if (id.startsWith("@noble/hashes/")) return require(id);
      if (id === "obsidian") {
        return {
          TFile,
          normalizePath: (p) => p.normalize("NFC"),
          Platform,
        };
      }
      if (id === "../utils/helpers" || id.endsWith("/utils/helpers")) return helpers;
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
      if (id.includes("file_cloud_preview")) return {};
      if (id.includes("http_api_service")) return {};
      if (id.includes("i18n/lang")) return { $: (k) => k };
      return undefined;
    },
  },
  { appendSource: "export { handleFileChunkDownloadComplete as testComplete };" },
);

// 生成带周期特征字节的测试缓冲区 / Generate a deterministic test buffer
const makeBytes = (size, seed) => {
  const buf = new Uint8Array(size);
  for (let i = 0; i < size; i += 4096) {
    buf[i] = ((i / 4096) + seed) & 255;
  }
  return buf;
};

const sameBytes = (a, b) =>
  a.byteLength === b.byteLength && a.every((v, i) => v === b[i]);

const makeThreeChunks = () => [
  makeBytes(2 * MiB + 7, 1),
  makeBytes(2 * MiB, 2),
  makeBytes(2 * MiB - 3, 3),
];

const concatChunks = (chunks) => {
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
};

// 构建内存 Vault 与插件测试夹具 / Build an in-memory vault and plugin fixture
function createFixture({ withAppend = true, existing = null, readonly = false } = {}) {
  const files = new Map();
  const tempFiles = new Map();
  const writes = [];
  const cachedHashes = [];
  const removedHashes = [];
  const metadata = new Map();
  const store = new Map();
  const sent = [];

  const putFile = (filePath, data, statOverrides = {}) => {
    const file = new TFile(filePath);
    file.data = data;
    file.stat.size = data.byteLength;
    Object.assign(file.stat, statOverrides);
    files.set(filePath, file);
    return file;
  };

  if (existing) {
    putFile("rec.m4a", existing);
  }

  const vault = {
    getFileByPath: (filePath) => files.get(filePath),
    getFolderByPath: () => ({}),
    createFolder: async () => {},
    readBinary: async (file) => file.data.slice().buffer,
    modifyBinary: async (file, buf, options) => {
      file.data = new Uint8Array(buf).slice();
      file.stat.size = file.data.byteLength;
      Object.assign(file.stat, options || {});
      writes.push({ kind: "modify", size: buf.byteLength, options });
    },
    createBinary: async (filePath, buf, options) => {
      putFile(filePath, new Uint8Array(buf).slice(), options || {});
      writes.push({ kind: "create", size: buf.byteLength, options });
    },
    rename: async (file, newPath) => {
      files.delete(file.path);
      file.path = newPath;
      files.set(newPath, file);
    },
    trash: async (file) => {
      files.delete(file.path);
    },
    adapter: {
      exists: async (p) => tempFiles.has(p) || files.has(p),
      readBinary: async (p) => tempFiles.get(p).slice().buffer,
      mkdir: async () => {},
      rmdir: async () => {},
      stat: async (p) => {
        if (tempFiles.has(p)) {
          return { type: "file", size: tempFiles.get(p).byteLength };
        }
        if (files.has(p)) {
          const file = files.get(p);
          return {
            type: "file",
            size: file.data.byteLength,
            mtime: file.stat.mtime,
          };
        }
        return null;
      },
    },
  };

  if (withAppend) {
    vault.appendBinary = async (file, buf, options) => {
      if (
        vault.failAppendAt !== undefined &&
        writes.filter((w) => w.kind === "append").length === vault.failAppendAt
      ) {
        throw new Error("killed");
      }
      const next = new Uint8Array(file.data.byteLength + buf.byteLength);
      next.set(file.data);
      next.set(new Uint8Array(buf), file.data.byteLength);
      file.data = next;
      file.stat.size = next.byteLength;
      Object.assign(file.stat, options || {});
      writes.push({ kind: "append", size: buf.byteLength, options });
    };
  }

  const plugin = {
    settings: {
      syncEnabled: true,
      readonlySyncEnabled: readonly,
      cloudPreviewEnabled: false,
      vault: "v",
    },
    syncState: {
      // 中断恢复仅在同步轮次结束后（activeSyncContext 已清空）运行
      // Interrupted recovery runs between sync rounds when activeSyncContext is cleared
      activeSyncContext: null,
      pendingFilePushPageIndex: new Map(),
    },
    pendingUploadHashes: new Map(),
    pendingDeleteFilePaths: new Set(),
    pendingFileDeleteAcks: new Map(),
    pendingFileRenames: [],
    fileDownloadSessions: new Map(),
    lastSyncMtime: new Map(),
    lastSyncPathDeleted: new Set(),
    lastSyncPathRenamed: new Set(),
    downloadedFilesCount: 0,
    totalFilesToDownload: 0,
    app: { vault, fileManager: { trashFile: async (file) => { files.delete(file.path); } } },
    lockManager: {
      withLock: async (_path, fn) => fn(),
    },
    addIgnoredFile: noop,
    removeIgnoredFile: noop,
    isIgnoredFile: () => false,
    localStorageManager: {
      getMetadata: (key) => metadata.get(key) || 0,
      setMetadata: (key, value) => metadata.set(key, value),
      loadPending: (key) => new Map(store.get(key) || []),
      savePending: (key, map) => store.set(key, [...map]),
      clearPending: (key) => store.delete(key),
    },
    fileHashManager: {
      setFileHash: (...args) => cachedHashes.push(args),
      getPathHash: () => "synced",
      getValidHash: () => "synced",
      removeFileHash: (p) => removedHashes.push(p),
    },
    concurrencyLimiter: {
      releaseSlot: noop,
      releaseFifoSlot: noop,
      waitForSlot: async () => true,
    },
    recordSyncCompleted: noop,
    progressTracker: { recordDownloadComplete: noop },
    fileSyncTasks: { failed: 0 },
    websocket: {
      SendMessage: (action, data) => sent.push([action, data]),
    },
  };

  const createSession = async (chunks, { memory = false, filePath = "rec.m4a" } = {}) => {
    const size = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
    const session = {
      path: filePath,
      sessionId: "s1",
      contentHash: "h" + size,
      ctime: 1,
      mtime: 5000,
      lastTime: 1000,
      size,
      totalChunks: chunks.length,
      pageIndex: 1,
    };
    if (memory) {
      session.chunks = new Map(chunks.map((chunk, i) => [i, chunk.buffer]));
    } else {
      session.tempDir = ".plugin/temp-chunks/s1";
      session.downloadedChunks = new Set(chunks.map((_, i) => i));
      chunks.forEach((chunk, i) => {
        tempFiles.set(`${session.tempDir}/${i}.bin`, chunk);
      });
    }
    plugin.fileDownloadSessions.set("s1", session);
    return session;
  };

  return {
    plugin,
    files,
    writes,
    cachedHashes,
    removedHashes,
    store,
    sent,
    vault,
    putFile,
    createSession,
  };
}

const getPersistedMarker = (store, filePath) => {
  const entries = store.get("pendingDownloadCommits") || [];
  const found = entries.find(([key]) => key === filePath);
  return found ? JSON.parse(found[1]) : null;
};

(async () => {
  // 按分组执行测试并以「英文 / 中文」格式输出结果
  // Run each test group and report results in "English / Chinese" format
  let passedGroups = 0;
  const runGroup = async (index, enTitle, zhTitle, fn) => {
    try {
      await fn();
      passedGroups += 1;
      console.log(`PASS  [${index}] ${enTitle} / ${zhTitle}`);
    } catch (err) {
      console.error(`FAIL  [${index}] ${enTitle} / ${zhTitle}`);
      throw err;
    }
  };

  // 1. 大文件覆盖已有文件时逐片追加写入，不整份写盘
  // Large download over an existing file is appended chunk by chunk; no whole-file write.
  await runGroup(
    1,
    "Large download over an existing file is appended chunk by chunk; no whole-file write",
    "大文件覆盖已有文件时逐片追加写入，不整份写盘",
    async () => {
    const chunks = makeThreeChunks();
    const fx = createFixture({ existing: makeBytes(3 * MiB, 9) });
    const session = await fx.createSession(chunks);

    await operatorFile.testComplete(session, fx.plugin);

    const file = fx.files.get("rec.m4a");
    assert.ok(sameBytes(file.data, concatChunks(chunks)), "content must equal the downloaded chunks");
    assert.deepEqual(
      fx.writes.map((w) => [w.kind, w.size]),
      [
        ["modify", chunks[0].byteLength],
        ["append", chunks[1].byteLength],
        ["append", chunks[2].byteLength],
      ],
      "one chunk per write",
    );
    assert.equal(
      JSON.stringify(fx.writes.at(-1).options),
      JSON.stringify({ ctime: 1, mtime: 5000 }),
      "times set on the last append",
    );
    assert.equal(fx.plugin.fileSyncTasks.failed, 0);
    assert.equal(fx.cachedHashes.length, 1, "hash recorded");
    assert.equal(operatorFile.hasPendingDownloadCommit(fx.plugin, "rec.m4a"), false, "marker cleared after a complete write");
    assert.equal(fx.store.has("pendingDownloadCommits"), false, "persisted marker cleared");
  });

  // 2. 新建大文件：先以第一片 createBinary，再逐片 appendBinary
  // New file: created from the first chunk, then appended.
  await runGroup(
    2,
    "New file: created from the first chunk, then appended",
    "新建大文件：先以第一片 createBinary，再逐片 appendBinary",
    async () => {
    const chunks = makeThreeChunks();
    const fx = createFixture();
    const session = await fx.createSession(chunks);

    await operatorFile.testComplete(session, fx.plugin);

    assert.deepEqual(fx.writes.map((w) => w.kind), ["create", "append", "append"]);
    assert.ok(sameBytes(fx.files.get("rec.m4a").data, concatChunks(chunks)));
  });

  // 3. 写盘中途被打断：保留标记、不上报上传，并在同步结束后自动重新下载
  // Write interrupted mid-way: marker stays, file is not uploaded, and recovery requests re-download.
  await runGroup(
    3,
    "Write interrupted mid-way: marker stays, file is not uploaded, and recovery requests re-download",
    "写盘中途被打断：保留标记、不上报上传，并在同步结束后自动重新下载",
    async () => {
    const chunks = makeThreeChunks();
    const fx = createFixture({ existing: makeBytes(3 * MiB, 9) });
    fx.vault.failAppendAt = 1;
    const session = await fx.createSession(chunks);

    await operatorFile.testComplete(session, fx.plugin);

    assert.equal(fx.plugin.fileSyncTasks.failed, 1, "failure counted");
    assert.equal(fx.cachedHashes.length, 0, "hash not advanced");
    assert.equal(operatorFile.hasPendingDownloadCommit(fx.plugin, "rec.m4a"), true, "marker kept for the truncated file");
    assert.equal(fx.store.get("pendingDownloadCommits")?.length, 1, "marker persisted");

    await operatorFile.fileModify(fx.files.get("rec.m4a"), fx.plugin, false, true);
    assert.equal(fx.sent.filter((x) => x[0] === "FileUploadCheck").length, 0, "truncated file must not be uploaded");

    const requested = await operatorFile.recoverInterruptedDownloads(fx.plugin);
    assert.equal(requested, 1);
    const req = fx.sent.find((x) => x[0] === "FileChunkDownload");
    assert.ok(req, "re-download requested");
    assert.equal(req[1].path, "rec.m4a");
    assert.ok(fx.plugin.fileDownloadSessions.has("temp_rec.m4a"), "pending download session created");
    assert.equal(getPersistedMarker(fx.store, "rec.m4a").attempts, 1, "attempt counted");
  });

  // 4. 重启后从存储恢复的标记继续保护路径；后续完整下载后清除
  // Marker restored after a restart (from storage) keeps protecting the path.
  await runGroup(
    4,
    "Marker restored after a restart (from storage) keeps protecting the path",
    "重启后从存储恢复的标记继续保护路径；后续完整下载后清除",
    async () => {
    const fx = createFixture({ existing: makeBytes(1000, 1) });
    fx.store.set("pendingDownloadCommits", [
      [
        "rec.m4a",
        JSON.stringify({
          size: 6 * MiB,
          mtime: 5000,
          ctime: 1,
          contentHash: "h" + 6 * MiB,
          startedAt: 1,
        }),
      ],
    ]);

    assert.equal(operatorFile.hasPendingDownloadCommit(fx.plugin, "rec.m4a"), true, "marker loaded from storage");
    await operatorFile.fileModify(fx.files.get("rec.m4a"), fx.plugin, false, true);
    assert.equal(fx.sent.length, 0);

    const chunks = makeThreeChunks();
    const session = await fx.createSession(chunks);
    await operatorFile.testComplete(session, fx.plugin);
    assert.equal(operatorFile.hasPendingDownloadCommit(fx.plugin, "rec.m4a"), false);
  });

  // 5. 崩溃前实际已写完：恢复流程仅补记哈希缓存，不重复下载
  // Write actually finished before the crash: recovery only records the cache, no download.
  await runGroup(
    5,
    "Write actually finished before the crash: recovery only records the cache, no download",
    "崩溃前实际已写完：恢复流程仅补记哈希缓存，不重复下载",
    async () => {
    const full = concatChunks(makeThreeChunks());
    const fx = createFixture({ existing: full });
    fx.store.set("pendingDownloadCommits", [
      [
        "rec.m4a",
        JSON.stringify({
          size: full.byteLength,
          mtime: 5000,
          ctime: 1,
          contentHash: "h" + full.byteLength,
          startedAt: 1,
        }),
      ],
    ]);

    const requested = await operatorFile.recoverInterruptedDownloads(fx.plugin);
    assert.equal(requested, 0);
    assert.equal(fx.sent.length, 0);
    assert.equal(fx.cachedHashes.length, 1);
    assert.equal(operatorFile.hasPendingDownloadCommit(fx.plugin, "rec.m4a"), false);
  });

  // 6. 连续失败 3 次后停止重试并记 error 日志，同时保留标记继续保护文件
  // Recovery gives up after three tries but keeps protecting the file.
  await runGroup(
    6,
    "Recovery gives up after three tries but keeps protecting the file",
    "连续失败 3 次后停止重试并记 error 日志，同时保留标记继续保护文件",
    async () => {
    const fx = createFixture({ existing: makeBytes(1000, 1) });
    fx.store.set("pendingDownloadCommits", [
      [
        "rec.m4a",
        JSON.stringify({
          size: 6 * MiB,
          mtime: 5000,
          ctime: 1,
          startedAt: 1,
          attempts: 3,
        }),
      ],
    ]);

    const requested = await operatorFile.recoverInterruptedDownloads(fx.plugin);
    assert.equal(requested, 0);
    assert.equal(fx.sent.length, 0);
    assert.equal(operatorFile.hasPendingDownloadCommit(fx.plugin, "rec.m4a"), true);
    assert.ok(logs.some((entry) => entry[1] === "FileDownloadRecover" && entry[3] === "error"));
  });

  // 7. 服务端删除该路径时清除标记
  // Server deletes the path: marker dropped.
  await runGroup(
    7,
    "Server deletes the path: marker dropped",
    "服务端删除该路径时清除标记",
    async () => {
    const fx = createFixture({ existing: makeBytes(1000, 1) });
    fx.store.set("pendingDownloadCommits", [
      [
        "rec.m4a",
        JSON.stringify({
          size: 6 * MiB,
          mtime: 5000,
          ctime: 1,
          startedAt: 1,
        }),
      ],
    ]);

    await operatorFile.receiveFileSyncDelete({ path: "rec.m4a" }, fx.plugin);
    assert.equal(operatorFile.hasPendingDownloadCommit(fx.plugin, "rec.m4a"), false);
    assert.equal(fx.files.has("rec.m4a"), false);
  });

  // 8. 不支持 appendBinary 的旧版 Obsidian 降级为整份写入
  // Obsidian without appendBinary: one whole write, as before.
  await runGroup(
    8,
    "Obsidian without appendBinary: one whole write, as before",
    "不支持 appendBinary 的旧版 Obsidian 降级为整份写入",
    async () => {
    const chunks = makeThreeChunks();
    const fx = createFixture({ withAppend: false, existing: makeBytes(10, 1) });
    const session = await fx.createSession(chunks);

    await operatorFile.testComplete(session, fx.plugin);

    assert.deepEqual(
      fx.writes.map((w) => [w.kind, w.size]),
      [["modify", concatChunks(chunks).byteLength]],
    );
    assert.ok(sameBytes(fx.files.get("rec.m4a").data, concatChunks(chunks)));
  });

  // 9. 小文件（< 5 MiB）保持整份单次写入
  // Small download (< 5 MiB) keeps the single write.
  await runGroup(
    9,
    "Small download (< 5 MiB) keeps the single write",
    "小文件（< 5 MiB）保持整份单次写入",
    async () => {
    const chunks = [makeBytes(MiB, 1), makeBytes(MiB, 2)];
    const fx = createFixture();
    const session = await fx.createSession(chunks, { memory: true });

    await operatorFile.testComplete(session, fx.plugin);

    assert.deepEqual(fx.writes.map((w) => w.kind), ["create"]);
  });

  // 10. 分片缺失时不触碰目标原文件，也不留下保护标记
  // A missing chunk never touches the existing file.
  await runGroup(
    10,
    "A missing chunk never touches the existing file",
    "分片缺失时不触碰目标原文件，也不留下保护标记",
    async () => {
    const chunks = makeThreeChunks();
    const oldData = makeBytes(3 * MiB, 9);
    const fx = createFixture({ existing: oldData });
    const session = await fx.createSession(chunks);
    session.downloadedChunks.delete(1);

    const missingChunkPath = `${session.tempDir}/1.bin`;
    const origStat = fx.vault.adapter.stat;
    fx.vault.adapter.stat = async (p) =>
      p === missingChunkPath ? null : origStat(p);

    await operatorFile.testComplete(session, fx.plugin);

    assert.equal(fx.writes.length, 0, "no write");
    assert.ok(sameBytes(fx.files.get("rec.m4a").data, oldData));
    assert.equal(fx.plugin.fileSyncTasks.failed, 1);
    assert.equal(operatorFile.hasPendingDownloadCommit(fx.plugin, "rec.m4a"), false, "no marker when nothing was written");
  });

  // 11. 移动端 mtime 更新跳过大文件重写；小文件与桌面端保持不变
  // Mobile mtime update: large file is not rewritten; small file and desktop still are.
  await runGroup(
    11,
    "Mobile mtime update: large file is not rewritten; small file and desktop still are",
    "移动端 mtime 更新跳过大文件重写；小文件与桌面端保持不变",
    async () => {
    Platform.isMobile = true;

    const mobileLarge = createFixture({ existing: makeBytes(6 * MiB, 1) });
    await operatorFile.receiveFileSyncMtime(
      { path: "rec.m4a", mtime: 7000, ctime: 1, lastTime: 10 },
      mobileLarge.plugin,
    );
    assert.equal(mobileLarge.writes.length, 0, "large file not rewritten on mobile");
    assert.equal(mobileLarge.plugin.lastSyncMtime.get("rec.m4a"), 7000);

    const mobileSmall = createFixture({ existing: makeBytes(1000, 1) });
    await operatorFile.receiveFileSyncMtime(
      { path: "rec.m4a", mtime: 7000, ctime: 1, lastTime: 10 },
      mobileSmall.plugin,
    );
    assert.deepEqual(mobileSmall.writes.map((w) => w.kind), ["modify"], "small file still rewritten");

    Platform.isMobile = false;

    const desktopLarge = createFixture({ existing: makeBytes(6 * MiB, 1) });
    await operatorFile.receiveFileSyncMtime(
      { path: "rec.m4a", mtime: 7000, ctime: 1, lastTime: 10 },
      desktopLarge.plugin,
    );
    assert.deepEqual(desktopLarge.writes.map((w) => w.kind), ["modify"], "desktop behaviour unchanged");
  });

  // 12. 恢复重试计数满 1 天冷却期后自动过期重试，同时全程保留保护标记
  // Recovery attempt counter expires after the 1-day cooldown while keeping the marker protected.
  await runGroup(
    12,
    "Recovery attempt counter expires after the 1-day cooldown while keeping the marker protected",
    "恢复重试计数满 1 天冷却期后自动过期重试，同时全程保留保护标记",
    async () => {
    const now = Date.now();

    const inCooldown = createFixture({ existing: makeBytes(1000, 1) });
    inCooldown.store.set("pendingDownloadCommits", [
      [
        "rec.m4a",
        JSON.stringify({
          size: 6 * MiB,
          mtime: 5000,
          ctime: 1,
          startedAt: 1,
          attempts: 4,
          lastAttemptAt: now - 1000,
        }),
      ],
    ]);
    assert.equal(await operatorFile.recoverInterruptedDownloads(inCooldown.plugin), 0, "still in cooldown");
    assert.equal(inCooldown.sent.length, 0);

    const expired = createFixture({ existing: makeBytes(1000, 1) });
    expired.store.set("pendingDownloadCommits", [
      [
        "rec.m4a",
        JSON.stringify({
          size: 6 * MiB,
          mtime: 5000,
          ctime: 1,
          startedAt: 1,
          attempts: 4,
          lastAttemptAt: now - operatorFile.DOWNLOAD_RECOVERY_COOLDOWN_MS - 1000,
        }),
      ],
    ]);
    assert.equal(await operatorFile.recoverInterruptedDownloads(expired.plugin), 1, "retried after 1-day cooldown");
    assert.equal(operatorFile.hasPendingDownloadCommit(expired.plugin, "rec.m4a"), true, "marker kept during recovery");

    const saved = getPersistedMarker(expired.store, "rec.m4a");
    assert.equal(saved.attempts, 1, "attempt counter reset to 1");
    assert.ok(saved.lastAttemptAt >= now, "lastAttemptAt refreshed");
  });

  // 13. resetDownloadCommitAttempts 立即清零尝试计数与冷却时间，但保留标记
  // resetDownloadCommitAttempts resets attempts/cooldown immediately while keeping the marker.
  await runGroup(
    13,
    "resetDownloadCommitAttempts resets attempts/cooldown immediately while keeping the marker",
    "resetDownloadCommitAttempts 立即清零尝试计数与冷却时间，但保留标记",
    async () => {
    const fx = createFixture({ existing: makeBytes(1000, 1) });
    fx.store.set("pendingDownloadCommits", [
      [
        "rec.m4a",
        JSON.stringify({
          size: 6 * MiB,
          mtime: 5000,
          ctime: 1,
          startedAt: 1,
          attempts: 4,
          lastAttemptAt: Date.now(),
        }),
      ],
    ]);

    operatorFile.resetDownloadCommitAttempts(fx.plugin);
    assert.equal(operatorFile.hasPendingDownloadCommit(fx.plugin, "rec.m4a"), true, "marker preserved");

    const reset = getPersistedMarker(fx.store, "rec.m4a");
    assert.equal(reset.attempts, undefined, "attempts cleared");
    assert.equal(reset.lastAttemptAt, undefined, "lastAttemptAt cleared");
    assert.equal(await operatorFile.recoverInterruptedDownloads(fx.plugin), 1, "immediate recovery allowed");
  });

  // 14. clearAllDownloadCommits 同步清空内存 WeakMap 与持久化存储
  // clearAllDownloadCommits clears both memory cache and persisted storage.
  await runGroup(
    14,
    "clearAllDownloadCommits clears both memory cache and persisted storage",
    "clearAllDownloadCommits 同步清空内存 WeakMap 与持久化存储",
    async () => {
    const fx = createFixture({ existing: makeBytes(1000, 1) });
    fx.store.set("pendingDownloadCommits", [
      [
        "rec.m4a",
        JSON.stringify({
          size: 6 * MiB,
          mtime: 5000,
          ctime: 1,
          startedAt: 1,
        }),
      ],
    ]);

    assert.equal(operatorFile.hasPendingDownloadCommit(fx.plugin, "rec.m4a"), true, "marker loaded");
    operatorFile.clearAllDownloadCommits(fx.plugin);
    assert.equal(operatorFile.hasPendingDownloadCommit(fx.plugin, "rec.m4a"), false, "memory marker cleared");
    assert.equal(fx.store.has("pendingDownloadCommits"), false, "persisted marker cleared");
  });

  // 15. 只读同步模式下仍允许恢复中断下载（下行拉取，不上传）
  // Read-only sync mode still recovers interrupted downloads (pull-only, never uploads).
  await runGroup(
    15,
    "Read-only sync mode still recovers interrupted downloads (pull-only, never uploads)",
    "只读同步模式下仍允许恢复中断下载（下行拉取，不上传）",
    async () => {
    const fx = createFixture({ existing: makeBytes(1000, 1), readonly: true });
    fx.store.set("pendingDownloadCommits", [
      [
        "rec.m4a",
        JSON.stringify({
          size: 6 * MiB,
          mtime: 5000,
          ctime: 1,
          startedAt: 1,
        }),
      ],
    ]);

    const requested = await operatorFile.recoverInterruptedDownloads(fx.plugin);
    assert.equal(requested, 1, "read-only device still requests recovery download");
    const req = fx.sent.find((x) => x[0] === "FileChunkDownload");
    assert.ok(req, "FileChunkDownload sent in read-only mode");
    assert.equal(req[1].path, "rec.m4a");
  });

  // 16. 恰好 5 MiB 边界：逐片写入与移动端 mtime/rename 跳过整份重写均生效
  // Exact 5 MiB boundary: uses chunked commit and skips mobile mtime rewrite in both mtime and rename handlers.
  await runGroup(
    16,
    "Exact 5 MiB boundary: uses chunked commit and skips mobile mtime rewrite in both mtime and rename handlers",
    "恰好 5 MiB 边界：逐片写入与移动端 mtime/rename 跳过整份重写均生效",
    async () => {
    const exactChunks = [makeBytes(2 * MiB, 4), makeBytes(3 * MiB, 5)];
    const exactFx = createFixture();
    const session = await exactFx.createSession(exactChunks);

    await operatorFile.testComplete(session, exactFx.plugin);
    assert.deepEqual(exactFx.writes.map((w) => w.kind), ["create", "append"], "exact 5 MiB uses appendBinary");

    Platform.isMobile = true;
    try {
      const mtimeFx = createFixture({ existing: makeBytes(5 * MiB, 2) });
      await operatorFile.receiveFileSyncMtime(
        { path: "rec.m4a", mtime: 8000, ctime: 1, lastTime: 20 },
        mtimeFx.plugin,
      );
      assert.equal(mtimeFx.writes.length, 0, "exact 5 MiB skips mobile mtime rewrite");

      const renameFx = createFixture({ existing: makeBytes(5 * MiB, 3) });
      await operatorFile.receiveFileSyncRename(
        {
          oldPath: "rec.m4a",
          path: "renamed-5m.m4a",
          mtime: 9000,
          ctime: 1,
          contentHash: "h" + 5 * MiB,
          lastTime: 30,
        },
        renameFx.plugin,
      );
      assert.equal(renameFx.writes.length, 0, "exact 5 MiB skips mobile mtime rewrite on rename");
      assert.equal(renameFx.files.has("renamed-5m.m4a"), true);
    } finally {
      Platform.isMobile = false;
    }
  });

  // 17. 本地重命名联动标记：正常重命名迁移标记且 Ack 不写缓存；移入排除目录清除标记
  // Local rename syncs markers: normal rename migrates marker and skips caching on Ack; excluded target clears marker.
  await runGroup(
    17,
    "Local rename syncs markers: normal rename migrates marker and skips caching on Ack; excluded target clears marker",
    "本地重命名联动标记：正常重命名迁移标记且 Ack 不写缓存；移入排除目录清除标记",
    async () => {
    const fx = createFixture({ existing: makeBytes(1000, 1) });
    fx.store.set("pendingDownloadCommits", [
      [
        "rec.m4a",
        JSON.stringify({
          size: 6 * MiB,
          mtime: 5000,
          ctime: 1,
          contentHash: "h" + 6 * MiB,
          startedAt: 1,
        }),
      ],
    ]);

    const file = fx.files.get("rec.m4a");
    fx.files.delete("rec.m4a");
    file.path = "moved.m4a";
    fx.files.set("moved.m4a", file);

    await operatorFile.fileRename(file, "rec.m4a", fx.plugin, false);
    assert.equal(operatorFile.hasPendingDownloadCommit(fx.plugin, "rec.m4a"), false, "old marker removed");
    assert.equal(operatorFile.hasPendingDownloadCommit(fx.plugin, "moved.m4a"), true, "marker moved to new path");
    assert.ok(fx.sent.some((x) => x[0] === "FileRename" && x[1].oldPath === "rec.m4a" && x[1].path === "moved.m4a"));

    operatorFile.receiveFileRenameAck({ lastTime: 100 }, fx.plugin);
    assert.deepEqual(fx.removedHashes, ["rec.m4a"], "old hash removed on ack");
    assert.equal(fx.cachedHashes.length, 0, "new path hash not cached while marker is pending");

    // 移入排除目录：清除旧中断标记并通知服务端删除旧路径
    // Moving to an excluded folder clears the stale marker and deletes the old path on the server.
    await operatorFile.fileRename({ path: "excluded/out.m4a" }, "moved.m4a", fx.plugin, false);
    assert.equal(operatorFile.hasPendingDownloadCommit(fx.plugin, "moved.m4a"), false, "marker cleared when moved to excluded folder");
    assert.ok(fx.sent.some((x) => x[0] === "FileDelete" && x[1].path === "moved.m4a"));
  });

  // 18. 服务端重命名联动标记：旧路径有标记时迁移并跳过写 hash；完整文件覆盖新路径时清除残留标记
  // Server rename syncs markers: migrates pending marker without binding full hash; clears stale marker on target overwrite.
  await runGroup(
    18,
    "Server rename syncs markers: migrates pending marker without binding full hash; clears stale marker on target overwrite",
    "服务端重命名联动标记：旧路径有标记时迁移并跳过写 hash；完整文件覆盖新路径时清除残留标记",
    async () => {
    // 子用例 A：本地残缺旧文件被服务端重命名 / Case A: truncated local file renamed by server
    const fxA = createFixture({ existing: makeBytes(1000, 1) });
    fxA.store.set("pendingDownloadCommits", [
      [
        "rec.m4a",
        JSON.stringify({
          size: 6 * MiB,
          mtime: 5000,
          ctime: 1,
          contentHash: "old-hash",
          startedAt: 1,
        }),
      ],
    ]);

    await operatorFile.receiveFileSyncRename(
      {
        oldPath: "rec.m4a",
        path: "renamed.m4a",
        size: 7 * MiB,
        mtime: 8000,
        ctime: 2,
        contentHash: "new-full-hash",
        lastTime: 50,
      },
      fxA.plugin,
    );

    assert.equal(operatorFile.hasPendingDownloadCommit(fxA.plugin, "rec.m4a"), false, "old marker removed");
    assert.equal(operatorFile.hasPendingDownloadCommit(fxA.plugin, "renamed.m4a"), true, "marker moved to new path");
    assert.deepEqual(fxA.removedHashes, ["rec.m4a"], "old hash removed");
    assert.equal(fxA.cachedHashes.length, 0, "server complete hash not bound to truncated local file");

    const movedMeta = getPersistedMarker(fxA.store, "renamed.m4a");
    assert.equal(movedMeta.size, 7 * MiB, "size updated from rename payload");
    assert.equal(movedMeta.mtime, 8000, "mtime updated from rename payload");
    assert.equal(movedMeta.ctime, 2, "ctime updated from rename payload");
    assert.equal(movedMeta.contentHash, "new-full-hash", "contentHash updated from rename payload");

    // 子用例 B：完整文件重命名覆盖带着残留中断标记的目标路径 / Case B: complete file overwrites target with stale marker
    const fxB = createFixture();
    fxB.putFile("ok.m4a", makeBytes(1000, 7));
    fxB.putFile("stale.m4a", makeBytes(500, 8));
    fxB.store.set("pendingDownloadCommits", [
      [
        "stale.m4a",
        JSON.stringify({
          size: 6 * MiB,
          mtime: 4000,
          ctime: 1,
          contentHash: "stale-hash",
          startedAt: 1,
        }),
      ],
    ]);

    await operatorFile.receiveFileSyncRename(
      {
        oldPath: "ok.m4a",
        path: "stale.m4a",
        contentHash: "h1000",
        lastTime: 60,
      },
      fxB.plugin,
    );

    assert.equal(operatorFile.hasPendingDownloadCommit(fxB.plugin, "stale.m4a"), false, "stale target marker cleared");
    assert.equal(fxB.cachedHashes.length, 1, "overwritten target hash recorded");
    assert.equal(fxB.cachedHashes[0][0], "stale.m4a");
    assert.equal(fxB.cachedHashes[0][1], "h1000");
  });

  // 19. 写盘每次都被打断：同一版本累计次数，三次后停止；服务端有新版本时重新计数
  // Every write is interrupted: attempts add up for the same version and stop at three; a newer version starts over.
  await runGroup(
    19,
    "Retry count survives rewriting the same version and stops at the limit",
    "重写同一版本时保留重试次数，到上限即停",
    async () => {
    const fx = createFixture({ existing: makeBytes(3 * MiB, 9) });
    const interruptedWrite = async (mtime = 5000) => {
      fx.vault.failAppendAt = fx.writes.filter((w) => w.kind === "append").length;
      fx.plugin.fileDownloadSessions.clear();
      const session = await fx.createSession(makeThreeChunks());
      session.mtime = mtime;
      await operatorFile.testComplete(session, fx.plugin);
    };
    await interruptedWrite();
    let requested = 0;
    for (let i = 0; i < 6; i++) {
      const n = await operatorFile.recoverInterruptedDownloads(fx.plugin);
      requested += n;
      if (n) await interruptedWrite();
    }
    assert.equal(requested, 3, "stops after three tries");
    assert.equal(operatorFile.hasPendingDownloadCommit(fx.plugin, "rec.m4a"), true, "still protected");
    await interruptedWrite(6000);
    assert.equal(await operatorFile.recoverInterruptedDownloads(fx.plugin), 1, "a newer server version gets its own tries");
  });

  // 20. 服务端未提供哈希时用接收到的分片计算哈希，不再写盘后重读本地文件
  // Without a server hash the streamed chunks are hashed instead of re-reading the written file.
  await runGroup(
    20,
    "Streaming download without a server hash hashes the received chunks",
    "服务端未提供哈希时直接用流式分片计算哈希",
    async () => {
    const chunks = makeThreeChunks();
    const fx = createFixture();
    const session = await fx.createSession(chunks);
    session.contentHash = undefined;
    const hashCallsBefore = hashFileCalls.length;
    await operatorFile.testComplete(session, fx.plugin);
    assert.equal(fx.cachedHashes.at(-1)[0], "rec.m4a");
    assert.equal(fx.cachedHashes.at(-1)[1], "h" + chunks.reduce((sum, c) => sum + c.byteLength, 0));
    assert.equal(streamedCalls.at(-1), chunks.reduce((sum, c) => sum + c.byteLength, 0), "streamed hash was used");
    assert.equal(hashFileCalls.length, hashCallsBefore, "no disk re-read for hashing");
  });

  await runGroup(21, "Cache full plaintext SHA-256 above 15 MiB", "缓存超过 15 MiB 的完整明文摘要", async () => {
    const chunks = [1, 2, 3, 4].map(i => makeBytes(i === 4 ? 1 : 5 * MiB, i));
    const fx = createFixture();
    const session = await fx.createSession(chunks);
    await operatorFile.testComplete(session, fx.plugin);
    const hash = require("node:crypto").createHash("sha256");
    for (const chunk of chunks) hash.update(chunk);
    assert.equal(fx.cachedHashes.at(-1)[4], hash.digest("hex"));
  });

  console.log(`SUMMARY  Big download commit tests passed (${passedGroups} groups) / 大附件分片落盘测试全部通过（共 ${passedGroups} 组）`);
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
