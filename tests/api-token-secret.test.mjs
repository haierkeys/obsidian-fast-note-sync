import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

const root = path.resolve(import.meta.dirname, "..");
const sourcePath = path.join(root, "src", "lib", "settings", "api_token.ts");
const source = fs.readFileSync(sourcePath, "utf8");
const transpiled = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
  },
}).outputText;

const module = { exports: {} };

vm.runInNewContext(
  transpiled,
  {
    module,
    exports: module.exports,
    require: (id) => {
      throw new Error(`Unexpected import: ${id}`);
    },
  },
  { filename: sourcePath },
);

const { DEFAULT_API_TOKEN_SECRET, getApiToken, setApiToken, migrateApiToken } = module.exports;

function createPlugin(apiTokenSecret = "", secrets = {}) {
  const store = new Map(Object.entries(secrets));
  return {
    store,
    settings: { apiTokenSecret },
    app: {
      secretStorage: {
        getSecret: (id) => store.get(id) ?? null,
        setSecret: (id, secret) => store.set(id, secret),
      },
    },
  };
}

// No secret selected, or the selected secret does not exist on this device
assert.equal(getApiToken(createPlugin()), "");
assert.equal(getApiToken(createPlugin("missing")), "");
assert.equal(getApiToken(createPlugin("mine", { mine: "abc" })), "abc");

// Setting a token never overwrites a secret the user selected
const shared = createPlugin("shared", { shared: "other-plugin-token" });
setApiToken(shared, "new-token");
assert.equal(shared.settings.apiTokenSecret, DEFAULT_API_TOKEN_SECRET);
assert.equal(getApiToken(shared), "new-token");
assert.equal(shared.store.get("shared"), "other-plugin-token");

// Migration writes a legacy token to the default secret
const legacy = createPlugin();
migrateApiToken(legacy, "legacy-token");
assert.equal(legacy.settings.apiTokenSecret, DEFAULT_API_TOKEN_SECRET);
assert.equal(getApiToken(legacy), "legacy-token");

// Migration fills a selected secret which is missing on this device
const synced = createPlugin("chosen");
migrateApiToken(synced, "legacy-token");
assert.equal(synced.settings.apiTokenSecret, "chosen");
assert.equal(getApiToken(synced), "legacy-token");

// Migration does not overwrite an existing secret
const existing = createPlugin("", { [DEFAULT_API_TOKEN_SECRET]: "current-token" });
migrateApiToken(existing, "legacy-token");
assert.equal(getApiToken(existing), "current-token");

// Nothing to migrate
const fresh = createPlugin();
migrateApiToken(fresh, "");
assert.equal(fresh.settings.apiTokenSecret, "");
assert.equal(fresh.store.size, 0);
