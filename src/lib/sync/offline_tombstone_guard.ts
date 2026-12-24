import { ConfirmModal } from "../../views/confirm-modal";
import { $ } from "../../i18n/lang";
import type FastSync from "../../main";

/**
 * Offline tombstone-retention guard threshold (90 days, matching the server default).
 * 离线超墓碑期保护阈值（90 天，与服务端 soft-delete-retention-time 默认值对齐）。
 */
export const OFFLINE_TOMBSTONE_GUARD_MS = 90 * 24 * 60 * 60 * 1000;

/**
 * Check whether the offline tombstone-retention guard should prompt the user.
 * 判断是否触发离线超墓碑期保护。
 * @param plugin FastSync plugin instance / FastSync 插件实例
 * @returns True if the guard threshold has been exceeded / 超过离线保护阈值时返回 true
 */
export function isOfflineTombstoneGuardDue(plugin: FastSync): boolean {
  const lastSuccess = Number(plugin.localStorageManager.getMetadata("lastSyncSuccessTime"));
  // Never synced successfully before (first use): do not trigger.
  // 从无成功同步记录（首次使用）不触发。
  if (!lastSuccess) return false;
  return Date.now() - lastSuccess > OFFLINE_TOMBSTONE_GUARD_MS;
}

/**
 * Prompt the user to confirm uploading local files after a long offline period.
 * 弹窗向用户确认是否继续上传可能已过墓碑期的本地文件。
 * @param plugin FastSync plugin instance / FastSync 插件实例
 * @param uploadCount Number of pending local files to upload / 待上传的本地文件数量
 * @returns Promise resolving to true if confirmed / 用户确认继续上传时解析为 true
 */
export function confirmOfflineTombstoneUpload(plugin: FastSync, uploadCount: number): Promise<boolean> {
  return new Promise((resolve) => {
    new ConfirmModal(
      plugin.app,
      $("ui.offline_guard.title"),
      $("ui.offline_guard.message", { count: String(uploadCount) }),
      () => resolve(true),
      $("ui.offline_guard.confirm"),
      $("ui.button.cancel"),
      true,
      () => resolve(false),
    ).open();
  });
}
