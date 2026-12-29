import { runInNewContext } from "node:vm";
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import ts from "typescript";

const source = readFileSync(new URL("../src/views/conflict-resolve-modal.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source.slice(source.indexOf("export function needsBlocks")), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
const { ConflictBlocks, needsBlocks } = runInNewContext(outputText + "\nexports;", { window: { setTimeout }, performance, exports: {} });

test("bounded comparison finds a single middle edit inside a 20 MiB JSON line", async () => {
  const data = "a".repeat(10 * 1024 * 1024);
  const local = '{"data":"' + data + 'LOCAL' + data + '"}';
  const remote = '{"data":"' + data + 'REMOTE' + data + '"}';
  assert.ok(needsBlocks(local, remote));
  const blocks = await ConflictBlocks.create(local, remote);
  assert.equal(blocks.changes.length, 1);
  assert.ok(blocks.value.length < 300);
  assert.match(blocks.value, /LOCAL/);
  blocks.value = blocks.value.replace("LOCAL", "BOTH");
  assert.equal(blocks.join(), local.replace("LOCAL", "BOTH"));
  blocks.reset(true);
  assert.equal(blocks.join(), remote);
  blocks.reset(false);
  assert.equal(blocks.join(), local);
});

test("independent section choices retain intervening bytes, line endings and astral characters", async () => {
  const padding = "🕯\r\n".repeat(5000);
  const local = "A" + padding + "B";
  const remote = "C" + padding + "D";
  const blocks = await ConflictBlocks.create(local, remote);
  assert.equal(blocks.changes.length, 2);
  for (const {local, remote} of blocks.parts) {
    assert.ok(local.isWellFormed() && remote.isWellFormed());
    assert.doesNotMatch(local, /\r$/);
  }
  blocks.value = blocks.parts[blocks.index].remote;
  blocks.index = blocks.changes[1];
  blocks.value = blocks.value.replace("B", "E");
  assert.equal(blocks.join(), "C" + padding + "E");
});

test("asymmetric changes, empty versions and identical files round-trip exactly", async () => {
  assert.equal(needsBlocks("ab", "cd"), false);
  assert.equal(needsBlocks("a\n".repeat(1000)), true);
  for (const [a,b] of [["",""],["abc","abc"],["x".repeat(5000),""],["🕯".repeat(5000), "x"],["\r\n".repeat(5000), "abc".repeat(1000)]]) {
    for (const [local,remote] of [[a,b],[b,a]]) {
      const blocks = await ConflictBlocks.create(local,remote);
      assert.equal(blocks.join(), local);
      assert.equal(blocks.changes.length === 0, local === remote);
      blocks.reset(true);
      assert.equal(blocks.join(),remote);
    }
  }
});

test("closing during section loading cancels without publishing a partial model", async () => {
  const controller = new AbortController();
  const loading = ConflictBlocks.create("a".repeat(2000000), "b".repeat(2000000), controller.signal);
  controller.abort();
  assert.equal(await loading, undefined);
});
