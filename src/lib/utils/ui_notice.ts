import { Notice, normalizePath, Platform } from "obsidian";
import { $ } from "../../i18n/lang";
import type FastSync from "../../main";
import { SyncLogManager } from "../sync/sync_log_manager";

/*
 * Sync notices, error dialogs, case-conflict alerts, and per-session failure notification deduplication.
 * 同步通知、错误提示、大小写冲突告警与会话级失败通知去重工具。
 */

/**
 * Displays an error message notification using `showSyncNotice`.
 * 使用 `showSyncNotice` 显示错误消息通知。
 *
 * @param message Error message text to display / 要显示的错误消息文本
 * @example
 * ```ts
 * showErrorDialog("Sync failed")
 * ```
 */
export const showErrorDialog = function (message: string): void {
  showSyncNotice(message)
}

/**
 * Handle for updating or dismissing an active sync notification.
 * 用于更新或关闭当前同步通知的句柄接口。
 */
export interface SyncNotice {
  setMessage(message: string): void
  hide(): void
}

/**
 * Enables left/right horizontal swipe-to-dismiss on a mobile toast element while preserving click and vertical scroll.
 * 为移动端 toast 启用左右滑动消除手势，同时保留点击关闭与纵向滚动。
 */
export function enableToastSwipe(toast: HTMLElement, remove: () => void): void {
  let drag: { id: number; x: number; y: number; horizontal: boolean } | undefined;
  let suppressClick = false;
  const reset = () => {
    drag = undefined;
    toast.classList.remove("is-swiping");
    toast.setCssProps({ "--fns-swipe-x": "0px" });
  };
  toast.addEventListener("pointerdown", (event) => {
    if (event.pointerType === "mouse") return;
    if (!event.isPrimary) {
      suppressClick = true;
      reset();
      return;
    }
    suppressClick = false;
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY, horizontal: false };
  });
  toast.addEventListener("pointermove", (event) => {
    if (!drag || drag.id !== event.pointerId) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    if (!drag.horizontal) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) < 8) return;
      suppressClick = true;
      if (Math.abs(dx) < Math.abs(dy) * 1.4) {
        reset();
        return;
      }
      drag.horizontal = true;
      toast.classList.add("is-swiping");
    }
    event.stopPropagation();
    toast.setCssProps({ "--fns-swipe-x": `${dx}px` });
  });
  toast.addEventListener("pointercancel", reset);
  toast.addEventListener("pointerup", (event) => {
    if (!drag || drag.id !== event.pointerId) return;
    const dx = event.clientX - drag.x;
    const threshold = Math.max(32, Math.min(72, toast.offsetWidth * 0.25));
    if (!drag.horizontal || Math.abs(dx) < threshold) {
      reset();
      return;
    }
    event.stopPropagation();
    drag = undefined;
    toast.classList.remove("is-swiping");
    toast.classList.add("is-swiped");
    toast.setCssProps({ "--fns-swipe-x": dx < 0 ? "-100vw" : "100vw" });
    window.setTimeout(remove, 160);
  });
  toast.addEventListener("click", (event) => {
    if (suppressClick && event.detail) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }, true);
}

/**
 * Shows a sync status notification (desktop: standard `Notice`, mobile: compact floating toast).
 * 显示同步状态通知（桌面端用标准 `Notice`，移动端用右上角小型 toast）。
 *
 * @param message Notification text / 通知文本内容
 * @param duration Display duration in milliseconds (default 2500) / 显示时长（毫秒，默认 2500）
 * @returns Handle to update or hide the notice / 用于更新或隐藏通知的句柄
 * @example
 * ```ts
 * const notice = showSyncNotice("Syncing...", 0)
 * notice.setMessage("Done")
 * notice.hide()
 * ```
 */
export function showSyncNotice(message: string, duration: number = 2500): SyncNotice {
  if (!Platform.isMobile) {
    const notice = new Notice(message, duration)
    return {
      setMessage: (msg: string) => notice.setMessage(msg),
      hide: () => notice.hide(),
    }
  }
  // Remove existing toast to avoid stacking.
  // 移除已有 toast 避免堆叠。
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

  const dismissImmediately = () => {
    if (hideTimeout !== null) window.clearTimeout(hideTimeout)
    toast.remove()
  }

  enableToastSwipe(toast, dismissImmediately)
  toast.setAttribute("role", "button")
  toast.tabIndex = 0
  toast.addEventListener("click", dismissImmediately)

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
 * Checks if an error is a case-sensitivity conflict; if so, finds the actual local path and notifies the user.
 * 检查错误是否为大小写冲突错误；如果是，则获取本地实际路径并高亮弹窗提示用户。
 *
 * @param error The caught error / 捕获到的错误
 * @param relativePath Expected file or folder path to write / 期望写入的文件/文件夹路径
 * @param plugin FastSync plugin instance / 插件实例
 * @param typeSync Sync operation type for logging / 同步的类型（用于日志记录）
 * @returns True if a case conflict was detected and notified; otherwise false / 如果是大小写冲突且已提示用户则返回 true，否则返回 false
 * @example
 * ```ts
 * const handled = checkAndNotifyCaseConflict(err, "Notes/Readme.md", plugin, "NoteModify")
 * ```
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
      // Keep the conflict notice visible for 15 seconds.
      // 提示持续 15 秒。
      showSyncNotice(noticeMsg, 15000);
      SyncLogManager.getInstance().addLog('receive', typeSync, $('ui.status.case_conflict.log', { actualPath: matchedFile.path }), 'error', relativePath);
      return true;
    }
  }
  return false;
}

// Notify each failed path once per plugin session; retries still record every error in the sync log.
// 同一插件会话中每条失败路径只通知一次；重试仍逐次保留同步错误日志。
const notifiedSyncFailures = new WeakMap<FastSync, Set<string>>();

/**
 * Shows a sync failure notice once per path within the current plugin session (with the original remote path and error message).
 * 在同一插件会话内按路径去重弹出同步失败通知（显示原始远端路径与实际错误信息）。
 *
 * @param plugin FastSync plugin instance / 插件实例
 * @param path Original remote path / 原始远端路径
 * @param error Caught error or error message / 捕获到的错误或错误消息
 * @example
 * ```ts
 * notifySyncFailureOnce(plugin, "Notes/Broken.md", new Error("Permission denied"))
 * ```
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
