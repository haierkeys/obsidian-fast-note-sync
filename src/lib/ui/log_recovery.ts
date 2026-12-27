import type FastSync from "../../main";
import type { SyncLog } from "../sync/sync_log_manager";

function isExternalDocumentPath(path: string): boolean {
  const trimmed = path.trim();
  if (!trimmed || trimmed.includes("\0")) return true;
  const normalized = trimmed.replace(/\\/g, "/");
  if (/^file:/i.test(normalized)) return true;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(normalized)) return true;
  if (/^[a-zA-Z]:/.test(normalized)) return true;
  if (normalized.startsWith("/")) return true;
  if (normalized.split("/").some((part) => part === "..")) return true;
  return false;
}

// Business error codes are independent of HTTP status codes. A log row is never
// authority to overwrite, delete, rename or upload a file.
export function recoveryFor(log: SyncLog, plugin: FastSync) {
  if (log.status !== "error" || log.resolvedAt) return;
  const { action, path, code } = log;
  if (action === "Authorization" || action === "VersionGateBlocked" ||
    (code !== undefined && code >= 306 && code <= 316)) return "settings";
  if (path && isExternalDocumentPath(path)) return;
  if (path && plugin.syncState.conflictedPaths.has(path)) return "conflict";
  if (action === "ConnectionClosed" || !plugin.websocket.isAuth || !plugin.websocket.isRegister) return "probe";
  if (code === 455) return "recycle";
  if (!path) return;
  if (log.category === "config" ? !plugin.settings.configSyncEnabled : !plugin.settings.syncEnabled) return "settings";
  return "sync";
}
