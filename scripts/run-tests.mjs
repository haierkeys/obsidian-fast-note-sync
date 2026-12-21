import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

// 统一测试入口脚本：无参数时运行 tests/ 下全部测试，带参数时自动匹配对应测试文件
// Unified test runner: runs all tests under tests/ when no args are given, or resolves matching files for args

const testsDir = path.resolve("tests");
const TEST_EXTS = [".test.mjs", ".test.cjs", ".test.js"];

function listTestFiles() {
  if (!fs.existsSync(testsDir)) return [];
  return fs
    .readdirSync(testsDir)
    .filter((name) => TEST_EXTS.some((ext) => name.endsWith(ext)))
    .sort();
}

function stripTestExt(fileName) {
  for (const ext of TEST_EXTS) {
    if (fileName.endsWith(ext)) return fileName.slice(0, -ext.length);
  }
  return fileName;
}

function resolveArg(rawArg, availableFiles) {
  // 1. 直接作为已存在的文件路径 / Direct path to an existing file
  if (fs.existsSync(rawArg) && fs.statSync(rawArg).isFile()) {
    return [rawArg];
  }

  // 2. tests/<arg> 精确文件 / Exact file inside tests/
  const inTests = path.join(testsDir, rawArg);
  if (fs.existsSync(inTests) && fs.statSync(inTests).isFile()) {
    return [inTests];
  }

  // 3. 按后缀依次匹配 tests/<arg>.test.{mjs,cjs,js} / Try known test extensions in order
  for (const ext of TEST_EXTS) {
    const candidate = path.join(testsDir, `${rawArg}${ext}`);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return [candidate];
    }
  }

  // 4. 在测试文件名中做大小写不敏感子串匹配 / Case-insensitive substring match against test filenames
  const needle = rawArg.toLowerCase();
  return availableFiles
    .filter((name) => name.toLowerCase().includes(needle))
    .map((name) => path.join(testsDir, name));
}

let args = process.argv.slice(2);
if (args[0] === "--") {
  args = args.slice(1);
}

let targets;
if (args.length === 0) {
  targets = ["tests"];
} else {
  const availableFiles = listTestFiles();
  const resolved = new Set();
  for (const arg of args) {
    const matches = resolveArg(arg, availableFiles);
    if (matches.length === 0) {
      const names = availableFiles.map(stripTestExt).join(", ");
      console.error(`No test file matched "${arg}".`);
      console.error(`Available tests: ${names || "(none)"}`);
      process.exit(1);
    }
    for (const file of matches) {
      resolved.add(file);
    }
  }
  targets = Array.from(resolved);
}

const result = spawnSync(process.execPath, ["--test", ...targets], {
  stdio: "inherit",
});

if (result.error) {
  console.error(result.error.message);
  process.exit(1);
}

process.exit(result.status ?? 1);
