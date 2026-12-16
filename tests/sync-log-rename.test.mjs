import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

const root = path.resolve(import.meta.dirname, "..");

function normalizePath(p) {
  const parts = String(p).replace(/\\/g, "/").split("/");
  const out = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return out.join("/");
}

function loadModule(relPath, requireStub) {
  const sourcePath = path.join(root, relPath);
  const source = fs.readFileSync(sourcePath, "utf8");
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: sourcePath,
  }).outputText;
  const module = { exports: {} };
  const windowObj = { setTimeout, clearTimeout };
  vm.runInNewContext(
    transpiled,
    {
      require: requireStub,
      module,
      exports: module.exports,
      console,
      window: windowObj,
      setTimeout,
      clearTimeout,
      Date,
      Math,
    },
    { filename: sourcePath },
  );
  return module.exports;
}

// ---------------------------------------------------------------------------
// 1. Portable filename validation helpers / 跨平台文件名校验辅助函数
// ---------------------------------------------------------------------------
const helpers = loadModule("src/lib/utils/helpers.ts", (id) => {
  switch (id) {
    case "obsidian":
      return {
        setIcon: () => undefined,
        Notice: class { setMessage() {} hide() {} },
        normalizePath,
        TFolder: class {},
        Platform: { isWin: false, isAndroidApp: false, isMobile: false },
        App: class {},
      };
    case "../../i18n/lang":
      return { $: (key) => key };
    case "../../main":
      return {};
    case "../sync/sync_log_manager":
      return { SyncLogManager: { getInstance: () => ({ addOrUpdateLog: () => undefined }) } };
    case "../helpers_obsidian_bypass":
      return {
        nativeFetch: () => undefined,
        vaultDelete: () => undefined,
        dump: () => undefined,
        dumpError: () => undefined,
        setLogEnabled: () => undefined,
        logLevel: () => undefined,
      };
    default:
      throw new Error(`Unexpected require in helpers: ${id}`);
  }
});

assert.equal(helpers.getPathBaseName("folder/sub/note.md"), "note.md");
assert.equal(helpers.getPathBaseName("folder\\sub\\note.md"), "note.md");
assert.equal(helpers.getPathBaseName("bad:name.md"), "bad:name.md");

assert.equal(helpers.needsPortableFileNameFix("folder/normal.md"), false);
assert.equal(helpers.needsPortableFileNameFix("folder/bad:name.md"), true);
assert.equal(helpers.needsPortableFileNameFix('folder/bad"name.md'), true);
assert.equal(helpers.needsPortableFileNameFix("folder/trailing."), true);
assert.equal(helpers.needsPortableFileNameFix("folder/trailing "), true);
assert.equal(helpers.needsPortableFileNameFix("folder/slash/ok.md"), false);

// ---------------------------------------------------------------------------
// 2. SyncLogManager.replaceLogPath / 日志路径迁移
// ---------------------------------------------------------------------------
const logManagerModule = loadModule("src/lib/sync/sync_log_manager.ts", (id) => {
  switch (id) {
    case "obsidian":
      return { moment: () => ({ format: () => "2026-01-01 00:00:00" }) };
    case "../../main":
      return {};
    case "../utils/helpers":
      return { dumpError: () => undefined };
    case "../../i18n/lang":
      return { $: (key) => key };
    default:
      throw new Error(`Unexpected require in sync_log_manager: ${id}`);
  }
});

const { SyncLogManager } = logManagerModule;
const manager = SyncLogManager.getInstance();
manager.addLog("receive", "FileSyncRename", undefined, "success", "folder/old:name.md");
manager.addLog("receive", "NoteSyncModify", undefined, "success", "folder/unrelated.md");

assert.equal(manager.replaceLogPath("folder/old:name.md", "folder/new-name.md"), 1);
assert.equal(manager.getLogs().find((log) => log.path === "folder/new-name.md")?.path, "folder/new-name.md");
assert.ok(manager.getLogs().some((log) => log.path === "folder/unrelated.md"));
assert.equal(manager.replaceLogPath("folder/old:name.md", "folder/new-name.md"), 0);
assert.equal(manager.replaceLogPath("folder/new-name.md", "folder/New-Name.md"), 1);
assert.equal(manager.getLogs().find((log) => log.path === "folder/New-Name.md")?.path, "folder/New-Name.md");
manager.dispose();

console.log("sync-log-rename.test.mjs: all checks passed");
