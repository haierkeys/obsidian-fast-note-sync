import { normalizePath } from "obsidian";
import { HttpApiService } from "../../api/http_api_service";
import { dump } from "../../utils/helpers";
import { SyncLogManager } from "../sync_log_manager";
import type FastSync from "../../../main";

/** 编码变体删除前的服务端规范路径查询超时时间（毫秒） / Timeout (ms) for canonical path lookup before a variant delete */
export const VARIANT_DELETE_LOOKUP_TIMEOUT_MS = 5000;

/**
 * 笔记 (.md) 走笔记通道，发送端的附件处理已跳过 .md；接收端的附件消息同样须跳过 .md，
 * 否则服务端一条与笔记同路径的附件记录（删除、改名、更新、mtime）会在所有设备上删除、覆盖或改名该笔记。
 * 返回 true 表示消息已跳过且已完成该页归账。
 *
 * Notes (.md) travel on the note channel, so inbound attachment messages must skip them as well.
 * Returns true when the message was skipped and its page has been accounted for.
 */
export function skipNotePathAttachmentMessage(
  plugin: FastSync,
  action: string,
  paths: string[],
  pageIndex?: number,
): boolean {
  const notePath = paths.find((path) => normalizePath(path).endsWith(".md"));
  if (notePath === undefined) return false;
  dump(`Skip attachment ${action} for a note path: ${notePath}`);
  SyncLogManager.getInstance().addLog(
    "receive",
    `${action}NotePathSkipped`,
    "Attachment message for a note (.md) path ignored; notes are synced on the note channel.",
    "error",
    notePath,
  );
  plugin.recordSyncCompleted("file", pageIndex);
  return true;
}

/**
 * 服务端可能同时存有同一文件名的 NFC 与 NFD 两条记录。本地路径统一是 NFC，
 * 删除其中 NFD 那条时先查服务端是否还有规范路径记录：若仍存在则保留本地文件。
 *
 * When a remote delete path is not in canonical NFC form, check whether the server still holds
 * the canonical record; if so, keep the local file.
 */
export async function keepFileForVariantDelete(
  plugin: FastSync,
  rawPath: string,
  normalizedPath: string,
): Promise<boolean> {
  if (rawPath === normalizedPath || rawPath.normalize("NFC") === rawPath) return false;
  const controller = typeof AbortController !== "undefined" ? new AbortController() : undefined;
  const timeoutId = controller
    ? window.setTimeout(() => controller.abort(), VARIANT_DELETE_LOOKUP_TIMEOUT_MS)
    : undefined;
  try {
    const info = await new HttpApiService(plugin).getFileInfo(normalizedPath, controller?.signal);
    if (!info || !info.path || info.isRecycle) return false;
    SyncLogManager.getInstance().addLog(
      "receive",
      "FileDeleteVariantSkipped",
      "Remote delete was for a differently encoded duplicate (NFD/NFC); the canonical file still exists on the server, so the local file is kept",
      "success",
      normalizedPath,
    );
    return true;
  } catch (e) {
    // 查不到（记录不存在或请求失败）就按原来的方式删除，否则别处删掉的文件会被重新上传
    // If the lookup fails, delete as before; otherwise files deleted elsewhere would be re-uploaded
    dump(`Canonical record not found before variant delete, deleting as before: ${normalizedPath}`, e);
    return false;
  } finally {
    if (timeoutId !== undefined) window.clearTimeout(timeoutId);
  }
}
