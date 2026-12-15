
import * as React from "react";

import { NoteHistoryItem, HttpApiService, NoteHistoryDetail as NoteHistoryDetailData } from "../../lib/api/http_api_service";
import { HistoryDetail } from "./history-detail";
import { LucideIcon } from "./lucide-icon";
import type FastSync from "../../main";
import { $ } from "../../i18n/lang";
import { showSyncNotice, dumpError } from "../../lib/utils/helpers";
import { ConfirmModal } from "../confirm-modal";


interface HistoryViewProps {
    plugin: FastSync;
    filePath: string;
    kind?: "note" | "setting";
}

export const HistoryView: React.FC<HistoryViewProps> = ({ plugin, filePath, kind = "note" }) => {
    const [historyList, setHistoryList] = React.useState<NoteHistoryItem[]>([]);
    const [selectedHistory, setSelectedHistory] = React.useState<NoteHistoryDetailData | null>(null);
    const [loading, setLoading] = React.useState(true);
    const [error, setError] = React.useState<string | null>(null);
    const [showOnlyDiff, setShowOnlyDiff] = React.useState(false);
    const [showOriginal, setShowOriginal] = React.useState(false);
    const [page, setPage] = React.useState(1);
    const [totalRows, setTotalRows] = React.useState(0);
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

    const loadHistory = React.useCallback(async (targetPage = 1) => {
        listAbortRef.current?.abort();
        const controller = new AbortController();
        listAbortRef.current = controller;
        const reqSeq = ++listReqSeqRef.current;

        try {
            setLoading(true);
            setError(null);
            const data = kind === "setting"
                ? await service.getSettingHistoryList(filePath, targetPage, pageSize)
                : await service.getNoteHistoryList(filePath, targetPage, pageSize);
            if (!isMountedRef.current || controller.signal.aborted || reqSeq !== listReqSeqRef.current) return;
            setHistoryList(data?.list || []);
            setTotalRows(data?.totalRows || 0);
            setPage(targetPage);
        } catch (e) {
            if (!isMountedRef.current || controller.signal.aborted || reqSeq !== listReqSeqRef.current) return;
            dumpError("loadHistory error:", e);
            const errorMessage = e instanceof Error ? e.message : $("ui.history.load_failed");
            setError(errorMessage);
        } finally {
            if (isMountedRef.current && reqSeq === listReqSeqRef.current) {
                setLoading(false);
            }
        }
    }, [filePath, kind, service]);

    React.useEffect(() => {
        void loadHistory(1);
    }, [loadHistory]);

    const totalPages = Math.ceil(totalRows / pageSize) || 1;

    const handleView = async (id: number) => {
        const reqSeq = ++detailReqSeqRef.current;
        try {
            const detail = kind === "setting"
                ? await service.getSettingHistoryDetail(id)
                : await service.getNoteHistoryDetail(id);
            if (!isMountedRef.current || reqSeq !== detailReqSeqRef.current) return;
            setSelectedHistory(detail);
        } catch (e) {
            dumpError(e);
        }
    };

    const handleRestore = (id: number) => {
        const confirmText = kind === "setting"
            ? $("ui.history.setting_restore_confirm")
            : $("ui.history.restore_confirm");
        new ConfirmModal(plugin.app, $("ui.history.restore"), confirmText, () => {
            void (async () => {
                try {
                    if (isMountedRef.current) setLoading(true);
                    const success = kind === "setting"
                        ? await service.restoreSettingVersion(id)
                        : await service.restoreNoteVersion(id);
                    if (!isMountedRef.current) return;
                    if (success) {
                        showSyncNotice($("ui.history.restore_success"));
                        await loadHistory(page);
                    }
                } catch (e) {
                    dumpError("handleRestore error:", e);
                } finally {
                    if (isMountedRef.current) setLoading(false);
                }
            })();
        }).open();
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
        <div className={`note-history-view ${selectedHistory ? "has-selection" : "no-selection"}`}>
            <div className="history-list-section">
                <div className="history-table-container">
                    <table className="history-table">
                        <thead>
                            <tr>
                                <th>{$("ui.history.version")}</th>
                                <th>{$("ui.history.client")}</th>
                                <th>{$("ui.history.device_name")}</th>
                                <th>{$("ui.history.time")}</th>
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
                            ) : historyList.length > 0 ? (
                                historyList.map(item => (
                                    <tr key={item.id} className={selectedHistory?.id === item.id ? "is-selected" : ""}>
                                        <td>v{item.version}</td>
                                        <td>
                                            <div className="fns-tooltip-container" style={{ cursor: 'help' }}>
                                                <span className="fns-badge">{item.clientType || item.clientName || $("ui.common.na")}</span>
                                                <LucideIcon icon={getClientIcon(item.clientName)} size={14} />
                                                <div className="fns-tooltip">
                                                    <div className="fns-tooltip-row">
                                                        <span className="fns-tooltip-label">{$("ui.system.wsClientName")}</span>
                                                        <span className="fns-tooltip-value" style={{ textTransform: 'capitalize' }}>{item.clientType || $("ui.common.na")}</span>
                                                    </div>
                                                    <div className="fns-tooltip-row">
                                                        <span className="fns-tooltip-label">{$("ui.history.version")}</span>
                                                        <span className="fns-tooltip-value" style={{ fontFamily: 'var(--font-monospace)' }}>{item.clientVersion ? `v${item.clientVersion}` : $("ui.common.na")}</span>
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
                                                <button className="view-btn" onClick={() => { void handleView(item.id); }}>
                                                    <LucideIcon icon="eye" size={14} />
                                                    {$("ui.history.view")}
                                                </button>
                                                <button className="restore-btn" onClick={() => { handleRestore(item.id); }}>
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
                        onClick={() => { void loadHistory(page - 1); }}
                        title={$("ui.history.page_prev")}
                    >
                        <LucideIcon icon="chevron-left" size={14} />
                    </button>
                    <span className="pagination-info">
                        {$("ui.history.page_info")
                            .replace("{page}", page.toString())
                            .replace("{total}", totalPages.toString())}
                    </span>
                    <button
                        className="pagination-btn"
                        disabled={page >= totalPages || loading}
                        onClick={() => { void loadHistory(page + 1); }}
                        title={$("ui.history.page_next")}
                    >
                        <LucideIcon icon="chevron-right" size={14} />
                    </button>
                </div>
            </div>

            {selectedHistory && (
                <div className="history-detail-section">
                    <div className="detail-controls">
                        <div className="detail-title">
                            <LucideIcon icon="file-diff" size={16} className="title-icon" />
                            {$("ui.history.version")} v{selectedHistory.version} {$("ui.history.diff")}
                            <span className="type-badge badge-add">{$("ui.history.added")}</span>
                            <span className="type-badge badge-delete">{$("ui.history.deleted")}</span>
                        </div>
                        <div className="detail-toggles">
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
                        </div>
                    </div>
                    <div className="history-detail-container">
                        <HistoryDetail
                            content={selectedHistory.content}
                            diffs={selectedHistory.diffs}
                            showOnlyDiff={showOnlyDiff}
                            showOriginal={showOriginal}
                            path={selectedHistory.path}
                        />
                    </div>
                </div>
            )}
        </div>
    );
};
