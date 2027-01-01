import { test } from "node:test";
import assert from "node:assert/strict";
import { loadTsModule } from "./helpers/load_ts.mjs";

const path = ".obsidian/设置.json";
const revision = "sha256:" + "a".repeat(64);
const wire = text => "text:" + text;
const bytes = buf => "bytes:" + Buffer.from(buf).toString("hex");
const encode = text => new TextEncoder().encode(text);
const noop = () => {};

function fixture() {
  const files = new Map([[path, "\uFEFF本机😊"]]);
  const sent = [], notices = [];
  let modal;
  const adapter = {
    exists: async f => files.has(f),
    stat: async f => files.has(f) ? { type: "file", size: encode(files.get(f)).length, mtime: 1 } : null,
    read: async f => files.get(f),
    readBinary: async f => encode(files.get(f)).buffer,
    list: async dir => ({ files: [...files.keys()].filter(f => f.startsWith(dir + "/")) }),
    mkdir: async dir => files.set(dir, ""),
    write: async (f, value) => files.set(f, value),
    remove: async f => files.delete(f),
  };
  const helpers = { configIsPathExcluded: name => name.includes("private"), isPathInConfigSyncDirs: name =>
    name.startsWith(".obsidian/") || name.startsWith("_localStorage/"), getPluginDir: () => ".obsidian/plugins/fns",
    hashContent: wire, hashArrayBuffer: bytes, dumpError: noop, generateUUID: () => "id-" + sent.length,
    showSyncNotice: n => notices.push(n) };
  const mocks = { obsidian: { normalizePath: p => p }, "../utils/helpers": helpers, "../../i18n/lang": { $: k => k },
    "../utils/types": {}, "./operator_config": { configReload: noop },
    "../../views/conflict-resolve-modal": { ConflictResolveModal: class {
      constructor(...args) { modal = args.at(-1); }
      open() {}
    } } };
  const plugin = { app: { vault: { adapter } }, settings: { api: "https://local.invalid", vault: "v", apiToken: "token", configSyncEnabled: true },
    configHashManager: { getPathHash: () => "prior", setFileHash: (_, value) => { plugin.saved = value; }, removeFileHash: noop },
    localStorageManager: { pathToKey: p => p.startsWith("_localStorage/") ? p.slice(14) : null, getKeys: () => ["pdfjs.history"], savePending: noop },
    lastSyncMtime: new Map(), pendingConfigModifies: new Map(), pendingConfigDeleteAcks: new Set(),
    addIgnoredConfigFile: noop, removeIgnoredConfigFile: noop,
    concurrencyLimiter: { waitForSlot: async () => true, releaseSlot: noop },
    websocket: { isConnected: () => true, isAuth: true, useResourceCommit: () => true,
      settingHead: async () => ({ path, exists: true, revision }),
      SendMessage: async (act, data, cancel, after) => { assert.equal(cancel(), false); sent.push(data); after(); } } };
  const globals = { crypto: globalThis.crypto, window: { setTimeout, clearTimeout } };
  const { HttpApiService } = loadTsModule("src/lib/api/http_api_service.ts", { mocks, globals });
  mocks["../api/http_api_service"] = { HttpApiService };
  const { ConfigConflictManager, configPathAllowed } = loadTsModule("src/lib/sync/config_conflict_manager.ts", { mocks, globals });
  const manager = new ConfigConflictManager(plugin);
  return { manager, plugin, sent, files, configPathAllowed, notices, HttpApiService, ConfigConflictManager, getModal: () => modal };
}

test("Unicode and BOM survive review. Only the matching receipt settles and installs a byte baseline", async () => {
  const { manager, plugin, files, sent, getModal } = fixture();
  await manager.protect({ path, revision, content: "远端", deleted: false });
  await manager.open(path);
  await getModal().submit("合并😊", false);
  assert.equal(sent[0].baseHash, revision);
  assert.equal(files.get(path), "\uFEFF本机😊");
  assert.equal(await manager.acknowledge(path, "old"), false);
  assert.ok(manager.has(path));
  await manager.acknowledge(path, sent[0].clientOpId);
  assert.equal(files.get(path), "合并😊");
  assert.equal(plugin.saved, bytes(encode("合并😊").buffer));
  assert.equal(manager.has(path), false);
  assert.equal(await manager.acknowledge(path, sent[0].clientOpId), false);
});

test("editing while the ACK is in flight preserves disk content and restores the conflict after reopening", async () => {
  const { manager, files, plugin, sent, ConfigConflictManager, getModal } = fixture();
  await manager.protect({ path, revision, content: "remote", deleted: false });
  await manager.open(path);
  await getModal().submit("merged", false);
  files.set(path, "edited again");
  await manager.acknowledge(path, sent[0].clientOpId);
  assert.equal(files.get(path), "edited again");
  const reopened = new ConfigConflictManager(plugin);
  await reopened.initialize();
  assert.ok(reopened.has(path));
  plugin.settings.vault = "other";
  assert.equal(reopened.has(path), false);
  await reopened.initialize();
  assert.equal(reopened.has(path), false);
});

test("rejects stale modals, untracked storage keys, unreadable files and invalid paths", async () => {
  const { manager, plugin, configPathAllowed, getModal } = fixture();
  for (const name of ["../a", ".obsidian/../b", ".obsidian/private", "_localStorage/other", "notes/a.md"]) {
    assert.equal(configPathAllowed(plugin, name), false);
  }
  await manager.protect({ path, revision, content: "remote", deleted: false });
  await manager.open(path);
  await manager.rejected({ path, conflict: { path, exists: true, revision, content: "new" } });
  await assert.rejects(getModal().submit("draft", false));
  plugin.app.vault.adapter.readBinary = async () => new ArrayBuffer(0);
  await assert.rejects(manager.read(path));
});

test("stale remote deletion cannot erase a recreated configuration", async () => {
  const { manager, plugin, files, getModal } = fixture();
  plugin.websocket.settingHead = async () => ({ exists: false, deleted: true, revision: "deleted:44" });
  await manager.protect({ path, revision: "deleted:44", deleted: true, content: "" });
  await manager.open(path);
  plugin.websocket.settingHead = async () => ({ exists: true, revision });
  await assert.rejects(getModal().submit("", true));
  assert.ok(files.has(path));
  plugin.websocket.settingHead = async () => ({ exists: false, deleted: true, revision: "deleted:44" });
  await getModal().submit("", true);
  assert.ok(!files.has(path));
});

test("history API validates the selected path and sends an explicit revision only when writable", async () => {
  const { plugin, HttpApiService } = fixture();
  const api = new HttpApiService(plugin);
  const seen = [];
  api.request = async (url, options) => {
    seen.push({ url, options });
    return { status: 200, json: { code: 1, data: { list: [{ path: "wrong", settingId: 3 }] } } };
  };
  await assert.rejects(api.getSettingHistoryList(path, 1, 5));
  assert.equal(await api.restoreSettingVersion(2, "absent"), false);
  plugin.settings.readonlySyncEnabled = true;
  assert.equal(await api.restoreSettingVersion(2, revision), false);
  assert.equal(seen.length, 1);
  plugin.settings.readonlySyncEnabled = false;
  assert.equal(await api.restoreSettingVersion(2, revision), true);
  assert.deepEqual(JSON.parse(seen.at(-1).options.body), { vault: "v", historyId: 2, baseHash: revision, clientOpId: "id-0" });
});

test("a failed resolution can be retried immediately and its late ACK cannot finish the retry", async () => {
  const { manager, getModal, sent, files } = fixture();
  await manager.protect({ path, revision, content: "remote", deleted: false });
  await manager.open(path);
  await getModal().submit("first attempt", false);
  manager.rejectReceipt(path, sent[0].clientOpId);
  await getModal().submit("retry", false);
  manager.rejectReceipt(path, sent[0].clientOpId);
  assert.equal(await manager.acknowledge(path, sent[0].clientOpId), false);
  assert.equal(await manager.acknowledge(path, sent[1].clientOpId), true);
  assert.equal(files.get(path), "retry");
});

test("offline choices preserve exact text and intent without touching the vault and never cross accounts", async () => {
  const { manager, plugin, sent, files } = fixture();
  plugin.websocket.isAuth = false;
  plugin.syncState = { conflictedPaths: new Set(["draft.md"]) };
  const draft = { configuration: false, deleted: false, local: "L", remote: "R", base: "", intent: "merged",
    parts: ["one\r\n", "two"], content: "one\r\ntwo" };
  assert.ok(manager.rememberDraft("draft.md", draft));
  assert.equal(manager.getDraft("draft.md").content, "one\r\ntwo");
  assert.equal(manager.rememberDraft("missing.md", draft), false);
  await manager.protect({ path, revision, content: "远端", deleted: false });
  assert.ok(manager.rememberDraft(path, { ...draft, configuration: true, intent: "remote" }));
  assert.equal(manager.getDraft(path).intent, "remote");
  assert.equal(sent.length, 0);
  assert.equal(files.get(path), "\uFEFF本机😊");
  manager.forgetDraft(path);
  assert.equal(manager.getDraft(path), undefined);
  assert.ok(manager.has(path));
  plugin.settings.apiToken = "different";
  assert.equal(manager.draftCount, 0);
  assert.equal(manager.getDraft("draft.md"), undefined);
});
