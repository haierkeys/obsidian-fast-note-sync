import assert from "node:assert/strict";
import { createTsLoader } from "./helpers/load_ts.mjs";

// #275: a read-only client must not upload local config when the server asks for it
// (SettingSyncNeedUpload), must still complete the page item, and must keep receiving server config.
// #275：只读客户端收到服务端补传请求（SettingSyncNeedUpload）时不得上传本地配置，
// 但仍须完成该页条目，并能继续接收服务端配置。
const configPath = ".obsidian/app.json";
const helpers = new Proxy({
  isPathInConfigSyncDirs: () => true,
  configIsPathExcluded: () => false,
  hashContent: s => `h:${s}`,
  hashFileAsync: async (app, p) => `h:${new TextDecoder().decode(await app.vault.adapter.readBinary(p))}`,
  getSafeCtime: stat => stat.ctime,
}, { get: (target, name) => target[name] ?? (() => undefined) });
const config = createTsLoader({
  fallbackEmpty: true,
  globals: { window: { setTimeout: () => 1, clearTimeout() {} } },
  mocks: (id) => {
    if (id === "obsidian") return { normalizePath: p => p, Platform: { isMobile: false } };
    if (id.includes("utils/helpers")) return helpers;
    if (id.includes("sync_log_manager")) return { SyncLogManager: { getInstance: () => ({ addLog() {} }) } };
    if (id.includes("i18n")) return { $: k => k };
    if (id.startsWith("./")) return {};
    return undefined;
  },
}).load("src/lib/sync/operator_config.ts");

function fixture(readonly) {
  const files = new Map([[configPath, { text: "{}", mtime: 200 }]]);
  const sent = [], completed = [], slots = [], hashes = new Map(), ignored = new Set();
  const adapter = {
    exists: async p => files.has(p) || p === ".obsidian",
    stat: async p => (files.has(p) ? { mtime: files.get(p).mtime, ctime: 1, size: files.get(p).text.length } : null),
    readBinary: async p => new TextEncoder().encode(files.get(p).text).buffer,
    write: async (p, text, opts) => { files.set(p, { text, mtime: opts.mtime }); },
  };
  const plugin = {
    settings: { configSyncEnabled: true, readonlySyncEnabled: readonly, vault: "v" },
    app: { vault: { adapter, configDir: ".obsidian" } },
    configHashManager: {
      isReady: () => true, getPathHash: p => hashes.get(p) ?? null, getValidHash: () => null,
      setFileHash: (p, hash) => hashes.set(p, hash),
    },
    configSyncTasks: { failed: 0 },
    syncState: { pendingConfigPushPageIndex: new Map() },
    pendingConfigModifies: new Map(), pendingConfigDeleteAcks: new Set(),
    lastSyncMtime: new Map(), lastSyncPathDeleted: new Set(), ignoredConfigFiles: ignored,
    localStorageManager: { syncPathPrefix: "_localStorage/", savePending() {}, getMetadata: () => 0, setMetadata() {} },
    concurrencyLimiter: { waitForSlot: async p => slots.push(p) > 0, releaseSlot() {} },
    websocket: { SendMessage: async (action, data, _type, after) => { sent.push([action, data.path]); after?.(); } },
    addIgnoredConfigFile: p => ignored.add(p), removeIgnoredConfigFile: p => ignored.delete(p),
    recordSyncCompleted: (...a) => completed.push(a),
  };
  return { plugin, files, sent, completed, slots, hashes, ignored };
}

// Server upload request: only a writable client answers it
// 服务端补传请求：仅非只读客户端响应
for (const readonly of [false, true]) {
  const f = fixture(readonly);
  await config.receiveConfigUpload({ path: configPath, pageIndex: 2 }, f.plugin);
  assert.deepEqual(f.sent, readonly ? [] : [["SettingModify", configPath]], `server upload request, readonly=${readonly}`);
  assert.deepEqual(f.completed, readonly ? [["setting", 2]] : [], "a skipped request completes its own page item right away");
  assert.equal(f.slots.length, readonly ? 0 : 1, "a skipped request takes no upload slot");
  assert.equal(f.plugin.pendingConfigModifies.size, readonly ? 0 : 1, "a skipped request leaves no pending hash");
  assert.equal(f.plugin.syncState.pendingConfigPushPageIndex.size, readonly ? 0 : 1, "a skipped request waits for no Ack");
  assert.equal(f.hashes.size, 0, "no hash is recorded before the server confirms");
  assert.equal(f.ignored.size, 0, "the path is not left ignored");
}

// After a skipped request, a server push still replaces the local file
// 跳过补传后，服务端下发的配置仍能写入本地
{
  const f = fixture(true);
  await config.receiveConfigUpload({ path: configPath, pageIndex: 0 }, f.plugin);
  const content = '{"spellcheck":true}';
  await config.receiveConfigSyncModify({ path: configPath, content, contentHash: `h:${content}`, mtime: 100, ctime: 1, pageIndex: 1 }, f.plugin);
  assert.equal(f.files.get(configPath).text, content, "server config is written locally");
  assert.equal(f.hashes.get(configPath), `h:${content}`);
  assert.deepEqual(f.completed, [["setting", 0], ["setting", 1]]);
  assert.deepEqual(f.sent, []);
}

// Local edits, localStorage changes and deletes stay local
// 本地修改、localStorage 变更与删除均不发送
{
  const f = fixture(true);
  await config.configModify(configPath, f.plugin, true);
  await config.configModify("_localStorage/key", f.plugin, false, "value");
  await config.configDelete(configPath, f.plugin, true);
  assert.deepEqual(f.sent, []);
}
console.log("readonly config upload tests passed");
