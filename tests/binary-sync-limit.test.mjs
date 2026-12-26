import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import { loadTsModule } from "./helpers/load_ts.mjs";

const MB = 1024 * 1024;
const readSource = (name) => fs.readFileSync(new URL(`../src/lib/${name}.ts`, import.meta.url), "utf8");

function loadModule(source, globals = {}) {
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  vm.runInNewContext(outputText, { exports, require: () => ({}), ...globals });
  return exports;
}

const helpers = loadTsModule("src/lib/utils/helpers.ts", {
  fallbackEmpty: true,
  mocks: {
    "../helpers_obsidian_bypass": {},
    "../sync/sync_log_manager": {},
    "../../i18n/lang": {},
  },
});
const { isLargeBinarySyncRisk, describeBinarySyncLimit } = helpers;

test("disabling the limit ignores both the default and a saved zero limit", () => {
  for (const attachmentSyncLimit of [50, 0]) {
    const plugin = { settings: { binarySyncLimitEnabled: false, attachmentSyncLimit } };
    for (const size of [96, 500]) {
      assert.equal(isLargeBinarySyncRisk(size * MB, plugin), false);
    }
  }
});

test("enabled limits allow exactly the configured size, defaulting to 50 MB", () => {
  for (const attachmentSyncLimit of [undefined, 128, 0]) {
    const plugin = { settings: { binarySyncLimitEnabled: true, attachmentSyncLimit } };
    const limit = (attachmentSyncLimit ?? 50) * MB;
    assert.equal(isLargeBinarySyncRisk(limit, plugin), false);
    assert.equal(isLargeBinarySyncRisk(limit + 1, plugin), true);
  }
});

test("attachment skip logs use the configured limit", () => {
  assert.equal(describeBinarySyncLimit({ settings: { attachmentSyncLimit: 128 } }), "128 MB");
  const fileOperator = readSource("sync/operator_file");
  assert.ok(!/\bdescribeBinarySyncLimit\s*\(\s*\)/.test(fileOperator), "Missing plugin in limit description");
});

test("vault scan queues a 96 MB attachment only when the limit permits it", async () => {
  // Run the actual scan through hash completion, without starting a WebSocket session.
  const operator = readSource("sync/vault_scanner");
  const start = operator.indexOf("const round = plugin.fileHashManager.scanIndex");
  const end = operator.indexOf("commitScannedHashes(", start);
  assert.ok(start >= 0 && end > start, "Could not locate the vault scan in vault_scanner");

  class TFile {
    constructor(path, size) {
      this.path = path;
      this.extension = "bin";
      this.stat = { size, mtime: 1, ctime: 1 };
    }
  }
  const { scan } = loadModule(`
    export async function scan(plugin) {
      const isLoadLastTime = false;
      const files = [];
      let baseProcessedCount = 0;
      ${operator.slice(start, end)}
      return files;
    }
  `, { ...helpers, TFile, TFolder: class {}, hasPendingDownloadCommit: () => false });

  const list = [new TFile("small.bin", MB), new TFile("large.bin", 96 * MB)];
  async function queuedPaths(binarySyncLimitEnabled, attachmentSyncLimit) {
    const files = await scan({
      settings: { binarySyncLimitEnabled, attachmentSyncLimit },
      app: { vault: { getAllLoadedFiles: () => list } },
      fileHashManager: { getValidHash: () => "cached", getPathHash: () => null },
    });
    return Array.from(files, (file) => file.path);
  }

  assert.deepEqual(await queuedPaths(false, 50), ["small.bin", "large.bin"]);
  assert.deepEqual(await queuedPaths(false, 0), ["small.bin", "large.bin"]);
  assert.deepEqual(await queuedPaths(true, 50), ["small.bin"]);
  assert.deepEqual(await queuedPaths(true, 128), ["small.bin", "large.bin"]);
});
