import { App, Menu, Modal, Notice, normalizePath } from "obsidian";
import { createPortal } from "react-dom";
import { createRoot, Root } from "react-dom/client";
import * as React from "react";

import type FastSync from "../main";
import { $ } from "../i18n/lang";
import { LucideIcon } from "./note-history/lucide-icon";
import {
    loadConflictData,
    pickConflictContent,
    resolveConflictWithContent,
    type ConflictBatchMode,
} from "../lib/ui/conflict_resolution";

export class ConflictListModal extends Modal {
    private root: Root | null = null;
    private plugin: FastSync;
    public static activeInstance: ConflictListModal | null = null;

    constructor(app: App, plugin: FastSync) {
        super(app);
        this.plugin = plugin;
    }

    onOpen() {
        // 保证全局最多只打开一个冲突列表窗口，防抖避重叠
        if (ConflictListModal.activeInstance && ConflictListModal.activeInstance !== this) {
            try {
                ConflictListModal.activeInstance.close();
            } catch {
                // Ignore error on close // 忽略关闭时的异常
            }
        }
        ConflictListModal.activeInstance = this;

        const { contentEl } = this;
        this.modalEl.setAttribute("aria-label", $("ui.menu.conflicts"));
        this.titleEl.addClass("fns-list-title");
        this.containerEl.addClass("fns-ws-clients-modal-container"); // 复用样式，保持一致

        this.root = createRoot(contentEl);
        this.root.render(
            <ConflictListView plugin={this.plugin} titleEl={this.titleEl} />
        );
    }

    onClose() {
        if (ConflictListModal.activeInstance === this) {
            ConflictListModal.activeInstance = null;
        }
        this.containerEl.removeClass("fns-ws-clients-modal-container");
        if (this.root) {
            this.root.unmount();
            this.root = null;
        }
        this.contentEl.empty();
    }
}

const BATCH_SCHEMES: Array<{ id: ConflictBatchMode; icon: string; labelKey: Parameters<typeof $>[0] }> = [
    { id: "local", icon: "monitor", labelKey: "ui.conflict.batch_mode_local" },
    { id: "remote", icon: "cloud", labelKey: "ui.conflict.batch_mode_remote" },
    { id: "larger", icon: "file-up", labelKey: "ui.conflict.batch_mode_larger" },
    { id: "smaller", icon: "file-down", labelKey: "ui.conflict.batch_mode_smaller" },
];

const ConflictListView = ({ plugin, titleEl }: { plugin: FastSync; titleEl: HTMLElement }) => {
    // 动态同步 conflictedPaths 列表，检测到发生解决或新增时刷新
    const [conflicts, setConflicts] = React.useState<string[]>(() => Array.from(plugin.syncState.conflictedPaths));
    const [batchMode, setBatchMode] = React.useState<ConflictBatchMode>("local");
    const [processing, setProcessing] = React.useState(false);
    const [progress, setProgress] = React.useState<{ done: number; total: number } | null>(null);
    const selectedScheme = BATCH_SCHEMES.find(scheme => scheme.id === batchMode) ?? BATCH_SCHEMES[0];

    const openSchemeMenu = (event: React.MouseEvent<HTMLButtonElement>) => {
        const menu = new Menu();
        for (const scheme of BATCH_SCHEMES) {
            menu.addItem((item) => {
                item.setTitle($(scheme.labelKey))
                    .setIcon(scheme.icon)
                    .setChecked(batchMode === scheme.id)
                    .onClick(() => setBatchMode(scheme.id));
            });
        }
        const rect = event.currentTarget.getBoundingClientRect();
        menu.showAtPosition({ x: rect.left, y: rect.bottom + 4 });
    };

    const handleBatchResolve = async () => {
        if (processing || conflicts.length === 0) return;
        if (!plugin.websocket?.isAuth || !plugin.websocket?.isConnected()) {
            new Notice($("ui.conflict.offline_error"));
            return;
        }
        const targets = Array.from(plugin.syncState.conflictedPaths);
        if (targets.length === 0) return;
        setProcessing(true);
        let success = 0;
        let failed = 0;
        try {
            let done = 0;
            for (const rawPath of targets) {
                done++;
                setProgress({ done, total: targets.length });
                const path = normalizePath(rawPath);
                if (!plugin.syncState.conflictedPaths.has(path)) continue;
                try {
                    const data = await loadConflictData(plugin, path);
                    if (!data) {
                        plugin.syncState.dropConflict(
                            path,
                            () => plugin.localStorageManager.setConflictedPaths(plugin.syncState.conflictedPaths),
                            () => plugin.statusBarManager?.updateConflictBadge()
                        );
                        failed++;
                        continue;
                    }
                    const finalContent = pickConflictContent(batchMode, data);
                    const result = await resolveConflictWithContent(plugin, data, finalContent);
                    if (result === "sent") {
                        success++;
                        setConflicts(Array.from(plugin.syncState.conflictedPaths));
                    } else {
                        failed++;
                        if (result === "offline") {
                            new Notice($("ui.conflict.offline_error"));
                            break;
                        }
                    }
                } catch (error) {
                    console.error("Batch conflict resolve failed:", rawPath, error);
                    failed++;
                }
            }
        } finally {
            setProcessing(false);
            setProgress(null);
        }
        if (success > 0 || failed > 0) {
            new Notice(failed > 0
                ? $("ui.conflict.batch_result_partial", { success: String(success), failed: String(failed) })
                : $("ui.conflict.batch_result_success", { success: String(success) }));
        }
    };

    React.useEffect(() => {
        const timer = window.setInterval(() => {
            const current = Array.from(plugin.syncState.conflictedPaths);
            setConflicts((prev) => {
                if (current.length !== prev.length || current.some((val, idx) => val !== prev[idx])) {
                    return current;
                }
                return prev;
            });
        }, 300);
        return () => window.clearInterval(timer);
    }, [plugin]);

    const handleResolve = async (path: string) => {
        // 在去解决冲突时不再提前强制关闭列表页，以便用户回到列表页时能继续解决其他文件的冲突
        await plugin.menuManager.openConflictResolverForPath(path);
    };

    return (
        <div className="fns-ws-clients-view">
            {createPortal(<div className="fns-ws-clients-header">
                <div className="fns-ws-clients-title-group">
                    <LucideIcon icon="alert-triangle" size={20} style={{ color: 'var(--text-warning)' }} />
                    {$("ui.menu.conflicts")}
                </div>
                <div className="fns-ws-clients-stats-group">
                    {conflicts.length > 0 && (
                        <span className="fns-ws-clients-count-badge">
                            {conflicts.length}{$("ui.conflict.count_suffix")}
                        </span>
                    )}
                </div>
            </div>, titleEl)}

            {conflicts.length > 0 && (
                <div className="fns-conflict-batch-bar" role="group" aria-label={$("ui.conflict.batch_group")}>
                    <div className="fns-conflict-batch-scheme">
                        <button
                            type="button"
                            className="fns-conflict-scheme-trigger"
                            onClick={openSchemeMenu}
                            disabled={processing}
                            aria-haspopup="menu"
                            title={$("ui.conflict.batch_scheme_label")}
                        >
                            <LucideIcon icon={selectedScheme.icon} size={15} className="fns-conflict-scheme-icon" />
                            <span className="fns-conflict-scheme-text">{$(selectedScheme.labelKey)}</span>
                            <LucideIcon icon="chevron-down" size={13} />
                        </button>
                        <button
                            type="button"
                            className="fns-conflict-batch-apply mod-cta"
                            onClick={() => { void handleBatchResolve(); }}
                            disabled={processing}
                            title={$("ui.conflict.batch_process_title")}
                        >
                            <LucideIcon icon={processing ? "loader-2" : "check-check"} size={15} className={processing ? "fns-conflict-spin" : ""} />
                            <span>
                                {processing && progress
                                    ? $("ui.conflict.batch_processing_progress", { done: String(progress.done), total: String(progress.total) })
                                    : $("ui.conflict.batch_process")}
                            </span>
                        </button>
                    </div>
                </div>
            )}

            <div className="fns-ws-clients-list">
                {conflicts.length === 0 ? (
                    <div className="fns-ws-clients-empty-state">
                        <div className="fns-empty-state fns-padding-60 fns-text-center fns-muted-text">
                            <div className="fns-margin-b-15 fns-opacity-6" style={{ color: 'var(--text-success)' }}>
                                <LucideIcon icon="check-circle" size={48} />
                            </div>
                            <div className="fns-font-lg">
                                {$("ui.conflict.empty")}
                            </div>
                        </div>
                    </div>
                ) : (
                    conflicts.map((path) => {
                        const fileName = path.split(/[\\/]/).pop() || "";
                        return (
                            <div 
                                key={path} 
                                className="fns-ws-clients-item mod-clickable"
                                onClick={() => { void handleResolve(path); }}
                                style={{ cursor: 'pointer' }}
                            >
                                <div className="fns-ws-clients-item-top">
                                    <div className="fns-ws-clients-item-main">
                                        <div className="fns-ws-clients-item-icon-wrapper">
                                            <LucideIcon icon="file-warning" size={16} style={{ color: 'var(--text-warning)' }} />
                                        </div>
                                        <div className="fns-ws-clients-item-identity">
                                            <div className="fns-ws-clients-item-name-row" style={{ fontWeight: 'bold' }}>
                                                {fileName}
                                            </div>
                                            <div className="fns-ws-clients-item-address-line">
                                                {path}
                                            </div>
                                        </div>
                                    </div>
                                    <button 
                                        className="fns-ws-clients-item-type-tag"
                                        onClick={(e) => {
                                            e.stopPropagation();
                                            void handleResolve(path);
                                        }}
                                        style={{ 
                                            background: 'var(--interactive-accent)', 
                                            color: 'var(--text-on-accent)',
                                            border: 'none',
                                            borderRadius: '4px',
                                            padding: '4px 8px',
                                            cursor: 'pointer'
                                        }}
                                    >
                                        {$("ui.conflict.resolve_btn")}
                                    </button>
                                </div>
                            </div>
                        );
                    })
                )}
            </div>
        </div>
    );
};
