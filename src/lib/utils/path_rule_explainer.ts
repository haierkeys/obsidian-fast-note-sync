import type FastSync from "../../main";
import {
  isPathExcluded,
  isPathInConfigSyncDirs,
  isPathMatch,
  isExternalDocumentPath,
  parseRules,
  type SyncRule,
} from "./path_rules";

/*
 * Read-only explanation of the sync exclusion rules.
 * 同步排除规则的只读解释。
 *
 * This module only reuses the matching primitives from `./path_rules`
 * (`isPathExcluded`, `parseRules`, `isPathMatch`, `isExternalDocumentPath`)
 * to report which sync-exclusion rule decided a path. It does not change the
 * rule order, the stored settings, or any sync/protocol logic.
 * 本模块仅复用 `./path_rules` 中的匹配原语（`isPathExcluded`、`parseRules`、
 * `isPathMatch`、`isExternalDocumentPath`），报告是哪一条规则做出的判定。
 * 不改变判断顺序、存储设置或任何同步/协议逻辑。
 */

/**
 * Detail of one whitelist or exclusion rule that matched the path.
 * 命中该路径的一条白名单或排除规则明细。
 */
export interface PathRuleHit {
  pattern: string
  caseSensitive: boolean
}

/**
 * Read-only result of explaining why a path is synced or skipped.
 * `excluded` is the authoritative judgment from `isPathExcluded`;
 * the hit lists only describe which rules contributed to it.
 * 解释某条路径为何同步或跳过的只读结果。`excluded` 是 `isPathExcluded`
 * 的权威判定；各命中列表仅说明哪些规则参与了该判定。
 */
export interface PathSyncExplanation {
  /** Input path exactly as provided. 输入的原路径。 */
  inputPath: string
  /** Path normalized for rule matching (`\` replaced with `/`). 规则匹配用的规范化路径。 */
  normalizedPath: string
  /** Authoritative judgment from `isPathExcluded`: true means excluded from sync. 来自 `isPathExcluded` 的权威判定：true 表示被排除于同步。 */
  excluded: boolean
  /** Whether the path matches the sync-exclusion whitelist. 是否命中白名单。 */
  whitelisted: boolean
  /** Whether the path is an external document outside the vault. 是否为库外外部文档。 */
  external: boolean
  /** Whether the path is a recovery copy under `.trash`. 是否为 `.trash` 下的恢复副本。 */
  trash: boolean
  /** Whether the path falls into the config-sync scope. 是否属于配置同步范围。 */
  configScope: boolean
  /** Whitelist rules that matched the path. 命中该路径的白名单规则。 */
  whitelistHits: PathRuleHit[]
  /** Excluded-extension rules that matched the path (raw patterns). 命中该路径的扩展名排除规则（原始模式）。 */
  extensionHits: string[]
  /** Excluded-folder rules that matched the path. 命中该路径的目录排除规则。 */
  folderHits: PathRuleHit[]
}

/**
 * Mirrors the extension comparison used by `isPathExcluded`:
 * extensions are always compared case-insensitively, with or without a
 * leading dot. 与 `isPathExcluded` 中的扩展名比较保持一致：
 * 扩展名始终不区分大小写，带点或不带点均可。
 */
function matchExtension(normalizedPath: string, rules: SyncRule[]): string[] {
  const dotIndex = normalizedPath.lastIndexOf(".")
  const ext = dotIndex !== -1 ? normalizedPath.substring(dotIndex).toLowerCase() : ""
  if (!ext) return []
  return rules.filter((rule) => {
    const e = rule.pattern.toLowerCase()
    return ext === e || (e.startsWith(".") && ext === e) || (!e.startsWith(".") && ext === "." + e)
  }).map((rule) => rule.pattern)
}

/**
 * Explains why the given vault-relative path is synced or skipped according
 * to the sync exclusion rules only. The authoritative `excluded` flag is taken
 * directly from the `isPathExcluded` judgment; this function adds
 * no new rule types and never modifies settings.
 * 仅依据同步排除规则解释给定的库内相对路径为何同步或跳过。权威的 `excluded`
 * 直接取自 `isPathExcluded` 的判定；本函数不新增规则类型，也不修改设置。
 *
 * @param plugin FastSync plugin instance / FastSync 插件实例
 * @param path Vault-relative path to explain / 待解释的库内相对路径
 * @returns Read-only explanation of the rule judgment / 规则判定的只读解释
 * @example
 * ```ts
 * const result = explainPathSyncRules(plugin, "Notes/Daily.md")
 * // result.excluded === isPathExcluded("Notes/Daily.md", plugin)
 * ```
 */
export const explainPathSyncRules = function (plugin: FastSync, path: string): PathSyncExplanation {
  const normalizedPath = path.replace(/\\/g, "/")
  const { syncExcludeFolders, syncExcludeExtensions, syncExcludeWhitelist } = plugin.settings

  const whitelistHits: PathRuleHit[] = []
  if (syncExcludeWhitelist) {
    for (const rule of parseRules(syncExcludeWhitelist)) {
      if (isPathMatch(normalizedPath, rule.pattern, rule.caseSensitive)) {
        whitelistHits.push({ pattern: rule.pattern, caseSensitive: rule.caseSensitive })
      }
    }
  }

  const extensionHits = syncExcludeExtensions ? matchExtension(normalizedPath, parseRules(syncExcludeExtensions)) : []

  const folderHits: PathRuleHit[] = []
  if (syncExcludeFolders) {
    for (const rule of parseRules(syncExcludeFolders)) {
      if (isPathMatch(normalizedPath, rule.pattern, rule.caseSensitive)) {
        folderHits.push({ pattern: rule.pattern, caseSensitive: rule.caseSensitive })
      }
    }
  }

  return {
    inputPath: path,
    normalizedPath,
    excluded: isPathExcluded(path, plugin),
    whitelisted: whitelistHits.length > 0,
    external: isExternalDocumentPath(path),
    trash: normalizedPath === ".trash" || normalizedPath.startsWith(".trash/"),
    configScope: isPathInConfigSyncDirs(path, plugin),
    whitelistHits,
    extensionHits,
    folderHits,
  }
}
