import { $ } from "../../i18n/lang";
import type { SyncLog } from "../sync/sync_log_manager";

export function oneWayLabel(direction: "push" | "pull", incremental: boolean) {
  if (direction === "pull") return $(incremental ? "ui.tools.deltaPull" : "ui.tools.fullPull");
  return $(incremental ? "ui.tools.deltaPush" : "ui.tools.fullPush");
}

export function eventIcon(log: Pick<SyncLog, "action" | "status" | "type" | "category">) {
  const action = log.action;
  if (/Conflict/.test(action)) return "git-merge";
  if (log.status === "warning") return "alert-triangle";
  if (log.status === "error") return "circle-alert";
  if (log.status === "cancelled") return "circle-x";
  if (log.category === "summary" || /SyncEnd/.test(action)) return "circle-check";
  if (/VaultScanning/.test(action)) return "scan-search";
  if (/Skipped/.test(action)) return "skip-forward";
  if (/Delete|Clear/.test(action)) return "trash-2";
  if (/Rename/.test(action)) return "text-cursor-input";
  if (/Mtime/.test(action)) return "clock";
  if (/UploadCheck/.test(action)) return "file-search";
  if (/Upload|NeedPush|RePush/.test(action)) return "cloud-upload";
  if (/Download/.test(action)) return "cloud-download";
  if (/Folder(Sync)?Modify/.test(action)) return "folder-plus";
  if (/Modify|Update/.test(action)) return "square-pen";
  if (/Refresh/.test(action)) return "refresh-cw";
  if (/Sync_/.test(action)) return "files";
  if (/Ack$/.test(action)) return "check-check";
  return log.type === "send" ? "send" : log.type === "receive" ? "inbox" : "info";
}
