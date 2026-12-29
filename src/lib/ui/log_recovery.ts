import type FastSync from "../../main";
import type { SyncLog } from "../sync/sync_log_manager";

// The reviewed mirror commands are optional. Never turn a file action into a vault action.
type Direction = "pull" | "push";
export type RecoveryPlugin = FastSync & {
  openMirrorReview?: (direction: Direction, path?: string) => void;
  canMirrorFile?: (direction: Direction, path: string) => boolean;
  reviewLocalAttachmentDeletion?: (path: string, onSuccess: () => void) => void;
};
export type Solution = "settings" | "probe" | "conflict" | "recycle" | "history" | "inspect" |
  "sync" | "full" | "deep" | "pullFile" | "pushFile" | "pullVault" | "pushVault" | "retryDelete";

function unsafePath(path: string): boolean {
  return path.trim() !== path || /[\0\\]/.test(path) || /^[a-z][a-z\d+.-]*:/i.test(path) ||
    path.split("/").some(part => !part || part === "." || part === "..");
}

export function localDeleteFailure(log: SyncLog) {
  return log.localDelete === true && log.status === "error" && log.code === undefined &&
    log.type === "receive" && log.action === "FileDelete" && log.category === "attachment" &&
    !!log.path && !/\.md$/i.test(log.path);
}

export function failedRound(log: SyncLog) {
  return !log.path && /^(SyncSummary|SyncFailed|SyncTimeout|MirrorFailed|(?:Note|File|Setting|Folder)Sync(?:_|Page|$))/.test(log.action);
}

export function recoveryChoices(log: SyncLog, plugin: RecoveryPlugin): Solution[] {
  if (log.resolvedAt || (log.status !== "error" && log.status !== "warning") || log.failureIds?.length) return [];
  const { action, path, code } = log;
  if ((path && unsafePath(path)) || /(?:PathAliasBlocked|NotePathSkipped|Skipped)$/.test(action) ||
      ["ScanExcluded", "RateLimited", "NoteEmptyProbe"].includes(action)) return [];
  if (action === "Authorization" || action === "VersionGateBlocked" || code === 420 ||
    (code !== undefined && code >= 306 && code <= 316)) return ["settings"];
  const note = log.category === "note" && !!path && /\.md$/i.test(path);
  const file = log.category === "attachment" && !!path && !/\.md$/i.test(path);
  if (path && plugin.syncState.conflictedPaths.has(path)) return note ? ["conflict", "history"] : ["conflict"];
  const round = failedRound(log);
  if (action === "ConnectionClosed" || !plugin.websocket.isAuth || !plugin.websocket.isRegister ||
      !plugin.websocket.isConnected()) return ["probe", "settings"];
  if (!path && !round) return [];
  const settings = plugin.settings;
  if (round ? !settings.syncEnabled && !settings.configSyncEnabled :
    log.category === "config" ? !settings.configSyncEnabled : !settings.syncEnabled) return ["settings"];

  const options: Solution[] = [];
  const mirror = settings.manualSyncEnabled && settings.syncEnabled && !plugin.isSyncing &&
    !plugin.syncState.activeSyncContext && typeof plugin.openMirrorReview === "function";
  if (round) {
    options.push("probe", "sync", "full", "deep");
    if (mirror) {
      options.push("pullVault");
      if (!settings.readonlySyncEnabled) options.push("pushVault");
    }
    return [...options, "settings"];
  }

  const deleting = /Delete/.test(action) || code === 455 || code === 430;
  const scoped = mirror && path && (note || file) && !/Rename/.test(action);
  const pull = scoped && plugin.canMirrorFile?.("pull", path);
  if (localDeleteFailure(log) && pull && typeof plugin.reviewLocalAttachmentDeletion === "function" &&
      plugin.app.vault.getFileByPath(path)?.path === path) options.push("retryDelete");
  if (deleting && (note || file)) options.push("recycle");
  if (note) options.push("history");
  if (file) options.push("inspect");
  if (scoped && !deleting) {
    if (pull) options.push("pullFile");
    if (!settings.readonlySyncEnabled && plugin.canMirrorFile?.("push", path)) options.push("pushFile");
  }
  return [...options, "sync"];
}
