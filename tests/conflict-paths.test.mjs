import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

// 手动合并冲突记录（幽灵冲突）清理行为测试
// Behavior tests for stale manual-merge conflict records (ghost conflicts)
//
// 覆盖：
//   1) SyncState.pruneMissingConflicts —— 启动时剔除本地已无文件的冲突记录
//   2) SyncState.dropConflict         —— 解析入口遇到缺失文件时清理记录并刷新角标
//   3) 调用点契约                      —— 防止上述两处接线被无声回退

const root = path.resolve(import.meta.dirname, "..");

let passed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (error) {
    failures.push({ name, error });
    console.log(`FAIL  ${name}`);
    console.log(`      ${String(error && error.message ? error.message : error).split("\n").join("\n      ")}`);
  }
}

/** 把 sync_state.ts 转译后放进 vm 沙箱执行，取出 SyncState 类 */
function loadSyncState() {
  const file = path.join(root, "src/lib/sync/sync_state.ts");
  const source = fs.readFileSync(file, "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
    fileName: file,
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(compiled, { module, exports: module.exports, require: () => ({}), console }, { filename: file });
  return module.exports.SyncState;
}

const SyncState = loadSyncState();

// ─────────────────────────────────────────────────────────────
// 1. pruneMissingConflicts
// ─────────────────────────────────────────────────────────────

test("prune：只剔除本地已无文件的记录，保留仍存在的", () => {
  const state = new SyncState();
  state.conflictedPaths = new Set(["a.md", "b.md", "c.md"]);
  const removed = state.pruneMissingConflicts((p) => p === "a.md" || p === "c.md");
  assert.deepEqual(Array.from(removed), ["b.md"], "返回值应只含被剔除的路径");
  assert.deepEqual(Array.from(state.conflictedPaths), ["a.md", "c.md"], "集合应只剩仍有文件的路径");
});

test("prune：全部缺失时清空集合并返回全部路径", () => {
  const state = new SyncState();
  state.conflictedPaths = new Set(["x/1.md", "x/2.md"]);
  const removed = state.pruneMissingConflicts(() => false);
  assert.deepEqual(Array.from(removed).sort(), ["x/1.md", "x/2.md"]);
  assert.equal(state.conflictedPaths.size, 0);
});

test("prune：空集合返回空数组且不抛错", () => {
  const state = new SyncState();
  state.conflictedPaths = new Set();
  const removed = state.pruneMissingConflicts(() => true);
  assert.deepEqual(Array.from(removed), []);
  assert.equal(state.conflictedPaths.size, 0);
});

test("prune：存在性判定使用归一化后的路径，返回的仍是原始路径", () => {
  const state = new SyncState();
  state.conflictedPaths = new Set(["00_虚室//未命名.md"]);
  const seen = [];
  const removed = state.pruneMissingConflicts(
    (p) => {
      seen.push(p);
      return true;
    },
    (p) => p.replace(/\/+/g, "/")
  );
  assert.deepEqual(seen, ["00_虚室/未命名.md"], "hasFile 应收到归一化路径");
  assert.deepEqual(Array.from(removed), [], "文件存在时不应剔除");
  assert.deepEqual(Array.from(state.conflictedPaths), ["00_虚室//未命名.md"], "集合保留原始字符串");
});

test("prune：文件存在时不产生任何删除（不误伤真实冲突）", () => {
  const state = new SyncState();
  state.conflictedPaths = new Set(["note/a.md"]);
  const removed = state.pruneMissingConflicts(() => true);
  assert.deepEqual(Array.from(removed), []);
  assert.equal(state.conflictedPaths.has("note/a.md"), true);
});

// ─────────────────────────────────────────────────────────────
// 2. dropConflict
// ─────────────────────────────────────────────────────────────

test("dropConflict：命中时删除记录并触发持久化 + 角标刷新", () => {
  const state = new SyncState();
  state.conflictedPaths = new Set(["00_虚室/未命名.md", "keep.md"]);
  const persisted = [];
  let badgeRefreshed = 0;
  const removed = state.dropConflict(
    "00_虚室/未命名.md",
    (paths) => persisted.push(Array.from(paths)),
    () => { badgeRefreshed += 1; }
  );
  assert.equal(removed, true);
  assert.equal(state.conflictedPaths.has("00_虚室/未命名.md"), false);
  assert.deepEqual(persisted, [["keep.md"]], "持久化回调应收到删除后的集合");
  assert.equal(badgeRefreshed, 1, "角标刷新应被调用一次");
});

test("dropConflict：未命中时返回 false 且不触发任何回调", () => {
  const state = new SyncState();
  state.conflictedPaths = new Set(["keep.md"]);
  let sideEffects = 0;
  const removed = state.dropConflict(
    "not-there.md",
    () => { sideEffects += 1; },
    () => { sideEffects += 1; }
  );
  assert.equal(removed, false);
  assert.equal(sideEffects, 0);
  assert.deepEqual(Array.from(state.conflictedPaths), ["keep.md"]);
});

// ─────────────────────────────────────────────────────────────
// 3. 调用点契约（接线被回退时要红）
// ─────────────────────────────────────────────────────────────

test("接线：main.ts 启动时调用 pruneMissingConflicts 并持久化清理结果", () => {
  const source = fs.readFileSync(path.join(root, "src/main.ts"), "utf8");
  assert.match(source, /this\.syncState\.pruneMissingConflicts\(/, "启动处应调用 pruneMissingConflicts");
  assert.match(source, /this\.localStorageManager\.setConflictedPaths\(storedConflictedPaths\)/, "剔除后应回写持久化");
  assert.match(source, /getFileByPath\(conflictedPath\) !== null/, "存在性判定应基于 vault.getFileByPath");
});

test("接线：menu_manager.ts 文件缺失时调用 dropConflict 并提示，不再静默 return", () => {
  const source = fs.readFileSync(path.join(root, "src/lib/ui/menu_manager.ts"), "utf8");
  assert.match(source, /this\.plugin\.syncState\.dropConflict\(/, "缺失文件时应调用 dropConflict");
  assert.doesNotMatch(
    source,
    /const file = this\.plugin\.app\.vault\.getFileByPath\(normalizedPath\);\s*\n\s*if \(!file\) return;/,
    "不应退回静默 return 的旧实现"
  );
  assert.match(source, /ui\.conflict\.original_missing/, "应提示原文件不存在");
});

// ─────────────────────────────────────────────────────────────
// 汇总
// ─────────────────────────────────────────────────────────────

console.log("");
console.log(`SUMMARY ${passed} passed, ${failures.length} failed, ${passed + failures.length} total`);
if (failures.length > 0) {
  process.exitCode = 1;
}
