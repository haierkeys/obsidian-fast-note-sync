import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

const root = path.resolve(import.meta.dirname, "..");
const sourcePath = path.join(root, "src", "lib", "sync", "websocket_manager.ts");
const source = fs.readFileSync(sourcePath, "utf8");

const transpiled = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2020,
    esModuleInterop: true,
  },
  fileName: sourcePath,
}).outputText;

const module = { exports: {} };
const handlers = new Map();
const rounds = [];
const requireStub = (id) => {
  switch (id) {
    case "obsidian":
      return {
        moment: Object.assign(() => ({ format: () => "" }), { locale: () => "zh-cn" }),
        Platform: {},
        normalizePath: (p) => p,
      };
    case "../utils/helpers":
      return {
        dump: () => undefined,
        addRandomParam: (value) => value,
        showSyncNotice: () => undefined,
        safeStringify: (v) => String(v),
        getPluginDir: () => ".obsidian/plugins/fast-note-sync",
        hashContent: (s) => s,
      };
    case "./operator_file":
      return {
        handleFileChunkDownload: () => undefined,
        BINARY_PREFIX_FILE_SYNC: "00",
        clearUploadQueue: () => undefined,
        receiveFileUploadSessionNotFound: () => undefined,
        resetFileDownloadSessions: () => undefined,
      };
    case "../../pb/protobuf_mapper":
      return {
        enSendDTOToProtobuf: () => null,
        deReceivePacket: () => null,
      };
    case "./operator":
      return {
        receiveOperators: handlers,
        handleSync: (plugin, incremental, mode, direction) => {
          rounds.push([incremental, mode, direction]);
          plugin.syncState.activeSyncContext = "one-shot";
          plugin.syncState.direction = direction;
        },
        startupSync: () => rounds.push("quick"),
        startupInventorySync: () => rounds.push("inventory"),
        startupFullSync: () => rounds.push("full"),
        settleAllBatchSendSessionsOnClose: () => undefined,
      };
    case "./sync_log_manager":
      return { SyncLogManager: { getInstance: () => ({ logReceivedMessage: () => undefined, logSentMessage: () => undefined }) } };
    case "./websocket_action":
      return {
        NoteReceiveModify: "NoteModify",
        NoteReceiveDelete: "NoteDelete",
        NoteReceiveRename: "NoteRename",
        FileReceiveUploadCheck: "FileUploadCheck",
        FileReceiveDelete: "FileDelete",
        FileReceiveRename: "FileRename",
        FolderReceiveModify: "FolderModify",
        FolderReceiveDelete: "FolderDelete",
        FolderReceiveRename: "FolderRename",
        SettingReceiveModify: "SettingModify",
        SettingReceiveDelete: "SettingDelete",
      };
    case "./websocket_client":
      return { WebSocketClient: class { registerBinaryHandler() {} notifyActivity() {} } };
    case "../utils/types":
      return { CLIENT_TYPE: "ObsidianPlugin" };
    case "../../i18n/lang":
      return { $: (key) => key };
    default:
      throw new Error(`Unexpected require: ${id}`);
  }
};

vm.runInNewContext(transpiled, {
  require: requireStub,
  module,
  exports: module.exports,
  console,
  TextDecoder,
  window: { setTimeout, clearTimeout },
  setTimeout,
  clearTimeout,
}, { filename: sourcePath });

const { formatAuthorizationError } = module.exports;

assert.equal(typeof formatAuthorizationError, "function");

const missingMessage = formatAuthorizationError({ code: 308 });
assert.match(missingMessage, /Code=308/);
assert.match(missingMessage, /Session expired or token has been revoked/);
assert.match(missingMessage, /Please re-import the API configuration/);
assert.doesNotMatch(missingMessage, /undefined/);

const rotated = formatAuthorizationError({ code: 308, details: ["Token has been rotated"] });
assert.match(rotated, /Details=Token has been rotated/);
assert.match(rotated, /Please re-import the API configuration/);

const scopeRestricted = formatAuthorizationError({ code: 315, message: undefined, details: "Permission denied: Handshake" });
assert.match(scopeRestricted, /Authorization token scope is restricted/);
assert.match(scopeRestricted, /Details=Permission denied: Handshake/);
assert.doesNotMatch(scopeRestricted, /Please re-import/);
assert.doesNotMatch(scopeRestricted, /undefined/);

// Exercise the same dispatcher as a paginated wire response. Skipped work must
// advance the page watermark, but broadcasts and stale rounds must not.
const stateModule = { exports: {} };
vm.runInNewContext(ts.transpileModule(fs.readFileSync(path.join(root, "src/lib/sync/sync_state.ts"), "utf8"),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText,
  { require: requireStub, module: stateModule, exports: stateModule.exports });
const state = new stateModule.exports.SyncState();
const completed = [];
const applied = [];
const manager = new module.exports.WebSocketManager({
  syncState: state, settings: { vault: "preview" },
  recordSyncCompleted: (type, page) => completed.push([type, page]),
});
function dispatch(action, context = "round", pageIndex = 2) {
  handlers.set(action, () => applied.push(action));
  manager.handleStructuredMessage(action, { code: 200, data: {}, context, pageIndex });
}
state.activeSyncContext = "round";
state.direction = "pull";
for (const action of ["NoteSyncNeedPush", "FileUpload", "FolderSyncDelete", "FileSyncDelete"]) dispatch(action);
assert.deepEqual(completed, [["note", 1], ["file", 1], ["folder", 1], ["file", 1]]);
assert.equal(manager.Send("NoteModify", {}), false);
assert.equal(await manager.SendMessage("FolderModify", {}), false);
assert.equal(await manager.SendBinary(new Uint8Array(), "00"), "cancelled");
dispatch("NoteSyncModify");
dispatch("FileSyncUpdate");
state.direction = "push";
for (const action of ["NoteSyncModify", "FileSyncUpdate", "NoteSyncMtime", "FolderSyncModify"]) dispatch(action);
dispatch("NoteSyncDelete", "", 0);
dispatch("FileSyncUpdate", "old");
assert.equal(completed.length, 8);
dispatch("NoteSyncNeedPush");
dispatch("FileUpload");
dispatch("FileUploadAck");
dispatch("NoteSyncEnd");
assert.deepEqual(applied, ["NoteSyncModify", "FileSyncUpdate", "NoteSyncNeedPush", "FileUpload", "FileUploadAck", "NoteSyncEnd"]);
state.activeSyncContext = null;
assert.equal(state.direction, undefined);
dispatch("NoteSyncModify", "", 0);
assert.equal(applied.at(-1), "NoteSyncModify");
state.activeSyncContext = "new";
state.direction = "pull";
state.activeSyncContext = "superseding";
assert.equal(state.direction, undefined);

// A reconnect preserves the selected scan depth, even in manual mode.
for (const [pending, manualSyncEnabled, expected] of [
  [null, false, ["quick"]], [null, true, []],
  ["quick", true, ["quick"]], ["inventory", true, ["inventory"]], ["full", true, ["full"]],
]) {
  const syncState = new stateModule.exports.SyncState();
  syncState.pendingSyncType = pending;
  const ws = new module.exports.WebSocketManager({
    syncState, fileHashManager: { isReady: () => true },
    settings: { manualSyncEnabled, api: "http://localhost", apiToken: "test", vault: "test", syncEnabled: true },
  });
  Object.assign(ws.client, { isRegister: true, isAuth: true, isConnected: () => true });
  await ws.StartHandle();
  assert.deepEqual(rounds.splice(0), expected);
  assert.equal(syncState.pendingSyncType, null);
}

// Paused sessions must not run default startup sync before or after either direction.
for (const direction of ["pull", "push"]) {
  const syncState = new stateModule.exports.SyncState();
  const ws = new module.exports.WebSocketManager({
    syncState, fileHashManager: { isReady: () => true },
    settings: { api: "http://localhost", apiToken: "test", vault: "test", syncEnabled: true },
  });
  const client = ws.client;
  Object.assign(client, {
    isRegister: false,
    register() { this.isRegister = true; },
    unRegister(stop) { assert.equal(stop, true); this.isRegister = this.isAuth = false; },
    isConnected() { return this.isRegister; },
    triggerReconnect() { throw new Error("unexpected auto reconnect"); },
  });
  syncState.pendingSyncType = "full";
  await ws.runOneWay(direction);
  assert.equal(ws.oneWayPending, true);
  assert.equal(syncState.pendingSyncType, null);
  client.isAuth = true;
  await ws.StartHandle();
  assert.deepEqual(rounds.splice(0), [[false, "note", direction]]);
  assert.equal(ws.isRegister, true);
  syncState.activeSyncContext = null;
  assert.equal(ws.oneWayPending, false);
  assert.equal(ws.isRegister, false);
  ws.triggerReconnect();
}

console.log("WebSocket authorization and one-way sync assertions passed");
