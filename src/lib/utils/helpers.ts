import { setIcon, Notice, normalizePath, TFolder, Platform, App, PluginManifest } from "obsidian";
import { $ } from "../../i18n/lang";

import FastSync from "../../main";
import { SyncLogManager } from "../sync/sync_log_manager";
import { nativeFetch, vaultDelete, dump, dumpError, setLogEnabled, logLevel } from "../helpers_obsidian_bypass";

export { nativeFetch, vaultDelete, dump, dumpError, setLogEnabled, logLevel };


/**
 * 获取插件真实目录 (处理手动重命名文件夹的情况)
 * 总是返回相对 Vault 根目录的路径，以确保过滤和文件 API 的兼容性
 * Get the real plugin directory (handles manually renamed folders)
 * Always returns a path relative to the vault root to ensure compatibility with filters and file APIs
 */
export const getPluginDir = function (plugin: FastSync): string {
  const dir = (plugin.manifest as PluginManifest & { dir?: string }).dir
  const configDir = plugin.app.vault.configDir.replace(/\\/g, "/")
  const defaultDir = `${configDir}/plugins/${plugin.manifest.id}`
  if (!dir) return defaultDir

  const normalizedDir = dir.replace(/\\/g, "/")

  // 如果已经是相对路径且以 configDir 开头，直接返回
  // If it is already a relative path starting with configDir, return directly
  if (normalizedDir.startsWith(configDir + "/")) {
    return normalizedDir
  }

  // 否则，从绝对路径中截取相对路径
  // Otherwise, extract the relative path from the absolute path
  const searchStr = `/${configDir}/plugins/`
  const idx = normalizedDir.lastIndexOf(searchStr)
  if (idx !== -1) {
    return normalizedDir.substring(idx + 1)
  }

  return defaultDir
}

/**
 * 同步规则独立配置文件（随配置同步共享，不受排除规则影响）
 * Standalone sync-rules config file (synced via config sync and exempt from exclusions)
 */
export const SYNC_RULES_FILE_NAME = "fns-sync-rules.json"

export const getSyncRulesFilePath = function (plugin: FastSync): string {
  const configDir = plugin.app.vault.configDir.replace(/\\/g, "/").replace(/\/+$/, "")
  return normalizePath(`${configDir}/${SYNC_RULES_FILE_NAME}`)
}

export const isSyncRulesFilePath = function (plugin: FastSync, path: string): boolean {
  return normalizePath(path).replace(/\\/g, "/") === getSyncRulesFilePath(plugin)
}

export const isSyncRulesAncestor = function (plugin: FastSync, folderPath: string): boolean {
  const rulesPath = getSyncRulesFilePath(plugin)
  const folder = normalizePath(folderPath).replace(/\\/g, "/").replace(/\/+$/, "")
  return folder !== "" && rulesPath.startsWith(folder + "/")
}

/**
 * 同步规则结构
 */
export interface SyncRule {
  pattern: string
  caseSensitive: boolean
}

/**
 * =============================================================================
 * 路径与过滤相关 (Path & Exclusion)
 * =============================================================================
 */

/**
 * 获取文件名
 */
export const getFileName = function (path: string, includeExt: boolean = true): string {
  const base = path.split(/[\\/]/).pop() || ""
  const lastDotIndex = base.lastIndexOf(".")

  // 如果没有点，或者点在字符串末尾（即没有实际后缀内容），视为不含后缀
  if (lastDotIndex === -1) return ""

  if (includeExt) return base
  return base.substring(0, lastDotIndex)
}

/**
 * 获取目录名
 */
export const getDirName = function (path: string): string {
  // 1. 统一将 Windows 分隔符 \ 替换为 /，方便统一处理
  // 2. 找到最后一个斜杠的位置
  const normalized = path.replace(/\\/g, "/")
  const lastSlashIndex = normalized.lastIndexOf("/")

  // 如果找不到斜杠，说明路径只包含文件名（在当前目录下），返回空字符串
  if (lastSlashIndex === -1) return ""

  return normalized.substring(0, lastSlashIndex)
}

/**
 * 获取目录名或空
 */
export const getDirNameOrEmpty = function (path: string): string {
  return path != undefined && path.includes(".") ? "" : path
}

/**
 * 获取当前平台下 Obsidian 视为非法的文件名字符
 * Get filename characters treated as invalid by Obsidian on the current platform
 * 规则与 Obsidian 核心一致：Windows 禁止 * " \ / < > : | ?，Android 禁止 \ / : * ? < > "，其余桌面平台仅禁止 \ / :
 */
const getObsidianInvalidFileNameChars = function (): string {
  if (Platform.isWin) return '*"\\/<>:|?';
  if (Platform.isAndroidApp) return '\\/:*?<>"';
  return '\\/:';
}

const escapeRegExpChars = function (chars: string): string {
  return chars.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 判断文件名是否符合 Obsidian 命名规则
 * Check whether a file name satisfies Obsidian's naming rules
 */
export const isObsidianValidFileName = function (name: string): boolean {
  if (!name || name === "." || name === "..") return false;
  const invalidChars = getObsidianInvalidFileNameChars();
  if (Array.from(name).some(ch => invalidChars.includes(ch))) return false;
  if (Platform.isWin) {
    if (/[. ]$/.test(name)) return false;
    if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(name)) return false;
  }
  return true;
}

/**
 * 清洗文件名中的非法字符 (Sanitize illegal characters in file name)
 * 按当前平台 Obsidian 的命名规则处理，不再一律按 Windows 规则禁止英文双引号等字符
 */
export const sanitizeFileName = function (name: string): string {
  const invalid = getObsidianInvalidFileNameChars();
  return name.replace(new RegExp(`[${escapeRegExpChars(invalid)}]`, "g"), "-");
}

/**
 * 跨平台通用非法文件名字符（Windows/Android 合并后的 Obsidian 规则）
 * Cross-platform portable invalid filename characters (union of Obsidian Windows/Android rules)
 */
export const PORTABLE_INVALID_FILENAME_CHARS = '\\/:*?"<>|';

/**
 * 查找文件名中的跨平台非法字符（去重）
 * Find portable forbidden characters in a file name (deduplicated)
 */
export const findPortableInvalidFileNameChars = function (name: string): string[] {
  const found = name.match(/[\\/:*?"<>|]/g) ?? [];
  return Array.from(new Set(found));
};

/**
 * 校验文件名是否符合跨平台可用规则
 * Validate a file name against portable naming rules
 */
export const isPortableFileNameValid = function (name: string): boolean {
  if (!name || name === "." || name === "..") return false;
  if (findPortableInvalidFileNameChars(name).length > 0) return false;
  if (/[. ]$/.test(name)) return false;
  return true;
};

/**
 * 去除文件名中的跨平台非法字符与尾部点/空格
 * Remove portable forbidden characters and trailing dot/space from a file name
 */
export const sanitizePortableFileName = function (name: string): string {
  return name
    .replace(/[\\/:*?"<>|]/g, "")
    .replace(/[. ]+$/, "");
};

/**
 * 取路径最后一段作为文件名 / Get the last path segment as the file name
 */
export const getPathBaseName = function (path: string): string {
  const normalized = path.replace(/\\/g, "/").replace(/\/+$/, "");
  const index = normalized.lastIndexOf("/");
  return index === -1 ? normalized : normalized.slice(index + 1);
};

/**
 * 判断同步日志中的文件是否需要「修正并重命名」入口
 * Whether a sync-log path needs the "Fix & rename" entry (portable-name validation would fail)
 */
export const needsPortableFileNameFix = function (path: string): boolean {
  return !isPortableFileNameValid(getPathBaseName(path));
};

/**
 * 清洗完整路径中的非法字符 (Sanitize illegal characters in full path)
 * 保留路径分隔符 /，但清洗每一段的名称
 */
export const sanitizePath = function (path: string): string {
  if (!path) return path;
  // 先统一斜杠
  const normalized = path.replace(/\\/g, "/");
  const parts = normalized.split("/");
  const sanitizedParts = parts.map((part, index) => {
    // 如果是最后一部分且为空（以/结尾的情况），保持原样
    if (index === parts.length - 1 && part === "") return part;
    return sanitizeFileName(part);
  });
  return sanitizedParts.join("/");
}

/**
 * 正则表达式缓存，避免重复编译 (带容量上限防止内存无限增长)
 * Regex cache to avoid redundant compilation (bounded to prevent unbounded memory growth)
 */
const REGEX_CACHE_MAX_SIZE = 500
const regexCache = new Map<string, RegExp>()

/**
 * 清空正则表达式缓存
 * Clear the module-level regex cache
 */
export const clearRegexCache = function (): void {
  regexCache.clear()
}

/**
 * 字面路径或子路径边界匹配 (不使用正则)
 * Literal normalized path or directory-boundary subpath check (no RegExp)
 */
export const isPathOrSubPathMatch = function (path: string, target: string, caseSensitive: boolean = false): boolean {
  const normalizedPath = path.replace(/\\/g, "/").replace(/\/+$/, "")
  const normalizedTarget = target.replace(/\\/g, "/").replace(/\/+$/, "")
  if (!normalizedTarget) return false

  const p1 = caseSensitive ? normalizedPath : normalizedPath.toLowerCase()
  const p2 = caseSensitive ? normalizedTarget : normalizedTarget.toLowerCase()

  return p1 === p2 || p1.startsWith(p2 + "/")
}

/**
 * 惰性确保文件的父目录存在，忽略并发创建导致的已存在竞态错误
 * Lazily ensure a normalized file path's parent folder exists, ignoring concurrent creation races
 */
export const ensureParentFolder = async function (plugin: FastSync, normalizedFilePath: string): Promise<void> {
  const folder = getDirName(normalizedFilePath)
  if (!folder) return
  if (plugin.app.vault.getFolderByPath(folder) != null) return
  try {
    await plugin.app.vault.createFolder(folder)
  } catch (error) {
    if (plugin.app.vault.getFolderByPath(folder) != null) return
    try {
      const stat = await plugin.app.vault.adapter.stat(folder)
      if (stat?.type === "folder") return
    } catch {
      // Fall through and rethrow original createFolder error
    }
    throw error
  }
}

/**
 * 检查路径是否命中模式
 * 支持正则 (默认忽略大小写) 或 路径前缀匹配
 * 匹配情况：
 * 1. regex 匹配 (不包含前后斜线)
 * 2. path === pattern (全等)
 * 3. path 以 pattern + "/" 开头 (子目录或文件)
 */
export const isPathMatch = function (path: string, pattern: string, caseSensitive: boolean = false): boolean {
  const normalizedPath = path.replace(/\\/g, "/")

  // 1. 尝试正则匹配
  try {
    // 根据规则决定是否忽略大小写
    const flags = caseSensitive ? "" : "i"
    const cacheKey = `${flags}:${pattern}`
    let regex = regexCache.get(cacheKey)

    if (!regex) {
      // 使用非捕获分组包裹 pattern，避免 foo|bar 导致 bar 在任意位置匹配
      regex = new RegExp(`^(?:${pattern})`, flags)
      if (regexCache.size >= REGEX_CACHE_MAX_SIZE) {
        const firstEntry = regexCache.keys().next()
        if (!firstEntry.done) {
          regexCache.delete(firstEntry.value)
        }
      }
      regexCache.set(cacheKey, regex)
    }

    if (regex.test(normalizedPath)) return true
  } catch {
    // 如果正则非法，则忽略错误，继续后续的路径匹配逻辑
  }

  // 2. 传统路径前缀匹配 (支持 Windows 分隔符兼容)
  return isPathOrSubPathMatch(normalizedPath, pattern, caseSensitive)
}

/**
 * 规则解析结果缓存
 * Rule parsing result cache
 */
const parsedRulesCache = new Map<string, SyncRule[]>()

/**
 * 将设置中的字符串解析为规则数组
 * 支持旧版 (换行分隔) 和新版 (JSON)
 */
export const parseRules = function (setting: string): SyncRule[] {
  if (!setting || setting.trim() === "") return []

  // 尝试从缓存获取 (返回浅拷贝副本，防止调用方修改缓存对象)
  const cached = parsedRulesCache.get(setting)
  if (cached) return cached.map((r) => ({ ...r }))

  const trimmed = setting.trim()
  let rules: SyncRule[] = []

  let isJsonParsed = false
  // 检查是否为 JSON 格式
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown[]
      if (Array.isArray(parsed)) {
        isJsonParsed = true
        rules = parsed
          .map((item) => {
            const ruleItem = item as { pattern?: string; caseSensitive?: boolean }
            return {
              pattern: typeof item === "string" ? item : ruleItem.pattern || "",
              caseSensitive: !!ruleItem.caseSensitive,
            }
          })
          .filter((item) => item.pattern !== "")
      }
    } catch {
      // 解析失败，视为普通文本
    }
  }

  // 如果不是合法的 JSON 格式，则走旧版逻辑：换行分隔
  if (!isJsonParsed && rules.length === 0) {
    rules = trimmed
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line !== "")
      .map((line) => ({ pattern: line, caseSensitive: false }))
  }

  // 存入缓存并返回副本
  parsedRulesCache.set(setting, rules)
  return rules.map((r) => ({ ...r }))
}

/**
 * 将规则数组序列化为 JSON 字符串
 */
export const stringifyRules = function (rules: SyncRule[]): string {
  if (!rules || rules.length === 0) return ""
  return JSON.stringify(rules)
}

/**
 * 检查路径是否被排除 (针对笔记和附件)
 */
export const isPathExcluded = function (path: string, plugin: FastSync): boolean {
  const { syncExcludeFolders, syncExcludeExtensions, syncExcludeWhitelist } = plugin.settings
  const normalizedPath = path.replace(/\\/g, "/")

  // 0. 检查白名单 (优先级最高)
  if (syncExcludeWhitelist) {
    const whitelist = parseRules(syncExcludeWhitelist)
    if (whitelist.some((rule) => isPathMatch(normalizedPath, rule.pattern, rule.caseSensitive))) {
      return false
    }
  }

  // 1. 检查扩展名排除
  if (syncExcludeExtensions) {
    const extList = parseRules(syncExcludeExtensions)
    const dotIndex = normalizedPath.lastIndexOf(".")
    const ext = dotIndex !== -1 ? normalizedPath.substring(dotIndex).toLowerCase() : ""

    if (
      ext &&
      extList.some((rule) => {
        const e = rule.pattern.toLowerCase()
        // 扩展名匹配目前强制不区分大小写，因为系统文件扩展名通常被视为同类
        return ext === e || (e.startsWith(".") && ext === e) || (!e.startsWith(".") && ext === "." + e)
      })
    ) {
      return true
    }
  }

  // 2. 检查目录/路径排除 (共享设置)
  if (syncExcludeFolders) {
    const folderList = parseRules(syncExcludeFolders)
    if (folderList.some((rule) => isPathMatch(normalizedPath, rule.pattern, rule.caseSensitive))) {
      return true
    }
  }

  return false
}

/**
 * 检查文件夹路径是否被同步排除（专用于 FolderSync）
 * Check if a folder path is excluded from synchronization (specifically for FolderSync)
 * 强制跳过 Obsidian 的系统配置目录及其子目录
 * Force skip Obsidian's system configuration directory and its subdirectories
 */
export const isFolderSyncPathExcluded = function (path: string, plugin: FastSync): boolean {
  const normalizedPath = path.replace(/\\/g, "/")
  const configDir = plugin.app.vault.configDir.replace(/\\/g, "/")
  if (normalizedPath === configDir || normalizedPath.startsWith(configDir + "/")) {
    return true
  }
  return isPathExcluded(path, plugin)
}


/**
 * 排除监听文件的集合 (缓存)
 */
const CONFIG_EXCLUDE_SET = new Set<string>()

/**
 * 检查路径是否显式命中白名单（共享设置 syncExcludeWhitelist）
 * Check if a path explicitly hits the whitelist (shared setting syncExcludeWhitelist)
 * 返回 true 表示该路径已被用户主动加入白名单，应跳过所有后续排除规则
 * Returns true if the path is explicitly in the whitelist and should bypass all exclude rules
 */
export const isInWhitelist = function (path: string, plugin: FastSync): boolean {
  const { syncExcludeWhitelist } = plugin.settings
  if (!syncExcludeWhitelist) return false
  const normalizedPath = path.replace(/\\/g, "/")
  const whitelist = parseRules(syncExcludeWhitelist)
  return whitelist.some((rule) => isPathMatch(normalizedPath, rule.pattern, rule.caseSensitive))
}

/**
 * 检查配置文件路径是否被排除
 */
export const configIsPathExcluded = function (relativePath: string, plugin: FastSync): boolean {
  const normalizedPath = relativePath.replace(/\\/g, "/")
  // 同步规则文件必须始终参与配置同步，不受任何排除规则影响
  // The sync-rules file must always participate in config sync and bypass all exclusion rules
  if (isSyncRulesFilePath(plugin, normalizedPath)) {
    return false
  }
  const { syncExcludeFolders, syncExcludeWhitelist } = plugin.settings

  // 固定排除插件自身的数据库和缓存文件，无论如何都不进行同步
  // Hard exclude the plugin's own database and cache files; do not sync them under any circumstances
  const pluginSelfDir = getPluginDir(plugin)
  if (
    normalizedPath === `${pluginSelfDir}/data.json` ||
    normalizedPath === `${pluginSelfDir}/configHashMap.json` ||
    normalizedPath === `${pluginSelfDir}/fileHashMap.json` ||
    normalizedPath === `${pluginSelfDir}/syncHashMap.json` ||
    normalizedPath === `${pluginSelfDir}/folderSnapshot.json` ||
    normalizedPath === `${pluginSelfDir}/conflict-notes` ||
    normalizedPath.startsWith(`${pluginSelfDir}/conflict-notes/`)
  ) {
    return true
  }

  // 0. 检查白名单 (优先级最高 - 使用共享设置)
  if (syncExcludeWhitelist) {
    const whitelist = parseRules(syncExcludeWhitelist)
    if (whitelist.some((rule) => isPathMatch(normalizedPath, rule.pattern, rule.caseSensitive))) {
      return false
    }
  }

  // 1. 检查内部排除集合 (支持左匹配) - 重要逻辑保留
  if (Array.from(CONFIG_EXCLUDE_SET).some((p) => isPathMatch(normalizedPath, p, false))) {
    return true
  }

  // 2. 检查用户设置的排除 (使用共享设置)
  if (syncExcludeFolders) {
    const rules = parseRules(syncExcludeFolders)
    if (rules.some((rule) => isPathMatch(normalizedPath, rule.pattern, rule.caseSensitive))) {
      return true
    }
  }

  return false
}

/**
 * 获取用户自定义的配置同步目录列表
 */
export const getConfigSyncCustomDirs = function (plugin: FastSync): string[] {
  const setting = plugin.settings.configSyncOtherDirs || ""
  // 支持 JSON 格式（UI 保存格式）和旧版换行分隔格式
  const rules = parseRules(setting)
  return rules
    .map((r) => r.pattern.trim().replace(/\\/g, "/").replace(/\/+$/, "")) // Normalize Windows paths and remove trailing slashes / 统一路径
    .filter((p) => p !== "")
}

/**
 * 校验路径是否属于配置同步范畴
 * 包含：.obsidian 目录、localStorage 虚拟目录、以及用户自定义目录
 */
export const isPathInConfigSyncDirs = function (path: string, plugin: FastSync): boolean {
  const normalizedPath = path.replace(/\\/g, "/")
  const configDir = plugin.app.vault.configDir.replace(/\\/g, "/")

  // 1. 检查是否为标准配置目录
  if (normalizedPath === configDir || normalizedPath.startsWith(configDir + "/")) return true

  // 2. 检查是否为 localStorage 虚拟目录
  const storagePrefix = plugin.localStorageManager.syncPathPrefix

  if (normalizedPath === storagePrefix || normalizedPath.startsWith(storagePrefix)) return true

  // 3. 检查是否为用户定义的自定义同步目录
  const customDirs = getConfigSyncCustomDirs(plugin)
  if (customDirs.some((dir) => normalizedPath === dir || normalizedPath.startsWith(dir + "/"))) return true

  return false
}

/**
 * 添加到临时排除集合
 */
export const configAddPathExcluded = function (relativePath: string, plugin: FastSync): void {
  CONFIG_EXCLUDE_SET.add(relativePath)
}

/**
 * =============================================================================
 * 哈希相关 (Hashing)
 * =============================================================================
 */

/**
 * 对字符串内容进行哈希
 */
/**
 * 对字符串内容进行哈希 (同步版本，适用于小字符串如路径)
 */
export const hashContent = function (content: string): string {
  let hash = 0
  for (let i = 0; i < content.length; i++) {
    const char = content.charCodeAt(i)
    hash = (hash << 5) - hash + char
    hash &= hash
  }
  return String(hash)
}

/**
 * 对字符串内容进行异步哈希 (支持大字符串分段处理，防止 UI 挂起)
 * Async version of hashContent that yields the thread for large strings
 */
export const hashContentAsync = async function (content: string): Promise<string> {
  let hash = 0
  const len = content.length
  // 每 256K 字符让出一次主线程
  const yieldSize = 256 * 1024

  for (let i = 0; i < len; i++) {
    const char = content.charCodeAt(i)
    hash = (hash << 5) - hash + char
    hash &= hash

    if (i > 0 && i % yieldSize === 0) {
      await new Promise((resolve) => window.setTimeout(resolve, 0))
    }
  }
  return String(hash)
}

const FILE_HASH_THRESHOLD = 10 * 1024 * 1024 // 10MB
const FILE_HASH_SLICE_SIZE = 5 * 1024 * 1024 // 5MB

/**
 * 计算大文件中段采样起始偏移：以文件中点为中心取一个切片长度的区间，并夹紧到有效范围内
 * Calculate the start offset of the middle sample slice for large files: centered on the
 * file's midpoint, clamped to a valid range.
 */
function computeMidSliceStart(size: number): number {
  const idealStart = Math.floor(size / 2) - Math.floor(FILE_HASH_SLICE_SIZE / 2)
  const maxStart = Math.max(0, size - FILE_HASH_SLICE_SIZE)
  return Math.min(Math.max(0, idealStart), maxStart)
}

/**
 * 对 ArrayBuffer 进行哈希 (统一采用 JS 数字滚动哈希以保持一致性)
 * 对于超过 10MB 的数据，仅计算前 5MB、中间 5MB (以文件中点为中心) 和后 5MB 的哈希值。
 * 分段计算并适时让出主线程，防止大文件导致 UI 卡顿 (Processed in chunks to yield main thread)
 */
export const hashArrayBuffer = async function (buffer: ArrayBuffer): Promise<string> {
  const size = buffer.byteLength
  let view: Uint8Array | null

  if (size <= FILE_HASH_THRESHOLD) {
    view = new Uint8Array(buffer)
  } else {
    // 大文件优化：拼接前 5MB、中间 5MB 和后 5MB (Optimize for large files: slice first, middle, and last 5MB)
    view = new Uint8Array(FILE_HASH_SLICE_SIZE * 3)
    const fullView = new Uint8Array(buffer)

    // 添加边界保护：确保 subarray 不会超出 view 的预留空间 (Boundary protection: ensure subarray fits in view)
    const headLen = Math.min(size, FILE_HASH_SLICE_SIZE)
    const tailLen = Math.min(size, FILE_HASH_SLICE_SIZE)
    const tailStart = Math.max(0, size - tailLen)
    const midStart = computeMidSliceStart(size)
    const midLen = Math.min(FILE_HASH_SLICE_SIZE, size - midStart)

    view.set(fullView.subarray(0, headLen), 0)
    view.set(fullView.subarray(midStart, midStart + midLen), FILE_HASH_SLICE_SIZE)
    view.set(fullView.subarray(tailStart, size), FILE_HASH_SLICE_SIZE * 2)
  }

  return await computeRollingHash(view)
}

/**
 * 内部工具函数：使用 fetch + Range 协议读取文件的指定范围 (Internal helper: Read file range using fetch + Range)
 */
async function readRange(app: App, path: string, offset: number, length: number): Promise<ArrayBuffer> {
  const url = app.vault.adapter.getResourcePath(path)

  const controller = new AbortController()
  const timeoutId = window.setTimeout(() => controller.abort(), 5000) // 5 秒超时

  try {
    const response = await nativeFetch(url, {
      headers: {
        'Range': `bytes=${offset}-${offset + length - 1}`
      },
      signal: controller.signal
    })

    if (response.status === 206) {
      const buffer = await response.arrayBuffer()
      // 若返回的字节数超出预期长度，截取到预期长度以保持一致性
      if (buffer.byteLength > length) {
        return buffer.slice(0, length)
      }
      return buffer
    }
    // 200 表示服务端/WebView 忽略了 Range 请求并返回了全量文件；主动抛错让调用方回退单次 readBinary，避免 3 倍全量读取导致 OOM 与哈希错误
    throw new Error(`Range request not supported (HTTP ${response.status})`)
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      throw new Error(`Read file range timeout (5s) for: ${path}`)
    }
    throw error
  } finally {
    window.clearTimeout(timeoutId)
  }
}

/**
 * 直接通过文件路径计算哈希 (优化：大文件仅读取头/中/尾，避免 OOM)
 * Calculate hash directly from file path (Optimization: read only head/tail for large files to avoid OOM)
 */
export const hashFileAsync = async function (app: App, path: string): Promise<string> {
  const stat = await app.vault.adapter.stat(path)
  if (!stat) return "0"

  const size = stat.size
  let view: Uint8Array

  if (size <= FILE_HASH_THRESHOLD) {
    // 小文件直接读取 (Read small files directly)
    const buffer = await app.vault.adapter.readBinary(path)
    view = new Uint8Array(buffer)
  } else {
    // 大文件优化：优先使用 fetch + Range 仅读取前 5MB、中间 5MB 和后 5MB (Large file optimization: try fetch head/middle/tail 5MB)
    const midOffset = computeMidSliceStart(size)
    try {
      const head = await readRange(app, path, 0, FILE_HASH_SLICE_SIZE)
      const mid = await readRange(app, path, midOffset, Math.min(FILE_HASH_SLICE_SIZE, size - midOffset))
      const tailOffset = Math.max(0, size - FILE_HASH_SLICE_SIZE)
      const tail = await readRange(app, path, tailOffset, FILE_HASH_SLICE_SIZE)

      view = new Uint8Array(FILE_HASH_SLICE_SIZE * 3)
      const headUint8 = new Uint8Array(head)
      const midUint8 = new Uint8Array(mid)
      const tailUint8 = new Uint8Array(tail)

      // 强制截断至标准切片大小，防止 Uint8Array.set 越界 (Force slice to standard size to prevent RangeError)
      view.set(headUint8.subarray(0, Math.min(headUint8.length, FILE_HASH_SLICE_SIZE)), 0)
      view.set(midUint8.subarray(0, Math.min(midUint8.length, FILE_HASH_SLICE_SIZE)), FILE_HASH_SLICE_SIZE)
      view.set(tailUint8.subarray(0, Math.min(tailUint8.length, FILE_HASH_SLICE_SIZE)), FILE_HASH_SLICE_SIZE * 2)
    } catch (e) {
      dump(`hashFileAsync: readRange failed or timeout, falling back to full read for ${path}: ${(e as Error).message}`);
      // 兜底方案：加载完整文件内容 (Fallback: read full file)
      const buffer = await app.vault.adapter.readBinary(path)
      const fullView = new Uint8Array(buffer)
      const actualSize = fullView.length
      if (actualSize <= FILE_HASH_THRESHOLD) {
        view = fullView
      } else {
        view = new Uint8Array(FILE_HASH_SLICE_SIZE * 3)
        const actualMidOffset = computeMidSliceStart(actualSize)
        const headLen = Math.min(actualSize, FILE_HASH_SLICE_SIZE)
        const tailLen = Math.min(actualSize, FILE_HASH_SLICE_SIZE)
        const tailStart = Math.max(0, actualSize - tailLen)
        const midLen = Math.min(FILE_HASH_SLICE_SIZE, actualSize - actualMidOffset)

        view.set(fullView.subarray(0, headLen), 0)
        view.set(fullView.subarray(actualMidOffset, actualMidOffset + midLen), FILE_HASH_SLICE_SIZE)
        view.set(fullView.subarray(tailStart, actualSize), FILE_HASH_SLICE_SIZE * 2)
      }
    }
  }

  const hash = await computeRollingHash(view)
  dump(`[HashFile] [Calc] path=${path} size=${formatFileSize(size)} hash=${hash}`)
  return hash
}

/**
 * 内部统一哈希计算逻辑 (Internal unified hashing logic)
 */
async function computeRollingHash(view: Uint8Array | null): Promise<string> {
  if (!view) return "0"
  let hash = 0
  const len = view.length
  const yieldSize = 512 * 1024 // 每 512KB 让出一次主线程 (Yield every 512KB)

  for (let i = 0; i < len; i++) {
    const byte = view[i]
    hash = (hash << 5) - hash + byte
    hash &= hash

    if (i > 0 && i % yieldSize === 0) {
      await new Promise((resolve) => window.setTimeout(resolve, 0))
    }
  }
  const result = String(hash)
  view = null // 显式释放引用 (Explicitly release reference)
  return result
}


export const MAX_IN_MEMORY_FILE_SYNC_BYTES = 128 * 1024 * 1024


export const isLargeBinarySyncRisk = function (size: number, plugin: FastSync): boolean {
  if (plugin.settings.binarySyncLimitEnabled === false) return false
  const limitMb = plugin.settings.attachmentSyncLimit ?? 50
  return typeof size === "number" && size > limitMb * 1024 * 1024
}

export const describeBinarySyncLimit = function (plugin?: FastSync): string {
  const limitMb = plugin?.settings?.attachmentSyncLimit ?? 50
  return formatFileSize(limitMb * 1024 * 1024)
}

export const logMemorySnapshot = function (label: string): void {
  if (logLevel === "off") return
  const memory = (performance as unknown as { memory?: { usedJSHeapSize: number; totalJSHeapSize: number; jsHeapSizeLimit: number } }).memory
  if (memory) {
    dump("[FastNoteSync][Memory]", label, {
      used: formatFileSize(memory.usedJSHeapSize),
      total: formatFileSize(memory.totalJSHeapSize),
      limit: formatFileSize(memory.jsHeapSizeLimit),
    })
  } else {
    dump("[FastNoteSync][Memory]", label)
  }
}

/**
 * 获取安全的 ctime (如果不存在则回退到 mtime)
 */
export const getSafeCtime = function (stat: { ctime?: number; mtime?: number }): number {
  return stat.ctime && stat.ctime > 0 ? stat.ctime : stat.mtime || Date.now()
}

/**
 * =============================================================================
 * 日期与时间相关 (Date & Time)
 * =============================================================================
 */



/**
 * 延迟执行 (让出主线程)
 */
export const sleep = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms))

/**
 * 让出主线程 (优先 MessageChannel, 避免 setTimeout(0) 被 Chromium 钳制到 4ms)
 */
export const yieldToMain = (): Promise<void> => {
  return new Promise((resolve) => {
    if (typeof MessageChannel !== "undefined") {
      const channel = new MessageChannel()
      channel.port1.onmessage = () => resolve()
      channel.port2.postMessage(null)
    } else {
      window.setTimeout(resolve, 0)
    }
  })
}

/**
 * 防抖函数 (支持 cancel 取消待执行定时)
 */
export function debounce<T extends (...args: never[]) => void>(
  func: T,
  wait: number
): ((...args: Parameters<T>) => void) & { cancel: () => void } {
  let timeout: number | null = null
  const debounced = function (this: unknown, ...args: Parameters<T>) {
    if (timeout !== null) window.clearTimeout(timeout)
    timeout = window.setTimeout(() => {
      timeout = null
      func.apply(this, args)
    }, wait)
  } as ((...args: Parameters<T>) => void) & { cancel: () => void }
  debounced.cancel = () => {
    if (timeout !== null) {
      window.clearTimeout(timeout)
      timeout = null
    }
  }
  return debounced
}

/**
 * =============================================================================
 * 本地状态文件镜像 (Local State File Mirror)
 * =============================================================================
 */

/**
 * 本地状态文件镜像器：把某个纯 localStorage 状态额外镜像一份到 vault 内的文件，
 * 用于移动端 WebView localStorage 被系统清除后的兜底恢复（文件哈希表/配置哈希表/目录快照等）。
 * 镜像文件路径挂在插件目录下，构造时即通过 configAddPathExcluded 挡在配置同步之外
 * (内存级排除，不依赖 localStorage，因此不会被同样的清除问题连带影响)。
 * Local state file mirror: mirrors a piece of localStorage-only state into a file inside the vault,
 * so it can be recovered after mobile WebView localStorage gets cleared by the system (file hash map /
 * config hash map / folder snapshot, etc). The mirror path lives under the plugin dir and is excluded
 * from config sync via configAddPathExcluded at construction time (in-memory exclusion, unaffected by
 * the same localStorage-clearing issue).
 */
export class LocalStateFileMirror {
  private plugin: FastSync;
  private mirrorPath: string;
  private latestData: string | null = null;
  // 是否存在尚未落盘的最新数据 (Whether latestData hasn't been persisted yet)
  private pendingWrite: boolean = false;
  // 写入串行化：写入在途时不并发发起新写入，仅记下需要在写完后重跑一次
  // Write serialization: don't start a concurrent write while one is in-flight; just remember to rerun once it finishes
  private isWriting: boolean = false;
  private rerunAfterWrite: boolean = false;
  private writeTimer: number | null = null;

  constructor(plugin: FastSync, fileName: string) {
    this.plugin = plugin;
    this.mirrorPath = `${getPluginDir(plugin)}/${fileName}`;
    // 挡在配置同步之外，防止镜像文件本身被当作配置项同步
    configAddPathExcluded(this.mirrorPath, plugin);
  }

  /**
   * 读取镜像文件内容；不存在或异常均返回 null，绝不弹 toast
   */
  async read(): Promise<string | null> {
    try {
      const exists = await this.plugin.app.vault.adapter.exists(this.mirrorPath);
      if (!exists) return null;
      return await this.plugin.app.vault.adapter.read(this.mirrorPath);
    } catch (error) {
      dump(`LocalStateFileMirror: 读取镜像文件失败: ${this.mirrorPath}`, error);
      return null;
    }
  }

  /**
   * 安排一次防抖写入 (2000ms)，latest-wins：期间多次调用只保留最新一份数据
   */
  scheduleWrite(data: string): void {
    this.latestData = data;
    this.pendingWrite = true;
    if (this.writeTimer) window.clearTimeout(this.writeTimer);
    this.writeTimer = window.setTimeout(() => {
      this.writeTimer = null;
      this.doWrite();
    }, 2000);
  }

  /**
   * 串行化落盘：写入在途时只标记需要重跑，绝不并发 adapter.write；写失败只 dump，不弹 toast
   */
  private doWrite(): void {
    if (!this.pendingWrite || this.latestData === null) return;
    if (this.isWriting) {
      this.rerunAfterWrite = true;
      return;
    }
    this.isWriting = true;
    this.pendingWrite = false;
    const data = this.latestData;
    void this.plugin.app.vault.adapter.write(this.mirrorPath, data)
      .catch((error) => {
        dump(`LocalStateFileMirror: 写入镜像文件失败: ${this.mirrorPath}`, error);
      })
      .finally(() => {
        this.isWriting = false;
        if (this.rerunAfterWrite) {
          this.rerunAfterWrite = false;
          this.pendingWrite = true;
          this.doWrite();
        } else if (!this.pendingWrite) {
          // 落盘完成且无后续待写数据时释放大 JSON 字符串引用，避免长期驻留内存
          this.latestData = null;
        }
      });
  }

  /**
   * 若有未落盘的数据，取消防抖计时器并立即触发一次写入 (同步上下文调用，void 掉 promise)
   */
  flush(): void {
    if (this.writeTimer) {
      window.clearTimeout(this.writeTimer);
      this.writeTimer = null;
    }
    if (!this.pendingWrite) return;
    this.doWrite();
  }
}

/**
 * 等待文件夹变为空
 */
export const waitForFolderEmpty = async function (path: string, plugin: FastSync, timeoutMs: number = 10000): Promise<boolean> {
  const startTime = Date.now()
  const normalizedPath = normalizePath(path)

  while (Date.now() - startTime < timeoutMs) {
    const folder = plugin.app.vault.getAbstractFileByPath(normalizedPath)
    if (!(folder instanceof TFolder)) {
      return true // 文件夹已经不存在了，也算成功
    }

    if (folder.children.length === 0) {
      return true // 文件夹已空
    }

    dump(`Waiting for folder to be empty: ${normalizedPath} (${folder.children.length} items remaining)`)
    await sleep(100) // 等待 200ms 后重试
  }

  dump(`Timeout waiting for folder to be empty: ${normalizedPath}`)
  return false
}

/**
 * =============================================================================
 * 网络与 URL 相关 (Network & URL)
 * =============================================================================
 */



export function isWsUrl(url: string): boolean {
  return /^wss?:\/\/.+/i.test(url)
}

/**
 * 为 URL 增加随机参数以防止缓存
 */
export function addRandomParam(url: string): string {
  const separator = url.includes("?") ? "&" : "?"
  const randomStr = Math.random().toString(36).substring(2, 8)
  return `${url}${separator}_t=${Date.now()}&_r=${randomStr}`
}

/**
 * 生成 UUID v4 (兼容性更好的版本)
 */
export function generateUUID(): string {
  // 优先使用标准 API
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID()
  }

  // 兼容性回退方案 (使用 getRandomValues)
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    return (([1e7] as unknown as string) + -1e3 + -4e3 + -8e3 + -1e11).replace(/[018]/g, (c: string) => {
      const cNum = parseInt(c);
      const randomValues = new Uint8Array(1);
      crypto.getRandomValues(randomValues);
      return (cNum ^ (randomValues[0] & (15 >> (cNum / 4)))).toString(16);
    })
  }

  // 最后的兜底方案 (Math.random)
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, function (c) {
    const r = (Math.random() * 16) | 0,
      v = c == "x" ? r : (r & 0x3) | 0x8
    return v.toString(16)
  })
}

/**
 * =============================================================================
 * 其他 UI 相关 (Other UI)
 * =============================================================================
 */

/**
 * 显示错误消息通知
 */
export const showErrorDialog = function (message: string): void {
  showSyncNotice(message)
}

/**
 * 格式化文件大小
 */
export const formatFileSize = function (bytes: number): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return "0 B"
  const k = 1024
  const sizes = ["B", "KB", "MB", "GB", "TB", "PB", "EB", "ZB", "YB"]
  const rawIndex = Math.floor(Math.log(bytes) / Math.log(k))
  const i = Math.min(Math.max(0, rawIndex), sizes.length - 1)
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + " " + sizes[i]
}
/**
 * 检查版本是否有更新 (支持前导 v/V 及预发布版本比较，如 1.20.12 > 1.20.12-alpha)
 * Check if version is new (handles leading v/V and prerelease vs stable, e.g. 1.20.12 > 1.20.12-alpha)
 */
export const isVersionNew = function (current: string, latest: string): boolean {
  if (!current || !latest) return false
  const normCurrent = current.trim().replace(/^v/i, "")
  const normLatest = latest.trim().replace(/^v/i, "")

  const [currentMain, ...currentPreParts] = normCurrent.split("-")
  const [latestMain, ...latestPreParts] = normLatest.split("-")
  const currentPre = currentPreParts.join("-")
  const latestPre = latestPreParts.join("-")

  const cleanCurrent = currentMain.split(".").map(Number)
  const cleanLatest = latestMain.split(".").map(Number)

  for (let i = 0; i < Math.max(cleanCurrent.length, cleanLatest.length); i++) {
    const v1 = Number.isFinite(cleanCurrent[i]) ? cleanCurrent[i] : 0
    const v2 = Number.isFinite(cleanLatest[i]) ? cleanLatest[i] : 0
    if (v2 > v1) return true
    if (v2 < v1) return false
  }

  // 主版本号相同时，正式版高于预发布版 (e.g. 1.20.12 > 1.20.12-alpha)
  if (currentPre && !latestPre) return true
  if (!currentPre && latestPre) return false
  if (currentPre && latestPre) {
    const p1 = currentPre.split(".")
    const p2 = latestPre.split(".")
    for (let i = 0; i < Math.max(p1.length, p2.length); i++) {
      if (i >= p1.length) return true
      if (i >= p2.length) return false
      const a = p1[i]
      const b = p2[i]
      if (a === b) continue
      const aNum = /^\d+$/.test(a) ? Number(a) : null
      const bNum = /^\d+$/.test(b) ? Number(b) : null
      if (aNum !== null && bNum !== null) return bNum > aNum
      if (aNum !== null) return true
      if (bNum !== null) return false
      return b > a
    }
  }
  return false
}


/**
 * 通知接口定义
 */
export interface SyncNotice {
  setMessage(message: string): void
  hide(): void
}

/**
 * 显示同步状态通知（桌面端用标准 Notice，移动端用右上角小型 toast）
 * Show sync status notification (desktop: standard Notice, mobile: compact floating toast)
 */
export function showSyncNotice(message: string | DocumentFragment, duration: number = 2500): SyncNotice {
  if (!Platform.isMobile) {
    const notice = new Notice(message, duration)
    return {
      setMessage: (msg: string) => notice.setMessage(msg),
      hide: () => notice.hide(),
    }
  }
  // 移除已有 toast 避免堆叠 / Remove existing toast to avoid stacking
  const existing = activeDocument.querySelector(".fns-mobile-toast")
  if (existing) existing.remove()

  const toast = activeDocument.body.createDiv()
  toast.className = "fns-mobile-toast"
  toast.append(message)

  let hideTimeout: number | null = null
  let isHiding = false

  const startHide = () => {
    if (isHiding) return
    isHiding = true
    if (hideTimeout !== null) {
      window.clearTimeout(hideTimeout)
      hideTimeout = null
    }
    if (toast.parentElement) {
      let removed = false
      const removeToast = () => {
        if (removed) return
        removed = true
        window.clearTimeout(fallbackTimer)
        toast.remove()
      }
      const fallbackTimer = window.setTimeout(removeToast, 400)
      toast.classList.add("fns-mobile-toast-hiding")
      toast.addEventListener("animationend", removeToast, { once: true })
    }
  }

  if (duration > 0) {
    hideTimeout = window.setTimeout(startHide, duration)
  }

  return {
    setMessage: (msg: string) => {
      toast.textContent = msg
    },
    hide: () => {
      startHide()
    },
  }
}

/**
/**
 * =============================================================================
 * Token 管理 (Token Management) - 移除加密以增强兼容性
 * =============================================================================
 */

/**
 * 保存 ApiUrl：直接使用 LocalStorage 存储 (Save ApiUrl to LocalStorage)
 */
export async function saveApiUrl(app: App, plugin: FastSync, apiUrl: string): Promise<void> {
  plugin.localStorageManager.setMetadata("apiUrl", apiUrl)
}

/**
 * 获取 ApiUrl：从 LocalStorage 获取 (Load ApiUrl from LocalStorage)
 */
export async function loadApiUrl(app: App, plugin: FastSync, dataJsonApi?: string): Promise<string> {
  const apiUrl = plugin.localStorageManager.getMetadata("apiUrl")
  if (!apiUrl && dataJsonApi) {
    return dataJsonApi
  }
  return (apiUrl as string) || ""
}

/**
 * 保存 Vault：直接使用 LocalStorage 存储 (Save Vault name to LocalStorage)
 */
export async function saveVault(app: App, plugin: FastSync, vault: string): Promise<void> {
  plugin.localStorageManager.setMetadata("vault", vault)
}

/**
 * 获取 Vault：从 LocalStorage 获取 (Load Vault name from LocalStorage)
 */
export async function loadVault(app: App, plugin: FastSync, dataJsonVault?: string): Promise<string> {
  const vault = plugin.localStorageManager.getMetadata("vault")
  if (!vault && dataJsonVault) {
    return dataJsonVault
  }
  return (vault as string) || ""
}

/**
 * 保存 自动重定向设置：直接使用 LocalStorage 存储 (Save AutoRedirect setting to LocalStorage)
 */
export async function saveAutoRedirect(app: App, plugin: FastSync, enabled: boolean): Promise<void> {
  plugin.localStorageManager.setMetadata("autoRedirectEnabled", enabled)
}

/**
 * 获取 自动重定向设置：从 LocalStorage 获取，如果不存在默认开启 (Load AutoRedirect setting from LocalStorage, default true)
 */
export async function loadAutoRedirect(app: App, plugin: FastSync, dataJsonEnabled?: boolean): Promise<boolean> {
  const enabled = plugin.localStorageManager.getMetadata("autoRedirectEnabled")
  if (enabled === "") {
    return dataJsonEnabled !== undefined ? dataJsonEnabled : true;
  }
  return enabled === true || enabled === "true"
}

/**
 * 保存 WS连接前探测设置：直接使用 LocalStorage 存储 (Save WsPreProbe setting to LocalStorage)
 */
export async function saveWsPreProbe(app: App, plugin: FastSync, enabled: boolean): Promise<void> {
  plugin.localStorageManager.setMetadata("wsPreProbeEnabled", enabled)
}

/**
 * 获取 WS连接前探测设置：从 LocalStorage 获取 (Load WsPreProbe setting from LocalStorage)
 */
export async function loadWsPreProbe(app: App, plugin: FastSync, dataJsonEnabled?: boolean): Promise<boolean> {
  const enabled = plugin.localStorageManager.getMetadata("wsPreProbeEnabled")
  if (enabled === "" && dataJsonEnabled !== undefined) {
    return dataJsonEnabled
  }
  return enabled === "" || enabled === true || enabled === "true"
}

/**
 * 从任意字符串派生混淆 Key
 */
function hashToKey(val: string): number {
  let hash = 0;
  for (let i = 0; i < val.length; i++) {
    hash = (hash << 5) - hash + val.charCodeAt(i);
    hash &= hash;
  }
  return Math.abs(hash) || 987654321;
}

/**
 * 稳定混淆 Key：不依赖 vault 名/configDir，跨 iCloud 改名恒定。
 * 混淆本非真加密（key 从源码可推），此处目的仅是「不明文落盘」，用固定盐即可，
 * 且能让 data.json 里的 token 在多设备间正常解码（同步兜底所需）。
 */
const STABLE_OBFUSCATION_SALT = "fast-note-sync-stable-obf-v1";
function getStableObfuscationKey(): number {
  return hashToKey(STABLE_OBFUSCATION_SALT);
}

/**
 * 旧版混淆 Key：绑定 vault 显示名。仅用于兼容解码历史 `fns-enc:` 密文。
 * 注意：vault 一旦被 iCloud 改名，此 key 就变了 → 旧密文解出乱码（这正是配置丢失根因之一），
 * 因此新写入一律走稳定 key（fns-enc2:），此函数只在读旧值时兜底。
 */
function getLegacyObfuscationKey(app: App): number {
  return hashToKey(app.vault.getName() + "_" + app.vault.configDir);
}

function xorHex(input: string, key: number): string {
  let result = "";
  for (let i = 0; i < input.length; i++) {
    const charCode = input.charCodeAt(i) ^ (key % 256);
    result += ("0" + charCode.toString(16)).slice(-2);
  }
  return result;
}

function unxorHex(rawHex: string, key: number): string {
  let result = "";
  for (let i = 0; i < rawHex.length; i += 2) {
    const charCode = parseInt(rawHex.substring(i, i + 2), 16) ^ (key % 256);
    result += String.fromCharCode(charCode);
  }
  return result;
}

/**
 * 对 Token 进行混淆加密（稳定 key，跨 vault 改名/多设备恒定），输出 `fns-enc2:` 格式
 */
export function obfuscateToken(app: App, token: string): string {
  if (!token) return "";
  return "fns-enc2:" + xorHex(token, getStableObfuscationKey());
}

/**
 * 解密混淆 Token：
 * - `fns-enc2:` 新格式 → 稳定 key 解码
 * - `fns-enc:`  旧格式 → 旧版 vault 名 key 解码（vault 未改名时可恢复；已改名则为乱码，需重输）
 */
export function deobfuscateToken(app: App, encryptedToken: string): string {
  if (!encryptedToken) return "";
  if (encryptedToken.startsWith("fns-enc2:")) {
    return unxorHex(encryptedToken.substring(9), getStableObfuscationKey());
  }
  if (encryptedToken.startsWith("fns-enc:")) {
    return unxorHex(encryptedToken.substring(8), getLegacyObfuscationKey(app));
  }
  return "";
}

/**
 * 通配符域名匹配 (支持 *.example.com 格式)
 */
export function matchDomainWildcard(domain: string, pattern: string): boolean {
  const d = domain.toLowerCase().trim();
  const p = pattern.toLowerCase().trim();
  if (d === p) return true;
  if (p.startsWith("*.")) {
    const suffix = p.substring(1); // e.g. .example.com
    return d.endsWith(suffix) || d === p.substring(2);
  }
  return false;
}

/**
 * 检查是否允许重定向至目标 URL
 */
export function isAllowedRedirect(originalUrl: string, targetUrl: string, whitelistString: string): boolean {
  try {
    const original = new URL(originalUrl);
    const target = new URL(targetUrl);

    // 仅允许 http:/https: 协议，拒绝其他协议及 https -> http 降级
    if (
      (original.protocol !== "http:" && original.protocol !== "https:") ||
      (target.protocol !== "http:" && target.protocol !== "https:")
    ) {
      return false;
    }
    if (original.protocol === "https:" && target.protocol === "http:") {
      return false;
    }

    const originalHost = original.hostname.toLowerCase();
    const targetHost = target.hostname.toLowerCase();
    if (originalHost === targetHost) return true; // 相同域名始终允许

    if (!whitelistString) return false;

    const patterns = whitelistString
      .split(/[\n,;]+/)
      .map(p => p.trim())
      .filter(Boolean);

    return patterns.some(pattern => matchDomainWildcard(targetHost, pattern));
  } catch {
    return false;
  }
}

/**
 * 保存 ApiToken：采用混淆加密存储
 */
export async function saveApiToken(app: App, plugin: FastSync, token: string): Promise<void> {
  dump(`[ApiToken] Saving token (length: ${token?.length}) to LocalStorage...`)
  const encrypted = obfuscateToken(app, token);
  plugin.localStorageManager.setMetadata("apiToken", encrypted)
  dump("[ApiToken] Saved to LocalStorage (obfuscated)")
}

/**
 * 获取 ApiToken：从 LocalStorage 获取，支持向前兼容与自动升级混淆加密
 */
export async function loadApiToken(app: App, plugin: FastSync, dataJsonToken?: string): Promise<string> {
  // 1. 优先尝试从 LocalStorage 获取
  let token = plugin.localStorageManager.getMetadata("apiToken") as string;

  if (!token && dataJsonToken) {
    token = dataJsonToken;
  }

  if (token) {
    // 如果是旧的 SafeStorage 加密格式，由于已移除特性，将无法解密。
    if (token.startsWith("encrypted:")) {
      dump("[ApiToken] Found legacy encrypted token, but SafeStorage is removed. Please re-input token.");
      return "";
    }

    // 新版稳定混淆格式：直接解码
    if (token.startsWith("fns-enc2:")) {
      return deobfuscateToken(app, token);
    }

    // 旧版 vault 名混淆格式：解码后自动升级为稳定格式（vault 未改名时可恢复，已改名则解出乱码，用户需重输）
    if (token.startsWith("fns-enc:")) {
      const decoded = deobfuscateToken(app, token);
      if (decoded) {
        dump("[ApiToken] Migrating legacy vault-keyed token to stable obfuscation...");
        void saveApiToken(app, plugin, decoded);
      }
      return decoded;
    }

    // 否则，说明是历史保存的明文 Token：
    // 1. 兼容性读取
    const plainToken = token;
    dump("[ApiToken] Found legacy plain text token, automatically upgrading to obfuscated storage...");
    // 2. 自动将其安全升级保存
    void saveApiToken(app, plugin, plainToken);
    return plainToken;
  }

  dump("[ApiToken] No token found in any storage")
  return ""
}

/**
 * 安全地将未知类型转换为字符串，避免 [object Object]
 * Safely convert unknown to string, avoiding [object Object]
 */
export function safeStringify(value: unknown): string {
  if (value === null) return "null"
  if (value === undefined) return "undefined"
  const isErrorLike =
    value instanceof Error ||
    (typeof value === "object" &&
      (Object.prototype.toString.call(value) === "[object Error]" ||
        (typeof (value as { message?: unknown }).message === "string" &&
          typeof (value as { stack?: unknown }).stack === "string")))
  if (isErrorLike) {
    const errObj = value as { name?: unknown; message?: unknown; stack?: unknown }
    const name = typeof errObj.name === "string" ? errObj.name : "Error"
    const message = typeof errObj.message === "string" ? errObj.message : ""
    const stack = typeof errObj.stack === "string" ? errObj.stack : undefined
    try {
      return JSON.stringify({ name, message, stack })
    } catch {
      return `${name}: ${message}`
    }
  }
  if (typeof value === "function") {
    return String(value)
  }
  if (typeof value === "object") {
    try {
      return JSON.stringify(value)
    } catch {
      return "[Unserializable]"
    }
  }
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean" || typeof value === "symbol" || typeof value === "bigint") {
    return String(value)
  }
  return ""
}

/**
 * 检查错误是否为大小写冲突错误，如果是，则获取本地实际路径并高亮弹窗提示用户
 * Check if the error is a case-sensitivity conflict; if so, find the actual local path and prompt the user.
 *
 * @param error 捕获到的错误 / The caught error
 * @param relativePath 期望写入的文件/文件夹路径 / The expected file or folder path to write
 * @param plugin 插件实例 / The plugin instance
 * @param typeSync 同步的类型（如：'NoteModify' | 'FileDownload' | 'ConfigModify' | 'ConfigMtime'） / The sync type for logging
 * @returns boolean 如果是大小写冲突且已提示用户，返回 true；否则返回 false / Returns true if a case conflict was detected and notified; otherwise false.
 */
export const checkAndNotifyCaseConflict = function (
  error: unknown,
  relativePath: string,
  plugin: FastSync,
  typeSync: 'NoteModify' | 'NoteMtime' | 'NoteRename' | 'FileDownload' | 'FileMtime' | 'FileRename' | 'FolderModify' | 'FolderRename' | 'ConfigModify' | 'ConfigMtime'
): boolean {
  const errorMessage = error instanceof Error ? error.message : String(error);
  
  if (errorMessage.toLowerCase().includes("already exists")) {
    const normalizedPath = normalizePath(relativePath);
    const lowerPath = normalizedPath.toLowerCase();
    const files = plugin.app.vault.getAllLoadedFiles();
    const matchedFile = files.find(f => f.path.toLowerCase() === lowerPath);

    if (matchedFile && matchedFile.path !== normalizedPath) {
      const typeLabel = typeSync.startsWith('File') ? $('ui.log.category_attachment') : typeSync.startsWith('Config') ? $('ui.log.category_config') : typeSync.startsWith('Folder') ? $('ui.log.category_folder') : $('ui.log.category_note');
      const noticeMsg = $('ui.status.case_conflict.title', { type: typeLabel, expectedPath: normalizedPath, actualPath: matchedFile.path });
      const warning = createFragment();
      setIcon(warning.createSpan({ cls: "fns-inline-icon" }), "alert-triangle");
      warning.append(noticeMsg);
      showSyncNotice(warning, 15000); // 提示持续 15 秒 / Duration of 15 seconds
      SyncLogManager.getInstance().addLog('receive', typeSync, $('ui.status.case_conflict.log', { actualPath: matchedFile.path }), 'error', relativePath);
      return true;
    }
  }
  return false;
}
