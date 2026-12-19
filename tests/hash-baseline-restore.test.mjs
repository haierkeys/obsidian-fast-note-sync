import assert from "node:assert/strict";
import test from "node:test";
import { baselinePath, fixture, previous, sleep } from "./helpers/hash-state.mjs";

test("a legacy hash is usable only with matching content, and divergent legacy maps pause", async () => {
  const baseline = JSON.stringify({ "img/a.png": "ack-a" });
  const f = fixture({ files: new Map([[baselinePath, baseline]]) });
  const first = f.open();
  await first.initialize();
  assert.equal(first.getPathHash("img/a.png"), null);
  assert.equal(first.getPathHash("img/a.png", "ack-a"), "ack-a");
  assert.equal(first.getPathHash("img/a.png", "edit"), null);
  assert.equal(first.getAllPaths().length, 0, "never infer deletion from an unscoped record");
  first.flush();

  const conflict = fixture({ local: new Map([["fns-syncHashMap", "{}"]]), files: new Map([[baselinePath, baseline]]) });
  const second = conflict.open();
  await second.initialize();
  second.flush();
  assert.equal(second.isReady(), false);
  assert.equal(second.requiresRecovery(), true);
  assert.equal(conflict.local.get("fns-syncHashMap"), "{}");
  assert.equal(conflict.files.get(baselinePath), baseline);
});

test("device, target, and cursor provenance control whether a saved baseline can authorize incremental sync", async () => {
  const f = fixture();
  const writer = f.open();
  await writer.initialize();
  f.metadata.set("isInitSync", true);
  f.metadata.set("lastFileSyncTime", 100);
  writer.setFileHash("pic.png", "ack", 1, 2);
  writer.flush();
  await sleep(20);

  const checks = [
    { local: new Map(f.local), api: "HTTPS://EXAMPLE.INVALID/Sync/v1", cursor: 100, trusted: true, hint: "ack" },
    { local: new Map(), api: f.plugin.settings.api, cursor: 100, trusted: false, hint: "ack" },
    { local: new Map(f.local), api: f.plugin.settings.api, cursor: 101, trusted: false, hint: "ack" },
    { local: new Map(f.local), api: "https://example.invalid/sync/v1", cursor: 100, trusted: false, hint: null },
  ];
  for (const { local, api, cursor, trusted, hint } of checks) {
    const copy = fixture({ local, files: new Map(f.files), metadata: new Map(f.metadata) });
    copy.plugin.settings.api = api;
    copy.metadata.set("lastFileSyncTime", cursor);
    const manager = copy.open();
    await manager.initialize();
    assert.equal(manager.getPathHash("pic.png"), trusted ? "ack" : null);
    assert.equal(manager.getPathHash("pic.png", "ack"), hint);
    assert.equal(manager.getAllPaths().length, trusted ? 1 : 0);
    assert.equal(manager.requiresFullSync(), !trusted);
    assert.equal(copy.metadata.get("lastFileSyncTime"), cursor);
    manager.flush();
  }
  f.plugin.settings.vault = "AnotherVault";
  assert.equal(writer.isReady(), false, "changing the target invalidates the in-memory baseline");
});

test("an interrupted newer mirror cannot resurrect trusted offline deletes from the fallback", async () => {
  const f = fixture();
  const writer = f.open();
  await writer.initialize();
  f.metadata.set("isInitSync", true);
  writer.setFileHash("pic.png", "ack", 1, 2);
  writer.flush();
  await sleep(20);
  f.files.set(previous(baselinePath), '{"format":');
  const fallback = f.open();
  await fallback.initialize();
  assert.equal(fallback.isReady(), true);
  assert.equal(fallback.getPathHash("pic.png", "ack"), "ack");
  assert.equal(fallback.getAllPaths().length, 0);
  assert.equal(fallback.requiresFullSync(), true);
  fallback.flush();
});
