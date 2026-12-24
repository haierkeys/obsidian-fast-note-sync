import { App, Modal } from "obsidian";
import { createRoot, Root } from "react-dom/client";
import * as React from "react";

import type FastSync from "../main";
import { $ } from "../i18n/lang";
import { LucideIcon } from "./note-history/lucide-icon";
import { WSClient } from "../lib/api/http_api_service";
import { dumpError } from "../lib/utils/helpers";

/**
 * Modal displaying currently connected WebSocket clients.
 * 展示当前在线 WebSocket 客户端列表的弹窗。
 */
export class WSClientsModal extends Modal {
    private root: Root | null = null;
    private plugin: FastSync;

    /**
     * Creates a new WSClientsModal instance.
     * 创建新的 WSClientsModal 实例。
     * @param app Obsidian App instance / Obsidian 应用实例
     * @param plugin Plugin instance / 插件实例
     */
    constructor(app: App, plugin: FastSync) {
        super(app);
        this.plugin = plugin;
    }

    /**
     * Mounts the React WebSocket clients view when the modal opens.
     * 弹窗打开时挂载 React WebSocket 客户端列表视图。
     */
    onOpen() {
        const { contentEl } = this;
        this.titleEl.setText($("ui.system.websocketClients"));
        this.containerEl.addClass("fns-ws-clients-modal-container");

        this.root = createRoot(contentEl);
        this.root.render(
            <WSClientsView plugin={this.plugin} />
        );
    }

    /**
     * Unmounts the React root and clears modal contents on close.
     * 弹窗关闭时卸载 React 根节点并清空内容。
     */
    onClose() {
        this.containerEl.removeClass("fns-ws-clients-modal-container");
        if (this.root) {
            this.root.unmount();
            this.root = null;
        }
        this.contentEl.empty();
    }
}

/**
 * Renders the list of connected WebSocket clients with manual refresh support.
 * 渲染已连接的 WebSocket 客户端列表并支持手动刷新。
 * @param props Component props / 组件属性
 * @returns Rendered WebSocket clients view / 渲染后的客户端列表视图
 */
const WSClientsView = ({ plugin }: { plugin: FastSync }) => {
    const [clients, setClients] = React.useState<WSClient[]>([]);
    const [isLoading, setIsLoading] = React.useState(true);
    const isMounted = React.useRef(true);

    React.useEffect(() => {
        isMounted.current = true;
        return () => {
            isMounted.current = false;
        };
    }, []);

    const isAuth = plugin.websocket?.isAuth;

    const loadClients = async () => {
        if (!isAuth) {
            setIsLoading(false);
            return;
        }
        setIsLoading(true);
        try {
            const data = await plugin.api.getWSClients();
            if (!isMounted.current) return;
            setClients(data || []);
        } catch (err) {
            dumpError("Failed to load WS clients:", err);
        } finally {
            if (isMounted.current) {
                setIsLoading(false);
            }
        }
    };

    React.useEffect(() => {
        void loadClients();
    }, []);

    return (
        <div className="fns-ws-clients-view">
            <div className="fns-ws-clients-header">
                <div className="fns-ws-clients-title-group">
                    <LucideIcon icon="monitor" size={20} />
                    {$("ui.system.websocketClients")}
                </div>
                <div className="fns-ws-clients-stats-group">
                    {clients.length > 0 && (
                        <span className="fns-ws-clients-count-badge">
                            {clients.length} {$("ui.system.wsClientName")}
                        </span>
                    )}
                    <button 
                        className="clickable-icon fns-ws-clients-refresh-btn" 
                        onClick={() => { void loadClients(); }} 
                        disabled={isLoading || !isAuth}
                        aria-label={$("ui.common.refresh")}
                    >
                        <LucideIcon icon="refresh-cw" size={16} className={isLoading ? "is-spinning" : ""} />
                    </button>
                </div>
            </div>

            <div className="fns-ws-clients-list">
                {clients.length === 0 ? (
                    <div className="fns-ws-clients-empty-state">
                        {!isAuth ? (
                            <div className="fns-empty-state fns-offline-state fns-padding-60 fns-text-center fns-muted-text">
                                <div className="fns-margin-b-15 fns-opacity-6">
                                    <LucideIcon icon="wifi-off" size={48} />
                                </div>
                                <div className="fns-font-lg">
                                    {$("setting.remote.disconnected")}
                                </div>
                            </div>
                        ) : isLoading ? (
                            <div className="fns-ws-clients-loading-indicator">
                                <LucideIcon icon="loader-2" className="is-spinning" size={16} />
                                <span>{$("ui.history.loading")}</span>
                            </div>
                        ) : (
                            $("ui.system.wsNoClients")
                        )}
                    </div>
                ) : (
                    clients.map((client) => (
                        <div key={client.traceId} className="fns-ws-clients-item">
                            <div className="fns-ws-clients-item-top">
                                <div className="fns-ws-clients-item-main">
                                    <div className="fns-ws-clients-item-icon-wrapper">
                                        <LucideIcon icon={client.platformInfo?.isMobile ? "smartphone" : "laptop"} size={16} style={{ color: 'var(--text-accent)' }} />
                                    </div>
                                    <div className="fns-ws-clients-item-identity">
                                        <div className="fns-ws-clients-item-name-row">
                                            {client.clientName || client.nickname || $("ui.common.na")}
                                            <span className="fns-ws-clients-item-version-tag">v{client.clientVersion}</span>
                                        </div>
                                        <div className="fns-ws-clients-item-address-line">
                                            {client.remoteAddr}
                                        </div>
                                    </div>
                                </div>
                                <span className="fns-ws-clients-item-type-tag">
                                    {client.clientType}
                                </span>
                            </div>
                            <div className="fns-ws-clients-item-bottom">
                                <div className="fns-ws-clients-item-timestamp">
                                    {$("ui.system.wsStartTime")}: {client.startTime ? new Date(client.startTime).toLocaleString() : $("ui.common.na")}
                                </div>
                                <div className="fns-ws-clients-item-uid-info">
                                    UID: {client.uid}
                                </div>
                            </div>
                        </div>
                    ))
                )}
            </div>
        </div>
    );
};
