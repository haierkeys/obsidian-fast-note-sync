import type { PluginManifest } from "obsidian";
import type FastSync from "../../main";

/*
 * Path manipulation, rule parsing, and sync exclusion helpers.
 * 路径处理、规则解析与同步排除判断工具。
 */

/**
 * Returns the real plugin directory (handles manually renamed folders).
 * Always returns a path relative to the vault root to ensure compatibility with filters and file APIs.
 * 获取插件真实目录（处理手动重命名文件夹的情况）。
 * 总是返回相对 Vault 根目录的路径，以确保过滤和文件 API 的兼容性。
 *
 * @param plugin FastSync plugin instance / FastSync 插件实例
 * @returns Vault-relative plugin directory path / 相对于 Vault 根目录的插件目录路径
 * @example
 * ```ts
 * const pluginDir = getPluginDir(plugin)
 * ```
 */
export const getPluginDir = function (plugin: FastSync): string {
  const dir = (plugin.manifest as PluginManifest & { dir?: string }).dir
  const configDir = plugin.app.vault.configDir.replace(/\\/g, "/")
  const defaultDir = `${configDir}/plugins/${plugin.manifest.id}`
  if (!dir) return defaultDir

  const normalizedDir = dir.replace(/\\/g, "/")

  // If it is already a relative path starting with configDir, return directly.
  // 如果已经是相对路径且以 configDir 开头，直接返回。
  if (normalizedDir.startsWith(configDir + "/")) {
    return normalizedDir
  }

  // Otherwise, extract the relative path from the absolute path.
  // 否则，从绝对路径中截取相对路径。
  const searchStr = `/${configDir}/plugins/`
  const idx = normalizedDir.lastIndexOf(searchStr)
  if (idx !== -1) {
    return normalizedDir.substring(idx + 1)
  }

  return defaultDir
}

/**
 * Sync rule definition structure.
 * 同步规则结构。
 */
export interface SyncRule {
  pattern: string
  caseSensitive: boolean
}

/*
 * =============================================================================
 * Path & Exclusion
 * 路径与过滤相关
 * =============================================================================
 */

/**
 * Extracts the file name from a path, optionally omitting its extension.
 * 从路径中获取文件名（可选择是否包含扩展名）。
 *
 * @param path File path string / 文件路径字符串
 * @param includeExt Whether to keep the file extension (default true) / 是否保留扩展名（默认 true）
 * @returns File name or empty string when no dot is present / 文件名，不含点号时返回空字符串
 * @example
 * ```ts
 * getFileName("Notes/Daily.md", false) // "Daily"
 * ```
 */
export const getFileName = function (path: string, includeExt: boolean = true): string {
  const base = path.split(/[\\/]/).pop() || ""
  const lastDotIndex = base.lastIndexOf(".")

  // Treat names without a dot as having no extension.
  // 如果没有点，或者点在字符串末尾（即没有实际后缀内容），视为不含后缀。
  if (lastDotIndex === -1) return ""

  if (includeExt) return base
  return base.substring(0, lastDotIndex)
}

/**
 * Returns the top-level directory name from a path, or an empty string for root-level files.
 * 获取路径的目录名，根目录下的文件返回空字符串。
 *
 * @param path File path string / 文件路径字符串
 * @returns First directory segment or empty string / 首个目录段或空字符串
 * @example
 * ```ts
 * getDirName("Notes/Daily.md") // "Notes"
 * ```
 */
export const getDirName = function (path: string): string {
  // 1. Normalize Windows backslashes to `/` and locate the last slash.
  // 1. 统一将 Windows 分隔符 \ 替换为 /，方便统一处理，并找到最后一个斜杠的位置。
  const lastSlashIndex = path.replace(/\\/g, "/").lastIndexOf("/")

  // No slash means the path is just a file name in the root directory.
  // 如果找不到斜杠，说明路径只包含文件名（在当前目录下），返回空字符串。
  if (lastSlashIndex === -1) return ""

  const parts = path.split("/")
  return parts[0] || ""
}

/**
 * Returns the path itself if it does not contain a dot, otherwise an empty string.
 * 获取目录名；若路径包含点号则返回空字符串。
 *
 * @param path Input path string / 输入路径字符串
 * @returns Input path or empty string / 输入路径或空字符串
 * @example
 * ```ts
 * getDirNameOrEmpty("Notes/Sub") // "Notes/Sub"
 * ```
 */
export const getDirNameOrEmpty = function (path: string): string {
  return path != undefined && path.includes(".") ? "" : path
}

/**
 * Sanitizes illegal filename characters forbidden by Obsidian (`\ / : * ? " < > |`).
 * 清洗文件名中的非法字符（Obsidian 不允许使用 `\ / : * ? " < > |`）。
 *
 * @param name Raw file name / 原始文件名
 * @returns Sanitized file name with illegal characters replaced by `-` / 将非法字符替换为 `-` 后的文件名
 * @example
 * ```ts
 * sanitizeFileName("a:b*c.md") // "a-b-c.md"
 * ```
 */
export const sanitizeFileName = function (name: string): string {
  return name.replace(/[\\/:*?"<>|]/g, "-");
}

/**
 * Sanitizes illegal filename characters in every segment of a path while preserving `/` separators.
 * 清洗完整路径中的非法字符（保留路径分隔符 `/`，清洗每一段的名称）。
 *
 * @param path Raw vault path / 原始路径
 * @returns Normalized and sanitized path / 标准化并清洗后的路径
 * @example
 * ```ts
 * sanitizePath("Folder/a:b.md") // "Folder/a-b.md"
 * ```
 */
export const sanitizePath = function (path: string): string {
  if (!path) return path;
  // Normalize path separators first.
  // 先统一斜杠。
  const normalized = path.replace(/\\/g, "/");
  const parts = normalized.split("/");
  const sanitizedParts = parts.map((part, index) => {
    // Preserve an empty trailing segment for paths ending with `/`.
    // 如果是最后一部分且为空（以 / 结尾的情况），保持原样。
    if (index === parts.length - 1 && part === "") return part;
    return sanitizeFileName(part);
  });
  return sanitizedParts.join("/");
}

/**
 * Compiled regular expression cache to avoid redundant compilation.
 * 正则表达式缓存，避免重复编译。
 */
const regexCache = new Map<string, RegExp>()

/**
 * Checks whether a path matches a rule pattern using regex or path-prefix matching.
 * Match conditions:
 * 1. Anchored regex match (`^` + pattern)
 * 2. Exact path equality (`path === pattern`)
 * 3. Prefix match (`path` starts with `pattern + "/"`)
 * 检查路径是否命中模式，支持正则（默认忽略大小写）或路径前缀匹配。
 * 匹配情况：
 * 1. 正则匹配（不包含前后斜线）
 * 2. `path === pattern`（全等）
 * 3. `path` 以 `pattern + "/"` 开头（子目录或文件）
 *
 * @param path File or folder path to test / 待测试的文件或文件夹路径
 * @param pattern Regex or path-prefix pattern / 正则或路径前缀模式
 * @param caseSensitive Whether matching is case-sensitive (default false) / 是否区分大小写（默认 false）
 * @returns True if the path matches the pattern / 命中模式则返回 true
 * @example
 * ```ts
 * isPathMatch("Archive/2025/a.md", "Archive") // true
 * ```
 */
export const isPathMatch = function (path: string, pattern: string, caseSensitive: boolean = false): boolean {
  // 1. Try regex matching first.
  // 1. 尝试正则匹配。
  try {
    // Apply case sensitivity flag based on the rule.
    // 根据规则决定是否忽略大小写。
    const flags = caseSensitive ? "" : "i"
    const cacheKey = `${flags}:${pattern}`
    let regex = regexCache.get(cacheKey)

    if (!regex) {
      // Preserve existing behavior: anchor regex matching to the start (`^`).
      // 保持原逻辑：强制从头匹配 `^`。
      regex = new RegExp("^" + pattern, flags)
      regexCache.set(cacheKey, regex)
    }

    if (regex.test(path)) return true
  } catch {
    // Ignore invalid regex errors and fall through to prefix matching.
    // 如果正则非法，则忽略错误，继续后续的路径匹配逻辑。
  }

  // 2. Fallback to path prefix matching (compatible with Windows separators).
  // 2. 传统路径前缀匹配（支持 Windows 分隔符兼容）。
  const normalizedPath = path.replace(/\\/g, "/")
  const normalizedPattern = pattern.replace(/\\/g, "/")

  // Lowercase both sides when matching case-insensitively.
  // 如果不区分大小写，统一转小写进行匹配。
  const p1 = caseSensitive ? normalizedPath : normalizedPath.toLowerCase()
  const p2 = caseSensitive ? normalizedPattern : normalizedPattern.toLowerCase()

  const p = p2.endsWith("/") ? p2.slice(0, -1) : p2

  if (p1 === p) return true
  if (p1.startsWith(p + "/")) return true

  return false
}

/**
 * Cache of parsed sync rule lists keyed by raw setting string.
 * 规则解析结果缓存。
 */
const parsedRulesCache = new Map<string, SyncRule[]>()

/**
 * Parses a rule setting string into a `SyncRule[]` array (supports legacy newline format and JSON format).
 * 将设置中的字符串解析为规则数组（支持旧版换行分隔和新版 JSON 格式）。
 *
 * @param setting Raw rule string from plugin settings / 插件设置中的原始规则字符串
 * @returns Parsed array of sync rules / 解析后的同步规则数组
 * @example
 * ```ts
 * const rules = parseRules('[{"pattern":"Archive","caseSensitive":false}]')
 * ```
 */
export const parseRules = function (setting: string): SyncRule[] {
  if (!setting || setting.trim() === "") return []

  // Return from cache when available.
  // 尝试从缓存获取。
  const cached = parsedRulesCache.get(setting)
  if (cached) return cached

  const trimmed = setting.trim()
  let rules: SyncRule[] = []

  let isJsonParsed = false
  // Check whether the string is in JSON array format.
  // 检查是否为 JSON 格式。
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
      // JSON parsing failed; fall back to plain text parsing.
      // 解析失败，视为普通文本。
    }
  }

  // Fallback for legacy newline-delimited rule strings.
  // 如果不是合法的 JSON 格式，则走旧版逻辑：换行分隔。
  if (!isJsonParsed && rules.length === 0) {
    rules = trimmed
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line !== "")
      .map((line) => ({ pattern: line, caseSensitive: false }))
  }

  // Store parsed result in cache.
  // 存入缓存。
  parsedRulesCache.set(setting, rules)
  return rules
}

/**
 * Serializes a list of sync rules to a JSON string.
 * 将规则数组序列化为 JSON 字符串。
 *
 * @param rules Array of sync rules to serialize / 待序列化的同步规则数组
 * @returns JSON string or empty string when empty / JSON 字符串，数组为空时返回空字符串
 * @example
 * ```ts
 * const raw = stringifyRules([{ pattern: "tmp", caseSensitive: false }])
 * ```
 */
export const stringifyRules = function (rules: SyncRule[]): string {
  if (!rules || rules.length === 0) return ""
  return JSON.stringify(rules)
}

/**
 * Checks whether a note or attachment path is excluded from sync.
 * 检查路径是否被排除（针对笔记和附件）。
 *
 * @param path Vault-relative file path / Vault 相对文件路径
 * @param plugin FastSync plugin instance / FastSync 插件实例
 * @returns True if the path is excluded / 若路径被排除则返回 true
 * @example
 * ```ts
 * if (isPathExcluded("tmp/cache.bin", plugin)) return
 * ```
 */
export const isPathExcluded = function (path: string, plugin: FastSync): boolean {
  if (isExternalDocumentPath(path)) return true
  const { syncExcludeFolders, syncExcludeExtensions, syncExcludeWhitelist } = plugin.settings
  const normalizedPath = path.replace(/\\/g, "/")
  // Recovery copies must never be uploaded or deleted by remote sync, even with a whitelist.
  // 恢复副本（.trash）绝不能被远端同步上传或删除，即使命中白名单也不例外。
  if (normalizedPath === '.trash' || normalizedPath.startsWith('.trash/')) return true

  // 0. Check whitelist first (highest priority).
  // 0. 检查白名单（优先级最高）。
  if (syncExcludeWhitelist) {
    const whitelist = parseRules(syncExcludeWhitelist)
    if (whitelist.some((rule) => isPathMatch(normalizedPath, rule.pattern, rule.caseSensitive))) {
      return false
    }
  }

  // 1. Check extension exclusions.
  // 1. 检查扩展名排除。
  if (syncExcludeExtensions) {
    const extList = parseRules(syncExcludeExtensions)
    const dotIndex = normalizedPath.lastIndexOf(".")
    const ext = dotIndex !== -1 ? normalizedPath.substring(dotIndex).toLowerCase() : ""

    if (
      ext &&
      extList.some((rule) => {
        const e = rule.pattern.toLowerCase()
        // Extension matching is always case-insensitive.
        // 扩展名匹配目前强制不区分大小写，因为系统文件扩展名通常被视为同类。
        return ext === e || (e.startsWith(".") && ext === e) || (!e.startsWith(".") && ext === "." + e)
      })
    ) {
      return true
    }
  }

  // 2. Check folder/path exclusions (shared setting).
  // 2. 检查目录/路径排除（共享设置）。
  if (syncExcludeFolders) {
    const folderList = parseRules(syncExcludeFolders)
    if (folderList.some((rule) => isPathMatch(normalizedPath, rule.pattern, rule.caseSensitive))) {
      return true
    }
  }

  return false
}

/**
 * Checks whether a folder path is excluded from synchronization (specifically for FolderSync).
 * Always skips Obsidian's system configuration directory and its subdirectories.
 * 检查文件夹路径是否被同步排除（专用于 FolderSync）。
 * 强制跳过 Obsidian 的系统配置目录及其子目录。
 *
 * @param path Vault-relative folder path / Vault 相对文件夹路径
 * @param plugin FastSync plugin instance / FastSync 插件实例
 * @returns True if the folder is excluded / 若文件夹被排除则返回 true
 * @example
 * ```ts
 * if (isFolderSyncPathExcluded(".obsidian/plugins", plugin)) return
 * ```
 */
export const isFolderSyncPathExcluded = function (path: string, plugin: FastSync): boolean {
  if (isExternalDocumentPath(path)) return true
  const normalizedPath = path.replace(/\\/g, "/")
  const configDir = plugin.app.vault.configDir.replace(/\\/g, "/")
  if (normalizedPath === configDir || normalizedPath.startsWith(configDir + "/")) {
    return true
  }
  return isPathExcluded(path, plugin)
}


/**
 * Cached set of internal config paths excluded from file watching.
 * 排除监听文件的集合（缓存）。
 */
const CONFIG_EXCLUDE_SET = new Set<string>()

// Always local, including before cache initialization and when explicitly whitelisted.
// 分片和清单始终只保留在本地，即使缓存尚未初始化或命中白名单也是如此。
function isHashPartition(path: string, pluginDir: string): boolean {
  return path.startsWith(pluginDir + "/") && /^hash-(?:index-v1|v1-\d+)\.json$/.test(path.slice(pluginDir.length + 1))
}

/**
 * Checks whether a path explicitly matches the shared whitelist (`syncExcludeWhitelist`).
 * Returns true if the path is explicitly whitelisted and should bypass all exclude rules.
 * 检查路径是否显式命中白名单（共享设置 `syncExcludeWhitelist`）。
 * 返回 true 表示该路径已被用户主动加入白名单，应跳过所有后续排除规则。
 *
 * @param path Vault-relative path to test / 待测试的 Vault 相对路径
 * @param plugin FastSync plugin instance / FastSync 插件实例
 * @returns True if the path matches a whitelist rule / 命中白名单规则则返回 true
 * @example
 * ```ts
 * const whitelisted = isInWhitelist("Notes/Important.md", plugin)
 * ```
 */
export const isInWhitelist = function (path: string, plugin: FastSync): boolean {
  const { syncExcludeWhitelist } = plugin.settings
  if (!syncExcludeWhitelist) return false
  const normalizedPath = path.replace(/\\/g, "/")
  const whitelist = parseRules(syncExcludeWhitelist)
  return whitelist.some((rule) => isPathMatch(normalizedPath, rule.pattern, rule.caseSensitive))
}

/**
 * Checks whether a configuration file path is excluded from config sync.
 * 检查配置文件路径是否被排除。
 *
 * @param relativePath Vault-relative config file path / 相对于 Vault 根目录的配置文件路径
 * @param plugin FastSync plugin instance / FastSync 插件实例
 * @returns True if the config path is excluded / 若配置路径被排除则返回 true
 * @example
 * ```ts
 * if (configIsPathExcluded(".obsidian/plugins/fast-note-sync/fileHashMap.json", plugin)) return
 * ```
 */
export const configIsPathExcluded = function (relativePath: string, plugin: FastSync): boolean {
  if (isExternalDocumentPath(relativePath)) return true
  const normalizedPath = relativePath.replace(/\\/g, "/")
  // Recovery copies must never be uploaded or deleted by remote sync, even with a whitelist.
  // 恢复副本（.trash）绝不能被远端同步上传或删除，即使命中白名单也不例外。
  if (normalizedPath === '.trash' || normalizedPath.startsWith('.trash/')) return true
  const { syncExcludeFolders, syncExcludeWhitelist } = plugin.settings

  // Hard exclude the plugin's own database and cache files; do not sync them under any circumstances.
  // 固定排除插件自身的数据库和缓存文件，无论如何都不进行同步。
  const pluginSelfDir = getPluginDir(plugin)
  if (
    normalizedPath === `${pluginSelfDir}/configHashMap.json` ||
    normalizedPath === `${pluginSelfDir}/fileHashMap.json` ||
    normalizedPath === `${pluginSelfDir}/syncHashMap.json` ||
    isHashPartition(normalizedPath, pluginSelfDir) ||
    normalizedPath === `${pluginSelfDir}/folderSnapshot.json` ||
    normalizedPath === `${pluginSelfDir}/conflict-configs` ||
    normalizedPath.startsWith(`${pluginSelfDir}/conflict-configs/`) ||
    normalizedPath === `${pluginSelfDir}/conflict-notes` ||
    normalizedPath.startsWith(`${pluginSelfDir}/conflict-notes/`)
  ) {
    return true
  }

  // 0. Check whitelist first (highest priority, shared setting).
  // 0. 检查白名单（优先级最高，使用共享设置）。
  if (syncExcludeWhitelist) {
    const whitelist = parseRules(syncExcludeWhitelist)
    if (whitelist.some((rule) => isPathMatch(normalizedPath, rule.pattern, rule.caseSensitive))) {
      return false
    }
  }

  // 1. Check internal exclusion set (supports prefix matching).
  // 1. 检查内部排除集合（支持左匹配）。
  if (Array.from(CONFIG_EXCLUDE_SET).some((p) => isPathMatch(normalizedPath, p, false))) {
    return true
  }

  // 2. Check user-configured exclusions (shared setting).
  // 2. 检查用户设置的排除（使用共享设置）。
  if (syncExcludeFolders) {
    const rules = parseRules(syncExcludeFolders)
    if (rules.some((rule) => isPathMatch(normalizedPath, rule.pattern, rule.caseSensitive))) {
      return true
    }
  }

  return false
}

/**
 * Returns the list of user-configured custom directories included in config sync.
 * 获取用户自定义的配置同步目录列表。
 *
 * @param plugin FastSync plugin instance / FastSync 插件实例
 * @returns Normalized custom directory paths without trailing slashes / 去除尾部斜杠的自定义目录路径数组
 * @example
 * ```ts
 * const dirs = getConfigSyncCustomDirs(plugin)
 * ```
 */
export const getConfigSyncCustomDirs = function (plugin: FastSync): string[] {
  const setting = plugin.settings.configSyncOtherDirs || ""
  // Supports both JSON format (saved by UI) and legacy newline-delimited format.
  // 支持 JSON 格式（UI 保存格式）和旧版换行分隔格式。
  const rules = parseRules(setting)
  return rules
    // Extract pattern and strip trailing slashes.
    // 提取 pattern 并移除尾部斜杠。
    .map((r) => r.pattern.trim().replace(/\/+$/, ""))
    .filter((p) => p !== "")
}

/**
 * Checks whether a path belongs to the config sync scope (`.obsidian`, localStorage virtual dir, or custom dirs).
 * 校验路径是否属于配置同步范畴（`.obsidian` 目录、localStorage 虚拟目录以及用户自定义目录）。
 *
 * @param path Vault-relative path to check / 待校验的 Vault 相对路径
 * @param plugin FastSync plugin instance / FastSync 插件实例
 * @returns True if the path is within config sync directories / 若属于配置同步目录则返回 true
 * @example
 * ```ts
 * isPathInConfigSyncDirs(".obsidian/app.json", plugin) // true
 * ```
 */
export const isPathInConfigSyncDirs = function (path: string, plugin: FastSync): boolean {
  const normalizedPath = path.replace(/\\/g, "/")
  const configDir = plugin.app.vault.configDir

  // 1. Check standard Obsidian config directory.
  // 1. 检查是否为标准配置目录。
  if (normalizedPath.startsWith(configDir + "/")) return true

  // 2. Check localStorage virtual directory prefix.
  // 2. 检查是否为 localStorage 虚拟目录。
  const storagePrefix = plugin.localStorageManager?.syncPathPrefix

  if (storagePrefix && (normalizedPath === storagePrefix || normalizedPath.startsWith(storagePrefix))) return true

  // 3. Check user-defined custom config sync directories.
  // 3. 检查是否为用户定义的自定义同步目录。
  const customDirs = getConfigSyncCustomDirs(plugin)
  if (customDirs.some((dir) => normalizedPath === dir || normalizedPath.startsWith(dir + "/"))) return true

  return false
}

/**
 * Adds a relative path to the in-memory config exclusion set.
 * 将相对路径添加到内存级临时配置排除集合中。
 *
 * @param relativePath Vault-relative path to exclude / 待排除的 Vault 相对路径
 * @param plugin FastSync plugin instance / FastSync 插件实例
 * @example
 * ```ts
 * configAddPathExcluded(".obsidian/plugins/fast-note-sync/mirror.json", plugin)
 * ```
 */
export const configAddPathExcluded = function (relativePath: string, plugin: FastSync): void {
  // Avoid 65 additional regex checks per config file. / 避免每个配置文件额外执行 65 次正则检查。
  if (!isHashPartition(relativePath, getPluginDir(plugin))) CONFIG_EXCLUDE_SET.add(relativePath)
}

/**
 * 判断路径是否为库外外部文档（例如 Obsidian 打开外部文件产生的 `file:C:/...`、`file:///...`、
 * 绝对路径 `/...`、Windows 盘符路径 `C:/...`、UNC 路径或 `..` 越界路径）。
 * 外部文档绝不能纳入同步范围或写入哈希缓存。
 */
export const isExternalDocumentPath = function (path: string): boolean {
  if (!path || typeof path !== "string") return true
  const trimmed = path.trim()
  if (!trimmed || trimmed.includes("\0")) return true
  const normalized = trimmed.replace(/\\/g, "/")
  // `file:...` (Obsidian external document TFile path, e.g. file:C:/Users/.../AGENTS.md or file:///...)
  if (/^file:/i.test(normalized)) return true
  // Other URI schemes (obsidian://, http://, content://, smb://, etc.)
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(normalized)) return true
  // Bare Windows drive path (e.g. C:/Users/... or D:/...)
  if (/^[a-zA-Z]:/.test(normalized)) return true
  // Absolute POSIX path or UNC path (/..., //...)
  if (normalized.startsWith("/")) return true
  // Traversal segment escaping vault root
  if (normalized.split("/").some((part) => part === "..")) return true
  return false
}
