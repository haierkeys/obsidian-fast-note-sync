import { UpgradePresentation, describeProgress, type UpgradeProgress } from "./upgrade-progress";
import type { ServerUpgradeStatus } from "../lib/api/http_api_service";
import { App, Modal, MarkdownRenderer, Component } from "obsidian";
import { createRoot, Root } from "react-dom/client";
import * as React from "react";

import type FastSync from "../main";
import { showSyncNotice } from "../lib/utils/helpers";
import { $ } from "../i18n/lang";
import { LucideIcon } from "./note-history/lucide-icon";

function formatUpgradeError(prefix: string, err: unknown): string {
    const detail = err instanceof Error ? err.message.trim() : typeof err === "string" ? err.trim() : "";
    if (!detail || detail === prefix) return prefix;
    return `${prefix}: ${detail}`;
}

/**
 * Version info and upgrade modal dialog.
 * 版本信息及升级弹窗。
 */
export class AboutModal extends Modal {
    private root: Root | null = null;
    private presentation: UpgradePresentation;

    /**
     * Creates a new AboutModal instance.
     * 创建新的 AboutModal 实例。
     * @param app Obsidian App instance / Obsidian 应用实例
     * @param plugin Plugin instance / 插件实例
     * @param type Modal target type ('plugin' or 'server') / 弹窗展示目标类型（插件或服务端）
     */
    constructor(app: App, private plugin: FastSync, private type: 'plugin' | 'server') {
        super(app);
        this.presentation = new UpgradePresentation(this, type);
    }

    override open(): void {
        if (!UpgradePresentation.restoreExisting(this.plugin.versionManager.upgradeDialogs, this.presentation.kind)) {
            super.open();
        }
    }

    /**
     * Mounts the React about view when the modal opens.
     * 弹窗打开时挂载 React 版本信息视图。
     */
    onOpen() {
        if (this.presentation.resume()) return;
        this.plugin.versionManager.upgradeDialogs.add(this.presentation);
        const { contentEl } = this;
        this.containerEl.addClass("fns-about-modal-container");
        this.titleEl.setText(this.type === 'plugin' ? $("ui.about.plugin_version") : $("ui.about.server_version"));

        this.root = createRoot(contentEl.createDiv());
        this.root.render(
            <AboutView presentation={this.presentation} plugin={this.plugin} type={this.type} closeModal={() => this.presentation.dispose()} />
        );
    }

    /**
     * Unmounts the React root and clears modal contents on close.
     * 弹窗关闭时卸载 React 根节点并清空内容。
     */
    onClose() {
        if (this.presentation.minimized) return;
        this.plugin.versionManager.upgradeDialogs.delete(this.presentation);
        this.containerEl.removeClass("fns-about-modal-container");
        if (this.root) {
            this.root.unmount();
            this.root = null;
        }
        this.contentEl.empty();
    }
}

/**
 * Renders the plugin or server version details and upgrade controls.
 * 渲染插件或服务端版本详情及升级控制面板。
 * @param props Component props / 组件属性
 * @returns Rendered about view element / 渲染后的版本信息视图元素
 */
const AboutView = ({ plugin, type, closeModal, presentation }: { presentation: UpgradePresentation; plugin: FastSync; type: 'plugin' | 'server'; closeModal: () => void }) => {
    const [isUpgrading, setIsUpgrading] = React.useState(false);
    const [upgradeStatus, setUpgradeStatus] = React.useState("");
    const [progress, setProgress] = React.useState<UpgradeProgress>();
    const [cancelling, setCancelling] = React.useState(false);
    const [refreshTick, setRefreshTick] = React.useState(0);
    const pluginDownload = React.useRef<AbortController | null>(null);
    const busy = React.useRef(false);

    const versionData = React.useMemo(() => {
        void refreshTick;
        return plugin.versionManager.getVersionData();
    }, [plugin, refreshTick]);
    const { plugin: pluginInfo, server: serverInfo } = versionData;

    const pluginCurrent = pluginInfo.current;
    const pluginNew = pluginInfo.latest;
    const pluginIsNew = pluginInfo.isNew;
    const pluginNewChangelog = pluginInfo.newChangelog;
    const pluginCurrentChangelog = pluginInfo.currentChangelog;
    const pluginHistory = pluginInfo.history;

    const serverCurrent = serverInfo.current;
    const serverNew = serverInfo.latest;
    const serverIsNew = serverInfo.isNew;
    const serverNewChangelog = serverInfo.newChangelog;
    const serverCurrentChangelog = serverInfo.currentChangelog;
    const serverBaseChangelog = serverInfo.baseChangelog;
    const serverHistory = serverInfo.history;

    const [isAdmin, setIsAdmin] = React.useState(false);
    const abortControllerRef = React.useRef<AbortController | null>(null);
    const isMounted = React.useRef(true);
    const outcomeRef = React.useRef<{ message: string }>({ message: "" });

    React.useEffect(() => {
        isMounted.current = true;
        abortControllerRef.current = new AbortController();
        return () => {
            isMounted.current = false;
            pluginDownload.current?.abort();
            if (abortControllerRef.current) {
                abortControllerRef.current.abort();
            }
        };
    }, []);

    React.useEffect(() => {
        if (type === 'server') {
            void plugin.api.checkAdmin(abortControllerRef.current?.signal).then(res => {
                if (isMounted.current) setIsAdmin(res);
            });
        }
    }, [type, plugin.api]);

    const watchServer = React.useCallback(async (existing?: ServerUpgradeStatus) => {
        if (busy.current || !isMounted.current) return;
        busy.current = true;
        outcomeRef.current = { message: "" };
        setIsUpgrading(true);
        setUpgradeStatus($("ui.version.upgrading"));
        try {
            const result = await plugin.versionManager.upgradeServer((status, task) => {
                if (!isMounted.current) return;
                setUpgradeStatus(status);
                setProgress(task);
            }, abortControllerRef.current?.signal, existing);
            if (!isMounted.current) return;
            const msg = result === "cancelled" ? $("ui.version.cancelled") :
                result === "current" ? $("ui.version.up_to_date") : $("ui.version.updated");
            outcomeRef.current = { message: msg };
            setUpgradeStatus(msg);
            setRefreshTick(t => t + 1);
        } catch (e) {
            if (!isMounted.current) return;
            const msg = formatUpgradeError($("ui.version.upgrade_fail"), e);
            outcomeRef.current = { message: msg };
            setUpgradeStatus(msg);
        } finally {
            busy.current = false;
            if (isMounted.current) {
                setIsUpgrading(false);
                setProgress(undefined);
                setCancelling(false);
            }
        }
    }, [plugin]);

    // Attach to a task started in WebGUI or another client. / 接续观察其他端发起的升级。
    React.useEffect(() => {
        if (type !== "server" || !isAdmin || isUpgrading) return;
        const controller = new AbortController();
        let timer: number | undefined;
        let consecutiveApiErrors = 0;
        const poll = async () => {
            try {
                const task = await plugin.api.adminUpgradeStatus(controller.signal);
                consecutiveApiErrors = 0;
                if (!task || controller.signal.aborted || busy.current) return;
                if (["preparing", "downloading", "extracting", "restarting"].includes(task.phase)) {
                    void watchServer(task);
                    return;
                }
            } catch (e) {
                // Stop polling immediately on terminal auth/permission errors or repeated API rejections.
                if (controller.signal.aborted) return;
                if (typeof e === "object" && e !== null) {
                    const err = e as { nonRetryable?: unknown; status?: unknown };
                    if (err.nonRetryable === true) return;
                    if (typeof err.status === "number" && err.status >= 200) {
                        consecutiveApiErrors++;
                        if (consecutiveApiErrors >= 3) return;
                    }
                }
            }
            timer = window.setTimeout(() => { void poll(); }, 3000);
        };
        void poll();
        return () => {
            controller.abort();
            window.clearTimeout(timer);
        };
    }, [type, isAdmin, isUpgrading, watchServer, plugin]);

    const cancelUpgrade = React.useCallback(async () => {
        if (!progress?.cancellable || cancelling) return;
        if (type === "plugin") {
            setCancelling(true);
            pluginDownload.current?.abort();
            return;
        }
        if (!progress.id) return;
        setCancelling(true);
        try {
            await plugin.api.cancelServerUpgrade(progress.id);
        } catch (e) {
            if (isMounted.current) {
                setCancelling(false);
                const msg = e instanceof Error && e.message.trim() ? e.message.trim() : $("ui.button.cancel");
                showSyncNotice(msg, 4000);
            }
        }
    }, [progress, cancelling, type, plugin]);

    React.useLayoutEffect(() => {
        if (isUpgrading) {
            presentation.update(upgradeStatus, progress, () => { void cancelUpgrade(); }, cancelling);
        } else if (presentation.minimized) {
            const finalMessage = outcomeRef.current.message || upgradeStatus;
            queueMicrotask(() => presentation.finish(finalMessage));
        }
    }, [isUpgrading, upgradeStatus, progress, cancelling, presentation, cancelUpgrade]);

    const handlePluginUpgrade = async () => {
        if (busy.current) return;
        busy.current = true;
        const controller = new AbortController();
        pluginDownload.current = controller;
        outcomeRef.current = { message: "" };
        setIsUpgrading(true);
        try {
            await plugin.versionManager.upgradePlugin((status, state) => {
                if (isMounted.current && !controller.signal.aborted) {
                    setUpgradeStatus(status);
                    setProgress(state ?? { downloaded: 0, total: 0, cancellable: true });
                }
            }, controller.signal);

            if (isMounted.current) {
                outcomeRef.current = { message: "" };
                closeModal();
            }
        } catch (e) {
            if (!isMounted.current) return;
            const aborted = controller.signal.aborted;
            const msg = aborted ? $("ui.version.cancelled")
                : formatUpgradeError($("ui.version.upgrade_plugin_fail"), e);
            outcomeRef.current = { message: msg };
            setUpgradeStatus(msg);
        } finally {
            pluginDownload.current = null;
            busy.current = false;
            if (isMounted.current) {
                setIsUpgrading(false);
                setProgress(undefined);
                setCancelling(false);
            }
        }
    };

    return (
        <div className="fns-about-view">
            {upgradeStatus && (
                <div className="fns-upgrade-progress">
                    <div role="status">{cancelling ? $("ui.version.cancelling") : upgradeStatus}</div>
                    {isUpgrading && <progress aria-label={upgradeStatus} max={progress?.total || 1}
                        value={progress?.total ? Math.min(progress.downloaded, progress.total) : undefined} />}
                    {isUpgrading && <div className="fns-upgrade-detail">
                        <span>{progress && describeProgress(progress)}</span>
                        <div className="fns-upgrade-buttons">
                            <button onClick={() => presentation.minimize()}>
                                <LucideIcon icon="minimize-2" size={14} />{$("ui.version.minimize")}
                            </button>
                            {progress?.cancellable && <button disabled={cancelling} onClick={() => { void cancelUpgrade(); }}>
                                {$("ui.button.cancel")}
                            </button>}
                        </div>
                    </div>}
                </div>
            )}
            <div className="fns-version-section">
                {type === 'plugin' && (
                    <VersionItem
                        title="Fast Note Sync For Obsidian"
                        isPlugin={true}
                        current={pluginCurrent}
                        latest={pluginIsNew ? pluginNew : pluginCurrent}
                        isNew={pluginIsNew}
                        changelog={pluginNewChangelog || pluginCurrentChangelog}
                        history={pluginHistory}
                        canUpgrade={pluginIsNew}
                        onUpgrade={() => { void handlePluginUpgrade(); }}
                        isUpgrading={isUpgrading}
                        app={plugin.app}
                    />
                )}

                {type === 'server' && (
                    <VersionItem
                        title="Fast Note Sync Service"
                        isPlugin={false}
                        current={serverCurrent || "0.0.0"}
                        latest={serverIsNew ? serverNew : serverCurrent}
                        isNew={serverIsNew}
                        changelog={serverNewChangelog || serverCurrentChangelog || serverBaseChangelog}
                        history={serverHistory}
                        canUpgrade={serverIsNew && isAdmin}
                        onUpgrade={() => { void watchServer(); }}
                        isUpgrading={isUpgrading}
                        app={plugin.app}
                    />
                )}
            </div>
        </div>
    );
};

/**
 * Standalone Markdown changelog renderer component.
 * 独立的 Markdown 更新日志渲染组件。
 * @param props Component props / 组件属性
 * @returns Rendered changelog container / 渲染后的更新日志容器
 */
const ChangelogRenderer = ({ app, content }: { app: App; content: string }) => {
    const ref = React.useRef<HTMLDivElement>(null);

    React.useEffect(() => {
        if (content && ref.current) {
            ref.current.empty();
            const component = new Component();
            void MarkdownRenderer.render(
                app,
                content,
                ref.current,
                "",
                component
            );
        }
    }, [content, app]);

    return <div ref={ref} className="fns-changelog-content markdown-rendered" />;
};

/**
 * Collapsible changelog history item component.
 * 历史版本折叠项组件。
 * @param props Component props / 组件属性
 * @returns Rendered collapsible history item / 渲染后的可折叠历史版本项
 */
const ChangelogHistoryItem = ({
    app, version, content, defaultOpen, isOpenControlled
}: {
    app: App; version: string; content: string; defaultOpen: boolean;
    isOpenControlled?: boolean;
}) => {
    const [isOpen, setIsOpen] = React.useState(defaultOpen);

    // Listen to external controlled open state, supporting one-click expand from hint bar
    // 监听外部受控的打开状态，以支持从提示框点击一键强开
    React.useEffect(() => {
        if (isOpenControlled !== undefined) {
            setIsOpen(isOpenControlled);
        }
    }, [isOpenControlled]);

    return (
        <div className={`fns-changelog-history-item ${isOpen ? 'is-expanded' : 'is-collapsed'}`}>
            <div 
                className="fns-changelog-history-header fns-clickable" 
                onClick={() => setIsOpen(!isOpen)}
                style={{ cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}
            >
                <span className="fns-changelog-history-version">v{version}</span>
                <LucideIcon 
                    icon={isOpen ? "chevron-up" : "chevron-down"} 
                    size={16} 
                    className="fns-changelog-history-toggle"
                />
            </div>
            {isOpen && (
                <div className="fns-changelog-history-body" style={{ marginTop: '10px' }}>
                    <ChangelogRenderer app={app} content={content} />
                </div>
            )}
        </div>
    );
};

/**
 * Displays version status, changelogs, intermediate versions, and upgrade button.
 * 展示版本状态、更新日志、中间历史版本及升级按钮。
 * @param props Component props / 组件属性
 * @returns Rendered version section element / 渲染后的版本详情区块
 */
const VersionItem = ({
    title, current, latest, isNew, changelog, history, canUpgrade, onUpgrade, isUpgrading, isPlugin, app
}: {
    title: string; current: string; latest: string; isNew: boolean; changelog?: string;
    history?: { version: string; changelogContent: string }[];
    canUpgrade?: boolean; onUpgrade?: () => void; isUpgrading?: boolean; isPlugin: boolean;
    app: App;
}) => {
    const [firstHistoryOpen, setFirstHistoryOpen] = React.useState(false);
    const containerRef = React.useRef<HTMLDivElement>(null);

    // Click hint: one-key expand the first intermediate version, and smooth scroll into view
    // 点击提示词：一键强制展开第一个历史版本，并极其平滑地滚动对齐该卡片头部
    const handleHintClick = () => {
        setFirstHistoryOpen(true);
        window.setTimeout(() => {
            const firstHistoryItem = containerRef.current?.querySelector('.fns-changelog-history-item');
            if (firstHistoryItem) {
                firstHistoryItem.scrollIntoView({ behavior: 'smooth', block: 'start' });
            }
        }, 50);
    };

    return (
        <div className="fns-version-item" ref={containerRef}>
            <div className="fns-version-header">
                <h3>{title}</h3>
                {isNew && <span className="fns-tag fns-tag-new">New</span>}
            </div>

            <div className="fns-version-info">
                <div className="fns-version-row fns-version-row-between">
                    <div className="fns-version-left">
                        <span>{$("ui.version.current")}:</span>
                        <span className="fns-version-number">v{current}</span>
                    </div>

                    {isNew ? (
                        <div className="fns-version-right">
                            <span>{$("ui.version.latest")}:</span>
                            <span className="fns-version-number fns-new-v">v{latest}</span>
                        </div>
                    ) : (
                        !canUpgrade && (
                            <div className="fns-version-uptodate">
                                <span className="fns-icon-check">✓</span> {$("ui.version.up_to_date")}
                            </div>
                        )
                    )}
                </div>
            </div>

            {((history && history.length > 0) || changelog) && (
                <div className="fns-changelog-scroll-area">
                    {(() => {
                        const cleanVer = (v: string) => v ? v.replace(/^v/i, '').trim() : '';
                        const latestClean = cleanVer(latest);
                        const latestHistoryItem = history?.find(h => cleanVer(h.version) === latestClean);
                        const latestChangelog = latestHistoryItem ? latestHistoryItem.changelogContent : changelog;
                        
                        // Version comparison descending sort function
                        // 版本对比降序排序函数
                        const compareVersions = (v1: string, v2: string) => {
                            const parts1 = cleanVer(v1).split('.').map(Number);
                            const parts2 = cleanVer(v2).split('.').map(Number);
                            for (let i = 0; i < Math.max(parts1.length, parts2.length); i++) {
                                const p1 = parts1[i] || 0;
                                const p2 = parts2[i] || 0;
                                if (p1 !== p2) return p2 - p1;
                            }
                            return 0;
                        };

                        // Only extract, show and sort intermediate versions when there is a new version to upgrade (isNew === true)
                        // 只有当有新版本要升级时（isNew === true）才提取显示中间历史版本并降序排序
                        const intermediateVersions = (isNew && history)
                            ? history.filter(h => cleanVer(h.version) !== latestClean).sort((a, b) => compareVersions(a.version, b.version))
                            : [];

                        return (
                            <>
                                {latestChangelog && (
                                    <div className="fns-changelog-container">
                                        <ChangelogRenderer app={app} content={latestChangelog} />
                                    </div>
                                )}
                                {/*
                                 * If there are intermediate history versions, render an independent sticky scroll hint below the latest card
                                 * 如果存在中间历史版本，在最新版本卡片外部渲染一个独立的粘性滚动提示
                                 */}
                                {latestChangelog && intermediateVersions.length > 0 && (
                                    <div 
                                        className="fns-changelog-scroll-hint"
                                        onClick={handleHintClick}
                                        style={{ cursor: 'pointer' }}
                                    >
                                        <span>{$("ui.version.has_intermediate_versions_below") || "💡 下方还有中间历史版本，可滚动查看 🔽"}</span>
                                    </div>
                                )}
                                {intermediateVersions.length > 0 && (
                                    <div className="fns-changelog-intermediate-section">
                                        <div className="fns-changelog-intermediate-title">
                                            {$("ui.version.intermediate_versions") || "中间版本"}
                                        </div>
                                        <div className="fns-changelog-history-list">
                                            {intermediateVersions.map((item, index) => (
                                                <ChangelogHistoryItem 
                                                    key={item.version}
                                                    app={app}
                                                    version={item.version}
                                                    content={item.changelogContent}
                                                    defaultOpen={false}
                                                    isOpenControlled={index === 0 ? (firstHistoryOpen || undefined) : undefined}
                                                />
                                            ))}
                                        </div>
                                    </div>
                                )}
                            </>
                        );
                    })()}
                </div>
            )}

            {canUpgrade && !isUpgrading && (
                <div className="fns-upgrade-actions">
                    <button
                        className="fns-upgrade-btn mod-cta"
                        onClick={onUpgrade}
                    >
                        <LucideIcon
                            icon="arrow-up-circle"
                            size={16}
                        />
                        {isPlugin ? $("ui.version.upgrade_plugin") : $("ui.version.upgrade_server")}
                    </button>
                </div>
            )}

        </div>
    );
};
