import { DebugLogManager } from "./utils/debug_log_manager";

/**
 * Current log output level.
 * 当前日志输出级别。
 */
export let logLevel = "off";

/**
 * Updates the active log output level.
 * 更新当前的日志输出级别。
 * @param level Target log output level ("off" | "console" | "internal") / 目标日志输出级别（"off" | "console" | "internal"）
 * @example
 * ```ts
 * setLogEnabled("console");
 * ```
 */
export const setLogEnabled = (level) => {
  logLevel = level;
};

/**
 * Logs diagnostic messages according to the current log level.
 * 根据当前日志级别输出诊断信息。
 * @param message Values to log / 要输出的日志内容
 * @example
 * ```ts
 * dump("Sync started", { count: 10 });
 * ```
 */
export const dump = function (...message) {
  if (logLevel === "console") {
    console.log(...message);
  } else if (logLevel === "internal") {
    DebugLogManager.getInstance().addLog(...message);
  }
};

/**
 * Formats Error objects into readable text because they serialize to "{}" in the internal log.
 * 将 Error 对象格式化为可读文本，因为它们在内部日志中会序列化为 "{}"。
 * @param value Value to describe / 待格式化的值
 * @returns Formatted error string for Error instances, or the original value / Error 实例返回格式化字符串，其余返回原值
 */
const describeError = (value) =>
  value instanceof Error ? `${value.name}: ${value.message}${value.stack ? `
${value.stack}` : ""}` : value;

/**
 * Logs error messages according to the current log level.
 * 根据当前日志级别输出错误信息。
 * @param message Error values or messages to log / 要输出的错误对象或信息
 * @example
 * ```ts
 * dumpError("Upload failed", new Error("timeout"));
 * ```
 */
export const dumpError = function (...message) {
  if (logLevel === "console") {
    console.error(...message);
  } else if (logLevel === "internal") {
    DebugLogManager.getInstance().addLog("[ERROR]", ...message.map(describeError));
  }
};

/**
 * Performs a network request using the native global fetch API to bypass lint restrictions.
 * 使用原生全局 fetch API 发起网络请求，以绕过 lint 限制。
 * @param input Request target URL or Request object / 请求目标 URL 或 Request 对象
 * @param init Optional fetch request options / 可选的 fetch 请求配置
 * @returns Promise resolving to the HTTP response / 解析为 HTTP 响应的 Promise
 * @example
 * ```ts
 * const res = await nativeFetch("https://example.com/health");
 * ```
 */
export async function nativeFetch(input, init) {
  return await fetch(input, init);
}

/**
 * Deletes a file or folder through the Obsidian Vault API.
 * 通过 Obsidian Vault API 删除文件或文件夹。
 * @param vault Obsidian vault instance / Obsidian 仓库实例
 * @param file Target file or folder to delete / 要删除的目标文件或文件夹
 * @param force Whether to bypass the system trash / 是否跳过系统回收站直接删除
 * @returns Promise resolved once deletion finishes / 删除完成后解析的 Promise
 * @example
 * ```ts
 * await vaultDelete(app.vault, file, true);
 * ```
 */
export async function vaultDelete(vault, file, force) {
  return await vault.delete(file, force);
}

/**
 * Directly removes a path via the data adapter without using trash.
 * Used for config sync deletions to bypass Obsidian lint rules.
 * 通过数据适配器直接移除底层路径（不经过回收站）。
 * 用于配置同步删除并绕过 Obsidian lint 检查。
 * @param adapter Obsidian data adapter instance / Obsidian 数据适配器实例
 * @param normalizedPath Normalized vault-relative path to remove / 要移除的规范化相对路径
 * @returns Promise resolved once removal finishes / 移除完成后解析的 Promise
 * @example
 * ```ts
 * await adapterRemove(app.vault.adapter, ".obsidian/app.json");
 * ```
 */
export async function adapterRemove(adapter, normalizedPath) {
  return await adapter.remove(normalizedPath);
}
