import type { LogFilterRequest, SyncLog, SyncSummaryStats } from "../sync/sync_log_manager";

export function logFilterCounts(filters: LogFilterRequest) {
    const selected = (value = 'all') => Number(value !== 'all');
    const category = selected(filters.category);
    const behavior = selected(filters.behavior);
    const type = selected(filters.type);
    const total = category + behavior + type + Number(!!filters.onlyFailed) + Number(!!filters.onlyAbnormal);
    return { category, behavior, type, total };
}

// Errors plus unresolved conflicts belong to "failures only".
// 错误与未解决的冲突都算失败；已解决冲突的后续日志为 success，不纳入。
export function isFailedLog(log: SyncLog): boolean {
    return log.status === "error" ||
        ((log.status === "cancelled" || log.status === "warning") && /Conflict/i.test(log.action));
}

// Distinguish failure (some items failed) from warning (cancelled/stalled rounds).
// 区分失败（存在失败项）与告警（取消或停滞的同步轮次）。
export function summaryStatusTone(log: SyncLog, stats: SyncSummaryStats): "failed" | "warning" | "info" {
    const stalled = stats.stalled === true;
    if (!stalled && (log.status === "error" || !!stats.failed)) return "failed";
    if (stalled || !!stats.warned || log.status === "cancelled" || log.status === "warning") return "warning";
    return "info";
}

// Manager order is newest first. Acks without session IDs refer to the
// preceding local operation, never to a remote edit or another vault.
export function logRows(logs: SyncLog[], developer: boolean): SyncLog[] {
    if (developer) return logs;
    const rows: SyncLog[] = [];
    const pending = new Map<string, number>();
    for (let i = logs.length - 1; i >= 0; --i) {
        const log = logs[i];
        // Server upload prompts are followed by SettingModify / SettingModifyAck.
        if (log.status === "success" && log.action === "SettingSyncNeedUpload") continue;
        if (log.path && (log.type === "send" || log.action === "FileUpload" || log.action.endsWith("Ack"))) {
            const action = log.action.replace(/Ack$/, "");
            const key = [log.vault, action, log.path].join("\0");
            if (log.action.endsWith("Ack")) {
                const index = pending.get(key);
                pending.delete(key);
                if (index !== undefined) {
                    const start = rows[index];
                    // Recovery checks the live error object, not its send placeholder.
                    rows[index] = log.status === "error" || log.status === "warning" ? log :
                        { ...log, id: start.id, timestamp: start.timestamp,
                        clientName: log.clientName || start.clientName };
                    continue;
                }
            } else if (log.status === "error" || log.status === "warning" || log.status === "cancelled") {
                pending.delete(key);
            } else {
                pending.set(key, rows.length);
            }
        }
        rows.push(log);
    }
    return rows.reverse();
}

export type LogGroup = SyncLog & {entries?: SyncLog[]; realtimeOnline?: boolean};

export const REALTIME_ONLINE_GROUP_ID = "fns-realtime-online";

export type FileSyncCategory = "note" | "attachment" | "config";

const NON_FILE_TRANSFER_ACTIONS = new Set([
    "ScanRetry",
    "TransferRetry",
    "IndexRecovery",
    "ScanExcluded",
    "FileDeleteVariantSkipped",
]);

export function isFileSyncLog(log: SyncLog): log is SyncLog & { path: string; category: FileSyncCategory } {
    return (
        log.status === "success" &&
        typeof log.path === "string" &&
        log.path.length > 0 &&
        (log.category === "note" || log.category === "attachment" || log.category === "config") &&
        !NON_FILE_TRANSFER_ACTIONS.has(log.action)
    );
}

/**
 * 统计日志条目中实际同步的文件数量（按路径去重，不把协议控制/扫描/分块条数当成文件数）。
 * Count distinct synced files represented by log entries rather than raw protocol/chunk blocks.
 */
export function countSyncedFiles(entries: SyncLog[]): number {
    const files = new Set<string>();
    for (const entry of entries) {
        if (isFileSyncLog(entry)) {
            files.add(entry.path);
        }
    }
    return files.size;
}

// Collapse before pagination. Keep failures and conflicts individually actionable.
export function groupAutomatic(logs: SyncLog[]): LogGroup[] {
    const result: LogGroup[] = [];
    let group: LogGroup | undefined;
    for (const log of logs) {
        if (!log.automatic || log.status !== "success" || /Conflict/.test(log.action)) {
            if (!log.automatic) group = undefined;
            result.push(log);
            continue;
        }
        if (!group || group.vault !== log.vault) {
            group = {...log, entries: []};
            result.push(group);
        }
        group.entries!.push(log);
        group.id = "auto-" + log.id;
    }
    return result;
}

// Merge "real-time sync online" into the top collapsible automatic-sync block
// instead of rendering a separate banner above the timeline.
export function pinRealtimeGroup(rows: LogGroup[], online: boolean): LogGroup[] {
    if (!online) return rows;
    if (rows.length > 0 && rows[0].entries) {
        return [{...rows[0], realtimeOnline: true}, ...rows.slice(1)];
    }
    return [
        {
            id: REALTIME_ONLINE_GROUP_ID,
            timestamp: 0,
            type: "info",
            action: "RealtimeOnline",
            category: "other",
            status: "success",
            automatic: true,
            entries: [],
            realtimeOnline: true,
        },
        ...rows,
    ];
}
