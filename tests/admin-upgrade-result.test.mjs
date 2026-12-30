import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

const root = path.resolve(import.meta.dirname, "..");
const sourcePath = path.join(root, "src", "lib", "api", "http_api_service.ts");
const source = fs.readFileSync(sourcePath, "utf8");

const transpiled = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2020,
    esModuleInterop: true,
  },
  fileName: sourcePath,
}).outputText;

const moduleObj = { exports: {} };
const requireStub = (id) => {
  switch (id) {
    case "obsidian":
      return { requestUrl: async () => { throw new Error("unexpected requestUrl"); } };
    case "../utils/helpers":
      return {
        hashContent: () => "hash",
        addRandomParam: (url) => url,
        showSyncNotice: () => undefined,
        dump: () => undefined,
        dumpError: () => undefined,
        nativeFetch: async () => { throw new Error("unexpected nativeFetch"); },
        isAllowedRedirect: () => true,
      };
    case "../utils/types":
      return { CLIENT_TYPE: "ObsidianPlugin" };
    case "../../i18n/lang":
      return { $: (k) => k, getLocale: () => "zh-cn" };
    default:
      throw new Error(`Unexpected require in http_api_service.ts: ${id}`);
  }
};

vm.runInNewContext(transpiled, {
  module: moduleObj,
  exports: moduleObj.exports,
  require: requireStub,
  URL,
  URLSearchParams,
  AbortController,
  window: { setTimeout, clearTimeout },
  console,
  setTimeout,
  clearTimeout,
});

const { HttpApiService } = moduleObj.exports;

const createService = (responder) => {
  const svc = new HttpApiService({
    runApi: "https://example.com",
    settings: { api: "https://example.com", apiToken: "tok", vault: "V" },
  });
  svc.request = async (endpoint, options) => responder(endpoint, options);
  return svc;
};

test("adminUpgradeDetailed surfaces real error details and succeeds on code 1", async () => {
  const svcErr = createService(() => ({
    status: 200,
    json: {
      code: 500,
      message: "failed",
      details: ["Upgrade is already in progress"],
    },
  }));
  const resErr = await svcErr.adminUpgradeDetailed("latest");
  assert.equal(resErr.ok, false);
  assert.equal(resErr.code, 500);
  assert.equal(resErr.message, "Upgrade is already in progress");
  assert.equal(await svcErr.adminUpgrade("latest"), false);

  const svcOk = createService(() => ({
    status: 200,
    json: { code: 1, message: "success" },
  }));
  const resOk = await svcOk.adminUpgradeDetailed("latest");
  assert.equal(resOk.ok, true);
  assert.equal(await svcOk.adminUpgrade("latest"), true);
});

test("adminUpgradeStatus and cancelServerUpgrade round-trip task IDs and handle legacy 404", async () => {
  const task = { id: "a/b", phase: "downloading", version: "2.5.3", downloaded: 8, total: 16, cancellable: true };
  const requests = [];
  const svc = createService((endpoint, { method }) => {
    requests.push([method, endpoint]);
    return { status: 200, json: { code: 1, data: task } };
  });
  const { task: started } = await svc.adminUpgradeDetailed();
  assert.equal(started.id, task.id);
  assert.equal((await svc.adminUpgradeStatus()).downloaded, 8);
  await svc.cancelServerUpgrade(started.id);
  assert.deepEqual(requests.at(-1), ["POST", "/api/admin/upgrade/cancel?id=a%2Fb"]);
  task.phase = "restarting";
  assert.equal((await svc.adminUpgradeStatus()).cancellable, false);
  await assert.rejects(svc.cancelServerUpgrade(""));
  assert.equal(await createService(() => ({ status: 404 })).adminUpgradeStatus(), null);
});

test("adminUpgradeStatus marks auth/admin rejections nonRetryable and supports minimal AbortSignals", async () => {
  const svc401 = createService(() => ({ status: 401, json: { code: 308, message: "token expired" } }));
  await assert.rejects(
    () => svc401.adminUpgradeStatus(),
    (err) => err && err.nonRetryable === true && err.status === 401 && err.code === 308
  );

  const svc411 = createService(() => ({ status: 200, json: { code: 411, message: "not admin" } }));
  await assert.rejects(
    () => svc411.adminUpgradeStatus(),
    (err) => err && err.nonRetryable === true && err.status === 200 && err.code === 411
  );

  // Minimal AbortSignal mock without throwIfAborted() (older Safari/WebView compatibility)
  const minimalSignal = { aborted: true, addEventListener() {}, removeEventListener() {} };
  await assert.rejects(() => svc401.adminUpgradeStatus(minimalSignal), /aborted/i);
  await assert.rejects(() => svc401.adminUpgradeDetailed("latest", minimalSignal), /aborted/i);
});
