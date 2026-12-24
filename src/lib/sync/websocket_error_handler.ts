import { normalizePath } from "obsidian";

import { receiveFileUploadSessionNotFound } from "./operator_file";
import { dump, showSyncNotice, safeStringify } from "../utils/helpers";
import { releaseEmptyNoteProbe } from "./empty_note_probe";
import { safeWriteConflictBackups, markConflictPath } from "./conflict_manager";
import { SyncLogManager } from "./sync_log_manager";
import type FastSync from "../../main";
import { $ } from "../../i18n/lang";
import type { StructuredMessageData } from "./websocket_types";

// 冲突相关错误码 / Conflict-related error code
export const ERROR_SYNC_CONFLICT = 530;

const AUTH_ERROR_REIMPORT_CODES = new Set([307, 308, 309, 310]);

const AUTH_ERROR_FALLBACK_MESSAGES: Record<number, string> = {
  307: "Authorization token is missing",
  308: "Session expired or token has been revoked",
  309: "Authorization token is invalid or incomplete",
  310: "Authorization token has expired",
  312: "Authorization token is restricted by IP",
  313: "Authorization token is restricted by user agent",
  314: "Authorization token is restricted by client",
  315: "Authorization token scope is restricted",
};

function normalizeNoticeValue(value: unknown): string {
  if (value == null) return "";
  if (Array.isArray(value)) {
    return value
      .map(item => normalizeNoticeValue(item))
      .filter(Boolean)
      .join(", ");
  }

  const text = safeStringify(value).trim();
  return text === "undefined" ? "" : text;
}

/**
 * Formats an authorization error response for user-facing notices.
 * 将鉴权错误响应格式化为面向用户的提示文本。
 */
export function formatAuthorizationError(data: StructuredMessageData): string {
  const message = normalizeNoticeValue(data.message) || AUTH_ERROR_FALLBACK_MESSAGES[data.code] || "Authorization failed";
  const details = normalizeNoticeValue(data.details);
  const detailsText = details ? " Details=" + details : "";
  const authFailureText = (message + " " + details).toLowerCase();
  const needsReimportHint = AUTH_ERROR_REIMPORT_CODES.has(data.code) ||
    authFailureText.includes("rotated") ||
    authFailureText.includes("revoked") ||
    authFailureText.includes("no longer exists") ||
    authFailureText.includes("missing");
  const hint = needsReimportHint ? " Hint=Please re-import the API configuration from the management console." : "";

  return "Service Authorization Error: Code=" + data.code + " Msg=" + message + detailsText + hint;
}

/**
 * Handles a manual-merge / sync conflict error response (code 530).
 * 处理同步冲突错误响应（错误码 530），并在 manualMerge 策略下备份冲突文件与标记冲突路径。
 */
export async function handleConflictError(data: StructuredMessageData, plugin: FastSync): Promise<void> {
  const payloadData = data.data;
  let path = "";
  let serverContent = "";
  let baseContent = "";
  let serverHash = "";

  if (payloadData && typeof payloadData === "object") {
    const rawPath = payloadData.path ?? payloadData.Path;
    if (typeof rawPath === "string") {
      path = normalizePath(rawPath);
    }
    const rawServerContent = payloadData.serverContent ?? payloadData.ServerContent;
    if (typeof rawServerContent === "string") {
      serverContent = rawServerContent;
    }
    const rawBaseContent = payloadData.baseContent ?? payloadData.BaseContent;
    if (typeof rawBaseContent === "string") {
      baseContent = rawBaseContent;
    }
    const rawServerHash = payloadData.serverHash ?? payloadData.ServerHash;
    if (typeof rawServerHash === "string") {
      serverHash = rawServerHash;
    } else if (typeof rawServerHash === "number") {
      serverHash = String(rawServerHash);
    }
  }

  dump("[ConflictDebug] handleConflictError triggered. Path:", path,
    "serverContent length:", serverContent ? serverContent.length : "undefined/null",
    "serverHash:", serverHash,
    "strategy:", plugin.settings.offlineSyncStrategy);

  if (plugin.settings.offlineSyncStrategy === "manualMerge" &&
    path !== "" && serverContent !== "" && serverHash !== "") {
    const conflictData = {
      serverContent,
      baseContent: baseContent || "",
      serverHash,
      message: $("ui.log.error_code.530") || "检测到同步冲突，需要手动处理",
    };

    SyncLogManager.getInstance().addLog(
      "error",
      "NoteManualMergeConflict",
      JSON.stringify(conflictData),
      "error",
      path,
      plugin.settings.vault
    );

    // 写入 Base 和 Remote 物理冲突文件到 conflict-notes (位于插件目录下，文件名附加路径哈希以防碰撞)
    // Write Base and Remote backup files into conflict-notes under the plugin directory (with path hash suffix)
    await safeWriteConflictBackups(
      plugin,
      path,
      { baseContent, remoteContent: serverContent },
      "Failed to create conflict-notes backup files:",
    );

    markConflictPath(plugin, path);
  } else {
    if (typeof path === "string") {
      dump("Conflict detected:", { code: data.code, Path: path, message: data.message });
      showSyncNotice($("ui.status.conflict", { path: path }), 10000);
    }
  }
}

type SyncErrorCategory = "note" | "file" | "setting" | "folder";

/**
 * Resolves which sync category owns an error response carrying a path.
 * 根据消息动作前缀与各类型待推送页索引表，判定带 path 的错误响应归属的同步类型。
 */
function resolveErrorSyncCategory(msgAction: string, path: string, plugin: FastSync): SyncErrorCategory {
  if (msgAction.startsWith("Note")) return "note";
  if (msgAction.startsWith("Setting")) return "setting";
  if (msgAction.startsWith("Folder")) return "folder";
  if (msgAction.startsWith("File")) return "file";

  if (plugin.syncState?.pendingNotePushPageIndex?.has(path)) return "note";
  if (plugin.syncState?.pendingConfigPushPageIndex?.has(path)) return "setting";
  if (plugin.syncState?.pendingFilePushPageIndex?.has(path)) return "file";

  return path.endsWith(".md") ? "note" : "file";
}

/**
 * Dispatches non-2xx WebSocket responses (empty-note probe release, 530 conflict, 463 upload session, generic errors).
 * 分发非 2xx WebSocket 错误响应（空白笔记探测释放、530 冲突、463 上传会话不存在及通用错误处理）。
 */
export function handleWebSocketErrorResponse(
  data: StructuredMessageData,
  plugin: FastSync,
  msgAction: string = "",
): void {
  // #205：空白笔记探测收到普通错误回复（如 NoteRePush 被拒）：放弃在途登记，下一次扫描可重新查询
  // #205: an empty-note probe got a plain error reply (e.g. NoteRePush rejected): release the
  // in-flight registration so the next scan can probe again
  const errorPath = typeof data.data?.path === "string" ? data.data.path : undefined;
  if (errorPath) releaseEmptyNoteProbe(plugin, errorPath);

  // 处理冲突相关错误码 / Handle conflict error code
  if (data.code === ERROR_SYNC_CONFLICT) {
    void handleConflictError(data, plugin);
    const payloadData = data.data;
    let path: unknown = null;
    if (payloadData && typeof payloadData === "object") {
      path = payloadData.path ?? payloadData.Path;
    }
    if (typeof path === "string") {
      plugin.concurrencyLimiter.releaseSlot(path);
      const pageIndex = plugin.syncState.pendingNotePushPageIndex.get(path);
      plugin.syncState.pendingNotePushPageIndex.delete(path);
      plugin.recordSyncCompleted("note", pageIndex);
    }
  } else if (data.code === 463 && typeof data.data?.sessionID === "string") {
    receiveFileUploadSessionNotFound(data.data.sessionID, plugin);
  } else {
    const errorMsg = data.message || "";
    const errorDetails = data.details ? " Details=" + data.details : "";
    showSyncNotice("Service Error: Code=" + data.code + " Message=" + errorMsg + errorDetails);

    // 如果错误数据里含有 sessionID 或 path，也进行释放和清理，防止同步卡死
    // If error payload contains sessionID or path, release slot and increment completed to prevent deadlock
    if (data.data && typeof data.data.sessionID === "string") {
      receiveFileUploadSessionNotFound(data.data.sessionID, plugin);
    } else if (data.data && typeof data.data.path === "string") {
      const path = data.data.path;
      plugin.concurrencyLimiter.releaseSlot(path);
      // 按真实同步类型消费所属下载页索引并归账，避免笔记/配置报错误记到 file 导致原分页永久卡死
      // Consume owning download page index for the actual sync category to avoid stalling note/config pages
      const category = resolveErrorSyncCategory(msgAction, path, plugin);
      const pageMap =
        category === "note"
          ? plugin.syncState?.pendingNotePushPageIndex
          : category === "setting"
            ? plugin.syncState?.pendingConfigPushPageIndex
            : category === "file"
              ? plugin.syncState?.pendingFilePushPageIndex
              : undefined;
      const pushPageIndex = pageMap?.get(path);
      pageMap?.delete(path);
      plugin.recordSyncCompleted(category, pushPageIndex);
    }
  }
}
