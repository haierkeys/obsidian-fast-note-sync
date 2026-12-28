import assert from "node:assert/strict";
import { createTsLoader } from "./helpers/load_ts.mjs";

const local = new Map();
const disk = new Map();
const writes = [];
const files = new Map();
const read = [];
let quota = false;
let diskFail = false;
let localBudget = Infinity;
let localPeak = 0;
function localBytes() {
  let total = 0;
  for (const [k, v] of local) {
    if (typeof v === "string") total += k.length + v.length;
  }
  return total;
}
const loader = createTsLoader({
  globals: { window: { setTimeout, clearTimeout } },
  mocks: id => {
    if (id === "./hash_partitions") return undefined;
    if (id === "../../i18n/lang") return { $: key => key };
    if (id.endsWith("/helpers")) return {
      dump: () => {}, debounce: () => () => {},
      showSyncNotice: () => ({ setMessage() {}, hide() {} }),
      logMemorySnapshot: () => {},
      describeBinarySyncLimit: () => "10MB",
      isPathExcluded: path => path.startsWith("private/"),
      isLargeBinarySyncRisk: () => false,
      hashContentAsync: async text => text,
      hashArrayBuffer: async bytes => new TextDecoder().decode(bytes),
      hashFileAsync: async () => "file-hash",
      LocalStateFileMirror: class {
        constructor(_, key) { this.key = key; }
        async read() { return disk.get(this.key) ?? null; }
        scheduleWrite(raw) { this.pending = raw; if (!diskFail) disk.set(this.key, raw); }
        flush() { if (!diskFail && this.pending !== undefined) disk.set(this.key, this.pending); }
        async flushAsync() {
          if (diskFail) return false;
          if (this.pending !== undefined) disk.set(this.key, this.pending);
          return true;
        }
      },
    };
    return {};
  },
});
const { FileHashManager } = loader.load("src/lib/storage/file_hash_manager.ts");
const { HttpApiService } = loader.load("src/lib/api/http_api_service.ts");
const { mirrorBucket } = loader.load("src/lib/storage/hash_partitions.ts");

// Golden vectors shared with the server's TestMirrorPathBucket_MatchesJSFNV1aUTF16.
for (const [path, expected] of [
  ["", 25], ["a.md", 11], ["notes/hello.md", 10], ["日记/测试.md", 50],
  ["📝/😀-note.md", 13], ["folder/👨‍👩‍👧‍👦/test.png", 49], ["assets/photo 2026.jpg", 28],
]) assert.equal(mirrorBucket(path), expected);

const { configIsPathExcluded } = loader.load("src/lib/utils/path_rules.ts");
const plugin = {
  app: { vault: { configDir: ".obsidian" } }, manifest: { id: "renamed" },
  settings: { syncExcludeWhitelist: ".*" },
};
for (const name of ["hash-index-v1.json", "hash-v1-0.json", "hash-v1-63.json"]) {
  assert.equal(configIsPathExcluded(".obsidian/plugins/renamed/" + name, plugin), true);
  assert.equal(configIsPathExcluded(".obsidian/plugins/other/" + name, plugin), false);
}

const p = {
  app: {
    loadLocalStorage: key => local.get(key) ?? null,
    saveLocalStorage(key, value) {
      if (value === null || value === undefined) {
        writes.push(key);
        local.delete(key);
        return;
      }
      if (quota) throw Error("quota");
      const prev = local.get(key);
      const prevSize = typeof prev === "string" ? key.length + prev.length : 0;
      const nextSize = localBytes() - prevSize + key.length + String(value).length;
      if (nextSize > localBudget) throw Error("QuotaExceededError");
      writes.push(key);
      local.set(key, String(value));
      localPeak = Math.max(localPeak, localBytes());
    },
    vault: {
      getName: () => "TestVault",
      getFiles: () => Array.from(files.values()),
      getFileByPath: path => files.get(path),
      async read(file) { return file.text ?? "note-body"; },
      async readBinary(file) {
        read.push(file.path);
        if (file.read) return file.read();
        return new TextEncoder().encode("same").buffer;
      },
    },
  },
  settings: { api: "https://example.com", vault: "a & b", apiToken: "token", syncEnabled: true },
  syncState: { conflictedPaths: new Set() }, websocket: { isAuth: true },
  pendingNoteModifies: new Map(), pendingUploadHashes: new Map(),
  scannedNoteHashes: new Map(), scannedFileHashes: new Map(),
};
p.api = new HttpApiService(p);
async function audit() {
  mgr.auditSlice();
  for (let i = 0; i < 200 && mgr.recovering; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(!mgr.recovering, "background repair settled");
}
const open = async () => {
  const manager = new FileHashManager(p);
  await manager.initialize();
  return manager;
};

const paths = ["a.md", "日记/测试.md", "assets/photo 2026.jpg", ...Array.from({ length: 1024 }, (_, i) => i + ".md")];
const legacy = Object.fromEntries(paths.map(path => [path, { hash: "computed", size: 4, mtime: 1 }]));
local.set("fns-fileHashMap", JSON.stringify(legacy));
local.set("fns-syncHashMap", JSON.stringify(Object.fromEntries(paths.map(path => [path, "base"]))));
let mgr = await open();
assert.equal(mgr.getAllPaths().length, paths.length);
assert.ok(local.has("fns-hash-index-v1"));
writes.length = 0;
mgr.setFileHash("a.md", "ack", 2, 4);
mgr.flush();
assert.deepEqual(writes, ["fns-hash-v1-11", "fns-hash-index-v1"]);
mgr = await open();
assert.equal(mgr.getValidHash("a.md", 2, 4), "ack");
assert.equal(mgr.getPathHash("a.md"), "ack");
assert.equal(mgr.getValidHash("日记/测试.md", 1, 4), "computed");
assert.equal(mgr.getPathHash("日记/测试.md"), "base");
mgr.removeCachedHash("a.md");
mgr.setBaselineHash("baseline.md", "ack");
mgr.bulkSetFromScanned(new Map([["local.md", { hash: "local", size: 4, mtime: 1 }]]));
mgr.removeFileHashes(["1.md", "2.md"]);
mgr.flush();
mgr = await open();
assert.equal(mgr.getValidHash("a.md", 2, 4), null);
assert.equal(mgr.getPathHash("a.md"), "ack");
assert.equal(mgr.getPathHash("baseline.md"), "ack");
assert.equal(mgr.getValidHash("local.md", 1, 4), "local");
assert.equal(mgr.getPathHash("local.md"), null);
assert.equal(mgr.getPathHash("1.md"), null);
assert.equal(mgr.getPathHash("2.md"), null);

// Quota failure leaves old localStorage. Prefer newer disk manifest + matching rows.
quota = true;
mgr.setFileHash("a.md", "new", 3, 4);
mgr.flush();
quota = false;
mgr = await open();
assert.equal(mgr.getPathHash("a.md"), "new");
local.clear();
mgr = await open();
assert.equal(mgr.getPathHash("a.md"), "new", "restore from the mobile file mirror");
local.set("fns-hash-v1-11", "[]");
mgr = await open();
assert.equal(mgr.getPathHash("a.md"), "new", "repair a bad local copy from a matching disk shard");

// Never adopt another vault's baselines, even if the device kept its local cache.
p.settings.vault = "other";
assert.equal((await open()).getAllPaths().length, 0);
p.settings.vault = "a & b";

const item = path => ({ path, revision: 1, contentHash: "same", size: 4 });
const reply = (kind, items) => ({
  status: 200, json: { code: 200, data: { mirror: 1, vault: "a & b", kind, items } },
});
for (const invalid of [
  reply("file", []),
  { status: 200, json: { code: 200, data: { ...reply("note", []).json.data, vault: "other" } } },
]) {
  p.api.request = async () => invalid;
  await assert.rejects(p.api.mirrorBuckets("note", [11]));
}
// Malformed or duplicate rows inside a valid mirror reply are skipped while healthy rows survive.
p.api.request = async () => reply("note", [
  { ...item("bad-size.md"), size: -1 },
  item("a.md"),
  item("a.md"),
  null,
  { path: "", contentHash: "same", revision: 1, size: 4 },
]);
const filtered = await p.api.mirrorBuckets("note", [11]);
assert.deepEqual(JSON.parse(JSON.stringify(filtered)), [item("a.md")]);
await assert.rejects(p.api.mirrorBuckets("note", []));
await assert.rejects(p.api.mirrorBuckets("file", [64]));

// Legacy HTTP 200 without mirror: 1 backs off for the rest of the session on that endpoint.
{
  const legacyApi = new HttpApiService(p);
  let legacyCalls = 0;
  legacyApi.request = async () => { legacyCalls++; return { status: 200, json: { code: 200, data: [] } }; };
  await assert.rejects(legacyApi.mirrorBuckets("note", [11]));
  await assert.rejects(legacyApi.mirrorBuckets("note", [11]));
  assert.equal(legacyCalls, 1, "legacy HTTP 200 without mirror:1 must trigger session backoff");
}

// Timeout via AbortController aborts hung mirror requests cleanly.
{
  const timeoutApi = new HttpApiService(p);
  timeoutApi.request = (_endpoint, options) => new Promise((_resolve, reject) => {
    options.signal.addEventListener("abort", () => reject(new Error("aborted")));
  });
  await assert.rejects(timeoutApi.mirrorBuckets("note", [11], 10), /aborted/);
}

function damage(id) {
  local.set("fns-hash-v1-" + id, "[]");
  disk.set("hash-v1-" + id + ".json", "[]");
}
damage(11);
damage(28);
mgr = await open();
assert.equal(mgr.getPathHash("a.md"), null);
assert.equal(mgr.getPathHash("日记/测试.md"), "base", "healthy shards survive");
assert.equal(mgr.getAllPaths().includes("a.md"), false, "no inferred offline deletion");
const file = path => ({ path, stat: { mtime: 3, size: 4 } });
function inBucket(prefix) {
  let n = 0;
  while (mirrorBucket(prefix + n + ".md") !== 11) n++;
  return prefix + n + ".md";
}
const skipped = ["changed", "private/", "../", "file:", "empty", "read-error", "pending", "edited"].map(inBucket);
const photo = "assets/photo 2026.jpg";
for (const path of ["a.md", photo, ...skipped]) files.set(path, file(path));
files.get(skipped[4]).read = () => new ArrayBuffer(0);
files.get(skipped[5]).read = () => { throw Error("denied"); };
p.pendingUploadHashes.set(skipped[6], "pending");
files.get(skipped[7]).read = () => {
  mgr.markDirty(files.get(skipped[7]));
  return new TextEncoder().encode("same").buffer;
};
const requests = [];
p.api.request = async (endpoint, options) => {
  assert.equal(options.method, "GET");
  const url = new URL(endpoint, p.settings.api);
  requests.push(url.pathname);
  assert.equal(url.searchParams.get("buckets"), "11,28");
  assert.equal(url.searchParams.get("vault"), p.settings.vault);
  assert.equal(url.searchParams.get("mirror"), "1");
  if (url.pathname === "/api/files") return reply("file", [item(photo)]);
  const rows = skipped.map(item);
  rows[0].contentHash = "different";
  return reply("note", [item("a.md"), ...rows, item(inBucket("remote-only"))]);
};
await audit();
assert.deepEqual(requests, ["/api/notes", "/api/files"]);
mgr = await open();
assert.equal(mgr.getPathHash("a.md"), "same");
assert.equal(mgr.getPathHash(photo), "same");
for (const path of skipped) assert.equal(mgr.getPathHash(path), null, path);
for (const i of [1, 2, 3, 6]) assert.ok(!read.includes(skipped[i]));
assert.equal(mgr.getPathHash(inBucket("remote-only")), null);

// Legacy endpoints back off. Clearing the cache invalidates in-flight mirror requests.
damage(11);
mgr = await open();
let count = 0;
p.api.request = async () => { count++; return { status: 404, json: null }; };
await audit();
mgr.auditSlice();
assert.equal(count, 1);
assert.equal(mgr.getPathHash("a.md"), null);
p.api = new HttpApiService(p);
mgr = await open();
p.api.request = async () => { mgr.clearAll(); return reply("note", [item("a.md")]); };
await audit();
mgr = await open();
assert.equal(mgr.getAllPaths().length, 0);

// A lost manifest must not trigger the legacy first-install migration.
local.set("fns-syncHashMap", JSON.stringify({ "stale.md": "old" }));
local.delete("fns-hash-index-v1");
disk.delete("hash-index-v1.json");
mgr = await open();
assert.equal(mgr.getPathHash("stale.md"), null);
assert.equal(mgr.getAllPaths().length, 0);

// [HIGH-1] Reject fork 3.3.6 fns-map-1 envelope so metadata keys never become vault paths.
{
  local.clear();
  disk.clear();
  local.set("fns-fileHashMap", JSON.stringify({
    format: "fns-map-1",
    generation: 5,
    rows: [["real.md", { hash: "h", mtime: 1, size: 2 }]],
    checksum: 12345,
  }));
  const envMgr = await open();
  assert.equal(envMgr.getPathHash("format"), null);
  assert.equal(envMgr.getPathHash("generation"), null);
  assert.equal(envMgr.getPathHash("rows"), null);
  assert.equal(envMgr.getPathHash("checksum"), null);
}

// [HIGH-2] Trailing slash on settings.api keeps the same scope; switching vault rebinds cleanly.
{
  local.clear();
  disk.clear();
  p.settings.api = "https://sync.example.com/";
  p.settings.vault = "VaultA";
  const scopeMgr = await open();
  const bulk = new Map();
  for (let i = 0; i < 1030; i++) bulk.set(`n/${i}.md`, { hash: "h" + i, mtime: 1, size: 2 });
  scopeMgr.bulkSetFromScanned(bulk);
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  // Stripping trailing slash must NOT freeze persist().
  p.settings.api = "https://sync.example.com";
  scopeMgr.setFileHash("n/0.md", "updated-hash", 2, 3);
  scopeMgr.flush();
  const reloaded = await open();
  assert.equal(reloaded.getPathHash("n/0.md"), "updated-hash", "trailing slash normalization must not freeze persist()");
  // Switching vault rebinds cleanly instead of permanently locking persist().
  p.settings.vault = "VaultB";
  reloaded.rebindScope();
  reloaded.setFileHash("n/1.md", "vault-b-hash", 3, 4);
  reloaded.flush();
  const reloadedB = await open();
  assert.equal(reloadedB.getPathHash("n/1.md"), "vault-b-hash", "rebindScope must persist under new vault scope");
}

// [MEDIUM-1] Corrupt localStorage manifest must fall back to healthy disk backup.
{
  const savedIndex = disk.get("hash-index-v1.json");
  assert.ok(savedIndex, "disk manifest backup should exist");
  local.set("fns-hash-index-v1", "{corrupt-json");
  const healed = await open();
  assert.equal(healed.getPathHash("n/1.md"), "vault-b-hash", "corrupt localStorage manifest must recover from disk backup");
  assert.ok(JSON.parse(local.get("fns-hash-index-v1")).generation > 0, "localStorage manifest should be healed");
}

// [MEDIUM-2] Initial partitionIfLarge frees monolithic localStorage before writing shards (no 2x quota peak).
{
  local.clear();
  disk.clear();
  const mono = {};
  for (let i = 0; i < 1024; i++) mono[`q/${i}.md`] = { hash: "h" + i, mtime: 1, size: 2 };
  const monoRaw = JSON.stringify(mono);
  local.set("fns-fileHashMap", monoRaw);
  localPeak = 0;
  // Tight budget: > 1.3x monolithic payload, well below 2x monolithic + shards simultaneously.
  localBudget = Math.floor(monoRaw.length * 1.55);
  const qMgr = await open();
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.equal(qMgr.getPathHash("q/0.md"), "h0");
  assert.equal(local.has("fns-fileHashMap"), false, "monolithic localStorage key should be retired");
  assert.ok(local.has("fns-hash-index-v1"), "partitioned manifest should be written within tight budget");
  localBudget = Infinity;
}
