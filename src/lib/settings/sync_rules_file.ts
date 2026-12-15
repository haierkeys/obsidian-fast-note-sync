import { parseRules, stringifyRules, type SyncRule } from "../utils/helpers";

export const SYNC_RULES_FILE_VERSION = 2;

export const SYNC_CONTROL_BOOLEAN_KEYS = [
  "syncEnabled",
  "configSyncEnabled",
  "binarySyncLimitEnabled",
  "hashSyncLimitEnabled",
  "pdfSyncEnabled",
  "concurrencyControlEnabled",
  "offlineDeleteSyncEnabled",
  "manualSyncEnabled",
  "readonlySyncEnabled",
  "autoPauseMinimized",
  "mobileBlurPauseEnabled",
] as const;

export const SYNC_CONTROL_NUMBER_KEYS = [
  "attachmentSyncLimit",
  "noteSyncLimit",
  "hashSyncLimit",
  "maxConcurrentUploads",
  "syncUpdateDelay",
] as const;

export const SYNC_CONTROL_STRING_KEYS = [
  "offlineSyncStrategy",
] as const;

export const SYNC_CONTROL_RULE_KEYS = [
  "syncExcludeFolders",
  "configSyncOtherDirs",
  "syncExcludeExtensions",
  "syncExcludeWhitelist",
] as const;

export const SYNC_CONTROL_KEYS = [
  ...SYNC_CONTROL_BOOLEAN_KEYS,
  ...SYNC_CONTROL_NUMBER_KEYS,
  ...SYNC_CONTROL_STRING_KEYS,
  ...SYNC_CONTROL_RULE_KEYS,
] as const;

export type SyncControlKey = (typeof SYNC_CONTROL_KEYS)[number];

export interface SyncControlSettingsShape {
  syncEnabled: boolean;
  configSyncEnabled: boolean;
  binarySyncLimitEnabled: boolean;
  hashSyncLimitEnabled: boolean;
  pdfSyncEnabled: boolean;
  concurrencyControlEnabled: boolean;
  offlineDeleteSyncEnabled: boolean;
  manualSyncEnabled: boolean;
  readonlySyncEnabled: boolean;
  autoPauseMinimized: boolean;
  mobileBlurPauseEnabled: boolean;
  attachmentSyncLimit: number;
  noteSyncLimit: number;
  hashSyncLimit: number;
  maxConcurrentUploads: number;
  syncUpdateDelay: number;
  offlineSyncStrategy: string;
  syncExcludeFolders: string;
  configSyncOtherDirs: string;
  syncExcludeExtensions: string;
  syncExcludeWhitelist: string;
}

function normalizeRuleField(value: unknown): string | null {
  if (typeof value === "string") return stringifyRules(parseRules(value));
  if (Array.isArray(value)) return stringifyRules(parseRules(JSON.stringify(value)));
  return null;
}

/**
 * 解析 fns-sync-rules.json 内容，返回同步控制页字段（兼容版本 1 的仅有规则字段）
 * Parse fns-sync-rules.json content into Sync Control fields (compatible with v1 rules-only files)
 */
export function parseSyncRulesFileContent(raw: string): {
  version: number;
  fields: Partial<Record<SyncControlKey, string | number | boolean>>;
} | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  const fields: Partial<Record<SyncControlKey, string | number | boolean>> = {};

  for (const key of SYNC_CONTROL_BOOLEAN_KEYS) {
    if (typeof obj[key] === "boolean") fields[key] = obj[key];
  }
  for (const key of SYNC_CONTROL_NUMBER_KEYS) {
    const value = obj[key];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) fields[key] = value;
  }
  for (const key of SYNC_CONTROL_STRING_KEYS) {
    if (typeof obj[key] === "string") fields[key] = obj[key];
  }
  for (const key of SYNC_CONTROL_RULE_KEYS) {
    const value = normalizeRuleField(obj[key]);
    if (value !== null) fields[key] = value;
  }

  if (Object.keys(fields).length === 0) return null;
  return {
    version: typeof obj.version === "number" ? obj.version : 1,
    fields,
  };
}

/**
 * 构建完整的 fns-sync-rules.json 内容对象
 * Build the complete fns-sync-rules.json payload object
 */
export function buildSyncRulesFilePayload(
  settings: SyncControlSettingsShape,
  externalFolderRules: SyncRule[],
): Record<string, unknown> {
  return {
    version: SYNC_RULES_FILE_VERSION,
    syncEnabled: !!settings.syncEnabled,
    configSyncEnabled: !!settings.configSyncEnabled,
    binarySyncLimitEnabled: !!settings.binarySyncLimitEnabled,
    attachmentSyncLimit: Number(settings.attachmentSyncLimit) || 0,
    noteSyncLimit: Number(settings.noteSyncLimit) || 0,
    hashSyncLimitEnabled: !!settings.hashSyncLimitEnabled,
    hashSyncLimit: Number(settings.hashSyncLimit) || 0,
    pdfSyncEnabled: !!settings.pdfSyncEnabled,
    concurrencyControlEnabled: !!settings.concurrencyControlEnabled,
    maxConcurrentUploads: Number(settings.maxConcurrentUploads) || 1,
    offlineDeleteSyncEnabled: !!settings.offlineDeleteSyncEnabled,
    manualSyncEnabled: !!settings.manualSyncEnabled,
    readonlySyncEnabled: !!settings.readonlySyncEnabled,
    autoPauseMinimized: !!settings.autoPauseMinimized,
    mobileBlurPauseEnabled: !!settings.mobileBlurPauseEnabled,
    offlineSyncStrategy: String(settings.offlineSyncStrategy || ""),
    syncUpdateDelay: Number(settings.syncUpdateDelay) || 0,
    syncExcludeFolders: externalFolderRules,
    configSyncOtherDirs: parseRules(settings.configSyncOtherDirs || ""),
    syncExcludeExtensions: parseRules(settings.syncExcludeExtensions || ""),
    syncExcludeWhitelist: parseRules(settings.syncExcludeWhitelist || ""),
  };
}
