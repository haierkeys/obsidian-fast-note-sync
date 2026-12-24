import { Vault, TAbstractFile, DataAdapter } from "obsidian";

/**
 * Current log output level.
 * 当前日志输出级别。
 */
export let logLevel: "off" | "console" | "internal";

/**
 * Updates the active log output level.
 * 更新当前的日志输出级别。
 * @param level Target log output level / 目标日志输出级别
 */
export function setLogEnabled(level: "off" | "console" | "internal"): void;

/**
 * Logs diagnostic messages according to the current log level.
 * 根据当前日志级别输出诊断信息。
 * @param message Values to log / 要输出的日志内容
 */
export function dump(...message: unknown[]): void;

/**
 * Logs error messages according to the current log level.
 * 根据当前日志级别输出错误信息。
 * @param message Error values or messages to log / 要输出的错误对象或信息
 */
export function dumpError(...message: unknown[]): void;

/**
 * Performs a network request using the native global fetch API.
 * 使用原生全局 fetch API 发起网络请求。
 * @param input Request target URL or Request object / 请求目标 URL 或 Request 对象
 * @param init Optional fetch request options / 可选的 fetch 请求配置
 * @returns Promise resolving to the HTTP response / 解析为 HTTP 响应的 Promise
 */
export function nativeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;

/**
 * Deletes a file or folder through the Obsidian Vault API.
 * 通过 Obsidian Vault API 删除文件或文件夹。
 * @param vault Obsidian vault instance / Obsidian 仓库实例
 * @param file Target file or folder to delete / 要删除的目标文件或文件夹
 * @param force Whether to bypass the system trash / 是否跳过系统回收站直接删除
 * @returns Promise resolved once deletion finishes / 删除完成后解析的 Promise
 */
export function vaultDelete(vault: Vault, file: TAbstractFile, force?: boolean): Promise<void>;

/**
 * Directly removes a path via the data adapter without using trash.
 * 通过数据适配器直接移除路径（不经过回收站）。
 * @param adapter Obsidian data adapter instance / Obsidian 数据适配器实例
 * @param normalizedPath Normalized vault-relative path to remove / 要移除的规范化相对路径
 * @returns Promise resolved once removal finishes / 移除完成后解析的 Promise
 */
export function adapterRemove(adapter: DataAdapter, normalizedPath: string): Promise<void>;
