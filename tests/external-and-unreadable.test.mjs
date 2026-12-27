// Regression tests for external document isolation (including hash cache self-healing),
// non-empty unreadable file detection, and conflict-data status flags.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const noop = () => {};

function normalizePath(p) {
  return String(p || "").replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/+|\/+$/g, "");
}

function transpile(relPath) {
  const src = readFileSync(new URL("../src/" + relPath, import.meta.url), "utf8");
  return ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: relPath,
  }).outputText;
}

function loadTs(relPath, requireStub, extraGlobals = {}) {
  const module = { exports: {} };
  runInNewContext(
    transpile(relPath),
    {
      module,
      exports: module.exports,
      require: requireStub,
      console,
      Number,
      String,
      Boolean,
      Object,
      Array,
      JSON,
      Date,
      Map,
      Set,
      RegExp,
      Promise,
      Uint8Array,
      ArrayBuffer,
      TextEncoder,
      TextDecoder,
      Math,
      Error,
      window: { setTimeout, clearTimeout },
      setTimeout,
      clearTimeout,
      ...extraGlobals,
    },
    { filename: relPath },
  );
  return module.exports;
}

class FakeTFile {
  constructor(path, size = 0, mtime = 1000) {
    this.path = path;
    this.stat = { size, mtime, ctime: mtime };
    const dot = path.lastIndexOf(".");
    this.extension = dot >= 0 ? path.slice(dot + 1) : "";
  }
}

const realHelpers = {
  ...loadTs("lib/utils/path_rules.ts", assert.fail),
  ...loadTs("lib/utils/note_reader.ts", id => {
    if (id === "./common_utils") return { formatFileSize: String };
    if (id === "../../i18n/lang") return { $: key => key };
    assert.fail(id);
  }),
  dump: noop,
  dumpError: noop,
  hashContent: String,
};

const fileHashMod = loadTs("lib/storage/file_hash_manager.ts", (id) => {
  switch (id) {
    case "../../i18n/lang": return { $: String };
    case "obsidian":
      return { Platform: { isAndroidApp: false, isMobile: false } };
    case "../utils/helpers":
      return {
        ...realHelpers,
        debounce: (fn) => Object.assign((...args) => fn(...args), { cancel: noop }),
        LocalStateFileMirror: class {
          async read() { return null; }
          async write() {}
          scheduleWrite() {}
          async flush() {}
          async remove() {}
        },
      };
    default:
      throw new Error(`Unexpected require in file_hash_manager.ts: ${id}`);
  }
});

const localStorageMod = loadTs("lib/storage/local_storage_manager.ts", (id) => {
  switch (id) {
    case "obsidian":
      return { normalizePath };
    case "../utils/helpers":
      return realHelpers;
    case "../sync/operator_config":
      return {
        configModify: async () => {},
        configDelete: async () => {},
      };
    case "../sync/config_conflict_manager":
      return {
        markConfigConflict: noop,
      };
    default:
      throw new Error(`Unexpected require in local_storage_manager.ts: ${id}`);
  }
});

test("isExternalDocumentPath blocks external URIs/drives/traversals and allows normal vault paths", () => {
  const externalCases = [
    "file:C:/Users/example/Documents/AGENTS.md",
    "FILE:C:\\Users\\example\\.dsh\\AGENTS.md",
    "file:///etc/hosts",
    "file:/home/user/doc.md",
    "C:/Users/example/doc.md",
    "C:note.md",
    "D:\\vault\\outside.md",
    "/home/user/outside.md",
    "//server/share/doc.md",
    "obsidian://open?vault=demo",
    "../outside.md",
    "notes/../../outside.md",
    "",
    "   ",
    "bad\0name.md",
  ];
  for (const p of externalCases) {
    assert.equal(realHelpers.isExternalDocumentPath(p), true, `expected external: ${JSON.stringify(p)}`);
  }

  const vaultCases = [
    "AGENTS.md",
    "Notes/Daily/2026-12-27.md",
    "Notes/a..b.md",
    ".obsidian/app.json",
    "中文目录/文档.md",
    "Notes/Note:Draft.md",
  ];
  for (const p of vaultCases) {
    assert.equal(realHelpers.isExternalDocumentPath(p), false, `expected vault path: ${JSON.stringify(p)}`);
  }
});

test("external documents stay excluded even under wildcard whitelist", () => {
  const plugin = {
    manifest: { id: "fast-note-sync" },
    app: { vault: { configDir: ".obsidian" } },
    settings: {
      syncListMode: "whitelist",
      syncExcludeWhitelist: "Notes/*\nfile:*",
      syncExcludeFolders: "",
      syncExcludeExtensions: "",
    },
  };
  const external = "file:C:/Users/example/Documents/AGENTS.md";
  assert.equal(realHelpers.isPathExcluded(external, plugin), true);
  assert.equal(realHelpers.isFolderSyncPathExcluded(external, plugin), true);
  assert.equal(realHelpers.configIsPathExcluded(external, plugin), true);
  assert.equal(realHelpers.isPathExcluded("Notes/OK.md", plugin), false);
});

test("FileHashManager never caches external paths and prunes contaminated persisted entries", () => {
  const store = new Map();
  const app = {
    vault: {
      configDir: ".obsidian",
      getFiles: () => [],
      adapter: { exists: async () => false, read: async () => "", write: async () => {} },
    },
    loadLocalStorage: (k) => store.get(k) ?? null,
    saveLocalStorage: (k, v) => {
      if (v === null) store.delete(k);
      else store.set(k, v);
    },
  };
  const plugin = { app, manifest: { id: "fast-note-sync" }, settings: {} };
  const fhm = new fileHashMod.FileHashManager(plugin);
  const external = "file:C:/Users/example/Documents/AGENTS.md";

  fhm.setFileHash(external, "abc", 1000, 128);
  fhm.setBaselineHash(external, "abc");
  fhm.bulkSetFromScanned(new Map([[external, { hash: "abc", mtime: 1000, size: 128 }]]));
  fhm.setFileHashes([[external, "abc"], ["Notes/Valid.md", "h1"]], () => ({ mtime: 2000, size: 10 }));

  assert.equal(fhm.getPathHash(external), null);
  assert.equal(fhm.getValidHash(external, 1000, 128), null);
  assert.equal(fhm.getAllPaths().includes(external), false);
  assert.equal(fhm.getValidHash("Notes/Valid.md", 2000, 10), "h1");

  // Simulate contaminated persisted legacy maps and verify pruning on parse
  const contaminatedSync = JSON.stringify({
    [external]: "bad-hash",
    "Notes/Keep.md": "good-hash",
  });
  assert.equal(fhm.parseAndLoadSync(contaminatedSync), true);
  assert.equal(fhm.getPathHash(external), null);
  assert.equal(fhm.getPathHash("Notes/Keep.md"), "good-hash");
  assert.deepEqual(fhm.getAllPaths(), ["Notes/Keep.md"]);

  const contaminatedHash = JSON.stringify({
    [external]: { hash: "bad-hash", mtime: 1000, size: 10 },
    "Notes/Keep.md": { hash: "good-hash", mtime: 2000, size: 20 },
  });
  assert.equal(fhm.parseAndLoad(contaminatedHash), true);
  assert.equal(fhm.hashMap.has(external), false);
  assert.equal(fhm.hashMap.has("Notes/Keep.md"), true);
  assert.equal(Object.hasOwn(JSON.parse(store.get("fns-fileHashMap")), external), false);
});

test("LocalStorageManager strips external paths from persisted conflicted paths", () => {
  const store = new Map();
  const external = "file:C:/Users/example/Documents/AGENTS.md";
  store.set("fns-conflicted-paths", JSON.stringify([external, "Notes/A.md"]));
  const plugin = {
    app: {
      loadLocalStorage: (k) => store.get(k) ?? null,
      saveLocalStorage: (k, v) => {
        if (v === null) store.delete(k);
        else store.set(k, v);
      },
    },
    settings: {},
  };
  const lsm = new localStorageMod.LocalStorageManager(plugin);
  const loaded = lsm.getConflictedPaths();
  assert.deepEqual(Array.from(loaded), ["Notes/A.md"]);
  assert.deepEqual(JSON.parse(store.get("fns-conflicted-paths")), ["Notes/A.md"]);

  lsm.setConflictedPaths(new Set([external, "Notes/B.md"]));
  assert.deepEqual(JSON.parse(store.get("fns-conflicted-paths")), ["Notes/B.md"]);
});

test("readVaultNoteText guards non-empty unreadable files while permitting empty & BOM-only files", async () => {
  const makeApp = ({ read, liveSize, readBinary }) => ({
    vault: {
      read,
      readBinary,
      adapter: {
        stat: async () => (liveSize === undefined ? null : { size: liveSize, mtime: 1000, ctime: 1000 }),
      },
    },
  });

  // 1. Normal non-empty file succeeds
  const normal = new FakeTFile("Notes/Normal.md", 12);
  assert.equal(await realHelpers.readVaultNoteText(makeApp({ read: async () => "hello world!" }), normal), "hello world!");

  // 2. Genuine 0-byte empty file succeeds
  const empty = new FakeTFile("Notes/Empty.md", 0);
  assert.equal(await realHelpers.readVaultNoteText(makeApp({ read: async () => "" }), empty), "");

  // 3. Stale stat.size > 0 but live adapter.stat confirms 0 bytes succeeds
  const truncated = new FakeTFile("Notes/Truncated.md", 50);
  assert.equal(await realHelpers.readVaultNoteText(makeApp({ read: async () => "", liveSize: 0 }), truncated), "");

  // 4. UTF-8 BOM-only 3-byte file succeeds (not misclassified as unreadable)
  const bomFile = new FakeTFile("Notes/Bom.md", 3);
  const bomBuf = new Uint8Array([0xef, 0xbb, 0xbf]).buffer;
  assert.equal(
    await realHelpers.readVaultNoteText(makeApp({ read: async () => "", liveSize: 3, readBinary: async () => bomBuf }), bomFile),
    "",
  );

  // 5. Non-empty file returning "" throws UnreadableNonEmptyFileError
  const silentEmpty = new FakeTFile("Notes/Unreadable.md", 256);
  await assert.rejects(
    () => realHelpers.readVaultNoteText(makeApp({ read: async () => "", liveSize: 256 }), silentEmpty),
    (err) => err instanceof realHelpers.UnreadableNonEmptyFileError && err.size === 256,
  );

  // 6. Non-empty file throwing read error throws UnreadableNonEmptyFileError
  const locked = new FakeTFile("Notes/Locked.md", 512);
  await assert.rejects(
    () => realHelpers.readVaultNoteText(makeApp({ read: async () => { throw new Error("EACCES"); }, liveSize: 512 }), locked),
    (err) => err instanceof realHelpers.UnreadableNonEmptyFileError && err.size === 512 && err.message.includes("EACCES"),
  );
});


test("upgrade preserves the acknowledged mirror even if all localStorage baselines are external", async () => {
  const store = new Map([
    ["fns-syncHashMap", JSON.stringify({ "file:C:/outside.md": "bad" })],
    ["fns-fileHashMap", JSON.stringify({ "A.md": "unsent", "../outside.md": "bad" })],
  ]);
  const app = {
    loadLocalStorage: key => store.get(key),
    saveLocalStorage: (key, value) => store.set(key, value),
  };
  const manager = new fileHashMod.FileHashManager({ app, settings: {} });
  manager.syncMirror.read = async () => JSON.stringify({ "A.md": "ack", "/outside.md": "bad" });
  await manager.initialize();
  assert.equal(manager.getPathHash("A.md"), "ack");
  assert.deepEqual(JSON.parse(store.get("fns-syncHashMap")), { "A.md": "ack" });
  assert.deepEqual(Object.keys(JSON.parse(store.get("fns-fileHashMap"))), ["A.md"]);
});

test("conflict loading distinguishes an unavailable side and a real empty file", async () => {
  const read = realHelpers.readConflictSide;
  assert.equal((await read(async () => "")).unreadable, false);
  assert.equal((await read(async () => { throw new Error("locked"); })).unreadable, true);
  const app = { vault: { read: async () => "", adapter: { stat: async () => ({ size: 2 }) } } };
  for (const bytes of [[255, 254], [254, 255]]) {
    app.vault.readBinary = async () => Uint8Array.from(bytes).buffer;
    assert.equal(await realHelpers.readVaultNoteText(app, new FakeTFile("A.md", 2)), "");
  }
  app.vault.readBinary = async () => new Uint8Array([32, 32]).buffer;
  await assert.rejects(realHelpers.readVaultNoteText(app, new FakeTFile("A.md", 0)));
});
