import { Notice, normalizePath, Platform, setIcon } from "obsidian";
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
  showSyncNotice(message, 2500, { tone: "error" })
}

/**
 * Handle for updating or dismissing an active sync notification.
 * 用于更新或关闭当前同步通知的句柄接口。
 */
export interface SyncNotice {
  setMessage(message: string): void
  hide(): void
}

export type NoticeTone = "info" | "success" | "error" | "warning"

const NOTICE_TONE_ICONS: Record<NoticeTone, string> = {
  info: "info",
  success: "circle-check",
  error: "circle-x",
  warning: "alert-triangle",
}

export interface SyncNoticeOptions {
  /** Semantic tone: controls the default icon and color. // 语义类型：决定默认图标与颜色 */
  tone?: NoticeTone
  /** Leading icon name; pass null to hide. Defaults to the tone icon when tone is set, or no icon when untoned. // 左侧图标名；传 null 可隐藏，指定语义类型时默认取对应图标，未指定则不显示图标 */
  icon?: string | null
}

function createNoticeContent(message: string | DocumentFragment, icon: string | null, tone?: NoticeTone): { root: HTMLElement; text: HTMLElement } {
  const root = activeDocument.createElement("div")
  root.className = tone ? `fns-notice-content is-${tone}` : "fns-notice-content"
  if (icon) {
    const iconEl = root.createSpan({ cls: "fns-notice-icon", attr: { "aria-hidden": "true" } })
    setIcon(iconEl, icon)
  }
  const text = root.createSpan({ cls: "fns-notice-text" })
  if (typeof message === "string") text.textContent = message
  else text.appendChild(message)
  return { root, text }
}

/**
 * 显示同步状态通知（桌面端用标准 Notice，移动端用右上角小型 toast）
 * Show sync status notification (desktop: standard Notice, mobile: compact floating toast)
 */
export function showSyncNotice(
  message: string | DocumentFragment,
  duration: number = 2500,
  options?: SyncNoticeOptions
): SyncNotice {
  const tone = options?.tone
  const icon = options?.icon === null ? null : (options?.icon ?? (tone ? NOTICE_TONE_ICONS[tone] : null))
  if (!Platform.isMobile) {
    if (typeof activeDocument === "undefined" || !activeDocument) {
      const notice = new Notice(message, duration)
      return {
        setMessage: (msg: string) => notice.setMessage(msg),
        hide: () => notice.hide(),
      }
    }
    const { root, text } = createNoticeContent(message, icon, tone)
    const fragment = activeDocument.createDocumentFragment()
    fragment.appendChild(root)
    const notice = new Notice(fragment, duration)
    return {
      setMessage: (msg: string) => { text.textContent = msg },
      hide: () => notice.hide(),
    }
  }
  const { root, text } = createNoticeContent(message, icon, tone)
  // 移除已有 toast 避免堆叠 / Remove existing toast to avoid stacking
  const existing = activeDocument.querySelector(".fns-mobile-toast")
  if (existing) existing.remove()

  const toast = activeDocument.body.createDiv()
  toast.className = "fns-mobile-toast"
  toast.setAttribute("role", tone === "error" || tone === "warning" ? "alert" : "status")
  toast.appendChild(root)

  let hideTimeout: number | null = null
  let isHiding = false

  const startHide = () => {
    if (isHiding) return
    isHiding = true
    if (hideTimeout !== null) {
      toast.win.clearTimeout(hideTimeout)
      hideTimeout = null
    }
    if (toast.parentElement) {
      let removed = false
      const removeToast = () => {
        if (removed) return
        removed = true
        toast.win.clearTimeout(fallbackTimer)
        toast.remove()
      }
      const fallbackTimer = toast.win.setTimeout(removeToast, 400)
      toast.classList.add("fns-mobile-toast-hiding")
      toast.addEventListener("animationend", removeToast, { once: true })
    }
  }

  if (duration > 0) {
    hideTimeout = toast.win.setTimeout(startHide, duration)
  }

  return {
    setMessage: (msg: string) => {
      text.textContent = msg
    },
    hide: () => {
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
      showSyncNotice(noticeMsg, 15000, { tone: "warning" });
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
    showSyncNotice(`${$('ui.status.failed')}: ${path}\n${message}`, 15000, { tone: "error" });
  }
}
