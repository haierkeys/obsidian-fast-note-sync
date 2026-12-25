import { normalizePath } from "obsidian";
import { HttpApiService } from "../../api/http_api_service";
import { dump } from "../../utils/helpers";
import { SyncLogManager } from "../sync_log_manager";
import type FastSync from "../../../main";

/**
 * Timeout (ms) for canonical path lookup before a variant delete.
 * 编码变体删除前的服务端规范路径查询超时时间（毫秒）。
 */
export const VARIANT_DELETE_LOOKUP_TIMEOUT_MS = 5000;

/**
 * Notes (.md) travel on the note channel, so inbound attachment messages must skip them as well;
 * otherwise a server attachment record sharing a note path would delete, overwrite, or rename the note on all devices.
 * Returns true when the message was skipped and its page has been accounted for.
 * 笔记 (.md) 走笔记通道，发送端的附件处理已跳过 .md；接收端的附件消息同样须跳过 .md，
 * 否则服务端一条与笔记同路径的附件记录（删除、改名、更新、mtime）会在所有设备上删除、覆盖或改名该笔记。
 * 返回 true 表示消息已跳过且已完成该页归账。
 * @param plugin Plugin instance / 插件实例
 * @param action Attachment action name for logging / 用于日志记录的附件操作名
 * @param paths Paths carried by the attachment message / 附件消息包含的路径列表
 * @param pageIndex Optional sync page index to account for / 可选的待归账同步页索引
 * @returns True if a note path was detected and skipped / 如果检测到笔记路径并已跳过则返回 true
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
 * When a remote delete path is not in canonical NFC form, check whether the server still holds
 * the canonical record; if so, keep the local file.
 * 服务端可能同时存有同一文件名的 NFC 与 NFD 两条记录。本地路径统一是 NFC，
 * 删除其中 NFD 那条时先查服务端是否还有规范路径记录：若仍存在则保留本地文件。
 * @param plugin Plugin instance / 插件实例
 * @param rawPath Raw path received from the server / 服务端下发的原始路径
 * @param normalizedPath Normalized NFC local path / 规范化后的本地 NFC 路径
 * @returns True if the local file should be kept / 如果应保留本地文件则返回 true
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
    // getFileInfo cannot answer this: the server returns the same record for a deleted file, without any
    // deletion flag. The list endpoint leaves deleted records out.
    // 不能用 getFileInfo：服务端对已删除的文件也会返回同样的记录，且不带删除标志；列表接口会排除已删除的记录
    const files = await new HttpApiService(plugin).getFileList(1, 50, false, normalizedPath, controller?.signal);
    if (!files?.list?.some(file => file.path === normalizedPath)) return false;
    SyncLogManager.getInstance().addLog(
      "receive",
      "FileDeleteVariantSkipped",
      "Remote delete was for a differently encoded duplicate (NFD/NFC); the canonical file still exists on the server, so the local file is kept",
      "success",
      normalizedPath,
    );
    return true;
  } catch (e) {
    // If the lookup fails, delete as before; otherwise files deleted elsewhere would be re-uploaded
    // 查不到（记录不存在或请求失败）就按原来的方式删除，否则别处删掉的文件会被重新上传
    dump(`Canonical record not found before variant delete, deleting as before: ${normalizedPath}`, e);
    return false;
  } finally {
    if (timeoutId !== undefined) window.clearTimeout(timeoutId);
  }
}
