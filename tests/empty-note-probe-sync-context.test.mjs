import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

// #205: the server's NoteRePush replies (NoteSyncModify / NoteSyncDelete) carry no context
// (ws_note.go NoteRePush responds directly via ToResponse). While a sync round is active,
// websocket_manager's context filter would otherwise discard those verdicts and the empty-note
// fix would never take effect. This test exercises the real handleStructuredMessage filter:
// verdicts for in-flight empty-note probes pass, other mismatched messages are still dropped,
// plain error replies release the probe, and onClose clears probes.
//
// #205：服务端 NoteRePush 的应答（NoteSyncModify / NoteSyncDelete）不带 context
// （ws_note.go 直接 ToResponse）。同步轮次进行中，websocket_manager 的 context 过滤会丢弃
// 这些结论，空白笔记修复将不生效。本测试直接验证真实 handleStructuredMessage 的过滤：
// 在途空白笔记探测的结论放行、其它 context 不匹配消息照常丢弃、普通错误回复释放在途
// 登记、onClose 清空探测。
const root = path.resolve(import.meta.dirname, "..");
const noop = () => undefined;

const transpile = (relPath) => {
  const absPath = path.join(root, relPath);
  return ts.transpileModule(fs.readFileSync(absPath, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    fileName: absPath,
  }).outputText;
};

function loadModule(relPath, requireStub, extraGlobals = {}) {
  const module = { exports: {} };
  const filename = path.join(root, relPath);
  vm.runInNewContext(transpile(relPath), {
    require: requireStub,
    module,
    exports: module.exports,
    console,
    setTimeout,
    clearTimeout,
    window: { setTimeout, clearTimeout, setInterval: () => 1, clearInterval: noop },
    TextDecoder,
    ...extraGlobals,
  }, { filename });
  return module.exports;
}

const WSAction = loadModule("src/lib/sync/websocket_action.ts", () => ({}));

// Shared probe-registry state backing the operator_note stubs.
const pendingProbePaths = new Set();
const calls = { release: [], clear: [], handled: [], startupSync: 0, startupFullSync: 0 };

const receiveOperators = new Map([
  ["NoteSyncModify", (payload) => calls.handled.push({ action: "NoteSyncModify", payload })],
  ["NoteSyncDelete", (payload) => calls.handled.push({ action: "NoteSyncDelete", payload })],
  ["NoteSyncMtime", (payload) => calls.handled.push({ action: "NoteSyncMtime", payload })],
]);

class WebSocketClientStub {
  constructor(plugin, options) {
    this.plugin = plugin;
    this.options = options;
    this.isAuth = false;
    this.activityCount = 0;
  }
  registerBinaryHandler(prefix, cb) {
    this.binaryPrefix = prefix;
    this.binaryHandler = cb;
  }
  notifyActivity() {
    this.activityCount++;
  }
  notifyStatusChange() {}
  SendMessage() {}
  Send() {}
}

const websocketRequireStub = (id) => {
  switch (id) {
    case "obsidian":
      return {
        moment: Object.assign(() => ({ format: () => "" }), { locale: () => "zh-cn" }),
        Platform: {},
        normalizePath: (p) => p,
      };
    case "./operator_file":
      return {
        handleFileChunkDownload: noop,
        BINARY_PREFIX_FILE_SYNC: "fs",
        clearUploadQueue: noop,
        receiveFileUploadSessionNotFound: noop,
        invalidateFileDownloads: noop,
      };
    case "../utils/helpers":
      return {
        dump: noop,
        addRandomParam: (v) => v,
        showSyncNotice: noop,
        getPluginDir: () => "",
        hashContent: (v) => String(v),
        safeStringify: (v) => {
          try {
            return JSON.stringify(v);
          } catch {
            return String(v);
          }
        },
      };
    case "../../pb/protobuf_mapper":
      return { enSendDTOToProtobuf: () => undefined, deReceivePacket: () => undefined };
    case "./operator":
      return {
        receiveOperators,
        startupSync: () => { calls.startupSync++; },
        startupFullSync: () => { calls.startupFullSync++; },
        settleAllBatchSendSessionsOnClose: noop,
      };
    case "./empty_note_probe":
      return {
        clearEmptyNoteProbes: (plugin) => {
          calls.clear.push(plugin);
          pendingProbePaths.clear();
        },
        releaseEmptyNoteProbe: (plugin, p) => {
          calls.release.push({ plugin, path: p });
          pendingProbePaths.delete(p);
        },
        isEmptyNoteProbePending: (_plugin, p) => pendingProbePaths.has(p),
      };
    case "./sync_runtime":
      return {
        getSyncRuntime: (plugin) => ({
          onDisconnect: () => {
            calls.clear.push(plugin);
            pendingProbePaths.clear();
          },
        }),
      };
    case "./conflict_manager":
      return { safeWriteConflictBackups: noop, markConflictPath: noop };
    case "./operator_note":
      return {};
    case "./sync_log_manager":
      return {
        SyncLogManager: {
          getInstance: () => ({
            logReceivedMessage: noop,
            logSentMessage: noop,
            addLog: noop,
            addOrUpdateLog: noop,
          }),
        },
      };
    case "./websocket_action":
      return WSAction;
    case "./websocket_client":
      return { WebSocketClient: WebSocketClientStub };
    case "../utils/types":
      return { CLIENT_TYPE: "obsidian" };
    case "../../i18n/lang":
      return { $: (key) => key };
    default:
      throw new Error(`Unexpected require in websocket_manager: ${id}`);
  }
};

const { WebSocketManager } = loadModule("src/lib/sync/websocket_manager.ts", websocketRequireStub);

function mkPlugin() {
  return {
    manifest: { version: "2.4.0" },
    settings: { vault: "v1", protobufEnabled: true, manualSyncEnabled: false, startupDelay: 0 },
    syncState: {
      activeSyncContext: "ctx-1",
      pipelineWindowUp: 0,
      pipelineWindowDown: 0,
      negotiated: false,
      pendingNotePushPageIndex: new Map(),
      pendingFilePushPageIndex: new Map(),
      pendingConfigPushPageIndex: new Map(),
      pendingSyncType: null,
      syncUpChunkNum: 100,
      syncDownChunkNum: 50,
    },
    isSyncing: true,
    isFirstSync: false,
    isSyncRequesting: false,
    currentSyncType: "auto",
    fileSyncTasks: { completed: 0 },
    pendingNoteModifies: new Map(),
    concurrencyLimiter: { clear: noop, releaseSlot: noop },
    recordSyncCompleted: noop,
    getClientName: () => "test",
  };
}

function reset() {
  pendingProbePaths.clear();
  calls.release.length = 0;
  calls.clear.length = 0;
  calls.handled.length = 0;
}

// 1. In-flight probe verdict NoteSyncModify/NoteSyncDelete with no context is allowed
//    through during an active sync round.
{
  reset();
  const plugin = mkPlugin();
  const manager = new WebSocketManager(plugin);
  pendingProbePaths.add("diary/today.md");

  manager.handleStructuredMessage(WSAction.NoteSyncModify, {
    code: 200,
    data: { path: "diary/today.md", contentHash: "abc" },
    context: undefined,
  });
  manager.handleStructuredMessage(WSAction.NoteSyncDelete, {
    code: 200,
    data: { path: "diary/today.md" },
    context: undefined,
  });

  assert.deepEqual(calls.handled.map((h) => h.action), ["NoteSyncModify", "NoteSyncDelete"], "probe verdicts must pass the context filter");
  assert.equal(calls.handled[0].payload.path, "diary/today.md");
  assert.equal(calls.handled[1].payload.path, "diary/today.md");
  assert.ok(manager.client.activityCount >= 2, "activity is recorded when the verdict is consumed");
}

// 2. A mismatched NoteSyncModify/NoteSyncDelete for a path without an in-flight probe is
//    still discarded (normal sync-context protection unchanged).
{
  reset();
  const plugin = mkPlugin();
  const manager = new WebSocketManager(plugin);
  pendingProbePaths.add("diary/today.md");

  manager.handleStructuredMessage(WSAction.NoteSyncModify, {
    code: 200,
    data: { path: "diary/other.md" },
    context: undefined,
  });
  manager.handleStructuredMessage(WSAction.NoteSyncDelete, {
    code: 200,
    data: { path: "notes/other.md" },
    context: "ctx-old",
  });

  assert.deepEqual(calls.handled, [], "non-probe mismatched messages are still dropped");
  assert.equal(manager.client.activityCount, 0);
}

// 3. Other action types are never allowed through just because the path is probing.
{
  reset();
  const plugin = mkPlugin();
  const manager = new WebSocketManager(plugin);
  pendingProbePaths.add("diary/today.md");

  manager.handleStructuredMessage(WSAction.NoteSyncMtime, {
    code: 200,
    data: { path: "diary/today.md", mtime: 123 },
    context: undefined,
  });
  manager.handleStructuredMessage(WSAction.NoteSyncModify, {
    code: 200,
    data: { path: "diary/today.md" },
    context: "ctx-other",
  });
  // matching message still processed when context matches
  manager.handleStructuredMessage(WSAction.NoteSyncMtime, {
    code: 200,
    data: { path: "diary/today.md", mtime: 123 },
    context: "ctx-1",
  });
  // no "path" field at all is never a probe verdict
  manager.handleStructuredMessage(WSAction.NoteSyncModify, {
    code: 200,
    data: {},
    context: undefined,
  });

  assert.equal(calls.handled.length, 1, "only the matching-context NoteSyncMtime is processed");
  assert.equal(calls.handled[0].action, "NoteSyncMtime");
  assert.equal(calls.handled[0].payload.path, "diary/today.md");
  assert.equal(calls.handled[0].payload.mtime, 123);
  assert.equal(calls.handled[0].payload.context, "ctx-1");
}

// 4. Matching context (normal flow) works regardless of probe state; no active context
//    also passes unchanged.
{
  reset();
  const plugin = mkPlugin();
  const manager = new WebSocketManager(plugin);

  manager.handleStructuredMessage(WSAction.NoteSyncModify, {
    code: 200,
    data: { path: "diary/normal.md" },
    context: "ctx-1",
  });
  plugin.syncState.activeSyncContext = null;
  manager.handleStructuredMessage(WSAction.NoteSyncModify, {
    code: 200,
    data: { path: "diary/another.md" },
    context: undefined,
  });

  assert.deepEqual(calls.handled.map((h) => h.payload.path), ["diary/normal.md", "diary/another.md"], "normal dispatch is unchanged");
}

// 5. Plain error reply carrying data.path releases the in-flight probe registration so a
//    later scan can query again.
{
  reset();
  const plugin = mkPlugin();
  const manager = new WebSocketManager(plugin);
  pendingProbePaths.add("diary/today.md");

  manager.handleStructuredMessage(WSAction.NoteSyncModify, {
    code: 500,
    message: "rejected",
    data: { path: "diary/today.md" },
    context: undefined,
  });

  assert.deepEqual(calls.release.map((r) => r.path), ["diary/today.md"], "error reply releases the probe");
  assert.equal(calls.release[0].plugin, plugin);
  assert.equal(pendingProbePaths.has("diary/today.md"), false, "released probe is no longer pending");
}

// 6. Disconnect clears in-flight probes and confirmed-absent marks.
{
  reset();
  const plugin = mkPlugin();
  const manager = new WebSocketManager(plugin);
  pendingProbePaths.add("diary/today.md");

  manager.client.options.onClose(manager.client, 1006, "closed");

  assert.deepEqual(calls.clear, [plugin], "onClose clears empty-note probes");
  assert.equal(pendingProbePaths.size, 0);
}

console.log("empty-note-probe-sync-context.test.mjs: all scenarios passed");
