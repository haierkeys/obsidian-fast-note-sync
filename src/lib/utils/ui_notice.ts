import { Notice, normalizePath, Platform } from "obsidian";
import { $ } from "../../i18n/lang";
import type FastSync from "../../main";
import { SyncLogManager } from "../sync/sync_log_manager";

/**
 * Sync notices, error dialogs, case-conflict alerts, and per-session failure notification deduplication.
 * 同步通知、错误提示、大小写冲突告警与会话级失败通知去重工具。
 */

/**
 * 显示错误消息通知
 */
export const showErrorDialog = function (message: string): void {
  showSyncNotice(message)
}

/**
 * 通知接口定义
 */
export interface SyncNotice {
  setMessage(message: string): void
  hide(): void
}

/**
 * 显示同步状态通知（桌面端用标准 Notice，移动端用右上角小型 toast）
 * Show sync status notification (desktop: standard Notice, mobile: compact floating toast)
 */
export function showSyncNotice(message: string, duration: number = 2500): SyncNotice {
  if (!Platform.isMobile) {
    const notice = new Notice(message, duration)
    return {
      setMessage: (msg: string) => notice.setMessage(msg),
      hide: () => notice.hide(),
    }
  }
  // 移除已有 toast 避免堆叠 / Remove existing toast to avoid stacking
  const existing = activeDocument.querySelector(".fns-mobile-toast")
  if (existing) existing.remove()

  const toast = activeDocument.body.createDiv()
  toast.className = "fns-mobile-toast"
  toast.textContent = message

  let hideTimeout: number | null = null;

  const startHide = () => {
    if (toast.parentElement) {
      toast.classList.add("fns-mobile-toast-hiding")
      toast.addEventListener("animationend", () => toast.remove(), { once: true })
    }
  }

  if (duration > 0) {
    hideTimeout = window.setTimeout(startHide, duration)
  }

  return {
    setMessage: (msg: string) => {
      toast.textContent = msg
    },
    hide: () => {
      if (hideTimeout) window.clearTimeout(hideTimeout)
      startHide()
    },
  }
}

/**
 * 检查错误是否为大小写冲突错误，如果是，则获取本地实际路径并高亮弹窗提示用户
 * Check if the error is a case-sensitivity conflict; if so, find the actual local path and prompt the user.
 *
 * @param error 捕获到的错误 / The caught error
 * @param relativePath 期望写入的文件/文件夹路径 / The expected file or folder path to write
 * @param plugin 插件实例 / The plugin instance
 * @param typeSync 同步的类型（如：'NoteModify' | 'FileDownload' | 'ConfigModify' | 'ConfigMtime'） / The sync type for logging
 * @returns boolean 如果是大小写冲突且已提示用户，返回 true；否则返回 false / Returns true if a case conflict was detected and notified; otherwise false.
 */
export const checkAndNotifyCaseConflict = function (
  error: unknown,
  relativePath: string,
  plugin: FastSync,
  typeSync: 'NoteModify' | 'NoteMtime' | 'NoteRename' | 'FileDownload' | 'FileMtime' | 'FileRename' | 'FolderModify' | 'FolderRename' | 'ConfigModify' | 'ConfigMtime'
): boolean {
  const errorMessage = error instanceof Error ? error.message : String(error);
  
  if (errorMessage.toLowerCase().includes("already exists")) {
    const normalizedPath = normalizePath(relativePath);
    const lowerPath = normalizedPath.toLowerCase();
    const files = plugin.app.vault.getAllLoadedFiles();
    const matchedFile = files.find(f => f.path.toLowerCase() === lowerPath);

    if (matchedFile && matchedFile.path !== normalizedPath) {
      const typeLabel = typeSync.startsWith('File') ? $('ui.log.category_attachment') : typeSync.startsWith('Config') ? $('ui.log.category_config') : typeSync.startsWith('Folder') ? $('ui.log.category_folder') : $('ui.log.category_note');
      const noticeMsg = $('ui.status.case_conflict.title', { type: typeLabel, expectedPath: normalizedPath, actualPath: matchedFile.path });
      showSyncNotice(noticeMsg, 15000); // 提示持续 15 秒 / Duration of 15 seconds
      SyncLogManager.getInstance().addLog('receive', typeSync, $('ui.status.case_conflict.log', { actualPath: matchedFile.path }), 'error', relativePath);
      return true;
    }
  }
  return false;
}

// 同一插件会话中每条失败路径只通知一次；重试仍逐次保留同步错误日志。
// Notify each failed path once per plugin session; retries still record every error in the sync log.
const notifiedSyncFailures = new WeakMap<FastSync, Set<string>>();

/**
 * 在同一插件会话内按路径去重弹出同步失败通知（显示原始远端路径与实际错误信息）
 * Show a sync failure notice once per path within the current plugin session (with the original remote path and error message).
 *
 * @param plugin 插件实例 / The plugin instance
 * @param path 原始远端路径 / The original remote path
 * @param error 捕获到的错误或错误消息 / The caught error or error message
 */
export const notifySyncFailureOnce = function (plugin: FastSync, path: string, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  let notifiedPaths = notifiedSyncFailures.get(plugin);
  if (!notifiedPaths) {
    notifiedPaths = new Set();
    notifiedSyncFailures.set(plugin, notifiedPaths);
  }
  if (!notifiedPaths.has(path)) {
    notifiedPaths.add(path);
    showSyncNotice(`${$('ui.status.failed')}: ${path}\n${message}`, 15000);
  }
}
