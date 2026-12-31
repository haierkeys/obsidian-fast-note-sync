import {
  isPathMatch,
  isPathOrSubPathMatch,
  parseRules,
  stringifyRules,
  type SyncRule,
} from "../utils/helpers";
import { SyncLogManager, type LogCategory } from "../sync/sync_log_manager";
import type FastSync from "../../main";

export type LogRuleType = "exclude" | "whitelist" | "extension" | "configDir";

export type RuleSettingKey =
  | "syncExcludeFolders"
  | "syncExcludeWhitelist"
  | "syncExcludeExtensions"
  | "configSyncOtherDirs";

/**
 * 规则类型顺序：第一个固定为「排除」，方便普通用户最快完成屏蔽操作。
 * Rule type order: "exclude" MUST always be first and default.
 */
export const LOG_RULE_TYPE_ORDER: readonly LogRuleType[] = [
  "exclude",
  "whitelist",
  "extension",
  "configDir",
] as const;

export const RULE_TYPE_TO_SETTING_KEY: Readonly<Record<LogRuleType, RuleSettingKey>> = {
  exclude: "syncExcludeFolders",
  whitelist: "syncExcludeWhitelist",
  extension: "syncExcludeExtensions",
  configDir: "configSyncOtherDirs",
};

export interface LogRuleTargetInfo {
  rawPath: string;
  normalizedPath: string;
  isFolder: boolean;
  isVirtual: boolean;
  configDir: string;
  extension: string | null;
  segments: string[];
}

export type LogRuleScopeKind = "file" | "virtual" | "folder" | "extension" | "configDir";

export interface LogRuleScopeOption {
  id: string;
  kind: LogRuleScopeKind;
  /** 0 = most specific (concrete file / target folder / extension), 1..N = progressively higher ancestors */
  level: number;
  /** Human-readable target path or extension shown to the user */
  targetPath: string;
  /** Exact rule pattern persisted into plugin settings */
  pattern: string;
  caseSensitive: boolean;
}

export type LogRuleDisabledReasonKey =
  | "ui.log.rule_disabled_virtual"
  | "ui.log.rule_disabled_no_ext"
  | "ui.log.rule_disabled_no_custom_dir";

export interface LogRuleTypeOption {
  type: LogRuleType;
  settingKey: RuleSettingKey;
  enabled: boolean;
  disabledReasonKey?: LogRuleDisabledReasonKey;
  scopes: LogRuleScopeOption[];
}

export interface InspectLogRuleTargetOptions {
  category?: LogCategory;
  configDir?: string;
  virtualPrefix?: string;
  isFolder?: boolean;
}

export interface ApplyLogRuleResult {
  status: "added" | "duplicate";
  settingKey: RuleSettingKey;
  rule: SyncRule;
  resolvedFailures: number;
}

const REGEX_META_RE = /[.*+?^${}()|[\]\\]/g;
const KNOWN_VIRTUAL_PREFIXES = ["_localStorage/", "__fns_ls__/"] as const;

/**
 * 转义正则表达式元字符，确保包含空格、括号、方括号、+、.、中文等字符的路径按字面精确匹配。
 * Escape RegExp metacharacters so paths with spaces, parentheses, brackets, +, ., CJK, etc. match literally.
 */
export function escapeRegexLiteral(value: string): string {
  return value.replace(REGEX_META_RE, "\\$&");
}

function normalizeSlashPath(value: string): string {
  return value.trim().replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/+/, "").replace(/\/+$/, "");
}

function normalizeExtensionKey(pattern: string): string {
  return pattern.trim().replace(/^\./, "").toLowerCase();
}

function normalizeDirKey(pattern: string): string {
  return normalizeSlashPath(pattern).toLowerCase();
}

/**
 * 精确文件匹配规则：isPathMatch 会包裹为 ^(?:pattern)，末尾加 $ 防止前缀误匹配（如 a.md 误匹配 a.md.bak）。
 * Exact file pattern: isPathMatch wraps patterns in ^(?:pattern), so trailing $ prevents sibling/prefix false positives.
 */
export function buildExactFileRulePattern(normalizedPath: string): string {
  return `${escapeRegexLiteral(normalizedPath)}$`;
}

/**
 * 精确目录边界匹配规则：匹配目录本身及其全部子孙，绝不误匹配兄弟前缀目录（如 A/B 不匹配 A/BC）。
 * Exact folder boundary pattern: matches the folder itself and all descendants without matching sibling prefixes like A/BC.
 */
export function buildFolderRulePattern(normalizedDir: string): string {
  return `${escapeRegexLiteral(normalizedDir)}(?:/|$)`;
}

/**
 * 规范化扩展名排除规则（小写、前导点，如 ".png"），与 isPathExcluded 和 configIsPathExcluded 双端兼容。
 * Normalized extension rule (lowercase with leading dot, e.g. ".png"), compatible with both isPathExcluded and configIsPathExcluded.
 */
export function buildExtensionRulePattern(extension: string): string {
  const key = normalizeExtensionKey(extension);
  return key ? `.${key}` : "";
}

/**
 * 自定义配置同步目录规则：getConfigSyncCustomDirs 按字面目录前缀匹配（非正则），禁止转义或附带尾斜杠。
 * Custom config sync directory rule: getConfigSyncCustomDirs matches literal normalized paths (not regex).
 */
export function buildConfigDirRulePattern(normalizedDir: string): string {
  return normalizeSlashPath(normalizedDir);
}

/**
 * 校验路径是否命中某个扩展名规则（与 helpers.ts 中 isPathExcluded / configIsPathExcluded 保持一致）。
 * Check whether a path matches an extension rule (aligned with isPathExcluded / configIsPathExcluded).
 */
export function doesPathMatchExtensionRule(path: string, extPattern: string): boolean {
  const targetExt = normalizeExtensionKey(extPattern);
  if (!targetExt) return false;
  const normalized = normalizeSlashPath(path);
  const baseName = normalized.split("/").pop() || "";
  const dotIdx = baseName.lastIndexOf(".");
  if (dotIdx <= 0 || dotIdx >= baseName.length - 1) return false;
  return baseName.slice(dotIdx + 1).toLowerCase() === targetExt;
}

/**
 * 解析日志路径元数据（文件/文件夹/虚拟存储/扩展名/路径分段）。
 * Inspect a sync log path into normalized structural metadata for the 2-step rule wizard.
 */
export function inspectLogRuleTarget(
  rawPath: string,
  options: InspectLogRuleTargetOptions = {}
): LogRuleTargetInfo | null {
  const trimmed = String(rawPath ?? "").trim();
  if (!trimmed) return null;

  const slashed = trimmed.replace(/\\/g, "/").replace(/\/+/g, "/");
  const endedWithSlash = slashed.endsWith("/") && slashed.length > 1;
  const normalizedPath = slashed.replace(/^\/+/, "").replace(/\/+$/, "");
  if (!normalizedPath) return null;

  const configDir = options.configDir ? normalizeSlashPath(options.configDir) : "";
  const virtualPrefixes = [
    ...(options.virtualPrefix ? [options.virtualPrefix.replace(/\\/g, "/")] : []),
    ...KNOWN_VIRTUAL_PREFIXES,
  ];
  const isVirtual = virtualPrefixes.some((prefix) => {
    const cleanPrefix = prefix.replace(/^\/+/, "");
    return cleanPrefix.length > 0 && (normalizedPath.startsWith(cleanPrefix) || `${normalizedPath}/` === cleanPrefix);
  });

  const isFolder = !isVirtual && (options.isFolder === true || options.category === "folder" || endedWithSlash);
  const segments = normalizedPath.split("/").filter(Boolean);
  if (segments.length === 0) return null;

  let extension: string | null = null;
  if (!isFolder && !isVirtual) {
    const baseName = segments[segments.length - 1];
    const dotIdx = baseName.lastIndexOf(".");
    if (dotIdx > 0 && dotIdx < baseName.length - 1) {
      extension = buildExtensionRulePattern(baseName.slice(dotIdx));
    }
  }

  return {
    rawPath: trimmed,
    normalizedPath,
    isFolder,
    isVirtual,
    configDir,
    extension,
    segments,
  };
}

/**
 * 为指定规则类型构建从具体文件到各级上级目录的作用范围阶梯。
 * Build the scope ladder (from most specific file/item up through each ancestor directory) for a given rule type.
 */
export function buildRuleScopeOptions(target: LogRuleTargetInfo, ruleType: LogRuleType): LogRuleScopeOption[] {
  if (ruleType === "extension") {
    if (!target.extension) return [];
    const pattern = buildExtensionRulePattern(target.extension);
    if (!pattern) return [];
    return [
      {
        id: "extension:0",
        kind: "extension",
        level: 0,
        targetPath: pattern,
        pattern,
        caseSensitive: false,
      },
    ];
  }

  if (ruleType === "configDir") {
    if (target.isVirtual) return [];
    const startDepth = target.isFolder ? target.segments.length : target.segments.length - 1;
    const scopes: LogRuleScopeOption[] = [];
    let level = 0;
    for (let depth = startDepth; depth >= 1; depth--) {
      const dir = target.segments.slice(0, depth).join("/");
      // 标准配置目录及其子目录已天然包含在配置同步中，不加入自定义配置目录
      if (target.configDir && isPathOrSubPathMatch(dir, target.configDir, false)) continue;
      scopes.push({
        id: `configDir:${level}`,
        kind: "configDir",
        level,
        targetPath: dir,
        pattern: buildConfigDirRulePattern(dir),
        caseSensitive: false,
      });
      level++;
    }
    return scopes;
  }

  // "exclude" | "whitelist"
  const scopes: LogRuleScopeOption[] = [];
  let level = 0;
  if (!target.isFolder) {
    scopes.push({
      id: `${target.isVirtual ? "virtual" : "file"}:0`,
      kind: target.isVirtual ? "virtual" : "file",
      level,
      targetPath: target.normalizedPath,
      pattern: buildExactFileRulePattern(target.normalizedPath),
      caseSensitive: false,
    });
    level++;
  }

  const startDepth = target.isFolder ? target.segments.length : target.segments.length - 1;
  for (let depth = startDepth; depth >= 1; depth--) {
    const dir = target.segments.slice(0, depth).join("/");
    scopes.push({
      id: `folder:${level}`,
      kind: "folder",
      level,
      targetPath: dir,
      pattern: buildFolderRulePattern(dir),
      caseSensitive: false,
    });
    level++;
  }

  return scopes;
}

/**
 * 构建第一步「选择规则类型」清单（固定以 Exclude/排除 为第 1 项）。
 * Build Step-1 rule type options in fixed order with "exclude" always first.
 */
export function buildLogRuleTypeOptions(target: LogRuleTargetInfo): LogRuleTypeOption[] {
  return LOG_RULE_TYPE_ORDER.map((type) => {
    const scopes = buildRuleScopeOptions(target, type);
    let disabledReasonKey: LogRuleDisabledReasonKey | undefined;
    if (scopes.length === 0) {
      if (target.isVirtual) {
        disabledReasonKey = "ui.log.rule_disabled_virtual";
      } else if (type === "extension") {
        disabledReasonKey = "ui.log.rule_disabled_no_ext";
      } else if (type === "configDir") {
        disabledReasonKey = "ui.log.rule_disabled_no_custom_dir";
      }
    }
    return {
      type,
      settingKey: RULE_TYPE_TO_SETTING_KEY[type],
      enabled: scopes.length > 0,
      disabledReasonKey,
      scopes,
    };
  });
}

/**
 * 检查目标规则列表中是否已存在等价规则，防止重复写入。
 * Check whether an equivalent rule already exists in the target rule list.
 */
export function isLogRuleDuplicate(
  existingRules: readonly SyncRule[],
  ruleType: LogRuleType,
  candidate: SyncRule
): boolean {
  if (ruleType === "extension") {
    const want = normalizeExtensionKey(candidate.pattern);
    return existingRules.some((r) => normalizeExtensionKey(r.pattern) === want);
  }
  if (ruleType === "configDir") {
    const want = normalizeDirKey(candidate.pattern);
    return existingRules.some((r) => normalizeDirKey(r.pattern) === want);
  }
  const wantPattern = candidate.pattern.trim();
  const wantCase = !!candidate.caseSensitive;
  return existingRules.some((r) => r.pattern.trim() === wantPattern && !!r.caseSensitive === wantCase);
}

/**
 * 将选定的规则持久化到插件设置（同步更新 data.json 与 fns-sync-rules.json），
 * 并在添加排除规则时清除匹配路径的未读失败日志红点。
 * Persist a chosen rule through the plugin's real settings & sync-rules-file pipeline,
 * and clear matching unread failure badges when adding an exclusion rule.
 */
export async function applyLogRuleToPlugin(
  plugin: FastSync,
  ruleType: LogRuleType,
  scope: LogRuleScopeOption
): Promise<ApplyLogRuleResult> {
  const settingKey = RULE_TYPE_TO_SETTING_KEY[ruleType];
  const rule: SyncRule = {
    pattern: scope.pattern,
    caseSensitive: !!scope.caseSensitive,
  };

  const before = plugin.settings[settingKey] || "";
  const existing = parseRules(before);
  if (isLogRuleDuplicate(existing, ruleType, rule)) {
    return {
      status: "duplicate",
      settingKey,
      rule,
      resolvedFailures: 0,
    };
  }

  const nextSerialized = stringifyRules([...existing, rule]);
  plugin.settings[settingKey] = nextSerialized;

  try {
    if (typeof plugin.saveAndReloadServices === "function") {
      await plugin.saveAndReloadServices(settingKey);
    } else if (typeof plugin.saveSettings === "function") {
      await plugin.saveSettings();
    }
  } catch (err) {
    if (plugin.settings[settingKey] === nextSerialized) {
      plugin.settings[settingKey] = before;
    }
    throw err;
  }

  plugin.settingTab?.refresh?.();
  plugin.app?.workspace?.trigger?.("fns:settings-change");

  let resolvedFailures = 0;
  if (ruleType === "exclude" || ruleType === "extension") {
    const logManager = SyncLogManager.getInstance();
    if (typeof logManager.resolveFailuresMatching === "function") {
      resolvedFailures = logManager.resolveFailuresMatching((path) => {
        if (ruleType === "extension") {
          return doesPathMatchExtensionRule(path, rule.pattern);
        }
        return isPathMatch(path, rule.pattern, rule.caseSensitive);
      }, plugin.settings.vault);
    }
  }

  return {
    status: "added",
    settingKey,
    rule,
    resolvedFailures,
  };
}
