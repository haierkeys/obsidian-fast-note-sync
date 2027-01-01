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
  StreamingFileHash,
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

export { readVaultNoteText, UnreadableNonEmptyFileError, readConflictSide } from "./note_reader";
