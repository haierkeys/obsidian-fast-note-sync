import { testConnection } from "../lib/ui/connection_test";
import { recoveryFor } from "../lib/ui/log_recovery";
import { eventIcon, oneWayLabel } from "../lib/ui/sync_labels";
import { ItemView, WorkspaceLeaf, moment, Platform, MenuItem, Menu, TFile, FileView, normalizePath } from "obsidian";
import { createRoot, Root } from "react-dom/client";
import * as React from "react";

const safeMoment = moment as unknown as (inp?: unknown) => { format(format: string): string };

import { SyncLogManager, SyncLog, type LogFilterRequest } from "../lib/sync/sync_log_manager";
import { startupSync } from "../lib/sync/operator";
import { MenuItemWithDom, MenuItemWithInternal } from "../lib/utils/types";
import { MenuToggleController } from "../lib/ui/menu_toggle";
import { countSyncedFiles, groupAutomatic, isFailedLog, LogGroup, logFilterCounts, logRows, pinRealtimeGroup, summaryStatusTone } from "../lib/ui/log_rows";
import { $, logActionLabel, logMessageLabel } from "../i18n/lang";
import { LucideIcon } from "./note-history/lucide-icon";
import { NoteHistoryModal } from "./note-history/history-modal";
import { ConfirmModal } from "./confirm-modal";
import { FixRenameModal } from "./fix-rename-modal";
import { AddLogRuleModal } from "./add-log-rule-modal";
import { dumpError, needsPortableFileNameFix, showSyncNotice } from "../lib/utils/helpers";
import FastSync from "../main";


export const SYNC_LOG_VIEW_TYPE = "fns-sync-log-view";

export class SyncLogView extends ItemView {
    root: Root | null = null;
    plugin: FastSync;

    constructor(leaf: WorkspaceLeaf, plugin: FastSync) {
        super(leaf);
        this.plugin = plugin;
    }

    getViewType(): string {
        return SYNC_LOG_VIEW_TYPE;
    }

    getDisplayText(): string {
        return $("ui.log.title");
    }

    getIcon(): string {
        return "arrow-down-up";
    }

    async onOpen() {
        if (this.root) {
            this.root.unmount();
            this.root = null;
        }
        this.root = createRoot(this.containerEl.children[1]);
        this.root.render(
            <SyncLogComponent plugin={this.plugin} viewLeaf={this.leaf} />
        );
    }

    async onClose() {
        if (this.root) {
            this.root.unmount();
            this.root = null;
        }
    }
}

function filterMenuTitle(doc: Document, label: string, count: number) {
    if (!count) return label;
    const title = doc.createDocumentFragment();
    title.append(label);
    title.createSpan({ cls: "fns-sync-log-filter-count", text: String(count) });
    return title;
}

function FilterGroupLabel({ label, count }: { label: string; count: number }) {
    return <div className="fns-log-filter-label">
        {label}
        {count > 0 && <span className="fns-sync-log-filter-count">{count}</span>}
    </div>;
}

interface SyncSummaryStats {
    direction?: "push" | "pull";
    syncType?: string;
    hasChanges?: boolean;
    stalled?: boolean;
    failed?: number;
    foldersDeleted?: number;
    note?: { upload: number; modify: number; delete: number };
    file?: { upload: number; modify: number; delete: number };
    config?: { upload: number; modify: number; delete: number };
}

const LocalClientName = React.createContext("");

type LogBehavior = "upload" | "download" | "delete" | "rename" | "conflict";

const CATEGORY_ICONS: Record<string, string> = {
    note: "notebook-text",
    attachment: "paperclip",
    folder: "folder",
    config: "file-cog",
    other: "circle-ellipsis",
};
const TYPE_ICONS: Record<string, string> = {
    send: "send",
    receive: "inbox",
};

/**
 * 将同步日志归类为行为（上传 / 下载 / 删除 / 重命名 / 冲突）
 * Classify a sync log into an action behavior (upload/download/delete/rename/conflict)
 */
function getLogBehavior(log: SyncLog): LogBehavior | "other" {
    const action = log.action;
    if (/Conflict/i.test(action)) return "conflict";
    if (/Delete|Clear/i.test(action)) return "delete";
    if (/Rename/i.test(action)) return "rename";
    if (/Upload|NeedPush|RePush/i.test(action)) return "upload";
    if (/Download/i.test(action)) return "download";
    if (/Sync(?:Modify|Mtime|Update)/i.test(action)) return "download";
    if (/Modify|Update|Mtime/i.test(action)) {
        if (log.type === "receive" && !/Ack$/i.test(action)) return "download";
        return "upload";
    }
    if (log.type === "send") return "upload";
    if (log.type === "receive") return "download";
    return "other";
}

function LogDevice({ log }: { log: SyncLog }) {
    const localName = React.useContext(LocalClientName);
    const name = log.clientName?.trim() || log.latestDevice;
    if (!name) return null;
    const remote = localName && name !== localName;
    return <div className={remote ? "fns-log-device is-remote" : "fns-log-device"} title={name}>
        <span className="fns-log-from">{log.clientName ? $("ui.log.device_from") : $("ui.log.device_latest")}</span>
        <LucideIcon icon="monitor-smartphone" size={12} /><bdi>{name}</bdi>
    </div>;
}

function LogTime({ timestamp }: { timestamp: number }) {
    return <time className="fns-sync-log-time">{safeMoment(timestamp).format("HH:mm:ss")}</time>;
}

type SummaryCategory = "note" | "attachment" | "config" | "folder";

function SummaryLabel({ category }: { category: SummaryCategory }) {
    return <span className="fns-summary-label">
        <span aria-hidden="true" className={`fns-summary-icon is-${category}`}>
            <LucideIcon icon={CATEGORY_ICONS[category]} size={14} />
        </span>
        <span>{$(`ui.log.category_${category}`)}</span>
    </span>;
}

function TimelineMarker({ log }: { log: SyncLog }) {
    return <span className="fns-timeline-marker" aria-hidden="true"><LucideIcon icon={eventIcon(log)} size={14} /></span>;
}

function LogActionIcon({ log }: { log: SyncLog }) {
    return <span className={`fns-log-action-icon fns-log-action-icon-${log.category}`} aria-hidden="true">
        <LucideIcon icon={CATEGORY_ICONS[log.category] ?? "file-text"} size={14} />
    </span>;
}

/**
 * 日志卡片底部的文件/路径操作（历史版本 / 重命名 / 加入规则 / 放回收站）
 * File/path actions at the bottom-left of each log card (version history / rename / add to rules / move to trash)
 */
const LogFileFooter = ({ log, plugin }: { log: SyncLog; plugin: FastSync }) => {
    const rawPath = log.path?.trim() || "";
    if (!rawPath) return <LogDevice log={log} />;

    const isFileLog = ["note", "attachment", "config"].includes(log.category);
    const path = normalizePath(rawPath);
    const isMarkdown = path.toLowerCase().endsWith(".md");

    const isDeleteAction = log.action.toLowerCase().includes("delete");
    const canHistory = isFileLog && isMarkdown;
    const canTrash = isFileLog && (log.category === "note" || log.category === "attachment");
    const canRename = isFileLog && (log.category === "note" || log.category === "attachment") && !isDeleteAction;
    const needsFixRename = canRename && needsPortableFileNameFix(path);

    const openHistory = (event: React.MouseEvent) => {
        event.stopPropagation();

        if (!isMarkdown) {
            showSyncNotice($("ui.history.md_only"), 2500);
            return;
        }
        new NoteHistoryModal(plugin.app, plugin, path).open();
    };

    const moveToTrash = (event: React.MouseEvent) => {
        event.stopPropagation();
        const file = plugin.app.vault.getFileByPath(path);
        if (!(file instanceof TFile)) {
            showSyncNotice($("ui.log.file_not_found"), 2500);
            return;
        }
        new ConfirmModal(
            plugin.app,
            $("ui.log.action_trash"),
            $("ui.log.trash_confirm_message", { path }),
            () => {
                void (async () => {
                    try {
                        await plugin.app.fileManager.trashFile(file);
                        showSyncNotice($("ui.log.trash_success"), 2500);
                    } catch (error) {
                        dumpError("Failed to move file to trash from sync log:", error);
                        showSyncNotice($("ui.log.trash_failed"), 2500);
                    }
                })();
            },
            $("ui.log.action_trash"),
            $("ui.button.cancel")
        ).open();
    };

    const openRename = (event: React.MouseEvent) => {
        event.stopPropagation();
        new FixRenameModal(
            plugin,
            path,
            log.category as "note" | "attachment",
            needsFixRename ? "fix" : "rename"
        ).open();
    };

    const openAddRule = (event: React.MouseEvent) => {
        event.stopPropagation();
        new AddLogRuleModal(plugin, rawPath, log.category).open();
    };

    return (
        <div className="fns-sync-log-footer">
            <div className="fns-sync-log-actions">
                {canHistory && (
                    <button
                        type="button"
                        className="fns-sync-log-action-btn"
                        title={$("ui.log.action_history")}
                        aria-label={$("ui.log.action_history")}
                        onClick={openHistory}
                    >
                        <LucideIcon icon="history" size={12} />
                    </button>
                )}
                {canRename && (
                    <button
                        type="button"
                        className="fns-sync-log-action-btn"
                        title={needsFixRename ? $("ui.log.action_rename_fix") : $("ui.log.action_rename")}
                        aria-label={needsFixRename ? $("ui.log.action_rename_fix") : $("ui.log.action_rename")}
                        onClick={openRename}
                    >
                        <LucideIcon icon={needsFixRename ? "wrench" : "pencil"} size={12} />
                    </button>
                )}
                <button
                    type="button"
                    className="fns-sync-log-action-btn"
                    title={$("ui.log.action_add_rule")}
                    aria-label={$("ui.log.action_add_rule")}
                    onClick={openAddRule}
                >
                    <LucideIcon icon="list-plus" size={12} />
                </button>
                {canTrash && (
                    <button
                        type="button"
                        className="fns-sync-log-action-btn is-danger"
                        title={$("ui.log.action_trash")}
                        aria-label={$("ui.log.action_trash")}
                        onClick={moveToTrash}
                    >
                        <LucideIcon icon="trash-2" size={12} />
                    </button>
                )}
            </div>
            <LogDevice log={log} />
        </div>
    );
};

type LogJump = (filters: LogFilterRequest) => void;
interface LogPosition {
    filters: LogFilterRequest;
    page: number;
    scroll: number;
    query: string;
    target?: string;
    expanded: Record<string, number>;
}

const SyncSummaryCard = ({ log, jump }: { log: SyncLog; jump: LogJump }) => {
    let stats: SyncSummaryStats;
    try {
        stats = JSON.parse(log.message || '{}') as SyncSummaryStats;
    } catch {
        return null;
    }

    if (!stats) return null;

    const {
        syncType,
        note = { upload: 0, modify: 0, delete: 0 },
        file = { upload: 0, modify: 0, delete: 0 },
        config = { upload: 0, modify: 0, delete: 0 },
        hasChanges,
        stalled
    } = stats;

    // 辅助渲染每一行，如果该类别没有任何变更，则不显示它（符合“只展示有变化的行”）
    // Helper to render each row. If there are no changes in the category, do not display it (matching "only show changed rows")
    const renderRow = (category: SummaryCategory, counts: { upload: number; modify: number; delete: number }) => {
        if (!counts.upload && !counts.modify && !counts.delete) return null;
        const name = $(`ui.log.category_${category}`);
        const badge = (kind: "upload" | "modify" | "delete", count: number, icon: string) => {
            if (!count) return null;
            const behavior = kind === "modify" ? "download" : kind;
            const action = $(`ui.log.behavior_${behavior}`);
            const label = [name, action, count].join(" · ");
            return <button type="button" className={`fns-summary-badge badge-${kind}`} title={label} aria-label={label}
                onClick={() => jump({category, behavior})}>
                <LucideIcon icon={icon} size={13} />{count}
            </button>;
        };
        return (
            <div className="fns-summary-row">
                <button type="button" className="fns-summary-link" onClick={() => jump({category})}>
                    <SummaryLabel category={category} />
                </button>
                <div className="fns-summary-badges">
                    {badge("upload", counts.upload, "cloud-upload")}
                    {badge("modify", counts.modify, "cloud-download")}
                    {badge("delete", counts.delete, "trash-2")}
                </div>
            </div>
        );
    };

    const isStalled = stalled === true;
    const isCancelled = log.status === 'cancelled' || isStalled;
    const isFailed = !isStalled && (log.status === "error" || !!stats.failed);
    const statusTone = summaryStatusTone(log, stats);
    const statusTag = statusTone === "failed"
        ? $("ui.log.summary.status_failed")
        : statusTone === "warning"
        ? $("ui.log.summary.status_warning")
        : $(`ui.log.type_${log.type}`);
    const failureText = stats.failed ? $("ui.log.failed_count", {count: String(stats.failed)}) : $("ui.status.failed");
    const titleText = isStalled
        ? (syncType === 'full'
            ? $("ui.log.summary.title_stalled_full")
            : $("ui.log.summary.title_stalled_inc"))
        : isCancelled
        ? (syncType === 'full' 
            ? ($("ui.log.summary.title_cancelled_full") || "同步已取消 (全量)") 
            : ($("ui.log.summary.title_cancelled_inc") || "同步已取消 (增量)"))
        : (syncType === 'full' 
            ? ($("ui.log.summary.title_full") || "同步完成 (全量)") 
            : ($("ui.log.summary.title_inc") || "同步完成 (增量)"));

    return (
        <div data-log-id={log.id} className={`fns-sync-summary-card ${isFailed ? 'is-failed-card' : ''} ${isCancelled ? 'is-cancelled-card' : ''} ${(!hasChanges || isCancelled) ? 'no-changes-card' : ''}`}>
            <div className={`fns-summary-header ${(hasChanges && !isCancelled) ? 'has-border' : ''}`}>
                <TimelineMarker log={log} />
                <LogTime timestamp={log.timestamp} />
                <div className="fns-summary-title">
                    {isFailed ? <button type="button" className="fns-summary-link" onClick={() => jump({onlyFailed: true})}>{failureText}</button> :
                    <span>{stats.direction ? oneWayLabel(stats.direction, syncType === "incremental") + " · " + $(isCancelled ? "ui.status.cancelled" : "ui.status.completed") : titleText}</span>}
                    {!hasChanges && !isCancelled && !isFailed && (
                        <span style={{ fontSize: '11px', color: 'var(--text-muted)', fontWeight: 'normal', marginLeft: '6px' }}>
                            ({$("ui.log.summary.no_changes") || "无内容变更"})
                        </span>
                    )}
                </div>
                <div className="fns-summary-meta">
                    {log.resolvedAt ? <ResolvedTag log={log} /> : <span className={`fns-summary-type-tag is-${statusTone}`}>{statusTag}</span>}
                </div>
            </div>
            {hasChanges && !isCancelled && (
                <div className="fns-summary-rows">
                    {!!stats.foldersDeleted && renderRow("folder", {upload:0, modify:0, delete:stats.foldersDeleted})}
                    {renderRow("note", note)}
                    {renderRow("attachment", file)}
                    {renderRow("config", config)}
                </div>
            )}
            <LogDevice log={log} />
        </div>
    );
};

const VaultScanningSummaryCard = ({ log }: { log: SyncLog }) => {
    const noteMatch = log.message?.match(/笔记:\s*(\d+)/);
    const fileMatch = log.message?.match(/附件:\s*(\d+)/);
    const configMatch = log.message?.match(/配置:\s*(\d+)/);

    const noteCount = noteMatch ? parseInt(noteMatch[1]) : 0;
    const fileCount = fileMatch ? parseInt(fileMatch[1]) : 0;
    const configCount = configMatch ? parseInt(configMatch[1]) : 0;

    // 根据 action 区分全量和增量并调用新增的翻译键
    // Distinguish between full and incremental action and load new translation keys
    const actionKey = log.action === "VaultScanning_full"
        ? "ui.log.action.VaultScanningSummary_full"
        : "ui.log.action.VaultScanningSummary_incremental";
    const titleText = $(actionKey) || log.action;

    return (
        <div data-log-id={log.id} className="fns-sync-summary-card">
            <div className="fns-summary-header has-border">
                <TimelineMarker log={log} />
                <LogTime timestamp={log.timestamp} />
                <div className="fns-summary-title">
                    <span>{titleText}</span>
                </div>
                <div className="fns-summary-meta">
                    <span className="fns-summary-type-tag">{$(`ui.log.type_${log.type}`)}</span>
                </div>
            </div>
            <div className="fns-summary-rows">
                {([["note", noteCount], ["attachment", fileCount], ["config", configCount]] as const).map(([category, count]) => (
                    <div className="fns-summary-row" key={category}>
                        <SummaryLabel category={category} />
                        <span className="fns-summary-count">{count}</span>
                    </div>
                ))}
            </div>
            <LogDevice log={log} />
        </div>
    );
};

interface SyncProgressState {
    pct: number;
    detail: string;
    phase: 'hash' | 'upload' | 'download' | 'idle';
    visible: boolean;
}

interface SyncProgressPayload {
    pct: number;
    detail: string;
    phase: SyncProgressState['phase'];
}

const SyncProgressBanner = ({ plugin }: { plugin: FastSync }) => {
    const [progress, setProgress] = React.useState<SyncProgressState>({
        pct: plugin.progressTracker.getOverallPct(), detail: plugin.progressTracker.getDetailText(),
        phase: plugin.progressTracker.getPhase(), visible: plugin.isSyncing && plugin.manualLogRound
    });
    const sawActiveRoundRef = React.useRef<boolean>(plugin.isSyncing && plugin.manualLogRound);

    React.useEffect(() => {
        let hideTimer: number | null = null;
        sawActiveRoundRef.current = plugin.isSyncing && plugin.manualLogRound;
        const clearHideTimer = () => {
            if (hideTimer !== null) {
                window.clearTimeout(hideTimer);
                hideTimer = null;
            }
        };

        const handler = (data: SyncProgressPayload) => {
            clearHideTimer();
            if (data.pct === 100) {
                if (!sawActiveRoundRef.current && !plugin.manualLogRound) {
                    setProgress(prev => prev.visible ? { ...prev, visible: false } : prev);
                    return;
                }
                sawActiveRoundRef.current = false;
                setProgress({ ...data, visible: true });
                // Auto-hide 2s after completion / 完成后 2 秒自动隐藏
                hideTimer = window.setTimeout(() => {
                    hideTimer = null;
                    setProgress(prev => ({ ...prev, visible: false }));
                }, 2000);
                return;
            }
            if (!plugin.manualLogRound || data.phase === "idle") {
                sawActiveRoundRef.current = false;
                setProgress(prev => prev.visible ? { ...prev, visible: false } : prev);
                return;
            }
            sawActiveRoundRef.current = true;
            setProgress({ ...data, visible: true });
        };

        const onStatus = (connected: boolean) => {
            if (!connected && !plugin.isSyncing) {
                clearHideTimer();
                sawActiveRoundRef.current = false;
                setProgress(prev => prev.visible ? { ...prev, visible: false } : prev);
            }
        };

        (plugin.app.workspace as unknown as { on: (name: string, cb: (data: SyncProgressPayload) => void) => void })
            .on('fns:sync-progress', handler);
        plugin.websocket.addStatusListener(onStatus);

        return () => {
            clearHideTimer();
            (plugin.app.workspace as unknown as { off: (name: string, cb: (data: SyncProgressPayload) => void) => void })
                .off('fns:sync-progress', handler);
            plugin.websocket.removeStatusListener(onStatus);
        };
    }, [plugin]);

    // Safety net: if a sync aborts via an error path that clears isSyncing without emitting
    // forceComplete, hide the in-progress banner instead of leaving it stuck visible.
    React.useEffect(() => {
        if (!progress.visible || progress.pct >= 100) return;
        const timer = window.setInterval(() => {
            if (!plugin.manualLogRound) {
                sawActiveRoundRef.current = false;
                setProgress(prev => prev.visible && prev.pct < 100 ? { ...prev, visible: false } : prev);
            }
        }, 500);
        return () => window.clearInterval(timer);
    }, [progress.visible, progress.pct, plugin]);

    if (!progress.visible || (progress.pct < 100 && !plugin.manualLogRound)) {
        return null;
    }

    const isComplete = progress.pct === 100;
    const upload = progress.phase === "upload";
    const phaseIcon = isComplete ? "circle-check" : progress.phase === "hash" ? "scan-search" : upload ? "cloud-upload" : "cloud-download";
    const label = isComplete ? "" : progress.phase === "hash"
        ? $(plugin.currentSyncType === "incremental" ? "ui.status.stage_quick_search" : "ui.status.stage_full_search")
        : $("ui.status.stage_syncing");

    return (
        <div className={`fns-mobile-progress-banner${isComplete ? ' is-complete' : ''}`}>
            <div className="fns-mobile-progress-header">
                <LucideIcon icon={phaseIcon} className="fns-mobile-progress-phase" size={14} />
                {label && <span className="fns-progress-label">{label}</span>}
                <div className="fns-mobile-progress-bar-wrap" role="progressbar" aria-label={label} aria-valuenow={progress.pct} aria-valuemin={0} aria-valuemax={100}>
                    <div className="fns-mobile-progress-fill" style={{ width: `${progress.pct}%` }} />
                </div>
                <span className="fns-mobile-progress-pct">{progress.pct}%</span>
            </div>
        </div>
    );
};

function rowTitle(log: SyncLog, developer: boolean) {
    if (log.action === "ConfigAppliedScan") return $("setting.sync.from_scan");
    if (log.action === "ConfigAppliedLive") return $("setting.sync.from_live");
    if (log.action === "PeerApplied") return $("setting.sync.peer_applied");
    if (log.status === "success" && /^(NoteModify|FileUpload|SettingModify)Ack$/.test(log.action)) {
        return $("setting.sync.server_ack") + " · " + logActionLabel(log.action, developer);
    }
    if (!developer) {
        if (log.status === "error" && log.action.endsWith("Ack")) return $("ui.log.failed");
        if (log.action === "FileUpload" || log.action === "FileDownload") {
            if (log.status === "cancelled") return $("ui.log.cancelled");
            if (log.status === "error") return $("ui.log.failed");
            if (log.status === "success") return log.action === "FileUpload" ? $("ui.log.waiting") : $("ui.log.downloaded");
        }
    }
    return logActionLabel(log.action, developer);
}

function ResolvedTag({log}: {log: SyncLog}) {
    return <span className="fns-sync-log-status-tag status-success fns-log-resolved"
        title={safeMoment(log.resolvedAt).format("YYYY-MM-DD HH:mm:ss")}>
        <LucideIcon icon="circle-check" size={14} />{$("ui.log.resolved")}
    </span>;
}

export const SyncLogComponent = ({ plugin, viewLeaf }: { plugin: FastSync; viewLeaf?: WorkspaceLeaf }) => {
    const [logs, setLogs] = React.useState<SyncLog[]>([]);

    const handleConflictLogClick = async (log: SyncLog) => {
        try {
            const filePath = normalizePath(log.path || "");
            if (!filePath) return;
            await plugin.menuManager.openConflictResolverForPath(filePath);
        } catch (e) {
            console.error("Failed to open ConflictResolveModal from log click:", e);
        }
    };

    const handlePathClick = async (path: string, category: string) => {
        if (category !== 'note' && category !== 'attachment') {
            return;
        }
        const file = plugin.app.vault.getAbstractFileByPath(path);
        if (file instanceof TFile) {
            // 检查文件是否已经在某个叶子（Tab）中打开，如果是则直接切换到该 Tab
            // Check if the file is already open in any leaf (Tab), if so, switch to that Tab directly
            let existingLeaf: WorkspaceLeaf | null = null;
            plugin.app.workspace.iterateAllLeaves((leaf) => {
                const view = leaf.view;
                if (view instanceof FileView && view.file && view.file.path === path) {
                    existingLeaf = leaf;
                }
            });

            if (existingLeaf) {
                plugin.app.workspace.setActiveLeaf(existingLeaf, { focus: true });
                return;
            }

            try {
                const leaf = plugin.app.workspace.getLeaf(Platform.isMobile ? false : 'tab');
                await leaf.openFile(file);
            } catch (e) {
                console.error("Failed to open file in preferred leaf, fallback to active leaf:", e);
                const leaf = plugin.app.workspace.getLeaf(false);
                await leaf.openFile(file);
            }
        } else {
            showSyncNotice($("ui.log.file_not_found"), 2500);
        }
    };



    const [isConnected, setIsConnected] = React.useState<boolean>(plugin.websocket.isConnected() && plugin.websocket.isAuth);
    const autoEnabled = () => !plugin.settings.manualSyncEnabled && (plugin.settings.syncEnabled || plugin.settings.configSyncEnabled);
    const [automatic, setAutomatic] = React.useState(autoEnabled);
    const [hasUpgrade, setHasUpgrade] = React.useState<boolean>(
        plugin.versionManager.hasNewVersion()
    );
    const [showUpgradeBadge, setShowUpgradeBadge] = React.useState<boolean>(plugin.settings.showUpgradeBadge);
    const [unlimitedLogs, setUnlimitedLogs] = React.useState<boolean>(() => !!plugin.settings.syncLogUnlimited);
    const toggleUnlimitedLogs = async () => {
        plugin.settings.syncLogUnlimited = !plugin.settings.syncLogUnlimited;
        setUnlimitedLogs(plugin.settings.syncLogUnlimited);
        await plugin.saveSettings();
    };

    // 筛选与分页状态；挂载时消费一次外部跳转携带的筛选条件（累计统计胶囊等）
    // Filter and pagination state; consume external jump filters once on mount (cumulative pills etc.)
    const initialFilterRef = React.useRef<LogFilterRequest | null | undefined>(undefined);
    if (initialFilterRef.current === undefined) {
        initialFilterRef.current = SyncLogManager.getInstance().consumePendingLogFilterRequest();
    }
    const initialFilter = initialFilterRef.current ?? null;
    const [categoryFilter, setCategoryFilter] = React.useState<string>(initialFilter?.category ?? 'all');
    const [behaviorFilter, setBehaviorFilter] = React.useState<string>(initialFilter?.behavior ?? 'all');
    const [typeFilter, setTypeFilter] = React.useState<string>(initialFilter?.type ?? 'all');
    const [onlyFailed, setOnlyFailed] = React.useState(!!initialFilter?.onlyFailed);
    const [onlyAbnormal, setOnlyAbnormal] = React.useState(!!initialFilter?.onlyAbnormal);
    const [showMobileFilters, setShowMobileFilters] = React.useState<boolean>(false);
    const [filterMenuOpen, setFilterMenuOpen] = React.useState<boolean>(false);
    const filterMenuToggleRef = React.useRef<MenuToggleController | null>(null);
    React.useEffect(() => {
        const controller = new MenuToggleController();
        filterMenuToggleRef.current = controller;
        return () => {
            controller.dispose();
            if (filterMenuToggleRef.current === controller) {
                filterMenuToggleRef.current = null;
            }
        };
    }, []);
    const [currentPage, setCurrentPage] = React.useState<number>(1);
    const pageSize = 20;

    const [retryingPaths, setRetryingPaths] = React.useState<Record<string, boolean>>({});
    const retryTimersRef = React.useRef<Map<string, number>>(new Map());
    const clearAllRetrying = React.useCallback(() => {
        for (const timer of retryTimersRef.current.values()) {
            window.clearTimeout(timer);
        }
        retryTimersRef.current.clear();
        setRetryingPaths(prev => (Object.keys(prev).length > 0 ? {} : prev));
    }, []);
    React.useEffect(() => clearAllRetrying, [clearAllRetrying]);
    const hasRetrying = Object.keys(retryingPaths).length > 0;
    React.useEffect(() => {
        if (!hasRetrying) return;
        const onProgress = (data: SyncProgressPayload) => {
            if (data.pct === 100 || (!plugin.isSyncing && data.phase === "idle")) {
                clearAllRetrying();
            }
        };
        const onStatus = (connected: boolean) => {
            if (!connected) clearAllRetrying();
        };
        const ws = plugin.app.workspace as unknown as {
            on: (name: string, cb: (data: SyncProgressPayload) => void) => void;
            off: (name: string, cb: (data: SyncProgressPayload) => void) => void;
        };
        ws.on('fns:sync-progress', onProgress);
        plugin.websocket.addStatusListener(onStatus);
        return () => {
            ws.off('fns:sync-progress', onProgress);
            plugin.websocket.removeStatusListener(onStatus);
        };
    }, [hasRetrying, plugin, clearAllRetrying]);
    const recoveryAction = (log: SyncLog) => {
        if (!SyncLogManager.getInstance().canRecover(log)) return;
        return recoveryFor(log, plugin);
    };
    const recover = (log: SyncLog, expected: ReturnType<typeof recoveryFor>) => {
        // Revalidate the scope and intended action at click time.
        const current = recoveryAction(log);
        if (!current || current !== expected) return;
        if (current === "settings") return plugin.activateSettings();
        if (current === "probe") { void testConnection(plugin); return; }
        if (current === "conflict") { void handleConflictLogClick(log); return; }
        if (current === "recycle") { void plugin.activateRecycleBinView(); return; }
        const targetPath = log.path;
        if (!targetPath) return;
        if (plugin.isSyncing || plugin.syncState.activeSyncContext) {
            showSyncNotice($("ui.retry.sync_in_progress"));
            return;
        }
        setRetryingPaths(prev => ({ ...prev, [targetPath]: true }));
        const prevTimer = retryTimersRef.current.get(targetPath);
        if (prevTimer !== undefined) window.clearTimeout(prevTimer);
        // Let the normal sync plan choose the direction before retrying a failed path.
        // 通过同步计划决定重试方向，避免把下载失败误判为上传。
        startupSync(plugin);
        const clearWhenDone = () => {
            if (!plugin.isSyncing) {
                retryTimersRef.current.delete(targetPath);
                setRetryingPaths(prev => {
                    if (!prev[targetPath]) return prev;
                    const next = { ...prev };
                    delete next[targetPath];
                    return next;
                });
                return;
            }
            const nextTimer = window.setTimeout(clearWhenDone, 500);
            retryTimersRef.current.set(targetPath, nextTimer);
        };
        const timer = window.setTimeout(clearWhenDone, 800);
        retryTimersRef.current.set(targetPath, timer);
    };

    const logContainer = React.useRef<HTMLDivElement>(null);
    // 动态采样当前所属 Obsidian 面板的真实渲染背景色，使过程串遮罩与吸顶栏在任意主题/侧边栏设置下都无缝融入页面背景
    React.useEffect(() => {
        const el = logContainer.current;
        if (!el) return;
        const win = el.win;
        const parseRgba = (raw: string): [number, number, number, number] | null => {
            const match = raw.match(/^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)$/i);
            if (!match) return null;
            const r = Number(match[1]);
            const g = Number(match[2]);
            const b = Number(match[3]);
            const a = match[4] !== undefined ? Number(match[4]) : 1;
            if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b) || !Number.isFinite(a)) return null;
            return [r, g, b, Math.max(0, Math.min(1, a))];
        };
        const syncSurface = () => {
            const layers: Array<[number, number, number, number]> = [];
            let cursor: HTMLElement | null = el.parentElement;
            let fallbackOpaque = "";
            while (cursor) {
                const bg = win.getComputedStyle(cursor).backgroundColor;
                if (bg && bg !== "rgba(0, 0, 0, 0)" && bg !== "transparent") {
                    const parsed = parseRgba(bg);
                    if (parsed) {
                        if (parsed[3] > 0) {
                            layers.push(parsed);
                            if (parsed[3] >= 0.999) break;
                        }
                    } else {
                        fallbackOpaque = bg;
                        break;
                    }
                }
                if (cursor === el.ownerDocument.documentElement) break;
                cursor = cursor.parentElement;
            }
            let resolved = "";
            if (layers.length > 0) {
                let [r, g, b] = layers[layers.length - 1];
                for (let i = layers.length - 2; i >= 0; i--) {
                    const [sr, sg, sb, sa] = layers[i];
                    r = sr * sa + r * (1 - sa);
                    g = sg * sa + g * (1 - sa);
                    b = sb * sa + b * (1 - sa);
                }
                resolved = `rgb(${Math.round(r)}, ${Math.round(g)}, ${Math.round(b)})`;
            } else if (fallbackOpaque) {
                resolved = fallbackOpaque;
            }
            if (resolved) {
                el.style.setProperty("--fns-log-surface", resolved);
            } else {
                el.style.removeProperty("--fns-log-surface");
            }
        };
        syncSurface();
        const ref = plugin.app.workspace.on("css-change", syncSurface);
        const layoutRef = plugin.app.workspace.on("layout-change", syncSurface);
        return () => {
            plugin.app.workspace.offref(ref);
            plugin.app.workspace.offref(layoutRef);
        };
    }, [plugin.app.workspace]);
    React.useEffect(() => {
        const el = logContainer.current;
        if (!el) return;
        const doc = el.ownerDocument;
        const manager = SyncLogManager.getInstance();
        const win = el.win;
        const workspace = plugin.app.workspace;
        let timer: number | undefined;
        const stop = () => {
            win.clearTimeout(timer);
            timer = undefined;
        };
        // Mobile drawers can expand without a layout/leaf event, and keep a
        // nonzero bounding box while closed. Poll only while failures are unread.
        const check = () => {
            timer = undefined;
            if (doc.hidden || !manager.getUnreadFailedCount()) return;
            const root = viewLeaf?.getRoot();
            const collapsed = (root === workspace.rightSplit && workspace.rightSplit.collapsed) ||
                (root === workspace.leftSplit && workspace.leftSplit.collapsed);
            if (!collapsed && el.isConnected && el.isShown()) {
                const rect = el.getBoundingClientRect();
                const left = Math.max(0,rect.left), right = Math.min(win.innerWidth,rect.right);
                const top = Math.max(0,rect.top), bottom = Math.min(win.innerHeight,rect.bottom);
                // Mobile reports the drawer backdrop as the hit target during reveal.
                const inDrawer = root === workspace.rightSplit || root === workspace.leftSplit;
                if (right > left && bottom > top && [0.25,0.5,0.75].some(fraction => {
                    const hit = doc.elementFromPoint((left+right)/2,top+(bottom-top)*fraction);
                    return el.contains(hit) || (inDrawer && hit?.classList.contains("workspace-drawer-backdrop"));
                })) {
                    manager.markFailedSeen();
                    return;
                }
            }
            timer = win.setTimeout(check,350);
        };
        const schedule = () => {
            if (doc.hidden || !manager.getUnreadFailedCount()) stop();
            else if (timer === undefined) timer = win.setTimeout(check,180);
        };
        doc.addEventListener("visibilitychange",schedule);
        const unsubscribe = manager.subscribeUnreadFailedCount(schedule);
        const events = workspace as unknown as {on(name:string,fn:()=>void):void;off(name:string,fn:()=>void):void};
        events.on("fns:settings-change",schedule);
        return () => {
            events.off("fns:settings-change",schedule);
            doc.removeEventListener("visibilitychange",schedule);
            stop();
            unsubscribe();
        };
    }, [plugin,viewLeaf]);

    const jumpRef = React.useRef<LogJump>(() => {});
    React.useEffect(() => {
        const event = "fns:log-view-set-filters";
        const onJump: LogJump = request => {
            SyncLogManager.getInstance().consumePendingLogFilterRequest();
            jumpRef.current(request);
        };
        const pending = SyncLogManager.getInstance().consumePendingLogFilterRequest();
        if (pending) onJump(pending);
        const ws = plugin.app.workspace as unknown as {
            on: (name: string, cb: LogJump) => void;
            off: (name: string, cb: LogJump) => void;
        };
        ws.on(event, onJump);
        return () => ws.off(event, onJump);
    }, [plugin]);

    React.useEffect(() => {
        const handleSettingsChange = () => {
            setShowUpgradeBadge(plugin.settings.showUpgradeBadge);
            setAutomatic(autoEnabled());
            setUnlimitedLogs(!!plugin.settings.syncLogUnlimited);
        };
        (plugin.app.workspace as unknown as { on: (name: string, cb: () => void) => void }).on('fns:settings-change', handleSettingsChange);
        return () => {
            (plugin.app.workspace as unknown as { off: (name: string, cb: () => void) => void }).off('fns:settings-change', handleSettingsChange);
        };
    }, [plugin]);

    const scrollRef = React.useRef<HTMLDivElement>(null);
    const throttleTimerRef = React.useRef<number | null>(null);
    const pendingLogsRef = React.useRef<SyncLog[] | null>(null);

    React.useEffect(() => {
        const checkUpgrade = () => {
            setHasUpgrade(plugin.versionManager.hasNewVersion());
        };
        checkUpgrade();
        // 移除 3秒一次的定时器，仅在打开视图时检查。这符合 Obsidian 审核要求，避免不必要的后台数据查询。
        // const timer = setInterval(checkUpgrade, 3000);
        // return () => clearInterval(timer);
    }, [plugin.localStorageManager]);

    React.useEffect(() => {
        const manager = SyncLogManager.getInstance();
        const unsubscribe = manager.subscribe((newLogs) => {
            // 节流更新:每100ms最多更新一次UI
            pendingLogsRef.current = newLogs;

            if (!throttleTimerRef.current) {
                throttleTimerRef.current = window.setTimeout(() => {
                    if (pendingLogsRef.current) {
                        setLogs(pendingLogsRef.current);
                        pendingLogsRef.current = null;
                    }
                    throttleTimerRef.current = null;
                }, 100);
            }
        });

        return () => {
            unsubscribe();
            if (throttleTimerRef.current) {
                window.clearTimeout(throttleTimerRef.current);
            }
        };
    }, []);

    React.useEffect(() => {
        const listener = (status: boolean) => {
            setIsConnected(status && plugin.websocket.isAuth);
        };

        plugin.websocket.addStatusListener(listener);
        return () => {
            plugin.websocket.removeStatusListener(listener);
        };
    }, [plugin.websocket]);

    // 筛选逻辑
    const developer = plugin.settings.developerLogOutput;
    const toggleDeveloper = () => { void plugin.setDeveloperLogOutput(!developer); };
    React.useEffect(() => { if (!developer) setTypeFilter("all"); }, [developer]);
    const matchingLogs = React.useMemo(() => {
        const list = logRows(logs, developer).filter(log => {
            const matchVault = !log.vault || log.vault === plugin.settings.vault;
            if (!matchVault) return false;

            if (onlyAbnormal && log.status === "success") return false;
            if (onlyFailed && !isFailedLog(log)) return false;

            if (behaviorFilter !== 'all' && getLogBehavior(log) !== behaviorFilter) {
                return false;
            }

            if (log.category === 'summary') {
                const showSummary = (categoryFilter === 'all' || categoryFilter === 'other') && typeFilter === 'all' && behaviorFilter === 'all';
                if (!showSummary) return false;
            } else {
                const matchCategory = categoryFilter === 'all' || log.category === categoryFilter;
                const matchType = typeFilter === 'all' || log.type === typeFilter;
                if (!matchCategory || !matchType) return false;
            }
            return true;
        });

        const getEffectiveTimestamp = (log: SyncLog) =>
            log.category === 'summary' ? log.timestamp + 2000 : log.timestamp;

        return list.sort((a, b) => {
            const diff = getEffectiveTimestamp(b) - getEffectiveTimestamp(a);
            if (diff !== 0) return diff;
            return b.timestamp - a.timestamp;
        });
    }, [logs, developer, categoryFilter, behaviorFilter, typeFilter, onlyFailed, onlyAbnormal, plugin.settings.vault]);

    const [query, setQuery] = React.useState("");
    const [target, setTarget] = React.useState<string>();
    const needle = query.trim().toLocaleLowerCase();
    const [trail, setTrail] = React.useState<LogPosition[]>(() => initialFilter
        ? [{filters: {}, page: 1, query: "", scroll: 0, expanded: {}}] : []);
    const drilling = trail.length > 0;
    const filteredLogs = React.useMemo<LogGroup[]>(() =>
        drilling || developer || onlyFailed || onlyAbnormal || needle ? matchingLogs : groupAutomatic(matchingLogs),
        [matchingLogs, developer, onlyFailed, onlyAbnormal, needle, drilling]);
    const [expanded, setExpanded] = React.useState<Record<string, number>>({});
    const groups = React.useMemo(() => filteredLogs.filter(log => log.entries), [filteredLogs]);
    const allOpen = groups.length > 0 && groups.every(log => expanded[log.id] > 0);
    const toggleLabel = $(allOpen ? "ui.log.collapse_all" : "ui.log.expand_all");
    const toggleGroups = () => {
        // Apply to every page. Keep long timelines batched on mobile.
        setExpanded(prev => {
            const next = {...prev};
            for (const group of groups) {
                if (allOpen) delete next[group.id];
                else next[group.id] = Math.max(prev[group.id] ?? 0, pageSize);
            }
            return next;
        });
    };
    const matches = React.useMemo(() => {
        if (!needle) return [];
        const found: { id: string; index: number }[] = [];
        filteredLogs.forEach((log, index) => {
            const action = log.action === "SyncSummary" ? $("ui.status.completed") : rowTitle(log, developer);
            const text = [log.path, log.clientName, log.latestDevice, log.message && logMessageLabel(log.message), action, log.status, log.resolvedAt ? $("ui.log.resolved") : "",
                ...(developer ? [log.action, log.type, $(`ui.log.type_${log.type}`)] : []), safeMoment(log.timestamp).format("HH:mm:ss")].join(" ");
            if (text.toLocaleLowerCase().includes(needle)) found.push({ id: log.id, index });
        });
        return found;
    }, [filteredLogs, needle, developer]);
    const cursor = Math.max(0, matches.findIndex(hit => hit.id === target));
    const hit = matches[cursor];
    const hitId = hit?.id;
    const hitIndex = hit?.index;
    const move = (step: number) => {
        if (matches.length) setTarget(matches[(cursor + step + matches.length) % matches.length].id);
    };

    // 分页逻辑
    const paginatedLogs = React.useMemo(() => {
        const start = (currentPage - 1) * pageSize;
        return filteredLogs.slice(start, start + pageSize);
    }, [filteredLogs, currentPage]);

    const realtimeOnline = automatic && isConnected && plugin.websocket.isRegister;
    const displayLogs = React.useMemo(() => {
        const showPinnedRealtime = !drilling && realtimeOnline && currentPage === 1 && !developer && !onlyFailed && !onlyAbnormal && !needle;
        return pinRealtimeGroup(paginatedLogs, showPinnedRealtime);
    }, [paginatedLogs, realtimeOnline, currentPage, developer, onlyFailed, onlyAbnormal, needle, drilling]);

    const totalPages = Math.ceil(filteredLogs.length / pageSize) || 1;

    const restoring = React.useRef<LogPosition>();
    const restoredHit = React.useRef<string>();
    const filters = {category: categoryFilter, behavior: behaviorFilter, type: typeFilter, onlyFailed, onlyAbnormal};
    const applyFilters: LogJump = request => {
        setCategoryFilter(request.category ?? "all");
        setBehaviorFilter(request.behavior ?? "all");
        setTypeFilter(developer ? request.type ?? "all" : "all");
        setOnlyFailed(!!request.onlyFailed);
        setOnlyAbnormal(!!request.onlyAbnormal);
        setShowMobileFilters(false);
    };
    const jump: LogJump = request => {
        const nextCategory = request.category ?? "all";
        const nextBehavior = request.behavior ?? "all";
        const nextType = developer ? request.type ?? "all" : "all";
        const nextOnlyFailed = !!request.onlyFailed;
        const nextOnlyAbnormal = !!request.onlyAbnormal;
        if (
            !query &&
            nextCategory === filters.category &&
            nextBehavior === filters.behavior &&
            nextType === filters.type &&
            nextOnlyFailed === filters.onlyFailed &&
            nextOnlyAbnormal === filters.onlyAbnormal
        ) {
            setShowMobileFilters(false);
            return;
        }
        const position = {filters, query, target, expanded, page: currentPage, scroll: scrollRef.current?.scrollTop ?? 0};
        setTrail(prev => [...prev.slice(-9), position]);
        setQuery("");
        setTarget(undefined);
        setCurrentPage(1);
        applyFilters(request);
    };
    React.useLayoutEffect(() => { jumpRef.current = jump; });
    const goBack = () => {
        const prev = trail[trail.length - 1];
        if (!prev) return;
        restoring.current = prev;
        setTrail(trail.slice(0, -1));
        setQuery(prev.query);
        setTarget(prev.target);
        setExpanded(prev.expanded);
        setCurrentPage(prev.page);
        applyFilters(prev.filters);
    };
    React.useLayoutEffect(() => {
        if (!restoring.current) setCurrentPage(1);
    }, [categoryFilter, behaviorFilter, typeFilter, onlyFailed, onlyAbnormal, developer]);
    React.useLayoutEffect(() => {
        const prev = restoring.current;
        if (prev && currentPage > totalPages) {
            setCurrentPage(totalPages);
            return;
        }
        if (scrollRef.current) scrollRef.current.scrollTop = prev?.scroll ?? 0;
        restoredHit.current = prev?.target;
        restoring.current = undefined;
    }, [currentPage, categoryFilter, behaviorFilter, typeFilter, onlyFailed, onlyAbnormal, trail]);

    React.useEffect(() => {
        if (hitIndex === undefined || !hitId) return;
        if (target !== hitId) setTarget(hitId);
        const page = Math.floor(hitIndex / pageSize) + 1;
        if (page !== currentPage) {
            setCurrentPage(page);
            return;
        }
        const row = Array.from(scrollRef.current?.children ?? []).find(el => el.getAttribute("data-log-id") === hitId);
        row?.classList.add("is-find-match");
        if (restoredHit.current !== hitId) row?.scrollIntoView({ block: "nearest" });
        restoredHit.current = undefined;
        return () => row?.classList.remove("is-find-match");
    }, [hitId, hitIndex, currentPage, target]);

    const clearLogs = () => {
        new ConfirmModal(
            plugin.app,
            $("ui.log.clear"),
            $("ui.log.clear_confirm_message"),
            () => {
                void SyncLogManager.getInstance().clearLogs();
                setCurrentPage(1);
            },
            $("ui.log.clear"),
            $("ui.button.cancel")
        ).open();
    };

    const categories = [
        { id: 'all', label: $("ui.log.filter_all") },
        { id: 'note', label: $("ui.log.category_note") },
        { id: 'attachment', label: $("ui.log.category_attachment") },
        { id: 'folder', label: $("ui.log.category_folder") },
        { id: 'config', label: $("ui.log.category_config") },
        { id: 'other', label: $("ui.log.category_other") },
    ];

    const types = [
        { id: 'all', label: $("ui.log.filter_all") },
        { id: 'send', label: $("ui.log.type_send") },
        { id: 'receive', label: $("ui.log.type_receive") },
    ];

    const behaviors = [
        { id: 'all', label: $("ui.log.behavior_all"), icon: 'list-filter' },
        { id: 'upload', label: $("ui.log.behavior_upload"), icon: 'cloud-upload' },
        { id: 'download', label: $("ui.log.behavior_download"), icon: 'cloud-download' },
        { id: 'delete', label: $("ui.log.behavior_delete"), icon: 'trash-2' },
        { id: 'rename', label: $("ui.log.behavior_rename"), icon: 'text-cursor-input' },
        { id: 'conflict', label: $("ui.log.behavior_conflict"), icon: 'git-merge' },
    ];

    const filterChips: Array<{ label: string; icon: string; tone: string }> = [];
    const category = categories.find(item => item.id === categoryFilter);
    const behavior = behaviors.find(item => item.id === behaviorFilter);
    const type = types.find(item => item.id === typeFilter);
    if (category && category.id !== "all") {
        filterChips.push({ label: category.label, icon: CATEGORY_ICONS[category.id], tone: "cat-" + category.id });
    }
    if (behavior && behavior.id !== "all") {
        filterChips.push({ label: behavior.label, icon: behavior.icon, tone: "beh-" + behavior.id });
    }
    if (type && type.id !== "all") {
        filterChips.push({ label: type.label, icon: TYPE_ICONS[type.id], tone: "type-" + type.id });
    }
    if (onlyFailed) filterChips.push({ label: $("ui.log.filter_only_failed"), icon: "circle-x", tone: "error" });
    if (onlyAbnormal) filterChips.push({ label: $("ui.log.filter_only_abnormal"), icon: "alert-triangle", tone: "warning" });
    if (!filterChips.length) filterChips.push({ label: $("ui.log.filter_all"), icon: "list-filter", tone: "neutral" });
    const counts = logFilterCounts(filters);
    const activeFilterCount = counts.total;
    const toggleOnlyFailed = () => setOnlyFailed(prev => {
        const next = !prev;
        if (next) setOnlyAbnormal(false);
        return next;
    });
    const toggleOnlyAbnormal = () => setOnlyAbnormal(prev => {
        const next = !prev;
        if (next) setOnlyFailed(false);
        return next;
    });
    const filterLabel = activeFilterCount > 0
        ? $("ui.log.filter_active", { count: activeFilterCount })
        : $("ui.log.filter");

    const showFilterMenu = (e: React.MouseEvent<HTMLButtonElement>) => {
        if (Platform.isMobile) {
            setShowMobileFilters(prev => !prev);
            return;
        }

        const trigger = e.currentTarget;
        const toggle = filterMenuToggleRef.current;
        if (toggle?.consumeToggleClose(trigger)) {
            setFilterMenuOpen(false);
            return;
        }

        const menu = new Menu();
        toggle?.track(menu, trigger, () => setFilterMenuOpen(false));
        setFilterMenuOpen(true);

        // 类别筛选子菜单
        menu.addItem((item: MenuItem) => {
            const internalItem = item as MenuItemWithInternal;
            internalItem.setTitle(filterMenuTitle(trigger.ownerDocument, $("ui.log.filter_category"), counts.category))
                .setIcon("layers")
                .setSection("category");
            
            const subMenu = internalItem.setSubmenu();
            categories.forEach(cat => {
                subMenu.addItem((subItem: MenuItem) => {
                    subItem.setTitle(cat.label)
                        .setChecked(categoryFilter === cat.id)
                        .onClick(() => setCategoryFilter(cat.id));
                    
                    if (cat.id !== 'all') {
                        subItem.setIcon(CATEGORY_ICONS[cat.id] ?? "file-text");
                        const dom = (subItem as unknown as MenuItemWithDom).dom;
                        dom?.classList.add(`fns-category-color-${cat.id}`);
                    }
                });
            });
        });

        // 行为筛选子菜单（上传 / 下载 / 删除 / 重命名 / 冲突）
        menu.addItem((item: MenuItem) => {
            const internalItem = item as MenuItemWithInternal;
            internalItem.setTitle(filterMenuTitle(trigger.ownerDocument, $("ui.log.filter_behavior"), counts.behavior))
                .setIcon("activity")
                .setSection("behavior");

            const subMenu = internalItem.setSubmenu();
            behaviors.forEach(behavior => {
                subMenu.addItem((subItem: MenuItem) => {
                    subItem.setTitle(behavior.label)
                        .setIcon(behavior.icon)
                        .setChecked(behaviorFilter === behavior.id)
                        .onClick(() => setBehaviorFilter(behavior.id));
                });
            });
        });

        menu.addItem(item => item.setTitle($("ui.log.developer")).setIcon("code-xml")
            .setChecked(developer).onClick(toggleDeveloper));
        menu.addItem(item => item.setTitle($("setting.debug.unlimited_logs")).setIcon("infinity")
            .setChecked(!!plugin.settings.syncLogUnlimited).onClick(() => { void toggleUnlimitedLogs(); }));
        if (developer) menu.addItem((item: MenuItem) => {
            const internalItem = item as MenuItemWithInternal;
            internalItem.setTitle(filterMenuTitle(trigger.ownerDocument, $("ui.log.filter_type"), counts.type))
                .setIcon("arrow-up-down")
                .setSection("type");
            
            const subMenu = internalItem.setSubmenu();
            types.forEach(t => {
                subMenu.addItem((subItem: MenuItem) => {
                    subItem.setTitle(t.label)
                        .setChecked(typeFilter === t.id)
                        .onClick(() => setTypeFilter(t.id));
                    
                    if (t.id !== 'all') {
                        subItem.setIcon(TYPE_ICONS[t.id] ?? "list");
                        const dom = (subItem as unknown as MenuItemWithDom).dom;
                        dom?.classList.add(`fns-category-color-${t.id}`);
                    }
                });
            });
        });

        // "仅看失败"/"仅看非正常"独立开关（互斥）
        // "Failed only" / "Abnormal only" standalone toggles (mutually exclusive)
        menu.addSeparator();
        menu.addItem((item: MenuItem) => {
            item.setTitle($("ui.log.filter_only_failed"))
                .setIcon("octagon-alert")
                .setChecked(onlyFailed)
                .onClick(toggleOnlyFailed);
        });
        menu.addItem((item: MenuItem) => {
            item.setTitle($("ui.log.filter_only_abnormal"))
                .setIcon("circle-alert")
                .setChecked(onlyAbnormal)
                .onClick(toggleOnlyAbnormal);
        });

        menu.addSeparator();
        menu.addItem((item: MenuItem) => {
            item.setTitle($("ui.button.reset"))
                .setIcon("rotate-ccw")
                .onClick(() => {
                    setCategoryFilter('all');
                    setBehaviorFilter('all');
                    setTypeFilter('all');
                    setOnlyFailed(false);
                    setOnlyAbnormal(false);
                });
        });

        const rect = trigger.getBoundingClientRect();
        menu.showAtPosition({ x: rect.left, y: rect.bottom + 4 }, trigger.ownerDocument);
    };

    return (
        <LocalClientName.Provider value={plugin.getClientName().trim()}>
        <div ref={logContainer} className="fns-sync-log-container">
            <div className="fns-sync-log-header">
                <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                    <LucideIcon icon="arrow-down-up" size={18} className="fns-sync-log-title-icon" />
                    <h3 style={{ margin: 0 }}>{$("ui.log.title")}</h3>
                    <div
                        className="connection-status-container clickable-icon fns-ribbon-container"
                        role="button"
                        tabIndex={0}
                        aria-label={$("ui.menu.ribbon_title")}
                        onClick={(e) => plugin.menuManager.showRibbonMenu(e.nativeEvent)}
                        onKeyDown={(e) => {
                            if (e.key !== "Enter" && e.key !== " ") return;
                            e.preventDefault();
                            plugin.menuManager.showRibbonMenu(undefined);
                        }}
                        style={{ display: 'flex', alignItems: 'center', gap: '4px', cursor: 'pointer' }}
                    >
                        <LucideIcon
                            icon={isConnected ? "wifi" : "wifi-off"} 
                            className="connection-status-icon"
                            style={{ color: isConnected ? 'var(--text-success)' : 'var(--text-error)' }}
                        />
                        {hasUpgrade && showUpgradeBadge && <span className="fns-ribbon-badge" style={{ display: 'block', top: '5px', right: '3px' }} />}
                    </div>
                </div>
                <div className="fns-sync-log-header-actions" style={{ display: 'flex', gap: '2px' }}>
                    <button
                        type="button"
                        onClick={() => {
                            const appWithSetting = plugin.app as unknown as { setting?: { open: () => void; openTabById: (id: string) => void } };
                            appWithSetting.setting?.open();
                            appWithSetting.setting?.openTabById(plugin.manifest.id);
                        }}
                        className="fns-sync-log-clear-btn clickable-icon"
                        title={$("ui.menu.settings")}
                        aria-label={$("ui.menu.settings")}
                    >
                        <LucideIcon icon="settings" />
                    </button>
                    <button
                        type="button"
                        onClick={showFilterMenu}
                        className={`fns-sync-log-clear-btn clickable-icon ${(showMobileFilters || filterMenuOpen || activeFilterCount > 0) ? 'is-active' : ''}`}
                        title={filterLabel}
                        aria-label={filterLabel}
                        aria-expanded={Platform.isMobile ? showMobileFilters : filterMenuOpen}
                    >
                        <LucideIcon icon="filter" />
                        {activeFilterCount > 0 && <span className="fns-sync-log-filter-count" aria-hidden="true">{activeFilterCount}</span>}
                    </button>
                    <button
                        type="button"
                        onClick={clearLogs}
                        className="fns-sync-log-clear-btn clickable-icon"
                        title={$("ui.log.clear")}
                        aria-label={$("ui.log.clear")}
                    >
                        <LucideIcon icon="brush-cleaning" />
                    </button>
                </div>
            </div>

            {/* 移动端筛选面板 */}
            {Platform.isMobile && showMobileFilters && (
                <div className="fns-sync-log-filter-panel" role="group" aria-label={$("ui.log.filter")}>
                    <div className="fns-log-filter-group">
                        <FilterGroupLabel label={$("ui.log.filter_category")} count={counts.category} />
                        <div className="fns-log-filter-chips">
                            {categories.map(cat => (
                                <button
                                    key={cat.id}
                                    type="button"
                                    className={`fns-log-filter-chip ${categoryFilter === cat.id ? 'is-active' : ''}`}
                                    aria-pressed={categoryFilter === cat.id}
                                    onClick={() => setCategoryFilter(cat.id)}
                                >
                                    {cat.id !== 'all' && <LucideIcon icon={CATEGORY_ICONS[cat.id] ?? "file-text"} size={15} className={`fns-category-icon fns-category-color-${cat.id}`} />}
                                    {cat.label}
                                </button>
                            ))}
                        </div>
                    </div>
                    <div className="fns-log-filter-group">
                        <FilterGroupLabel label={$("ui.log.filter_behavior")} count={counts.behavior} />
                        <div className="fns-log-filter-chips">
                            {behaviors.map(behavior => (
                                <button
                                    key={behavior.id}
                                    type="button"
                                    title={behavior.label}
                                    aria-label={behavior.label}
                                    className={`fns-log-filter-chip fns-log-filter-icon-chip ${behaviorFilter === behavior.id ? 'is-active' : ''}`}
                                    aria-pressed={behaviorFilter === behavior.id}
                                    onClick={() => setBehaviorFilter(behavior.id)}
                                >
                                    <LucideIcon icon={behavior.icon} size={15} />
                                    {behavior.label}
                                </button>
                            ))}
                        </div>
                    </div>
                    {developer && <div className="fns-log-filter-group">
                        <FilterGroupLabel label={$("ui.log.filter_type")} count={counts.type} />
                        <div className="fns-log-filter-chips">
                            {types.map(t => (
                                <button
                                    key={t.id}
                                    type="button"
                                    className={`fns-log-filter-chip ${typeFilter === t.id ? 'is-active' : ''}`}
                                    aria-pressed={typeFilter === t.id}
                                    onClick={() => setTypeFilter(t.id)}
                                >
                                    {t.id !== 'all' && <LucideIcon icon={TYPE_ICONS[t.id] ?? "list"} size={15} className={`fns-category-icon fns-category-color-${t.id}`} />}
                                    {t.label}
                                </button>
                            ))}
                        </div>
                    </div>}
                    <div className="fns-log-filter-group">
                        <div className="fns-log-filter-chips">
                            <button
                                type="button"
                                className={`fns-log-filter-chip ${developer ? 'is-active' : ''}`}
                                aria-pressed={developer}
                                onClick={toggleDeveloper}
                            >
                                {$("ui.log.developer")}
                            </button>
                            <button
                                type="button"
                                className={`fns-log-filter-chip ${unlimitedLogs ? 'is-active' : ''}`}
                                aria-pressed={unlimitedLogs}
                                onClick={() => { void toggleUnlimitedLogs(); }}
                            >
                                {$("setting.debug.unlimited_logs")}
                            </button>
                            <button
                                type="button"
                                className={`fns-log-filter-chip ${onlyFailed ? 'is-active' : ''}`}
                                aria-pressed={onlyFailed}
                                onClick={toggleOnlyFailed}
                            >
                                {$("ui.log.filter_only_failed")}
                            </button>
                            <button
                                type="button"
                                className={`fns-log-filter-chip ${onlyAbnormal ? 'is-active' : ''}`}
                                aria-pressed={onlyAbnormal}
                                onClick={toggleOnlyAbnormal}
                            >
                                {$("ui.log.filter_only_abnormal")}
                            </button>
                        </div>
                    </div>
                    <div className="fns-log-filter-footer">
                        <button
                            type="button"
                            className="fns-log-filter-reset-btn"
                            onClick={() => {
                                setCategoryFilter('all');
                                setBehaviorFilter('all');
                                setTypeFilter('all');
                                setOnlyFailed(false);
                                setOnlyAbnormal(false);
                            }}
                        >
                            {$("ui.button.reset")}
                        </button>
                        <button
                            type="button"
                            className="fns-log-filter-close-btn"
                            onClick={() => setShowMobileFilters(false)}
                        >
                            {$("ui.button.collapse")}
                        </button>
                    </div>
                </div>
            )}

            <div className="fns-log-find">
                <LucideIcon icon="search" size={14} />
                <input type="search" placeholder={$("ui.tools.find")} aria-label={$("ui.tools.find")}
                    value={query} onChange={e => { setQuery(e.currentTarget.value); setTarget(undefined); }}
                    onKeyDown={e => {
                        if (e.nativeEvent.isComposing) return;
                        if (e.key === "Enter") { e.preventDefault(); move(e.shiftKey ? -1 : 1); }
                        if (e.key === "Escape") { e.stopPropagation(); setQuery(""); }
                    }} />
                {needle && <span role="status">{hit ? cursor + 1 : 0}/{matches.length}</span>}
                {([-1, 1] as const).map(step => (
                    <button key={step} className="clickable-icon" disabled={!hit}
                        aria-label={step < 0 ? $("ui.tools.prev") : $("ui.tools.next")} onClick={() => move(step)}>
                        <LucideIcon icon={step < 0 ? "chevron-up" : "chevron-down"} />
                    </button>
                ))}
                <button type="button" className="clickable-icon fns-log-toggle-groups"
                    disabled={!groups.length} title={toggleLabel} aria-label={toggleLabel}
                    aria-expanded={allOpen} onClick={toggleGroups}>
                    <LucideIcon icon={allOpen ? "chevrons-down-up" : "chevrons-up-down"} size={16} />
                </button>
            </div>
            {drilling && <div className="fns-log-filter-return">
                <button className="clickable-icon" type="button" aria-label={$("ui.log.rule_back")} title={$("ui.log.rule_back")} onClick={goBack}>
                    <LucideIcon icon="arrow-left" size={16} />
                </button>
                <span className="fns-log-filter-return-indicator" aria-hidden="true">
                    <LucideIcon icon="filter" size={13} />
                </span>
                <div className="fns-log-filter-return-chips" role="status">
                    {filterChips.map(chip => (
                        <span key={chip.tone} className={`fns-log-filter-return-chip is-${chip.tone}`}>
                            <LucideIcon icon={chip.icon} size={12} />
                            <span>{chip.label}</span>
                        </span>
                    ))}
                </div>
            </div>}
            <SyncProgressBanner plugin={plugin} />
            <div className="fns-sync-log-list" ref={scrollRef}>
                {displayLogs.length === 0 ? (
                    <div className="fns-sync-log-empty" role="status">{$("ui.log.empty")}</div>
                ) : (
                    displayLogs.map(function renderRow(log: LogGroup): React.ReactNode {
                        if (log.entries) {
                            const limit = expanded[log.id] ?? 0;
                            const open = limit > 0;
                            const entryCount = log.entries.length;
                            const fileCount = countSyncedFiles(log.entries);
                            const isRealtimePinned = !!log.realtimeOnline;
                            return (
                                <div
                                    className={`fns-log-auto${open ? " is-open" : ""}${isRealtimePinned ? " is-realtime-pinned" : ""}`}
                                    key={log.id}
                                >
                                    <div className="fns-log-auto-head">
                                        <span className="fns-timeline-marker fns-timeline-marker-auto" aria-hidden="true">
                                            <LucideIcon icon="refresh-cw" size={14} />
                                        </span>
                                        <button
                                            type="button"
                                            className="fns-log-auto-toggle"
                                            aria-expanded={open}
                                            onClick={() =>
                                                setExpanded(prev => ({ ...prev, [log.id]: open ? 0 : pageSize }))
                                            }
                                        >
                                            {log.timestamp > 0 && <LogTime timestamp={log.timestamp} />}
                                            <LucideIcon
                                                icon={open ? "chevron-down" : "chevron-right"}
                                                size={16}
                                                className="fns-log-auto-chevron"
                                            />
                                            {isRealtimePinned && <span className="fns-log-realtime-dot" aria-hidden="true" />}
                                            <span className="fns-log-auto-label">
                                                {isRealtimePinned
                                                    ? $("ui.log.realtime_online")
                                                    : $("ui.log.automatic", { count: String(fileCount) })}
                                            </span>
                                            {isRealtimePinned && fileCount > 0 && (
                                                <span className="fns-log-auto-count">{fileCount}</span>
                                            )}
                                        </button>
                                    </div>
                                    {open && (
                                        <div className="fns-log-auto-entries">
                                            {entryCount > 0 ? (
                                                <>
                                                    {log.entries.slice(0, limit).map(renderRow)}
                                                    {limit < entryCount && (
                                                        <button
                                                            type="button"
                                                            className="fns-log-auto-more"
                                                            onClick={() =>
                                                                setExpanded(prev => ({ ...prev, [log.id]: limit + pageSize }))
                                                            }
                                                        >
                                                            {$("ui.log.more_entries")} · {limit}/{entryCount}
                                                        </button>
                                                    )}
                                                </>
                                            ) : (
                                                <div className="fns-log-auto-empty" role="status">
                                                    {$("ui.log.empty")}
                                                </div>
                                            )}
                                        </div>
                                    )}
                                </div>
                            );
                        }
                        // 如果是同步小结卡片，则就地以卡片形式渲染，使其随时间线滚动
                        // If it is a sync summary card, render it as a card in place so it rolls with timeline
                        if (log.category === 'summary') {
                            return <SyncSummaryCard key={log.id} log={log} jump={jump} />;
                        }
                        // 如果是成功完成的哈希扫描，以卡片形式渲染
                        // If it is a successfully completed hash scan, render it as a card
                        if (log.action.startsWith('VaultScanning') && log.status === 'success') {
                            return <VaultScanningSummaryCard key={log.id} log={log} />;
                        }
                        // 判断是否为删除操作或配置日志。如果是，则点击时复制路径；否则打开文件。
                        // Determine if it is a delete operation or configuration log. If so, copy the path on click; otherwise, open the file.
                        const recovery = recoveryAction(log);
                        const recoveryLabel = recovery && {
                            sync: $("ui.probe.retry"), settings: $("ui.menu.settings"), probe: $("ui.probe.title"),
                            conflict: $("ui.menu.conflicts"), recycle: $("ui.recycle_bin.title"),
                        }[recovery];
                        const retrying = recovery === "sync" && !!log.path && retryingPaths[log.path] === true;
                        const isDeleteType = log.action.toLowerCase().includes('delete');
                        const isConfigType = log.category === 'config';
                        const isCopyable = isDeleteType || isConfigType;
                        const isNoteOrAttachment = ['note', 'attachment'].includes(log.category);
                        const isOpenable = isNoteOrAttachment && !isDeleteType;
                        const isPathClickable = isNoteOrAttachment || isCopyable;
                        const activatePath = () => {
                            if (!log.path) return;
                            if (isCopyable) {
                                void navigator.clipboard.writeText(log.path)
                                    .then(() => {
                                        showSyncNotice($("ui.log.path_copied"), 2500);
                                    })
                                    .catch((err) => {
                                        console.error("Failed to copy log path:", err);
                                    });
                            } else {
                                void handlePathClick(log.path, log.category);
                            }
                        };

                        // 如果是 NoteManualMergeConflict 类型的日志，显示特别样式并支持点击解决
                        if (log.action === 'NoteManualMergeConflict') {
                            let displayMessage = $("ui.log.error_code.530") || "检测到同步冲突，需要手动处理";
                            if (log.message) {
                                try {
                                    const data = JSON.parse(log.message) as Record<string, unknown>;
                                    if (typeof data.message === 'string') {
                                        displayMessage = logMessageLabel(data.message);
                                    }
                                } catch {
                                    // Ignore JSON parse error // 忽略 JSON 解析错误
                                }
                            }
                            
                            return (
                                <div key={log.id} data-log-id={log.id} className="fns-sync-log-item fns-sync-log-category-note fns-sync-log-status-error fns-sync-log-type-receive">
                                    <div className="fns-sync-log-item-header">
                                        <TimelineMarker log={log} />
                                        <LogTime timestamp={log.timestamp} />
                                        <span className="fns-sync-log-action" style={{ color: 'var(--text-error)', fontWeight: 'bold' }}>
                                            <LogActionIcon log={log} />
                                            <span className="fns-sync-log-action-text">{rowTitle(log, developer) || "手动合并冲突"}</span>
                                        </span>
                                        {developer && <span className="fns-sync-log-type-tag">
                                            <LucideIcon icon="inbox" size={12} />
                                            {$("ui.log.type_receive")}
                                        </span>}
                                        <div className="fns-sync-log-header-right">
                                            {log.resolvedAt ? <ResolvedTag log={log} /> : <span
                                                className="fns-sync-log-status-tag status-error clickable"
                                                role="button"
                                                tabIndex={0}
                                                style={{
                                                    background: 'var(--text-error)',
                                                    color: 'var(--text-on-accent)',
                                                    padding: '2px 8px',
                                                    borderRadius: '4px',
                                                    fontSize: '10px',
                                                    cursor: 'pointer'
                                                }}
                                                onClick={() => { void handleConflictLogClick(log); }}
                                                onKeyDown={(e) => {
                                                    if (e.key !== "Enter" && e.key !== " ") return;
                                                    e.preventDefault();
                                                    void handleConflictLogClick(log);
                                                }}
                                            >
                                                {$("ui.conflict.menu_item") || "解决冲突"}
                                            </span>}
                                        </div>
                                    </div>
                                    {log.path && (
                                        <div
                                            className="fns-sync-log-path is-clickable"
                                            role="button"
                                            tabIndex={0}
                                            onClick={() => { void handleConflictLogClick(log); }}
                                            onKeyDown={(e) => {
                                                if (e.key !== "Enter" && e.key !== " ") return;
                                                e.preventDefault();
                                                void handleConflictLogClick(log);
                                            }}
                                        >
                                            <span style={{ wordBreak: 'break-all', flex: 1, fontWeight: 'bold' }}>{log.path}</span>
                                            <LucideIcon icon="external-link" className="fns-path-open-icon" />
                                        </div>
                                    )}
                                    <div className="fns-sync-log-message" style={{ color: 'var(--text-muted)' }}>
                                        {displayMessage}
                                    </div>
                                    <LogFileFooter log={log} plugin={plugin} />
                                </div>
                            );
                        }

                        return (
                            <div key={log.id} data-log-id={log.id} className={`fns-sync-log-item fns-sync-log-category-${log.category} fns-sync-log-status-${log.status} fns-sync-log-type-${log.type}`}>
                                <div className="fns-sync-log-item-header">
                                    <TimelineMarker log={log} />
                                    <LogTime timestamp={log.timestamp} />
                                    <span className="fns-sync-log-action">
                                        <LogActionIcon log={log} />
                                        <span className="fns-sync-log-action-text">{rowTitle(log, developer)}</span>
                                    </span>
                                    {developer && <span className="fns-sync-log-type-tag">
                                        {log.type === 'send' ? (
                                            <LucideIcon icon="send" size={12} />
                                        ) : log.type === 'receive' ? (
                                            <LucideIcon icon="inbox" size={12} />
                                        ) : null}
                                        {$(`ui.log.type_${log.type}`)}
                                    </span>}
                                    <div className="fns-sync-log-header-right">
                                        {log.progress !== undefined && (log.status === 'pending' || (developer && log.status === 'success' && log.progress === 100)) && (
                                            <span className="fns-sync-log-progress-percentage">{log.action.startsWith("VaultScanning") ? $("ui.log.overall_progress") + " " : ""}{log.progress}%</span>
                                        )}
                                        {recovery && (
                                            <button
                                                type="button"
                                                className={`fns-log-retry-btn${retrying ? " is-retrying" : ""}`}
                                                disabled={retrying}
                                                title={recoveryLabel}
                                                aria-label={recoveryLabel}
                                                onClick={(e) => {
                                                    e.stopPropagation();
                                                    recover(log, recovery);
                                                }}
                                            >
                                                <LucideIcon icon={{sync: "refresh-cw", settings: "settings", probe: "wifi", conflict: "git-merge", recycle: "trash-2"}[recovery]} size={12} />
                                                <span>{retrying ? $("ui.log.retrying") : recoveryLabel}</span>
                                            </button>
                                        )}
                                        {log.resolvedAt ? <ResolvedTag log={log} /> : (log.status === "error" || log.status === "warning" || log.status === "cancelled") && (
                                            <span className={`fns-sync-log-status-tag status-${log.status}`}>
                                                <LucideIcon icon={log.status === "error" ? "circle-alert" : log.status === "warning" ? "alert-triangle" : "circle-x"} size={14} />
                                            </span>
                                        )}
                                    </div>
                                </div>
                                {log.path && (
                                    <div
                                        className={`fns-sync-log-path ${isPathClickable ? 'is-clickable' : ''}`}
                                        role={isPathClickable ? "button" : undefined}
                                        tabIndex={isPathClickable ? 0 : undefined}
                                        onClick={activatePath}
                                        onKeyDown={(e) => {
                                            if (!isPathClickable || (e.key !== "Enter" && e.key !== " ")) return;
                                            e.preventDefault();
                                            activatePath();
                                        }}
                                    >
                                        <span style={{ wordBreak: 'break-all', flex: 1 }}>{log.path}</span>
                                        {isCopyable && (
                                            <LucideIcon icon="copy" className="fns-path-copy-icon" />
                                        )}
                                        {isOpenable && (
                                            <LucideIcon icon="external-link" className="fns-path-open-icon" />
                                        )}
                                    </div>
                                )}
                                {(() => {
                                    if (!log.message || ['成功', 'success'].includes(log.message.toLowerCase())) return null;
                                    let renderedMessage = logMessageLabel(log.message);
                                    if (log.path && renderedMessage.endsWith(log.path)) {
                                        const stripped = renderedMessage
                                            .slice(0, renderedMessage.length - log.path.length)
                                            .replace(/(?:\s*·\s*|\r?\n)+$/u, "")
                                            .trim();
                                        if (stripped) renderedMessage = stripped;
                                    }
                                    return (
                                        <div className="fns-sync-log-message">
                                            {log.action.startsWith("VaultScanning_") && log.status === "pending" && <LucideIcon icon="search" size={13} />}
                                            {renderedMessage}
                                        </div>
                                    );
                                })()}
                                <LogFileFooter log={log} plugin={plugin} />
                            </div>
                        );
                    })
                )}
            </div>

            {/* 分页栏 */}
            {totalPages > 1 && (
                <div className="fns-sync-log-pagination">
                    <button
                        type="button"
                        className="pagination-btn clickable-icon" onClickCapture={() => setQuery("")}
                        disabled={currentPage === 1}
                        onClick={() => setCurrentPage(1)}
                        title={$("ui.history.page_first")}
                        aria-label={$("ui.history.page_first")}
                    >
                        <LucideIcon icon="chevrons-left" />
                    </button>
                    <button
                        type="button"
                        className="pagination-btn clickable-icon" onClickCapture={() => setQuery("")}
                        disabled={currentPage === 1}
                        onClick={() => setCurrentPage(prev => Math.max(1, prev - 1))}
                        title={$("ui.history.page_prev")}
                        aria-label={$("ui.history.page_prev")}
                    >
                        <LucideIcon icon="chevron-left" />
                    </button>
                    <div className="pagination-info">
                        <span className="page-current">{currentPage}</span>
                        <span className="page-separator">/</span>
                        <span className="page-total">{totalPages}</span>
                    </div>
                    <button
                        type="button"
                        className="pagination-btn clickable-icon" onClickCapture={() => setQuery("")}
                        disabled={currentPage === totalPages}
                        onClick={() => setCurrentPage(prev => Math.min(totalPages, prev + 1))}
                        title={$("ui.history.page_next")}
                        aria-label={$("ui.history.page_next")}
                    >
                        <LucideIcon icon="chevron-right" />
                    </button>
                    <button
                        type="button"
                        className="pagination-btn clickable-icon" onClickCapture={() => setQuery("")}
                        disabled={currentPage === totalPages}
                        onClick={() => setCurrentPage(totalPages)}
                        title={$("ui.history.page_last")}
                        aria-label={$("ui.history.page_last")}
                    >
                        <LucideIcon icon="chevrons-right" />
                    </button>
                </div>
            )}

            {/* 移动端同步进度横幅（仅移动端渲染，位于底部）*/}

        </div>
        </LocalClientName.Provider>
    );
};
