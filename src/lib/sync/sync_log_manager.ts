import { moment } from "obsidian";

const safeMoment = moment as unknown as (inp?: unknown) => { format(format: string): string };

import FastSync from "../../main";
import { dumpError, getPluginDir, showSyncNotice } from "../utils/helpers";
import { redactDiagnosticText } from "../utils/redact_log";
import { $, logMessageLabel } from "../../i18n/lang";
import { mirrorSyncLog } from "../utils/sync_diagnostics";


// 常见错误码 -> i18n 人话文案键映射表（覆盖客户端已知的鉴权/冲突/上传会话等高频错误码，
// 未命中的错误码回退到 ui.log.error_code.unknown，仍带上原始 code 便于排查）
// Common error code -> i18n human-readable message key map (covers the auth/conflict/upload-session
// codes the client already knows about; unmapped codes fall back to ui.log.error_code.unknown,
// which still surfaces the raw code for troubleshooting)
const ERROR_CODE_MESSAGE_KEYS: Record<number, Parameters<typeof $>[0]> = {
    300: "ui.log.error_code.300",
    302: "ui.log.error_code.302",
    303: "ui.log.error_code.303",
    305: "ui.log.error_code.305",
    307: "ui.log.error_code.307",
    308: "ui.log.error_code.308",
    309: "ui.log.error_code.309",
    310: "ui.log.error_code.310",
    312: "ui.log.error_code.312",
    316: "ui.log.error_code.316",
    420: "ui.log.error_code.420",
    441: "ui.log.error_code.441",
    463: "ui.log.error_code.463",
    530: "ui.log.error_code.530",
};

function formatErrorCodeMessage(code: number): string {
    const key = ERROR_CODE_MESSAGE_KEYS[code];
    if (key) {
        return $(key, { code });
    }
    return $("ui.log.error_code.unknown", { code });
}


function failedHttp(message?: string) {
    return /\bHTTP(?:\/\d(?:\.\d)?)?\s*[:：]?\s*(?:305|[45]\d\d)\b/i.test(message ?? "");
}

export type LogType = 'send' | 'receive' | 'info' | 'error';
export type LogStatus = 'success' | 'error' | 'warning' | 'pending' | 'cancelled';

export type LogCategory = 'note' | 'attachment' | 'config' | 'folder' | 'summary' | 'other';

export interface SyncLog {
    automatic?: boolean;
    resolvedAt?: number;
    code?: number;
    localDelete?: boolean;
    failureIds?: readonly string[];
    issueContext?: string;
    id: string;
    timestamp: number;
    type: LogType;
    category: LogCategory;
    action: string;
    path?: string;
    status: LogStatus;
    progress?: number;
    message?: string;
    vault?: string;
    clientName?: string;
    // Latest audit entry for this path, not proof of authorship of this event.
    latestDevice?: string;
}

// 外部跳转日志视图时携带的筛选条件（未提供的字段会重置为 all）
// Filter request carried when jumping into the log view externally; omitted fields reset to "all"
export interface LogFilterRequest {
    category?: string;
    behavior?: string;
    type?: string;
    onlyFailed?: boolean;
    onlyAbnormal?: boolean;
}

export interface SyncSummaryStats {
    syncType?: string;
    stalled?: boolean;
    failed?: number;
    warned?: number;
    note?: { upload: number; modify: number; delete: number };
    file?: { upload: number; modify: number; delete: number };
    config?: { upload: number; modify: number; delete: number };
}

export class SyncLogManager {
    private static instance: SyncLogManager;
    // 底层改为 Map<id, SyncLog>，保序用 Map 天然的插入序，upsert 变为 O(1)（原 findIndex 为 O(n)）
    private logs: Map<string, SyncLog> = new Map();
    private readonly MAX_LOGS = 5000;
    // 当设置开启"不限制同步日志"时跳过内存上限与失败项上限；默认关闭
    // When the "unlimited sync logs" setting is on, skip both memory caps; off by default
    private isUnlimitedLogs(): boolean {
        return !!this.plugin?.settings?.syncLogUnlimited;
    }
    // 失败项独立上限：淘汰只清成功项，失败项在自己的上限内单独淘汰，不会被 5000 条总量挤掉
    // Failed entries get their own cap: eviction only reclaims success items; failed items are
    // only trimmed once they exceed their own cap, so they are never pushed out by the 5000 total.
    private readonly MAX_FAILED_LOGS = 1000;
    private failedCount = 0;
    private readonly unreadFailures = new Set<string>();
    private addingPathFailures = false;
    // Path -> unresolved row IDs and their server. Never store credentials in a log.
    private readonly openFailures = new Map<string, Map<string,string>>();
    private failedCountListeners: Set<(count: number) => void> = new Set();
    private pendingLogFilterRequest: LogFilterRequest | null = null;
    private listeners: Set<(logs: SyncLog[]) => void> = new Set();
    private plugin: FastSync | null = null;
    private fileTail = Promise.resolve();
    private fileTimer: number | null = null;
    private readonly fileLines: string[] = [];
    private fileError = false;

    // notify() 节流合并：高频同步消息每条都触发会导致大量 UI/工作区事件重渲染
    private readonly NOTIFY_THROTTLE_MS = 100;
    private lastNotifyTime = 0;
    private notifyTimer: number | null = null;
    private notifyPending = false;

    private originBatch?: { timer: number; current: () => boolean; rows: Map<string, SyncLog> };
    private originBackoff?: { scope: string; until: number };
    private readonly ORIGIN_FAILURE_BACKOFF_MS = 60_000;

    private originScope(plugin: FastSync): string {
        return [plugin.runApi || "", plugin.settings.api || "", plugin.settings.vault || "", plugin.settings.apiToken || ""].join("\0");
    }

    private isOriginBackedOff(scope: string): boolean {
        if (!this.originBackoff) return false;
        if (this.originBackoff.scope !== scope || this.originBackoff.until <= Date.now()) {
            this.originBackoff = undefined;
            return false;
        }
        return true;
    }

    private cancelOrigins() {
        if (this.originBatch) window.clearTimeout(this.originBatch.timer);
        this.originBatch = undefined;
    }

    // Keep the connection scope from enqueue time. A token or server change must
    // never send a previous account's path hashes to the new account.
    private queueOrigin(log: SyncLog) {
        const plugin = this.plugin;
        if (!plugin || !log.path || log.clientName || log.type !== "receive" ||
            log.status !== "success" || log.vault !== plugin.settings.vault ||
            !/^(Note|File|Setting|Config|Folder)(Sync)?(Modify|Update|Mtime|Delete|Rename|Download|AppliedLive|AppliedSync)$/.test(log.action)) return;

        const scope = this.originScope(plugin);
        if (this.isOriginBackedOff(scope)) return;

        if (!this.originBatch?.current()) {
            this.cancelOrigins();
            const { vault, apiToken, api } = plugin.settings;
            const server = plugin.runApi;
            const current = () => this.plugin === plugin && plugin.runApi === server &&
                plugin.settings.api === api && plugin.settings.vault === vault && plugin.settings.apiToken === apiToken;
            const rows = new Map<string, SyncLog>();
            const timer = window.setTimeout(() => {
                this.originBatch = undefined;
                if (current()) void this.resolveOrigins(plugin, [...rows.values()], current, scope);
            }, 900);
            this.originBatch = { timer, current, rows };
        }
        // The API has no historical revision ID. Only ask about the newest row per path.
        this.originBatch.rows.set(log.category + "\0" + log.path, log);
    }

    private async resolveOrigins(plugin: FastSync, pending: SyncLog[], current: () => boolean, scope: string) {
        if (this.isOriginBackedOff(scope)) return;
        for (const [category, kind] of [["note", "note"], ["attachment", "file"], ["folder", "folder"], ["config", "setting"]] as const) {
            const rows = pending.filter(row => row.category === category && this.logs.get(row.id) === row);
            for (let i = 0; i < rows.length; i += 96) {
                if (!current() || this.isOriginBackedOff(scope)) return;
                const batch = rows.slice(i, i + 96);
                const data = await plugin.api.changeOrigins(kind, batch.map(row => row.path!)).catch(() => null);
                if (!current()) return;
                if (!data) {
                    // Back off across all categories on failure so offline/5xx/slow networks
                    // never trigger 4 sequential 10s timeouts.
                    this.originBackoff = { scope, until: Date.now() + this.ORIGIN_FAILURE_BACKOFF_MS };
                    return;
                }
                const byPath = new Map(data.items.map(item => [item.path, item]));
                let changed = false;
                for (const row of batch) {
                    if (this.logs.get(row.id) !== row) continue;
                    const origin = byPath.get(row.path!);
                    if (!origin) continue;
                    const matches = row.action.endsWith("Delete") ? ["delete", "soft_delete"] :
                        row.action.endsWith("Rename") ? ["rename"] : ["create", "modify", "restore"];
                    if (!matches.includes(origin.action) || !origin.clientName.trim()) continue;
                    this.logs.set(row.id, { ...row, latestDevice: origin.clientName.trim() });
                    changed = true;
                }
                if (changed) this.notify();
            }
        }
    }

    private constructor() { }

    public static getInstance(): SyncLogManager {
        if (!SyncLogManager.instance) {
            SyncLogManager.instance = new SyncLogManager();
        }
        return SyncLogManager.instance;
    }

    public init(plugin: FastSync) {
        this.originBackoff = undefined;
        this.plugin = plugin;
    }

    public dispose(): void {
        void this.flushLogFile();
        this.cancelOrigins();
        this.originBackoff = undefined;
        if (this.notifyTimer !== null) {
            window.clearTimeout(this.notifyTimer);
            this.notifyTimer = null;
        }
        this.notifyPending = false;
        this.listeners.clear();
        this.failedCountListeners.clear();
        this.plugin = null;
    }

    private getCategory(action: string): LogCategory {
        if (action === 'SyncSummary') return 'summary';
        if (action.startsWith('Note')) return 'note';
        if (action.startsWith('File')) return 'attachment';
        if (action.startsWith('Setting') || action.startsWith('Config')) return 'config';
        if (action.startsWith('Folder')) return 'folder';
        return 'other';
    }

    public addOrUpdateLog(log: Partial<SyncLog> & { id: string, action: string, type: LogType }, opts?: { skipPersist?: boolean; clientName?: string }) {
        if (typeof log.message === "string" && log.message.includes("ui.")) {
            log = {...log, message: logMessageLabel(log.message)};
        }
        if (log.type === "error" || failedHttp(log.message)) {
            log = {...log, status: "error"};
        }
        const existingLog = this.logs.get(log.id);
        const category = this.getCategory(log.action);
        const own = log.type === "send" || log.type === "info" || /Ack$/.test(log.action) || log.action === "FileUpload";
        const clientName = log.clientName || existingLog?.clientName || (own ? this.plugin?.getClientName() : undefined);
        const vault = log.vault || existingLog?.vault || this.plugin?.settings.vault;

        if (existingLog) {
            // Update existing log - PRESERVE existing timestamp

            // 如果旧状态已经是成功或失败，则不允许被改回 pending
            let targetStatus = log.status || existingLog.status;

            if (existingLog.status !== 'pending' && targetStatus === 'pending') {
                targetStatus = existingLog.status;
            }

            const statusChanged = existingLog.status !== targetStatus;

            // 确保进度条只增不减，防止由于分片乱序完成导致的进度跳变
            let targetProgress = log.progress ?? existingLog.progress;
            if (existingLog.progress !== undefined && targetProgress !== undefined) {
                targetProgress = Math.max(existingLog.progress, targetProgress);
            }

            const updatedLog: SyncLog = {
                ...existingLog,
                ...log,
                clientName, vault, category,
                latestDevice: !clientName && targetStatus === "success" && log.action === existingLog.action &&
                    vault === existingLog.vault && (log.path ?? existingLog.path) === existingLog.path
                    ? existingLog.latestDevice : undefined,
                status: targetStatus,
                progress: targetProgress,
                timestamp: existingLog.timestamp // Keep the original start time
            };

            // --- 保持原有顺序，避免分页时由于状态更新导致记录在页面间跳变 ---
            // --- Keep original order to prevent items jumping between pages during status updates ---
            // Map.set 更新已存在的 key 不会改变其迭代顺序位置，天然保序
            if (existingLog.status === "warning") this.untrack(existingLog);
            if (existingLog.status === "error") {
                this.untrack(existingLog);
                // Sessions can reuse an ID on retry. Retain the failed attempt separately.
                if (targetStatus === "success" && vault === existingLog.vault && existingLog.action === log.action &&
                    (!log.path || log.path === existingLog.path)) {
                    const id = "retry-" + Math.random().toString(36).slice(2);
                    const resolvedAt = existingLog.resolvedAt ?? (log.action === "FileUpload" ? undefined : Date.now());
                    const attempt = {...existingLog,id,resolvedAt};
                    this.logs.set(id,attempt);
                    if (!resolvedAt) {
                        this.track(attempt);
                        if (this.unreadFailures.has(log.id)) this.unreadFailures.add(id);
                    }
                    this.failedCount++;
                }
            }
            if (statusChanged) updatedLog.resolvedAt = undefined;
            this.logs.set(log.id, updatedLog);
            if ((updatedLog.status === "error" || updatedLog.status === "warning") && !updatedLog.resolvedAt) this.track(updatedLog);

            if (statusChanged) {
                this.queueOrigin(updatedLog);
                this.onStatusTransition(log.id, existingLog.status, targetStatus);
                mirrorSyncLog?.(updatedLog);
                if (targetStatus === "error" && !this.isUnlimitedLogs()) this.enforceFailedCap();
            }

            // 仅在状态从 pending 变为 success/error 时记录到文件，避免进度更新刷屏
            if (statusChanged && targetStatus !== 'pending' && !opts?.skipPersist) {
                this.persistToFile(updatedLog);
            }
        } else {
            // Add new log
            const newLog: SyncLog = {
                id: log.id,
                failureIds: log.failureIds,
                code: log.code, localDelete: log.localDelete,
                timestamp: log.timestamp || Date.now(),
                automatic: log.automatic ?? !(this.plugin?.isSyncing && this.plugin.manualLogRound),
                type: log.type,
                category,
                action: log.action,
                path: log.path,
                status: log.status || 'success',
                progress: log.progress,
                message: log.message,
                vault, clientName
            };
            this.logs.set(log.id, newLog);
            this.queueOrigin(newLog);
            if (newLog.status === "warning" || newLog.status === "error") this.track(newLog);
            if (newLog.status === 'error') {
                this.onStatusTransition(log.id, undefined, 'error');
            }
            mirrorSyncLog?.(newLog);

            if (!this.isUnlimitedLogs()) {
                if (this.logs.size > this.MAX_LOGS) {
                    // 淘汰最早插入的一条非失败记录（失败项不受总量上限淘汰，见 enforceFailedCap）
                    // Evict the oldest non-failed record (failed entries are exempt from the total
                    // cap eviction here, see enforceFailedCap)
                    this.evictOldestNonError();
                }
                this.enforceFailedCap();
            }

            // 新增记录时持久化到文件（除非是 pending 状态的进度条开头，这种通常之后会有 success）
            if (newLog.status !== 'pending' && !opts?.skipPersist) {
                this.persistToFile(newLog);
            }
        }
        const event = this.logs.get(log.id);
        if (event?.status === "success" && event.path && event.type === "receive" && this.openFailures.has(event.path)) {
            const action = event.action;
            if (/^(NoteModify|NoteCommit|FileUpload|FileCommit|SettingModify|SettingCommit|FolderModify|FolderCommit|NoteDelete|NoteCommitDelete|FileDelete|FileCommitDelete|SettingDelete|SettingCommitDelete|FolderDelete|FolderCommitDelete|NoteRename|NoteCommitRename|FileRename|FileCommitRename|FolderRename|FolderCommitRename)Ack$/.test(action)) {
                const matches = [action];
                // 只在上传确认时结算重试记录。 / Resolve retry failures on upload ACK only.
                if (/^(NoteModify|NoteCommit|FileUpload|FileCommit|SettingModify|SettingCommit|FolderModify|FolderCommit)Ack$/.test(action)) {
                    matches.push("TransferRetry", "ScanRetry", "IndexRecovery");
                }
                const baseAction = action.slice(0, -3);
                const sent = [baseAction];
                if (action.includes("Commit")) matches.push(baseAction);
                if (action === "FileUploadAck" || action === "FileCommitAck") {
                    matches.push("FileDeleteConflict", "FileUploadCheck", "FileUpload", "FileUploadAck", "FileCommit", "FileCommitAck");
                    sent.push("FileUpload", "FileCommit", "FileModify");
                }
                if (action === "SettingModifyAck" || action === "SettingCommitAck") {
                    matches.push("SettingModifyCheck", "SettingModifyAck", "SettingCommitAck", "SettingCommit", "ConfigModifyConflict");
                    sent.push("ConfigUpload", "ConfigModify", "SettingModify", "SettingCommit");
                }
                if (action === "SettingDeleteAck" || action === "SettingCommitDeleteAck") {
                    matches.push("SettingDeleteAck", "SettingCommitDeleteAck", "SettingCommitDelete");
                    sent.push("SettingDelete", "SettingCommitDelete", "ConfigDelete");
                }
                if (action === "NoteModifyAck" || action === "NoteCommitAck") {
                    matches.push("NoteModifyCheck", "NoteModifyAck", "NoteCommitAck", "NoteCommit", "NoteModifyConflict", "NoteDeleteConflict");
                    sent.push("NoteModify", "NoteCommit");
                }
                if (action === "NoteDeleteAck" || action === "NoteCommitDeleteAck") {
                    matches.push("NoteDeleteAck", "NoteCommitDeleteAck", "NoteCommitDelete", "NoteDeleteConflict");
                    sent.push("NoteDelete", "NoteCommitDelete");
                }
                if (action === "NoteRenameAck" || action === "NoteCommitRenameAck") {
                    matches.push("NoteRenameAck", "NoteCommitRenameAck", "NoteCommitRename", "NoteRenameConflict");
                    sent.push("NoteRename", "NoteCommitRename");
                }
                if (action === "FileDeleteAck" || action === "FileCommitDeleteAck") {
                    matches.push("FileDeleteAck", "FileCommitDeleteAck", "FileCommitDelete");
                    sent.push("FileDelete", "FileCommitDelete");
                }
                if (action === "FileRenameAck" || action === "FileCommitRenameAck") {
                    matches.push("FileRenameAck", "FileCommitRenameAck", "FileCommitRename");
                    sent.push("FileRename", "FileCommitRename");
                }
                if (action === "FolderModifyAck" || action === "FolderCommitAck") {
                    matches.push("FolderModifyAck", "FolderCommitAck", "FolderCommit");
                    sent.push("FolderModify", "FolderCommit");
                }
                if (action === "FolderDeleteAck" || action === "FolderCommitDeleteAck") {
                    matches.push("FolderDeleteAck", "FolderCommitDeleteAck", "FolderCommitDelete");
                    sent.push("FolderDelete", "FolderCommitDelete");
                }
                if (action === "FolderRenameAck" || action === "FolderCommitRenameAck") {
                    matches.push("FolderRenameAck", "FolderCommitRenameAck", "FolderCommitRename");
                    sent.push("FolderRename", "FolderCommitRename");
                }
                // Business-code failures are server rejections. A later accepted write can
                // settle them, but cannot prove a previously failed local write succeeded.
                const writeAck = /^(Note|Setting)(Modify|Commit)Ack$/.exec(action);
                if (writeAck) {
                    const note = writeAck[1] === "Note";
                    this.resolveFailures(note ? ["NoteModify", "NoteCommit"] : ["SettingModify", "ConfigModify", "SettingCommit"],
                        event.path, event.vault, undefined, note ? [433, 440, 441] : [473, 478]);
                }
                this.resolveFailures(matches,event.path,event.vault);
                this.resolveFailures(sent,event.path,event.vault,"send");
            } else if (action === "FileDownload" && event.progress === 100) {
                this.resolveFailures(["FileDownload", "FileCommit", "FileCommitAck", "FileDownloadConflict"],event.path,event.vault);
            } else if (action === "ConfigAppliedScan" || action === "ConfigAppliedLive") {
                this.resolveFailures(["TransferRetry", "IndexRecovery", "ScanRetry"],event.path,event.vault);
                this.resolveFailures(["ConfigMtime","SettingModify","SettingModifyCheck","SettingSyncModify","ConfigAppliedScan","ConfigAppliedLive","ConfigModify","SettingCommit","SettingCommitAck","SettingCommitDelete","SettingCommitDeleteAck","ConfigModifyConflict"],event.path,event.vault,"receive");
            }
        }
        if (log.failureIds?.length && this.settleSummaries(vault)) this.notifyFailedCountListeners();
        this.notify();
    }

    public openPathIssues() {
        const rows: SyncLog[] = [];
        for (const [path, ids] of this.openFailures) {
            if (!path) continue;
            for (const id of ids.keys()) {
                const row = this.logs.get(id);
                if (row && this.canRecover(row)) rows.push(row);
            }
        }
        return rows;
    }

    // Task counts alone do not identify failed paths. Link only an exact per-category match.
    public roundIssues(context: string | null, errors: Record<"note" | "attachment" | "config" | "folder", number>) {
        if (!context) return;
        const remaining = {...errors};
        const warnings = {note: 0, attachment: 0, config: 0, folder: 0};
        const ids: string[] = [];
        for (const row of this.logs.values()) {
            if (row.issueContext !== context || row.vault !== this.plugin?.settings.vault ||
                (row.status !== "error" && row.status !== "warning")) continue;
            if (!row.path || row.category === "summary" || row.category === "other") return;
            if (row.status === "warning") warnings[row.category]++;
            else if (--remaining[row.category] < 0) return;
            ids.push(row.id);
        }
        if (ids.length && Object.values(remaining).every(n => n === 0)) return {ids, warnings};
    }

    private settleSummaries(vault?: string) {
        let unread = false;
        for (const [id, server] of this.openFailures.get("") ?? []) {
            const row = this.logs.get(id);
            if (!row?.failureIds?.length || row.vault !== vault || server !== (this.plugin?.settings.api || "")) continue;
            if (!row.failureIds.every(child => !!this.logs.get(child)?.resolvedAt)) continue;
            this.logs.set(id, {...row, resolvedAt: Date.now()});
            this.untrack(row);
            if (this.unreadFailures.delete(id)) unread = true;
        }
        return unread;
    }

    public scanFailuresFor(context: string | null, count: number) {
        if (!context || !count) return;
        const scan = this.logs.get("hashing-" + context);
        if (scan?.status === "error" && scan.failureIds?.length === count) return scan.failureIds;
    }

    private track(log: SyncLog, server = this.plugin?.settings.api || "") {
        log.issueContext ??= this.plugin?.syncState?.activeSyncContext ?? undefined;
        const path = log.path || "";
        let rows = this.openFailures.get(path);
        if (!rows) {
            rows = new Map<string, string>();
            this.openFailures.set(path, rows);
        }
        rows.set(log.id, server);
    }

    public canRecover(log: SyncLog): boolean {
        const settings = this.plugin?.settings;
        return !!settings && (log.status === "error" || log.status === "warning") && !log.resolvedAt && this.logs.get(log.id) === log &&
            log.vault === settings.vault && this.openFailures.get(log.path || "")?.get(log.id) === settings.api;
    }

    private untrack(log: SyncLog) {
        const path = log.path || "";
        const rows = this.openFailures.get(path);
        rows?.delete(log.id);
        if (!rows?.size) this.openFailures.delete(path);
    }

    // Preserve the historical error and its original message in "failed only".
    public resolveFailures(actions: readonly string[], path = "", vault = this.plugin?.settings.vault, type?: LogType, codes?: readonly number[]) {
        const rows = this.openFailures.get(path);
        if (!rows) return;
        let changed = false, unread = false;
        for (const [id,server] of rows) {
            const log = this.logs.get(id);
            if (!log || (codes && (log.code === undefined || !codes.includes(log.code))) || (type && type !== log.type) || log.vault !== vault || server !== (this.plugin?.settings.api || "") ||
                (log.status !== "error" && log.status !== "warning") || log.resolvedAt || !actions.includes(log.action)) continue;
            this.logs.set(id,{...log,resolvedAt:Date.now()});
            this.untrack(log);
            if (this.unreadFailures.delete(id)) unread = true;
            changed = true;
        }
        if (changed && this.settleSummaries(vault)) unread = true;
        if (unread) this.notifyFailedCountListeners();
        if (changed) this.notify();
    }

    /**
     * 按路径/日志谓词批量结算未解决的失败记录（例如用户将文件、目录或扩展名加入排除规则后清除对应红点）
     * Resolve open failures matching a predicate (e.g. clearing red badges when a path, folder, or extension is excluded).
     */
    public resolveFailuresMatching(
        predicate: (path: string, log: SyncLog) => boolean,
        vault = this.plugin?.settings.vault
    ): number {
        const currentServer = this.plugin?.settings.api || "";
        let resolvedCount = 0;
        let unread = false;
        const now = Date.now();

        for (const [path, rows] of Array.from(this.openFailures.entries())) {
            if (!path) continue;
            for (const [id, server] of Array.from(rows.entries())) {
                const log = this.logs.get(id);
                if (!log || log.vault !== vault || server !== currentServer || (log.status !== "error" && log.status !== "warning") || log.resolvedAt) continue;
                if (!predicate(path, log)) continue;
                this.logs.set(id, { ...log, resolvedAt: now });
                this.untrack(log);
                if (this.unreadFailures.delete(id)) unread = true;
                resolvedCount++;
            }
        }

        if (resolvedCount > 0) {
            if (this.settleSummaries(vault) || unread) this.notifyFailedCountListeners();
            this.notify();
        }
        return resolvedCount;
    }

    /**
     * 淘汰迭代序中最早的一条非失败（status !== 'error'）记录。
     * Evict the oldest record (by insertion order) whose status is not 'error'.
     */
    private evictOldestNonError(): boolean {
        for (const [key, log] of this.logs) {
            if (log.status !== 'error') {
                if (log.status === 'warning') this.untrack(log);
                this.logs.delete(key);
                return true;
            }
        }
        return false;
    }

    /**
     * 失败项独立上限：超过 MAX_FAILED_LOGS 时才淘汰最早的失败记录。
     * Failed entries have their own cap: only trim the oldest failed record once MAX_FAILED_LOGS
     * is exceeded.
     */
    private enforceFailedCap(): void {
        while (this.failedCount > this.MAX_FAILED_LOGS) {
            let evicted = false;
            for (const [key, log] of this.logs) {
                if (log.status === 'error') {
                    this.untrack(log);
                    this.logs.delete(key);
                    this.onStatusTransition(key, "error", "cancelled");
                    evicted = true;
                    break;
                }
            }
            if (!evicted) break;
        }
    }

    /**
     * 维护 failedCount / unreadFailedCount 计数器，供失败项独立淘汰上限和状态栏红点使用。
     * Maintain the failedCount / unreadFailedCount counters used by the failed-item eviction cap
     * and the status bar red dot.
     */
    private onStatusTransition(id: string, fromStatus: LogStatus | undefined, toStatus: LogStatus): void {
        if (fromStatus === toStatus) return;
        if (toStatus === 'error') {
            this.failedCount++;
            this.unreadFailures.add(id);
            this.notifyFailedCountListeners();
        } else if (fromStatus === 'error') {
            this.failedCount--;
            if (this.unreadFailures.delete(id)) this.notifyFailedCountListeners();
        }
    }

    private visibleFailure(id: string): boolean {
        const log = this.logs.get(id);
        return !!log && (!this.plugin || !log.vault || log.vault === this.plugin.settings.vault);
    }

    public getUnreadFailedCount(): number {
        let count = 0;
        for (const id of this.unreadFailures) if (this.visibleFailure(id)) count++;
        return count;
    }

    public markFailedSeen(): void {
        if (!this.unreadFailures.size) return;
        const before = this.unreadFailures.size;
        for (const id of this.unreadFailures) if (this.visibleFailure(id)) this.unreadFailures.delete(id);
        if (before !== this.unreadFailures.size) this.notifyFailedCountListeners();
    }

    public subscribeUnreadFailedCount(listener: (count: number) => void): () => void {
        this.failedCountListeners.add(listener);
        listener(this.getUnreadFailedCount());
        return () => this.failedCountListeners.delete(listener);
    }

    private notifyFailedCountListeners(): void {
        if (this.addingPathFailures) return;
        this.failedCountListeners.forEach(listener => listener(this.getUnreadFailedCount()));
    }

    /**
     * 从累计统计胶囊跳转日志视图前调用，携带类别/行为筛选；日志视图挂载或已挂载时消费。
     * Called before jumping to the log view from cumulative pills with category/behavior filters;
     * consumed on mount or by an already-mounted view.
     */
    public requestLogFilterRequest(request: LogFilterRequest): void {
        this.pendingLogFilterRequest = request;
    }

    public consumePendingLogFilterRequest(): LogFilterRequest | null {
        const value = this.pendingLogFilterRequest;
        this.pendingLogFilterRequest = null;
        return value;
    }

    // 每条路径独立重试和结算，仅合并磁盘写入与界面通知。
    // Keep one actionable row per path. Batch only disk writes and UI updates.
    public addPathFailures(action: "TransferRetry" | "IndexRecovery", prefix: string, paths: readonly string[]) {
        if (!paths.length) return;
        this.addingPathFailures = true;
        try {
            for (let i = 0; i < paths.length; i += 50) {
                const batch = paths.slice(i, i + 50);
                const rows: SyncLog[] = [];
                for (const path of batch) {
                    const id = this.addLog("info", action, prefix + path, "error", path, undefined, { skipPersist: true });
                    const row = this.logs.get(id);
                    if (row) rows.push(row);
                }
                if (rows.length) this.persistToFile(rows);
            }
        } finally {
            this.addingPathFailures = false;
            this.notifyFailedCountListeners();
            this.notify();
        }
    }

    public addLog(type: LogType, action: string, message?: string, status: LogStatus = 'success', path?: string, vault?: string, opts?: { skipPersist?: boolean; clientName?: string; code?: number; localDelete?: boolean }) {
        const id = Math.random().toString(36).substring(2, 11);
        this.addOrUpdateLog({
            id,
            type,
            action,
            message,
            status,
            path,
            vault,
            clientName: opts?.clientName,
            code: opts?.code, localDelete: opts?.localDelete,
            timestamp: Date.now()
        }, opts);
        return id;
    }

    /**
     * 记录接收到的 WebSocket 消息
     * @param action 消息动作类型
     * @param data 消息数据
     * @param currentSyncType 当前同步类型
     */
    public logReceivedMessage(action: string, data: unknown, currentSyncType: string): void {
        // 过滤不需要记录的消息类型 / Filter out unnecessary message types from logging
        const excludedActions = [
            "Pong", "Authorization", "ClientInfo", "FileUploadCheck", "FileChunkDownload", "NoteSyncNeedPush", "FileSyncUpdate", "FileSyncChunkDownload",
            "FolderSyncBatchAck", "NoteSyncBatchAck", "FileSyncBatchAck", "SettingSyncBatchAck",
            "FolderSyncPage", "NoteSyncPage", "FileSyncPage", "SettingSyncPage",
            "FolderSyncPageAck", "NoteSyncPageAck", "FileSyncPageAck", "SettingSyncPageAck",
            "ResourceHeadsAck"
        ];
        const envelope = data as {code?:number;status?:boolean;message?:string} | null;
        const code = envelope?.code;
        const failed = envelope?.status === false || (code !== undefined && (code <= 0 || code >= 300)) ||
            failedHttp(envelope?.message);
        if (!failed && action === "Authorization" && code !== undefined && code > 0 && code < 300) {
            this.resolveFailures(["Authorization"],"", (data as {vault?:string}).vault);
        }
        if (!failed && excludedActions.includes(action)) {
            return;
        }

        const msgData = data as { 
            clientName?: string;
            data?: { clientName?: string; Path?: string; path?: string; Vault?: string; vault?: string; sessionId?: string; SessionID?: string };
            Path?: string; path?: string; Vault?: string; vault?: string; sessionId?: string; SessionID?: string;
            code?: number; message?: string;
        };

        const source = msgData.data?.clientName || msgData.clientName;
        const clientName = typeof source === "string" ? source.trim() : undefined;
        // 提取路径信息
        const logPath = msgData.data?.Path || msgData.Path || msgData.path || msgData.data?.path;
        // 提取 Vault 信息
        const logVault = msgData.Vault || msgData.vault || msgData.data?.Vault || msgData.data?.vault;

        // 根据消息类型调整 action 名称
        let logAction = action;
        const syncTypeActions = ["NoteSync", "FileSync", "SettingSync", "FolderSync", "NoteSyncEnd", "FileSyncEnd", "SettingSyncEnd", "FolderSyncEnd", "SyncEnd"];
        if (syncTypeActions.includes(action)) {
            logAction = `${action}_${currentSyncType}`;
        }

        // 提取 sessionId
        const sessionId = msgData.sessionId || msgData.data?.sessionId || msgData.data?.SessionID;

        // Keep failures as separate history even if a later retry of the same session succeeds.
        if (failed) {
            const reason = code !== undefined && (code <= 0 || code >= 300) ? formatErrorCodeMessage(code) : "";
            const raw = msgData.message;
            const message = typeof raw === "string" && raw.includes("ui.") ? logMessageLabel(raw) : raw;
            this.addLog("receive", logAction, [reason, message !== reason && message].filter(Boolean).join(" · "),
                "error", logPath, logVault, {clientName, code});
            return;
        }
        if (sessionId) {
            const streaming = ["FileUpload", "FileDownload", "ConfigUpload"].includes(action);
            const targetStatus: LogStatus = code === undefined || streaming ? "pending" : "success";

            this.addOrUpdateLog({
                id: sessionId,
                type: 'receive',
                action: logAction,
                status: targetStatus,
                path: logPath,
                vault: logVault, clientName,
                message: msgData.message
            });
        } else {
            this.addLog("receive", logAction, msgData.message, "success", logPath, logVault, { clientName });
        }
    }

    /**
     * 记录发送的 WebSocket 消息
     * @param action 消息动作类型
     * @param data 消息数据(可能是对象或字符串)
     * @param currentSyncType 当前同步类型
     */
    public logSentMessage(action: string, data: object | string, currentSyncType: string): void {
        // 过滤不需要记录的消息类型 / Filter out unnecessary message types from logging
        const excludedActions = [
            "Ping", "Authorization", "ClientInfo", "FileUploadCheck", "FileChunkDownload", "NoteSyncNeedPush",
            "FolderSyncBatchAck", "NoteSyncBatchAck", "FileSyncBatchAck", "SettingSyncBatchAck",
            "FolderSyncPage", "NoteSyncPage", "FileSyncPage", "SettingSyncPage",
            "FolderSyncPageAck", "NoteSyncPageAck", "FileSyncPageAck", "SettingSyncPageAck",
            "ResourceHeads"
        ];
        if (excludedActions.includes(action)) {
            return;
        }

        // 提取路径和 Vault 信息(仅当 data 是对象时)
        let logPath: string | undefined = undefined;
        let logVault: string | undefined = undefined;
        if (typeof data === "object" && data !== null) {
            const d = data as { Path?: string, path?: string, Vault?: string, vault?: string, data?: { Path?: string, path?: string, Vault?: string, vault?: string } };
            logPath = d.Path || d.path || d.data?.Path || d.data?.path;
            logVault = d.Vault || d.vault || d.data?.Vault || d.data?.vault;
        }

        // 根据消息类型调整 action 名称
        let logAction = action;
        if (["NoteSync", "FileSync", "SettingSync", "FolderSync"].includes(action)) {
            logAction = `${action}_${currentSyncType}`;
        }

        // 根据 action 类型判断状态:分片传输类指令标记为 pending,其他为 success
        const targetStatus: LogStatus = ['FileUpload', 'FileDownload', 'ConfigUpload'].includes(action) ? 'pending' : 'success';

        // 提取 sessionId
        const d = data as { sessionId?: string, SessionID?: string, data?: { sessionId?: string, SessionID?: string } };
        const sessionId = d?.sessionId || d?.SessionID || d?.data?.sessionId || d?.data?.SessionID;

        if (sessionId) {
            this.addOrUpdateLog({
                id: sessionId,
                type: 'send',
                action: logAction,
                status: targetStatus,
                path: logPath,
                vault: logVault,
            });
        } else {
            this.addLog('send', logAction, undefined, targetStatus, logPath, logVault);
        }
    }


    public async clearLogs() {
        this.cancelOrigins();
        this.logs.clear();
        this.failedCount = 0;
        this.unreadFailures.clear();
        this.openFailures.clear();
        this.notifyFailedCountListeners();
        this.notify();

        void this.flushLogFile();
        const plugin = this.plugin;
        if (!plugin) return;
        const path = this.filePath(plugin);
        const adapter = plugin.app.vault.adapter;
        await this.queueFileTask(async () => {
            try {
                for (const name of [path + ".1", path]) {
                    if (await adapter.exists(name)) await adapter.remove(name);
                }
            } catch (error) {
                dumpError("Failed to clear sync log", error);
                showSyncNotice($("ui.log.file_write_error"), 5000);
            }
        });
    }

    public getLogs(): SyncLog[] {
        // Map 按插入序（旧→新）迭代，反转后得到与原数组实现一致的“最新在前”顺序
        return Array.from(this.logs.values()).reverse();
    }

    public subscribe(listener: (logs: SyncLog[]) => void) {
        this.listeners.add(listener);
        listener(this.getLogs());
        return () => this.listeners.delete(listener);
    }

    public refreshViews() {
        this.doNotify();
    }

    /**
     * 重命名成功后把日志中仍指向旧路径的记录迁移到新路径，并通知订阅者刷新界面
     * After a successful rename, move log rows still pointing at oldPath to newPath and notify subscribers
     */
    public replaceLogPath(oldPath: string, newPath: string): number {
        const from = oldPath.replace(/\\/g, "/").replace(/\/+$/, "");
        const to = newPath.replace(/\\/g, "/").replace(/\/+$/, "");
        if (!from || !to || from === to) return 0;
        let changed = 0;
        for (const [id, log] of this.logs) {
            if (!log.path) continue;
            const normalized = log.path.replace(/\\/g, "/").replace(/\/+$/, "");
            if (normalized !== from) continue;
            if (this.plugin && log.vault && log.vault !== this.plugin.settings.vault) continue;
            const moved = { ...log, path: to, latestDevice: undefined, localDelete: undefined };
            const server = this.openFailures.get(log.path)?.get(id);
            if (server !== undefined) {
                this.untrack(log);
                this.track(moved,server);
            }
            this.logs.set(id, moved);
            changed++;
        }
        if (changed > 0) this.notify();
        return changed;
    }

    private doNotify() {
        this.listeners.forEach(listener => listener(this.getLogs()));
    }

    /**
     * 节流合并通知：短时间内多次调用只会触发一次真实的监听器回调，
     * 但保证节流窗口结束后一定会用最新状态再触发一次（trailing）
     */
    private notify() {
        if (this.addingPathFailures) return;
        const now = Date.now();
        const elapsed = now - this.lastNotifyTime;

        if (elapsed >= this.NOTIFY_THROTTLE_MS) {
            this.lastNotifyTime = now;
            this.notifyPending = false;
            this.doNotify();
            return;
        }

        this.notifyPending = true;
        if (this.notifyTimer === null) {
            this.notifyTimer = window.setTimeout(() => {
                this.notifyTimer = null;
                if (this.notifyPending) {
                    this.notifyPending = false;
                    this.lastNotifyTime = Date.now();
                    this.doNotify();
                }
            }, this.NOTIFY_THROTTLE_MS - elapsed);
        }
    }

    public filePath(plugin: FastSync): string {
        return getPluginDir(plugin) + "/sync.log";
    }

    // Serialize append, rotation, reads and clears so a delayed write cannot revive a cleared log.
    private queueFileTask<T>(task: () => Promise<T>): Promise<T> {
        const result = this.fileTail.then(task);
        this.fileTail = result.then(() => undefined, () => undefined);
        return result;
    }

    public readLogFile(plugin: FastSync): Promise<string> {
        void this.flushLogFile();
        const path = this.filePath(plugin);
        const adapter = plugin.app.vault.adapter;
        return this.queueFileTask(async () => {
            const parts: string[] = [];
            for (const name of [path + ".1", path]) {
                if (await adapter.exists(name)) parts.push(redactDiagnosticText(await adapter.read(name)));
            }
            return parts.join("");
        });
    }

    private persistToFile(logs: SyncLog | SyncLog[]) {
        const plugin = this.plugin;
        if (plugin?.settings.syncLogFileEnabled !== true) return;
        for (const row of Array.isArray(logs) ? logs : [logs]) {
            const token = plugin.settings.apiToken;
            const raw = this.formatLine(row).trimEnd().replace(/[\r\n]+/g, " ");
            const filtered = redactDiagnosticText(token ? raw.split(token).join("[redacted]") : raw);
            this.fileLines.push(filtered.slice(0, 4096) + "\n");
            if (this.fileLines.length >= 50) void this.flushLogFile();
        }
        if (this.fileLines.length && this.fileTimer === null) {
            this.fileTimer = window.setTimeout(() => { void this.flushLogFile(); }, 250);
        }
    }

    public flushLogFile(): Promise<void> {
        if (this.fileTimer !== null) window.clearTimeout(this.fileTimer);
        this.fileTimer = null;
        const plugin = this.plugin;
        if (!plugin || !this.fileLines.length) return this.fileTail;
        const lines = this.fileLines.join("");
        this.fileLines.length = 0;
        const path = this.filePath(plugin);
        const adapter = plugin.app.vault.adapter;
        return this.queueFileTask(async () => {
            try {
                const size = (await adapter.stat(path))?.size ?? 0;
                if (size > 0 && size + new TextEncoder().encode(lines).byteLength > 1024 * 1024) {
                    if (await adapter.exists(path + ".1")) await adapter.remove(path + ".1");
                    await adapter.rename(path, path + ".1");
                }
                await adapter.append(path, lines);
                this.fileError = false;
            } catch (error) {
                if (!this.fileError) {
                    this.fileError = true;
                    dumpError("Failed to save sync log", error);
                    showSyncNotice($("ui.log.file_write_error"), 5000);
                }
            }
        });
    }

    private formatLine(log: SyncLog) {
        const timeStr = safeMoment(log.timestamp).format("YYYY-MM-DD HH:mm:ss");
        const typeStr = log.type.toUpperCase().padEnd(7);
        const categoryStr = log.category.toUpperCase().padEnd(12);
        const statusStr = log.status.toUpperCase().padEnd(8);
        const actionStr = log.action.padEnd(25);
        const pathStr = log.path ? ` [Path: ${log.path}]` : "";

        let msgStr = typeof log.message === "string" && log.message ? ` [Msg: ${log.message.replace(/\n/g, ' ')}]` : "";
        // 如果是同步小结，将 JSON 格式化为易读的文本字符串写入文件
        // If it is a sync summary, format the JSON into an easy-to-read text string for the log file
        if (log.category === 'summary' && log.message) {
            try {
                const stats = JSON.parse(log.message) as SyncSummaryStats;
                const parts: string[] = [];
                if (stats.note) parts.push(`Note(up:${stats.note.upload},recv:${stats.note.modify},del:${stats.note.delete})`);
                if (stats.file) parts.push(`Attachment(up:${stats.file.upload},recv:${stats.file.modify},del:${stats.file.delete})`);
                if (stats.config) parts.push(`Config(up:${stats.config.upload},recv:${stats.config.modify},del:${stats.config.delete})`);
                const kind = stats.syncType === 'full' ? 'Full' : 'Incremental';
                msgStr = stats.stalled
                    ? ` [Msg: Sync stalled, restarted (${kind})]`
                    : ` [Msg: Sync completed (${kind}): ${parts.join(', ')}]`;
            } catch {
                // 解析失败时使用默认逻辑
                // Fall back to default logic if parsing fails
            }
        }

        const device = typeof log.clientName === "string" && log.clientName ? ` [Device: ${log.clientName.replace(/[\r\n]/g, " ")}]` : "";
        return `[${timeStr}] [${typeStr}] [${categoryStr}] [${statusStr}] ${actionStr}${pathStr}${msgStr}${device}\n`;
    }
}
