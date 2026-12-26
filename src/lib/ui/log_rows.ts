import type { LogFilterRequest, SyncLog } from "../sync/sync_log_manager";

export function logFilterCounts(filters: LogFilterRequest) {
    const selected = (value = 'all') => Number(value !== 'all');
    const category = selected(filters.category);
    const behavior = selected(filters.behavior);
    const type = selected(filters.type);
    const total = category + behavior + type + Number(!!filters.onlyFailed) + Number(!!filters.onlyAbnormal);
    return { category, behavior, type, total };
}

// Manager order is newest first. Acks without session IDs refer to the
// preceding local operation, never to a remote edit or another vault.
export function logRows(logs: SyncLog[], developer: boolean): SyncLog[] {
    if (developer) return logs;
    const rows: SyncLog[] = [];
    const pending = new Map<string, number>();
    for (let i = logs.length - 1; i >= 0; --i) {
        const log = logs[i];
        // Negotiation is not a disk update. Applied events are emitted by the write handler.
        if (log.status === "success" && ["SettingSyncModify","SettingSyncNeedUpload","SettingSyncMtime"].includes(log.action)) continue;
        if (log.path && (log.type === "send" || log.action === "FileUpload" || log.action.endsWith("Ack"))) {
            const action = log.action.replace(/Ack$/, "");
            const key = [log.vault, action, log.path].join("\0");
            if (log.action.endsWith("Ack")) {
                const index = pending.get(key);
                pending.delete(key);
                if (index !== undefined) {
                    const start = rows[index];
                    rows[index] = { ...log, id: start.id, timestamp: start.timestamp,
                        clientName: log.clientName || start.clientName };
                    continue;
                }
            } else if (log.status === "error" || log.status === "cancelled") {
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

export function getFileSyncDirection(log: SyncLog): "upload" | "download" | null {
    const action = log.action;
    if (/Conflict|Delete|Clear|Rename/i.test(action)) return null;
    if (/Upload|NeedPush|RePush/i.test(action)) return "upload";
    if (/Download|ConfigApplied|PeerApplied/i.test(action)) return "download";
    if (/Sync(?:Modify|Mtime|Update)/i.test(action)) return "download";
    if (/Modify|Update|Mtime/i.test(action)) {
        return log.type === "receive" && !/Ack$/i.test(action) ? "download" : "upload";
    }
    if (log.type === "send") return "upload";
    if (log.type === "receive") return "download";
    return null;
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

export interface CumulativeDirectionCounts {
    all: number;
    note: number;
    attachment: number;
    config: number;
}

export interface CumulativeFileStats {
    total: CumulativeDirectionCounts;
    upload: CumulativeDirectionCounts;
    download: CumulativeDirectionCounts;
}

/**
 * 按实际同步文件（去重路径）汇总累计统计，避免把分块/协议轮次或重复汇总块计入文件数量。
 */
export function computeCumulativeFileStats(logs: SyncLog[], vault?: string): CumulativeFileStats {
    const makeBuckets = () => ({
        note: new Set<string>(),
        attachment: new Set<string>(),
        config: new Set<string>(),
    });
    const uploadSets = makeBuckets();
    const downloadSets = makeBuckets();
    const totalSets = makeBuckets();

    for (const log of logRows(logs, false)) {
        if (vault && log.vault && log.vault !== vault) continue;
        if (!isFileSyncLog(log)) continue;
        const dir = getFileSyncDirection(log);
        if (!dir) continue;
        const cat = log.category;
        if (dir === "upload") uploadSets[cat].add(log.path);
        else downloadSets[cat].add(log.path);
        totalSets[cat].add(log.path);
    }

    const toCounts = (sets: ReturnType<typeof makeBuckets>): CumulativeDirectionCounts => {
        const note = sets.note.size;
        const attachment = sets.attachment.size;
        const config = sets.config.size;
        return { all: note + attachment + config, note, attachment, config };
    };

    return {
        total: toCounts(totalSets),
        upload: toCounts(uploadSets),
        download: toCounts(downloadSets),
    };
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
