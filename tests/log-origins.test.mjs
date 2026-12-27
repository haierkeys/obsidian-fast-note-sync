import assert from "node:assert/strict";
import { loadTsModule } from "./helpers/load_ts.mjs";

const timers = new Map();
let next = 0;
const window = {
  setTimeout(fn, delay) { timers.set(++next, { fn, delay }); return next; },
  clearTimeout(id) { timers.delete(id); },
};
const flush = async () => {
  for (const [id, timer] of timers) {
    timers.delete(id);
    timer.fn();
  }
  await new Promise(resolve => setImmediate(resolve));
};

const calls = [];
const plugin = {
  runApi: "https://example.invalid",
  settings: { vault: "A", apiToken: "first" },
  getClientName: () => "local",
  api: {
    async changeOrigins(kind, paths) {
      calls.push([kind, paths.length]);
      return { items: paths.map(path => ({
        path, clientName: " phone ", action: path === "gone" ? "soft_delete" : "modify",
      })) };
    },
  },
};
const { SyncLogManager } = loadTsModule("src/lib/sync/sync_log_manager.ts", {
  globals: { window },
  mocks: {
    obsidian: {}, "../utils/helpers": {}, "../utils/redact_log": {},
    "../utils/sync_diagnostics": {}, "../../i18n/lang": {},
  },
});
const manager = SyncLogManager.getInstance();
manager.init(plugin);
const receive = (id, path = id, action = "NoteModify", status = "success", clientName) =>
  manager.addOrUpdateLog({ id, type: "receive", path, action, status, clientName });
const row = id => manager.getLogs().find(log => log.id === id);

receive("previous", "same");
receive("latest", "same");
receive("direct", "direct", "NoteModify", "success", "tablet");
receive("cancelled", "cancelled", "NoteDelete", "cancelled");
receive("unknown", "unknown", "NoteDelete");
receive("gone", "gone", "NoteDelete");
receive("file", "same", "FileDownload", "pending");
receive("folder", "same", "FolderSyncModify");
receive("config", "same", "SettingSyncModify");
await flush();
assert.deepEqual(calls, [["note", 3], ["folder", 1], ["setting", 1]]);
assert.equal(row("direct").clientName, "tablet");
assert.equal(row("latest").clientName, undefined);
for (const id of ["latest", "gone", "folder", "config"]) assert.equal(row(id).latestDevice, "phone");
for (const id of ["previous", "unknown", "direct", "cancelled", "file"]) assert.equal(row(id).latestDevice, undefined);

calls.length = 0;
receive("file", "same", "FileDownload");
for (let i = 0; i < 97; i++) receive("note-" + i);
await flush();
assert.deepEqual(calls, [["note", 96], ["note", 1], ["file", 1]]);
assert.equal(row("file").latestDevice, "phone");
manager.replaceLogPath("same", "new");
assert.equal(row("latest").latestDevice, undefined);
assert.equal(row("file").latestDevice, undefined);

// Switching users before dispatch must not leak the previous user's path hashes.
calls.length = 0;
receive("old-account");
plugin.settings.apiToken = "second";
receive("new-account");
await flush();
assert.deepEqual(calls, [["note", 1]]);
assert.equal(row("old-account").latestDevice, undefined);
assert.equal(row("new-account").latestDevice, "phone");

// Late responses cannot annotate a replaced row or cross an account boundary.
for (const id of ["replaced", "switched", "renamed", "disposed"]) {
  let release;
  plugin.api.changeOrigins = () => new Promise(resolve => { release = resolve; });
  receive(id);
  await flush();
  if (id === "replaced") receive(id, id, "NoteModify", "success", "tablet");
  if (id === "switched") plugin.settings.apiToken = "third";
  if (id === "renamed") manager.replaceLogPath(id, "moved");
  if (id === "disposed") manager.dispose();
  release({ items: [{ path: id, clientName: "unrelated", action: "modify" }] });
  await flush();
  assert.equal(row(id).latestDevice, undefined);
}

// A missing endpoint on an older server should not be probed for every event.
const { HttpApiService } = loadTsModule("src/lib/api/http_api_service.ts", {
  globals: { window },
  mocks: {
    obsidian: {}, "../utils/helpers": { hashContent: () => "-7" },
    "../utils/types": {}, "../../i18n/lang": {},
  },
});
const api = new HttpApiService(plugin);
let probes = 0;
api.request = async path => {
  probes++;
  assert.equal(path, "/api/note/origins?vault=A&hashes=-7");
  return { status: 404 };
};
assert.equal(await api.changeOrigins("note", ["a", "b"]), null);
assert.equal(await api.changeOrigins("note", ["b"]), null);
assert.equal(probes, 1);
plugin.runApi = "https://other.invalid";
const item = { path: "a", clientName: "mobile", action: "modify" };
api.request = async () => ({ status: 200, json: { code: 1, data: { items: [null, {}, item] } } });
const data = await api.changeOrigins("note", ["a"]);
assert.equal(data.items.length, 1);
assert.equal(data.items[0], item);

// Reverse proxies (nginx/Caddy/Cloudflare) often return HTML 404 bodies; Obsidian's
// requestUrl().json getter throws SyntaxError on non-JSON bodies, which must still
// return status 404 and populate the 5-minute missingOrigins negative cache.
let requestUrlCalls = 0;
const { HttpApiService: RequestUrlApiService } = loadTsModule("src/lib/api/http_api_service.ts", {
  globals: { window },
  mocks: {
    obsidian: {
      async requestUrl() {
        requestUrlCalls++;
        return {
          status: 404,
          get json() {
            throw new SyntaxError("Unexpected token '<', \"<html>404\" is not valid JSON");
          },
        };
      },
    },
    "../utils/helpers": { hashContent: () => "-7", addRandomParam: u => u },
    "../utils/types": { CLIENT_TYPE: "obsidian" },
    "../../i18n/lang": {},
  },
});
const reqUrlPlugin = {
  runApi: "https://proxy.invalid",
  settings: { api: "https://proxy.invalid", vault: "A", apiToken: "tok", networkLibrary: "requestUrl" },
  manifest: { version: "2.5.0" },
  getClientName: () => "local",
};
const reqUrlApi = new RequestUrlApiService(reqUrlPlugin);
assert.equal(await reqUrlApi.changeOrigins("note", ["a.md"]), null);
assert.equal(await reqUrlApi.changeOrigins("file", ["b.png"]), null);
assert.equal(requestUrlCalls, 1);

// Non-404 network/timeout failures must back off across all 4 categories in the burst
// and suppress follow-up queries until the backoff expires, scope changes, or dispose().
const realDateNow = Date.now;
let fakeNow = 1_700_000_000_000;
Date.now = () => fakeNow;
try {
  const failCalls = [];
  let shouldFail = true;
  const backoffPlugin = {
    runApi: "https://flaky.invalid",
    settings: { api: "https://flaky.invalid", vault: "A", apiToken: "tok1" },
    getClientName: () => "local",
    api: {
      async changeOrigins(kind, paths) {
        failCalls.push([kind, paths.length]);
        if (shouldFail) throw new Error("Network request timeout");
        return { items: paths.map(path => ({ path, clientName: "desktop", action: "modify" })) };
      },
    },
  };
  manager.init(backoffPlugin);
  receive("bf-note", "n.md", "NoteModify");
  receive("bf-file", "f.png", "FileDownload");
  receive("bf-folder", "dir", "FolderSyncModify");
  receive("bf-cfg", ".obsidian/app.json", "SettingSyncModify");
  await flush();
  // Aborts remaining 3 categories immediately after first failure.
  assert.deepEqual(failCalls, [["note", 1]]);

  // Follow-up events within 60s backoff window do not probe again.
  failCalls.length = 0;
  receive("bf-note-2", "n2.md", "NoteModify");
  await flush();
  assert.deepEqual(failCalls, []);

  // Changing account/server scope bypasses stale backoff immediately.
  shouldFail = false;
  backoffPlugin.settings.apiToken = "tok2";
  receive("bf-note-3", "n3.md", "NoteModify");
  await flush();
  assert.deepEqual(failCalls, [["note", 1]]);
  assert.equal(row("bf-note-3").latestDevice, "desktop");

  // Re-trigger failure backoff, then verify expiry after 60s resumes probing.
  failCalls.length = 0;
  shouldFail = true;
  receive("bf-note-4", "n4.md", "NoteModify");
  await flush();
  assert.deepEqual(failCalls, [["note", 1]]);

  failCalls.length = 0;
  shouldFail = false;
  fakeNow += 60_001;
  receive("bf-note-5", "n5.md", "NoteModify");
  await flush();
  assert.deepEqual(failCalls, [["note", 1]]);
  assert.equal(row("bf-note-5").latestDevice, "desktop");

  // dispose() clears active backoff.
  failCalls.length = 0;
  shouldFail = true;
  receive("bf-note-6", "n6.md", "NoteModify");
  await flush();
  assert.deepEqual(failCalls, [["note", 1]]);
  manager.dispose();
  manager.init(backoffPlugin);
  failCalls.length = 0;
  shouldFail = false;
  receive("bf-note-7", "n7.md", "NoteModify");
  await flush();
  assert.deepEqual(failCalls, [["note", 1]]);
  assert.equal(row("bf-note-7").latestDevice, "desktop");
  manager.dispose();
} finally {
  Date.now = realDateNow;
}
assert.equal(timers.size, 0);
