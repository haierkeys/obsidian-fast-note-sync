import { configPathAllowed } from "../../lib/sync/config_conflict_manager";
import { historyText } from "../../lib/ui/history_text";
import * as React from "react";

import { NoteHistoryItem, HttpApiService, NoteHistoryDetail as NoteHistoryDetailData } from "../../lib/api/http_api_service";
import { ConflictResolveModal, type HistorySide } from "../conflict-resolve-modal";
import { HistoryDetail } from "./history-detail";
import { HistoryPreview } from "./history-preview";
import { LucideIcon } from "./lucide-icon";
import type FastSync from "../../main";
import { $ } from "../../i18n/lang";
import { showSyncNotice, dumpError } from "../../lib/utils/helpers";
import { ConfirmModal } from "../confirm-modal";


type SortKey = "version" | "client" | "device" | "time";

const sortValue = (item: NoteHistoryItem, key: SortKey): number | string => {
    switch (key) {
        case "version": return item.version;
        case "client": return (item.clientType || item.clientName || "").toLowerCase();
        case "device": return (item.clientName || "").toLowerCase();
        case "time": return Date.parse(item.createdAt) || 0;
    }
};

interface HistoryViewProps {
    plugin: FastSync;
    filePath: string;
    configuration?: boolean;
}

export const HistoryView: React.FC<HistoryViewProps> = ({ plugin, filePath, configuration = false }) => {
    const [historyList, setHistoryList] = React.useState<NoteHistoryItem[]>([]);
    const [selectedHistory, setSelectedHistory] = React.useState<(NoteHistoryDetailData & { restoredText: string }) | null>(null);
    const [loading, setLoading] = React.useState(true);
    const [error, setError] = React.useState<string | null>(null);
    const [showOnlyDiff, setShowOnlyDiff] = React.useState(false);
    const [showOriginal, setShowOriginal] = React.useState(false);
    const [viewMode, setViewMode] = React.useState<"diff" | "preview">(configuration ? "preview" : "diff");
    const isMarkdown = !configuration && /\.(md|markdown)$/i.test(filePath);
    const [page, setPage] = React.useState(1);
    const [pageInput, setPageInput] = React.useState("1");
    const [totalRows, setTotalRows] = React.useState(0);
    const [selectedItem, setSelectedItem] = React.useState<NoteHistoryItem | null>(null);
    // 排序：点击列头在升/降序间切换；排序时一次性载入全部记录并在本地分页
    // Sorting: clicking a header toggles asc/desc; all rows are loaded once and paged locally
    const [sort, setSort] = React.useState<{ key: SortKey; dir: "asc" | "desc" } | null>(null);
    const sortRef = React.useRef(sort);
    sortRef.current = sort;
    const loadedAllRef = React.useRef(false);
    const pageSize = 5;
    const service = React.useMemo(() => new HttpApiService(plugin), [plugin]);
    const isMountedRef = React.useRef(true);
    const listReqSeqRef = React.useRef(0);
    const detailReqSeqRef = React.useRef(0);
    const listAbortRef = React.useRef<AbortController | null>(null);

    React.useEffect(() => {
        isMountedRef.current = true;
        return () => {
            isMountedRef.current = false;
            listAbortRef.current?.abort();
            listAbortRef.current = null;
        };
    }, []);

    const { endpoint, api, vault: vaultName, apiToken } = React.useRef({ endpoint: plugin.runApi, api: plugin.settings.api, vault: plugin.settings.vault, apiToken: plugin.settings.apiToken }).current;
    const inScope = React.useCallback(() => isMountedRef.current && endpoint === plugin.runApi &&
        (!configuration || (plugin.settings.configSyncEnabled && configPathAllowed(plugin, filePath))) &&
        api === plugin.settings.api &&
        vaultName === plugin.settings.vault && apiToken === plugin.settings.apiToken, [api, apiToken, plugin, vaultName, configuration, filePath, endpoint]);
    const fetchPage = React.useCallback(async (p: number, size: number) => {
        if (!inScope()) throw new Error($("ui.history.load_failed"));
        const result = configuration ? await service.getSettingHistoryList(filePath, p, size) : await service.getNoteHistoryList(filePath, p, size);
        if (!inScope()) throw new Error($("ui.history.load_failed"));
        return result;
    }, [filePath, service, inScope, configuration]);

    const fetchVersions = React.useCallback(async (signal?: AbortSignal) => {
        const bulk = 100;
        const first = await fetchPage(1, bulk);
        const byId = new Map(first.list.map(row => [row.id, row]));
        for (let p = 2; p <= Math.ceil(first.totalRows / bulk) && !signal?.aborted; p++) {
            const more = await fetchPage(p, bulk);
            if (!more.list.length) break;
            for (const row of more.list) byId.set(row.id, row);
        }
        return Array.from(byId.values());
    }, [fetchPage]);

    const loadHistory = React.useCallback(async (targetPage = 1, sorting = sortRef.current !== null) => {
        listAbortRef.current?.abort();
        const controller = new AbortController();
        listAbortRef.current = controller;
        const reqSeq = ++listReqSeqRef.current;

        try {
            setLoading(true);
            setError(null);
            const { list, totalRows: total } = sorting
                ? { list: await fetchVersions(controller.signal), totalRows: 0 }
                : await fetchPage(targetPage, pageSize);
            if (!isMountedRef.current || controller.signal.aborted || reqSeq !== listReqSeqRef.current) return;
            loadedAllRef.current = sorting;
            setHistoryList(list);
            setTotalRows(sorting ? list.length : total);
            setPage(targetPage);
        } catch (e) {
            if (!isMountedRef.current || controller.signal.aborted || reqSeq !== listReqSeqRef.current) return;
            loadedAllRef.current = false;
            dumpError("loadHistory error:", e);
            const errorMessage = e instanceof Error ? e.message : $("ui.history.load_failed");
            setError(errorMessage);
        } finally {
            if (isMountedRef.current && reqSeq === listReqSeqRef.current) {
                setLoading(false);
            }
        }
    }, [fetchPage, fetchVersions]);

    React.useEffect(() => {
        loadedAllRef.current = false;
        void loadHistory(1);
    }, [loadHistory]);

    const totalPages = Math.ceil(totalRows / pageSize) || 1;

    const pageRows = (): NoteHistoryItem[] => {
        if (!sort) return historyList;
        const factor = sort.dir === "asc" ? 1 : -1;
        const sorted = [...historyList].sort((a, b) => {
            const x = sortValue(a, sort.key), y = sortValue(b, sort.key);
            const order = typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y));
            return (order || a.version - b.version) * factor;
        });
        return sorted.slice((page - 1) * pageSize, page * pageSize);
    };
    const rows = pageRows();

    const goPage = (target: number) => {
        if (sort && loadedAllRef.current) setPage(target);
        else void loadHistory(target);
    };

    const toggleSort = (key: SortKey) => {
        const next = { key, dir: sort?.key === key && sort.dir === "asc" ? "desc" as const : "asc" as const };
        setSort(next);
        sortRef.current = next;
        setPage(1);
        if (!loadedAllRef.current) void loadHistory(1, true);
    };

    const sortColumns: Array<{ key: SortKey; label: string }> = [
        { key: "version", label: $("ui.history.version") },
        { key: "client", label: $("ui.history.client") },
        { key: "device", label: $("ui.history.device_name") },
        { key: "time", label: $("ui.history.time") },
    ];
    const sortIcon = (key: SortKey) => sort?.key !== key ? "arrow-up-down" : sort.dir === "asc" ? "arrow-up" : "arrow-down";
    const ariaSort = (key: SortKey): "none" | "ascending" | "descending" =>
        sort?.key !== key ? "none" : sort.dir === "asc" ? "ascending" : "descending";

    React.useEffect(() => {
        setPageInput(String(page));
    }, [page]);

    const pageInfoTemplate = $("ui.history.page_info");
    const [pagePrefix = "", pageSuffixTemplate = ""] = pageInfoTemplate.split("{page}");
    const pageSuffix = pageSuffixTemplate.replace("{total}", String(totalPages));
    const commitPageInput = () => {
        const parsed = Number.parseInt(pageInput, 10);
        if (!Number.isFinite(parsed)) {
            setPageInput(String(page));
            return;
        }
        const target = Math.min(Math.max(parsed, 1), totalPages);
        setPageInput(String(target));
        if (target !== page && !loading) goPage(target);
    };

    const [base, setBase] = React.useState<NoteHistoryItem | null>(null);
    const [comparing, setComparing] = React.useState(false);
    const restoringRef = React.useRef(false);
    const detailFor = async (item: NoteHistoryItem) => {
        if (!inScope() || item.path !== filePath) throw new Error("Session changed");
        const detail = configuration ? await service.getSettingHistoryDetail(item.id) : await service.getNoteHistoryDetail(item.id);
        if (!inScope() || detail.vaultId !== item.vaultId || detail.path !== item.path || detail.noteId !== item.noteId ||
            detail.id !== item.id || detail.version !== item.version) throw new Error("History version changed");
        return detail;
    };

    const handleView = async (item: NoteHistoryItem) => {
        const reqSeq = ++detailReqSeqRef.current;
        try {
            const detail = await detailFor(item);
            if (!isMountedRef.current || reqSeq !== detailReqSeqRef.current) return;
            setSelectedItem(item);
            setSelectedHistory({ ...detail, restoredText: configuration ? detail.content : historyText(detail, "after") });
        } catch {
            if (isMountedRef.current) showSyncNotice($("ui.history.load_failed"), 4000);
        }
    };

    const compare = async (other?: NoteHistoryItem) => {
        if (!base || comparing) return;
        setComparing(true);
        try {
            const vault = plugin.app.vault;
            const all = historyList.length >= totalRows ? historyList : await fetchVersions().catch(() => historyList);
            if (!inScope()) return;
            const byId = new Map(all.map(row => [row.id, row]));
            byId.set(base.id, base);
            if (other) byId.set(other.id, other);
            const load = async (id: HistorySide["id"]): Promise<{ side: HistorySide; content: string }> => {
                if (!inScope()) throw Error();
                if (id === "current") {
                    if (configuration) {
                        const key = plugin.localStorageManager.pathToKey(filePath);
                        if (key) {
                            const content = await plugin.configConflicts.read(filePath);
                            if (content === null || !inScope()) throw Error();
                            return { content, side: { id, label: $("ui.history.current"), clientName: plugin.getClientName() } };
                        }
                        const stat = await vault.adapter.stat(filePath);
                        if (!stat || stat.type !== "file" || !inScope()) throw Error();
                        const content = await vault.adapter.read(filePath);
                        const after = await vault.adapter.stat(filePath);
                        if (!inScope() || !after || stat.mtime !== after.mtime || stat.size !== after.size || (!content && stat.size)) throw Error();
                        return { content, side: { id, label: $("ui.history.current"), mtime: stat.mtime, clientName: plugin.getClientName() } };
                    }
                    const file = vault.getFileByPath(filePath);
                    if (!file) throw Error();
                    const { mtime, size } = file.stat;
                    const content = await vault.read(file);
                    if (!inScope() || file.path !== filePath || mtime !== file.stat.mtime ||
                        typeof content !== "string" || (!content && size > 0)) throw Error();
                    return { content, side: { id, label: $("ui.history.current"), mtime, clientName: plugin.getClientName() } };
                }
                const item = byId.get(id);
                if (!item) throw Error();
                const detail = await detailFor(item);
                const content = configuration ? detail.content : historyText(detail, "after");
                return { content, side: {
                    id, label: "v" + item.version, mtime: Date.parse(item.createdAt), clientName: item.clientName,
                    restore: configuration || plugin.settings.readonlySyncEnabled ? undefined : close => handleRestore(item, close),
                } };
            };
            const [first, second] = await Promise.all([load(base.id), load(other?.id ?? "current")]);
            if (!inScope()) return;
            const versions = Array.from(byId.values()).sort((a, b) => b.version - a.version);
            ConflictResolveModal.openHistory(plugin, first.content, second.content, {
                path: filePath, local: first.side, remote: second.side, load,
                options: [
                    { id: "current", label: $("ui.history.current") },
                    ...versions.map(row => ({
                        id: row.id, label: ["v" + row.version, row.createdAt, row.clientName].filter(Boolean).join(" · "),
                    })),
                ],
            });
        } catch {
            if (isMountedRef.current) showSyncNotice($("ui.history.load_failed"), 4000);
        } finally {
            if (isMountedRef.current) setComparing(false);
        }
    };

    const handleRestore = (item: NoteHistoryItem, onRestored?: () => void) => {
        if (!inScope() || plugin.settings.readonlySyncEnabled) return;
        const { id, version } = item;
        // Bind confirmation to the version shown in the preview. A new head
        // fetched after confirmation must never replace the original guard.
        const preview = selectedHistory;
        if (configuration && (preview?.id !== id || !preview.baseHash || plugin.configConflicts?.has(filePath) || plugin.pendingConfigDeleteAcks.has(filePath) || plugin.pendingConfigModifies.has(filePath) || plugin.isSyncing)) {
            showSyncNotice($("ui.notice.restore_version_failed"));
            return;
        }
        const confirmText = $("ui.history.restore_confirm");
        new ConfirmModal(plugin.app, $("ui.history.restore") + " v" + version, filePath + "\n\n" + confirmText, () => {
            if (restoringRef.current || !inScope() || plugin.settings.readonlySyncEnabled) return;
            restoringRef.current = true;
            void (async () => {
                try {
                    if (isMountedRef.current) setLoading(true);
                    // Verify the selected note and version again after confirmation.
                    // 确认后再次核对笔记与版本，避免陈旧列表恢复错误记录。
                    const latest = await detailFor(item);
                    if (!inScope() || plugin.settings.readonlySyncEnabled) return;
                    if (configuration && (!preview?.baseHash || latest.baseHash !== preview.baseHash || latest.content !== preview.content ||
                        plugin.configConflicts?.has(filePath) || plugin.pendingConfigDeleteAcks.has(filePath) || plugin.pendingConfigModifies.has(filePath) || plugin.isSyncing)) throw Error("Stale configuration preview");
                    const success = configuration ? await service.restoreSettingVersion(id, preview?.baseHash ?? "") : await service.restoreNoteVersion(id);
                    if (configuration && !success) throw Error("Configuration restore rejected");
                    if (!inScope()) return;
                    if (success) {
                        onRestored?.();
                        setSelectedHistory(null);
                        setSelectedItem(null);
                        setBase(null);
                        showSyncNotice($("ui.history.restore_success"), 2500);
                        await loadHistory(page, sortRef.current !== null);
                    }
                } catch (e) {
                    dumpError("handleRestore error:", e);
                    if (inScope()) showSyncNotice($("ui.notice.restore_version_failed"));
                } finally {
                    restoringRef.current = false;
                    if (isMountedRef.current) setLoading(false);
                }
            })();
        }, $("ui.history.restore"), $("ui.button.cancel"), true, undefined, true).open();
    };

    const getClientIcon = (clientName: string) => {
        const name = (clientName || "Unknown").toLowerCase();
        if (name.includes("web")) return "globe";
        if (name.includes("mac")) return "laptop";
        if (name.includes("win") || name.includes("iwin")) return "monitor";
        if (name.includes("android")) return "bot";
        if (name.includes("ios") || name.includes("os")) return "smartphone";
        return "help-circle";
    };

    return (
        <div className={`note-history-view ${selectedHistory ? "is-detail" : "no-selection"}`}>
            {!selectedHistory && base && <div className="fns-compare-tools">
                <div className="fns-compare-tools-info">
                    <strong className="fns-compare-badge">v{base.version}</strong>
                    <span className="fns-compare-hint">{$("ui.history.choose")}</span>
                </div>
                <div className="fns-compare-tools-actions">
                    <button className="fns-compare-current-btn" disabled={comparing} onClick={() => void compare()}>{$("ui.history.current")}</button>
                    <button className="fns-compare-cancel-btn" disabled={comparing} onClick={() => setBase(null)}>{$("ui.button.cancel")}</button>
                </div>
            </div>}
            {!selectedHistory && <div className="history-list-section">
                <div className="history-sort-bar">
                    {sortColumns.map(col => (
                        <button key={col.key} type="button" className={`history-sort-chip ${sort?.key === col.key ? "is-sorted" : ""}`} onClick={() => toggleSort(col.key)}>
                            {col.label}
                            <LucideIcon icon={sortIcon(col.key)} size={12} />
                        </button>
                    ))}
                </div>
                <div className="history-table-container">
                    <table className="history-table">
                        <thead>
                            <tr>
                                {sortColumns.map(col => (
                                    <th key={col.key} aria-sort={ariaSort(col.key)} className={`history-sortable ${sort?.key === col.key ? "is-sorted" : ""}`}>
                                        <button type="button" className="history-sort-btn" onClick={() => toggleSort(col.key)}>
                                            {col.label}
                                            <LucideIcon icon={sortIcon(col.key)} size={13} />
                                        </button>
                                    </th>
                                ))}
                                <th>{$("ui.history.action")}</th>
                            </tr>
                        </thead>
                        <tbody>
                            {error ? (
                                <tr>
                                    <td colSpan={5} className="state error-state">
                                        <span>{error}</span>
                                    </td>
                                </tr>
                            ) : loading ? (
                                <tr>
                                    <td colSpan={5} className="state">{$("ui.history.loading")}</td>
                                </tr>
                            ) : rows.length > 0 ? (
                                rows.map(item => (
                                    <tr key={item.id} className={selectedItem?.id === item.id ? "is-selected" : ""}>
                                        <td>v{item.version}</td>
                                        <td>
                                            <div className="fns-tooltip-container">
                                                <span className="fns-badge">{item.clientType || item.clientName || $("ui.common.na")}</span>
                                                <LucideIcon icon={getClientIcon(item.clientName)} size={14} />
                                                <div className="fns-tooltip">
                                                    <div className="fns-tooltip-row">
                                                        <span className="fns-tooltip-label">{$("ui.system.wsClientName")}</span>
                                                        <span className="fns-tooltip-value history-client-type">{item.clientType || $("ui.common.na")}</span>
                                                    </div>
                                                    <div className="fns-tooltip-row">
                                                        <span className="fns-tooltip-label">{$("ui.history.version")}</span>
                                                        <span className="fns-tooltip-value history-client-version">{item.clientVersion ? `v${item.clientVersion}` : $("ui.common.na")}</span>
                                                    </div>
                                                    <div className="fns-tooltip-row">
                                                        <span className="fns-tooltip-label">{$("ui.common.name")}</span>
                                                        <span className="fns-tooltip-value">{item.clientName || $("ui.common.na")}</span>
                                                    </div>
                                                </div>
                                            </div>
                                        </td>
                                        <td>{item.clientName || $("ui.common.na")}</td>
                                        <td>{item.createdAt}</td>
                                        <td>
                                            <div className="history-actions">
                                                <button className="view-btn" onClick={() => { void handleView(item); }}>
                                                    <LucideIcon icon="eye" size={14} />
                                                    {$("ui.history.view")}
                                                </button>
                                                <button className="view-btn" disabled={comparing || base?.id === item.id}
                                                    onClick={() => base ? void compare(item) : setBase(item)}>
                                                    <LucideIcon icon="git-compare" size={14} />
                                                    {$("ui.history.compare")}
                                                </button>
                                                <button disabled={plugin.settings.readonlySyncEnabled || configuration} className="restore-btn" onClick={() => { handleRestore(item); }}>
                                                    <LucideIcon icon="rotate-ccw" size={14} />
                                                    {$("ui.history.restore")}
                                                </button>
                                            </div>
                                        </td>
                                    </tr>
                                ))
                            ) : (
                                <tr>
                                    <td colSpan={5} className="state">{$("ui.history.no_history")}</td>
                                </tr>
                            )}
                        </tbody>
                    </table>
                </div>

                <div className="history-pagination">
                    <button
                        className="pagination-btn"
                        disabled={page <= 1 || loading}
                        onClick={() => goPage(page - 1)}
                        title={$("ui.history.page_prev")}
                    >
                        <LucideIcon icon="chevron-left" size={14} />
                    </button>
                    <span className="pagination-info">
                        {pagePrefix.trim() && <span>{pagePrefix.trim()}</span>}
                        <input
                            type="number"
                            className="pagination-input"
                            min={1}
                            max={totalPages}
                            step={1}
                            inputMode="numeric"
                            value={pageInput}
                            disabled={loading || totalPages <= 1}
                            aria-label={pageInfoTemplate
                                .replace("{page}", page.toString())
                                .replace("{total}", totalPages.toString())}
                            onChange={(e) => setPageInput(e.target.value)}
                            onBlur={commitPageInput}
                            onKeyDown={(e) => {
                                if (e.key === "Enter") {
                                    e.currentTarget.blur();
                                } else if (e.key === "Escape") {
                                    setPageInput(String(page));
                                    e.currentTarget.blur();
                                }
                            }}
                        />
                        {pageSuffix.trim() && <span>{pageSuffix.trim()}</span>}
                    </span>
                    <button
                        className="pagination-btn"
                        disabled={page >= totalPages || loading}
                        onClick={() => goPage(page + 1)}
                        title={$("ui.history.page_next")}
                    >
                        <LucideIcon icon="chevron-right" size={14} />
                    </button>
                </div>
            </div>}

            {selectedHistory && (
                <div className="history-detail-section">
                    <div className="detail-controls">
                        <div className="detail-title">
                            <button className="detail-back-btn clickable-icon" aria-label={$("ui.history.back")} title={$("ui.history.back")}
                                onClick={() => { setSelectedHistory(null); setSelectedItem(null); }}>
                                <LucideIcon icon="arrow-left" size={18} />
                            </button>
                            <span className="title-icon-wrap"><LucideIcon icon="file-diff" size={16} className="title-icon" /></span>
                            <span className="detail-title-text">
                                {$("ui.history.version")} v{selectedHistory.version}{viewMode === "diff" ? " " + $("ui.history.diff") : ""}
                            </span>
                            {viewMode === "diff" && <>
                                <span className="type-badge badge-add">{$("ui.history.added")}</span>
                                <span className="type-badge badge-delete">{$("ui.history.deleted")}</span>
                            </>}
                            <div className="conflict-mode-switch">
                                <button type="button" className={`conflict-mode-btn ${viewMode === "diff" ? "is-active" : ""}`}
                                    aria-pressed={viewMode === "diff"} onClick={() => setViewMode("diff")}>
                                    <LucideIcon icon="git-compare" size={14} />
                                    {$("ui.history.mode_diff")}
                                </button>
                                <button type="button" className={`conflict-mode-btn ${viewMode === "preview" ? "is-active" : ""}`}
                                    aria-pressed={viewMode === "preview"} onClick={() => setViewMode("preview")}>
                                    <LucideIcon icon={isMarkdown ? "file-text" : "code"} size={14} />
                                    {isMarkdown ? $("ui.history.mode_markdown") : $("ui.history.mode_code")}
                                </button>
                            </div>
                        </div>
                        <div className="detail-toggles">
                            {viewMode === "diff" && <>
                            <label className="detail-toggle-item">
                                <input
                                    type="checkbox"
                                    checked={showOnlyDiff}
                                    onChange={(e) => {
                                        setShowOnlyDiff(e.target.checked);
                                        if (e.target.checked) setShowOriginal(false);
                                    }}
                                />
                                {$("ui.history.diff_only")}
                            </label>
                            <label className="detail-toggle-item">
                                <input
                                    type="checkbox"
                                    checked={showOriginal}
                                    onChange={(e) => {
                                        setShowOriginal(e.target.checked);
                                        if (e.target.checked) setShowOnlyDiff(false);
                                    }}
                                />
                                {$("ui.history.content_pre")}
                            </label>
                            </>}
                            {selectedItem && (
                                <>
                                    <button className="view-btn detail-action-btn" onClick={() => { setBase(selectedItem); setSelectedHistory(null); setSelectedItem(null); }}>
                                        <LucideIcon icon="git-compare" size={14} />
                                        {$("ui.history.pick_target")}
                                    </button>
                                    <button disabled={plugin.settings.readonlySyncEnabled || (configuration && !/^sha256:[0-9a-f]{64}$/.test(selectedHistory.baseHash ?? ""))} className="restore-btn detail-action-btn" onClick={() => { handleRestore(selectedItem); }}>
                                        <LucideIcon icon="rotate-ccw" size={14} />
                                        {$("ui.history.restore")}
                                    </button>
                                </>
                            )}
                        </div>
                    </div>
                    <div className="history-detail-container">
                        {viewMode === "preview" ? (
                            <HistoryPreview
                                plugin={plugin}
                                content={selectedHistory.restoredText}
                                path={selectedHistory.path || filePath}
                                markdown={isMarkdown}
                            />
                        ) : (
                            <HistoryDetail
                                content={selectedHistory.content}
                                diffs={selectedHistory.diffs}
                                showOnlyDiff={showOnlyDiff}
                                showOriginal={showOriginal}
                                path={selectedHistory.path}
                            />
                        )}
                    </div>
                </div>
            )}
        </div>
    );
};
