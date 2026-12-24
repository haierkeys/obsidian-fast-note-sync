import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(__dirname, "../..");

const DEFAULT_COMPILER_OPTIONS = {
  module: ts.ModuleKind.CommonJS,
  target: ts.ScriptTarget.ES2020,
  esModuleInterop: true,
};

/**
 * 尝试将相对或绝对模块路径解析为真实存在的本地源文件
 * Resolve a relative or absolute specifier to an existing local source file.
 */
function resolveLocalFile(specifier, fromFile, rootDir) {
  let base;
  if (path.isAbsolute(specifier)) {
    base = specifier;
  } else if (specifier.startsWith(".")) {
    base = path.resolve(path.dirname(fromFile), specifier);
  } else if (specifier.startsWith("src/")) {
    base = path.resolve(rootDir, specifier);
  } else {
    return null;
  }

  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.js`,
    `${base}.cjs`,
    `${base}.mjs`,
    path.join(base, "index.ts"),
    path.join(base, "index.tsx"),
    path.join(base, "index.js"),
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

/**
 * 查找 mocks 对象中是否存在匹配 specifier 或相对仓库路径的显式 mock
 * Look up an explicit mock entry by raw specifier or repo-relative path.
 */
function findObjectMock(mocks, specifier, resolvedPath, rootDir) {
  if (Object.prototype.hasOwnProperty.call(mocks, specifier)) {
    return { hit: true, value: mocks[specifier] };
  }
  if (resolvedPath) {
    const relWithExt = path.relative(rootDir, resolvedPath).replace(/\\/g, "/");
    if (Object.prototype.hasOwnProperty.call(mocks, relWithExt)) {
      return { hit: true, value: mocks[relWithExt] };
    }
    const relNoExt = relWithExt.replace(/\.(ts|tsx|js|cjs|mjs)$/, "");
    if (Object.prototype.hasOwnProperty.call(mocks, relNoExt)) {
      return { hit: true, value: mocks[relNoExt] };
    }
  }
  return { hit: false, value: undefined };
}

/**
 * 构建共享 VM 上下文的默认内置全局对象，可由 globals 参数覆盖
 * Build default sandbox globals for the shared VM context, overridable via options.globals.
 */
function buildDefaultGlobals(overrides = {}) {
  const defaults = {
    console,
    Uint8Array,
    Int8Array,
    Uint16Array,
    Uint32Array,
    Int32Array,
    ArrayBuffer,
    DataView,
    TextEncoder,
    TextDecoder,
    URL,
    URLSearchParams,
    AbortController,
    Map,
    Set,
    WeakMap,
    WeakSet,
    Date,
    JSON,
    Math,
    Promise,
    Error,
    TypeError,
    RangeError,
    RegExp,
    Array,
    Object,
    Number,
    String,
    Boolean,
    Symbol,
    parseInt,
    parseFloat,
    isNaN,
    isFinite,
    encodeURIComponent,
    decodeURIComponent,
    encodeURI,
    decodeURI,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
  };
  return { ...defaults, ...overrides };
}

/**
 * 创建统一的 TypeScript VM 测试加载器：
 * 所有通过同一 loader 加载的本地模块共享同一 VM 上下文与缓存，
 * 避免拆分子模块后各测试手写 require 白名单导致连环报错。
 *
 * Create a shared TypeScript VM module loader for tests.
 * All local modules loaded through the same loader share one VM context and cache,
 * so splitting source files never breaks per-test hardcoded require allowlists.
 */
export function createTsLoader(options = {}) {
  const rootDir = options.rootDir ? path.resolve(options.rootDir) : DEFAULT_ROOT;
  const mocks = options.mocks ?? {};
  const fallbackEmpty = Boolean(options.fallbackEmpty);
  const compilerOptions = { ...DEFAULT_COMPILER_OPTIONS, ...(options.compilerOptions ?? {}) };

  const sandbox = buildDefaultGlobals(options.globals);
  sandbox.globalThis = sandbox;
  const context = vm.createContext(sandbox);
  const cache = new Map();

  function loadModule(absPath, { appendSource = "" } = {}) {
    const useCache = !appendSource;
    if (useCache && cache.has(absPath)) {
      return cache.get(absPath).exports;
    }

    let source = fs.readFileSync(absPath, "utf8");
    if (appendSource) {
      source = `${source}\n${appendSource}\n`;
    }

    const isJs = absPath.endsWith(".js") || absPath.endsWith(".cjs") || absPath.endsWith(".mjs");
    const outputText = isJs
      ? source
      : ts.transpileModule(source, { fileName: absPath, compilerOptions }).outputText;

    const mod = { exports: {} };
    if (useCache) {
      cache.set(absPath, mod);
    }

    const localRequire = (specifier) => {
      const resolved = resolveLocalFile(specifier, absPath, rootDir);

      if (typeof mocks === "function") {
        const mocked = mocks(specifier, resolved, absPath);
        if (mocked !== undefined) {
          return mocked;
        }
      } else if (mocks && typeof mocks === "object") {
        const hit = findObjectMock(mocks, specifier, resolved, rootDir);
        if (hit.hit) {
          return hit.value;
        }
      }

      if (resolved) {
        return loadModule(resolved);
      }

      if (fallbackEmpty) {
        return {};
      }
      throw new Error(`Unexpected import: ${specifier} (from ${path.relative(rootDir, absPath).replace(/\\/g, "/")})`);
    };

    const wrapper = vm.runInContext(
      `(function (exports, require, module, __filename, __dirname) {\n${outputText}\n})`,
      context,
      { filename: absPath },
    );
    wrapper(mod.exports, localRequire, mod, absPath, path.dirname(absPath));
    return mod.exports;
  }

  return {
    load(filePath, loadOptions = {}) {
      const resolved = resolveLocalFile(
        path.isAbsolute(filePath) ? filePath : path.resolve(rootDir, filePath),
        path.join(rootDir, "__entry__.ts"),
        rootDir,
      );
      if (!resolved) {
        throw new Error(`Cannot resolve test target module: ${filePath}`);
      }
      return loadModule(resolved, loadOptions);
    },
    cache,
    context,
  };
}

/**
 * 便捷单文件加载辅助函数 / Convenience single-module loader helper.
 */
export function loadTsModule(filePath, options = {}, loadOptions = {}) {
  return createTsLoader(options).load(filePath, loadOptions);
}
