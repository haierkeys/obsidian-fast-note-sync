import assert from "node:assert/strict";
import { createTsLoader } from "./helpers/load_ts.mjs";

const day = 86_400_000;
let now = 50 * day;
let timer;
const loader = createTsLoader({
  fallbackEmpty: true,
  globals: {
    Date: { now: () => now },
    window: {
      setTimeout: (run, delay) => (timer = {run, delay}),
      clearTimeout: (id) => { if (timer === id) timer = undefined; },
    },
  },
  mocks: id => {
    if (id.includes("utils/helpers")) return { dump() {}, isWsUrl: () => true };
    if (id.includes("i18n/lang")) return { $: key => key };
    if (id === "obsidian") return {};
  },
});
const {IdlePause} = loader.load("src/lib/sync/idle_pause.ts");
const {WebSocketClient} = loader.load("src/lib/sync/websocket_client.ts");
const meta = {};
const plugin = {
  app: {vault:{getName:() => "test"}, loadLocalStorage:() => "1"},
  localStorageManager: {
    getMetadata: key => meta[key],
    setMetadata: (key, value) => { meta[key] = String(value); },
  },
  syncState: {
    fileDownloadSessions:new Map(), pendingUploadHashes:new Map(),
    pendingNoteModifies:new Map(), pendingConfigModifies:new Map(),
  },
};
const notices = [];
const create = () => new IdlePause(plugin, notify => notices.push(notify));
let pause = create();
meta.lastSyncSuccessTime = now - 10 * day;
pause.refresh();
assert.equal(pause.blocked(), false, "disabled by default");
meta.idlePauseDays = "2";
delete meta.lastSyncSuccessTime;
pause.refresh();
assert.equal(timer, undefined, "no successful sync yet");
meta.lastSyncSuccessTime = now;
pause.refresh();
assert.equal(timer.delay, day);
now += day;
timer.run();
assert.equal(pause.blocked(), false);
now += day;
plugin.isSyncing = true;
timer.run();
assert.equal(pause.blocked(), false, "let the active round complete");
assert.equal(timer.delay, 30_000);
plugin.isSyncing = false;
meta.lastSyncSuccessTime = now;
pause.refresh();
assert.equal(pause.blocked(), false, "new success resets deadline");
now += 2 * day;
plugin.syncState.pendingUploadHashes.set("test", "pending");
assert.equal(pause.blocked(), false);
plugin.syncState.pendingUploadHashes.clear();
assert.equal(pause.blocked(), true, "wake before timer dispatch");
assert.equal(timer, undefined);
assert.deepEqual(notices, [true]);
pause = create();
pause.refresh();
assert.equal(pause.blocked(), true);
assert.deepEqual(notices, [true, false], "restart stays paused without duplicate notices");
const success = meta.lastSyncSuccessTime;
const client = new WebSocketClient(plugin, {
  blocked: () => pause.blocked(),
  preConnectProbe: async () => { now += 2 * day; return true; },
  getWsUrl: () => assert.fail("must not open a socket past the deadline"),
});
await client.register();
assert.equal(meta.idlePauseLocked, "1");
pause.resume();
assert.equal(pause.blocked(), false);
assert.equal(meta.lastSyncSuccessTime, success);
await client.register();
assert.equal(pause.blocked(), true, "expired during health probe");
meta.idlePauseDays = "0";
pause.refresh();
assert.equal(pause.blocked(), true, "changing the threshold cannot unlock a device");
pause.resume();
assert.equal(pause.blocked(), false);
assert.equal(timer, undefined);
