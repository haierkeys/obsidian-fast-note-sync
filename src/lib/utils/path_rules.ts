import type { PluginManifest } from "obsidian";
import type FastSync from "../../main";

/**
 * Path manipulation, rule parsing, and sync exclusion helpers.
 * 路径处理、规则解析与同步排除判断工具。
 */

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
  const lastSlashIndex = path.replace(/\\/g, "/").lastIndexOf("/")

  // 如果找不到斜杠，说明路径只包含文件名（在当前目录下），返回空字符串
  if (lastSlashIndex === -1) return ""

  const parts = path.split("/")
  return parts[0] || ""
}

/**
 * 获取目录名或空
 */
export const getDirNameOrEmpty = function (path: string): string {
  return path != undefined && path.includes(".") ? "" : path
}

/**
 * 清洗文件名中的非法字符 (Sanitize illegal characters in file name)
 * Obsidian 不允许在文件名中使用: \ / : * ? " < > |
 */
export const sanitizeFileName = function (name: string): string {
  return name.replace(/[\\/:*?"<>|]/g, "-");
}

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
 * 正则表达式缓存，避免重复编译
 * Regex cache to avoid redundant compilation
 */
const regexCache = new Map<string, RegExp>()

/**
 * 检查路径是否命中模式
 * 支持正则 (默认忽略大小写) 或 路径前缀匹配
 * 匹配情况：
 * 1. regex 匹配 (不包含前后斜线)
 * 2. path === pattern (全等)
 * 3. path 以 pattern + "/" 开头 (子目录或文件)
 */
export const isPathMatch = function (path: string, pattern: string, caseSensitive: boolean = false): boolean {
  // 1. 尝试正则匹配
  try {
    // 根据规则决定是否忽略大小写
    const flags = caseSensitive ? "" : "i"
    const cacheKey = `${flags}:${pattern}`
    let regex = regexCache.get(cacheKey)

    if (!regex) {
      // 检查 pattern 是否已经包含前后斜杠 (如果是纯正则模式)
      // 这里保持原逻辑：强制从头匹配 ^
      regex = new RegExp("^" + pattern, flags)
      regexCache.set(cacheKey, regex)
    }

    if (regex.test(path)) return true
  } catch {
    // 如果正则非法，则忽略错误，继续后续的路径匹配逻辑
  }

  // 2. 传统路径前缀匹配 (支持 Windows 分隔符兼容)
  const normalizedPath = path.replace(/\\/g, "/")
  const normalizedPattern = pattern.replace(/\\/g, "/")

  // 如果不区分大小写，统一转小写进行匹配
  const p1 = caseSensitive ? normalizedPath : normalizedPath.toLowerCase()
  const p2 = caseSensitive ? normalizedPattern : normalizedPattern.toLowerCase()

  const p = p2.endsWith("/") ? p2.slice(0, -1) : p2

  if (p1 === p) return true
  if (p1.startsWith(p + "/")) return true

  return false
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

  // 尝试从缓存获取
  const cached = parsedRulesCache.get(setting)
  if (cached) return cached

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

  // 存入缓存
  parsedRulesCache.set(setting, rules)
  return rules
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
  // Recovery copies must never be uploaded or deleted by remote sync, even with a whitelist.
  if (normalizedPath === '.trash' || normalizedPath.startsWith('.trash/')) return true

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
  // Recovery copies must never be uploaded or deleted by remote sync, even with a whitelist.
  if (normalizedPath === '.trash' || normalizedPath.startsWith('.trash/')) return true
  const { syncExcludeFolders, syncExcludeWhitelist } = plugin.settings

  // 固定排除插件自身的数据库和缓存文件，无论如何都不进行同步
  // Hard exclude the plugin's own database and cache files; do not sync them under any circumstances
  const pluginSelfDir = getPluginDir(plugin)
  if (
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
    .map((r) => r.pattern.trim().replace(/\/+$/, "")) // 提取 pattern 并移除尾部斜杠
    .filter((p) => p !== "")
}

/**
 * 校验路径是否属于配置同步范畴
 * 包含：.obsidian 目录、localStorage 虚拟目录、以及用户自定义目录
 */
export const isPathInConfigSyncDirs = function (path: string, plugin: FastSync): boolean {
  const normalizedPath = path.replace(/\\/g, "/")
  const configDir = plugin.app.vault.configDir

  // 1. 检查是否为标准配置目录
  if (normalizedPath.startsWith(configDir + "/")) return true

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
