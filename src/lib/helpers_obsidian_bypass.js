import { DebugLogManager } from "./utils/debug_log_manager";

export let logLevel = "off";

export const setLogEnabled = (level) => {
  logLevel = level;
};

export const dump = function (...message) {
  if (logLevel === "console") {
    console.log(...message);
  } else if (logLevel === "internal") {
    DebugLogManager.getInstance().addLog(...message);
  }
};

// Error objects serialize to "{}" in the internal log; keep their name, message and stack.
const describeError = (value) =>
  value instanceof Error ? `${value.name}: ${value.message}${value.stack ? `
${value.stack}` : ""}` : value;

export const dumpError = function (...message) {
  if (logLevel === "console") {
    console.error(...message);
  } else if (logLevel === "internal") {
    DebugLogManager.getInstance().addLog("[ERROR]", ...message.map(describeError));
  }
};

export async function nativeFetch(input, init) {
  return await fetch(input, init);
}

export async function vaultDelete(vault, file, force) {
  return await vault.delete(file, force);
}

// 直接移除底层路径（不经回收站），用于配置同步删除并绕过 Obsidian lint 检查
// Directly remove a path via adapter without trash, used for config sync deletions to bypass Obsidian lint rules.
export async function adapterRemove(adapter, normalizedPath) {
  return await adapter.remove(normalizedPath);
}
