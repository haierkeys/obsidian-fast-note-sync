import type { NoteHistoryDetail as NoteHistoryDetailData } from "../api/http_api_service";

// Note snapshots precede the change.
// 笔记快照为变更前正文。
export function historyText(detail: NoteHistoryDetailData, side: "before" | "after"): string {
    const { content, diffs } = detail;
    if (typeof content !== "string") throw new Error("Invalid history content");
    if (side === "before" || diffs == null) return content;
    if (!Array.isArray(diffs)) throw new Error("Invalid history diffs");
    if (!diffs.length) return content;
    return diffs.map(diff => {
        if (![-1, 0, 1].includes(diff.Type) || typeof diff.Text !== "string") throw new Error("Invalid history diff");
        return diff.Type === -1 ? "" : diff.Text;
    }).join("");
}
