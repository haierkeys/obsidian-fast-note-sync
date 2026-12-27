import { moment } from "obsidian";

const safeMoment = moment as unknown as (inp?: unknown) => { format(format: string): string };

import FastSync from "../../main";
import { dumpError } from "../utils/helpers";
import { $ } from "../../i18n/lang";
import { mirrorSyncLog } from "../utils/sync_diagnostics";


// Common error code -> i18n human-readable message key map (covers the auth/conflict/upload-session
// codes the client already knows about; unmapped codes fall back to ui.log.error_code.unknown,
// which still surfaces the raw code for troubleshooting).
// 常见错误码到 i18n 文案键映射表（覆盖客户端已知的鉴权、冲突、上传会话等高频错误码，
// 未命中的错误码回退到 ui.log.error_code.unknown，仍带上原始 code 便于排查）。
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
    420: "ui.log.error_code.420",
    463: "ui.log.error_code.463",
    530: "ui.log.error_code.530",
};

/**
 * Format a numeric sync error code into a localized human-readable message.
 * 将数字同步错误码格式化为本地化的可读文案。
 * @param code Numeric error code / 数字错误码
 * @returns Localized error description / 本地化错误描述
 */
function formatErrorCodeMessage(code: number): string {
    const key = ERROR_CODE_MESSAGE_KEYS[code];
    if (key) {
        return $(key, { code });
    }
    return $("ui.log.error_code.unknown", { code });
}


export type LogType = 'send' | 'receive' | 'info' | 'error';
export type LogStatus = 'success' | 'error' | 'pending' | 'cancelled';

export type LogCategory = 'note' | 'attachment' | 'config' | 'folder' | 'summary' | 'other';

export interface SyncLog {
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
}

interface SyncSummaryStats {
    syncType?: string;
    stalled?: boolean;
    note?: { upload: number; modify: number; delete: number };
    file?: { upload: number; modify: number; delete: number };
    config?: { upload: number; modify: number; delete: number };
    folder?: { delete: number };
    alreadyAbsent?: number;
}

const REMOTE_DELETE_ACTIONS = new Set(["NoteSyncDelete", "FileSyncDelete", "FolderSyncDelete", "SettingSyncDelete"]);

// High-frequency data-stream messages: fired once per synced note/file/config/folder during a
// large-vault sync, scaling with vault size. notify() already has a 100ms throttle (doNotify's
// O(n) getLogs() copy is capped to ~10 calls/sec), but persistToFile() is unthrottled async disk
// I/O — every new non-pending log writes to disk immediately, which becomes thousands of writes
// on a large full sync. These high-frequency messages skip disk persistence on the success path,
// but are still recorded into the in-memory Map (visible if the log panel is open); error/conflict/
// pending states are unaffected and still persist as before.
// 高频数据流消息：大库同步时每同步一个笔记、文件、配置或文件夹就会触发一次，量级与库大小成正比。
// notify() 已有 100ms 节流兜底（doNotify 内 getLogs() 的 O(n) 拷贝已被限流到最多 10 次每秒），
// 但 persistToFile() 是无节流的异步磁盘 append，每条新日志只要不是 pending 状态就立即写一次盘，
// 大库全量同步时会变成成千上万次磁盘 I/O。这些高频消息在“成功”路径下跳过磁盘持久化，
// 仍然写入内存 Map（日志面板打开时能看到），错误、冲突、pending 状态不受影响、照常持久化。
const HIGH_FREQUENCY_RECEIVE_ACTIONS = new Set([
    "NoteSyncModify", "NoteSyncMtime", "NoteSyncDelete", "NoteSyncRename",
    "NoteModifyAck", "NoteRenameAck", "NoteDeleteAck",
    "FileSyncDelete", "FileSyncMtime", "FileSyncRename",
    "FileUploadAck", "FileRenameAck", "FileDeleteAck",
    "SettingSyncModify", "SettingSyncMtime", "SettingSyncDelete",
    "SettingModifyAck", "SettingDeleteAck",
    "FolderSyncModify", "FolderSyncDelete", "FolderSyncRename",
]);

/**
 * Singleton manager for in-memory sync logs, unread failure tracking, and optional file persistence.
 * 单例同步日志管理器，负责内存日志存储、未读失败计数与可选的文件持久化。
 */
export class SyncLogManager {
    private static instance: SyncLogManager;
    // Store logs in a Map<id, SyncLog> to preserve insertion order with O(1) upsert (replacing O(n) findIndex).
    // 底层改为 Map<id, SyncLog>，保序用 Map 天然的插入序，upsert 变为 O(1)（原 findIndex 为 O(n)）。
    private logs: Map<string, SyncLog> = new Map();
    private readonly MAX_LOGS = 5000;
    // Failed entries get their own cap: eviction only reclaims success items; failed items are
    // only trimmed once they exceed their own cap, so they are never pushed out by the 5000 total.
    // 失败项独立上限：淘汰只清成功项，失败项在自己的上限内单独淘汰，不会被 5000 条总量挤掉。
    private readonly MAX_FAILED_LOGS = 1000;
    private failedCount = 0;
    // Unread failed count, used by the status bar red dot; cleared once the log view is opened
    // and switched to "failed only".
    // 未读失败计数，供状态栏红点使用；打开日志视图切到“仅看失败”后清零。
    private unreadFailedCount = 0;
    private failedCountListeners: Set<(count: number) => void> = new Set();
    // Set right before revealing the log view from the status bar; consumed once on mount to
    // switch the view's filter to "failed only".
    // 状态栏点击“仅看失败”跳转到日志视图时，日志视图挂载后消费一次此标记切换筛选。
    private pendingOnlyFailedFilter = false;
    private listeners: Set<(logs: SyncLog[]) => void> = new Set();
    private plugin: FastSync | null = null;
    private logFilePath: string = "";

    // Throttle notify() so bursts of high-frequency sync messages do not trigger excessive UI re-renders.
    // notify() 节流合并：高频同步消息每条都触发会导致大量 UI 与工作区事件重渲染。
    private readonly NOTIFY_THROTTLE_MS = 100;
    private lastNotifyTime = 0;
    private notifyTimer: number | null = null;
    private notifyPending = false;

    /**
     * Private constructor enforcing singleton access via getInstance().
     * 私有构造函数，强制通过 getInstance() 获取单例。
     */
    private constructor() { }

    /**
     * Get the shared SyncLogManager singleton instance.
     * 获取全局唯一的 SyncLogManager 单例实例。
     * @returns Singleton manager instance / 单例管理器实例
     */
    public static getInstance(): SyncLogManager {
        if (!SyncLogManager.instance) {
            SyncLogManager.instance = new SyncLogManager();
        }
        return SyncLogManager.instance;
    }

    /**
     * Bind the plugin instance used for optional log file operations.
     * 绑定用于可选日志文件操作的插件实例。
     * @param plugin Plugin instance / 插件实例
     */
    public init(plugin: FastSync) {
        this.plugin = plugin;
    }

    /**
     * Derive the log category from an action name.
     * 根据动作名称推导日志分类。
     * @param action Log action string / 日志动作字符串
     * @returns Derived log category / 推导出的日志分类
     */
    private getCategory(action: string): LogCategory {
        if (action === 'SyncSummary') return 'summary';
        if (action.startsWith('Note')) return 'note';
        if (action.startsWith('File')) return 'attachment';
        if (action.startsWith('Setting') || action.startsWith('Config')) return 'config';
        if (action.startsWith('Folder')) return 'folder';
        return 'other';
    }

    /**
     * Insert a new sync log entry or update an existing one by ID while preserving order and timestamp.
     * 按 ID 新增或更新同步日志条目，同时保持原有顺序与时间戳。
     * @param log Log payload containing at least id, action, and type / 至少包含 id、action、type 的日志数据
     * @param opts Optional persistence flags / 可选持久化配置
     */
    public addOrUpdateLog(log: Partial<SyncLog> & { id: string, action: string, type: LogType }, opts?: { skipPersist?: boolean }) {
        const existingLog = this.logs.get(log.id);
        const category = this.getCategory(log.action);

        if (existingLog) {
            // Update existing log while preserving existing timestamp.
            // 更新已有日志，保留原有时间戳。

            // Do not revert a terminal status (success or error) back to pending.
            // 如果旧状态已经是成功或失败，则不允许被改回 pending。
            let targetStatus = log.status || existingLog.status;

            if (existingLog.status !== 'pending' && targetStatus === 'pending') {
                targetStatus = existingLog.status;
            }
            // Clamp pending back to the existing status before diffing so error entries are not mirrored twice.
            // 先回夹 pending 再判状态变化，避免 error 条目被重复镜像进诊断缓冲。
            const statusChanged = existingLog.status !== targetStatus;

            // Ensure progress increases monotonically despite out-of-order chunk completions.
            // 确保进度条只增不减，防止由于分片乱序完成导致的进度跳变。
            let targetProgress = log.progress ?? existingLog.progress;
            if (existingLog.progress !== undefined && targetProgress !== undefined) {
                targetProgress = Math.max(existingLog.progress, targetProgress);
            }

            const updatedLog: SyncLog = {
                ...existingLog,
                ...log,
                category,
                status: targetStatus,
                progress: targetProgress,
                // Keep the original start time.
                // 保留原始开始时间。
                timestamp: existingLog.timestamp
            };

            // Keep original order to prevent items jumping between pages during status updates.
            // Updating an existing key via Map.set preserves its iteration position.
            // 保持原有顺序，避免分页时由于状态更新导致记录在页面间跳变。
            // Map.set 更新已存在的 key 不会改变其迭代顺序位置，天然保序。
            this.logs.set(log.id, updatedLog);

            if (statusChanged) {
                this.onStatusTransition(existingLog.status, targetStatus);
                // error / cancelled entries are mirrored using fixed categories; summaries keep
                // only whitelisted numeric/boolean fields.
                // error、cancelled 的条目以固定类别转存诊断缓冲，摘要只留白名单数字与开关字段。
                mirrorSyncLog(updatedLog);
            }

            // Persist only when status transitions away from pending to avoid flooding disk with progress updates.
            // 仅在状态从 pending 变为 success 或 error 时记录到文件，避免进度更新刷屏。
            if (statusChanged && targetStatus !== 'pending' && !opts?.skipPersist) {
                void this.persistToFile(updatedLog);
            }
        } else {
            // Add new log entry.
            // 新增日志记录。
            const newLog: SyncLog = {
                id: log.id,
                timestamp: log.timestamp || Date.now(),
                type: log.type,
                category,
                action: log.action,
                path: log.path,
                status: log.status || 'success',
                progress: log.progress,
                message: log.message,
                vault: log.vault
            };
            this.logs.set(log.id, newLog);
            if (newLog.status === 'error') {
                this.onStatusTransition(undefined, 'error');
            }
            mirrorSyncLog(newLog);

            if (this.logs.size > this.MAX_LOGS) {
                // Evict the oldest non-failed record (failed entries are exempt from the total
                // cap eviction here, see enforceFailedCap).
                // 淘汰最早插入的一条非失败记录（失败项不受总量上限淘汰，见 enforceFailedCap）。
                this.evictOldestNonError();
            }
            this.enforceFailedCap();

            // Persist new records unless they start in pending state (usually followed by a completion update).
            // 新增记录时持久化到文件（除非是 pending 状态的进度条开头，这种通常之后会有 success）。
            if (newLog.status !== 'pending' && !opts?.skipPersist) {
                void this.persistToFile(newLog);
            }
        }
        this.notify();
    }

    /**
     * Evict the oldest record (by insertion order) whose status is not 'error'.
     * 淘汰迭代序中最早的一条非失败（status !== 'error'）记录。
     * @returns True if a record was evicted / 若成功淘汰了一条记录则返回 true
     */
    private evictOldestNonError(): boolean {
        for (const [key, log] of this.logs) {
            if (log.status !== 'error') {
                this.logs.delete(key);
                return true;
            }
        }
        return false;
    }

    /**
     * Failed entries have their own cap: only trim the oldest failed record once MAX_FAILED_LOGS
     * is exceeded.
     * 失败项独立上限：超过 MAX_FAILED_LOGS 时才淘汰最早的失败记录。
     */
    private enforceFailedCap(): void {
        while (this.failedCount > this.MAX_FAILED_LOGS) {
            let evicted = false;
            for (const [key, log] of this.logs) {
                if (log.status === 'error') {
                    this.logs.delete(key);
                    this.failedCount--;
                    evicted = true;
                    break;
                }
            }
            if (!evicted) break;
        }
    }

    /**
     * Maintain the failedCount / unreadFailedCount counters used by the failed-item eviction cap
     * and the status bar red dot.
     * 维护 failedCount 与 unreadFailedCount 计数器，供失败项独立淘汰上限和状态栏红点使用。
     * @param fromStatus Previous status, or undefined for new logs / 原状态，新增日志时为 undefined
     * @param toStatus New status / 新状态
     */
    private onStatusTransition(fromStatus: LogStatus | undefined, toStatus: LogStatus): void {
        if (fromStatus === toStatus) return;
        if (toStatus === 'error') {
            this.failedCount++;
            this.unreadFailedCount++;
            this.notifyFailedCountListeners();
        } else if (fromStatus === 'error') {
            this.failedCount--;
            this.notifyFailedCountListeners();
        }
    }

    /**
     * Get the current unread failed log count.
     * 获取当前未读失败日志数量。
     * @returns Unread failed count / 未读失败数量
     */
    public getUnreadFailedCount(): number {
        return this.unreadFailedCount;
    }

    /**
     * Reset the unread failed count to zero and notify subscribers.
     * 将未读失败计数清零并通知订阅者。
     */
    public markFailedSeen(): void {
        if (this.unreadFailedCount === 0) return;
        this.unreadFailedCount = 0;
        this.notifyFailedCountListeners();
    }

    /**
     * Subscribe to unread failed count updates (invoked immediately with the current value).
     * 订阅未读失败计数变化（订阅时会立即回调一次当前值）。
     * @param listener Callback receiving the unread failed count / 接收未读失败计数的回调函数
     * @returns Unsubscribe function / 取消订阅函数
     */
    public subscribeUnreadFailedCount(listener: (count: number) => void): () => void {
        this.failedCountListeners.add(listener);
        listener(this.unreadFailedCount);
        return () => this.failedCountListeners.delete(listener);
    }

    /**
     * Notify all unread failed count listeners.
     * 通知所有未读失败计数订阅者。
     */
    private notifyFailedCountListeners(): void {
        this.failedCountListeners.forEach(listener => listener(this.unreadFailedCount));
    }

    /**
     * Called right before revealing the log view from the status bar; consumed once when the log
     * view mounts.
     * 状态栏点击“仅看失败”跳转日志视图前调用，日志视图挂载时消费一次。
     */
    public requestOnlyFailedFilter(): void {
        this.pendingOnlyFailedFilter = true;
    }

    /**
     * Read and clear the pending "failed only" filter flag.
     * 读取并清除待消费的“仅看失败”筛选标记。
     * @returns True if the filter should be activated / 若需要激活筛选则返回 true
     */
    public consumePendingOnlyFailedFilter(): boolean {
        const value = this.pendingOnlyFailedFilter;
        this.pendingOnlyFailedFilter = false;
        return value;
    }

    /**
     * Append a new log entry with an auto-generated ID.
     * 使用自动生成的 ID 追加一条新日志记录。
     * @param type Log direction or level type / 日志方向或级别类型
     * @param action Log action name / 日志动作名称
     * @param message Optional log message / 可选日志消息
     * @param status Log status (defaults to 'success') / 日志状态（默认 'success'）
     * @param path Optional vault-relative path / 可选库内相对路径
     * @param vault Optional vault name / 可选库名
     * @param opts Optional persistence flags / 可选持久化配置
     */
    public addLog(type: LogType, action: string, message?: string, status: LogStatus = 'success', path?: string, vault?: string, opts?: { skipPersist?: boolean }) {
        this.addOrUpdateLog({
            id: Math.random().toString(36).substring(2, 11),
            type,
            action,
            message,
            status,
            path,
            vault,
            timestamp: Date.now()
        }, opts);
    }

    /**
     * Record a received WebSocket message into the sync log.
     * 记录接收到的 WebSocket 消息。
     * @param action Message action type / 消息动作类型
     * @param data Message payload / 消息数据
     * @param currentSyncType Current sync type label / 当前同步类型
     */
    public logReceivedMessage(action: string, data: unknown, currentSyncType: string): void {
        // Filter out unnecessary message types from logging.
        // 过滤不需要记录的消息类型。
        const excludedActions = [
            "Pong", "Authorization", "ClientInfo", "FileUploadCheck", "FileChunkDownload", "NoteSyncNeedPush", "FileSyncUpdate", "FileSyncChunkDownload",
            "FolderSyncBatchAck", "NoteSyncBatchAck", "FileSyncBatchAck", "SettingSyncBatchAck",
            "FolderSyncPage", "NoteSyncPage", "FileSyncPage", "SettingSyncPage",
            "FolderSyncPageAck", "NoteSyncPageAck", "FileSyncPageAck", "SettingSyncPageAck"
        ];
        if (excludedActions.includes(action)) {
            return;
        }

        const msgData = data as { 
            data?: { Path?: string; path?: string; Vault?: string; vault?: string; sessionId?: string; SessionID?: string };
            Path?: string; path?: string; Vault?: string; vault?: string; sessionId?: string; SessionID?: string;
            code?: number; message?: string;
        };

        // A successful message is a deletion request, not proof of a local deletion.
        const isDeleteRequest = REMOTE_DELETE_ACTIONS.has(action);
        if (isDeleteRequest && (msgData.code === undefined || (msgData.code > 0 && msgData.code < 300))) return;
        const isError = msgData.code !== undefined && (msgData.code === 0 || msgData.code > 200 || (isDeleteRequest && msgData.code < 0));

        // Extract path information.
        // 提取路径信息。
        const logPath = msgData.data?.Path || msgData.Path || msgData.path || msgData.data?.path;
        // Extract vault information.
        // 提取 Vault 信息。
        const logVault = msgData.Vault || msgData.vault || msgData.data?.Vault || msgData.data?.vault;

        // Adjust action name based on message type.
        // 根据消息类型调整 action 名称。
        let logAction = action;
        const syncTypeActions = ["NoteSync", "FileSync", "SettingSync", "FolderSync", "NoteSyncEnd", "FileSyncEnd", "SettingSyncEnd", "FolderSyncEnd", "SyncEnd"];
        if (syncTypeActions.includes(action)) {
            logAction = `${action}_${currentSyncType}`;
        }

        // Extract sessionId.
        // 提取 sessionId。
        const sessionId = msgData.sessionId || msgData.data?.sessionId || msgData.data?.SessionID;

        if (sessionId) {
            // Determine status from response code.
            // 根据 code 判断状态。
            const hasCode = msgData.code !== undefined;
            let targetStatus: LogStatus = 'pending';
            if (isError) {
                targetStatus = 'error';
            } else if (hasCode) {
                // Keep chunked transfer commands pending even with a code until transfer completes.
                // 对于分片传输类指令，即使有 code 也不立即标记为 success，因为后续还有传输过程。
                if (['FileUpload', 'FileDownload', 'ConfigUpload'].includes(action)) {
                    targetStatus = 'pending';
                } else {
                    targetStatus = 'success';
                }
            }

            // Success path of high-frequency data-stream messages skips disk persistence;
            // error/pending states are unaffected and still persist as before.
            // 高频数据流消息的成功路径跳过磁盘持久化；错误与 pending 状态不受影响，仍照常持久化。
            const skipPersist = HIGH_FREQUENCY_RECEIVE_ACTIONS.has(action) && targetStatus === 'success';
            this.addOrUpdateLog({
                id: sessionId,
                type: 'receive',
                action: logAction,
                status: targetStatus,
                path: logPath,
                vault: logVault,
                message: msgData.message || (msgData.code !== undefined ? formatErrorCodeMessage(msgData.code) : undefined)
            }, { skipPersist });
        } else {
            // Message without a sessionId.
            // 没有 sessionId 的消息。
            const status = isError ? 'error' : 'success';
            const message = msgData.message || (msgData.code !== undefined ? formatErrorCodeMessage(msgData.code) : undefined);
            const skipPersist = HIGH_FREQUENCY_RECEIVE_ACTIONS.has(action) && status === 'success';
            this.addLog('receive', logAction, message, status, logPath, logVault, { skipPersist });
        }
    }

    /**
     * Record a sent WebSocket message into the sync log.
     * 记录发送的 WebSocket 消息。
     * @param action Message action type / 消息动作类型
     * @param data Message payload (object or string) / 消息数据（可能是对象或字符串）
     * @param currentSyncType Current sync type label / 当前同步类型
     */
    public logSentMessage(action: string, data: object | string, currentSyncType: string): void {
        // Filter out unnecessary message types from logging.
        // 过滤不需要记录的消息类型。
        const excludedActions = [
            "Ping", "Authorization", "ClientInfo", "FileUploadCheck", "FileChunkDownload", "NoteSyncNeedPush",
            "FolderSyncBatchAck", "NoteSyncBatchAck", "FileSyncBatchAck", "SettingSyncBatchAck",
            "FolderSyncPage", "NoteSyncPage", "FileSyncPage", "SettingSyncPage",
            "FolderSyncPageAck", "NoteSyncPageAck", "FileSyncPageAck", "SettingSyncPageAck"
        ];
        if (excludedActions.includes(action)) {
            return;
        }

        // Extract path and vault info (only when data is an object).
        // 提取路径和 Vault 信息（仅当 data 是对象时）。
        let logPath: string | undefined = undefined;
        let logVault: string | undefined = undefined;
        if (typeof data === "object" && data !== null) {
            const d = data as { Path?: string, path?: string, Vault?: string, vault?: string, data?: { Path?: string, path?: string, Vault?: string, vault?: string } };
            logPath = d.Path || d.path || d.data?.Path || d.data?.path;
            logVault = d.Vault || d.vault || d.data?.Vault || d.data?.vault;
        }

        // Adjust action name based on message type.
        // 根据消息类型调整 action 名称。
        let logAction = action;
        if (["NoteSync", "FileSync", "SettingSync", "FolderSync"].includes(action)) {
            logAction = `${action}_${currentSyncType}`;
        }

        // Determine status from action: chunked transfer commands start as pending; others are success.
        // 根据 action 类型判断状态：分片传输类指令标记为 pending，其他为 success。
        const targetStatus: LogStatus = ['FileUpload', 'FileDownload', 'ConfigUpload'].includes(action) ? 'pending' : 'success';

        // Extract sessionId.
        // 提取 sessionId。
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

    /**
     * Clear all in-memory logs, reset failure counters, and truncate the log file if configured.
     * 清空所有内存日志、重置失败计数，并在配置了日志文件时清空文件内容。
     */
    public async clearLogs() {
        this.logs.clear();
        this.failedCount = 0;
        this.unreadFailedCount = 0;
        this.notifyFailedCountListeners();
        this.notify();

        // Also clear the log file.
        // 同时清空日志文件。
        if (this.plugin && this.logFilePath) {
            try {
                await this.plugin.app.vault.adapter.write(this.logFilePath, "");
            } catch (e) {
                dumpError("Failed to clear sync log file:", e);
            }
        }
    }

    /**
     * Return all logs ordered newest-first.
     * 返回按最新优先顺序排列的全部日志。
     * @returns Array of sync logs / 同步日志数组
     */
    public getLogs(): SyncLog[] {
        // Map iterates in insertion order (oldest -> newest); reverse to keep newest-first ordering.
        // Map 按插入序（旧到新）迭代，反转后得到与原数组实现一致的“最新在前”顺序。
        return Array.from(this.logs.values()).reverse();
    }

    /**
     * Subscribe to log list updates (invoked immediately with the current snapshot).
     * 订阅日志列表更新（订阅时会立即回调一次当前快照）。
     * @param listener Callback receiving the log list / 接收日志列表的回调函数
     * @returns Unsubscribe function / 取消订阅函数
     */
    public subscribe(listener: (logs: SyncLog[]) => void) {
        this.listeners.add(listener);
        listener(this.getLogs());
        return () => this.listeners.delete(listener);
    }

    /**
     * Deliver the current log snapshot to all subscribers immediately.
     * 立即向所有订阅者派发当前日志快照。
     */
    private doNotify() {
        this.listeners.forEach(listener => listener(this.getLogs()));
    }

    /**
     * Throttled notification: bursts within the window trigger one listener pass while
     * guaranteeing a trailing update with the latest state after the window elapses.
     * 节流合并通知：短时间内多次调用只会触发一次真实的监听器回调，
     * 但保证节流窗口结束后一定会用最新状态再触发一次（trailing）。
     */
    private notify() {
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

    /**
     * Append a formatted log line to the configured log file.
     * 将格式化后的日志行追加写入配置的日志文件。
     * @param log Log entry to persist / 待持久化的日志条目
     */
    private async persistToFile(log: SyncLog) {
        if (!this.plugin || !this.logFilePath) return;

        try {
            const timeStr = safeMoment(log.timestamp).format("YYYY-MM-DD HH:mm:ss");
            const typeStr = log.type.toUpperCase().padEnd(7);
            const categoryStr = log.category.toUpperCase().padEnd(12);
            const statusStr = log.status.toUpperCase().padEnd(8);
            const actionStr = log.action.padEnd(25);
            const pathStr = log.path ? ` [Path: ${log.path}]` : "";
            
            let msgStr = log.message ? ` [Msg: ${log.message.replace(/\n/g, ' ')}]` : "";
            // If it is a sync summary, format the JSON into an easy-to-read text string for the log file.
            // 如果是同步小结，将 JSON 格式化为易读的文本字符串写入文件。
            if (log.category === 'summary' && log.message) {
                try {
                    const stats = JSON.parse(log.message) as SyncSummaryStats;
                    const parts: string[] = [];
                    if (stats.note) parts.push(`Note(up:${stats.note.upload},recv:${stats.note.modify},del:${stats.note.delete})`);
                    if (stats.file) parts.push(`Attachment(up:${stats.file.upload},recv:${stats.file.modify},del:${stats.file.delete})`);
                    if (stats.config) parts.push(`Config(up:${stats.config.upload},recv:${stats.config.modify},del:${stats.config.delete})`);
                    if (stats.folder?.delete) parts.push(`Folder(del:${stats.folder.delete})`);
                    if (stats.alreadyAbsent) parts.push(`Already absent: ${stats.alreadyAbsent}`);
                    const kind = stats.syncType === 'full' ? 'Full' : 'Incremental';
                    msgStr = stats.stalled
                        ? ` [Msg: Sync stalled, restarted (${kind})]`
                        : ` [Msg: Sync completed (${kind}): ${parts.join(', ')}]`;
                } catch {
                    // Fall back to default logic if parsing fails.
                    // 解析失败时使用默认逻辑。
                }
            }

            const line = `[${timeStr}] [${typeStr}] [${categoryStr}] [${statusStr}] ${actionStr}${pathStr}${msgStr}\n`;

            // Append to the log file via the Obsidian vault adapter API.
            // 使用 Obsidian API 追加文件。
            await this.plugin.app.vault.adapter.append(this.logFilePath, line);
        } catch (e) {
            dumpError("Failed to write sync log to file:", e);
        }
    }
}
