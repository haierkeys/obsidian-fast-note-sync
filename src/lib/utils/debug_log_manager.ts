import { formatDiagnostic } from "./redact_log";

/**
 * Singleton in-memory manager for redacted debug log entries and subscriber notifications.
 * 单例内存调试日志管理器，负责保存脱敏后的日志条目并通知订阅者。
 */
export class DebugLogManager {
    private static instance: DebugLogManager;
    private logs: string[] = [];
    private readonly MAX_LOGS = 1000;
    private listeners: Set<(logs: string[]) => void> = new Set();

    /**
     * Creates the singleton instance (private to enforce `getInstance()`).
     * 创建单例实例（私有化以强制通过 `getInstance()` 获取）。
     */
    private constructor() {}

    /**
     * Returns the shared `DebugLogManager` singleton instance.
     * 获取全局唯一的 `DebugLogManager` 单例实例。
     *
     * @returns Singleton manager instance / 单例管理器实例
     * @example
     * ```ts
     * const logger = DebugLogManager.getInstance();
     * ```
     */
    public static getInstance(): DebugLogManager {
        if (!DebugLogManager.instance) {
            DebugLogManager.instance = new DebugLogManager();
        }
        return DebugLogManager.instance;
    }

    /**
     * Redacts credentials, note bodies, and binary payloads on write while preserving
     * Error name/message/stack, so every read path (including copy) is safe by default.
     * 写入日志时即脱敏：token / Bearer / JWT 等凭据会被替换，笔记正文与二进制被省略，
     * Error 的 name / message / stack 保留。这样任何读取日志的出口（含复制）默认安全。
     *
     * @param message Values to format and append as a log entry / 待格式化并追加的日志内容
     * @example
     * ```ts
     * DebugLogManager.getInstance().addLog("Sync started", { count: 3 });
     * ```
     */
    public addLog(...message: unknown[]) {
        const timestamp = new Date().toLocaleTimeString();
        const msg = message.map(m => formatDiagnostic(m)).join(' ');

        this.logs.push(`[${timestamp}] ${msg}`);
        if (this.logs.length > this.MAX_LOGS) {
            this.logs.shift();
        }
        this.notify();
    }

    /**
     * Returns a shallow copy of the buffered log lines.
     * 返回缓存日志行的浅拷贝。
     *
     * @returns Array of formatted log lines / 格式化后的日志行数组
     * @example
     * ```ts
     * const lines = DebugLogManager.getInstance().getLogs();
     * ```
     */
    public getLogs(): string[] {
        return [...this.logs];
    }

    /**
     * Returns a re-redacted snapshot of all buffered logs for export or copying,
     * providing defense-in-depth even though entries are redacted on write.
     * 供导出/复制使用：即便写入时已脱敏，也在出口再返回一份脱敏快照。
     *
     * @returns Array of redacted log lines / 再次脱敏后的日志行数组
     * @example
     * ```ts
     * const safeLines = DebugLogManager.getInstance().getRedactedLogs();
     * ```
     */
    public getRedactedLogs(): string[] {
        return this.logs.map(log => formatDiagnostic(log));
    }

    /**
     * Clears all buffered logs and notifies subscribers.
     * 清空所有缓存日志并通知订阅者。
     *
     * @example
     * ```ts
     * DebugLogManager.getInstance().clearLogs();
     * ```
     */
    public clearLogs() {
        this.logs = [];
        this.notify();
    }

    /**
     * Subscribes to log buffer updates.
     * 订阅日志缓冲变更通知。
     *
     * @param listener Callback invoked with the latest log snapshot / 接收最新日志快照的回调函数
     * @returns Unsubscribe function / 取消订阅函数
     * @example
     * ```ts
     * const unsubscribe = DebugLogManager.getInstance().subscribe((logs) => console.log(logs.length));
     * ```
     */
    public subscribe(listener: (logs: string[]) => void) {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    /**
     * Broadcasts the latest log snapshot to all registered subscribers.
     * 向所有已注册订阅者广播最新日志快照。
     */
    private notify() {
        this.listeners.forEach(l => l(this.getLogs()));
    }
}
