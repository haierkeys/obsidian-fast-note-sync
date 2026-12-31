import assert from "node:assert/strict";
import { loadTsModule } from "./helpers/load_ts.mjs";

const timers = new Map();
const notices = [];
let next = 0;
const window = {
  setTimeout(fn) { timers.set(++next, fn); return next; },
  clearTimeout(id) { timers.delete(id); },
};
const calls = [];
let response = { status: 200, json: { code: 200, data: { status: "healthy", database: "connected" } } };
let fetchOptions;
const { probeConnection, testConnection } = loadTsModule("src/lib/ui/connection_test.ts", {
  globals: { window },
  mocks: {
    obsidian: { requestUrl: async options => { calls.push(options); return response; } },
    "../../i18n/lang": { $: k => k },
    "../utils/helpers": {
      nativeFetch: async (_url, options) => {
        fetchOptions = options;
        return { status: response.status, json: async () => response.json };
      },
      showSyncNotice: message => notices.push(message),
    },
  },
});
const api = "https://example.invalid/prefix/";
for (const bad of ["", "https://user:password@example.invalid", "https://example.invalid/?token=secret", "file:///vault"]) {
  assert.equal((await probeConnection(bad, "requestUrl")).result, "address");
}
assert.equal(calls.length, 0);
assert.equal((await probeConnection(api, "requestUrl")).result, "healthy");
assert.deepEqual(Object.keys(calls[0]).sort(), ["method", "throw", "url"]);
assert.equal(calls[0].url, api + "api/health");
assert.equal((await probeConnection(api, "fetch")).result, "healthy");
assert.equal(fetchOptions.credentials, "omit");
assert.equal(fetchOptions.redirect, "error");
response = { status: 200, get json() { throw Error("not JSON"); } };
assert.equal((await probeConnection(api, "requestUrl")).result, "invalid");
response = { status: 200, json: { code: 200, data: { database: "error" } } };
assert.equal((await probeConnection(api, "fetch")).result, "unhealthy");
response = { status: 403, json: { message: "secret" } };
const plugin = {
  settings: { api, apiToken: "secret", vault: "A", networkLibrary: "requestUrl", syncEnabled: true },
  syncState: { conflictedPaths: new Set() },
  websocket: { isAuth: true, isRegister: true, isConnected: () => true },
  getClientName: () => "device",
};
await Promise.all([testConnection(plugin), testConnection(plugin)]);
assert.deepEqual(notices, ["ui.probe.invalid (HTTP 403)"]);
const stale = testConnection(plugin);
plugin.settings.api = "https://another.invalid";
await stale;
assert.equal(notices.length, 1);
plugin.settings.api = api;
response = new Promise(() => {});
const pending = probeConnection(api, "requestUrl");
timers.values().next().value();
assert.equal((await pending).result, "timeout");
assert.equal(timers.size, 0);

const { recoveryChoices } = loadTsModule("src/lib/ui/log_recovery.ts");
const { SyncLogManager } = loadTsModule("src/lib/sync/sync_log_manager.ts", {
  globals: { window },
  mocks: {
    obsidian: {}, "../utils/helpers": {}, "../utils/redact_log": {},
    "../utils/sync_diagnostics": {}, "../../i18n/lang": { $: k => k, logMessageLabel: k => k },
  },
});
const manager = SyncLogManager.getInstance();
manager.init(plugin);
manager.addOrUpdateLog({ id: "1", action: "NoteModify", type: "receive", path: "note.md", status: "error" }, { skipPersist: true });
const [log] = manager.getLogs();
assert.equal(manager.canRecover(log), true);
const choices = (row, client = plugin) => [...recoveryChoices(row, client)];
assert.deepEqual(choices(log), ["history", "sync"]);
for (const extPath of ["file:/external", "obsidian://open?vault=A", "C:/Users/note.md", "/etc/passwd", "../escape.md", "  "]) {
  assert.deepEqual(choices({ ...log, path: extPath }), []);
}
for (const status of ["success", "pending", "cancelled", "info"]) {
  assert.deepEqual(choices({ ...log, status }), []);
}
assert.deepEqual(choices({ ...log, code: 307 }), ["settings"]);
const file = { ...log, path: "a.png", category: "attachment", action: "FileModify", status: "warning" };
assert.deepEqual(choices({ ...file, code: 455 }), ["recycle", "inspect", "sync"]);
const round = { ...log, action: "SyncFailed", path: undefined };
assert.deepEqual(choices(round), ["probe", "settings", "sync", "full", "deep"]);
const mirror = {
  ...plugin, settings: { ...plugin.settings, manualSyncEnabled: true },
  canMirrorFile: () => true, openMirrorReview() {}, reviewLocalAttachmentDeletion() {},
  app: { vault: { getFileByPath: path => ({ path }) } },
};
assert.deepEqual(choices(round, mirror), ["probe", "settings", "sync", "full", "deep", "pullVault", "pushVault"]);
assert.deepEqual(choices(file, mirror), ["inspect", "pullFile", "pushFile", "sync"]);
const deletion = { ...file, status: "error", action: "FileDelete", localDelete: true };
assert.deepEqual(choices(deletion, mirror), ["recycle", "inspect", "retryDelete", "sync"]);
assert.deepEqual(choices({ ...deletion, code: 459 }, mirror), ["recycle", "inspect", "sync"]);
const variant = { ...file, status: "error", action: "FileDeleteVariantCheckFailed" };
assert.deepEqual(choices(variant, mirror), ["inspect", "full"]);
mirror.prepareVariantTrash = async () => {};
assert.deepEqual(choices(variant, mirror), ["inspect", "deleteLocal", "full"]);
assert.ok(!choices({...variant, status:"warning"}, mirror).includes("deleteLocal"));
const folder = { ...log, category: "folder", action: "FolderDelete", code: 449, path: "project" };
for (const row of [folder, { ...folder, code: 450, path: undefined, action: "FolderSync_incremental" }]) {
  assert.deepEqual(choices(row, mirror), ["sync", "full", "deep", "pullVault", "pushVault"]);
  assert.deepEqual(choices(row), ["sync", "full", "deep"]);
}
assert.deepEqual(choices({ ...folder, path: "../bad" }, mirror), []);
assert.deepEqual(choices({ ...folder, message: "HTTP 449" }, mirror), ["sync"]);
mirror.settings.readonlySyncEnabled = true;
assert.ok(!choices(folder, mirror).includes("pushVault"));
assert.ok(!choices(round, mirror).includes("pushVault"));
assert.ok(!choices(file, mirror).includes("pushFile"));
plugin.syncState.conflictedPaths.add("note.md");
assert.deepEqual(choices(log), ["conflict", "history"]);
plugin.syncState.conflictedPaths.clear();
plugin.websocket.isAuth = false;
assert.deepEqual(choices(log), ["probe", "settings"]);
plugin.settings.vault = "B";
assert.equal(manager.canRecover(log), false);
plugin.settings.vault = "A";
plugin.settings.api = "https://different.invalid";
assert.equal(manager.canRecover(log), false);
plugin.settings.api = api;
manager.resolveFailures(["NoteModify"], "note.md");
assert.equal(manager.canRecover(log), false);
assert.deepEqual(choices(manager.getLogs()[0]), []);

{
  const batch = new SyncLogManager();
  batch.init({settings:{vault:"Work",api:"https://work.example"},getClientName:()=>"test"});
  const add = (id,action,path,code,status="error",vault="Work") =>
    batch.addOrUpdateLog({id,action,path,status,code,type:"receive",vault},{skipPersist:true});
  const closed = id => !!batch.getLogs().find(r=>r.id===id).resolvedAt;
  add("first","NoteModify","one.md",433);
  add("again","NoteModify","one.md",433);
  add("other","NoteModify","two.md",433);
  add("elsewhere","NoteModify","one.md",433,"error","Other");
  add("local","NoteModify","one.md");
  add("config","ConfigModify",".obsidian/app.json");
  add("metadata","ConfigMtime",".obsidian/app.json");
  add("round","SyncEnd",undefined,200,"success");
  assert.ok(!closed("first"));
  add("ack","NoteModifyAck","one.md",200,"success");
  assert.ok(closed("first") && closed("again"));
  for(const id of ["other","elsewhere","local","config","metadata"]) assert.ok(!closed(id),id);
  add("applied","ConfigAppliedScan",".obsidian/app.json",200,"success");
  assert.ok(closed("config") && closed("metadata"));
  assert.ok(!closed("other"));
  batch.dispose();
}

{
  const logs = new SyncLogManager();
  const state = {activeSyncContext: "old", conflictedPaths: new Set(), pendingNoteRenames: new Map(),
    pendingFileRenames: [], fileDownloadSessions: new Map()};
  for (const key of ["pendingNoteModifies", "pendingUploadHashes", "pendingNoteDeleteAcks", "pendingFileDeleteAcks",
    "pendingDeleteNotePaths", "pendingDeleteFilePaths", "pendingConfigModifies", "pendingConfigDeleteAcks", "pendingDeleteConfigPaths"]) {
    state[key] = new Set();
  }
  const bytes = Uint8Array.of(0, 128, 255);
  const prefix = new TextEncoder().encode("11:2:");
  const hash = await crypto.subtle.digest("SHA-256", Uint8Array.of(...prefix, ...bytes));
  const revision = "sha256:" + Buffer.from(hash).toString("hex");
  let reads = 0, changed = false, mismatch = true, during = () => {};
  const adapter = {
    stat: async () => ({type:"file", size:3, mtime:changed && reads ? 5 : 2}),
    readBinary: async () => {reads++; during(); return bytes.buffer;},
  };
  const p = {
    app: {vault:{adapter}}, syncState:state, getClientName:() => "test",
    localStorageManager:{syncPathPrefix:"_localStorage/"},
    settings:{api, vault:"test", apiToken:"a", syncEnabled:true, configSyncEnabled:true},
    websocket:{isAuth:true, ws:{}, useNoteCommit:() => true, useResourceCommit:() => true,
      resourceHeads:async (kind, paths) => new Map(paths.map(path => [path, {
        path, exists:true, deleted:false, lastTime:11, mtime:2, revision:mismatch ? "different" : revision,
      }]))},
  };
  logs.init(p);
  const add = (id, path, action, status="error", failureIds) =>
    logs.addOrUpdateLog({id,path,action,status,type:"receive",failureIds}, {skipPersist:true});
  const row = id => logs.getLogs().find(item => item.id === id);
  add("old", "else.md", "NoteModify");
  state.activeSyncContext = "round";
  add("a","a.md","NoteModify");
  add("b","b.bin","FileDownload","warning");
  const counts = {note:1, attachment:0, config:0, folder:0};
  assert.equal(logs.roundIssues("round", {...counts,note:0,attachment:1}), undefined);
  const details = logs.roundIssues("round", counts);
  assert.deepEqual([...details.ids], ["a","b"]);
  assert.equal(details.warnings.attachment, 1);
  add("summary", undefined, "SyncSummary", "error", details.ids);
  state.activeSyncContext = null;
  const {verifyOpenIssues} = loadTsModule("src/lib/sync/verify_log_issues.ts", {
    globals:{crypto, TextEncoder}, mocks:{
      obsidian:{normalizePath:s=>s},
      "../utils/helpers":{isExternalDocumentPath:()=>false, isLargeBinarySyncRisk:()=>false,
        isPathExcluded:()=>false, configIsPathExcluded:()=>false, isPathInConfigSyncDirs:path=>path.startsWith(".obsidian/")},
      "./sync_log_manager":{SyncLogManager:{getInstance:()=>logs}},
      "./operator_file":{hasPendingDownloadCommit:()=>false}, "./file/file_runtime":{isPluginUnloading:false},
    },
  });
  assert.equal(await verifyOpenIssues(p, row("a")), false, "mismatch");
  mismatch = false;
  changed = true;
  reads = 0;
  assert.equal(await verifyOpenIssues(p, row("a")), false, "changed during read");
  changed = false;
  during = () => {p.settings.apiToken = "other";};
  assert.equal(await verifyOpenIssues(p, row("a")), false, "account switch");
  p.settings.apiToken = "a";
  during = () => {};
  state.pendingNoteRenames.set("x", {oldPath:"a.md", newPath:"new.md"});
  state.fileDownloadSessions.set("y", {path:"b.bin"});
  await verifyOpenIssues(p);
  assert.ok(!row("a").resolvedAt && !row("b").resolvedAt && !row("summary").resolvedAt);
  state.pendingNoteRenames.clear();
  assert.equal(await verifyOpenIssues(p, row("a")), true);
  assert.ok(!row("summary").resolvedAt);
  state.fileDownloadSessions.clear();
  during = () => add("new","b.bin","FileDownload");
  await verifyOpenIssues(p);
  assert.ok(row("summary").resolvedAt && row("b").resolvedAt && !row("new").resolvedAt);
  during = () => {};
  add("config",".obsidian/app.json","ConfigModify");
  await verifyOpenIssues(p);
  assert.ok(row("config").resolvedAt);
}
