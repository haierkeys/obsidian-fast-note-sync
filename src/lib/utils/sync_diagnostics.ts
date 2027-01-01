import { Platform } from "obsidian";
import { $ } from "../../i18n/lang";

import type FastSync from "../../main";
import { dump } from "../helpers_obsidian_bypass";

/*
 * Sync diagnostics buffer (in-memory only — never persisted or uploaded).
 * 同步诊断缓冲（仅内存，不落盘、不上传）。
 *
 * Only existing upstream runtime fields are recorded: a startup snapshot, recent sync-round
 * summaries, and error/cancel events. Output is built exclusively from whitelisted event kinds
 * plus numeric / boolean / fixed-enum fields; paths, free-form log text, URL parameters, raw
 * exception text and user configuration values are neither stored nor exported. Debug-log
 * redaction is handled separately by `redact_log`.
 *
 * 只记录上游现有运行时字段：启动状态快照、最近几轮同步摘要、失败/取消事件。
 * 输出只由白名单事件类型和数字 / 布尔 / 固定枚举字段拼装，不保存也不导出
 * 文件路径、日志自由文本、URL 参数、异常原文或用户配置值。
 * 脱敏调试日志由 `redact_log` 通道单独负责，两者互不混用。
 */

export type DiagLevel = "info" | "warn" | "error";

export type DiagKind =
    | "StartupState"
    | "StartupStateUnavailable"
    | "SyncRoundSummary"
    | "SyncError"
    | "SyncCancelled";

export type SyncTypeLabel = "full" | "incremental" | "other";

export type LogCategoryLabel = "note" | "attachment" | "config" | "folder" | "summary" | "other";

export interface RoundCounts {
    upload: number;
    modify: number;
    delete: number;
}

export interface RoundSummary {
    syncType: SyncTypeLabel;
    status: "success" | "cancelled" | "error";
    hasChanges: boolean;
    failed: number;
    note: RoundCounts;
    file: RoundCounts;
    config: RoundCounts;
    stalled?: boolean;
}

export interface StartupSnapshot {
    pluginVersion: string;
    isInitSync: boolean;
    cursors: {
        note: number;
        file: number;
        config: number;
        folder: number;
    };
    hashEntries: number;
    conflictedPaths: number;
    pendingNoteModifies: number;
    negotiated: {
        negotiated: boolean;
        chunkUp: number;
        chunkDown: number;
        windowUp: number;
        windowDown: number;
    };
    flags: {
        syncEnabled: boolean;
        manualSyncEnabled: boolean;
        readonlySyncEnabled: boolean;
        configSyncEnabled: boolean;
        offlineDeleteSyncEnabled: boolean;
        cloudPreviewEnabled: boolean;
        logEnabled: "off" | "console" | "internal";
    };
}

export interface SyncLogEventDetail {
    category: LogCategoryLabel;
    conflict: boolean;
    operation?: string;
    source?: "send" | "receive" | "info" | "error";
}

export type DiagDetail = StartupSnapshot | RoundSummary | SyncLogEventDetail;

export interface DiagEntry {
    time: number;
    level: DiagLevel;
    kind: DiagKind;
    detail?: DiagDetail;
}

const MAX_ENTRIES = 300;
const MAX_ROUND_SUMMARIES = 5;

let entries: DiagEntry[] = [];
let startupState: StartupSnapshot | null = null;
let roundSummaries: RoundSummary[] = [];

/**
 * Accepts only non-negative finite numbers and normalizes them to integers; all other values become `0`.
 * 仅接受非负有限数字，统一转为非负整数；其余一律归零。
 *
 * @param value Raw numeric candidate / 原始数值候选
 * @returns Non-negative safe integer / 非负安全整数
 */
function toCount(value: unknown): number {
    const num = typeof value === "number"
        ? value
        : typeof value === "string" && value.trim() !== ""
            ? Number(value)
            : NaN;
    if (!Number.isFinite(num) || num <= 0) return 0;
    return Math.min(Math.floor(num), Number.MAX_SAFE_INTEGER);
}

/**
 * Allows only dotted numeric versions with short suffixes so arbitrary text never enters diagnostics.
 * 版本号仅允许数字点号与短后缀，避免任意文本进入输出。
 *
 * @param value Raw version string / 原始版本号值
 * @returns Validated version string or `"n/a"` / 校验后的版本号或 `"n/a"`
 */
function toVersion(value: unknown): string {
    return typeof value === "string" && /^[0-9]+(?:\.[0-9]+){0,3}(?:[-+][0-9A-Za-z.-]{1,20})?$/.test(value)
        ? value
        : "n/a";
}

/**
 * Normalizes a sync type label to the fixed enum.
 * 将同步类型标签标准化为固定枚举值。
 *
 * @param value Raw sync type / 原始同步类型
 * @returns Normalized `SyncTypeLabel` / 标准化后的 `SyncTypeLabel`
 */
function toSyncType(value: unknown): SyncTypeLabel {
    return value === "full" || value === "incremental" ? value : "other";
}

/**
 * Normalizes a log level value to the fixed enum.
 * 将日志级别标准化为固定枚举值。
 *
 * @param value Raw log level setting / 原始日志级别设置
 * @returns Normalized log level / 标准化后的日志级别
 */
function toLogLevel(value: unknown): "off" | "console" | "internal" {
    return value === "console" || value === "internal" ? value : "off";
}

/**
 * Converts an unknown value to a strict boolean (`value === true`).
 * 将未知值严格转换为布尔标志（`value === true`）。
 *
 * @param value Raw flag value / 原始标志值
 * @returns True only when strictly `true` / 仅当严格等于 `true` 时返回 true
 */
function toFlag(value: unknown): boolean {
    return value === true;
}

/**
 * Extracts sanitized upload/modify/delete counts from an unknown object.
 * 从未知对象中提取经校验的 upload/modify/delete 计数。
 *
 * @param value Raw counts object / 原始计数对象
 * @returns Sanitized `RoundCounts` / 校验后的 `RoundCounts`
 */
function toRoundCounts(value: unknown): RoundCounts {
    const source = value && typeof value === "object" ? value as Record<string, unknown> : {};
    return {
        upload: toCount(source.upload),
        modify: toCount(source.modify),
        delete: toCount(source.delete),
    };
}

/**
 * Extracts only whitelisted numeric, boolean, and enum fields from a `SyncSummary` JSON string.
 * 只从 `SyncSummary` JSON 中取允许的数值 / 布尔 / 枚举字段，其他字段全部丢弃。
 *
 * @param message Raw JSON message payload / 原始 JSON 消息内容
 * @param status Round completion status / 同步轮次完成状态
 * @returns Sanitized `RoundSummary` object / 校验后的 `RoundSummary` 对象
 */
function parseRoundSummary(message: unknown, status: "success" | "cancelled" | "error"): RoundSummary {
    let parsed: Record<string, unknown> = {};
    if (typeof message === "string") {
        try {
            const value = JSON.parse(message) as unknown;
            if (value && typeof value === "object" && !Array.isArray(value)) {
                parsed = value as Record<string, unknown>;
            }
        } catch {
            parsed = {};
        }
    }
    return {
        syncType: toSyncType(parsed.syncType),
        status,
        hasChanges: toFlag(parsed.hasChanges),
        failed: toCount(parsed.failed),
        note: toRoundCounts(parsed.note),
        file: toRoundCounts(parsed.file),
        config: toRoundCounts(parsed.config),
        ...(parsed.stalled === true ? { stalled: true } : {}),
    };
}

/**
 * Maps a raw sync action name to a fixed diagnostic category label.
 * 将原始同步动作名映射为固定诊断类别标签。
 *
 * @param action Raw action name / 原始动作名称
 * @returns Fixed `LogCategoryLabel` / 固定的 `LogCategoryLabel`
 */
function classifyCategory(action: unknown): LogCategoryLabel {
    if (typeof action !== "string") return "other";
    if (action === "SyncSummary") return "summary";
    if (action.startsWith("Note")) return "note";
    if (action.startsWith("File")) return "attachment";
    if (action.startsWith("Setting") || action.startsWith("Config")) return "config";
    if (action.startsWith("Folder")) return "folder";
    return "other";
}

/**
 * Appends a diagnostic entry while evicting the oldest `info` entry first when over capacity.
 * 追加一条诊断记录；超限时优先淘汰最早的 `info` 条目。
 *
 * @param level Entry severity level / 条目严重级别
 * @param kind Fixed diagnostic event kind / 固定诊断事件类型
 * @param detail Optional structured detail payload / 可选的结构化详情
 */
function append(level: DiagLevel, kind: DiagKind, detail?: DiagDetail): void {
    const entry: DiagEntry = { time: Date.now(), level, kind };
    if (detail !== undefined) entry.detail = detail;
    entries.push(entry);
    if (entries.length > MAX_ENTRIES) {
        // Evict the oldest info first; only when none remains, evict the oldest entry
        // (warn and error are treated equally and outlive info).
        // 超限时先淘汰最早的一条 info，没有 info 才淘汰最早的一条（warn / error 同等对待）。
        const infoIndex = entries.findIndex(item => item.level === "info");
        entries.splice(infoIndex >= 0 ? infoIndex : 0, 1);
    }
}

/**
 * Mirrors error/cancelled `SyncLog` entries using fixed category labels only (never raw
 * action, message, or path); reduces `SyncSummary` to whitelisted numeric/boolean fields.
 * The diagnostics buffer never writes back to `SyncLog`.
 * SyncLog 中 error / cancelled 条目只转存固定类别（不含 action 原文、message、path）；
 * SyncSummary 只转存白名单数字/开关摘要。诊断缓冲自身不回写 SyncLog。
 *
 * @param log SyncLog entry to mirror / 待镜像转存的 SyncLog 条目
 * @example
 * ```ts
 * mirrorSyncLog({ action: "NoteModify", status: "error" })
 * ```
 */
export function mirrorSyncLog(log: { action?: unknown; status?: unknown; message?: unknown; type?: unknown } | null | undefined): void {
    if (!log) return;
    if (log.action === "SyncSummary") {
        // Preserve error-level SyncSummary entries (e.g. stall watchdog restarts).
        // 保留停滞看门狗等发出的 error 级 SyncSummary。
        if (log.status !== "success" && log.status !== "cancelled" && log.status !== "error") return;
        const summary = parseRoundSummary(log.message, log.status);
        const level: DiagLevel =
            summary.status === "error"
                ? "error"
                : summary.status === "cancelled" || summary.failed > 0
                    ? "warn"
                    : "info";
        append(level, "SyncRoundSummary", summary);
        roundSummaries.push(summary);
        if (roundSummaries.length > MAX_ROUND_SUMMARIES) {
            roundSummaries.splice(0, roundSummaries.length - MAX_ROUND_SUMMARIES);
        }
        return;
    }
    if (log.status !== "error" && log.status !== "cancelled") return;
    const level: DiagLevel = log.status === "error" ? "error" : "warn";
    const action = typeof log.action === "string" ? log.action : "";
    const detail: SyncLogEventDetail = {
        category: classifyCategory(action),
        conflict: /Conflict$/.test(action),
        // Only retain a fixed verb, never the raw action or an arbitrary suffix.
        // 仅保留固定动词，绝不复制原始动作或任意后缀。
        operation: /^(?:Note|File|Setting|Config|Folder)(Rename|Delete|Modify|Upload|Download|Sync)(?:Ack|Conflict)?$/.exec(action)?.[1],
        source: log.type === "send" || log.type === "receive" || log.type === "info" || log.type === "error" ? log.type : undefined,
    };
    append(level, log.status === "error" ? "SyncError" : "SyncCancelled", detail);
}

/**
 * Records a startup state snapshot once before `reloadServices`, collecting only numeric,
 * flag, and version summaries from existing fields — never vault names, paths, URLs, or config text.
 * A collection failure records a fixed event kind without raw exception text.
 * 启动状态快照（调用一次，在 `reloadServices` 之前）。只采集上游已有字段中的数字/开关/版本摘要，
 * 不取库名、路径、地址或配置原文。采集失败也只记固定事件类型，不记录异常原文。
 *
 * @param p FastSync plugin instance / FastSync 插件实例
 * @example
 * ```ts
 * recordStartupState(plugin)
 * ```
 */
export function recordStartupState(p: FastSync): void {
    try {
        const persisted = (k: Parameters<typeof p.localStorageManager.getMetadata>[0]) => p.localStorageManager.getMetadata(k);
        const hashStats = p.fileHashManager?.getStats?.() ?? { totalFiles: 0 };
        const state: StartupSnapshot = {
            pluginVersion: toVersion(p.manifest?.version),
            isInitSync: toFlag(persisted("isInitSync")),
            cursors: {
                note: toCount(persisted("lastNoteSyncTime")),
                file: toCount(persisted("lastFileSyncTime")),
                config: toCount(persisted("lastConfigSyncTime")),
                folder: toCount(persisted("lastFolderSyncTime")),
            },
            hashEntries: toCount(hashStats.totalFiles),
            conflictedPaths: toCount(p.syncState?.conflictedPaths?.size),
            pendingNoteModifies: toCount(p.syncState?.pendingNoteModifies?.size),
            negotiated: {
                negotiated: toFlag(p.syncState?.negotiated),
                chunkUp: toCount(p.syncState?.syncUpChunkNum),
                chunkDown: toCount(p.syncState?.syncDownChunkNum),
                windowUp: toCount(p.syncState?.pipelineWindowUp),
                windowDown: toCount(p.syncState?.pipelineWindowDown),
            },
            flags: {
                syncEnabled: toFlag(p.settings?.syncEnabled),
                manualSyncEnabled: toFlag(p.settings?.manualSyncEnabled),
                readonlySyncEnabled: toFlag(p.settings?.readonlySyncEnabled),
                configSyncEnabled: toFlag(p.settings?.configSyncEnabled),
                offlineDeleteSyncEnabled: toFlag(p.settings?.offlineDeleteSyncEnabled),
                cloudPreviewEnabled: toFlag(p.settings?.cloudPreviewEnabled),
                logEnabled: toLogLevel(p.settings?.logEnabled),
            },
        };
        startupState = state;
        append("info", "StartupState");
    } catch {
        append("warn", "StartupStateUnavailable");
    }
}

/**
 * Read live state only on request. Missing or inaccessible fields are unknown, not zero.
 * 仅在用户请求时读取当前状态，缺失或不可访问的字段保留为未知。
 */
function currentState(p: FastSync) {
    function flag(get: () => unknown) {
        try {
            const value = get();
            return typeof value === "boolean" ? value : null;
        } catch { return null; }
    }
    function count(get: () => unknown) {
        try {
            const value = get();
            return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
        } catch { return null; }
    }
    return {
        connected: flag(() => p.websocket?.isConnected()),
        authenticated: flag(() => p.websocket?.isAuth),
        registered: flag(() => p.websocket?.isRegister),
        syncing: flag(() => p.syncState?.isSyncing),
        syncEnabled: flag(() => p.settings?.syncEnabled),
        manual: flag(() => p.settings?.manualSyncEnabled),
        readOnly: flag(() => p.settings?.readonlySyncEnabled),
        configEnabled: flag(() => p.settings?.configSyncEnabled),
        noteConflicts: count(() => p.syncState?.conflictedPaths?.size),
        pending: {
            note: count(() => p.syncState?.pendingNoteModifies?.size),
            attachment: count(() => p.syncState?.pendingUploadHashes?.size),
            config: count(() => p.syncState?.pendingConfigModifies?.size),
            noteRename: count(() => p.syncState?.pendingNoteRenames?.size),
            fileRename: count(() => p.syncState?.pendingFileRenames?.length),
            noteDelete: count(() => p.syncState?.pendingNoteDeleteAcks?.size),
            fileDelete: count(() => p.syncState?.pendingFileDeleteAcks?.size),
            configDelete: count(() => p.syncState?.pendingConfigDeleteAcks?.size),
        },
    };
}

/**
 * Build the same allowlisted snapshot for the clipboard and the feedback preview.
 * 为剪贴板和反馈预览生成同一份白名单快照，区分当前状态和最近完成的轮次。
 * @param p FastSync plugin instance / 插件实例
 * @param feedback Include optional prompts for the user / 附加可选的用户反馈模板
 */
export function buildSyncReport(p: FastSync, feedback = false) {
    const current = currentState(p);
    const latest = roundSummaries[roundSummaries.length - 1];
    const notes: string[] = [];
    if (current.connected === false) notes.push($("diag.offline"));
    else if (current.connected && current.authenticated === false) notes.push($("diag.auth"));
    if (current.syncEnabled === false) notes.push($("diag.disabled"));
    if (current.manual) notes.push($("diag.manual"));
    if (current.readOnly) notes.push($("diag.readonly"));
    if (current.noteConflicts) notes.push($("diag.conflicts"));
    if (latest?.stalled) notes.push($("diag.stalled"));
    else if (latest && (latest.failed || latest.status !== "success")) {
        const status = { success: "ui.status.completed", cancelled: "ui.status.cancelled", error: "ui.status.failed" } as const;
        notes.push($("diag.round", { status: $(status[latest.status]), failed: latest.failed }));
    }
    if (!notes.length) notes.push($("diag.uncertain"));
    const prompts = feedback
        ? [$("diag.prompt"), ...[$("diag.expect"), $("diag.actual"), $("diag.steps")].map(line => "- " + line), ""]
        : [];
    const appVersion = toVersion((p.app as unknown as { version?: unknown })?.version);
    const platform = Platform.isMobile ? (Platform.isIosApp ? "iOS" : "Android") : Platform.isMacOS ? "macOS" : Platform.isWin ? "Windows" : Platform.isLinux ? "Linux" : "desktop";
    const lines = [
        ...prompts,
        ...notes.map(line => feedback ? "- " + line : line),
        ...(feedback ? ["", "```text"] : []),
        `Captured: ${new Date().toISOString()}`,
        `Plugin: ${toVersion(p.manifest?.version)}`,
        `Obsidian: ${appVersion} (${platform})`,
        `Current: ${JSON.stringify(current)}`,
        `Startup: ${startupState ? JSON.stringify(startupState) : "none"}`,
        `Rounds (last ${roundSummaries.length}):`,
        ...roundSummaries.map(summary => `- ${JSON.stringify(summary)}`),
        `Diagnostics (${entries.length}):`,
        ...entries.map(entry => {
            const time = new Date(entry.time).toISOString();
            const detail = entry.detail === undefined ? " n/a" : ` ${JSON.stringify(entry.detail)}`;
            return `${time} ${entry.level} ${entry.kind}${detail}`;
        }),
        ...(feedback ? ["```"] : []),
    ];
    return { text: lines.join("\n"), summary: notes.join("\n") };
}

/**
 * Builds plain-text diagnostics containing versions, platform, startup snapshot, last 5 rounds,
 * and diagnostic entries. Every field comes from whitelisted numbers, flags, or fixed enums —
 * no paths, free text, URL parameters, or raw exception text.
 * 复制用纯文本：版本、平台、启动状态快照、最近 5 轮摘要、诊断条目。
 * 全部字段来自白名单数字/开关/固定枚举，不含路径、自由文本、URL 参数或异常原文。
 *
 * @param p FastSync plugin instance / FastSync 插件实例
 * @returns Formatted plain-text diagnostics report / 格式化后的纯文本诊断报告
 * @example
 * ```ts
 * const report = buildSyncDiagnosticsText(plugin)
 * ```
 */
export function buildSyncDiagnosticsText(p: FastSync): string {
    return buildSyncReport(p).text;
}

/**
 * Copies the formatted diagnostics text to the clipboard without showing a notice.
 * 复制诊断文本到剪贴板；失败返回 `false`（不弹提示，交给调用方处理）。
 *
 * @param p FastSync plugin instance / FastSync 插件实例
 * @returns Promise resolving to `true` on success or `false` on failure / 复制成功返回 `true`，失败返回 `false`
 * @example
 * ```ts
 * const copied = await copySyncDiagnostics(plugin)
 * ```
 */
export async function copySyncDiagnostics(p: FastSync): Promise<boolean> {
    try {
        await navigator.clipboard.writeText(buildSyncDiagnosticsText(p));
        return true;
    } catch {
        dump("SyncDiagnostics: copy failed");
        return false;
    }
}
