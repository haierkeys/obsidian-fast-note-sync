import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";

const source = fs.readFileSync(new URL("../src/views/conflict-find.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
const exports = {};
vm.runInNewContext(outputText, { exports, require: () => ({}) });
const { findHits, selectedSourceText } = exports;
const local = { data: "📘 [A.*] 和 [a.*]" };
const remote = { data: "[a.*]abc" };
const nodes = [local, remote];
const matches = findHits(nodes, "[a.*]");
assert.equal(matches.length, 3);
assert.equal(matches[0].node, local);
assert.equal(matches[0].offset, 3);
assert.equal(matches[1].offset, 11);
assert.equal(matches[2].node, remote);
assert.equal(matches[2].length, 5);
assert.equal(findHits(nodes, "").length, 0);
assert.equal(findHits(nodes, "[.*]").length, 0);
assert.equal(selectedSourceText([], null), "");
assert.equal(selectedSourceText([], { isCollapsed: true, rangeCount: 1 }), "");
assert.equal(selectedSourceText([{ contains: () => false }], {
  rangeCount: 1, getRangeAt: () => ({ commonAncestorContainer: {} }),
}), "");
