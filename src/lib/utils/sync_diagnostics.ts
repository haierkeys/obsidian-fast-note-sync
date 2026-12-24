import { Platform } from "obsidian";

import type FastSync from "../../main";
import { dump } from "../helpers_obsidian_bypass";

/**
 * 同步诊断缓冲（仅内存，不落盘、不上传）。
 * Sync diagnostics buffer (in-memory only — never persisted or uploaded).
 *
 * 只记录上游现有运行时字段：启动状态快照、最近几轮同步摘要、失败/取消事件。
 * 输出只由白名单事件类型和数字 / 布尔 / 固定枚举字段拼装，不保存也不导出
 * 文件路径、日志自由文本、URL 参数、异常原文或用户配置值。
 * 脱敏调试日志由 redact_log 通道单独负责，两者互不混用。
 *
 * Only existing upstream runtime fields are recorded: a startup snapshot, recent sync-round
 * summaries, and error/cancel events. Output is built exclusively from whitelisted event kinds
 * plus numeric / boolean / fixed-enum fields; paths, free-form log text, URL parameters, raw
 * exception text and user configuration values are neither stored nor exported. Debug-log
 * redaction is handled separately by redact_log.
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

/** 仅接受非负有限数字，统一转为非负整数；其余一律归零 */
function toCount(value: unknown): number {
    const num = typeof value === "number"
        ? value
        : typeof value === "string" && value.trim() !== ""
            ? Number(value)
            : NaN;
    if (!Number.isFinite(num) || num <= 0) return 0;
    return Math.min(Math.floor(num), Number.MAX_SAFE_INTEGER);
}

/** 版本号仅允许数字点号与短后缀，避免任意文本进入输出 */
function toVersion(value: unknown): string {
    return typeof value === "string" && /^[0-9]+(?:\.[0-9]+){0,3}(?:[-+][0-9A-Za-z.-]{1,20})?$/.test(value)
        ? value
        : "n/a";
}

function toSyncType(value: unknown): SyncTypeLabel {
    return value === "full" || value === "incremental" ? value : "other";
}

function toLogLevel(value: unknown): "off" | "console" | "internal" {
    return value === "console" || value === "internal" ? value : "off";
}

function toFlag(value: unknown): boolean {
    return value === true;
}

function toRoundCounts(value: unknown): RoundCounts {
    const source = value && typeof value === "object" ? value as Record<string, unknown> : {};
    return {
        upload: toCount(source.upload),
        modify: toCount(source.modify),
        delete: toCount(source.delete),
    };
}

/** 只从 SyncSummary JSON 中取允许的数值 / 布尔 / 枚举字段，其他字段全部丢弃 */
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

function classifyCategory(action: unknown): LogCategoryLabel {
    if (typeof action !== "string") return "other";
    if (action === "SyncSummary") return "summary";
    if (action.startsWith("Note")) return "note";
    if (action.startsWith("File")) return "attachment";
    if (action.startsWith("Setting") || action.startsWith("Config")) return "config";
    if (action.startsWith("Folder")) return "folder";
    return "other";
}

function append(level: DiagLevel, kind: DiagKind, detail?: DiagDetail): void {
    const entry: DiagEntry = { time: Date.now(), level, kind };
    if (detail !== undefined) entry.detail = detail;
    entries.push(entry);
    if (entries.length > MAX_ENTRIES) {
        // 超限时先淘汰最早的一条 info，没有 info 才淘汰最早的一条（warn / error 同等对待）
        // Evict the oldest info first; only when none remains, evict the oldest entry
        // (warn and error are treated equally and outlive info)
        const infoIndex = entries.findIndex(item => item.level === "info");
        entries.splice(infoIndex >= 0 ? infoIndex : 0, 1);
    }
}

/**
 * SyncLog 中 error / cancelled 条目只转存固定类别（不含 action 原文、message、path）；
 * SyncSummary 只转存白名单数字/开关摘要。诊断缓冲自身不回写 SyncLog。
 *
 * Mirror error / cancelled SyncLog entries using fixed category labels only (never the raw
 * action, message or path); SyncSummary is reduced to whitelisted numeric/boolean fields.
 * The diagnostics buffer never writes back to SyncLog.
 */
export function mirrorSyncLog(log: { action?: unknown; status?: unknown; message?: unknown } | null | undefined): void {
    if (!log) return;
    if (log.action === "SyncSummary") {
        // 保留停滞看门狗等发出的 error 级 SyncSummary / Preserve error-level SyncSummary entries (e.g. stall restarts)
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
    };
    append(level, log.status === "error" ? "SyncError" : "SyncCancelled", detail);
}

/**
 * 启动状态（调用一次，在 reloadServices 之前）。只采集上游已有字段中的数字/开关/版本摘要，
 * 不取库名、路径、地址或配置原文。采集失败也只记固定事件类型，不记录异常原文。
 * Startup snapshot (called once before reloadServices): only numeric/flag/version summaries from
 * existing upstream fields — no vault name, path, address or config text. A collection failure
 * records a fixed event kind without raw exception text.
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
 * 复制用纯文本：版本、平台、启动状态快照、最近 5 轮摘要、诊断条目。
 * 全部字段来自白名单数字/开关/固定枚举，不含路径、自由文本、URL 参数或异常原文。
 * Plain text for copy: versions, platform, startup snapshot, last 5 rounds and diagnostic entries.
 * Every field comes from whitelisted numbers/flags/fixed enums; no paths, free text, URL
 * parameters or raw exception text.
 */
export function buildSyncDiagnosticsText(p: FastSync): string {
    const appVersion = toVersion((p.app as unknown as { version?: unknown })?.version);
    const platform = Platform.isMobile ? (Platform.isIosApp ? "iOS" : "Android") : Platform.isMacOS ? "macOS" : Platform.isWin ? "Windows" : Platform.isLinux ? "Linux" : "desktop";
    const lines = [
        `Plugin: ${toVersion(p.manifest?.version)}`,
        `Obsidian: ${appVersion} (${platform})`,
        `Startup: ${startupState ? JSON.stringify(startupState) : "none"}`,
        `Rounds (last ${roundSummaries.length}):`,
        ...roundSummaries.map(summary => `- ${JSON.stringify(summary)}`),
        `Diagnostics (${entries.length}):`,
        ...entries.map(entry => {
            const time = new Date(entry.time).toISOString();
            const detail = entry.detail === undefined ? " n/a" : ` ${JSON.stringify(entry.detail)}`;
            return `${time} ${entry.level} ${entry.kind}${detail}`;
        }),
    ];
    return lines.join("\n");
}

/** 复制诊断文本；失败返回 false（不弹提示，交给调用方） / Copy; false on failure */
export async function copySyncDiagnostics(p: FastSync): Promise<boolean> {
    try {
        await navigator.clipboard.writeText(buildSyncDiagnosticsText(p));
        return true;
    } catch {
        dump("SyncDiagnostics: copy failed");
        return false;
    }
}
