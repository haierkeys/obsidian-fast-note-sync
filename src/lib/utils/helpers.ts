/**
 * Unified facade re-exporting all utility helpers and obsidian bypass helpers.
 * 统一门面文件，重导出所有工具子模块与 obsidian 旁路辅助函数以保持外部引用零变更。
 */
export { nativeFetch, vaultDelete, adapterRemove, dump, dumpError, setLogEnabled, logLevel } from "../helpers_obsidian_bypass";

export {
  isExternalDocumentPath,
  getPluginDir,
  getFileName,
  getDirName,
  getDirNameOrEmpty,
  sanitizeFileName,
  sanitizePath,
  isPathMatch,
  parseRules,
  stringifyRules,
  isPathExcluded,
  isFolderSyncPathExcluded,
  isInWhitelist,
  configIsPathExcluded,
  getConfigSyncCustomDirs,
  isPathInConfigSyncDirs,
  configAddPathExcluded,
} from "./path_rules";
export type { SyncRule } from "./path_rules";

export {
  hashContent,
  hashContentAsync,
  hashArrayBuffer,
  hashFileAsync,
  MAX_IN_MEMORY_FILE_SYNC_BYTES,
  isLargeBinarySyncRisk,
  describeBinarySyncLimit,
  logMemorySnapshot,
} from "./hash_utils";

export {
  LocalStateFileMirror,
  waitForFolderEmpty,
} from "./local_state_mirror";

export {
  saveApiUrl,
  loadApiUrl,
  saveVault,
  loadVault,
  saveAutoRedirect,
  loadAutoRedirect,
  saveWsPreProbe,
  loadWsPreProbe,
  obfuscateToken,
  deobfuscateToken,
  matchDomainWildcard,
  isAllowedRedirect,
  saveApiToken,
  loadApiToken,
} from "./credential_storage";

export {
  showErrorDialog,
  showSyncNotice,
  checkAndNotifyCaseConflict,
  notifySyncFailureOnce,
} from "./ui_notice";
export type { SyncNotice } from "./ui_notice";

export {
  getSafeCtime,
  sleep,
  yieldToMain,
  debounce,
  isWsUrl,
  addRandomParam,
  generateUUID,
  formatFileSize,
  isVersionNew,
  safeStringify,
} from "./common_utils";

/**
 * 跨平台通用非法文件名字符（Linux ∩ macOS ∩ Windows ∩ Android ∩ iOS 合法字符交集）
 * Cross-platform portable invalid filename characters (strict intersection of OS-legal names)
 */
export const PORTABLE_INVALID_FILENAME_CHARS = '\\/:*?"<>|';
const WINDOWS_RESERVED_BASENAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

function isControlCharCode(code: number): boolean {
  return code >= 0x00 && code <= 0x1f;
}

function stripControlChars(name: string): string {
  let out = "";
  for (let i = 0; i < name.length; i++) {
    if (!isControlCharCode(name.charCodeAt(i))) {
      out += name[i];
    }
  }
  return out;
}

/**
 * 查找文件名中的跨平台非法字符（去重）
 * Find portable forbidden characters in a file name (deduplicated)
 */
export const findPortableInvalidFileNameChars = function (name: string): string[] {
  const found: string[] = [];
  for (let i = 0; i < name.length; i++) {
    const ch = name[i];
    if (PORTABLE_INVALID_FILENAME_CHARS.includes(ch) || isControlCharCode(name.charCodeAt(i))) {
      found.push(ch);
    }
  }
  return Array.from(new Set(found));
};

/**
 * 校验文件名是否符合跨平台可用规则（含各操作系统禁止符号交集、控制字符、尾部点/空格与 Windows 保留设备名）
 * Validate a file name against portable naming rules across all major operating systems
 */
export const isPortableFileNameValid = function (name: string): boolean {
  if (!name || name === "." || name === "..") return false;
  if (findPortableInvalidFileNameChars(name).length > 0) return false;
  if (/[. ]$/.test(name)) return false;
  if (WINDOWS_RESERVED_BASENAME_RE.test(name)) return false;
  return true;
};

/**
 * 去除文件名中的跨平台非法字符、控制字符、尾部点/空格，并规避 Windows 保留设备名
 * Remove portable forbidden characters, control chars, trailing dot/space, and reserved device names
 */
export const sanitizePortableFileName = function (name: string): string {
  const cleaned = stripControlChars(name)
    .replace(/[\\/:*?"<>|]/g, "")
    .replace(/[. ]+$/, "");
  if (WINDOWS_RESERVED_BASENAME_RE.test(cleaned)) {
    return "_" + cleaned;
  }
  return cleaned;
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
export const isPathOrSubPathMatch = function (path: string, target: string, caseSensitive: boolean = false): boolean {
  const normalizedPath = path.replace(/\\/g, "/").replace(/\/+$/, "")
  const normalizedTarget = target.replace(/\\/g, "/").replace(/\/+$/, "")
  if (!normalizedTarget) return false

  const p1 = caseSensitive ? normalizedPath : normalizedPath.toLowerCase()
  const p2 = caseSensitive ? normalizedTarget : normalizedTarget.toLowerCase()

  return p1 === p2 || p1.startsWith(p2 + "/")
}

export { readVaultNoteText, UnreadableNonEmptyFileError, readConflictSide } from "./note_reader";
