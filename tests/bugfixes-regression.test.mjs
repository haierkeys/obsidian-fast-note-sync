import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";
import { proto } from "../src/pb/v1/sync.js";

const root = path.resolve(import.meta.dirname, "..");

function normalizePath(p) {
  const parts = String(p).replace(/\\/g, "/").split("/");
  const out = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return out.join("/");
}

function transpile(relPath) {
  const sourcePath = path.join(root, relPath);
  const source = fs.readFileSync(sourcePath, "utf8");
  return ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: sourcePath,
  }).outputText;
}

function loadModule(relPath, requireStub, extraGlobals = {}) {
  const module = { exports: {} };
  const windowObj = {
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  };
  vm.runInNewContext(
    transpile(relPath),
    {
      require: requireStub,
      module,
      exports: module.exports,
      console,
      window: windowObj,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      URL,
      URLSearchParams,
      TextEncoder,
      TextDecoder,
      Uint8Array,
      ArrayBuffer,
      ...extraGlobals,
    },
    { filename: path.join(root, relPath) },
  );
  return module.exports;
}

const helpersRequireStub = (id) => {
  switch (id) {
    case "obsidian":
      return {
        Notice: class { setMessage() {} hide() {} },
        normalizePath,
        TFolder: class {},
        Platform: { isMobile: false },
        App: class {},
      };
    case "../../i18n/lang":
      return { $: (key) => key };
    case "../../main":
      return {};
    case "../sync/sync_log_manager":
      return { SyncLogManager: { getInstance: () => ({ addOrUpdateLog: () => undefined }) } };
    case "../helpers_obsidian_bypass":
      return {
        nativeFetch: () => undefined,
        vaultDelete: () => undefined,
        dump: () => undefined,
        dumpError: () => undefined,
        setLogEnabled: () => undefined,
        logLevel: () => undefined,
      };
    default:
      throw new Error(`Unexpected require in helpers: ${id}`);
  }
};

const helpers = loadModule("src/lib/utils/helpers.ts", helpersRequireStub, {
  activeDocument: undefined,
  crypto: { getRandomValues: (a) => a },
});

// =========================================================================
// 1. helpers.ts: path matching, redirect downgrade, version, safeStringify, rules clone, debounce
// =========================================================================
{
  // Literal boundary matching: "note" must NOT match "notes/a.md"
  assert.equal(helpers.isPathOrSubPathMatch("note", "note"), true);
  assert.equal(helpers.isPathOrSubPathMatch("note/a.md", "note"), true);
  assert.equal(helpers.isPathOrSubPathMatch("notes/a.md", "note"), false);
  assert.equal(helpers.isPathOrSubPathMatch("a|b.md", "a|b.md"), true);
  assert.equal(helpers.isPathOrSubPathMatch("other/b.md", "a|b.md"), false);

  // Regex alternation must be anchored as ^(?:foo|bar)
  assert.equal(helpers.isPathMatch("work/sidebar.md", "foo|bar"), false);
  assert.equal(helpers.isPathMatch("bar/test.md", "foo|bar"), true);
  assert.equal(helpers.isPathMatch("foo\\sub.md", "foo/sub"), true);

  // Redirect security: block https -> http downgrade & non-http protocols
  assert.equal(helpers.isAllowedRedirect("https://sync.example.com/a", "https://sync.example.com/b", ""), true);
  assert.equal(helpers.isAllowedRedirect("https://sync.example.com/a", "http://sync.example.com/b", ""), false);
  assert.equal(helpers.isAllowedRedirect("http://sync.example.com/a", "https://sync.example.com/b", ""), true);
  assert.equal(helpers.isAllowedRedirect("https://sync.example.com/a", "javascript:alert(1)", ""), false);

  // SemVer comparison with leading v and prerelease
  assert.equal(helpers.isVersionNew("1.20.10", "v1.20.12"), true);
  assert.equal(helpers.isVersionNew("v1.20.12", "1.20.10"), false);
  assert.equal(helpers.isVersionNew("1.20.12-alpha", "1.20.12"), true);
  assert.equal(helpers.isVersionNew("1.20.12", "1.20.12-alpha"), false);

  // safeStringify preserves Error details (PR #301)
  const errStr = helpers.safeStringify(new Error("boom-details"));
  assert.match(errStr, /boom-details/);
  assert.notEqual(errStr, "{}");

  // parseRules returns cloned objects so mutating returned rule does NOT poison cache
  const raw = JSON.stringify([{ pattern: "secret/", caseSensitive: false }]);
  const rules1 = helpers.parseRules(raw);
  rules1[0].pattern = "mutated/";
  const rules2 = helpers.parseRules(raw);
  assert.equal(rules2[0].pattern, "secret/");

  // getDirName and formatFileSize edge cases
  assert.equal(helpers.getDirName("a/b/c.md"), "a/b");
  assert.equal(helpers.getDirName("a\\b\\c.md"), "a/b");
  assert.equal(helpers.getDirName("root.md"), "");
  assert.equal(helpers.formatFileSize(-5), "0 B");
  assert.equal(helpers.formatFileSize(0), "0 B");
  assert.equal(helpers.formatFileSize(0.5), "0.5 B");

  // debounce().cancel() prevents scheduled execution
  let count = 0;
  const deb = helpers.debounce(() => { count++; }, 20);
  deb();
  deb.cancel();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(count, 0);
}

// =========================================================================
// 2. RuntimeConfig: case-insensitive HTTPS -> wss & trailing slash strip
// =========================================================================
{
  const { RuntimeConfig } = loadModule("src/lib/sync/runtime_config.ts", () => ({}));
  const rc = new RuntimeConfig();
  rc.update("HTTPS://Sync.Example.com:8443///");
  assert.equal(rc.runApi, "HTTPS://Sync.Example.com:8443");
  assert.equal(rc.runWsApi, "wss://Sync.Example.com:8443");
  rc.update("HTTP://127.0.0.1:9000/");
  assert.equal(rc.runApi, "HTTP://127.0.0.1:9000");
  assert.equal(rc.runWsApi, "ws://127.0.0.1:9000");
}

// =========================================================================
// 3. ConcurrencyLimiter: clear() zombie-key fix, same-key re-entry, fifoGroups
// =========================================================================
{
  const { ConcurrencyLimiter } = loadModule("src/lib/sync/concurrency_limiter.ts", (id) => {
    if (id === "../utils/helpers") return helpers;
    return {};
  });
  const plugin = {
    settings: { concurrencyControlEnabled: true, maxConcurrentUploads: 1 },
  };
  const limiter = new ConcurrencyLimiter(plugin);

  // Same-key re-entry (fileModify -> receiveFileUpload) must NOT deadlock even with max=1
  assert.equal(await limiter.waitForSlot("img/a.png"), true);
  assert.equal(await limiter.waitForSlot("img/a.png", false, 10), true);

  // Queue a second task, then clear() on disconnect
  const queuedPromise = limiter.waitForSlot("img/b.png");
  limiter.clear();
  const acquiredAfterClear = await queuedPromise;
  assert.equal(acquiredAfterClear, false, "Cancelled waiter must resolve false");
  assert.equal(limiter.activeKeys.size, 0, "clear() must NOT re-insert cancelled keys into activeKeys");
  assert.equal(limiter.queue.length, 0);

  // Separate fifo groups don't collide
  plugin.settings.maxConcurrentUploads = 2;
  assert.equal(await limiter.waitForSlot("n1.md", true, 0, "note"), true);
  assert.equal(await limiter.waitForSlot("f1.png", true, 0, "file"), true);
  limiter.releaseSlot(undefined, "file");
  assert.equal(limiter.activeKeys.size, 1);
  assert.equal(limiter.activeKeys.has("n1.md"), true);
  limiter.releaseSlot(undefined, "note");
  assert.equal(limiter.activeKeys.size, 0);
}

// =========================================================================
// 4. LockManager: FIFO Promise mutex serialization (never silently drops under contention)
// =========================================================================
{
  const { LockManager } = loadModule("src/lib/sync/lock_manager.ts", (id) => {
    if (id === "../utils/helpers") return helpers;
    return {};
  });
  const lm = new LockManager();
  const order = [];
  const p1 = lm.withLock("doc.md", async () => {
    order.push("start-1");
    await new Promise((r) => setTimeout(r, 30));
    order.push("end-1");
    return 1;
  });
  const p2 = lm.withLock("doc.md", async () => {
    order.push("start-2");
    order.push("end-2");
    return 2;
  });
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1, 1);
  assert.equal(r2, 2);
  assert.deepEqual(order, ["start-1", "end-1", "start-2", "end-2"]);
}

// =========================================================================
// 5. SyncState: ghost conflict pruning & dropConflict (PR #307 / Issue #261)
// =========================================================================
{
  const { SyncState } = loadModule("src/lib/sync/sync_state.ts", (id) => {
    if (id === "obsidian") return { normalizePath };
    return {};
  });
  const state = new SyncState();
  state.conflictedPaths.add("exists.md");
  state.conflictedPaths.add("deleted.md");
  const pruned = state.pruneMissingConflicts((p) => p === "exists.md", normalizePath);
  assert.deepEqual(Array.from(pruned), ["deleted.md"]);
  assert.equal(state.conflictedPaths.has("exists.md"), true);
  assert.equal(state.conflictedPaths.has("deleted.md"), false);

  let persisted = 0;
  let refreshed = 0;
  assert.equal(state.dropConflict("exists.md", () => { persisted++; }, () => { refreshed++; }), true);
  assert.equal(persisted, 1);
  assert.equal(refreshed, 1);
  assert.equal(state.conflictedPaths.size, 0);
}

// =========================================================================
// 6. SyncProgressTracker: forceComplete -> 'idle', cap at 99%, stagnation skip when next page arrived
// =========================================================================
{
  const { SyncProgressTracker } = loadModule("src/lib/sync/sync_progress_tracker.ts", (id) => {
    if (id === "../utils/helpers") return helpers;
    return {};
  });
  const tracker = new SyncProgressTracker();
  tracker.reset(["note"]);
  tracker.setDownloadTotal("note", 2);
  tracker.recordPageProgress("note", 0, 1, false);
  tracker.recordCompleted("note", 0);
  // Page 1 arrived (still processing) -> stagnation check must NOT resend page 0 ACK
  tracker.recordPageProgress("note", 1, 1, false);
  let ackCount = 0;
  tracker.onPageComplete = () => { ackCount++; };
  tracker.onStagnationTimeout("note");
  assert.equal(ackCount, 0, "Must not resend ACK while next page is already in flight");

  tracker.forceComplete();
  assert.equal(tracker.getPhase(), "idle");
  tracker.dispose();
}

// =========================================================================
// 7. i18n/lang.ts: regional fallback + all 5 locales contain ui.conflict.diff_skipped & no raw <b>
// =========================================================================
{
  const loadLocale = (file) => loadModule(`src/i18n/locales/${file}`, () => ({})).default;
  const en = loadLocale("en.ts");
  const zhCN = loadLocale("zh-CN.ts");
  const zhTW = loadLocale("zh-TW.ts");
  const ja = loadLocale("ja.ts");
  const ko = loadLocale("ko.ts");

  for (const [name, dict] of [["en", en], ["zh-CN", zhCN], ["zh-TW", zhTW], ["ja", ja], ["ko", ko]]) {
    assert.ok(dict["ui.conflict.diff_skipped"], `${name} missing ui.conflict.diff_skipped`);
    assert.ok(dict["ui.conflict.offline_error"], `${name} missing ui.conflict.offline_error`);
    assert.ok(dict["ui.conflict.file_missing"], `${name} missing ui.conflict.file_missing`);
    assert.doesNotMatch(dict["setting.support.issue_notice"] || "", /<b>/i, `${name} issue_notice has raw <b>`);
  }

  let currentLocale = "zh-HK";
  const langMod = loadModule("src/i18n/lang.ts", (id) => {
    if (id === "obsidian") return { moment: { locale: () => currentLocale } };
    if (id.endsWith("/en")) return { __esModule: true, default: en };
    if (id.endsWith("/zh-CN")) return { __esModule: true, default: zhCN };
    if (id.endsWith("/zh-TW")) return { __esModule: true, default: zhTW };
    if (id.endsWith("/ja")) return { __esModule: true, default: ja };
    if (id.endsWith("/ko")) return { __esModule: true, default: ko };
    throw new Error(`Unexpected require in lang.ts: ${id}`);
  });
  assert.equal(langMod.$("ui.conflict.resolve_btn"), zhTW["ui.conflict.resolve_btn"]);
  currentLocale = "zh";
  assert.equal(langMod.$("ui.conflict.resolve_btn"), zhCN["ui.conflict.resolve_btn"]);
  currentLocale = "ja-JP";
  assert.equal(langMod.$("ui.conflict.resolve_btn"), ja["ui.conflict.resolve_btn"]);
  currentLocale = "fr-FR";
  assert.equal(langMod.$("ui.conflict.resolve_btn"), en["ui.conflict.resolve_btn"]);
}

// =========================================================================
// 8. operator_config.ts: readonlySyncEnabled blocks receiveConfigUpload (#275) & configShouldSyncFile (#278)
// =========================================================================
{
  const opConfig = loadModule("src/lib/sync/operator_config.ts", (id) => {
    switch (id) {
      case "obsidian":
        return { normalizePath, Notice: class {}, TFile: class {} };
      case "../utils/helpers":
        return helpers;
      case "./sync_log_manager":
        return { SyncLogManager: { getInstance: () => ({ addLog: () => undefined }) } };
      case "../../i18n/lang":
        return { $: (k) => k };
      case "../../main":
        return {};
      case "./operator":
        return { handleSync: () => undefined };
      default:
        throw new Error(`Unexpected require in operator_config: ${id}`);
    }
  });

  let sendCalls = 0;
  let completedCalls = 0;
  const fakePlugin = {
    manifest: { id: "fast-note-sync", dir: ".obsidian/plugins/fast-note-sync" },
    settings: {
      configSyncEnabled: true,
      readonlySyncEnabled: true,
      syncExcludeFolders: "",
      syncExcludeExtensions: "",
      syncExcludeWhitelist: "",
      configSyncOtherDirs: JSON.stringify([{ pattern: ".agents/", caseSensitive: false }]),
    },
    app: {
      vault: { configDir: ".obsidian", adapter: { exists: async () => true, stat: async () => ({ mtime: 1, size: 2 }) } },
    },
    localStorageManager: { syncPathPrefix: "_localStorage/" },
    websocket: { SendMessage: async () => { sendCalls++; return true; } },
    recordSyncCompleted: () => { completedCalls++; },
    addIgnoredConfigFile: () => undefined,
    removeIgnoredConfigFile: () => undefined,
  };

  await opConfig.receiveConfigUpload({ path: ".obsidian/app.json", pageIndex: 0 }, fakePlugin);
  assert.equal(sendCalls, 0, "readonlySyncEnabled must block receiveConfigUpload");
  assert.equal(completedCalls, 1, "readonlySyncEnabled must still complete the page task");

  assert.equal(opConfig.configShouldSyncFile(".obsidian/plugins/offline-spellchecker/en.dict", fakePlugin), true);
  assert.equal(opConfig.configShouldSyncFile(".obsidian/plugins/offline-spellchecker/en.aff", fakePlugin), true);
  assert.equal(opConfig.configShouldSyncFile(".agents/rules.md", fakePlugin), true);
  assert.equal(opConfig.configShouldSyncFile(".agents/image.png", fakePlugin), false, "binary files must not be sent via UTF-8 SettingSync");
  assert.equal(opConfig.configShouldSyncFile(".obsidian/plugins/fast-note-sync/data.json", fakePlugin), false);
}

// =========================================================================
// 9. FileCloudPreview: relative Markdown path resolution (#265) & dot-in-folder extension
// =========================================================================
{
  const previewMod = loadModule("src/lib/storage/file_cloud_preview.ts", (id) => {
    switch (id) {
      case "obsidian":
        return {
          MarkdownRenderChild: class {},
          MarkdownView: class {},
          Platform: { isMobile: false },
          editorInfoField: {},
          loadPdfJs: async () => ({}),
          normalizePath,
          parseLinktext: (s) => ({ path: s, subpath: "" }),
          requestUrl: async () => ({}),
          setIcon: () => undefined,
        };
      case "@codemirror/view":
        return { ViewPlugin: { fromClass: () => ({}) } };
      case "../utils/helpers":
        return helpers;
      case "../utils/types":
        return { CLIENT_TYPE: "ObsidianPlugin" };
      case "../../i18n/lang":
        return { $: (k) => k };
      default:
        throw new Error(`Unexpected require in file_cloud_preview: ${id}`);
    }
  });

  const plugin = {
    registerMarkdownPostProcessor: () => undefined,
    registerEditorExtension: () => undefined,
    runApi: "https://sync.example.com/",
    settings: {
      cloudPreviewEnabled: true,
      cloudPreviewTypeRestricted: true,
      cloudPreviewRemoteUrl: "",
      cloudPreviewDynamicAttachment: false,
      api: "https://old.example.com",
      apiToken: "tok123",
      vault: "MyVault",
    },
    app: {
      vault: {
        getConfig: () => "_attachments",
      },
    },
  };
  const preview = new previewMod.FileCloudPreview(plugin);
  const url = await preview.getCloudUrl("../_attachments/example.png", "02-Notes/test.md");
  assert.ok(url && url.startsWith("https://sync.example.com/api/file?"), "Must use runApi without double slash");
  assert.match(url, /path=_attachments%2Fexample\.png/, "Must resolve relative path against note directory");

  // Folder containing a dot should not confuse extension detection
  const noExtUrl = await preview.getCloudUrl("v1.0/README", "index.md");
  assert.equal(noExtUrl, null, "Extensionless file in dotted folder should not match preview media types");
}

// =========================================================================
// 10. ConfigManager.flushPendingChanges drains concurrent arrivals without stranding
// =========================================================================
{
  const processed = [];
  let injectedSecond = false;
  let cmInstance = null;
  const cmMod = loadModule("src/lib/sync/config_manager.ts", (id) => {
    switch (id) {
      case "obsidian":
        return { normalizePath };
      case "../utils/helpers":
        return {
          ...helpers,
          configAddPathExcluded: () => undefined,
          configIsPathExcluded: () => false,
          isPathInConfigSyncDirs: () => true,
          getConfigSyncCustomDirs: () => [],
          getPluginDir: () => ".obsidian/plugins/fast-note-sync",
        };
      case "./operator_config":
        return {
          configModify: async (p) => {
            processed.push(p);
            if (!injectedSecond) {
              injectedSecond = true;
              await cmInstance.handleRawEvent(".obsidian/second.json", false);
            }
          },
          configDelete: async () => undefined,
          configAllPaths: async () => [],
          configShouldSyncFile: () => true,
        };
      default:
        throw new Error(`Unexpected require in config_manager: ${id}`);
    }
  });

  const plugin = {
    isSyncing: false,
    ignoredConfigFiles: new Set(),
    lastSyncPathDeleted: new Set(),
    settings: { configSyncEnabled: true, manualSyncEnabled: false, readonlySyncEnabled: false },
    websocket: { isAuth: true },
    app: {
      vault: {
        configDir: ".obsidian",
        adapter: {
          exists: async () => true,
          stat: async () => ({ type: "file", mtime: 100, size: 10 }),
          read: async () => "[]",
        },
      },
    },
  };
  cmInstance = new cmMod.ConfigManager(plugin);
  await cmInstance.handleRawEvent(".obsidian/first.json", false);
  assert.deepEqual(processed, [".obsidian/first.json", ".obsidian/second.json"]);
}

// =========================================================================
// 11. operator_note.noteModify: same-ms same-size edit computes real contentHash (no stale cache corruption)
// =========================================================================
{
  class FakeTFile {
    constructor(path, stat) {
      this.path = path;
      this.stat = stat;
    }
  }
  const sentMessages = [];
  const opNote = loadModule("src/lib/sync/operator_note.ts", (id) => {
    switch (id) {
      case "obsidian":
        return { TFile: FakeTFile, TAbstractFile: class {}, normalizePath };
      case "../utils/helpers":
        return {
          ...helpers,
          isPathExcluded: () => false,
          getSafeCtime: (s) => s.ctime || 0,
          vaultDelete: async () => undefined,
          checkAndNotifyCaseConflict: () => false,
          getPluginDir: () => ".obsidian/plugins/fast-note-sync",
          ensureParentFolder: async () => undefined,
          showSyncNotice: () => undefined,
        };
      case "./sync_log_manager":
        return { SyncLogManager: { getInstance: () => ({ addLog: () => undefined }) } };
      case "../../i18n/lang":
        return { $: (k) => k };
      default:
        throw new Error(`Unexpected require in operator_note: ${id}`);
    }
  });

  const sharedMtime = Date.now();
  let diskContent = "- [ ] Buy milk";
  const oldHash = helpers.hashContent(diskContent);
  // Same byte length, same mtime (e.g. toggling checkbox within same ms tick)
  diskContent = "- [x] Buy milk";
  const newHash = helpers.hashContent(diskContent);
  assert.notEqual(oldHash, newHash);

  const file = new FakeTFile("Tasks.md", { ctime: sharedMtime, mtime: sharedMtime, size: diskContent.length });
  const fakePlugin = {
    settings: { syncEnabled: true, readonlySyncEnabled: false, vault: "TestVault" },
    isIgnoredFile: () => false,
    syncState: {
      conflictedPaths: new Set(),
      pendingNoteSendSnapshots: new Map(),
      pendingNotePushPaths: new Set(),
      pendingNotePushPageIndex: new Map(),
    },
    lockManager: { withLock: async (_k, fn) => await fn() },
    app: {
      vault: {
        getFileByPath: () => file,
        read: async () => diskContent,
      },
    },
    fileHashManager: {
      getPathHash: () => oldHash,
      getValidHash: () => oldHash, // Stale (mtime, size) cache hit!
      setFileHash: () => undefined,
    },
    lastSyncMtime: new Map([["Tasks.md", sharedMtime]]),
    concurrencyLimiter: {
      waitForSlot: async () => true,
      releaseSlot: () => undefined,
    },
    pendingNoteDeleteAcks: new Set(),
    pendingNoteModifies: new Map(),
    localStorageManager: { savePending: () => undefined, getMetadata: () => 0, setMetadata: () => undefined },
    websocket: {
      isAuth: true,
      SendMessage: async (action, data) => {
        sentMessages.push({ action, data });
        return true;
      },
    },
  };

  await opNote.noteModify(file, fakePlugin, true);
  assert.equal(sentMessages.length, 1, "Same-ms same-size edit must NOT be intercepted by stale hash cache");
  assert.equal(sentMessages[0].data.content, diskContent);
  assert.equal(sentMessages[0].data.contentHash, newHash, "Sent contentHash must match actual content, not stale cache");
  assert.equal(fakePlugin.pendingNoteModifies.get("Tasks.md"), newHash);
}

// =========================================================================
// 12. ShareIndicatorManager: non-array API response must not throw TypeError
// =========================================================================
{
  const shareMod = loadModule("src/lib/ui/share_indicator_manager.ts", (id) => {
    switch (id) {
      case "obsidian":
        return { setIcon: () => undefined, normalizePath };
      default:
        throw new Error(`Unexpected require in share_indicator_manager: ${id}`);
    }
  });

  const fakePlugin = {
    settings: { api: "http://127.0.0.1:19280", apiToken: "tok", sharedPaths: [], showShareIcon: false },
    websocket: { isAuth: true },
    api: { getSharePaths: async () => ({ unexpected: true }) },
    saveSettings: async () => undefined,
    app: {
      vault: { on: () => ({}) },
      workspace: { containerEl: { doc: { querySelectorAll: () => [] } } },
    },
    registerEvent: () => undefined,
  };
  const mgr = new shareMod.ShareIndicatorManager(fakePlugin);
  await mgr.syncWithServer(); // Must not throw "object is not iterable"
  mgr.updateSharedPaths(null);
  assert.equal(fakePlugin.settings.sharedPaths.length, 0);
}

// 13. Every sync batch carries the round's direction on both wire formats.
{
  const actions = loadModule("src/lib/sync/websocket_action.ts");
  const { enSendDTOToProtobuf } = loadModule("src/pb/protobuf_mapper.ts", id =>
    id === "./v1/sync" ? { proto } : actions);
  const { handleRequestSend } = loadModule("src/lib/sync/operator.ts", id => {
    if (id === "./websocket_action") return actions;
    if (id === "../utils/helpers") return helpers;
    return {};
  });

  for (const direction of [undefined, "pull", "push"]) {
    for (const [pipelineWindowUp, itemCount] of [[0, 3], [2, 3], [2, 0]]) {
      const sent = [];
      const websocket = new EventEmitter();
      websocket.SendMessage = async (action, payload) => {
        sent.push({ action, payload });
        websocket.emit(action + "BatchAck", payload);
        return true;
      };
      const plugin = {
        settings: { vault: "test", syncEnabled: true },
        syncState: { direction, activeSyncContext: "round", syncUpChunkNum: 1, pipelineWindowUp },
        folderSnapshotManager: { setFolderMtimes() {} },
        websocket,
      };
      const items = Array.from({ length: itemCount }, (_, i) => ({ path: "item" + i }));
      const common = { context: "round", lastTime: 0 };
      await handleRequestSend(plugin, "note",
        { ...common, notes: items, missingNotes: [] },
        { ...common, files: items, missingFiles: [] },
        {},
        { ...common, folders: items, missingFolders: [] });
      for (const action of ["FolderSync", "NoteSync", "FileSync"]) {
        const batches = sent.filter(entry => entry.action === action);
        assert.equal(batches.length, itemCount || 1);
        for (const [index, { payload }] of batches.entries()) {
          const packet = proto.v1.WSMessage.decode(enSendDTOToProtobuf(action, payload));
          assert.equal(packet.type, action);
          const decoded = proto.v1[action + "Request"].decode(packet.data);
          for (const msg of [JSON.parse(JSON.stringify(payload)), decoded]) {
            assert.equal(Object.hasOwn(msg, "direction"), direction !== undefined);
            assert.equal(msg.direction || undefined, direction);
            assert.equal(msg.context, "round");
            assert.equal(msg.batchIndex, index);
            assert.equal(msg.totalBatches, batches.length);
          }
        }
      }
    }
  }
}

// 14. Mirror cleanup requires a verified transfer and an unchanged source and target.
{
  class TFile {
    constructor(path) {
      this.path = path;
      this.extension = "md";
      this.stat = { mtime: 1, size: 4 };
    }
  }
  class TFolder {}
  const { prepareMirror } = loadModule("src/lib/sync/mirror.ts", id => {
    if (id === "obsidian") return { TFile, TFolder, normalizePath };
    if (id === "../utils/helpers") return {
      isFolderSyncPathExcluded: path => path.startsWith("private/"),
      hashContentAsync: async value => value,
    };
    if (id === "./sync_log_manager") return { SyncLogManager: { getInstance: () => ({addLog() {}}) } };
    return {};
  });
  for (const direction of ["push","pull"]) {
    const push = direction === "push";
    const entry = path => ({ path, revision:1, kind:"note", contentHash:"good", size:4 });
    const local = new Map(["keep.md", "private/hidden.md", ...(push ? [] : ["old.md"])].map(path => [path,new TFile(path)]));
    const remote = new Map(["keep.md", "private/hidden.md", ...(push ? ["old.md"] : [])].map(path => [path,entry(path)]));
    const vault = {
      getAllLoadedFiles: () => [...local.values()], getFileByPath: path => local.get(path),
      getAbstractFileByPath: path => local.get(path), read: async () => "good",
      adapter: { exists: async path => local.has(path), trashLocal: async path => local.delete(path) },
    };
    const p = {
      app: {vault, fileManager: {trashFile: async file => local.delete(file.path)}},
      settings:{vault:"demo",syncEnabled:true}, syncState:{activeSyncContext:"c",conflictedPaths:new Set()},
      api: {mirrorInventory: async kind => kind === "note" ? [...remote.values()].map(row => ({...row})) : [],
        removeMirrorItem: async item => remote.delete(item.path)}, fileHashManager:{removeFileHash() {}},
    };
    const plan = () => prepareMirror(p,"c",direction,[...local.keys()].map(path => ({path,contentHash:"good"})));
    await assert.rejects(prepareMirror(p,"c",direction,[]),/Incomplete scan/);
    let op = await plan();
    assert.equal(op.changes.size,0);
    p.syncState.activeSyncContext = null;
    await assert.rejects(op.finish(),/cancelled/);
    p.syncState.activeSyncContext = "c";
    op = await plan();
    remote.get("keep.md").contentHash = "bad";
    await assert.rejects(op.finish(),/changed|mismatch/);
    remote.get("keep.md").contentHash = "good";
    op = await plan();
    if (push) remote.get("old.md").revision++;
    else local.get("old.md").stat.mtime++;
    await assert.rejects(op.finish(),/Target changed/);
    assert.ok((push ? remote : local).has("old.md"));
    assert.equal((await (await plan()).finish()).note,1);
    assert.deepEqual([...local.keys()],["keep.md","private/hidden.md"]);
    assert.deepEqual([...remote.keys()],[...local.keys()]);
  }
}
console.log("bugfixes-regression.test.mjs: all 14 suites passed");
