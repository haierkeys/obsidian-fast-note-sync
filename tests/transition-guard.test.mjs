import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import { loadTsModule } from "./helpers/load_ts.mjs";

const { incompatibleSyncState, wrappedCache } = loadTsModule("src/lib/storage/transition_guard.ts");

function makeStorage(entries) {
  const keys = Object.keys(entries);
  return {
    get length() {
      return keys.length;
    },
    key(i) {
      return i >= 0 && i < keys.length ? keys[i] : null;
    },
  };
}

function createMockApp({
  store = {},
  files = {},
  configDir = ".custom/",
  appId = "vault-a",
  throwOnLocalStorage = false,
  throwOnAdapter = false,
} = {}) {
  const calls = [];
  const app = {
    appId,
    loadLocalStorage(key) {
      calls.push(`ls:${key}`);
      if (throwOnLocalStorage) throw new Error("storage unavailable");
      return store[key];
    },
    saveLocalStorage() {
      assert.fail("unexpected saveLocalStorage write");
    },
    vault: {
      configDir,
      adapter: {
        async exists(filePath) {
          calls.push(`exists:${filePath}`);
          if (throwOnAdapter) throw new Error("adapter exists failed");
          return Object.prototype.hasOwnProperty.call(files, filePath);
        },
        async read(filePath) {
          calls.push(`read:${filePath}`);
          if (throwOnAdapter) throw new Error("adapter read failed");
          if (!Object.prototype.hasOwnProperty.call(files, filePath)) {
            throw new Error(`ENOENT: ${filePath}`);
          }
          return files[filePath];
        },
        async write() {
          assert.fail("unexpected adapter.write");
        },
      },
    },
  };
  return { app, calls };
}

test("wrappedCache only returns true for cross-format envelopes", () => {
  assert.equal(wrappedCache(null), false);
  assert.equal(wrappedCache(undefined), false);
  assert.equal(wrappedCache(""), false);
  assert.equal(wrappedCache('{"broken"'), false);
  assert.equal(wrappedCache('"plain-string"'), false);
  assert.equal(wrappedCache("123"), false);
  assert.equal(wrappedCache("true"), false);
  assert.equal(wrappedCache("[]"), false);
  assert.equal(wrappedCache("null"), false);
  assert.equal(wrappedCache('{"A.md":{"hash":"abc","mtime":1,"size":7}}'), false);
  assert.equal(
    wrappedCache('{"format":"hash","rows":"hash","generation":"a","checksum":"b"}'),
    false,
  );

  assert.equal(
    wrappedCache('{"format":"fns-map-1","generation":10,"rows":"{}","checksum":"x"}'),
    true,
  );
  assert.equal(wrappedCache('{"format":"fns-map-1","rows":{}}'), true);
  assert.equal(
    wrappedCache('{"schema":2,"confirmationTracked":true,"entries":{}}'),
    true,
  );
  assert.equal(wrappedCache({ schema: 1, entries: {} }), true);
});

test("genuine 2.5.1 vault with plain maps, corrupt JSON, or transient read errors is not blocked", async () => {
  const { app: emptyApp, calls: emptyCalls } = createMockApp();
  assert.equal(await incompatibleSyncState(emptyApp, { localStorage: null }), false);
  assert.ok(!emptyCalls.some((k) => /apiToken|apiUrl|pending/.test(k)));

  const { app: plainApp } = createMockApp({
    store: {
      "fns-fileHashMap": '{"A.md":{"hash":"abc","mtime":1,"size":7}}',
      "fns-syncHashMap": '{"format":"hash","rows":"hash","generation":"a","checksum":"b"}',
      "fns-configHashMap": '{"plugins/foo/data.json":{"hash":"xyz"}}',
    },
    files: {
      ".custom/plugins/fast-note-sync/fileHashMap.json": '{"A.md":{"hash":"abc","mtime":1,"size":7}}',
      ".custom/plugins/fast-note-sync/syncHashMap.json": '{"A.md":"abc"}',
      ".custom/plugins/fast-note-sync/configHashMap.json": '{"app.json":{"hash":"123"}}',
      ".custom/plugins/fast-note-sync/data.json": '{"syncEnabled":true,"syncExcludeFolders":"tmp"}',
    },
  });
  assert.equal(await incompatibleSyncState(plainApp, { localStorage: null }), false);

  const { app: corruptApp } = createMockApp({
    store: {
      "fns-fileHashMap": '{"broken"',
      "fns-syncHashMap": '"primitive-string"',
      "fns-configHashMap": "[]",
    },
    files: {
      ".custom/plugins/fast-note-sync/fileHashMap.json": "{truncated",
      ".custom/plugins/fast-note-sync/data.json": "{broken",
    },
  });
  assert.equal(await incompatibleSyncState(corruptApp, { localStorage: null }), false);

  const { app: transientLsErr } = createMockApp({ throwOnLocalStorage: true });
  assert.equal(await incompatibleSyncState(transientLsErr, { localStorage: null }), false);

  const { app: transientAdapterErr } = createMockApp({ throwOnAdapter: true });
  assert.equal(await incompatibleSyncState(transientAdapterErr, { localStorage: null }), false);

  const { app: otherVaultPart } = createMockApp({ appId: "vault-a" });
  assert.equal(
    await incompatibleSyncState(otherVaultPart, {
      localStorage: makeStorage({ "vault-b-fns-hash-part-v1-0": "{}" }),
    }),
    false,
  );
});

test("detects cross-format localStorage keys, envelopes, and per-bucket partition keys", async () => {
  for (const store of [
    { "fns-hash-schema": "2" },
    { "fns-hash-revisions-v2": '{"fileHashMap":1}' },
    { "fns-hash-parts-v1": [0, 3] },
    { "fns-hash-part-v1-0": '{"entries":{}}' },
    { "fns-syncHashMap": '{"format":"fns-map-1","generation":10,"rows":"{}","checksum":"x"}' },
    { "fns-fileHashMap": '{"format":"fns-map-1","rows":{}}' },
    { "fns-configHashMap": '{"schema":2,"confirmationTracked":true,"entries":{}}' },
    // Corrupt plain cache in one key does not hide a cross-format marker in another key.
    { "fns-fileHashMap": '{"broken"', "fns-hash-schema": "2" },
  ]) {
    const { app, calls } = createMockApp({ store });
    assert.equal(await incompatibleSyncState(app, { localStorage: null }), true);
    assert.ok(!calls.some((k) => /apiToken|apiUrl|pending/.test(k)));
  }

  const { app: unprefixedPartApp } = createMockApp({ appId: "vault-a" });
  assert.equal(
    await incompatibleSyncState(unprefixedPartApp, {
      localStorage: makeStorage({ "fns-hash-part-v1-7": "{}" }),
    }),
    true,
  );

  const { app: prefixedPartApp } = createMockApp({ appId: "vault-a" });
  assert.equal(
    await incompatibleSyncState(prefixedPartApp, {
      localStorage: makeStorage({ "vault-a-fns-hash-part-v1-12": "{}" }),
    }),
    true,
  );
});

test("detects fns-sync-rules.json, wrapped disk mirrors, and syncListMode in plugin data", async () => {
  const { app: rulesApp, calls: rulesCalls } = createMockApp({
    files: { ".custom/fns-sync-rules.json": '{"version":1}' },
  });
  assert.equal(await incompatibleSyncState(rulesApp, { localStorage: null }), true);
  assert.ok(rulesCalls.includes("exists:.custom/fns-sync-rules.json"));

  const { app: pluginMirrorApp } = createMockApp({
    files: {
      ".custom/plugins/fast-note-sync/syncHashMap.json":
        '{"format":"fns-map-1","generation":4,"rows":"{}","checksum":"abc"}',
    },
  });
  assert.equal(await incompatibleSyncState(pluginMirrorApp, { localStorage: null }), true);

  const { app: renamedPluginMirrorApp } = createMockApp({
    files: {
      ".custom/plugins/custom-folder/fileHashMap.json":
        '{"schema":2,"confirmationTracked":true,"entries":{}}',
    },
  });
  assert.equal(
    await incompatibleSyncState(renamedPluginMirrorApp, {
      pluginDir: ".custom/plugins/custom-folder",
      localStorage: null,
    }),
    true,
  );

  const { app: configDirMirrorApp } = createMockApp({
    files: {
      ".custom/configHashMap.json":
        '{"schema":2,"entries":{}}',
    },
  });
  assert.equal(await incompatibleSyncState(configDirMirrorApp, { localStorage: null }), true);

  const { app: dataParamApp } = createMockApp();
  assert.equal(
    await incompatibleSyncState(dataParamApp, {
      pluginData: { syncEnabled: true, syncListMode: "whitelist" },
      localStorage: null,
    }),
    true,
  );

  const { app: dataDiskApp } = createMockApp({
    files: {
      ".custom/plugins/fast-note-sync/data.json": '{"syncEnabled":true,"syncListMode":"blacklist"}',
    },
  });
  assert.equal(await incompatibleSyncState(dataDiskApp, { localStorage: null }), true);

  // Transient localStorage error does not block detection of disk markers.
  const { app: lsErrWithMirror } = createMockApp({
    throwOnLocalStorage: true,
    files: {
      ".custom/plugins/fast-note-sync/fileHashMap.json":
        '{"format":"fns-map-1","generation":2,"rows":"{}"}',
    },
  });
  assert.equal(await incompatibleSyncState(lsErrWithMirror, { localStorage: null }), true);
});

function loadFastSyncHarness(guardImpl) {
  const sourcePath = path.resolve(import.meta.dirname, "..", "src", "main.ts");
  const code = ts.transpileModule(fs.readFileSync(sourcePath, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;

  const events = [];
  const stub = new Proxy(function () {}, {
    get: (_t, k) => (k === "prototype" ? {} : stub),
    apply: () => stub,
    construct: () => ({}),
  });

  const Notice = class {
    constructor(message, duration) {
      events.push({ type: "notice", message, duration });
    }
  };
  const LocalStorageManager = class {
    constructor() {
      events.push({ type: "LocalStorageManager" });
    }
    stopWatch() {
      events.push({ type: "stopWatch" });
    }
  };
  const HttpApiService = class {
    constructor() {
      events.push({ type: "HttpApiService" });
    }
  };
  const WebSocketManager = class {
    constructor() {
      events.push({ type: "WebSocketManager" });
    }
  };

  const moduleObj = { exports: {} };
  vm.runInNewContext(
    code,
    {
      module: moduleObj,
      exports: moduleObj.exports,
      console,
      window: {},
      require: (id) => {
        if (id === "obsidian") {
          return {
            Plugin: class {},
            Platform: { isMobile: false },
            Notice,
            addIcon: () => events.push({ type: "addIcon" }),
            normalizePath: (x) => x,
          };
        }
        if (id === "./lib/storage/transition_guard") {
          return { incompatibleSyncState: guardImpl };
        }
        if (id === "./lib/storage/local_storage_manager") {
          return { LocalStorageManager };
        }
        if (id === "./lib/api/http_api_service") {
          return { HttpApiService };
        }
        if (id === "./lib/sync/websocket_manager") {
          return { WebSocketManager };
        }
        if (id === "./lib/sync/operator") {
          return {
            handleSync: stub,
            cancelSync: () => events.push({ type: "cancelSync" }),
          };
        }
        if (id === "./lib/sync/operator_file") {
          return {
            clearAllTempChunks: stub,
            abortAllFileOperations: () => events.push({ type: "abortAllFileOperations" }),
            resetFileOperations: () => events.push({ type: "resetFileOperations" }),
          };
        }
        if (id === "./lib/utils/redact_log") {
          return {
            setDiagnosticRedactionContext: (ctx) =>
              events.push({ type: "setDiagnosticRedactionContext", ctx }),
          };
        }
        if (id === "./i18n/lang") {
          return { $: (key) => key };
        }
        if (id === "./lib/utils/helpers") {
          return new Proxy(
            {
              getPluginDir: () => ".obsidian/plugins/fast-note-sync",
              dump: () => {},
            },
            { get: (t, k) => (k in t ? t[k] : stub) },
          );
        }
        return new Proxy({}, { get: (_t, k) => (k === "__esModule" ? false : stub) });
      },
    },
    { filename: sourcePath },
  );

  return { FastSync: moduleObj.exports.default, events };
}

test("FastSync onload/onunload blocks incompatible state and guards async unload races", async () => {
  // 1. Blocked startup pauses before manager creation and keeps onunload/onExternalSettingsChange inert.
  {
    const guardArgs = [];
    const { FastSync, events } = loadFastSyncHarness(async (app, options) => {
      guardArgs.push({ app, options });
      return true;
    });
    const plugin = new FastSync();
    plugin.app = { vault: { configDir: ".obsidian" }, workspace: { onLayoutReady() {} } };
    plugin.manifest = { id: "fast-note-sync" };
    plugin.loadData = async () => ({ syncListMode: "whitelist" });
    let loadSettingsCalls = 0;
    plugin.loadSettings = async () => {
      loadSettingsCalls++;
    };

    await plugin.onload();
    assert.equal(guardArgs.length, 1);
    assert.equal(guardArgs[0].options.pluginDir, ".obsidian/plugins/fast-note-sync");
    assert.equal(guardArgs[0].options.pluginId, "fast-note-sync");
    assert.deepEqual(guardArgs[0].options.pluginData, { syncListMode: "whitelist" });
    assert.deepEqual(events, [
      { type: "notice", message: "ui.sync.transition_blocked", duration: 0 },
    ]);
    assert.equal(loadSettingsCalls, 0);

    await plugin.onExternalSettingsChange();
    assert.equal(loadSettingsCalls, 0);

    plugin.onunload();
    assert.equal(events.length, 1, "onunload must skip teardown when startup was blocked");
  }

  // 2. Async race: onunload fires while incompatibleSyncState is pending and resolves false.
  {
    let resolveGuard;
    const { FastSync, events } = loadFastSyncHarness(
      () => new Promise((resolve) => { resolveGuard = resolve; }),
    );
    const plugin = new FastSync();
    plugin.app = { vault: { configDir: ".obsidian" }, workspace: { onLayoutReady() {} } };
    plugin.manifest = { id: "fast-note-sync" };
    plugin.loadData = async () => ({ syncEnabled: true });
    let loadSettingsCalls = 0;
    plugin.loadSettings = async () => {
      loadSettingsCalls++;
    };

    const loadPromise = plugin.onload();
    await new Promise((r) => setTimeout(r, 0));
    plugin.onunload();
    assert.deepEqual(events, [], "onunload during pending guard must not tear down");

    resolveGuard(false);
    await loadPromise;
    assert.deepEqual(events, [], "onload must abort initialization after unload race");
    assert.equal(loadSettingsCalls, 0);

    await plugin.onExternalSettingsChange();
    assert.equal(loadSettingsCalls, 0);
  }

  // 3. Async race: onunload fires while loadData is pending.
  {
    let resolveLoadData;
    let guardCalled = false;
    const { FastSync, events } = loadFastSyncHarness(async () => {
      guardCalled = true;
      return false;
    });
    const plugin = new FastSync();
    plugin.app = { vault: { configDir: ".obsidian" }, workspace: { onLayoutReady() {} } };
    plugin.manifest = { id: "fast-note-sync" };
    plugin.loadData = () => new Promise((resolve) => { resolveLoadData = resolve; });

    const loadPromise = plugin.onload();
    plugin.onunload();
    resolveLoadData({ syncEnabled: true });
    await loadPromise;
    assert.equal(guardCalled, false);
    assert.deepEqual(events, []);
  }

  // 4. Async race: onunload fires while guard is pending and resolves true -> no stale Notice.
  {
    let resolveGuard;
    const { FastSync, events } = loadFastSyncHarness(
      () => new Promise((resolve) => { resolveGuard = resolve; }),
    );
    const plugin = new FastSync();
    plugin.app = { vault: { configDir: ".obsidian" }, workspace: { onLayoutReady() {} } };
    plugin.manifest = { id: "fast-note-sync" };
    plugin.loadData = async () => null;

    const loadPromise = plugin.onload();
    await new Promise((r) => setTimeout(r, 0));
    plugin.onunload();
    resolveGuard(true);
    await loadPromise;
    assert.deepEqual(events, []);
  }

  // 5. Compatible startup succeeds and subsequent onunload runs normal teardown.
  {
    const { FastSync, events } = loadFastSyncHarness(async () => false);
    const plugin = new FastSync();
    plugin.app = { vault: { configDir: ".obsidian" }, workspace: { onLayoutReady() {} } };
    plugin.manifest = { id: "fast-note-sync" };
    plugin.loadData = async () => ({ syncEnabled: true });
    plugin.setupProgressTracker = () => {};
    plugin.loadSettings = async () => {
      // Stop right after core managers are instantiated to assert initialization occurred.
      throw new Error("STOP_AFTER_INIT");
    };
    plugin.reloadServices = async () => {};
    plugin.updateStatusBar = () => {};

    await assert.rejects(() => plugin.onload(), /STOP_AFTER_INIT/);
    assert.ok(events.some((e) => e.type === "LocalStorageManager"));
    assert.ok(events.some((e) => e.type === "HttpApiService"));
    assert.ok(events.some((e) => e.type === "WebSocketManager"));

    plugin.onunload();
    assert.ok(events.some((e) => e.type === "cancelSync"));
    assert.ok(events.some((e) => e.type === "abortAllFileOperations"));
    assert.ok(events.some((e) => e.type === "setDiagnosticRedactionContext" && e.ctx === null));
  }
});
