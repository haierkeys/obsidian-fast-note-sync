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
  websocket: { isAuth: true, isRegister: true },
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

const { recoveryFor } = loadTsModule("src/lib/ui/log_recovery.ts");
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
assert.equal(recoveryFor(log, plugin), "sync");
for (const extPath of ["file:/external", "obsidian://open?vault=A", "C:/Users/note.md", "/etc/passwd", "../escape.md", "  "]) {
  assert.equal(recoveryFor({ ...log, path: extPath }, plugin), undefined);
}
assert.equal(recoveryFor({ ...log, code: 307 }, plugin), "settings");
assert.equal(recoveryFor({ ...log, code: 455 }, plugin), "recycle");
plugin.syncState.conflictedPaths.add("note.md");
assert.equal(recoveryFor(log, plugin), "conflict");
plugin.syncState.conflictedPaths.clear();
plugin.websocket.isAuth = false;
assert.equal(recoveryFor(log, plugin), "probe");
plugin.settings.vault = "B";
assert.equal(manager.canRecover(log), false);
plugin.settings.vault = "A";
plugin.settings.api = "https://different.invalid";
assert.equal(manager.canRecover(log), false);
plugin.settings.api = api;
manager.resolveFailures(["NoteModify"], "note.md");
assert.equal(manager.canRecover(log), false);
assert.equal(recoveryFor(manager.getLogs()[0], plugin), undefined);
