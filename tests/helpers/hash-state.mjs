import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";

export const root = new URL("../../", import.meta.url);
const noop = () => {};

function load(relativePath, imports) {
  const { outputText } = ts.transpileModule(fs.readFileSync(new URL(relativePath, root), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  });
  const module = { exports: {} };
  vm.runInNewContext(outputText, { module, exports: module.exports, console, TextEncoder, crypto,
    activeDocument: undefined, window: { setTimeout, clearTimeout },
    require(name) {
      if (name in imports) return imports[name];
      throw new Error(`Unexpected require in ${relativePath}: ${name}`);
    },
  }, { filename: relativePath });
  return module.exports;
}

const i18n = { $: key => key };
const helpers = load("src/lib/utils/helpers.ts", {
  obsidian: { Notice: class { setMessage() {} hide() {} }, normalizePath: path => path,
    TFolder: class {}, Platform: { isMobile: false }, App: class {} },
  "../../i18n/lang": i18n,
  "../sync/sync_log_manager": { SyncLogManager: { getInstance: () => ({ addOrUpdateLog: noop }) } },
  "../helpers_obsidian_bypass": { dump: noop, dumpError: noop },
});
const storage = load("src/lib/storage/versioned_hash_store.ts", { "../utils/helpers": helpers });
export const { FileHashManager } = load("src/lib/storage/file_hash_manager.ts", {
  "../utils/helpers": helpers, "./versioned_hash_store": storage, "../../i18n/lang": i18n,
});
const dir = ".obsidian/plugins/fast-note-sync";
export const cachePath = `${dir}/fileHashMap.json`;
export const baselinePath = `${dir}/syncHashMap.json`;
export const previous = path => path.replace(/\.json$/, ".previous.json");
export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export function fixture({ local = new Map(), files = new Map(), metadata = new Map(), onGetFiles = noop, maySave = () => true } = {}) {
  const dirs = new Set();
  const plugin = {
    manifest: { id: "fast-note-sync", dir },
    settings: { api: "https://example.invalid/Sync/v1/", apiToken: "test-token", vault: "TestVault" },
    localStorageManager: { getMetadata: key => metadata.get(key) },
    app: {
      loadLocalStorage: key => local.get(key) ?? null,
      saveLocalStorage: (key, value) => { if (maySave(key, value)) local.set(key, value); },
      vault: {
        configDir: ".obsidian", getName: () => "TestVault", getFiles: () => { onGetFiles(); return []; },
        adapter: {
          exists: async path => files.has(path) || dirs.has(path), mkdir: async path => { dirs.add(path); },
          read: async path => {
            if (!files.has(path)) throw new Error(`ENOENT: ${path}`);
            return files.get(path);
          },
          write: async (path, data) => { files.set(path, data); },
        },
      },
    },
  };
  return { plugin, local, files, metadata, open: () => new FileHashManager(plugin) };
}
