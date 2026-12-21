import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";

// 统一测试入口脚本：并行执行 tests/ 下测试文件，默认按文件单行展示结果与耗时，失败或传入 -v/--verbose 时打印完整输出
// Unified test runner: runs tests under tests/ in parallel with clean per-file output; prints full logs on failure or with -v/--verbose

const testsDir = path.resolve("tests");
const TEST_EXTS = [".test.mjs", ".test.cjs", ".test.js"];
const useColor = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
const color = (code, text) => (useColor ? `\x1b[${code}m${text}\x1b[0m` : text);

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
    return [path.resolve(rawArg)];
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

function formatDuration(ms) {
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${Math.round(ms)}ms`;
}

function formatLabel(filePath) {
  return path.relative(process.cwd(), filePath).replace(/\\/g, "/");
}

function printIndented(text, stream) {
  const trimmed = text.replace(/\r\n/g, "\n").trimEnd();
  if (!trimmed) return;
  for (const line of trimmed.split("\n")) {
    stream.write(`    ${line}\n`);
  }
}

function runTestFile(filePath) {
  return new Promise((resolve) => {
    const start = performance.now();
    const child = spawn(process.execPath, [filePath], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdoutChunks = [];
    const stderrChunks = [];

    child.stdout.on("data", (chunk) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk) => stderrChunks.push(chunk));

    let settled = false;
    const finish = (exitCode, error) => {
      if (settled) return;
      settled = true;
      resolve({
        filePath,
        ok: !error && exitCode === 0,
        exitCode,
        error,
        durationMs: performance.now() - start,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    };

    child.on("error", (err) => finish(1, err));
    child.on("close", (code) => finish(code ?? 1, null));
  });
}

// 解析参数与 -v/--verbose 开关 / Parse positional args and -v/--verbose flag
const rawArgs = process.argv.slice(2);
let verbose = false;
const fileArgs = [];
for (const arg of rawArgs) {
  if (arg === "--") continue;
  if (arg === "-v" || arg === "--verbose") {
    verbose = true;
    continue;
  }
  fileArgs.push(arg);
}

const availableFiles = listTestFiles();
let targets;
if (fileArgs.length === 0) {
  targets = availableFiles.map((name) => path.join(testsDir, name));
} else {
  const resolved = new Set();
  for (const arg of fileArgs) {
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
  targets = Array.from(resolved).sort();
}

if (targets.length === 0) {
  console.log("No test files found.");
  process.exit(0);
}

// 并行执行并按排序顺序输出，兼顾速度与可读性 / Run in parallel and flush results in sorted order for speed and readability
const concurrency = Math.max(1, Math.min(os.availableParallelism?.() ?? 4, targets.length));
const results = new Array(targets.length);
let nextToRun = 0;
let nextToPrint = 0;
let passed = 0;
let failed = 0;

function printResult(res) {
  const label = formatLabel(res.filePath);
  const duration = color(90, `(${formatDuration(res.durationMs)})`);
  if (res.ok) {
    passed++;
    process.stdout.write(`${color(32, "✔")} ${label} ${duration}\n`);
    if (verbose) {
      printIndented(res.stdout, process.stdout);
      printIndented(res.stderr, process.stderr);
    }
  } else {
    failed++;
    process.stdout.write(`${color(31, "✖")} ${label} ${duration}\n`);
    if (res.error) {
      printIndented(res.error.message, process.stderr);
    }
    printIndented(res.stdout, process.stdout);
    printIndented(res.stderr, process.stderr);
  }
}

function flushResults() {
  while (nextToPrint < results.length && results[nextToPrint] !== undefined) {
    printResult(results[nextToPrint]);
    nextToPrint++;
  }
}

const totalStart = performance.now();
async function worker() {
  while (nextToRun < targets.length) {
    const index = nextToRun++;
    results[index] = await runTestFile(targets[index]);
    flushResults();
  }
}

await Promise.all(Array.from({ length: concurrency }, () => worker()));
flushResults();

const totalDuration = formatDuration(performance.now() - totalStart);
const summary = `${passed} passed, ${failed} failed (${totalDuration})`;
process.stdout.write(`\n${failed > 0 ? color(31, summary) : summary}\n`);
process.exit(failed > 0 ? 1 : 0);
