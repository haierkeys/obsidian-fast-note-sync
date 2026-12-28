// #288: on Linux Obsidian raises no raw events for hidden folders outside the config directory,
// so custom config sync dirs such as `.agents` have to be watched explicitly.
import assert from "node:assert/strict";
import { createTsLoader } from "./helpers/load_ts.mjs";

const obsidian = {
  normalizePath: (p) => p,
  Platform: {}, TFile: class {}, TFolder: class {}, Plugin: class {}, Notice: class {},
};
const stub = new Proxy(function () {}, { get: (t, k) => (k === "prototype" ? {} : stub), apply: () => stub, construct: () => ({}) });
// Only the modules under test and the real path rules are loaded; every other import is an inert stub.
const real = /src\/(main|lib\/utils\/(events_manager|path_rules))\.ts$/;
const loader = createTsLoader({
  globals: { window: { setTimeout, clearTimeout } },
  mocks(specifier, resolved) {
    if (specifier === "obsidian") return obsidian;
    if (resolved && /src\/lib\/utils\/helpers\.ts$/.test(resolved)) {
      return { dump() {}, setLogEnabled() {}, ...loader.load("src/lib/utils/path_rules.ts") };
    }
    if (resolved && real.test(resolved)) return undefined;
    return new Proxy({}, { get: (_, k) => (k === "__esModule" ? false : stub) });
  },
});
const { EventManager } = loader.load("src/lib/utils/events_manager.ts");
const FastSync = loader.load("src/main.ts").default;

function setup({ dirs, isAuth = true, adapter }) {
  const watched = [];
  const handled = [];
  const plugin = {
    app: { vault: { configDir: ".obsidian", adapter: adapter ?? { watchHiddenRecursive: async (p) => { watched.push(p); } } } },
    settings: { configSyncOtherDirs: dirs, syncUpdateDelay: 0 },
    localStorageManager: { syncPathPrefix: "_localStorage/" },
    websocket: { isAuth, unRegister() {} },
    lockManager: { withLock: (_key, task) => task() },
    lastSyncMtime: new Map(), lastSyncPathDeleted: new Set(), lastSyncPathRenamed: new Set(), fileDownloadSessions: new Map(),
    updateStatusBar() {},
    configManager: { handleRawEvent: async (p) => { handled.push(p); } },
  };
  plugin.eventManager = new EventManager(plugin);
  return { plugin, watched, handled };
}
const AGENTS = JSON.stringify([{ pattern: ".agents/", caseSensitive: false }]);

{
  const { plugin, watched } = setup({ dirs: AGENTS });
  FastSync.prototype.reloadServices.call(plugin, false);
  assert.deepEqual(watched, [".agents"], "the custom dir is watched at startup");

  plugin.settings.configSyncOtherDirs = JSON.stringify([{ pattern: ".agents/" }, { pattern: ".claude" }]);
  FastSync.prototype.reloadServices.call(plugin, false);
  assert.ok(watched.includes(".claude"), "a dir added in the settings is watched without a restart");
}
{
  const { plugin, watched, handled } = setup({ dirs: AGENTS });
  plugin.eventManager.watchRaw(".agents/skills");
  await new Promise((r) => setTimeout(r, 350)); // raw events are debounced by 300 ms
  assert.deepEqual(watched, [".agents/skills"], "a folder created later is watched");
  assert.deepEqual(handled, [".agents/skills"], "the event is still synced");

  plugin.eventManager.watchRaw(".obsidian/app.json");
  plugin.eventManager.watchRaw(".agents-old/file.md");
  assert.equal(watched.length, 1, "paths outside the custom dirs are left to Obsidian");
}
{
  const { plugin, watched, handled } = setup({ dirs: AGENTS, isAuth: false });
  plugin.eventManager.watchRaw(".agents/skills");
  assert.deepEqual(watched, [".agents/skills"], "a folder created while disconnected is watched");
  assert.deepEqual(handled, [], "nothing is synced while disconnected");
}
{
  const { plugin } = setup({ dirs: AGENTS, adapter: {} });
  plugin.eventManager.watchRaw(".agents/skills");
  FastSync.prototype.reloadServices.call(plugin, false);
}
console.log("custom config dir watch tests passed");
