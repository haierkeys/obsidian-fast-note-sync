import { App, Modal, Notice } from "obsidian";
import { createPortal } from "react-dom";
import { createRoot, Root } from "react-dom/client";
import * as React from "react";

import type FastSync from "../main";
import { $ } from "../i18n/lang";
import { LucideIcon } from "./note-history/lucide-icon";
import {
    StoredClient,
    PluginTokenInfo,
    PluginTokenLog,
    PluginTokenUpdatePayload
} from "../lib/api/http_api_service";
import { ConfirmModal } from "./confirm-modal";
import { dumpError } from "../lib/utils/helpers";

export class WSClientsModal extends Modal {
    private root: Root | null = null;
    private plugin: FastSync;

    constructor(app: App, plugin: FastSync) {
        super(app);
        this.plugin = plugin;
    }

    onOpen() {
        const { contentEl } = this;
        this.modalEl.setAttribute("aria-label", $("ui.system.websocketClients"));
        this.titleEl.addClass("fns-list-title");
        this.containerEl.addClass("fns-ws-clients-modal-container");

        this.root = createRoot(contentEl);
        this.root.render(
            <WSClientsView plugin={this.plugin} titleEl={this.titleEl} />
        );
    }

    onClose() {
        this.containerEl.removeClass("fns-ws-clients-modal-container");
        if (this.root) {
            this.root.unmount();
            this.root = null;
        }
        this.contentEl.empty();
    }
}

const ALL_PROTOCOLS = ["rest", "ws", "mcp"] as const;
const FUNCTION_VALUES = [
    "note_r", "note_rw", "file_r", "file_rw", "config_r", "config_rw"
] as const;

function parseScope(scope: string): { protocols: string[]; client: string; functions: string[] } {
    const result = { protocols: [] as string[], client: "*", functions: [] as string[] };
    if (!scope) return result;
    for (const part of scope.trim().split(/\s+/)) {
        if (part.startsWith("p:")) {
            const raw = part.substring(2);
            result.protocols = raw && raw !== "*"
                ? raw.split(",").map(item => item.trim()).filter(Boolean)
                : [];
        } else if (part.startsWith("c:")) {
            result.client = part.substring(2) || "*";
        } else if (part.startsWith("f:")) {
            const raw = part.substring(2);
            result.functions = raw && raw !== "*"
                ? raw.split(",").map(item => item.trim()).filter(Boolean)
                : [];
        }
    }
    return result;
}

function parseDate(value?: string): Date | null {
    if (!value) return null;
    const date = new Date(value);
    const time = date.getTime();
    if (!Number.isFinite(time) || date.getUTCFullYear() < 2000) return null;
    return date;
}

function remainingDays(expiredAt?: string): number | null {
    const date = parseDate(expiredAt);
    if (!date) return null;
    return Math.ceil((date.getTime() - Date.now()) / 86400000);
}

function formatDate(value?: string): string {
    const date = parseDate(value);
    return date ? date.toLocaleString() : "";
}

function tokenIcon(clientType: string): string {
    const name = (clientType || "").toLowerCase();
    if (name.includes("web") || name.includes("chrome") || name.includes("edge") || name.includes("safari") || name.includes("firefox")) return "globe";
    if (name.includes("mobile") || name.includes("ios") || name.includes("iphone") || name.includes("ipad") || name.includes("android")) return "smartphone";
    return "laptop";
}

function functionLabels(functions: string[]): string {
    if (!functions || functions.length === 0 || functions.includes("*")) return $("ui.system.tokenFuncAll");
    const labelOf = (value: string): string => {
        switch (value) {
            case "note_r": return $("ui.system.tokenFuncNoteR");
            case "note_w":
            case "note_rw": return $("ui.system.tokenFuncNoteRW");
            case "file_r": return $("ui.system.tokenFuncFileR");
            case "file_w":
            case "file_rw": return $("ui.system.tokenFuncFileRW");
            case "config_r": return $("ui.system.tokenFuncConfigR");
            case "config_w":
            case "config_rw": return $("ui.system.tokenFuncConfigRW");
            default: return value;
        }
    };
    return Array.from(new Set(functions.map(labelOf))).join(" / ");
}

const TokenLogsPanel = ({ plugin, token, onBack }: { plugin: FastSync; token: PluginTokenInfo; onBack: () => void }) => {
    const [logs, setLogs] = React.useState<PluginTokenLog[]>([]);
    const [loading, setLoading] = React.useState(true);
    const [page, setPage] = React.useState(1);
    const [totalRows, setTotalRows] = React.useState(0);
    const pageSize = 10;
    const mounted = React.useRef(true);

    React.useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
        };
    }, []);

    const load = React.useCallback(async (targetPage: number) => {
        setLoading(true);
        try {
            const result = await plugin.api.getPluginTokenLogs(token.id, targetPage, pageSize);
            if (!mounted.current) return;
            setLogs(result.list);
            setTotalRows(result.totalRows);
            setPage(targetPage);
        } finally {
            if (mounted.current) setLoading(false);
        }
    }, [plugin.api, token.id]);

    React.useEffect(() => {
        void load(1);
    }, [load]);

    const totalPages = Math.ceil(totalRows / pageSize) || 1;

    return (
        <div className="fns-token-logs-panel">
            <div className="fns-token-panel-header">
                <button type="button" className="fns-token-back-btn" onClick={onBack}>
                    <LucideIcon icon="arrow-left" size={14} />
                    {$("ui.system.tokenBack")}
                </button>
                <div className="fns-token-panel-title">
                    <LucideIcon icon="scroll-text" size={16} />
                    <span>{token.clientType || `#${token.id}`}</span>
                    <span className="fns-ws-clients-item-version-tag"># {token.id}</span>
                </div>
            </div>
            <div className="fns-token-logs-list">
                {loading ? (
                    <div className="fns-ws-clients-loading-indicator">
                        <LucideIcon icon="loader-2" className="is-spinning" size={16} />
                        <span>{$("ui.system.tokenLogsLoading")}</span>
                    </div>
                ) : logs.length === 0 ? (
                    <div className="fns-ws-clients-empty-state">{$("ui.system.tokenLogsEmpty")}</div>
                ) : logs.map(log => (
                    <div key={log.id} className="fns-token-log-item">
                        <div className="fns-token-log-top">
                            <span className="fns-token-log-protocol">{log.protocol?.toUpperCase() || "—"}</span>
                            <span className="fns-token-log-client">
                                {log.clientName || log.client || "—"}
                                {log.clientVersion ? ` v${log.clientVersion}` : ""}
                            </span>
                            <span className={`fns-token-log-status${log.statusCode >= 300 ? " is-error" : ""}`}>{log.statusCode}</span>
                        </div>
                        <div className="fns-token-log-meta">
                            <span>{formatDate(log.createdAt) || "—"}</span>
                            {log.ip && <span>IP: {log.ip}</span>}
                            {log.client && <span>{log.client}</span>}
                        </div>
                        {log.ua && <div className="fns-token-log-ua" title={log.ua}>{log.ua}</div>}
                    </div>
                ))}
            </div>
            {totalPages > 1 && (
                <div className="fns-token-pager">
                    <button type="button" className="clickable-icon" disabled={page <= 1 || loading} onClick={() => { void load(page - 1); }} aria-label={$("ui.history.page_prev")}>
                        <LucideIcon icon="chevron-left" size={16} />
                    </button>
                    <span>{$("ui.history.page_info").replace("{page}", String(page)).replace("{total}", String(totalPages))}</span>
                    <button type="button" className="clickable-icon" disabled={page >= totalPages || loading} onClick={() => { void load(page + 1); }} aria-label={$("ui.history.page_next")}>
                        <LucideIcon icon="chevron-right" size={16} />
                    </button>
                </div>
            )}
        </div>
    );
};

const TokenEditForm = ({ plugin, token, onCancel, onSaved }: {
    plugin: FastSync;
    token: PluginTokenInfo;
    onCancel: () => void;
    onSaved: () => void;
}) => {
    const parsed = React.useMemo(() => parseScope(token.scope), [token.scope]);
    const [title, setTitle] = React.useState(token.clientType || "");
    const [protocols, setProtocols] = React.useState<string[]>(
        parsed.protocols.length ? parsed.protocols.filter(p => (ALL_PROTOCOLS as readonly string[]).includes(p)) : [...ALL_PROTOCOLS]
    );
    const [clientDim, setClientDim] = React.useState(parsed.client || "*");
    const [functions, setFunctions] = React.useState<string[]>(
        parsed.functions.filter(f => (FUNCTION_VALUES as readonly string[]).includes(f))
    );
    const [vaults, setVaults] = React.useState(token.vaults || "");
    const [boundIp, setBoundIp] = React.useState(token.boundIp || "");
    const [userAgent, setUserAgent] = React.useState(token.userAgent || "");
    const initialDays = remainingDays(token.expiredAt);
    const [expiredDays, setExpiredDays] = React.useState(String(initialDays && initialDays > 0 ? initialDays : 30));
    const [saving, setSaving] = React.useState(false);
    const [error, setError] = React.useState("");

    const toggleProtocol = (proto: string) => {
        setProtocols(prev => prev.includes(proto) ? prev.filter(p => p !== proto) : [...prev, proto]);
    };

    const toggleFunction = (value: string) => {
        setFunctions(prev => {
            const has = prev.includes(value);
            let next = has ? prev.filter(item => item !== value) : [...prev, value];
            if (!has) {
                if (value.endsWith("_rw")) next = next.filter(item => item !== value.replace("_rw", "_r"));
                else if (value.endsWith("_r")) next = next.filter(item => item !== value.replace("_r", "_rw"));
            }
            return next;
        });
    };

    const save = async () => {
        const trimmedTitle = title.trim();
        if (!trimmedTitle) {
            setError($("ui.system.tokenTitleRequired"));
            return;
        }
        const days = parseInt(expiredDays, 10);
        if (!Number.isFinite(days) || days < 0 || days > 36500) {
            setError($("ui.system.tokenDaysInvalid"));
            return;
        }
        const payload: PluginTokenUpdatePayload = {
            clientType: trimmedTitle,
            protocol: protocols.length ? protocols.join(",") : "*",
            client: clientDim.trim() || "*",
            function: functions.length ? functions.join(",") : "*",
            expiredDays: days,
            boundIp: boundIp.trim(),
            userAgent: userAgent.trim(),
            vaults: vaults.trim()
        };
        setSaving(true);
        setError("");
        const err = await plugin.api.updatePluginToken(token.id, payload);
        setSaving(false);
        if (err) {
            setError($("ui.system.tokenUpdateFailed", { message: err }));
            return;
        }
        new Notice($("ui.system.tokenUpdateSuccess"));
        onSaved();
    };

    return (
        <div className="fns-token-edit-panel">
            <div className="fns-token-panel-header">
                <button type="button" className="fns-token-back-btn" onClick={onCancel}>
                    <LucideIcon icon="arrow-left" size={14} />
                    {$("ui.system.tokenBack")}
                </button>
                <div className="fns-token-panel-title">
                    <LucideIcon icon="square-pen" size={16} />
                    <span>{$("ui.system.tokenEditTitle")}</span>
                    <span className="fns-ws-clients-item-version-tag"># {token.id}</span>
                </div>
            </div>
            <div className="fns-token-edit-desc">{$("ui.system.tokenEditDesc")}</div>
            <div className="fns-token-edit-form">
                <div className="fns-token-field is-full">
                    <label htmlFor="fns-token-title">{$("ui.system.tokenFieldTitle")}</label>
                    <input id="fns-token-title" type="text" value={title} placeholder={$("ui.system.tokenFieldTitlePlaceholder")} onChange={e => setTitle(e.currentTarget.value)} />
                </div>
                <div className="fns-token-field">
                    <label>{$("ui.system.tokenFieldProtocols")}</label>
                    <div className="fns-token-func-grid">
                        {ALL_PROTOCOLS.map(proto => (
                            <label key={proto} className="fns-token-check">
                                <input type="checkbox" checked={protocols.includes(proto)} onChange={() => toggleProtocol(proto)} />
                                {proto.toUpperCase()}
                            </label>
                        ))}
                    </div>
                </div>
                <div className="fns-token-field">
                    <label htmlFor="fns-token-client">{$("ui.system.tokenFieldClient")}</label>
                    <input id="fns-token-client" type="text" value={clientDim} placeholder="*" onChange={e => setClientDim(e.currentTarget.value)} />
                    <span className="fns-token-field-help">{$("ui.system.tokenFieldClientHelp")}</span>
                </div>
                <div className="fns-token-field is-full">
                    <label>{$("ui.system.tokenFieldFunctions")}</label>
                    <div className="fns-token-func-grid">
                        {FUNCTION_VALUES.map(value => (
                            <label key={value} className="fns-token-check">
                                <input type="checkbox" checked={functions.includes(value)} onChange={() => toggleFunction(value)} />
                                {functionLabels([value])}
                            </label>
                        ))}
                        <span className="fns-token-field-help">{$("ui.system.tokenFuncAllHint")}</span>
                    </div>
                </div>
                <div className="fns-token-field is-full">
                    <label htmlFor="fns-token-vaults">{$("ui.system.tokenFieldVaults")}</label>
                    <input id="fns-token-vaults" type="text" value={vaults} placeholder={$("ui.system.tokenFieldVaultsPlaceholder")} onChange={e => setVaults(e.currentTarget.value)} />
                </div>
                <div className="fns-token-field">
                    <label htmlFor="fns-token-ip">{$("ui.system.tokenFieldBoundIp")}</label>
                    <input id="fns-token-ip" type="text" value={boundIp} placeholder={$("ui.system.tokenFieldBoundIpPlaceholder")} onChange={e => setBoundIp(e.currentTarget.value)} />
                </div>
                <div className="fns-token-field">
                    <label htmlFor="fns-token-ua">{$("ui.system.tokenFieldUserAgent")}</label>
                    <input id="fns-token-ua" type="text" value={userAgent} placeholder={$("ui.system.tokenFieldUserAgentPlaceholder")} onChange={e => setUserAgent(e.currentTarget.value)} />
                </div>
                <div className="fns-token-field">
                    <label htmlFor="fns-token-days">{$("ui.system.tokenFieldExpiresDays")}</label>
                    <input id="fns-token-days" type="number" min="0" max="36500" value={expiredDays} onChange={e => setExpiredDays(e.currentTarget.value)} />
                    <span className="fns-token-field-help">{$("ui.system.tokenFieldExpiresDaysHelp")}</span>
                </div>
            </div>
            {error && <div className="fns-token-form-error">{error}</div>}
            <div className="fns-token-edit-actions">
                <button type="button" onClick={onCancel} disabled={saving}>{$("ui.button.cancel")}</button>
                <button type="button" className="mod-cta" onClick={() => { void save(); }} disabled={saving}>
                    {saving ? $("ui.history.loading") : $("ui.button.save")}
                </button>
            </div>
        </div>
    );
};

const WSClientsView = ({ plugin, titleEl }: { plugin: FastSync; titleEl: HTMLElement }) => {
    const [tokens, setTokens] = React.useState<PluginTokenInfo[] | null>(null);
    const [fallbackClients, setFallbackClients] = React.useState<StoredClient[] | null>(null);
    const [onlyOnline, setOnlyOnline] = React.useState(false);
    const [isLoading, setIsLoading] = React.useState(true);
    const [isAuth, setIsAuth] = React.useState<boolean>(!!plugin.websocket?.isAuth);
    const [editingToken, setEditingToken] = React.useState<PluginTokenInfo | null>(null);
    const [logToken, setLogToken] = React.useState<PluginTokenInfo | null>(null);
    const isMounted = React.useRef(true);

    React.useEffect(() => {
        isMounted.current = true;
        return () => {
            isMounted.current = false;
        };
    }, []);

    React.useEffect(() => {
        const listener = () => {
            if (isMounted.current) {
                setIsAuth(!!plugin.websocket?.isAuth);
            }
        };
        plugin.websocket?.addStatusListener(listener);
        return () => {
            plugin.websocket?.removeStatusListener(listener);
        };
    }, [plugin.websocket]);

    const loadClients = React.useCallback(async () => {
        if (!isAuth) {
            setTokens(null);
            setFallbackClients(null);
            setIsLoading(false);
            return;
        }
        setIsLoading(true);
        try {
            const tokenData = await plugin.api.getPluginTokens();
            if (!isMounted.current) return;
            if (tokenData) {
                setTokens(tokenData.list);
                setFallbackClients(null);
            } else {
                const data = await plugin.api.getStoredClients();
                if (!isMounted.current) return;
                setTokens(null);
                setFallbackClients(data || []);
            }
        } catch (err) {
            dumpError("Failed to load stored clients:", err);
        } finally {
            if (isMounted.current) {
                setIsLoading(false);
            }
        }
    }, [isAuth, plugin.api]);

    React.useEffect(() => {
        void loadClients();
    }, [loadClients]);

    const visibleTokens = React.useMemo(
        () => (tokens || []).filter(token => !onlyOnline || token.isWsOnline),
        [tokens, onlyOnline]
    );
    const visibleFallback = React.useMemo(
        () => (fallbackClients || []).filter(client => !onlyOnline || client.online),
        [fallbackClients, onlyOnline]
    );
    const visibleCount = tokens !== null ? visibleTokens.length : visibleFallback.length;

    const confirmRevoke = (token: PluginTokenInfo) => {
        new ConfirmModal(
            plugin.app,
            $("ui.system.tokenRevoke"),
            $("ui.system.tokenRevokeConfirm", { name: token.clientType || `#${token.id}` }),
            () => {
                void (async () => {
                    const err = await plugin.api.revokePluginToken(token.id);
                    if (err) {
                        new Notice($("ui.system.tokenRevokeFailed", { message: err }));
                        return;
                    }
                    new Notice($("ui.system.tokenRevokeSuccess"));
                    await loadClients();
                })();
            },
            $("ui.system.tokenRevoke"),
            $("ui.button.cancel")
        ).open();
    };

    const renderTokenCard = (token: PluginTokenInfo) => {
        const parsed = parseScope(token.scope);
        const online = !!token.isWsOnline;
        const lastUsed = formatDate(token.lastUsedAt);
        const days = remainingDays(token.expiredAt);
        const expiryText = days === null ? "" : days <= 0
            ? $("ui.system.tokenExpired")
            : `${$("ui.system.tokenExpiresIn")}: ${days} ${$("ui.system.tokenDays")}`;
        const issueLabel = token.isCurrent
            ? $("ui.system.tokenCurrent")
            : token.issueType === 1 ? $("ui.system.tokenLogin") : $("ui.system.tokenManual");
        return (
            <div key={`token-${token.id}`} className={`fns-ws-clients-item${online ? " is-online" : " is-offline"}${token.isCurrent ? " is-current" : ""}`}>
                <div className="fns-ws-clients-item-top">
                    <div className="fns-ws-clients-item-main">
                        <div className="fns-ws-clients-item-icon-wrapper">
                            <LucideIcon icon={tokenIcon(token.clientType)} size={16} />
                        </div>
                        <div className="fns-ws-clients-item-identity">
                            <div className="fns-ws-clients-item-name-row">
                                {token.clientType || `#${token.id}`}
                                <span className="fns-ws-clients-item-version-tag">#{token.id}</span>
                                <span className={`fns-ws-clients-item-status-tag ${online ? "is-online" : "is-offline"}`}>
                                    {online ? $("ui.system.wsOnline") : $("ui.system.wsOffline")}
                                </span>
                                <span className="fns-token-tag">{issueLabel}</span>
                            </div>
                            <div className="fns-ws-clients-item-address-line">
                                {lastUsed ? `${$("ui.system.tokenLastUsed")}: ${lastUsed}` : $("ui.system.tokenNeverUsed")}
                                {expiryText ? ` · ${expiryText}` : ""}
                            </div>
                        </div>
                    </div>
                    <div className="fns-token-tags">
                        {(parsed.protocols.length ? parsed.protocols : ALL_PROTOCOLS).map(proto => (
                            <span key={proto} className="fns-token-tag is-scope">{proto.toUpperCase()}</span>
                        ))}
                        {parsed.client !== "*" && <span className="fns-token-tag">{$("ui.system.tokenClientDim")}: {parsed.client}</span>}
                    </div>
                </div>
                <div className="fns-token-tags fns-token-tags-secondary">
                    <span className="fns-token-tag">{functionLabels(parsed.functions)}</span>
                    <span className="fns-token-tag">
                        {token.vaults
                            ? `${$("ui.system.tokenVaults")}: ${token.vaults}`
                            : $("ui.system.tokenVaultsAll")}
                    </span>
                    {token.boundIp && <span className="fns-token-tag is-warning">IP: {token.boundIp}</span>}
                    {token.userAgent && <span className="fns-token-tag is-warning" title={token.userAgent}>UA: {token.userAgent}</span>}
                </div>
                {!!token.activeClients?.length && (
                    <div className="fns-token-active-clients">
                        <LucideIcon icon="monitor-smartphone" size={12} />
                        <span>{$("ui.system.tokenActiveClients")}:</span>
                        {token.activeClients.map((name, idx) => (
                            <span key={`${name}-${idx}`} className="fns-token-active-client">{name}</span>
                        ))}
                    </div>
                )}
                <div className="fns-ws-clients-item-bottom">
                    <div className="fns-ws-clients-item-timestamp">
                        {online
                            ? `${$("ui.system.tokenOnlineNow")}: ${token.activeClients?.[0] || token.clientType || $("ui.system.wsOnline")}`
                            : lastUsed
                                ? `${$("ui.system.tokenLastUsed")}: ${lastUsed}`
                                : $("ui.system.tokenNeverUsed")}
                    </div>
                    <div className="fns-ws-clients-item-actions">
                        <button
                            type="button"
                            className="fns-token-action-btn"
                            title={$("ui.system.tokenLogs")}
                            aria-label={$("ui.system.tokenLogs")}
                            onClick={() => setLogToken(token)}
                        >
                            <LucideIcon icon="scroll-text" size={14} />
                        </button>
                        {token.editable && (
                            <button
                                type="button"
                                className="fns-token-action-btn"
                                title={$("ui.system.tokenEdit")}
                                aria-label={$("ui.system.tokenEdit")}
                                onClick={() => setEditingToken(token)}
                            >
                                <LucideIcon icon="square-pen" size={14} />
                            </button>
                        )}
                        {token.revocable && (
                            <button
                                type="button"
                                className="fns-token-action-btn is-danger"
                                title={$("ui.system.tokenRevoke")}
                                aria-label={$("ui.system.tokenRevoke")}
                                onClick={() => confirmRevoke(token)}
                            >
                                <LucideIcon icon="trash-2" size={14} />
                            </button>
                        )}
                    </div>
                </div>
            </div>
        );
    };

    const renderFallbackCard = (client: StoredClient, idx: number) => {
        const onlineInfo = client.onlineInfo;
        const isMobile = onlineInfo?.platformInfo?.isMobile;
        const lastSeen = client.lastSeen ? new Date(client.lastSeen).toLocaleString() : $("ui.common.na");
        return (
            <div key={`${client.clientName}-${idx}`} className={`fns-ws-clients-item${client.online ? " is-online" : " is-offline"}`}>
                <div className="fns-ws-clients-item-top">
                    <div className="fns-ws-clients-item-main">
                        <div className="fns-ws-clients-item-icon-wrapper">
                            <LucideIcon icon={isMobile ? "smartphone" : "laptop"} size={16} />
                        </div>
                        <div className="fns-ws-clients-item-identity">
                            <div className="fns-ws-clients-item-name-row">
                                {client.clientName || $("ui.common.na")}
                                {client.clientVersion && (
                                    <span className="fns-ws-clients-item-version-tag">v{client.clientVersion}</span>
                                )}
                                <span className={`fns-ws-clients-item-status-tag ${client.online ? "is-online" : "is-offline"}`}>
                                    {client.online ? $("ui.system.wsOnline") : $("ui.system.wsOffline")}
                                </span>
                            </div>
                            <div className="fns-ws-clients-item-address-line">
                                {onlineInfo?.remoteAddr || onlineInfo?.ip || `${$("ui.system.wsLastSeen")}: ${lastSeen}`}
                            </div>
                        </div>
                    </div>
                    {client.clientType && (
                        <span className="fns-ws-clients-item-type-tag">
                            {client.clientType}
                        </span>
                    )}
                </div>
                <div className="fns-ws-clients-item-bottom">
                    <div className="fns-ws-clients-item-timestamp">
                        {client.online
                            ? `${$("ui.system.wsStartTime")}: ${onlineInfo?.startTime ? new Date(onlineInfo.startTime).toLocaleString() : $("ui.common.na")}`
                            : `${$("ui.system.wsLastSeen")}: ${lastSeen}`}
                    </div>
                    <div className="fns-ws-clients-item-uid-info">
                        {client.online && onlineInfo?.uid ? `UID: ${onlineInfo.uid}` : (onlineInfo?.remoteAddr || "")}
                    </div>
                </div>
            </div>
        );
    };

    const showListView = !editingToken && !logToken;

    return (
        <div className="fns-ws-clients-view">
            {createPortal(<div className="fns-ws-clients-header">
                <div className="fns-ws-clients-title-group">
                    <LucideIcon icon="monitor" size={20} />
                    {$("ui.system.websocketClients")}
                </div>
                <div className="fns-ws-clients-stats-group">
                    {showListView && (
                        <label className="fns-ws-clients-filter" title={$("ui.system.wsOnlyOnline")}>
                            <input
                                type="checkbox"
                                checked={onlyOnline}
                                onChange={(e) => setOnlyOnline(e.currentTarget.checked)}
                                aria-label={$("ui.system.wsOnlyOnline")}
                            />
                            <span>{$("ui.system.wsOnlyOnline")}</span>
                        </label>
                    )}
                    {showListView && visibleCount > 0 && (
                        <span className="fns-ws-clients-count-badge">
                            {visibleCount} {$("ui.system.wsClientName")}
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
            </div>, titleEl)}

            {editingToken ? (
                <TokenEditForm
                    plugin={plugin}
                    token={editingToken}
                    onCancel={() => setEditingToken(null)}
                    onSaved={() => {
                        setEditingToken(null);
                        void loadClients();
                    }}
                />
            ) : logToken ? (
                <TokenLogsPanel plugin={plugin} token={logToken} onBack={() => setLogToken(null)} />
            ) : (
                <div className="fns-ws-clients-list">
                    {!isAuth ? (
                        <div className="fns-ws-clients-empty-state">
                            <div className="fns-empty-state fns-offline-state fns-padding-60 fns-text-center fns-muted-text">
                                <div className="fns-margin-b-15 fns-opacity-6">
                                    <LucideIcon icon="wifi-off" size={48} />
                                </div>
                                <div className="fns-font-lg">
                                    {$("setting.remote.disconnected")}
                                </div>
                            </div>
                        </div>
                    ) : isLoading ? (
                        <div className="fns-ws-clients-empty-state">
                            <div className="fns-ws-clients-loading-indicator">
                                <LucideIcon icon="loader-2" className="is-spinning" size={16} />
                                <span>{$("ui.history.loading")}</span>
                            </div>
                        </div>
                    ) : tokens !== null ? (
                        visibleTokens.length === 0 ? (
                            <div className="fns-ws-clients-empty-state">
                                {onlyOnline ? $("ui.system.wsNoOnlineClients") : $("ui.system.wsNoClients")}
                            </div>
                        ) : visibleTokens.map(renderTokenCard)
                    ) : visibleFallback.length === 0 ? (
                        <div className="fns-ws-clients-empty-state">
                            {onlyOnline ? $("ui.system.wsNoOnlineClients") : $("ui.system.wsNoClients")}
                        </div>
                    ) : visibleFallback.map(renderFallbackCard)}
                </div>
            )}
        </div>
    );
};
