import assert from "node:assert/strict";
import test from "node:test";
import { baselinePath, cachePath, fixture, sleep } from "./helpers/hash-state.mjs";

test("both maps survive silent local storage failure and deletion increments the revision", async () => {
  let builds = 0, allowWrite = true;
  const f = fixture({ onGetFiles: () => builds++, maySave: key => key === "fns-hashStateDevice" || allowWrite });
  const writer = f.open();
  await writer.initialize();
  writer.flush();
  await sleep(20);
  f.metadata.set("isInitSync", true);
  assert.equal(builds, 1);

  allowWrite = false;
  writer.setFileHash("notes/a.md", "ack-a", 111, 10);
  writer.setFileHash("img/b.png", "ack-b", 222, 20);
  writer.bulkSetFromScanned(new Map([["notes/a.md", { hash: "edited", mtime: 112, size: 11 }]]));
  writer.flush();
  await sleep(20);
  const recovered = f.open();
  await recovered.initialize();
  assert.equal(builds, 1, "the valid computed mirror avoids a rescan");
  assert.equal(recovered.getPathHash("notes/a.md"), "ack-a");
  assert.equal(recovered.getValidHash("notes/a.md", 112, 11), "edited");
  assert.equal(recovered.getPathHash("img/b.png"), "ack-b");
  assert.equal(recovered.getRestoreDiagnostics().baselineSource, "mirror");
  assert.equal(recovered.getPersistenceDiagnostics().baseline.lastLocalStorageWriteVerified, false);

  recovered.removeFileHash("img/b.png");
  recovered.flush();
  await sleep(20);
  const afterDelete = f.open();
  await afterDelete.initialize();
  assert.equal(afterDelete.getPathHash("img/b.png"), null, "a newer smaller table does not resurrect the deleted path");
  assert.equal(afterDelete.getPathHash("notes/a.md"), "ack-a");
  afterDelete.flush();
});

test("legacy vault-scoped cache migrates without creating an acknowledged baseline", async () => {
  const f = fixture({ local: new Map([["fns-TestVault-fileHashMap", JSON.stringify({ "a.md": { hash: "local", mtime: 1, size: 2 } })]]) });
  const manager = f.open();
  await manager.initialize();
  manager.flush();
  await sleep(20);
  assert.equal(manager.getValidHash("a.md", 1, 2), "local");
  assert.equal(manager.getPathHash("a.md", "local"), null);
  assert.equal(JSON.parse(f.local.get("fns-fileHashMap")).version, 1);
  assert.deepEqual(JSON.parse(f.files.get(baselinePath)).data, {});
  assert.equal(f.files.has(cachePath), true);
});
