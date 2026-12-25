// Regression tests for config SettingModifyAck pairing: Ack must only cache the sent
// hash when the current content still matches, including _localStorage virtual paths.
// Config edits made while an upload is in flight invalidate the cache (baseline only)
// and leave the newer content pending; config uploads do not schedule auto re-uploads.
// Run: node tests/config-edit-during-upload-ack.test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

const root = path.resolve(import.meta.dirname, "..");
const noop = () => {};

let now = 1000;
class FakeDate extends Date {
  constructor(...args) {
    super(...(args.length ? args : [now]));
  }
  static now() {
    return now;
  }
}

const timers = new Map();
let nextTimerId = 1;
const windowStub = {
  setTimeout: (fn) => {
    const id = nextTimerId++;
    timers.set(id, fn);
    return id;
  },
  clearTimeout: (id) => {
    timers.delete(id);
  },
};

const drain = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
};

const fireTimers = async () => {
  while (timers.size > 0) {
    const callbacks = [...timers.values()];
    timers.clear();
    for (const fn of callbacks) fn();
    await drain();
  }
};

const hashString = (content) => {
  let hash = 0;
  for (let i = 0; i < content.length; i++) {
    hash = ((hash << 5) - hash + content.charCodeAt(i)) & 0xffffffff;
  }
  return String(hash);
};

const hashBytes = (bytes) => {
  let hash = 0;
  for (let i = 0; i < bytes.length; i++) {
    hash = ((hash << 5) - hash + bytes[i]) & 0xffffffff;
  }
  return String(hash);
};

const byteLen = (text) => new TextEncoder().encode(text).length;
const errorLogs = [];

const helpers = {
  dump: noop,
  dumpError: (...args) => errorLogs.push(args),
  hashContent: hashString,
  configIsPathExcluded: () => false,
  getSafeCtime: (stat) => stat?.ctime ?? 0,
  isPathInConfigSyncDirs: () => true,
  showSyncNotice: () => ({ setMessage: noop, hide: noop }),
  isInWhitelist: () => false,
  hashFileAsync: async (app, filePath) => {
    const stat = await app.vault.adapter.stat(filePath);
    if (!stat) return "0";
    const buffer = await app.vault.adapter.readBinary(filePath);
    return hashBytes(new Uint8Array(buffer));
  },
  checkAndNotifyCaseConflict: () => false,
  notifySyncFailureOnce: noop,
  adapterRemove: async (adapter, filePath) => adapter.remove(filePath),
};

function loadTs(relPath, requireStub, globals = {}) {
  const filename = path.join(root, relPath);
  const code = ts.transpileModule(fs.readFileSync(filename, "utf8"), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
    fileName: filename,
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(code, {
    module,
    exports: module.exports,
    console,
    window: windowStub,
    setTimeout,
    clearTimeout,
    TextEncoder,
    TextDecoder,
    Uint8Array,
    ArrayBuffer,
    Date: FakeDate,
    require: requireStub,
    ...globals,
  }, { filename });
  return module.exports;
}

const configRequireStub = (id) => {
  switch (id) {
    case "obsidian":
      return { normalizePath: (p) => p.replace(/\\/g, "/"), App: class {}, Platform: { isMobile: false } };
    case "../utils/helpers":
      return helpers;
    case "./sync_log_manager":
      return {
        SyncLogManager: {
          getInstance: () => ({
            addLog: noop,
            addOrUpdateLog: noop,
            logReceivedMessage: noop,
            logSentMessage: noop,
          }),
        },
      };
    case "../utils/types":
      return {};
    case "../../i18n/lang":
      return { $: (key) => key };
    case "./operator":
      return { handleSync: noop };
    case "./remote_path_guard":
      return { blockAliasedRemoteMutation: () => false };
    case "./remote_delete_guard":
      return { firstKeepWithoutBaseline: () => true };
    default:
      throw new Error(`Unexpected require in operator_config test: ${id}`);
  }
};

const configModule = loadTs("src/lib/sync/operator_config.ts", configRequireStub);

class FakeConfigHashManager {
  constructor() {
    this.hashMap = new Map();
    this.ready = true;
    this.setFileHashCalls = [];
    this.setBaselineHashCalls = [];
  }
  isReady() {
    return this.ready;
  }
  getValidHash(p, mtime, size) {
    const cache = this.hashMap.get(p);
    return cache && cache.mtime === mtime && cache.size === size && mtime !== 0 ? cache.hash : null;
  }
  getPathHash(p) {
    return this.hashMap.get(p)?.hash || null;
  }
  setFileHash(p, hash, mtime = 0, size = 0) {
    this.setFileHashCalls.push({ path: p, hash, mtime, size });
    this.hashMap.set(p, { hash, mtime, size });
  }
  setBaselineHash(p, hash) {
    this.setBaselineHashCalls.push({ path: p, hash });
    this.hashMap.set(p, { hash, mtime: 0, size: 0 });
  }
  removeFileHash(p) {
    this.hashMap.delete(p);
  }
  // 模拟 operator.ts receiveSyncEndWrapper 的 config 分支：把 pendingConfigModifies 整表刷成缓存
  // Mirrors operator.ts receiveSyncEndWrapper's config branch: flush pendingConfigModifies into the cache
  setFileHashes(map, statFn) {
    for (const [p, hash] of map) {
      const stat = statFn(p);
      if (stat) this.setFileHash(p, hash, stat.mtime, stat.size);
    }
  }
  removeFileHashes(paths) {
    for (const p of paths) this.hashMap.delete(p);
  }
}

function makePlugin({ adapter, values = new Map() }) {
  const sent = [];
  const released = [];
  const completed = [];
  const metadata = new Map();
  const ignored = new Set();
  const pending = new Map();
  const manager = new FakeConfigHashManager();
  const plugin = {
    settings: { configSyncEnabled: true, readonlySyncEnabled: false, vault: "TestVault" },
    app: { vault: { adapter, getName: () => "TestVault", configDir: ".obsidian", getConfig: () => undefined, setConfig: noop } },
    configHashManager: manager,
    isSyncing: false,
    configSyncEnd: true,
    pendingConfigModifies: pending,
    pendingConfigDeleteAcks: new Set(),
    ignoredConfigFiles: ignored,
    lastSyncMtime: new Map(),
    lastSyncPathDeleted: new Set(),
    syncState: { pendingConfigPushPageIndex: new Map() },
    concurrencyLimiter: {
      waitForSlot: async () => true,
      releaseSlot: (p) => released.push(p),
    },
    websocket: {
      SendMessage: (action, data, _err, after) => {
        sent.push({ action, data });
        if (typeof after === "function") after();
      },
    },
    configSyncTasks: { failed: 0, needModify: 0, needSyncMtime: 0, needDelete: 0, completed: 0 },
    localStorageManager: {
      syncPathPrefix: "_localStorage/",
      pathToKey: (p) => (p.startsWith("_localStorage/") ? p.slice("_localStorage/".length) : null),
      getItemValue: (key) => values.get(key) ?? null,
      savePending: noop,
      loadPending: () => new Map(),
      clearPending: noop,
      handleReceivedUpdate: async (p, content) => {
        const key = p.startsWith("_localStorage/") ? p.slice("_localStorage/".length) : p;
        values.set(key, content);
        return true;
      },
      getMetadata: (key) => metadata.get(key) ?? 0,
      setMetadata: (key, value) => metadata.set(key, value),
    },
    addIgnoredConfigFile: (p) => ignored.add(p),
    removeIgnoredConfigFile: (p) => ignored.delete(p),
    recordSyncCompleted: (...args) => completed.push(args),
  };
  return { plugin, manager, sent, released, completed, metadata, ignored, pending, values };
}

function makeRealFixture(initialContent, filePath = ".obsidian/app.json") {
  const files = new Map();
  const state = { failStat: false, failReadBinary: false };
  const write = (content, mtime) => {
    const bytes = new TextEncoder().encode(content);
    files.set(filePath, { bytes, stat: { mtime, ctime: mtime, size: bytes.length } });
  };
  write(initialContent, 100);
  const adapter = {
    exists: async (p) => files.has(p),
    stat: async (p) => {
      if (state.failStat) throw new Error("stat failed");
      const item = files.get(p);
      return item ? { ...item.stat } : null;
    },
    readBinary: async (p) => {
      if (state.failReadBinary) throw new Error("read failed");
      const item = files.get(p);
      if (!item) throw new Error(`missing: ${p}`);
      return item.bytes.buffer.slice(item.bytes.byteOffset, item.bytes.byteOffset + item.bytes.byteLength);
    },
    remove: async (p) => {
      files.delete(p);
    },
    mkdir: async () => {},
    write: async (p, text, opts = {}) => {
      const bytes = new TextEncoder().encode(text);
      files.set(p, { bytes, stat: { mtime: opts.mtime ?? 0, ctime: opts.ctime ?? 0, size: bytes.length } });
    },
    writeBinary: async (p, bytes, opts = {}) => {
      const buf = new Uint8Array(bytes);
      files.set(p, { bytes: buf, stat: { mtime: opts.mtime ?? 0, ctime: opts.ctime ?? 0, size: buf.length } });
    },
  };
  const fx = makePlugin({ adapter });
  return {
    ...fx,
    path: filePath,
    files,
    state,
    adapter,
    edit: write,
    removeFile: () => files.delete(filePath),
  };
}

function makeVirtualFixture(key = "pdfjs.history", initialValue = "virtual-v1") {
  const values = new Map([[key, initialValue]]);
  const adapter = {
    exists: async () => false,
    stat: async () => null,
    readBinary: async () => {
      throw new Error("missing");
    },
    remove: noop,
  };
  const fx = makePlugin({ adapter, values });
  return { ...fx, path: `_localStorage/${key}`, key };
}

(async () => {
  // 1. Normal real config upload Ack caches the sent hash with the sent stat.
  {
    const fx = makeRealFixture("cfg-v1");
    await configModule.configModify(fx.path, fx.plugin, false);
    assert.equal(fx.sent.length, 1);
    assert.equal(fx.sent[0].action, "SettingModify");
    const h1 = fx.sent[0].data.contentHash;
    assert.equal(h1, hashBytes(new TextEncoder().encode("cfg-v1")));
    assert.equal(fx.pending.get(fx.path), h1);

    await configModule.receiveConfigModifyAck({ path: fx.path, lastTime: 200 }, fx.plugin);
    assert.equal(fx.manager.getPathHash(fx.path), h1);
    assert.equal(fx.manager.getValidHash(fx.path, 100, byteLen("cfg-v1")), h1, "normal ack caches sent stat with sent hash");
    assert.equal(fx.pending.has(fx.path), false);
    assert.deepEqual(fx.released, [fx.path]);
    assert.equal(fx.metadata.get("lastConfigSyncTime"), 200);
    await drain();
    assert.equal(timers.size, 0);
  }

  // 2. Real config edited while SettingModify is in flight: old Ack must not pair old hash with new stat.
  {
    const fx = makeRealFixture("cfg-v1");
    await configModule.configModify(fx.path, fx.plugin, false);
    const h1 = fx.sent[0].data.contentHash;
    fx.edit("cfg-version-2", 200);
    const h2 = hashBytes(new TextEncoder().encode("cfg-version-2"));

    await configModule.receiveConfigModifyAck({ path: fx.path, lastTime: 300 }, fx.plugin);
    assert.equal(fx.manager.getPathHash(fx.path), h1, "only the sent hash is confirmed as baseline");
    assert.equal(
      fx.manager.getValidHash(fx.path, 200, byteLen("cfg-version-2")),
      null,
      "new config stat must not be cached with the old hash",
    );
    assert.equal(fx.manager.getValidHash(fx.path, 100, byteLen("cfg-v1")), null, "old cache entry stays invalid");
    assert.equal(fx.pending.has(fx.path), false, "never-sent local content must not be written into pending");
    assert.equal(fx.manager.setFileHashCalls.length, 0, "mismatch must not write a cache entry");
    assert.deepEqual(fx.manager.setBaselineHashCalls, [{ path: fx.path, hash: h1 }]);
    assert.equal(fx.metadata.get("lastConfigSyncTime"), 300);
    assert.deepEqual(fx.released, [fx.path]);
    await drain();
    assert.equal(timers.size, 0, "config Ack must not schedule a follow-up upload timer");
    const sentCount = fx.sent.length;
    await fireTimers();
    assert.equal(fx.sent.length, sentCount, "config edits are not auto re-uploaded");
  }

  // 2b. NeedPush-driven receiveConfigUpload: in-flight edit invalidates cache and keeps page accounting.
  {
    const fx = makeRealFixture("push-v1");
    await configModule.receiveConfigUpload({ path: fx.path, pageIndex: 7 }, fx.plugin);
    assert.equal(fx.sent.length, 1);
    assert.equal(fx.sent[0].action, "SettingModify");
    const h1 = fx.sent[0].data.contentHash;
    assert.equal(fx.plugin.syncState.pendingConfigPushPageIndex.get(fx.path), 7);
    fx.edit("push-version-2", 250);
    const h2 = hashBytes(new TextEncoder().encode("push-version-2"));

    await configModule.receiveConfigModifyAck({ path: fx.path, lastTime: 350 }, fx.plugin);
    assert.equal(fx.manager.getPathHash(fx.path), h1);
    assert.equal(fx.manager.getValidHash(fx.path, 250, byteLen("push-version-2")), null);
    assert.equal(fx.pending.has(fx.path), false, "never-sent local content must not be written into pending");
    assert.equal(fx.manager.setFileHashCalls.length, 0);
    assert.equal(fx.plugin.syncState.pendingConfigPushPageIndex.has(fx.path), false, "page attribution cleaned up");
    assert.deepEqual(fx.completed.at(-1), ["setting", 7], "Ack page attribution retained");
    assert.ok(fx.released.includes(fx.path));
    await drain();
    assert.equal(timers.size, 0);
  }

  // 3. _localStorage virtual path: normal Ack uses the frozen send-time virtual mtime and size.
  {
    now = 1000;
    const fx = makeVirtualFixture("pdfjs.history", "virtual-v1");
    await configModule.configModify(fx.path, fx.plugin, false, "virtual-v1");
    assert.equal(fx.sent.length, 1);
    const h1 = hashString("virtual-v1");
    assert.equal(fx.sent[0].data.contentHash, h1);
    assert.equal(fx.pending.get(fx.path), h1);

    now = 4000;
    await configModule.receiveConfigModifyAck({ path: fx.path, lastTime: 400 }, fx.plugin);
    assert.equal(fx.manager.getPathHash(fx.path), h1);
    assert.equal(
      fx.manager.getValidHash(fx.path, 1000, "virtual-v1".length),
      h1,
      "virtual ack binds send-time virtual mtime and sent size",
    );
    assert.equal(fx.pending.has(fx.path), false);
    await drain();
    assert.equal(timers.size, 0);
  }

  // 3b. _localStorage virtual path edited in flight: old Ack must not pair old hash with new virtual state.
  {
    now = 1000;
    const fx = makeVirtualFixture("pdfjs.history", "virtual-v1");
    await configModule.configModify(fx.path, fx.plugin, false, "virtual-v1");
    const h1 = hashString("virtual-v1");
    fx.values.set("pdfjs.history", "virtual-version-2");
    const h2 = hashString("virtual-version-2");

    now = 5000;
    await configModule.receiveConfigModifyAck({ path: fx.path, lastTime: 500 }, fx.plugin);
    assert.equal(fx.manager.getPathHash(fx.path), h1, "only the sent hash is confirmed as baseline");
    assert.equal(
      fx.manager.getValidHash(fx.path, 5000, "virtual-version-2".length),
      null,
      "virtual edit in flight must not be cached with the old hash",
    );
    assert.equal(fx.manager.getValidHash(fx.path, 1000, "virtual-v1".length), null);
    assert.equal(fx.pending.has(fx.path), false, "never-sent virtual content must not be written into pending");
    assert.equal(fx.manager.setFileHashCalls.length, 0);
    assert.deepEqual(fx.manager.setBaselineHashCalls, [{ path: fx.path, hash: h1 }]);
    assert.equal(fx.metadata.get("lastConfigSyncTime"), 500);
    await drain();
    assert.equal(timers.size, 0, "virtual config Ack must not schedule a follow-up upload timer");
    const sentCount = fx.sent.length;
    await fireTimers();
    assert.equal(fx.sent.length, sentCount, "virtual config edits are not auto re-uploaded");
  }

  // 4. Deleted config before Ack: baseline only, no cache entry, matching pending cleared.
  {
    const fx = makeRealFixture("cfg-v1");
    await configModule.configModify(fx.path, fx.plugin, false);
    const h1 = fx.sent[0].data.contentHash;
    fx.removeFile();

    await configModule.receiveConfigModifyAck({ path: fx.path, lastTime: 600 }, fx.plugin);
    assert.equal(fx.manager.setFileHashCalls.length, 0, "deleted config must not write cache");
    assert.deepEqual(fx.manager.setBaselineHashCalls, [{ path: fx.path, hash: h1 }]);
    assert.equal(fx.manager.getPathHash(fx.path), h1);
    assert.equal(fx.manager.getValidHash(fx.path, 100, byteLen("cfg-v1")), null);
    assert.equal(fx.pending.has(fx.path), false, "gone config clears matching pending");
    assert.deepEqual(fx.released, [fx.path]);
    assert.equal(fx.metadata.get("lastConfigSyncTime"), 600);
    await drain();
    assert.equal(timers.size, 0);
  }

  // 4b. Read failure during Ack: baseline only, pending retained, failure logged, no throw.
  {
    const fx = makeRealFixture("cfg-v1");
    await configModule.configModify(fx.path, fx.plugin, false);
    const h1 = fx.sent[0].data.contentHash;
    fx.state.failStat = true;
    errorLogs.length = 0;

    await configModule.receiveConfigModifyAck({ path: fx.path, lastTime: 650 }, fx.plugin);
    assert.equal(fx.manager.setFileHashCalls.length, 0, "read failure must not write cache");
    assert.deepEqual(fx.manager.setBaselineHashCalls, [{ path: fx.path, hash: h1 }]);
    assert.equal(fx.manager.getPathHash(fx.path), h1);
    assert.equal(fx.manager.getValidHash(fx.path, 100, byteLen("cfg-v1")), null);
    assert.equal(fx.pending.get(fx.path), h1, "pending retained when current content cannot be verified");
    assert.ok(errorLogs.length > 0, "read failure is logged rather than swallowed");
    assert.deepEqual(fx.released, [fx.path]);
    assert.equal(fx.metadata.get("lastConfigSyncTime"), 650);
  }

  // 5. Runtime fallback when ConfigHashManager has no setBaselineHash.
  {
    const fx = makeRealFixture("cfg-v1");
    await configModule.configModify(fx.path, fx.plugin, false);
    const h1 = fx.sent[0].data.contentHash;
    fx.edit("cfg-version-2", 200);
    fx.manager.setBaselineHash = undefined;

    await configModule.receiveConfigModifyAck({ path: fx.path, lastTime: 700 }, fx.plugin);
    assert.equal(fx.manager.getPathHash(fx.path), h1);
    assert.equal(fx.manager.getValidHash(fx.path, 200, byteLen("cfg-version-2")), null);
    assert.deepEqual(fx.manager.setFileHashCalls.at(-1), { path: fx.path, hash: h1, mtime: 0, size: 0 });
  }

  // 6. Cleanup hook and configDelete clear the sent snapshot; a late Ack then confirms nothing.
  //     Without a sent snapshot the Ack must not fall back to pendingConfigModifies (item 2).
  {
    assert.equal(typeof configModule.cleanupConfigUploadSnapshots, "function");
    const fx = makeRealFixture("cfg-v1");
    await configModule.configModify(fx.path, fx.plugin, false);
    const h1 = fx.sent[0].data.contentHash;
    fx.edit("cfg-v1", 300);
    configModule.cleanupConfigUploadSnapshots(fx.plugin);
    await configModule.receiveConfigModifyAck({ path: fx.path, lastTime: 750 }, fx.plugin);
    assert.equal(fx.manager.setFileHashCalls.length, 0, "cleaned snapshots mean no cache write");
    assert.equal(fx.manager.setBaselineHashCalls.length, 0, "cleaned snapshots mean no baseline advance");
    assert.equal(fx.manager.getValidHash(fx.path, 300, byteLen("cfg-v1")), null, "no snapshot means no confirmation");
    assert.equal(fx.metadata.get("lastConfigSyncTime"), 750, "sync accounting still completes");
    assert.deepEqual(fx.released, [fx.path], "slot still released");
  }
  {
    const fx = makeRealFixture("cfg-v1");
    await configModule.configModify(fx.path, fx.plugin, false);
    const h1 = fx.sent[0].data.contentHash;
    fx.edit("cfg-v1", 350);
    await configModule.configDelete(fx.path, fx.plugin);
    assert.ok(fx.sent.some((item) => item.action === "SettingDelete"));
    await configModule.receiveConfigModifyAck({ path: fx.path, lastTime: 800 }, fx.plugin);
    assert.equal(fx.manager.setFileHashCalls.length, 0, "configDelete clears the path snapshot; late Ack confirms nothing");
    assert.equal(fx.manager.setBaselineHashCalls.length, 0, "late Ack after configDelete advances no baseline");
    assert.equal(fx.metadata.get("lastConfigSyncTime"), 800);
  }

  // 8. H-1 PoC-1: after a v1 Ack with an unsent in-flight v2 edit, the SettingSyncEnd flush
  //     (operator.ts receiveSyncEndWrapper config branch) must not make never-sent v2 a valid
  //     cache entry or a synced baseline.
  {
    const fx = makeRealFixture("cfg-v1");
    await configModule.configModify(fx.path, fx.plugin, false);
    const h1 = fx.sent[0].data.contentHash;
    fx.edit("cfg-version-2", 200);
    const h2 = hashBytes(new TextEncoder().encode("cfg-version-2"));

    await configModule.receiveConfigModifyAck({ path: fx.path, lastTime: 300 }, fx.plugin);
    assert.equal(fx.pending.has(fx.path), false, "unsent v2 is not in pending, so SyncEnd has nothing to flush");
    assert.equal(fx.manager.getPathHash(fx.path), h1, "baseline stays the sent v1 hash");

    // 模拟 operator.ts receiveSyncEndWrapper 的 config 分支：setFileHashes(pendingConfigModifies, stat)
    // Mirror operator.ts receiveSyncEndWrapper's config branch: setFileHashes(pendingConfigModifies, stat)
    await fx.manager.setFileHashes(fx.pending, async (p) => {
      const stat = await fx.adapter.stat(p);
      return stat ? { mtime: stat.mtime, size: stat.size } : null;
    });
    assert.equal(
      fx.manager.getValidHash(fx.path, 200, byteLen("cfg-version-2")),
      null,
      "SyncEnd flush must not make never-sent v2 a valid cache",
    );
    assert.equal(fx.manager.getPathHash(fx.path), h1, "SyncEnd flush must not replace the v1 baseline with v2");
    assert.ok(!fx.manager.hashMap.has(fx.path) || fx.manager.hashMap.get(fx.path).hash === h1);
  }

  // 9. H-1 PoC-2: a repeated/late SettingModifyAck after the snapshot was consumed must not
  //     falsely confirm the never-sent v2 content.
  {
    const fx = makeRealFixture("cfg-v1");
    await configModule.configModify(fx.path, fx.plugin, false);
    const h1 = fx.sent[0].data.contentHash;
    fx.edit("cfg-version-2", 200);
    const h2 = hashBytes(new TextEncoder().encode("cfg-version-2"));

    await configModule.receiveConfigModifyAck({ path: fx.path, lastTime: 300 }, fx.plugin);
    const setFileHashCallsAfterFirst = fx.manager.setFileHashCalls.length;
    const baselineCallsAfterFirst = fx.manager.setBaselineHashCalls.length;

    await configModule.receiveConfigModifyAck({ path: fx.path, lastTime: 310 }, fx.plugin);
    assert.equal(fx.manager.setFileHashCalls.length, setFileHashCallsAfterFirst, "duplicate Ack writes no cache");
    assert.equal(fx.manager.setBaselineHashCalls.length, baselineCallsAfterFirst, "duplicate Ack advances no baseline");
    assert.equal(
      fx.manager.getValidHash(fx.path, 200, byteLen("cfg-version-2")),
      null,
      "duplicate Ack must not confirm never-sent v2",
    );
    assert.equal(fx.manager.getPathHash(fx.path), h1, "duplicate Ack must not replace the v1 baseline");
    assert.equal(fx.pending.has(fx.path), false, "duplicate Ack must not resurrect pending");
  }

  // 10. M-2b: a remote overwrite (receiveConfigSyncModify) clears the in-flight send snapshot,
  //     so a late Ack for the old upload must not roll back the just-established remote baseline.
  //     Real paths: the fail-safe skips the overwrite while a local pending edit exists, so this
  //     models the stale-snapshot-after-pending-resolved case (pending cleared, snapshot still queued).
  {
    const fx = makeRealFixture("local-v1");
    await configModule.configModify(fx.path, fx.plugin, false);
    const hOld = fx.sent[0].data.contentHash;
    // 模拟 pending 已被先前的 Ack 解决、但队列里仍留有该次发送的快照
    // Model the pending already resolved by an earlier Ack while its snapshot is still queued
    fx.pending.delete(fx.path);

    const hRemote = hashBytes(new TextEncoder().encode("remote-v2"));
    await configModule.receiveConfigSyncModify(
      { path: fx.path, content: "remote-v2", contentHash: hRemote, mtime: 500, ctime: 500, pageIndex: 3 },
      fx.plugin,
    );
    assert.equal(fx.manager.getPathHash(fx.path), hRemote, "remote overwrite establishes the remote baseline");

    await configModule.receiveConfigModifyAck({ path: fx.path, lastTime: 600 }, fx.plugin);
    assert.equal(fx.manager.getPathHash(fx.path), hRemote, "late Ack must not roll back the remote baseline");
    assert.equal(
      fx.manager.getValidHash(fx.path, 500, byteLen("remote-v2")),
      hRemote,
      "remote cache entry survives the late Ack",
    );
    assert.ok(!fx.manager.setBaselineHashCalls.some((c) => c.hash === hOld), "late Ack must not advance the old upload hash");
    assert.equal(fx.manager.setFileHashCalls.length, 1, "only the remote overwrite writes a cache entry");
  }

  // 10d. M-2b (virtual): a remote overwrite of a _localStorage virtual path clears the snapshot
  //      even while a local upload is in flight, and a late Ack must not roll back the remote value.
  {
    now = 1000;
    const fx = makeVirtualFixture("pdfjs.history", "local-virtual-v1");
    await configModule.configModify(fx.path, fx.plugin, false, "local-virtual-v1");
    const hOld = fx.sent[0].data.contentHash;
    const hRemote = hashString("remote-virtual-v2");

    await configModule.receiveConfigSyncModify(
      { path: fx.path, content: "remote-virtual-v2", contentHash: hRemote, mtime: 500, pageIndex: 6 },
      fx.plugin,
    );
    assert.equal(fx.values.get("pdfjs.history"), "remote-virtual-v2", "remote overwrite updates the virtual value");

    await configModule.receiveConfigModifyAck({ path: fx.path, lastTime: 620 }, fx.plugin);
    assert.equal(fx.values.get("pdfjs.history"), "remote-virtual-v2", "late Ack must not restore the old virtual value");
    assert.equal(fx.manager.setFileHashCalls.length, 0, "late Ack writes no cache after remote virtual overwrite");
    assert.equal(fx.manager.setBaselineHashCalls.length, 0, "late Ack advances no baseline after remote virtual overwrite");
    assert.ok(!fx.manager.setBaselineHashCalls.some((c) => c.hash === hOld), "late Ack must not advance the old upload hash");
  }

  // 10b. M-2b: a remote delete (receiveConfigSyncDelete) clears the snapshot; a late Ack must not
  //       rebuild a baseline for the deleted path.
  {
    const fx = makeRealFixture("cfg-v1");
    await configModule.configModify(fx.path, fx.plugin, false);
    const h1 = fx.sent[0].data.contentHash;
    assert.equal(fx.manager.getPathHash(fx.path), null);

    await configModule.receiveConfigSyncDelete({ path: fx.path, lastTime: 650, pageIndex: 4 }, fx.plugin);
    await configModule.receiveConfigModifyAck({ path: fx.path, lastTime: 700 }, fx.plugin);
    assert.equal(fx.manager.setFileHashCalls.length, 0, "late Ack after remote delete writes no cache");
    assert.equal(fx.manager.setBaselineHashCalls.length, 0, "late Ack after remote delete advances no baseline");
    assert.equal(fx.manager.getPathHash(fx.path), null, "late Ack must not rebuild a baseline for a deleted path");
    await fireTimers();
  }

  // 10c. M-2b: a remote mtime sync (receiveConfigSyncMtime) clears the snapshot; a late Ack must not
  //      confirm the old upload.
  {
    const fx = makeRealFixture("cfg-v1");
    await configModule.configModify(fx.path, fx.plugin, false);
    const h1 = fx.sent[0].data.contentHash;

    await configModule.receiveConfigSyncMtime({ path: fx.path, mtime: 550, ctime: 550, lastTime: 750, pageIndex: 5 }, fx.plugin);
    await configModule.receiveConfigModifyAck({ path: fx.path, lastTime: 800 }, fx.plugin);
    assert.equal(fx.manager.setFileHashCalls.length, 0, "late Ack after remote mtime sync writes no cache");
    assert.equal(fx.manager.setBaselineHashCalls.length, 0, "late Ack after remote mtime sync advances no baseline");
    assert.equal(fx.manager.getPathHash(fx.path), null, "late Ack must not confirm the old upload after remote mtime sync");
  }

  // 11. M-3: sync accounting completes before the first await, so a stale Ack whose I/O is in
  //     flight must not delete a newer round's page index or attribute to the wrong page.
  {
    const fx = makeRealFixture("cfg-v1");
    await configModule.receiveConfigUpload({ path: fx.path, pageIndex: 7 }, fx.plugin);
    const h1 = fx.sent[0].data.contentHash;

    // 启动旧 Ack 但不等待：其同步记账应立即完成，随后才进入磁盘读取的 await
    // Start the stale Ack without awaiting: its sync accounting must complete immediately, before the disk-read await
    const ackPromise = configModule.receiveConfigModifyAck({ path: fx.path, lastTime: 900 }, fx.plugin);
    // 在旧 Ack 读盘挂起期间，新一轮 NeedPush 为同路径写入新页号
    // While the stale Ack's disk read is in flight, a newer NeedPush round writes a new page index for the same path
    fx.plugin.syncState.pendingConfigPushPageIndex.set(fx.path, 9);
    await drain();
    await ackPromise;

    assert.equal(fx.plugin.syncState.pendingConfigPushPageIndex.get(fx.path), 9, "stale Ack must not delete the newer round's page index");
    assert.ok(fx.completed.some((c) => c[0] === "setting" && c[1] === 7), "stale Ack attributes to its own page");
    assert.equal(fx.metadata.get("lastConfigSyncTime"), 900);
    assert.deepEqual(fx.released, [fx.path]);
  }

  // 7. Real ConfigHashManager.setBaselineHash keeps the confirmed hash while invalidating getValidHash.
  {
    const managerHelpers = {
      dump: noop,
      dumpError: noop,
      hashContentAsync: async (text) => hashString(text),
      configIsPathExcluded: () => false,
      getConfigSyncCustomDirs: () => [],
      showSyncNotice: () => ({ setMessage: noop, hide: noop }),
      hashFileAsync: async () => "h",
      debounce: () => () => {},
      LocalStateFileMirror: class {
        async read() {
          return null;
        }
        write() {}
        schedule() {}
        flush() {}
      },
    };
    const managerModule = loadTs("src/lib/storage/config_hash_manager.ts", (id) => {
      switch (id) {
        case "obsidian":
          return { normalizePath: (p) => p };
        case "../utils/helpers":
          return managerHelpers;
        case "../sync/operator_config":
          return { configAllPaths: async () => [] };
        case "../../i18n/lang":
          return { $: (key) => key };
        default:
          throw new Error(`Unexpected require in config_hash_manager test: ${id}`);
      }
    });
    const realManager = new managerModule.ConfigHashManager({});
    realManager.setFileHash(".obsidian/app.json", "h1", 100, 5);
    assert.equal(realManager.getValidHash(".obsidian/app.json", 100, 5), "h1");
    assert.equal(typeof realManager.setBaselineHash, "function");
    realManager.setBaselineHash(".obsidian/app.json", "h2");
    assert.equal(realManager.getPathHash(".obsidian/app.json"), "h2");
    assert.equal(realManager.getValidHash(".obsidian/app.json", 100, 5), null, "baseline invalidates cached stat");
    assert.equal(realManager.getValidHash(".obsidian/app.json", 0, 0), null, "mtime=0 baseline stays cache-invalid");
  }

  console.log("PASS: config edit-during-upload Ack pairing (real, _localStorage virtual, delete/read failure, no-snapshot, remote overwrite/delete/mtime, sync-accounting ordering, manager baseline)");
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
