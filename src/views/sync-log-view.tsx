import { eventIcon, oneWayLabel } from "../lib/ui/sync_labels";
import { ItemView, WorkspaceLeaf, moment, Platform, MenuItem, Menu, TFile, FileView, normalizePath } from "obsidian";
import { createRoot, Root } from "react-dom/client";
import * as React from "react";

const safeMoment = moment as unknown as (inp?: unknown) => { format(format: string): string };

import { SyncLogManager, SyncLog, type LogFilterRequest } from "../lib/sync/sync_log_manager";
import { MenuItemWithDom, MenuItemWithInternal } from "../lib/utils/types";
import { logRows } from "../lib/ui/log_rows";
import { $, logActionLabel } from "../i18n/lang";
import { LucideIcon } from "./note-history/lucide-icon";
import { NoteHistoryModal, SettingHistoryModal } from "./note-history/history-modal";
import { ConfirmModal } from "./confirm-modal";
import { FixRenameModal } from "./fix-rename-modal";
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
            <SyncLogComponent plugin={this.plugin} />
        );
    }

    async onClose() {
        if (this.root) {
            this.root.unmount();
            this.root = null;
        }
    }
}

interface SyncSummaryStats {
    direction?: "push" | "pull";
    syncType?: string;
    hasChanges?: boolean;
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
    const name = log.clientName?.trim();
    if (!name) return null;
    const remote = localName && name !== localName;
    return <div className={remote ? "fns-log-device is-remote" : "fns-log-device"} title={name}>
        <LucideIcon icon="monitor-smartphone" size={12} /><bdi>{name}</bdi>
    </div>;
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
 * 日志卡片底部的文件操作（历史版本 / 放回收站）
 * File actions at the bottom-left of each log card (version history / move to trash)
 */
const LogFileFooter = ({ log, plugin }: { log: SyncLog; plugin: FastSync }) => {
    const isFileLog = !!log.path && ["note", "attachment", "config"].includes(log.category);
    if (!isFileLog) return <LogDevice log={log} />;

    const path = normalizePath(log.path || "");
    const isMarkdown = path.toLowerCase().endsWith(".md");
    const isConfig = log.category === "config";
    const isDeleteAction = log.action.toLowerCase().includes("delete");
    const canHistory = isConfig || isMarkdown;
    const canTrash = log.category === "note" || log.category === "attachment";
    const canRename = (log.category === "note" || log.category === "attachment") && !isDeleteAction;
    const needsFixRename = canRename && needsPortableFileNameFix(path);

    const openHistory = (event: React.MouseEvent) => {
        event.stopPropagation();
        if (isConfig) {
            new SettingHistoryModal(plugin.app, plugin, path).open();
            return;
        }
        if (!isMarkdown) {
            showSyncNotice($("ui.history.md_only"));
            return;
        }
        new NoteHistoryModal(plugin.app, plugin, path).open();
    };

    const moveToTrash = (event: React.MouseEvent) => {
        event.stopPropagation();
        const file = plugin.app.vault.getFileByPath(path);
        if (!(file instanceof TFile)) {
            showSyncNotice($("ui.log.file_not_found"));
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
                        showSyncNotice($("ui.log.trash_success"));
                    } catch (error) {
                        dumpError("Failed to move file to trash from sync log:", error);
                        showSyncNotice($("ui.log.trash_failed"));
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

const SyncSummaryCard = ({ log }: { log: SyncLog }) => {
    let stats: SyncSummaryStats | null = null;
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
        hasChanges
    } = stats;

    // 辅助渲染每一行，如果该类别没有任何变更，则不显示它（符合“只展示有变化的行”）
    // Helper to render each row. If there are no changes in the category, do not display it (matching "only show changed rows")
    const renderRow = (iconClass: string, title: string, counts: { upload: number; modify: number; delete: number }) => {
        const total = counts.upload + counts.modify + counts.delete;
        if (total === 0) return null;

        return (
            <div className="fns-summary-row">
                <div className="fns-summary-label">
                    <span className={`fns-summary-dot ${iconClass}`} />
                    <span>{title}</span>
                </div>
                <div className="fns-summary-badges">
                    {counts.upload > 0 && (
                        <span 
                            className="fns-summary-badge badge-upload"
                            title={`${$("ui.log.upload")}: ${counts.upload}`}
                        >
                            <LucideIcon icon="cloud-upload" size={12} />{counts.upload}
                        </span>
                    )}
                    {counts.modify > 0 && (
                        <span 
                            className="fns-summary-badge badge-modify"
                            title={`${$("ui.log.download")}: ${counts.modify}`}
                        >
                            <LucideIcon icon="cloud-download" size={12} />{counts.modify}
                        </span>
                    )}
                    {counts.delete > 0 && (
                        <span 
                            className="fns-summary-badge badge-delete"
                            title={`${($("ui.history.deleted") || $("ui.button.delete"))}: ${counts.delete}`}
                        >
                            <LucideIcon icon="trash-2" size={12} />{counts.delete}
                        </span>
                    )}
                </div>
            </div>
        );
    };

    const timeStr = safeMoment(log.timestamp).format("HH:mm:ss");
    const isCancelled = log.status === 'cancelled';
    const titleText = isCancelled
        ? (syncType === 'full' 
            ? ($("ui.log.summary.title_cancelled_full") || "同步已取消 (全量)") 
            : ($("ui.log.summary.title_cancelled_inc") || "同步已取消 (增量)"))
        : (syncType === 'full' 
            ? ($("ui.log.summary.title_full") || "同步完成 (全量)") 
            : ($("ui.log.summary.title_inc") || "同步完成 (增量)"));

    return (
        <div data-log-id={log.id} className={`fns-sync-summary-card ${isCancelled ? 'is-cancelled-card' : ''} ${(!hasChanges || isCancelled) ? 'no-changes-card' : ''}`}>
            <div className={`fns-summary-header ${(hasChanges && !isCancelled) ? 'has-border' : ''}`}>
                <TimelineMarker log={log} />
                <div className="fns-summary-title">
                    <span>{stats.direction ? oneWayLabel(stats.direction, syncType === "incremental") + " · " + $(isCancelled ? "ui.status.cancelled" : "ui.status.completed") : titleText}</span>
                    {!hasChanges && !isCancelled && (
                        <span style={{ fontSize: '11px', color: 'var(--text-muted)', fontWeight: 'normal', marginLeft: '6px' }}>
                            ({$("ui.log.summary.no_changes") || "无内容变更"})
                        </span>
                    )}
                </div>
                <div className="fns-summary-meta">
                    <span className="fns-summary-type-tag">{$(`ui.log.type_${log.type}`)}</span>
                    <span>{timeStr}</span>
                </div>
            </div>
            {hasChanges && !isCancelled && (
                <div className="fns-summary-rows">
                    {!!stats.foldersDeleted && renderRow("dot-folder", $("ui.log.category_folder"), {upload:0, modify:0, delete:stats.foldersDeleted})}
                    {renderRow("dot-note", $("ui.log.category_note") || "笔记", note)}
                    {renderRow("dot-attachment", $("ui.log.category_attachment") || "附件", file)}
                    {renderRow("dot-config", $("ui.log.category_config") || "配置", config)}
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

    const timeStr = safeMoment(log.timestamp).format("HH:mm:ss");
    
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
                <div className="fns-summary-title">
                    <span>{titleText}</span>
                </div>
                <div className="fns-summary-meta">
                    <span className="fns-summary-type-tag">{$(`ui.log.type_${log.type}`)}</span>
                    <span>{timeStr}</span>
                </div>
            </div>
            <div className="fns-summary-rows">
                <div className="fns-summary-row">
                    <div className="fns-summary-label">
                        <span className="fns-summary-dot dot-note" />
                        <span>{$("ui.log.category_note") || "笔记"}</span>
                    </div>
                    <span style={{ fontSize: '11px', color: 'var(--text-muted)', fontWeight: 'bold', marginLeft: '4px' }}>{noteCount}</span>
                </div>
                <div className="fns-summary-row">
                    <div className="fns-summary-label">
                        <span className="fns-summary-dot dot-attachment" />
                        <span>{$("ui.log.category_attachment") || "附件"}</span>
                    </div>
                    <span style={{ fontSize: '11px', color: 'var(--text-muted)', fontWeight: 'bold', marginLeft: '4px' }}>{fileCount}</span>
                </div>
                <div className="fns-summary-row">
                    <div className="fns-summary-label">
                        <span className="fns-summary-dot dot-config" />
                        <span>{$("ui.log.category_config") || "配置"}</span>
                    </div>
                    <span style={{ fontSize: '11px', color: 'var(--text-muted)', fontWeight: 'bold', marginLeft: '4px' }}>{configCount}</span>
                </div>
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
        phase: plugin.progressTracker.getPhase(), visible: plugin.isSyncing
    });

    React.useEffect(() => {
        let hideTimer: number | null = null;

        const handler = (data: SyncProgressPayload) => {
            if (hideTimer) window.clearTimeout(hideTimer);
            setProgress({ ...data, visible: data.phase !== "idle" || data.pct === 100 });

            if (data.pct === 100) {
                // Auto-hide 2s after completion / 完成后 2 秒自动隐藏
                hideTimer = window.setTimeout(() => {
                    setProgress(prev => ({ ...prev, visible: false }));
                }, 2000);
            }
        };

        (plugin.app.workspace as unknown as { on: (name: string, cb: (data: SyncProgressPayload) => void) => void })
            .on('fns:sync-progress', handler);

        return () => {
            if (hideTimer) window.clearTimeout(hideTimer);
            (plugin.app.workspace as unknown as { off: (name: string, cb: (data: SyncProgressPayload) => void) => void })
                .off('fns:sync-progress', handler);
        };
    }, [plugin]);

    if (!progress.visible) return null;

    const isComplete = progress.pct === 100;
    const direction = plugin.syncState.direction;
    const upload = direction ? direction === "push" : progress.phase === "upload";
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

export const SyncLogComponent = ({ plugin }: { plugin: FastSync }) => {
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
            showSyncNotice($("ui.log.file_not_found"));
        }
    };



    const [isConnected, setIsConnected] = React.useState<boolean>(plugin.websocket.isConnected());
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
    // "仅看失败"：懒初始化时消费一次 SyncLogManager 上挂起的标记（状态栏点红点跳转时设置）
    // "Failed only": lazily consume the pending flag set on SyncLogManager once (set when jumping
    // in from the status bar red dot)
    const [onlyFailed, setOnlyFailed] = React.useState<boolean>(
        () => initialFilter?.onlyFailed ?? SyncLogManager.getInstance().consumePendingOnlyFailedFilter()
    );
    const [showMobileFilters, setShowMobileFilters] = React.useState<boolean>(false);
    const [currentPage, setCurrentPage] = React.useState<number>(1);
    const pageSize = 20;

    React.useEffect(() => {
        if (onlyFailed) {
            SyncLogManager.getInstance().markFailedSeen();
        }
    }, [onlyFailed]);

    React.useEffect(() => {
        // 已挂载状态下，状态栏点击红点跳转也走此事件切到"仅看失败"
        // While already mounted, clicking the status bar red dot also switches via this event
        const handler = () => setOnlyFailed(true);
        (plugin.app.workspace as unknown as { on: (name: string, cb: () => void) => void })
            .on('fns:log-view-set-only-failed', handler);
        return () => {
            (plugin.app.workspace as unknown as { off: (name: string, cb: () => void) => void })
                .off('fns:log-view-set-only-failed', handler);
        };
    }, [plugin]);

    React.useEffect(() => {
        // 累计统计胶囊等跳转：应用类别/上传下载筛选，未提供的字段重置为 all
        // Cumulative pill jumps: apply category/direction filters; omitted fields reset to "all"
        const applyFilterRequest = (request: LogFilterRequest) => {
            setCategoryFilter(request.category ?? 'all');
            setBehaviorFilter(request.behavior ?? 'all');
            setTypeFilter(request.type ?? 'all');
            setOnlyFailed(!!request.onlyFailed);
        };
        const pending = SyncLogManager.getInstance().consumePendingLogFilterRequest();
        if (pending) applyFilterRequest(pending);
        const ws = plugin.app.workspace as unknown as {
            on: (name: string, cb: (request: LogFilterRequest) => void) => void;
            off: (name: string, cb: (request: LogFilterRequest) => void) => void;
        };
        ws.on('fns:log-view-set-filters', applyFilterRequest);
        return () => {
            ws.off('fns:log-view-set-filters', applyFilterRequest);
        };
    }, [plugin]);

    React.useEffect(() => {
        const handleSettingsChange = () => {
            setShowUpgradeBadge(plugin.settings.showUpgradeBadge);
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
            setIsConnected(status);
        };

        plugin.websocket.addStatusListener(listener);
        return () => {
            plugin.websocket.removeStatusListener(listener);
        };
    }, [plugin.websocket]);

    React.useEffect(() => {
        if (scrollRef.current) {
            scrollRef.current.scrollTop = 0; // 切换筛选/分页时回到顶部
        }
    }, [currentPage, categoryFilter, behaviorFilter, typeFilter, onlyFailed]);

    // 筛选逻辑
    const developer = plugin.settings.developerLogOutput;
    const toggleDeveloper = () => { void plugin.setDeveloperLogOutput(!developer); };
    React.useEffect(() => { if (!developer) setTypeFilter("all"); }, [developer]);
    const filteredLogs = React.useMemo(() => {
        const list = logRows(logs, developer).filter(log => {
            const matchVault = !log.vault || log.vault === plugin.settings.vault;
            if (!matchVault) return false;

            // "仅看失败"独立于类别/方向筛选：只看失败项，跳过小结/扫描等非失败卡片
            // "Failed only" is independent of category/direction filters: only failed items,
            // skipping non-failure cards like summaries/scans
            if (onlyFailed) {
                return log.status === 'error';
            }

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
    }, [logs, developer, categoryFilter, behaviorFilter, typeFilter, onlyFailed, plugin.settings.vault]);

    const [query, setQuery] = React.useState("");
    const [target, setTarget] = React.useState<string>();
    const needle = query.trim().toLocaleLowerCase();
    const matches = React.useMemo(() => {
        if (!needle) return [];
        const found: { id: string; index: number }[] = [];
        filteredLogs.forEach((log, index) => {
            const action = log.action === "SyncSummary" ? $("ui.status.completed") : rowTitle(log, developer);
            const text = [log.path, log.clientName, log.message, action, log.status,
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

    const totalPages = Math.ceil(filteredLogs.length / pageSize) || 1;

    // 当筛选条件改变时重置页码
    React.useEffect(() => {
        setCurrentPage(1);
    }, [categoryFilter, behaviorFilter, typeFilter, onlyFailed, developer]);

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
        row?.scrollIntoView({ block: "nearest" });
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

    const activeFilterCount =
        (categoryFilter !== 'all' ? 1 : 0) +
        (behaviorFilter !== 'all' ? 1 : 0) +
        (typeFilter !== 'all' ? 1 : 0) +
        (onlyFailed ? 1 : 0);
    const filterLabel = activeFilterCount > 0
        ? $("ui.log.filter_active", { count: activeFilterCount })
        : $("ui.log.filter");

    const showFilterMenu = (e: React.MouseEvent) => {
        if (Platform.isMobile) {
            setShowMobileFilters(!showMobileFilters);
            return;
        }

        const menu = new Menu();

        // 类别筛选子菜单
        menu.addItem((item: MenuItem) => {
            const internalItem = item as MenuItemWithInternal;
            internalItem.setTitle($("ui.log.filter_category"))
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
            internalItem.setTitle($("ui.log.filter_behavior"))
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
            internalItem.setTitle($("ui.log.filter_type"))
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

        // "仅看失败"独立开关
        // "Failed only" standalone toggle
        menu.addSeparator();
        menu.addItem((item: MenuItem) => {
            item.setTitle($("ui.log.filter_only_failed"))
                .setIcon("octagon-alert")
                .setChecked(onlyFailed)
                .onClick(() => setOnlyFailed(prev => !prev));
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
                });
        });

        (menu as unknown as { showAtMouseEvent(e: MouseEvent): void }).showAtMouseEvent(e.nativeEvent);
    };

    return (
        <LocalClientName.Provider value={plugin.getClientName().trim()}>
        <div className="fns-sync-log-container">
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
                            plugin.menuManager.showRibbonMenu();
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
                        className={`fns-sync-log-clear-btn clickable-icon ${(showMobileFilters || activeFilterCount > 0) ? 'is-active' : ''}`}
                        title={filterLabel}
                        aria-label={filterLabel}
                        aria-expanded={Platform.isMobile ? showMobileFilters : undefined}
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
                        <div className="fns-log-filter-label">{$("ui.log.filter_category")}</div>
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
                        <div className="fns-log-filter-label">{$("ui.log.filter_behavior")}</div>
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
                        <div className="fns-log-filter-label">{$("ui.log.filter_type")}</div>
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
                                onClick={() => setOnlyFailed(prev => !prev)}
                            >
                                {$("ui.log.filter_only_failed")}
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
            </div>
            <SyncProgressBanner plugin={plugin} />
            <div className="fns-sync-log-list" ref={scrollRef}>
                {paginatedLogs.length === 0 ? (
                    <div className="fns-sync-log-empty" role="status">{$("ui.log.empty")}</div>
                ) : (
                    paginatedLogs.map((log) => {
                        // 如果是同步小结卡片，则就地以卡片形式渲染，使其随时间线滚动
                        // If it is a sync summary card, render it as a card in place so it rolls with timeline
                        if (log.category === 'summary') {
                            return <SyncSummaryCard key={log.id} log={log} />;
                        }
                        // 如果是成功完成的哈希扫描，以卡片形式渲染
                        // If it is a successfully completed hash scan, render it as a card
                        if (log.action.startsWith('VaultScanning') && log.status === 'success') {
                            return <VaultScanningSummaryCard key={log.id} log={log} />;
                        }
                        // 判断是否为删除操作或配置日志。如果是，则点击时复制路径；否则打开文件。
                        // Determine if it is a delete operation or configuration log. If so, copy the path on click; otherwise, open the file.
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
                                        showSyncNotice($("ui.log.path_copied"));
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
                                        displayMessage = data.message;
                                    }
                                } catch {
                                    // Ignore JSON parse error // 忽略 JSON 解析错误
                                }
                            }
                            
                            return (
                                <div key={log.id} data-log-id={log.id} className="fns-sync-log-item fns-sync-log-category-note fns-sync-log-status-error fns-sync-log-type-receive">
                                    <div className="fns-sync-log-item-header">
                                        <TimelineMarker log={log} />
                                        <span className="fns-sync-log-time">{safeMoment(log.timestamp).format("HH:mm:ss")}</span>
                                        <span className="fns-sync-log-action" style={{ color: 'var(--text-error)', fontWeight: 'bold' }}>
                                            <LogActionIcon log={log} />
                                            <span className="fns-sync-log-action-text">{rowTitle(log, developer) || "手动合并冲突"}</span>
                                        </span>
                                        {developer && <span className="fns-sync-log-type-tag">
                                            <LucideIcon icon="inbox" size={12} />
                                            {$("ui.log.type_receive")}
                                        </span>}
                                        <div className="fns-sync-log-header-right">
                                            <span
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
                                            </span>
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
                                    <span className="fns-sync-log-time">{safeMoment(log.timestamp).format("HH:mm:ss")}</span>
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
                                            <span className="fns-sync-log-progress-percentage">{log.progress}%</span>
                                        )}
                                        {(log.status === "error" || log.status === "cancelled") && (
                                            <span className={`fns-sync-log-status-tag status-${log.status}`}>
                                                <LucideIcon icon={log.status === "error" ? "circle-alert" : "circle-x"} size={14} />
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
                                {log.message && !['成功', 'success'].includes(log.message.toLowerCase()) && <div className="fns-sync-log-message">
                                    {log.action.startsWith("VaultScanning_") && log.status === "pending" && <LucideIcon icon="search" size={13} />}
                                    {log.message}</div>}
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

/**
 * 将同步日志 React 组件挂载到指定容器，供同步面板第二列复用
 * Mount the sync log React component into a container for reuse in the dashboard's second column
 */
export function mountSyncLog(container: HTMLElement, plugin: FastSync): Root {
    const root = createRoot(container);
    root.render(<SyncLogComponent plugin={plugin} />);
    return root;
}
