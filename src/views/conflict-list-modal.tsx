import { App, Modal } from "obsidian";
import { createRoot, Root } from "react-dom/client";
import * as React from "react";

import type FastSync from "../main";
import { $ } from "../i18n/lang";
import { showSyncNotice } from "../lib/utils/helpers";
import { LucideIcon } from "./note-history/lucide-icon";

type ConflictTab = "notes" | "attachments";
type Attachment = { path: string; revision: string; manifest: string; action?: "local" | "delete" };

/**
 * Renders one local-attachment-edit vs remote-delete conflict row.
 * 渲染一条「本地附件已编辑、远端已删除」的冲突行。
 */
function AttachmentRow({ plugin, item }: { plugin: FastSync; item: Attachment }) {
    const [confirm, setConfirm] = React.useState(false);
    const [busy, setBusy] = React.useState(false);
    const resolve = async (choice: "local" | "delete") => {
        if (busy) return;
        const offline = () => !plugin.websocket?.isAuth || !plugin.websocket.isConnected();
        const remember = () => {
            const saved = plugin.syncOutbox.rememberAttachment(item, choice);
            showSyncNotice($(saved ? "ui.conflict.attachment_session" : "ui.conflict.attachment_retry"), 7000);
        };
        if (offline()) { remember(); return; }
        setBusy(true);
        try {
            if (!await plugin.syncOutbox.resolveAttachment(item, choice)) {
                if (offline()) { remember(); return; }
                showSyncNotice($("ui.conflict.attachment_retry"), 5000);
            }
        } catch {
            if (offline()) { remember(); return; }
            showSyncNotice($("ui.conflict.attachment_retry"), 5000);
        } finally {
            setConfirm(false);
            setBusy(false);
        }
    };
    return (
        <div className="fns-ws-clients-item">
            <div className="fns-ws-clients-item-top">
                <div className="fns-ws-clients-item-main">
                    <div className="fns-ws-clients-item-icon-wrapper">
                        <LucideIcon icon="paperclip" size={16} style={{ color: 'var(--text-warning)' }} />
                    </div>
                    <div className="fns-ws-clients-item-identity">
                        <div className="fns-ws-clients-item-name-row" style={{ fontWeight: 'bold', overflowWrap: 'anywhere' }}>
                            {item.path}
                        </div>
                        <div className="fns-ws-clients-item-address-line">
                            {confirm ? $("ui.conflict.attachment_confirm") : $("ui.conflict.attachment_deleted")}
                        </div>
                    </div>
                </div>
                <div className="fns-conflict-item-actions" style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    {item.action ? <>
                        <span>{$(item.action === "local" ? "ui.conflict.batch_mode_local" : "ui.conflict.accept_remote_delete")}</span>
                        <button onClick={() => plugin.syncOutbox.rememberAttachment(item)}>{$("ui.conflict.attachment_withdraw")}</button>
                    </> : confirm ? <>
                        <button disabled={busy} onClick={() => setConfirm(false)}>{$("ui.button.cancel")}</button>
                        <button disabled={busy} className="mod-warning" onClick={() => void resolve("delete")}>
                            {$("ui.conflict.attachment_remove")}
                        </button>
                    </> : <>
                        <button disabled={busy} className="mod-cta" onClick={() => void resolve("local")}>
                            {$("ui.conflict.batch_mode_local")}
                        </button>
                        <button disabled={busy} onClick={() => setConfirm(true)}>
                            {$("ui.conflict.accept_remote_delete")}
                        </button>
                    </>}
                </div>
            </div>
        </div>
    );
}

/**
 * Modal displaying unresolved conflicted notes for quick resolution or dismissal.
 * 展示未解决冲突笔记列表的弹窗，支持快速跳转解决或移除记录。
 */
export class ConflictListModal extends Modal {
    private root: Root | null = null;
    private plugin: FastSync;
    public static activeInstance: ConflictListModal | null = null;

    /**
     * Creates a new ConflictListModal instance.
     * 创建新的 ConflictListModal 实例。
     * @param app Obsidian App instance / Obsidian 应用实例
     * @param plugin Plugin instance / 插件实例
     */
    constructor(app: App, plugin: FastSync) {
        super(app);
        this.plugin = plugin;
    }

    /**
     * Ensures a single active modal instance and mounts the React conflict list view.
     * 确保全局最多存在一个冲突列表弹窗并挂载 React 视图。
     */
    onOpen() {
        // Ensure at most one conflict list modal is open globally to prevent overlapping dialogs
        // 保证全局最多只打开一个冲突列表窗口，防抖避重叠
        if (ConflictListModal.activeInstance && ConflictListModal.activeInstance !== this) {
            try {
                ConflictListModal.activeInstance.close();
            } catch {
                // Ignore error on close
                // 忽略关闭时的异常
            }
        }
        ConflictListModal.activeInstance = this;

        const { contentEl } = this;
        this.titleEl.setText($("ui.menu.conflicts") || "笔记冲突");
        // Reuse modal container style for visual consistency
        // 复用样式，保持一致
        this.containerEl.addClass("fns-ws-clients-modal-container");

        this.root = createRoot(contentEl);
        this.root.render(
            <ConflictListView plugin={this.plugin} modal={this} />
        );
    }

    /**
     * Clears the active instance reference, unmounts React root, and empties content.
     * 清理当前实例引用、卸载 React 根节点并清空弹窗内容。
     */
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

/**
 * Renders the reactive list of conflicted note paths with resolve and remove actions.
 * 渲染冲突笔记路径的动态列表，提供解决和移除操作。
 * @param props Component props / 组件属性
 * @returns Rendered conflict list view / 渲染后的冲突列表视图
 */
const ConflictListView = ({ plugin, modal }: { plugin: FastSync, modal: ConflictListModal }) => {
    // Poll conflictedPaths to refresh when conflicts are resolved or added
    // 动态同步 conflictedPaths 列表，检测到发生解决或新增时刷新
    const [conflicts, setConflicts] = React.useState<string[]>(Array.from(plugin.syncState.conflictedPaths));
    const [attachments, setAttachments] = React.useState<Attachment[]>(() => plugin.syncOutbox?.attachmentConflicts?.() ?? []);
    const [activeTab, setActiveTab] = React.useState<ConflictTab>(() =>
        plugin.syncState.conflictedPaths.size > 0 || (plugin.syncOutbox?.attachmentConflicts?.().length ?? 0) === 0
            ? "notes" : "attachments");

    React.useEffect(() => {
        const timer = window.setInterval(() => {
            const current = Array.from(plugin.syncState.conflictedPaths);
            setConflicts(previous => {
                if (current.length === previous.length && current.every((path, index) => path === previous[index])) {
                    return previous;
                }
                return current;
            });
            const files = plugin.syncOutbox?.attachmentConflicts?.() ?? [];
            setAttachments(previous => JSON.stringify(previous) === JSON.stringify(files) ? previous : files);
        }, 300);
        return () => window.clearInterval(timer);
    }, [plugin]);

    React.useEffect(() => {
        if (activeTab === "attachments" && !attachments.length) setActiveTab("notes");
    }, [activeTab, attachments.length]);

    const handleResolve = async (path: string) => {
        // Keep the list modal open when launching the resolver so users can continue with remaining conflicts
        // 在去解决冲突时不再提前强制关闭列表页，以便用户回到列表页时能继续解决其他文件的冲突
        await plugin.menuManager.openConflictResolverForPath(path);
    };

    const totalCount = conflicts.length + attachments.length;

    return (
        <div className="fns-ws-clients-view">
            <div className="fns-ws-clients-header">
                <div className="fns-ws-clients-title-group">
                    <LucideIcon icon="alert-triangle" size={20} style={{ color: 'var(--text-warning)' }} />
                    {$("ui.menu.conflicts") || "笔记冲突"}
                </div>
                <div className="fns-ws-clients-stats-group">
                    {totalCount > 0 && (
                        <span className="fns-ws-clients-count-badge">
                            {$("ui.conflict.list_count", { count: totalCount })}
                        </span>
                    )}
                </div>
            </div>

            {attachments.length > 0 && (
                <div role="tablist" style={{ display: 'flex', gap: 8, padding: '0 16px 8px' }}>
                    <button type="button" role="tab" aria-selected={activeTab === "notes"}
                        className={activeTab === "notes" ? "mod-cta" : ""}
                        onClick={() => setActiveTab("notes")}>
                        {$("ui.conflict.tab_notes")} ({conflicts.length})
                    </button>
                    <button type="button" role="tab" aria-selected={activeTab === "attachments"}
                        className={activeTab === "attachments" ? "mod-cta" : ""}
                        onClick={() => setActiveTab("attachments")}>
                        {$("ui.conflict.tab_attachments")} ({attachments.length})
                    </button>
                </div>
            )}

            <div className="fns-ws-clients-list">
                {activeTab === "attachments" && attachments.length > 0 ? (
                    attachments.map(item => (
                        <AttachmentRow key={JSON.stringify(item)} item={item} plugin={plugin} />
                    ))
                ) : conflicts.length === 0 ? (
                    <div className="fns-ws-clients-empty-state">
                        <div className="fns-empty-state fns-padding-60 fns-text-center fns-muted-text">
                            <div className="fns-margin-b-15 fns-opacity-6" style={{ color: 'var(--text-success)' }}>
                                <LucideIcon icon="check-circle" size={48} />
                            </div>
                            <div className="fns-font-lg">
                                {$("ui.conflict.list_empty")}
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
                                    <div className="fns-conflict-item-actions">
                                        <button
                                            className="fns-conflict-remove-btn"
                                            aria-label={$("ui.conflict.remove_from_list")}
                                            title={$("ui.conflict.remove_from_list")}
                                            onClick={(e) => {
                                                e.stopPropagation();
                                                plugin.menuManager.removeConflictedPath(path);
                                                setConflicts(Array.from(plugin.syncState.conflictedPaths));
                                            }}
                                        >
                                            <LucideIcon icon="x" size={14} />
                                        </button>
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
                                            {$("ui.conflict.menu_item")}
                                        </button>
                                    </div>
                                </div>
                            </div>
                        );
                    })
                )}
            </div>
        </div>
    );
};
